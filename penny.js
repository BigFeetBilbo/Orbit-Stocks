import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { unpack } from "./signals.js";
import { regularHoursOpen } from "./autosell.js";
import { buyOne, dayKey, resetIfNewDay } from "./trade.js";

export const PENNY_DAILY_CAP = 50;
export const PENNY_SETTINGS_VERSION = 3;

// Each mode scans one window. "sign" is the direction: +1 rises, -1 drops.
export const PENNY_MODES = {
  up_hour: { label: "Biggest rise, last hour", interval: "1h", sign: 1 },
  down_hour: { label: "Biggest drop, last hour", interval: "1h", sign: -1 },
  week_winners: { label: "Good return, last week", interval: "1w", sign: 1 },
};

export const PENNY_DEFAULTS = {
  settingsVersion: PENNY_SETTINGS_VERSION,
  enabled: false,
  mode: "up_hour",
  minPrice: 0.1,
  maxPrice: 0.99,
  minMovePct: 3,
  maxMovePct: 100,
  minVolume: 10000,
  buyMinDollars: 1,
  buyMaxDollars: 5,
  takeProfitPct: 10,
  stopLossPct: 15,
};

// Checks the saved settings the page sends and returns clean values; throws on bad input.
export function normalizePennyConfig(input, current = PENNY_DEFAULTS) {
  const next = { ...current };
  if (typeof input.enabled === "boolean") next.enabled = input.enabled;
  if (input.mode !== undefined) {
    if (!(input.mode in PENNY_MODES)) throw new Error("Choose a valid penny search mode.");
    next.mode = input.mode;
  }
  const numbers = ["minPrice", "maxPrice", "minMovePct", "maxMovePct", "minVolume", "buyMinDollars", "buyMaxDollars", "takeProfitPct", "stopLossPct"];
  for (const key of numbers) {
    if (input[key] === undefined) continue;
    const value = Number(input[key]);
    if (!Number.isFinite(value)) throw new Error(`${key} must be a number.`);
    next[key] = value;
  }
  if (!(next.minPrice > 0 && next.maxPrice <= 5 && next.minPrice < next.maxPrice)) {
    throw new Error("Price range must be above $0, with the min below the max and the max at most $5.");
  }
  if (!(next.minMovePct >= 0 && next.maxMovePct > next.minMovePct && next.maxMovePct <= 500)) {
    throw new Error("Move size must be 0% or more, with the max above the min and at most 500%.");
  }
  if (!(next.minVolume >= 0)) throw new Error("Minimum volume cannot be negative.");
  if (!(next.buyMinDollars >= 1 && next.buyMaxDollars <= PENNY_DAILY_CAP && next.buyMinDollars <= next.buyMaxDollars)) {
    throw new Error(`Buy amounts must be between $1 and $${PENNY_DAILY_CAP}, with min at or below max.`);
  }
  if (!(next.takeProfitPct > 0 && next.takeProfitPct <= 1000)) throw new Error("Take-profit % must be above 0.");
  if (!(next.stopLossPct > 0 && next.stopLossPct < 100)) throw new Error("Stop-loss % must be between 0 and 100.");
  return next;
}

// Buy size: the max buy, limited to what is left of the daily cap. Returns 0 when that is below the min buy.
export function buyAmount(config, remainingToday) {
  const amount = Math.floor(Math.min(config.buyMaxDollars, remainingToday) * 100) / 100;
  return amount >= config.buyMinDollars ? amount : 0;
}

