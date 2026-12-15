// The neutral entry screen (D-01) renders no room, so whatever the room shows
// on its own must be rendered there too (PR #537 round 3, nit 4).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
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

test("the neutral screen shows a pending announcement and the camera warning, as the lobby did", () => {
  assert.ok(neutral, "the neutral entry screen's return exists");
  const screen = neutral.thenStatement.getText(ast);
  assert.match(screen, /\{announcementOverlay\}/, "pending announcement");
  assert.match(screen, /\{mediaToggleWarning\}/, "camera-off warning its tile can raise");
  // The announcement stays undismissable: it is a contest overlay with no
  // dismiss callback, so the Escape rule (escape-ownership.ts) never lets
  // Escape reach it.
  assert.match(
    source,
    /useFocusTrap<HTMLDivElement>\(\s*announcementActive && timeUpState === "idle"\s*\)/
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
