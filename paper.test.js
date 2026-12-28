import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createPaperRunner, guardOrderSubmission, openPaperState, paperDay, usablePaperQuotes, validPaperDecision, paperReviewContext, paperHistory } from "./paper.js";
import { openSellState } from "./sell-state.js";
import { paperDecision } from "./assistant.js";
import { TRADING_SCENARIOS } from "./tradingScenarios.js";
import { runCheck } from "./autosell.js";
import { buyOne, newBuyState } from "./trade.js";
import { DCA_SYMBOLS } from "./dca.js";

const now = new Date("2026-12-17T15:00:00Z");
const quotes = { AAPL: { price: 100, time: now.toISOString() } };
const buy = { action: "buy", symbol: "AAPL", dollarsCents: 10000, reason: "Test thesis" };
function historyResponse(symbols) {
  return { structuredContent: { results: symbols.map(symbol => ({ symbol, interval: "day",
    bars: Array.from({ length: 35 }, (_, index) => ({ begins_at: `${new Date(now.getTime() - (35 - index) * 86400000).toISOString().slice(0, 10)}T00:00:00Z`,
      close_price: 100 + index, high_price: 101 + index, volume: 1000, interpolated: false })) })) } };
}

function withStore(action) {
  const folder = mkdtempSync(join(tmpdir(), "orbit-paper-test-"));
  const path = join(folder, "paper.sqlite");
  const store = openPaperState(path);
  try { action(store, path); } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
}

test("rechecking a completed HOLD preserves evidence and cannot replay a traded or failed day", () => {
  withStore(store => {
    store.enableFullControl(true, now);
    store.finish(store.claim(paperDay(now), now), { action: "hold", reason: "Snapshot insufficient" }, quotes, now);
    assert.equal(store.dailyDecision(paperDay(now)).reason, "Snapshot insufficient");
    assert.throws(() => store.recheckHold(false, now), /Confirm/);
    store.recheckHold(true, now);
    assert.equal(store.dailyDecision(paperDay(now)), null);
    assert.ok(store.journal().some(entry => entry.reason.includes("Snapshot insufficient")));
    const claim = store.claim(paperDay(now), now);
    assert.throws(() => store.recheckHold(true, now), /active runs/);
    store.finish(claim, [buy], quotes, now);
    assert.throws(() => store.recheckHold(true, now), /cannot be replayed/);
    store.reset(true); store.enableFullControl(true, now);
    const failed = store.claim(paperDay(now), now);
    store.fail(failed.day, "Missing history", now, failed.revision);
    assert.throws(() => store.recheckHold(true, now), /cannot be replayed/);
  });
});

test("paper AI history requires completed, fresh bars and reports missing data", async () => {
  const client = { async callTool({ arguments: args }) { return historyResponse(args.symbols); } };
  const history = await paperHistory(client, now, ["AAPL"]);
  assert.equal(history.AAPL.lastCompletedDay, "2026-12-16");
  assert.equal(history.AAPL.closes.length, 35);
  assert.ok(history.AAPL.tenSessionChangePct > 0);
  await assert.rejects(paperHistory({ async callTool() { return { structuredContent: { results: [] } }; } }, now, ["AAPL"]), /incomplete/);
});

test("journal sequence saves real paper evidence, survives reset and never bypasses kill or confirmation", () => {
  withStore((store, path) => {
    assert.throws(() => store.buildSequence(now), /Not enough/);
    store.enableFullControl(true, now);
    for (let day = 1; day <= 3; day++) {
      store.finish(store.claim(`2026-12-${day + 20}`, now), buy, quotes, now);
      store.finish(store.claim(`2026-12-${day + 24}`, now), { ...buy, action: "sell", dollarsCents: 11000 },
        { AAPL: { price: 110, time: now.toISOString() } }, now);
    }
    assert.throws(() => store.buildSequence(now), /Stop paper/);
    store.setEnabled(false);
    const snapshot = store.buildSequence(now);
    assert.equal(snapshot.candidates[0].symbol, "AAPL");
    store.reset(true);
    assert.deepEqual(store.read().sequence, snapshot);
    assert.equal(store.read().sequenceEnabled, false);
    assert.throws(() => store.enableSequence(false, now), /Confirm/);
    store.enableSequence(true, now);
    assert.equal(store.read().sequenceEnabled, true);
    const reopened = openPaperState(path);
    try { assert.equal(reopened.read().sequenceEnabled, true); assert.deepEqual(reopened.read().sequence, snapshot); }
    finally { reopened.close(); }
    store.enableFullControl(true, now);
    assert.equal(store.read().sequenceEnabled, false);
    assert.deepEqual(store.read().sequence, snapshot);
    store.selectScenario("kill-switch", true, now);
    assert.throws(() => store.enableSequence(true, now), /Kill Switch/);
  });
});

test("saved sequence executes once daily with public quotes and no AI or broker order tools", async () => {
  const store = openPaperState(":memory:");
  try {
    store.enableFullControl(true, now);
    for (let index = 1; index <= 3; index++) {
      store.finish(store.claim(`2026-11-0${index}`, now), buy, quotes, now);
      store.finish(store.claim(`2026-11-1${index}`, now), { ...buy, action: "sell", dollarsCents: 11000 },
        { AAPL: { price: 110, time: now.toISOString() } }, now);
    }
    store.setEnabled(false); store.buildSequence(now); store.reset(true); store.enableSequence(true, now);
    const calls = [];
    const client = { async callTool({ name, arguments: args }) {
      calls.push(name);
      if (name !== "get_equity_quotes") throw Error("No order tool allowed");
      return { structuredContent: { results: args.symbols.map(symbol => ({
        symbol, quote: { state: "active", has_traded: true, bid_price: 100, venue_bid_time: now.toISOString() },
      })) } };
    } };
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { throw Error("Sequence must not call AI"); } });
    await run(); await run();
    assert.equal(store.read().positions[0].symbol, "AAPL");
    assert.equal(store.read().cashCents, 900000);
    assert.deepEqual(calls, ["get_equity_quotes", "get_equity_quotes"]);
    assert.equal(store.dailyStatus(paperDay(now)), "complete");
  } finally { store.close(); }
});

