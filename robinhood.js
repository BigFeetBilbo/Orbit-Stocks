import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const endpoint = new URL("https://agent.robinhood.com/mcp/trading");
// Loopback by default (Windows/SSH use). A proxied deployment sets this to the
// origin the browser will use, so the callback arrives via the same port as the
// dashboard instead of a second loopback listener.
const redirectUrl = process.env.ORBIT_OAUTH_REDIRECT?.trim() || "http://127.0.0.1:48939/callback";

let externalCallback = null;

// Route the OAuth callback through the dashboard server instead of a second port.
// The handler receives the expected state and must resolve with the auth code.
export function useExternalCallback(handler) {
  externalCallback = handler;
}

export function sameState(actual, expected) {
  if (typeof actual !== "string") return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes);
}
// Stored outside the OneDrive-synced project folder so tokens are not uploaded.
const storePath = join(process.env.LOCALAPPDATA || homedir(), "position-monitor", "oauth.json");

function readStore() {
  try {
    return JSON.parse(readFileSync(storePath, "utf8"));
  } catch {
    return {};
  }
}

function writeStore(data) {
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}

class OAuthProvider {
  constructor(onAuthorization) {
    this.onAuthorization = onAuthorization;
    const stored = readStore();
    this.client = stored.clientInformation;
    this.currentTokens = stored.tokens;
  }
  redirectUrl = redirectUrl;
  clientMetadata = {
    client_name: "Position Monitor (read-only)",
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  expectedState = randomBytes(32).toString("hex");

  state() { return this.expectedState; }
  clientInformation() { return this.client; }
  saveClientInformation(client) {
    this.client = client;
    writeStore({ clientInformation: this.client, tokens: this.currentTokens });
  }
  tokens() { return this.currentTokens; }
  saveTokens(tokens) {
    this.currentTokens = tokens;
    writeStore({ clientInformation: this.client, tokens: this.currentTokens });
  }
  saveCodeVerifier(verifier) { this.verifier = verifier; }
  codeVerifier() {
    if (!this.verifier) throw new Error("OAuth verifier is missing.");
    return this.verifier;
  }
  redirectToAuthorization(url) {
    this.onAuthorization(url);
  }
}

async function listenForCallback(provider) {
  let resolveCallback;
  let rejectCallback;
  const callback = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url, redirectUrl);
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    if (!sameState(url.searchParams.get("state"), provider.expectedState)) {
      response.writeHead(400).end("Authorization failed.");
      return;
    }
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.has("error")) {
      response.writeHead(400).end("Authorization failed. Return to the terminal.");
      rejectCallback(new Error("Robinhood authorization was not completed."));
      return;
    }
    response.writeHead(200).end("Authorization received. Return to the terminal.");
    resolveCallback(code);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(48939, "127.0.0.1", resolve);
  });
  return { callback, server };
}

export async function connect(onAuthorization) {
  const provider = new OAuthProvider(onAuthorization);
  const { callback, server } = externalCallback
    ? { callback: externalCallback(provider.expectedState), server: { close() {} } }
    : await listenForCallback(provider);
  const client = new Client({ name: "position-monitor", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider: provider });
  const timeout = new AbortController();
  try {
    try {
      await client.connect(transport);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
      const code = await Promise.race([
        callback,
        sleep(5 * 60_000, undefined, { signal: timeout.signal }).then(() => {
          throw new Error("Authorization timed out.");
        }),
      ]);
      await transport.finishAuth(code);
      await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: provider }));
    }
    return client;
  } finally {
    timeout.abort();
    server.close();
  }
}

