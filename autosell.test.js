import { test } from "node:test";
import assert from "node:assert/strict";
import { planSells, regularHoursOpen, runCheck, autoSellDay } from "./autosell.js";
import { openSellState } from "./sell-state.js";

test("live dollar cap skips a whole-position sell exceeding remaining estimated budget", async () => {
  const store = openSellState(":memory:");
  try {
    const { limits } = store.update({ enabled: true, account: "account-1", dailyDollarCapCents: 550 });
    const orders = [];
    const responses = {
      get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
      get_equity_positions: { positions: [position("PWR", 10), position("CAT", 10)] },
      get_equity_orders: { orders: [] },
      get_equity_quotes: { results: [quoteFor("PWR", 11), quoteFor("CAT", 9)] },
      place_equity_order: { status: "accepted" },
    };
    await runCheck(async (name, args) => {
      if (name === "place_equity_order") orders.push(args);
      return { structuredContent: responses[name] };
    }, { day: null, submitted: new Set() }, true, now, () => {}, limits,
    { expectedAccount: "account-1", reserve: (day, account, symbol, thresholds, estimate) => store.reserve(day, account, symbol, thresholds, 0, estimate, 550) });
    assert.deepEqual(orders.map(order => [order.symbol, order.quantity]), [["PWR", "0.500000"]]);
    assert.deepEqual(store.dailyDollarUsage(autoSellDay(now), "account-1"), { cents: 550, unknown: 0 });
  } finally { store.close(); }
});
test("live check enforces the saved daily cap before requesting a second sell", async () => {
  const store = openSellState(":memory:");
  try {
    const { limits } = store.update({ enabled: true, account: "account-1", dailyOrderCap: 1 });
    const orders = [], logs = [];
    const responses = {
      get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
      get_equity_positions: { positions: [position("PWR", 10), position("CAT", 10)] },
      get_equity_orders: { orders: [] },
      get_equity_quotes: { results: [quoteFor("PWR", 11), quoteFor("CAT", 9)] },
      place_equity_order: { status: "accepted" },
    };
    await runCheck(async (name, args) => {
      if (name === "place_equity_order") orders.push(args);
      return { structuredContent: responses[name] };
    }, { day: null, submitted: new Set() }, true, now, message => logs.push(message), limits,
    { expectedAccount: "account-1", reserve: (day, account, symbol, thresholds, estimate) => store.reserve(day, account, symbol, thresholds, 1, estimate) });
    assert.deepEqual(orders.map(order => order.symbol), ["PWR"]);
    assert.ok(logs.some(message => message.includes("daily cap reached")));
    assert.equal(store.dailyUsage(autoSellDay(now), "account-1"), 1);
    assert.equal(autoSellDay(new Date("2026-12-18T01:00:00Z")), "2026-12-17");
  } finally { store.close(); }
});

const now = new Date("2026-12-16T15:00:00Z"); // 10:00 a.m. Eastern on a Wednesday

function position(symbol, cost, shares = "0.500000") {
  return { symbol, average_buy_price: String(cost), shares_available_for_sells: shares };
}

function quoteFor(symbol, bid) {
  return {
    symbol,
    quote: {
      symbol,
      state: "active",
      has_traded: true,
      bid_price: String(bid),
      venue_bid_time: new Date(now.getTime() - 1000).toISOString(),
    },
  };
}

function plan(overrides) {
  return planSells({
    positions: [],
    quotes: [],
    openSellSymbols: new Set(),
    submittedToday: new Set(),
    now,
    ...overrides,
  });
}

test("plans a market sell at the profit target and the loss trigger only", () => {
  const sells = plan({
    positions: [position("PWR", 10), position("CAT", 10), position("MSFT", 10)],
    quotes: [quoteFor("PWR", 10.7), quoteFor("CAT", 9.5), quoteFor("MSFT", 10.2)],
  });
  assert.deepEqual(sells.map((sell) => [sell.symbol, sell.decision]), [
    ["PWR", "PROFIT TARGET"],
    ["CAT", "LOSS TRIGGER"],
  ]);
  assert.equal(sells[0].quantity, "0.500000");
});

