import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "./robinhood.js";
import { getSignal, unpack, DEFAULT_SELL_LIMITS, UnusableSellQuoteError } from "./signals.js";
import { collectBrokerPages } from "./portfolio.js";

const CHECK_INTERVAL_MS = 60_000;

export function regularHoursOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type).value;
  if (part("weekday") === "Sat" || part("weekday") === "Sun") return false;
  const minutes = Number(part("hour")) * 60 + Number(part("minute"));
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

// Returns the sell instructions for this check. Pure function: no network calls.
export function planSells({ positions, quotes, openSellSymbols, submittedToday, now, limits = DEFAULT_SELL_LIMITS,
  basis = "overall", skipUnusableQuotes = false, onSkippedQuote = () => {}, includeHold = false }) {
  if (!["overall", "daily"].includes(basis)) throw new Error("Invalid Auto Sell comparison basis.");
  const sells = [];
  for (const position of positions) {
    if (!(Number(position.shares_available_for_sells) > 0)) continue;
    if (openSellSymbols.has(position.symbol) || submittedToday.has(position.symbol)) continue;
    const reference = Number(position.average_buy_price);
    if (!Number.isFinite(reference) || reference <= 0) throw new Error(`${position.symbol}: missing average cost.`);
    let signal, match;
    try {
      const matches = quotes.filter(item => item?.symbol === position.symbol);
      if (matches.length !== 1 || !matches[0]?.quote) throw new UnusableSellQuoteError(`${position.symbol}: quote unavailable or duplicated; stopping.`);
      match = matches[0];
      signal = getSignal({ ...position, average_buy_price: reference }, match.quote, now, limits);
    } catch (error) {
      if (!skipUnusableQuotes || !(error instanceof UnusableSellQuoteError)) throw error;
      onSkippedQuote(position.symbol, error.message);
      continue;
    }
    if (signal.decision === "hold" && !includeHold) continue;
    sells.push({
      symbol: position.symbol,
      quantity: position.shares_available_for_sells,
      decision: includeHold ? "AI SELECTED" : signal.decision,
      change: signal.change,
      estimatedCents: Math.ceil(Number(position.shares_available_for_sells) * signal.price * 100),
      bidTime: match.quote.venue_bid_time,
      ...(includeHold ? { bid: signal.price } : {}),
    });
  }
  return sells;
}

export function autoSellDay(now) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);
}

