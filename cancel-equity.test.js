import { test } from "node:test";
import assert from "node:assert/strict";
import { cancelOpenEquityOrders } from "./cancel-equity.js";

const response = data => ({ structuredContent: data });

test("requests cancellation only after collecting every open equity page", async () => {
  const calls = [];
  const callTool = async (name, args) => {
    calls.push({ name, args });
    if (name === "get_accounts") return response({ accounts: [{ agentic_allowed: true, account_number: "test-account" }] });
    if (name === "get_equity_orders") return response(args.cursor ? { orders: [{ id: "two" }] } : { orders: [{ id: "one" }], next: "next" });
    if (name === "cancel_equity_order") return response({ success: true });
    throw new Error("Unexpected tool.");
  };
  const result = await cancelOpenEquityOrders(callTool, () => true);
  assert.equal(result.submitted, 2);
  assert.match(result.message, /not confirmed/);
  assert.deepEqual(calls.map(call => call.name), ["get_accounts", "get_equity_orders", "get_equity_orders", "cancel_equity_order", "cancel_equity_order"]);
  assert.equal(calls[3].args.account_number, "test-account");
});

test("missing or duplicate order identifiers prevent every cancellation", async () => {
  const calls = [];
  const callTool = async name => {
    calls.push(name);
    if (name === "get_accounts") return response({ accounts: [{ agentic_allowed: true, account_number: "test-account" }] });
    return response({ orders: [{ id: "one" }, {}] });
  };
  await assert.rejects(cancelOpenEquityOrders(callTool, () => true), /no cancellation requests were sent/);
  assert.equal(calls.includes("cancel_equity_order"), false);
});

test("cancellation failures and re-arming are reported explicitly", async () => {
  let locked = true;
  const calls = [];
  const callTool = async name => {
    calls.push(name);
    if (name === "get_accounts") return response({ accounts: [{ agentic_allowed: true, account_number: "test-account" }] });
    if (name === "get_equity_orders") return response({ orders: [{ id: "one" }, { id: "two" }] });
    return response({ success: false });
  };
  await assert.rejects(cancelOpenEquityOrders(callTool, () => locked), /2 equity cancellation request.*failed/);
  calls.length = 0;
  locked = false;
  await assert.rejects(cancelOpenEquityOrders(callTool, () => locked), /re-armed/);
  assert.equal(calls.includes("cancel_equity_order"), false);
});

test("re-arming during cancellation stops later requests and reports partial submission", async () => {
  let locked = true;
  const calls = [];
  const callTool = async name => {
    calls.push(name);
    if (name === "get_accounts") return response({ accounts: [{ agentic_allowed: true, account_number: "test-account" }] });
    if (name === "get_equity_orders") return response({ orders: [{ id: "one" }, { id: "two" }] });
    locked = false;
    return response({ success: true });
  };
  await assert.rejects(cancelOpenEquityOrders(callTool, () => locked), /1 cancellation requests were sent/);
  assert.equal(calls.filter(name => name === "cancel_equity_order").length, 1);
});