test("skips positions with an open sell or a sell already submitted today", () => {
  const sells = plan({
    positions: [position("PWR", 10), position("CAT", 10)],
    quotes: [quoteFor("PWR", 11), quoteFor("CAT", 11)],
    openSellSymbols: new Set(["PWR"]),
    submittedToday: new Set(["CAT"]),
  });
  assert.deepEqual(sells, []);
});

test("evaluates stocks outside the scanner list while retaining sell blockers", () => {
  const sells = plan({
    positions: [position("NKE", 100), position("SLM", 100), position("SLB", 100),
      position("ABC", 100), position("XYZ", 100, "0"), position("BRK.B", 100)],
    quotes: [quoteFor("NKE", 104), quoteFor("SLM", 98), quoteFor("SLB", 105),
      quoteFor("ABC", 90), quoteFor("BRK.B", 101)],
    openSellSymbols: new Set(["SLB"]),
    submittedToday: new Set(["ABC"]),
    limits: { takeProfit: 0.04, stopLoss: 0.02 },
  });
  assert.deepEqual(sells.map(sell => [sell.symbol, sell.decision]), [
    ["NKE", "PROFIT TARGET"], ["SLM", "LOSS TRIGGER"],
  ]);
});

test("reads all holdings and open sells before evaluating batched quotes for non-scanner stocks", async () => {
  const symbols = ["NKE", "SLM", "SLB", ...Array.from({ length: 20 }, (_, i) => `Z${String.fromCharCode(65 + i)}`)];
  const calls = [], orders = [];
  const callTool = async (name, args) => {
    calls.push({ name, args });
    let data;
    if (name === "get_accounts") data = { accounts: [{ agentic_allowed: true, account_number: "account-1" }] };
    else if (name === "get_equity_positions") data = args.cursor
      ? { positions: [...symbols.slice(2).map(symbol => position(symbol, 100)), position("XYZ", 100, "0")] }
      : { positions: symbols.slice(0, 2).map(symbol => position(symbol, 100)), next_cursor: "positions-2" };
    else if (name === "get_equity_orders") data = args.cursor
      ? { orders: [{ symbol: "SLM", side: "sell" }] }
      : { orders: [], next_cursor: "orders-2" };
    else if (name === "get_equity_quotes") data = { results: args.symbols.map(symbol =>
      quoteFor(symbol, symbol === "NKE" || symbol === "SLM" ? 104 : symbol === "SLB" ? 98 : 100)) };
    else if (name === "place_equity_order") { orders.push(args); data = { status: "accepted" }; }
    else throw new Error(`Unexpected call ${name}`);
    return { structuredContent: data };
  };
  await runCheck(callTool, { day: null, submitted: new Set() }, true, now, () => {},
    { takeProfit: 0.04, stopLoss: 0.02 }, { expectedAccount: "account-1", reserve: () => true });
  assert.deepEqual(orders.map(order => [order.symbol, order.quantity]), [["NKE", "0.500000"], ["SLB", "0.500000"]]);
  const quoteCalls = calls.filter(call => call.name === "get_equity_quotes");
  assert.deepEqual(quoteCalls.map(call => call.args.symbols.length), [20, 3]);
  assert.deepEqual(quoteCalls.flatMap(call => call.args.symbols), symbols);
  assert.equal(calls.find(call => call.name === "get_equity_positions" && call.args.cursor).args.cursor, "positions-2");
  assert.equal(calls.find(call => call.name === "get_equity_orders" && call.args.cursor).args.cursor, "orders-2");
  assert.ok(calls.findIndex(call => call.name === "place_equity_order") > calls.findLastIndex(call => call.name === "get_equity_quotes"));
});

test("incomplete holdings and stale newly covered stock quotes prevent every sell request", async () => {
  const orders = [];
  const responses = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("NKE", 100)], next_cursor: "page-2" },
    get_equity_orders: { orders: [] },
    get_equity_quotes: { results: [quoteFor("NKE", 105), quoteFor("SLM", 95)] },
  };
  const callTool = async (name, args) => {
    if (name === "place_equity_order") orders.push(args);
    return { structuredContent: responses[name] };
  };
  const check = () => runCheck(callTool, { day: null, submitted: new Set() }, true, now, () => {},
    undefined, { waitBeforeQuoteRetry: async () => {} });
  await assert.rejects(check(), /Invalid positions pagination/);
  responses.get_equity_positions = { positions: [position("NKE", 100), position("SLM", 100)] };
  responses.get_equity_quotes.results[1].quote.venue_bid_time = new Date(now.getTime() - 61000).toISOString();
  await assert.rejects(check(), /SLM: quote is missing, inactive, or stale/);
  assert.deepEqual(orders, []);
});

