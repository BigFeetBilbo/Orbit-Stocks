import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

test("SSH mode binds loopback and remains disconnected after the normal autoconnect delay", { timeout: 20000 }, async () => {
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const guardProbe = createServer();
  await new Promise((resolve, reject) => { guardProbe.once("error", reject); guardProbe.listen(0, "127.0.0.1", resolve); });
  const instancePort = guardProbe.address().port;
  await new Promise(resolve => guardProbe.close(resolve));
  const folder = mkdtempSync(join(tmpdir(), "orbit-ssh-mode-"));
  const env = { ...process.env, LOCALAPPDATA: folder, ORBIT_SERVER_MODE: "ssh", ORBIT_SERVER_PORT: String(port),
    ORBIT_INSTANCE_PORT: String(instancePort) };
  for (const name of ["DASHBOARD_PUBLIC_HOST", "DASHBOARD_PASSWORD", "OPENAI_API_KEY", "OLLAMA_API_KEY",
    "OPENAI_API_KEY_FILE", "OLLAMA_API_KEY_FILE", "ORBIT_AI_PROVIDER", "OPENAI_MODEL", "OLLAMA_MODEL"]) delete env[name];
  const server = spawn(process.execPath, ["dashboard.js"], { cwd: import.meta.dirname, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", stderr = "";
  server.stdout.on("data", chunk => { output += chunk; });
  server.stderr.on("data", chunk => { stderr += chunk; });
  try {
    for (let count = 0; count < 100 && !output.includes("Robinhood stays disconnected"); count++) {
      if (server.exitCode !== null) throw new Error(`SSH dashboard exited unexpectedly: ${stderr}`);
      await delay(100);
    }
    const match = output.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/#([a-f0-9]{64})`));
    assert.ok(match, "Dashboard did not start in SSH mode");
    const otherFolder = join(folder, "other-instance");
    const duplicate = spawn(process.execPath, ["dashboard.js"], { cwd: import.meta.dirname,
      env: { ...env, LOCALAPPDATA: otherFolder }, stdio: ["ignore", "ignore", "pipe"] });
    let duplicateError = "";
    duplicate.stderr.on("data", chunk => { duplicateError += chunk; });
    const exitCode = await new Promise((resolve, reject) => {
      duplicate.once("error", reject); duplicate.once("exit", resolve);
    });
    assert.equal(exitCode, 1);
    assert.match(duplicateError, /another updated Orbit instance/);
    assert.equal(existsSync(join(otherFolder, "position-monitor")), false);
    await delay(5500);
    const root = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${root}/api/state`)).status, 403);
    const result = await fetch(`${root}/api/state`, { headers: { "X-Dashboard-Token": match[1] } });
    assert.deepEqual(await result.json(), { connected: false, connecting: false, authUrl: null, error: null });

    const dataFolder = join(folder, "position-monitor");
    const research = join(dataFolder, "researched-buy-research.lock");
    const equity = join(dataFolder, "equity-automation.lock");
    const evidence = JSON.stringify({ pid: 2147483647, startedAt: "2026-01-01T00:00:00Z" });
    writeFileSync(research, evidence);
    writeFileSync(equity, "equity evidence");
    const headers = { "X-Dashboard-Token": match[1], "Content-Type": "application/json" };
    const sellDb = new DatabaseSync(join(dataFolder, "autosell-state.sqlite"));
    for (const [path, table] of [["/api/autosell", "settings"], ["/api/autosell/daily", "daily_settings"]]) {
      const post = input => fetch(`${root}${path}`, { method: "POST", headers, body: JSON.stringify(input) });
      assert.equal((await post({ takeProfitPct: 7.123456789012345, stopLossPct: 5.123456789012345, confirmed: true })).status, 200);
      const before = sellDb.prepare(`SELECT take_profit,stop_loss FROM ${table} WHERE id=1`).get();
      assert.equal((await post({ dailySellCapDollars: 100, confirmed: true })).status, 200);
      assert.deepEqual(sellDb.prepare(`SELECT take_profit,stop_loss FROM ${table} WHERE id=1`).get(), before);
      assert.equal((await post({ takeProfitPct: 8, confirmed: true })).status, 200);
      assert.equal(sellDb.prepare(`SELECT stop_loss FROM ${table} WHERE id=1`).get().stop_loss, before.stop_loss);
    }
    sellDb.close();
    const status = async () => (await (await fetch(`${root}/api/research-lock`, { headers })).json()).lock;
    const recover = async input => fetch(`${root}/api/research-lock/recover`, { method: "POST", headers, body: JSON.stringify(input) });
    const expected = await status();
    assert.equal(expected.state, "stale");
    const confirmation = { expected, confirmed: true, reviewedBroker: true, closedOthers: true };
    assert.equal((await recover({ expected })).status, 409);
    const db = new DatabaseSync(join(dataFolder, "researched-buy.sqlite"));
    db.prepare("UPDATE automatic_settings SET buy_enabled=1,account='fixture' WHERE id=1").run();
    const enabled = await recover(confirmation);
    assert.equal(enabled.status, 409);
    if (process.platform === "win32") assert.match((await enabled.json()).error, /OFF/);
    db.prepare("UPDATE automatic_settings SET buy_enabled=0 WHERE id=1").run();
    db.close();
    writeFileSync(research, JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00Z" }));
    assert.equal((await status()).state, "active");
    assert.equal((await recover(confirmation)).status, 409);
    writeFileSync(research, "invalid");
    assert.equal((await status()).state, "unknown");
    assert.equal((await recover(confirmation)).status, 409);
    writeFileSync(research, evidence);
    const fresh = await status();
    const recovered = await recover({ ...confirmation, expected: fresh });
    assert.equal(recovered.status, process.platform === "win32" ? 200 : 409);
    assert.equal(readFileSync(equity, "utf8"), "equity evidence");
    if (process.platform === "win32") {
      assert.equal(existsSync(research), false);
      const archive = readdirSync(dataFolder).find(name => name.startsWith("researched-buy-research.lock.recovered-"));
      assert.ok(archive);
      assert.equal(readFileSync(join(dataFolder, archive), "utf8"), evidence);
    } else assert.equal(readFileSync(research, "utf8"), evidence);
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      const exited = new Promise(resolve => server.once("exit", resolve));
      server.kill();
      await exited;
    }
    rmSync(folder, { recursive: true, force: true });
  }
});
