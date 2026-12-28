import { DatabaseSync } from "node:sqlite";
import { randomInt, randomUUID } from "node:crypto";
import { researchStocks, RESEARCH_SECTORS, RESEARCH_SEARCH_FOCI, ResearchCandidateError } from "./assistant.js";
import { openAutomaticTrading, automaticOrderPlan, AutomationBusyError, AutomationUnverifiedLockError } from "./automatic-trading.js";
import { collectBrokerPages } from "./portfolio.js";
import { unpack } from "./signals.js";
import { regularHoursOpen, autoSellDay } from "./autosell.js";
import { liveEquityQuote } from "./live-scenarios.js";
import { dayKey, DAILY_BUY_CAP } from "./trade.js";
import { aiProviderInfo } from "./ai-provider.js";

const RESEARCH_TTL = 24 * 60 * 60000;
const INTERRUPTED_RETRY_DELAY = 5 * 60000;
const INTERRUPTED_RESEARCH = "Research was interrupted or is still running; check before manually retrying.";
const RECENT_RESEARCH_TTL = 30 * RESEARCH_TTL;
const MAX_EXCLUDED_SYMBOLS = 1000;
export const DEFAULT_RESEARCH_BUY_RULES = Object.freeze({
  batchDollars: 5, perStockDollars: 5, intervalMinutes: 60, dailyBuyCapDollars: 20,
  gainDollars: 5, lossDollars: 5, years: 3, minimumReturnPct: 10, count: 6,
  risk: "low", sectors: [...RESEARCH_SECTORS], researchEveryInterval: false, researchMaxAttempts: 1,
});

export function validateResearchBuyRules(rules) {
  const plan = automaticOrderPlan(rules);
  if (plan.count > rules.count || !(rules.dailyBuyCapDollars >= plan.total) ||
      !Number.isInteger(rules.years) || rules.years < 1 || rules.years > 5 ||
      !Number.isFinite(rules.minimumReturnPct) || rules.minimumReturnPct < 0 || rules.minimumReturnPct > 1000 ||
      !Number.isInteger(rules.count) || rules.count < 1 || rules.count > 10 ||
      (rules.researchEveryInterval !== undefined && typeof rules.researchEveryInterval !== "boolean") ||
      (rules.allowPartialBatch !== undefined && typeof rules.allowPartialBatch !== "boolean") ||
      (rules.retryInterruptedResearch !== undefined && typeof rules.retryInterruptedResearch !== "boolean") ||
      (rules.researchMaxAttempts !== undefined && ![1, 5].includes(rules.researchMaxAttempts)) ||
      !["low", "high"].includes(rules.risk) || !Array.isArray(rules.sectors) || !rules.sectors.length ||
      new Set(rules.sectors).size !== rules.sectors.length || rules.sectors.some(sector => !RESEARCH_SECTORS.includes(sector))) {
    throw new Error("Use 1-10 stocks per cycle, no more than the research count, $0.01-$20 per stock, a batch up to $100, a daily cap covering the batch, 1-5 years and valid research rules.");
  }
}

function profileKey(rules) {
  const provider = aiProviderInfo("openai");
  return JSON.stringify([provider.id, provider.model, rules.years, rules.minimumReturnPct, rules.count, rules.risk, [...rules.sectors].sort()]);
}

