import { test } from "node:test";
import assert from "node:assert/strict";
import { dailyBars, meanReversionSignal, trendOrderLimit, trendProtection, trendSignal } from "./scenario-signals.js";

const now = new Date("2026-12-17T15:00:00Z");
function history() {
  const bars = [];
  for (let day = 1; day <= 46; day++) {
    const date = new Date(Date.UTC(2026, 10, day));
    bars.push({ begins_at: date.toISOString().replace(".000Z", "Z"), close_price: String(100 + day), high_price: String(100 + day) });
  }
  return { results: [{ symbol: "AAPL", interval: "day", bars }] };
}

test("trend entry requires a positive MACD, rate of change and breakout", () => {
  const bars = dailyBars(history(), "AAPL", now);
  assert.equal(trendSignal(bars).entry, true);
  bars[bars.length - 2].high = 1000;
  assert.equal(trendSignal(bars).entry, false);
  for (let index = 0; index < bars.length; index++) bars[index] = { close: 200 - index, high: 200 - index };
  assert.equal(trendSignal(bars).entry, false);
});

test("trend history rejects stale, duplicate, incomplete and current-day bars", () => {
  const duplicate = history();
  duplicate.results[0].bars.push(duplicate.results[0].bars.at(-1));
  assert.throws(() => dailyBars(duplicate, "AAPL", now), /Invalid/);
  const current = history();
  current.results[0].bars.push({ begins_at: "2026-12-17T00:00:00Z", close_price: "100", high_price: "101" });
  assert.throws(() => dailyBars(current, "AAPL", now), /Invalid/);
  assert.throws(() => dailyBars(history(), "AAPL", new Date("2026-12-27T15:00:00Z")), /stale/);
  const missing = history();
  missing.results[0].bars[10].close_price = "";
  assert.throws(() => dailyBars(missing, "AAPL", now), /Invalid/);
});

test("trend protection triggers at the exact daily loss and trailing stop thresholds", () => {
  const input = { startingEquityCents: 1_000_000, equityCents: 980_001, peakPrice: 100, price: 92.01 };
  assert.deepEqual(trendProtection(input), { peakPrice: 100, dailyLoss: false, trailingStop: false });
  assert.deepEqual(trendProtection({ ...input, equityCents: 980_000, price: 92 }),
    { peakPrice: 100, dailyLoss: true, trailingStop: true });
  assert.equal(trendProtection({ ...input, price: 105 }).peakPrice, 105);
  assert.throws(() => trendProtection({ ...input, equityCents: NaN }), /Invalid/);
});

test("trend order sizing respects cash, trade limit and five-percent modeled risk", () => {
  assert.equal(trendOrderLimit(10_000, 10_000, 25_000), 6250);
  assert.equal(trendOrderLimit(10_000, 4000, 25_000), 4000);
  assert.equal(trendOrderLimit(1_000_000, 1_000_000, 25_000), 25_000);
  assert.throws(() => trendOrderLimit(0, 0, 25_000), /Invalid/);
});

test("mean-reversion signal needs a lower-band extreme and an upward turn", () => {
  const bars = [...Array(33).fill(100), 90, 91].map(close => ({ close }));
  const signal = meanReversionSignal(bars);
  assert.ok(signal.z <= -2);
  assert.equal(signal.entry, true);
  bars[bars.length - 1].close = 89;
  assert.equal(meanReversionSignal(bars).entry, false);
  bars[bars.length - 1].close = 110;
  assert.equal(meanReversionSignal(bars).exit, true);
  assert.throws(() => meanReversionSignal([{ close: 1 }]), /Invalid/);
});

