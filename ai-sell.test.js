import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openSellState } from "./sell-state.js";
import { createAISellRunner, selectAISells } from "./ai-sell.js";
import { autoSellDay } from "./autosell.js";

const now = new Date("2026-12-16T15:00:00Z");
function fixture() {
  const folder = mkdtempSync(join(tmpdir(), "orbit-ai-sell-")), path = join(folder, "state.sqlite");
  const state = openSellState(path, undefined, "ai"), calls = [], orders = [];
  let bid = 10, quantity = "0.500000", unclear = "", locked = false, epoch = 0, openOrders = [], offset = 0;
  let includeSecond = false, stale = new Set(), missing = new Set(), inactive = new Set(), malformed = false;
  const client = { async callTool({ name, arguments: args }) {
    calls.push({ name, args });
    if (name === "place_equity_order") {
      orders.push(args);
      if (unclear === "throw") throw new Error("Unclear broker result");
      if (unclear === "timeout") return new Promise(() => {});
      return { structuredContent: { order: unclear === "missing" ? {} : { id: "mock-id" } } };
    }
    const data = name === "get_accounts" ? { accounts: [{ agentic_allowed: true, account_number: "mock" }] }
      : name === "get_equity_positions" ? { positions: [{ symbol: "NKE", average_buy_price: "10", shares_available_for_sells: quantity },
        ...(includeSecond ? [{ symbol: "AXSM", average_buy_price: "10", shares_available_for_sells: quantity }] : [])] }
      : name === "get_equity_orders" ? { orders: openOrders }
      : name === "get_equity_quotes" ? { results: malformed ? [{ symbol: "UNEXPECTED" }] : args.symbols.filter(symbol => !missing.has(symbol)).map(symbol => ({
        symbol, quote: { symbol, state: inactive.has(symbol) ? "inactive" : "active", has_traded: true, bid_price: String(bid),
          venue_bid_time: new Date(now.getTime() - (stale.has(symbol) ? 120000 : 1000)).toISOString() },
      })) }
      : (() => { throw new Error(`Unexpected ${name}`); })();
    return { structuredContent: data };
  } };
  const create = (select, raw = false) => createAISellRunner({ path, state, getClient: () => client, withLock: fn => fn(),
    isLocked: () => locked, killRevision: () => epoch,
    select: raw ? select : async (sells, options) => ({ sell: await select(sells, options), strategy: "Mock assessment" }),
    clock: () => new Date(now.getTime() + offset), log: () => {} });
  return { path, state, calls, orders, create,
    enable: (cents = 1000) => state.update({ enabled: true, account: "mock", dailyOrderCap: 1, dailyDollarCapCents: cents }),
    setBid: value => { bid = value; }, setQuantity: value => { quantity = value; },
    setUnclear: (kind = "throw") => { unclear = kind; }, lock: () => { locked = true; epoch++; },
    setOpenOrders: value => { openOrders = value; },
    includeSecond: () => { includeSecond = true; }, setStale: symbols => { stale = new Set(symbols); },
    setMissing: symbols => { missing = new Set(symbols); }, setInactive: symbols => { inactive = new Set(symbols); },
    setMalformed: () => { malformed = true; },
    advance: milliseconds => { offset += milliseconds; },
    close: () => { state.close(); rmSync(folder, { recursive: true, force: true }); } };
}

test("AI selling starts off and requires positive independent caps", () => {
  const f = fixture();
  try {
    assert.equal(f.state.read().enabled, false);
    assert.throws(() => f.state.update({ enabled: true, account: "mock" }), /Invalid auto-sell/);
    f.enable();
    assert.equal(f.state.read().enabled, true);
  } finally { f.close(); }
});

