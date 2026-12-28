import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openResearchedBuy, historicalPriceReturn, createResearchRefresh, createResearchedBuyRunner } from "./researched-buy.js";
import { newBuyState, dayKey } from "./trade.js";
import { ResearchCandidateError } from "./assistant.js";
import { withAutomationLock } from "./automatic-trading.js";

const now = new Date("2026-12-21T15:00:00Z");
function bars(lastClose = 130) {
  const rows = [], start = new Date("2025-12-01T00:00:00Z");
  for (let date = start; date < new Date("2026-12-21T00:00:00Z"); date = new Date(date.getTime() + 86400000)) {
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) rows.push({ begins_at: date.toISOString(), close_price: "100", interpolated: false });
  }
  rows.at(-1).close_price = String(lastClose);
  return rows;
}
const pick = symbol => ({ symbol, name: symbol, sector: "Industrials", reason: "Sourced demand growth",
  risk: "Earnings may disappoint", fit: "Multi-year evidence", verify: "Check cash flow and valuation",
  sources: [{ title: "Company results", url: "https://example.com/results" }] });
function setupRules(state, changes = {}) {
  state.update({ kind: "rules", rules: { ...state.read().rules, years: 1, count: 2,
    sectors: ["Industrials"], ...changes } }, undefined, true);
}
function broker({ cash = 100, power = 100, orders = [], histories = [["NKE", 130], ["SLM", 90]], before } = {}) {
  const calls = [];
  const client = { calls, async callTool({ name, arguments: args }) {
    calls.push({ name, args });
    if (before) before(name);
    const data = name === "get_accounts" ? { accounts: [{ account_number: "mock", agentic_allowed: true }] }
      : name === "get_equity_historicals" ? { results: histories.map(([symbol, close]) => ({ symbol, bars: bars(close) })) }
      : name === "get_portfolio" ? { cash, buying_power: { buying_power: power } }
      : name === "get_equity_orders" ? { orders }
      : name === "get_equity_quotes" ? { results: args.symbols.map(symbol => ({ symbol, quote: {
        state: "active", has_traded: true, bid_price: 100, ask_price: 100.1,
        venue_bid_time: now.toISOString(), venue_ask_time: now.toISOString(),
      } })) } : (() => { throw Error(`Unexpected broker order ${name}`); })();
    return { structuredContent: data };
  } };
  return client;
}
function seed(state, time = now, candidates = [pick("NKE"), pick("SLM")]) {
  state.saveResearch(state.read(), { candidates: candidates.map(item => ({ ...item,
    performance: { returnPct: 30, from: "2025-12-19", to: "2026-12-18" } })),
    excluded: [], researchedAt: time.toISOString(), years: 1 }, null, time);
}
function runner(state, client, changes = {}) {
  return createResearchedBuyRunner({ state, getClient: () => client, clock: () => now,
    refresh: async () => { throw Error("Unexpected refresh"); }, withLock: action => action(),
    readBuys: async () => newBuyState(), buy: async () => {}, isLocked: () => false, killRevision: () => 0,
    choose: () => 0, log: () => {}, ...changes });
}

test("one-off buys fresh researched stocks while recurring buying remains off", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
    seed(state);
    const calls = [];
    const run = runner(state, broker(), { buy: async (symbol, dollars) => calls.push({ symbol, dollars }) });
    const expectedRevision = state.read().revision, expectedResearchAt = state.researchStatus(now).pool.researchedAt;
    const result = await run({ expectedRevision, expectedResearchAt });
    assert.deepEqual(calls, [{ symbol: "NKE", dollars: 5 }, { symbol: "SLM", dollars: 5 }]);
    assert.match(result.message, /Requested 2 researched stocks/);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(state.read().account, "mock");
    assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 1000);
    await assert.rejects(run({ expectedRevision: state.read().revision, expectedResearchAt }), /interval|cap/i);
    assert.equal(calls.length, 2);
  } finally { state.close(); }
});

test("one-off rejects stale research, locks and unclear orders without changing the recurring switch", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state);
    seed(state);
    let buys = 0;
    const manual = { expectedRevision: state.read().revision, expectedResearchAt: now.toISOString() };
    const locked = runner(state, broker(), { isLocked: () => true, buy: async () => { buys++; } });
    await assert.rejects(locked(manual), /unlock/);
    const run = runner(state, broker(), { buy: async () => { buys++; throw new Error("Unclear broker response"); } });
    await assert.rejects(run({ ...manual, expectedResearchAt: "2020-01-01T00:00:00Z" }), /changed or expired/);
    await assert.rejects(run(manual), /Unclear broker response/);
    assert.equal(buys, 1);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(state.read().buyPaused, true);
    await assert.rejects(run({ ...manual, expectedRevision: state.read().revision }), /pause/);
  } finally { state.close(); }
});

