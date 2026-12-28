import { DatabaseSync } from "node:sqlite";
import { constants, mkdirSync } from "node:fs";
import { mkdir, open, unlink, readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { regularHoursOpen } from "./autosell.js";
import { dayKey, randomBuyPreview, RANDOM_BUY_SYMBOLS, MAX_BUY_DOLLARS, DAILY_BUY_CAP } from "./trade.js";
import { UNIVERSE } from "./insights.js";
import { unpack } from "./signals.js";
import { liveEquityQuote } from "./live-scenarios.js";

const SYMBOLS = new Set([...UNIVERSE, ...RANDOM_BUY_SYMBOLS]);
/** @typedef {{batchDollars:number,fractionPct?:number,perStockDollars?:number,dailyBuyCapDollars?:number,intervalMinutes:number,gainDollars:number,lossDollars:number}} AutomaticRules */
/** @type {AutomaticRules} */
export const DEFAULT_AUTOMATIC_RULES = Object.freeze({
  batchDollars: 10, fractionPct: 20, intervalMinutes: 60, gainDollars: 5, lossDollars: 5,
  dailyBuyCapDollars: 0,
});

export function automaticOrderPlan(rules) {
  const cents = Math.round(rules?.batchDollars * 100);
  if (rules?.dynamicSizing === true && !(rules.dailyBuyCapDollars > 0)) {
    throw new Error("Dynamic sizing requires a positive daily auto-buy request cap.");
  }
  if (!Number.isSafeInteger(cents) || cents < 1 || cents > 10000 ||
      (rules.dynamicSizing !== undefined && typeof rules.dynamicSizing !== "boolean") ||
      Math.abs(rules.batchDollars * 100 - cents) > 1e-8 ||
      (rules.dailyBuyCapDollars !== undefined && (!Number.isFinite(rules.dailyBuyCapDollars) || rules.dailyBuyCapDollars < 0 ||
        rules.dailyBuyCapDollars > 1000 || Math.abs(rules.dailyBuyCapDollars * 100 - Math.round(rules.dailyBuyCapDollars * 100)) > 1e-8)) ||
      !Number.isInteger(rules.intervalMinutes) || rules.intervalMinutes < 1 || rules.intervalMinutes > 1440 ||
      ![rules.gainDollars, rules.lossDollars].every(value => Number.isFinite(value) && value >= 0.01 && value <= 10000 &&
        Math.abs(value * 100 - Math.round(value * 100)) < 1e-8)) throw new Error("Use a $0.01-$100 batch, a whole fraction dividing 100%, 1-1440 minutes, and $0.01-$10,000 gain/loss thresholds in cents.");
  if (rules.perStockDollars === undefined && (!Number.isInteger(rules.fractionPct) || rules.fractionPct < 1 || rules.fractionPct > 100 || 100 % rules.fractionPct !== 0)) {
    throw new Error("The legacy fraction must be a whole percentage dividing 100%.");
  }
  const perOrder = rules.perStockDollars === undefined ? cents * rules.fractionPct / 100 : Math.round(rules.perStockDollars * 100);
  if (rules.perStockDollars !== undefined && (!Number.isFinite(rules.perStockDollars) || Math.abs(rules.perStockDollars * 100 - perOrder) > 1e-8)) {
    throw new Error("Dollars per stock must be an exact cent amount.");
  }
  if (!Number.isInteger(perOrder) || perOrder < 1 || perOrder > MAX_BUY_DOLLARS * 100) throw new Error("Each fraction must be an exact cent amount from $0.01 to $20.");
  if (cents % perOrder !== 0 || cents / perOrder > 100) throw new Error("Batch dollars must be an exact multiple of dollars per stock, with at most 100 stocks per batch.");
  return { count: cents / perOrder, dollars: perOrder / 100, total: cents / 100 };
}

export function dynamicAutomaticOrderPlan(rules, snapshot, budget, ledger, now) {
  const plan = automaticOrderPlan(rules);
  if (!rules.dynamicSizing) return plan;
  if (!Number.isFinite(snapshot.cash) || snapshot.cash < 0 ||
      !Number.isFinite(snapshot.buyingPower) || snapshot.buyingPower < 0 ||
      !Number.isSafeInteger(budget.usedCents) || budget.usedCents < 0 ||
      !Number.isSafeInteger(budget.unknownBatches) || budget.unknownBatches < 0 ||
      !ledger || !(ledger.bought instanceof Set) || !Number.isFinite(ledger.spent) || ledger.spent < 0) {
    throw new Error("Cannot verify funds or daily buy reservations.");
  }
  if (budget.unknownBatches) return null;
  const spent = ledger.day === dayKey(now) ? Math.ceil(ledger.spent * 100) : 0;
  const available = Math.min(Math.round(plan.total * 100), Math.floor(snapshot.cash * 100),
    Math.ceil(snapshot.buyingPower * 100 - 1e-8) - 1,
    Math.round(rules.dailyBuyCapDollars * 100) - budget.usedCents, DAILY_BUY_CAP * 100 - spent);
  if (available < 1) return null;
  const perOrder = Math.min(Math.round(plan.dollars * 100), available);
  const remainingTickers = RANDOM_BUY_SYMBOLS.filter(symbol => ledger.day !== dayKey(now) || !ledger.bought.has(symbol)).length;
  const count = Math.min(plan.count, Math.floor(available / perOrder), remainingTickers);
  if (!count) return null;
  return { count, dollars: perOrder / 100, total: count * perOrder / 100 };
}

export function legacyBuyAmount(job) {
  if (job.status !== "submitted" || typeof job.message !== "string") return null;
  const match = job.message.match(/^([1-9]\d*) random cash-equity buy requests, \$(\d+\.\d{2}) each\. Broker fills\/approval may be pending\.$/);
  if (!match || match[0] !== job.message || Number(match[2]).toFixed(2) !== match[2]) return null;
  const count = Number(match[1]), perOrderCents = Math.round(Number(match[2]) * 100), cents = count * perOrderCents;
  return Number.isSafeInteger(count) && count <= 100 && perOrderCents >= 1 && perOrderCents <= 2000 && cents <= 10000
    ? { count, cents } : null;
}

export function gainTrimPlan(holdings, rules, { triggered = false } = {}) {
  automaticOrderPlan(rules);
  let net = 0;
  for (const holding of holdings) {
    if (!SYMBOLS.has(holding.symbol) || ![holding.quantity, holding.available, holding.average, holding.bid].every(Number.isFinite) ||
        holding.quantity <= 0 || holding.available < 0 || holding.available > holding.quantity || holding.average <= 0 || holding.bid <= 0) {
      throw new Error("Gain harvesting needs valid eligible shares, cost basis and fresh bid prices.");
    }
    net += (holding.bid - holding.average) * holding.quantity;
  }
  net = Math.round(net * 100) / 100;
  if (net <= -rules.lossDollars) return { net, lossPause: true, sales: [] };
  if (!triggered && net < rules.gainDollars) return { net, lossPause: false, sales: [] };
  const sales = holdings.filter(holding => holding.bid > holding.average && holding.available > 0).map(holding => {
    const gain = (holding.bid - holding.average) * holding.quantity;
    const quantity = Math.floor(Math.min(holding.available, gain / holding.bid) * 1e6) / 1e6;
    return { symbol: holding.symbol, quantity, estimatedProceeds: quantity * holding.bid,
      estimatedRealizedGain: quantity * (holding.bid - holding.average) };
  }).filter(sale => sale.quantity > 0 && sale.estimatedProceeds >= 0.01);
  return { net, lossPause: false, sales };
}

export class AutomationBusyError extends Error {}
export class AutomationUnverifiedLockError extends Error {
  constructor(label) {
    super(`${label} lock has no verified active owner and may have survived a crash. Check Robinhood and close all other Orbit instances before recovery; no orders were attempted by this check.`);
    this.label = label;
  }
}

export function createLocalAutomationQueue(withLock) {
  let tail = Promise.resolve();
  return async action => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await withLock(action); }
    finally { release(); }
  };
}

