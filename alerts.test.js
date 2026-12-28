import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

test("saved and triggered price alerts survive restart, migrate legacy rows, and can be re-armed", { timeout: 30000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-alerts-"));
  const appData = join(folder, "position-monitor");
  mkdirSync(appData);
  const legacy = new DatabaseSync(join(appData, "alerts.sqlite"));
  legacy.exec("CREATE TABLE alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, direction TEXT, price REAL, UNIQUE(symbol,direction,price)); INSERT INTO alerts(symbol,direction,price) VALUES('OLD','below',10)");
  legacy.close();
  const getPort = async () => {
    const probe = createServer();
    await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
  };
  const port = await getPort(), guard = await getPort();
  const env = { ...process.env, LOCALAPPDATA: folder, ORBIT_SERVER_MODE: "ssh",
    ORBIT_SERVER_PORT: String(port), ORBIT_INSTANCE_PORT: String(guard) };
  for (const name of ["DASHBOARD_PUBLIC_HOST", "DASHBOARD_PASSWORD", "OPENAI_API_KEY", "OLLAMA_API_KEY",
    "OPENAI_API_KEY_FILE", "OLLAMA_API_KEY_FILE", "ORBIT_AI_PROVIDER", "OPENAI_MODEL", "OLLAMA_MODEL"]) delete env[name];
  let server;
  async function start() {
    server = spawn(process.execPath, ["dashboard.js"], { cwd: import.meta.dirname, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", stderr = "";
    server.stdout.on("data", chunk => { output += chunk; });
    server.stderr.on("data", chunk => { stderr += chunk; });
    for (let count = 0; count < 100 && !output.includes("Robinhood stays disconnected"); count++) {
      if (server.exitCode !== null) throw new Error(`Test dashboard exited: ${stderr}`);
      await delay(100);
    }
    const match = output.match(new RegExp(`http://127\\.0\\.0\\.1:${port}/#([a-f0-9]{64})`));
    assert.ok(match, "Test dashboard did not start");
    const headers = { "X-Dashboard-Token": match[1], "Content-Type": "application/json" };
    return async (path = "", method = "GET", data) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/alerts${path}`,
        { method, headers, ...(data ? { body: JSON.stringify(data) } : {}) });
      assert.equal(response.status, 200);
      return response.json();
    };
  }
  async function stop() {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise(resolve => server.once("exit", resolve));
      server.kill();
      await exited;
    }
  }
  try {
    let api = await start();
    let result = await api();
    assert.equal(result.alerts[0].symbol, "OLD");
    assert.equal(result.alerts[0].triggered_at, null);
    result = await api("", "POST", { symbol: "TEST", direction: "above", price: 20 });
    assert.equal(result.created, true);
    const id = result.alerts.find(alert => alert.symbol === "TEST").id;
    assert.equal((await api("", "POST", { symbol: "TEST", direction: "above", price: 20 })).created, false);
    assert.equal((await api("/trigger", "POST", { id, price: 19 })).triggered, false);
    assert.equal((await api("/trigger", "POST", { id, price: 20 })).triggered, true);
    assert.equal((await api("/trigger", "POST", { id, price: 21 })).triggered, false);
    await stop();
    api = await start();
    result = await api();
    assert.equal(result.alerts.length, 2);
    assert.equal(result.alerts.find(alert => alert.id === id).triggered_price, 20);
    assert.ok(result.alerts.find(alert => alert.id === id).triggered_at);
    assert.equal((await api("/rearm", "POST", { id })).rearmed, true);
    assert.equal((await api()).alerts.find(alert => alert.id === id).triggered_at, null);
    assert.equal((await api("/trigger", "POST", { id, price: 21 })).triggered, true);
    assert.equal((await api("", "DELETE", { id })).removed, true);
    assert.equal((await api()).alerts.length, 1);
  } finally {
    await stop();
    rmSync(folder, { recursive: true, force: true });
  }
});
