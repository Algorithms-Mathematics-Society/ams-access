import assert from "node:assert/strict";
import { test } from "node:test";
import { offerRule } from "./update-offer-rule.ts";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const HOUR = 3_600_000;
const contest = (startsIn, lasts = HOUR, over = {}) => ({
  start: new Date(NOW + startsIn).toISOString(),
  end: new Date(NOW + startsIn + lasts).toISOString(),
  practice: false,
  status: "published",
  ...over,
});
const rule = (contests, now = NOW, clock = true) => offerRule(contests, now, clock);

test("no answer about the contests hides the offer", () => {
  assert.equal(rule(null), "unknown");
});

test("a person without contests may update, even before the server's time is known", () => {
  assert.equal(rule([]), "clear");
  assert.equal(rule([], NOW, false), "clear");
});

test("a contest in exactly two hours hides the offer, a moment more does not", () => {
  assert.equal(rule([contest(2 * HOUR)]), "contest");
  assert.equal(rule([contest(2 * HOUR + 1)]), "clear");
  assert.equal(rule([contest(2 * HOUR - 1)]), "contest");
});

test("a running contest hides the offer until the moment it ends", () => {
  assert.equal(rule([contest(0)]), "contest");
  assert.equal(rule([contest(-HOUR + 1)]), "contest");
  assert.equal(rule([contest(-HOUR)]), "clear");
  assert.equal(rule([contest(-HOUR, HOUR, { end: null })]), "contest");
});

test("one near contest among far ones is enough, in any order", () => {
  assert.equal(rule([contest(9 * HOUR), contest(HOUR), contest(-9 * HOUR)]), "contest");
  assert.equal(rule([contest(HOUR), contest(9 * HOUR, HOUR, { start: "?" })]), "contest");
  assert.equal(rule([contest(9 * HOUR, HOUR, { start: "?" }), contest(HOUR)]), "contest");
});

test("without the server's time, a computer's own clock decides nothing", () => {
  // This computer is three hours behind: by its clock the contest is far away.
  assert.equal(rule([contest(HOUR)], NOW - 3 * HOUR, false), "unknown");
  assert.equal(rule([contest(HOUR)], NOW, true), "contest");
});

test("a time that cannot be read counts as no answer", () => {
  assert.equal(rule([contest(9 * HOUR, HOUR, { start: "" })]), "unknown");
  assert.equal(rule([contest(9 * HOUR, HOUR, { end: "soon" })]), "unknown");
});

test("practice and archived contests do not count", () => {
  assert.equal(rule([contest(0, HOUR, { practice: true })]), "clear");
  assert.equal(rule([contest(0, HOUR, { practice: true, start: "" })], NOW, false), "clear");
  assert.equal(rule([contest(0, HOUR, { status: "ARCHIVED" })]), "clear");
});
