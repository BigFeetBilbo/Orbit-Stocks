import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { researchLockStatus, quarantineResearchLock } from "./research-lock-recovery.js";
import { withAutomationLock } from "./automatic-trading.js";
import { openResearchedBuy } from "./researched-buy.js";

test("recovery preserves a verified dead-owner research lock and leaves equity locks alone", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-lock-"));
  const path = join(folder, "researched-buy-research.lock"), equity = join(folder, "equity-automation.lock");
  const original = JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:00:00.000Z" });
  try {
    writeFileSync(path, original);
    writeFileSync(equity, "equity reservation evidence");
    const snapshot = await researchLockStatus(path);
    assert.equal(snapshot.state, "stale");
    await quarantineResearchLock(path, snapshot);
    assert.equal(existsSync(path), false);
    assert.equal(readFileSync(equity, "utf8"), "equity reservation evidence");
    const archives = readdirSync(folder).filter(name => name.startsWith("researched-buy-research.lock.recovered-"));
    assert.equal(archives.length, 1);
    assert.equal(readFileSync(join(folder, archives[0]), "utf8"), original);
    await withAutomationLock(path, async () => {});
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("active, invalid, missing, or changed research locks cannot be recovered", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-lock-"));
  const path = join(folder, "researched-buy-research.lock");
  try {
    assert.equal((await researchLockStatus(path)).state, "absent");
    await assert.rejects(quarantineResearchLock(path, {}), /No lock was moved/);
    writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const active = await researchLockStatus(path);
    assert.equal(active.state, "active");
    await assert.rejects(quarantineResearchLock(path, active), /No lock was moved/);
    writeFileSync(path, "invalid owner");
    assert.equal((await researchLockStatus(path)).state, "unknown");
    await assert.rejects(quarantineResearchLock(path, active), /No lock was moved/);
    writeFileSync(path, JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:00:00Z" }));
    const stale = await researchLockStatus(path);
    writeFileSync(path, JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:01:00Z" }));
    await assert.rejects(quarantineResearchLock(path, stale), /No lock was moved/);
    assert.equal(readdirSync(folder).length, 1);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("a research lock error identifies research rather than an equity order lock", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-lock-"));
  const path = join(folder, "researched-buy-research.lock");
  try {
    writeFileSync(path, JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:00:00Z" }));
    await assert.rejects(withAutomationLock(path, async () => {}), /^Error: Research lock has no verified active owner/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("recovery refuses a lock if its owner becomes active during verification", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-lock-"));
  const path = join(folder, "researched-buy-research.lock");
  try {
    const original = JSON.stringify({ pid: 12345, startedAt: "2026-01-01T00:00:00Z" });
    writeFileSync(path, original);
    const snapshot = await researchLockStatus(path, { checkAlive: () => false });
    let checks = 0;
    await assert.rejects(quarantineResearchLock(path, snapshot, { checkAlive: () => ++checks > 1 }), /No lock was moved/);
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(readdirSync(folder).length, 1);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("process-exit cleanup never changes existing locks or equity locks", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-old-lock-"));
  const path = join(folder, "researched-buy-research.lock"), equity = join(folder, "equity-automation.lock");
  const original = JSON.stringify({ pid: 2147483647, startedAt: "2026-12-22T14:00:00Z" });
  try {
    writeFileSync(path, original);
    await assert.rejects(withAutomationLock(path, async () => {}, { releaseOnProcessExit: true }), /no verified active owner/);
    assert.equal(readFileSync(path, "utf8"), original);
    await assert.rejects(withAutomationLock(equity, async () => {}, { releaseOnProcessExit: true }), /limited to the research lock/);
    assert.equal(existsSync(equity), false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("research lock modes remain mutually exclusive", async () => {
  const folder = mkdtempSync(join(tmpdir(), "orbit-research-compat-"));
  const path = join(folder, "researched-buy-research.lock");
  try {
    await withAutomationLock(path, async () => {
      await assert.rejects(withAutomationLock(path, async () => {}, { releaseOnProcessExit: true }), /another active check/);
    });
    await withAutomationLock(path, async () => {
      await assert.rejects(withAutomationLock(path, async () => {}), /another active check/);
    }, { releaseOnProcessExit: true });
    assert.equal(existsSync(path), false);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("Windows releases a research lock after process termination while interrupted research stays blocked",
  { skip: process.platform !== "win32", timeout: 20000 }, async () => {
    const folder = mkdtempSync(join(tmpdir(), "orbit-research-crash-"));
    const path = join(folder, "researched-buy-research.lock"), database = join(folder, "state.sqlite");
    const time = new Date("2026-12-21T15:00:00Z");
    const script = `
      const { withAutomationLock } = await import(${JSON.stringify(new URL("./automatic-trading.js", import.meta.url).href)});
      const { openResearchedBuy, createResearchRefresh } = await import(${JSON.stringify(new URL("./researched-buy.js", import.meta.url).href)});
      const state = openResearchedBuy(process.argv[2]);
      const client = {};
      state.update({ kind: "buy", enabled: true }, "mock", true);
      const refresh = createResearchRefresh({
        state, getClient: () => client, clock: () => new Date("2026-12-21T15:00:00Z"),
        withLock: action => withAutomationLock(process.argv[1], action, { releaseOnProcessExit: true }),
        research: async () => { console.log("READY"); await new Promise(() => setInterval(() => {}, 1000)); },
      });
      await refresh(false);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, database], {
      env: { ...process.env, LOCALAPPDATA: folder }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    let state;
    try {
      await new Promise((resolve, reject) => {
        let output = "";
        const timer = setTimeout(() => reject(new Error("Research test process did not become ready")), 10000);
        child.once("error", error => { clearTimeout(timer); reject(error); });
        child.once("exit", () => { clearTimeout(timer); reject(new Error(`Research test process exited before starting: ${stderr}`)); });
        child.stdout.on("data", chunk => {
          output += chunk;
          if (output.includes("READY")) { clearTimeout(timer); resolve(); }
        });
      });
      assert.equal((await researchLockStatus(path)).state, "active");
      await assert.rejects(withAutomationLock(path, async () => {}), /another active check/);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      assert.equal(existsSync(path), false);
      state = openResearchedBuy(database);
      const status = state.researchStatus(time);
      assert.equal(status.usable, false);
      assert.match(status.error, /interrupted or is still running/);
      assert.equal(status.nextResearchAt, new Date(time.getTime() + 86400000).toISOString());
      await withAutomationLock(path, async () => {}, { releaseOnProcessExit: true });
      assert.equal(existsSync(path), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      state?.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