test("confirmed paper reset starts a fresh experiment without re-arming the real kill switch", () => {
  withStore((store, path) => {
    store.enableFullControl(true, now);
    const old = store.claim("2026-12-17", now);
    store.finish(old, buy, quotes, now);
    assert.throws(() => store.reset(false), /Confirm/);
    store.reset(true);
    assert.equal(store.read().cashCents, 1000000);
    assert.deepEqual(store.read().positions, []);
    assert.deepEqual(store.journal(), []);
    assert.equal(store.realizedCents(), 0);
    assert.equal(store.read().enabled, false);
    assert.equal(store.read().fullFunds, false);
    store.enableFullControl(true, now);
    const fresh = store.claim("2026-12-17", now);
    assert.ok(fresh);
    assert.throws(() => store.finish(old, buy, quotes, now), /no longer active/);
    store.fail(old.day, "Late old failure", now, old.revision);
    assert.equal(store.dailyStatus(fresh.day), "running");
    store.finish(fresh, buy, quotes, now);
    store.selectScenario("kill-switch", true, now);
    const epoch = store.read().killRevision;
    store.reset(true);
    assert.equal(store.read().scenarioLocked, true);
    assert.equal(store.read().killRevision, epoch);
    assert.throws(() => store.enableFullControl(true, now), /Kill Switch/);
    const reopened = openPaperState(path);
    try { assert.equal(reopened.read().cashCents, 1000000); assert.equal(reopened.read().scenarioLocked, true); }
    finally { reopened.close(); }
  });
});

test("full-control paper AI uses all virtual cash across stocks and can reinvest preceding sales", () => {
  withStore(store => {
    assert.throws(() => store.enableFullControl(false, now), /Confirm/);
    store.selectScenario("mean-reversion", true);
    store.enableFullControl(true, now);
    assert.equal(store.read().selectedScenario, null);
    const prices = { ...quotes, MSFT: quotes.AAPL, KO: quotes.AAPL };
    store.finish(store.claim("2026-12-17", now), [
      { ...buy, dollarsCents: 500000 }, { ...buy, symbol: "MSFT", dollarsCents: 500000 },
    ], prices, now);
    assert.equal(store.read().cashCents, 0);
    assert.equal(store.read().positions.length, 2);
    assert.equal(store.claim("2026-12-17", now), null);
    store.finish(store.claim("2026-12-18", now), [
      { ...buy, action: "sell", dollarsCents: 500000 },
      { ...buy, symbol: "KO", dollarsCents: 250000 },
      { ...buy, symbol: "MSFT", dollarsCents: 250000 },
    ], prices, now);
    assert.equal(store.read().cashCents, 0);
    assert.deepEqual(store.read().positions.map(item => item.symbol), ["KO", "MSFT"]);
    assert.equal(store.journal().filter(item => item.action === "buy").length, 4);
    assert.equal(store.realizedCents(), 0);
  });
});

test("paper multi-stock plans roll back every trade if a later action is invalid", () => {
  withStore(store => {
    store.setEnabled(true);
    const first = store.claim("2026-12-17", now);
    assert.throws(() => store.finish(first, [buy], quotes, now), /full-control/);
    store.enableFullControl(true, now);
    store.reset(true);
    store.enableFullControl(true, now);
    const claim = store.claim("2026-12-17", now);
    const prices = { ...quotes, MSFT: quotes.AAPL };
    assert.throws(() => store.finish(claim, [
      { ...buy, dollarsCents: 400000 }, { ...buy, symbol: "MSFT", dollarsCents: 700000 },
    ], prices, now), /Invalid paper decision|cash/);
    assert.equal(store.read().cashCents, 1000000);
    assert.equal(store.read().positions.length, 0);
    assert.equal(store.journal().length, 1);
    assert.equal(store.dailyStatus(claim.day), "running");
    assert.throws(() => store.finish(claim, [buy, { ...buy, symbol: "MSFT" }],
      { ...prices, MSFT: { price: 100, time: "2020-01-01" } }, now), /stale/);
    assert.equal(store.read().positions.length, 0);
    assert.throws(() => store.finish(claim, Array(11).fill(buy), prices, now), /1-10/);
  });
});

test("full-control scheduler applies a daily AI multi-stock plan with public history and quotes", async () => {
  const store = openPaperState(":memory:");
  try {
    store.enableFullControl(true, now);
    const calls = [];
    const client = { async callTool({ name, arguments: args }) {
      calls.push(name);
      if (name === "get_equity_historicals") return historyResponse(args.symbols);
      return { structuredContent: { results: args.symbols.map(symbol => ({
        symbol, quote: { state: "active", has_traded: true, bid_price: 100, venue_bid_time: now.toISOString() },
      })) } };
    } };
    let context;
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async value => { context = value; return [{ ...buy, dollarsCents: 500000 }, { ...buy, symbol: "MSFT", dollarsCents: 500000 }]; } });
    await run(); await run();
    assert.equal(store.read().cashCents, 0);
    assert.equal(store.read().positions.length, 2);
    assert.equal(context.fullFictionalFunds, true);
    assert.equal(context.maxDecisions, 10);
    assert.equal(context.history.AAPL.closes.length, 35);
    assert.equal(context.history.AAPL.lastClose, 134);
    assert.deepEqual(calls, ["get_equity_quotes", "get_equity_historicals", "get_equity_quotes"]);
  } finally { store.close(); }
});