export function historicalPriceReturn(bars, years, now) {
  if (!Array.isArray(bars)) throw new Error("Missing historical bars.");
  const today = autoSellDay(now), target = new Date(`${today}T00:00:00Z`);
  target.setUTCFullYear(target.getUTCFullYear() - years);
  const complete = bars.filter(bar => !bar.interpolated && typeof bar.begins_at === "string" &&
    bar.begins_at.slice(0, 10) < today).sort((a, b) => Date.parse(a.begins_at) - Date.parse(b.begins_at));
  if (complete.length < 200 * years || complete.some((bar, i) =>
    !Number.isFinite(Date.parse(bar.begins_at)) || !Number.isFinite(Number(bar.close_price)) || Number(bar.close_price) <= 0 ||
    (i > 0 && (Date.parse(bar.begins_at) <= Date.parse(complete[i - 1].begins_at) ||
      Date.parse(bar.begins_at) - Date.parse(complete[i - 1].begins_at) > 14 * 86400000)))) {
    throw new Error("Historical daily prices are incomplete or invalid.");
  }
  const first = complete.filter(bar => Date.parse(bar.begins_at) <= target.getTime()).at(-1), last = complete.at(-1);
  if (!first || target.getTime() - Date.parse(first.begins_at) > 10 * 86400000 ||
      now.getTime() - Date.parse(last.begins_at) > 7 * 86400000) throw new Error("Insufficient full-lookback or recent price history.");
  return { returnPct: (Number(last.close_price) / Number(first.close_price) - 1) * 100,
    from: first.begins_at, to: last.begins_at, firstClose: Number(first.close_price), lastClose: Number(last.close_price) };
}

