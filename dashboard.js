import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getAsset, isSea } from "node:sea";
import { connect, useExternalCallback, sameState } from "./robinhood.js";
import { loadPortfolio } from "./portfolio.js";
import { runCheck, regularHoursOpen, autoSellDay } from "./autosell.js";
import { DEFAULT_SELL_LIMITS } from "./signals.js";
import { dailyStats, biggestSwings, liveMoves, UNIVERSE } from "./insights.js";
import { DatabaseSync } from "node:sqlite";
import { buyOne, candidatesFor, currentPrices, BUY_DOLLARS, MAX_BUY_DOLLARS, DAILY_BUY_CAP, dayKey, parseCommand, randomBuyPreview } from "./trade.js";
import { readBuyLedger, withBuyLedger } from "./buy-ledger.js";
import { createMarketScanner, SCAN_WINDOWS } from "./movers.js";
import { unpack, callBrokerTool } from "./signals.js";
import { answerRequest, researchStocks, paperDecision, reviewPaperJournal, reviewHoldingsForSale, RESEARCH_SECTORS } from "./assistant.js";
import { validLayout, normalizeLayout, validPanelPreferences } from "./layout.js";
import { openSellState, validSellLimits } from "./sell-state.js";
import { openPaperState, paperQuotes, createPaperRunner, guardOrderSubmission, paperReviewContext, paperDay } from "./paper.js";
import { TRADING_SCENARIOS, LIVE_SCENARIOS, guardrailExplanation } from "./tradingScenarios.js";
import { openLiveScenarios } from "./live-scenarios.js";
import { optionMid } from "./scenario-paper.js";
import { cancelOpenEquityOrders } from "./cancel-equity.js";
import { openAutomaticTrading, createAutomaticRunner, withAutomationLock, createLocalAutomationQueue, automaticOrderPlan, AutomationBusyError, refreshAutomaticStatus } from "./automatic-trading.js";
import { openProfitJournal, syncProfitJournal } from "./profit-journal.js";
import { openResearchedBuy, createResearchRefresh, createResearchedBuyRunner, researchProviderId } from "./researched-buy.js";
import { openAutoBotState, runAutoBotCycle } from "./auto-bot.js";
import { aiProviderInfo, saveAISettings } from "./ai-provider.js";
import { researchLockStatus, quarantineResearchLock } from "./research-lock-recovery.js";
import { createAISellRunner } from "./ai-sell.js";
import { reportStartupError } from "./startup-error.js";

async function main() {
const instancePort = process.env.ORBIT_INSTANCE_PORT === undefined ? 48938 : Number(process.env.ORBIT_INSTANCE_PORT);
if (!Number.isInteger(instancePort) || instancePort < 1024 || instancePort > 65535) throw new Error("Invalid Orbit instance safety port.");
const instanceGuard = createServer((request, response) => response.writeHead(404).end());
await new Promise((resolve, reject) => {
  instanceGuard.once("error", reject);
  instanceGuard.listen(instancePort, "127.0.0.1", resolve);
});
let assistantBusy = false;
let paperReviewBusy = false;
let aiSettingsBusy = false;
let researchRecoveryBusy = false;
const alertsPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "alerts.sqlite");
const insightCache = { at: 0, data: null };
const INSIGHT_TTL_MS = 15 * 60_000;
const moversCache = { at: 0, data: null };
const MOVERS_TTL_MS = 20_000;

async function loadInsights(callTool) {
  if (!insightCache.data || Date.now() - insightCache.at > INSIGHT_TTL_MS) {
    insightCache.data = {
      stats: await dailyStats(callTool),
      universeSize: UNIVERSE.length,
    };
    insightCache.at = Date.now();
  }
  return insightCache.data;
}

async function loadMovers(callTool) {
  if (!moversCache.data || Date.now() - moversCache.at > MOVERS_TTL_MS) {
    const { stats } = await loadInsights(callTool);
    moversCache.data = await liveMoves(callTool, stats);
    moversCache.at = Date.now();
    recordCheckpoints(moversCache.data);
  }
  return moversCache.data;
}

const token = randomBytes(32).toString("hex");
const sshServerMode = process.env.ORBIT_SERVER_MODE === "ssh";
if (process.env.ORBIT_SERVER_MODE && !sshServerMode) throw new Error("Invalid ORBIT_SERVER_MODE; use ssh or leave it unset.");
if (sshServerMode) process.umask(0o077);
const sshPort = process.env.ORBIT_SERVER_PORT === undefined ? 53051 : Number(process.env.ORBIT_SERVER_PORT);
if (sshServerMode && (!Number.isInteger(sshPort) || sshPort < 1024 || sshPort > 65535)) throw new Error("Invalid SSH dashboard port.");
const publicHost = process.env.DASHBOARD_PUBLIC_HOST?.trim().toLowerCase() || null;
if (sshServerMode && publicHost) throw new Error("SSH server mode cannot be combined with public dashboard mode.");
const publicPort = 8787;
const password = process.env.DASHBOARD_PASSWORD ?? "";
if (publicHost && password.length < 12) {
  throw new Error("Set DASHBOARD_PASSWORD to at least 12 characters before setting DASHBOARD_PUBLIC_HOST.");
}
const passwordDigest = createHash("sha256").update(password).digest();

// Proxied deployment (e.g. umbrelOS app proxy): bind all interfaces and accept the
// hostnames the reverse proxy forwards. Defaults keep the original loopback-only behaviour.
const bindHost = process.env.ORBIT_BIND_HOST?.trim() || "127.0.0.1";
const proxyPort = process.env.ORBIT_PUBLIC_PORT?.trim() || "";
const allowedHosts = (process.env.ORBIT_ALLOWED_HOSTS || "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean)
  .flatMap((entry) => (proxyPort ? [entry, `${entry}:${proxyPort}`] : [entry]));
const passwordLogin = password.length >= 8 &&
  (publicHost !== null || process.env.ORBIT_ENABLE_PASSWORD_LOGIN === "1");
// Extra browser origins accepted for same-origin POSTs when a reverse proxy or tunnel
// forwards the public hostname (e.g. https://stonks.example.com). Comma separated.
const publicOrigins = (process.env.ORBIT_PUBLIC_ORIGIN || "")
  .split(",")
  .map((entry) => entry.trim().replace(/\/+$/, "").toLowerCase())
  .filter(Boolean);
const publicSessions = new Map();
const SESSION_MS = 8 * 60 * 60_000;
const loginLock = { failures: 0, until: 0 };
const html = isSea()
  ? getAsset("dashboard.html", "utf8")
  : readFileSync(fileURLToPath(new URL("./dashboard.html", import.meta.url)), "utf8");
let client;
let connecting = false;
let authUrl = null;
let connectionError = null;
let server;
const overallAutoSell = { busy: false, day: null, submitted: new Set(), log: [], error: null };
const dailyAutoSell = { busy: false, day: null, submitted: new Set(), log: [], error: null };
const sellSettingsPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "autosell-settings.json");
let initialSellLimits = DEFAULT_SELL_LIMITS;
try {
  initialSellLimits = JSON.parse(readFileSync(sellSettingsPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw new Error(`Could not read saved auto-sell limits: ${error.message}`);
}
const overallSellState = openSellState(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "autosell-state.sqlite"), initialSellLimits);
const dailySellState = openSellState(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "autosell-state.sqlite"),
  { takeProfit: 0.04, stopLoss: 0.02 }, "daily");
const aiSellState = openSellState(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "autosell-state.sqlite"),
  DEFAULT_SELL_LIMITS, "ai");
const paperState = openPaperState(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "paper-trading.sqlite"));
const liveScenarios = openLiveScenarios(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "live-scenarios.sqlite"),
  { isLocked: () => paperState.read().scenarioLocked, killRevision: () => paperState.read().killRevision });
const buyLedgerPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "dashboard-buys.json");
const autoBotState = openAutoBotState(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "auto-bot.sqlite"));
const automaticState = openAutomaticTrading(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "automatic-trading.sqlite"));
if (automaticState.read().harvestEnabled) automaticState.update({ kind: "harvest", enabled: false }, undefined, false);
const researchedBuyState = openResearchedBuy(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "researched-buy.sqlite"));
const profitJournal = openProfitJournal(join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "profit-journal.sqlite"));
let profitSyncPromise = null, profitSyncError = null;
function refreshProfitJournal() {
  if (!profitSyncPromise) {
    profitSyncPromise = syncProfitJournal({ journal: profitJournal, getClient: () => client })
      .then(result => { profitSyncError = null; return result; })
      .catch(error => { profitSyncError = error.message; throw error; })
      .finally(() => { profitSyncPromise = null; });
  }
  return profitSyncPromise;
}
const automationLockPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "equity-automation.lock");
const researchLockPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "researched-buy-research.lock");
const scheduledEquityLock = createLocalAutomationQueue(action => withAutomationLock(automationLockPath, action));
const aiSellLog = [];
const runAISell = createAISellRunner({
  path: join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "autosell-state.sqlite"),
  state: aiSellState, getClient: () => client, withLock: scheduledEquityLock,
  isLocked: () => paperState.read().scenarioLocked, killRevision: () => paperState.read().killRevision,
  log: message => {
    aiSellLog.push({ time: new Date().toISOString(), message: String(message).slice(0, 300) });
    if (aiSellLog.length > 30) aiSellLog.shift();
    console.log(`AI Auto Sell: ${message}`);
  },
});
setInterval(() => { runAISell().catch(error => console.error(`AI sell scheduler failed: ${error.message}`)); }, 60000);

