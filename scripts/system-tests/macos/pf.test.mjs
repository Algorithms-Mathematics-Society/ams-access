import assert from "node:assert/strict";
import test from "node:test";
import { evaluatesAppleAnchors, parseCountedRules, parseEnabled, pfDifferences } from "./pf.mjs";

test("reads whether filtering is on, and refuses to guess", () => {
  assert.equal(parseEnabled("Status: Enabled for 0 days 00:01:02   Debug: Urgent"), true);
  assert.equal(parseEnabled("Status: Disabled for 3 days 01:00:00  Debug: Urgent"), false);
  assert.throws(() => parseEnabled("pfctl: /dev/pf: Permission denied"), /no status/);
});

test("only a filter anchor for com.apple lets our rules take effect", () => {
  assert.equal(
    evaluatesAppleAnchors(
      'scrub-anchor "com.apple/*" all fragment reassemble\nanchor "com.apple/*" all\n'
    ),
    true
  );
  assert.equal(
    evaluatesAppleAnchors('scrub-anchor "com.apple/*" all fragment reassemble\n'),
    false
  );
  assert.equal(evaluatesAppleAnchors('anchor "com.example/*" all\n'), false);
  assert.equal(evaluatesAppleAnchors(""), false);
});

test("joins each rule with its counters", () => {
  const rules = parseCountedRules(
    [
      "pass out quick on lo0 all flags S/SA keep state",
      "  [ Evaluations: 12        Packets: 7         Bytes: 588         States: 1     ]",
      "  [ Inserted: uid 0 pid 4711 ]",
      "block drop out quick inet all",
      "  [ Evaluations: 5         Packets: 4         Bytes: 240         States: 0     ]",
      "  [ Inserted: uid 0 pid 4711 ]",
      "",
    ].join("\n")
  );
  assert.deepEqual(rules, [
    { rule: "pass out quick on lo0 all flags S/SA keep state", evaluations: 12, packets: 7 },
    { rule: "block drop out quick inet all", evaluations: 5, packets: 4 },
  ]);
});

test("names what a lockdown left behind, and not that filtering stayed on", () => {
  const before = { enabled: false, filter: "a", translation: "", appAnchor: "", anchors: "x" };
  assert.deepEqual(pfDifferences(before, { ...before, enabled: true }), []);
  assert.deepEqual(pfDifferences(before, { ...before, appAnchor: "block out" }), [
    'appAnchor: was "", is "block out"',
  ]);
});