test("a stale research lock remains blocked while duplicate terminal warnings are suppressed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-warning-"));
  const path = join(folder, "researched-buy-research.lock"), state = openResearchedBuy(":memory:");
  const logs = [];
  let actionCalls = 0, buyCalls = 0, failDifferently = false;
  try {
    writeFileSync(path, JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:00:00Z" }));
    setupRules(state);
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const run = runner(state, broker(), {
      refresh: async () => {
        if (failDifferently) throw new Error("Other research failure");
        return withAutomationLock(path, () => { actionCalls++; });
      },
      buy: async () => { buyCalls++; },
      log: message => logs.push(message),
    });
    await run();
    await run();
    assert.equal(logs.length, 1);
    assert.match(state.read().message, /Research lock recovery/);
    assert.equal(existsSync(path), true);
    assert.equal(state.read().buyEnabled, true);
    assert.equal(actionCalls, 0);
    assert.equal(buyCalls, 0);
    failDifferently = true;
    await run();
    failDifferently = false;
    await run();
    assert.equal(logs.length, 3);
    assert.match(logs[1], /Other research failure/);
    assert.match(logs[2], /Research lock has no verified active owner/);
    assert.equal(existsSync(path), true);
    assert.equal(buyCalls, 0);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("six researched ideas all receive broker history checks without submitting orders", async () => {
  const symbols = ["NKE", "SLM", "CAT", "PWR", "DE", "HON"];
  const state = openResearchedBuy(":memory:");
  const client = broker({ histories: symbols.map(symbol => [symbol, symbol === "HON" ? 90 : 130]) });
  try {
    setupRules(state, { count: 6 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now,
      withLock: action => action(), research: async input => {
        assert.equal(input.count, 6);
        return { research: { picks: symbols.map(pick) } };
      } });
    const pool = await refresh(true);
    assert.deepEqual(pool.candidates.map(item => item.symbol), symbols.slice(0, -1));
    assert.equal(pool.excluded[0].symbol, "HON");
    assert.deepEqual(client.calls[0].args.symbols, symbols);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); }
});

test("historical return uses a full completed split-adjusted lookback, not an AI claim", () => {
  assert.ok(Math.abs(historicalPriceReturn(bars(), 1, now).returnPct - 30) < 1e-10);
  assert.throws(() => historicalPriceReturn(bars().slice(-50), 1, now), /incomplete/);
  assert.throws(() => historicalPriceReturn(bars(), 2, now), /incomplete/);
  const invalid = bars(); invalid[50].close_price = "bad";
  assert.throws(() => historicalPriceReturn(invalid, 1, now), /invalid/);
  assert.throws(() => historicalPriceReturn(bars().slice(0, -30), 1, now), /recent price/);
});

test("research starts OFF, requires confirmation, persists rules/evidence and expires or invalidates changed profiles", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-researched-buy-")), path = join(folder, "state.sqlite");
  let state = openResearchedBuy(path);
  try {
    assert.equal(state.read().buyEnabled, false);
    setupRules(state);
    assert.throws(() => state.update({ kind: "buy", enabled: true }, "mock", false), /Confirm/);
    assert.throws(() => setupRules(state, { dailyBuyCapDollars: 0 }), /daily cap/);
    assert.throws(() => setupRules(state, { years: 6 }), /1-5/);
    seed(state);
    assert.equal(state.researchStatus(now).usable, true);
    state.close(); state = openResearchedBuy(path);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(state.researchStatus(now).pool.candidates[0].symbol, "NKE");
    assert.equal(state.researchStatus(new Date(now.getTime() + 86400000)).usable, false);
    setupRules(state, { years: 2 });
    assert.equal(state.researchStatus(now).usable, false);
    assert.equal(state.researchStatus(now).pool, null);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("interval research requires paid-cost confirmation and leaves existing schedules unchanged", () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state);
    seed(state);
    assert.equal(state.read().rules.researchEveryInterval, false);
    const rules = { ...state.read().rules, researchEveryInterval: true, intervalMinutes: 5 };
    assert.throws(() => state.update({ kind: "rules", rules }, undefined, false), /Confirm paid research/);
    state.update({ kind: "rules", rules }, undefined, true);
    assert.equal(state.researchStatus(new Date(now.getTime() + 299999)).usable, true);
    assert.equal(state.researchStatus(new Date(now.getTime() + 300000)).usable, false);
  } finally { state.close(); }
});

test("up to five research attempts require explicit cost confirmation", () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state);
    const rules = { ...state.read().rules, researchMaxAttempts: 5 };
    assert.throws(() => state.update({ kind: "rules", rules }, undefined, false), /Confirm up to five paid/);
    state.update({ kind: "rules", rules }, undefined, true);
    assert.equal(state.read().rules.researchMaxAttempts, 5);
    assert.throws(() => setupRules(state, { researchMaxAttempts: 6 }), /Use 1-10/);
  } finally { state.close(); }
});

test("partial real buy batches require explicit confirmation", () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state);
    const rules = { ...state.read().rules, allowPartialBatch: true };
    assert.throws(() => state.update({ kind: "rules", rules }, undefined, false), /Confirm.*smaller/);
    state.update({ kind: "rules", rules }, undefined, true);
    assert.equal(state.read().rules.allowPartialBatch, true);
  } finally { state.close(); }
});

test("partial mode uses qualifying research and reserves only actual batch dollars", async () => {
  const state = openResearchedBuy(":memory:"), client = broker({ cash: 5, power: 6 }), buys = [];
  let attempts = 0;
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10,
      allowPartialBatch: true, researchMaxAttempts: 5 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async () => { attempts++; return { research: { picks: [pick("NKE"), pick("SLM")] } }; } });
    assert.deepEqual((await refresh(true)).candidates.map(item => item.symbol), ["NKE"]);
    assert.equal(attempts, 1);
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const check = runner(state, client, { buy: async symbol => buys.push(symbol) });
    await check(); await check();
    assert.deepEqual(buys, ["NKE"]);
    assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 500);
    assert.equal(state.journal()[0].status, "submitted");
  } finally { state.close(); }
});

