import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { automaticOrderPlan, dynamicAutomaticOrderPlan, DEFAULT_AUTOMATIC_RULES, gainTrimPlan, openAutomaticTrading, createAutomaticRunner, withAutomationLock, createLocalAutomationQueue, AutomationBusyError, refreshAutomaticStatus } from "./automatic-trading.js";
import { newBuyState, RANDOM_BUY_SYMBOLS } from "./trade.js";
import { DatabaseSync } from "node:sqlite";
const now = new Date("2026-12-17T15:00:00Z");

test("local scheduled checks wait their turn and release the queue after errors", async () => {
  const events = [];
  let releaseFirst;
  const wait = new Promise(resolve => { releaseFirst = resolve; });
  const queue = createLocalAutomationQueue(async action => action());
  const first = queue(async () => { events.push("first start"); await wait; events.push("first end"); });
  const second = queue(async () => { events.push("second"); throw new Error("expected error"); });
  const third = queue(async () => { events.push("third"); });
  await Promise.resolve();
  assert.deepEqual(events, ["first start"]);
  releaseFirst();
  await first;
  await assert.rejects(second, /expected error/);
  await third;
  assert.deepEqual(events, ["first start", "first end", "second", "third"]);
});

test("queued scheduled checks retain the real lock and leave unknown locks untouched", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-queued-lock-")), path = join(folder, "equity-automation.lock");
  try {
    let active = 0, maximum = 0;
    const queue = createLocalAutomationQueue(action => withAutomationLock(path, action));
    await Promise.all([1, 2, 3].map(() => queue(async () => {
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
    })));
    assert.equal(maximum, 1);
    writeFileSync(path, "unknown owner");
    await assert.rejects(queue(async () => { throw new Error("must not run"); }), /no verified active owner/);
    assert.equal(readFileSync(path, "utf8"), "unknown owner");
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

function broker({ cash = 100, buyingPower = 100, positions = [], orders = [], quotePrices = {} } = {}) {
  const calls = [];
  return { calls, async callTool({ name, arguments: args }) {
    calls.push({ name, args });
    const data = name === "get_accounts" ? { accounts: [{ agentic_allowed: true, account_number: "mock-account" }] }
      : name === "get_portfolio" ? { cash, buying_power: { buying_power: buyingPower } }
      : name === "get_equity_positions" ? { positions }
      : name === "get_equity_orders" ? { orders }
      : name === "get_equity_quotes" ? { results: args.symbols.map(symbol => ({
        symbol, quote: { state: "active", has_traded: true, bid_price: quotePrices[symbol] ?? 100,
          ask_price: (quotePrices[symbol] ?? 100) * 1.001, venue_bid_time: now.toISOString(), venue_ask_time: now.toISOString() },
      })) } : (() => { throw new Error("Unexpected broker order in fixture"); })();
    return { structuredContent: data };
  } };
}
function runner(state, client, changes = {}) {
  return createAutomaticRunner({ state, getClient: () => client, clock: () => now,
    readBuys: async () => newBuyState(), buy: async () => {}, sell: async () => {},
    isLocked: () => false, killRevision: () => 0, withLock: action => action(), log: () => {}, ...changes });
}

test("manual status refresh persists fresh funds and explains a whole-batch shortfall without orders", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-manual-status-")), path = join(folder, "auto.sqlite");
  let store = openAutomaticTrading(path);
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 5, perStockDollars: 1, dailyBuyCapDollars: 20, intervalMinutes: 1, lossDollars: 5 } }, undefined, false);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    store.rememberSnapshot({ cash: 100, buyingPower: 100, excludedHoldings: 0 }, 0, new Date(now.getTime() - 600000));
    const before = store.read(), client = broker({ cash: 4.37, buyingPower: 4.37 });
    const check = () => refreshAutomaticStatus({ state: store, getClient: () => client,
      readBuys: async () => newBuyState(), isLocked: () => false, clock: () => now });
    const result = await check();
    assert.equal(result.snapshot.cash, 4.37);
    assert.equal(result.snapshot.at, now.toISOString());
    assert.match(result.snapshot.checkMessage, /Cash \$4.37 is below the \$5.00 batch/);
    assert.match(result.snapshot.checkMessage, /must be ABOVE \$5.00/);
    assert.match(result.snapshot.checkMessage, /No orders requested/);
    assert.deepEqual(store.read(), before);
    assert.deepEqual(store.journal(), []);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 0, unknownBatches: 0 });
    store.close(); store = openAutomaticTrading(path);
    assert.deepEqual(store.snapshot(), result.snapshot);
    store.update({ kind: "buy-rules", rules: { ...before.rules, batchDollars: 4 } }, undefined, true);
    assert.match((await check()).snapshot.checkMessage, /No current funds, budget or open-order blocker/);
    assert.deepEqual(store.journal(), []);
    assert.ok(client.calls.every(call => ["get_accounts", "get_portfolio", "get_equity_positions", "get_equity_orders", "get_equity_quotes"].includes(call.name)));
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("manual status reports orders, caps, intervals and pauses without consuming or resetting them", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 4, perStockDollars: 1, dailyBuyCapDollars: 4, intervalMinutes: 60, lossDollars: 5 } }, undefined, false);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    assert.ok(store.claim("buy", store.read(), now));
    store.lossPause("Existing pause");
    const before = store.read(), journal = store.journal();
    const client = broker({ orders: [{ symbol: "NKE", side: "buy" }] });
    const result = await refreshAutomaticStatus({ state: store, getClient: () => client,
      readBuys: async () => ({ day: "2026-12-17", spent: 999, bought: new Set() }), isLocked: () => true, clock: () => now });
    for (const pattern of [/PAUSED/, /Kill Switch/, /open equity orders/, /Remaining daily auto-buy budget/,
      /earliest eligible check/, /still marked running/, /\$1000 daily buy limit/]) assert.match(result.snapshot.checkMessage, pattern);
    assert.deepEqual(store.read(), before);
    assert.deepEqual(store.journal(), journal);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 400, unknownBatches: 0 });
    const closed = await refreshAutomaticStatus({ state: store, getClient: () => client,
      readBuys: async () => newBuyState(), isLocked: () => false, clock: () => new Date("2026-12-17T22:00:00Z") });
    assert.match(closed.snapshot.checkMessage, /Outside regular market hours/);
    assert.deepEqual(store.read(), before);
  } finally { store.close(); }
});