test("a stale quote is refreshed once before any orders; refreshed quotes must all be valid", async () => {
  const orders = [], logs = [];
  let quoteCalls = 0;
  const callTool = async (name, args) => {
    if (name === "get_accounts") return { structuredContent: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] } };
    if (name === "get_equity_positions") return { structuredContent: { positions: [position("NKE", 100), position("SLM", 100)] } };
    if (name === "get_equity_orders") return { structuredContent: { orders: [] } };
    if (name === "get_equity_quotes") {
      quoteCalls++;
      assert.equal(orders.length, 0);
      const quotes = [quoteFor("NKE", 110), quoteFor("SLM", 95)];
      if (quoteCalls === 1) quotes[1].quote.venue_bid_time = new Date(now.getTime() - 61000).toISOString();
      return { structuredContent: { results: quotes } };
    }
    if (name === "place_equity_order") { orders.push(args); return { structuredContent: { status: "accepted" } }; }
    throw new Error(`Unexpected call ${name}`);
  };
  await runCheck(callTool, { day: null, submitted: new Set() }, true, now, message => logs.push(message),
    undefined, { waitBeforeQuoteRetry: async () => {}, reserve: () => true });
  assert.equal(quoteCalls, 2);
  assert.deepEqual(orders.map(order => order.symbol), ["NKE", "SLM"]);
  assert.match(logs[0], /Refreshing quotes once/);
});

for (const basis of ["overall", "daily"]) {
  test(`${basis} opted-in checks skip only unusable quotes after retry and still enforce the cap`, async () => {
    const store = openSellState(":memory:", undefined, basis);
    try {
      const { limits } = store.update({ enabled: true, account: "account-1", dailyOrderCap: 1,
        skipUnusableQuotes: true, quotePolicyConfirmed: true,
        confirmCostBasis: basis === "daily" ? true : undefined, costBasisConfirmation: basis === "daily" });
      const orders = [], logs = [], warnings = [];
      let quoteCalls = 0;
      const stale = quoteFor("SPG", 80);
      stale.quote.venue_bid_time = new Date(now.getTime() - 61000).toISOString();
      const call = async (name, args) => {
        let data;
        if (name === "get_accounts") data = { accounts: [{ agentic_allowed: true, account_number: "account-1" }] };
        else if (name === "get_equity_positions") data = { positions: ["NKE", "SPG", "MSFT", "CAT"].map(symbol => position(symbol, 100)) };
        else if (name === "get_equity_orders") data = { orders: [] };
        else if (name === "get_equity_historicals") data = { results: args.symbols.map(symbol => ({ symbol,
          bars: [{ begins_at: "2026-12-15T00:00:00Z", close_price: "100" }] })) };
        else if (name === "get_equity_quotes") { quoteCalls++; data = { results: [quoteFor("NKE", 110), stale, quoteFor("CAT", 90)] }; }
        else if (name === "place_equity_order") { orders.push(args); data = { status: "accepted" }; }
        else throw new Error(`Unexpected call ${name}`);
        return { structuredContent: data };
      };
      const result = await runCheck(call, { day: null, submitted: new Set() }, true, now, message => logs.push(message), limits, {
        basis, costBasisConfirmed: true, skipUnusableQuotes: true, waitBeforeQuoteRetry: async () => {}, onSkippedQuote: symbols => warnings.push(symbols),
        reserve: (day, account, symbol, thresholds, estimate) => store.reserve(day, account, symbol, thresholds, 1, estimate, 0, true),
      });
      assert.equal(quoteCalls, 2);
      assert.deepEqual(result.skippedQuotes, ["SPG", "MSFT"]);
      assert.deepEqual(warnings.at(-1), ["SPG", "MSFT"]);
      assert.ok(logs.some(message => message.includes("SPG is not protected")));
      assert.ok(logs.some(message => message.includes("MSFT is not protected")));
      assert.deepEqual(orders.map(order => order.symbol), ["NKE"]);
      assert.equal(store.dailyUsage(autoSellDay(now), "account-1"), 1);
    } finally { store.close(); }
  });
}

