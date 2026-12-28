# Robinhood position monitor — read only

## Portfolio dashboard

**Standalone app (no Node install needed):** run `npm run build:exe` once in
this folder, then double-click `dist\Orbit.exe`. It opens the dashboard in your
browser and keeps running in its window. Close that window to stop it. Rebuild
the exe after any change to the dashboard files.

On desktop, the portfolio charts sit between the account tools and Auto Sell.
Holdings appear in one horizontally scrollable row above the market tables
and price alerts. Each card shows the estimated cost of the shares you still
hold beneath their current position value. Stock scans sit below Price alerts
in the middle column.
The stock allocation chart excludes cash; hover, focus or select a slice for
its value and share. The gain/loss list can be sorted and scrolled; select a
row to see its estimated dollar change and value. These views do not place orders.
Hover or focus the live movers ticker to pause it. With reduced motion enabled,
the ticker stays still and can be scrolled.

**Profitable sales journal** saves completed equity sales with positive
broker-reported realized gains for later review, not automatic rebuying.
The **Sales Journal** tab shows all saved realized equity sales, including
losses, and can export all of them to CSV.
Home and Sales Journal show **Sold-stock profits**, **Sold-stock losses** (as
a positive amount), and **Net realized gain / loss** (profits minus losses).
Totals use all saved completed equity sales for the last successfully imported
account, including losing sales, even when the profitable-sales list is filtered.
They exclude open holdings, pending orders, deposits and withdrawals; sale
proceeds are not profit. Missing history displays `--`, rather than a zero gain.
Offline or failed refreshes are labeled and retain the last saved totals.
**Today's money made (net)**, **Today's realized profits** and **Today's realized
losses** appear alongside the overall totals on Home and Sales Journal.
They use the completed sale's Eastern-time calendar date (including daylight
saving time), not the import date or your browser's time zone. Today's net is
profits minus losses and can be negative; gains are green and losses red.
No history displays `--`; an imported history with no sales today displays $0.
These are saved broker-reported results, not live open-position gains or
guaranteed available cash. Check the last-import timestamp for freshness.
Home shows these figures in a full-width row grouped into Account snapshot,
Today's sales, and All-time sales; changing the layout does not change how
the figures are calculated. Existing saved layouts move the account overview
to the new top row while preserving the other sections.
It imports the eligible Robinhood account's full realized-trade history when
connected, refreshes every 15 minutes while running, and has a manual refresh.
Sales are stored by account in `%LOCALAPPDATA%\position-monitor\profit-journal.sqlite`,
outside the EXE, and can be downloaded as a readable CSV. The last successful
import remains available offline. Failed or incomplete imports do not replace
saved entries. Broker corrections may change reported results; if a correction
changes a trade's identifying details, a duplicate may remain. This is not a tax
record, a profit guarantee, or an instruction to trade.
The profitable-sales view is on the Sales Journal tab; real-money scenario
presets are on their own tab rather than Home. Their settings and safeguards
are unchanged. Automation controls show concise summaries; detailed risks and
activity remain expandable.

Select a panel heading to collapse or expand it. Top-level panel state is saved
on this PC through authenticated `/api/ui-panels` and survives refreshes,
app restarts and changing dashboard ports. Save/load failures are visible with
a retry button; session state remains as a fallback while loading.
**Refresh all data**, beside the page tabs, re-requests account data, history,
paper state, bot/preset settings, alerts, buy budget and connected market tables.
It works from either tab, prevents repeat clicks while running and leaves
trading switches unchanged. It does not submit orders, replay paper decisions,
generate AI research or clear scanner caches/cooldowns. Panel errors remain
visible; disconnected broker data cannot be refreshed.

### Recovering a research lock

The **Research lock recovery** section in researched buying is for a verified
dead-owner `researched-buy-research.lock` only. On Windows, turn researched
buying OFF, check Robinhood's open and recent orders, and close every other
Orbit instance on this machine and elsewhere. Check both confirmations and
select **Recover stale research lock**. The app preserves the lock as a
`.recovered-...` file; it does not place or cancel orders, reset reservations,
or clear `equity-automation.lock`. Active, unreadable, or uncertain locks
remain blocked. Server/container button recovery is disabled: stop all
instances and inspect locks manually. Never remove an uncertain equity lock
without reviewing broker activity and ensuring all other instances have stopped.
The researched-buy panel highlights a stale or uncertain lock and links to
these checks. Repeated checks keep the blocked status visible without printing
the same research-lock warning every minute.
On Windows, new research-run locks are released by the operating system when
Orbit's process exits, including abnormal termination. Interrupted paid
research blocks scheduled retries for 24 hours by default; the separately
confirmed interrupted-retry option described below can retry earlier. Existing locks and locks
created while saving AI settings are not automatically removed; storage or
system failures can still require manual recovery. Equity-order locks are
unchanged.

Updated Orbit versions use a local instance guard and refuse a second updated
instance on the same machine. They do not close existing processes or detect
older versions or instances on other machines; close those manually first.
The guard cannot prevent independently configured instances from running.
On a double-click launch, a startup error stays visible until Enter is pressed.
If another instance is running, review its bot switches and orders, close it,
then launch the desired version. Closing Orbit does not cancel submitted orders.

Auto Sell's **Daily estimated sell cap ($)** limits the total quote-based gross
value of reserved sell requests per Eastern calendar day ($0 means no extra
dollar cap). Whole-position orders exceeding the remaining budget are skipped,
including stop-loss sells; positions are not partially liquidated to use it up.
Market fills can exceed the estimates: this is not a hard cap on actual proceeds
or a loss limit. It is saved across restarts and shared by this version's app
instances. Failed/unclear reserved requests still count; OFF/ON does not clear
them. Older reservations with unknown amounts block capped trading until the
next day or explicit removal of the cap. Saving the dollar cap replaces the old
order-count cap, with confirmation while ON. It does not limit other bots/manual
orders. Close older executables before relying on it.

If a sell quote is missing, inactive or stale, Auto Sell refreshes all quotes
once before making any decision. If a valid quote is still unavailable, the
entire sell check stays blocked and the next scheduled check tries again by
default. Each sell mode separately offers a confirmed, opt-in quote policy to
skip affected holdings after the retry and continue checking other holdings.
For Daily Auto Sell, select **Skip that holding after retry; check others** and
save the limits. For AI automatic selling, turn it OFF, select **Skip individual
holdings with unusable quotes after a refresh; check others**, then re-enable and
confirm. The AI policy applies both before the model review and during its final
broker recheck; skipped symbols appear in its warning. Existing settings remain
unchanged until explicitly confirmed.
Skipped holdings have no protection from that check and are shown in status
and activity; other holdings can receive **real sell orders** immediately if
the mode is ON. A stale holding is never sold using its stale bid. Broker
response errors, incomplete pagination and missing average cost still stop the
entire check.
When available, the error identifies the specific quote problem, such as an
inactive quote, invalid bid or a bid older than 60 seconds. Check the stock in
Robinhood if it persists; the retry cannot make Robinhood provide a fresh quote.
Scheduled sell and automatic-buy checks within this Orbit process queue for
the equity lock instead of competing with each other. Manual operations, older
instances, other machines or an uncertain/crashed lock can still cause waiting
or require investigation. Orbit never clears an uncertain equity lock or retries
an unclear order automatically.

