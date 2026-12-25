// The CSP and the API base are set in two different files, in two different
// languages, and nothing connects them. When they drift, every network call in
// a *release* build is blocked, and `tauri dev` does not reproduce it, because
// `devCsp` is permissive. That is exactly how the app shipped pointing at a
// Cloud Run host that no longer exists.
//
// This test is the connection.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { resolveApiBase } from "./api-base.ts";

const CONFIG_PATH = fileURLToPath(
  new URL("../../../desktop/src-tauri/tauri.conf.json", import.meta.url)
);

const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));

/** The `connect-src` sources from a CSP string, in order. */
function connectSrc(csp) {
  const directive = csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("connect-src"));
  assert.ok(directive, "CSP has no connect-src directive");
  return directive.split(/\s+/).slice(1);
}

// Node has no `window`, so with NEXT_PUBLIC_API_URL unset this is the
// production branch.
//
// It was NOT, however, "the one the shipped bundle takes", which is what
// this comment used to claim, and what made the test blind to the very bug it
// was written for. The release workflow set NEXT_PUBLIC_API_URL from a
// repository secret, so release builds baked whatever that secret held while
// this test happily checked the constant nobody was using. The secret
// predated the move off Cloud Run, and v2.0.0 shipped calling a dead host:
// "Cannot reach the exam server", on a working API, with valid credentials.
//
// The workflow no longer sets it. The test below makes that permanent.
const apiOrigin = new URL(resolveApiBase()).origin;
const voiceOrigin = apiOrigin.replace(/^https:/, "wss:");

test("the release CSP allows the production API origin", () => {
  const sources = connectSrc(config.app.security.csp);
  assert.ok(
    sources.includes(apiOrigin),
    `release CSP connect-src ${JSON.stringify(sources)} does not allow ${apiOrigin}`
  );
});

test("the dev CSP allows the production API origin too", () => {
  // A developer pointing a dev build at production must not hit a CSP wall
  // that production itself would not have.
  const sources = connectSrc(config.app.security.devCsp);
  assert.ok(
    sources.includes(apiOrigin),
    `dev CSP connect-src ${JSON.stringify(sources)} does not allow ${apiOrigin}`
  );
});

test("no retired backend hosts remain in either CSP", () => {
  // `https://*.run.app` outlived the Cloud Run backend by several releases.
  // A wildcard host that nothing uses is a hole nobody is watching.
  for (const [name, csp] of [
    ["csp", config.app.security.csp],
    ["devCsp", config.app.security.devCsp],
  ]) {
    assert.ok(!csp.includes("run.app"), `${name} still allows the retired Cloud Run wildcard`);
  }
});

test("connect-src does not allow arbitrary hosts", () => {
  // The point of pinning the origin is lost if a wildcard is sitting next to
  // it. localhost is permitted in devCsp only.
  const allowed = new Set(["'self'", apiOrigin, voiceOrigin]);
  const devExtra = new Set(["http://localhost:*", "ws://localhost:*"]);

  for (const source of connectSrc(config.app.security.csp)) {
    assert.ok(allowed.has(source), `release CSP allows unexpected connect-src ${source}`);
  }
  for (const source of connectSrc(config.app.security.devCsp)) {
    assert.ok(
      allowed.has(source) || devExtra.has(source),
      `dev CSP allows unexpected connect-src ${source}`
    );
  }
});

test("the production API host cannot be overridden by the environment", () => {
  // Stronger than the guard this replaces. `resolveApiBase()` no longer reads
  // NEXT_PUBLIC_API_URL, because Next bakes NEXT_PUBLIC_* at build time and a
  // repository secret therefore overrode the constant in every shipped
  // installer, with an address left over from a backend migration, which the
  // CSP then blocked as well. It also masked a second bug by short-circuiting
  // before the localhost branch (see api-base.test.mjs).
  //
  // Setting it must now change nothing.
  // Both variables are tried. `NEXT_PUBLIC_API_URL` is the one that caused
  // the outage and is read nowhere. `NEXT_PUBLIC_DEV_API_URL` IS read, but
  // only inside the dev-server branch, and Node has no `window`, so this call
  // takes the production path and must ignore it. That is the safety property
  // the dev override rests on; if it ever regresses, a repository secret can
  // redirect a shipped installer again.
  const saved = {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
    NEXT_PUBLIC_DEV_API_URL: process.env.NEXT_PUBLIC_DEV_API_URL,
  };
  process.env.NEXT_PUBLIC_API_URL = "https://somewhere-else.example";
  process.env.NEXT_PUBLIC_DEV_API_URL = "https://also-not-this.example";
  try {
    assert.equal(new URL(resolveApiBase()).origin, apiOrigin);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("both desktop CSPs permit exactly the production voice signaling origin", () => {
  for (const csp of [config.app.security.csp, config.app.security.devCsp]) {
    const sources = connectSrc(csp);
    assert.ok(sources.includes(voiceOrigin));
    assert.equal(sources.filter((source) => source === voiceOrigin).length, 1);
    assert.ok(!sources.includes("wss:"));
    assert.ok(!sources.includes("ws:"));
    assert.ok(!sources.includes("*"));
  }
});

test("voice does not loosen release frames, objects, or media sources", () => {
  const directives = new Map(
    config.app.security.csp.split(";").map((part) => {
      const [name, ...values] = part.trim().split(/\s+/);
      return [name, values];
    })
  );
  assert.deepEqual(directives.get("frame-src"), ["'self'"]);
  assert.deepEqual(directives.get("object-src"), ["'none'"]);
  assert.deepEqual(directives.get("media-src"), ["'self'", "blob:", "mediastream:"]);
});

test("Tauri adds the hashes of the page's own scripts, which switch 'unsafe-inline' off", () => {
  // Without them a script that got into a problem statement would run.
  assert.equal(config.app.security.dangerousDisableAssetCspModification, undefined);
});
