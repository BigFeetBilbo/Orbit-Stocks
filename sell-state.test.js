import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSellState } from "./sell-state.js";
import { DatabaseSync } from "node:sqlite";

test("daily mode starts OFF, keeps independent settings, and shares duplicate reservations and cap usage", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-two-sells-")), path = join(folder, "state.sqlite");
  let overall, daily;
  try {
    overall = openSellState(path);
    const limits = { takeProfit: 0.04, stopLoss: 0.02 };
    overall.update({ enabled: true, account: "account-1", limits, dailyDollarCapCents: 1000 });
    daily = openSellState(path, { takeProfit: 0.08, stopLoss: 0.03 }, "daily");
    assert.equal(daily.read().enabled, false);
    assert.equal(overall.read().enabled, true);
    const dailyLimits = daily.update({ enabled: true, account: "account-1", dailyDollarCapCents: 1000,
      confirmCostBasis: true, costBasisConfirmation: true }).limits;
    assert.equal(overall.reserve("2026-12-17", "account-1", "NKE", limits, 0, 600, 1000), true);
    assert.equal(daily.reserve("2026-12-17", "account-1", "NKE", dailyLimits, 0, 100, 1000), false);
    assert.equal(daily.reserve("2026-12-17", "account-1", "SLM", dailyLimits, 0, 500, 1000), false);
    assert.equal(daily.reserve("2026-12-17", "account-1", "SLM", dailyLimits, 0, 400, 1000), true);
    daily.update({ enabled: false });
    assert.equal(overall.read().enabled, true);
    daily.close(); daily = openSellState(path, undefined, "daily");
    assert.equal(daily.read().enabled, false);
    assert.deepEqual(daily.read().limits, dailyLimits);
    assert.deepEqual(daily.dailyDollarUsage("2026-12-17", "account-1"), { cents: 1000, unknown: 0 });
    assert.deepEqual(overall.read().limits, limits);
  } finally { overall?.close(); daily?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("daily dollar cap reserves exact estimates across instances and blocks oversized or unknown amounts", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-dollars-"));
  const path = join(folder, "state.sqlite");
  let first, second;
  try {
    first = openSellState(path);
    const { limits } = first.update({ enabled: true, account: "account-1", dailyDollarCapCents: 1000 });
    second = openSellState(path);
    assert.equal(first.reserve("2026-12-17", "account-1", "PWR", limits, 0, 601, 1000), true);
    assert.equal(second.reserve("2026-12-17", "account-1", "CAT", limits, 0, 400, 1000), false);
    assert.equal(second.reserve("2026-12-17", "account-1", "CAT", limits, 0, 399, 1000), true);
    assert.deepEqual(first.dailyDollarUsage("2026-12-17", "account-1"), { cents: 1000, unknown: 0 });
    assert.equal(first.reserve("2026-12-17", "account-1", "MSFT", limits, 0, 1, 1000), false);
    first.close(); first = openSellState(path);
    assert.equal(first.read().dailyDollarCapCents, 1000);
    assert.equal(first.reserve("2026-12-18", "account-1", "MSFT", limits, 0, 1000, 1000), true);
    first.update({ dailyDollarCapCents: 0 });
    assert.equal(second.reserve("2026-12-19", "account-1", "PWR", limits), true);
    first.update({ dailyDollarCapCents: 1000 });
    assert.throws(() => second.reserve("2026-12-19", "account-1", "CAT", limits, 0, 1, 1000), /unknown dollar amounts/);
    assert.throws(() => first.reserve("2026-12-20", "account-1", "CAT", limits, 0, -1, 1000), /estimate is invalid/);
    assert.throws(() => first.reserve("2026-12-20", "account-1", "CAT", limits, 0, null, 1000), /valid dollar estimate/);
    first.update({ dailyDollarCapCents: 2000 });
    assert.equal(second.reserve("2026-12-20", "account-1", "CAT", limits, 0, 1, 1000), false);
    assert.throws(() => first.update({ dailyDollarCapCents: 0.5 }), /Invalid/);
  } finally { first?.close(); second?.close(); rmSync(folder, { recursive: true, force: true }); }
});
test("daily order cap persists, counts reserved requests atomically and resets by day", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-cap-"));
  const path = join(folder, "state.sqlite");
  let first, second;
  try {
    first = openSellState(path);
    const { limits } = first.update({ enabled: true, account: "account-1", dailyOrderCap: 1 });
    second = openSellState(path);
    assert.equal(second.read().dailyOrderCap, 1);
    assert.equal(first.reserve("2026-12-17", "account-1", "PWR", limits, 1), true);
    assert.equal(second.reserve("2026-12-17", "account-1", "CAT", limits, 1), false);
    assert.equal(second.dailyUsage("2026-12-17", "account-1"), 1);
    assert.equal(second.reserve("2026-12-18", "account-1", "CAT", limits, 1), true);
    first.update({ dailyOrderCap: 2 });
    assert.equal(second.reserve("2026-12-17", "account-1", "CAT", limits, 1), false);
    assert.equal(second.reserve("2026-12-17", "account-1", "CAT", limits, 2), true);
    assert.throws(() => first.update({ dailyOrderCap: -1 }), /Invalid/);
    assert.throws(() => first.update({ dailyOrderCap: 1.5 }), /Invalid/);
    first.close(); first = openSellState(path);
    assert.equal(first.dailyUsage("2026-12-17", "account-1"), 2);
    first.update({ dailyOrderCap: 0 });
    assert.equal(first.reserve("2026-12-17", "account-1", "MSFT", limits), true);
  } finally {
    first?.close(); second?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("legacy sell state migration preserves enabled account, thresholds and reservations", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-migrate-"));
  const path = join(folder, "state.sqlite");
  let state;
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE settings (id INTEGER PRIMARY KEY, enabled INTEGER, account TEXT, take_profit REAL, stop_loss REAL);
      INSERT INTO settings VALUES (1, 1, 'account-1', 0.1, 0.04);
      CREATE TABLE reservations (day TEXT, account TEXT, symbol TEXT, PRIMARY KEY(day, account, symbol));
      INSERT INTO reservations VALUES ('2026-12-17', 'account-1', 'PWR');`);
    db.close();
    state = openSellState(path);
    assert.deepEqual(state.read(), { enabled: true, account: "account-1", limits: { takeProfit: 0.1, stopLoss: 0.04 }, dailyOrderCap: 0, dailyDollarCapCents: 0, skipUnusableQuotes: false, costBasisConfirmed: true });
    assert.equal(state.dailyUsage("2026-12-17", "account-1"), 1);
    assert.equal(state.reserve("2026-12-17", "account-1", "PWR", state.read().limits), false);
  } finally { state?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("legacy ON daily settings are paused until the new average-cost rule is explicitly confirmed", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-daily-basis-")), path = join(folder, "state.sqlite");
  let daily;
  try {
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE daily_settings (id INTEGER PRIMARY KEY, enabled INTEGER, account TEXT, take_profit REAL, stop_loss REAL);
      INSERT INTO daily_settings VALUES (1, 1, 'account-1', 0.04, 0.02);`);
    db.close();
    daily = openSellState(path, undefined, "daily");
    const saved = daily.read();
    assert.equal(saved.enabled, true);
    assert.equal(saved.costBasisConfirmed, false);
    assert.deepEqual(saved.limits, { takeProfit: 0.04, stopLoss: 0.02 });
    assert.equal(daily.reserve("2026-12-17", "account-1", "PWR", saved.limits), false);
    assert.throws(() => daily.update({ confirmCostBasis: true }), /Confirm/);
    assert.throws(() => daily.update({ enabled: true, account: "account-1" }), /Confirm/);
    daily.update({ confirmCostBasis: true, costBasisConfirmation: true });
    assert.equal(daily.reserve("2026-12-17", "account-1", "PWR", saved.limits), true);
    daily.close(); daily = openSellState(path, undefined, "daily");
    assert.equal(daily.read().costBasisConfirmed, true);
    assert.equal(daily.read().enabled, true);
    assert.equal(daily.dailyUsage("2026-12-17", "account-1"), 1);
  } finally { daily?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("on and off settings, limits, and reservations persist across connections", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-test-"));
  const path = join(folder, "state.sqlite");
  let state;
  try {
    state = openSellState(path);
    assert.equal(state.read().enabled, false);
    const limits = { takeProfit: 0.1, stopLoss: 0.04 };
    state.update({ enabled: true, account: "account-1", limits });
    assert.equal(state.reserve("2026-12-17", "account-1", "PWR", limits), true);
    state.close();
    state = openSellState(path);
    assert.deepEqual(state.read(), { enabled: true, account: "account-1", limits, dailyOrderCap: 0, dailyDollarCapCents: 0, skipUnusableQuotes: false, costBasisConfirmed: true });
    assert.equal(state.reserve("2026-12-17", "account-1", "PWR", limits), false);
    assert.equal(state.reserve("2026-12-18", "account-1", "PWR", limits), true);
    assert.equal(state.reserve("2026-12-17", "another-account", "CAT", limits), false);
    assert.equal(state.reserve("2026-12-17", "account-1", "CAT", { ...limits, stopLoss: 0.05 }), false);
    state.update({ enabled: false });
    assert.equal(state.reserve("2026-12-17", "account-1", "CAT", limits), false);
    state.close();
    state = openSellState(path);
    assert.equal(state.read().enabled, false);
    assert.deepEqual(state.read().limits, limits);
  } finally {
    state?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("quote policies require confirmation, persist separately, and invalidate old reservations", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-policy-")), path = join(folder, "state.sqlite");
  let overall, daily;
  try {
    overall = openSellState(path);
    daily = openSellState(path, undefined, "daily");
    const limits = overall.update({ enabled: true, account: "account-1" }).limits;
    assert.equal(overall.read().skipUnusableQuotes, false);
    assert.equal(daily.read().skipUnusableQuotes, false);
    assert.throws(() => overall.update({ skipUnusableQuotes: true }), /Confirm/);
    assert.throws(() => overall.update({ skipUnusableQuotes: "true", quotePolicyConfirmed: true }), /Invalid/);
    overall.update({ skipUnusableQuotes: true, quotePolicyConfirmed: true });
    assert.equal(daily.read().skipUnusableQuotes, false);
    assert.equal(overall.reserve("2026-12-17", "account-1", "PWR", limits), false);
    assert.equal(overall.reserve("2026-12-17", "account-1", "PWR", limits, 0, null, 0, true), true);
    assert.throws(() => overall.update({ skipUnusableQuotes: false }), /Confirm/);
    overall.close(); overall = openSellState(path);
    assert.equal(overall.read().skipUnusableQuotes, true);
    overall.update({ skipUnusableQuotes: false, quotePolicyConfirmed: true });
    assert.equal(overall.reserve("2026-12-17", "account-1", "CAT", limits, 0, null, 0, true), false);
    assert.equal(overall.reserve("2026-12-17", "account-1", "CAT", limits), true);
  } finally { overall?.close(); daily?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("multiple processes share off state and atomic duplicate reservations", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-sell-test-"));
  const path = join(folder, "state.sqlite");
  let first, second;
  try {
    first = openSellState(path);
    second = openSellState(path);
    const { limits } = first.update({ enabled: true, account: "account-1" });
    assert.equal(second.reserve("2026-12-17", "account-1", "PWR", limits), true);
    assert.equal(first.reserve("2026-12-17", "account-1", "PWR", limits), false);
    second.update({ enabled: false });
    assert.equal(first.read().enabled, false);
    assert.equal(first.reserve("2026-12-17", "account-1", "CAT", limits), false);
    assert.throws(() => first.update({ enabled: true, account: "" }), /Invalid/);
    assert.equal(second.read().enabled, false);
  } finally {
    first?.close();
    second?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