// Scanner filters. The scanner takes changes as fractions (0.03 = 3%), so percentages are divided by 100.
export function buildPennyFilters(config) {
  const mode = PENNY_MODES[config.mode];
  const low = mode.sign > 0 ? config.minMovePct : -config.maxMovePct;
  const high = mode.sign > 0 ? config.maxMovePct : -config.minMovePct;
  return [
    { filter_type: "FILTER_TYPE_LAST", predicate: "<=", values: [String(config.maxPrice)] },
    { filter_type: "FILTER_TYPE_LAST", predicate: ">=", values: [String(config.minPrice)] },
    { filter_type: "FILTER_TYPE_PERCENT_CHANGE_FROM_CLOSE", interval: mode.interval, plot: "Close", predicate: ">=", values: [String(low / 100)] },
    { filter_type: "FILTER_TYPE_PERCENT_CHANGE_FROM_CLOSE", interval: mode.interval, plot: "Close", predicate: "<=", values: [String(high / 100)] },
    { filter_type: "FILTER_TYPE_VOLUME", interval: "1d", predicate: ">=", values: [String(config.minVolume)] },
  ];
}

// Turns a preview_scan response into rows. changePct is in percent; the scanner returns the window's change as a fraction.
export function parsePennyRows(data) {
  return (data.result?.results ?? []).map((item) => {
    const columns = item.columns ?? {};
    const windowKey = Object.keys(columns).find((key) => key.startsWith("% Change ("));
    const fraction = Number(columns[windowKey ?? "% Change"]);
    return {
      symbol: item.ticker ?? columns.Symbol,
      name: columns.Name ?? "",
      last: Number(columns.Last),
      changePct: fraction * 100,
      volume: Number(columns.Volume),
    };
  }).filter((row) => row.symbol && row.last > 0 && Number.isFinite(row.changePct));
}

function inMoveBand(row, config) {
  const sign = PENNY_MODES[config.mode].sign;
  const size = row.changePct * sign;
  return size >= config.minMovePct && size <= config.maxMovePct;
}

// Rows that fit the price and move rules, best first for the chosen mode (biggest drop, biggest rise, or best week).
export function rankPennyRows(rows, config) {
  const sign = PENNY_MODES[config.mode].sign;
  return rows
    .filter((row) => row.last >= config.minPrice && row.last <= config.maxPrice)
    .filter((row) => inMoveBand(row, config))
    .sort((a, b) => b.changePct * sign - a.changePct * sign || b.volume - a.volume);
}

// The top-ranked stock that is not already held or excluded.
export function pickPennyCandidate(rows, config, excluded = new Set()) {
  return rankPennyRows(rows, config).find((row) => !excluded.has(row.symbol)) ?? null;
}

// Sells a penny position when its bid reaches the take-profit or falls to the stop-loss versus average cost.
export function planPennyExits({ positions, quotes, targets, submittedToday }) {
  const sells = [];
  for (const position of positions) {
    const target = targets[position.symbol];
    if (!target) continue;
    if (submittedToday.has(position.symbol)) continue;
    const shares = Number(position.shares_available_for_sells);
    const average = Number(position.average_buy_price);
    if (!(shares > 0) || !(average > 0)) continue;
    const match = quotes.find((item) => item?.symbol === position.symbol);
    const bid = Number(match?.quote?.bid_price);
    if (!(bid > 0)) throw new Error(`${position.symbol}: quote unavailable; penny exit skipped.`);
    const changePct = ((bid - average) / average) * 100;
    if (changePct >= target.takeProfitPct) {
      sells.push({ symbol: position.symbol, quantity: shares, reason: `take profit at ${changePct.toFixed(1)}%` });
    } else if (changePct <= -target.stopLossPct) {
      sells.push({ symbol: position.symbol, quantity: shares, reason: `stop loss at ${changePct.toFixed(1)}%` });
    }
  }
  return sells;
}

export function newPennyState() {
  return { day: null, spent: 0, bought: new Set(), submitted: new Set(), targets: {}, config: { ...PENNY_DEFAULTS } };
}

