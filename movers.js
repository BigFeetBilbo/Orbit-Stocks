import { unpack } from "./signals.js";

export const SCAN_WINDOWS = {
  "1h": { interval: "1h", label: "last hour" },
  "24h": { interval: "1d", label: "since prior close (about 24 hours)" },
  "1w": { interval: "1w", label: "last week" },
};

// Tried from the most extreme move to the mildest. The scanner caps results at 200 rows, so a
// threshold is used only when every stock beyond it fits in one response (no silent truncation).
const THRESHOLDS_PCT = [50, 25, 10, 5, 2, 1, 0.5, 0.1, 0];
const SCANNER_CAP = 200;
export const MOVERS_WANTED = 15;

export function scanFilters(windowKey, direction, thresholdPct) {
  const { interval } = SCAN_WINDOWS[windowKey];
  const drop = direction === "drop";
  return [
    { filter_type: "FILTER_TYPE_INSTRUMENT_TYPE", predicate: "=", values: ["STOCK"] },
    {
      filter_type: "FILTER_TYPE_PERCENT_CHANGE_FROM_CLOSE",
      interval,
      plot: "Close",
      predicate: drop ? "<=" : ">=",
      values: [String((drop ? -thresholdPct : thresholdPct) / 100)],
    },
  ];
}

// Scanner values for changes are fractions (0.03 = 3%). Converts them to percent.
export function parseMoverRows(data) {
  return (data.result?.results ?? []).map((item) => {
    const columns = item.columns ?? {};
    const windowKey = Object.keys(columns).find((key) => key.startsWith("% Change ("));
    return {
      symbol: item.ticker ?? columns.Symbol,
      name: columns.Name ?? "",
      price: Number(columns.Last),
      changePct: Number(columns[windowKey ?? "% Change"]) * 100,
      volume: Number(columns.Volume),
    };
  }).filter((row) => row.symbol && row.price > 0 && Number.isFinite(row.changePct));
}

function sortMovers(rows, direction) {
  const sign = direction === "drop" ? 1 : -1;
  return [...rows].sort((a, b) => (a.changePct - b.changePct) * sign);
}

// Biggest drops or gains across the whole market. Returns the list, the threshold used, and whether it is complete.
export async function topMovers(callTool, windowKey, direction) {
  let fallback = [];
  let fallbackThreshold = null;
  for (const threshold of THRESHOLDS_PCT) {
    const data = unpack(await callTool("preview_scan", { filters: scanFilters(windowKey, direction, threshold) }));
    const rows = parseMoverRows(data);
    const total = Number(data.result?.total_items ?? rows.length);
    if (total > SCANNER_CAP) break;
    fallback = rows;
    fallbackThreshold = threshold;
    if (rows.length >= MOVERS_WANTED) {
      return { movers: sortMovers(rows, direction).slice(0, MOVERS_WANTED), thresholdPct: threshold, complete: true };
    }

  }
  return {
    movers: sortMovers(fallback, direction).slice(0, MOVERS_WANTED),
    thresholdPct: fallbackThreshold,
    complete: fallback.length >= MOVERS_WANTED,
  };
}

export function createMarketScanner({ callTool, clock = () => Date.now() }) {
  const scans = new Map();
  let nextAt = 0, busy = false;
  const thresholds = [10, 1, 0.1, 0];
  const fresh = () => ({ movers: [], thresholdPct: null, complete: false, pending: true, index: 0, at: 0 });
  return async windowKey => {
    if (!SCAN_WINDOWS[windowKey]) throw new Error("Choose 1h, 24h, or 1w.");
    let scan = scans.get(windowKey);
    if (!scan || (scan.finishedAt && clock() - scan.finishedAt >= 300000)) {
      scan = { drop: fresh(), gain: fresh(), finishedAt: null };
      scans.set(windowKey, scan);
    }
    const publicSide = side => ({ movers: side.movers, thresholdPct: side.thresholdPct,
      complete: side.complete, pending: side.pending });
    const result = () => ({ drops: publicSide(scan.drop), gains: publicSide(scan.gain),
      pending: scan.drop.pending || scan.gain.pending, retryAfterMs: Math.max(0, nextAt - clock()),
      warning: scan.warning ?? null, fetchedAt: new Date(Math.max(scan.drop.at, scan.gain.at) || clock()).toISOString() });
    if (busy || clock() < nextAt || scan.finishedAt) return result();
    const direction = !scan.drop.pending ? "gain" : !scan.gain.pending ? "drop"
      : scan.drop.index <= scan.gain.index ? "drop" : "gain";
    const side = scan[direction], threshold = thresholds[side.index];
    busy = true;
    nextAt = clock() + 31000;
    try {
      const response = await callTool("preview_scan", { filters: scanFilters(windowKey, direction, threshold) });
      if (response.isError && response.content?.some(item => item.type === "text" && /RATE_LIMITED/.test(item.text))) {
        nextAt = clock() + 31000;
        scan.warning = "Robinhood rate-limited market scans. Waiting at least 31 seconds before another request; other Orbit instances may also be scanning.";
        return result();
      }
      const data = unpack(response);
      if (!Array.isArray(data.result?.results)) throw new Error("Market scanner returned missing results.");
      const total = Number(data.result.total_items ?? data.result.results.length);
      if (!Number.isSafeInteger(total) || total < 0) throw new Error("Market scanner returned an invalid count.");
      const rows = parseMoverRows(data);
      if (rows.length !== data.result.results.length) throw new Error("Market scanner returned invalid stock prices or changes.");
      if (total <= SCANNER_CAP) {
        side.movers = sortMovers(rows, direction).slice(0, MOVERS_WANTED);
        side.thresholdPct = threshold;
      }
      side.at = clock();
      side.index++;
      side.complete = total <= SCANNER_CAP && rows.length >= MOVERS_WANTED;
      side.pending = !side.complete && total <= SCANNER_CAP && side.index < thresholds.length;
      scan.warning = total > SCANNER_CAP
        ? "Robinhood capped the result set; displayed rows are the last verified threshold, not guaranteed whole-market leaders."
        : null;
      if (!scan.drop.pending && !scan.gain.pending) scan.finishedAt = clock();
      return result();
    } finally { busy = false; }
  };
}
