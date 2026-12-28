import { unpack } from "./signals.js";

export async function collectBrokerPages(callTool, name, args, key) {
  const items = [];
  const seen = new Set();
  let cursor;
  do {
    const data = unpack(await callTool(name, cursor ? { ...args, cursor } : args));
    if (!Array.isArray(data[key])) throw new Error(`Missing ${key} in Robinhood response.`);
    items.push(...data[key]);
    cursor = data.next_cursor ?? data.next ?? null;
    if (cursor && (typeof cursor !== "string" || seen.has(cursor))) {
      throw new Error(`Invalid ${key} pagination.`);
    }
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}

function number(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestQuote(quote) {
  if (!quote || quote.state !== "active" || quote.has_traded !== true) return null;
  const candidates = [
    { price: number(quote.last_trade_price), time: quote.venue_last_trade_time },
    { price: number(quote.last_non_reg_trade_price), time: quote.venue_last_non_reg_trade_time },
  ].filter((item) => item.price > 0 && Number.isFinite(Date.parse(item.time)));
  candidates.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  return candidates[0] ?? null;
}

export async function loadPortfolio(callTool) {
  const accounts = unpack(await callTool("get_accounts", {}));
  if (!Array.isArray(accounts.accounts)) throw new Error("Missing Robinhood accounts.");
  const eligible = accounts.accounts.filter((account) => account.agentic_allowed === true);
  if (eligible.length !== 1 || typeof eligible[0].account_number !== "string") {
    throw new Error("Could not identify one agentic account.");
  }
  const account = eligible[0].account_number;
  const [portfolioResult, positions, orders] = await Promise.all([
    callTool("get_portfolio", { account_number: account }),
    collectBrokerPages(callTool, "get_equity_positions", { account_number: account, nonzero: true }, "positions"),
    collectBrokerPages(callTool, "get_equity_orders", { account_number: account, state_group: "open" }, "orders"),
  ]);
  const portfolio = unpack(portfolioResult);
  const held = positions.filter((position) => number(position.quantity) > 0);
  const quoteBySymbol = new Map();
  for (let i = 0; i < held.length; i += 20) {
    const data = unpack(await callTool("get_equity_quotes", {
      symbols: held.slice(i, i + 20).map((position) => position.symbol),
    }));
    if (!Array.isArray(data.results)) throw new Error("Missing Robinhood quotes.");
    for (const item of data.results) quoteBySymbol.set(item.symbol, latestQuote(item.quote));
  }

  return {
    accountSuffix: account.slice(-4),
    accountValue: number(portfolio.total_value),
    cash: number(portfolio.cash),
    buyingPower: number(portfolio.buying_power?.buying_power),
    holdings: held.map((position) => {
      const quantity = number(position.quantity);
      const average = number(position.average_buy_price);
      const quote = quoteBySymbol.get(position.symbol) ?? null;
      return {
        symbol: position.symbol,
        quantity,
        average,
        price: quote?.price ?? null,
        priceTime: quote?.time ?? null,
        value: quote ? quantity * quote.price : null,
        gain: quote && average > 0 ? quantity * (quote.price - average) : null,
      };
    }),
    openOrders: orders.map((order) => ({
      symbol: order.symbol,
      side: order.side,
      state: order.state,
      amount: number(order.dollar_based_amount?.amount),
    })),
    fetchedAt: new Date().toISOString(),
  };
}
