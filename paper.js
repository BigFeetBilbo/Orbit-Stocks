import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SYMBOLS, unpack } from "./signals.js";
import { regularHoursOpen } from "./autosell.js";
import { tradingScenario } from "./tradingScenarios.js";
import { DCA_SYMBOLS, DCA_POSITION_CAP, DCA_DRAWDOWN, paperEquity, planDca } from "./dca.js";
import { dailyBars, meanReversionSignal, trendOrderLimit, trendProtection, trendSignal } from "./scenario-signals.js";
import { EXTENDED_SCENARIOS, EXTENDED_SYMBOLS, extendedSignal, openScenarioPaper } from "./scenario-paper.js";
import { buildOrbitSequence, orbitSequenceDecisions } from "./orbit-sequence.js";

export const PAPER_SYMBOLS = SYMBOLS;
export const PAPER_START_CENTS = 1_000_000;
export const PAPER_MAX_TRADE_CENTS = 25_000;
const TREND_SYMBOL = "AAPL";
const ALL_PAPER_SYMBOLS = Object.freeze([...PAPER_SYMBOLS, ...DCA_SYMBOLS, ...EXTENDED_SYMBOLS]);

export function guardOrderSubmission(state, callTool) {
  const revision = state.read().killRevision;
  return (name, args) => {
    if (name.startsWith("place_")) {
      const current = state.read();
      if (current.scenarioLocked || current.killRevision !== revision) {
        throw new Error("Trading was stopped or changed by the kill switch; this order was not submitted.");
      }
    }
    return callTool(name, args);
  };
}

export function paperDay(now) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const value = type => parts.find(part => part.type === type).value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export function usablePaperQuotes(data, now = new Date()) {
  if (!Array.isArray(data?.results)) throw new Error("Market quotes were missing; paper run stopped.");
  const prices = {};
  for (const item of data.results) {
    const symbol = item?.symbol;
    const quote = item?.quote;
    const price = Number(quote?.bid_price);
    const time = Date.parse(quote?.venue_bid_time);
    if (!ALL_PAPER_SYMBOLS.includes(symbol) || (quote?.symbol && quote.symbol !== symbol) || quote?.state !== "active" || quote?.has_traded !== true ||
        !Number.isFinite(price) || price <= 0 || !Number.isFinite(time) ||
        now.getTime() - time > 60_000 || time > now.getTime() + 5_000) continue;
    prices[symbol] = { price, time: new Date(time).toISOString() };
  }
  if (!Object.keys(prices).length) throw new Error("No fresh active market quotes; paper run stopped.");
  return prices;
}

export function validPaperDecision(decision, prices, symbols = PAPER_SYMBOLS, minCents = 100, maxCents = PAPER_MAX_TRADE_CENTS) {
  if (!decision || !["buy", "sell", "hold"].includes(decision.action) ||
      typeof decision.reason !== "string" || !decision.reason.trim() || decision.reason.length > 1200) return false;
  if (decision.action === "hold") return true;
  return typeof decision.symbol === "string" && symbols.includes(decision.symbol) &&
    Object.hasOwn(prices, decision.symbol) && Number.isSafeInteger(decision.dollarsCents) &&
    decision.dollarsCents >= minCents && decision.dollarsCents <= maxCents;
}

export function paperOrderLimit(state) {
  return state.fullFunds ? Math.max(0, state.cashCents) : PAPER_MAX_TRADE_CENTS;
}

export function paperDecisionLimit(state, prices, decision) {
  if (!state.fullFunds) return PAPER_MAX_TRADE_CENTS;
  if (decision?.action !== "sell") return state.cashCents;
  const position = state.positions.find(item => item.symbol === decision.symbol);
  const price = prices[decision.symbol]?.price;
  return position && Number.isFinite(price) ? Math.floor(position.microshares * price / 10000) : 0;
}

export function paperReviewContext(state, journal, realizedCents) {
  return {
    simulated: true, initialCashDollars: PAPER_START_CENTS / 100,
    cashDollars: state.cashCents / 100, realizedDollars: realizedCents / 100,
    fullFictionalFunds: state.fullFunds, selectedScenario: state.selectedScenario,
    rules: state.selectedScenario ? tradingScenario(state.selectedScenario)?.parameters : null,
    positions: state.positions.map(position => ({ symbol: position.symbol,
      shares: position.microshares / 1_000_000, costDollars: position.cost_cents / 100 })),
    recentJournal: journal.slice(0, 30).map(entry => ({ day: entry.day, status: entry.status,
      action: entry.action, symbol: entry.symbol, cents: entry.cents,
      realizedCents: entry.realized_cents, reason: entry.reason })),
    limitations: "No live news or current market values supplied. Full funds replaces the blanket $250 order cap only for AI/DCA/Trend/Mean; other profile-specific limits remain. No automatic setting changes or real trades.",
  };
}