test("manual status failures and settings changes preserve the previous snapshot", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    store.rememberSnapshot({ cash: 5, buyingPower: 5, excludedHoldings: 0 }, 0, now);
    const previous = store.snapshot(), before = store.read(), client = broker();
    const options = { state: store, getClient: () => client, readBuys: async () => newBuyState(), isLocked: () => false, clock: () => now };
    await assert.rejects(refreshAutomaticStatus({ ...options, getClient: () => null }), /Connect Robinhood/);
    const unavailable = { callTool: async () => { throw new Error("Broker unavailable"); } };
    await assert.rejects(refreshAutomaticStatus({ ...options, getClient: () => unavailable }), /Broker unavailable/);
    assert.deepEqual(store.snapshot(), previous);
    assert.deepEqual(store.read(), before);
    await assert.rejects(refreshAutomaticStatus({ ...options, readBuys: async () => {
      store.update({ kind: "buy", enabled: false }, undefined, false);
      return newBuyState();
    } }), /changed/);
    assert.deepEqual(store.snapshot(), previous);
    assert.equal(store.read().buyEnabled, false);
    assert.deepEqual(store.journal(), []);
    assert.throws(() => store.rememberSnapshot({ cash: 100, buyingPower: 100, excludedHoldings: 0 }, 0, now, before), /changed/);
    assert.deepEqual(store.snapshot(), previous);
  } finally { store.close(); }
});

test("fractional batch uses five distinct $2 orders for $10 at 20% and rejects ambiguous sizing", () => {
  assert.deepEqual(automaticOrderPlan(DEFAULT_AUTOMATIC_RULES), { count: 5, dollars: 2, total: 10 });
  assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, fractionPct: 30 }), /dividing/);
  assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, batchDollars: 10.01 }), /exact cent/);
  assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, batchDollars: 100, fractionPct: 50 }), /20/);
});

