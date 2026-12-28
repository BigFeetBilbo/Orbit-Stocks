import { tradingScenario } from "./tradingScenarios.js";
import { paperEquity } from "./dca.js";
import { regularHoursOpen } from "./autosell.js";
import { trendSignal } from "./scenario-signals.js";

export const EXTENDED_SCENARIOS = Object.freeze(["grid-sideways", "bearish-hedge", "high-spender", "options-income"]);
export const EXTENDED_SYMBOLS = Object.freeze(["SPY", "SH"]);

export function volumeSignal(bars) {
  if (bars.length < 21 || bars.some(bar => !Number.isFinite(bar.volume) || bar.volume < 0)) {
    throw new Error("Hedge requires valid historical volume.");
  }
  const recent = bars.slice(-20);
  const volume = recent.reduce((sum, bar) => sum + bar.volume, 0);
  const down = recent.reduce((sum, bar, index) => sum +
    (bar.close < bars[bars.length - 21 + index].close ? bar.volume : 0), 0);
  const average = bars.slice(-21, -1).reduce((sum, bar) => sum + bar.volume, 0) / 20;
  if (volume <= 0 || average <= 0) throw new Error("Hedge volume is insufficient.");
  const roc = bars.at(-1).close / bars.at(-11).close - 1;
  return { entry: roc < 0 && down / volume >= 0.65 && bars.at(-1).volume / average >= 1.5,
    exit: roc >= 0, roc, downVolumeShare: down / volume, relativeVolume: bars.at(-1).volume / average };
}

function cdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const density = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  const probability = 1 - density * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? probability : 1 - probability;
}

export function optionMid(spot, strike, days, volatility, type) {
  if (![spot, strike, volatility].every(value => Number.isFinite(value) && value > 0) ||
      !Number.isFinite(days) || days < 0 || !["call", "put"].includes(type)) throw new Error("Invalid theoretical option inputs.");
  if (days === 0) return Math.max(0, type === "call" ? spot - strike : strike - spot);
  const time = days / 365;
  const d1 = (Math.log(spot / strike) + volatility ** 2 * time / 2) / (volatility * Math.sqrt(time));
  const d2 = d1 - volatility * Math.sqrt(time);
  return Math.max(0, type === "call" ? spot * cdf(d1) - strike * cdf(d2) : strike * cdf(-d2) - spot * cdf(-d1));
}

export function historicalVolatility(bars) {
  if (bars.length < 21) throw new Error("Options need 20 daily returns.");
  const returns = bars.slice(-20).map((bar, index) => Math.log(bar.close / bars[bars.length - 21 + index].close));
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const volatility = Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / 19) * Math.sqrt(252);
  if (!Number.isFinite(volatility) || volatility <= 0) throw new Error("Historical option volatility is unavailable.");
  return volatility;
}

function fresh(quotes, symbol, now) {
  const quote = quotes[symbol];
  const time = Date.parse(quote?.time);
  if (!Number.isFinite(quote?.price) || quote.price <= 0 || !Number.isFinite(time) ||
      now.getTime() - time > 60_000 || time > now.getTime() + 5000) throw new Error(`Fresh scenario quote required for ${symbol}.`);
  return quote.price;
}

function blank() {
  return { sessionDay: null, startingCents: null, haltedDay: null, paused: false, lastCheck: null,
    entries: 0, ownedShares: 0, entryPrice: null, peakPrice: null, signalDay: null, orders: [], inventory: [], option: null, error: null };
}