test("partial mode still blocks missing quotes and zero unreserved candidates", async () => {
  for (const scenario of ["quotes", "reserved"]) {
    const state = openResearchedBuy(":memory:"), client = broker(), buys = [];
    try {
      setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10, allowPartialBatch: true });
      state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
      if (scenario === "quotes") {
        const call = client.callTool;
        client.callTool = async input => {
          const result = await call(input);
          if (input.name === "get_equity_quotes") result.structuredContent.results = [];
          return result;
        };
      }
      await runner(state, client, { buy: async symbol => buys.push(symbol),
        readBuys: async () => ({ day: dayKey(now), spent: 0,
          bought: new Set(scenario === "reserved" ? ["NKE", "SLM"] : []) }) })();
      assert.deepEqual(buys, []);
      assert.equal(state.journal().length, 0);
    } finally { state.close(); }
  }
});

test("candidate shortfalls retry with different focuses and unchanged saved criteria, up to five attempts", async () => {
  const state = openResearchedBuy(":memory:"), client = broker(), inputs = [];
  try {
    setupRules(state, { researchMaxAttempts: 5 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async input => {
        inputs.push(structuredClone(input));
        if (inputs.length < 3) throw new ResearchCandidateError("Not enough supported stocks");
        return { research: { picks: [pick("NKE"), pick("SLM")] } };
      } });
    const pool = await refresh(true);
    assert.equal(pool.candidates.length, 1);
    assert.equal(inputs.length, 3);
    assert.equal(new Set(inputs.map(input => input.searchFocus)).size, 3);
    for (const input of inputs) {
      assert.equal(input.count, 2);
      assert.equal(input.risk, "low");
      assert.equal(input.years, 1);
      assert.deepEqual(input.sectors, ["Industrials"]);
    }
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); }
});

test("research progress is visible while a paid attempt is pending", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let finish;
  try {
    setupRules(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: () => new Promise(resolve => { finish = resolve; }) });
    const running = refresh(true);
    assert.equal(refresh.isRunning(), true);
    assert.match(state.read().message, /attempt 1\/1 is running/);
    finish({ research: { picks: [pick("NKE"), pick("SLM")] } });
    await running;
    assert.equal(refresh.isRunning(), false);
  } finally { state.close(); }
});

test("stopping research rejects late results, avoids retries and preserves the buying switch", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let finish, signal, attempts = 0;
  try {
    setupRules(state, { researchMaxAttempts: 5, retryInterruptedResearch: true });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: (_, options) => { signal = options.signal; attempts++; return new Promise(resolve => { finish = resolve; }); } });
    const running = refresh(false);
    const { id } = refresh.runStatus();
    assert.throws(() => refresh.stop("stale-run"), /no longer active/);
    assert.equal(signal.aborted, false);
    refresh.stop(id);
    assert.equal(signal.aborted, true);
    await assert.rejects(running, /Research stopped by user/);
    finish({ research: { picks: [pick("NKE"), pick("SLM")] } });
    await new Promise(resolve => setImmediate(resolve));
    const status = state.researchStatus(new Date(now.getTime() + 5 * 60000));
    assert.equal(status.usable, false);
    assert.equal(status.interrupted, false);
    assert.match(status.error, /Research stopped by user/);
    assert.equal(status.nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
    assert.equal(state.read().buyEnabled, true);
    assert.equal(attempts, 1);
    assert.equal(client.calls.length, 0);
    assert.equal(refresh.runStatus(), null);
    assert.throws(() => refresh.stop(id), /no longer active/);
  } finally { state.close(); }
});

test("stopping while broker history is pending discards the eventual response", async () => {
  const state = openResearchedBuy(":memory:");
  let finish;
  const client = { callTool: () => new Promise(resolve => { finish = resolve; }) };
  try {
    setupRules(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async () => ({ research: { picks: [pick("NKE"), pick("SLM")] } }) });
    const running = refresh(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof finish, "function");
    refresh.stop(refresh.runStatus().id);
    await assert.rejects(running, /Research stopped by user/);
    finish({ structuredContent: { results: [] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.researchStatus(now).usable, false);
    assert.match(state.researchStatus(now).error, /Research stopped by user/);
  } finally { state.close(); }
});

test("research stops after five candidate failures and never retries provider or broker errors", async () => {
  for (const failure of ["candidates", "provider", "broker"]) {
    const state = openResearchedBuy(":memory:");
    let attempts = 0;
    try {
      setupRules(state, { researchMaxAttempts: 5 });
      const client = broker({ before: name => { if (failure === "broker" && name === "get_equity_historicals") throw Error("Broker unavailable"); } });
      const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
        research: async () => {
          attempts++;
          if (failure === "candidates") throw new ResearchCandidateError("No matching stocks");
          if (failure === "provider") throw Error("Billing or quota failure");
          return { research: { picks: [pick("NKE"), pick("SLM")] } };
        } });
      await assert.rejects(refresh(true), /No matching stocks|Billing or quota|Broker unavailable/);
      assert.equal(attempts, failure === "candidates" ? 5 : 1, failure);
      assert.equal(state.researchStatus(now).usable, false);
      assert.equal(state.researchStatus(now).nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
    } finally { state.close(); }
  }
});

