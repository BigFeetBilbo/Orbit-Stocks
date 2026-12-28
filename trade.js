import { randomInt } from "node:crypto";
import { regularHoursOpen } from "./autosell.js";
import { unpack } from "./signals.js";
import { UNIVERSE, biggestSwings } from "./insights.js";

export const BUY_DOLLARS = 5;
export const MAX_BUY_DOLLARS = 20;
export const DAILY_BUY_CAP = 1000;
const QUOTE_MAX_AGE_MS = 60_000;
const RANDOM_BUY_SECTORS = {
  "Communication services": ["META", "GOOGL", "DIS", "VZ"],
  "Consumer discretionary": ["AMZN", "HD", "MCD", "NKE"],
  "Consumer staples": ["PG", "KO", "WMT", "COST"],
  Energy: ["XOM", "CVX", "COP", "SLB"],
  Financials: ["JPM", "BAC", "GS", "V"],
  "Health care": ["JNJ", "UNH", "MRK", "ABBV"],
  Industrials: ["CAT", "PWR", "GE", "UPS"],
  "Information technology": ["AAPL", "MSFT", "NVDA", "AVGO"],
  Materials: ["LIN", "SHW", "FCX", "NEM"],
  "Real estate": ["PLD", "AMT", "O", "SPG"],
  Utilities: ["NEE", "DUK", "SO", "AEP"],
};
const RANDOM_BUY_SIZE = Object.values(RANDOM_BUY_SECTORS).flat().length;
export const RANDOM_BUY_SYMBOLS = Object.freeze(Object.values(RANDOM_BUY_SECTORS).flat());

export function dayKey(now) {
  return now.toISOString().slice(0, 10);
}

export function newBuyState() {
  return { day: null, spent: 0, bought: new Set() };
}

// "crazy" = biggest live moves today (movers). "research" = biggest historical swings among stocks that closed higher on their last day.
export function candidatesFor(mode, stats, movers) {
  const picks = mode === "research"
    ? biggestSwings(stats.filter((stock) => stock.lastClose > stock.lastOpen))
    : movers;
  return picks.slice(0, 6).map((stock) => ({
    symbol: stock.symbol,
    averageRangePct: stock.averageRangePct,
    movePct: stock.movePct ?? null,
    lastClose: stock.lastClose ?? null,
    dollars: BUY_DOLLARS,
  }));
}

// Returns a Map of symbol -> current bid price for the given symbols.
export async function currentPrices(callTool, symbols) {
  const prices = new Map();
  if (symbols.length === 0) return prices;
  const data = unpack(await callTool("get_equity_quotes", { symbols }));
  for (const item of data.results ?? []) {
    const price = Number(item?.quote?.bid_price);
    if (item?.symbol && price > 0) prices.set(item.symbol, price);
  }
  return prices;
}

export function resetIfNewDay(state, now) {
  if (state.day !== dayKey(now)) {
    state.day = dayKey(now);
    state.spent = 0;
    state.bought = new Set();
  }
}

// Plain-text commands like "buy $5 of NVDA" or "buy NVDA". Buys only; sells stay on the sell buttons.
export function parseCommand(text) {
  const match = String(text ?? "").trim().match(/^buy\s+(?:\$?(\d+(?:\.\d+)?)\s+(?:of\s+)?)?\$?([A-Za-z.]{1,6})$/i);
  if (!match) return { error: 'Try "buy $5 of NVDA" or "buy NVDA". Only buys are supported here.' };
  const dollars = match[1] === undefined ? BUY_DOLLARS : Number(match[1]);
  if (!validBuyAmount(dollars, MAX_BUY_DOLLARS)) return { error: `Enter an amount from $0.01 to $${MAX_BUY_DOLLARS}, in cents.` };
  return { symbol: match[2].toUpperCase(), dollars };
}

export function validBuyAmount(dollars, max) {
  return typeof dollars === "number" && Number.isFinite(dollars) && dollars >= 0.01 &&
    dollars <= max && Math.abs(dollars * 100 - Math.round(dollars * 100)) < 1e-8;
}

