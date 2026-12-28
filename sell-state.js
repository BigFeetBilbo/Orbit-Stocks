import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_SELL_LIMITS } from "./signals.js";

export function validSellLimits(limits) {
  return Number.isFinite(limits?.takeProfit) && limits.takeProfit > 0 && limits.takeProfit <= 5 &&
    Number.isFinite(limits?.stopLoss) && limits.stopLoss > 0 && limits.stopLoss < 1;
}

export function openSellState(path, initialLimits = DEFAULT_SELL_LIMITS, mode = "overall") {
  if (!["overall", "daily", "ai"].includes(mode)) throw new Error("Choose overall, daily or AI Auto Sell.");
  const settings = mode === "daily" ? "daily_settings" : mode === "ai" ? "ai_sell_settings" : "settings";
  if (!validSellLimits(initialLimits)) throw new Error("Saved auto-sell limits are invalid; auto-sell cannot start.");
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE IF NOT EXISTS ${settings} (
      id INTEGER PRIMARY KEY CHECK(id = 1), enabled INTEGER NOT NULL,
      account TEXT, take_profit REAL NOT NULL, stop_loss REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reservations (
      day TEXT NOT NULL, account TEXT NOT NULL, symbol TEXT NOT NULL,
      PRIMARY KEY(day, account, symbol)
    );`);
    if (!db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "daily_order_cap")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN daily_order_cap INTEGER NOT NULL DEFAULT 0`);
    }
    if (!db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "daily_dollar_cap_cents")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN daily_dollar_cap_cents INTEGER NOT NULL DEFAULT 0`);
    }
    if (!db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "skip_unusable_quotes")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN skip_unusable_quotes INTEGER NOT NULL DEFAULT 0`);
    }
    if (!db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "cost_basis_confirmed")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN cost_basis_confirmed INTEGER NOT NULL DEFAULT ${mode === "daily" ? 0 : 1}`);
    }
    if (mode === "ai" && !db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "revision")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`);
    }
    if (mode === "ai" && !db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "goal")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN goal TEXT NOT NULL DEFAULT ''`);
    }
    if (mode === "ai" && !db.prepare(`PRAGMA table_info(${settings})`).all().some(column => column.name === "use_news")) {
      db.exec(`ALTER TABLE ${settings} ADD COLUMN use_news INTEGER NOT NULL DEFAULT 0`);
    }
    if (!db.prepare("PRAGMA table_info(reservations)").all().some(column => column.name === "estimated_cents")) {
      db.exec("ALTER TABLE reservations ADD COLUMN estimated_cents INTEGER");
    }
    db.prepare(`INSERT OR IGNORE INTO ${settings} (id, enabled, account, take_profit, stop_loss) VALUES (1, 0, NULL, ?, ?)`)
      .run(initialLimits.takeProfit, initialLimits.stopLoss);
    db.exec("COMMIT");
    const read = () => {
      const row = db.prepare(`SELECT enabled, account, take_profit, stop_loss, daily_order_cap, daily_dollar_cap_cents, skip_unusable_quotes, cost_basis_confirmed${mode === "ai" ? ", revision, goal, use_news" : ""} FROM ${settings} WHERE id=1`).get();
      const limits = { takeProfit: row?.take_profit, stopLoss: row?.stop_loss };
      if (!row || ![0, 1].includes(row.enabled) || ![0, 1].includes(row.skip_unusable_quotes) ||
          ![0, 1].includes(row.cost_basis_confirmed) || !validSellLimits(limits) ||
          !Number.isSafeInteger(row.daily_order_cap) || row.daily_order_cap < 0 || row.daily_order_cap > 1000 ||
          !Number.isSafeInteger(row.daily_dollar_cap_cents) || row.daily_dollar_cap_cents < 0 || row.daily_dollar_cap_cents > 100000000 ||
          (mode === "ai" && (!Number.isSafeInteger(row.revision) || row.revision < 0 ||
            typeof row.goal !== "string" || row.goal.length > 500 || ![0, 1].includes(row.use_news) ||
            (row.use_news === 1 && !row.goal.trim()) ||
            (row.enabled === 1 && (row.daily_order_cap < 1 || row.daily_dollar_cap_cents < 1)))) ||
          (row.enabled === 1 && (typeof row.account !== "string" || !row.account.trim()))) {
        throw new Error("Saved auto-sell settings are invalid; monitoring stopped.");
      }
      return { enabled: row.enabled === 1, account: row.account, limits, dailyOrderCap: row.daily_order_cap, dailyDollarCapCents: row.daily_dollar_cap_cents,
        skipUnusableQuotes: row.skip_unusable_quotes === 1, costBasisConfirmed: row.cost_basis_confirmed === 1,
        ...(mode === "ai" ? { revision: row.revision, goal: row.goal, useNews: row.use_news === 1 } : {}) };
    };
    const transaction = (action) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = action();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    read();
    return {
      read,
      dailyUsage(day, account) {
        return db.prepare("SELECT COUNT(*) AS count FROM reservations WHERE day=? AND account=?").get(day, account).count;
      },
      dailyDollarUsage(day, account) {
        const row = db.prepare("SELECT COALESCE(SUM(estimated_cents), 0) AS cents, COUNT(*)-COUNT(estimated_cents) AS unknown FROM reservations WHERE day=? AND account=?").get(day, account);
        return { cents: row.cents, unknown: row.unknown };
      },
      update({ enabled, account, limits, dailyOrderCap, dailyDollarCapCents, skipUnusableQuotes, quotePolicyConfirmed,
        confirmCostBasis, costBasisConfirmation, goal, useNews, contextConfirmed, expectedRevision }) {
        return transaction(() => {
          const current = read();
          const next = {
            enabled: enabled === undefined ? current.enabled : enabled,
            account: enabled === true ? account : current.account,
            limits: limits ?? current.limits,
            dailyOrderCap: dailyOrderCap === undefined ? current.dailyOrderCap : dailyOrderCap,
            dailyDollarCapCents: dailyDollarCapCents === undefined ? current.dailyDollarCapCents : dailyDollarCapCents,
            skipUnusableQuotes: skipUnusableQuotes === undefined ? current.skipUnusableQuotes : skipUnusableQuotes,
            costBasisConfirmed: current.costBasisConfirmed || confirmCostBasis === true,
            ...(mode === "ai" ? { goal: goal === undefined ? current.goal : goal,
              useNews: useNews === undefined ? current.useNews : useNews } : {}),
          };
          if (mode === "ai" && enabled === true && (current.enabled ||
              (expectedRevision !== undefined && expectedRevision !== current.revision))) {
            throw new Error("Turn AI selling OFF before changing its settings.");
          }
          if (mode === "ai" && (goal !== undefined || useNews !== undefined) &&
              (current.enabled || contextConfirmed !== true)) {
            throw new Error("Turn AI selling OFF and confirm the goal and news settings.");
          }
          if (confirmCostBasis !== undefined && (mode !== "daily" || confirmCostBasis !== true || costBasisConfirmation !== true)) {
            throw new Error("Confirm the new average-cost basis before activating Daily Auto Sell.");
          }
          if (mode === "daily" && enabled === true && !next.costBasisConfirmed) {
            throw new Error("Confirm the new average-cost basis before enabling Daily Auto Sell.");
          }
          if (next.skipUnusableQuotes !== current.skipUnusableQuotes &&
              (next.skipUnusableQuotes === true || current.enabled) && quotePolicyConfirmed !== true) {
            throw new Error("Confirm the Auto Sell quote policy change; skipped holdings are unprotected.");
          }
          if (typeof next.enabled !== "boolean" || typeof next.skipUnusableQuotes !== "boolean" || !validSellLimits(next.limits) ||
              !Number.isSafeInteger(next.dailyOrderCap) || next.dailyOrderCap < 0 || next.dailyOrderCap > 1000 ||
              !Number.isSafeInteger(next.dailyDollarCapCents) || next.dailyDollarCapCents < 0 || next.dailyDollarCapCents > 100000000 ||
              (mode === "ai" && next.enabled && (next.dailyOrderCap < 1 || next.dailyDollarCapCents < 1)) ||
              (mode === "ai" && (typeof next.goal !== "string" || next.goal.length > 500 ||
                typeof next.useNews !== "boolean" || (next.useNews && !next.goal.trim()))) ||
              (next.enabled && (typeof next.account !== "string" || !next.account.trim()))) {
            throw new Error("Invalid auto-sell settings; nothing was saved.");
          }
          const params = [next.enabled ? 1 : 0, next.account, next.limits.takeProfit, next.limits.stopLoss, next.dailyOrderCap, next.dailyDollarCapCents, next.skipUnusableQuotes ? 1 : 0, next.costBasisConfirmed ? 1 : 0];
          if (mode === "ai") params.push(next.goal, next.useNews ? 1 : 0);
          db.prepare(`UPDATE ${settings} SET enabled=?, account=?, take_profit=?, stop_loss=?, daily_order_cap=?, daily_dollar_cap_cents=?, skip_unusable_quotes=?, cost_basis_confirmed=?${mode === "ai" ? ", goal=?, use_news=?, revision=revision+1" : ""} WHERE id=1`)
            .run(...params);
          return next;
        });
      },
      reserve(day, account, symbol, limits, dailyOrderCap = 0, estimatedCents = null, dailyDollarCapCents = 0, skipUnusableQuotes = false, revision) {
        return transaction(() => {
          const current = read();
          if (!current.enabled || (mode === "daily" && !current.costBasisConfirmed) ||
              (mode === "ai" && current.revision !== revision) || current.account !== account ||
              current.limits.takeProfit !== limits.takeProfit || current.limits.stopLoss !== limits.stopLoss ||
              current.dailyOrderCap !== dailyOrderCap || current.dailyDollarCapCents !== dailyDollarCapCents ||
              current.skipUnusableQuotes !== skipUnusableQuotes) return false;
          if (estimatedCents !== null && (!Number.isSafeInteger(estimatedCents) || estimatedCents <= 0)) throw new Error("Auto Sell order estimate is invalid; no request reserved.");
          if (current.dailyDollarCapCents > 0) {
            if (estimatedCents === null) throw new Error("Auto Sell needs a valid dollar estimate before reserving an order.");
            const usage = db.prepare("SELECT COALESCE(SUM(estimated_cents), 0) AS cents, COUNT(*)-COUNT(estimated_cents) AS unknown FROM reservations WHERE day=? AND account=?").get(day, account);
            if (usage.unknown > 0) throw new Error("Today's older sell reservations have unknown dollar amounts; Auto Sell is blocked until the next Eastern day or the dollar cap is explicitly removed.");
            if (usage.cents + estimatedCents > current.dailyDollarCapCents) return false;
          }
          const used = db.prepare("SELECT COUNT(*) AS count FROM reservations WHERE day=? AND account=?").get(day, account).count;
          if (current.dailyOrderCap > 0 && used >= current.dailyOrderCap) return false;
          return db.prepare("INSERT OR IGNORE INTO reservations(day, account, symbol, estimated_cents) VALUES (?, ?, ?, ?)")
            .run(day, account, symbol, estimatedCents).changes === 1;
        });
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
