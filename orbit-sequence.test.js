import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOrbitSequence, orbitSequenceDecisions } from "./orbit-sequence.js";
const sale = (symbol, realized, cost = 10000) => ({ status: "complete", action: "sell",
  symbol, microshares: 1000000, cents: cost + realized, realized_cents: realized });
const evidence = [sale("AAPL", 1000), sale("AAPL", -200), sale("MSFT", 2000)];

test("Orbit sequence ranks closed evidence only and refuses insufficient or losing samples", () => {
  const snapshot = buildOrbitSequence([...evidence, { ...sale("MSFT", 999999), status: "failed" },
    { ...sale("MSFT", 999999), action: "buy" }, sale("UNSUPPORTED", 999999)]);
  assert.equal(snapshot.totalSales, 3);
  assert.deepEqual(snapshot.candidates.map(item => item.symbol), ["AAPL"]);
  assert.equal(snapshot.candidates[0].returnPct, 4);
  assert.throws(() => buildOrbitSequence(evidence.slice(0, 2)), /Not enough/);
  assert.throws(() => buildOrbitSequence([sale("AAPL", -100), sale("AAPL", -100), sale("MSFT", 10)]), /Not enough/);
});

test("Orbit sequence uses fixed entry caps, no averaging down and exits at sampled limits", () => {
  const sequence = buildOrbitSequence(evidence);
  const quotes = { AAPL: { price: 100 } };
  const buys = orbitSequenceDecisions(sequence, { cashCents: 1000000, positions: [] }, quotes);
  assert.equal(buys[0].dollarsCents, 100000);
  const position = { symbol: "AAPL", microshares: 1000000, cost_cents: 10000 };
  assert.equal(orbitSequenceDecisions(sequence, { cashCents: 990000, positions: [position] }, quotes)[0].action, "hold");
  for (const price of [95, 108]) {
    const exit = orbitSequenceDecisions(sequence, { cashCents: 990000, positions: [position] }, { AAPL: { price } });
    assert.equal(exit[0].action, "sell");
    assert.equal(exit[0].dollarsCents, price * 100);
  }
  assert.throws(() => orbitSequenceDecisions(sequence, { cashCents: 0, positions: [position] }, {}), /quote/);
  assert.throws(() => orbitSequenceDecisions({ ...sequence, rules: {} }, { cashCents: 1, positions: [] }, quotes), /invalid/);
});
