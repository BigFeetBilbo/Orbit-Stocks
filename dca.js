import { tradingScenario } from "./tradingScenarios.js";

const parameters = tradingScenario("conservative-dca").parameters;
export const DCA_SYMBOLS = Object.freeze(parameters.strategy.symbols);
export const DCA_POSITION_CAP = parameters.maxPositionPct / 100;
export const DCA_DRAWDOWN = parameters.drawdownPausePct / 100;

export function paperEquity(state, quotes, now) {
  let total = state.cashCents;
  for (const position of state.positions) {
    const quote = quotes[position.symbol];
    const timestamp = Date.parse(quote?.time);
    if (!Number.isFinite(quote?.price) || quote.price <= 0 || !Number.isFinite(timestamp) ||
        now.getTime() - timestamp > 60_000 || timestamp > now.getTime() + 5_000) {
      throw new Error(`Fresh paper quote unavailable for ${position.symbol}; DCA stopped.`);
    }
    const value = Math.floor(position.microshares * quote.price / 10_000);
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(total + value)) throw new Error("Paper portfolio valuation is invalid.");
    total += value;
  }
  return total;
}

export function planDca(state, quotes, now, maxTradeCents) {
  const equity = paperEquity(state, quotes, now);
  const cap = Math.floor(equity * DCA_POSITION_CAP);
  const positions = state.positions.map(position => ({
    ...position,
    value: Math.floor(position.microshares * quotes[position.symbol].price / 10_000),
    capValue: Math.ceil(position.microshares * quotes[position.symbol].price / 10_000),
  }));
  const unwanted = positions.find(position => !DCA_SYMBOLS.includes(position.symbol) && position.value >= 1);
  if (unwanted) return { action: "sell", symbol: unwanted.symbol, dollarsCents: Math.min(unwanted.value, maxTradeCents), reason: "Rebalance the simulated portfolio toward broad ETFs." };
  const overweight = positions.filter(position => position.value >= 1 && position.capValue > cap)
    .sort((a, b) => b.value - a.value)[0];
  if (overweight) return { action: "sell", symbol: overweight.symbol, dollarsCents: Math.min(overweight.value, maxTradeCents, Math.max(1, overweight.capValue - cap)), reason: "Reduce a simulated position above the 10% allocation cap." };
  const candidates = DCA_SYMBOLS.filter(symbol => quotes[symbol])
    .map(symbol => ({ symbol, current: positions.find(position => position.symbol === symbol)?.capValue ?? 0 }))
    .filter(item => item.current < cap)
    .sort((a, b) => a.current - b.current);
  if (candidates.length && state.cashCents >= 1) {
    const candidate = candidates[0];
    const cents = Math.min(maxTradeCents, state.cashCents, cap - candidate.current);
    if (cents >= 1) return { action: "buy", symbol: candidate.symbol, dollarsCents: cents, reason: "Scheduled simulated purchase toward the 10% ETF allocation." };
  }
  return { action: "hold", reason: "No eligible simulated ETF rebalance is needed." };
}
