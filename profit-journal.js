import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unpack } from "./signals.js";
import { autoSellDay } from "./autosell.js";

function decimal(value, positive = false) {
  if ((typeof value !== "string" && typeof value !== "number") ||
      !/^-?\d+(?:\.\d+)?$/.test(String(value)) || !Number.isFinite(Number(value)) ||
      (positive && Number(value) <= 0)) throw new Error("Robinhood returned invalid realized trade data.");
  return String(value);
}

export async function collectRealizedSales(callTool, account) {
  const sales = [], cursors = new Set(), occurrences = new Map();
  let cursor;
  for (let page = 0; page < 1000; page++) {
    const data = unpack(await callTool("get_pnl_trade_history", {
      account_number: account, asset_classes: ["equity"], span: "all", ...(cursor ? { cursor } : {}),
    }));
    if (data.account_number !== account || !Array.isArray(data.trades) || typeof data.next_cursor !== "string") {
      throw new Error("Robinhood returned an incomplete realized trade history.");
    }
    for (const trade of data.trades) {
      if (!trade || !["buy", "sell"].includes(trade.side)) throw new Error("Robinhood returned an invalid realized trade side.");
      if (trade.side !== "sell") continue;
      if (typeof trade.symbol !== "string" || !/^[A-Z][A-Z.]{0,9}$/.test(trade.symbol) ||
          typeof trade.timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(trade.timestamp) ||
          !Number.isFinite(Date.parse(trade.timestamp))) {
        throw new Error("Robinhood returned an invalid realized trade symbol or time.");
      }
      const quantity = decimal(trade.quantity, true), price = decimal(trade.price, true), gain = decimal(trade.realized_gain);
      const fingerprint = createHash("sha256").update(JSON.stringify([trade.timestamp, trade.symbol, quantity, price])).digest("hex");
      const ordinal = occurrences.get(fingerprint) ?? 0;
      occurrences.set(fingerprint, ordinal + 1);
      sales.push({ fingerprint, ordinal, timestamp: trade.timestamp, symbol: trade.symbol, quantity, price, gain });
    }
    if (!data.next_cursor) return sales;
    if (cursors.has(data.next_cursor)) throw new Error("Robinhood returned a repeated realized trade cursor.");
    cursors.add(data.next_cursor);
    cursor = data.next_cursor;
  }
  throw new Error("Realized trade history exceeded the page limit; no journal changes were saved.");
}

export function openProfitJournal(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS realized_sales(account TEXT NOT NULL, fingerprint TEXT NOT NULL, ordinal INTEGER NOT NULL,
    timestamp TEXT NOT NULL, symbol TEXT NOT NULL, quantity TEXT NOT NULL, price TEXT NOT NULL, gain TEXT NOT NULL,
    PRIMARY KEY(account,fingerprint,ordinal));
    CREATE TABLE IF NOT EXISTS profit_journal_meta(id INTEGER PRIMARY KEY CHECK(id=1), account TEXT NOT NULL, synced_at TEXT NOT NULL);`);
  return {
    save(account, sales, now = new Date()) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const insert = db.prepare(`INSERT INTO realized_sales VALUES(?,?,?,?,?,?,?,?)
          ON CONFLICT(account,fingerprint,ordinal) DO UPDATE SET gain=excluded.gain`);
        for (const sale of sales) insert.run(account, sale.fingerprint, sale.ordinal, sale.timestamp, sale.symbol, sale.quantity, sale.price, sale.gain);
        db.prepare(`INSERT INTO profit_journal_meta VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET account=excluded.account,synced_at=excluded.synced_at`)
          .run(account, now.toISOString());
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    read({ all = false, now = new Date() } = {}) {
      const meta = db.prepare("SELECT account,synced_at FROM profit_journal_meta WHERE id=1").get();
      if (!meta) return { syncedAt: null, sales: [], totals: null, dailyTotals: null };
      const totals = db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN CAST(gain AS REAL)>0 THEN CAST(gain AS REAL) ELSE 0 END),0) AS profitDollars,
        COALESCE(SUM(CASE WHEN CAST(gain AS REAL)<0 THEN -CAST(gain AS REAL) ELSE 0 END),0) AS lossDollars,
        COALESCE(SUM(CAST(gain AS REAL)),0) AS netDollars
        FROM realized_sales WHERE account=?`).get(meta.account);
      const records = db.prepare(`SELECT timestamp,symbol,quantity,price,gain FROM realized_sales
        WHERE account=? ORDER BY timestamp DESC, symbol`).all(meta.account);
      const day = autoSellDay(now);
      const dailyTotals = { day, profitDollars: 0, lossDollars: 0, netDollars: 0, saleCount: 0 };
      for (const sale of records) {
        if (autoSellDay(new Date(sale.timestamp)) !== day) continue;
        const gain = Number(sale.gain);
        dailyTotals.profitDollars += Math.max(0, gain);
        dailyTotals.lossDollars += Math.max(0, -gain);
        dailyTotals.netDollars += gain;
        dailyTotals.saleCount++;
      }
      const sales = all ? records : records.filter(sale => Number(sale.gain) > 0);
      return { syncedAt: meta.synced_at, sales, totals, dailyTotals };
    },
    close() { db.close(); },
  };
}

export async function syncProfitJournal({ journal, getClient }) {
  const client = getClient();
  if (!client) throw new Error("Connect Robinhood before refreshing profitable sales.");
  const call = async (name, args) => {
    if (getClient() !== client) throw new Error("Robinhood connection changed; journal was not updated.");
    let timer;
    try {
      return await Promise.race([client.callTool({ name, arguments: args }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Robinhood ${name} timed out.`)), 30000); })]);
    } finally { clearTimeout(timer); }
  };
  const accounts = unpack(await call("get_accounts", {}));
  const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(account => account.agentic_allowed === true) : [];
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) {
    throw new Error("Cannot identify one eligible account; journal was not updated.");
  }
  const account = eligible[0].account_number, sales = await collectRealizedSales(call, account);
  if (getClient() !== client) throw new Error("Robinhood connection changed; journal was not updated.");
  journal.save(account, sales);
  return journal.read();
}
