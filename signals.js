export const SYMBOLS = Object.freeze([
  "PWR", "CAT", "MSFT", "AAPL", "JPM",
  "JNJ", "PG", "KO", "WMT", "XOM",
]);

export const DEFAULT_SELL_LIMITS = Object.freeze({ takeProfit: 0.07, stopLoss: 0.05 });
export class UnusableSellQuoteError extends Error {}

export function getSignal(position, quote, now = Date.now(), limits = DEFAULT_SELL_LIMITS) {
  const cost = Number(position.average_buy_price);
  const bid = Number(quote.bid_price);
  const timestamp = Date.parse(quote.venue_bid_time);
  const quantity = Number(position.shares_available_for_sells);

  if (!Number.isFinite(cost) || cost <= 0 ||
      !Number.isFinite(quantity) || quantity <= 0) {
    throw new Error(`${position.symbol}: missing cost or sellable shares`);
  }
  if (quote.symbol !== position.symbol || quote.state !== "active" ||
      quote.has_traded !== true || !Number.isFinite(bid) || bid <= 0 ||
      !Number.isFinite(timestamp) || now - timestamp > 60_000 || timestamp > now + 5_000) {
    const reason = quote.symbol !== position.symbol ? "ticker does not match" :
      quote.state !== "active" ? "quote is not active" :
      quote.has_traded !== true ? "quote has not traded" :
      !Number.isFinite(bid) || bid <= 0 ? "bid is missing or invalid" :
      !Number.isFinite(timestamp) ? "bid timestamp is missing or invalid" :
      timestamp > now + 5_000 ? "bid timestamp is in the future" : "bid is older than 60 seconds";
    throw new UnusableSellQuoteError(`${position.symbol}: quote is missing, inactive, or stale (${reason})`);
  }

  const change = bid / cost - 1;
  return {
    symbol: position.symbol,
    change,
    price: bid,
    decision: change >= limits.takeProfit - Number.EPSILON ? "PROFIT TARGET" :
      change <= -limits.stopLoss + Number.EPSILON ? "LOSS TRIGGER" : "hold",
  };
}

export function unpack(result) {
  if (result.isError) {
    throw new Error("Robinhood returned a tool error; monitoring stopped.");
  }
  let value = result.structuredContent;
  if (!value) {
    const text = result.content?.filter((item) => item.type === "text");
    if (!text || text.length !== 1) {
      throw new Error("Unexpected Robinhood response; monitoring stopped.");
    }
    value = JSON.parse(text[0].text);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Unexpected Robinhood response; monitoring stopped.");
  }
  return value.data ?? value;
}

export async function inspectPositions(callTool, now) {
  const accounts = unpack(await callTool("get_accounts", {}));
  if (!Array.isArray(accounts.accounts)) {
    throw new Error("Missing Robinhood accounts; monitoring stopped.");
  }
  const eligible = accounts.accounts.filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string") {
    throw new Error("Cannot identify one agentic account; monitoring stopped.");
  }

  const positions = [];
  const seenCursors = new Set();
  let cursor;
  do {
    const args = { account_number: eligible[0].account_number, nonzero: true };
    if (cursor) args.cursor = cursor;
    const page = unpack(await callTool("get_equity_positions", args));
    if (!Array.isArray(page.positions)) {
      throw new Error("Missing positions; monitoring stopped.");
    }
    positions.push(...page.positions);
    cursor = page.next_cursor ?? page.next ?? null;
    if (cursor && (typeof cursor !== "string" || seenCursors.has(cursor))) {
      throw new Error("Invalid positions pagination; monitoring stopped.");
    }
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  const selected = positions.filter((position) =>
    SYMBOLS.includes(position.symbol) && Number(position.quantity) > 0);
  if (selected.length === 0) return [];

  const data = unpack(await callTool("get_equity_quotes", {
    symbols: selected.map((position) => position.symbol),
  }));
  if (!Array.isArray(data.results)) {
    throw new Error("Missing quotes; monitoring stopped.");
  }
  return selected.map((position) => {
    const matches = data.results.filter((item) => item?.symbol === position.symbol);
    if (matches.length !== 1 || !matches[0].quote) {
      throw new Error(`${position.symbol}: quote unavailable; monitoring stopped.`);
    }
    return getSignal(position, matches[0].quote, now ?? Date.now());
  });
}