async function submitDashboardBuy(symbol, dollars, liveGuard, expectedAccount, expectedAsk) {
  if (paperState.read().scenarioLocked) throw new Error("Trading is locked by the kill switch.");
  const submissionClient = client;
  const callTool = guardOrderSubmission(paperState, async (name, args) => {
    if (liveGuard) {
      liveGuard();
      if (client !== submissionClient) throw new Error("Connection changed; prepare a new live proposal.");
    }
    const response = await submissionClient.callTool({ name, arguments: args });
    if (liveGuard) {
      liveGuard();
      const data = unpack(response);
      if (name === "get_accounts") {
        const eligible = Array.isArray(data.accounts) ? data.accounts.filter(account => account.agentic_allowed === true) : [];
        if (eligible.length !== 1 || eligible[0].account_number !== expectedAccount) throw new Error("Live account changed; order blocked.");
      } else if (name === "get_portfolio") {
        const cash = data.cash === null || data.cash === undefined || String(data.cash).trim() === "" ? NaN : Number(data.cash);
        if (!Number.isFinite(cash) || cash < dollars) throw new Error("Verified live cash is no longer sufficient; borrowing is blocked.");
      } else if (name === "get_equity_quotes") {
        const quote = Array.isArray(data.results) ? data.results.find(item => item.symbol === symbol)?.quote : null;
        const ask = Number(quote?.ask_price), bid = Number(quote?.bid_price), askTime = Date.parse(quote?.venue_ask_time);
        if (!Number.isFinite(ask) || ask <= 0 || !Number.isFinite(bid) || bid <= 0 || ask < bid ||
            !Number.isFinite(askTime) || Date.now() - askTime > 60000 || askTime > Date.now() + 5000 ||
            (ask - bid) / ((ask + bid) / 2) > 0.01 || Math.abs(ask / expectedAsk - 1) > 0.01) {
          throw new Error("Live spread or price changed; prepare and confirm a new proposal.");
        }
      }
    }
    return response;
  });
  return withBuyLedger(buyLedgerPath, (state, saveReservation) => buyOne({
    callTool,
    state,
    symbol,
    dollars,
    maxDollars: MAX_BUY_DOLLARS,
    universe: null,
    dollarOrder: true,
    saveReservation,
    log: addLog,
  }));
}

function addLog(message) {
  overallAutoSell.log.push({ time: new Date().toISOString(), message: String(message).slice(0, 300) });
  if (overallAutoSell.log.length > 30) overallAutoSell.log.shift();
  console.log(message);
}

function addDailyLog(message) {
  dailyAutoSell.log.push({ time: new Date().toISOString(), message: String(message).slice(0, 300) });
  if (dailyAutoSell.log.length > 30) dailyAutoSell.log.shift();
  console.log(`Daily Auto Sell: ${message}`);
}

async function checkNow(mode = "overall") {
  const runtime = mode === "daily" ? dailyAutoSell : overallAutoSell;
  const store = mode === "daily" ? dailySellState : overallSellState;
  const log = mode === "daily" ? addDailyLog : addLog;
  if (!client || runtime.busy) return;
  runtime.busy = true;
  try {
    if (paperState.read().scenarioLocked) {
      runtime.error = "Paused by the kill switch; real sell orders are blocked until re-armed.";
      return;
    }
    const saved = store.read();
    if (!saved.enabled) return;
    if (mode === "daily" && !saved.costBasisConfirmed) {
      runtime.error = "Paused: confirm the new average-cost rule before Daily Auto Sell can place orders.";
      return;
    }
    const report = await scheduledEquityLock(() => {
      const config = store.read();
      if (!client || !config.enabled || paperState.read().scenarioLocked) return;
      if (mode === "daily" && !config.costBasisConfirmed) {
        throw new Error("Paused: confirm the new average-cost rule before Daily Auto Sell can place orders.");
      }
      return runCheck(
      guardOrderSubmission(paperState, (name, args) => callBrokerTool(name, () => client.callTool({ name, arguments: args }))),
      runtime,
      true,
      new Date(),
      log,
      config.limits,
      { basis: mode, costBasisConfirmed: config.costBasisConfirmed, clock: () => new Date(), expectedAccount: config.account, skipUnusableQuotes: config.skipUnusableQuotes,
        onSkippedQuote: symbols => { runtime.quoteWarning = `Unprotected in the last check due to unusable bids: ${symbols.join(", ")}. Review Robinhood.`; },
        reserve: (day, account, symbol, limits, estimatedCents) =>
        store.reserve(day, account, symbol, limits, config.dailyOrderCap, estimatedCents, config.dailyDollarCapCents, config.skipUnusableQuotes) },
      );
    });
    runtime.error = null;
    if (report) runtime.quoteWarning = report.skippedQuotes.length
      ? `Unprotected in the last check due to unusable bids: ${report.skippedQuotes.join(", ")}. Review Robinhood.`
      : null;
  } catch (error) {
    runtime.error = error.message;
    log(`${error instanceof AutomationBusyError ? "Waiting" : "Check failed"}: ${error.message}`);
  } finally {
    runtime.busy = false;
  }
}

setInterval(() => { checkNow().then(() => checkNow("daily")).catch(error => console.error(`Sell scheduler failed: ${error.message}`)); }, 60_000);

const refreshResearchedBuys = createResearchRefresh({ state: researchedBuyState, getClient: () => client,
  withLock: action => withAutomationLock(researchLockPath, action, { releaseOnProcessExit: true }),
  isLocked: () => paperState.read().scenarioLocked, killRevision: () => paperState.read().killRevision });
const runResearchedBuys = createResearchedBuyRunner({ state: researchedBuyState, getClient: () => client,
  refresh: refreshResearchedBuys, withLock: scheduledEquityLock,
  readBuys: () => readBuyLedger(buyLedgerPath), buy: submitDashboardBuy,
  isLocked: () => paperState.read().scenarioLocked, killRevision: () => paperState.read().killRevision });
setInterval(() => { runResearchedBuys().catch(error => console.error(`Research buy scheduler failed: ${error.message}`)); }, 60000);

const runPaper = createPaperRunner({ state: paperState, getClient: () => client, decide: paperDecision });
setInterval(() => { runPaper().catch(error => console.error(`Paper scheduler failed: ${error.message}`)); }, 60_000);
const runAutomatic = createAutomaticRunner({
  state: automaticState, getClient: () => client, readBuys: () => readBuyLedger(buyLedgerPath),
  buy: submitDashboardBuy, isLocked: () => paperState.read().scenarioLocked, killRevision: () => paperState.read().killRevision,
  withLock: scheduledEquityLock,
  allowHarvest: false,
  sell: async (account, symbol, quantity, guard) => {
    guard();
    const currentClient = client;
    const callTool = guardOrderSubmission(paperState, (name, args) => {
      guard();
      if (client !== currentClient) throw new Error("Connection changed; automatic gain sell blocked.");
      return currentClient.callTool({ name, arguments: args });
    });
    return unpack(await callTool("place_equity_order", { account_number: account, symbol, quantity,
      side: "sell", type: "market", time_in_force: "gfd", market_hours: "regular_hours", ref_id: randomUUID() }));
  },
});
setInterval(() => { runAutomatic().catch(error => console.error(`Automatic scheduler failed: ${error.message}`)); }, 60000);
let autoBotLastRun = 0;
async function runAutoBot() {
  autoBotLastRun = Date.now();
  return runAutoBotCycle({
    state: autoBotState,
    research: async ({ count, horizon, risk }) => {
      const out = await researchStocks({ count, horizon, risk }, { provider: researchProviderId() });
      return out?.research?.picks ?? [];
    },
    buy: (symbol, dollars) => submitDashboardBuy(symbol, dollars, null, undefined, undefined),
    history: async symbol => {
      if (!client) throw new Error("Connect Robinhood first.");
      const lookback = Math.max(30, autoBotState.read().dipLookbackDays + 10);
      const data = unpack(await client.callTool({
        name: "get_equity_historicals",
        arguments: { symbols: [symbol], interval: "day", bounds: "regular",
          start_time: new Date(Date.now() - lookback * 86400000).toISOString() },
      }));
      return data?.results?.find(row => row.symbol === symbol)?.bars ?? [];
    },
    isLocked: () => paperState.read().scenarioLocked,
    log: message => console.log(message),
  });
}
setInterval(() => {
  const caps = autoBotState.read();
  if (!caps.enabled || !client) return;
  if (Date.now() - autoBotLastRun < caps.intervalMinutes * 60000) return;
  runAutoBot().catch(error => console.error(`Auto bot cycle failed: ${error.message}`));
}, 60_000);
setInterval(() => { if (client) refreshProfitJournal().catch(error => console.error(`Profitable sales refresh failed: ${error.message}`)); }, 15 * 60000);

const marketScanner = createMarketScanner({ callTool: (name, args) => client.callTool({ name, arguments: args }) });

const stockCache = new Map();
const KEEP_FIELDS = [
  "description", "ceo", "headquarters_city", "headquarters_state", "sector", "industry", "num_employees",
  "year_founded", "market_cap", "pe_ratio", "high_52_weeks", "low_52_weeks", "average_volume_30_days", "dividend_yield",
];
// One stock's details for the stock window: company facts plus 1-hour, 24-hour, and 7-day price series.
async function loadStock(symbol) {
  const hit = stockCache.get(symbol);
  if (hit && Date.now() - hit.at < 60_000) return hit.data;
  const callTool = (name, args) => client.callTool({ name, arguments: args });
  const now = Date.now();
  const toPoints = (bars) => (bars ?? [])
    .filter((bar) => !bar.interpolated && Number(bar.close_price) > 0)
    .map((bar) => ({ t: Date.parse(bar.begins_at), open: Number(bar.open_price), close: Number(bar.close_price) }))
    .filter((point) => Number.isFinite(point.t));
  const minutes = unpack(await callTool("get_equity_historicals", {
    symbols: [symbol], interval: "5minute", bounds: "extended", start_time: new Date(now - 86_400_000).toISOString(),
  }));
  const hours = unpack(await callTool("get_equity_historicals", {
    symbols: [symbol], interval: "hour", bounds: "extended", start_time: new Date(now - 7 * 86_400_000).toISOString(),
  }));
  const fiveMinute = toPoints(minutes.results?.[0]?.bars);
  let company = null;
  try {
    const fundamentals = unpack(await callTool("get_equity_fundamentals", { symbols: [symbol] }));
    const raw = fundamentals.results?.[0];
    if (raw) company = Object.fromEntries(KEEP_FIELDS.map((field) => [field, raw[field] ?? null]));
  } catch {
    company = null;
  }
  const data = {
    symbol,
    price: fiveMinute.at(-1)?.close ?? null,
    series: {
      "1h": fiveMinute.filter((point) => point.t >= now - 3_600_000),
      "24h": fiveMinute,
      "7d": toPoints(hours.results?.[0]?.bars),
    },
    company,
    fetchedAt: new Date(now).toISOString(),
  };
  stockCache.set(symbol, { at: now, data });
  return data;
}

const checkpointsPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "price-checkpoints.json");
// Each checkpoint is captured by the first movers check at or after its Eastern time, within 30 minutes.
const CHECKPOINTS = [
  { key: "open", label: "9:30 open", minutes: 9 * 60 + 30 },
  { key: "morning", label: "10 AM", minutes: 10 * 60 },
  { key: "noon", label: "Noon", minutes: 12 * 60 },
  { key: "afternoon", label: "2 PM", minutes: 14 * 60 },
  { key: "close", label: "4 PM close", minutes: 16 * 60 },
];
let checkpointStore = {};
readFile(checkpointsPath, "utf8").then((text) => {
  checkpointStore = JSON.parse(text);
}).catch(() => {});

function easternNow(now) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type).value;
  return {
    day: `${part("year")}-${part("month")}-${part("day")}`,
    minutes: Number(part("hour")) * 60 + Number(part("minute")),
  };
}

function recordCheckpoints(moves, now = new Date()) {
  const { day, minutes } = easternNow(now);
  const today = checkpointStore[day] ?? {};
  let changed = false;
  for (const checkpoint of CHECKPOINTS) {
    if (today[checkpoint.key] || minutes < checkpoint.minutes || minutes >= checkpoint.minutes + 30) continue;
    today[checkpoint.key] = {
      time: now.toISOString(),
      prices: Object.fromEntries(moves.map((stock) => [stock.symbol, stock.price])),
    };
    changed = true;
  }
  if (!changed) return;
  checkpointStore[day] = today;
  for (const key of Object.keys(checkpointStore).sort().slice(0, -5)) delete checkpointStore[key];
  mkdir(dirname(checkpointsPath), { recursive: true })
    .then(() => writeFile(checkpointsPath, JSON.stringify(checkpointStore)))
    .catch((error) => addLog(`Could not save price checkpoints: ${error.message}`));
}

function todaysCheckpoints(now = new Date()) {
  const today = checkpointStore[easternNow(now).day] ?? {};
  return CHECKPOINTS
    .filter((checkpoint) => today[checkpoint.key])
    .map((checkpoint) => ({ key: checkpoint.key, label: checkpoint.label, prices: today[checkpoint.key].prices }));
}

const historyPath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "history.json");
let accountHistory = [];
readFile(historyPath, "utf8").then((text) => {
  const saved = JSON.parse(text);
  accountHistory = Array.isArray(saved) ? saved : [];
}).catch(() => {});

// Saves one account-value point at most every 5 minutes, for the history chart.
function recordHistory(data) {
  if (typeof data.accountValue !== "number") return;
  const last = accountHistory.at(-1);
  if (last && Date.now() - last.t < 5 * 60_000) return;
  const gain = data.holdings.reduce((sum, stock) => sum + (typeof stock.gain === "number" ? stock.gain : 0), 0);
  accountHistory.push({ t: Date.now(), value: data.accountValue, gain });
  if (accountHistory.length > 2000) accountHistory.shift();
  mkdir(dirname(historyPath), { recursive: true })
    .then(() => writeFile(historyPath, JSON.stringify(accountHistory)))
    .catch((error) => addLog(`Could not save history: ${error.message}`));
}


function sessionValid(value) {
  const expires = publicSessions.get(value);
  if (expires === undefined) return false;
  if (expires < Date.now()) {
    publicSessions.delete(value);
    return false;
  }
  return true;
}

function cookieSession(request) {
  const raw = String(request.headers.cookie ?? "");
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== "orbit_session") continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

function isAuthorized(request) {
  const supplied = String(request.headers["x-dashboard-token"] ?? "");
  const actual = Buffer.from(supplied);
  const expected = Buffer.from(token);
  if (actual.length === expected.length && timingSafeEqual(actual, expected)) return true;
  if (sessionValid(supplied)) return true;
  return sessionValid(cookieSession(request));
}

function json(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

async function body(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 10_000) throw new Error("Message is too long.");
  }
  return JSON.parse(text);
}

let pendingAuthorization = null;

// When a public origin is configured the OAuth callback arrives on the dashboard's
// own port (through the reverse proxy) instead of a second loopback listener.
if (process.env.ORBIT_OAUTH_REDIRECT) {
  useExternalCallback((expectedState) => new Promise((resolve, reject) => {
    pendingAuthorization = { expectedState, resolve, reject };
  }));
}

function completeAuthorization(url, response) {
  const pending = pendingAuthorization;
  const text = (status, message) => response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  }).end(message);
  if (!pending) return text(400, "No authorization in progress.");
  if (!sameState(url.searchParams.get("state"), pending.expectedState)) {
    return text(400, "Authorization failed.");
  }
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.has("error")) {
    text(400, "Authorization failed. Return to the dashboard.");
    pending.reject(new Error("Robinhood authorization was not completed."));
    pendingAuthorization = null;
    return undefined;
  }
  text(200, "Authorization received. Return to the dashboard.");
  pending.resolve(code);
  pendingAuthorization = null;
  return undefined;
}

function beginConnection() {
  if (client || connecting) return;
  connecting = true;
  connectionError = null;
  authUrl = null;
  connect((url) => {
    if (url.protocol !== "https:" ||
        !(url.hostname === "robinhood.com" || url.hostname.endsWith(".robinhood.com"))) {
      throw new Error("Unexpected Robinhood authorization address.");
    }
    authUrl = url.toString();
  }).then((connected) => {
    client = connected;
    refreshProfitJournal().catch(error => console.error(`Profitable sales refresh failed: ${error.message}`));
    checkNow();
    runPaper().catch(error => console.error(`Paper scheduler failed: ${error.message}`));
  }).catch((error) => {
    console.error(`Robinhood connection failed: ${error.message}`);
    connectionError = "Robinhood connection failed. Check the terminal, then try again.";
  }).finally(() => {
    authUrl = null;
    connecting = false;
  });
}

