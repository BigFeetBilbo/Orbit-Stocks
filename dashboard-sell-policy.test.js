import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSellState } from "./sell-state.js";
import { DatabaseSync } from "node:sqlite";

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test("sell quote policy API requires its own confirmation and keeps modes independent", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-policy-api-"));
  const port = await unusedPort();
  let guardPort = await unusedPort();
  while (guardPort === port) guardPort = await unusedPort();
  const child = spawn(process.execPath, [fileURLToPath(new URL("./dashboard.js", import.meta.url))], {
    env: { ...process.env, LOCALAPPDATA: folder, ORBIT_SERVER_MODE: "ssh", ORBIT_SERVER_PORT: String(port),
      ORBIT_INSTANCE_PORT: String(guardPort), DASHBOARD_PUBLIC_HOST: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.resume();
  try {
    const token = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Isolated dashboard did not start")), 15000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("Isolated dashboard exited before starting")); });
      child.stdout.on("data", chunk => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    const request = async (path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? "POST" : "GET",
        headers: { "x-dashboard-token": token, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, data: await response.json() };
    };
    assert.equal((await request("/api/ai-sell-review", { goal: "Raise cash" })).status, 400);
    assert.equal((await request("/api/ai-sell-review", { goal: "", confirmed: true })).status, 400);
    const disconnectedReview = await request("/api/ai-sell-review", { goal: "Raise cash", confirmed: true });
    assert.equal(disconnectedReview.status, 409);
    assert.match(disconnectedReview.data.error, /Connect Robinhood/);
    const aiDefaults = (await request("/api/ai-sell")).data;
    assert.equal(aiDefaults.enabled, false);
    assert.equal(aiDefaults.useNews, false);
    assert.equal(aiDefaults.goal, "");
    assert.equal(aiDefaults.skipUnusableQuotes, false);
    assert.deepEqual(aiDefaults.skippedQuotes, []);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1 })).status, 400);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1,
      confirmed: true, privacyConfirmed: true })).status, 409);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1,
      confirmed: true, privacyConfirmed: true, useContext: true, goal: "Reduce risk" })).status, 400);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1,
      confirmed: true, privacyConfirmed: true, useContext: true, contextConfirmed: true, goal: "" })).status, 400);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1,
      confirmed: true, privacyConfirmed: true, skipUnusableQuotes: true })).status, 400);
    assert.equal((await request("/api/ai-sell", { enabled: true, dailySellCapDollars: 10, dailyOrderCap: 1,
      confirmed: true, privacyConfirmed: true, skipUnusableQuotes: true, quotePolicyConfirmed: true })).status, 409);
    assert.equal((await request("/api/ai-sell/acknowledge", { confirmed: true, reviewedBroker: true })).status, 409);
    const researched = await request("/api/researched-buy");
    assert.equal(researched.data.researchRun, null);
    assert.equal((await request("/api/researched-buy/one-off", { expectedRevision: researched.data.revision,
      expectedResearchAt: "2026-01-01T00:00:00Z" })).status, 400);
    assert.equal((await request("/api/researched-buy/one-off", { confirmed: true, expectedRevision: researched.data.revision,
      expectedResearchAt: "2026-01-01T00:00:00Z" })).status, 409);
    const changedRules = await request("/api/researched-buy", { kind: "buy", enabled: true, confirmed: true,
      expectedRevision: researched.data.revision + 1, expectedResearchAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(changedRules.status, 409);
    assert.match(changedRules.data.error, /settings changed/i);
    assert.equal((await request("/api/researched-buy")).data.buyEnabled, false);
    assert.equal((await request("/api/researched-buy/research/stop", { runId: "stale-run" })).status, 409);
    assert.notEqual(researched.data.rules.retryInterruptedResearch, true);
    const partialRules = { ...researched.data.rules, allowPartialBatch: true };
    assert.equal((await request("/api/researched-buy", { kind: "rules", rules: partialRules })).status, 409);
    assert.equal((await request("/api/researched-buy", { kind: "rules", rules: partialRules, confirmed: true })).status, 200);
    assert.equal((await request("/api/researched-buy")).data.rules.allowPartialBatch, true);
    const retryRules = { ...partialRules, retryInterruptedResearch: true };
    assert.equal((await request("/api/researched-buy", { kind: "rules", rules: retryRules })).status, 409);
    assert.equal((await request("/api/researched-buy", { kind: "rules", rules: retryRules, confirmed: true })).status, 200);
    assert.equal((await request("/api/researched-buy")).data.rules.retryInterruptedResearch, true);
    for (const path of ["/api/autosell", "/api/autosell/daily"]) {
      assert.equal((await request(path)).data.skipUnusableQuotes, false);
      assert.equal((await request(path, { skipUnusableQuotes: true, confirmed: true })).status, 409);
      assert.equal((await request(path, { skipUnusableQuotes: "true", quotePolicyConfirmed: true })).status, 400);
    }
    assert.equal((await request("/api/autosell", { skipUnusableQuotes: true, quotePolicyConfirmed: true })).status, 200);
    assert.equal((await request("/api/autosell")).data.skipUnusableQuotes, true);
    assert.equal((await request("/api/autosell/daily")).data.skipUnusableQuotes, false);
    assert.equal((await request("/api/autosell/daily", { skipUnusableQuotes: true, quotePolicyConfirmed: true })).status, 200);
    assert.equal((await request("/api/autosell/daily")).data.skipUnusableQuotes, true);
    const state = openSellState(join(folder, "position-monitor", "autosell-state.sqlite"));
    try { state.update({ enabled: true, account: "test-account" }); } finally { state.close(); }
    assert.equal((await request("/api/autosell", { skipUnusableQuotes: false, confirmed: true })).status, 409);
    assert.equal((await request("/api/autosell", { skipUnusableQuotes: false, quotePolicyConfirmed: true })).status, 200);
    const db = new DatabaseSync(join(folder, "position-monitor", "autosell-state.sqlite"));
    try { db.prepare("UPDATE daily_settings SET enabled=1, account=? WHERE id=1").run("test-account"); }
    finally { db.close(); }
    const daily = await request("/api/autosell/daily");
    assert.equal(daily.data.enabled, true);
    assert.equal(daily.data.costBasisConfirmed, false);
    assert.equal((await request("/api/autosell/daily", { confirmCostBasis: true, confirmed: true })).status, 409);
    assert.equal((await request("/api/autosell/daily", { confirmCostBasis: true, costBasisConfirmation: true })).status, 409);
    assert.equal((await request("/api/autosell/daily", { confirmCostBasis: true, costBasisConfirmation: true, confirmed: true })).status, 200);
    assert.equal((await request("/api/autosell/daily")).data.costBasisConfirmed, true);
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    rmSync(folder, { recursive: true, force: true });
  }
});
