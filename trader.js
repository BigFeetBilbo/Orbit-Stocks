import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "./robinhood.js";
import { unpack } from "./signals.js";
import { regularHoursOpen } from "./autosell.js";
import { loadPortfolio } from "./portfolio.js";
import { DRY_RUN, ACCOUNT_TYPE, TRADES_LOG, TRADER_STATE } from "./config.js";
import { newPool, positionSize, applyClosedTrade } from "./strategy.js";
import { screen } from "./screener.js";
import {
  exitDecision, countDayTrades, pdtBlocked, shouldDeferExit, easternDay, logRow,
} from "./executor.js";

const MAX_TRADES_KEPT = 500;

export async function loadState() {
  try {
    return JSON.parse(await readFile(TRADER_STATE, "utf8"));
  } catch {
    return { pool: newPool(), position: null, trades: [] };
  }
}

export async function saveState(state) {
  await mkdir(dirname(TRADER_STATE), { recursive: true });
  await writeFile(TRADER_STATE, JSON.stringify(state, null, 2));
}

async function accountNumberOf(callTool) {
  const accounts = unpack(await callTool("get_accounts", {}));
  const eligible = (accounts.accounts ?? []).filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1) throw new Error("Cannot identify one agentic account; trader stopped.");
  return eligible[0].account_number;
}

// One pass: either look for an entry, or manage the open position. Pure state changes except for orders in live mode.
export async function tick(callTool, state, now = new Date(), log = console.log) {
  if (!regularHoursOpen(now)) return;
  const mode = DRY_RUN ? "dry" : "live";
  const accountNumber = await accountNumberOf(callTool);
  const portfolio = await loadPortfolio(callTool);
  const dayTrades = countDayTrades(state.trades, now);
  const blocked = pdtBlocked({ equity: portfolio.accountValue ?? 0, dayTrades, accountType: ACCOUNT_TYPE });

  if (!state.position) {
    const size = positionSize(state.pool);
    if (size < 1) {
      await logRow(TRADES_LOG, { event: "scan", mode, pool_capital: state.pool.capital, note: "pool below $1; no entries" });
      return;
    }
    if (blocked) {
      await logRow(TRADES_LOG, { event: "scan", mode, pool_capital: state.pool.capital, note: `PDT limit reached (${dayTrades} day trades); no new entries` });
      return;
    }
    const { rows, pick } = await screen(callTool, accountNumber);
    state.lastScan = {
      at: now.toISOString(),
      pick: pick?.symbol ?? null,
      rows: rows.slice(0, 10).map((row) => ({ symbol: row.symbol, changePct: row.changePct, last: row.last })),
    };
    await logRow(TRADES_LOG, { event: "scan", mode, pool_capital: state.pool.capital, note: `${rows.length} rows; pick ${pick?.symbol ?? "none"}` });
    if (!pick) return;

    // Candidates are logged only. Buying from the trader is turned off until a new entry check is designed.
    log(`${mode.toUpperCase()} CANDIDATE ${pick.symbol} at ~$${pick.ask} (no order: trader entries are off)`);
    await logRow(TRADES_LOG, { event: "candidate", mode, symbol: pick.symbol, price: pick.ask, pool_capital: state.pool.capital, note: "logged only; no order placed" });
    return;
  }

  const position = state.position;
  const quoteData = unpack(await callTool("get_equity_quotes", { symbols: [position.symbol] }));
  const bid = Number(quoteData.results?.[0]?.quote?.bid_price);
  if (!(bid > 0)) throw new Error(`${position.symbol}: no bid; holding position.`);
  const decision = exitDecision({ entry: position.entryPrice, price: bid, peak: position.peak, armed: position.armed, stopPct: position.stopPct, takePct: position.takePct });
  position.peak = decision.peak;
  position.armed = decision.armed;
  await logRow(TRADES_LOG, { event: "scan", mode, symbol: position.symbol, price: bid, pool_capital: state.pool.capital, note: `${decision.changePct.toFixed(2)}% from entry: ${decision.action}` });
  if (decision.action === "hold") return;

  const sameDay = easternDay(new Date(position.entryTime)) === easternDay(now);
  if (shouldDeferExit(decision, sameDay, blocked)) {
    await logRow(TRADES_LOG, { event: "deferred", mode, symbol: position.symbol, price: bid, note: "PDT limit: same-day exit held; stop-loss would still fire" });
    return;
  }

  if (!DRY_RUN) {
    const quantity = Math.floor(position.shares * 1e6) / 1e6;
    unpack(await callTool("place_equity_order", {
      account_number: accountNumber,
      symbol: position.symbol,
      side: "sell",
      type: "market",
      quantity: String(quantity),
      time_in_force: "gfd",
      market_hours: "regular_hours",
      ref_id: `trader-sell-${position.symbol}-${now.getTime()}`,
    }));
  }
  const exitDollars = position.shares * bid;
  const pnl = Math.round((exitDollars - position.entryDollars) * 100) / 100;
  state.pool = applyClosedTrade(state.pool, { entryDollars: position.entryDollars, exitDollars });
  state.trades.push({ symbol: position.symbol, entryTime: position.entryTime, exitTime: now.toISOString(), entryPrice: position.entryPrice, exitPrice: bid, pnl, action: decision.action });
  if (state.trades.length > MAX_TRADES_KEPT) state.trades.shift();
  await logRow(TRADES_LOG, { event: "exit", mode, symbol: position.symbol, shares: position.shares.toFixed(6), price: bid, dollars: exitDollars.toFixed(2), pnl, pool_capital: state.pool.capital, note: decision.action });
  log(`${mode.toUpperCase()} EXIT ${position.symbol} ${decision.action} pnl $${pnl}; pool $${state.pool.capital}`);
  state.position = null;
}

async function main() {
  console.log(DRY_RUN
    ? "DRY RUN: no orders are placed. Set DRY_RUN = false in config.js for live orders."
    : "LIVE: real fractional orders will be placed.");
  const client = await connect((url) => {
    console.log("\nOpen this Robinhood authorization link in your browser:");
    console.log(url.toString());
  });
  const callTool = (name, args) => client.callTool({ name, arguments: args });
  const state = await loadState();
  try {
    for (;;) {
      try {
        await tick(callTool, state);
      } catch (error) {
        console.error(`${new Date().toLocaleString()} ${error.message}`);
      }
      await saveState(state);
      await sleep(60_000);
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1]?.endsWith("trader.js")) {
  main().catch((error) => {
    console.error(`Trader stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