Auto-buy uses **Batch dollars** and **Dollars per stock**, without a fraction
control. **Set $1 per stock** keeps your batch amount: a $6 batch buys six stocks.
The batch must divide exactly by the per-stock amount, with 1-100 stocks.
Save the rules (confirm if a bot is ON). Cash must cover the batch and buying
power must be greater than it; regular hours, pending orders, intervals, eligible
stocks and broker approval can still delay or reject buys. These are dollar-sized
fractional orders, not whole shares priced at $1. No shortcut places an order.
**Daily auto-buy cap ($)** limits reserved batch dollars for this bot only.
For example, a $5 batch with a $10 cap permits two batches in that trading day,
subject to cash/interval/other checks. The full batch is reserved atomically
before its first quote/order, shared by app instances and retained across
restarts or partial/unclear failures. OFF/ON and changing the cap never erase
usage. By default a batch that does not fit is skipped. The separately
confirmed **smaller batches** option requires a positive cap and may reduce
the number of stocks, or the per-stock amount for one stock, to fit verified
cash, buying power, remaining eligible tickers and daily request budgets. Saved
batch rules do not change; all other safeguards still apply. The cap covers
Orbit's requested principal, not outside orders, fees or actual market fills,
which may exceed the requested amounts. $0 preserves the
existing shared $1,000 Orbit buy cap without an extra bot-specific limit.
Reservations use the UTC ledger day (the same date as the Eastern regular
session). Older batches lacking saved amounts block a positive new cap for that
day instead of being assumed free. Broker fees are not included in requested
principal. Save auto-buy rules and confirm if a bot is ON.
The panel separates saved rules, today's budget and the latest shared scheduler
result; an interval wait includes its earliest eligible check. Pending approvals
or another active check are not order failures. Use **Why it may be waiting**,
review Robinhood and close unused app instances; do not clear an active lock.
**Check funds & status**, beneath the saved cash snapshot, performs a manual
status-only broker refresh. It verifies the saved account, funds, holdings and
open orders, updates the persisted snapshot, and lists cash, cap, interval,
pause, market-hours and supported-ticker blockers using saved rules. Unsaved
fields do not apply. It uses the same equity/buy locks and bounded broker calls;
busy locks and failed/disconnected checks are explicit, not silently bypassed.
It never submits orders, changes latches/rules, clears pauses, reconciles budget
records, or resets the scheduler interval. ON bots may still trade independently
on later scheduled checks.
When old versions left complete `submitted` batches without budget records,
**Reconcile earlier batches** requires confirmation, verifies the connected saved
account, and locks both equity automation and the shared buy ledger. Only the
old exact machine-generated success record (count × requested dollars) is
accepted, and today's ledger must cover both the amount and ticker count.
Unclear/failed/incomplete records, missing ledger evidence or changed settings
fail closed without partial writes. Reconciliation records requested spending,
not verified fills, and neither resets caps nor submits orders. Already ON bots
may resume at a later eligible check. This repair is separate from changing
rules or manually removing a cap.
Long descriptions in the three automation panels are under **How it works &
risks**, while real-money warnings and status remain visible.
On desktop, the scrollable automation column fills the available overview height.
Filter holdings by ticker and by gain or loss.

**Edit layout** in the top toolbar unlocks section rearrangement. Drag a
section's handle before/after another section or into a highlighted area.
The Move-to-area selector and Up/Down buttons provide touch and keyboard
alternatives. Sections can move between the overview columns, full-width rows,
and market columns. Robinhood connection status and controls stay in the
top-right profile, AI Bots stays in the left column, and ticker lookup is
within Positions.
Select **Save layout** to keep changes, **Cancel** to undo this edit, or
**Reset layout** to preview the original arrangement before saving.
Layout order is stored through authenticated `/api/layout` in the local
SQLite settings table, so it survives refreshes, restarts and changing ports.
It is shared by dashboard sessions using this Windows app-data folder.
Moving a section does not recreate it or change its controls, data or trades.
Failed saves remain in edit mode with an explicit error and can be retried.

**History tools** can restrict the chart to a recent period, inspect individual
saved samples, and export the selected period as a CSV. These are local
account-value snapshots, not investment returns adjusted for deposits or
withdrawals.

**Orbit daily buy budget** shows how much remains under Orbit's request cap,
not how much buying power you have.

### Orbit assistant and request queue

The assistant accepts general questions and processes them FIFO, with up to 10
waiting requests. Cancel waiting requests individually. Requests and answers
exist only in the open page; they are not saved or resumed after refresh.
Each question is independent (no conversation history is sent).

The assistant has a full-width research desk, a general-question composer above
the collapsible Discover stock ideas section, multiline input (Enter to send,
Shift+Enter for a new line), clear-input button, character count, prompt shortcuts, queue status,
copy-answer buttons, optional follow-replies scrolling, and Clear finished.
Clearing finished requests preserves waiting work and unapproved buy proposals.
Stock details also offers **Ask AI about this stock**, which queues a general
question using the ticker only and opens the assistant. It sends no holdings or
account details, does not use live news or prices, and places no order.

**Discover stock ideas:** choose 1-10 stocks, Short term (days to weeks) or
Long term (3-5 years), and Lower/Higher relative risk, then select Research.
Orbit uses the configured provider for dated public news/analysis searches and
asks its model to analyze the sourced evidence. Ollama retrieves search excerpts;
OpenAI uses hosted web search and cited AI-generated summaries, not verbatim
article text. Each stock card shows an
upside thesis, material downside, filter fit, checks before buying, and linked
sources. The response must have the exact requested count, distinct tickers,
complete explanations, and citations to retrieved sources, or it fails explicitly.
Source links do not prove every model claim: read the articles and verify them.
Stock cards appear in full-width rows. The displayed retrieval time is not a publication date or a real-time quote.
Search snippets can be stale or incomplete; lower risk does not mean safe.
Research is general information, not personalized suitability or guaranteed returns.

Research sends only the selected count/horizon/risk and public search excerpts
to the configured provider, not your holdings, balances, or account details. Web search and
inference require applicable API access/credits. Billing/quota errors explain
where to check billing; research never falls back to invented unsourced picks.
Prepare $1 buy on a research card only fills the composer. Edit the amount,
queue it, review the proposal and confirm before any buy is submitted.
All existing approved-ticker and trading limits still apply.

General questions go to your configured AI provider. Ollama remains the default,
using `deepseek-v4.1-flash`; optional OpenAI setup is below. Only the
question and a fixed instruction are sent, never automatic portfolio context.
Do not enter secrets or personal/account information. Cloud availability and
model access depend on your provider account. Failures are shown without retry.

The server reads `OLLAMA_API_KEY`, or decrypts
`%LOCALAPPDATA%\position-monitor\ollama-api-key.dpapi` with Windows DPAPI for
the current Windows user. No key is included in the browser or executable.
Revoke and replace any key previously shared in chat before cloud use.

#### Optional OpenAI setup (instead of Ollama)

**Revoke the key pasted in chat and generate a new key first. Do not paste the
replacement into chat or source code.** A ChatGPT subscription is separate from
OpenAI API billing. Set an API project spending limit and inspect current model
and web-search pricing before enabling researched buying.

Close every old Orbit instance and turn researched buying OFF before switching
providers. Existing ON settings persist and can authorize real trades after
reconnection. Selecting OpenAI never enables or disables a bot; inspect its
switches before connecting Robinhood. Old research pools are invalidated when
the actual OpenAI model changes; older Ollama research pools cannot be used by
the OpenAI researched-buy bot.

The easiest setup is the **AI Settings** tab:

1. Open `dist\Orbit-OpenAI-Only-Research-And-Stats.exe` after closing older Orbit instances.
2. Turn **Researched Auto Buy** and **Paper Trading** OFF; wait for active AI
   requests to finish.
3. Open **AI Settings**, select **OpenAI / ChatGPT API**, keep the suggested
   model or enter a supported one, and enter the **new** key in the password field.
4. Select **Save AI settings securely** and confirm. No cloud request or trade
   happens when saving. A blank key keeps the saved key for that provider.
5. With buying still OFF, return to Home and confirm **Research now**. Inspect
   the fresh timestamp, accepted/excluded stocks and clickable source links
   before deciding whether to enable buying.

The provider/model are saved in
`%LOCALAPPDATA%\position-monitor\ai-settings.json`. Keys are separate
Windows current-user DPAPI files, never plaintext in that JSON, returned in
API responses, or stored in browser storage. The password field clears after
saving. Saving fails visibly if an AI request/research is running, a research
crash lock remains, or researched buying/paper trading is still ON.
These settings survive restarts and double-click launches. Environment
variables take precedence and conflicting overrides must be removed before
changing the settings in the tab. The tab includes remote-access guidance.
**Researched Auto Buy always uses OpenAI**, independent of the assistant's
provider. Select OpenAI in this tab to save its model/key. Selecting Ollama
changes assistant questions, discovery and paper AI, not this buy bot.
Each provider's model is saved separately, so switching the assistant back to
Ollama does not reset the OpenAI research model or its encrypted key.