test("opt-in cannot bypass malformed quote responses or missing average cost", async () => {
  const orders = [];
  let quotes = { results: [quoteFor("NKE", 110), quoteFor("NKE", 110)] };
  let positions = [position("NKE", 100), position("SPG", 100)];
  const call = async (name, args) => {
    let data;
    if (name === "get_accounts") data = { accounts: [{ agentic_allowed: true, account_number: "account-1" }] };
    else if (name === "get_equity_positions") data = { positions };
    else if (name === "get_equity_orders") data = { orders: [] };
    else if (name === "get_equity_quotes") data = quotes;
    else if (name === "place_equity_order") { orders.push(args); data = {}; }
    else throw new Error(`Unexpected call ${name}`);
    return { structuredContent: data };
  };
  const check = (basis = "overall") => runCheck(call, { day: null, submitted: new Set() }, true, now, () => {}, undefined,
    { basis, costBasisConfirmed: true, skipUnusableQuotes: true, waitBeforeQuoteRetry: async () => {} });
  await assert.rejects(check(), /Malformed or duplicated/);
  quotes = { results: [{ symbol: "NKE", quote: "invalid" }] };
  await assert.rejects(check(), /Malformed or duplicated/);
  quotes = {};
  await assert.rejects(check(), /Quotes are missing/);
  quotes = { results: [quoteFor("NKE", 110), quoteFor("SPG", 80)] };
  positions = [position("NKE", 100), position("SPG", 0)];
  await assert.rejects(check("daily"), /missing average cost/);
  assert.deepEqual(orders, []);
});

test("a policy change during quote retry invalidates a planned sell", async () => {
  const store = openSellState(":memory:");
  try {
    const { limits } = store.update({ enabled: true, account: "account-1", skipUnusableQuotes: true, quotePolicyConfirmed: true });
    const orders = [], stale = quoteFor("SPG", 80);
    stale.quote.venue_bid_time = new Date(now.getTime() - 61000).toISOString();
    const data = {
      get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
      get_equity_positions: { positions: [position("NKE", 100), position("SPG", 100)] },
      get_equity_orders: { orders: [] }, get_equity_quotes: { results: [quoteFor("NKE", 110), stale] },
      place_equity_order: { status: "accepted" },
    };
    await runCheck(async (name, args) => {
      if (name === "place_equity_order") orders.push(args);
      return { structuredContent: data[name] };
    }, { day: null, submitted: new Set() }, true, now, () => {}, limits, {
      skipUnusableQuotes: true,
      waitBeforeQuoteRetry: async () => store.update({ skipUnusableQuotes: false, quotePolicyConfirmed: true }),
      reserve: (day, account, symbol, thresholds, estimate) => store.reserve(day, account, symbol, thresholds, 0, estimate, 0, true),
    });
    assert.deepEqual(orders, []);
  } finally { store.close(); }
});

test("a bid that becomes stale after reservation is not submitted", async () => {
  let clock = now, reserved = false, submissions = 0;
  const data = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("NKE", 100)] },
    get_equity_orders: { orders: [] }, get_equity_quotes: { results: [quoteFor("NKE", 110)] },
  };
  const result = await runCheck(async name => {
    if (name === "place_equity_order") submissions++;
    return { structuredContent: data[name] };
  }, { day: null, submitted: new Set() }, true, now, () => {}, undefined, {
    clock: () => clock,
    reserve: () => { reserved = true; clock = new Date(now.getTime() + 60000); return true; },
  });
  assert.equal(reserved, true);
  assert.equal(submissions, 0);
  assert.deepEqual(result.skippedQuotes, ["NKE"]);
});

test("an unclear sell submission is not retried by quote recovery", async () => {
  let submissions = 0, quotes = 0;
  const callTool = async name => {
    if (name === "get_accounts") return { structuredContent: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] } };
    if (name === "get_equity_positions") return { structuredContent: { positions: [position("NKE", 100)] } };
    if (name === "get_equity_orders") return { structuredContent: { orders: [] } };
    if (name === "get_equity_quotes") { quotes++; return { structuredContent: { results: [quoteFor("NKE", 110)] } }; }
    if (name === "place_equity_order") { submissions++; throw new Error("unclear broker response"); }
    throw new Error(`Unexpected call ${name}`);
  };
  await assert.rejects(runCheck(callTool, { day: null, submitted: new Set() }, true, now, () => {},
    undefined, { waitBeforeQuoteRetry: async () => {}, reserve: () => true }), /unclear broker response/);
  assert.equal(submissions, 1);
  assert.equal(quotes, 1);
});

