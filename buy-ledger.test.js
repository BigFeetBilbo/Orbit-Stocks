import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuyLedger, withBuyLedger } from "./buy-ledger.js";
import { buyOne } from "./trade.js";

test("buy reservations persist and concurrent requests are blocked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-ledger-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "buys.json");
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  let locked;
  const entered = new Promise((resolve) => { locked = resolve; });
  const first = withBuyLedger(path, async (state, save) => {
    state.day = "2026-12-16";
    state.spent = 20;
    state.bought.add("PWR");
    await save();
    locked();
    await wait;
  });
  await entered;
  await assert.rejects(withBuyLedger(path, async () => {}), /Another Orbit buy/);
  release();
  await first;
  await withBuyLedger(path, async (state, save) => {
    assert.equal(state.spent, 20);
    assert.equal(state.day, "2026-12-16");
    assert.equal(state.bought.has("PWR"), true);
    state.spent = 32.5;
    state.bought.add("CAT");
    await save();
  });
  const saved = await readBuyLedger(path);
  assert.equal(saved.spent, 32.5);
  assert.equal(saved.bought.has("CAT"), true);
});

test("invalid saved totals fail closed instead of resetting the limit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-ledger-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "buys.json");
  await writeFile(path, "{");
  await assert.rejects(readBuyLedger(path), /Saved buy totals are invalid/);
  await assert.rejects(withBuyLedger(path, async () => assert.fail("must not buy")), /Saved buy totals are invalid/);
});

test("saved submissions enforce the daily limit on a later buy", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-ledger-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "buys.json");
  const now = new Date("2026-12-16T15:00:00Z");
  await withBuyLedger(path, async (state, save) => {
    state.day = "2026-12-16";
    state.spent = 995;
    await save();
  });
  let orders = 0;
  const broker = async (name, args) => {
    if (name === "get_accounts") return { structuredContent: { accounts: [{ account_number: "A1", agentic_allowed: true }] } };
    if (name === "get_portfolio") return { structuredContent: { buying_power: { buying_power: "1000" } } };
    if (name === "get_equity_quotes") return { structuredContent: { results: [{ symbol: args.symbols[0], quote: { state: "active", has_traded: true, bid_price: "50", venue_bid_time: now.toISOString() } }] } };
    orders++;
    return { structuredContent: { state: "confirmed" } };
  };
  const submit = (symbol, dollars) => withBuyLedger(path, (state, saveReservation) => buyOne({
    callTool: broker, state, symbol, dollars, now, maxDollars: 20,
    universe: null, dollarOrder: true, saveReservation, log: () => {},
  }));
  await submit("PWR", 5);
  await assert.rejects(submit("CAT", 0.01), /Daily buy cap/);
  assert.equal(orders, 1);
  assert.equal((await readBuyLedger(path)).spent, 1000);
});
