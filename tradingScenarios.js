/**
 * @typedef {object} ScenarioParameters
 * @property {number|null} maxPositionPct
 * @property {number|null} stopLossPct
 * @property {boolean} stopRequired
 * @property {number|null} trailingStopPct
 * @property {number|null} maxSpreadPct
 * @property {boolean} shortingAllowed
 * @property {string} optionsMode
 * @property {number} leveragePct
 * @property {string} rebalanceFrequency
 * @property {number|null} riskPerTradePct
 * @property {number|null} dailyLossCapPct
 * @property {number|null} drawdownPausePct
 * @property {number} assumedSlippagePct
 * @property {number} assumedFeeDollars
 * @property {Record<string, string|number|boolean|null|string[]>} strategy
 */

/** @typedef {{id:string, icon:string, label:string, risk:string, summary:string, best:string, failure:string, parameters:ScenarioParameters, sources:string[]}} TradingScenario */

const diversification = "https://www.investor.gov/introduction-investing/getting-started/asset-allocation";
const options = "https://www.optionseducation.org/strategies/all-strategies/covered-call-buy-write";
const cashSecuredPut = "https://www.optionseducation.org/strategies/all-strategies/cash-secured-put";
const bollinger = "https://www.bollingerbands.com/bollinger-band-rules";
const momentum = "https://www.sciencedirect.com/science/article/pii/S0304405X11002613";
const stops = "https://www.finra.org/investors/insights/stop-orders-factors-consider-during-volatile-markets";
const risks = "https://www.finra.org/rules-guidance/rulebooks/finra-rules/2270";

