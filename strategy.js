import { START_CAPITAL, MAX_POSITION_CAP } from "./config.js";

const cents = (value) => Math.round(value * 100) / 100;

export function newPool(capital = START_CAPITAL) {
  return { capital, realized: 0, closed: 0 };
}

// Each new position is the whole pool, up to the cap. Any surplus stays in the pool.
export function positionSize(pool, cap = MAX_POSITION_CAP) {
  return cents(Math.max(0, Math.min(pool.capital, cap)));
}

// 100% of realized profit (or loss) goes back into the pool.
export function applyClosedTrade(pool, { entryDollars, exitDollars }) {
  const pnl = cents(exitDollars - entryDollars);
  return {
    ...pool,
    capital: cents(pool.capital + pnl),
    realized: cents(pool.realized + pnl),
    closed: pool.closed + 1,
  };
}
