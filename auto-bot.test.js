import test from "node:test";
import assert from "node:assert/strict";
import { validateCaps, openAutoBotState, runAutoBotCycle, allocateBudget, dipFromHistory } from "./auto-bot.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = {
  enabled: true, dryRun: true, dailyCents: 2000, perTradeCents: 500,
  maxTradesPerDay: 4, intervalMinutes: 10, horizon: "short", risk: "high", universe: "ANY",
};

test("caps reject a per-trade cap above the daily budget", () => {
  assert.throws(() => validateCaps({ ...base, dailyCents: 1000, perTradeCents: 1500 }), /cannot exceed the daily budget/);
});

test("caps reject a daily budget above the app ceiling", () => {
  assert.throws(() => validateCaps({ ...base, dailyCents: 200000, perTradeCents: 100 }), /Daily budget must be/);
});

test("caps reject an over-limit per-trade cap and bad trade counts", () => {
  assert.throws(() => validateCaps({ ...base, perTradeCents: 5000, dailyCents: 10000 }), /Per-trade cap must be/);
  assert.throws(() => validateCaps({ ...base, maxTradesPerDay: 0 }), /Max trades per day/);
  assert.throws(() => validateCaps({ ...base, maxTradesPerDay: 99 }), /Max trades per day/);
});

test("a dry-run cycle logs intent and places no orders", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autobot-"));
  const state = openAutoBotState(join(dir, "auto-bot.sqlite"));
  state.save({ ...base });
  let orders = 0;
  const result = await runAutoBotCycle({
    state,
    research: async () => [{ symbol: "AAPL" }, { symbol: "MSFT" }],
    buy: async () => { orders += 1; },
    isLocked: () => false,
    clock: () => new Date("2026-12-30T15:00:00Z"),
  });
  assert.equal(orders, 0);
  assert.equal(result.results.length, 2);
  assert.ok(result.results.every(r => r.dry));
  assert.equal(state.spentToday(new Date("2026-12-30T15:00:00Z")).spentCents, 0);
  state.close();
});

test("the daily budget caps how much a live cycle can spend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autobot-"));
  const state = openAutoBotState(join(dir, "auto-bot.sqlite"));
  state.save({ ...base, dryRun: false, dailyCents: 1200, perTradeCents: 500, maxTradesPerDay: 10 });
  const spent = [];
  await runAutoBotCycle({
    state,
    research: async () => [{ symbol: "AAPL" }, { symbol: "MSFT" }, { symbol: "NVDA" }, { symbol: "AMD" }],
    buy: async (symbol, dollars) => { spent.push(dollars); },
    isLocked: () => false,
    clock: () => new Date("2026-12-30T15:00:00Z"),
  });
  const totalSpent = spent.reduce((sum, value) => sum + Math.round(value * 100), 0);
  assert.ok(totalSpent > 0 && totalSpent <= 1200);
  assert.ok(spent.every(value => Math.round(value * 100) <= 500));
  assert.equal(state.spentToday(new Date("2026-12-30T15:00:00Z")).spentCents, totalSpent);
  state.close();
});

test("a closed market or locked kill switch skips the cycle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autobot-"));
  const state = openAutoBotState(join(dir, "auto-bot.sqlite"));
  state.save({ ...base, dryRun: false });
  const closed = await runAutoBotCycle({
    state, research: async () => [{ symbol: "AAPL" }], buy: async () => {},
    isLocked: () => false, clock: () => new Date("2026-12-30T23:30:00Z"),
  });
  assert.equal(closed.skipped, "closed");
  const locked = await runAutoBotCycle({
    state, research: async () => [{ symbol: "AAPL" }], buy: async () => {},
    isLocked: () => true, clock: () => new Date("2026-12-30T15:00:00Z"),
  });
  assert.equal(locked.skipped, "locked");
  state.close();
});

test("allocation is uneven, rank-weighted, and inside the caps", () => {
  const plan = allocateBudget(["AAPL", "MSFT", "NVDA"], 9900, 10000);
  assert.equal(plan.reduce((sum, item) => sum + item.cents, 0), 9900);
  assert.ok(plan[0].cents > plan[1].cents && plan[1].cents > plan[2].cents);
  assert.deepEqual(plan.map(item => item.cents), [4950, 3300, 1650]);
  const capped = allocateBudget(["A", "B"], 9900, 5000);
  assert.ok(capped.every(item => item.cents <= 5000));
  assert.deepEqual(capped.map(item => item.cents), [5000, 4900]);
});

test("allocation never returns a sub-dollar slice", () => {
  const plan = allocateBudget(["A", "B", "C", "D"], 500, 500);
  assert.ok(plan.every(item => item.cents >= 100));
  assert.ok(plan.reduce((sum, item) => sum + item.cents, 0) <= 500);
});

test("dipFromHistory measures the close-to-close change over the window", () => {
  const bars = [
    { begins_at: "2026-12-20", close_price: "100.0000", interpolated: false },
    { begins_at: "2026-12-24", close_price: "90.0000", interpolated: false },
    { begins_at: "2026-12-29", close_price: "88.0000", interpolated: false },
  ];
  const change = dipFromHistory(bars, 10, new Date("2026-12-30T15:00:00Z"));
  assert.ok(change !== null);
  assert.ok(Math.abs(change - -0.12) < 0.001, `expected about -12%, got ${change}`);
});

test("the dip filter blocks candidates that are not down enough", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autobot-"));
  const state = openAutoBotState(join(dir, "auto-bot.sqlite"));
  state.save({ ...base, dryRun: false, dipPct: 5, dipLookbackDays: 5 });
  const bought = [];
  const result = await runAutoBotCycle({
    state,
    research: async () => [{ symbol: "AAPL" }, { symbol: "MSFT" }],
    history: async symbol => symbol === "AAPL"
      ? [{ begins_at: "2026-12-20", close_price: "100", interpolated: false },
         { begins_at: "2026-12-29", close_price: "92", interpolated: false }]
      : [{ begins_at: "2026-12-20", close_price: "100", interpolated: false },
         { begins_at: "2026-12-29", close_price: "104", interpolated: false }],
    buy: async (symbol) => bought.push(symbol),
    isLocked: () => false,
    clock: () => new Date("2026-12-30T15:00:00Z"),
  });
  assert.deepEqual(bought, ["AAPL"]);
  assert.equal(result.results.length, 1);
  state.close();
});