/** @type {TradingScenario[]} */
export const TRADING_SCENARIOS = [
  {
    id: "conservative-dca", icon: "DC", label: "Conservative DCA", risk: "Low",
    summary: "Schedule diversified ETF purchases and rebalance with a drawdown pause.",
    best: "Long horizons and diversified investments; regular purchases avoid relying on a single entry date.",
    failure: "Broad declines, fees, or remaining in cash after a pause can still cause losses or missed gains.",
    parameters: { maxPositionPct: 10, stopLossPct: null, stopRequired: false, trailingStopPct: null, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "None", leveragePct: 0, rebalanceFrequency: "Monthly; at most one trade per weekday",
      riskPerTradePct: null, dailyLossCapPct: null, drawdownPausePct: 15, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { instruments: "Broad ETFs", symbols: ["VTI", "VXUS", "BND", "BNDX", "SCHB", "SCHF", "SCHZ", "IEMG", "TIP", "VCIT"],
        scheduledBuy: true, rebalance: true } }, sources: [diversification],
  },
  {
    id: "options-income", icon: "OP", label: "Options Income", risk: "Moderate",
    summary: "Covered calls and cash-secured puts, avoiding earnings week and wide spreads.",
    best: "Relatively stable or moderately rising markets when option premiums compensate for risk.",
    failure: "Assignment, gaps, wide spreads, capped upside and stock losses can overwhelm premium income.",
    parameters: { maxPositionPct: null, stopLossPct: null, stopRequired: false, trailingStopPct: null, maxSpreadPct: 5,
      shortingAllowed: false, optionsMode: "Covered calls / cash-secured puts", leveragePct: 0, rebalanceFrequency: "Per option expiry",
      riskPerTradePct: null, dailyLossCapPct: null, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { minDte: 30, maxDte: 45, avoidEarningsWeek: true, earningsWindow: "Current Monday-Sunday, including look-back",
        order: "mid-price limit only" } }, sources: [options, cashSecuredPut],
  },
  {
    id: "trend-rider", icon: "TR", label: "Trend Rider", risk: "High",
    summary: "MACD and rate-of-change breakouts with an 8% trailing stop.",
    best: "Persistent, liquid trends that continue after a breakout.",
    failure: "Sideways whipsaws, gaps and delayed fills can turn repeated entries into losses.",
    parameters: { maxPositionPct: null, stopLossPct: null, stopRequired: true, trailingStopPct: 8, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "None", leveragePct: 0, rebalanceFrequency: "On signal",
      riskPerTradePct: 5, dailyLossCapPct: 2, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { universe: "AAPL only", indicators: ["MACD (12, 26, 9)", "10-day rate of change"],
        entry: "20-day high breakout", maxTradeDollars: 250, entryChecks: "Once per trading day",
        protectionChecks: "About once a minute while connected during regular hours" } }, sources: [momentum, stops],
  },
  {
    id: "mean-reversion", icon: "MR", label: "Mean Reversion", risk: "Moderate",
    summary: "Trade large-cap snap-backs at Bollinger extremes and |z| >= 2.",
    best: "Liquid markets that oscillate around a stable mean.",
    failure: "A sustained crash can keep prices extreme; averaging down compounds the risk.",
    parameters: { maxPositionPct: null, stopLossPct: 5, stopRequired: true, trailingStopPct: null, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "None", leveragePct: 0, rebalanceFrequency: "On signal",
      riskPerTradePct: null, dailyLossCapPct: null, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { indicators: ["20-day Bollinger Bands", "z-score"], minAbsZ: 2, universe: "AAPL (liquid large-cap)",
        maxTradeDollars: 250, averagingDown: false, martingale: false } }, sources: [bollinger, stops, risks],
  },
  {
    id: "grid-sideways", icon: "GR", label: "Grid Sideways", risk: "Moderate",
    summary: "Place an evenly spaced limit ladder and pause outside its price band.",
    best: "A liquid market repeatedly trading inside a well-defined range.",
    failure: "Breakouts can leave inventory exposed; spreads and fees erode repeated small gains.",
    parameters: { maxPositionPct: null, stopLossPct: null, stopRequired: false, trailingStopPct: null, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "None", leveragePct: 0, rebalanceFrequency: "Each grid fill",
      riskPerTradePct: null, dailyLossCapPct: null, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { universe: "AAPL", order: "evenly spaced buy/sell limits", lowerBand: null, upperBand: null,
        levels: 5, lotDollars: 100, pauseOnBreakout: true } }, sources: [risks],
  },
  {
    id: "bearish-hedge", icon: "BH", label: "Bearish Hedge", risk: "High",
    summary: "Defensive shorts, protective puts or inverse ETFs on bearish momentum and volume.",
    best: "A sustained downturn where the hedge offsets losses in an existing exposure.",
    failure: "Reversals, option decay, inverse-fund tracking and short squeezes can cause losses.",
    parameters: { maxPositionPct: 15, stopLossPct: 5, stopRequired: true, trailingStopPct: null, maxSpreadPct: null,
      shortingAllowed: true, optionsMode: "Protective puts", leveragePct: 0, rebalanceFrequency: "On signal",
      riskPerTradePct: null, dailyLossCapPct: null, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { trigger: "SPY negative 10-day ROC, down-volume share >= 65%, relative volume >= 1.5",
        instruments: ["SH (unleveraged inverse ETF)"], alternativeDesigns: ["shorts", "protective puts"],
        executedShorts: false, executedOptions: false, maxTradeDollars: 1500 } }, sources: [options, risks],
  },
  {
    id: "high-spender", icon: "!!", label: "High Spender / Risky Trader", risk: "Very High",
    summary: "Aggressive allocation and frequent momentum trades, optionally using short-dated calls.",
    best: "Strong directional moves with sufficient liquidity; even then losses can be substantial.",
    failure: "Option decay, wide spreads, rapid reversals, fees and slippage can quickly destroy capital.",
    parameters: { maxPositionPct: 25, stopLossPct: 5, stopRequired: true, trailingStopPct: 8, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "Optional calls OFF; equity simulation only", leveragePct: 0, rebalanceFrequency: "Every 5 minutes; max 10 entries/day",
      riskPerTradePct: null, dailyLossCapPct: 2, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { universe: "AAPL", confirmationRequired: true, maxEntriesPerDay: 10, intervalMinutes: 5,
        optionalCallsEnabled: false, entry: "MACD/ROC breakout; no averaging down" } }, sources: [risks, options],
  },
  {
    id: "kill-switch", icon: "STOP", label: "Kill Switch / Cash", risk: "Safety",
    summary: "Lock new Orbit orders and paper decisions until manually re-armed.",
    best: "When pausing this Orbit version's new orders is more important than maintaining automation.",
    failure: "The lock cannot cancel live orders, protect existing holdings or stop other versions.",
    parameters: { maxPositionPct: 0, stopLossPct: null, stopRequired: false, trailingStopPct: null, maxSpreadPct: null,
      shortingAllowed: false, optionsMode: "None", leveragePct: 0, rebalanceFrequency: "Halted",
      riskPerTradePct: 0, dailyLossCapPct: null, drawdownPausePct: null, assumedSlippagePct: 0, assumedFeeDollars: 0,
      strategy: { lockUntilRearmed: true, cancelPaperRuns: true } }, sources: [risks],
  },
];

