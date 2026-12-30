import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { regularHoursOpen } from "./autosell.js";
import { dayKey } from "./trade.js";

// Autonomous bot with its own caps. Caps are enforced here and by buyOne();
// the model chooses WHAT to buy, never HOW MUCH or whether the limits lift.

export const DEFAULT_AUTO_BOT = Object.freeze({
  enabled: false,
  dryRun: true,
  dailyCents: 2000,
  perTradeCents: 500,
  maxTradesPerDay: 4,
  intervalMinutes: 10,
  horizon: "short",
  risk: "high",
  universe: "ANY",
  dipPct: 0,
  dipLookbackDays: 5,
});

const MAX_DAILY_CENTS = 100000;   // $1,000/day, same ceiling as the app's ledger
const MAX_TRADE_CENTS = 2000;     // $20 per order
const MAX_TRADES_PER_DAY = 20;

export function validateCaps(input) {
  const num = (value, name) => {
    const n = Number(value);
    if (!Number.isSafeInteger(Math.round(n * 100)) || !Number.isFinite(n)) throw new Error(`${name} must be a dollar amount in cents.`);
    return Math.round(n * 100);
  };
  const dailyCents = num(input.dailyCents / 100, "Daily budget");
  const perTradeCents = num(input.perTradeCents / 100, "Per-trade cap");
  if (dailyCents < 1 || dailyCents > MAX_DAILY_CENTS) throw new Error(`Daily budget must be $0.01 to $${MAX_DAILY_CENTS / 100}.`);
  if (perTradeCents < 1 || perTradeCents > MAX_TRADE_CENTS) throw new Error(`Per-trade cap must be $0.01 to $${MAX_TRADE_CENTS / 100}.`);
  if (perTradeCents > dailyCents) throw new Error("Per-trade cap cannot exceed the daily budget.");
  const maxTradesPerDay = Number(input.maxTradesPerDay);
  if (!Number.isInteger(maxTradesPerDay) || maxTradesPerDay < 1 || maxTradesPerDay > MAX_TRADES_PER_DAY) {
    throw new Error(`Max trades per day must be a whole number from 1 to ${MAX_TRADES_PER_DAY}.`);
  }
  const intervalMinutes = Number(input.intervalMinutes);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    throw new Error("Interval must be a whole number of minutes from 1 to 1440.");
  }
  if (!["short", "long"].includes(input.horizon)) throw new Error("Horizon must be short or long.");
  if (!["low", "high"].includes(input.risk)) throw new Error("Risk must be low or high.");
  if (typeof input.dryRun !== "boolean" || typeof input.enabled !== "boolean") throw new Error("Enable and dry-run must be true or false.");
  const dipPct = Number(input.dipPct ?? 0);
  if (!Number.isFinite(dipPct) || dipPct < 0 || dipPct > 50) throw new Error("Dip threshold must be 0 to 50 percent (0 turns dip filtering off).");
  const dipLookbackDays = Number(input.dipLookbackDays ?? 5);
  if (!Number.isInteger(dipLookbackDays) || dipLookbackDays < 1 || dipLookbackDays > 200) throw new Error("Dip lookback must be 1 to 200 days.");
  const universe = input.universe === "ANY" ? "ANY" : String(input.universe || "").toUpperCase();
  if (universe !== "ANY" && !/^[A-Z.,]{1,400}$/.test(universe)) throw new Error("Universe must be ANY or a comma-separated list of tickers.");
  return {
    enabled: input.enabled,
    dryRun: input.dryRun,
    dailyCents,
    perTradeCents,
    maxTradesPerDay,
    intervalMinutes,
    horizon: input.horizon,
    risk: input.risk,
    universe,
    dipPct,
    dipLookbackDays,
  };
}

