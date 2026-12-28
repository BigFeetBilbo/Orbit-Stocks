import { SYMBOLS } from "./signals.js";

export function buildOrbitSequence(journal, now = new Date()) {
  const stats = new Map();
  for (const entry of journal) {
    if (entry.status !== "complete" || entry.action !== "sell" || !SYMBOLS.includes(entry.symbol) ||
        !Number.isSafeInteger(entry.microshares) || entry.microshares <= 0 ||
        !Number.isSafeInteger(entry.cents) || !Number.isSafeInteger(entry.realized_cents)) continue;
    const cost = entry.cents - entry.realized_cents;
    if (cost <= 0) continue;
    const item = stats.get(entry.symbol) ?? { symbol: entry.symbol, sales: 0, wins: 0, costCents: 0, realizedCents: 0 };
    item.sales++; item.wins += entry.realized_cents > 0 ? 1 : 0;
    item.costCents += cost; item.realizedCents += entry.realized_cents;
    if (!Number.isSafeInteger(item.costCents) || !Number.isSafeInteger(item.realizedCents)) throw new Error("Journal totals exceed supported precision.");
    stats.set(entry.symbol, item);
  }
  const totalSales = [...stats.values()].reduce((sum, item) => sum + item.sales, 0);
  const candidates = [...stats.values()].filter(item => item.sales >= 2 && item.realizedCents > 0)
    .map(item => ({ ...item, returnPct: item.realizedCents / item.costCents * 100 }))
    .sort((a, b) => b.returnPct - a.returnPct || a.symbol.localeCompare(b.symbol)).slice(0, 5);
  if (totalSales < 3 || !candidates.length) throw new Error("Not enough closed paper evidence: need at least 3 supported stock sales and a stock with 2 sales and positive combined realized return. Open gains and model opinions are not evidence.");
  return { version: 1, name: "Orbit Trading Sequence", createdAt: now.toISOString(), totalSales, candidates,
    rules: { positionCapPct: 10, stopLossPct: 5, takeProfitPct: 8, maxActions: 10 },
    disclaimer: "Experimental paper-only sequence. Symbol ranking comes from realized journal outcomes, not trained model weights. Fixed 10%/5%/8% rules are design assumptions, not learned optimal limits. Small samples, selection bias, costs and changing markets can invalidate results." };
}

export function orbitSequenceDecisions(sequence, state, quotes) {
  if (sequence?.version !== 1 || !Array.isArray(sequence.candidates) || !sequence.candidates.length ||
      sequence.candidates.length > 5 || sequence.candidates.some(item => !SYMBOLS.includes(item.symbol)) ||
      sequence.rules?.positionCapPct !== 10 || sequence.rules?.stopLossPct !== 5 ||
      sequence.rules?.takeProfitPct !== 8 || sequence.rules?.maxActions !== 10) throw new Error("Saved Orbit sequence is invalid.");
  let equity = state.cashCents;
  const sales = [];
  for (const position of state.positions) {
    const price = quotes[position.symbol]?.price;
    if (!Number.isFinite(price) || price <= 0) throw new Error(`Orbit sequence needs a fresh quote for ${position.symbol}.`);
    const value = Math.floor(position.microshares * price / 10000);
    equity += value;
    const returnPct = position.cost_cents > 0 ? (value / position.cost_cents - 1) * 100 : null;
    if (value >= 100 && returnPct !== null && (returnPct <= -5 || returnPct >= 8)) sales.push({
      action: "sell", symbol: position.symbol, dollarsCents: value,
      reason: `Orbit sequence sampled exit at ${returnPct.toFixed(2)}%; fixed -5% stop / +8% target. Fictional full-position sale.`,
    });
  }
  if (!Number.isSafeInteger(equity)) throw new Error("Orbit sequence equity exceeds supported precision.");
  if (sales.length) return sales.slice(0, 10);
  let cash = state.cashCents;
  const buys = [];
  for (const candidate of sequence.candidates) {
    if (state.positions.some(position => position.symbol === candidate.symbol)) continue;
    if (!Number.isFinite(quotes[candidate.symbol]?.price) || quotes[candidate.symbol].price <= 0) throw new Error(`Orbit sequence needs a fresh quote for ${candidate.symbol}.`);
    const dollarsCents = Math.min(cash, Math.floor(equity * 0.1));
    if (dollarsCents < 100) continue;
    buys.push({ action: "buy", symbol: candidate.symbol, dollarsCents,
      reason: `Experimental journal-ranked ${candidate.symbol}: ${candidate.sales} closed sales, ${candidate.returnPct.toFixed(2)}% combined realized return; fixed 10% entry cap, no averaging down.` });
    cash -= dollarsCents;
  }
  return buys.length ? buys : [{ action: "hold", reason: "Orbit sequence has no eligible new entry or sampled exit. Cash is not forced into existing holdings." }];
}
