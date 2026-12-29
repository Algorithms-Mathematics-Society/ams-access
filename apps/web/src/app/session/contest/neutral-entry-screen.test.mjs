import { roomSource } from "./room-source.mjs";
// The neutral entry screen (D-01) renders no room, so whatever the room shows
// on its own must be rendered there too (PR #537 round 3, nit 4).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = roomSource();
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let neutral;
(function visit(node) {
  if (ts.isIfStatement(node) && node.expression.getText(ast) === "neutralEntry") neutral = node;
  ts.forEachChild(node, visit);
})(ast);

// Review of #541, nit 4d: the camera-off warning the neutral screen's tile
// can raise was rendered by each screen, so at the hand-over to the room it
// was a new dialog and lost its focus trap. It has one keyed slot beside
// every screen, under the announcement's.
test("the camera-off warning has one keyed slot on every screen", () => {
  assert.ok(neutral, "the neutral entry screen's return exists");
  assert.equal([...source.matchAll(/\{mediaToggleWarning\}/g)].length, 1, "one instance");
  const start = source.indexOf("const withHelp = (");
  const slot = source.slice(start, source.indexOf("\n  );", start));
  assert.match(slot, /<Fragment key="media">\{mediaToggleWarning\}<\/Fragment>/);
  assert.ok(slot.indexOf('key="media"') < slot.indexOf('key="announcement"'));
});

// Solo-round follow-up item 5: a pending announcement shows on the neutral
// entry screen too, in one keyed slot beside every screen (as Help is), so
// the same dialog and its focus trap carry over the hand-over to the room.
test("a pending announcement has one keyed slot on every screen", () => {
  assert.equal([...source.matchAll(/<AnnouncementOverlay\b/g)].length, 1, "one instance");
  const start = source.indexOf("const withHelp = (");
  const end = source.indexOf("\n  );", start);
  const slot = source.slice(start, end);
  assert.match(slot, /<Fragment key="announcement">\{announcementOverlay\}<\/Fragment>/);
  // After Help, so it is above it; Help waits behind it on the neutral screen.
  assert.ok(slot.indexOf('key="announcement"') > slot.indexOf('key="help"'));
  assert.match(
    source,
    /neutralEntry\s*\?\s*!announcementActive && !showMediaToggleWarning/,
    "Help waits behind a pending announcement on the neutral screen"
  );
  // Required: no dismiss callback, so Escape never reaches it (escape-ownership.ts).
  assert.match(
    source,
    /useFocusTrap<HTMLDivElement>\(\s*announcementActive && timeUpState === "idle",\s*undefined,\s*"window"\s*\)/
  );
});

test("Help is one keyed instance on every screen, so typed text survives the hand-over", () => {
  const uses = [...source.matchAll(/withHelp\(/g)].length;
  assert.ok(uses >= 3, `neutral, loading and room screens all go through withHelp (${uses})`);
  assert.doesNotMatch(source, /\{helpRequest\(true\)\}|\{helpRequest\(false\)\}/);
});

test("only the neutral screen's Help says the exam server cannot be reached", () => {
  const banner = source.indexOf("We cannot reach the exam server from this computer");
  assert.ok(banner > 0);
  const guard = source.lastIndexOf("{", banner);
  assert.match(source.slice(guard, banner), /neutralEntry && connectionInterrupted/);
});

// Review of #541, nit 4c: under a pending announcement the camera-off
// warning's trap stayed active, and as a dismissible dialog it let Escape
// through the native rule. It pauses while a critical overlay is up.
test("the camera-off warning's trap pauses under a critical overlay", () => {
  const start = source.indexOf("const mediaWarningDialogRef = useFocusTrap<HTMLDivElement>(");
  const call = source.slice(start, source.indexOf(");", start));
  assert.match(call, /!criticalOverlayActive/);
  assert.match(call, /cancelMediaToggle/);
});

// Mutant N5 (review of #541): once the paper is over the finish receipt owns
// the screen, and a pending announcement is not shown over it.
test("a pending announcement is not shown once the paper is over", () => {
  const start = source.indexOf("  const announcementOverlay =");
  const end = source.indexOf("\n  );", start) + "\n  );".length;
  assert.ok(start > 0 && end > start);
  const js = ts.transpileModule(`${source.slice(start, end)}\nreturn announcementOverlay;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const render = (timeUpState) =>
    new Function(
      "React",
      "AnnouncementOverlay",
      "pendingAnnouncement",
      "timeUpState",
      "acknowledgeCurrent",
      "ackBusy",
      "announcementDialogRef",
      js
    )(
      { createElement: (type, props) => ({ type, props }) },
      "AnnouncementOverlay",
      { uid: "a1" },
      timeUpState,
      () => {},
      false,
      { current: null }
    );
  assert.equal(render("idle").type, "AnnouncementOverlay");
  for (const state of ["submitting", "submitted", "closed", "error"])
    assert.ok(!render(state), `shown over the finish receipt (${state})`);
});