test("one-dollar batches size five purchases for five dollars and persist without enabling", () => {
  const store = openAutomaticTrading(":memory:");
  try {
    const rules = { ...DEFAULT_AUTOMATIC_RULES, batchDollars: 5, fractionPct: 20 };
    assert.deepEqual(automaticOrderPlan(rules), { count: 5, dollars: 1, total: 5 });
    store.update({ kind: "rules", rules }, undefined, false);
    assert.deepEqual(store.read().rules, rules);
    assert.equal(store.read().buyEnabled, false);
    assert.equal(store.read().harvestEnabled, false);
  } finally { store.close(); }
});

test("dollar-per-stock sizing needs no fraction and panel saves preserve the other bot rules", () => {
  const store = openAutomaticTrading(":memory:");
  try {
    const buyRules = { batchDollars: 6, perStockDollars: 1, intervalMinutes: 30, lossDollars: 4 };
    assert.deepEqual(automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, ...buyRules }), { count: 6, dollars: 1, total: 6 });
    assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, ...buyRules, batchDollars: 6.5 }), /exact multiple/);
    assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, ...buyRules, perStockDollars: 1.001 }), /exact cent/);
    assert.throws(() => automaticOrderPlan({ ...DEFAULT_AUTOMATIC_RULES, ...buyRules, perStockDollars: 0 }), /exact cent/);
    store.update({ kind: "buy-rules", rules: { ...buyRules, gainDollars: 999 } }, undefined, false);
    assert.equal(store.read().rules.gainDollars, 5);
    assert.equal(store.read().rules.fractionPct, undefined);
    store.update({ kind: "harvest-rules", rules: { gainDollars: 2, batchDollars: 99, intervalMinutes: 999 } }, undefined, false);
    assert.deepEqual(store.read().rules, { ...buyRules, gainDollars: 2, dailyBuyCapDollars: 0 });
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    assert.throws(() => store.update({ kind: "harvest-rules", rules: { gainDollars: 3 } }, undefined, false), /Confirm/);
    store.update({ kind: "harvest-rules", rules: { gainDollars: 3 } }, undefined, true);
    assert.equal(store.read().buyEnabled, true);
    assert.equal(store.read().rules.batchDollars, 6);
  } finally { store.close(); }
});

