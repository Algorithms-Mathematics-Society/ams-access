import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PROBE_PORT } from "../lib/probe-channel.mjs";
import { repository } from "../lib/version.mjs";

const read = (file) => readFileSync(path.join(repository, file), "utf8");
const DESKTOP = "apps/desktop/src-tauri";
const probe = JSON.parse(read("scripts/system-tests/probe-app/tauri.probe.conf.json"));
const shipped = JSON.parse(read(`${DESKTOP}/tauri.conf.json`));

test("no release workflow and no shipped configuration knows the test page", () => {
  const workflows = readdirSync(path.join(repository, ".github/workflows"));
  const releases = workflows.filter((name) => name !== "ci.yml");
  assert.ok(releases.includes("release.yml") && releases.includes("store-release.yml"));
  const configurations = readdirSync(path.join(repository, DESKTOP))
    .filter((name) => /^tauri\..*json$/.test(name))
    .map((name) => `${DESKTOP}/${name}`);
  for (const file of [...releases.map((name) => `.github/workflows/${name}`), ...configurations]) {
    assert.doesNotMatch(read(file), /probe|system-tests/, file);
  }
  assert.equal(shipped.build.frontendDist, "../../web/out");
});

test("no release workflow builds the program that accepts remote control", () => {
  for (const name of ["release.yml", "store-release.yml"]) {
    assert.doesNotMatch(read(`.github/workflows/${name}`), /webdriver/, name);
  }
  const test = JSON.parse(read("scripts/system-tests/windows/tauri.test-build.conf.json"));
  assert.deepEqual(test, { build: { beforeBuildCommand: null } }, "the page must be the real one");
});

test("the test build changes the page, its address book and nothing else", () => {
  assert.deepEqual(Object.keys(probe).sort(), ["app", "build", "bundle"]);
  assert.deepEqual(Object.keys(probe.build).sort(), ["beforeBuildCommand", "frontendDist"]);
  assert.deepEqual(probe.bundle, { macOS: { exceptionDomain: "localhost" } });
  assert.deepEqual(Object.keys(probe.app), ["security"]);
  assert.deepEqual(Object.keys(probe.app.security), ["csp"]);
});

test("the test build finds its page, and the page may reach only the test", () => {
  const page = path.join(repository, DESKTOP, probe.build.frontendDist);
  assert.ok(existsSync(path.join(page, "index.html")));
  const connect = probe.app.security.csp.match(/connect-src ([^;]+)/)[1];
  assert.equal(connect, `'self' http://localhost:${PROBE_PORT}`);
  assert.match(readFileSync(path.join(page, "probe.js"), "utf8"), new RegExp(`:${PROBE_PORT}"`));
});
