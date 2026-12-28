import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collectRealizedSales, openProfitJournal, syncProfitJournal } from "./profit-journal.js";

const response = data => ({ structuredContent: { data } });
const sale = (symbol, gain, changes = {}) => ({
  timestamp: "2026-12-17T14:31:29Z", symbol, side: "sell", quantity: "0.008425",
  price: "638.5756676557863501483679525", realized_gain: gain, ...changes,
});
function broker(pages) {
  const calls = [];
  return { calls, async callTool({ name, arguments: args }) {
    calls.push({ name, args });
    if (name === "get_accounts") return response({ accounts: [{ agentic_allowed: true, account_number: "mock" }] });
    if (name !== "get_pnl_trade_history") throw new Error(`Unexpected call ${name}`);
    return response(pages[args.cursor ?? "first"]);
  } };
}

test("journal imports realized profitable sales, paginates, deduplicates and persists independently of fills", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-profit-test-")), path = join(folder, "profit.sqlite");
  let journal = openProfitJournal(path);
  try {
    const client = broker({
      first: { account_number: "mock", trades: [sale("PWR", "0.38"), sale("TSLA", "-0.01")], next_cursor: "page2" },
      page2: { account_number: "mock", trades: [sale("AAPL", "1.25"), sale("PWR", "0.38")], next_cursor: "" },
    });
    const sync = () => syncProfitJournal({ journal, getClient: () => client });
    const first = await sync();
    assert.deepEqual(first.sales.map(row => row.symbol), ["AAPL", "PWR", "PWR"]);
    assert.deepEqual(journal.read({ all: true }).sales.map(row => [row.symbol, row.gain]),
      [["AAPL", "1.25"], ["PWR", "0.38"], ["PWR", "0.38"], ["TSLA", "-0.01"]]);
    assert.equal(first.sales[1].gain, "0.38");
    assert.deepEqual({ ...first.totals }, { profitDollars: 2.01, lossDollars: 0.01, netDollars: 2 });
    assert.deepEqual(journal.read({ all: true }).totals, first.totals);
    assert.equal(client.calls.filter(call => call.name === "get_pnl_trade_history").length, 2);
    assert.deepEqual(client.calls[1].args.asset_classes, ["equity"]);
    assert.equal(client.calls[1].args.span, "all");
    assert.equal(client.calls[2].args.cursor, "page2");
    assert.equal((await sync()).sales.length, 3);
    journal.close(); journal = openProfitJournal(path);
    assert.equal(journal.read().sales.length, 3);
    assert.equal(journal.read({ all: true }).sales.length, 4);
    assert.ok(journal.read().syncedAt);
    assert.deepEqual(journal.read().totals, first.totals);
    const corrected = broker({ first: { account_number: "mock", trades: [sale("PWR", "-0.10"), sale("TSLA", "-0.01")], next_cursor: "" } });
    const after = await syncProfitJournal({ journal, getClient: () => corrected });
    assert.equal(after.sales.filter(row => row.symbol === "PWR").length, 1);
    assert.equal(journal.read({ all: true }).sales.filter(row => Number(row.gain) < 0).length, 2);
    assert.ok(after.sales.some(row => row.symbol === "AAPL"));
    assert.ok(Math.abs(after.totals.netDollars - 1.52) < 1e-10);
    assert.ok(Math.abs(after.totals.lossDollars - 0.11) < 1e-10);
  } finally { journal.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("sales totals distinguish missing history, empty history, losses and account changes", async () => {
  const journal = openProfitJournal(":memory:");
  const sync = (account, trades) => {
    const client = {
      async callTool({ name }) {
        return response(name === "get_accounts"
          ? { accounts: [{ agentic_allowed: true, account_number: account }] }
          : { account_number: account, trades, next_cursor: "" });
      },
    };
    return syncProfitJournal({ journal, getClient: () => client });
  };
  try {
    assert.equal(journal.read().totals, null);
    const empty = await sync("first", []);
    assert.deepEqual({ ...empty.totals }, { profitDollars: 0, lossDollars: 0, netDollars: 0 });
    const losing = await sync("first", [sale("PWR", "-2.75"), sale("AAPL", "0")]);
    assert.deepEqual({ ...losing.totals }, { profitDollars: 0, lossDollars: 2.75, netDollars: -2.75 });
    const other = await sync("second", [sale("TSLA", "0.004"), sale("NVDA", "0.004"), sale("PWR", "-0.002")]);
    assert.deepEqual({ ...other.totals }, { profitDollars: 0.008, lossDollars: 0.002, netDollars: 0.006 });
    assert.equal(other.sales.length, 2);
    assert.equal(journal.read({ all: true }).sales.length, 3);
  } finally { journal.close(); }
});

test("daily money made uses Eastern sale dates, includes losses and excludes other accounts/days", async () => {
  const journal = openProfitJournal(":memory:"), now = new Date("2026-12-21T18:00:00Z");
  const importSales = async (account, trades) => {
    const sales = await collectRealizedSales(async () => response({ account_number: account, trades, next_cursor: "" }), account);
    journal.save(account, sales, now);
  };
  try {
    assert.equal(journal.read({ now }).dailyTotals, null);
    await importSales("mock", [
      sale("AAPL", "100", { timestamp: "2026-12-21T04:59:59Z" }),
      sale("JNJ", "5", { timestamp: "2026-12-21T05:00:00Z" }),
      sale("PG", "-2", { timestamp: "2026-12-22T04:59:59Z" }),
      sale("NVDA", "50", { timestamp: "2026-12-22T05:00:00Z" }),
    ]);
    const daily = journal.read({ now }).dailyTotals;
    assert.deepEqual(daily, { day: "2026-12-21", profitDollars: 5, lossDollars: 2, netDollars: 3, saleCount: 2 });
    assert.deepEqual(journal.read({ now, all: true }).dailyTotals, daily);
    assert.equal(journal.read({ now: new Date("2026-12-22T18:00:00Z") }).dailyTotals.netDollars, 50);
    await importSales("other", []);
    assert.deepEqual(journal.read({ now }).dailyTotals, { day: "2026-12-21", profitDollars: 0, lossDollars: 0, netDollars: 0, saleCount: 0 });
    await importSales("other", [sale("SLM", "-4", { timestamp: now.toISOString() })]);
    assert.equal(journal.read({ now }).dailyTotals.netDollars, -4);
    await importSales("other", [sale("SLM", "-1", { timestamp: now.toISOString() })]);
    assert.equal(journal.read({ now }).dailyTotals.netDollars, -1);
    await importSales("summer", [
      sale("JNJ", "3", { timestamp: "2026-06-22T03:59:59Z" }),
      sale("PG", "9", { timestamp: "2026-06-22T04:00:00Z" }),
    ]);
    assert.equal(journal.read({ now: new Date("2026-06-21T18:00:00Z") }).dailyTotals.netDollars, 3);
  } finally { journal.close(); }
});

test("incomplete, invalid or disconnected imports preserve the last verified journal", async () => {
  const journal = openProfitJournal(":memory:");
  try {
    const good = broker({ first: { account_number: "mock", trades: [sale("PWR", "0.38")], next_cursor: "" } });
    await syncProfitJournal({ journal, getClient: () => good });
    const saved = journal.read();
    const incomplete = broker({ first: { account_number: "mock", trades: [sale("AAPL", "4.00")], next_cursor: "page2" },
      page2: { account_number: "other", trades: [], next_cursor: "" } });
    await assert.rejects(syncProfitJournal({ journal, getClient: () => incomplete }), /incomplete/);
    assert.deepEqual(journal.read(), saved);
    const repeated = broker({ first: { account_number: "mock", trades: [], next_cursor: "x" },
      x: { account_number: "mock", trades: [], next_cursor: "x" } });
    await assert.rejects(syncProfitJournal({ journal, getClient: () => repeated }), /repeated/);
    assert.deepEqual(journal.read(), saved);
    for (const bad of [sale("PWR", null), sale("PWR", "0.38", { price: "" }), sale("=AAPL", "3"),
      sale("PWR", "0.38", { timestamp: "today" })]) {
      await assert.rejects(collectRealizedSales(async () => response({ account_number: "mock", trades: [bad], next_cursor: "" }), "mock"), /invalid/);
    }
    await assert.rejects(syncProfitJournal({ journal, getClient: () => null }), /Connect/);
    assert.deepEqual(journal.read(), saved);
  } finally { journal.close(); }
});