test("research results arriving after the five-minute safety deadline are not accepted", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let time = now;
  try {
    setupRules(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => time, withLock: action => action(),
      research: async () => {
        time = new Date(now.getTime() + 300000);
        return { research: { picks: [pick("NKE"), pick("SLM")] } };
      } });
    await assert.rejects(refresh(true), /request expired/);
    assert.equal(state.researchStatus(time).usable, false);
    assert.equal(client.calls.length, 0);
  } finally { state.close(); }
});

test("turning research off during an attempt stops further paid attempts", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let attempts = 0;
  try {
    setupRules(state, { researchMaxAttempts: 5 });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async () => {
        attempts++;
        state.update({ kind: "buy", enabled: false }, undefined, false);
        throw new ResearchCandidateError("No matching stocks");
      } });
    await assert.rejects(refresh(false), /settings\/connection changed/);
    assert.equal(attempts, 1);
    assert.equal(state.researchStatus(now).usable, false);
  } finally { state.close(); }
});

test("retrying a short batch keeps the saved return threshold and excludes previous attempts", async () => {
  const state = openResearchedBuy(":memory:"), inputs = [];
  const client = broker({ histories: [["NKE", 90], ["SLM", 90], ["CAT", 130], ["PWR", 140]] });
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10, researchMaxAttempts: 5 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async input => {
        inputs.push(structuredClone(input));
        return { research: { picks: (inputs.length === 1 ? ["NKE", "SLM"] : ["CAT", "PWR"]).map(pick) } };
      } });
    const pool = await refresh(true);
    assert.deepEqual(pool.candidates.map(item => item.symbol), ["CAT", "PWR"]);
    assert.deepEqual(inputs[1].excludeSymbols, ["NKE", "SLM"]);
    assert.equal(state.read().rules.minimumReturnPct, 10);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); }
});

test("rejected batches remain excluded after all attempts fail and the app restarts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-shortfall-")), path = join(folder, "state.sqlite");
  const batches = [["NKE", "SLM"], ["CAT", "PWR"], ["DE", "HON"], ["KO", "PEP"], ["JNJ", "PG"]];
  const client = broker({ histories: [...batches.flatMap(([first, second]) => [[first, 130], [second, 90]]),
    ["MSFT", 130], ["AAPL", 140]] });
  let state = openResearchedBuy(path), calls = 0;
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10, researchMaxAttempts: 5 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async input => {
        assert.deepEqual([...input.excludeSymbols].sort(), batches.slice(0, calls).flat().sort());
        return { research: { picks: batches[calls++].map(pick) } };
      } });
    await assert.rejects(refresh(true), /Only 1 stocks passed/);
    assert.equal(calls, 5);
    assert.equal(state.researchStatus(now).usable, false);
    assert.equal(state.researchStatus(now).nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
    state.close(); state = openResearchedBuy(path);
    const next = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async input => {
        assert.deepEqual(input.excludeSymbols, batches.flat().sort());
        return { research: { picks: [pick("MSFT"), pick("AAPL")] } };
      } });
    const pool = await next(true);
    assert.deepEqual(pool.candidates.map(item => item.symbol), ["MSFT", "AAPL"]);
    assert.equal(state.read().rules.minimumReturnPct, 10);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("the next daily research excludes stocks from a one-attempt short batch", async () => {
  const state = openResearchedBuy(":memory:");
  const client = broker({ histories: [["NKE", 130], ["SLM", 90], ["CAT", 130], ["PWR", 140]] });
  let calls = 0;
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async input => {
        calls++;
        if (calls === 1) return { research: { picks: [pick("NKE"), pick("SLM")] } };
        assert.deepEqual(input.excludeSymbols, ["NKE", "SLM"]);
        return { research: { picks: [pick("CAT"), pick("PWR")] } };
      } });
    assert.equal((await refresh(true)).candidates.length, 1);
    assert.deepEqual((await refresh(true)).candidates.map(item => item.symbol), ["CAT", "PWR"]);
    assert.equal(calls, 2);
  } finally { state.close(); }
});

