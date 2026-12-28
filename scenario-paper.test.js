import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPaperState, createPaperRunner } from "./paper.js";
import { optionMid, volumeSignal } from "./scenario-paper.js";
import { paperEquity } from "./dca.js";

const now = new Date("2026-12-17T16:00:00Z");
const quote = (symbol, price, time = now) => ({ [symbol]: { price, time: time.toISOString() } });
async function withStore(action) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-scenario-"));
  const path = join(dir, "paper.sqlite");
  const state = openPaperState(path);
  try { await action(state, path); } finally { state.close(); rmSync(dir, { recursive: true, force: true }); }
}
function start(state, id) {
  state.selectScenario(id, true, now);
  return state.setEnabled(true).revision;
}

test("grid persists evenly spaced limits, fills touched orders and locks on a breakout", async () => {
  await withStore((state, path) => {
    state.selectScenario("grid-sideways", true, now);
    state.setGridBand(90, 110);
    const revision = state.setEnabled(true).revision;
    state.scenarioCheck("grid-sideways", revision, quote("AAPL", 100), now);
    assert.deepEqual(state.scenarioRuntime("grid-sideways").orders.map(item => item.price), [90, 94, 98, 102, 106]);
    state.scenarioCheck("grid-sideways", revision, quote("AAPL", 98), now);
    assert.ok(state.read().positions[0].microshares > 0);
    assert.ok(state.scenarioRuntime("grid-sideways").orders.some(item => item.action === "sell"));
    const reopened = openPaperState(path);
    try { assert.equal(reopened.scenarioRuntime("grid-sideways").orders.length, 5); } finally { reopened.close(); }
    state.scenarioCheck("grid-sideways", revision, quote("AAPL", 111), now);
    assert.equal(state.read().enabled, false);
    assert.equal(state.scenarioRuntime("grid-sideways").orders.length, 0);
    assert.throws(() => state.setEnabled(true), /review|locked/i);
    state.setGridBand(90, 120);
    const restarted = state.setEnabled(true);
    assert.equal(restarted.enabled, true);
    state.scenarioCheck("grid-sideways", restarted.revision, quote("AAPL", 100), now);
    const sellPrices = state.scenarioRuntime("grid-sideways").orders.map(item => item.price);
    assert.deepEqual(sellPrices, [108, 114, 120]);
  });
});

test("kill switch cancels simulated grid limits and invalidates a stale check", async () => {
  await withStore(state => {
    state.selectScenario("grid-sideways", true, now);
    state.setGridBand(90, 110);
    const revision = state.setEnabled(true).revision;
    state.scenarioCheck("grid-sideways", revision, quote("AAPL", 100), now);
    state.selectScenario("kill-switch", true, now);
    assert.equal(state.scenarioRuntime("grid-sideways").orders.length, 0);
    state.scenarioCheck("grid-sideways", revision, quote("AAPL", 90), now);
    assert.deepEqual(state.read().positions, []);
    assert.equal(state.read().cashCents, 1000000);
    assert.throws(() => state.setEnabled(true), /locked/);
  });
});

test("hedge enforces inverse-only exposure, 15% allocation and a mandatory stop", async () => {
  await withStore(state => {
    const revision = start(state, "bearish-hedge");
    state.scenarioCheck("bearish-hedge", revision, quote("SH", 20), now, { entry: true, exit: false });
    const snapshot = state.read();
    assert.equal(snapshot.positions[0].symbol, "SH");
    const allocation = snapshot.positions[0].microshares * 20 / 10000;
    assert.ok(allocation <= paperEquity(snapshot, quote("SH", 20), now) * 0.15);
    state.scenarioCheck("bearish-hedge", revision, quote("SH", 18), now);
    assert.deepEqual(state.read().positions, []);
    assert.match(state.journal().find(entry => entry.action === "sell").reason, /stop/i);
  });
});