export function tradingScenario(id) {
  return TRADING_SCENARIOS.find(scenario => scenario.id === id) ?? null;
}

for (const scenario of TRADING_SCENARIOS) {
  if (scenario.id === "options-income") {
    scenario.parameters.strategy = { ...scenario.parameters.strategy, universe: "KO", contractMultiplier: 100,
      pricing: "Theoretical European approximation, historical volatility, 0% interest; expiry-only assignment",
      minDte: 30, maxDte: 45, targetDte: 35, modeledSpreadPct: 2, strikeOffsetPct: 5 };
    scenario.parameters.assumedFeeDollars = 0.65;
  } else if (["grid-sideways", "bearish-hedge", "high-spender"].includes(scenario.id)) {
    scenario.parameters.assumedSlippagePct = scenario.id === "grid-sideways" ? 0 : 0.05;
    scenario.parameters.assumedFeeDollars = 0.01;
  }
  Object.freeze(scenario.parameters.strategy);
  Object.freeze(scenario.parameters);
  Object.freeze(scenario);
}
Object.freeze(TRADING_SCENARIOS);

/**
 * Live templates are manual cash-equity workflows, not the paper execution engines.
 * @type {ReadonlyArray<{id:string,label:string,icon:string,risk:string,summary:string,symbols:readonly string[],supported:boolean,maxPositionPct:number|null,stopSuggestionPct:number|null,limitation:string}>}
 */
export const LIVE_SCENARIOS = Object.freeze(TRADING_SCENARIOS.map(scenario => Object.freeze({
  id: scenario.id, label: scenario.label, icon: scenario.icon, risk: scenario.risk,
  supported: !["options-income", "grid-sideways"].includes(scenario.id),
  symbols: Object.freeze(scenario.id === "conservative-dca" ? ["VTI", "VXUS", "BND", "BNDX", "SCHB", "SCHF", "SCHZ", "IEMG", "TIP", "VCIT"]
    : scenario.id === "bearish-hedge" ? ["SH"] : ["trend-rider", "mean-reversion", "high-spender"].includes(scenario.id) ? ["AAPL"] : []),
  maxPositionPct: scenario.parameters.maxPositionPct,
  stopSuggestionPct: scenario.id === "trend-rider" ? 8 : scenario.parameters.stopLossPct,
  summary: scenario.id === "conservative-dca" ? "Review a cash-funded ETF purchase; 10% holding cap."
    : scenario.id === "trend-rider" ? "Manually review an AAPL momentum entry; no automatic trailing exit."
    : scenario.id === "mean-reversion" ? "Manually review an AAPL rebound entry; no automated mean exit."
    : scenario.id === "bearish-hedge" ? "Review an SH cash purchase; 15% holding cap, no borrowed shorts."
    : scenario.id === "high-spender" ? "Very high risk AAPL template; 25% holding cap, $20/order still applies."
    : scenario.id === "kill-switch" ? "Global Orbit lock; stops paper decisions and new real submissions."
    : scenario.id === "options-income" ? "Unavailable live: theoretical options are not broker-ready."
    : "Unavailable live: simulated grid touch fills are not broker orders.",
  limitation: scenario.id === "options-income" || scenario.id === "grid-sideways"
    ? "Paper-only engine. Live order lifecycle, liquidity and obligation safeguards are not implemented; live activation is blocked."
    : scenario.id === "kill-switch" ? "Does not liquidate holdings or guarantee cancellation of already submitted orders."
    : "Manual entry template only. No scheduled buys, indicator gating, automatic strategy exits, trailing stop, daily-loss or drawdown breaker. Auto Sell is a separate real-money control, not this strategy's paper protection.",
})));

