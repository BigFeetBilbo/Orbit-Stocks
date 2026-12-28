import { readSync } from "node:fs";

export function reportStartupError(error, { standalone, input = process.stdin, read = readSync, log = console.error }) {
  log(error?.code === "EADDRINUSE"
    ? "Orbit did not start: another updated Orbit instance or another program is using its instance safety port. Close the other instance and try again. Older Orbit versions must also be closed manually."
    : `Orbit did not start: ${error.message}`);
  if (standalone && input.isTTY) {
    log("Press Enter to close this window.");
    try {
      read(input.fd, Buffer.alloc(1), 0, 1, null);
    } catch (readError) {
      log(`Could not wait for input: ${readError.message}`);
    }
  }
}