test("AI skips unusable quotes only after opting in and never sells a skipped holding", async () => {
  for (const skip of [false, true]) {
    const f = fixture();
    let run, selected;
    try {
      f.includeSecond(); f.setStale(["AXSM"]);
      if (skip) f.state.update({ skipUnusableQuotes: true, quotePolicyConfirmed: true });
      f.enable();
      run = f.create(async sells => { selected = sells.map(s => s.symbol); return selected; });
      await run();
      assert.deepEqual(selected, skip ? ["NKE"] : undefined);
      assert.deepEqual(f.orders.map(order => order.symbol), skip ? ["NKE"] : []);
      assert.deepEqual(run.status().skippedQuotes, skip ? ["AXSM"] : []);
      assert.ok(f.calls.filter(call => call.name === "get_equity_quotes").length >= 2);
    } finally { run?.close(); f.close(); }
  }
});

test("AI skips a holding whose quote becomes stale after selection and rejects malformed data", async () => {
  for (const malformed of [false, true]) {
    const f = fixture();
    let run;
    try {
      f.includeSecond();
      f.state.update({ skipUnusableQuotes: true, quotePolicyConfirmed: true });
      f.enable();
      run = f.create(async sells => {
        if (malformed) f.setMalformed(); else f.setStale(["AXSM"]);
        return sells.map(s => s.symbol);
      });
      await run();
      assert.deepEqual(f.orders.map(order => order.symbol), malformed ? [] : ["NKE"]);
      if (malformed) assert.match(run.status().error, /Malformed/);
      else assert.deepEqual(run.status().skippedQuotes, ["AXSM"]);
    } finally { run?.close(); f.close(); }
  }
});

test("AI skips missing and inactive individual quotes after refreshing", async () => {
  for (const kind of ["missing", "inactive"]) {
    const f = fixture();
    let run, reviewed;
    try {
      f.includeSecond();
      if (kind === "missing") f.setMissing(["AXSM"]); else f.setInactive(["AXSM"]);
      f.state.update({ skipUnusableQuotes: true, quotePolicyConfirmed: true });
      f.enable();
      run = f.create(async sells => { reviewed = sells.map(s => s.symbol); return []; });
      await run();
      assert.deepEqual(reviewed, ["NKE"]);
      assert.deepEqual(run.status().skippedQuotes, ["AXSM"]);
      assert.deepEqual(f.orders, []);
    } finally { run?.close(); f.close(); }
  }
});

test("goal and news require explicit confirmation and cannot change while selling is on", () => {
  const f = fixture();
  try {
    assert.equal(f.state.read().useNews, false);
    assert.throws(() => f.state.update({ goal: "Reduce risk", useNews: true }), /confirm/);
    f.state.update({ enabled: true, account: "mock", dailyOrderCap: 1, dailyDollarCapCents: 1000,
      goal: "Reduce risk", useNews: true, contextConfirmed: true });
    assert.equal(f.state.read().goal, "Reduce risk");
    assert.equal(f.state.read().useNews, true);
    assert.throws(() => f.state.update({ goal: "Sell everything", contextConfirmed: true }), /OFF/);
    f.state.update({ enabled: false });
    assert.equal(f.state.read().goal, "Reduce risk");
    assert.throws(() => f.state.update({ goal: "", useNews: true, contextConfirmed: true }), /Invalid/);
    const revision = f.state.read().revision;
    f.state.update({ enabled: false });
    assert.throws(() => f.state.update({ enabled: true, account: "mock", expectedRevision: revision }), /OFF/);
  } finally { f.close(); }
});

