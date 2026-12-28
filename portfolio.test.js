import test from "node:test";
import assert from "node:assert/strict";
import { loadPortfolio } from "./portfolio.js";

const result = (data) => ({ structuredContent: { data } });

test("loads the agentic account, held positions, quotes, and pending orders", async () => {
  const calls = [];
  const call = async (name, args) => {
    calls.push({ name, args });
    switch (name) {
      case "get_accounts":
        return result({ accounts: [
          { account_number: "private-other", agentic_allowed: false },
          { account_number: "private-1234", agentic_allowed: true },
        ] });
      case "get_portfolio":
        return result({ total_value: "50", cash: "40", buying_power: { buying_power: "40" } });
      case "get_equity_positions":
        return result({ positions: [
          { symbol: "PWR", quantity: "0.1", average_buy_price: "100" },
          { symbol: "CAT", quantity: "0" },
        ] });
      case "get_equity_orders":
        return result({ orders: [{ symbol: "CAT", side: "buy", state: "queued", dollar_based_amount: { amount: "5" } }] });
      case "get_equity_quotes":
        return result({ results: [{ symbol: "PWR", quote: {
          state: "active", has_traded: true, last_trade_price: "110",
          venue_last_trade_time: "2026-12-16T15:00:00Z",
          last_non_reg_trade_price: "111", venue_last_non_reg_trade_time: "2026-12-16T15:01:00Z",
        } }] });
      default:
        throw new Error("Unexpected tool.");
    }
  };
  const data = await loadPortfolio(call);
  assert.equal(data.accountSuffix, "1234");
  assert.equal(data.accountValue, 50);
  assert.equal(data.holdings.length, 1);
  assert.equal(data.holdings[0].price, 111);
  assert.ok(Math.abs(data.holdings[0].value - 11.1) < 1e-9);
  assert.equal(data.openOrders[0].amount, 5);
  assert.deepEqual(calls.find((item) => item.name === "get_equity_quotes").args.symbols, ["PWR"]);
  assert.ok(calls.filter((item) => item.args.account_number).every((item) => item.args.account_number === "private-1234"));
  assert.ok(!JSON.stringify(data).includes("private-1234"));
});

test("keeps unavailable prices and cash distinct from zero", async () => {
  const call = async (name) => {
    switch (name) {
      case "get_accounts": return result({ accounts: [{ account_number: "1234", agentic_allowed: true }] });
      case "get_portfolio": return result({ total_value: null, cash: null, buying_power: {} });
      case "get_equity_positions": return result({ positions: [{ symbol: "PWR", quantity: "1" }] });
      case "get_equity_orders": return result({ orders: [] });
      case "get_equity_quotes": return result({ results: [] });
      default: throw new Error("Unexpected tool.");
    }
  };
  const data = await loadPortfolio(call);
  assert.equal(data.cash, null);
  assert.equal(data.holdings[0].value, null);
  assert.equal(data.holdings[0].gain, null);
});

test("rejects ambiguous accounts and invalid broker pages", async () => {
  await assert.rejects(() => loadPortfolio(async () => result({ accounts: [] })), /identify/);
  const call = async (name) => name === "get_accounts"
    ? result({ accounts: [{ account_number: "1234", agentic_allowed: true }] })
    : result({});
  await assert.rejects(() => loadPortfolio(call), /Missing/);
});