test("daily auto-buy cap reserves full batches across instances, restarts and failed requests", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-buy-cap-")), path = join(folder, "auto.sqlite");
  let first, second;
  try {
    first = openAutomaticTrading(path);
    first.update({ kind: "buy-rules", rules: { batchDollars: 5, perStockDollars: 1, intervalMinutes: 1, lossDollars: 5, dailyBuyCapDollars: 10 } }, undefined, false);
    first.update({ kind: "buy", enabled: true }, "mock-account", true);
    second = openAutomaticTrading(path);
    const id = first.claim("buy", first.read(), now);
    assert.ok(id); first.finish(id, "Mock batch submitted");
    const later = new Date(now.getTime() + 60000);
    const secondId = second.claim("buy", second.read(), later);
    assert.ok(secondId);
    second.fail(secondId, "buy", "Unclear mock outcome");
    second.update({ kind: "buy", enabled: false }, undefined, false);
    second.update({ kind: "buy", enabled: true }, "mock-account", true);
    assert.equal(first.claim("buy", first.read(), new Date(now.getTime() + 120000)), null);
    assert.match(first.read().message, /Remaining budget cannot cover/);
    assert.deepEqual(first.buyBudget("2026-12-17", "mock-account"), { usedCents: 1000, unknownBatches: 0 });
    first.close(); first = openAutomaticTrading(path);
    assert.equal(first.read().rules.dailyBuyCapDollars, 10);
    assert.deepEqual(first.buyBudget("2026-12-17", "mock-account"), { usedCents: 1000, unknownBatches: 0 });
    assert.ok(first.claim("buy", first.read(), new Date("2026-12-18T15:00:00Z")));
    assert.deepEqual(first.buyBudget("2026-12-18", "mock-account"), { usedCents: 500, unknownBatches: 0 });
    assert.throws(() => first.update({ kind: "buy-rules", rules: { ...first.read().rules, dailyBuyCapDollars: 10.001 } }, undefined, true), /exact|cents/);
    assert.throws(() => first.update({ kind: "buy-rules", rules: { ...first.read().rules, dailyBuyCapDollars: -1 } }, undefined, true), /exact|cents/);
  } finally { first?.close(); second?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("unknown older buy batches block a newly configured daily cap without assuming zero spend", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-buy-legacy-")), path = join(folder, "auto.sqlite");
  const store = openAutomaticTrading(path);
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 5, perStockDollars: 1, intervalMinutes: 1, lossDollars: 5, dailyBuyCapDollars: 10 } }, undefined, false);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO automatic_jobs VALUES(?,?,?,?,?,'submitted','Older batch')")
      .run("old-job", "buy", "mock-account", "2026-12-17", new Date(now.getTime() - 120000).toISOString());
    db.close();
    assert.equal(store.claim("buy", store.read(), now), null);
    assert.match(store.read().message, /unknown reserved dollar amounts/);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 0, unknownBatches: 1 });
    store.update({ kind: "buy-rules", rules: { ...store.read().rules, dailyBuyCapDollars: 0 } }, undefined, true);
    assert.ok(store.claim("buy", store.read(), now));
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("confirmed reconciliation records canonical legacy requests and allows only remaining daily budget", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-reconcile-")), path = join(folder, "auto.sqlite");
  let store = openAutomaticTrading(path);
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 4, perStockDollars: 1, intervalMinutes: 1, lossDollars: 5, dailyBuyCapDollars: 20 } }, undefined, false);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const db = new DatabaseSync(path);
    for (const [id, price, minutes] of [["old-1", "1.20", 3], ["old-2", "1.00", 2]]) db.prepare("INSERT INTO automatic_jobs VALUES(?,?,?,?,?,'submitted',?)")
      .run(id, "buy", "mock-account", "2026-12-17", new Date(now.getTime() - minutes * 60000).toISOString(),
        `5 random cash-equity buy requests, $${price} each. Broker fills/approval may be pending.`);
    db.close();
    const ledger = { day: "2026-12-17", spent: 21.1, bought: new Set(Array.from({ length: 21 }, (_, index) => `S${index}`)) };
    assert.deepEqual(store.budgetRecovery("2026-12-17", "mock-account"), { eligibleBatches: 2, unsupportedBatches: 0, cents: 1100 });
    assert.throws(() => store.reconcileBuyBudget(store.read(), ledger, now, false), /Confirm/);
    assert.throws(() => store.reconcileBuyBudget(store.read(), { ...ledger, day: "2026-12-16" }, now, true), /cannot verify/);
    assert.throws(() => store.reconcileBuyBudget(store.read(), { ...ledger, spent: 10.99 }, now, true), /cannot verify/);
    assert.throws(() => store.reconcileBuyBudget(store.read(), { ...ledger, bought: new Set(["AAPL"]) }, now, true), /cannot verify/);
    const stale = store.read();
    store.update({ kind: "harvest-rules", rules: { gainDollars: 3 } }, undefined, true);
    assert.throws(() => store.reconcileBuyBudget(stale, ledger, now, true), /changed/);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 0, unknownBatches: 2 });
    assert.deepEqual(store.reconcileBuyBudget(store.read(), ledger, now, true), { recordedBatches: 2, recordedCents: 1100 });
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 1100, unknownBatches: 0 });
    assert.equal(store.read().buyEnabled, true);
    assert.equal(store.read().rules.dailyBuyCapDollars, 20);
    const id = store.claim("buy", store.read(), now); assert.ok(id); store.finish(id, "Mock request");
    const second = store.claim("buy", store.read(), new Date(now.getTime() + 60000)); assert.ok(second); store.finish(second, "Mock request");
    assert.equal(store.claim("buy", store.read(), new Date(now.getTime() + 120000)), null);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 1900, unknownBatches: 0 });
    assert.throws(() => store.reconcileBuyBudget(store.read(), ledger, now, true), /No earlier/);
    store.close(); store = openAutomaticTrading(path);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 1900, unknownBatches: 0 });
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("reconciliation refuses unclear or noncanonical legacy records without partial writes", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-reconcile-fail-")), path = join(folder, "auto.sqlite");
  const store = openAutomaticTrading(path);
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const db = new DatabaseSync(path);
    const message = "5 random cash-equity buy requests, $1.20 each. Broker fills/approval may be pending.";
    db.prepare("INSERT INTO automatic_jobs VALUES(?,?,?,?,?,'submitted',?)").run("complete", "buy", "mock-account", "2026-12-17", now.toISOString(), message);
    db.prepare("INSERT INTO automatic_jobs VALUES(?,?,?,?,?,'failed',?)").run("unclear", "buy", "mock-account", "2026-12-17", now.toISOString(), message);
    db.close();
    const ledger = { day: "2026-12-17", spent: 100, bought: new Set(Array.from({ length: 20 }, (_, index) => `S${index}`)) };
    assert.equal(store.budgetRecovery("2026-12-17", "mock-account").unsupportedBatches, 1);
    assert.throws(() => store.reconcileBuyBudget(store.read(), ledger, now, true), /incomplete or unclear/);
    assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 0, unknownBatches: 2 });
    const edit = new DatabaseSync(path);
    try {
      for (const invalid of [message + "\n", message.replace("$1.20", "$01.20"), message.replace("$1.20", "$21.00"),
        message.replace("5 random", "101 random"), message.replace("5 random", "0 random"),
        message.replace("$1.20", "$0.00"), message + " Extra explanation."]) {
        edit.prepare("UPDATE automatic_jobs SET status='submitted',message=? WHERE id='unclear'").run(invalid);
        assert.equal(store.budgetRecovery("2026-12-17", "mock-account").unsupportedBatches, 1);
        assert.throws(() => store.reconcileBuyBudget(store.read(), ledger, now, true), /incomplete or unclear/);
        assert.deepEqual(store.buyBudget("2026-12-17", "mock-account"), { usedCents: 0, unknownBatches: 2 });
      }
    } finally { edit.close(); }
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("runner obeys an exact daily auto-buy cap and explains its interval before any extra orders", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 5, perStockDollars: 1, intervalMinutes: 1, lossDollars: 5, dailyBuyCapDollars: 10 } }, undefined, false);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    let time = now, sent = 0;
    const run = runner(store, broker(), { clock: () => time, buy: async () => { sent++; } });
    await run(); await run();
    assert.equal(sent, 5);
    assert.match(store.read().message, /Earliest eligible check/);
    time = new Date(now.getTime() + 60000); await run();
    assert.equal(sent, 10);
    time = new Date(now.getTime() + 120000); await run();
    assert.equal(sent, 10);
    assert.match(store.read().message, /daily cap \$10.00/);
    assert.equal(store.read().buyEnabled, true);
    assert.equal(store.read().buyPaused, false);
  } finally { store.close(); }
});

