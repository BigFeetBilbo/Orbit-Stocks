import { open, rename, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export async function researchLockStatus(path, { checkAlive = isAlive } = {}) {
  let handle;
  try {
    handle = await open(path, "r");
    const before = await handle.stat();
    if (before.size > 4096) return { state: "unknown" };
    const text = await handle.readFile({ encoding: "utf8" });
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return { state: "unknown" };
    let owner;
    try { owner = JSON.parse(text); } catch { return { state: "unknown" }; }
    if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1 || typeof owner.startedAt !== "string" ||
        !Number.isFinite(Date.parse(owner.startedAt))) return { state: "unknown" };
    return { state: checkAlive(owner.pid) ? "active" : "stale", pid: owner.pid,
      startedAt: owner.startedAt, modified: after.mtimeMs, size: after.size, inode: String(after.ino) };
  } catch (error) {
    if (error.code === "ENOENT") return { state: "absent" };
    throw error;
  } finally { if (handle) await handle.close(); }
}

export async function quarantineResearchLock(path, expected, { checkAlive = isAlive } = {}) {
  const current = await researchLockStatus(path, { checkAlive });
  if (current.state !== "stale" || !expected || ["pid", "startedAt", "modified", "size", "inode"]
    .some(field => current[field] !== expected[field])) {
    throw new Error("Research lock changed, has an active owner, or cannot be verified. No lock was moved.");
  }
  const currentPath = await stat(path);
  if (currentPath.size !== current.size || currentPath.mtimeMs !== current.modified ||
      String(currentPath.ino) !== current.inode || checkAlive(current.pid)) {
    throw new Error("Research lock changed or its owner is active. No lock was moved.");
  }
  const archive = `${path}.recovered-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  await rename(path, archive);
  return { recoveredAt: new Date().toISOString() };
}