test("opted-in quote recovery does not retry an unclear reserved sell", async () => {
  const store = openSellState(":memory:");
  try {
    const { limits } = store.update({ enabled: true, account: "account-1", skipUnusableQuotes: true, quotePolicyConfirmed: true });
    const stale = quoteFor("SPG", 80);
    stale.quote.venue_bid_time = new Date(now.getTime() - 61000).toISOString();
    let submissions = 0, quoteCalls = 0;
    const call = async name => {
      if (name === "get_accounts") return { structuredContent: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] } };
      if (name === "get_equity_positions") return { structuredContent: { positions: [position("NKE", 100), position("SPG", 100)] } };
      if (name === "get_equity_orders") return { structuredContent: { orders: [] } };
      if (name === "get_equity_quotes") { quoteCalls++; return { structuredContent: { results: [quoteFor("NKE", 110), stale] } }; }
      if (name === "place_equity_order") { submissions++; throw new Error("unclear broker response"); }
      throw new Error(`Unexpected call ${name}`);
    };
    const state = { day: null, submitted: new Set() };
    const check = () => runCheck(call, state, true, now, () => {}, limits, {
      skipUnusableQuotes: true, waitBeforeQuoteRetry: async () => {},
      reserve: (day, account, symbol, thresholds, estimate) => store.reserve(day, account, symbol, thresholds, 0, estimate, 0, true),
    });
    await assert.rejects(check(), /unclear broker response/);
    await check();
    assert.equal(submissions, 1);
    assert.equal(quoteCalls, 4);
  } finally { store.close(); }
});

test("refuses to decide when a held position has no usable quote", () => {
  assert.throws(
    () => plan({ positions: [position("PWR", 10)], quotes: [] }),
    /quote unavailable/,
  );
});

test("daily and overall modes use average purchase cost with independent thresholds", () => {
  const input = {
    positions: [position("NKE", 80), position("SLM", 110)],
    quotes: [quoteFor("NKE", 100), quoteFor("SLM", 104)],
    limits: { takeProfit: 0.04, stopLoss: 0.02 },
  };
  assert.deepEqual(plan(input).map(sell => [sell.symbol, sell.decision]),
    [["NKE", "PROFIT TARGET"], ["SLM", "LOSS TRIGGER"]]);
  assert.deepEqual(plan({ ...input, basis: "daily", limits: { takeProfit: 0.2, stopLoss: 0.1 } })
    .map(sell => [sell.symbol, sell.decision]), [["NKE", "PROFIT TARGET"]]);
  assert.deepEqual(plan({ basis: "daily", positions: [position("AMAT", 100)], quotes: [quoteFor("AMAT", 99.5)],
    limits: { takeProfit: 0.04, stopLoss: 0.02 } }), []);
  assert.throws(() => plan({ basis: "daily", positions: [position("AMAT", 0)], quotes: [quoteFor("AMAT", 99)] }), /average cost/);
});

test("daily live check uses current bid against purchase cost without requesting historical prices", async () => {
  const calls = [], orders = [];
  const data = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("AMAT", 100), position("VRT", 100)] },
    get_equity_orders: { orders: [] }, get_equity_quotes: { results: [quoteFor("AMAT", 99.5), quoteFor("VRT", 97)] },
    place_equity_order: { status: "unconfirmed" },
  };
  await runCheck(async (name, args) => {
    calls.push(name);
    if (name === "place_equity_order") orders.push(args);
    if (!data[name]) throw new Error(`Unexpected call ${name}`);
    return { structuredContent: data[name] };
  }, { day: null, submitted: new Set() }, true, now, () => {}, { takeProfit: 0.04, stopLoss: 0.02 },
  { basis: "daily", costBasisConfirmed: true, reserve: () => true });
  assert.deepEqual(orders.map(order => order.symbol), ["VRT"]);
  assert.equal(calls.includes("get_equity_historicals"), false);
});

