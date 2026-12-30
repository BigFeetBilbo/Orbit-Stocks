import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getSignal, inspectPositions, unpack, callBrokerTool, RobinhoodToolError } from "./signals.js";

const now = Date.parse("2026-12-16T15:00:00Z");
const position = {
  symbol: "PWR", quantity: "0.05", shares_available_for_sells: "0.05",
  average_buy_price: "100",
};
const quote = {
  symbol: "PWR", state: "active", has_traded: true, bid_price: "107.01",
  venue_bid_time: "2026-12-16T15:00:00Z",
};
const result = (data) => ({ structuredContent: { data } });

test("signals profit, loss and holding from bid versus actual average cost", () => {
  assert.equal(getSignal(position, quote, now).decision, "PROFIT TARGET");
  assert.equal(getSignal(position, { ...quote, bid_price: "107" }, now).decision, "PROFIT TARGET");
  assert.equal(getSignal(position, { ...quote, bid_price: "95" }, now).decision, "LOSS TRIGGER");
  assert.equal(getSignal(position, { ...quote, bid_price: "94.99" }, now).decision, "LOSS TRIGGER");
  assert.equal(getSignal(position, { ...quote, bid_price: "100" }, now).decision, "hold");
});

test("rejects stale or incomplete prices and missing cost", () => {
  assert.throws(() => getSignal(position, quote, now + 60_001), /stale/);
  assert.throws(() => getSignal({ ...position, average_buy_price: null }, quote, now), /cost/);
  assert.throws(() => getSignal(position, { ...quote, has_traded: false }, now), /inactive/);
});

test("unusable quotes explain why auto-sell remains blocked", () => {
  assert.throws(() => getSignal(position, quote, now + 60_001), /bid is older than 60 seconds/);
  assert.throws(() => getSignal(position, { ...quote, state: "inactive" }, now), /quote is not active/);
  assert.throws(() => getSignal(position, { ...quote, venue_bid_time: null }, now), /bid timestamp is missing or invalid/);
  assert.throws(() => getSignal(position, { ...quote, bid_price: null }, now), /bid is missing or invalid/);
});

test("uses only the eligible account and selected positions, including paginated results", async () => {
  const calls = [];
  const call = async (name, args) => {
    calls.push({ name, args });
    if (name === "get_accounts") return result({ accounts: [
      { account_number: "other", agentic_allowed: false },
      { account_number: "agentic", agentic_allowed: true },
    ] });
    if (name === "get_equity_positions" && !args.cursor) return result({ positions: [], next: "next" });
    if (name === "get_equity_positions") return result({ positions: [
      position, { ...position, symbol: "OTHER" },
    ] });
    if (name === "get_equity_quotes") return result({ results: [{ symbol: "PWR", quote }] });
    throw new Error("Unexpected call");
  };

  assert.equal((await inspectPositions(call, now))[0].decision, "PROFIT TARGET");
  assert.equal(calls[1].args.account_number, "agentic");
  assert.deepEqual(calls.at(-1).args.symbols, ["PWR"]);
});

test("does not mistake empty positions for held shares", async () => {
  const call = async (name) => name === "get_accounts"
    ? result({ accounts: [{ account_number: "agentic", agentic_allowed: true }] })
    : result({ positions: [{ ...position, quantity: "0" }] });
  assert.deepEqual(await inspectPositions(call, now), []);
});

test("fails explicitly for broker errors or malformed data", async () => {
  assert.throws(() => unpack({ isError: true }), /tool error/);
  await assert.rejects(() => inspectPositions(async () => result({ accounts: [] })), /identify/);
});

test("reads mock positions and quotes through the actual MCP client", async () => {
  const server = new Server({ name: "test", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let data;
    switch (request.params.name) {
      case "get_accounts":
        data = { accounts: [{ account_number: "agentic", agentic_allowed: true }] };
        break;
      case "get_equity_positions":
        data = { positions: [position] };
        break;
      case "get_equity_quotes":
        data = { results: [{ symbol: "PWR", quote }] };
        break;
      default:
        throw new Error("Unexpected tool");
    }
    return { content: [{ type: "text", text: JSON.stringify({ data }) }] };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const signals = await inspectPositions(
      (name, args) => client.callTool({ name, arguments: args }),
      now,
    );
    assert.equal(signals[0].decision, "PROFIT TARGET");
  } finally {
    await client.close();
    await server.close();
  }
});

test("read-only broker calls retry a tool error, then succeed", async () => {
  let calls = 0;
  const result = await callBrokerTool("get_equity_quotes", async () => {
    calls += 1;
    return calls < 3 ? { isError: true } : { structuredContent: { data: { ok: true } } };
  }, { baseDelayMs: 1 });
  assert.equal(calls, 3);
  assert.equal(result.isError, undefined);
});

test("order placement is never retried", async () => {
  let calls = 0;
  const result = await callBrokerTool("place_equity_order", async () => {
    calls += 1;
    return { isError: true };
  }, { baseDelayMs: 1 });
  assert.equal(calls, 1);
  assert.equal(result.isError, true);
});

test("exhausted retries still surface a tool error, without claiming monitoring stopped", async () => {
  let calls = 0;
  const result = await callBrokerTool("get_accounts", async () => {
    calls += 1;
    return { isError: true };
  }, { baseDelayMs: 1 });
  assert.equal(calls, 3);
  assert.throws(() => unpack(result), (error) => {
    assert.ok(error instanceof RobinhoodToolError);
    assert.match(error.message, /next check retries automatically/i);
    assert.doesNotMatch(error.message, /monitoring stopped/i);
    return true;
  });
});