test("dynamic sizing requires a positive cap and explicit authorization", () => {
  const store = openAutomaticTrading(":memory:");
  try {
    const rules = { batchDollars: 10, perStockDollars: 2, intervalMinutes: 1, lossDollars: 5, dailyBuyCapDollars: 5, dynamicSizing: true };
    assert.throws(() => store.update({ kind: "buy-rules", rules }, undefined, false), /Confirm smaller/);
    assert.throws(() => store.update({ kind: "buy-rules", rules: { ...rules, dailyBuyCapDollars: 0 } }, undefined, true), /positive daily/);
    store.update({ kind: "buy-rules", rules }, undefined, true);
    const budget = { usedCents: 0, unknownBatches: 0 }, ledger = newBuyState();
    assert.deepEqual(dynamicAutomaticOrderPlan(store.read().rules, { cash: 4.37, buyingPower: 4.37 }, budget, ledger, now),
      { count: 2, dollars: 2, total: 4 });
    assert.deepEqual(dynamicAutomaticOrderPlan(store.read().rules, { cash: 0.53, buyingPower: 0.53 }, budget, ledger, now),
      { count: 1, dollars: 0.52, total: 0.52 });
    assert.equal(dynamicAutomaticOrderPlan(store.read().rules, { cash: 2, buyingPower: 2 }, { ...budget, unknownBatches: 1 }, ledger, now), null);
    assert.equal(dynamicAutomaticOrderPlan(store.read().rules, { cash: 2, buyingPower: 2 }, { ...budget, usedCents: 500 }, ledger, now), null);
    const nearlyExhausted = { day: "2026-12-17", spent: 0, bought: new Set(RANDOM_BUY_SYMBOLS.slice(1)) };
    assert.deepEqual(dynamicAutomaticOrderPlan(store.read().rules, { cash: 20, buyingPower: 20 }, budget, nearlyExhausted, now),
      { count: 1, dollars: 2, total: 2 });
    nearlyExhausted.bought.add(RANDOM_BUY_SYMBOLS[0]);
    assert.equal(dynamicAutomaticOrderPlan(store.read().rules, { cash: 20, buyingPower: 20 }, budget, nearlyExhausted, now), null);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    assert.throws(() => store.claim("buy", store.read(), now, 1, 21), /Invalid dynamically sized/);
  } finally { store.close(); }
});

