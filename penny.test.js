import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizePennyConfig, pickPennyCandidate, planPennyExits, buyAmount, buildPennyFilters, parsePennyRows, rankPennyRows, PENNY_DEFAULTS,
} from "./penny.js";

const row = (symbol, last, changePct, volume) => ({ symbol, name: symbol, last, changePct, volume });

test("penny search filters send fractions and flip the band for drop mode", () => {
  const filters = buildPennyFilters({ ...PENNY_DEFAULTS, mode: "down_hour", minMovePct: 5, maxMovePct: 20 });
  const moves = filters.filter((filter) => filter.filter_type === "FILTER_TYPE_PERCENT_CHANGE_FROM_CLOSE");
  assert.deepEqual(moves.map((filter) => [filter.interval, filter.predicate, filter.values[0]]), [
    ["1h", ">=", "-0.2"],
    ["1h", "<=", "-0.05"],
  ]);
});

test("penny rows read the window change column as a percent and rank the biggest drop first in drop mode", () => {
  const data = { result: { results: [
    { ticker: "UP", columns: { Last: "0.5", Volume: "50000", "% Change": "0.1", "% Change (1H, close)": "0.04" } },
    { ticker: "DOWN", columns: { Last: "0.4", Volume: "20000", "% Change": "-0.2", "% Change (1H, close)": "-0.12" } },
  ] } };
  const rows = parsePennyRows(data);
  assert.equal(Math.round(rows.find((row) => row.symbol === "UP").changePct * 100) / 100, 4);
  const ranked = rankPennyRows(rows, { ...PENNY_DEFAULTS, mode: "down_hour", minMovePct: 1, maxMovePct: 50 });
  assert.deepEqual(ranked.map((row) => row.symbol), ["DOWN"]);
});

test("penny settings reject a max price above $5, and a min buy above the max buy", () => {
  assert.throws(() => normalizePennyConfig({ maxPrice: 5.5 }, PENNY_DEFAULTS), /at most \$5/);
  assert.equal(normalizePennyConfig({ maxPrice: 5 }, PENNY_DEFAULTS).maxPrice, 5);
  assert.throws(() => normalizePennyConfig({ minPrice: 0.9, maxPrice: 0.5 }, PENNY_DEFAULTS), /min below the max/);
  assert.equal(normalizePennyConfig({ minPrice: 0.2, maxPrice: 0.8 }, PENNY_DEFAULTS).minPrice, 0.2);
  assert.throws(() => normalizePennyConfig({ minMovePct: 5, maxMovePct: 5 }, PENNY_DEFAULTS), /max above the min/);
  assert.throws(() => normalizePennyConfig({ buyMinDollars: 6, buyMaxDollars: 5 }, PENNY_DEFAULTS), /min at or below max/);
});

test("penny buy size is the max buy, capped by what is left of the day, and skipped below the min", () => {
  assert.equal(buyAmount(PENNY_DEFAULTS, 50), 5);
  assert.equal(buyAmount(PENNY_DEFAULTS, 3.5), 3.5);
  assert.equal(buyAmount(PENNY_DEFAULTS, 0.5), 0);
});

test("penny candidate is under the price cap, inside the move band, and not already held", () => {
  const rows = [
    row("HELD", 0.4, 2, 900000),
    row("TOOHIGH", 1.5, 2, 800000),
    row("TOOBIG", 0.5, 9, 700000),
    row("GOOD", 0.6, 3, 500000),
    row("BETTER", 0.3, 4, 100000),
  ];
  const pick = pickPennyCandidate(rows, { ...PENNY_DEFAULTS, minMovePct: 1, maxMovePct: 5 }, new Set(["HELD"]));
  assert.equal(pick.symbol, "BETTER");
});

test("penny exits sell at the take-profit and stop-loss only for tracked positions", () => {
  const targets = { WIN: { takeProfitPct: 50, stopLossPct: 20 }, LOSS: { takeProfitPct: 50, stopLossPct: 20 } };
  const position = (symbol, average) => ({ symbol, average_buy_price: String(average), shares_available_for_sells: "10" });
  const quotes = [
    { symbol: "WIN", quote: { bid_price: "1.5" } },
    { symbol: "LOSS", quote: { bid_price: "0.79" } },
    { symbol: "HOLD", quote: { bid_price: "9" } },
  ];
  const sells = planPennyExits({
    positions: [position("WIN", 1), position("LOSS", 1), position("HOLD", 1), position("UNTRACKED", 1)],
    quotes,
    targets,
    submittedToday: new Set(),
  });
  assert.deepEqual(sells.map((sell) => [sell.symbol, sell.quantity]), [["WIN", 10], ["LOSS", 10]]);
});