test("paper liquidation recovers an incompatible profile without resetting funds, journal or daily claims", () => {
  withStore(store => {
    store.selectScenario("conservative-dca", true); store.setEnabled(true);
    const prices = Object.fromEntries(DCA_SYMBOLS.map(symbol => [symbol, quotes.AAPL]));
    store.finish(store.claim("2026-12-17", now), { ...buy, symbol: "VTI" }, prices, now);
    store.selectScenario("high-spender", true);
    assert.throws(() => store.setEnabled(true), /empty paper/);
    const snapshot = store.setEnabled(false);
    assert.throws(() => store.liquidateHoldings(snapshot.revision, {}, true, now), /Fresh/);
    assert.equal(store.read().positions.length, 1);
    const sold = store.liquidateHoldings(snapshot.revision, { VTI: quotes.AAPL }, true, now);
    assert.equal(sold.cashCents, 1000000);
    assert.equal(sold.enabled, false);
    assert.equal(sold.positions.length, 0);
    assert.ok(store.journal().some(entry => entry.reason.includes("fictional liquidation")));
    assert.equal(store.dailyStatus("2026-12-17"), "complete");
    store.setEnabled(true);
    assert.equal(store.read().selectedScenario, "high-spender");
  });
});
test("paper account persists simulated buy, sell, realized return and journal", () => {
  withStore((store, path) => {
    assert.equal(store.read().enabled, false);
    assert.equal(store.read().cashCents, 1_000_000);
    store.setEnabled(true);
    const first = store.claim("2026-12-17", now);
    store.finish(first, buy, quotes, now);
    assert.equal(store.read().cashCents, 990000);
    assert.equal(store.read().positions[0].microshares, 1_000_000);
    assert.equal(store.claim("2026-12-17", now), null);
    const second = store.claim("2026-12-18", now);
    store.finish(second, { action: "sell", symbol: "AAPL", dollarsCents: 11000, reason: "Exit" },
      { AAPL: { price: 110, time: now.toISOString() } }, now);
    assert.equal(store.read().cashCents, 1001000);
    assert.equal(store.read().positions.length, 0);
    assert.equal(store.realizedCents(), 1000);
    const reopened = openPaperState(path);
    try { assert.equal(reopened.journal()[0].reason, "Exit"); assert.equal(reopened.read().enabled, true); }
    finally { reopened.close(); }
  });
});

test("full fictional funds needs confirmation, stops stale decisions, persists and preserves Auto Sell", () => {
    withStore((store, path) => {
      const sell = openSellState(join(path, "..", "sell.sqlite"));
      try {
        sell.update({ enabled: true, account: "fictional-test-account" });
        const before = sell.read();
        assert.equal(store.read().fullFunds, false);
        assert.throws(() => store.setFullFunds(true, false), /Confirm/);
        store.setEnabled(true);
        const claim = store.claim("2026-12-17", now);
        store.setFullFunds(true, true, now);
        assert.equal(store.read().enabled, false);
        assert.throws(() => store.finish(claim, buy, quotes, now), /no longer active/);
        assert.equal(store.journal()[0].status, "failed");
        const reopened = openPaperState(path);
        try { assert.equal(reopened.read().fullFunds, true); assert.equal(reopened.read().enabled, false); }
        finally { reopened.close(); }
        store.selectScenario("mean-reversion", true);
        store.setEnabled(true);
        assert.equal(store.read().enabled, true);
        assert.deepEqual(sell.read(), before);
        store.setFullFunds(false, false, now);
        assert.equal(store.read().enabled, false);
        store.selectScenario("kill-switch", true);
        assert.throws(() => store.setFullFunds(true, true), /Re-arm/);
        assert.deepEqual(sell.read(), before);
      } finally { sell.close(); }
    });
  });

test("confirmed paper funding allows more than $250 but rejects overspending and overselling", () => {
    withStore(store => {
      store.setEnabled(true);
      const first = store.claim("2026-12-17", now);
      assert.throws(() => store.finish(first, { ...buy, dollarsCents: 100000 }, quotes, now), /Invalid paper decision/);
      store.setFullFunds(true, true, now);
      store.setEnabled(true);
      const claim = store.claim("2026-12-18", now);
      assert.throws(() => store.finish(claim, { ...buy, dollarsCents: 1000001 }, quotes, now), /Invalid paper decision/);
      store.finish(claim, { ...buy, dollarsCents: 1000000 }, quotes, now);
      assert.equal(store.read().cashCents, 0);
      assert.equal(store.read().positions[0].microshares, 100000000);
      const exit = store.claim("2026-12-19", now);
      assert.throws(() => store.finish(exit, { ...buy, action: "sell", dollarsCents: 1000001 }, quotes, now), /Invalid paper decision/);
      store.finish(exit, { ...buy, action: "sell", dollarsCents: 1000000 }, quotes, now);
      assert.equal(store.read().positions.length, 0);
      assert.equal(store.read().cashCents, 1000000);
    });
  });

