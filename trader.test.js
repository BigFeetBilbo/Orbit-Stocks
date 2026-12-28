import { test } from "node:test";
import assert from "node:assert/strict";
import { newPool, positionSize, applyClosedTrade } from "./strategy.js";
import { exitDecision, countDayTrades, pdtBlocked, shouldDeferExit } from "./executor.js";
import { passesRules, fractionalOk, spreadPct } from "./screener.js";

test("compounding turns $5 into $6 and then $7.20 at +20%, and sizes the next position from the pool", () => {
  let pool = newPool(5);
  assert.equal(positionSize(pool, 50), 5);
  pool = applyClosedTrade(pool, { entryDollars: 5, exitDollars: 6 });
  assert.equal(positionSize(pool, 50), 6);
  pool = applyClosedTrade(pool, { entryDollars: 6, exitDollars: 7.2 });
  assert.equal(pool.capital, 7.2);
  assert.equal(pool.closed, 2);
});

test("position size never exceeds MAX_POSITION_CAP", () => {
  assert.equal(positionSize({ capital: 80 }, 50), 50);
});

test("exits: stop loss at -7%, take profit at +20%, and a trailing stop that arms at +15% and gives back 5% from the peak", () => {
  assert.equal(exitDecision({ entry: 10, price: 9.29, peak: 10, armed: false }).action, "stop_loss");
  assert.equal(exitDecision({ entry: 10, price: 12, peak: 12, armed: false }).action, "take_profit");
  const armed = exitDecision({ entry: 10, price: 11.6, peak: 11.6, armed: false });
  assert.equal(armed.action, "hold");
  assert.equal(armed.armed, true);
  assert.equal(exitDecision({ entry: 10, price: 11, peak: 11.6, armed: true }).action, "trail_stop");
});

test("PDT: three same-day round trips in five business days block entries under $25k, but not for cash accounts", () => {
  const now = new Date("2026-12-16T15:00:00Z");
  const sameDay = (day) => ({ entryTime: `${day}T14:00:00Z`, exitTime: `${day}T18:00:00Z` });
  const trades = [sameDay("2026-12-14"), sameDay("2026-12-15"), sameDay("2026-12-16")];
  assert.equal(countDayTrades(trades, now), 3);
  assert.equal(pdtBlocked({ equity: 1000, dayTrades: 3, accountType: "margin" }), true);
  assert.equal(pdtBlocked({ equity: 1000, dayTrades: 3, accountType: "cash" }), false);
  assert.equal(pdtBlocked({ equity: 30000, dayTrades: 3, accountType: "margin" }), false);
  assert.equal(shouldDeferExit({ action: "take_profit" }, true, true), true);
  assert.equal(shouldDeferExit({ action: "stop_loss" }, true, true), false);
});

test("screener: excludes leveraged and inverse names, and requires fractional eligibility and a tight spread", () => {
  assert.equal(passesRules({ symbol: "TQQQ", name: "ProShares UltraPro QQQ", last: 5 }), false);
  assert.equal(passesRules({ symbol: "ABC", name: "Acme Corp", last: 5 }), true);
  assert.equal(fractionalOk({ symbol: "ABC", fractional_tradability: "tradable" }), true);
  assert.equal(fractionalOk({ symbol: "ABC" }), false);
  assert.equal(Math.round(spreadPct({ bid_price: "9.99", ask_price: "10.01" }) * 100) / 100, 0.2);
});
