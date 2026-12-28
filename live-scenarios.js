import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { LIVE_SCENARIOS } from "./tradingScenarios.js";
import { MAX_BUY_DOLLARS, DAILY_BUY_CAP, validBuyAmount } from "./trade.js";
import { regularHoursOpen } from "./autosell.js";
import { unpack } from "./signals.js";

async function pages(callTool, name, args, key) {
  const items = [], seen = new Set();
  let cursor;
  do {
    const data = unpack(await callTool(name, cursor ? { ...args, cursor } : args));
    if (!Array.isArray(data[key])) throw new Error(`Missing live ${key}; no order prepared.`);
    items.push(...data[key]);
    cursor = data.next_cursor ?? data.next ?? null;
    if (cursor && (typeof cursor !== "string" || seen.has(cursor))) throw new Error(`Invalid live ${key} pagination.`);
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

function numeric(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

export function liveEquityQuote(data, symbol, now = new Date()) {
  const matches = Array.isArray(data?.results) ? data.results.filter(item => item.symbol === symbol) : [];
  const quote = matches.length === 1 ? matches[0].quote : null;
  const bid = numeric(quote?.bid_price), ask = numeric(quote?.ask_price);
  const time = Date.parse(quote?.venue_bid_time), askTime = Date.parse(quote?.venue_ask_time);
  if (quote?.state !== "active" || quote.has_traded !== true || bid === null || ask === null || bid <= 0 || ask < bid ||
      !Number.isFinite(time) || !Number.isFinite(askTime) || now.getTime() - Math.min(time, askTime) > 60000 ||
      Math.max(time, askTime) > now.getTime() + 5000) throw new Error("Live bid/ask quote is missing, invalid or stale.");
  const spreadPct = (ask - bid) / ((ask + bid) / 2) * 100;
  if (spreadPct > 1) throw new Error("Live equity spread exceeds the 1% filter.");
  return { bid, ask, spreadPct };
}

export async function assessLiveBuy(callTool, scenario, symbol, dollars, now = new Date()) {
  if (!scenario?.supported || scenario.id === "kill-switch" || !scenario.symbols.includes(symbol)) throw new Error("This live template cannot buy that ticker.");
  if (!validBuyAmount(dollars, MAX_BUY_DOLLARS)) throw new Error(`Enter $0.01 to $${MAX_BUY_DOLLARS}, in cents.`);
  if (!regularHoursOpen(now)) throw new Error("Live scenario buys require regular weekday market hours.");
  const accounts = unpack(await callTool("get_accounts", {}));
  const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(account => account.agentic_allowed === true) : [];
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) throw new Error("Cannot identify one eligible live account.");
  const account = eligible[0].account_number;
  const [portfolioResult, positions, orders, quoteResult] = await Promise.all([
    callTool("get_portfolio", { account_number: account }),
    pages(callTool, "get_equity_positions", { account_number: account, nonzero: true }, "positions"),
    pages(callTool, "get_equity_orders", { account_number: account, state_group: "open" }, "orders"),
    callTool("get_equity_quotes", { symbols: [symbol] }),
  ]);
  const portfolio = unpack(portfolioResult);
  const cash = numeric(portfolio.cash), buyingPower = numeric(portfolio.buying_power?.buying_power);
  if (cash === null || cash < dollars || buyingPower === null || buyingPower < dollars) throw new Error("Insufficient verified cash or buying power; live templates never borrow.");
  if (orders.some(order => typeof order?.symbol !== "string" || !["buy", "sell"].includes(order.side))) throw new Error("Incomplete open order data; no live order prepared.");
  if (orders.some(order => order.symbol === symbol)) throw new Error("An open order already exists for this ticker; check Robinhood first.");
  const data = unpack(quoteResult);
  const { bid, ask, spreadPct } = liveEquityQuote(data, symbol, now);
  const matchingPositions = positions.filter(position => position.symbol === symbol);
  if (matchingPositions.length > 1 || positions.some(position => typeof position?.symbol !== "string" || numeric(position.quantity) === null || numeric(position.quantity) < 0)) {
    throw new Error("Live holdings are incomplete or unsupported.");
  }
  const shares = matchingPositions.length ? numeric(matchingPositions[0].quantity) : 0;
  if (scenario.maxPositionPct !== null) {
    const equity = numeric(portfolio.total_value);
    if (equity === null || equity <= 0 || shares * ask + dollars > equity * scenario.maxPositionPct / 100) throw new Error(`Purchase exceeds the ${scenario.maxPositionPct}% live holding cap or equity is unavailable.`);
  }
  return { account, symbol, dollars, bid, ask, spreadPct, cash, assessedAt: now.toISOString() };
}

export function openLiveScenarios(path, { clock = () => new Date(), isLocked = () => false, killRevision = () => 0 } = {}) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS live_scenarios(id INTEGER PRIMARY KEY CHECK(id=1), selected TEXT,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO live_scenarios VALUES(1,NULL,0,0);`);
  let pending = null, busy = false;
  const read = () => {
    const row = db.prepare("SELECT selected,enabled,revision FROM live_scenarios WHERE id=1").get();
    if (!row || (row.selected !== null && !LIVE_SCENARIOS.some(item => item.id === row.selected)) ||
        ![0, 1].includes(row.enabled) || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
        (row.enabled === 1 && !LIVE_SCENARIOS.some(item => item.id === row.selected && item.supported && item.id !== "kill-switch"))) {
      throw new Error("Invalid saved live template; real orders blocked.");
    }
    return { selected: row.selected, enabled: row.enabled === 1, revision: row.revision, killRevision: killRevision() };
  };
  const guard = snapshot => {
    const state = read();
    if (isLocked() || !state.enabled || state.selected !== snapshot.selected || state.revision !== snapshot.revision ||
        state.killRevision !== snapshot.killRevision) throw new Error("Live mode was disabled, changed or locked; this order is blocked.");
  };
  return {
    read,
    select(id, confirmed) {
      const scenario = LIVE_SCENARIOS.find(item => item.id === id);
      if (!scenario?.supported) throw new Error("This strategy is not implemented for live orders. Use Paper Trading.");
      if (confirmed !== true) throw new Error("Confirm the real-money template selection.");
      pending = null;
      db.prepare("UPDATE live_scenarios SET selected=?,enabled=0,revision=revision+1 WHERE id=1").run(id);
      return read();
    },
    setEnabled(enabled, confirmed) {
      if (typeof enabled !== "boolean") throw new Error("Choose live mode on or off.");
      const state = read();
      if (enabled && (confirmed !== true || isLocked() || !LIVE_SCENARIOS.some(item => item.id === state.selected && item.supported && item.id !== "kill-switch"))) {
        throw new Error("Select a supported template, re-arm if locked, and explicitly confirm real-money mode.");
      }
      pending = null;
      db.prepare("UPDATE live_scenarios SET enabled=?,revision=revision+1 WHERE id=1").run(enabled ? 1 : 0);
      return read();
    },
    async preview(callTool, symbol, dollars) {
      const snapshot = read();
      guard(snapshot);
      pending = null;
      const assessment = await assessLiveBuy(callTool, LIVE_SCENARIOS.find(item => item.id === snapshot.selected), symbol, dollars, clock());
      guard(snapshot);
      const id = randomUUID(), expiresAt = clock().getTime() + 60000;
      pending = { id, expiresAt, snapshot, assessment };
      return { id, symbol, dollars, ask: assessment.ask, spreadPct: assessment.spreadPct,
        expiresAt: new Date(expiresAt).toISOString(), scenario: snapshot.selected,
        maxOrderDollars: MAX_BUY_DOLLARS, dailyCapDollars: DAILY_BUY_CAP };
    },
    async submit(callTool, id, confirmed, submitBuy) {
      if (confirmed !== true) throw new Error("Confirm this exact real-money order.");
      if (busy) throw new Error("A live scenario order is already being processed.");
      const proposal = pending;
      if (!proposal || proposal.id !== id) throw new Error("No matching live proposal; prepare and review again.");
      pending = null;
      busy = true;
      try {
        guard(proposal.snapshot);
        if (clock().getTime() >= proposal.expiresAt) throw new Error("Live proposal expired; review again.");
        const fresh = await assessLiveBuy(callTool, LIVE_SCENARIOS.find(item => item.id === proposal.snapshot.selected),
          proposal.assessment.symbol, proposal.assessment.dollars, clock());
        guard(proposal.snapshot);
        if (clock().getTime() >= proposal.expiresAt) throw new Error("Live proposal expired during revalidation; review again.");
        if (fresh.account !== proposal.assessment.account || Math.abs(fresh.ask / proposal.assessment.ask - 1) > 0.01) throw new Error("Account or price changed; prepare and confirm a new proposal.");
        const submissionGuard = () => {
          guard(proposal.snapshot);
          if (clock().getTime() >= proposal.expiresAt) throw new Error("Live proposal expired before submission; review again.");
        };
        return await submitBuy(fresh.symbol, fresh.dollars, submissionGuard, fresh.account, fresh.ask);
      } finally { busy = false; }
    },
    close() { db.close(); },
  };
}