test("full fictional funds preserves DCA position cap and Trend modeled risk cap", () => {
    withStore(store => {
      store.setFullFunds(true, true);
      store.selectScenario("conservative-dca", true);
      store.setEnabled(true);
      const prices = Object.fromEntries(DCA_SYMBOLS.map(symbol => [symbol, quotes.AAPL]));
      const claim = store.claim("2026-12-17", now);
      assert.throws(() => store.finish(claim, { ...buy, symbol: "VTI", dollarsCents: 100001 }, prices, now), /10%/);
      store.finish(claim, { ...buy, symbol: "VTI", dollarsCents: 100000 }, prices, now);
      assert.equal(store.read().positions[0].cost_cents, 100000);
    });
    withStore(store => {
      store.setFullFunds(true, true);
      store.selectScenario("trend-rider", true);
      store.setEnabled(true);
      store.trendCheck(store.read().revision, quotes, now, true);
      const spent = store.read().positions[0].cost_cents;
      assert.ok(spent > 25000);
      assert.ok(spent * 0.08 <= 1000000 * 0.05);
      assert.ok(store.read().cashCents >= 0);
    });
  });

test("paper review context allowlists fictional fields, excludes account details and bounds journal", () => {
    const state = { cashCents: 999000, fullFunds: true, selectedScenario: null,
      account: "DO-NOT-SEND", positions: [{ symbol: "AAPL", microshares: 1000000, cost_cents: 10000, account: "DO-NOT-SEND" }] };
    const journal = Array.from({ length: 40 }, () => ({ day: "2026-12-17", status: "complete", action: "hold",
      reason: "Wait", error: "DO-NOT-SEND", account: "DO-NOT-SEND" }));
    const context = paperReviewContext(state, journal, 1000);
    assert.equal(context.recentJournal.length, 30);
    assert.equal(context.realizedDollars, 10);
    assert.equal(JSON.stringify(context).includes("DO-NOT-SEND"), false);
  });

test("full-fund AI decisions see completed journal and can sell all holdings with zero cash", async () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-paper-full-"));
    const store = openPaperState(join(folder, "paper.sqlite"));
    try {
      store.setFullFunds(true, true);
      store.setEnabled(true);
      store.finish(store.claim("2026-12-16", now), { ...buy, dollarsCents: 1000000 }, quotes, now);
      const calls = [];
      const client = { async callTool(request) {
        calls.push(request.name);
        if (request.name === "get_equity_historicals") return historyResponse(request.arguments.symbols);
        return { structuredContent: { results: [{ symbol: "AAPL", quote: { state: "active", has_traded: true,
          bid_price: "100", venue_bid_time: now.toISOString() } }] } };
      } };
      const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
        decide: async context => {
          assert.equal(context.fullFictionalFunds, true);
          assert.equal(context.maxTradeDollars, 0);
          assert.equal(context.sellLimitsCents.AAPL, 1000000);
          assert.equal(context.recentJournal[0].reason, buy.reason);
          return { ...buy, action: "sell", dollarsCents: 1000000 };
        } });
      await run();
      assert.equal(store.read().positions.length, 0);
      assert.deepEqual(calls, ["get_equity_quotes", "get_equity_historicals", "get_equity_quotes"]);
    } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("full-funds liquidation removes fractional shares without a rounding remainder", () => {
  withStore(store => {
    store.setFullFunds(true, true);
    store.setEnabled(true);
    const prices = { AAPL: { price: 103.77, time: now.toISOString() } };
    store.finish(store.claim("2026-12-17", now), { ...buy, dollarsCents: 50000 }, prices, now);
    const before = store.read();
    const value = Math.floor(before.positions[0].microshares * prices.AAPL.price / 10000);
    store.finish(store.claim("2026-12-18", now), { ...buy, action: "sell", dollarsCents: value }, prices, now);
    assert.equal(store.read().positions.length, 0);
    assert.equal(store.read().cashCents, before.cashCents + value);
  });
});

test("stop during an AI run or invalid decisions cannot change simulated funds", () => {
  withStore(store => {
    store.setEnabled(true);
    const run = store.claim("2026-12-17", now);
    store.setEnabled(false);
    store.setEnabled(true);
    assert.throws(() => store.finish(run, buy, quotes, now), /stopped or changed/);
    store.fail(run.day, "Stopped", now);
    assert.equal(store.read().cashCents, 1_000_000);
    assert.equal(store.journal()[0].status, "failed");
    assert.equal(store.claim(run.day, now), null);
    assert.equal(validPaperDecision({ ...buy, dollarsCents: 25001 }, quotes), false);
    assert.equal(validPaperDecision({ ...buy, symbol: "XXXX" }, quotes), false);
    assert.equal(validPaperDecision({ ...buy, dollarsCents: 1.1 }, quotes), false);
    assert.equal(validPaperDecision({ action: "hold", reason: "Wait" }, quotes), true);
  });
});

test("atomic claims prevent multiple instances from simulating the same day", () => {
  withStore((store, path) => {
    store.setEnabled(true);
    const other = openPaperState(path);
    try {
      assert.ok(store.claim("2026-12-17", now));
      assert.equal(other.claim("2026-12-17", now), null);
    } finally { other.close(); }
  });
});

test("market quotes require fresh active supported prices and eastern date", () => {
  const response = { results: [
    { symbol: "AAPL", quote: { state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() } },
    { symbol: "PWR", quote: { state: "active", has_traded: true, bid_price: "30", venue_bid_time: "2026-12-17T14:00:00Z" } },
  ] };
  assert.deepEqual(Object.keys(usablePaperQuotes(response, now)), ["AAPL"]);
  assert.throws(() => usablePaperQuotes({ results: [] }, now), /No fresh/);
  assert.equal(paperDay(new Date("2026-12-18T02:00:00Z")), "2026-12-17");
});

