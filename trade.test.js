import { test } from "node:test";
import assert from "node:assert/strict";
import { buyOne, newBuyState, candidatesFor, parseCommand, randomBuyPreview } from "./trade.js";

test("random batch quotes an exact total and picks distinct tickers not bought today", () => {
  const now = new Date("2026-12-17T15:00:00Z");
  const state = { day: "2026-12-17", spent: 5, bought: new Set(["AAPL"]) };
  const preview = randomBuyPreview(17, 1, state, now);
  assert.equal(preview.total, 17);
  assert.equal(new Set(preview.symbols).size, 17);
  assert.ok(!preview.symbols.includes("AAPL"));
  const picks = preview.symbols.map(symbol => preview.sectors[symbol]);
  assert.equal(new Set(picks.slice(0, 11)).size, 11);
  assert.equal(new Set(picks.slice(11)).size, 6);
  assert.ok(picks.includes("Utilities"));
  assert.ok(picks.includes("Health care"));
  assert.equal(randomBuyPreview(44, 1, state, now).symbols, undefined);
  assert.equal(new Set(randomBuyPreview(44, 1, state, new Date("2026-12-18")).symbols).size, 44);
});

test("random batch skips a depleted sector and still fills the requested count", () => {
  const now = new Date("2026-12-17T15:00:00Z");
  const state = { day: "2026-12-17", spent: 4, bought: new Set(["AAPL", "MSFT", "NVDA", "AVGO"]) };
  const { symbols, sectors } = randomBuyPreview(12, 1, state, now);
  assert.equal(symbols.length, 12);
  assert.equal(new Set(symbols.slice(0, 10).map(symbol => sectors[symbol])).size, 10);
  assert.ok(!Object.values(sectors).includes("Information technology"));
});

test("random batch rejects invalid inputs and respects the remaining daily limit", () => {
  const now = new Date("2026-12-17T15:00:00Z");
  const state = { day: "2026-12-17", spent: 999.49, bought: new Set() };
  for (const [count, dollars] of [[0, 1], [1.5, 1], [1, 0.001], [1, 21], [2, 0.26]]) {
    assert.ok(randomBuyPreview(count, dollars, state, now).error);
  }
  assert.equal(randomBuyPreview(3, 0.17, state, now).total, 0.51);
});

test("plain-text prompt accepts amounts up to $20 in cents", () => {
  assert.deepEqual(parseCommand("buy $5 of nvda"), { symbol: "NVDA", dollars: 5 });
  assert.deepEqual(parseCommand("buy PLTR"), { symbol: "PLTR", dollars: 5 });
  assert.deepEqual(parseCommand("buy 2.5 of AMD"), { symbol: "AMD", dollars: 2.5 });
  assert.deepEqual(parseCommand("buy $20 of NVDA"), { symbol: "NVDA", dollars: 20 });
  assert.ok(parseCommand("buy $20.01 of NVDA").error);
  assert.ok(parseCommand("buy $1.001 of NVDA").error);
  assert.ok(parseCommand("buy $0 of NVDA").error);
  assert.ok(parseCommand("sell NVDA").error);
});

const OPEN = new Date("2026-12-16T15:00:00Z"); // Wednesday 10:00 ET
const CLOSED = new Date("2026-12-16T22:00:00Z"); // 5:00 pm ET

function fakeBroker(calls, buyingPower = 50) {
  return async (name, args) => {
    calls.push({ name, args });
    if (name === "get_accounts") {
      return { structuredContent: { accounts: [{ account_number: "A1", agentic_allowed: true }] } };
    }
    if (name === "get_portfolio") {
      return { structuredContent: { buying_power: { buying_power: String(buyingPower) } } };
    }
    if (name === "get_equity_quotes") {
      return { structuredContent: { results: [{ symbol: args.symbols[0], quote: {
        symbol: args.symbols[0], state: "active", has_traded: true, bid_price: "50",
        venue_bid_time: OPEN.toISOString(),
      } }] } };
    }
    return { structuredContent: { state: "confirmed" } };
  };
}

test("says no funds and sends nothing when buying power is below the buy amount", async () => {
  const calls = [];
  await assert.rejects(
    buyOne({ callTool: fakeBroker(calls, 0), state: newBuyState(), symbol: "PWR", now: OPEN, log: () => {} }),
    /No funds: buying power is \$0\.00/,
  );
  assert.equal(calls.some((call) => call.name === "place_equity_order"), false);
});

test("places one $5 market buy sized from the fresh quote", async () => {
  const calls = [];
  const state = newBuyState();
  await buyOne({ callTool: fakeBroker(calls), state, symbol: "PWR", now: OPEN, log: () => {} });
  const order = calls.find((call) => call.name === "place_equity_order").args;
  assert.equal(order.side, "buy");
  assert.equal(order.type, "market");
  assert.equal(order.quantity, 0.1);
  assert.equal(state.spent, 5);
});