test("dynamic auto-buy reserves smaller batches without exceeding either daily request cap", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy-rules", rules: { batchDollars: 10, perStockDollars: 2, dailyBuyCapDollars: 5,
      intervalMinutes: 1, lossDollars: 5, dynamicSizing: true } }, undefined, true);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    let time = now;
    const requests = [], ledger = { day: "2026-12-17", spent: 995, bought: new Set() };
    const run = runner(store, broker({ cash: 4.37, buyingPower: 4.37 }), { clock: () => time,
      readBuys: async () => ledger, buy: async (symbol, dollars) => {
        requests.push({ symbol, dollars }); ledger.spent += dollars; ledger.bought.add(symbol);
      } });
    await run();
    assert.deepEqual(requests.map(request => request.dollars), [2, 2]);
    assert.equal(store.buyBudget("2026-12-17", "mock-account").usedCents, 400);
    time = new Date(now.getTime() + 60000);
    await run();
    assert.deepEqual(requests.map(request => request.dollars), [2, 2, 1]);
    assert.equal(store.buyBudget("2026-12-17", "mock-account").usedCents, 500);
    assert.equal(ledger.spent, 1000);
    time = new Date(now.getTime() + 120000);
    await run();
    assert.equal(requests.length, 3);
    assert.match(store.read().message, /no verified cash, buying power, daily request budget or eligible tickers/i);
  } finally { store.close(); }
});

test("gain trims sell fractional proceeds, not all holdings or all realized gains; loss pauses", () => {
  const rules = { ...DEFAULT_AUTOMATIC_RULES, gainDollars: 1 };
  const holdings = [
    { symbol: "AAPL", quantity: 1, available: 1, average: 1, bid: 1.25 },
    { symbol: "MSFT", quantity: 1, available: 1, average: 1, bid: 1.75 },
  ];
  const plan = gainTrimPlan(holdings, rules);
  assert.equal(plan.net, 1);
  assert.equal(plan.sales[0].quantity, 0.2);
  assert.equal(plan.sales[0].estimatedProceeds, 0.25);
  assert.equal(plan.sales[0].estimatedRealizedGain, 0.05);
  assert.ok(plan.sales[1].estimatedProceeds <= 0.75);
  assert.ok(plan.sales[1].quantity < 1);
  assert.equal(gainTrimPlan(holdings, DEFAULT_AUTOMATIC_RULES).sales.length, 0);
  const losing = [{ symbol: "AAPL", quantity: 1, available: 1, average: 10, bid: 5 }];
  assert.equal(gainTrimPlan(losing, DEFAULT_AUTOMATIC_RULES).lossPause, true);
  assert.equal(gainTrimPlan(losing, DEFAULT_AUTOMATIC_RULES).sales.length, 0);
});

test("removed gain selling is disabled at startup and a re-enabled saved latch fails closed", async () => {
  const state = openAutomaticTrading(":memory:"), client = broker();
  try {
    state.update({ kind: "harvest", enabled: true }, "mock", true);
    if (state.read().harvestEnabled) state.update({ kind: "harvest", enabled: false }, undefined, false);
    assert.equal(state.read().harvestEnabled, false);
    state.update({ kind: "harvest", enabled: true }, "mock", true);
    let sales = 0;
    await runner(state, client, { allowHarvest: false, sell: async () => { sales++; } })();
    assert.equal(sales, 0);
    assert.equal(client.calls.length, 0);
    assert.match(state.read().message, /disabled/);
  } finally { state.close(); }
});