export function openResearchedBuy(path) {
  const trading = openAutomaticTrading(path), db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS researched_buy_pool(id INTEGER PRIMARY KEY CHECK(id=1),
    profile TEXT NOT NULL, attempted_at TEXT NOT NULL, data TEXT, error TEXT);
    CREATE TABLE IF NOT EXISTS researched_buy_seen(symbol TEXT PRIMARY KEY, seen_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS researched_buy_focus(id INTEGER PRIMARY KEY CHECK(id=1), next_focus INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS researched_buy_interrupted_retry(id INTEGER PRIMARY KEY CHECK(id=1), retried_at TEXT NOT NULL);`);
  if (trading.read().rules.years === undefined) {
    if (trading.read().buyEnabled || trading.read().harvestEnabled) throw new Error("Unexpected enabled research bot without research rules.");
    trading.update({ kind: "rules", rules: DEFAULT_RESEARCH_BUY_RULES }, undefined, false);
  }
  validateResearchBuyRules(trading.read().rules);
  const previous = db.prepare("SELECT attempted_at,data FROM researched_buy_pool WHERE id=1").get();
  if (previous?.data) {
    const pool = JSON.parse(previous.data);
    const insert = db.prepare("INSERT OR IGNORE INTO researched_buy_seen(symbol,seen_at) VALUES(?,?)");
    for (const pick of [...pool.candidates, ...pool.excluded]) insert.run(pick.symbol, previous.attempted_at);
  }
  function rememberSymbols(picks, now) {
    const seen = db.prepare("INSERT INTO researched_buy_seen VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET seen_at=excluded.seen_at");
    for (const pick of picks) seen.run(pick.symbol, now.toISOString());
  }
  return {
    ...trading,
    update(input, account, confirmed) {
      if (input?.kind === "rules") {
        validateResearchBuyRules(input.rules);
        if (input.rules.researchEveryInterval && !trading.read().rules.researchEveryInterval && confirmed !== true) {
          throw new Error("Confirm paid research at every buy interval.");
        }
        if ((input.rules.researchMaxAttempts ?? 1) > (trading.read().rules.researchMaxAttempts ?? 1) && confirmed !== true) {
          throw new Error("Confirm up to five paid research attempts.");
        }
        if (input.rules.allowPartialBatch === true && trading.read().rules.allowPartialBatch !== true && confirmed !== true) {
          throw new Error("Confirm that smaller real-money buy batches can run.");
        }
        if (input.rules.retryInterruptedResearch === true && trading.read().rules.retryInterruptedResearch !== true && confirmed !== true) {
          throw new Error("Confirm the additional paid retry after interrupted research.");
        }
      }
      else if (input?.kind !== "buy") throw new Error("Choose researched buying or its complete rules.");
      return trading.update(input, account, confirmed);
    },
    researchStatus(now = new Date()) {
      const row = db.prepare("SELECT profile,attempted_at,data,error FROM researched_buy_pool WHERE id=1").get();
      const matching = row?.profile === profileKey(trading.read().rules);
      const attempted = row ? Date.parse(row.attempted_at) : null;
      if (row && !Number.isFinite(attempted)) throw new Error("Invalid saved research timestamp.");
      const interval = row?.error ? RESEARCH_TTL :
        trading.read().rules.researchEveryInterval ? trading.read().rules.intervalMinutes * 60000 : RESEARCH_TTL;
      const fresh = matching && now.getTime() >= attempted && now.getTime() - attempted < interval;
      const interrupted = matching && row?.error === INTERRUPTED_RESEARCH;
      let next = matching && attempted !== null ? attempted + interval : null;
      if (interrupted && trading.read().rules.retryInterruptedResearch === true) {
        const retry = db.prepare("SELECT retried_at FROM researched_buy_interrupted_retry WHERE id=1").get();
        const lastRetry = retry ? Date.parse(retry.retried_at) : null;
        if (retry && !Number.isFinite(lastRetry)) throw new Error("Invalid interrupted-research retry timestamp.");
        next = Math.min(next, Math.max(attempted + INTERRUPTED_RETRY_DELAY, lastRetry === null ? 0 : lastRetry + RESEARCH_TTL));
      }
      return { pool: matching && row.data ? JSON.parse(row.data) : null, usable: Boolean(fresh && row.data && !row.error),
        error: matching ? row.error : null, interrupted: Boolean(interrupted),
        attemptedAt: matching ? row.attempted_at : null,
        nextResearchAt: next === null ? null : new Date(next).toISOString() };
    },
    claimInterruptedRetry(start, now) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = trading.read(), row = db.prepare("SELECT profile,attempted_at,error FROM researched_buy_pool WHERE id=1").get();
        const attempted = row ? Date.parse(row.attempted_at) : NaN;
        const retry = db.prepare("SELECT retried_at FROM researched_buy_interrupted_retry WHERE id=1").get();
        const lastRetry = retry ? Date.parse(retry.retried_at) : null;
        if ((row && !Number.isFinite(attempted)) || (retry && !Number.isFinite(lastRetry))) {
          throw new Error("Invalid interrupted-research retry timestamp.");
        }
        const early = row?.error === INTERRUPTED_RESEARCH && row.profile === profileKey(current.rules) &&
          now.getTime() >= attempted + INTERRUPTED_RETRY_DELAY && now.getTime() < attempted + RESEARCH_TTL;
        if (!early || !current.rules.retryInterruptedResearch || current.revision !== start.revision ||
            (lastRetry !== null && now.getTime() < lastRetry + RESEARCH_TTL)) {
          db.exec("COMMIT");
          return false;
        }
        db.prepare(`INSERT INTO researched_buy_interrupted_retry VALUES(1,?)
          ON CONFLICT(id) DO UPDATE SET retried_at=excluded.retried_at`).run(now.toISOString());
        db.exec("COMMIT");
        return true;
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    recentResearchSymbols(now) {
      return db.prepare("SELECT symbol FROM researched_buy_seen WHERE seen_at >= ? ORDER BY symbol")
        .all(new Date(now.getTime() - RECENT_RESEARCH_TTL).toISOString()).map(row => row.symbol);
    },
    nextResearchFocus(start) {
      if (trading.read().revision !== start.revision) throw new Error("Research settings changed; no new search was started.");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR IGNORE INTO researched_buy_focus VALUES(1,?)").run(randomInt(RESEARCH_SEARCH_FOCI.length));
        const { next_focus: index } = db.prepare("SELECT next_focus FROM researched_buy_focus WHERE id=1").get();
        if (!Number.isInteger(index) || index < 0 || index >= RESEARCH_SEARCH_FOCI.length) {
          throw new Error("Invalid saved research focus; no new search was started.");
        }
        db.prepare("UPDATE researched_buy_focus SET next_focus=? WHERE id=1").run((index + 1) % RESEARCH_SEARCH_FOCI.length);
        db.exec("COMMIT");
        return RESEARCH_SEARCH_FOCI[index];
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    rememberShortfall(start, picks, now) {
      if (trading.read().revision !== start.revision) throw new Error("Research settings changed; results were not saved.");
      db.exec("BEGIN IMMEDIATE");
      try {
        rememberSymbols(picks, now);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    saveResearch(start, data, error, now) {
      if (trading.read().revision !== start.revision) throw new Error("Research settings changed; results were not saved.");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(`INSERT INTO researched_buy_pool VALUES(1,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET profile=excluded.profile,attempted_at=excluded.attempted_at,
          data=excluded.data,error=excluded.error`).run(profileKey(start.rules), now.toISOString(), data ? JSON.stringify(data) : null, error);
        if (data) rememberSymbols([...data.candidates, ...data.excluded], now);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    close() { db.close(); trading.close(); },
  };
}

function abortable(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function boundedCall(client, guard, signal) {
  return async (name, args) => {
    guard();
    let timer;
    try {
      const result = await abortable(Promise.race([client.callTool({ name, arguments: args }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Research buy ${name} timed out.`)), 30000); })]), signal);
      guard();
      return result;
    } finally { clearTimeout(timer); }
  };
}