test("refuses a second buy of the same stock and buys over the daily cap", async () => {
  const calls = [];
  const state = newBuyState();
  const broker = fakeBroker(calls);
  await buyOne({ callTool: broker, state, symbol: "PWR", now: OPEN, log: () => {} });
  await assert.rejects(buyOne({ callTool: broker, state, symbol: "PWR", now: OPEN, log: () => {} }), /Already bought/);
  state.spent = 999;
  await assert.rejects(buyOne({ callTool: broker, state, symbol: "MSFT", now: OPEN, log: () => {} }), /Daily buy cap/);
  assert.equal(calls.filter((call) => call.name === "place_equity_order").length, 1);
});

test("validates custom amounts before broker calls and sends a dollar-based market order", async () => {
  const calls = [];
  const broker = fakeBroker(calls);
  for (const dollars of [0, -1, 20.01, 1.001, "5"]) {
    await assert.rejects(buyOne({ callTool: broker, state: newBuyState(), symbol: "PWR", now: OPEN, dollars, maxDollars: 20 }), /Enter an amount/);
  }
  assert.equal(calls.length, 0);
  let reserved = false;
  const result = await buyOne({
    callTool: async (name, args) => {
      if (name === "place_equity_order") assert.equal(reserved, true);
      return broker(name, args);
    },
    state: newBuyState(), symbol: "PWR", now: OPEN, dollars: 12.34,
    maxDollars: 20, dollarOrder: true, log: () => {},
    saveReservation: async () => { reserved = true; },
  });
  const order = calls.find((call) => call.name === "place_equity_order").args;
  assert.equal(order.dollar_amount, "12.34");
  assert.equal(order.quantity, undefined);
  assert.equal(result.quantity, null);
  await buyOne({
    callTool: broker, state: newBuyState(), symbol: "PWR", now: OPEN, dollars: 20,
    maxDollars: 20, dollarOrder: true, log: () => {},
  });
  assert.equal(calls.filter((call) => call.name === "place_equity_order").at(-1).args.dollar_amount, "20.00");
});

test("does not submit an order when its reservation cannot be saved", async () => {
  const calls = [];
  await assert.rejects(buyOne({
    callTool: fakeBroker(calls), state: newBuyState(), symbol: "PWR", now: OPEN,
    saveReservation: async () => { throw new Error("Cannot save"); },
  }), /Cannot save/);
  assert.equal(calls.some((call) => call.name === "place_equity_order"), false);
});

test("refuses buys outside regular hours or for stocks not on the approved list", async () => {
  const calls = [];
  const broker = fakeBroker(calls);
  await assert.rejects(buyOne({ callTool: broker, state: newBuyState(), symbol: "PWR", now: CLOSED, log: () => {} }), /Market is closed/);
  await assert.rejects(buyOne({ callTool: broker, state: newBuyState(), symbol: "ZZZZ", now: OPEN, log: () => {} }), /not on the approved list/);
  assert.equal(calls.some((call) => call.name === "place_equity_order"), false);
});

test("research picks only include stocks that closed above their open, ranked by historical swing", () => {
  const stats = [
    { symbol: "A", averageRangePct: 5, lastOpen: 10, lastClose: 11 },
    { symbol: "B", averageRangePct: 4, lastOpen: 10, lastClose: 9 },
  ];
  assert.deepEqual(candidatesFor("research", stats, []).map((stock) => stock.symbol), ["A"]);
});

test("crazy picks come from live movers, not historical swings", () => {
  const movers = [{ symbol: "M", averageRangePct: 1, movePct: 12, price: 11 }];
  const stats = [{ symbol: "W", averageRangePct: 9, lastOpen: 10, lastClose: 11 }];
  assert.deepEqual(candidatesFor("crazy", stats, movers).map((stock) => stock.symbol), ["M"]);
});

test("stock scans return up to six ranked results without inventing missing picks", () => {
  const movers = Array.from({ length: 7 }, (_, index) => ({
    symbol: `S${index}`, averageRangePct: 7 - index, movePct: 7 - index, lastOpen: 10, lastClose: 11,
  }));
  assert.deepEqual(candidatesFor("crazy", [], movers).map(stock => stock.symbol), ["S0", "S1", "S2", "S3", "S4", "S5"]);
  assert.deepEqual(candidatesFor("research", movers, []).map(stock => stock.symbol), ["S0", "S1", "S2", "S3", "S4", "S5"]);
  assert.equal(candidatesFor("crazy", [], movers.slice(0, 2)).length, 2);
});