async function activeAutomationLock(path) {
  try {
    const text = await readFile(path, "utf8");
    if (!text.trim()) return Date.now() - (await stat(path)).mtimeMs < 1000;
    let owner;
    try { owner = JSON.parse(text); } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
    if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return false;
    try { process.kill(owner.pid, 0); return true; }
    catch (error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") return true;
      throw error;
    }
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
}

export async function withAutomationLock(path, action, { releaseOnProcessExit = false } = {}) {
  if (releaseOnProcessExit && basename(path) !== "researched-buy-research.lock") {
    throw new Error("Process-exit lock cleanup is limited to the research lock.");
  }
  const temporary = releaseOnProcessExit && process.platform === "win32";
  // Windows CRT _O_TEMPORARY deletes the file when its last handle closes.
  const flags = temporary ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | 0x40 : "wx";
  await mkdir(dirname(path), { recursive: true });
  let file;
  try { file = await open(path, flags); }
  catch (error) {
    if (error.code === "EEXIST") {
      const label = basename(path) === "researched-buy-research.lock" ? "Research" : "Equity automation";
      if (await activeAutomationLock(path)) throw new AutomationBusyError(`${label} lock is busy: another active check is running. Waiting for the next scheduled check.`);
      throw new AutomationUnverifiedLockError(label);
    }
    throw error;
  }
  try {
    await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    await file.sync();
    return await action();
  }
  finally {
    await file.close();
    if (!temporary) await unlink(path);
  }
}

async function pages(callTool, name, account, key) {
  const items = [], seen = new Set();
  let cursor;
  do {
    const result = unpack(await callTool(name, { account_number: account,
      ...(name === "get_equity_positions" ? { nonzero: true } : { state_group: "open" }), ...(cursor ? { cursor } : {}) }));
    if (!Array.isArray(result[key])) throw new Error(`Missing automatic trading ${key}.`);
    items.push(...result[key]); cursor = result.next_cursor ?? result.next ?? null;
    if (cursor && (typeof cursor !== "string" || seen.has(cursor))) throw new Error(`Invalid automatic trading ${key} pagination.`);
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}
function number(value) {
  if (value === null || value === undefined || String(value).trim() === "") throw new Error("Required brokerage numeric data is unavailable.");
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error("Required brokerage numeric data is invalid.");
  return parsed;
}

export async function automaticSnapshot(callTool, expectedAccount, now) {
  const accounts = unpack(await callTool("get_accounts", {}));
  const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(account => account.agentic_allowed === true) : [];
  if (eligible.length !== 1 || eligible[0].account_number !== expectedAccount) throw new Error("Automatic trading account changed; no orders submitted.");
  const [portfolioResult, positions, orders] = await Promise.all([
    callTool("get_portfolio", { account_number: expectedAccount }),
    pages(callTool, "get_equity_positions", expectedAccount, "positions"),
    pages(callTool, "get_equity_orders", expectedAccount, "orders"),
  ]);
  const portfolio = unpack(portfolioResult);
  const cash = number(portfolio.cash), buyingPower = number(portfolio.buying_power?.buying_power);
  if (cash < 0 || buyingPower < 0 || orders.some(order => typeof order?.symbol !== "string" || !["buy", "sell"].includes(order.side))) throw new Error("Cash or open orders are invalid.");
  if (positions.some(position => typeof position?.symbol !== "string" || number(position.quantity) < 0) ||
      new Set(positions.map(position => position.symbol)).size !== positions.length) throw new Error("Held position data is invalid or duplicated.");
  const eligiblePositions = positions.filter(position => SYMBOLS.has(position.symbol) && number(position.quantity) > 0);
  const quotes = { results: [] };
  for (let index = 0; index < eligiblePositions.length; index += 20) {
    const data = unpack(await callTool("get_equity_quotes", { symbols: eligiblePositions.slice(index, index + 20).map(position => position.symbol) }));
    if (!Array.isArray(data.results)) throw new Error("Held quotes are unavailable.");
    quotes.results.push(...data.results);
  }
  const holdings = eligiblePositions.map(position => ({
    symbol: position.symbol, quantity: number(position.quantity), available: number(position.shares_available_for_sells),
    average: number(position.average_buy_price), ...liveEquityQuote(quotes, position.symbol, now),
  }));
  return { cash, buyingPower, holdings, orders, excludedHoldings: positions.filter(position => !SYMBOLS.has(position.symbol)).length };
}

function boundedAutomaticCall(callTool) {
  return async (name, args) => {
    let timer;
    try {
      return await Promise.race([callTool(name, args),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Automatic ${name} request timed out.`)), 30000); })]);
    } finally { clearTimeout(timer); }
  };
}

export async function refreshAutomaticStatus({ state, getClient, readBuys, isLocked, clock = () => new Date() }) {
  const client = getClient(), start = state.read(), startedAt = clock().getTime();
  if (!client) throw new Error("Connect Robinhood before checking funds and status.");
  if (!start.account) throw new Error("No previously confirmed bot account is saved; funds/status check is unavailable.");
  const guard = () => {
    const current = state.read();
    if (getClient() !== client || current.revision !== start.revision || current.account !== start.account ||
        clock().getTime() - startedAt >= 5 * 60000) throw new Error("Automatic settings/account changed, disconnected or timed out; status was not updated.");
  };
  const call = boundedAutomaticCall((name, args) => { guard(); return client.callTool({ name, arguments: args }); });
  const snapshot = await automaticSnapshot(call, start.account, clock());
  const plan = gainTrimPlan(snapshot.holdings, start.rules), savedPlan = automaticOrderPlan(start.rules);
  const ledger = await readBuys(), now = clock(), reasons = [];
  guard();
  const budget = state.buyBudget(dayKey(now), start.account);
  const orderPlan = dynamicAutomaticOrderPlan(start.rules, snapshot, budget, ledger, now);
  if (!start.buyEnabled) reasons.push("Auto-buy is OFF");
  if (start.buyPaused) reasons.push("Auto-buy is PAUSED; review Robinhood before acknowledging");
  if (isLocked()) reasons.push("Global Kill Switch is locked");
  if (!regularHoursOpen(now)) reasons.push("Outside regular market hours");
  if (plan.lossPause) reasons.push(`Eligible net loss reached the -$${start.rules.lossDollars.toFixed(2)} pause threshold`);
  if (snapshot.orders.length) reasons.push(`${snapshot.orders.length} open equity orders must resolve`);
  if (!orderPlan) reasons.push("No verified funds, daily budget or eligible tickers remain for a dynamically sized buy");
  if (orderPlan && snapshot.cash < orderPlan.total) reasons.push(`Cash $${snapshot.cash.toFixed(2)} is below the $${orderPlan.total.toFixed(2)} batch`);
  if (orderPlan && !(snapshot.buyingPower > orderPlan.total)) reasons.push(`Buying power $${snapshot.buyingPower.toFixed(2)} must be ABOVE $${orderPlan.total.toFixed(2)}`);
  if (start.rules.dailyBuyCapDollars > 0) {
    if (budget.unknownBatches) reasons.push("Earlier batch amounts need budget reconciliation");
    if (budget.usedCents + Math.round((orderPlan ?? savedPlan).total * 100) > Math.round(start.rules.dailyBuyCapDollars * 100)) {
      reasons.push("Remaining daily auto-buy budget cannot cover the full batch");
    }
  }
  const schedule = state.buySchedule(now);
  if (schedule.running) reasons.push("An auto-buy batch is still marked running; review Robinhood");
  if (schedule.nextAt) reasons.push(`Saved interval: earliest eligible check ${schedule.nextAt}`);
  const preview = orderPlan && randomBuyPreview(orderPlan.count, orderPlan.dollars, ledger, now);
  if (preview?.error) reasons.push(preview.error);
  snapshot.checkMessage = reasons.length ? `Auto-buy waiting: ${reasons.join("; ")}. No orders requested.`
    : `No current funds, budget or open-order blocker detected.${start.rules.dynamicSizing ? ` Current eligible batch: ${orderPlan.count} stocks at $${orderPlan.dollars.toFixed(2)} each.` : ""} The scheduler still verifies quotes and all order safeguards; no orders requested.`;
  guard();
  state.rememberSnapshot(snapshot, plan.net, now, start);
  return { snapshot: state.snapshot() };
}

export function openAutomaticTrading(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS automatic_settings(id INTEGER PRIMARY KEY CHECK(id=1),
    buy_enabled INTEGER NOT NULL, harvest_enabled INTEGER NOT NULL, account TEXT, revision INTEGER NOT NULL,
    rules TEXT NOT NULL, buy_paused INTEGER NOT NULL, harvest_paused INTEGER NOT NULL, message TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS automatic_jobs(id TEXT PRIMARY KEY, kind TEXT NOT NULL, account TEXT NOT NULL,
      day TEXT NOT NULL, started_at TEXT NOT NULL, status TEXT NOT NULL, message TEXT);
    CREATE TABLE IF NOT EXISTS harvest_reservations(account TEXT NOT NULL,day TEXT NOT NULL,symbol TEXT NOT NULL,PRIMARY KEY(account,day,symbol));`);
  db.exec("CREATE TABLE IF NOT EXISTS automatic_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL)");
  db.exec(`CREATE TABLE IF NOT EXISTS automatic_buy_budget(
    job_id TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL, cents INTEGER NOT NULL CHECK(cents > 0))`);
  db.prepare("INSERT OR IGNORE INTO automatic_settings VALUES(1,0,0,NULL,0,?,0,0,'Not enabled.')").run(JSON.stringify(DEFAULT_AUTOMATIC_RULES));
  function markInterrupted(now) {
    const cutoff = new Date(now.getTime() - 5 * 60000).toISOString();
    transaction(() => {
      db.prepare(`UPDATE automatic_settings SET buy_paused=1,harvest_paused=1,
        message='An automatic order check was interrupted. Verify Robinhood; turn OFF then explicitly ON to acknowledge.'
        WHERE EXISTS(SELECT 1 FROM automatic_jobs WHERE status='running' AND started_at<?)`).run(cutoff);
      db.prepare("UPDATE automatic_jobs SET status='interrupted' WHERE status='running' AND started_at<?").run(cutoff);
    });
  }
  function read() {
    const row = db.prepare("SELECT * FROM automatic_settings WHERE id=1").get();
    if (!row || ![row.buy_enabled, row.harvest_enabled, row.buy_paused, row.harvest_paused].every(value => value === 0 || value === 1) ||
        !Number.isSafeInteger(row.revision) || row.revision < 0 || ((row.buy_enabled || row.harvest_enabled) && (typeof row.account !== "string" || !row.account.trim()))) throw new Error("Saved automatic trading settings are invalid; orders blocked.");
    const rules = JSON.parse(row.rules); automaticOrderPlan(rules);
    return { buyEnabled: row.buy_enabled === 1, harvestEnabled: row.harvest_enabled === 1, account: row.account,
      revision: row.revision, rules, buyPaused: row.buy_paused === 1, harvestPaused: row.harvest_paused === 1, message: row.message };
  }
  const transaction = action => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = action(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  function buyBudget(day, account) {
    const used = db.prepare("SELECT COALESCE(SUM(cents), 0) AS cents FROM automatic_buy_budget WHERE day=? AND account=?").get(day, account).cents;
    const unknown = db.prepare(`SELECT COUNT(*) AS count FROM automatic_jobs j
      LEFT JOIN automatic_buy_budget b ON b.job_id=j.id
      WHERE j.kind='buy' AND j.day=? AND j.account=? AND b.job_id IS NULL`).get(day, account).count;
    return { usedCents: used, unknownBatches: unknown };
  }
  function legacyBudget(day, account) {
    const jobs = db.prepare(`SELECT j.id,j.status,j.message FROM automatic_jobs j
      LEFT JOIN automatic_buy_budget b ON b.job_id=j.id
      WHERE j.kind='buy' AND j.day=? AND j.account=? AND b.job_id IS NULL`).all(day, account);
    const candidates = jobs.map(job => ({ id: job.id, amount: legacyBuyAmount(job) }));
    return { candidates, unsupported: candidates.filter(job => !job.amount).length };
  }
  markInterrupted(new Date());
  return {
    read, markInterrupted, buyBudget,
    budgetRecovery(day, account) {
      const legacy = legacyBudget(day, account);
      return { eligibleBatches: legacy.candidates.length - legacy.unsupported, unsupportedBatches: legacy.unsupported,
        cents: legacy.candidates.reduce((total, job) => total + (job.amount?.cents ?? 0), 0) };
    },
    reconcileBuyBudget(snapshot, ledger, now, confirmed) {
      if (confirmed !== true) throw new Error("Confirm recording earlier submitted batch requests against the daily cap.");
      return transaction(() => {
        const current = read(), day = dayKey(now);
        if (current.revision !== snapshot.revision || current.account !== snapshot.account || !current.account) {
          throw new Error("Automatic settings/account changed; no earlier batches were recorded.");
        }
        const legacy = legacyBudget(day, current.account);
        if (!legacy.candidates.length) throw new Error("No earlier unrecorded batches remain today.");
        if (legacy.unsupported) throw new Error("Some earlier batches have incomplete or unclear sizing/outcomes; cannot reconcile automatically. Review Robinhood.");
        const cents = legacy.candidates.reduce((total, job) => total + job.amount.cents, 0);
        const count = legacy.candidates.reduce((total, job) => total + job.amount.count, 0);
        if (ledger.day !== day || !Number.isFinite(ledger.spent) || !Number.isSafeInteger(Math.round(ledger.spent * 100)) ||
            Math.abs(ledger.spent * 100 - Math.round(ledger.spent * 100)) > 1e-8 ||
            Math.round(ledger.spent * 100) < cents || !(ledger.bought instanceof Set) || ledger.bought.size < count) {
          throw new Error("Today's shared buy ledger cannot verify all earlier submitted requests; no budget amounts were changed.");
        }
        for (const job of legacy.candidates) db.prepare("INSERT INTO automatic_buy_budget VALUES(?,?,?,?)")
          .run(job.id, current.account, day, job.amount.cents);
        db.prepare("UPDATE automatic_settings SET revision=revision+1,message=? WHERE id=1")
          .run(`Recorded $${(cents / 100).toFixed(2)} of earlier submitted auto-buy requests against today's cap. Fills are not verified. ON bots may resume at the next eligible check.`);
        return { recordedBatches: legacy.candidates.length, recordedCents: cents };
      });
    },
    snapshot() { const row = db.prepare("SELECT data FROM automatic_snapshot WHERE id=1").get(); return row ? JSON.parse(row.data) : null; },
    rememberSnapshot(snapshot, net, now, expected) {
      transaction(() => {
        const current = read();
        if (expected && (current.revision !== expected.revision || current.account !== expected.account)) {
          throw new Error("Automatic settings/account changed; status was not updated.");
        }
        db.prepare("INSERT INTO automatic_snapshot VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
          .run(JSON.stringify({ cash: snapshot.cash, buyingPower: snapshot.buyingPower, netGain: net,
            excludedHoldings: snapshot.excludedHoldings, at: now.toISOString(),
            ...(snapshot.checkMessage ? { checkMessage: snapshot.checkMessage } : {}) }));
      });
    },
    buySchedule(now) {
      const last = db.prepare("SELECT started_at FROM automatic_jobs WHERE kind='buy' ORDER BY started_at DESC LIMIT 1").get();
      const next = last ? Date.parse(last.started_at) + read().rules.intervalMinutes * 60000 : null;
      if (last && !Number.isFinite(next)) throw new Error("Saved auto-buy interval timestamp is invalid.");
      return { running: Boolean(db.prepare("SELECT 1 FROM automatic_jobs WHERE kind='buy' AND status='running'").get()),
        nextAt: next !== null && next > now.getTime() ? new Date(next).toISOString() : null };
    },
    bindManualBuyAccount(snapshot, account) {
      return transaction(() => {
        const current = read();
        if (current.revision !== snapshot.revision || current.buyPaused ||
            typeof account !== "string" || !account.trim() ||
            (current.buyEnabled && current.account !== account) ||
            db.prepare("SELECT 1 FROM automatic_jobs WHERE kind='buy' AND status='running'").get()) {
          throw new Error("Buying settings, account or order state changed; no one-off buy started.");
        }
        if (current.account !== account) {
          db.prepare("UPDATE automatic_settings SET account=?,revision=revision+1 WHERE id=1").run(account);
        }
        return read();
      });
    },
    update(input, account, confirmed) {
      return transaction(() => {
        const current = read();
        const ruleChange = ["rules", "buy-rules", "harvest-rules"].includes(input?.kind);
        if (!["buy", "harvest", "rules", "buy-rules", "harvest-rules"].includes(input?.kind)) throw new Error("Choose auto-buy, gain harvesting or rules.");
        if (!ruleChange && typeof input.enabled !== "boolean") throw new Error("Choose ON or OFF.");
        const rules = input.kind === "buy-rules" ? {
          ...current.rules, batchDollars: input.rules?.batchDollars, perStockDollars: input.rules?.perStockDollars,
          intervalMinutes: input.rules?.intervalMinutes, lossDollars: input.rules?.lossDollars,
          dailyBuyCapDollars: input.rules?.dailyBuyCapDollars === undefined ? current.rules.dailyBuyCapDollars : input.rules.dailyBuyCapDollars,
          dynamicSizing: input.rules?.dynamicSizing === undefined ? current.rules.dynamicSizing : input.rules.dynamicSizing,
        } : input.kind === "harvest-rules" ? { ...current.rules, gainDollars: input.rules?.gainDollars }
          : input.kind === "rules" ? input.rules : current.rules;
        if (input.kind === "buy-rules") delete rules.fractionPct;
        automaticOrderPlan(rules);
        if (rules.dynamicSizing === true && current.rules.dynamicSizing !== true && confirmed !== true) {
          throw new Error("Confirm smaller automatic real-money purchases and their daily request cap.");
        }
        if ((input.enabled === true || (ruleChange && (current.buyEnabled || current.harvestEnabled))) && confirmed !== true) throw new Error("Confirm these autonomous REAL-MONEY settings.");
        if (input.enabled === true && (typeof account !== "string" || !account.trim() ||
            ((current.buyEnabled || current.harvestEnabled) && account !== current.account))) throw new Error("Verify the eligible account; turn both bots OFF before changing accounts.");
        const buy = input.kind === "buy" ? input.enabled : current.buyEnabled;
        const harvest = input.kind === "harvest" ? input.enabled : current.harvestEnabled;
        const bound = input.enabled === true ? account : current.account;
        db.prepare(`UPDATE automatic_settings SET buy_enabled=?,harvest_enabled=?,account=?,revision=revision+1,rules=?,
          buy_paused=?,harvest_paused=?,message=? WHERE id=1`).run(buy ? 1 : 0, harvest ? 1 : 0, bound, JSON.stringify(rules),
          input.kind === "buy" ? 0 : current.buyPaused ? 1 : 0, input.kind === "harvest" ? 0 : current.harvestPaused ? 1 : 0,
          "Settings saved. ON runs without per-order prompts; OFF stays OFF. Existing orders are unaffected.");
        return read();
      });
    },
    claim(kind, snapshot, now, buyCount, buyDollars, manualBuy = false) {
      return transaction(() => {
        const current = read();
        if (manualBuy && (kind !== "buy" || typeof current.account !== "string" || !current.account.trim())) {
          throw new Error("A verified account is required for a one-off buy.");
        }
        if (current.revision !== snapshot.revision || (!manualBuy && !current[`${kind === "buy" ? "buy" : "harvest"}Enabled`]) ||
            current[`${kind === "buy" ? "buy" : "harvest"}Paused`]) return null;
        const last = db.prepare("SELECT started_at FROM automatic_jobs WHERE kind=? ORDER BY started_at DESC LIMIT 1").get(kind);
        if (db.prepare("SELECT 1 FROM automatic_jobs WHERE kind=? AND status='running'").get(kind)) return null;
        if (last && now.getTime() - Date.parse(last.started_at) < current.rules.intervalMinutes * 60000) {
          db.prepare("UPDATE automatic_settings SET message=? WHERE id=1").run(`${kind === "buy" ? "Auto-buy" : "Gain selling"} ON: waiting for the saved ${current.rules.intervalMinutes}-minute interval. Earliest eligible check: ${new Date(Date.parse(last.started_at) + current.rules.intervalMinutes * 60000).toISOString()}. Other checks still apply.`);
          return null;
        }
        const day = dayKey(now);
        const plan = automaticOrderPlan(current.rules);
        if (buyCount !== undefined && (kind !== "buy" || (current.rules.allowPartialBatch !== true && current.rules.dynamicSizing !== true) ||
            !Number.isInteger(buyCount) || buyCount < 1 || buyCount > plan.count)) {
          throw new Error("Invalid partial buy reservation.");
        }
        if (buyDollars !== undefined && (kind !== "buy" || current.rules.dynamicSizing !== true || buyCount === undefined ||
            !Number.isFinite(buyDollars) || buyDollars < 0.01 || buyDollars > plan.dollars ||
            Math.abs(buyDollars * 100 - Math.round(buyDollars * 100)) > 1e-8)) {
          throw new Error("Invalid dynamically sized buy reservation.");
        }
        const totalCents = buyCount === undefined ? Math.round(plan.total * 100) : buyCount * Math.round((buyDollars ?? plan.dollars) * 100);
        if (kind === "buy" && current.rules.dailyBuyCapDollars > 0) {
          const budget = buyBudget(day, current.account), cap = Math.round(current.rules.dailyBuyCapDollars * 100);
          if (budget.unknownBatches > 0 || budget.usedCents + totalCents > cap) {
            db.prepare("UPDATE automatic_settings SET message=? WHERE id=1").run(budget.unknownBatches > 0
              ? "Auto-buy ON: older batches today have unknown reserved dollar amounts. Review Robinhood and use Reconcile earlier batches if available. Otherwise the cap blocks new buys until the next day or its explicit removal."
              : `Auto-buy ON: daily cap $${(cap / 100).toFixed(2)}, reserved $${(budget.usedCents / 100).toFixed(2)}. Remaining budget cannot cover the full $${(totalCents / 100).toFixed(2)} batch. Waiting for the next trading day or confirmed rule changes.`);
            return null;
          }
        }
        const id = randomUUID();
        db.prepare("INSERT INTO automatic_jobs VALUES(?,?,?,?,?,'running',NULL)").run(id, kind, current.account, day, now.toISOString());
        if (kind === "buy") db.prepare("INSERT INTO automatic_buy_budget VALUES(?,?,?,?)").run(id, current.account, day, totalCents);
        return id;
      });
    },
    reserveHarvest(account, day, symbol) {
      return db.prepare("INSERT OR IGNORE INTO harvest_reservations VALUES(?,?,?)").run(account, day, symbol).changes === 1;
    },
    finish(id, message) { db.prepare("UPDATE automatic_jobs SET status='submitted',message=? WHERE id=? AND status='running'").run(message, id); },
    fail(id, kind, message) {
      transaction(() => {
        db.prepare("UPDATE automatic_jobs SET status='failed',message=? WHERE id=?").run(String(message).slice(0, 500), id);
        db.prepare(`UPDATE automatic_settings SET ${kind === "buy" ? "buy" : "harvest"}_paused=1,message=? WHERE id=1`)
          .run(`An order outcome may be unclear; no automatic retry. Check Robinhood, turn OFF then ON: ${String(message).slice(0, 300)}`);
      });
    },
    lossPause(message) { db.prepare("UPDATE automatic_settings SET buy_paused=1,harvest_paused=1,message=? WHERE id=1").run(message); },
    message(text) { db.prepare("UPDATE automatic_settings SET message=? WHERE id=1").run(String(text).slice(0, 1000)); },
    journal() { return db.prepare("SELECT kind,day,started_at,status,message FROM automatic_jobs ORDER BY started_at DESC LIMIT 20").all(); },
    close() { db.close(); },
  };
}

export function createAutomaticRunner({ state, getClient, readBuys, buy, sell, isLocked, killRevision,
  withLock, clock = () => new Date(), log = console.error, allowHarvest = true }) {
  let busy = false;
  return async () => {
    state.markInterrupted(clock());
    const client = getClient(), start = state.read(), startedAt = clock().getTime();
    if (!allowHarvest && start.harvestEnabled) { state.message("Auto Gain Sell is disabled in this version. No automatic check was started."); return; }
    if (busy || !client || !regularHoursOpen(clock()) || (!start.buyEnabled && !start.harvestEnabled)) return;
    busy = true;
    try {
      await withLock(async () => {
        const epoch = killRevision();
        if (isLocked()) { state.message("ON, paused by the global Kill Switch. No new real orders."); return; }
        if (state.read().revision !== start.revision || getClient() !== client ||
            !regularHoursOpen(clock()) || clock().getTime() - startedAt >= 5 * 60000) return;
        const guard = kind => {
          const current = state.read();
          if (current.revision !== start.revision || current.account !== start.account ||
              !current[`${kind}Enabled`] || current[`${kind}Paused`] || isLocked() || killRevision() !== epoch ||
              getClient() !== client || !regularHoursOpen(clock()) || clock().getTime() - startedAt >= 5 * 60000) throw new Error("Automatic bot was stopped, changed, paused, disconnected, timed out or locked.");
        };
        const call = boundedAutomaticCall((name, args) => client.callTool({ name, arguments: args }));
        let snapshot = await automaticSnapshot(call, start.account, clock());
        const plan = gainTrimPlan(snapshot.holdings, start.rules);
        state.rememberSnapshot(snapshot, plan.net, clock());
        if (plan.lossPause) { state.lossPause(`Eligible net unrealized loss reached -$${start.rules.lossDollars.toFixed(2)}. Both latches remain ON but entries/harvesting are PAUSED; no forced loss sale. Review holdings and turn OFF then ON explicitly.`); return; }
        if (start.harvestEnabled && !start.harvestPaused && plan.sales.length && !snapshot.orders.some(order => order.side === "sell")) {
          guard("harvest");
          const id = state.claim("harvest", start, clock());
          if (id) {
            let sent = 0;
            try {
              for (const sale of plan.sales) {
                guard("harvest");
                const fresh = await automaticSnapshot(call, start.account, clock());
                const revised = gainTrimPlan(fresh.holdings, start.rules, { triggered: true });
                const current = revised.sales.find(item => item.symbol === sale.symbol);
                if (revised.lossPause || !current || fresh.orders.some(order => order.symbol === sale.symbol)) throw new Error("Harvest evidence changed or an order exists; verify brokerage before retry.");
                if (!state.reserveHarvest(start.account, dayKey(clock()), sale.symbol)) continue;
                guard("harvest");
                await sell(start.account, current.symbol, current.quantity, () => guard("harvest"));
                sent++;
              }
              state.finish(id, `${sent} fractional gain-trim requests submitted; these are not confirmed fills. Wait for broker cash/buying power before reinvesting.`);
              state.message(`${sent} gain-trim requests submitted. Realized profit is smaller than the proceeds; awaiting brokerage fills.`);
              return;
            } catch (error) { state.fail(id, "harvest", error.message); throw error; }
          }
        }
        if (!start.buyEnabled || start.buyPaused) return;
        guard("buy");
        snapshot = await automaticSnapshot(call, start.account, clock());
        if (snapshot.orders.length) { state.message("Auto-buy ON: waiting for all open equity orders to resolve before a new batch. No assumed sale proceeds."); return; }
        const ledger = await readBuys();
        const budget = state.buyBudget(dayKey(clock()), start.account);
        const orderPlan = dynamicAutomaticOrderPlan(start.rules, snapshot, budget, ledger, clock());
        if (!orderPlan) {
          state.message(budget.unknownBatches
            ? "Auto-buy ON: earlier batch amounts are unknown; reconcile them before buying."
            : "Auto-buy ON: no verified cash, buying power, daily request budget or eligible tickers remain for a smaller batch.");
          return;
        }
        if (!(snapshot.buyingPower > orderPlan.total) || snapshot.cash < orderPlan.total) {
          state.message(`Auto-buy ON: waiting for buying power > $${orderPlan.total.toFixed(2)} and cash >= that batch. No borrowing.`); return;
        }
        const preview = randomBuyPreview(orderPlan.count, orderPlan.dollars, ledger, clock());
        if (preview.error) { state.message(`Auto-buy ON, waiting: ${preview.error}`); return; }
        const id = start.rules.dynamicSizing
          ? state.claim("buy", start, clock(), orderPlan.count, orderPlan.dollars)
          : state.claim("buy", start, clock());
        if (!id) return;
        try {
          for (const symbol of preview.symbols) {
            guard("buy");
            const quote = liveEquityQuote(unpack(await call("get_equity_quotes", { symbols: [symbol] })), symbol, clock());
            guard("buy");
            await buy(symbol, orderPlan.dollars, () => guard("buy"), start.account, quote.ask);
          }
          state.finish(id, `${orderPlan.count} random cash-equity buy requests, $${orderPlan.dollars.toFixed(2)} each. Broker fills/approval may be pending.`);
          state.message(`Submitted a $${orderPlan.total.toFixed(2)} batch of ${orderPlan.count} random stocks. Next batch after ${start.rules.intervalMinutes} minutes; shared caps still apply.`);
        } catch (error) { state.fail(id, "buy", error.message); throw error; }
      });
    } catch (error) {
      if (error instanceof AutomationBusyError) { state.message(error.message); return; }
      state.message(`Automatic check failed: ${error.message}. Check Robinhood before resolving any unclear order outcome.`);
      log(`Automatic trading: ${error.message}`);
    }
    finally { busy = false; }
  };
}
