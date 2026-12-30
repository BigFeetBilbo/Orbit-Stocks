import test from "node:test";
import assert from "node:assert/strict";
import { validateCaps, openAutoBotState, runAutoBotCycle } from "./auto-bot.js";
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
  assert.deepEqual(spent, [5, 5, 2]);
  assert.equal(state.spentToday(new Date("2026-12-30T15:00:00Z")).spentCents, 1200);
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