export async function runCheck(callTool, state, live, now, log = console.log, limits = DEFAULT_SELL_LIMITS, safety = {}) {
  if (safety.basis === "daily" && safety.costBasisConfirmed !== true) {
    throw new Error("Daily Auto Sell is paused until its average-cost rule is confirmed.");
  }
  if (!regularHoursOpen(now)) {
    log(`${now.toLocaleString()} Market closed; no sells will be placed.`);
    return;
  }
  const accounts = unpack(await callTool("get_accounts", {}));
  if (!Array.isArray(accounts.accounts)) throw new Error("Missing Robinhood accounts; stopping.");
  const eligible = accounts.accounts.filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) throw new Error("Cannot identify one agentic account; stopping.");
  const accountNumber = eligible[0].account_number;
  if (safety.expectedAccount && accountNumber !== safety.expectedAccount) {
    throw new Error("The connected account differs from the account that enabled auto-sell; monitoring stopped.");
  }

  const positions = await collectBrokerPages(callTool, "get_equity_positions", {
    account_number: accountNumber,
    nonzero: true,
  }, "positions");
  const openSells = await collectBrokerPages(callTool, "get_equity_orders", {
    account_number: accountNumber,
    state_group: "open",
    side: "sell",
  }, "orders");
  const openSellSymbols = new Set(openSells.map((order) => order.symbol));

  if (state.day !== autoSellDay(now)) {
    state.day = autoSellDay(now);
    state.submitted.clear();
  }
  const held = positions.filter((position) => Number(position.shares_available_for_sells) > 0);
  if (held.length === 0) {
    log(`${now.toLocaleString()} No sellable positions.`);
    return { skippedQuotes: [] };
  }
  const basis = safety.basis ?? "overall";
  let sells;
  const skippedQuotes = [];
  const noteSkippedQuote = symbol => {
    if (!skippedQuotes.includes(symbol)) skippedQuotes.push(symbol);
    if (safety.onSkippedQuote) safety.onSkippedQuote([...skippedQuotes]);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const quotes = [];
      for (let i = 0; i < held.length; i += 20) {
        const symbols = held.slice(i, i + 20).map((position) => position.symbol);
        const quoteData = unpack(await callTool("get_equity_quotes", {
          symbols,
        }));
        if (!Array.isArray(quoteData.results)) throw new UnusableSellQuoteError("Quotes are missing; stopping for safety.");
        const seen = new Set();
        for (const entry of quoteData.results) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
              !symbols.includes(entry.symbol) || seen.has(entry.symbol) ||
              (entry.quote != null && (typeof entry.quote !== "object" || Array.isArray(entry.quote)))) {
            throw new Error("Malformed or duplicated quote response; stopping for safety.");
          }
          seen.add(entry.symbol);
        }
        quotes.push(...quoteData.results);
      }
      const evaluatedAt = safety.clock ? safety.clock() : now;
      if (!regularHoursOpen(evaluatedAt)) {
        log(`${evaluatedAt.toLocaleString()} Market closed during data refresh; no sells will be placed.`);
        return;
      }
      const planInput = { positions: held, quotes, openSellSymbols, submittedToday: state.submitted,
        now: evaluatedAt, limits, basis, includeHold: safety.includeHold === true };
      try { sells = planSells(planInput); }
      catch (error) {
        if (!(error instanceof UnusableSellQuoteError) || attempt !== 1 || safety.skipUnusableQuotes !== true) throw error;
        sells = planSells({ ...planInput, skipUnusableQuotes: true, onSkippedQuote: (symbol, reason) => {
          noteSkippedQuote(symbol);
          log(`${reason}. ${symbol} is not protected by this check; review Robinhood.`);
        } });
      }
      break;
    } catch (error) {
      if (!(error instanceof UnusableSellQuoteError) || attempt !== 0) throw error;
      log(`${error.message}. Refreshing quotes once; no orders submitted.`);
      await (safety.waitBeforeQuoteRetry ?? sleep)(1000);
    }
  }

  if (safety.planOnly === true) return { sells, skippedQuotes };
  if (safety.approvedSells !== undefined) {
    if (!(safety.approvedSells instanceof Map) || safety.includeHold !== true) throw new Error("Invalid AI sell selection; no orders requested.");
    sells = sells.filter(sell => {
      const approved = safety.approvedSells.get(sell.symbol);
      if (!approved) return false;
      if (!Number.isFinite(approved.bid) || approved.bid <= 0 ||
          Number(sell.quantity) !== Number(approved.quantity) || Math.abs(sell.bid / approved.bid - 1) > 0.01) {
        log(`${sell.symbol}: shares or bid changed since AI review; no sell requested.`);
        return false;
      }
      return true;
    });
  }
  for (const sell of sells) {
    const label = `${sell.symbol} ${(sell.change * 100).toFixed(2)}% vs average cost -> SELL ${sell.quantity} shares (${sell.decision})`;
    if (!live) {
      log(`DRY RUN: ${label}`);
      continue;
    }
    if (!regularHoursOpen(safety.clock ? safety.clock() : now)) {
      log("Market closed before submission; remaining sells were not requested.");
      return { skippedQuotes };
    }
    const submissionTime = safety.clock ? safety.clock() : now;
    if (submissionTime.getTime() - Date.parse(sell.bidTime) > 60_000 || Date.parse(sell.bidTime) > submissionTime.getTime() + 5000) {
      log(`${sell.symbol}: bid became stale before submission; no sell requested for it. Review Robinhood.`);
      noteSkippedQuote(sell.symbol);
      continue;
    }
    if (safety.reserve && !safety.reserve(autoSellDay(now), accountNumber, sell.symbol, limits, sell.estimatedCents)) {
      log(`Skipped ${sell.symbol}: daily cap reached or remaining dollar budget too small, auto-sell settings changed, or a request was already reserved today.`);
      continue;
    }
    const finalTime = safety.clock ? safety.clock() : now;
    if (!regularHoursOpen(finalTime)) {
      log(`Market closed before submission; no sell requested for ${sell.symbol}.${safety.reserve ? " Reservation remains for today." : ""}`);
      return { skippedQuotes };
    }
    if (finalTime.getTime() - Date.parse(sell.bidTime) > 60_000 || Date.parse(sell.bidTime) > finalTime.getTime() + 5000) {
      log(`${sell.symbol}: bid became stale before submission; no sell requested.${safety.reserve ? " Reservation remains for today." : ""} Review Robinhood.`);
      noteSkippedQuote(sell.symbol);
      continue;
    }
    if (safety.beforeSubmit) safety.beforeSubmit(sell);
    const result = unpack(await callTool("place_equity_order", {
      account_number: accountNumber,
      symbol: sell.symbol,
      side: "sell",
      type: "market",
      quantity: sell.quantity,
      time_in_force: "gfd",
      market_hours: "regular_hours",
      ref_id: `autosell-${sell.symbol}-${state.day}`,
    }));
    state.submitted.add(sell.symbol);
    log(`PLACED: ${label}`);
    log(JSON.stringify(result));
  }
  return { skippedQuotes };
}

async function main() {
  const live = process.argv.includes("--live");
  console.log(live
    ? "LIVE AUTO-SELL: sells real shares when a stock reaches +7% or -5% during regular hours."
    : "DRY RUN: nothing is sold. Add --live to place real sell orders.");
  console.log("Sells are market orders, so the fill price can differ from the trigger price.");
  console.log("Robinhood may require approval in the app before each sell fills. Stop with Ctrl+C.");

  const client = await connect((url) => {
    console.log("\nOpen this Robinhood authorization link in your browser:");
    console.log(url.toString());
    console.log("Do not share this link. Authorization may grant broad account access.");
  });
  const state = { day: null, submitted: new Set() };
  try {
    for (;;) {
      try {
        await runCheck(
          (name, args) => client.callTool({ name, arguments: args }),
          state,
          live,
          new Date(),
          console.log,
          DEFAULT_SELL_LIMITS,
          { clock: () => new Date() },
        );
      } catch (error) {
        console.error(`${new Date().toLocaleString()} Check failed: ${error.message}`);
      }
      await sleep(CHECK_INTERVAL_MS);
    }
  } finally {
    await client.close();
  }
}

if (process.argv[1]?.endsWith("autosell.js")) {
  main().catch((error) => {
    console.error(`Auto-sell stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