**Why the format error happens:** the provider returned text that was not a
parseable stock-research JSON object; no stock list or order was accepted.
[Ollama cloud does not currently enforce structured outputs](https://docs.ollama.com/capabilities/structured-outputs).
Orbit supplies a stronger JSON contract for Ollama but does not send unsupported
structured-output options or pretend its output is guaranteed. OpenAI research
uses a strict JSON schema, and still validates count, distinct stocks, exact
selected sectors and real source IDs afterward. Truncation/refusal/incomplete
responses remain blocked. After fixing the provider/key, explicitly confirmed
**Research now** can retry immediately; you do not need to wait for the
24-hour scheduled retry. Reducing the number of requested ideas can also help.

**Advanced environment-based setup:** In PowerShell, from this project directory, save the **new** key locally using
Windows current-user DPAPI. `Read-Host` avoids putting the key in command history:

```powershell
$key = Read-Host 'Enter your NEW OpenAI API key (not the exposed key)' -AsSecureString
$directory = Join-Path $env:LOCALAPPDATA 'position-monitor'
New-Item -ItemType Directory -Force -Path $directory | Out-Null
try {
  $encrypted = ConvertFrom-SecureString $key
  [System.IO.File]::WriteAllText((Join-Path $directory 'openai-api-key.dpapi'), $encrypted)
} finally {
  $key.Dispose()
  Remove-Variable key, encrypted -ErrorAction SilentlyContinue
}
$env:ORBIT_AI_PROVIDER = 'openai'
$env:OPENAI_MODEL = 'gpt-6.1-terra'
# Launch only after closing old instances and reviewing the persistent ON warning.
& '.\dist\Orbit-OpenAI-Only-Research-And-Stats.exe'
```

Repeat the two environment-setting lines before each launch from a new terminal.
Without an environment override, the saved AI Settings apply; no saved settings
retains Ollama as the default.
For source-mode development, use `node dashboard.js` instead of the final line.
`OPENAI_API_KEY` is also supported as a server-only environment variable and
takes precedence over `%LOCALAPPDATA%\position-monitor\openai-api-key.dpapi`.
Do not put it in a frontend, tracked file or plaintext launch command.

The research panel and assistant show the actual provider/model and whether a
key is configured; this is **not** proof the key or billing works. With buying
OFF, manually confirmed research should produce a fresh timestamp and clickable
source links. Failure is displayed and blocks buying; there is no provider
fallback or automatic cloud retry. The assistant provider switch affects
questions, discovery and fictional paper AI, not broker safeguards or local
proposals. The researched-buy panel shows its separate OpenAI model/key status.

OpenAI requests use the Responses API with `store: false`, bounded output tokens,
and a 90-second timeout, except hosted research search has 180 seconds. Research
uses two to six hosted web-search calls in one request, followed by one
evidence-only analysis request. Timeouts and recognized connection errors are
reported separately without exposing provider response details or keys. These bounds
are not a dollar spending cap. Standard provider retention policies may still
apply. Incomplete/refused responses, missing completed searches or usable
citations, and invalid candidate lists fail explicitly. Historical returns
are still checked independently against broker bars.

The configurable default is the supported, efficient `gpt-6.1-terra`
([model documentation](https://developers.openai.com/api/docs/models/gpt-6.1-terra)).
Set `OPENAI_MODEL` to another model with Responses and hosted web-search support
if needed; unavailable models fail visibly. API auth/billing/quota errors never
expose raw provider responses or keys. No live OpenAI requests or real trades
are necessary for the mocked integration tests.

Enter `buy $1 of NVDA` (or `buy NVDA` for $5) to create a **local proposal**.
This does not call an AI provider or place an order. Select Review and confirm the
real-money prompt to submit through the existing guarded Robinhood MCP flow.
General model replies are plain text; research renders validated fields and
source links. Neither can trigger trades. Existing market-hours,
buying-power, duplicate-ticker, $20/order and $1,000/day checks still apply.
General assistant replies do not trade. The separately confirmed **Researched
Auto Buy** feature below can use sourced AI ideas in a guarded automatic
buying workflow; it starts OFF. Home's live
templates use the same manually confirmed order path described below.
Check Robinhood after any
submission error before trying again, since a broker request may have arrived.

### Home: real-money scenario presets

Home now contains a separate **Real-money scenario presets** section.
The eight paper engines remain on **Paper Trading**, not Home. Both sections
collapse independently. Home remains the initial tab.

Live templates are **manual cash-equity entry workflows**, not copies of the
paper strategy execution engines:
- Conservative DCA: reviewed ETF purchases, 10% marked holding purchase cap;
  no automatic schedule, rebalance or drawdown pause.
- Trend Rider and Mean Reversion: manually reviewed AAPL purchases; no automatic
  indicator gating, trailing stops, mean exits or strategy loss breakers.
- Bearish Hedge: reviewed SH purchase, 15% marked holding purchase cap, no
  borrowed shorts or protective puts.
- High Spender: reviewed AAPL purchase, 25% marked holding purchase cap and a
  very-high-risk confirmation. The $20 order cap is **not** increased.
- Options Income and Grid Sideways: **disabled live**, with an explanation.
  Theoretical prices/touch fills are not broker-ready order management.
- Kill Switch / Cash: the existing global lock, blocking new real submissions
  and stopping paper decisions. It does not liquidate holdings or cancel
  submitted orders unless the separately confirmed equity cancellation is used.

Select a supported template (live mode turns OFF), then explicitly enable
**real-money scenario mode**. Choose a permitted ticker and $0.01-$20 amount,
prepare a proposal, and review/confirm the exact real buy. Preparing a proposal
does not order. Proposals expire after 60 seconds and are single-use; no automatic
submission, scheduled entries or retry exists. Live selection/mode are saved
separately in `%LOCALAPPDATA%\position-monitor\live-scenarios.sqlite`; proposals
are not persisted or resumed. Selecting a paper preset does not change live
selection or vice versa, except that the explicitly labeled Kill Switch is global.

Live entries verify cash **and** buying power, fresh bid/ask quotes, a maximum
1% equity spread, complete paginated holdings/open equity orders, supported
tickers and any profile holding cap. An existing order in the ticker blocks
a new proposal. Before submission, revalidate the account, cash, exposure,
spread and price; an ask change over 1% requires new review. The existing
eligible-account, regular-hours, shared $1,000/day buy ledger, duplicate-ticker
reservation and kill/revision guards remain in force. These are entry checks,
not guaranteed fills: gaps, other account activity, fees and market-order
execution can change costs and exposure.

No live template automatically enables or edits **Auto Sell**. Its separate
ON/OFF and fixed account-wide gain/loss controls still work as before.
Displayed stop suggestions are **not enforced strategy stops**; the UI
explicitly identifies missing automatic live protections. Real-money templates
never use the paper balance or full-fictional-funds permission.

### Autonomous cash bots (real money)

Home has a separate **Auto-buy — REAL MONEY** section for random cash buying.
Auto Gain Sell has been removed. On startup, this version turns its saved
switch OFF; it does not cancel existing broker orders. Close older Orbit
instances, which can still run their own saved settings. Auto-buy starts OFF.
ON stays ON across
restart, including failed checks; errors/loss breakers show **ON, PAUSED**
until reviewed. OFF stays OFF. These mechanical bots are not AI advice or
automatic versions of the paper strategy engines. Enabling one does not
enable Auto Sell. Unsupported live options/grids remain disabled.

Save a batch amount, dollars per stock, minimum interval and negative net-loss
pause. A $10 batch at $2 per stock yields five distinct
$2 purchases. The batch must divide exactly by the per-stock amount and each order must be an
exact cent amount from $0.01-$20; batch maximum is $100. Default minimum
interval is 60 minutes, configurable from 1-1440. The scheduler checks every
minute only while connected in regular weekday hours (not holiday-aware).
Buying power must be **greater than** the requested batch and verified cash must
cover it. With smaller batches disabled, the full saved batch is required.
Open equity orders block a new buy batch. Random sector picks,
the shared $1,000/day ledger and one-buy-per-ticker/UTC-ledger-day restrictions
are reused. No margin, shorts, options or leverage is enabled.

Below the negative loss threshold, Auto-buy pauses without selling holdings;
the existing Auto Sell modes remain independently configured.

Latches, account binding, rules, last checked cash/gain snapshot, request journal,
cooldowns and historical reservations persist in
`%LOCALAPPDATA%\position-monitor\automatic-trading.sqlite`. A five-minute stale
in-flight check is marked interrupted and paused; unclear submitted order
outcomes are never automatically retried. Verify Robinhood then explicitly
turn the affected latch OFF/ON to acknowledge. Sampled limits can be exceeded
by gaps/outages, and latches only run while the app/computer remain on.

Auto Sell and these new bots share an exclusive `equity-automation.lock`
across app instances to prevent overlapping automated equity checks.
New locks record their owner process. A verified active owner's contention
is displayed as waiting until the next scheduled check, not an unclear-order
failure; it never pauses latches or submits competing orders.
A surviving crash lock fails closed; inspect broker orders and close all
Orbit instances before manually resolving that specific lock. The global
Kill Switch blocks all new Orbit submissions but cannot undo submitted orders.

### Paper Trading tab

Home groups **Overall Auto Sell**, **Daily Auto Sell**, and **Auto-buy**
under **Auto Bots**. A separate **AI Bots** block in the left column contains the researched
stock-buy and AI stock-selling controls. Crypto automation is not supported.
These are separate collapsible panels with independent saved switches.
Their headings show a right-side green dot for ON and red dot for OFF, including
paused/waiting text for enabled bots. Unavailable status is gray, never assumed
OFF. Collapsing a panel does not change its switch. **Save auto-buy rules**
updates sizing and interval/loss-pause rules. Confirmation is required if
Auto-buy is ON. Moving Auto Bots in the layout editor does not move the
fixed AI Bots block; existing saved layouts remain valid. No switch is changed by
rearranging the panels.

**Start auto AI** enables recurring researched stock buying after confirmation.
**Buy stocks based on research · once** instead requests one confirmed batch
using fresh saved research and the saved sizing rules without changing the
recurring switch. It uses the same interval, caps, account, open-order, quote
and kill-switch checks. Research is not automatically refreshed by that button.
An unclear one-off outcome pauses future buying until broker orders are reviewed
and the pause is explicitly cleared.
Stock scan
direction filters apply to the six results from Orbit's fixed stock list, not
the whole market. Positions appear above the assistant in the default layout;
previously saved layouts and panel states remain unchanged. Use Reset layout
and save to restore the new default order.

Home remains the default. The separate **Paper Trading** tab has an independent
simulated $10,000 portfolio and journal. It starts OFF and must be started
explicitly. The original AI bot and DCA make at most one decision per Eastern
weekday during regular 9:30 a.m.-4 p.m. market hours. Trend Rider can also
make a protective exit. The ON/OFF setting persists. Orbit and the computer must be on
and connected; missed days are not replayed, and the hours check is not
holiday-aware. A failed or interrupted attempt is recorded and is not retried
until the next day. Runs over five minutes expire. DCA preflight quote failures
before a daily run is claimed are reported and retried on later checks.

The original AI bot and DCA can buy, sell or hold, with a default $250 simulated trade limit. The
original AI bot uses PWR, CAT, MSFT, AAPL, JPM, JNJ, PG, KO, WMT and XOM; it
can also sell ETFs left by DCA.
Trades use a fresh bid quote as an approximation; fees, spreads, slippage,
taxes and market impact are not modeled. A simulated sell requires sufficient
simulated shares. Gains and losses are estimates, not evidence of future
performance. The experiment cannot submit real orders.

The original AI bot sends the configured AI provider the fictional cash, simulated positions, recent completed
journal entries and public quotes, but no real positions, balances or account
identifiers. The journal is context, not model-weight training; it may be
misleading and does not guarantee learning or profits. The experiment does not
include live news. AI-provider access and credits may be needed and usage may cost
money. Errors, including HTTP 402, appear in the journal. Simulation data is
stored in `%LOCALAPPDATA%\position-monitor\paper-trading.sqlite`.

If a new paper profile reports that it needs an empty portfolio, another
profile's holdings cannot safely be adopted without its protection state.
**Sell paper holdings to switch profiles** is an explicit simulation-only
recovery action: stop the bot, require fresh regular-hours bids for all
fictional shares, liquidate atomically into the existing virtual cash balance,
and record the sales/realized return in the journal. It never resets losses,
touches real holdings or removes open option coverage/collateral. An open
simulated option must settle first. Start the selected profile separately.
AI/DCA still use one daily decision; changing fund permissions or refreshing
does not grant another same-day decision. The lab now displays that daily status.

**Reset paper account to $10,000** requires confirmation. It stops paper trading,
clears fictional positions/options, all experiment journal entries, daily claims,
strategy runtime and range settings, restores $10,000 and default fund limits,
and returns to paper AI. Old in-flight decisions cannot affect a new experiment.
If the global Kill Switch is locked, it stays locked; reset never changes real
holdings, Auto Sell or autonomous cash-bot settings. Reset is a new experiment,
not recovery of actual losses. **Sell paper holdings to switch profiles** remains
the non-reset action that preserves the experiment's value and history.

**Enable full-control paper AI** explicitly confirms switching away from the
selected paper preset, allowing full fictional funds and starting paper AI.
It may make a daily plan of up to 10 buys/sells across the quoted stock universe,
invest all available cash, take profits, sell weakening holdings and reinvest
preceding simulated sale proceeds. Every action is validated in sequence against
fresh quotes, owned shares and remaining cash; a bad action rolls back the entire
plan. Individual trades are journaled. The AI may still hold cash; no amount of
permission guarantees investment or profits. AI-provider access/credits are required.
The existing daily claim remains; reset starts a new experiment. No live options,
grids, leverage or unrestricted real-account AI authority is enabled.

Full-control paper AI now receives 35 completed daily closes per quoted stock,
recent daily/10-session returns and a 20-session mean. Missing/stale history
fails explicitly; no quotes/history or live news are invented. The lab shows
today's action, reason or error beside its status. A completed HOLD leaves
cash unchanged by design. **Recheck today's HOLD — paper AI** requires explicit
confirmation of another possible cloud charge, preserves the old HOLD in the
journal and allows a fresh review only for a completed HOLD-only day. It cannot
replay a day with trades, an active run or a failed attempt, and never places
real orders. The AI may still choose HOLD.

Whole-market mover discovery is paced to one scanner request per 31 seconds
across windows and browser polls in each Orbit process. It incrementally checks
drop/gain thresholds, keeps verified rows, displays pending progress and caches
finished results for five minutes. RATE_LIMITED responses wait before another
attempt; they are not retried in a burst. A capped result set is explicitly
incomplete, never claimed as whole-market top 15. Initial discovery can take
several minutes. Multiple old Orbit processes still share Robinhood's upstream
rate limit, so close unused instances.

**Orbit Trading Sequence** preserves a snapshot of closed paper outcomes as an
experimental deterministic sequence; the full-control AI is still available
for exploration. Stop paper trading and choose **Create sequence from journal**.
The builder uses all completed supported stock sales, not just the displayed
30 journal entries, ignores open gains/failed runs/options, and requires at
least three closed sales overall. A candidate needs at least two sales and a
positive combined realized return. Up to five symbols are ranked by realized
return divided by sold cost basis. It explicitly refuses insufficient evidence.

The saved sequence uses fixed design assumptions, not learned optimal limits:
10% equity per new holding, no averaging down, a sampled -5% full-position exit
or +8% profit target, and up to ten actions in one daily plan. Exits take priority;
new entries wait for a later daily plan instead of assuming proceeds. It can
hold substantial cash. Running needs confirmation, replaces paper AI only, and
requires fresh public quotes but no AI-provider call. Existing daily claims and the
global Kill Switch remain enforced. Exits are evaluated in that daily plan, not
continuously; intraday moves and gaps can exceed the sampled thresholds.
**Enable full-control paper AI** switches
back without deleting the snapshot. Reset stops sequence mode but retains this
saved evidence for comparison with a fresh experiment. JSON download is available.
Small samples, selection bias, unmodeled costs and changing markets can make it
fail; journal-based ranking is not model training or proof of future profits.
No sequence is promoted to automatic real-account execution.

This switch does **not** disable or modify the independent real-money Auto
Sell feature. If Auto Sell is ON, it may place real sells after connecting.

**Allow full fictional funds** is a separate, confirmed, saved permission.
It removes the blanket $250 limit for AI/DCA/Trend/Mean, not the rules of each
strategy. AI may invest available virtual cash and sell its paper holdings
(including stocks inherited from another preset), using a multi-stock daily plan
when no preset is selected; DCA still limits each
holding to 10%, and Trend still limits modeled stop-distance risk to 5%.
AI and Mean can concentrate the entire available cash in one stock and lose
most or all of it. Grid's $100 lots, Hedge's $1,500/15% cap, Risky's 25% cap
and option collateral/coverage remain enforced. No borrowing or 250% leverage
is allowed. Changing this permission stops the paper bot, invalidates in-flight
decisions and cancels pending simulated grid limits; explicitly restart it.
Restoring the cap does not liquidate existing holdings. Preset universe and
saved-protection restrictions still apply; use original AI or DCA to manage
compatible inherited paper holdings rather than bypassing those safeguards.
This setting never grants access to real funds or changes Auto Sell.

The lab displays independent bot statuses and estimated dollar/percent growth
from the initial $10,000, including option liability. Missing fresh marks show
unavailable totals, not invented returns. These are actual simulated outcomes,
not predictions of what you would earn with real money.

**Ask AI to review my paper journal** explicitly confirms a cloud request
containing only fictional cash/holdings, preset rules and up to 30 journal
entries. The review is plain text, does not trade or change settings, and
does not retrain model weights. No real account data is added. Cloud credits
are required; errors are shown without an automatic retry. The original AI
bot already receives up to 20 completed entries with each daily decision;
deterministic presets do not change their signals based on the review.

Market data is already connected through Robinhood's stock quote, daily-history
and earnings-calendar APIs. Required missing/stale data blocks execution.
The paper AI receives no live news, and option prices/spreads remain theoretical.

### Trading scenario presets

The collapsible Paper trading scenario presets section on Paper Trading lists eight
research-informed profiles with controls, background reading, and
descriptions of where each approach can fail. The
numeric rules are clickable disclosure rows, with plain-English definitions,
examples, limitations and risk-based illustrative starting ranges. Those
ranges are educational, not personalized recommendations or automatically
applied settings. Applied limits can differ from the examples; no guardrail
guarantees protection from losses. The
citations explain general concepts and risks; they do not establish that the
specific thresholds or any preset will be profitable. Conservative DCA is a
deterministic paper strategy using VTI, VXUS, BND, BNDX, SCHB, SCHF, SCHZ,
IEMG, TIP and VCIT. It uses no leverage, shorts or options. Buys cannot take a
simulated position above 10% of marked portfolio value. Once per month it
rebalances toward equal weights, making at most one simulated trade per
trading day until complete ($250 default, or reviewed full-funds permission).
Existing non-ETF simulated positions are sold
first. Its peak-to-current portfolio drawdown check pauses it at 15%, using
fresh bid quotes about once a minute while the app is connected during regular
hours. A gap or a loss between checks can exceed 15%; it is not guaranteed
protection. Missing or stale quotes stop decisions and are reported. This
strategy does not use an AI provider. Select DCA on Paper Trading and start it separately in
the lab below the presets.

Trend Rider is a separate, deterministic paper strategy limited to AAPL. It
needs an empty simulated portfolio on its first start. It checks completed
daily bars for a 12/26/9 MACD above its signal, positive 10-day rate of change,
and a close above the previous 20 daily highs. It checks for an entry at most
once per trading day. Entries use a fresh bid and are limited to $250 by default and
5% of portfolio value in modeled risk at the 8% trailing-stop distance.
The peak and simulated trades persist across restarts. During regular hours,
while connected, it samples the bid about once a minute and exits at an 8%
trailing decline or a 2% portfolio loss since the first successful check of
that day; the daily breaker pauses new entries until the next trading day.
These are simulated, sampled checks, not guaranteed stops or loss limits:
gaps, market closures, missing quotes, outages and slippage can cause larger
losses, and the daily baseline does not include overnight losses. Selecting
another preset discards the saved trailing peak and stops protection. Select
Trend Rider on Paper Trading and start it separately in the lab below.

Mean Reversion is a deterministic AAPL-only paper strategy that requires an
empty simulated portfolio on first start. It enters with up to $250 by default when the
latest completed close has a 20-day z-score at or below -2 and is higher than
the preceding close. It never averages down. It exits when the completed close
returns to its 20-day mean, or when the sampled bid falls 5% below its entry.
The entry and stop state persist across restarts. Stop checks occur about once
per minute only while connected in regular hours; gaps, missing quotes and
outages can result in losses beyond 5%. Selecting another preset discards
that stop state. Select Mean Reversion on Paper Trading and start the lab below.

The remaining profiles also run **only in simulation**, without an AI provider:

- **Grid Sideways:** AAPL, five evenly spaced $100 limit lots inside a saved
  lower/upper band. Touching a limit assumes a fill; queue priority and volume
  are not modeled. Breakouts cancel pending simulated limits and pause the
  bot. Review and save a range on Paper Trading, then explicitly restart. Owned
  inventory is retained, not liquidated by a breakout.
- **Bearish Hedge:** buys the unleveraged inverse ETF SH when SPY's completed
  daily bars have negative 10-day ROC, at least 65% down-volume share over
  20 days and at least 1.5x relative volume. Historical down-volume is a proxy,
  **not live order-book imbalance**. Enforces a 15% allocation cap, a sampled
  5% stop and exits on a positive-momentum reversal. Actual shorts and
  protective puts are alternative designs, not executed by this profile.
- **High Spender / Risky Trader:** AAPL MACD/ROC breakout entries, up to 25%
  marked allocation, checks every five minutes, at most ten entries per day,
  a 5% fixed stop, an 8% trailing stop and a 2% daily equity-loss circuit
  breaker. Requires the red warning confirmation before selection. Optional
  momentum calls are OFF; this profile executes equities only. The daily
  baseline is its first successful check, so overnight losses are excluded.
- **Options Income:** a **theoretical** KO covered-call/cash-secured-put
  experiment, one standard 100-share contract at a time. Targets 35 DTE
  within the 30-45 DTE profile, excludes earnings anywhere in the current
  Monday-through-Sunday calendar week (including announcements before today), and models
  a 2% bid/ask spread under the 5% filter with mid-price limit fills assumed.
  Pricing uses a European approximation, historical daily volatility and
  zero interest; dividends, actual option quotes/liquidity, early American
  assignment and execution priority are not modeled. Reserves put cash or
  covers calls with 100 shares. Marks the liability in estimated equity
  and simulates assignment at the first regular-hours check after expiry.
  A missing earnings calendar or history blocks entry; no fabricated live
  quotes are substituted. An open contract must expire before another bot
  (including the original AI bot) can start.

New equity profiles model a $0.01 fee per trade and 0.05% adverse slippage
(grid limits use zero slippage); theoretical options use a $0.65 fee per
contract and zero slippage at their modeled mid. Existing DCA, Trend and Mean
profiles retain their zero-fee, bid-fill approximation. The exact assumptions
appear in the Paper Trading preset guardrails. None is a validated backtest or a guarantee of
profits. All stops, caps and breakers are sampled only while Orbit is running
and connected during regular weekday hours, and gaps can exceed them.

Selecting any profile stops the current paper bot, saves its parameters and
invalidates in-flight decisions. Start it explicitly on Paper Trading.
Profiles need an empty account or their own saved holdings; they do not
silently adopt another profile's unprotected positions. Selection, pending
grid limits, option commitments, stops and session breakers persist in the
same local paper SQLite database. **Re-arm trading** returns to the original
AI paper bot, which remains OFF until started.

**Kill Switch / Cash** stops and locks this version's paper bot and blocks new
dashboard buy and Auto Sell submissions across restarts until manually
re-armed. Pending simulated grid orders are canceled immediately; held stocks
and option obligations are retained, not magically converted to cash.
Already-submitted or in-flight broker
requests may still fill, and the lock cannot control older Orbit versions or
other trading software. Check and manage live orders in Robinhood. Auto Sell
keeps its ON/OFF setting and may resume real sells when trading is re-armed.
Nothing here enables live trading.

The optional checkbox requests cancellation of **all open equity orders** in
the connected eligible account, including manual and protective orders. A
confirmation is required. Requests may fail, time out or race fills; a sent
request is not a confirmed cancellation. Options, crypto and advanced orders
are not explicitly canceled; linked orders may be affected. The lock remains in place if cancellation fails or the app
is disconnected. Check every order in Robinhood; canceled protection can leave
positions exposed.

**From source:** in a terminal in this folder, run `node dashboard.js`. Open the private link
printed in the terminal and select **Connect Robinhood**. Complete the
Robinhood sign-in in the browser, then return to the dashboard. Verify that
the four displayed account digits match the intended MCP account. Keep the
terminal open. The browser tab is authorized by the private link: never share
the link, and close the terminal to stop access.

The dashboard displays the agentic account's balance, positions, and open
equity orders. Figures are estimates and quotes show their timestamp. The
dashboard's display and general AI answers are read-only. Confirmed buys and
the **Auto-sell** switch can place orders. Auto-sell starts OFF until first
enabled, then remembers ON or OFF across launches. ON can submit real sells
when Orbit reconnects; it only monitors while Orbit is running, connected,
and in regular market hours. It is not a broker-held stop order or guaranteed
protection. The authentication connection may grant broader access than the program
uses; review Robinhood's permissions during sign-in. After you sign in once,
the connection tokens are saved to `%LOCALAPPDATA%\position-monitor\oauth.json`
(outside OneDrive) so later runs do not need a new sign-in. Delete that file
to sign out. Anyone with that file can use the connection, so keep it private.

Price alerts are stored in `%LOCALAPPDATA%\position-monitor\alerts.sqlite`,
so they survive restarts even when the dashboard port changes. Re-enter alerts
from older browser-only versions once. Alerts are checked about every 20 seconds
while the dashboard is open and connected. Triggered alerts remain saved with
their trigger time and price instead of disappearing. They notify once until
you select **Re-arm**, which can trigger again immediately if the target is
already met. Remove deletes an alert. Alerts do not place orders.
Use **Reload saved alerts** to retrieve the stored list without reloading Orbit.

The earlier `control-panel.html` remains available for locally saved notes;
those notes are not automatically transferred to the dashboard.

The standalone monitor is a read-only prototype; the dashboard additionally
supports confirmed buys and optional Auto-sell. Local price alerts do not
create broker orders or provide guaranteed protection.

It watches PWR, CAT, MSFT, AAPL, JPM, JNJ, PG, KO, WMT and XOM in the agentic
account while the program is running. It compares each sellable position's
current bid with its Robinhood average buy price, displaying `PROFIT TARGET`
at +7% or `LOSS TRIGGER` at -5%. It stops on missing or stale data.

## Auto-sell

### Threshold-based sell modes

**Overall Auto Sell** preserves the existing switch, thresholds, account and
reservations. It compares a fresh bid to average purchase price.
**Daily Auto Sell** has separate saved thresholds and account, but now also
compares a fresh bid with the holding's Robinhood average purchase price, not
the previous close. It is not a daily-reset or per-lot return. Missing average
cost blocks the check. Both modes use all equity holdings and available
sellable shares; their different thresholds can trigger different sales.
Prices and spreads can still trigger a sale soon after a purchase.

Both modes share the equity lock and account/ticker/Eastern-day reservations
in `autosell-state.sqlite`, so they cannot automatically sell the same ticker
twice that day. Each mode's estimated cap checks combined reserved sales from
both modes, including unclear requests. This is conservative, not two independent
spending allowances. Overall is checked first in the regular scheduler.
New daily settings are stored separately in the same database; changing its
switch does not change overall selling. Existing ON daily settings remain saved
but are **paused** until the new average-cost rule is explicitly confirmed.
While paused, daily take-profit and stop-loss orders are not requested.
Confirmation while ON can immediately resume real sales. Explicit confirmation
is also required to enable daily selling or change its settings while ON.
Older Orbit versions do not honor this pause; close them before using this version.

### AI automatic selling

**AI automatic selling** is separate from the informational review and starts
OFF. Enabling it requires a connected account, configured OpenAI access, positive
daily estimated-dollar and order caps, and explicit consent to real orders and
data sharing. ON persists after restart. Close older Orbit instances; other saved
ON bots remain independent and may trade after reconnecting.

When eligible during regular market hours, OpenAI receives candidate tickers,
available quantities, bids, estimated proceeds and percentage changes from average
cost, at most once per hour. Optionally select **Use the review goal above and
search recent news** when enabling automatic selling. The current review goal is
saved locally and sent to OpenAI with holdings; tickers are also sent for hosted
web search. Do not enter sensitive personal details. Turn AI selling OFF and
re-enable it to change the saved goal or this option; editing the review field
alone does not change an active bot. Existing AI selling settings do not
automatically opt in to goal sharing or news searches.

API and web-search charges may apply even if no sale follows. If news search
fails or returns no cited results, that review does not sell. Cited AI-generated
summaries and their sources can be incomplete, incorrect or outdated; results
may not cover each holding. The model may select no sales, has no tax lots or
complete personal circumstances, and cannot guarantee the best strategy or
avoid losses. A newly purchased stock could be sold quickly. Its assessment is
shown in the AI selling log.

Selected stocks are rechecked against the account, market, open orders, fresh
bids and quantities before whole-position market sell requests. A decision is
discarded after five minutes, and a bid move over 1% prevents that sale. The
user-set caps include reservations from other sell modes; orders exceeding the
remaining estimated dollar cap are skipped and actual fills can differ.
The kill switch and account changes also prevent submission.

If a request has an unclear outcome, further AI sells are blocked across restarts.
Turn AI selling OFF, check open and recent orders in Robinhood, and explicitly
acknowledge the uncertainty in Orbit. Acknowledgment neither cancels an order nor
clears the existing reservation. Turning OFF cannot cancel an already submitted
order or an in-progress paid AI request.

### Researched automatic buying

**Researched Auto Buy** starts OFF in `researched-buy.sqlite` and never changes
the existing random Auto-buy bot. Choose a 1-5-year historical
lookback, minimum cumulative price return, 1-10 ideas, relative risk, one or more
of 11 sectors, dollars per buy, stocks per cycle, interval and a positive daily cap.
The optional **Every buy interval** research schedule requires a separate paid-cost
confirmation and remains OFF for existing settings. It requests fresh OpenAI
research after each saved interval while the bot is ON, connected, unlocked and
the market is open. Searches may be charged even when cash, pending orders or a
daily buy cap prevent purchases. The default remains every 24 hours.
Each buy batch fetches its initial bid/ask quotes together, then validates every
selected stock before reserving any orders. The existing per-order rechecks
still apply; AI research and broker response times can still vary.

Each research refresh excludes tickers researched in the preceding 30 days, including
ideas from batches rejected for having too few qualifying stocks. This starts with
the existing saved pool and results recorded by this version; discarded results from
older versions cannot be recovered. Those ticker symbols are sent to OpenAI as exclusions. If the AI repeats
one or cannot support enough different candidates, the entire result is rejected
and no buys follow. Exclusions expire after 30 days; results are not guaranteed
to be globally unique forever. At most 1,000 recent symbols can be excluded;
research waits for older entries to expire if this limit is exceeded.
The panel groups research profile and buy budget separately. Select sectors
with the labeled checkboxes; **Select all**, **Clear** and a live selected count
work without Ctrl-click. Sector changes remain unsaved until you save the rules.
This panel is **OpenAI Researched Auto Buy**; it replaces the Ollama researched-buy
path rather than adding another real-money buy bot. It always uses OpenAI hosted
web search and strict JSON stock output, regardless of the assistant provider.
Configure a newly generated OpenAI key/model in **AI Settings**. No Ollama
fallback or fabricated stock cards are used; old Ollama pools are invalid.
OpenAI searches public evidence for business upside/risks, revenue/earnings,
cash flow/debt, valuation and competition when supported; missing evidence is
something to verify, not a fabricated metric. Each idea needs valid citations.
Only the public research inputs/evidence go to OpenAI, not broker account data.
Search explicitly requests company-by-company evidence for the selected 1-10
ideas. Its tool-call budget scales from 2 to at most 6; larger lists may cost
more. Repeated citations to the same URL retain multiple company excerpts.
The AI research response must contain the exact requested count with sources;
there is no partial or unsourced AI response fallback. Broker-history checks
remain required. **Research attempts** defaults to one.
After a separate cost confirmation, it can use up to five paid attempts per
refresh. Each attempt rotates its search focus, including across restarts and
confirmed retries, and avoids stocks from rejected attempts. A different focus
does not guarantee enough supported or qualifying stocks.
Risk, sectors, historical-return and buy limits never change automatically.
Remembering a rejected batch does not trigger an extra paid attempt or alter the
existing failure cooldown.
The optional **Buy fewer stocks** setting requires explicit confirmation and
defaults OFF for existing settings. When ON, a batch can buy fewer independently
verified, eligible stocks at the saved per-stock amount, reserving only that
batch's actual total. It never accepts unsupported picks or bypasses funds,
open-order, cap, duplicate, quote, kill-switch or uncertain-order safeguards.
Insufficient evidence or too few eligible stocks can trigger another attempt;
billing, provider, broker and connection failures stop immediately. Each attempt
can use up to six web-search tool calls plus analysis.
The panel separates save, paid research and trading actions, with compact sector
selection and one research-failure message instead of duplicate error paragraphs.
Research profile, Buy sizing & budget, and Sectors to research each collapse
independently and remember their state across restarts. Overall and Daily
Auto Sell share one collapsible Auto Sell panel in the automation column;
their switches, limits and nested panels remain independent. Collapsing panels
does not stop trading or change saved settings.

Broker split-adjusted completed daily bars independently check historical
price returns, excluding dividends. Insufficient full-lookback data, stale
prices and below-minimum returns appear as exclusions. A 1-year choice measures
the last year, not every year in a 5-year period. Past performance is not a
forecast, suitability assessment or guarantee of gains. Sector diversification
is encouraged but neither candidate sector coverage nor purchases are guaranteed.

**Research now** requires confirmation of potential OpenAI API charges and never
submits an order itself. An already ON bot may trade independently when fresh
research becomes available. Enabling the bot explicitly authorizes automatic
real-money purchases and paid research. ON persists after restart. While ON,
connected, unlocked and in regular hours, pools refresh at most once per
24 hours by default, or at the saved buy interval if that option is confirmed.
**Stop research** cancels the current run in this Orbit instance and rejects
its results; it does not turn off researched buying, cancel submitted orders or
stop other instances. A request already sent to OpenAI may still incur charges.
A stopped run blocks buys using its results and follows the ordinary 24-hour
failure cooldown; a separately confirmed manual retry is available.
Failed or interrupted research blocks buys and scheduled retries for 24 hours by
default. The separately confirmed **Automatically retry interrupted research
after 5 minutes** option remains OFF for existing settings. It allows at most
one extra paid research attempt per rolling 24 hours for an interrupted attempt,
only while the bot is ON, connected, unlocked, during regular market hours, and
after acquiring the research lock. That extra retry runs only one attempt even
if ordinary research is configured for five. Other failures retain the 24-hour
wait; uncertain locks and unclear orders are not cleared. OpenAI may charge for
both the interrupted and retry requests, and an ON bot may buy after verified
research succeeds. Manual paid retry requires another confirmation, including after enabling extra
attempts. Enabling researched buying starts a check immediately; it still obeys
saved cooldowns and all trading safeguards. Buying power alone is insufficient:
verified cash must cover the batch and open equity orders block buying.
Research requires available
OpenAI API access/credits and a broker connection for historical verification.
Without a configured OpenAI key, research and enabling this buy bot are blocked.

The default is one random eligible researched ticker per interval, including
existing saved settings. Set stocks per cycle to buy multiple distinct eligible
tickers, up to the number of ideas. The batch maximum is $100. If too few
eligible, not-yet-purchased tickers are available, no batch is submitted unless
the separately confirmed partial-batch setting is ON.
The existing equity lock, bound-account check, fresh bid/ask and 1% spread
filter, sufficient cash, buying power above the actual batch, open-order checks,
one-buy-per-ticker/day ledger, $20/order and shared $1,000/day buy cap still
apply. If the current pool has too few tickers not already bought or reserved
today, the bot waits for fresh research unless partial batches are enabled and
at least one eligible ticker remains. It never repeats a reserved ticker just to
fill a batch. The bot reserves the actual planned batch against its positive daily budget before
the first submission. Subsequent orders can stop after a partial batch if a
check fails; inspect Robinhood for actual orders. Failed or unclear claimed requests retain spending and pause the
bot; inspect Robinhood, then explicitly OFF/ON to acknowledge. Refreshing
research, changing rules or toggling never clears budget reservations.
Do not assume requested buys are fills or sale proceeds are available cash.
Close all older Orbit instances before starting the updated executable.

### Existing overall settings

The dashboard saves its ON/OFF state, thresholds and bound account in
`%LOCALAPPDATA%\position-monitor\autosell-state.sqlite`. Enabling requires
one identifiable agentic account; future checks stop on an account mismatch.
Switching OFF persists immediately; a request already in progress may still
finish. Dashboard instances using this version share settings and record each
account/ticker/day reservation before the broker call, including ambiguous
failures, so restarting will not retry a possibly submitted sell that day.
Check Robinhood before further action if a request fails. An interrupted or
failed reservation can leave a position unprotected for the rest of that day.
Close older Orbit executables before using this version: they do not share
these safeguards and could submit independent orders.

The app must be running and connected; it does not start with Windows by itself.
Monitoring is approximately once per minute for all equity holdings in the bound account,
only during regular weekday hours. The market-hours check is not holiday-aware.
Auto Sell is independent of the scanner's fixed universe; NKE, SLM, SLB and
other holdings are evaluated using the same saved thresholds. Positions and
open sell orders are read across all broker pages, and quotes are fetched in
batches of 20. Incomplete/repeated pagination stops the check before any sell
request. Missing/stale quotes stop the check by default; the separate, confirmed
per-mode opt-in described above can skip those holdings instead. Holdings with no available sellable shares,
open sell orders or a previous same-day reservation are not sold.
Limits compare the current bid with average purchase price, not daily change.
This broadens real-money Auto Sell's coverage: close older Orbit instances and
review the saved ON/OFF state before running the rebuilt app. No switch,
threshold, daily budget or reservation is reset by the update.
Market sells may fill beyond the trigger and can require Robinhood approval.
Connection failures, stale quotes, orders awaiting approval or an offline PC
can leave a position unprotected. Review the dashboard status and Robinhood.

`node autosell.js` checks your agentic account every minute while the terminal
stays open. It does nothing outside regular market hours (9:30 a.m. to
4:00 p.m. Eastern, weekdays). For each held equity position, it sells the
whole sellable amount when the current bid is at least +7% or at most -5% from
your average buy price. It sells each stock at most once per day and skips
stocks that already have an open sell order.

- `node autosell.js` is a dry run: it logs what it would sell and places nothing.
- `node autosell.js --live` places real market sell orders. Use it only after
  reviewing a dry-run log.
- Market sells fill at the market price, which can be above or below the
  trigger price. A stock can also fall past -5% before a check runs.
- Robinhood may require you to approve each sell in the Robinhood app before it
  fills. If you don't approve, the position stays open.
- If the terminal, the connection, or your computer stops, nothing sells.
- Check the terminal and the Robinhood app regularly.

## Ideas to watch

Checkpoint percentage cells include the captured price at that time. Today's
change includes an approximate prior-close price. Whole-market movers show
approximate earlier price → current price for the selected window. Earlier prices
derived from percentage changes are marked `≈` because scanner values may be
rounded; these are historical comparisons, not forecasts. Missing checkpoints
remain blank (`—`).
Comparison cells show the percentage on a first line and a muted earlier price
below it. Wider columns, readable type and a sticky ticker column avoid squeezing
the data; scroll the table horizontally to see later checkpoints.

The dashboard's **Ideas to watch** section refreshes itself about every 5
minutes (no button needed) and checks a fixed list of 40 large stocks, not the
whole market. It shows the stocks with the widest
average daily price range over the last 10 trading days. These are data views, not
predictions, and nothing is bought from them.

## Big daily swings and live movers

- **Big daily swings** (Ideas to watch) refreshes automatically and ranks the
  universe by its historical daily swing.
- **Live movers** refreshes about every 20 seconds and ranks the universe by how
  far each stock is moving right now versus yesterday's close, up or down.
- Checkpoint column labels use Central Time (8:30 a.m. open). The swings table
  skips the checkpoint formerly shown as 10 a.m. Eastern.

## Stock scans (real orders)

The **Stock scans** card has two scans:

- **Crazy stocks**: ranked by live move from yesterday's close. It loads when
  connected and re-scans about every 20 seconds while the dashboard is open.
  It can pick down-moves as well as up-moves.
- **Research picks**: the biggest historical swings among stocks whose last
  session closed above its open. Selecting this stops the live crazy-stock scan
  until you select it again.

Scans show up to six results in a responsive grid. Each result has **Buy $5**
and **Choose amount**. The stock details window also
offers both options. Buy requests are confirmed and sent as fractional,
dollar-based market orders. They are real orders: the entered dollar amount is
an estimate, and the final cost can be higher if the price changes. An order
may require approval or may not fill; check its status in Robinhood.

Orbit limits requested amounts to $0.01–$20 per buy, $1,000 per day, and one
buy per ticker per day. Buys require regular market hours, enough buying power,
and an active quote no older than 60 seconds. The daily total counts submitted
requests conservatively, including requests that fail or are not filled. It is
saved across restarts in `%LOCALAPPDATA%\position-monitor\dashboard-buys.json`.
It starts tracking with this version and does not include earlier orders,
orders placed outside Orbit, or orders from an older Orbit version. These
limits do not guarantee the final market-order cost or account-wide spending.

If Orbit is interrupted during a buy, its lock can block further buys. Check
Robinhood for the order, close all Orbit windows, and only then remove
`%LOCALAPPDATA%\position-monitor\dashboard-buys.json.lock`. Do not delete the
totals file, which records the day's requested buys. Live fractional buy
execution has not been verified; check the first order in Robinhood.

## Random stock batch

The dashboard opens with a preview of the default 17 stocks at $1 each; this
does not place orders. Enter a different stock count or dollar amount per
stock, then select **Find random stocks**. For example, 17 stocks at $1 previews 17 distinct tickers for a $17
requested total. Selections come from a curated list of 44 tickers across 11
sectors. Each round draws one random stock per available sector in random
order before repeating a sector. The preview labels each sector and excludes
tickers already requested today through Orbit. This is not a recommendation.

The preview groups tickers into colored sector cards. Toggle individual
tickers to exclude them, restore the original draw, or copy your selection.
Review the exact selected tickers and total before selecting **Buy this batch** and
confirming. Leave the tab open: Orbit sends separate market buy requests in
order using its existing buy limits and live checks. It stops on the first
error. Earlier requests are not cancelled, and a request is not a confirmed
fill. Check Robinhood for status before retrying.

## Fast compounding trader (dry run by default)

`node trader.js` runs a separate bot. It screens for stocks priced $0.50 to
$15 with at least 2x their 30-day average volume, up 3% or more today, with RSI
between 55 and 72. It buys fractional shares for the whole pool, capped at
`MAX_POSITION_CAP`, and takes profit at +20%. A trailing stop arms at +15%, and
a hard stop sells at -7%. Realized profit is added back into the pool.

- `config.js` holds every number. `DRY_RUN = true` places no orders. Review
  `trades_log.csv` in `%LOCALAPPDATA%\position-monitor` before setting it to
  `false`.
- Exits are checked once a minute and sent as market sells. They are not resting
  limit orders, so a fast move can fill past the trigger price.
- PDT guard: on an account under $25,000 that is not a cash account, new entries
  pause after 3 same-day round trips in 5 business days. Stop-losses are never
  paused.
- The bot runs separately from the dashboard and the penny bot, and it does not
  share their caps.

The trader no longer places entries: it logs the candidates it finds, because its
buy decision used the AI, which has been removed. Its exit logic still applies to
any position it holds.

## Tell it what to buy

The **Tell it what to buy** card accepts plain text such as `buy $5 of NVDA` or
`buy PLTR` or `buy $12.50 of NVDA`. Each buy asks for confirmation and uses
the same limits and market-order warnings as the buy buttons. Sells are not
part of this box.

## Biggest moves in the whole market

The dashboard's **Biggest moves** card lists the largest drops and gains across
all U.S. stocks, with no price or volume limits. Pick the last hour, 24 hours,
or a week. The 24-hour option uses the scanner's prior-close change. Penny
stocks show up here too, so check price and volume before trading any of them.

## Holdings chart

The holdings card includes a bar that shows each position's share of the total
value.

## Debian / Umbrel Linux server via private SSH (experimental)

The Windows `.exe` and Windows DPAPI credential files do not run on Linux.
`dist\Orbit-Debian-Setup.tar.gz` contains the current source and a Linux Docker
Compose configuration, **not an Umbrel App Store package**. It supports the
same stock dashboard controls and layout as this source; crypto automation is
unavailable. The SSH mode has been tested without live trading, but the Docker
image and your Debian VM have not been verified here. You need Docker Engine
with Compose, SSH access, and an architecture supported by the official Node 24
image. This requires terminal work on both computers.

**Important:** this bot can place real orders. Before moving it, disable every
real bot, close all old Orbit instances, and check Robinhood's open orders and
today's activity. The server uses a fresh persistent Docker volume: its locks,
daily spending/reservations, settings and journal do not synchronize with the
Windows installation. Never run both hosts against the account. Do not copy
live SQLite database files or assume the fresh server knows today's spending.
Wait until a new trading day if necessary to avoid resetting daily limits.
Compose normally names its volume after the project directory. A new directory
can therefore create a separate empty volume even on the same server; this is
not an in-place upgrade of an older installation.

### 1. Copy the deployment package

On the Windows computer, use PowerShell in this project folder. Replace
`YOUR_USER` and `YOUR_SERVER` with the SSH account and address for your
own server; don't paste credentials or the private dashboard link into chat:

```powershell
scp '.\dist\Orbit-Debian-Setup.tar.gz' YOUR_USER@YOUR_SERVER:orbit-debian.tar.gz
ssh YOUR_USER@YOUR_SERVER
```

In the resulting **Debian SSH terminal**, unpack into a new directory. If the
directory already exists, stop and choose a new name instead of mixing files:

```sh
mkdir ~/orbit-debian
tar -xzf ~/orbit-debian.tar.gz -C ~/orbit-debian
cd ~/orbit-debian
docker compose version
```

If SSH or Docker Compose isn't available, install them using your Debian or
Umbrel administrator's supported setup; do not expose Docker's control socket
or dashboard ports to the internet.

### 2. Install a replacement OpenAI key privately

Revoke any exposed key and create a new one. In a Bash shell on the server,
enter it only at the hidden prompt below—not in chat, shell command history,
the archive, or the browser:

```sh
umask 077
mkdir -p ~/.orbit-secret
chmod 700 ~/.orbit-secret
read -r -s -p 'New OpenAI API key: ' ORBIT_SECRET
printf '\n'
printf '%s' "$ORBIT_SECRET" > ~/.orbit-secret/openai_api_key
unset ORBIT_SECRET
sudo chown 1000:1000 ~/.orbit-secret/openai_api_key
sudo chmod 600 ~/.orbit-secret/openai_api_key
```

The file is mounted read-only and read by the container's non-root Node user
(UID 1000). It is **plaintext on the server**, not Windows DPAPI encrypted:
protect the server, its administrators, storage and backups accordingly.
The browser key field is disabled on Linux; provider/model can still be set
there. The secret file remains outside the application archive and Docker image.
To rotate a key, securely replace the host file and recreate the container;
don't place the key in Compose, an environment variable or an image.

### 3. Start, connect privately and verify

On Debian, from `~/orbit-debian`:

```sh
docker compose -f compose.umbrel.yaml up -d --build
docker compose -f compose.umbrel.yaml ps
docker compose -f compose.umbrel.yaml logs --tail=30 orbit
```

The logs show a **private localhost link containing a bearer token**. Anyone
with it can operate your account: do not share, screenshot or paste it into
chat. The app binds **only the server's 127.0.0.1:53051**; Robinhood's OAuth
callback binds **only server 127.0.0.1:48939**. Compose uses Linux host
networking to keep both listeners on loopback. Do not forward either port on
your router. `docker` administrators and processes on the server can access
the app/secrets; secure the host.

On Windows, in a **second** PowerShell window, keep this SSH tunnel open:

```powershell
ssh -N -L 53051:127.0.0.1:53051 -L 48939:127.0.0.1:48939 YOUR_USER@YOUR_SERVER
```

On that same Windows computer, open the exact private localhost link printed
by the server logs. The two forwarded ports are both necessary: the first is
the dashboard; the second receives Robinhood's local OAuth callback. Don't use
another device's browser for the callback. In the dashboard:

1. Verify all real bot switches show **OFF**. Select **Connect Robinhood** and
   complete authorization in the same Windows browser while SSH remains open.
2. Select **AI Settings**, choose OpenAI and save the model without entering a
   key. Its status should say the server secret file is configured (not that
   API access is verified). Ensure OpenAI API billing is enabled.
3. Keep buying OFF and explicitly select **Research now**. Review the
   accepted/excluded stock cards, timestamps and sources. Research may return
   no eligible stocks or an error; neither should trigger a buy.
4. Only after reviewing broker orders, account permissions, limits, and risks,
   separately decide whether to enable any real bot.

The server stores Robinhood OAuth tokens and account/trading data in the
`orbit-data` volume. These are sensitive and are **not encrypted by Orbit**;
use encrypted, access-controlled server storage and backups. Never share them.
Keep the server and container running. The dashboard intentionally **does not
reconnect to Robinhood automatically after a container restart**; reopen the
tunnel, inspect all persistent ON/OFF settings and reconnect manually.
Closing the SSH tunnel after successful authorization does not stop the bot,
but removes your access until you reopen it. The bot cannot alert you reliably
if the server, network or process goes offline.

To stop the container without deleting saved data:

```sh
docker compose -f compose.umbrel.yaml stop
```

Do not delete the volume or recreate the app with a fresh volume while
trading; doing so loses local reservations and can cause duplicate requests.

## Public address with sign-in (optional)

This is not a read-only dashboard. Anyone who gets past sign-in can view
account data and submit real buy and sell orders. For personal remote access,
prefer an identity-gated tunnel; restrict access to your own account, require
MFA, and keep Orbit's separate password enabled. Do not forward the port
directly or share the private local link. The PC, Orbit, and the tunnel must
remain running.

To run Orbit while this computer is OFF, use a separate always-on Windows PC
or a secured Windows server and run the executable there. Reauthorize Robinhood
and save the new AI key on that host; DPAPI credentials cannot simply be copied
to another computer/user. Stop the original instance before connecting the new
host: automation locks and daily budgets are local and do not coordinate across
machines. Migrating settings/ledgers is not automatic; do not start two live
hosts or assume a new host remembers today's reserved orders. A phone/browser
can control a running host but cannot run this Windows trading bot by itself.

1. Set `DASHBOARD_PASSWORD` to a password of at least 12 characters, and
   `DASHBOARD_PUBLIC_HOST` to `stock.retrocave.club`. Set them in the terminal
   before `node dashboard.js`. Do not save the password in a file in this folder.
2. Create a tunnel (for example Cloudflare Tunnel) that sends
   `stock.retrocave.club` to `http://127.0.0.1:8787`. The tunnel provides HTTPS.
   You add the DNS record in your domain provider's settings.
3. Open `https://stock.retrocave.club`, sign in, and check that the page loads.

Notes:
- Five wrong passwords lock sign-in for 15 minutes. Sessions end after 8 hours.
- The local `127.0.0.1` link still works on this computer.
- For stronger protection, add a second login in front of the tunnel, such as
  Cloudflare Access with your email.
- Turn Auto-sell off when you are away.

## Run

1. Open a terminal in this folder.
2. Run `npm install` if dependencies are missing, then `npm start`.
3. Open the displayed link in your browser and complete Robinhood authorization.
   Never paste the link or your credentials into chat.
4. Leave the computer and terminal running. Press Ctrl+C to stop.

Orbit can request real buy and sell orders when explicitly enabled or confirmed.
Robinhood may request broad account access during authorization; review the
requested permissions before proceeding. OAuth credentials are saved in
`position-monitor\oauth.json` in the application's user-data directory, not
only in memory. Treat that file and its backups as sensitive.
The program cannot notify you reliably if the computer, connection, or program
stops. Sell thresholds do not guarantee an execution price or cap a loss.

Run `node --test` for offline checks. The tests do not trade or contact Robinhood.