export async function paperQuotes(client, clock = () => new Date(), symbols = PAPER_SYMBOLS) {
  if (!client) throw new Error("Connect Robinhood market data before running paper trading.");
  let timer;
  try {
    const response = await Promise.race([
      client.callTool({ name: "get_equity_quotes", arguments: { symbols } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Market quote request timed out.")), 30_000); }),
    ]);
    return usablePaperQuotes(unpack(response), clock());
  } finally {
    clearTimeout(timer);
  }
}

export async function paperHistory(client, now, symbols) {
  let timer;
  try {
    const response = await Promise.race([
      client.callTool({ name: "get_equity_historicals", arguments: { symbols, interval: "day", bounds: "regular",
        start_time: new Date(now.getTime() - 90 * 86400000).toISOString(),
        end_time: `${paperDay(now)}T00:00:00Z` } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Paper AI history request timed out.")), 30000); }),
    ]);
    const data = unpack(response);
    return Object.fromEntries(symbols.map(symbol => {
      const bars = dailyBars(data, symbol, now).slice(-35);
      const last = bars.at(-1), previous = bars.at(-2), mean = bars.slice(-20).reduce((sum, bar) => sum + bar.close, 0) / 20;
      return [symbol, { lastCompletedDay: last.date, lastClose: last.close, dailyChangePct: (last.close / previous.close - 1) * 100,
        tenSessionChangePct: (last.close / bars.at(-11).close - 1) * 100, mean20: mean,
        closes: bars.map(bar => ({ day: bar.date, close: bar.close, volume: bar.volume })) }];
    }));
  } finally { clearTimeout(timer); }
}

async function technicalHistory(client, now, scenario, symbol = TREND_SYMBOL) {
  let timer;
  try {
    const start = new Date(now.getTime() - 120 * 86_400_000);
    const result = await Promise.race([
      client.callTool({ name: "get_equity_historicals", arguments: {
        symbols: [symbol], interval: "day", bounds: "regular",
        start_time: start.toISOString(), end_time: now.toISOString(),
      } }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Daily history request timed out.")), 30_000); }),
    ]);
    const bars = dailyBars(unpack(result), symbol, now);
    if (EXTENDED_SCENARIOS.includes(scenario)) return bars;
    return scenario === "trend-rider" ? trendSignal(bars) : meanReversionSignal(bars);
  } finally { clearTimeout(timer); }
}

export function createPaperRunner({ state, getClient, decide, clock = () => new Date() }) {
  let busy = false;
  return async function runPaper() {
    const client = getClient();
    const started = clock();
    if (busy || !client || !regularHoursOpen(started)) return;
    const snapshot = state.read();
    if (snapshot.enabled && EXTENDED_SCENARIOS.includes(snapshot.selectedScenario)) {
      busy = true;
      const id = snapshot.selectedScenario;
      try {
        const symbol = id === "bearish-hedge" ? "SH" : id === "options-income" ? "KO" : "AAPL";
        const quotes = await paperQuotes(client, clock, [symbol]);
        const first = state.scenarioCheck(id, snapshot.revision, quotes, clock(), null);
        if (first.needsSignal) {
          const startedDay = paperDay(clock());
          const bars = await technicalHistory(client, clock(), id, id === "bearish-hedge" ? "SPY" : symbol);
          let earningsWeek = false;
          if (id === "options-income") {
            const monday = new Date(`${startedDay}T12:00:00Z`);
            monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
            const sunday = new Date(monday);
            sunday.setUTCDate(sunday.getUTCDate() + 6);
            let timer;
            try {
              const response = await Promise.race([
                client.callTool({ name: "get_earnings_calendar", arguments: {
                  symbols: [symbol], start_date: monday.toISOString().slice(0, 10), end_date: sunday.toISOString().slice(0, 10),
                } }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Earnings request timed out.")), 30000); }),
              ]);
              const data = unpack(response);
              if (!Array.isArray(data.results)) throw new Error("Earnings calendar unavailable; no theoretical option opened.");
              earningsWeek = data.results.length > 0;
            } finally { clearTimeout(timer); }
          }
          const signal = extendedSignal(id, bars, earningsWeek);
          const execution = await paperQuotes(client, clock, [symbol]);
          if (paperDay(clock()) !== startedDay) throw new Error("Market day changed; no scenario signal applied.");
          state.scenarioCheck(id, snapshot.revision, execution, clock(), signal);
        }
      } catch (error) {
        state.scenarioError(id, snapshot.revision, error.message);
        console.error(`Scenario paper check failed: ${error.message}`);
      } finally { busy = false; }
      return;
    }
    if (snapshot.enabled && ["trend-rider", "mean-reversion"].includes(snapshot.selectedScenario)) {
      busy = true;
      const mode = snapshot.selectedScenario === "trend-rider" ? "trend" : "mean";
      try {
        const quotes = await paperQuotes(client, clock, [TREND_SYMBOL]);
        const first = state.technicalCheck(mode, snapshot.revision, quotes, clock(), null);
        if (first.needsSignal) {
          const historyTime = clock();
          const signal = await technicalHistory(client, historyTime, snapshot.selectedScenario);
          const execution = await paperQuotes(client, clock, [TREND_SYMBOL]);
          if (paperDay(clock()) !== paperDay(historyTime)) throw new Error("Market day changed; no trend signal was applied.");
          state.technicalCheck(mode, snapshot.revision, execution, clock(), signal);
        }
      } catch (error) {
        state.technicalError(mode, snapshot.revision, error.message);
        console.error(`Technical paper run failed: ${error.message}`);
      } finally { busy = false; }
      return;
    }
    if (snapshot.enabled && snapshot.selectedScenario === "conservative-dca") {
      busy = true;
      let claim;
      try {
        const symbols = [...new Set([...DCA_SYMBOLS, ...snapshot.positions.map(position => position.symbol)])];
        const quotes = await paperQuotes(client, clock, symbols);
        if (symbols.some(symbol => !quotes[symbol])) throw new Error("DCA needs fresh quotes for every ETF and simulated holding.");
        if (!state.monitorDca(snapshot.revision, quotes, clock())) return;
        claim = state.claim(paperDay(clock()), clock());
        if (!claim) return;
        if (claim.selectedScenario !== "conservative-dca" || claim.revision !== snapshot.revision) {
          throw new Error("Paper strategy changed during the check; no simulated trade was applied.");
        }
        const month = paperDay(clock()).slice(0, 7);
        const decision = claim.dca.lastMonth === month ? { action: "hold", reason: "This month's simulated rebalance is complete." }
          : planDca(claim, quotes, clock(), claim.fullFunds ? Math.max(claim.cashCents, paperEquity(claim, quotes, clock())) : PAPER_MAX_TRADE_CENTS);
        const execution = decision.action === "hold" ? quotes : await paperQuotes(client, clock, symbols);
        const finished = clock();
        if (!regularHoursOpen(finished) || paperDay(finished) !== claim.day) throw new Error("Market session ended; no simulated trade was applied.");
        state.finish(claim, decision, execution, finished);
      } catch (error) {
        if (claim) state.fail(claim.day, error.message, clock(), claim.revision);
        else state.dcaError(snapshot.revision, error.message);
        console.error(`DCA paper run failed: ${error.message}`);
      } finally { busy = false; }
      return;
    }
    const claim = state.claim(paperDay(started), started);
    if (!claim) return;
    if (claim.selectedScenario === "conservative-dca") {
      state.fail(claim.day, "Paper strategy changed during the check; no simulated trade was applied.", clock(), claim.revision);
      return;
    }
    busy = true;
    try {
      const symbols = [...new Set([...PAPER_SYMBOLS, ...claim.positions.map(position => position.symbol)])];
      const quotes = await paperQuotes(client, clock, symbols);
      const current = state.read();
      if (!current.enabled || current.revision !== claim.revision) throw new Error("Paper mode was stopped or changed; no simulated trade was applied.");
      const context = {
        simulated: true, cashDollars: claim.cashCents / 100,
        positions: claim.positions.map(position => ({
          symbol: position.symbol, shares: position.microshares / 1_000_000, costDollars: position.cost_cents / 100,
        })),
        quotes, recentJournal: state.journal().filter(entry => entry.status === "complete").slice(0, 20),
        maxTradeDollars: paperOrderLimit(claim) / 100,
        fullFictionalFunds: claim.fullFunds,
        maxDecisions: claim.fullFunds ? 10 : 1,
        ...(claim.fullFunds && !claim.sequenceEnabled ? { history: await paperHistory(client, clock(), symbols) } : {}),
        sellLimitsCents: Object.fromEntries(claim.positions.map(position => [position.symbol,
          quotes[position.symbol] ? Math.floor(position.microshares * quotes[position.symbol].price / 10000) : 0])),
      };
      const decision = claim.sequenceEnabled ? orbitSequenceDecisions(claim.sequence, claim, quotes) : await decide(context);
      const decisions = Array.isArray(decision) ? decision : [decision];
      if (!decisions.length || decisions.length > (claim.fullFunds ? 10 : 1) ||
          (Array.isArray(decision) && !claim.fullFunds) ||
          decisions.some(item => !validPaperDecision(item, quotes, symbols, 100,
            Array.isArray(decision) ? Number.MAX_SAFE_INTEGER : paperDecisionLimit(claim, quotes, item)))) {
        throw new Error("AI returned an invalid or unsupported paper decision.");
      }
      const executionQuotes = decisions.every(item => item.action === "hold") ? quotes : await paperQuotes(client, clock, symbols);
      const finished = clock();
      if (!regularHoursOpen(finished) || paperDay(finished) !== claim.day) throw new Error("Market session ended; no simulated trade was applied.");
      state.finish(claim, decision, executionQuotes, finished);
    } catch (error) {
      console.error(`Paper run failed: ${error.message}`);
      state.fail(claim.day, error.message, clock(), claim.revision);
    } finally {
      busy = false;
    }
  };
}

export function openPaperState(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, revision INTEGER NOT NULL, cash_cents INTEGER NOT NULL);
    INSERT OR IGNORE INTO settings VALUES(1,0,0,1000000);
    CREATE TABLE IF NOT EXISTS paper_permissions(id INTEGER PRIMARY KEY CHECK(id=1), full_funds INTEGER NOT NULL CHECK(full_funds IN (0,1)));
    INSERT OR IGNORE INTO paper_permissions VALUES(1,0);
    CREATE TABLE IF NOT EXISTS orbit_sequence(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),snapshot TEXT);
    INSERT OR IGNORE INTO orbit_sequence VALUES(1,0,NULL);
    CREATE TABLE IF NOT EXISTS positions(symbol TEXT PRIMARY KEY, microshares INTEGER NOT NULL, cost_cents INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS scenario_settings(id INTEGER PRIMARY KEY CHECK(id=1), selected TEXT, locked INTEGER NOT NULL CHECK(locked IN (0,1)));
    INSERT OR IGNORE INTO scenario_settings VALUES(1,NULL,0);
    CREATE TABLE IF NOT EXISTS scenario_grid(id INTEGER PRIMARY KEY CHECK(id=1), lower_band REAL, upper_band REAL);
    INSERT OR IGNORE INTO scenario_grid VALUES(1,NULL,NULL);
    CREATE TABLE IF NOT EXISTS scenario_lock_epoch(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO scenario_lock_epoch VALUES(1,0);
    CREATE TABLE IF NOT EXISTS dca_settings(id INTEGER PRIMARY KEY CHECK(id=1), high_water_cents INTEGER NOT NULL, last_month TEXT, error TEXT);
    INSERT OR IGNORE INTO dca_settings VALUES(1,1000000,NULL,NULL);
    CREATE TABLE IF NOT EXISTS trend_settings(id INTEGER PRIMARY KEY CHECK(id=1), session_day TEXT, start_cents INTEGER,
      peak_price REAL, signal_day TEXT, halted_day TEXT, error TEXT);
    INSERT OR IGNORE INTO trend_settings VALUES(1,NULL,NULL,NULL,NULL,NULL,NULL);
    CREATE TABLE IF NOT EXISTS trend_runs(id INTEGER PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL, status TEXT NOT NULL, action TEXT NOT NULL, symbol TEXT, price REAL,
      microshares INTEGER, cents INTEGER, realized_cents INTEGER, reason TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS mean_settings(id INTEGER PRIMARY KEY CHECK(id=1), session_day TEXT, start_cents INTEGER,
      peak_price REAL, signal_day TEXT, halted_day TEXT, error TEXT);
    INSERT OR IGNORE INTO mean_settings VALUES(1,NULL,NULL,NULL,NULL,NULL,NULL);
    CREATE TABLE IF NOT EXISTS mean_runs(id INTEGER PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL, status TEXT NOT NULL, action TEXT NOT NULL, symbol TEXT, price REAL,
      microshares INTEGER, cents INTEGER, realized_cents INTEGER, reason TEXT NOT NULL, error TEXT);
    CREATE TABLE IF NOT EXISTS runs(day TEXT PRIMARY KEY, started_at TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL,
      finished_at TEXT, action TEXT, symbol TEXT, price REAL, microshares INTEGER, cents INTEGER, realized_cents INTEGER, reason TEXT, error TEXT);`);
  function transaction(action) {
    db.exec("BEGIN IMMEDIATE");
    try { const result = action(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function read() {
    const settings = db.prepare("SELECT enabled, revision, cash_cents FROM settings WHERE id=1").get();
    const permissions = db.prepare("SELECT full_funds FROM paper_permissions WHERE id=1").get();
    if (!permissions || ![0, 1].includes(permissions.full_funds)) throw new Error("Paper fund permissions are invalid; simulation stopped.");
    if (!settings || ![0, 1].includes(settings.enabled) || !Number.isSafeInteger(settings.cash_cents) || settings.cash_cents < 0 ||
        !Number.isSafeInteger(settings.revision) || settings.revision < 0) throw new Error("Paper account is invalid; simulation stopped.");
    const positions = db.prepare("SELECT symbol, microshares, cost_cents FROM positions ORDER BY symbol").all();
    if (positions.some(p => !ALL_PAPER_SYMBOLS.includes(p.symbol) || !Number.isSafeInteger(p.microshares) || p.microshares <= 0 ||
        !Number.isSafeInteger(p.cost_cents) || p.cost_cents < 0)) throw new Error("Paper positions are invalid; simulation stopped.");
    const scenario = db.prepare("SELECT selected, locked FROM scenario_settings WHERE id=1").get();
    if (!scenario || (scenario.selected !== null && !tradingScenario(scenario.selected)) ||
        ![0, 1].includes(scenario.locked) || ((scenario.locked === 1) !== (scenario.selected === "kill-switch")) ||
        (scenario.selected === "kill-switch" && settings.enabled === 1)) throw new Error("Paper scenario state is invalid; simulation stopped.");
    const gridBand = db.prepare("SELECT lower_band, upper_band FROM scenario_grid WHERE id=1").get();
    if (!gridBand || !((gridBand.lower_band === null && gridBand.upper_band === null) ||
        (Number.isFinite(gridBand.lower_band) && gridBand.lower_band > 0 &&
         Number.isFinite(gridBand.upper_band) && gridBand.upper_band > gridBand.lower_band))) throw new Error("Paper grid band is invalid; simulation stopped.");
    const lockEpoch = db.prepare("SELECT revision FROM scenario_lock_epoch WHERE id=1").get();
    if (!lockEpoch || !Number.isSafeInteger(lockEpoch.revision) || lockEpoch.revision < 0) throw new Error("Trading lock state is invalid; trading stopped.");
    const dca = db.prepare("SELECT high_water_cents, last_month, error FROM dca_settings WHERE id=1").get();
    if (!dca || !Number.isSafeInteger(dca.high_water_cents) || dca.high_water_cents <= 0 ||
        (dca.last_month !== null && !/^\d{4}-\d{2}$/.test(dca.last_month))) throw new Error("DCA state is invalid; simulation stopped.");
    function technicalState(table) {
      const value = db.prepare(`SELECT session_day, start_cents, peak_price, signal_day, halted_day, error FROM ${table} WHERE id=1`).get();
      if (!value || (value.session_day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(value.session_day)) ||
          (value.start_cents !== null && (!Number.isSafeInteger(value.start_cents) || value.start_cents <= 0)) ||
          ((value.session_day === null) !== (value.start_cents === null)) ||
          (value.peak_price !== null && (!Number.isFinite(value.peak_price) || value.peak_price <= 0)) ||
          [value.signal_day, value.halted_day].some(day => day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
        throw new Error("Technical strategy state is invalid; simulation stopped.");
      }
      return value;
    }
    const trend = technicalState("trend_settings");
    const mean = technicalState("mean_settings");
    const sequence = db.prepare("SELECT enabled,snapshot FROM orbit_sequence WHERE id=1").get();
    if (!sequence || ![0, 1].includes(sequence.enabled) ||
        (sequence.enabled && (!sequence.snapshot || scenario.selected !== null || permissions.full_funds !== 1))) throw new Error("Orbit sequence mode is invalid.");
    return { enabled: settings.enabled === 1, revision: settings.revision, cashCents: settings.cash_cents, positions, fullFunds: permissions.full_funds === 1,
      selectedScenario: scenario.selected, scenarioLocked: scenario.locked === 1, killRevision: lockEpoch.revision, gridBand,
      dca: { highWaterCents: dca.high_water_cents, lastMonth: dca.last_month, error: dca.error }, trend, mean,
      sequenceEnabled: sequence.enabled === 1, sequence: sequence.snapshot ? JSON.parse(sequence.snapshot) : null };
  }
  const scenarios = openScenarioPaper(db, read, transaction, paperDay);
  const journal = () => [...db.prepare(`SELECT day, started_at, finished_at, status, action, symbol, price, microshares, cents, realized_cents, reason, error FROM runs
    UNION ALL SELECT day, started_at, finished_at, status, action, symbol, price, microshares, cents, realized_cents, reason, error FROM trend_runs
    UNION ALL SELECT day, started_at, finished_at, status, action, symbol, price, microshares, cents, realized_cents, reason, error FROM mean_runs
    ORDER BY day DESC, started_at DESC LIMIT 30`).all(), ...scenarios.journal()]
    .sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, 30);
  function markInterrupted(now) {
    const cutoff = new Date(now.getTime() - 5 * 60_000).toISOString();
    db.prepare("UPDATE runs SET status='failed', finished_at=?, error=? WHERE status='running' AND started_at<?")
      .run(now.toISOString(), "Interrupted or timed-out run; no simulated trade was applied.", cutoff);
  }
  return {
    read, journal, markInterrupted,
    dailyStatus(day) { return db.prepare("SELECT status FROM runs WHERE day=?").get(day)?.status ?? null; },
    dailyDecision(day) {
      return db.prepare("SELECT status,action,reason,error FROM runs WHERE day=?").get(day) ?? null;
    },
    recheckHold(confirmed, now = new Date()) {
      if (confirmed !== true) throw new Error("Confirm another fictional AI review and possible cloud charges.");
      return transaction(() => {
        const state = read(), day = paperDay(now);
        if (!state.enabled || !state.fullFunds || state.selectedScenario !== null || state.sequenceEnabled ||
            state.scenarioLocked || !regularHoursOpen(now)) throw new Error("Enable full-control paper AI during regular hours before rechecking a HOLD.");
        const row = db.prepare("SELECT * FROM runs WHERE day=?").get(day);
        if (!row || row.status !== "complete" || row.action !== "hold" ||
            db.prepare("SELECT 1 FROM scenario_trades WHERE day=? AND action IN ('buy','sell')").get(day)) {
          throw new Error("Only a completed HOLD-only AI day can be rechecked. Trades, failed or active runs cannot be replayed.");
        }
        db.prepare(`INSERT INTO scenario_trades(day,started_at,finished_at,status,action,reason,error)
          VALUES(?,?,?,'complete','hold',?,NULL)`).run(day, row.started_at, row.finished_at,
            `User requested a new review of this HOLD-only plan: ${row.reason}`);
        db.prepare("DELETE FROM runs WHERE day=?").run(day);
        db.prepare("UPDATE settings SET revision=revision+1 WHERE id=1").run();
        return read();
      });
    },
    buildSequence(now = new Date()) {
      return transaction(() => {
        if (read().enabled) throw new Error("Stop paper trading before capturing a journal-based sequence.");
        const entries = db.prepare(["runs", "trend_runs", "mean_runs", "scenario_trades"].map(table =>
          `SELECT status,action,symbol,microshares,cents,realized_cents FROM ${table} WHERE status='complete'`).join(" UNION ALL ")).all();
        const sequence = buildOrbitSequence(entries, now);
        db.prepare("UPDATE orbit_sequence SET enabled=0,snapshot=? WHERE id=1").run(JSON.stringify(sequence));
        db.prepare("UPDATE settings SET revision=revision+1 WHERE id=1").run();
        return sequence;
      });
    },
    enableSequence(confirmed, now = new Date()) {
      return this.enableFullControl(confirmed, now, true);
    },
    reset(confirmed) {
      if (confirmed !== true) throw new Error("Confirm resetting the fictional account and deleting its journal.");
      return transaction(() => {
        const state = read();
        for (const table of ["positions", "runs", "trend_runs", "mean_runs", "scenario_trades", "scenario_runtime"]) {
          db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare("UPDATE settings SET enabled=0,cash_cents=?,revision=revision+1 WHERE id=1").run(PAPER_START_CENTS);
        db.prepare("UPDATE paper_permissions SET full_funds=0 WHERE id=1").run();
        db.prepare("UPDATE orbit_sequence SET enabled=0 WHERE id=1").run();
        db.prepare("UPDATE scenario_settings SET selected=? WHERE id=1").run(state.scenarioLocked ? "kill-switch" : null);
        db.prepare("UPDATE scenario_grid SET lower_band=NULL,upper_band=NULL WHERE id=1").run();
        db.prepare("UPDATE dca_settings SET high_water_cents=?,last_month=NULL,error=NULL WHERE id=1").run(PAPER_START_CENTS);
        for (const table of ["trend_settings", "mean_settings"]) db.prepare(`UPDATE ${table} SET
          session_day=NULL,start_cents=NULL,peak_price=NULL,signal_day=NULL,halted_day=NULL,error=NULL WHERE id=1`).run();
        return read();
      });
    },
    enableFullControl(confirmed, now = new Date(), sequenceMode = false) {
      if (confirmed !== true) throw new Error("Confirm full-control fictional AI trading first.");
      return transaction(() => {
        if (read().scenarioLocked) throw new Error("Re-arm the global Kill Switch first; paper control cannot bypass it.");
        if (sequenceMode) {
          const sequence = read().sequence;
          if (!sequence) throw new Error("Create a sequence from completed paper trades first.");
          orbitSequenceDecisions(sequence, { cashCents: 0, positions: [] }, Object.fromEntries(sequence.candidates.map(item => [item.symbol, { price: 1 }])));
        }
        if (scenarios.runtime("options-income").option) throw new Error("Settle simulated options or reset the paper account before using paper AI.");
        scenarios.cancelPending();
        db.prepare("UPDATE orbit_sequence SET enabled=? WHERE id=1").run(sequenceMode ? 1 : 0);
        db.prepare("UPDATE scenario_settings SET selected=NULL WHERE id=1").run();
        db.prepare("UPDATE paper_permissions SET full_funds=1 WHERE id=1").run();
        db.prepare("UPDATE settings SET enabled=1,revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE runs SET status='failed',finished_at=?,error=? WHERE status='running'")
          .run(now.toISOString(), "Full-control paper mode changed; the old decision was stopped.");
        return read();
      });
    },
    liquidateHoldings(revision, quotes, confirmed, now = new Date()) {
      if (confirmed !== true) throw new Error("Confirm selling the fictional holdings first.");
      return transaction(() => {
        const state = read();
        if (state.enabled || state.revision !== revision || state.scenarioLocked) throw new Error("Stop the paper bot and re-arm if locked before clearing paper holdings.");
        if (!regularHoursOpen(now)) throw new Error("Paper liquidation requires regular weekday hours and fresh quotes.");
        if (scenarios.runtime("options-income").option) throw new Error("An open simulated option must settle first; coverage/collateral cannot be removed.");
        const sales = state.positions.map(position => {
          const quote = quotes[position.symbol], time = Date.parse(quote?.time);
          if (!Number.isFinite(quote?.price) || quote.price <= 0 || !Number.isFinite(time) ||
              now.getTime() - time > 60000 || time > now.getTime() + 5000) throw new Error(`Fresh paper quote required for ${position.symbol}; no holdings were sold.`);
          const cents = Math.floor(position.microshares * quote.price / 10000);
          if (!Number.isSafeInteger(cents) || cents < 1) throw new Error(`Paper holding ${position.symbol} is too small to sell.`);
          return { ...position, price: quote.price, cents };
        });
        const total = sales.reduce((sum, sale) => sum + sale.cents, state.cashCents);
        if (!Number.isSafeInteger(total)) throw new Error("Paper liquidation exceeds supported precision.");
        for (const sale of sales) db.prepare(`INSERT INTO scenario_trades(day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error)
          VALUES(?,?,?,'complete','sell',?,?,?,?,?, ?,NULL)`).run(paperDay(now), now.toISOString(), now.toISOString(), sale.symbol,
          sale.price, sale.microshares, sale.cents, sale.cents - sale.cost_cents,
          "User-confirmed fictional liquidation to recover profile switching; fresh bid approximation, no fee/slippage.");
        db.prepare("DELETE FROM positions").run();
        db.prepare("UPDATE settings SET cash_cents=?,revision=revision+1 WHERE id=1").run(total);
        db.prepare("UPDATE trend_settings SET peak_price=NULL,error=NULL WHERE id=1").run();
        db.prepare("UPDATE mean_settings SET peak_price=NULL,error=NULL WHERE id=1").run();
        scenarios.clearOwnedHoldings();
        return { ...read(), sold: sales.length };
      });
    },
    setFullFunds(enabled, confirmed, now = new Date()) {
      if (typeof enabled !== "boolean" || (enabled && confirmed !== true)) throw new Error("Confirm access to the fictional paper funds.");
      return transaction(() => {
        const state = read();
        if (state.scenarioLocked) throw new Error("Re-arm the paper kill switch before changing fund access.");
        scenarios.cancelPending();
        db.prepare("UPDATE orbit_sequence SET enabled=0 WHERE id=1").run();
        db.prepare("UPDATE paper_permissions SET full_funds=? WHERE id=1").run(enabled ? 1 : 0);
        db.prepare("UPDATE settings SET enabled=0,revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE runs SET status='failed',finished_at=?,error=? WHERE status='running'")
          .run(now.toISOString(), "Paper fund access changed; this decision was stopped.");
        return read();
      });
    },
    scenarioRuntime: scenarios.runtime,
    scenarioCheck: scenarios.check,
    scenarioError: scenarios.error,
    realizedCents() {
      return db.prepare(`SELECT COALESCE(SUM(realized_cents), 0) AS total FROM (
        SELECT realized_cents FROM runs WHERE status='complete' UNION ALL
        SELECT realized_cents FROM trend_runs WHERE status='complete' UNION ALL
        SELECT realized_cents FROM mean_runs WHERE status='complete')`).get().total + scenarios.realizedCents();
    },
    setEnabled(enabled) {
      if (typeof enabled !== "boolean") throw new Error("Choose on or off.");
      return transaction(() => {
        const state = read();
        if (enabled && state.scenarioLocked) throw new Error("Paper kill switch is locked. Re-arm it before enabling paper trading.");
        if (enabled && EXTENDED_SCENARIOS.includes(state.selectedScenario)) scenarios.assertStart(state.selectedScenario, state);
        if (enabled && scenarios.runtime("options-income").option && state.selectedScenario !== "options-income") throw new Error("An open simulated option must expire before another bot can start.");
        const technicalMode = state.selectedScenario === "trend-rider" ? "trend" : state.selectedScenario === "mean-reversion" ? "mean" : null;
        if (enabled && technicalMode && state.positions.length &&
            (state.positions.length !== 1 || state.positions[0].symbol !== TREND_SYMBOL || state[technicalMode].peak_price === null)) {
          throw new Error("This strategy needs an empty paper portfolio before its first start.");
        }
        db.prepare("UPDATE settings SET enabled=?, revision=revision+1 WHERE id=1").run(enabled ? 1 : 0);
        return read();
      });
    },
    selectScenario(id, confirmed, now = new Date()) {
      const selected = tradingScenario(id);
      if (!selected) throw new Error("Unknown trading scenario.");
      if (id === "high-spender" && confirmed !== true) throw new Error("Confirm the very high-risk preset first.");
      return transaction(() => {
        const state = read();
        if (state.scenarioLocked && id !== "kill-switch") throw new Error("Re-arm the paper kill switch before selecting another preset.");
        scenarios.cancelPending();
        db.prepare("UPDATE orbit_sequence SET enabled=0 WHERE id=1").run();
        db.prepare("UPDATE scenario_settings SET selected=?, locked=? WHERE id=1").run(id, id === "kill-switch" ? 1 : 0);
        if (state.selectedScenario !== id) {
          db.prepare("UPDATE trend_settings SET peak_price=NULL, error=NULL WHERE id=1").run();
          db.prepare("UPDATE mean_settings SET peak_price=NULL, error=NULL WHERE id=1").run();
        }
        if (id === "kill-switch") db.prepare("UPDATE scenario_lock_epoch SET revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE settings SET enabled=0, revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE runs SET status='failed', finished_at=?, error=? WHERE status='running'")
          .run(now.toISOString(), id === "kill-switch" ? "Paper kill switch stopped this run." : "Paper run stopped because a scenario was selected.");
        return read();
      });
    },
    rearmScenario() {
      return transaction(() => {
        const state = read();
        scenarios.cancelPending();
        db.prepare("UPDATE orbit_sequence SET enabled=0 WHERE id=1").run();
        db.prepare("UPDATE scenario_settings SET selected=NULL, locked=0 WHERE id=1").run();
        db.prepare("UPDATE trend_settings SET peak_price=NULL, error=NULL WHERE id=1").run();
        db.prepare("UPDATE mean_settings SET peak_price=NULL, error=NULL WHERE id=1").run();
        if (state.scenarioLocked) db.prepare("UPDATE scenario_lock_epoch SET revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE settings SET enabled=0, revision=revision+1 WHERE id=1").run();
        return read();
      });
    },
    setGridBand(lower, upper) {
      if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower <= 0 || upper <= lower) throw new Error("Enter a positive lower band and a higher upper band.");
      return transaction(() => {
        const state = read();
        if (state.selectedScenario !== "grid-sideways") throw new Error("Select the grid scenario before changing its band.");
        if (state.scenarioLocked) throw new Error("Re-arm trading before editing its band.");
        scenarios.cancelPending();
        scenarios.resetGrid();
        db.prepare("UPDATE settings SET enabled=0,revision=revision+1 WHERE id=1").run();
        db.prepare("UPDATE scenario_grid SET lower_band=?, upper_band=? WHERE id=1").run(lower, upper);
        return read();
      });
    },
    monitorDca(revision, quotes, now) {
      return transaction(() => {
        const state = read();
        if (!state.enabled || state.selectedScenario !== "conservative-dca" || state.revision !== revision) return false;
        const equity = paperEquity(state, quotes, now);
        const high = Math.max(state.dca.highWaterCents, equity);
        if (equity <= high * (1 - DCA_DRAWDOWN)) {
          db.prepare("UPDATE dca_settings SET high_water_cents=?, error=? WHERE id=1").run(high, "15% drawdown reached; simulated DCA is paused.");
          db.prepare("UPDATE settings SET enabled=0, revision=revision+1 WHERE id=1").run();
          return false;
        }
        db.prepare("UPDATE dca_settings SET high_water_cents=?, error=NULL WHERE id=1").run(high);
        return true;
      });
    },
    dcaError(revision, message) {
      db.prepare("UPDATE dca_settings SET error=? WHERE id=1 AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND enabled=1 AND revision=?)")
        .run(String(message).slice(0, 500), revision);
    },
    technicalError(mode, revision, message) {
      if (!["trend", "mean"].includes(mode)) throw new Error("Invalid technical strategy.");
      db.prepare(`UPDATE ${mode}_settings SET error=? WHERE id=1 AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND enabled=1 AND revision=?)`)
        .run(String(message).slice(0, 500), revision);
    },
    trendCheck(revision, quotes, now, entrySignal) {
      return this.technicalCheck("trend", revision, quotes, now, entrySignal === null ? null : { entry: entrySignal, exit: false });
    },
    technicalCheck(mode, revision, quotes, now, signal) {
      if (!["trend", "mean"].includes(mode)) throw new Error("Invalid technical strategy.");
      return transaction(() => {
        const state = read();
        const selected = mode === "trend" ? "trend-rider" : "mean-reversion";
        const strategy = state[mode];
        if (!state.enabled || state.selectedScenario !== selected || state.revision !== revision || !regularHoursOpen(now)) return { needsSignal: false };
        if (signal !== null && (typeof signal?.entry !== "boolean" ||
            (mode === "mean" && (typeof signal?.exit !== "boolean" || (signal.entry && signal.exit))))) throw new Error("Invalid technical signal.");
        const quote = quotes[TREND_SYMBOL];
        const quoteTime = Date.parse(quote?.time);
        if (!Number.isFinite(quote?.price) || quote.price <= 0 || !Number.isFinite(quoteTime) ||
            now.getTime() - quoteTime > 60_000 || quoteTime > now.getTime() + 5_000) throw new Error("Technical strategy quote is invalid or stale.");
        if (state.positions.length > 1 || (state.positions.length && state.positions[0].symbol !== TREND_SYMBOL) ||
            Boolean(state.positions.length) !== (strategy.peak_price !== null)) throw new Error("Paper position does not match its saved protection state.");
        const position = state.positions[0];
        const equity = paperEquity(state, quotes, now);
        const day = paperDay(now);
        const start = strategy.session_day === day ? strategy.start_cents : equity;
        if (start <= 0) throw new Error("Paper equity is invalid.");
        if (strategy.session_day !== day) db.prepare(`UPDATE ${mode}_settings SET session_day=?, start_cents=? WHERE id=1`).run(day, start);
        const protection = trendProtection({ startingEquityCents: start, equityCents: equity,
          peakPrice: strategy.peak_price ?? quote.price, price: quote.price });
        if (position && mode === "trend") db.prepare("UPDATE trend_settings SET peak_price=? WHERE id=1").run(protection.peakPrice);
        if (mode === "trend" && protection.dailyLoss) db.prepare("UPDATE trend_settings SET halted_day=? WHERE id=1").run(day);
        const halted = mode === "trend" && (protection.dailyLoss || strategy.halted_day === day);
        const stopped = mode === "trend" ? protection.trailingStop : quote.price <= strategy.peak_price * (1 - tradingScenario("mean-reversion").parameters.stopLossPct / 100);
        const meanExit = mode === "mean" && signal?.exit === true && strategy.signal_day !== day;
        if (position && (halted || stopped || meanExit)) {
          const cents = Math.floor(position.microshares * quote.price / 10_000);
          if (!Number.isSafeInteger(cents) || cents < 1) throw new Error("Paper position is too small to simulate an exit.");
          db.prepare("UPDATE settings SET cash_cents=cash_cents+? WHERE id=1").run(cents);
          db.prepare("DELETE FROM positions WHERE symbol=?").run(TREND_SYMBOL);
          db.prepare(`UPDATE ${mode}_settings SET peak_price=NULL, signal_day=?, error=NULL WHERE id=1`).run(day);
          const reason = halted ? "Simulated daily loss circuit breaker; position exited and entries paused."
            : mode === "trend" ? "Simulated 8% trailing stop triggered."
            : stopped ? "Simulated 5% hard stop triggered." : "Simulated price returned to its 20-day mean.";
          db.prepare(`INSERT INTO ${mode}_runs(day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error)
            VALUES(?,?,?,'complete','sell',?,?,?,?,?,?,NULL)`).run(day, now.toISOString(), now.toISOString(), TREND_SYMBOL,
            quote.price, position.microshares, cents, cents - position.cost_cents, reason);
          return { needsSignal: false };
        }
        db.prepare(`UPDATE ${mode}_settings SET error=NULL WHERE id=1`).run();
        if (halted || (position && mode === "trend") || strategy.signal_day === day) return { needsSignal: false };
        if (signal === null) return { needsSignal: true };
        db.prepare(`UPDATE ${mode}_settings SET signal_day=? WHERE id=1`).run(day);
        if (position || !signal.entry) return { needsSignal: false };
        const amount = mode === "trend" ? trendOrderLimit(equity, state.cashCents, Math.max(1, paperOrderLimit(state))) : Math.min(state.cashCents, paperOrderLimit(state));
        if (amount < 100) return { needsSignal: false };
        const microshares = Math.floor(amount / 100 / quote.price * 1_000_000);
        const cents = Math.floor(microshares * quote.price / 10_000);
        if (!Number.isSafeInteger(microshares) || microshares < 1 || !Number.isSafeInteger(cents) || cents < 1 || cents > amount) {
          throw new Error("Paper order is too small for this quote.");
        }
        db.prepare("UPDATE settings SET cash_cents=cash_cents-? WHERE id=1").run(cents);
        db.prepare("INSERT INTO positions VALUES(?,?,?)").run(TREND_SYMBOL, microshares, cents);
        db.prepare(`UPDATE ${mode}_settings SET peak_price=? WHERE id=1`).run(quote.price);
        db.prepare(`INSERT INTO ${mode}_runs(day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error)
          VALUES(?,?,?,'complete','buy',?,?,?,?,NULL,?,NULL)`).run(day, now.toISOString(), now.toISOString(), TREND_SYMBOL,
          quote.price, microshares, cents, mode === "trend" ? "Simulated MACD and rate-of-change breakout entry." : "Simulated lower-band rebound entry.");
        return { needsSignal: false };
      });
    },
    claim(day, now) {
      return transaction(() => {
        markInterrupted(now);
        const state = read();
        if (!state.enabled) return null;
        const existing = db.prepare("SELECT status, started_at FROM runs WHERE day=?").get(day);
        if (existing) return null;
        db.prepare("INSERT INTO runs(day,started_at,revision,status) VALUES(?,?,?,'running')").run(day, now.toISOString(), state.revision);
        return { ...state, day };
      });
    },
    fail(day, message, now, revision) {
      db.prepare(`UPDATE runs SET status='failed', finished_at=?, error=? WHERE day=? AND status='running'
        ${revision === undefined ? "" : "AND revision=?"}`)
        .run(now.toISOString(), String(message).slice(0, 500), day, ...(revision === undefined ? [] : [revision]));
    },
    finish(claim, input, prices, now) {
      return transaction(() => {
        const batch = Array.isArray(input), decisions = batch ? input : [input];
        const initial = read();
        if (!decisions.length || decisions.length > 10 || (batch && (!initial.fullFunds || initial.selectedScenario !== null))) {
          throw new Error("Multi-stock decisions require full-control paper AI and 1-10 actions.");
        }
        for (const decision of decisions) {
          const state = read();
          const row = db.prepare("SELECT status, revision, started_at FROM runs WHERE day=?").get(claim.day);
          if (!row || row.status !== "running" || row.revision !== claim.revision) throw new Error("Paper run is no longer active.");
          if (now.getTime() - Date.parse(row.started_at) > 5 * 60_000) throw new Error("Paper run timed out; no simulated trade was applied.");
          if (!state.enabled || state.revision !== claim.revision) throw new Error("Paper mode was stopped or changed; no simulated trade was applied.");
          const dca = state.selectedScenario === "conservative-dca";
          const allowed = dca ? ALL_PAPER_SYMBOLS : [...new Set([...PAPER_SYMBOLS, ...state.positions.map(position => position.symbol)])];
          if (!validPaperDecision(decision, prices, allowed, dca ? 1 : 100, paperDecisionLimit(state, prices, decision))) throw new Error("Invalid paper decision or missing quote; no simulated trade was applied.");
          if (dca) {
            const equity = paperEquity(state, prices, now);
            const high = Math.max(state.dca.highWaterCents, equity);
            if (equity <= high * (1 - DCA_DRAWDOWN)) {
              db.prepare("UPDATE dca_settings SET high_water_cents=?, error=? WHERE id=1").run(high, "15% drawdown reached; simulated DCA is paused.");
              db.prepare("UPDATE settings SET enabled=0, revision=revision+1 WHERE id=1").run();
              db.prepare("UPDATE runs SET status='complete', finished_at=?, action='hold', reason=? WHERE day=?")
                .run(now.toISOString(), "15% simulated portfolio drawdown reached; DCA paused.", claim.day);
              return;
            }
            db.prepare("UPDATE dca_settings SET high_water_cents=?, error=NULL WHERE id=1").run(high);
            if (decision.action === "buy") {
              if (!DCA_SYMBOLS.includes(decision.symbol)) throw new Error("DCA buys are limited to broad ETFs.");
              const cap = Math.floor(equity * DCA_POSITION_CAP);
              const heldValue = position => Math.ceil(position.microshares * prices[position.symbol].price / 10_000);
              if (state.positions.some(position => (!DCA_SYMBOLS.includes(position.symbol) && heldValue(position) > 0) || heldValue(position) > cap)) {
                throw new Error("DCA must rebalance existing excess positions before buying.");
              }
              const current = state.positions.find(position => position.symbol === decision.symbol);
              if ((current ? heldValue(current) : 0) + decision.dollarsCents > cap) throw new Error("DCA buy exceeds the 10% simulated position cap.");
            }
            if (decision.action === "hold") db.prepare("UPDATE dca_settings SET last_month=? WHERE id=1").run(claim.day.slice(0, 7));
          }
          let price = null, microshares = null, cents = null, realized = null;
          if (decision.action !== "hold") {
            const quote = prices[decision.symbol];
            price = quote?.price;
            const quoteTime = Date.parse(quote?.time);
            if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quoteTime) ||
                now.getTime() - quoteTime > 60_000 || quoteTime > now.getTime() + 5_000) {
              throw new Error("Paper execution quote is invalid or stale; no simulated trade was applied.");
            }
            microshares = Math.floor(decision.dollarsCents / 100 / price * 1_000_000);
            if (!Number.isSafeInteger(microshares) || microshares < 1) throw new Error("Paper amount is too small for this price.");
            const position = state.positions.find(p => p.symbol === decision.symbol);
            if (decision.action === "sell" && state.fullFunds && position &&
                decision.dollarsCents === Math.floor(position.microshares * price / 10000)) microshares = position.microshares;
            if (decision.action === "sell") {
              if (!position || microshares > position.microshares) throw new Error("Paper sell exceeds the simulated position.");
            }
            cents = decision.action === "sell" && state.fullFunds && microshares === position.microshares
              ? Math.floor(position.microshares * price / 10_000) : Math.floor(microshares / 1_000_000 * price * 100);
            if (!Number.isSafeInteger(cents) || cents < 1 || cents > decision.dollarsCents) throw new Error("Paper trade value is invalid.");
            if (decision.action === "buy") {
              if (cents > state.cashCents) throw new Error("Paper buy exceeds simulated cash.");
              if (position && (!Number.isSafeInteger(position.microshares + microshares) || !Number.isSafeInteger(position.cost_cents + cents))) {
                throw new Error("Paper position would exceed supported precision.");
              }
              db.prepare("UPDATE settings SET cash_cents=cash_cents-? WHERE id=1").run(cents);
              db.prepare(`INSERT INTO positions VALUES(?,?,?) ON CONFLICT(symbol) DO UPDATE SET
                microshares=microshares+excluded.microshares, cost_cents=cost_cents+excluded.cost_cents`)
                .run(decision.symbol, microshares, cents);
            } else {
              const cost = microshares === position.microshares ? position.cost_cents : Math.round(position.cost_cents * microshares / position.microshares);
              realized = cents - cost;
              db.prepare("UPDATE settings SET cash_cents=cash_cents+? WHERE id=1").run(cents);
              if (microshares === position.microshares) db.prepare("DELETE FROM positions WHERE symbol=?").run(decision.symbol);
              else db.prepare("UPDATE positions SET microshares=microshares-?, cost_cents=cost_cents-? WHERE symbol=?").run(microshares, cost, decision.symbol);
            }
          }
          if (batch) {
            db.prepare(`INSERT INTO scenario_trades(day,started_at,finished_at,status,action,symbol,price,microshares,cents,realized_cents,reason,error)
              VALUES(?,?,?,'complete',?,?,?,?,?,?,?,NULL)`).run(claim.day, row.started_at, now.toISOString(), decision.action,
              decision.action === "hold" ? null : decision.symbol, price, microshares, cents, realized, decision.reason.trim());
          } else {
            db.prepare(`UPDATE runs SET status='complete', finished_at=?, action=?, symbol=?, price=?, microshares=?, cents=?, realized_cents=?, reason=?
              WHERE day=?`).run(now.toISOString(), decision.action, decision.action === "hold" ? null : decision.symbol,
              price, microshares, cents, realized, decision.reason.trim(), claim.day);
          }
        }
        if (batch) db.prepare("UPDATE runs SET status='complete',finished_at=?,action='hold',reason=? WHERE day=?")
          .run(now.toISOString(), `Full-control AI plan applied: ${decisions.length} fictional decisions. See each trade in the journal.`, claim.day);
      });
    },
    close() { db.close(); },
  };
}
