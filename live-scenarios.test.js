import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LIVE_SCENARIOS } from "./tradingScenarios.js";
import { assessLiveBuy, openLiveScenarios } from "./live-scenarios.js";
import { openPaperState } from "./paper.js";
import { openSellState } from "./sell-state.js";
import { buyOne, newBuyState } from "./trade.js";

const now = new Date("2026-12-17T15:00:00Z");
function mockBroker({ cash = "1000", equity = "10000", shares = "0", orders = [], ask = "100.10", time = now, missingCash = false } = {}) {
  const calls = [];
  const call = async (name, args) => {
    calls.push({ name, args });
    const data = name === "get_accounts" ? { accounts: [{ agentic_allowed: true, account_number: "test-account" }] }
      : name === "get_portfolio" ? { ...(!missingCash ? { cash } : {}), total_value: equity, buying_power: { buying_power: "1000" } }
      : name === "get_equity_positions" ? { positions: [{ symbol: args.symbol ?? "AAPL", quantity: shares }] }
      : name === "get_equity_orders" ? { orders }
      : name === "get_equity_quotes" ? { results: [{ symbol: args.symbols[0], quote: {
        state: "active", has_traded: true, bid_price: "100", ask_price: ask,
        venue_bid_time: time.toISOString(), venue_ask_time: time.toISOString(),
      } }] }
      : name === "place_equity_order" ? { id: "mock-order" }
      : (() => { throw new Error(`Unexpected tool ${name}`); })();
    return { structuredContent: data };
  };
  return { calls, call };
}
const trend = LIVE_SCENARIOS.find(item => item.id === "trend-rider");

