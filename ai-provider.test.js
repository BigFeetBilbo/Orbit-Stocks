import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { aiProviderInfo, saveAISettings, loadAIKey } from "./ai-provider.js";

async function isolated(action) {
  const folder = mkdtempSync(join(tmpdir(), "orbit-ai-settings-"));
  const variables = ["LOCALAPPDATA", "ORBIT_AI_PROVIDER", "OPENAI_MODEL", "OLLAMA_MODEL", "OPENAI_API_KEY", "OLLAMA_API_KEY",
    "OPENAI_API_KEY_FILE", "OLLAMA_API_KEY_FILE"];
  const original = Object.fromEntries(variables.map(name => [name, process.env[name]]));
  try {
    for (const name of variables) delete process.env[name];
    process.env.LOCALAPPDATA = folder;
    await action(join(folder, "position-monitor"));
  } finally {
    for (const name of variables) {
      if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name];
    }
    rmSync(folder, { recursive: true, force: true });
  }
}
const settings = { provider: "openai", model: "gpt-6.1-terra", confirmed: true };

test("AI settings persist provider/model, encrypt credentials and retain blank keys without returning them", async () => isolated(async folder => {
  assert.equal(aiProviderInfo().id, "ollama");
  const info = await saveAISettings({ ...settings, key: "test-only-credential" },
    { encrypt: async key => { assert.equal(key, "test-only-credential"); return "encrypted-test-fixture"; } });
  assert.equal(info.id, "openai");
  assert.equal(info.keyConfigured, true);
  assert.equal(JSON.stringify(info).includes("test-only-credential"), false);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, "ai-settings.json"), "utf8")), {
    provider: settings.provider, model: settings.model, models: { openai: settings.model },
  });
  assert.equal(readFileSync(join(folder, "openai-api-key.dpapi"), "utf8"), "encrypted-test-fixture");
  await saveAISettings({ ...settings, model: "gpt-6.3-astra", key: "" });
  assert.equal(aiProviderInfo().model, "gpt-6.3-astra");
  assert.equal(readFileSync(join(folder, "openai-api-key.dpapi"), "utf8"), "encrypted-test-fixture");
  await saveAISettings({ provider: "ollama", model: "other-cloud-model", confirmed: true });
  assert.equal(aiProviderInfo().model, "other-cloud-model");
  assert.equal(aiProviderInfo().keyConfigured, false);
  assert.equal(aiProviderInfo("openai").model, "gpt-6.3-astra");
}));

test("AI settings reject unconfirmed/invalid inputs and conflicting environment overrides before saving", async () => isolated(async folder => {
  for (const changes of [{ confirmed: false }, { provider: "other" }, { model: "bad model" }, { key: 5 }, { key: "x".repeat(4097) }]) {
    await assert.rejects(saveAISettings({ ...settings, ...changes }), /Confirm|Choose|valid API/);
    assert.equal(existsSync(folder), false);
  }
  process.env.ORBIT_AI_PROVIDER = "ollama";
  await assert.rejects(saveAISettings(settings), /Environment variables/);
  delete process.env.ORBIT_AI_PROVIDER;
  process.env.OPENAI_MODEL = "other";
  await assert.rejects(saveAISettings(settings), /Environment variables/);
  delete process.env.OPENAI_MODEL;
  process.env.OPENAI_API_KEY = "test-only-environment";
  await assert.rejects(saveAISettings({ ...settings, key: "test-only-replacement" }), /environment API key/);
  assert.equal(existsSync(folder), false);
}));

test("failed encryption does not change saved provider/model or credential files", async () => isolated(async folder => {
  await saveAISettings(settings);
  await assert.rejects(saveAISettings({ ...settings, model: "other", key: "test-only" },
    { encrypt: async () => { throw Error("Encryption unavailable"); } }), /Encryption unavailable/);
  assert.equal(aiProviderInfo().model, settings.model);
  assert.equal(existsSync(join(folder, "openai-api-key.dpapi")), false);
}));

test("Windows DPAPI roundtrip saves no plaintext key and reloads the current-user encrypted credential",
  { skip: process.platform !== "win32" }, async () => isolated(async folder => {
    const key = "test-only-not-an-api-credential";
    await saveAISettings({ ...settings, key });
    assert.equal((await loadAIKey("openai")), key);
    assert.equal(readFileSync(join(folder, "openai-api-key.dpapi"), "utf8").includes(key), false);
    assert.equal(readFileSync(join(folder, "ai-settings.json"), "utf8").includes(key), false);
  }));

test("server secret files load without returning the key and fail explicitly on missing or empty files", async () => isolated(async folder => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "openai-secret");
  const original = process.env.OPENAI_API_KEY_FILE;
  try {
    process.env.OPENAI_API_KEY_FILE = path;
    await assert.rejects(loadAIKey("openai"), /server secret file/);
    writeFileSync(path, "test-only-server-credential\n");
    const info = aiProviderInfo("openai");
    assert.equal(info.keySource, "server secret file");
    assert.equal(info.keyConfigured, true);
    assert.equal(JSON.stringify(info).includes("test-only-server-credential"), false);
    assert.equal(await loadAIKey("openai"), "test-only-server-credential");
    process.env.OPENAI_API_KEY = "test-only-env";
    assert.equal(await loadAIKey("openai"), "test-only-env");
    delete process.env.OPENAI_API_KEY;
    writeFileSync(path, "");
    await assert.rejects(loadAIKey("openai"), /server secret file/);
  } finally {
    if (original === undefined) delete process.env.OPENAI_API_KEY_FILE; else process.env.OPENAI_API_KEY_FILE = original;
  }
}));

test("Linux rejects web key saving instead of writing plaintext", async () => isolated(async folder => {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    assert.equal(aiProviderInfo("openai").canSaveKey, false);
    await assert.rejects(saveAISettings({ ...settings, key: "test-only-key" }), /protected server secret file/);
    assert.equal(existsSync(folder), false);
  } finally { Object.defineProperty(process, "platform", original); }
}));