test("stale execution quotes and selling unowned shares cannot change the account", () => {
  withStore(store => {
    store.setEnabled(true);
    const first = store.claim("2026-12-17", now);
    assert.throws(() => store.finish(first, buy, quotes, new Date(now.getTime() + 60_001)), /stale/);
    assert.throws(() => store.finish(first, { ...buy, action: "sell" }, quotes, now), /exceeds/);
    assert.equal(store.read().cashCents, 1_000_000);
    assert.equal(store.read().positions.length, 0);
  });
});

test("expired runs remain failed and cannot mutate funds after a restart", () => {
  withStore((store, path) => {
    store.setEnabled(true);
    const claim = store.claim("2026-12-17", now);
    const next = new Date(now.getTime() + 301_000);
    const reopened = openPaperState(path);
    try {
      reopened.markInterrupted(next);
      assert.equal(reopened.journal()[0].status, "failed");
      assert.throws(() => store.finish(claim, buy, quotes, next), /no longer active/);
      assert.equal(reopened.read().cashCents, 1_000_000);
      assert.equal(reopened.claim("2026-12-17", next), null);
    } finally { reopened.close(); }
  });
});

test("scheduler uses only quote tools and fictional context, once per day", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-paper-runner-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    store.setEnabled(true);
    const calls = [];
    const client = { async callTool(request) {
      calls.push(request.name);
      return { structuredContent: { results: [
        { symbol: "AAPL", quote: { state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() } },
      ] } };
    } };
    let seen;
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async context => { seen = context; return buy; } });
    await run();
    await run();
    assert.deepEqual(calls, ["get_equity_quotes", "get_equity_quotes"]);
    assert.deepEqual(seen.positions, []);
    assert.equal(seen.cashDollars, 10000);
    assert.deepEqual(seen.recentJournal, []);
    assert.equal(store.read().cashCents, 990000);
    assert.equal(store.journal()[0].status, "complete");
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("stopping an in-flight decision prevents the simulated trade", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-paper-runner-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    store.setEnabled(true);
    const client = { async callTool() { return { structuredContent: { results: [
      { symbol: "AAPL", quote: { state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() } },
    ] } }; } };
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { store.setEnabled(false); return buy; } });
    await run();
    assert.equal(store.read().cashCents, 1_000_000);
    assert.equal(store.journal()[0].status, "failed");
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("paper AI request uses mock cloud and handles billing errors", async () => {
  const context = { simulated: true, positions: [], recentJournal: [] };
  let payload;
  const options = { getKey: async () => "test-key", fetchImpl: async (url, request) => {
    payload = JSON.parse(request.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(buy) } }] }) };
  } };
  assert.deepEqual(await paperDecision(context, options), buy);
  assert.deepEqual(JSON.parse(payload.messages[1].content), context);
  await paperDecision({ ...context, fullFictionalFunds: true }, options);
  assert.match(payload.messages[0].content, /JSON array/);
  assert.match(payload.messages[0].content, /preceding simulated sale proceeds/);
  await assert.rejects(paperDecision(context, { getKey: options.getKey, fetchImpl: async () => ({ status: 402, ok: false }) }), /402/);
});

test("scenario selection persists exact parameters and requires a separate paper start", () => {
  const expected = {
    "conservative-dca": { maxPositionPct: 10, leveragePct: 0, drawdownPausePct: 15 },
    "options-income": { maxSpreadPct: 5, optionsMode: "Covered calls / cash-secured puts" },
    "trend-rider": { trailingStopPct: 8, riskPerTradePct: 5, dailyLossCapPct: 2 },
    "mean-reversion": { stopRequired: true, shortingAllowed: false },
    "grid-sideways": { rebalanceFrequency: "Each grid fill" },
    "bearish-hedge": { maxPositionPct: 15, stopRequired: true, shortingAllowed: true },
    "high-spender": { maxPositionPct: 25, dailyLossCapPct: 2 },
    "kill-switch": { maxPositionPct: 0, rebalanceFrequency: "Halted" },
  };
  assert.equal(TRADING_SCENARIOS.length, 8);
  withStore((store, path) => {
    for (const [id, fields] of Object.entries(expected)) {
      const state = store.selectScenario(id, true, now);
      assert.equal(state.selectedScenario, id);
      assert.equal(state.enabled, false);
      const profile = TRADING_SCENARIOS.find(scenario => scenario.id === state.selectedScenario);
      for (const [field, value] of Object.entries(fields)) assert.deepEqual(profile.parameters[field], value, `${id}.${field}`);
      if (id === "grid-sideways") store.setGridBand(90, 110);
      if (id !== "kill-switch") assert.equal(store.setEnabled(true).enabled, true);
      else assert.throws(() => store.setEnabled(true), /kill switch is locked/i);
      const reopened = openPaperState(path);
      try { assert.equal(reopened.read().selectedScenario, id); }
      finally { reopened.close(); }
      store.rearmScenario();
    }
    assert.throws(() => store.selectScenario("high-spender", false, now), /Confirm/);
    assert.throws(() => store.selectScenario("missing", true, now), /Unknown/);
  });
});

