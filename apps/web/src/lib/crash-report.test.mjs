import test from "node:test";
import assert from "node:assert/strict";
import { crashReport } from "./crash-report.ts";

test("a crash report names the fault, the build and where it happened", () => {
  const error = Object.assign(new TypeError("x.map is not a function"), {
    digest: "123456",
    stack:
      "TypeError: x.map is not a function\n    at TeamLobby (a.js:1:2)\n    at div\n    at main",
  });
  const report = crashReport(error, {
    version: "5.2.1",
    path: "/session/contest/",
    at: new Date("2026-12-02T10:00:00Z"),
  });
  assert.match(report, /^TypeError: x\.map is not a function$/m);
  assert.match(report, /digest 123456/);
  assert.match(report, /build 5\.2\.1/);
  assert.match(report, /path \/session\/contest\//);
  assert.match(report, /2026-12-02T10:00:00\.000Z/);
  assert.match(report, /at TeamLobby \(a\.js:1:2\)/);
  // Two frames only: this is read down a phone line, not pasted into an IDE.
  assert.equal(report.split("\n").filter((l) => /^at /.test(l)).length, 2);
});

test("a report survives a thrown non-Error and a stackless Error", () => {
  assert.match(crashReport("boom"), /^Error: boom$/m);
  assert.match(crashReport({ name: "Weird" }), /Weird: \[object Object\]/);
  assert.match(crashReport(new Error("")), /^Error: Error$/m);
  // No context, no empty lines: nothing to read out that means nothing.
  assert.ok(!crashReport(new Error("plain"), {}).split("\n").includes(""));
});

test("a long message is bounded so the screen cannot be pushed off it", () => {
  assert.ok(crashReport(new Error("y".repeat(900))).split("\n")[0].length <= 400);
});