export function openScenarioPaper(db, read, transaction, dayKey) {
  db.exec(`CREATE TABLE IF NOT EXISTS scenario_runtime(id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scenario_trades(id INTEGER PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL, status TEXT NOT NULL, action TEXT NOT NULL, symbol TEXT,
      price REAL, microshares INTEGER, cents INTEGER, realized_cents INTEGER, reason TEXT NOT NULL, error TEXT);`);
  function runtime(id) {
    const row = db.prepare("SELECT state FROM scenario_runtime WHERE id=?").get(id);
    const state = row ? JSON.parse(row.state) : blank();
    if (state && state.inventory === undefined) state.inventory = [];
    if (state && state.ownedShares === undefined) state.ownedShares = 0;
    if (!state || !Array.isArray(state.orders) || !Array.isArray(state.inventory) || state.orders.length > 20 || state.inventory.length > 20 ||
        typeof state.paused !== "boolean" || !Number.isSafeInteger(state.entries) || state.entries < 0 ||
        !Number.isSafeInteger(state.ownedShares) || state.ownedShares < 0 ||
        [state.startingCents, state.entryPrice, state.peakPrice].some(value => value !== null && (!Number.isFinite(value) || value <= 0)) ||
        [state.sessionDay, state.haltedDay, state.signalDay].some(day => day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day)) ||
        (state.lastCheck !== null && !Number.isFinite(Date.parse(state.lastCheck)))) throw new Error("Invalid persisted scenario runtime; simulation stopped.");
    for (const order of [...state.orders, ...state.inventory]) {
      if (!["buy", "sell"].includes(order.action) || !Number.isFinite(order.price) || order.price <= 0 ||
          !Number.isSafeInteger(order.microshares) || order.microshares < 1 ||
          !Number.isSafeInteger(order.costCents) || order.costCents < 0) throw new Error("Invalid simulated grid order.");
    }
    if (state.option && (!["put", "call"].includes(state.option.type) ||
        !Number.isFinite(state.option.strike) || state.option.strike <= 0 ||
        !Number.isSafeInteger(state.option.premiumCents) || state.option.premiumCents < 0 ||
        !Number.isFinite(state.option.volatility) || state.option.volatility <= 0 ||
        !Number.isFinite(Date.parse(state.option.expiry)))) throw new Error("Invalid simulated option contract.");
    return state;
  }
  function save(id, value) {
    db.prepare("INSERT INTO scenario_runtime VALUES(?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state").run(id, JSON.stringify(value));
  }
  function journal(now, action, symbol, price, shares, cents, realized, reason) {
    db.prepare(`INSERT INTO scenario_trades(day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error)
      VALUES(?,?,?,'complete',?,?,?,?,?,?,?,NULL)`)
      .run(dayKey(now), now.toISOString(), now.toISOString(), action, symbol, price, shares, cents, realized, reason);
  }
  function trade(now, action, symbol, spot, shares, reason, params, limit = false) {
    if (!Number.isSafeInteger(shares) || shares < 1) throw new Error("Invalid simulated share quantity.");
    const price = spot * (1 + (action === "buy" ? 1 : -1) * (limit ? 0 : params.assumedSlippagePct / 100));
    const fee = Math.round(params.assumedFeeDollars * 100);
    const cents = action === "buy" ? Math.ceil(shares * price / 10000) : Math.floor(shares * price / 10000);
    if (!Number.isSafeInteger(cents) || cents <= fee) throw new Error("Simulated trade is too small or exceeds precision.");
    const state = read();
    const position = state.positions.find(item => item.symbol === symbol);
    let realized = null;
    if (action === "buy") {
      if (cents + fee > state.cashCents) throw new Error("Simulated purchase exceeds available cash.");
      db.prepare("UPDATE settings SET cash_cents=cash_cents-? WHERE id=1").run(cents + fee);
      db.prepare(`INSERT INTO positions VALUES(?,?,?) ON CONFLICT(symbol) DO UPDATE SET
        microshares=microshares+excluded.microshares,cost_cents=cost_cents+excluded.cost_cents`).run(symbol, shares, cents + fee);
    } else {
      if (!position || shares > position.microshares) throw new Error("Simulated sale exceeds held shares.");
      const cost = shares === position.microshares ? position.cost_cents : Math.round(position.cost_cents * shares / position.microshares);
      realized = cents - fee - cost;
      db.prepare("UPDATE settings SET cash_cents=cash_cents+? WHERE id=1").run(cents - fee);
      if (shares === position.microshares) db.prepare("DELETE FROM positions WHERE symbol=?").run(symbol);
      else db.prepare("UPDATE positions SET microshares=microshares-?,cost_cents=cost_cents-? WHERE symbol=?").run(shares, cost, symbol);
    }
    journal(now, action, symbol, price, shares, cents, realized, reason);
    return cents;
  }
  return {
    runtime,
    journal() { return db.prepare("SELECT day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error FROM scenario_trades ORDER BY started_at DESC LIMIT 30").all(); },
    realizedCents() { return db.prepare("SELECT COALESCE(SUM(realized_cents),0) AS total FROM scenario_trades").get().total; },
    cancelPending() {
      const state = runtime("grid-sideways");
      if (state.orders.length) state.inventory = state.orders.filter(order => order.action === "sell");
      state.orders = [];
      save("grid-sideways", state);
    },
    clearOwnedHoldings() {
      if (runtime("options-income").option) throw new Error("An open simulated option must settle before paper holdings can be cleared.");
      for (const id of EXTENDED_SCENARIOS) {
        const value = runtime(id);
        value.orders = []; value.inventory = []; value.ownedShares = 0;
        value.entryPrice = null; value.peakPrice = null; value.error = null;
        save(id, value);
      }
    },
    assertStart(id, state) {
      const value = runtime(id);
      const option = runtime("options-income").option;
      if (option && id !== "options-income") throw new Error("An open simulated option must expire before another bot can start.");
      if (id === "grid-sideways" && (state.gridBand.lower_band === null || state.gridBand.upper_band === null)) throw new Error("Set the grid price band on Paper Trading first.");
      if (value.paused) throw new Error("Grid breakout pause is locked. Save a reviewed price band on Paper Trading before restarting.");
      const symbol = id === "bearish-hedge" ? "SH" : id === "options-income" ? "KO" : "AAPL";
      if (state.positions.some(position => position.symbol !== symbol) ||
          (state.positions.length && id !== "options-income" &&
            (value.entryPrice === null || state.positions[0].microshares !== value.ownedShares))) {
        throw new Error("This profile needs an empty paper portfolio, or its own saved protected position.");
      }
    },
    resetGrid() { const value = runtime("grid-sideways"); value.paused = false; value.orders = []; value.error = null; save("grid-sideways", value); },
    error(id, revision, message) {
      transaction(() => {
        const state = read();
        if (state.revision !== revision || !state.enabled || state.selectedScenario !== id) return;
        const value = runtime(id); value.error = String(message).slice(0, 500); save(id, value);
      });
    },
    check(id, revision, quotes, now, signal = null) {
      return transaction(() => {
        const state = read();
        if (!state.enabled || state.scenarioLocked || state.revision !== revision || state.selectedScenario !== id || !regularHoursOpen(now)) return { needsSignal: false };
        const params = tradingScenario(id).parameters;
        const value = runtime(id);
        const symbol = id === "bearish-hedge" ? "SH" : id === "options-income" ? "KO" : "AAPL";
        const price = fresh(quotes, symbol, now);
        const position = state.positions.find(item => item.symbol === symbol);
        if (state.positions.some(item => item.symbol !== symbol)) throw new Error("Inherited holdings do not match this scenario.");
        if (id !== "options-income" && (position?.microshares ?? 0) !== value.ownedShares) throw new Error("Holdings differ from the profile's owned simulated shares; start with an empty portfolio.");
        const day = dayKey(now);
        let equity = paperEquity(state, quotes, now);
        if (id === "options-income" && value.option) {
          const days = Math.max(0, (Date.parse(value.option.expiry) - now.getTime()) / 86400000);
          equity -= Math.ceil(optionMid(price, value.option.strike, days, value.option.volatility, value.option.type) * 10000);
        }
        if (value.sessionDay !== day) {
          value.sessionDay = day; value.startingCents = Math.max(1, equity); value.entries = 0;
        }
        if (params.dailyLossCapPct !== null && equity <= value.startingCents * (1 - params.dailyLossCapPct / 100)) value.haltedDay = day;
        if (id === "grid-sideways") {
          const { lower_band: lower, upper_band: upper } = state.gridBand;
          if (lower === null || upper === null) throw new Error("A grid band must be configured.");
          if (price < lower || price > upper) {
            if (value.orders.length) value.inventory = value.orders.filter(order => order.action === "sell");
            value.orders = []; value.paused = true; value.error = "Grid breakout: pending simulated limits canceled; manually review the range.";
            db.prepare("UPDATE settings SET enabled=0,revision=revision+1 WHERE id=1").run();
            journal(now, "hold", symbol, price, null, null, null, value.error);
          } else if (!value.paused) {
            const step = (upper - lower) / params.strategy.levels;
            const remaining = [];
            for (const order of value.orders) {
              const crossed = order.action === "buy" ? price <= order.price : price >= order.price;
              if (!crossed) { remaining.push(order); continue; }
              trade(now, order.action, symbol, order.price, order.microshares, "Simulated grid limit touched; fill assumed, not guaranteed.", params, true);
              const nextPrice = order.action === "buy" ? order.price + step : order.price - step;
              if (order.action === "buy") value.entryPrice = value.entryPrice ?? order.price;
              remaining.push({ action: order.action === "buy" ? "sell" : "buy", price: nextPrice,
                microshares: order.microshares, costCents: Math.ceil(order.microshares * nextPrice / 10000) + Math.round(params.assumedFeeDollars * 100) });
            }
            if (!value.orders.length) {
              if (value.inventory.length) {
                remaining.push(...value.inventory.map((order, index) => ({
                  ...order, price: upper - step * (value.inventory.length - 1 - index),
                })));
                value.inventory = [];
              } else {
                const fee = Math.round(params.assumedFeeDollars * 100);
                const budget = Math.min(state.cashCents, params.strategy.levels * params.strategy.lotDollars * 100) - params.strategy.levels * fee;
                for (let level = 0; level < params.strategy.levels; level++) {
                  const limitPrice = lower + step * level;
                  const shares = Math.floor(budget / params.strategy.levels / 100 / limitPrice * 1000000);
                  if (shares > 0) remaining.push({ action: "buy", price: limitPrice, microshares: shares,
                    costCents: Math.ceil(shares * limitPrice / 10000) + fee });
                }
              }
            }
            const reserved = remaining.filter(order => order.action === "buy").reduce((sum, order) => sum + order.costCents, 0);
            if (reserved > read().cashCents) throw new Error("Insufficient cash to reserve the simulated grid ladder.");
            value.orders = remaining;
          }
        } else if (id === "options-income") {
          if (value.option) {
            if (now.getTime() >= Date.parse(value.option.expiry)) {
              const contract = value.option;
              const assigned = contract.type === "put" ? price < contract.strike : price > contract.strike;
              if (assigned) trade(now, contract.type === "put" ? "buy" : "sell", symbol, contract.strike, 100000000,
                "Theoretical option expiry assignment; early assignment is not modeled.", { ...params, assumedFeeDollars: 0, assumedSlippagePct: 0 }, true);
              journal(now, "hold", symbol, price, null, 0, contract.premiumCents,
                assigned ? "Theoretical option expired in the money and was assigned." : "Theoretical option expired without assignment.");
              value.option = null; value.signalDay = day;
            }
          } else if (value.signalDay !== day) {
            if (signal === null) { save(id, value); return { needsSignal: true }; }
            if (!Number.isFinite(signal.volatility) || signal.volatility <= 0 || typeof signal.earningsWeek !== "boolean") throw new Error("Options require validated earnings and volatility data.");
            value.signalDay = day;
            if (!signal.earningsWeek && params.strategy.modeledSpreadPct <= params.maxSpreadPct) {
              const call = Boolean(position && position.microshares >= 100000000);
              const type = call ? "call" : "put";
              const offset = params.strategy.strikeOffsetPct / 100;
              const strike = call ? Math.ceil(price * (1 + offset)) : Math.floor(price * (1 - offset));
              const collateral = strike * 10000;
              if (strike > 0 && (call || state.cashCents >= collateral + Math.round(params.assumedFeeDollars * 100))) {
                const premium = Math.floor(optionMid(price, strike, params.strategy.targetDte, signal.volatility, type) * 10000);
                const fee = Math.round(params.assumedFeeDollars * 100);
                if (premium > fee) {
                  const expiry = new Date(now); expiry.setUTCDate(expiry.getUTCDate() + params.strategy.targetDte);
                  expiry.setUTCHours(21, 0, 0, 0);
                  value.option = { type, strike, expiry: expiry.toISOString(), volatility: signal.volatility, premiumCents: premium - fee };
                  db.prepare("UPDATE settings SET cash_cents=cash_cents+? WHERE id=1").run(premium - fee);
                  journal(now, "hold", symbol, premium / 10000, null, premium, null, `Sold one theoretical ${type === "put" ? "cash-secured put" : "covered call"} at modeled mid; ${params.strategy.targetDte} DTE. Not a real option quote or fill.`);
                }
              }
            }
          }
        } else {
          const stopped = position && value.entryPrice !== null &&
            (price <= value.entryPrice * (1 - params.stopLossPct / 100) ||
              (params.trailingStopPct !== null && price <= Math.max(value.peakPrice ?? price, price) * (1 - params.trailingStopPct / 100)));
          if (position) value.peakPrice = Math.max(value.peakPrice ?? price, price);
          const aboveCap = position && Math.ceil(position.microshares * price / 10000) > Math.floor(equity * params.maxPositionPct / 100);
          if (position && (stopped || aboveCap || value.haltedDay === day || signal?.exit === true)) {
            trade(now, "sell", symbol, price, position.microshares, value.haltedDay === day
              ? "Simulated daily loss breaker: exit and halt until the next trading day."
              : aboveCap ? "Simulated position exceeded its allocation cap; exited." : "Simulated mandatory stop or hedge momentum reversal.", params);
            value.entryPrice = null; value.peakPrice = null; value.lastCheck = now.toISOString(); value.signalDay = day;
          } else if (!position && value.haltedDay !== day) {
            const due = id === "high-spender"
              ? value.entries < params.strategy.maxEntriesPerDay && (!value.lastCheck || now.getTime() - Date.parse(value.lastCheck) >= params.strategy.intervalMinutes * 60000)
              : value.signalDay !== day;
            if (due && signal === null) { save(id, value); return { needsSignal: true }; }
            if (due && signal !== null) {
              if (typeof signal.entry !== "boolean" || typeof signal.exit !== "boolean") throw new Error("Invalid scenario signal.");
              value.signalDay = day; value.lastCheck = now.toISOString();
              if (signal.entry) {
                const fee = Math.round(params.assumedFeeDollars * 100);
                const fraction = params.maxPositionPct / 100;
                const cap = Math.floor((equity - fee) * fraction / (1 + fraction * params.assumedSlippagePct / 100));
                const tradeCap = typeof params.strategy.maxTradeDollars === "number" ? params.strategy.maxTradeDollars * 100 : cap;
                const amount = Math.min(cap, state.cashCents, tradeCap) - fee;
                const fillPrice = price * (1 + params.assumedSlippagePct / 100);
                const shares = Math.floor(amount / 100 / fillPrice * 1000000);
                if (shares > 0 && amount >= 100) {
                  trade(now, "buy", symbol, price, shares, id === "bearish-hedge"
                    ? "Simulated SH hedge: negative SPY momentum and historical down-volume imbalance (not order-book imbalance)."
                    : "VERY HIGH RISK simulated momentum entry, capped at 25% allocation.", params);
                  value.entryPrice = fillPrice; value.peakPrice = fillPrice; value.entries++;
                }
              }
            }
          } else if (position && id === "bearish-hedge" && value.signalDay !== day && signal === null) {
            save(id, value); return { needsSignal: true };
          }
          if (signal !== null) value.signalDay = day;
        }
        value.error = value.paused ? value.error : null;
        value.ownedShares = read().positions.find(item => item.symbol === symbol)?.microshares ?? 0;
        save(id, value);
        return { needsSignal: false };
      });
    },
  };
}

export function extendedSignal(id, bars, earningsWeek = false) {
  if (id === "bearish-hedge") return volumeSignal(bars);
  if (id === "options-income") return { volatility: historicalVolatility(bars), earningsWeek };
  return { ...trendSignal(bars), exit: false };
}