export function openAutoBotState(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS auto_bot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      dry_run INTEGER NOT NULL DEFAULT 1,
      daily_cents INTEGER NOT NULL DEFAULT 2000,
      per_trade_cents INTEGER NOT NULL DEFAULT 500,
      max_trades INTEGER NOT NULL DEFAULT 4,
      interval_minutes INTEGER NOT NULL DEFAULT 10,
      horizon TEXT NOT NULL DEFAULT 'short',
      risk TEXT NOT NULL DEFAULT 'high',
      universe TEXT NOT NULL DEFAULT 'ANY',
      dip_pct REAL NOT NULL DEFAULT 0,
      dip_lookback INTEGER NOT NULL DEFAULT 5,
      revision INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS auto_bot_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      symbol TEXT,
      dollars_cents INTEGER,
      detail TEXT NOT NULL
    );`);
  db.prepare("INSERT OR IGNORE INTO auto_bot (id, updated_at) VALUES (1, ?)").run(new Date().toISOString());

  const row = () => db.prepare("SELECT * FROM auto_bot WHERE id = 1").get();
  return {
    read() {
      const r = row();
      return {
        enabled: Boolean(r.enabled),
        dryRun: Boolean(r.dry_run),
        dailyCents: r.daily_cents,
        perTradeCents: r.per_trade_cents,
        maxTradesPerDay: r.max_trades,
        intervalMinutes: r.interval_minutes,
        horizon: r.horizon,
        risk: r.risk,
        universe: r.universe,
        dipPct: r.dip_pct,
        dipLookbackDays: r.dip_lookback,
        revision: r.revision,
        message: r.message,
        updatedAt: r.updated_at,
      };
    },
    save(caps) {
      const v = validateCaps(caps);
      db.prepare(`UPDATE auto_bot SET enabled=?, dry_run=?, daily_cents=?, per_trade_cents=?, max_trades=?,
          interval_minutes=?, horizon=?, risk=?, universe=?, dip_pct=?, dip_lookback=?, revision=revision+1, updated_at=? WHERE id=1`)
        .run(v.enabled ? 1 : 0, v.dryRun ? 1 : 0, v.dailyCents, v.perTradeCents, v.maxTradesPerDay,
          v.intervalMinutes, v.horizon, v.risk, v.universe, v.dipPct, v.dipLookbackDays, new Date().toISOString());
      return this.read();
    },
    message(text) {
      db.prepare("UPDATE auto_bot SET message=? WHERE id=1").run(String(text).slice(0, 500));
    },
    log(kind, detail, { symbol = null, dollarsCents = null, now = new Date() } = {}) {
      db.prepare("INSERT INTO auto_bot_log (at, day, kind, symbol, dollars_cents, detail) VALUES (?,?,?,?,?,?)")
        .run(now.toISOString(), dayKey(now), kind, symbol, dollarsCents, String(detail).slice(0, 1000));
    },
    spentToday(now = new Date()) {
      const r = db.prepare("SELECT COALESCE(SUM(dollars_cents),0) AS c, COUNT(*) AS n FROM auto_bot_log WHERE day=? AND kind='buy'")
        .get(dayKey(now));
      return { spentCents: r.c, trades: r.n };
    },
    recent(limit = 25) {
      return db.prepare("SELECT * FROM auto_bot_log ORDER BY id DESC LIMIT ?").all(limit);
    },
    close() { db.close(); },
  };
}



// Percentage change of the closing price over the lookback window, ignoring
// interpolated bars (they are not real trades).
export function dipFromHistory(bars, lookbackDays, now = new Date()) {
  if (!Array.isArray(bars) || !bars.length) return null;
  const cutoff = new Date(now.getTime() - lookbackDays * 86400000).toISOString().slice(0, 10);
  const usable = bars
    .filter(bar => !bar.interpolated && Number(bar.close_price) > 0 && typeof bar.begins_at === "string")
    .sort((a, b) => Date.parse(a.begins_at) - Date.parse(b.begins_at));
  const older = usable.filter(bar => bar.begins_at.slice(0, 10) <= cutoff);
  const latest = usable[usable.length - 1];
  const base = older.length ? older[older.length - 1] : usable[0];
  if (!latest || !base || latest === base) return null;
  return Number(latest.close_price) / Number(base.close_price) - 1;
}

// Ranked allocation: the model's first pick gets the largest share. Amounts are
// uneven (e.g. $67 / $32) but never exceed the per-trade cap or the daily budget.
export function allocateBudget(symbols, budgetCents, perTradeCents) {
  const count = symbols.length;
  if (!count) return [];
  const weights = symbols.map((_, index) => count - index);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const amounts = weights.map(weight => Math.round((budgetCents * weight) / totalWeight));
  // Enforce the per-trade ceiling and a $1 floor, then re-fit to the budget.
  const capped = amounts.map(value => Math.min(Math.max(value, 100), perTradeCents));
  let used = capped.reduce((sum, value) => sum + value, 0);
  let index = 0;
  while (used > budgetCents && index < capped.length) {
    const trimmed = Math.min(capped[index], used - budgetCents);
    capped[index] -= trimmed;
    used -= trimmed;
    index += 1;
  }
  // Push leftover budget into slivers that still have room under the ceiling.
  let leftover = budgetCents - used;
  for (let i = 0; i < capped.length && leftover > 0; i += 1) {
    const room = perTradeCents - capped[i];
    const add = Math.min(room, leftover);
    if (add > 0) { capped[i] += add; leftover -= add; }
  }
  return capped
    .map((cents, i) => ({ symbol: symbols[i], cents }))
    .filter(item => item.cents >= 100);
}

// One cycle: ask the model for candidates, then buy within the caps.
export async function runAutoBotCycle({ state, research, buy, isLocked, history = null, clock = () => new Date(), log = () => {} }) {
  const caps = state.read();
  if (!caps.enabled) return { skipped: "off" };
  if (isLocked()) { state.message("ON, paused by the kill switch. No orders."); return { skipped: "locked" }; }
  const now = clock();
  if (!regularHoursOpen(now)) { state.message("ON. Market closed; no orders."); return { skipped: "closed" }; }

  const { spentCents, trades } = state.spentToday(now);
  const remaining = caps.dailyCents - spentCents;
  const room = caps.maxTradesPerDay - trades;
  if (remaining < 1) { state.message("Daily budget used. No orders until tomorrow."); return { skipped: "budget" }; }
  if (room < 1) { state.message("Daily trade limit reached. No orders until tomorrow."); return { skipped: "trades" }; }

  const count = Math.min(room, 3);
  let picks;
  try {
    picks = await research({ count, horizon: caps.horizon, risk: caps.risk });
  } catch (error) {
    state.log("skip", `Research failed: ${error.message}`, { now });
    state.message(`Research failed: ${error.message}`);
    return { skipped: "research", error: error.message };
  }
  const symbols = (Array.isArray(picks) ? picks : []).map(p => (typeof p === "string" ? p : p?.symbol)).filter(Boolean);
  if (!symbols.length) { state.log("skip", "Research returned no candidates.", { now }); state.message("No candidates this cycle."); return { skipped: "empty" }; }

  let candidates = symbols;
  if (caps.dipPct > 0 && typeof history === "function") {
    const wanted = [];
    for (const symbol of candidates) {
      try {
        const change = dipFromHistory(await history(symbol), caps.dipLookbackDays, now);
        if (change !== null && change <= -(caps.dipPct / 100)) wanted.push(symbol);
        else state.log("skip", `${symbol} is not down ${caps.dipPct}% over ${caps.dipLookbackDays} days (${change === null ? "no history" : (change * 100).toFixed(2) + "%"}).`, { symbol, now });
      } catch (error) {
        state.log("skip", `${symbol} history failed: ${error.message}`, { symbol, now });
      }
    }
    candidates = wanted;
    if (!candidates.length) { state.message("No candidate is below the dip threshold this cycle."); return { skipped: "dip" }; }
  }

  const results = [];
  let budget = remaining;
  const plan = allocateBudget(candidates, remaining, caps.perTradeCents).slice(0, count);
  for (const { symbol, cents: dollarsCents } of plan) {
    if (budget < 1) break;
    if (caps.dryRun) {
      state.log("dry", `Would buy ${symbol} for $${(dollarsCents / 100).toFixed(2)}.`, { symbol, dollarsCents, now });
      budget -= dollarsCents;
      results.push({ symbol, dry: true, dollarsCents });
      continue;
    }
    try {
      await buy(symbol, dollarsCents / 100);
      state.log("buy", `Bought ${symbol} for $${(dollarsCents / 100).toFixed(2)}.`, { symbol, dollarsCents, now });
      budget -= dollarsCents;
      results.push({ symbol, bought: true, dollarsCents });
    } catch (error) {
      state.log("error", `${symbol}: ${error.message}`, { symbol, now });
      results.push({ symbol, error: error.message });
    }
  }
  state.message(`${caps.dryRun ? "Dry run: " : ""}${results.length} decision(s) this cycle.`);
  log(`Auto bot cycle: ${JSON.stringify(results)}`);
  return { results };
}