/** @type {Record<string, {meaning:string, caution:string, startingRanges:Record<string,string>}>} */
export const GUARDRAIL_HELP = {
  "Position cap": {
    meaning: "The largest share of total paper account value that one holding may use. 10% of $10,000 is $1,000. This is not a maximum possible loss.",
    caution: "Diversification reduces concentration, not market risk. Price moves can put an existing position over its cap between checks.",
    startingRanges: { Low: "5-10% per holding", Moderate: "5-15% per holding", High: "10-15% per holding", "Very High": "Up to 25%; large losses possible", Safety: "0% new entries" },
  },
  "Stop loss": {
    meaning: "Exit when the sampled price falls this far below entry. A 5% stop on a $100 entry triggers around $95.",
    caution: "Tight stops can cause repeated losses; wide stops risk more. Gaps and outages can bypass the threshold. Stops are not guaranteed fills.",
    startingRanges: { Low: "Do not invent a stop for DCA; review diversification instead", Moderate: "3-5% for a paper equity experiment", High: "5-8% for a paper equity experiment", "Very High": "5% fixed stop plus a daily breaker", Safety: "No new trades" },
  },
  "Trailing stop": {
    meaning: "An exit threshold that follows the highest sampled price. An 8% trail after a $120 peak triggers near $110.40.",
    caution: "It can help retain gains but does not guarantee a profit; volatile sideways markets can repeatedly trigger it.",
    startingRanges: { Low: "Not used by DCA", Moderate: "5-8% if the strategy uses a trail", High: "8% starting example", "Very High": "8% plus a fixed stop; not protection against gaps", Safety: "No entries" },
  },
  "Max spread": {
    meaning: "The ask-minus-bid width divided by the midpoint, as a percent. A $1.95 bid and $2.05 ask have a 5% spread.",
    caution: "Options Income models its spread; it does NOT measure live option liquidity. A small modeled spread is not a fill guarantee.",
    startingRanges: { Low: "Prefer liquid products; 1% illustrative filter", Moderate: "1-5% illustrative options filter", High: "Keep <=5%; risk is no reason to accept poor liquidity", "Very High": "Keep <=5%; spread/fee drag can overwhelm gains", Safety: "No orders" },
  },
  "Risk per trade": {
    meaning: "Modeled loss at the stop distance, not the dollars invested. A $1,000 position with an 8% stop has about $80 modeled risk before gaps.",
    caution: "Actual losses can exceed this estimate. No stop means this estimate cannot reliably constrain risk.",
    startingRanges: { Low: "0.25-0.5% equity risk example", Moderate: "0.5-1% equity risk example", High: "1-2%; the current Trend preset allows 5% and is riskier", "Very High": "Do not equate 25% allocation with safe risk", Safety: "0%" },
  },
  "Daily loss cap": {
    meaning: "Stop new entries after account value drops this percent from the first successful check that trading day. 2% of $10,000 is $200.",
    caution: "The first-check baseline excludes earlier overnight losses. It is sampled, not a guaranteed maximum loss or a reset of your account.",
    startingRanges: { Low: "0.5-1% illustrative breaker", Moderate: "1% illustrative breaker", High: "1-2% illustrative breaker", "Very High": "2% hard sampled breaker; do not increase it to chase losses", Safety: "Halted" },
  },
  "Drawdown pause": {
    meaning: "Pause when account value falls this far from its highest recorded value. A 15% drop from a $10,000 peak pauses near $8,500.",
    caution: "A pause does not sell all holdings or undo losses. The DCA pause may be exceeded while disconnected or outside regular hours.",
    startingRanges: { Low: "5-10% cautious review range; current DCA is 15%", Moderate: "10-15% illustrative review range", High: "15% is already a substantial loss", "Very High": "Do not remove the daily circuit breaker", Safety: "Manually re-arm only after review" },
  },
  "Leverage cap": {
    meaning: "Borrowed exposure beyond cash. 0% means no borrowing; 250% is not an allowed spending setting.",
    caution: "This app's paper strategies do not borrow. No preset click grants access to real money.",
    startingRanges: { Low: "0%", Moderate: "0%", High: "0%", "Very High": "0%", Safety: "0%" },
  },
  "Shorting": {
    meaning: "Selling borrowed stock to profit from a fall. Bearish Hedge uses SH instead; it does not open real or simulated short positions.",
    caution: "Shorts can lose more than the original investment. Inverse ETFs have their own tracking and reversal risks.",
    startingRanges: { Low: "OFF", Moderate: "OFF", High: "Only a fully understood, bounded paper hedge", "Very High": "OFF in this implementation", Safety: "OFF" },
  },
  "Options": {
    meaning: "Contracts with strike prices and expiry dates. A covered call needs 100 shares; a cash-secured put reserves enough cash for assignment.",
    caution: "Options Income is theoretical and excludes early assignment/dividends. Premium income does not cancel stock losses.",
    startingRanges: { Low: "OFF", Moderate: "One covered or cash-secured theoretical contract; 30-45 DTE", High: "Use simulation; protective puts are not executed here", "Very High": "Optional calls OFF here", Safety: "No new contracts; existing obligations remain" },
  },
  "Rebalance": {
    meaning: "How often the strategy considers changing holdings. DCA adjusts ETF weights; other bots wait for their defined price signals.",
    caution: "More frequent trading increases cost and noise. It does not guarantee more profit. Checks require the running app and market data.",
    startingRanges: { Low: "Monthly", Moderate: "Daily signal checks", High: "Daily entries with minute-by-minute protection", "Very High": "Five-minute signals, max ten entries/day", Safety: "Halted" },
  },
  "Fee assumption": {
    meaning: "An estimated cost charged inside the simulation, not a broker fee quote. New equity profiles use $0.01/trade; options use $0.65/contract.",
    caution: "Real fees, taxes, regulatory charges and price impact can be higher. Older profiles model zero fees.",
    startingRanges: { Low: "Include actual broker costs before trusting results", Moderate: "Include fees on every simulated trade", High: "Stress-test higher fees", "Very High": "Fee drag grows with frequency", Safety: "No new trade fees" },
  },
  "Slippage assumption": {
    meaning: "A modeled worse fill than the quote. 0.05% on a $100 quote is about $0.05 per share, before fees.",
    caution: "The default is an assumption, not a measured guarantee. Grid/option limit touch fills and zero-cost bid fills can overstate results.",
    startingRanges: { Low: "Stress-test nonzero costs", Moderate: "0.05-0.10% illustrative equity stress range", High: "0.10-0.25% illustrative stress range", "Very High": "Larger gaps/spreads can dominate any assumption", Safety: "No new fills" },
  },
};