export function createResearchRefresh({ state, getClient, withLock,
  research = (input, options) => researchStocks(input, { ...options, provider: "openai" }), clock = () => new Date(),
  isLocked = () => false, killRevision = () => 0 }) {
  let active = null;
  const refresh = async (manual = false) => {
    if (active) throw new AutomationBusyError("Research is already running; no additional cloud request started.");
    const run = { id: randomUUID(), controller: new AbortController() };
    active = run;
    try {
      return await withLock(async () => {
        run.controller.signal.throwIfAborted();
        const status = state.researchStatus(clock());
        if (!manual && status.nextResearchAt && Date.parse(status.nextResearchAt) > clock().getTime()) return;
        const start = state.read(), client = getClient(), started = clock().getTime(), epoch = killRevision();
        if (!client) throw new Error("Connect Robinhood to verify historical prices before researching.");
        const guard = () => {
          run.controller.signal.throwIfAborted();
          if (getClient() !== client || state.read().revision !== start.revision ||
              clock().getTime() - started >= 5 * 60000 ||
              (!manual && (!state.read().buyEnabled || state.read().buyPaused || isLocked() ||
                killRevision() !== epoch || !regularHoursOpen(clock())))) {
            throw new Error("Research settings/connection changed or the request expired.");
          }
        };
        const call = boundedCall(client, guard, run.controller.signal);
        guard();
        try {
          const excludeSymbols = state.recentResearchSymbols(clock());
          if (excludeSymbols.length > MAX_EXCLUDED_SYMBOLS) {
            throw new Error("Too many stocks researched in the last 30 days; wait for older research to expire.");
          }
          const earlyRetry = !manual && status.interrupted &&
            clock().getTime() < Date.parse(status.attemptedAt) + RESEARCH_TTL;
          let recovered = false;
          if (earlyRetry) {
            recovered = state.claimInterruptedRetry(start, clock());
            if (!recovered) return;
          }
          state.saveResearch(start, null, INTERRUPTED_RESEARCH, clock());
          const maxAttempts = recovered ? 1 : (start.rules.researchMaxAttempts ?? 1);
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            try {
              guard();
              state.message(`Research attempt ${attempt + 1}/${maxAttempts} is running; OpenAI charges may apply.`);
              const result = await abortable(research({ count: start.rules.count, horizon: "long", risk: start.rules.risk,
                years: start.rules.years, sectors: start.rules.sectors, excludeSymbols,
                searchFocus: state.nextResearchFocus(start) }, { now: clock(), signal: run.controller.signal }), run.controller.signal);
              guard();
              const picks = result.research.picks, date = new Date(`${autoSellDay(clock())}T00:00:00Z`);
              if (picks.some(pick => excludeSymbols.includes(pick.symbol))) {
                throw new ResearchCandidateError("Research repeated a stock that was excluded; no list or buy was accepted.");
              }
              date.setUTCFullYear(date.getUTCFullYear() - start.rules.years);
              date.setUTCDate(date.getUTCDate() - 14);
              const history = unpack(await call("get_equity_historicals", { symbols: picks.map(pick => pick.symbol),
                interval: "day", bounds: "regular", adjustment_type: "split", start_time: date.toISOString().slice(0, 10),
                end_time: autoSellDay(clock()) }));
              if (!Array.isArray(history.results)) throw new Error("Broker history is missing; no researched buys allowed.");
              const candidates = [], excluded = [];
              for (const pick of picks) {
                const matches = history.results.filter(entry => entry?.symbol === pick.symbol);
                let performance;
                try {
                  if (matches.length !== 1) throw new Error("Missing or duplicated broker history.");
                  performance = historicalPriceReturn(matches[0].bars, start.rules.years, clock());
                } catch (error) { excluded.push({ ...pick, exclusion: error.message }); continue; }
                if (performance.returnPct + 1e-8 < start.rules.minimumReturnPct) {
                  excluded.push({ ...pick, performance, exclusion: `Price return is below ${start.rules.minimumReturnPct}%.` }); continue;
                }
                candidates.push({ ...pick, performance });
              }
              guard();
              if (maxAttempts > 1 && candidates.length < automaticOrderPlan(start.rules).count &&
                  !(start.rules.allowPartialBatch === true && candidates.length > 0)) {
                if (!candidates.length && !excluded.some(pick => pick.performance)) {
                  throw new Error("Broker price history was unavailable for all researched stocks; no further paid attempts.");
                }
                state.rememberShortfall(start, picks, clock());
                for (const pick of picks) if (!excludeSymbols.includes(pick.symbol)) excludeSymbols.push(pick.symbol);
                if (excludeSymbols.length > MAX_EXCLUDED_SYMBOLS) throw new Error("Too many excluded stocks for another research attempt.");
                throw new ResearchCandidateError(`Only ${candidates.length} stocks passed the saved return filter; not enough for this batch.`);
              }
              const pool = { candidates, excluded, researchedAt: clock().toISOString(), years: start.rules.years };
              state.saveResearch(start, pool, null, clock());
              state.message(`${candidates.length} researched ideas passed the broker price-return filter; ${excluded.length} excluded. This is not a forecast or guaranteed profit.`);
              return pool;
            } catch (error) {
              guard();
              if (!(error instanceof ResearchCandidateError) || attempt + 1 >= maxAttempts) throw error;
              state.message(`Research attempt ${attempt + 1}/${maxAttempts} found no usable batch. Trying a different search; additional charges may apply.`);
            }
          }
        } catch (error) {
          if (state.read().revision === start.revision) {
            state.saveResearch(start, null, error.message, clock());
            state.message(`Research failed: ${error.message}. No buys; scheduled research waits 24 hours or an explicitly confirmed manual refresh.`);
          }
          throw error;
        }
      });
    } finally { active = null; }
  };
  refresh.isRunning = () => Boolean(active);
  refresh.runStatus = () => active ? { id: active.id, stopping: active.controller.signal.aborted } : null;
  refresh.stop = id => {
    if (!active || active.id !== id) throw new Error("That research run is no longer active. Refresh the status.");
    active.controller.abort(new Error("Research stopped by user."));
  };
  return refresh;
}