test("upgrading an existing ON AI bot does not silently enable goal sharing or news", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-ai-legacy-")), path = join(folder, "state.sqlite");
  let state = openSellState(path, undefined, "ai");
  try {
    state.update({ enabled: true, account: "mock", dailyOrderCap: 1, dailyDollarCapCents: 1000 });
    state.close();
    const db = new DatabaseSync(path);
    try { db.exec("ALTER TABLE ai_sell_settings DROP COLUMN goal; ALTER TABLE ai_sell_settings DROP COLUMN use_news;"); }
    finally { db.close(); }
    state = openSellState(path, undefined, "ai");
    const settings = state.read();
    assert.equal(settings.enabled, true);
    assert.equal(settings.goal, "");
    assert.equal(settings.useNews, false);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("news failure blocks broker orders and does not repeat the paid search", async () => {
  const f = fixture();
  let run, searches = 0;
  try {
    f.state.update({ enabled: true, account: "mock", dailyOrderCap: 1, dailyDollarCapCents: 1000,
      goal: "Reduce risk", useNews: true, contextConfirmed: true });
    run = f.create((sells, options) => selectAISells(sells, {
      ...options, getKey: async () => "mock", search: async () => { searches++; throw new Error("Search unavailable"); },
      fetchImpl: async () => { throw new Error("Model must not be called"); },
    }), true);
    await run(); await run();
    assert.equal(searches, 1);
    assert.deepEqual(f.orders, []);
    assert.equal(f.state.dailyUsage(autoSellDay(now), "mock"), 0);
    assert.match(run.status().message, /Search unavailable/);
  } finally { run?.close(); f.close(); }
});

test("automatic selection receives the saved goal and news setting", async () => {
  const f = fixture();
  let run;
  try {
    f.state.update({ enabled: true, account: "mock", dailyOrderCap: 1, dailyDollarCapCents: 1000,
      goal: "Reduce risk", useNews: true, contextConfirmed: true });
    run = f.create(async (_, options) => {
      assert.equal(options.goal, "Reduce risk");
      assert.equal(options.useNews, true);
      return [];
    });
    await run();
    assert.deepEqual(f.orders, []);
  } finally { run?.close(); f.close(); }
});

test("open buys and insufficient daily cap block AI sales", async () => {
  for (const scenario of ["open-buy", "cap"]) {
    const f = fixture();
    let run, selections = 0;
    try {
      f.enable(scenario === "cap" ? 499 : 1000);
      if (scenario === "open-buy") f.setOpenOrders([{ symbol: "NKE", side: "buy" }]);
      run = f.create(async () => { selections++; return ["NKE"]; });
      await run();
      assert.deepEqual(f.orders, []);
      assert.equal(f.state.dailyUsage(autoSellDay(now), "mock"), 0);
      if (scenario === "open-buy") assert.equal(selections, 0);
    } finally { run?.close(); f.close(); }
  }
});

test("failed AI research is not automatically retried within the hourly interval", async () => {
  const f = fixture();
  let run, calls = 0;
  try {
    f.enable();
    run = f.create(async () => { calls++; throw new Error("Provider unavailable"); });
    await run(); await run();
    assert.equal(calls, 1);
    assert.equal(f.state.read().enabled, true);
    assert.deepEqual(f.orders, []);
  } finally { run?.close(); f.close(); }
});

test("AI selection can sell a holding without a preset threshold, with fresh rechecks and shared cap", async () => {
  const f = fixture();
  let run;
  try {
    f.enable();
    run = f.create(async sells => {
      assert.equal(sells[0].change, 0);
      assert.equal(f.orders.length, 0);
      return ["NKE"];
    });
    await run();
    assert.equal(f.calls.filter(call => call.name === "get_equity_quotes").length, 2);
    await run();
    assert.deepEqual(f.orders.map(order => [order.symbol, order.quantity, order.side]), [["NKE", "0.500000", "sell"]]);
    assert.ok(f.calls.filter(call => call.name === "get_equity_orders").every(call => !("side" in call.args)));
    assert.equal(f.state.dailyDollarUsage(autoSellDay(now), "mock").cents, 500);
  } finally { run?.close(); f.close(); }
});

test("AI decisions cannot bypass changed prices, quantities, settings, or the kill switch", async () => {
  for (const scenario of ["price", "quantity", "off", "kill", "unknown", "expired"]) {
    const f = fixture();
    let run;
    try {
      f.enable();
      run = f.create(async () => {
        if (scenario === "price") f.setBid(11);
        if (scenario === "quantity") f.setQuantity("0.600000");
        if (scenario === "off") f.state.update({ enabled: false });
        if (scenario === "kill") f.lock();
        if (scenario === "expired") f.advance(5 * 60000);
        return scenario === "unknown" ? ["MSFT"] : ["NKE"];
      });
      await run();
      assert.deepEqual(f.orders, [], scenario);
      assert.equal(f.state.dailyUsage(autoSellDay(now), "mock"), 0, scenario);
    } finally { run?.close(); f.close(); }
  }
});

test("unclear AI sell outcomes survive restart and require OFF plus acknowledgment", async () => {
  const f = fixture();
  let run;
  try {
    f.enable(); f.setUnclear(); run = f.create(async () => ["NKE"]);
    await run();
    assert.equal(f.orders.length, 1);
    assert.equal(run.status().pending.symbol, "NKE");
    run.close(); run = f.create(async () => { throw new Error("Must not retry"); });
    await run();
    assert.equal(f.orders.length, 1);
    assert.throws(() => run.acknowledge(true), /Turn AI selling OFF/);
    f.state.update({ enabled: false });
    assert.throws(() => run.acknowledge(false), /confirm/);
    run.acknowledge(true);
    assert.equal(run.status().pending, null);
    assert.equal(f.state.dailyUsage(autoSellDay(now), "mock"), 1);
  } finally { run?.close(); f.close(); }
});

test("missing broker order ID and timeout both preserve the pending marker", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const kind of ["missing", "timeout"]) {
    const f = fixture();
    let run;
    try {
      f.enable(); f.setUnclear(kind); run = f.create(async () => ["NKE"]);
      const request = run();
      if (kind === "timeout") {
        while (!f.orders.length) await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(30000);
      }
      await request;
      assert.equal(run.status().pending.symbol, "NKE");
      await run();
      assert.equal(f.orders.length, 1);
    } finally { run?.close(); f.close(); }
  }
});

