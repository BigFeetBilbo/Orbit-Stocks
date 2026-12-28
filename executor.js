import { appendFile, access, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  TAKE_PROFIT_PCT, TRAIL_ARM_PCT, TRAIL_GIVEBACK_PCT, STOP_LOSS_PCT,
  PDT_EQUITY_MIN, PDT_MAX_DAY_TRADES, PDT_WINDOW_BUSINESS_DAYS,
} from "./config.js";

// Pure rule: given the entry price and the latest bid, decide what to do.
export function exitDecision({ entry, price, peak, armed, stopPct = STOP_LOSS_PCT, takePct = TAKE_PROFIT_PCT }) {
  const changePct = ((price - entry) / entry) * 100;
  const nextPeak = Math.max(peak ?? price, price);
  const nextArmed = Boolean(armed) || changePct >= TRAIL_ARM_PCT;
  const state = { peak: nextPeak, armed: nextArmed, changePct };
  if (changePct <= -stopPct) return { ...state, action: "stop_loss" };
  if (changePct >= takePct) return { ...state, action: "take_profit" };
  if (nextArmed && price <= nextPeak * (1 - TRAIL_GIVEBACK_PCT / 100)) return { ...state, action: "trail_stop" };
  return { ...state, action: "hold" };
}

export const easternDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(date);

export function businessDaysBack(now, businessDays) {
  const date = new Date(now);
  let remaining = businessDays;
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() - 1);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) remaining -= 1;
  }
  return date;
}

// Counts round trips opened and closed on the same Eastern calendar day inside the rolling window.
export function countDayTrades(trades, now) {
  const windowStart = businessDaysBack(now, PDT_WINDOW_BUSINESS_DAYS);
  return trades.filter((trade) => {
    const closed = new Date(trade.exitTime);
    return closed >= windowStart && easternDay(new Date(trade.entryTime)) === easternDay(closed);
  }).length;
}

// Pauses new entries once the PDT limit is used up on an account under $25,000 that is not a cash account.
// Stop-loss exits are never paused.
export function pdtBlocked({ equity, dayTrades, accountType }) {
  if (accountType === "cash") return false;
  if (equity >= PDT_EQUITY_MIN) return false;
  return dayTrades >= PDT_MAX_DAY_TRADES;
}

export function shouldDeferExit(decision, sameDay, blocked) {
  return blocked && sameDay && decision.action !== "stop_loss" && decision.action !== "hold";
}

const COLUMNS = ["timestamp", "event", "mode", "symbol", "shares", "price", "dollars", "pnl", "pool_capital", "note"];

function csvCell(value) {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export async function logRow(path, row) {
  await mkdir(dirname(path), { recursive: true });
  let exists = true;
  try {
    await access(path);
  } catch {
    exists = false;
  }
  const header = exists ? "" : `${COLUMNS.join(",")}\n`;
  const line = COLUMNS.map((column) => csvCell(row[column] ?? (column === "timestamp" ? new Date().toISOString() : ""))).join(",");
  await appendFile(path, `${header}${line}\n`);
}