test("hedge applies the $1500 order cap even when 15% allocation permits a larger trade", async () => {
  await withStore((state, path) => {
    const db = new DatabaseSync(path);
    try { db.prepare("UPDATE settings SET cash_cents=2000000 WHERE id=1").run(); } finally { db.close(); }
    const revision = start(state, "bearish-hedge");
    state.scenarioCheck("bearish-hedge", revision, quote("SH", 20), now, { entry: true, exit: false });
    const snapshot = state.read();
    assert.equal(snapshot.positions[0].symbol, "SH");
    assert.ok(snapshot.cashCents >= 1850000, "Total cash spend including the modeled fee must not exceed $1500");
    assert.ok(snapshot.positions[0].cost_cents <= 150000);
  });
});

test("risky sizing is capped at 25% and daily loss halts further entries", async () => {
  await withStore(state => {
    assert.throws(() => state.selectScenario("high-spender", false), /Confirm/);
    const revision = start(state, "high-spender");
    state.scenarioCheck("high-spender", revision, quote("AAPL", 100), now, { entry: true, exit: false });
    const snapshot = state.read();
    assert.ok(snapshot.positions[0].microshares * 100 / 10000 <= paperEquity(snapshot, quote("AAPL", 100), now) * 0.25);
    state.scenarioCheck("high-spender", revision, quote("AAPL", 90), now);
    assert.deepEqual(state.read().positions, []);
    assert.equal(state.scenarioRuntime("high-spender").haltedDay, "2026-12-17");
    const cash = state.read().cashCents;
    const later = new Date(now.getTime() + 600000);
    state.scenarioCheck("high-spender", revision, quote("AAPL", 100, later), later, { entry: true, exit: false });
    assert.equal(state.read().cashCents, cash);
  });
});

test("risky trader checks no more frequently than every five minutes", async () => {
  await withStore(state => {
    const revision = start(state, "high-spender");
    state.scenarioCheck("high-spender", revision, quote("AAPL", 100), now, { entry: false, exit: false });
    const early = new Date(now.getTime() + 299000);
    assert.equal(state.scenarioCheck("high-spender", revision, quote("AAPL", 100, early), early).needsSignal, false);
    const due = new Date(now.getTime() + 300000);
    assert.equal(state.scenarioCheck("high-spender", revision, quote("AAPL", 100, due), due).needsSignal, true);
  });
});

test("theoretical option requires collateral, skips earnings week and settles only at expiry", async () => {
  await withStore((state, path) => {
    const revision = start(state, "options-income");
    state.scenarioCheck("options-income", revision, quote("KO", 70), now, { volatility: 0.3, earningsWeek: true });
    assert.equal(state.scenarioRuntime("options-income").option, null);
    const tomorrow = new Date("2026-12-18T16:00:00Z");
    state.scenarioCheck("options-income", revision, quote("KO", 70, tomorrow), tomorrow, { volatility: 0.3, earningsWeek: false });
    const contract = state.scenarioRuntime("options-income").option;
    assert.equal(contract.type, "put");
    assert.equal(contract.strike, 66);
    assert.equal(state.read().positions.length, 0);
    const reopened = openPaperState(path);
    try { assert.deepEqual(reopened.scenarioRuntime("options-income").option, contract); } finally { reopened.close(); }
    state.selectScenario("trend-rider", true);
    assert.throws(() => state.setEnabled(true), /open simulated option/i);
    const restarted = start(state, "options-income");
    const afterExpiry = new Date("2027-01-25T16:00:00Z");
    state.scenarioCheck("options-income", restarted, quote("KO", 60, afterExpiry), afterExpiry);
    assert.equal(state.scenarioRuntime("options-income").option, null);
    assert.equal(state.read().positions[0].microshares, 100000000);
  });
});