export function guardrailExplanation(label, risk) {
  const help = GUARDRAIL_HELP[label];
  const specific = {
    "Max trade dollars": "The profile's dollar ceiling for a single order. Confirmed full funds replaces the $250 ceiling for Trend/Mean only; cash and modeled-risk checks still apply. Hedge retains its $1,500 fee-inclusive ceiling.",
    "Min dte": "Minimum days to option expiry: 30. Shorter expiries change faster and carry more timing risk.",
    "Max dte": "Maximum days to option expiry: 45. Longer expiries tie up collateral and expose you to more events.",
    "Target dte": "The theoretical option is opened with 35 days to expiry, inside the 30-45 day window.",
    "Avoid earnings week": "Do not open a theoretical option during the current Monday-Sunday earnings week, even after an announcement. Missing calendar data blocks entry.",
    "Earnings window": "The full current Monday-Sunday calendar interval, including earlier announcements, not just the next seven days.",
    "Order": "The assumed fill mechanism: an option midpoint or evenly spaced stock limits. Touching the price in this simulation does not guarantee a real fill.",
    "Universe": "Only these stocks may be traded by this preset. It cannot automatically adopt arbitrary holdings without saved protection.",
    "Instruments": "The permitted assets for this strategy. Broad ETFs spread exposure; SH is an inverse ETF, not a short position.",
    "Symbols": "The permitted ETF tickers for DCA. The bot aims for equal weights with a 10% purchase cap, not a guarantee of diversification across underlying assets.",
    "Indicators": "Mathematical signals computed from completed daily prices. MACD/ROC look for momentum; Bollinger bands/z-score look for extremes.",
    "Entry": "The conditions required before opening a position. A signal is a rule, not evidence that a future gain is likely.",
    "Entry checks": "How often a new position can be considered. Once daily means the bot may leave cash unused even with full-funds permission.",
    "Protection checks": "Sampled exits run roughly once a minute during regular hours while connected, not continuously at the broker.",
    "Min abs z": "A z-score of 2 means about two sample standard deviations from the 20-day mean. Mean Reversion needs the lower extreme and an upward turn, not just any absolute z-score.",
    "Averaging down": "Adding money after a price decline. It is disabled here because it increases exposure when the thesis may be wrong.",
    "Martingale": "Increasing stakes after losses in an attempt to recover them. It is disabled; losses must not trigger larger bets.",
    "Scheduled buy": "DCA considers purchases on its daily schedule during monthly rebalancing; it never buys just because cash is available.",
    "Rebalance": "Adjust holdings toward target ETF weights, selling non-ETF or excess paper exposure first.",
    "Lower band": "The bottom price boundary of the grid. A price below it cancels pending simulated orders and pauses; it does not sell existing inventory.",
    "Upper band": "The top price boundary of the grid. A price above it cancels pending simulated orders and pauses until the range is reviewed.",
    "Levels": "Five evenly spaced ladder prices inside the reviewed grid band. More orders do not guarantee more profit.",
    "Lot dollars": "Each grid order uses about $100, with cash reservations and modeled fees. Full-funds permission does not enlarge these lots.",
    "Pause on breakout": "Stop the grid when price moves outside the band. Inventory remains exposed while the bot is paused.",
    "Trigger": "The SPY bearish-momentum and historical-volume conditions required for an SH entry. Historical volume is a proxy, not live buy/sell order imbalance.",
    "Alternative designs": "Possible strategy concepts listed for context, not implemented trades. Protective puts and actual shorts are not executed by the hedge.",
    "Executed shorts": "False: this simulation does not borrow and short stock. SH is the implemented bearish asset.",
    "Executed options": "False for Hedge: no protective put is opened. The Options Income preset is the separate theoretical implementation.",
    "Confirmation required": "The very-high-risk profile requires a visible warning and confirmation before selection, plus a separate paper start.",
    "Max entries per day": "At most ten Risky Trader entries per market day. Losing trades do not entitle the bot to exceed this count.",
    "Interval minutes": "Five minutes between Risky entry checks. Protective exits use the more frequent regular scheduler.",
    "Optional calls enabled": "False: short-dated momentum calls are not implemented or enabled.",
    "Contract multiplier": "One standard contract represents 100 shares. A $50 strike put needs roughly $5,000 cash collateral, not just its premium.",
    "Pricing": "Theoretical European option pricing using historical volatility and zero interest. It excludes dividends, early American assignment and real chain liquidity.",
    "Modeled spread pct": "An assumed 2% option bid/ask spread compared with a 5% ceiling. This is not a live quote filter or evidence of liquidity.",
    "Strike offset pct": "The modeled strike is 5% above the stock for a call or below it for a put. Assignment and stock-price losses can still occur.",
    "Lock until rearmed": "Stop new submissions from this Orbit version until manually re-armed. Already-submitted orders and other apps are unaffected.",
    "Cancel paper runs": "Invalidate in-flight paper decisions and cancel pending simulated grid orders. This does not liquidate holdings or cancel option obligations.",
  }[label.toLowerCase().replace(/^./, character => character.toUpperCase())];
  return help ? { meaning: help.meaning, caution: help.caution, startingRange: help.startingRanges[risk] ?? help.startingRanges.Moderate }
    : { meaning: specific ?? "A strategy-specific assumption used to define this paper experiment. Review the strategy description and source links.",
      caution: "This is not evidence that the strategy will be profitable or appropriate for you.", startingRange: "Keep the preset default until you understand and test it." };
}