test("paper kill switch cancels an in-flight run and requires explicit re-arm", () => {
  withStore((store, path) => {
    store.setEnabled(true);
    const run = store.claim("2026-12-17", now);
    store.selectScenario("kill-switch", true, now);
    const other = openPaperState(path);
    try {
      assert.equal(other.read().scenarioLocked, true);
      assert.equal(other.journal()[0].status, "failed");
      assert.throws(() => other.setEnabled(true), /locked/);
      assert.throws(() => other.selectScenario("trend-rider", true, now), /Re-arm/);
      assert.throws(() => store.finish(run, buy, quotes, now), /no longer active/);
      assert.equal(store.read().cashCents, 1_000_000);
      other.rearmScenario();
      assert.equal(other.read().enabled, false);
      assert.equal(other.setEnabled(true).enabled, true);
    } finally { other.close(); }
  });
});

test("grid bands validate and survive reopening without enabling trading", () => {
  withStore((store, path) => {
    store.selectScenario("grid-sideways", true, now);
    assert.throws(() => store.setGridBand(100, 99), /higher upper band/);
    store.setGridBand(100, 120);
    const reopened = openPaperState(path);
    try {
      assert.equal(reopened.read().gridBand.lower_band, 100);
      assert.equal(reopened.read().gridBand.upper_band, 120);
      assert.equal(reopened.read().enabled, false);
    } finally { reopened.close(); }
  });
});

test("kill switch blocks broker submissions even if an old request resumes after re-arming", () => {
  withStore((store, path) => {
    const calls = [];
    const send = (name, args) => { calls.push(name); return args; };
    const pending = guardOrderSubmission(store, send);
    pending("get_equity_quotes", {});
    const other = openPaperState(path);
    try {
      other.selectScenario("kill-switch", true, now);
      assert.throws(() => pending("place_equity_order", {}), /kill switch/);
      other.rearmScenario();
      assert.throws(() => pending("place_equity_order", {}), /kill switch/);
      guardOrderSubmission(store, send)("place_equity_order", {});
      assert.deepEqual(calls, ["get_equity_quotes", "place_equity_order"]);
    } finally { other.close(); }
  });
});

test("kill switch prevents pending dashboard buy and Auto Sell checks from placing orders", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-kill-test-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    const calls = [];
    const quote = { symbol: "PWR", state: "active", has_traded: true, bid_price: "11", venue_bid_time: now.toISOString() };
    const data = {
      get_accounts: { accounts: [{ agentic_allowed: true, account_number: "test-account" }] },
      get_portfolio: { buying_power: { buying_power: "1000" } },
      get_equity_positions: { positions: [{ symbol: "PWR", average_buy_price: "10", shares_available_for_sells: "1" }] },
      get_equity_orders: { orders: [] },
      get_equity_quotes: { results: [{ symbol: "PWR", quote }] },
    };
    const broker = async name => {
      calls.push(name);
      if (name === "get_equity_quotes") store.selectScenario("kill-switch", true, now);
      return { structuredContent: data[name] };
    };
    await assert.rejects(runCheck(guardOrderSubmission(store, broker), { day: null, submitted: new Set() }, true, now, () => {},
      undefined, { expectedAccount: "test-account", reserve: () => true }), /kill switch/);
    assert.equal(calls.includes("place_equity_order"), false);
    store.rearmScenario();
    calls.length = 0;
    await assert.rejects(buyOne({ callTool: guardOrderSubmission(store, broker), state: newBuyState(), symbol: "PWR", now,
      dollars: 5, saveReservation: async () => {} }), /kill switch/);
    assert.equal(calls.includes("place_equity_order"), false);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("Conservative DCA trades ETFs without AI and observes the daily cap", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-dca-test-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    store.selectScenario("conservative-dca", true, now);
    store.setEnabled(true);
    let calls = 0;
    const client = { async callTool(request) {
      assert.equal(request.name, "get_equity_quotes");
      calls++;
      return { structuredContent: { results: request.arguments.symbols.map(symbol => ({
        symbol, quote: { symbol, state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() },
      })) } };
    } };
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { throw new Error("DCA must not call AI"); } });
    await run();
    await run();
    assert.equal(store.read().cashCents, 975000);
    assert.equal(store.read().positions[0].symbol, DCA_SYMBOLS[0]);
    assert.equal(store.journal().length, 1);
    assert.equal(calls, 3);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("DCA enforces the 10% position cap and pauses at a 15% portfolio drawdown", () => {
  withStore(store => {
    store.selectScenario("conservative-dca", true, now);
    store.setEnabled(true);
    const etfQuotes = { VTI: { price: 100, time: now.toISOString() } };
    for (let day = 1; day <= 4; day++) {
      const run = store.claim(`2026-12-0${day}`, now);
      store.finish(run, { action: "buy", symbol: "VTI", dollarsCents: 25000, reason: "DCA" }, etfQuotes, now);
    }
    const overCap = store.claim("2026-12-05", now);
    assert.throws(() => store.finish(overCap, { action: "buy", symbol: "VTI", dollarsCents: 100, reason: "DCA" }, etfQuotes, now), /10%/);
    store.fail(overCap.day, "Over cap", now);
    store.rearmScenario();
    store.setEnabled(true);
    for (let day = 6; day <= 12; day++) {
      const run = store.claim(`2026-12-${String(day).padStart(2, "0")}`, now);
      store.finish(run, { action: "buy", symbol: "AAPL", dollarsCents: 25000, reason: "Test" }, quotes, now);
    }
    store.selectScenario("conservative-dca", true, now);
    const enabled = store.setEnabled(true);
    const fallen = { VTI: { price: 1, time: now.toISOString() }, AAPL: { price: 1, time: now.toISOString() } };
    assert.equal(store.monitorDca(enabled.revision, fallen, now), false);
    assert.equal(store.read().enabled, false);
    assert.match(store.read().dca.error, /15% drawdown/);
    assert.equal(store.claim("2026-12-17", now), null);
  });
});

