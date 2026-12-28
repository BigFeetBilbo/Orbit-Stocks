function positivePrice(value) {
  if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function dailyBars(data, symbol, now) {
  if (!Array.isArray(data?.results)) throw new Error("Daily history was unavailable.");
  const matches = data.results.filter(item => item?.symbol === symbol);
  if (matches.length !== 1 || matches[0].interval !== "day" || !Array.isArray(matches[0].bars)) {
    throw new Error(`Daily history for ${symbol} was incomplete.`);
  }
  const today = now.toISOString().slice(0, 10);
  let previous = "";
  const bars = [];
  for (const bar of matches[0].bars) {
    if (bar?.interpolated === true) continue;
    const date = typeof bar?.begins_at === "string" && /^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(bar.begins_at)
      ? bar.begins_at.slice(0, 10) : "";
    const close = positivePrice(bar?.close_price);
    const high = positivePrice(bar?.high_price);
    const time = Date.parse(bar?.begins_at);
    if (!date || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date || date >= today || date <= previous ||
        close === null || high === null || high < close) throw new Error(`Invalid daily history for ${symbol}.`);
    previous = date;
    const volume = Number(bar.volume);
    bars.push({ date, close, high, volume: Number.isFinite(volume) && volume >= 0 && bar.volume !== null && bar.volume !== undefined ? volume : null });
  }
  if (bars.length < 35 || now.getTime() - Date.parse(`${previous}T00:00:00Z`) > 8 * 86_400_000) {
    throw new Error(`Daily history for ${symbol} is insufficient or stale.`);
  }
  return bars;
}

function ema(values, period) {
  const factor = 2 / (period + 1);
  let current = values[0];
  return values.map(value => {
    current += factor * (value - current);
    return current;
  });
}

export function trendSignal(bars) {
  if (!Array.isArray(bars) || bars.length < 35 ||
      bars.some(bar => !Number.isFinite(bar?.close) || bar.close <= 0 ||
        !Number.isFinite(bar.high) || bar.high < bar.close)) throw new Error("Invalid bars for trend signal.");
  const closes = bars.map(bar => bar.close);
  const short = ema(closes, 12);
  const long = ema(closes, 26);
  const macd = short.map((value, index) => value - long[index]);
  const signal = ema(macd, 9);
  const last = closes.length - 1;
  const roc = closes[last] / closes[last - 10] - 1;
  const breakout = closes[last] > Math.max(...bars.slice(last - 20, last).map(bar => bar.high));
  return { entry: macd[last] > signal[last] && roc > 0 && breakout, macd: macd[last], signal: signal[last], roc, breakout };
}

export function meanReversionSignal(bars) {
  if (!Array.isArray(bars) || bars.length < 21 || bars.some(bar => !Number.isFinite(bar?.close) || bar.close <= 0)) {
    throw new Error("Invalid bars for mean-reversion signal.");
  }
  const closes = bars.slice(-20).map(bar => bar.close);
  const mean = closes.reduce((sum, value) => sum + value, 0) / closes.length;
  const deviation = Math.sqrt(closes.reduce((sum, value) => sum + (value - mean) ** 2, 0) / closes.length);
  const last = closes.at(-1);
  const previous = closes.at(-2);
  const z = deviation === 0 ? 0 : (last - mean) / deviation;
  return { entry: z <= -2 && last > previous, exit: last >= mean, z, mean };
}

export function trendProtection({ startingEquityCents, equityCents, peakPrice, price }) {
  if (!Number.isSafeInteger(startingEquityCents) || startingEquityCents <= 0 ||
      !Number.isSafeInteger(equityCents) || equityCents < 0 ||
      !Number.isFinite(peakPrice) || peakPrice <= 0 || !Number.isFinite(price) || price <= 0) {
    throw new Error("Invalid values for trend protection.");
  }
  const peak = Math.max(peakPrice, price);
  return {
    peakPrice: peak,
    dailyLoss: equityCents <= startingEquityCents * (1 - trendParameters.dailyLossCapPct / 100),
    trailingStop: price <= peak * (1 - trendParameters.trailingStopPct / 100),
  };
}

export function trendOrderLimit(equityCents, cashCents, maxTradeCents) {
  if (![equityCents, cashCents, maxTradeCents].every(Number.isSafeInteger) ||
      equityCents <= 0 || cashCents < 0 || maxTradeCents <= 0) throw new Error("Invalid trend order limits.");
  const riskBudget = equityCents * trendParameters.riskPerTradePct / 100;
  const riskPerDollar = trendParameters.trailingStopPct / 100;
  return Math.min(cashCents, maxTradeCents, Math.floor(riskBudget / riskPerDollar));
}
import { tradingScenario } from "./tradingScenarios.js";

const trendParameters = tradingScenario("trend-rider").parameters;