server = createServer(async (request, response) => {
  const host = `127.0.0.1:${server.address().port}`;
  const origin = request.headers.origin;
  const hostAllowed = request.headers.host === host || (publicHost !== null && request.headers.host === publicHost) ||
    allowedHosts.includes(String(request.headers.host || "").toLowerCase());
  const forwardedHost = String(request.headers["x-forwarded-host"] ?? "").split(",")[0].trim().toLowerCase();
  const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() || "https";
  const originAllowed = !origin || origin === `http://${host}` || (publicHost !== null && origin === `https://${publicHost}`) ||
    allowedHosts.some((entry) => origin === `http://${entry}`) ||
    publicOrigins.includes(String(origin).toLowerCase()) ||
    (forwardedHost !== "" && String(origin).toLowerCase() === `${forwardedProto}://${forwardedHost}`);
  if (!hostAllowed || !originAllowed) {
    return json(response, 403, { error: "Access denied." });
  }
  const url = new URL(request.url, `http://${host}`);
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
    });
    response.end(html);
    return;
  }
  try {
    if (request.method === "GET" && url.pathname === "/callback") {
      return completeAuthorization(url, response);
    }
    if (request.method === "GET" && url.pathname === "/api/config") {
      return json(response, 200, { publicMode: passwordLogin });
    }
    if (request.method === "GET" && url.pathname === "/api/session") {
      return json(response, 200, { authenticated: isAuthorized(request), publicMode: passwordLogin });
    }
    if (request.method === "POST" && url.pathname === "/api/login") {
      if (!passwordLogin) return json(response, 404, { error: "Not found." });
      if (Date.now() < loginLock.until) {
        return json(response, 429, { error: "Too many wrong passwords. Wait 15 minutes and try again." });
      }
      const input = await body(request);
      const supplied = createHash("sha256").update(String(input.password ?? "")).digest();
      if (!timingSafeEqual(supplied, passwordDigest)) {
        loginLock.failures += 1;
        if (loginLock.failures >= 5) {
          loginLock.failures = 0;
          loginLock.until = Date.now() + 15 * 60_000;
        }
        return json(response, 401, { error: "Wrong password." });
      }
      loginLock.failures = 0;
      const session = randomBytes(32).toString("hex");
      publicSessions.set(session, Date.now() + SESSION_MS);
      const secure = /^https$/i.test(String(request.headers["x-forwarded-proto"] ?? "")) ? "; Secure" : "";
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Set-Cookie": `orbit_session=${session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure}`,
      });
      return response.end(JSON.stringify({ token: session }));
    }
  } catch (error) {
    return json(response, 400, { error: "Could not read the sign-in request." });
  }
  if (!isAuthorized(request)) return json(response, 403, { error: "Access denied." });
  try {
    if (url.pathname === "/api/researched-buy/research/stop" && request.method === "POST") {
      const input = await body(request);
      try {
        refreshResearchedBuys.stop(input?.runId);
        return json(response, 200, { stopping: true });
      } catch (error) {
        return json(response, 409, { error: error.message });
      }
    }
    if (researchRecoveryBusy && request.method !== "GET" &&
        (url.pathname.startsWith("/api/researched-buy") || url.pathname === "/api/ai-provider")) {
      return json(response, 409, { error: "Research lock recovery is in progress. Wait before changing buying or starting research." });
    }
    if (aiSettingsBusy && request.method !== "GET" &&
        (url.pathname === "/api/assistant" || url.pathname === "/api/ai-sell-review" || url.pathname.startsWith("/api/ai-sell") || url.pathname.startsWith("/api/paper") ||
         url.pathname.startsWith("/api/researched-buy") || url.pathname === "/api/ai-provider")) {
      return json(response, 409, { error: "AI settings are being saved. Wait before starting research or AI trading." });
    }
    if (url.pathname === "/api/ai-provider" && request.method === "GET") return json(response, 200, aiProviderInfo());
    if (url.pathname === "/api/ai-provider" && request.method === "POST") {
      if (assistantBusy || paperReviewBusy || researchedBuyState.read().buyEnabled || paperState.read().enabled || aiSellState.read().enabled || runAISell.status().busy) {
        return json(response, 409, { error: "Turn researched buying, AI selling and paper trading OFF and wait for AI requests to finish before changing AI settings." });
      }
      aiSettingsBusy = true;
      let input;
      try {
        input = await body(request);
        return json(response, 200, await withAutomationLock(
          researchLockPath,
          () => saveAISettings(input)));
      } catch (error) {
        return json(response, 409, { error: error instanceof SyntaxError ? "Could not read the AI settings request. No key was returned." : error.message });
      } finally {
        if (input && typeof input === "object") input.key = "";
        aiSettingsBusy = false;
      }
    }
    if (["/api/profitable-sales", "/api/sales-journal"].includes(url.pathname) && request.method === "GET") {
      return json(response, 200, { ...profitJournal.read({ all: url.pathname === "/api/sales-journal" }), connected: Boolean(client),
        syncing: Boolean(profitSyncPromise), error: profitSyncError });
    }
    if (url.pathname === "/api/profitable-sales/refresh" && request.method === "POST") {
      try { return json(response, 200, await refreshProfitJournal()); }
      catch (error) { console.error(`Profitable sales refresh failed: ${error.message}`); return json(response, 409, { error: error.message }); }
    }
    if (url.pathname === "/api/research-lock" && request.method === "GET") {
      const lock = await researchLockStatus(researchLockPath);
      return json(response, 200, { lock, supported: process.platform === "win32",
        buyEnabled: researchedBuyState.read().buyEnabled });
    }
    if (url.pathname === "/api/research-lock/recover" && request.method === "POST") {
      if (researchRecoveryBusy) return json(response, 409, { error: "Research lock recovery is already running." });
      researchRecoveryBusy = true;
      try {
        const input = await body(request);
        if (process.platform !== "win32") throw new Error("Button recovery is available on Windows only. On servers, stop all instances and inspect the lock manually.");
        if (input?.confirmed !== true || input?.reviewedBroker !== true || input?.closedOthers !== true) {
          throw new Error("Confirm you checked Robinhood and closed all other Orbit instances.");
        }
        if (researchedBuyState.read().buyEnabled) throw new Error("Turn researched buying OFF before recovering its lock.");
        if (aiSettingsBusy) throw new Error("Wait for AI settings to finish before recovering the research lock.");
        const result = await quarantineResearchLock(researchLockPath, input.expected);
        return json(response, 200, result);
      } catch (error) {
        return json(response, 409, { error: error instanceof SyntaxError ? "Invalid recovery request." : error.message });
      } finally { researchRecoveryBusy = false; }
    }
    if (url.pathname === "/api/auto-bot" && request.method === "GET") {
      const today = autoBotState.spentToday(new Date());
      return json(response, 200, {
        caps: autoBotState.read(), spentCents: today.spentCents, trades: today.trades,
        log: autoBotState.recent(30), connected: Boolean(client), locked: paperState.read().scenarioLocked,
        marketOpen: regularHoursOpen(new Date()),
      });
    }
    if (url.pathname === "/api/auto-bot" && request.method === "POST") {
      const input = await body(request);
      try {
        autoBotState.save(input?.caps ?? {});
        autoBotState.message("Caps saved. No orders placed.");
        return json(response, 200, { caps: autoBotState.read() });
      } catch (error) {
        return json(response, 400, { error: error.message });
      }
    }
    if (url.pathname === "/api/auto-bot/run" && request.method === "POST") {
      try {
        const result = await runAutoBot();
        return json(response, 200, { result, caps: autoBotState.read(), log: autoBotState.recent(10) });
      } catch (error) {
        return json(response, 400, { error: error.message });
      }
    }
    if (url.pathname === "/api/researched-buy" && request.method === "GET") {
      const { account, ...state } = researchedBuyState.read();
      return json(response, 200, { ...state, research: researchedBuyState.researchStatus(), sectors: RESEARCH_SECTORS,
        researchRunning: refreshResearchedBuys.isRunning(), researchRun: refreshResearchedBuys.runStatus(),
        buySchedule: researchedBuyState.buySchedule(new Date()),
        researchProvider: aiProviderInfo(researchProviderId()),
        buyBudget: researchedBuyState.buyBudget(dayKey(new Date()), account), journal: researchedBuyState.journal(),
        connected: Boolean(client), marketOpen: regularHoursOpen(new Date()), locked: paperState.read().scenarioLocked });
    }
    if (url.pathname === "/api/researched-buy" && request.method === "POST") {
      const input = await body(request);
      try {
        if (researchRecoveryBusy) throw new Error("Wait for research lock recovery to finish.");
        if (input?.kind === "buy" && input.enabled === true && input.expectedRevision !== undefined &&
            (!Number.isSafeInteger(input.expectedRevision) || researchedBuyState.read().revision !== input.expectedRevision)) {
          throw new Error("Research-buy settings changed; review them and start again.");
        }
        let account;
        if (input?.enabled === true) {
          if (input.confirmed !== true) throw new Error("Confirm autonomous real-money researched buys AND paid OpenAI research.");
          const researchProvider = aiProviderInfo(researchProviderId());
          if (!researchProvider.keyConfigured) throw new Error(`Save an ${researchProvider.name} API key in AI Settings before enabling researched buying.`);
          if (!client || paperState.read().scenarioLocked) throw new Error("Connect Robinhood and re-arm the kill switch before enabling researched buys.");
          const currentClient = client, killEpoch = paperState.read().killRevision;
          const data = unpack(await currentClient.callTool({ name: "get_accounts", arguments: {} }));
          const eligible = Array.isArray(data.accounts) ? data.accounts.filter(item => item.agentic_allowed === true) : [];
          if (paperState.read().scenarioLocked || paperState.read().killRevision !== killEpoch) {
            throw new Error("The kill switch changed; re-arm and review before enabling researched buys.");
          }
          if (client !== currentClient || eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) {
            throw new Error("Cannot verify one eligible researched-buy account.");
          }
          account = eligible[0].account_number;
        }
        if (researchRecoveryBusy) throw new Error("Wait for research lock recovery to finish.");
        if (input?.kind === "buy" && input.enabled === true && input.expectedRevision !== undefined &&
            researchedBuyState.read().revision !== input.expectedRevision) {
          throw new Error("Research-buy settings changed; review them and start again.");
        }
        if (input?.kind === "buy" && input.enabled === true && input.expectedRevision !== undefined) {
          const research = researchedBuyState.researchStatus(), rules = researchedBuyState.read().rules;
          const needed = rules.allowPartialBatch ? 1 : Math.round(rules.batchDollars * 100) / Math.round(rules.perStockDollars * 100);
          if (!research.usable || typeof input.expectedResearchAt !== "string" ||
              research.pool?.researchedAt !== input.expectedResearchAt || research.pool.candidates.length < needed) {
            throw new Error("Research changed, expired or has too few eligible stocks; automatic buying remains OFF.");
          }
        }
        const result = researchedBuyState.update(input, account, input?.confirmed);
        if (input.kind === "buy" && input.enabled === true) {
          setImmediate(() => { runResearchedBuys().catch(error => console.error(`Research buy scheduler failed: ${error.message}`)); });
        }
        return json(response, 200, { buyEnabled: result.buyEnabled });
      } catch (error) {
        console.error(`Research buy settings failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/researched-buy/research" && request.method === "POST") {
      const input = await body(request);
      if (researchRecoveryBusy) return json(response, 409, { error: "Wait for research lock recovery to finish." });
      if (input?.confirmed !== true) return json(response, 409, { error: "Confirm potentially paid OpenAI web research. This button does not submit buys." });
      try { return json(response, 200, await refreshResearchedBuys(true)); }
      catch (error) {
        console.error(`Researched stock refresh failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/researched-buy/one-off" && request.method === "POST") {
      const input = await body(request);
      if (input?.confirmed !== true || !Number.isSafeInteger(input.expectedRevision) || typeof input.expectedResearchAt !== "string") {
        return json(response, 400, { error: "Confirm one real researched buy batch and review the current saved rules and research." });
      }
      if (refreshResearchedBuys.isRunning() || researchRecoveryBusy || aiSettingsBusy) {
        return json(response, 409, { error: "Wait for research or settings changes to finish before a one-off buy." });
      }
      try { return json(response, 200, await runResearchedBuys(input)); }
      catch (error) {
        console.error(`One-off researched buy failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/automatic" && request.method === "GET") {
      const state = automaticState.read();
      const { account, ...publicState } = state;
      return json(response, 200, { ...publicState, orderPlan: automaticOrderPlan(state.rules), journal: automaticState.journal(),
        buyBudget: automaticState.buyBudget(dayKey(new Date()), state.account),
        budgetRecovery: automaticState.budgetRecovery(dayKey(new Date()), state.account),
        snapshot: automaticState.snapshot(),
        connected: Boolean(client), marketOpen: regularHoursOpen(new Date()), locked: paperState.read().scenarioLocked });
    }
    if (url.pathname === "/api/automatic/check-status" && request.method === "POST") {
      try {
        if (!client) throw new Error("Connect Robinhood before checking funds and status.");
        const result = await withAutomationLock(automationLockPath, () => withBuyLedger(buyLedgerPath, ledger =>
          refreshAutomaticStatus({ state: automaticState, getClient: () => client, readBuys: async () => ledger,
            isLocked: () => paperState.read().scenarioLocked })));
        return json(response, 200, result);
      } catch (error) {
        console.error(`Manual automatic status check failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/ui-panels" && ["GET", "PUT"].includes(request.method)) {
      const input = request.method === "PUT" ? await body(request) : null;
      if (request.method === "PUT" && !validPanelPreferences(input?.panels)) return json(response, 400, { error: "Panel preferences must contain known section IDs and ON/OFF values." });
      await mkdir(dirname(alertsPath), { recursive: true });
      const db = new DatabaseSync(alertsPath, { timeout: 1000 });
      try {
        db.exec("CREATE TABLE IF NOT EXISTS dashboard_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
        if (input) db.prepare("INSERT INTO dashboard_settings VALUES('ui-panels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(JSON.stringify(input.panels));
        const row = db.prepare("SELECT value FROM dashboard_settings WHERE key='ui-panels'").get();
        const panels = row ? JSON.parse(row.value) : {};
        if (!validPanelPreferences(panels)) throw new Error("Saved panel preferences are invalid.");
        return json(response, 200, { panels });
      } finally { db.close(); }
    }
    if (url.pathname === "/api/automatic" && request.method === "POST") {
      const input = await body(request);
      if (["harvest", "harvest-rules", "rules"].includes(input?.kind)) return json(response, 409, { error: "Auto Gain Sell has been removed and cannot be enabled." });
      try {
        let account;
        if (input?.enabled === true) {
          if (!client || paperState.read().scenarioLocked) throw new Error("Connect Robinhood and re-arm the global lock before enabling a real autonomous bot.");
          if (input.confirmed !== true) throw new Error("Explicitly confirm autonomous real-money trading.");
          const data = unpack(await client.callTool({ name: "get_accounts", arguments: {} }));
          const eligible = Array.isArray(data.accounts) ? data.accounts.filter(item => item.agentic_allowed === true) : [];
          if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) throw new Error("Cannot identify one eligible automatic trading account.");
          account = eligible[0].account_number;
        }
        const state = automaticState.update(input, account, input?.confirmed);
        return json(response, 200, { buyEnabled: state.buyEnabled, harvestEnabled: state.harvestEnabled });
      } catch (error) { console.error(`Automatic settings failed: ${error.message}`); return json(response, 409, { error: error.message }); }
    }
    if (url.pathname === "/api/automatic/reconcile-budget" && request.method === "POST") {
      const input = await body(request);
      if (input?.confirmed !== true) return json(response, 409, { error: "Confirm reconciliation of earlier submitted auto-buy requests." });
      try {
        if (!client) throw new Error("Connect Robinhood before verifying the account for budget reconciliation.");
        const submissionClient = client, snapshot = automaticState.read();
        const result = await withAutomationLock(automationLockPath, () => withBuyLedger(buyLedgerPath, async ledger => {
          const data = unpack(await submissionClient.callTool({ name: "get_accounts", arguments: {} }));
          const eligible = Array.isArray(data.accounts) ? data.accounts.filter(account => account.agentic_allowed === true) : [];
          if (client !== submissionClient || eligible.length !== 1 || eligible[0].account_number !== snapshot.account) {
            throw new Error("Cannot verify the saved automatic-trading account; no budget amounts were changed.");
          }
          return automaticState.reconcileBuyBudget(snapshot, ledger, new Date(), true);
        }));
        return json(response, 200, result);
      } catch (error) {
        console.error(`Auto-buy budget reconciliation failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname.startsWith("/api/live-scenarios")) {
      try {
        if (url.pathname === "/api/live-scenarios" && request.method === "GET") {
          return json(response, 200, { ...liveScenarios.read(), scenarios: LIVE_SCENARIOS,
            locked: paperState.read().scenarioLocked, connected: Boolean(client),
            maxOrderDollars: MAX_BUY_DOLLARS, dailyCapDollars: DAILY_BUY_CAP });
        }
        if (url.pathname === "/api/live-scenarios" && request.method === "POST") {
          const input = await body(request);
          if (input?.action !== undefined && input.action !== "mode") return json(response, 400, { error: "Choose live mode or a template selection." });
          if (input?.action === "mode" && input.id !== undefined) return json(response, 400, { error: "Mode changes cannot select a template." });
          if (input?.id === "kill-switch") {
            if (input.confirmed !== true) return json(response, 400, { error: "Confirm the global trading lock." });
            paperState.selectScenario("kill-switch", true);
          }
          const state = input?.action === "mode" ? liveScenarios.setEnabled(input.enabled, input.confirmed)
            : liveScenarios.select(input?.id, input?.confirmed);
          return json(response, 200, state);
        }
        if (url.pathname === "/api/live-scenarios/preview" && request.method === "POST") {
          if (!client) return json(response, 409, { error: "Connect Robinhood before preparing a live order." });
          const input = await body(request);
          const currentClient = client;
          return json(response, 200, await liveScenarios.preview((name, args) => currentClient.callTool({ name, arguments: args }),
            input?.symbol, input?.dollars));
        }
        if (url.pathname === "/api/live-scenarios/submit" && request.method === "POST") {
          if (!client) return json(response, 409, { error: "Connect Robinhood before submitting a live order." });
          const input = await body(request);
          const currentClient = client;
          const result = await liveScenarios.submit((name, args) => currentClient.callTool({ name, arguments: args }),
            input?.id, input?.confirmed, submitDashboardBuy);
          return json(response, 200, { message: `Real buy request sent for ${result.symbol}. Check Robinhood for status or approval; do not retry an unclear result.` });
        }
        return json(response, 404, { error: "Live scenario endpoint not found." });
      } catch (error) {
        console.error(`Live scenario request failed: ${error.message}`);
        return json(response, 400, { error: error.message });
      }
    }
    if (url.pathname === "/api/paper/sequence" && request.method === "POST") {
      const input = await body(request);
      try {
        if (input?.action === "build") return json(response, 200, { sequence: paperState.buildSequence() });
        if (input?.action === "start") {
          const state = paperState.enableSequence(input.confirmed);
          return json(response, 200, { enabled: state.enabled, sequenceEnabled: state.sequenceEnabled });
        }
        return json(response, 400, { error: "Choose build or start for the paper sequence." });
      } catch (error) {
        console.error(`Orbit sequence failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (["/api/paper/reset", "/api/paper/full-control", "/api/paper/recheck-hold"].includes(url.pathname) && request.method === "POST") {
      const input = await body(request);
      try {
        const state = url.pathname.endsWith("/reset") ? paperState.reset(input?.confirmed)
          : url.pathname.endsWith("/recheck-hold") ? paperState.recheckHold(input?.confirmed)
          : paperState.enableFullControl(input?.confirmed);
        if (state.enabled) runPaper().catch(error => console.error(`Paper scheduler failed: ${error.message}`));
        return json(response, 200, { enabled: state.enabled, cashCents: state.cashCents, fullFunds: state.fullFunds });
      } catch (error) {
        console.error(`Paper account change failed: ${error.message}`);
        return json(response, 409, { error: error.message });
      }
    }
    if (url.pathname === "/api/paper" && request.method === "GET") {
      paperState.markInterrupted(new Date());
      const state = paperState.read();
      let quotes = null, quoteError = null;
      const option = paperState.scenarioRuntime("options-income").option;
      if (client && (state.positions.length || option)) {
        try { quotes = await paperQuotes(client, () => new Date(), [...new Set([...state.positions.map(position => position.symbol), ...(option ? ["KO"] : [])])]); } catch (error) { quoteError = error.message; }
      }
      const optionMarkCents = option && quotes?.KO ? Math.ceil(optionMid(quotes.KO.price, option.strike,
        Math.max(0, (Date.parse(option.expiry) - Date.now()) / 86400000), option.volatility, option.type) * 10000) : option ? null : 0;
      return json(response, 200, { enabled: state.enabled, cashCents: state.cashCents, fullFunds: state.fullFunds,
        sequence: state.sequence, sequenceEnabled: state.sequenceEnabled,
        positions: state.positions, journal: paperState.journal(), quotes, quoteError, realizedCents: paperState.realizedCents(),
        connected: Boolean(client), marketOpen: regularHoursOpen(new Date()),
        selectedScenario: state.selectedScenario, scenarioLocked: state.scenarioLocked, dca: state.dca, trend: state.trend, mean: state.mean,
        runtime: state.selectedScenario ? paperState.scenarioRuntime(state.selectedScenario) : null, option, optionMarkCents,
        dailyStatus: paperState.dailyStatus(paperDay(new Date())), dailyDecision: paperState.dailyDecision(paperDay(new Date())) });
    }
    if (url.pathname === "/api/paper/liquidate" && request.method === "POST") {
      const input = await body(request);
      if (input?.confirmed !== true) return json(response, 400, { error: "Confirm selling the fictional paper holdings." });
      if (!client) return json(response, 409, { error: "Connect market data before paper liquidation." });
      try {
        const snapshot = paperState.setEnabled(false);
        const quotes = snapshot.positions.length ? await paperQuotes(client, () => new Date(), snapshot.positions.map(position => position.symbol)) : {};
        const result = paperState.liquidateHoldings(snapshot.revision, quotes, true);
        return json(response, 200, { sold: result.sold, cashCents: result.cashCents, enabled: result.enabled });
      } catch (error) { return json(response, 409, { error: error.message }); }
    }
    if (url.pathname === "/api/paper/funds" && request.method === "POST") {
      const input = await body(request);
      try {
        const state = paperState.setFullFunds(input?.enabled, input?.confirmed);
        return json(response, 200, { fullFunds: state.fullFunds, enabled: state.enabled });
      } catch (error) { return json(response, 409, { error: error.message }); }
    }
    if (url.pathname === "/api/paper/review" && request.method === "POST") {
      const input = await body(request);
      if (input?.confirmed !== true) return json(response, 400, { error: "Confirm sending the fictional journal to your configured AI provider." });
      if (paperReviewBusy) return json(response, 409, { error: "A paper journal review is already running." });
      paperReviewBusy = true;
      try {
        const context = paperReviewContext(paperState.read(), paperState.journal(), paperState.realizedCents());
        const reply = await reviewPaperJournal(context);
        return json(response, 200, { reply });
      } finally { paperReviewBusy = false; }
    }
    if (url.pathname === "/api/paper" && request.method === "POST") {
      const input = await body(request);
      if (typeof input?.enabled !== "boolean") return json(response, 400, { error: "Choose on or off." });
      let state;
      try { state = paperState.setEnabled(input.enabled); }
      catch (error) { return json(response, 409, { error: error.message }); }
      if (state.enabled) runPaper().catch(error => console.error(`Paper scheduler failed: ${error.message}`));
      return json(response, 200, { enabled: state.enabled });
    }
    if (url.pathname === "/api/scenarios" && request.method === "GET") {
      const state = paperState.read();
      const current = TRADING_SCENARIOS.find(item => item.id === state.selectedScenario);
      const strategyLabels = Object.keys(current?.parameters.strategy ?? {}).map(key => key.replace(/([A-Z])/g, " $1").replace(/^./, char => char.toUpperCase()));
      return json(response, 200, { scenarios: TRADING_SCENARIOS, selected: state.selectedScenario, locked: state.scenarioLocked,
        paperEnabled: state.enabled, fullFunds: state.fullFunds, cashCents: state.cashCents,
        explanations: Object.fromEntries(["Position cap", "Stop loss", "Trailing stop", "Max spread", "Shorting", "Options",
          "Leverage cap", "Rebalance", "Risk per trade", "Daily loss cap", "Drawdown pause", "Fee assumption", "Slippage assumption", ...strategyLabels]
          .map(label => [label, guardrailExplanation(label, current?.risk ?? "Moderate")])),
        gridBand: state.gridBand, dca: state.dca, trend: state.trend, mean: state.mean, sequenceEnabled: state.sequenceEnabled,
        runtime: state.selectedScenario ? paperState.scenarioRuntime(state.selectedScenario) : null });
    }
    if (url.pathname === "/api/scenarios" && request.method === "POST") {
      const input = await body(request);
      if (input?.cancelEquity !== undefined && typeof input.cancelEquity !== "boolean") {
        return json(response, 400, { error: "Choose whether to cancel open equity orders." });
      }
      if (input?.cancelEquity === true && (input.id !== "kill-switch" || input.action !== undefined || input.confirmCancelEquity !== true)) {
        return json(response, 400, { error: "Confirm cancellation of open equity orders with the kill switch." });
      }
      let lockApplied = false;
      try {
        const wasLocked = paperState.read().scenarioLocked;
        const state = input?.action === "rearm" ? paperState.rearmScenario()
          : input?.action === "grid-band" ? paperState.setGridBand(input.lower, input.upper)
          : paperState.selectScenario(input?.id, input?.confirmed);
        lockApplied = state.scenarioLocked;
        if (state.scenarioLocked || (input?.action === "rearm" && wasLocked)) liveScenarios.setEnabled(false, false);
        let cancellation = null;
        if (input?.cancelEquity === true) {
          if (!client) throw new Error("Kill switch is locked, but Robinhood is disconnected; no equity cancellations were sent.");
          cancellation = await cancelOpenEquityOrders(
            (name, args) => client.callTool({ name, arguments: args }),
            () => {
              const current = paperState.read();
              return current.scenarioLocked && current.killRevision === state.killRevision;
            },
          );
        }
        return json(response, 200, { selected: state.selectedScenario, locked: state.scenarioLocked, paperEnabled: state.enabled, cancellation });
      } catch (error) {
        return json(response, 400, { error: `${input?.cancelEquity === true && lockApplied ? "Kill switch was activated; verify current lock status. " : ""}${error.message}` });
      }
    }
    if (url.pathname === "/api/layout" && ["GET", "PUT"].includes(request.method)) {
      const input = request.method === "PUT" ? await body(request) : null;
      if (request.method === "PUT" && !validLayout(input?.layout)) {
        return json(response, 400, { error: "The layout must contain every dashboard section exactly once in a supported area." });
      }
      await mkdir(dirname(alertsPath), { recursive: true });
      const db = new DatabaseSync(alertsPath, { timeout: 1000 });
      try {
        db.exec("CREATE TABLE IF NOT EXISTS dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        if (request.method === "PUT") {
          db.prepare("INSERT INTO dashboard_settings(key, value) VALUES ('layout', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run(JSON.stringify(input.layout));
        }
        const row = db.prepare("SELECT value FROM dashboard_settings WHERE key = 'layout'").get();
        const layout = row ? normalizeLayout(JSON.parse(row.value)) : null;
        if (row && !layout) throw new Error("Saved dashboard layout is invalid.");
        return json(response, 200, { layout });
      } finally {
        db.close();
      }
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
      return json(response, 200, { connected: Boolean(client), connecting, authUrl, error: connectionError });
    }
    if (request.method === "POST" && url.pathname === "/api/connect") {
      beginConnection();
      return json(response, 202, { started: true });
    }
    if (url.pathname === "/api/ai-sell" && request.method === "GET") {
      const { account, ...config } = aiSellState.read();
      return json(response, 200, { ...config, ...runAISell.status(), connected: Boolean(client),
        marketOpen: regularHoursOpen(new Date()), locked: paperState.read().scenarioLocked,
        keyConfigured: aiProviderInfo("openai").keyConfigured,
        usage: aiSellState.dailyDollarUsage(autoSellDay(new Date()), account), log: aiSellLog });
    }
    if (url.pathname === "/api/ai-sell/acknowledge" && request.method === "POST") {
      const input = await body(request);
      try { runAISell.acknowledge(input?.confirmed === true && input?.reviewedBroker === true); return json(response, 200, { ok: true }); }
      catch (error) { return json(response, 409, { error: error.message }); }
    }
    if (url.pathname === "/api/ai-sell" && request.method === "POST") {
      const input = await body(request);
      if (typeof input?.enabled !== "boolean") return json(response, 400, { error: "Choose ON or OFF." });
      if (!input.enabled) {
        aiSellState.update({ enabled: false });
        return json(response, 200, { enabled: false });
      }
      const cents = Math.round(input.dailySellCapDollars * 100);
      const useContext = input.useContext === true;
      if (input.confirmed !== true || input.privacyConfirmed !== true ||
          (input.skipUnusableQuotes !== undefined && typeof input.skipUnusableQuotes !== "boolean") ||
          (input.skipUnusableQuotes === true && input.quotePolicyConfirmed !== true) ||
          (input.useContext !== undefined && typeof input.useContext !== "boolean") ||
          (useContext && (input.contextConfirmed !== true || typeof input.goal !== "string" ||
            !input.goal.trim() || input.goal.length > 500)) ||
          typeof input.dailySellCapDollars !== "number" || !Number.isSafeInteger(cents) || cents < 1 ||
          cents > 100000000 || Math.abs(input.dailySellCapDollars * 100 - cents) > 1e-8 ||
          !Number.isInteger(input.dailyOrderCap) || input.dailyOrderCap < 1 || input.dailyOrderCap > 10) {
        return json(response, 400, { error: "Confirm the real-money, privacy and selected quote-policy warnings, enter positive caps, and confirm any goal and news research." });
      }
      const config = aiSellState.read(), killEpoch = paperState.read().killRevision;
      if (config.enabled || runAISell.status().busy) {
        return json(response, 409, { error: "Turn AI selling OFF and wait for its current check before changing settings." });
      }
      if (!client || paperState.read().scenarioLocked || !aiProviderInfo("openai").keyConfigured || runAISell.status().pending) {
        return json(response, 409, { error: "Connect Robinhood, configure OpenAI, re-arm trading and resolve any unclear AI sell before enabling." });
      }
      const sellClient = client;
      const accounts = unpack(await sellClient.callTool({ name: "get_accounts", arguments: {} }));
      const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(item => item.agentic_allowed === true) : [];
      if (client !== sellClient || paperState.read().scenarioLocked || paperState.read().killRevision !== killEpoch ||
          runAISell.status().pending || eligible.length !== 1 ||
          typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) {
        return json(response, 409, { error: "Cannot verify the connected account; AI selling was not enabled." });
      }
      try {
        aiSellState.update({ enabled: true, account: eligible[0].account_number,
          dailyOrderCap: input.dailyOrderCap, dailyDollarCapCents: cents, expectedRevision: config.revision,
          goal: useContext ? input.goal.trim() : "", useNews: useContext, contextConfirmed: true,
          skipUnusableQuotes: input.skipUnusableQuotes, quotePolicyConfirmed: input.quotePolicyConfirmed });
      } catch (error) { return json(response, 409, { error: error.message }); }
      setImmediate(() => { runAISell().catch(error => console.error(`AI sell scheduler failed: ${error.message}`)); });
      return json(response, 200, { enabled: true });
    }
    if (request.method === "GET" && ["/api/autosell", "/api/autosell/daily"].includes(url.pathname)) {
      const sellState = url.pathname.endsWith("/daily") ? dailySellState : overallSellState;
      const autoSell = url.pathname.endsWith("/daily") ? dailyAutoSell : overallAutoSell;
      const config = sellState.read();
      const killLocked = paperState.read().scenarioLocked;
      return json(response, 200, {
        enabled: config.enabled,
        dailyOrderCap: config.dailyOrderCap,
        dailyOrdersUsed: sellState.dailyUsage(autoSellDay(new Date()), config.account),
        dailySellCapDollars: config.dailyDollarCapCents / 100,
        skipUnusableQuotes: config.skipUnusableQuotes,
        costBasisConfirmed: config.costBasisConfirmed,
        dailySellUsage: sellState.dailyDollarUsage(autoSellDay(new Date()), config.account),
        killLocked,
        connected: Boolean(client),
        error: autoSell.error,
        quoteWarning: autoSell.quoteWarning ?? null,
        marketOpen: regularHoursOpen(new Date()),
        limits: { takeProfitPct: config.limits.takeProfit * 100, stopLossPct: config.limits.stopLoss * 100 },
        log: autoSell.log,
      });
    }
    if (request.method === "POST" && ["/api/autosell", "/api/autosell/daily"].includes(url.pathname)) {
      const daily = url.pathname.endsWith("/daily");
      const sellState = daily ? dailySellState : overallSellState;
      const autoSell = daily ? dailyAutoSell : overallAutoSell;
      const log = daily ? addDailyLog : addLog;
      const input = await body(request);
      if (!input || (input.enabled !== undefined && typeof input.enabled !== "boolean") ||
          (input.skipUnusableQuotes !== undefined && typeof input.skipUnusableQuotes !== "boolean") ||
          (input.confirmCostBasis !== undefined && input.confirmCostBasis !== true) ||
          (input.enabled === undefined && input.takeProfitPct === undefined && input.stopLossPct === undefined && input.dailyOrderCap === undefined && input.dailySellCapDollars === undefined && input.skipUnusableQuotes === undefined && input.confirmCostBasis === undefined)) {
        return json(response, 400, { error: "Choose on or off, or provide valid limits." });
      }
      const savedQuotePolicy = sellState.read();
      if (input.confirmCostBasis === true && (!daily || input.confirmed !== true || input.costBasisConfirmation !== true)) {
        return json(response, 409, { error: "Confirm the new average-cost rule and its real-money risks." });
      }
      if (daily && input.enabled === true && !savedQuotePolicy.costBasisConfirmed && input.confirmCostBasis !== true) {
        return json(response, 409, { error: "Confirm the new average-cost rule before enabling Daily Auto Sell." });
      }
      if (input.skipUnusableQuotes !== undefined && input.skipUnusableQuotes !== savedQuotePolicy.skipUnusableQuotes &&
          (input.skipUnusableQuotes || savedQuotePolicy.enabled) && input.quotePolicyConfirmed !== true) {
        return json(response, 409, { error: "Confirm the quote policy change: skipped holdings are not protected, and other holdings can be sold for real money." });
      }
      if (input.enabled === true && !client) {
        return json(response, 409, { error: "Connect Robinhood before turning on auto-sell." });
      }
      if (input.enabled === true && paperState.read().scenarioLocked) {
        return json(response, 409, { error: "Trading is locked by the kill switch. Re-arm before enabling Auto Sell." });
      }
      if (daily && input.confirmed !== true && (input.enabled === true || (sellState.read().enabled &&
          (input.takeProfitPct !== undefined || input.stopLossPct !== undefined)))) {
        return json(response, 409, { error: "Confirm Daily Auto Sell real-money selling or changing its rules while ON." });
      }
      let limits;
      let dailyDollarCapCents;
      if (input.dailySellCapDollars !== undefined) {
        dailyDollarCapCents = Math.round(input.dailySellCapDollars * 100);
        if (typeof input.dailySellCapDollars !== "number" || !Number.isSafeInteger(dailyDollarCapCents) ||
            dailyDollarCapCents < 0 || dailyDollarCapCents > 100000000 ||
            Math.abs(input.dailySellCapDollars * 100 - dailyDollarCapCents) > 1e-8) {
          return json(response, 400, { error: "Daily estimated sell cap must be $0-$1,000,000 in exact cents; 0 means no extra dollar cap." });
        }
        const saved = sellState.read();
        if ((dailyDollarCapCents !== saved.dailyDollarCapCents || saved.dailyOrderCap !== 0) && saved.enabled && input.confirmed !== true) {
          return json(response, 409, { error: "Confirm changing Auto Sell's estimated daily dollar cap; it can block stop-loss sells and replaces the previous order-count cap." });
        }
      }
      if (input.dailyOrderCap !== undefined && (!Number.isSafeInteger(input.dailyOrderCap) || input.dailyOrderCap < 0 || input.dailyOrderCap > 1000)) {
        return json(response, 400, { error: "Daily order cap must be a whole number from 0 to 1000; 0 means no extra cap." });
      }
      if (input.dailyOrderCap !== undefined && input.dailyOrderCap !== sellState.read().dailyOrderCap && sellState.read().enabled && input.confirmed !== true) {
        return json(response, 409, { error: "Confirm changing the daily cap while Auto Sell is ON; it can block stop-loss sells." });
      }
      if (input.takeProfitPct !== undefined || input.stopLossPct !== undefined) {
        const savedLimits = sellState.read().limits;
        limits = {
          takeProfit: input.takeProfitPct === undefined ? savedLimits.takeProfit : Number(input.takeProfitPct) / 100,
          stopLoss: input.stopLossPct === undefined ? savedLimits.stopLoss : Number(input.stopLossPct) / 100,
        };
        if (!validSellLimits(limits)) {
          return json(response, 400, { error: "Max gain must be 0.1% to 500%, and max loss 0.1% to 99%." });
        }
      }
      let account;
      if (input.enabled === true) {
        const accounts = unpack(await client.callTool({ name: "get_accounts", arguments: {} }));
        const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(item => item.agentic_allowed === true) : [];
        if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) {
          return json(response, 409, { error: "Cannot identify one agentic account; auto-sell was not enabled." });
        }
        account = eligible[0].account_number;
      }
      const config = sellState.update({ enabled: input.enabled, account, limits,
        dailyOrderCap: dailyDollarCapCents === undefined ? input.dailyOrderCap : 0, dailyDollarCapCents,
        skipUnusableQuotes: input.skipUnusableQuotes, quotePolicyConfirmed: input.quotePolicyConfirmed,
        confirmCostBasis: input.confirmCostBasis, costBasisConfirmation: input.costBasisConfirmation });
      if (daily && input.confirmCostBasis === true && !savedQuotePolicy.costBasisConfirmed) {
        autoSell.error = null;
        log("Daily Auto Sell average-cost rule confirmed. If ON and connected, real sells may be requested.");
      }
      if (input.skipUnusableQuotes !== undefined && input.skipUnusableQuotes !== savedQuotePolicy.skipUnusableQuotes) {
        log(config.skipUnusableQuotes
          ? "Quote policy saved: after one retry, unusable quotes are skipped and those holdings are unprotected; other holdings may be sold."
          : "Quote policy saved: an unusable quote stops the entire check.");
      }
      if (input.enabled === false) { autoSell.error = null; autoSell.quoteWarning = null; }
      if (input.enabled !== undefined) log(config.enabled
        ? `Auto-sell ON and saved: sells at +${(config.limits.takeProfit * 100).toFixed(1)}% or -${(config.limits.stopLoss * 100).toFixed(1)}% vs average cost while connected during market hours.`
        : "Auto-sell OFF and saved: no new checks will submit sells. A request already in progress may still finish.");
      if (config.enabled) checkNow(daily ? "daily" : "overall");
      return json(response, 200, { enabled: config.enabled });
    }
    if (request.method === "POST" && url.pathname === "/api/command") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const input = await body(request);
      const command = parseCommand(input.text);
      if (command.error) return json(response, 400, { error: command.error });
      try {
        const result = await submitDashboardBuy(command.symbol, command.dollars);
        return json(response, 200, { ok: true, message: `Buy request sent for ${result.symbol}, about $${command.dollars.toFixed(2)}. Check Robinhood for its status or approval.` });
      } catch (error) {
        return json(response, 400, { error: error.message });
      }
    }
    if (request.method === "GET" && url.pathname === "/api/stock") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const symbol = (url.searchParams.get("symbol") ?? "").trim().toUpperCase();
      if (!/^[A-Z.]{1,6}$/.test(symbol)) return json(response, 400, { error: "Enter a ticker like NVDA." });
      try {
        return json(response, 200, await loadStock(symbol));
      } catch (error) {
        return json(response, 400, { error: `Could not load ${symbol}: ${error.message}` });
      }
    }
    if (request.method === "GET" && url.pathname === "/api/movers-scan") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const windowKey = url.searchParams.get("window") ?? "1h";
      if (!SCAN_WINDOWS[windowKey]) return json(response, 400, { error: "Choose 1h, 24h, or 1w." });
      try {
        return json(response, 200, { window: windowKey, label: SCAN_WINDOWS[windowKey].label, ...await marketScanner(windowKey) });
      } catch (error) {
        console.error(`Market scan failed: ${error.message}`);
        return json(response, 400, { error: `Market scan failed: ${error.message}` });
      }
    }
    if (request.method === "GET" && url.pathname === "/api/scan") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const mode = url.searchParams.get("mode") === "research" ? "research" : "crazy";
      const callTool = (name, args) => client.callTool({ name, arguments: args });
      const { stats } = await loadInsights(callTool);
      const movers = await loadMovers(callTool);
      const picks = candidatesFor(mode, stats, movers);
      const prices = await currentPrices(callTool, picks.map((stock) => stock.symbol)).catch(() => new Map());
      const buys = await readBuyLedger(buyLedgerPath);
      return json(response, 200, {
        mode,
        candidates: picks.map((stock) => ({ ...stock, currentPrice: prices.get(stock.symbol) ?? null })),
        buyDollars: BUY_DOLLARS,
        dailyCap: DAILY_BUY_CAP,
        spentToday: buys.day === new Date().toISOString().slice(0, 10) ? buys.spent : 0,
      });
    }
    if (request.method === "POST" && url.pathname === "/api/assistant") {
      if (assistantBusy) return json(response, 429, { error: "Another AI request is running. Try again when it finishes." });
      assistantBusy = true;
      try {
        const input = await body(request);
        return json(response, 200, input?.research === undefined
          ? await answerRequest(input?.text)
          : await researchStocks(input.research));
      } catch (error) {
        return json(response, 400, { error: error.message });
      } finally {
        assistantBusy = false;
      }
    }
    if (request.method === "POST" && url.pathname === "/api/ai-sell-review") {
      if (assistantBusy) return json(response, 429, { error: "Another AI request is running. Try again when it finishes." });
      assistantBusy = true;
      try {
        const input = await body(request);
        if (input?.confirmed !== true) return json(response, 400, { error: "Confirm sharing holding details and possible AI charges before requesting a review." });
        if (typeof input.goal !== "string" || !input.goal.trim() || input.goal.length > 500) {
          return json(response, 400, { error: "Describe your reason for reviewing sales in 1-500 characters." });
        }
        if (!client) return json(response, 409, { error: "Connect Robinhood first." });
        const reviewClient = client;
        const snapshot = await loadPortfolio((name, args) => reviewClient.callTool({ name, arguments: args }));
        if (client !== reviewClient) return json(response, 409, { error: "Robinhood connection changed; request a new review." });
        return json(response, 200, await reviewHoldingsForSale(snapshot, input.goal));
      } catch (error) {
        return json(response, 400, { error: error.message });
      } finally {
        assistantBusy = false;
      }
    }
    if (request.method === "GET" && url.pathname === "/api/random-buy-preview") {
      const count = Number(url.searchParams.get("count"));
      const dollars = Number(url.searchParams.get("dollars"));
      const preview = randomBuyPreview(count, dollars, await readBuyLedger(buyLedgerPath));
      if (preview.error) return json(response, 400, { error: preview.error });
      return json(response, 200, preview);
    }
    if (request.method === "GET" && url.pathname === "/api/buy-budget") {
      const state = await readBuyLedger(buyLedgerPath);
      const spent = state.day === dayKey(new Date()) ? state.spent : 0;
      return json(response, 200, { spent, cap: DAILY_BUY_CAP });
    }
    if (request.method === "POST" && url.pathname === "/api/buy") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const input = await body(request);
      if (typeof input.symbol !== "string") return json(response, 400, { error: "Choose a stock." });
      try {
        const result = await submitDashboardBuy(input.symbol.trim().toUpperCase(), input.dollars === undefined ? BUY_DOLLARS : input.dollars);
        return json(response, 200, { ok: true, symbol: result.symbol });
      } catch (error) {
        return json(response, 400, { error: error.message });
      }
    }
    if (request.method === "GET" && url.pathname === "/api/portfolio") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const data = await loadPortfolio((name, args) => client.callTool({ name, arguments: args }));
      recordHistory(data);
      return json(response, 200, data);
    }
    if (request.method === "GET" && url.pathname === "/api/history") {
      return json(response, 200, { points: accountHistory });
    }
    if (request.method === "GET" && url.pathname === "/api/quote") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const symbol = (url.searchParams.get("symbol") ?? "").toUpperCase();
      if (!/^[A-Z.]{1,6}$/.test(symbol)) return json(response, 400, { error: "Enter a ticker like NVDA." });
      const prices = await currentPrices((name, args) => client.callTool({ name, arguments: args }), [symbol]).catch(() => new Map());
      if (!prices.has(symbol)) return json(response, 404, { error: `No live price for ${symbol}.` });
      return json(response, 200, { symbol, price: prices.get(symbol) });
    }
    if (request.method === "GET" && url.pathname === "/api/insights") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const { stats, universeSize } = await loadInsights((name, args) => client.callTool({ name, arguments: args }));
      return json(response, 200, {
        bigSwings: biggestSwings(stats),
        universeSize,
        fetchedAt: new Date(insightCache.at).toISOString(),
      });
    }
    if (request.method === "GET" && url.pathname === "/api/movers") {
      if (!client) return json(response, 409, { error: "Connect Robinhood first." });
      const all = await loadMovers((name, args) => client.callTool({ name, arguments: args }));
      return json(response, 200, {
        movers: all.slice(0, 8),
        prices: Object.fromEntries(all.map((stock) => [stock.symbol, stock.price])),
        checkpoints: todaysCheckpoints(),
        fetchedAt: new Date(moversCache.at).toISOString(),
      });
    }
    if ((url.pathname === "/api/alerts" && ["GET", "POST", "DELETE"].includes(request.method)) ||
        (["/api/alerts/trigger", "/api/alerts/rearm"].includes(url.pathname) && request.method === "POST")) {
      const input = request.method === "GET" ? null : await body(request);
      if (url.pathname === "/api/alerts" && request.method === "POST" && (typeof input?.symbol !== "string" ||
          !/^[A-Z.]{1,6}$/.test(input.symbol) || !["above", "below"].includes(input.direction) ||
          !Number.isFinite(input.price) || input.price <= 0)) {
        return json(response, 400, { error: "Enter a ticker, a direction and a positive price." });
      }
      if ((request.method === "DELETE" || url.pathname !== "/api/alerts") &&
          (!Number.isSafeInteger(input?.id) || input.id < 1)) {
        return json(response, 400, { error: "Choose a valid alert." });
      }
      if (url.pathname === "/api/alerts/trigger" && (!Number.isFinite(input?.price) || input.price <= 0)) {
        return json(response, 400, { error: "A positive current price is required." });
      }
      await mkdir(dirname(alertsPath), { recursive: true });
      const db = new DatabaseSync(alertsPath, { timeout: 1000 });
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS alerts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, direction TEXT, price REAL,
          UNIQUE(symbol, direction, price))`);
        const columns = db.prepare("PRAGMA table_info(alerts)").all().map(column => column.name);
        if (!columns.includes("triggered_at")) db.exec("ALTER TABLE alerts ADD COLUMN triggered_at TEXT");
        if (!columns.includes("triggered_price")) db.exec("ALTER TABLE alerts ADD COLUMN triggered_price REAL");
        let removed = false, created = false, triggered = false, rearmed = false;
        if (url.pathname === "/api/alerts" && request.method === "POST") {
          created = db.prepare("INSERT OR IGNORE INTO alerts(symbol, direction, price) VALUES (?, ?, ?)")
            .run(input.symbol, input.direction, input.price).changes === 1;
        } else if (url.pathname === "/api/alerts/trigger") {
          triggered = db.prepare(`UPDATE alerts SET triggered_at=?,triggered_price=? WHERE id=? AND triggered_at IS NULL
            AND ((direction='above' AND ? >= price) OR (direction='below' AND ? <= price))`)
            .run(new Date().toISOString(), input.price, input.id, input.price, input.price).changes === 1;
        } else if (url.pathname === "/api/alerts/rearm") {
          rearmed = db.prepare("UPDATE alerts SET triggered_at=NULL,triggered_price=NULL WHERE id=? AND triggered_at IS NOT NULL")
            .run(input.id).changes === 1;
        } else if (request.method === "DELETE") {
          removed = db.prepare("DELETE FROM alerts WHERE id = ?").run(input.id).changes === 1;
        }
        return json(response, 200, { alerts: db.prepare("SELECT * FROM alerts ORDER BY id").all(), removed, created, triggered, rearmed });
      } finally {
        db.close();
      }
    }
    return json(response, 404, { error: "Not found." });
  } catch (error) {
    console.error(`Dashboard request failed: ${error.message}`);
    return json(response, 500, { error: "Request failed. Check the dashboard terminal for details." });
  }
});

server.listen(
  sshServerMode || process.env.ORBIT_SERVER_PORT ? sshPort : publicHost ? publicPort : 0,
  bindHost,
  () => {
  const address = `http://127.0.0.1:${server.address().port}/#${token}`;
  console.log(`Dashboard. Overall Auto Sell is ${overallSellState.read().enabled ? "ON" : "OFF"}; Daily Auto Sell is ${dailySellState.read().enabled ? (dailySellState.read().costBasisConfirmed ? "ON" : "ON, PAUSED until average-cost rule is confirmed") : "OFF"}; AI Auto Sell is ${aiSellState.read().enabled ? "ON" : "OFF"}; researched buying is ${researchedBuyState.read().buyEnabled ? "ON" : "OFF"}. Saved ON bots may place real orders after connecting.`);
  if (publicHost) {
    console.log(`Public mode: point your tunnel at http://127.0.0.1:${server.address().port} for https://${publicHost}.`);
    console.log("Sign in there with your DASHBOARD_PASSWORD.");
  }
  console.log("Open this private link in your browser. Do not share it:");
  console.log(address);
  console.log("Keep this terminal open. Turning auto-sell on places real sell orders.");
  console.log("Press Ctrl+C to stop the dashboard.");
  if (isSea()) spawn("cmd", ["/c", "start", "", address], { detached: true, stdio: "ignore" }).unref();
  if (sshServerMode) console.log("SSH server mode: Robinhood stays disconnected until Connect Robinhood is selected.");
  else setTimeout(beginConnection, 5000);
});
}

main().catch(error => {
  reportStartupError(error, { standalone: isSea() });
  process.exit(1);
});