test("live templates default OFF, persist separately, and do not change paper or Auto Sell", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-live-test-"));
  const live = openLiveScenarios(join(folder, "live.sqlite"));
  const paper = openPaperState(join(folder, "paper.sqlite"));
  const sell = openSellState(join(folder, "sell.sqlite"));
  try {
    sell.update({ enabled: true, account: "test-account" });
    paper.selectScenario("mean-reversion", true);
    const before = paper.read(), savedSell = sell.read();
    assert.equal(live.read().enabled, false);
    assert.throws(() => live.setEnabled(true, true), /Select/);
    for (const scenario of LIVE_SCENARIOS) {
      if (!scenario.supported) {
        assert.throws(() => live.select(scenario.id, true), /not implemented/);
        continue;
      }
      assert.throws(() => live.select(scenario.id, false), /Confirm/);
      live.select(scenario.id, true);
      assert.equal(live.read().selected, scenario.id);
      assert.equal(live.read().enabled, false);
      if (scenario.id === "kill-switch") assert.throws(() => live.setEnabled(true, true), /Select/);
      else {
        assert.throws(() => live.setEnabled(true, false), /confirm/);
        live.setEnabled(true, true);
      }
    }
    live.select("trend-rider", true);
    const reopened = openLiveScenarios(join(folder, "live.sqlite"));
    try { assert.equal(reopened.read().selected, "trend-rider"); assert.equal(reopened.read().enabled, false); }
    finally { reopened.close(); }
    assert.deepEqual(paper.read(), before);
    assert.deepEqual(sell.read(), savedSell);
  } finally { live.close(); paper.close(); sell.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("live preview never orders; only exact single-use confirmation uses existing capped buy flow", async () => {
  const live = openLiveScenarios(":memory:", { clock: () => now });
  const broker = mockBroker();
  try {
    live.select("trend-rider", true);
    await assert.rejects(live.preview(broker.call, "AAPL", 5), /disabled/);
    assert.equal(broker.calls.length, 0);
    live.setEnabled(true, true);
    const proposal = await live.preview(broker.call, "AAPL", 5);
    assert.equal(broker.calls.some(item => item.name.startsWith("place_")), false);
    const submit = (symbol, dollars, guard) => buyOne({ callTool: (name, args) => {
      guard(); return broker.call(name, args);
    }, state: newBuyState(), symbol, dollars, now, maxDollars: 20, dollarOrder: true, log: () => {} });
    await assert.rejects(live.submit(broker.call, proposal.id, false, submit), /Confirm/);
    await assert.rejects(live.submit(broker.call, "wrong-id", true, submit), /matching/);
    await live.submit(broker.call, proposal.id, true, submit);
    const orders = broker.calls.filter(item => item.name === "place_equity_order");
    assert.equal(orders.length, 1);
    assert.equal(orders[0].args.dollar_amount, "5.00");
    assert.equal(orders[0].args.side, "buy");
    await assert.rejects(live.submit(broker.call, proposal.id, true, submit), /matching/);
    assert.equal(broker.calls.filter(item => item.name.startsWith("place_")).length, 1);
  } finally { live.close(); }
});

test("live buys fail closed on caps, cash, spread, stale data and open orders", async () => {
  await assert.rejects(assessLiveBuy(mockBroker().call, trend, "AAPL", 20.01, now), /20/);
  await assert.rejects(assessLiveBuy(mockBroker().call, trend, "MSFT", 5, now), /ticker/);
  await assert.rejects(assessLiveBuy(mockBroker({ missingCash: true }).call, trend, "AAPL", 5, now), /cash/);
  await assert.rejects(assessLiveBuy(mockBroker({ cash: "4" }).call, trend, "AAPL", 5, now), /cash/);
  await assert.rejects(assessLiveBuy(mockBroker({ ask: "110" }).call, trend, "AAPL", 5, now), /spread/);
  await assert.rejects(assessLiveBuy(mockBroker({ time: new Date(now.getTime() - 60001) }).call, trend, "AAPL", 5, now), /stale/);
  await assert.rejects(assessLiveBuy(mockBroker({ orders: [{ symbol: "AAPL", side: "sell" }] }).call, trend, "AAPL", 5, now), /open order/);
  const risky = LIVE_SCENARIOS.find(item => item.id === "high-spender");
  await assert.rejects(assessLiveBuy(mockBroker({ equity: "1000", shares: "2.5" }).call, risky, "AAPL", 5, now), /25%/);
  await assert.rejects(assessLiveBuy(mockBroker({ equity: null }).call, risky, "AAPL", 5, now), /equity/);
});

test("stopping, changing, global kill or expiry invalidates live proposals and callbacks", async () => {
  let time = now, locked = false, submissionGuard;
  const live = openLiveScenarios(":memory:", { clock: () => time, isLocked: () => locked });
  const broker = mockBroker();
  const unexpected = () => { throw new Error("Unexpected submission"); };
  try {
    live.select("trend-rider", true); live.setEnabled(true, true);
    let proposal = await live.preview(broker.call, "AAPL", 5);
    live.setEnabled(false, false);
    await assert.rejects(live.submit(broker.call, proposal.id, true, unexpected), /matching/);
    live.setEnabled(true, true);
    proposal = await live.preview(broker.call, "AAPL", 5);
    locked = true;
    await assert.rejects(live.submit(broker.call, proposal.id, true, unexpected), /locked/);
    locked = false;
    proposal = await live.preview(broker.call, "AAPL", 5);
    time = new Date(now.getTime() + 60000);
    await assert.rejects(live.submit(broker.call, proposal.id, true, unexpected), /expired/);
    time = now;
    proposal = await live.preview(broker.call, "AAPL", 5);
    await live.submit(broker.call, proposal.id, true, async (symbol, dollars, guard) => { submissionGuard = guard; });
    live.select("mean-reversion", true);
    assert.throws(submissionGuard, /changed/);
    assert.equal(broker.calls.some(item => item.name.startsWith("place_")), false);
  } finally { live.close(); }
});

test("revalidation rejects changed price or depleted cash before any submission", async () => {
  const live = openLiveScenarios(":memory:", { clock: () => now });
  let submitted = false;
  try {
    live.select("trend-rider", true); live.setEnabled(true, true);
    let proposal = await live.preview(mockBroker().call, "AAPL", 5);
    const changedPrice = async (name, args) => {
      const result = await mockBroker({ ask: "102.10" }).call(name, args);
      if (name === "get_equity_quotes") result.structuredContent.results[0].quote.bid_price = "102";
      return result;
    };
    await assert.rejects(live.submit(changedPrice, proposal.id, true, async () => { submitted = true; }), /price changed/);
    proposal = await live.preview(mockBroker().call, "AAPL", 5);
    await assert.rejects(live.submit(mockBroker({ cash: "0" }).call, proposal.id, true, async () => { submitted = true; }), /cash/);
    assert.equal(submitted, false);
  } finally { live.close(); }
});

test("a kill followed by re-arm still invalidates an earlier live proposal", async () => {
  let epoch = 0;
  const live = openLiveScenarios(":memory:", { clock: () => now, killRevision: () => epoch });
  const broker = mockBroker();
  try {
    live.select("trend-rider", true); live.setEnabled(true, true);
    const proposal = await live.preview(broker.call, "AAPL", 5);
    epoch++;
    await assert.rejects(live.submit(broker.call, proposal.id, true, () => {
      throw new Error("Must not submit an old proposal after a kill/re-arm.");
    }), /locked/);
    assert.equal(broker.calls.some(item => item.name.startsWith("place_")), false);
  } finally { live.close(); }
});