test("AI selection rejects invented tickers and does not send account details", async () => {
  const sells = [{ symbol: "NKE", quantity: "0.5", bid: 10, change: 0, estimatedCents: 500 }];
  const getKey = async () => "mock";
  const fetchImpl = symbols => async (url, options) => {
    const body = JSON.parse(options.body), context = JSON.parse(body.input[1].content);
    assert.deepEqual(context.candidates.map(item => item.symbol), ["NKE"]);
    assert.equal(JSON.stringify(body).includes("account"), false);
    return { ok: true, json: async () => ({ status: "completed", output: [{ type: "message", content: [
      { type: "output_text", text: JSON.stringify({ sell: symbols, strategy: "Review the supplied price data." }) },
    ] }] }) };
  };
  assert.deepEqual(await selectAISells(sells, { getKey, fetchImpl: fetchImpl(["NKE"]) }),
    { sell: ["NKE"], strategy: "Review the supplied price data." });
  for (const symbols of [["MSFT"], ["NKE", "NKE"]]) {
    await assert.rejects(selectAISells(sells, { getKey, fetchImpl: fetchImpl(symbols) }), /invalid or duplicate/);
  }
});

test("goal and cited news are used only when opted in, and failed or stopped research cannot sell", async () => {
  const sells = [{ symbol: "NKE", quantity: "0.5", bid: 10, change: 0, estimatedCents: 500 }];
  const sources = [{ url: "https://example.test/news", title: "Test news", content: "Cited test summary." }];
  let searches = 0, completions = 0;
  const search = async query => { searches++; assert.match(query, /NKE/); return { results: sources }; };
  const fetchImpl = async (_, options) => {
    completions++;
    const body = JSON.parse(options.body), context = JSON.parse(body.input[1].content);
    assert.equal(context.goal, "Reduce risk");
    assert.deepEqual(context.news, sources);
    return { ok: true, json: async () => ({ status: "completed", output: [{ type: "message", content: [
      { type: "output_text", text: JSON.stringify({ sell: ["NKE"], strategy: "Review supplied sources." }) },
    ] }] }) };
  };
  const options = { getKey: async () => "mock", goal: "Reduce risk", useNews: true, search, fetchImpl };
  assert.deepEqual((await selectAISells(sells, options)).sell, ["NKE"]);
  assert.equal(searches, 1);
  await assert.rejects(selectAISells(sells, { ...options, search: async () => ({ results: [] }) }), /no cited results/);
  let checks = 0;
  await assert.rejects(selectAISells(sells, { ...options, guard: () => { if (++checks === 2) throw new Error("Stopped"); } }), /Stopped/);
  assert.equal(completions, 1);
});
