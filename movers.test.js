import { test } from "node:test";
import assert from "node:assert/strict";
import { topMovers, parseMoverRows, MOVERS_WANTED, createMarketScanner } from "./movers.js";

// A fake market: 30 stocks moving -1% to -30%. The scanner honors the change filter and returns at most 200 rows.
const stocks = Array.from({ length: 30 }, (_, index) => ({ symbol: `S${index}`, change: -(index + 1), price: 2, volume: 1000 }));
const fakeScanner = async (name, args) => {
  const filter = args.filters[1];
  const limit = Number(filter.values[0]) * 100;
  const hits = stocks.filter((stock) => (filter.predicate === "<=" ? stock.change <= limit : stock.change >= limit));
  const results = hits.slice(0, 200).map((stock) => ({
    ticker: stock.symbol,
    columns: { Symbol: stock.symbol, Name: stock.symbol, Last: String(stock.price), Volume: String(stock.volume), "% Change (1H, close)": String(stock.change / 100) },
  }));
  return { structuredContent: { data: { result: { total_items: hits.length, results } } } };
};

test("biggest drops use the most extreme threshold that still holds 15 stocks, worst first", async () => {
  const { movers, thresholdPct, complete } = await topMovers(fakeScanner, "1h", "drop");
  assert.equal(complete, true);
  assert.equal(thresholdPct, 10);
  assert.equal(movers.length, MOVERS_WANTED);
  assert.equal(movers[0].symbol, "S29");
  assert.equal(movers[0].changePct, -30);
});

test("biggest gains come back best first, and a small market returns what it has", async () => {
  const gains = Array.from({ length: 4 }, (_, index) => ({ symbol: `G${index}`, change: index + 1, price: 3, volume: 10 }));
  const scanner = async (name, args) => {
    const filter = args.filters[1];
    const limit = Number(filter.values[0]) * 100;
    const hits = gains.filter((stock) => stock.change >= limit);
    return { structuredContent: { data: { result: { total_items: hits.length, results: hits.map((stock) => ({ ticker: stock.symbol, columns: { Last: "3", Volume: "10", "% Change (1W, close)": String(stock.change / 100) } })) } } } };
  };
  const { movers, complete } = await topMovers(scanner, "1w", "gain");
  assert.equal(complete, false);
  assert.deepEqual(movers.map((stock) => stock.symbol), ["G3", "G2", "G1", "G0"]);
});

test("scanner rows convert fractional changes to percent", () => {
  const rows = parseMoverRows({ result: { results: [{ ticker: "X", columns: { Last: "0.5", Volume: "9", "% Change (1H, close)": "-0.12" } }] } });
  assert.equal(Math.round(rows[0].changePct * 100) / 100, -12);
});

test("paced market scanning shares cooldown across windows and converges without request bursts", async () => {
  let time = 1000000, calls = 0;
  const scan = createMarketScanner({ clock: () => time, callTool: async (name, args) => {
    calls++;
    const drop = args.filters[1].predicate === "<=";
    return { structuredContent: { data: { result: { total_items: 20, results: Array.from({ length: 20 }, (_, index) => ({
      ticker: `S${index}`, columns: { Last: "2", Volume: "100", "% Change (1H, close)": String((drop ? -1 : 1) * (index + 10) / 100) },
    })) } } } };
  } });
  const first = await scan("1h");
  assert.equal(first.drops.complete, true);
  assert.equal(first.gains.pending, true);
  assert.equal(first.drops.movers[0].symbol, "S19");
  await scan("24h"); await scan("1h");
  assert.equal(calls, 1);
  time += 31000;
  const final = await scan("1h");
  assert.equal(final.gains.complete, true);
  assert.equal(final.pending, false);
  assert.equal(calls, 2);
  time += 31000; await scan("1h");
  assert.equal(calls, 2);
});

test("scanner rate limits wait without immediate retry and never report capped sets as complete", async () => {
  let time = 1000000, calls = 0;
  const scan = createMarketScanner({ clock: () => time, callTool: async () => {
    calls++;
    return calls === 1 ? { isError: true, content: [{ type: "text", text: "RATE_LIMITED wait 30 seconds" }] }
      : { structuredContent: { result: { total_items: 300, results: [] } } };
  } });
  const limited = await scan("1h");
  assert.match(limited.warning, /rate-limited/);
  await scan("1h");
  assert.equal(calls, 1);
  time += 31000;
  const capped = await scan("1h");
  assert.equal(capped.drops.complete, false);
  assert.equal(capped.drops.pending, false);
  assert.match(capped.warning, /capped/);
  assert.deepEqual(capped.drops.movers, []);
});

test("scanner rejects malformed public results rather than silently displaying an empty success", async () => {
  const scan = createMarketScanner({ callTool: async () => ({ structuredContent: {} }) });
  await assert.rejects(scan("1h"), /missing results/);
});