test("unsupported research rotates focus on the next confirmed refresh, even after restart", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-focus-")), path = join(folder, "state.sqlite");
  const client = broker(), focuses = [];
  let state = openResearchedBuy(path);
  try {
    setupRules(state);
    const makeRefresh = () => createResearchRefresh({ state, getClient: () => client, clock: () => now,
      withLock: action => action(), research: async input => {
        focuses.push(input.searchFocus);
        throw new ResearchCandidateError("The AI could not support all requested stocks.");
      } });
    await assert.rejects(makeRefresh()(true), /could not support/);
    await makeRefresh()(false);
    assert.equal(focuses.length, 1);
    state.close(); state = openResearchedBuy(path);
    await assert.rejects(makeRefresh()(true), /could not support/);
    assert.equal(focuses.length, 2);
    assert.notEqual(focuses[0], focuses[1]);
    assert.equal(state.researchStatus(now).usable, false);
    assert.equal(client.calls.length, 0);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("interval research avoids recent stocks, respects the interval and blocks repeats without paid retries", async () => {
  const state = openResearchedBuy(":memory:"), client = broker({ histories: [["CAT", 130], ["PWR", 140]] });
  let time = now, calls = 0;
  try {
    setupRules(state, { researchEveryInterval: true, intervalMinutes: 1 });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    seed(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => time, withLock: action => action(),
      research: async input => {
        calls++;
        if (calls === 1) {
          assert.deepEqual(input.excludeSymbols, ["NKE", "SLM"]);
          return { research: { picks: [pick("CAT"), pick("PWR")] } };
        }
        assert.deepEqual(input.excludeSymbols, ["CAT", "NKE", "PWR", "SLM"]);
        return { research: { picks: [pick("NKE"), pick("PWR")] } };
      } });
    time = new Date(now.getTime() + 59999); await refresh(false); assert.equal(calls, 0);
    time = new Date(now.getTime() + 60000);
    const pool = await refresh(false);
    assert.deepEqual(pool.candidates.map(item => item.symbol), ["CAT", "PWR"]);
    time = new Date(now.getTime() + 120000);
    await assert.rejects(refresh(false), /repeated a stock/);
    assert.equal(state.researchStatus(time).usable, false);
    time = new Date(now.getTime() + 180000); await refresh(false);
    assert.equal(calls, 2);
  } finally { state.close(); }
});

test("the buy runner refreshes interval research when due even if buying is blocked", async () => {
  const state = openResearchedBuy(":memory:"), client = broker({ cash: 0 });
  let time = now, refreshes = 0, buys = 0;
  try {
    setupRules(state, { researchEveryInterval: true, intervalMinutes: 1 });
    state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    const check = runner(state, client, { clock: () => time, buy: async () => { buys++; },
      refresh: async () => { refreshes++; seed(state, time, [pick("CAT"), pick("PWR")]); } });
    await check(); assert.equal(refreshes, 0);
    time = new Date(now.getTime() + 60000); await check();
    assert.equal(refreshes, 1);
    assert.equal(buys, 0);
  } finally { state.close(); }
});

test("an interrupted research attempt is persisted and does not retry automatically", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  try {
    setupRules(state, { researchEveryInterval: true, intervalMinutes: 1 });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async () => {
        assert.match(state.researchStatus(now).error, /interrupted or is still running/);
        throw Error("Provider unavailable");
      } });
    await assert.rejects(refresh(false), /Provider unavailable/);
    assert.equal(state.researchStatus(new Date(now.getTime() + 60000)).usable, false);
    assert.equal(state.researchStatus(now).nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
  } finally { state.close(); }
});

test("interrupted research retry requires separate confirmation", () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state);
    const rules = { ...state.read().rules, retryInterruptedResearch: true };
    assert.throws(() => state.update({ kind: "rules", rules }, undefined, false), /Confirm the additional paid retry/);
    state.update({ kind: "rules", rules }, undefined, true);
    assert.equal(state.read().rules.retryInterruptedResearch, true);
    assert.throws(() => setupRules(state, { retryInterruptedResearch: "yes" }), /valid research rules/);
  } finally { state.close(); }
});

test("interrupted research can retry once after five minutes only with opt-in", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let time = now, attempts = 0;
  try {
    setupRules(state, { retryInterruptedResearch: true, researchMaxAttempts: 5 });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    state.saveResearch(state.read(), null, "Research was interrupted or is still running; check before manually retrying.", now);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => time, withLock: action => action(),
      research: async () => { attempts++; throw new ResearchCandidateError("No matching stocks"); } });
    assert.equal(state.researchStatus(time).nextResearchAt, new Date(now.getTime() + 300000).toISOString());
    time = new Date(now.getTime() + 299999);
    await refresh(false);
    assert.equal(attempts, 0);
    time = new Date(now.getTime() + 300000);
    await assert.rejects(refresh(false), /No matching stocks/);
    assert.equal(attempts, 1);
    assert.equal(state.researchStatus(time).nextResearchAt, new Date(time.getTime() + 86400000).toISOString());
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); }
});

test("a successful interrupted retry produces verified research without placing orders", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  const retryTime = new Date(now.getTime() + 300000);
  try {
    setupRules(state, { retryInterruptedResearch: true });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    state.saveResearch(state.read(), null, "Research was interrupted or is still running; check before manually retrying.", now);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => retryTime, withLock: action => action(),
      research: async () => ({ research: { picks: [pick("NKE"), pick("SLM")] } }) });
    await refresh(false);
    const result = state.researchStatus(retryTime);
    assert.equal(result.usable, true);
    assert.deepEqual(result.pool.candidates.map(item => item.symbol), ["NKE"]);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally { state.close(); }
});

test("interrupted research never retries while OFF, locked, disconnected or outside market hours", async () => {
  for (const situation of ["off", "locked", "disconnected", "closed"]) {
    const state = openResearchedBuy(":memory:"), client = broker();
    const retryTime = situation === "closed" ? new Date("2026-12-21T23:00:00Z") : new Date(now.getTime() + 300000);
    let attempts = 0;
    try {
      setupRules(state, { retryInterruptedResearch: true });
      if (situation !== "off") state.update({ kind: "buy", enabled: true }, "mock", true);
      state.saveResearch(state.read(), null, "Research was interrupted or is still running; check before manually retrying.", now);
      const refresh = createResearchRefresh({ state, getClient: () => situation === "disconnected" ? null : client,
        clock: () => retryTime, withLock: action => action(), isLocked: () => situation === "locked",
        research: async () => { attempts++; } });
      await assert.rejects(refresh(false), /settings\/connection changed|Connect Robinhood/);
      assert.equal(attempts, 0, situation);
      assert.equal(state.researchStatus(retryTime).interrupted, true);
    } finally { state.close(); }
  }
});