test("real latches require confirmation, stay ON/OFF after restart, and bind an account", () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-auto-test-")), path = join(folder, "auto.sqlite");
  const store = openAutomaticTrading(path);
  try {
    assert.equal(store.read().buyEnabled, false);
    assert.equal(store.read().harvestEnabled, false);
    assert.throws(() => store.update({ kind: "buy", enabled: true }, "mock-account", false), /Confirm/);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    assert.throws(() => store.update({ kind: "harvest", enabled: true }, "another-account", true), /account/);
    store.update({ kind: "harvest", enabled: true }, "mock-account", true);
    store.update({ kind: "rules", rules: { ...DEFAULT_AUTOMATIC_RULES, intervalMinutes: 30 } }, undefined, true);
    let reopened = openAutomaticTrading(path);
    try { assert.equal(reopened.read().buyEnabled, true); assert.equal(reopened.read().harvestEnabled, true); assert.equal(reopened.read().rules.intervalMinutes, 30); }
    finally { reopened.close(); }
    store.update({ kind: "buy", enabled: false }, undefined, false);
    reopened = openAutomaticTrading(path);
    try { assert.equal(reopened.read().buyEnabled, false); assert.equal(reopened.read().harvestEnabled, true); }
    finally { reopened.close(); }
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("auto-buy checks strict buying power, cash, open orders, interval and shared daily caps", async () => {
  for (const fixture of [{ buyingPower: 10 }, { cash: 9 }, { orders: [{ symbol: "AAPL", side: "buy" }] }]) {
    const store = openAutomaticTrading(":memory:");
    try {
      store.update({ kind: "buy", enabled: true }, "mock-account", true);
      let sent = 0;
      await runner(store, broker(fixture), { buy: async () => { sent++; } })();
      assert.equal(sent, 0);
      assert.equal(store.read().buyEnabled, true);
    } finally { store.close(); }
  }
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const requests = [];
    const run = runner(store, broker(), { buy: async (symbol, dollars, guard) => { guard(); requests.push({ symbol, dollars }); } });
    await run(); await run();
    assert.equal(requests.length, 5);
    assert.equal(new Set(requests.map(item => item.symbol)).size, 5);
    assert.ok(requests.every(item => item.dollars === 2));
    assert.equal(store.journal().length, 1);
    assert.equal(store.snapshot().buyingPower, 100);
    const full = { ...newBuyState(), day: "2026-12-17", spent: 1000 };
    const second = openAutomaticTrading(":memory:");
    try {
      second.update({ kind: "buy", enabled: true }, "mock-account", true);
      await runner(second, broker(), { readBuys: async () => full, buy: async () => { throw new Error("Must not exceed daily cap"); } })();
      assert.equal(second.journal().length, 0);
      assert.match(second.read().message, /limit/);
    } finally { second.close(); }
  } finally { store.close(); }
});

test("stopping or a kill/re-arm during automatic checks prevents submissions", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    let epoch = 0, sent = 0;
    const client = broker(), original = client.callTool.bind(client);
    client.callTool = async request => { const data = await original(request); if (request.name === "get_equity_positions") epoch++; return data; };
    await runner(store, client, { killRevision: () => epoch, buy: async () => { sent++; } })();
    assert.equal(sent, 0);
    const stoppedClient = broker(), call = stoppedClient.callTool.bind(stoppedClient);
    stoppedClient.callTool = async request => { const result = await call(request); if (request.name === "get_equity_positions") store.update({ kind: "buy", enabled: false }, undefined, false); return result; };
    await runner(store, stoppedClient, { buy: async () => { sent++; } })();
    assert.equal(sent, 0);
    assert.equal(store.read().buyEnabled, false);
  } finally { store.close(); }
});

