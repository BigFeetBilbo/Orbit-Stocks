import { unpack } from "./signals.js";

// A fixed list of liquid, well-known stocks. The app does not scan the whole market.
export const UNIVERSE = Object.freeze([
  "AAPL", "MSFT", "NVDA", "AMD", "TSLA", "META", "AMZN", "GOOGL", "NFLX", "PLTR",
  "COIN", "MARA", "RIOT", "SMCI", "INTC", "MU", "AVGO", "CRM", "ORCL", "BA",
  "DIS", "UBER", "SHOP", "SOFI", "HOOD", "SNAP", "PYPL", "JPM", "BAC", "GS",
  "XOM", "CVX", "PWR", "CAT", "JNJ", "PG", "KO", "WMT",
]);

const VOLATILITY_DAYS = 10;

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

// Average of each day's (high - low) / open, as a percent, over recent regular-hours sessions.
// priorClose is the last finished session's close (before today), used to measure live moves.
export async function dailyStats(callTool, now = new Date(), symbols = UNIVERSE) {
  const start = new Date(now.getTime() - 21 * 86_400_000);
  const data = unpack(await callTool("get_equity_historicals", {
    symbols: [...symbols],
    interval: "day",
    bounds: "regular",
    start_time: isoDay(start),
  }));
  const today = isoDay(now);
  return (data.results ?? []).map((entry) => {
    const complete = (entry.bars ?? []).filter((bar) => !bar.interpolated);
    const bars = complete.slice(-VOLATILITY_DAYS);
    const priorBar = complete.filter((bar) => bar.begins_at.slice(0, 10) < today).at(-1);
    const ranges = bars
      .map((bar) => {
        const open = Number(bar.open_price);
        const high = Number(bar.high_price);
        const low = Number(bar.low_price);
        return open > 0 ? ((high - low) / open) * 100 : null;
      })
      .filter((value) => value !== null && Number.isFinite(value));
    if (ranges.length < 5) return null;
    const last = bars[bars.length - 1];
    return {
      symbol: entry.symbol,
      averageRangePct: ranges.reduce((sum, value) => sum + value, 0) / ranges.length,
      lastOpen: Number(last.open_price),
      lastClose: Number(last.close_price),
      lastDay: last.begins_at.slice(0, 10),
      priorClose: priorBar ? Number(priorBar.close_price) : null,
    };
  }).filter(Boolean);
}

// Historical biggest average daily swings (the "Big daily swings" list).
export function biggestSwings(stats, count = 8) {
  return [...stats]
    .sort((a, b) => b.averageRangePct - a.averageRangePct)
    .slice(0, count);
}

// Live moves today: current bid vs. the last finished session's close. Every tracked stock, biggest move first.
export async function liveMoves(callTool, stats) {
  const tracked = stats.filter((stock) => stock.priorClose > 0);
  const prices = new Map();
  for (let i = 0; i < tracked.length; i += 20) {
    const chunk = tracked.slice(i, i + 20).map((stock) => stock.symbol);
    const data = unpack(await callTool("get_equity_quotes", { symbols: chunk }));
    for (const item of data.results ?? []) {
      const price = Number(item?.quote?.bid_price);
      if (item?.symbol && price > 0) prices.set(item.symbol, price);
    }
  }
  return tracked
    .filter((stock) => prices.has(stock.symbol))
    .map((stock) => {
      const price = prices.get(stock.symbol);
      return {
        symbol: stock.symbol,
        price,
        priorClose: stock.priorClose,
        movePct: ((price - stock.priorClose) / stock.priorClose) * 100,
        averageRangePct: stock.averageRangePct,
      };
    })
    .sort((a, b) => Math.abs(b.movePct) - Math.abs(a.movePct));
}

// Live moves today: the top few from liveMoves.
export async function liveMovers(callTool, stats, count = 8) {
  return (await liveMoves(callTool, stats)).slice(0, count);
}

export async function upcomingEarnings(callTool, now = new Date(), symbols = UNIVERSE) {
  const data = unpack(await callTool("get_earnings_calendar", {
    symbols: [...symbols],
    start_date: isoDay(now),
    days: 21,
  }));
  return (data.results ?? []).slice(0, 25).map((entry) => ({
    symbol: entry.symbol ?? null,
    date: entry.report?.date ?? entry.date ?? null,
    timing: entry.report?.timing ?? entry.timing ?? null,
    verified: entry.report?.verified ?? entry.verified ?? null,
  }));
}
