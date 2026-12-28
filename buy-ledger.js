import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { newBuyState } from "./trade.js";

export async function readBuyLedger(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return newBuyState();
    throw error;
  }
  let saved;
  try {
    saved = JSON.parse(text);
  } catch {
    throw new Error("Saved buy totals are invalid; buys are disabled until the file is checked.");
  }
  if (!saved || typeof saved.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(saved.day) ||
      !Number.isFinite(saved.spent) || saved.spent < 0 ||
      !Array.isArray(saved.bought) || saved.bought.some((symbol) => typeof symbol !== "string" || !/^[A-Z.]{1,6}$/.test(symbol))) {
    throw new Error("Saved buy totals are invalid; buys are disabled until the file is checked.");
  }
  return { day: saved.day, spent: saved.spent, bought: new Set(saved.bought) };
}

async function saveBuyLedger(path, state) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx");
  try {
    try {
      await file.writeFile(JSON.stringify({ day: state.day, spent: state.spent, bought: [...state.bought] }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    try {
      await unlink(temporary);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

export async function withBuyLedger(path, action) {
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let lock;
  try {
    lock = await open(lockPath, "wx");
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("Another Orbit buy is in progress, or a previous buy was interrupted. Check Robinhood and close other Orbit windows before resolving the buy lock.");
    throw error;
  }
  try {
    const state = await readBuyLedger(path);
    return await action(state, () => saveBuyLedger(path, state));
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