test("daily check without explicit cost-basis confirmation makes no broker calls", async () => {
  let calls = 0;
  await assert.rejects(runCheck(async () => { calls++; }, { day: null, submitted: new Set() }, true, now,
    () => {}, undefined, { basis: "daily" }), /paused until.*confirmed/);
  assert.equal(calls, 0);
});

test("sell checks validate quote time after slow data refresh and stop if the session closes", async () => {
  const refreshedAt = new Date(now.getTime() + 10000), quote = quoteFor("NKE", 110), orders = [];
  quote.quote.venue_bid_time = new Date(refreshedAt.getTime() - 1000).toISOString();
  const data = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("NKE", 100)] },
    get_equity_orders: { orders: [] }, get_equity_quotes: { results: [quote] },
    place_equity_order: { status: "accepted" },
  };
  const call = async (name, args) => {
    if (name === "place_equity_order") orders.push(args);
    return { structuredContent: data[name] };
  };
  await runCheck(call, { day: null, submitted: new Set() }, true, now, () => {}, undefined, { clock: () => refreshedAt });
  assert.equal(orders.length, 1);
  orders.length = 0;
  await runCheck(call, { day: null, submitted: new Set() }, true, now, () => {}, undefined,
    { clock: () => new Date("2026-12-16T21:00:00Z") });
  assert.equal(orders.length, 0);
});

test("reports regular-hours sessions correctly", () => {
  assert.equal(regularHoursOpen(new Date("2026-12-16T14:29:00Z")), false); // 9:29 a.m. ET
  assert.equal(regularHoursOpen(new Date("2026-12-16T14:30:00Z")), true); // 9:30 a.m. ET
  assert.equal(regularHoursOpen(new Date("2026-12-16T20:59:00Z")), true); // 3:59 p.m. ET
  assert.equal(regularHoursOpen(new Date("2026-12-16T21:00:00Z")), false); // 4:00 p.m. ET
  assert.equal(regularHoursOpen(new Date("2026-12-19T15:00:00Z")), false); // Saturday
});

test("live auto-sell verifies the saved account and reserves before placing a broker order", async () => {
  const calls = [];
  const responses = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("PWR", 10)] },
    get_equity_orders: { orders: [] },
    get_equity_quotes: { results: [quoteFor("PWR", 11)] },
    place_equity_order: { status: "accepted" },
  };
  const callTool = async (name) => {
    calls.push(name);
    return { structuredContent: responses[name] };
  };
  const state = { day: null, submitted: new Set() };
  await assert.rejects(runCheck(callTool, state, true, now, () => {}, undefined, {
    expectedAccount: "different",
  }), /differs/);
  assert.deepEqual(calls, ["get_accounts"]);
  calls.length = 0;
  await runCheck(callTool, state, true, now, () => {}, undefined, {
    expectedAccount: "account-1",
    reserve: () => { calls.push("reserve"); return false; },
  });
  assert.equal(calls.includes("place_equity_order"), false);
  calls.length = 0;
  await runCheck(callTool, state, true, now, () => {}, undefined, {
    expectedAccount: "account-1",
    reserve: () => { calls.push("reserve"); return true; },
  });
  assert.ok(calls.indexOf("reserve") < calls.indexOf("place_equity_order"));
});

test("incomplete order data and reservation failures never submit a sell", async () => {
  const names = [];
  const data = {
    get_accounts: { accounts: [{ agentic_allowed: true, account_number: "account-1" }] },
    get_equity_positions: { positions: [position("PWR", 10)] },
    get_equity_orders: { orders: [], next_cursor: "another-page" },
    get_equity_quotes: { results: [quoteFor("PWR", 11)] },
  };
  const callTool = async name => { names.push(name); return { structuredContent: data[name] }; };
  const state = { day: null, submitted: new Set() };
  await assert.rejects(runCheck(callTool, state, true, now, () => {}, undefined, {
    expectedAccount: "account-1", reserve: () => true,
  }), /Invalid orders pagination/);
  assert.equal(names.includes("place_equity_order"), false);
  data.get_equity_orders = { orders: [] };
  await assert.rejects(runCheck(callTool, state, true, now, () => {}, undefined, {
    expectedAccount: "account-1", reserve: () => { throw new Error("Cannot save reservation"); },
  }), /Cannot save reservation/);
  assert.equal(names.includes("place_equity_order"), false);
});
