import {
  ENTRY_PRICE_MIN, ENTRY_PRICE_MAX, RELATIVE_VOLUME_MIN, CHANGE_MIN_PCT, RSI_MIN, RSI_MAX, MAX_SPREAD_PCT,
} from "./config.js";
import { unpack } from "./signals.js";

const LEVERAGED_OR_INVERSE = /\b(2X|3X|-1X|-2X|-3X|ULTRA|BULL|BEAR|INVERSE|LEVERAGED|DIREXION|PROSHARES|SHORT)\b/i;

export function buildScreenFilters() {
  return [
    { filter_type: "FILTER_TYPE_INSTRUMENT_TYPE", predicate: "=", values: ["STOCK"] },
    { filter_type: "FILTER_TYPE_LAST", predicate: ">=", values: [String(ENTRY_PRICE_MIN)] },
    { filter_type: "FILTER_TYPE_LAST", predicate: "<=", values: [String(ENTRY_PRICE_MAX)] },
    { filter_type: "FILTER_TYPE_RELATIVE_VOLUME", interval: "1d", length: 30, predicate: ">=", values: [String(RELATIVE_VOLUME_MIN)] },
    { filter_type: "FILTER_TYPE_PERCENT_CHANGE_FROM_CLOSE", interval: "1d", plot: "Close", predicate: ">=", values: [String(CHANGE_MIN_PCT)] },
    { filter_type: "FILTER_TYPE_RSI", interval: "1d", length: 14, predicate: ">=", values: [String(RSI_MIN)] },
    { filter_type: "FILTER_TYPE_RSI", interval: "1d", length: 14, predicate: "<=", values: [String(RSI_MAX)] },
  ];
}

export function parseScreenRows(data) {
  return (data.result?.results ?? []).map((item) => {
    const columns = item.columns ?? {};
    return {
      symbol: item.ticker ?? columns.Symbol,
      name: columns.Name ?? "",
      last: Number(columns.Last),
      changePct: Number(columns["% Change"]),
    };
  }).filter((row) => row.symbol && row.last > 0 && Number.isFinite(row.changePct));
}

export function spreadPct(quote) {
  const bid = Number(quote?.bid_price);
  const ask = Number(quote?.ask_price);
  if (!(bid > 0) || !(ask >= bid)) return null;
  return ((ask - bid) / ((ask + bid) / 2)) * 100;
}

// Excludes leveraged/inverse products by name, and symbols that are OTC or not plain tickers.
export function passesRules(row) {
  if (LEVERAGED_OR_INVERSE.test(row.name)) return false;
  if (!/^[A-Z]{1,5}$/.test(row.symbol)) return false;
  return row.last >= ENTRY_PRICE_MIN && row.last <= ENTRY_PRICE_MAX;
}

// The item must report fractional eligibility. An unrecognized response counts as not eligible.
export function fractionalOk(item) {
  const key = Object.keys(item ?? {}).find((name) => /fraction/i.test(name));
  if (!key) return false;
  const value = item[key];
  return value === true || /tradable|eligible|yes|true/i.test(String(value));
}

// Scans, then returns the strongest row that passes every rule, or null.
export async function screen(callTool, accountNumber) {
  const rows = parseScreenRows(unpack(await callTool("preview_scan", { filters: buildScreenFilters() })))
    .filter(passesRules)
    .sort((a, b) => b.changePct - a.changePct);
  const top = rows.slice(0, 15);
  if (top.length === 0) return { rows, pick: null };

  const symbols = top.map((row) => row.symbol);
  const quoteData = unpack(await callTool("get_equity_quotes", { symbols }));
  const quotes = new Map((quoteData.results ?? []).map((item) => [item.symbol, item.quote]));
  const tradability = unpack(await callTool("get_equity_tradability", { account_number: accountNumber, symbols }));
  const tradable = new Map((tradability.results ?? tradability.tradability ?? []).map((item) => [item.symbol, item]));

  for (const row of top) {
    const quote = quotes.get(row.symbol);
    const spread = spreadPct(quote);
    if (spread === null || spread > MAX_SPREAD_PCT) continue;
    if (quote?.state !== "active") continue;
    if (!fractionalOk(tradable.get(row.symbol))) continue;
    return { rows, pick: { ...row, bid: Number(quote.bid_price), ask: Number(quote.ask_price), spreadPct: spread } };
  }
  return { rows, pick: null };
}