test("DCA pauses exactly at the 15% drawdown threshold and rejects stale holdings", () => {
  withStore(store => {
    store.setEnabled(true);
    for (let day = 1; day <= 10; day++) {
      const run = store.claim(`2026-11-${String(day).padStart(2, "0")}`, now);
      store.finish(run, { action: "buy", symbol: "AAPL", dollarsCents: 25000, reason: "Test" }, quotes, now);
    }
    store.selectScenario("conservative-dca", true, now);
    const state = store.setEnabled(true);
    const price = { AAPL: { price: 40, time: now.toISOString() } };
    assert.throws(() => store.monitorDca(state.revision, price, new Date(now.getTime() + 60_001)), /Fresh paper quote unavailable/);
    assert.equal(store.read().enabled, true);
    assert.equal(store.monitorDca(state.revision, price, now), false);
    assert.equal(store.read().enabled, false);
    assert.equal(store.read().cashCents, 750000);
  });
});

test("DCA does not round down an existing position when enforcing the purchase cap", () => {
  withStore(store => {
    store.selectScenario("conservative-dca", true, now);
    store.setEnabled(true);
    const first = store.claim("2026-12-17", now);
    store.finish(first, { action: "buy", symbol: "VTI", dollarsCents: 25000, reason: "DCA" },
      { VTI: { price: 100, time: now.toISOString() } }, now);
    const second = store.claim("2026-12-18", now);
    const shifted = { VTI: { price: 399.6016, time: now.toISOString() } };
    assert.throws(() => store.finish(second, { action: "buy", symbol: "VTI", dollarsCents: 7590, reason: "DCA" }, shifted, now), /10%/);
    assert.equal(store.read().positions[0].microshares, 2_500_000);
    assert.equal(store.read().cashCents, 975000);
  });
});

function enableTrend(store, path, cashCents = 1_000_000) {
  store.selectScenario("trend-rider", true, now);
  const db = new DatabaseSync(path);
  try { db.prepare("UPDATE settings SET cash_cents=? WHERE id=1").run(cashCents); }
  finally { db.close(); }
  return store.setEnabled(true).revision;
}

test("trend paper positions preserve their peak across restarts and exit on the trailing stop", () => {
  withStore((store, path) => {
    const revision = enableTrend(store, path);
    const quote = price => ({ AAPL: { price, time: now.toISOString() } });
    assert.equal(store.trendCheck(revision, quote(100), now, null).needsSignal, true);
    store.trendCheck(revision, quote(100), now, true);
    assert.equal(store.read().positions[0].microshares, 2_500_000);
    const other = openPaperState(path);
    try { other.trendCheck(revision, quote(110), now, null); }
    finally { other.close(); }
    assert.equal(store.read().trend.peak_price, 110);
    store.trendCheck(revision, quote(101.2), now, null);
    assert.equal(store.read().positions.length, 0);
    assert.equal(store.journal()[0].action, "buy");
    assert.equal(store.journal().find(entry => entry.action === "sell").cents, 25300);
    assert.equal(store.realizedCents(), 300);
    assert.equal(store.trendCheck(revision, quote(120), now, null).needsSignal, false);
  });
});

test("trend runner uses public history and quotes only and retries an interrupted signal safely", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-trend-test-"));
  const path = join(folder, "paper.sqlite");
  const store = openPaperState(path);
  try {
    enableTrend(store, path);
    let stopDuringHistory = true;
    const calls = [];
    const client = { async callTool(request) {
      calls.push(request.name);
      if (request.name === "get_equity_quotes") return { structuredContent: { results: [
        { symbol: "AAPL", quote: { symbol: "AAPL", state: "active", has_traded: true, bid_price: "150", venue_bid_time: now.toISOString() } },
      ] } };
      if (stopDuringHistory) store.setEnabled(false);
      const bars = Array.from({ length: 46 }, (_, index) => {
        const time = new Date(Date.UTC(2026, 10, index + 1)).toISOString().replace(".000Z", "Z");
        return { begins_at: time, close_price: String(100 + index), high_price: String(100 + index) };
      });
      return { structuredContent: { results: [{ symbol: "AAPL", interval: "day", bars }] } };
    } };
    const runner = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { throw new Error("Trend must not call AI."); } });
    await runner();
    assert.equal(store.read().positions.length, 0);
    store.setEnabled(true);
    stopDuringHistory = false;
    await runner();
    assert.equal(store.read().positions[0].symbol, "AAPL");
    assert.ok(calls.every(name => ["get_equity_quotes", "get_equity_historicals"].includes(name)));
    await runner();
    assert.equal(store.journal().filter(entry => entry.action === "buy").length, 1);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("trend daily loss breaker exits and prevents re-entry", () => {
  withStore((store, path) => {
    const revision = enableTrend(store, path, 10000);
    const quote = price => ({ AAPL: { price, time: now.toISOString() } });
    store.trendCheck(revision, quote(100), now, null);
    store.trendCheck(revision, quote(100), now, true);
    assert.equal(store.read().positions[0].cost_cents, 6250);
    store.trendCheck(revision, quote(96.8), now, null);
    assert.equal(store.read().cashCents, 9800);
    assert.equal(store.read().trend.halted_day, "2026-12-17");
    assert.equal(store.trendCheck(revision, quote(100), now, true).needsSignal, false);
    assert.equal(store.read().positions.length, 0);
    store.rearmScenario();
    store.selectScenario("trend-rider", true, now);
    const restarted = store.setEnabled(true);
    assert.equal(store.trendCheck(restarted.revision, quote(100), now, true).needsSignal, false);
    assert.equal(store.read().trend.halted_day, "2026-12-17");
    const tomorrow = new Date("2026-12-18T15:00:00Z");
    assert.equal(store.trendCheck(restarted.revision, { AAPL: { price: 100, time: tomorrow.toISOString() } }, tomorrow, null).needsSignal, true);
  });
});