test("interrupted-retry limit persists after restart and never bypasses a research lock", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-retry-")), path = join(folder, "state.sqlite");
  let state = openResearchedBuy(path), attempts = 0;
  try {
    setupRules(state, { retryInterruptedResearch: true });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const marker = "Research was interrupted or is still running; check before manually retrying.";
    state.saveResearch(state.read(), null, marker, now);
    const retryTime = new Date(now.getTime() + 300000);
    const blocked = createResearchRefresh({ state, getClient: () => broker(), clock: () => retryTime,
      withLock: async () => { throw new Error("Research lock unavailable"); }, research: async () => { attempts++; } });
    await assert.rejects(blocked(false), /lock unavailable/);
    assert.equal(attempts, 0);
    assert.equal(state.claimInterruptedRetry(state.read(), retryTime), true);
    state.saveResearch(state.read(), null, marker, retryTime);
    state.close(); state = openResearchedBuy(path);
    assert.equal(state.researchStatus(retryTime).nextResearchAt, new Date(retryTime.getTime() + 86400000).toISOString());
    assert.equal(state.claimInterruptedRetry(state.read(), new Date(retryTime.getTime() + 300000)), false);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("failed provider research does not get the interrupted-retry schedule", () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state, { retryInterruptedResearch: true });
    state.saveResearch(state.read(), null, "Provider unavailable", now);
    assert.equal(state.researchStatus(now).nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
    assert.equal(state.researchStatus(now).interrupted, false);
  } finally { state.close(); }
});

test("the kill switch prevents scheduled research or accepting results after it changes", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let locked = true, epoch = 0, calls = 0;
  try {
    setupRules(state, { researchEveryInterval: true, intervalMinutes: 1 });
    state.update({ kind: "buy", enabled: true }, "mock", true);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      isLocked: () => locked, killRevision: () => epoch,
      research: async () => { calls++; epoch++; return { research: { picks: [pick("NKE"), pick("SLM")] } }; } });
    await assert.rejects(refresh(false), /settings\/connection changed/);
    assert.equal(calls, 0);
    assert.equal(state.researchStatus(now).nextResearchAt, null);
    locked = false;
    await assert.rejects(refresh(false), /settings\/connection changed/);
    assert.equal(calls, 1);
    assert.equal(state.researchStatus(now).usable, false);
    assert.equal(state.researchStatus(now).nextResearchAt, new Date(now.getTime() + 86400000).toISOString());
  } finally { state.close(); }
});

