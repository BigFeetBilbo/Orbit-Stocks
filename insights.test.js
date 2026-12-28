import { test } from "node:test";
import assert from "node:assert/strict";
import { dailyStats, biggestSwings, liveMovers } from "./insights.js";

function bar(day, open, high, low) {
  return {
    begins_at: `${day}T00:00:00Z`,
    open_price: String(open),
    high_price: String(high),
    low_price: String(low),
    close_price: String(open),
  };
}

function days(count, open, range) {
  return Array.from({ length: count }, (_, index) => {
    const day = `2026-12-${String(index + 1).padStart(2, "0")}`;
    return bar(day, open, open + range / 2, open - range / 2);
  });
}

const NOW = new Date("2026-12-16T12:00:00Z");

function historicalsBroker() {
  return async () => ({
    structuredContent: {
      data: {
        results: [
          { symbol: "CALM", bars: days(10, 100, 1) },
          { symbol: "WILD", bars: days(10, 50, 6) },
          { symbol: "NEW", bars: days(3, 20, 10) },
        ],
      },
    },
  });
}

test("dailyStats skips thin data and reports the prior session close", async () => {
  const stats = await dailyStats(historicalsBroker(), NOW, ["CALM", "WILD", "NEW"]);
  assert.deepEqual(stats.map((stock) => stock.symbol), ["CALM", "WILD"]);
  assert.equal(stats[1].priorClose, 50);
});

test("biggestSwings ranks by historical average range", async () => {
  const stats = await dailyStats(historicalsBroker(), NOW, ["CALM", "WILD", "NEW"]);
  const ranked = biggestSwings(stats);
  assert.deepEqual(ranked.map((stock) => stock.symbol), ["WILD", "CALM"]);
  assert.ok(Math.abs(ranked[0].averageRangePct - 12) < 1e-9);
});

test("liveMovers ranks by size of today's move against the prior close", async () => {
  const stats = [
    { symbol: "UP", averageRangePct: 3, priorClose: 10 },
    { symbol: "DOWN", averageRangePct: 9, priorClose: 100 },
    { symbol: "FLAT", averageRangePct: 5, priorClose: 20 },
  ];
  const prices = { UP: "12", DOWN: "70", FLAT: "20" };
  const callTool = async (name, args) => ({
    structuredContent: {
      results: args.symbols.map((symbol) => ({ symbol, quote: { bid_price: prices[symbol] } })),
    },
  });
  const movers = await liveMovers(callTool, stats);
  assert.deepEqual(movers.map((stock) => stock.symbol), ["DOWN", "UP", "FLAT"]);
  assert.ok(Math.abs(movers[0].movePct - -30) < 1e-9);
  assert.ok(Math.abs(movers[1].movePct - 20) < 1e-9);
});