// The bot always starts OFF after a restart, so it never trades until you turn it on in the page.
export async function loadPennyState(path) {
  try {
    const saved = JSON.parse(await readFile(path, "utf8"));
    let config = { ...PENNY_DEFAULTS };
    if (saved.config?.settingsVersion === PENNY_SETTINGS_VERSION) {
      try {
        config = normalizePennyConfig(saved.config, PENNY_DEFAULTS);
      } catch {
        config = { ...PENNY_DEFAULTS };
      }
    }
    return {
      day: saved.day ?? null,
      spent: Number(saved.spent) || 0,
      bought: new Set(saved.bought ?? []),
      submitted: new Set(saved.submitted ?? []),
      targets: saved.targets ?? {},
      config: { ...config, enabled: false },
    };
  } catch {
    return newPennyState();
  }
}

export async function savePennyState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({
    day: state.day,
    spent: state.spent,
    bought: [...state.bought],
    submitted: [...state.submitted],
    targets: state.targets,
    config: state.config,
  }, null, 2));
}

// One pass of the penny bot: sell tracked positions that hit their targets, then buy at most one new penny stock.
export async function runPennyCheck({ callTool, state, config, now = new Date(), log = console.log }) {
  if (!regularHoursOpen(now)) return;
  const day = dayKey(now);
  if (state.day !== day) state.submitted = new Set();
  resetIfNewDay(state, now);

  const accounts = unpack(await callTool("get_accounts", {}));
  const eligible = (accounts.accounts ?? []).filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1) throw new Error("Cannot identify one agentic account; penny bot stopped.");
  const accountNumber = eligible[0].account_number;

  const positionData = unpack(await callTool("get_equity_positions", { account_number: accountNumber, nonzero: true }));
  if (positionData.next_cursor || positionData.next) {
    throw new Error("More than one page of positions; penny bot stopped for safety.");
  }
  const positions = (positionData.positions ?? []).filter((position) => Number(position.quantity) > 0);
  const held = new Set(positions.map((position) => position.symbol));
  for (const symbol of Object.keys(state.targets)) {
    if (!held.has(symbol)) delete state.targets[symbol];
  }

  const tracked = positions.filter((position) => state.targets[position.symbol]);
  if (tracked.length > 0) {
    const quoteData = unpack(await callTool("get_equity_quotes", { symbols: tracked.map((position) => position.symbol) }));
    const sells = planPennyExits({
      positions: tracked,
      quotes: quoteData.results ?? [],
      targets: state.targets,
      submittedToday: state.submitted,
    });
    for (const sell of sells) {
      const result = unpack(await callTool("place_equity_order", {
        account_number: accountNumber,
        symbol: sell.symbol,
        side: "sell",
        type: "market",
        quantity: sell.quantity,
        time_in_force: "gfd",
        market_hours: "regular_hours",
        ref_id: `penny-sell-${sell.symbol}-${state.day}`,
      }));
      state.submitted.add(sell.symbol);
      delete state.targets[sell.symbol];
      log(`PENNY SELL ${sell.symbol}: ${sell.reason}, ${sell.quantity} shares`);
      log(JSON.stringify(result));
    }
  }

  const amount = buyAmount(config, PENNY_DAILY_CAP - state.spent);
  if (amount === 0) {
    log(`Penny bot waiting: $${(PENNY_DAILY_CAP - state.spent).toFixed(2)} left today is below the $${config.buyMinDollars} minimum buy.`);
    return;
  }
  const rows = await scanPenny(callTool, config);
  const excluded = new Set([...held, ...Object.keys(state.targets), ...state.bought]);
  const pick = pickPennyCandidate(rows, config, excluded);
  if (!pick) {
    log(`${now.toLocaleString()} No penny stocks match right now.`);
    return;
  }
  try {
    await buyOne({
      callTool,
      state,
      symbol: pick.symbol,
      now,
      log,
      dollars: amount,
      cap: PENNY_DAILY_CAP,
      universe: null,
    });
    state.targets[pick.symbol] = { takeProfitPct: config.takeProfitPct, stopLossPct: config.stopLossPct };
  } catch (error) {
    log(`Penny buy skipped: ${error.message}`);
  }
}

export async function scanPenny(callTool, config) {
  const data = unpack(await callTool("preview_scan", { filters: buildPennyFilters(config) }));
  return parsePennyRows(data);
}
