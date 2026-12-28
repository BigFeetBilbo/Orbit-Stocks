import { test } from "node:test";
import assert from "node:assert/strict";
import { reportStartupError } from "./startup-error.js";

test("standalone startup errors stay visible in an interactive console", () => {
  const messages = [];
  let reads = 0;
  reportStartupError({ code: "EADDRINUSE" }, {
    standalone: true, input: { isTTY: true, fd: 0 }, log: message => messages.push(message),
    read: () => { reads++; return 1; },
  });
  assert.match(messages[0], /another.*instance/i);
  assert.match(messages[1], /Press Enter/);
  assert.equal(reads, 1);
});

test("noninteractive startup failures never wait for input", () => {
  const messages = [];
  reportStartupError(new Error("test failure"), {
    standalone: true, input: { isTTY: false }, log: message => messages.push(message),
    read: () => { throw new Error("should not wait"); },
  });
  assert.deepEqual(messages, ["Orbit did not start: test failure"]);
});