test("option contract never opens without sufficient cash and theoretical prices have expiry payoff", async () => {
  await withStore(state => {
    const revision = start(state, "options-income");
    state.scenarioCheck("options-income", revision, quote("KO", 200), now, { volatility: 0.3, earningsWeek: false });
    assert.equal(state.scenarioRuntime("options-income").option, null);
    assert.equal(state.read().cashCents, 1000000);
  });
  assert.equal(optionMid(90, 100, 0, 0.3, "put"), 10);
  assert.equal(optionMid(110, 100, 0, 0.3, "call"), 10);
  assert.ok(optionMid(100, 100, 35, 0.3, "call") > 0);
});

test("volume hedge trigger requires both negative momentum and high historical volume", () => {
  const bars = Array.from({ length: 35 }, (_, i) => ({ close: 150 - i, high: 151 - i, volume: i === 34 ? 200 : 100 }));
  assert.equal(volumeSignal(bars).entry, true);
  bars[34].volume = 100;
  assert.equal(volumeSignal(bars).entry, false);
  assert.throws(() => volumeSignal(bars.map(bar => ({ ...bar, volume: null }))), /volume/);
});

test("extended scheduler requests only public data and never order/account tools", async () => {
  await withStore(state => assert.throws(() => start(state, "grid-sideways"), /grid price band/));
  await withStore(async state => {
    state.selectScenario("grid-sideways", true, now); state.setGridBand(90, 110); state.setEnabled(true);
    const calls = [];
    const client = { async callTool(request) {
      calls.push(request.name);
      return { structuredContent: { results: [{ symbol: "AAPL", quote: { state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() } }] } };
    } };
    const run = createPaperRunner({ state, getClient: () => client, decide: () => { throw new Error("No cloud expected"); }, clock: () => now });
    await run();
    assert.deepEqual(calls, ["get_equity_quotes"]);
    assert.equal(state.scenarioRuntime("grid-sideways").orders.length, 5);
  });

});

function optionsClient(calendar, inspect = () => {}) {
  const dates = [];
  for (let day = new Date("2026-12-16T00:00:00Z"); dates.length < 40; day.setUTCDate(day.getUTCDate() - 1)) {
    if (![0, 6].includes(day.getUTCDay())) dates.unshift(day.toISOString().replace(".000Z", "Z"));
  }
  return { async callTool(request) {
    if (request.name === "get_equity_quotes") return { structuredContent: { results: [
      { symbol: "KO", quote: { state: "active", has_traded: true, bid_price: "70", venue_bid_time: now.toISOString() } },
    ] } };
    if (request.name === "get_equity_historicals") return { structuredContent: { results: [
      { symbol: "KO", interval: "day", bars: dates.map((date, i) => ({ begins_at: date, close_price: 70 + i % 3, high_price: 73, volume: 1000 })) },
    ] } };
    assert.equal(request.name, "get_earnings_calendar");
    inspect(request.arguments);
    return { structuredContent: calendar };
  } };
}

test("options screening excludes an earlier announcement in the same Monday-Sunday week", async () => {
  await withStore(async state => {
    start(state, "options-income");
    let earningsArgs;
    const client = optionsClient({ results: [{ symbol: "KO", report_date: "2026-12-15" }] }, args => { earningsArgs = args; });
    await createPaperRunner({ state, getClient: () => client, decide: () => assert.fail("No cloud inference"), clock: () => now })();
    assert.deepEqual(earningsArgs, { symbols: ["KO"], start_date: "2026-12-14", end_date: "2026-12-20" });
    assert.equal(state.scenarioRuntime("options-income").option, null);
    assert.equal(state.read().cashCents, 1000000);
  });
});

test("missing earnings calendar fails closed without opening an option", async () => {
  await withStore(async state => {
    start(state, "options-income");
    const client = optionsClient({});
    await createPaperRunner({ state, getClient: () => client, decide: () => assert.fail("No cloud inference"), clock: () => now })();
    assert.equal(state.scenarioRuntime("options-income").option, null);
    assert.match(state.scenarioRuntime("options-income").error, /calendar unavailable/);
    assert.equal(state.read().cashCents, 1000000);
  });
});