test("recent researched symbols survive restarts and expire after 30 days", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-history-")), path = join(folder, "state.sqlite");
  let state = openResearchedBuy(path);
  try {
    setupRules(state); seed(state);
    state.close(); state = openResearchedBuy(path);
    assert.deepEqual(state.recentResearchSymbols(new Date(now.getTime() + 86400000)), ["NKE", "SLM"]);
    assert.deepEqual(state.recentResearchSymbols(new Date(now.getTime() + 31 * 86400000)), []);
  } finally { state.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("manual research saves sourced candidates and explicit history exclusions without orders", async () => {
  const state = openResearchedBuy(":memory:"), client = broker(), researchCalls = [];
  try {
    setupRules(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now,
      withLock: action => action(), research: async input => { researchCalls.push(input); return { research: { picks: [pick("NKE"), pick("SLM")] } }; } });
    const pool = await refresh(true);
    assert.deepEqual(pool.candidates.map(item => item.symbol), ["NKE"]);
    assert.match(pool.excluded[0].exclusion, /below 10%/);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(researchCalls[0].years, 1);
    assert.deepEqual(researchCalls[0].sectors, ["Industrials"]);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
    assert.equal(client.calls[0].args.adjustment_type, "split");
    await refresh(false);
    assert.equal(researchCalls.length, 1);
  } finally { state.close(); }
});

test("research pools use the OpenAI model independently of the assistant provider", () => {
  const provider = process.env.ORBIT_AI_PROVIDER, model = process.env.OPENAI_MODEL;
  const state = openResearchedBuy(":memory:");
  try {
    process.env.ORBIT_AI_PROVIDER = "ollama";
    process.env.OPENAI_MODEL = "gpt-6.1-terra";
    setupRules(state); seed(state);
    assert.equal(state.researchStatus(now).usable, true);
    process.env.ORBIT_AI_PROVIDER = "openai";
    process.env.OPENAI_MODEL = "gpt-6.1-terra";
    assert.equal(state.researchStatus(now).usable, true);
    seed(state);
    assert.equal(state.researchStatus(now).usable, true);
    process.env.OPENAI_MODEL = "gpt-6.3-astra";
    assert.equal(state.researchStatus(now).usable, false);
    assert.equal(state.read().buyEnabled, false);
  } finally {
    state.close();
    if (provider === undefined) delete process.env.ORBIT_AI_PROVIDER; else process.env.ORBIT_AI_PROVIDER = provider;
    if (model === undefined) delete process.env.OPENAI_MODEL; else process.env.OPENAI_MODEL = model;
  }
});

test("default researched buying uses OpenAI search/strict JSON and produces accepted stocks even with an Ollama assistant", async () => {
  const state = openResearchedBuy(":memory:"), client = broker({ histories: [["NKE", 130], ["SLM", 140]] });
  const originalFetch = globalThis.fetch, provider = process.env.ORBIT_AI_PROVIDER,
    key = process.env.OPENAI_API_KEY, model = process.env.OPENAI_MODEL;
  const requests = [];
  try {
    setupRules(state);
    process.env.ORBIT_AI_PROVIDER = "ollama";
    process.env.OPENAI_API_KEY = "test-only-not-an-api-key";
    process.env.OPENAI_MODEL = "gpt-6.1-terra";
    globalThis.fetch = async (url, options) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(options.headers.Authorization, "Bearer test-only-not-an-api-key");
      const body = JSON.parse(options.body); requests.push(body);
      const text = "NKE and SLM company results describe business growth and earnings risks. [source]";
      const content = body.tools ? [{ type: "output_text", text, annotations: [{
        type: "url_citation", title: "Company results", url: "https://example.com/company-results",
        start_index: text.indexOf("[source]"), end_index: text.length,
      }] }] : [{ type: "output_text", text: JSON.stringify({ error: null, picks: ["NKE", "SLM"].map(symbol => {
        const { sources, ...fields } = pick(symbol);
        return { ...fields, sourceIds: [1] };
      }) }) }];
      const output = [{ type: "message", content }];
      if (body.tools) output.unshift({ type: "web_search_call", status: "completed" });
      return { ok: true, json: async () => ({ status: "completed", output }) };
    };
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now,
      withLock: action => action() });
    const pool = await refresh(true);
    assert.deepEqual(pool.candidates.map(item => item.symbol), ["NKE", "SLM"]);
    assert.equal(pool.candidates[0].sources[0].url, "https://example.com/company-results");
    assert.equal(pool.excluded.length, 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].text.format.strict, true);
    assert.equal(state.researchStatus(now).usable, true);
    assert.equal(state.read().buyEnabled, false);
    assert.equal(client.calls.some(call => call.name === "place_equity_order"), false);
  } finally {
    state.close(); globalThis.fetch = originalFetch;
    for (const [name, value] of [["ORBIT_AI_PROVIDER", provider], ["OPENAI_API_KEY", key], ["OPENAI_MODEL", model]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("failed paid research blocks buying and scheduled retries, without unsourced fallback", async () => {
  const state = openResearchedBuy(":memory:"), client = broker();
  let requests = 0;
  try {
    setupRules(state); seed(state);
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now, withLock: action => action(),
      research: async () => { requests++; throw Error("Ollama HTTP 402"); } });
    await assert.rejects(refresh(true), /402/);
    assert.equal(state.researchStatus(now).usable, false);
    assert.match(state.researchStatus(now).error, /402/);
    await refresh(false);
    assert.equal(requests, 1);
    state.update({ kind: "buy", enabled: true }, "mock", true);
    await runner(state, client, { refresh })();
    assert.equal(requests, 1);
    assert.equal(state.journal().length, 0);
  } finally { state.close(); }
});

test("exact historical threshold passes without a floating-point rounding exclusion", async () => {
  const state = openResearchedBuy(":memory:"), client = broker({ histories: [["NKE", 120], ["SLM", 119]] });
  try {
    setupRules(state, { minimumReturnPct: 20 });
    const refresh = createResearchRefresh({ state, getClient: () => client, clock: () => now,
      withLock: action => action(), research: async () => ({ research: { picks: [pick("NKE"), pick("SLM")] } }) });
    assert.deepEqual((await refresh(true)).candidates.map(item => item.symbol), ["NKE"]);
  } finally { state.close(); }
});

test("random researched buys obey saved amounts, shared ticker ledger, intervals and persistent daily cap", async () => {
  const state = openResearchedBuy(":memory:"), client = broker(), buys = [];
  try {
    setupRules(state, { dailyBuyCapDollars: 5, intervalMinutes: 1 });
    state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    let time = now;
    const check = runner(state, client, { clock: () => time, buy: async (symbol, amount, guard) => { guard(); buys.push([symbol, amount]); },
      readBuys: async () => ({ day: dayKey(now), spent: 1, bought: new Set(["NKE"]) }) });
    await check();
    assert.deepEqual(buys, [["SLM", 5]]);
    assert.deepEqual(state.buyBudget(dayKey(now), "mock"), { usedCents: 500, unknownBatches: 0 });
    await check();
    time = new Date(now.getTime() + 60000); await check();
    assert.equal(buys.length, 1);
    state.update({ kind: "buy", enabled: false }, undefined, false);
    state.update({ kind: "buy", enabled: true }, "mock", true);
    await check();
    assert.equal(buys.length, 1);
  } finally { state.close(); }
});

test("researched batch reserves the full amount and requests distinct stocks", async () => {
  const state = openResearchedBuy(":memory:"), client = broker(), buys = [];
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
    state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    await runner(state, client, { buy: async (symbol, dollars, guard) => {
      guard();
      assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 1000);
      buys.push([symbol, dollars]);
    } })();
    assert.deepEqual(buys, [["NKE", 5], ["SLM", 5]]);
    assert.deepEqual(client.calls.filter(call => call.name === "get_equity_quotes").map(call => call.args.symbols), [["NKE", "SLM"]]);
    assert.equal(state.journal()[0].status, "submitted");
  } finally { state.close(); }
});

test("a missing quote in a batched research buy blocks the whole batch", async () => {
  const state = openResearchedBuy(":memory:"), client = broker(), buys = [];
  const originalCall = client.callTool;
  client.callTool = async request => {
    const result = await originalCall(request);
    if (request.name === "get_equity_quotes") result.structuredContent.results.pop();
    return result;
  };
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
    state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    await runner(state, client, { buy: async symbol => buys.push(symbol) })();
    assert.deepEqual(buys, []);
    assert.equal(state.journal().length, 0);
    assert.match(state.read().message, /quote is missing, invalid or stale/);
  } finally { state.close(); }
});