test("trend refuses inherited holdings, stale quotes, and a stopped in-flight signal", () => {
  withStore((store, path) => {
    store.setEnabled(true);
    const run = store.claim("2026-12-16", now);
    store.finish(run, buy, quotes, now);
    store.selectScenario("trend-rider", true, now);
    assert.throws(() => store.setEnabled(true), /empty paper portfolio/);
    store.rearmScenario();
  });
  withStore((store, path) => {
    const revision = enableTrend(store, path);
    assert.throws(() => store.trendCheck(revision, { AAPL: { price: 100, time: "2026-12-17T14:00:00Z" } }, now, true), /stale/);
    store.setEnabled(false);
    assert.equal(store.trendCheck(revision, quotes, now, true).needsSignal, false);
    assert.equal(store.read().positions.length, 0);
  });
});

test("mean reversion never averages down and exits on its fixed stop", () => {
  withStore(store => {
    store.selectScenario("mean-reversion", true, now);
    const revision = store.setEnabled(true).revision;
    const quote = (price, date = now) => ({ AAPL: { price, time: date.toISOString() } });
    const entry = { entry: true, exit: false };
    assert.equal(store.technicalCheck("mean", revision, quote(100), now, null).needsSignal, true);
    store.technicalCheck("mean", revision, quote(100), now, entry);
    assert.equal(store.read().positions[0].microshares, 2_500_000);
    const tomorrow = new Date("2026-12-18T15:00:00Z");
    store.technicalCheck("mean", revision, quote(98, tomorrow), tomorrow, entry);
    assert.equal(store.read().positions[0].microshares, 2_500_000);
    store.technicalCheck("mean", revision, quote(95, tomorrow), tomorrow, null);
    assert.equal(store.read().positions.length, 0);
    assert.match(store.journal().find(item => item.action === "sell").reason, /5% hard stop/);
    assert.equal(store.technicalCheck("mean", revision, quote(90, tomorrow), tomorrow, entry).needsSignal, false);
  });
});

test("mean reversion exits on return to the mean and preserves its entry stop after restart", () => {
  withStore((store, path) => {
    store.selectScenario("mean-reversion", true, now);
    const revision = store.setEnabled(true).revision;
    const quote = (price, date) => ({ AAPL: { price, time: date.toISOString() } });
    store.technicalCheck("mean", revision, quote(100, now), now, { entry: true, exit: false });
    const tomorrow = new Date("2026-12-18T15:00:00Z");
    const reopened = openPaperState(path);
    try {
      assert.equal(reopened.read().mean.peak_price, 100);
      assert.equal(reopened.technicalCheck("mean", revision, quote(103, tomorrow), tomorrow, null).needsSignal, true);
      reopened.technicalCheck("mean", revision, quote(103, tomorrow), tomorrow, { entry: false, exit: true });
      assert.equal(reopened.read().positions.length, 0);
      assert.match(reopened.journal()[0].reason, /20-day mean/);
    } finally { reopened.close(); }
  });
});

test("mean reversion scheduler requests historical data and simulates a rebound entry", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-mean-test-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    store.selectScenario("mean-reversion", true, now);
    store.setEnabled(true);
    const calls = [];
    const client = { async callTool(request) {
      calls.push(request.name);
      if (request.name === "get_equity_quotes") return { structuredContent: { results: [
        { symbol: "AAPL", quote: { symbol: "AAPL", state: "active", has_traded: true, bid_price: "91", venue_bid_time: now.toISOString() } },
      ] } };
      const closes = [...Array(44).fill(100), 90, 91];
      const bars = closes.map((close, index) => ({
        begins_at: new Date(Date.UTC(2026, 10, index + 1)).toISOString().replace(".000Z", "Z"),
        close_price: String(close), high_price: String(close),
      }));
      return { structuredContent: { results: [{ symbol: "AAPL", interval: "day", bars }] } };
    } };
    const runner = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { throw new Error("Mean reversion must not call AI."); } });
    await runner();
    assert.equal(store.read().positions[0].symbol, "AAPL");
    assert.deepEqual(calls, ["get_equity_quotes", "get_equity_historicals", "get_equity_quotes"]);
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("DCA reports missing quotes and retries preflight without an AI call", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-dca-retry-"));
  const store = openPaperState(join(folder, "paper.sqlite"));
  try {
    store.selectScenario("conservative-dca", true, now);
    store.setEnabled(true);
    let missing = true;
    const client = { async callTool(request) {
      const symbols = missing ? request.arguments.symbols.slice(0, 1) : request.arguments.symbols;
      return { structuredContent: { results: symbols.map(symbol => ({
        symbol, quote: { symbol, state: "active", has_traded: true, bid_price: "100", venue_bid_time: now.toISOString() },
      })) } };
    } };
    const run = createPaperRunner({ state: store, getClient: () => client, clock: () => now,
      decide: async () => { throw new Error("DCA must not call AI"); } });
    await run();
    assert.match(store.read().dca.error, /fresh quotes/);
    assert.equal(store.journal().length, 0);
    missing = false;
    await run();
    assert.equal(store.read().dca.error, null);
    assert.equal(store.read().cashCents, 975000);
    assert.equal(store.journal()[0].status, "complete");
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

