import { homedir } from "node:os";
import { join } from "node:path";

// Keep true until the dry-run log looks right. Dry runs place no orders.
export const DRY_RUN = true;

export const START_CAPITAL = 5;
export const MAX_POSITION_CAP = 50;

export const ENTRY_PRICE_MIN = 0.5;
export const ENTRY_PRICE_MAX = 15;
export const RELATIVE_VOLUME_MIN = 2;
export const CHANGE_MIN_PCT = 3;
export const RSI_MIN = 55;
export const RSI_MAX = 72;
export const MAX_SPREAD_PCT = 0.5;

export const TAKE_PROFIT_PCT = 20;
export const TRAIL_ARM_PCT = 15;
export const TRAIL_GIVEBACK_PCT = 5;
export const STOP_LOSS_PCT = 7;

export const PDT_EQUITY_MIN = 25000;
export const PDT_MAX_DAY_TRADES = 3;
export const PDT_WINDOW_BUSINESS_DAYS = 5;
// "cash", "margin", or "unknown". Unknown keeps the PDT guard on.
export const ACCOUNT_TYPE = "unknown";

const dataDir = join(process.env.LOCALAPPDATA || homedir(), "position-monitor");
export const TRADES_LOG = join(dataDir, "trades_log.csv");
export const TRADER_STATE = join(dataDir, "trader-state.json");
