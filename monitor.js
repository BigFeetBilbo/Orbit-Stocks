import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "./robinhood.js";
import { inspectPositions } from "./signals.js";

async function main() {
  console.log("READ-ONLY MONITOR: This program does not place or schedule trades.");
  console.log("It checks the ten selected stocks every minute while this terminal stays open.");
  const client = await connect((url) => {
    console.log("\nOpen this Robinhood authorization link in your browser:");
    console.log(url.toString());
    console.log("Do not share this link. Authorization may grant broad account access.");
  });
  try {
    for (;;) {
      const signals = await inspectPositions(
        (name, args) => client.callTool({ name, arguments: args }),
      );
      console.log(`\n${new Date().toLocaleString()}`);
      if (signals.length === 0) console.log("No filled positions found yet.");
      for (const signal of signals) {
        console.log(`${signal.symbol}: ${(signal.change * 100).toFixed(2)}% — ${signal.decision}`);
      }
      await sleep(60_000);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`Monitor stopped: ${error.message}`);
  console.error("No automatic sells are active. Check your positions in Robinhood.");
  process.exitCode = 1;
});