test("an unclear automatic order pauses its ON latch and is never automatically retried", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    let submitted = 0;
    const run = runner(store, broker(), { buy: async () => { submitted++; throw new Error("Broker timeout"); } });
    await run(); await run();
    assert.equal(submitted, 1);
    assert.equal(store.read().buyEnabled, true);
    assert.equal(store.read().buyPaused, true);
    assert.equal(store.journal()[0].status, "failed");
  } finally { store.close(); }
});

test("harvesting reserves each ticker once per day and waits for actual sale proceeds", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "rules", rules: { ...DEFAULT_AUTOMATIC_RULES, gainDollars: 1 } }, undefined, false);
    store.update({ kind: "harvest", enabled: true }, "mock-account", true);
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const client = broker({ positions: [
      { symbol: "AAPL", quantity: 1, shares_available_for_sells: 1, average_buy_price: 1 },
      { symbol: "MSFT", quantity: 1, shares_available_for_sells: 1, average_buy_price: 1 },
    ], quotePrices: { AAPL: 1.25, MSFT: 1.75 } });
    const sales = [];
    await runner(store, client, { sell: async (account, symbol, quantity, guard) => { guard(); sales.push({ symbol, quantity }); },
      buy: async () => { throw new Error("Must not invent harvest cash"); } })();
    assert.equal(sales.length, 2);
    assert.equal(sales[0].quantity, 0.2);
    assert.equal(store.reserveHarvest("mock-account", "2026-12-17", "AAPL"), false);
    assert.equal(store.journal()[0].kind, "harvest");
  } finally { store.close(); }
});

test("sampled loss threshold pauses both latches without a forced sale", async () => {
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    store.update({ kind: "harvest", enabled: true }, "mock-account", true);
    await runner(store, broker({ positions: [{ symbol: "AAPL", quantity: 1, shares_available_for_sells: 1, average_buy_price: 105 }] }),
      { buy: async () => { throw new Error("No entry"); }, sell: async () => { throw new Error("No loss liquidation"); } })();
    assert.equal(store.read().buyPaused, true); assert.equal(store.read().harvestPaused, true);
    assert.equal(store.read().buyEnabled, true); assert.equal(store.read().harvestEnabled, true);
    assert.equal(store.journal().length, 0);
  } finally { store.close(); }
});

test("active jobs survive another instance, expired jobs pause and persistent locks reject concurrency", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-auto-lock-")), path = join(folder, "auto.sqlite");
  const store = openAutomaticTrading(path);
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const time = new Date();
    assert.ok(store.claim("buy", store.read(), time));
    const other = openAutomaticTrading(path);
    try {
      assert.equal(other.read().buyPaused, false);
      assert.equal(other.claim("buy", other.read(), time), null);
      other.markInterrupted(new Date(time.getTime() + 300001));
      assert.equal(other.read().buyPaused, true);
      assert.equal(other.journal()[0].status, "interrupted");
    } finally { other.close(); }
    const lock = join(folder, "check.lock");
    await withAutomationLock(lock, async () => { await assert.rejects(withAutomationLock(lock, async () => {}), /lock/); });
    await withAutomationLock(lock, async () => {});
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("live lock contention waits without pausing latches or attempting orders; unknown locks fail closed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-auto-contention-")), lock = join(folder, "check.lock");
  const store = openAutomaticTrading(":memory:");
  try {
    store.update({ kind: "buy", enabled: true }, "mock-account", true);
    const client = broker(), errors = [];
    const check = runner(store, client, { withLock: action => withAutomationLock(lock, action), log: error => errors.push(error) });
    await withAutomationLock(lock, async () => {
      assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
      await assert.rejects(withAutomationLock(lock, async () => {}), AutomationBusyError);
      await check();
      assert.match(store.read().message, /Waiting/);
      assert.equal(store.read().buyPaused, false);
      assert.equal(client.calls.length, 0);
      assert.equal(errors.length, 0);
    });
    writeFileSync(lock, "unknown legacy owner");
    await assert.rejects(withAutomationLock(lock, async () => { throw Error("Must not run"); }), /no verified active owner/);
    assert.equal(readFileSync(lock, "utf8"), "unknown legacy owner");
  } finally { store.close(); rmSync(folder, { recursive: true, force: true }); }
});