test("full researched batches fail closed for insufficient candidates, cash, shared cap or an unclear order", async () => {
  for (const scenario of ["candidates", "cash", "cap", "unclear"]) {
    const state = openResearchedBuy(":memory:"), buys = [];
    try {
      setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
      state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
      const client = broker({ cash: scenario === "cash" ? 9 : 100 });
      const check = runner(state, client, {
        readBuys: async () => ({ day: dayKey(now), spent: scenario === "cap" ? 995 : 0,
          bought: new Set(scenario === "candidates" ? ["NKE"] : []) }),
        buy: async symbol => { buys.push(symbol); if (scenario === "unclear") throw Error("Unknown broker outcome"); },
      });
      await check(); await check();
      if (scenario === "unclear") {
        assert.deepEqual(buys, ["NKE"]);
        assert.equal(state.read().buyPaused, true);
        assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 1000);
      } else {
        assert.equal(buys.length, 0, scenario);
        assert.equal(state.journal().length, 0, scenario);
        if (scenario === "candidates") assert.match(state.read().message, /1 of 2 research stocks remain unreserved today; need 2/);
        if (scenario === "cap") assert.match(state.read().message, /shared \$1000\.00 buy limit/);
      }
    } finally { state.close(); }
  }
});

test("a settings change after the first batch order stops the rest and retains the full reservation", async () => {
  const state = openResearchedBuy(":memory:"), buys = [];
  try {
    setupRules(state, { batchDollars: 10, perStockDollars: 5, dailyBuyCapDollars: 10 });
    state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    await runner(state, broker(), { buy: async symbol => {
      buys.push(symbol);
      state.update({ kind: "buy", enabled: false }, undefined, false);
    } })();
    assert.deepEqual(buys, ["NKE"]);
    assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 1000);
    assert.equal(state.read().buyPaused, true);
  } finally { state.close(); }
});

test("OFF, kill lock, closed market, insufficient cash and pending orders never request a buy", async () => {
  for (const scenario of ["off", "locked", "closed", "cash", "orders"]) {
    const state = openResearchedBuy(":memory:"), client = broker({ cash: scenario === "cash" ? 0 : 100,
      orders: scenario === "orders" ? [{ symbol: "AAPL", side: "buy" }] : [] });
    let bought = false, refreshed = false;
    try {
      setupRules(state);
      if (scenario !== "off") state.update({ kind: "buy", enabled: true }, "mock", true);
      seed(state);
      await runner(state, client, { buy: async () => { bought = true; }, refresh: async () => { refreshed = true; },
        isLocked: () => scenario === "locked", clock: () => scenario === "closed" ? new Date("2026-12-21T22:00:00Z") : now })();
      assert.equal(bought, false, scenario);
      assert.equal(refreshed, false, scenario);
      assert.equal(state.journal().length, 0, scenario);
    } finally { state.close(); }
  }
});

test("buy waiting status identifies insufficient cash, buying power and open orders", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state); state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    await runner(state, broker({ cash: 1, power: 5, orders: [{ symbol: "AAPL", side: "buy" }] }))();
    assert.match(state.read().message, /1 open equity order/);
    assert.match(state.read().message, /verified cash \$1\.00/);
    assert.match(state.read().message, /buying power \$5\.00 must exceed/);
    assert.equal(state.journal().length, 0);
  } finally { state.close(); }
});

test("a fully reserved research pool reports why more buying is waiting", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state); state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    await runner(state, broker(), { readBuys: async () => ({
      day: dayKey(now), spent: 10, bought: new Set(["NKE", "SLM"]),
    }) })();
    assert.match(state.read().message, /0 of 2 research stocks remain unreserved today/);
    assert.match(state.read().message, /Research now \(paid\)/);
    assert.equal(state.journal().length, 0);
  } finally { state.close(); }
});

test("settings changes and unclear submissions block retries and retain reserved budget", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state); state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    const changing = broker({ before: name => { if (name === "get_equity_quotes") state.update({ kind: "buy", enabled: false }, undefined, false); } });
    await runner(state, changing, { buy: async () => { throw Error("Must not buy"); } })();
    assert.equal(state.journal().length, 0);
    state.update({ kind: "buy", enabled: true }, "mock", true);
    let attempts = 0;
    const check = runner(state, broker(), { buy: async () => { attempts++; throw Error("Unknown broker outcome"); } });
    await check(); await check();
    assert.equal(attempts, 1);
    assert.equal(state.read().buyPaused, true);
    assert.equal(state.buyBudget(dayKey(now), "mock").usedCents, 500);
    assert.equal(state.journal()[0].status, "failed");
  } finally { state.close(); }
});

test("replaced research evidence prevents buying a previously eligible candidate", async () => {
  const state = openResearchedBuy(":memory:");
  try {
    setupRules(state); state.update({ kind: "buy", enabled: true }, "mock", true); seed(state);
    const client = broker({ before: name => { if (name === "get_equity_quotes") seed(state, now, [pick("SLB")]); } });
    let buys = 0;
    await runner(state, client, { buy: async () => { buys++; } })();
    assert.equal(buys, 0);
    assert.equal(state.journal().length, 0);
  } finally { state.close(); }
});
