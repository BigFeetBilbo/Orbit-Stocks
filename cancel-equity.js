import { unpack } from "./signals.js";

export async function cancelOpenEquityOrders(callTool, isLocked) {
  if (!isLocked()) throw new Error("Trading was re-armed; no cancellation requests were sent.");
  async function boundedCall(name, args) {
    let timer;
    try {
      return await Promise.race([
        callTool(name, args),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Broker request timed out.")), 15_000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  const accounts = unpack(await boundedCall("get_accounts", {}));
  const eligible = Array.isArray(accounts.accounts) ? accounts.accounts.filter(account => account.agentic_allowed === true) : [];
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string" || !eligible[0].account_number.trim()) {
    throw new Error("Cannot identify one eligible account; no cancellation requests were sent.");
  }
  const account = eligible[0].account_number;
  const orders = [];
  const cursors = new Set();
  const ids = new Set();
  let cursor;
  let pageCount = 0;
  do {
    if (++pageCount > 20) throw new Error("Too many open equity order pages; no cancellation requests were sent.");
    const data = unpack(await boundedCall("get_equity_orders", {
      account_number: account, state_group: "open", ...(cursor ? { cursor } : {}),
    }));
    if (!Array.isArray(data.orders)) throw new Error("Open equity orders were unavailable; no cancellation requests were sent.");
    for (const order of data.orders) {
      if (typeof order?.id !== "string" || !order.id.trim() || order.id.length > 256 || ids.has(order.id)) {
        throw new Error("Open equity order data was incomplete or duplicated; no cancellation requests were sent.");
      }
      ids.add(order.id);
      orders.push(order.id);
      if (orders.length > 1000) throw new Error("Too many open equity orders to cancel safely; no requests were sent.");
    }
    cursor = data.next_cursor ?? data.next ?? null;
    if (cursor && (typeof cursor !== "string" || cursors.has(cursor))) {
      throw new Error("Open equity order pagination was invalid; no cancellation requests were sent.");
    }
    if (cursor) cursors.add(cursor);
  } while (cursor);

  let submitted = 0;
  let failed = 0;
  for (const orderId of orders) {
    if (!isLocked()) throw new Error(`Trading was re-armed during cancellation. ${submitted} cancellation requests were sent; check Robinhood.`);
    try {
      const result = unpack(await boundedCall("cancel_equity_order", { account_number: account, order_id: orderId }));
      if (result.success === false || result.error) throw new Error("Cancellation rejected.");
      submitted++;
    } catch {
      failed++;
    }
  }
  if (!isLocked()) throw new Error(`Trading was re-armed during cancellation. ${submitted} cancellation requests were sent; check Robinhood.`);
  if (failed) throw new Error(`${failed} equity cancellation request(s) failed or were ambiguous; ${submitted} were sent. Check Robinhood immediately.`);
  return { submitted, message: `${submitted} equity cancellation request(s) sent. Cancellation is not confirmed; check Robinhood.` };
}