export function randomBuyPreview(count, dollars, state, now = new Date()) {
  if (!Number.isInteger(count) || count < 1 || count > RANDOM_BUY_SIZE) {
    return { error: `Enter a whole number from 1 to ${RANDOM_BUY_SIZE}.` };
  }
  if (!validBuyAmount(dollars, MAX_BUY_DOLLARS)) {
    return { error: `Enter $0.01 to $${MAX_BUY_DOLLARS} per stock, in cents.` };
  }
  const today = state.day === dayKey(now);
  const pools = Object.entries(RANDOM_BUY_SECTORS).map(([sector, symbols]) => ({
    sector, available: symbols.filter(symbol => !today || !state.bought.has(symbol)),
  }));
  const availableCount = pools.reduce((total, pool) => total + pool.available.length, 0);
  if (count > availableCount) return { error: `Only ${availableCount} tickers remain from Orbit's sector list today.` };
  const cents = Math.round(dollars * 100) * count;
  if (cents + (today ? Math.round(state.spent * 100) : 0) > DAILY_BUY_CAP * 100) {
    return { error: `The batch exceeds the remaining $${DAILY_BUY_CAP} daily buy limit.` };
  }
  const symbols = [];
  const sectors = {};
  while (symbols.length < count) {
    const round = pools.filter(pool => pool.available.length);
    while (round.length && symbols.length < count) {
      const [{ sector, available }] = round.splice(randomInt(round.length), 1);
      const [symbol] = available.splice(randomInt(available.length), 1);
      symbols.push(symbol);
      sectors[symbol] = sector;
    }
  }
  return { symbols, sectors, dollars, total: cents / 100 };
}

export async function buyOne({ callTool, state, symbol, now = new Date(), log = console.log, dollars = BUY_DOLLARS, cap = DAILY_BUY_CAP, maxDollars = cap, universe = UNIVERSE, dollarOrder = false, saveReservation = async () => {} }) {
  if (typeof symbol !== "string" || !/^[A-Z.]{1,6}$/.test(symbol)) throw new Error("Enter a valid stock ticker.");
  if (!validBuyAmount(dollars, maxDollars)) throw new Error(`Enter an amount from $0.01 to $${maxDollars}, in cents.`);
  if (universe && !universe.includes(symbol)) throw new Error(`${symbol} is not on the approved list.`);
  if (!regularHoursOpen(now)) throw new Error("Market is closed. Buys only run during regular hours (9:30am-4pm ET, weekdays).");
  resetIfNewDay(state, now);
  if (state.bought.has(symbol)) throw new Error(`Already bought ${symbol} today.`);
  if (Math.round(state.spent * 100) + Math.round(dollars * 100) > Math.round(cap * 100)) {
    throw new Error(`Daily buy cap of $${cap} reached. Try again tomorrow.`);
  }

  const accounts = unpack(await callTool("get_accounts", {}));
  const eligible = (accounts.accounts ?? []).filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1) throw new Error("Cannot identify one agentic account; buy cancelled.");
  const accountNumber = eligible[0].account_number;

  const portfolio = unpack(await callTool("get_portfolio", { account_number: accountNumber }));
  const buyingPower = Number(portfolio.buying_power?.buying_power ?? 0);
  if (!(buyingPower >= dollars)) {
    throw new Error(`No funds: buying power is $${buyingPower.toFixed(2)}, need at least $${dollars} to buy ${symbol}.`);
  }

  const quoteData = unpack(await callTool("get_equity_quotes", { symbols: [symbol] }));
  const quote = (quoteData.results ?? []).find((item) => item?.symbol === symbol)?.quote;
  const price = Number(quote?.bid_price);
  const timestamp = Date.parse(quote?.venue_bid_time);
  if (!quote || quote.state !== "active" || quote.has_traded !== true ||
      !(price > 0) || !Number.isFinite(timestamp) || now - timestamp > QUOTE_MAX_AGE_MS || timestamp > now.getTime() + 5_000) {
    throw new Error(`${symbol}: quote is missing, inactive, or stale. Buy cancelled.`);
  }

  const quantity = Math.floor((dollars / price) * 1e6) / 1e6;
  if (!dollarOrder && quantity <= 0) throw new Error(`${symbol}: buy amount is too small for this price.`);
  // Count the spend before sending, so a failed or unclear response can't be retried past the cap.
  state.spent = (Math.round(state.spent * 100) + Math.round(dollars * 100)) / 100;
  state.bought.add(symbol);
  await saveReservation(state);
  const result = unpack(await callTool("place_equity_order", {
    account_number: accountNumber,
    symbol,
    side: "buy",
    type: "market",
    ...(dollarOrder ? { dollar_amount: dollars.toFixed(2) } : { quantity }),
    time_in_force: "gfd",
    market_hours: "regular_hours",
    ref_id: `buy-${symbol}-${state.day}-${state.spent}`,
  }));
  log(`BUY REQUESTED: ${symbol} approximately $${dollars}; check Robinhood for order status.`);
  return { symbol, quantity: dollarOrder ? null : quantity, estimatedPrice: price, result };
}