export function createResearchedBuyRunner({ state, getClient, refresh, withLock, readBuys, buy, isLocked,
  killRevision, clock = () => new Date(), choose = randomInt, log = console.error }) {
  let busy = false;
  let reportedResearchLock = false;
  return async (manual = null) => {
    const initial = state.read();
    if (busy) {
      if (manual) throw new Error("A researched buy check is already running.");
      return;
    }
    if (!getClient() || (!manual && !initial.buyEnabled) || initial.buyPaused || isLocked() || !regularHoursOpen(clock())) {
      reportedResearchLock = false;
      if (manual) throw new Error("Connect Robinhood, clear any pause and unlock trading during regular market hours.");
      return;
    }
    if (manual && (manual.expectedRevision !== initial.revision || typeof manual.expectedResearchAt !== "string")) {
      throw new Error("Research-buy settings changed; refresh and review before buying.");
    }
    busy = true;
    let blockedByResearchLock = false;
    try {
      state.markInterrupted(clock());
      const current = state.read();
      if ((!manual && !current.buyEnabled) || current.buyPaused || isLocked() || !getClient() || !regularHoursOpen(clock())) {
        if (manual) throw new Error("Buying is paused, disconnected or locked.");
        return;
      }
      let research = state.researchStatus(clock());
      if (manual && (!research.usable || research.pool?.researchedAt !== manual.expectedResearchAt)) {
        throw new Error("Research changed or expired; refresh and review it before buying.");
      }
      if (!research.usable) {
        if (research.nextResearchAt && Date.parse(research.nextResearchAt) > clock().getTime()) {
          state.message(`Research unavailable: ${research.error || "no verified pool"}. Next scheduled research ${research.nextResearchAt}. No buys.`); return;
        }
        await refresh(false);
        research = state.researchStatus(clock());
      }
      if (!research.usable || !research.pool.candidates.length) {
        if (manual) throw new Error("No fresh researched stocks passed the price-return filter.");
        state.message("No fresh researched stocks passed the price-return filter. No buys."); return;
      }
      const poolKey = JSON.stringify(research.pool);
      return await withLock(async () => {
        const client = getClient(), epoch = killRevision(), started = clock().getTime();
        let start = state.read();
        if (manual && start.revision !== manual.expectedRevision) throw new Error("Research-buy settings changed; review before buying.");
        const guard = () => {
          const current = state.read();
          const currentResearch = state.researchStatus(clock());
          if (!client || getClient() !== client || (!manual && !current.buyEnabled) || current.buyPaused ||
              (manual && refresh.isRunning?.()) ||
              current.revision !== start.revision || isLocked() || killRevision() !== epoch ||
              !regularHoursOpen(clock()) || clock().getTime() - started >= 5 * 60000 || !currentResearch.usable ||
              JSON.stringify(currentResearch.pool) !== poolKey) {
            throw new Error("Research buy disabled, paused, expired, locked or settings/connection changed.");
          }
        };
        const call = boundedCall(client, guard);
        guard();
        const accounts = unpack(await call("get_accounts", {}));
        const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(account => account.agentic_allowed === true) : [];
        if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) throw new Error("Cannot verify one eligible research-buy account.");
        if (manual) start = state.bindManualBuyAccount(start, eligible[0].account_number);
        else if (eligible[0].account_number !== start.account) throw new Error("Research buy account changed.");
        const portfolio = unpack(await call("get_portfolio", { account_number: start.account }));
        const orders = await collectBrokerPages(call, "get_equity_orders", { account_number: start.account, state_group: "open" }, "orders");
        const plan = automaticOrderPlan(start.rules), dollars = plan.dollars;
        const cash = portfolio.cash === null || portfolio.cash === undefined || String(portfolio.cash).trim() === "" ? NaN : Number(portfolio.cash);
        const power = portfolio.buying_power?.buying_power;
        if (!Number.isFinite(cash) || power === null || power === undefined || String(power).trim() === "" || !Number.isFinite(Number(power))) throw new Error("Research buy funds are unavailable.");
        const ledger = await readBuys(), today = ledger.day === dayKey(clock());
        const symbolsSeen = new Set();
        const candidates = research.pool.candidates.filter(pick => {
          if (symbolsSeen.has(pick.symbol) || (today && ledger.bought.has(pick.symbol))) return false;
          symbolsSeen.add(pick.symbol);
          return true;
        });
        if (!candidates.length || (candidates.length < plan.count && start.rules.allowPartialBatch !== true)) {
          const message = `Research buy waiting: ${candidates.length} of ${research.pool.candidates.length} research stocks remain unreserved today; need ${plan.count}. Tickers already bought or reserved today cannot be bought again. Wait for fresh research or use Research now (paid). No orders requested.`;
          if (manual) throw new Error(message);
          state.message(message); return;
        }
        const count = Math.min(plan.count, candidates.length), total = count * Math.round(dollars * 100) / 100;
        if (orders.length || cash < total || !(Number(power) > total)) {
          const reasons = [];
          if (orders.length) reasons.push(`${orders.length} open equity order(s)`);
          if (cash < total) reasons.push(`verified cash $${cash.toFixed(2)} is below the $${total.toFixed(2)} batch`);
          if (!(Number(power) > total)) reasons.push(`buying power $${Number(power).toFixed(2)} must exceed the $${total.toFixed(2)} batch`);
          const message = `Research buy waiting: ${reasons.join("; ")}. No borrowing.`;
          if (manual) throw new Error(message);
          state.message(message); return;
        }
        if (Math.round((today ? ledger.spent : 0) * 100) + Math.round(total * 100) > Math.round(DAILY_BUY_CAP * 100)) {
          const message = `Research buy waiting: today's shared $${DAILY_BUY_CAP.toFixed(2)} buy limit cannot cover the full $${total.toFixed(2)} batch. No orders requested.`;
          if (manual) throw new Error(message);
          state.message(message); return;
        }
        const selected = [];
        for (let i = 0; i < count; i++) {
          const index = choose(candidates.length);
          if (!Number.isInteger(index) || index < 0 || index >= candidates.length) throw new Error("Invalid random research selection.");
          selected.push(candidates.splice(index, 1)[0]);
        }
        const quoteData = unpack(await call("get_equity_quotes", { symbols: selected.map(candidate => candidate.symbol) }));
        const quotes = selected.map(candidate => liveEquityQuote(quoteData, candidate.symbol, clock()));
        guard();
        const id = state.claim("buy", start, clock(), count < plan.count ? count : undefined, undefined, Boolean(manual));
        if (!id) {
          if (manual) throw new Error(state.read().message || "A prior buy or the daily cap blocks this request.");
          return;
        }
        try {
          for (let i = 0; i < selected.length; i++) {
            guard();
            await buy(selected[i].symbol, dollars, guard, start.account, quotes[i].ask);
            guard();
          }
          const symbols = selected.map(candidate => candidate.symbol).join(", ");
          state.finish(id, `${selected.length} researched buy requests at $${dollars.toFixed(2)} each: ${symbols}. Fills/approval may be pending.`);
          const message = `Requested ${selected.length} researched stocks (${symbols}) at $${dollars.toFixed(2)} each. Not confirmed fills.`;
          state.message(message);
          return { message };
        } catch (error) { state.fail(id, "buy", error.message); throw error; }
      });
    } catch (error) {
      blockedByResearchLock = error instanceof AutomationUnverifiedLockError && error.label === "Research";
      state.message(blockedByResearchLock
        ? "Research blocked by a leftover or uncertain lock. Open Research lock recovery for the safety checks; no order was requested by this check."
        : `${error instanceof AutomationBusyError ? "Waiting" : "Research buy check failed"}: ${error.message}`);
      if (!(error instanceof AutomationBusyError) && (!blockedByResearchLock || !reportedResearchLock)) {
        log(`Researched auto buy: ${error.message}`);
      }
      if (blockedByResearchLock) reportedResearchLock = true;
      if (manual) throw error;
    } finally {
      if (!blockedByResearchLock) reportedResearchLock = false;
      busy = false;
    }
  };
}
