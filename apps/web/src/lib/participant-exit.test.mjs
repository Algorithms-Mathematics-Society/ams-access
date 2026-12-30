// C-06 / A-10: every way a participant stops being signed in on this device
// goes through `endParticipantSession`, so one participant's session records
// never reach the next person who signs in on the same machine.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join, relative } from "node:path";
import ts from "typescript";

import { STORAGE_KEYS, finishedContestKey } from "../constants/storage-keys.ts";
import {
  bufferKey,
  isDraftKey,
  keptKey,
  recordsKey,
} from "../app/session/contest/answer-buffer.ts";
import { currentParticipantUid, currentToken, setToken, studentLogin } from "./proctor-api.ts";
import {
  BUFFER_KEY_PREFIX,
  endParticipantSession,
  beginSignOut,
  hasOwnUnsentWork,
  markSessionOwner,
  ownSessionIds,
  unsentWorkIsOver,
} from "./participant-exit.ts";
import { logout } from "./proctor-api.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const tokenFor = (uid) =>
  `${Buffer.from(JSON.stringify({ sub: uid })).toString("base64url")}.signature`;

function makeLocalStorage() {
  const store = Object.create(null);
  Object.defineProperties(store, {
    getItem: { value: (key) => store[key] ?? null },
    setItem: { value: (key, value) => void (store[key] = String(value)) },
    removeItem: { value: (key) => void delete store[key], writable: true },
  });
  return store;
}

let cacheClears;
const clearCache = () => void cacheClears++;

beforeEach(() => {
  globalThis.window = {};
  globalThis.localStorage = makeLocalStorage();
  globalThis.sessionStorage = makeLocalStorage();
  cacheClears = 0;
  setToken("reset");
  setToken(null);
});

/** Candidate A has finished contest X on this machine and is still signed in. */
function candidateAFinished() {
  setToken(tokenFor(A), 3600);
  assert.equal(currentParticipantUid(), A);
  const session = JSON.stringify({ id: "session-of-A", contest_id: "contest-X" });
  localStorage.setItem(STORAGE_KEYS.LAST_SESSION, session);
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, session);
  localStorage.setItem(STORAGE_KEYS.DISPLAY_NAME, "Candidate A");
  localStorage.setItem(STORAGE_KEYS.ACTIVE_CONTEST, "contest-X");
  localStorage.setItem(STORAGE_KEYS.ACTIVE_CONTEST_TITLE, "Contest X");
  localStorage.setItem(STORAGE_KEYS.UNLOCKED_CONTESTS, "[]");
  localStorage.setItem(STORAGE_KEYS.DEVICE_ID, "device-1");
  localStorage.setItem(STORAGE_KEYS.THEME, "dark");
  localStorage.setItem(finishedContestKey(A, "contest-X"), "{}");
  localStorage.setItem(bufferKey("session-of-A", "P1"), "draft of A");
}

async function signIn(uid) {
  const originalFetch = globalThis.fetch;
  const body = JSON.stringify({
    token: tokenFor(uid),
    expires_in: 3600,
    user: { display_name: "Next candidate" },
  });
  globalThis.fetch = async () => new Response(body, { status: 200 });
  try {
    await studentLogin("slip", "ABCD-EFGH-IJKL");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(currentParticipantUid(), uid);
}

test("after a 401 exit, the next participant inherits none of the previous one's session records", async () => {
  candidateAFinished();
  endParticipantSession("expired", clearCache);
  assert.equal(currentToken(), null);
  assert.equal(cacheClears, 1, "the cached contest list carries no identity");
  // Gone at the exit itself: nothing about A is needed to sign A back in.
  // The session records stay, marked as A's, until the next sign-in.
  for (const key of [
    STORAGE_KEYS.DISPLAY_NAME,
    STORAGE_KEYS.ACTIVE_CONTEST,
    STORAGE_KEYS.ACTIVE_CONTEST_TITLE,
    STORAGE_KEYS.UNLOCKED_CONTESTS,
  ])
    assert.equal(localStorage.getItem(key), null, key);
  await signIn(B);
  assert.equal(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), null);
  assert.equal(localStorage.getItem(STORAGE_KEYS.LAST_SESSION), null);
  // The device, and A's unsent work, are not B's to lose.
  assert.equal(localStorage.getItem(STORAGE_KEYS.DEVICE_ID), "device-1");
  assert.equal(localStorage.getItem(bufferKey("session-of-A", "P1")), "draft of A");
});

// Review item 3: the room's 401, then Home's "Sign in" button, is two expired
// exits in a row; the second has no token and must not erase whose records
// these are.
for (const next of [A, B])
  test(`401 in the room, Back to home, Sign in: ${next === A ? "the same participant keeps" : "someone else does not get"} the session records`, async () => {
    candidateAFinished();
    endParticipantSession("expired", clearCache); // in the room
    endParticipantSession("expired", clearCache); // Home's Sign in button
    await signIn(next);
    const kept = next === A;
    assert.equal(Boolean(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION)), kept);
    assert.equal(Boolean(localStorage.getItem(STORAGE_KEYS.LAST_SESSION)), kept);
    assert.equal(localStorage.getItem(bufferKey("session-of-A", "P1")), "draft of A");
  });

test("the same participant signing back in after a 401 keeps the session to resume and their drafts", async () => {
  candidateAFinished();
  endParticipantSession("expired", clearCache);
  assert.match(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), /session-of-A/);
  await signIn(A);
  assert.match(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), /session-of-A/);
  assert.equal(localStorage.getItem(bufferKey("session-of-A", "P1")), "draft of A");
  // The mark is spent: a later sign-in by someone else must not match it.
  endParticipantSession("expired", clearCache);
  await signIn(B);
  assert.equal(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), null);
});

// D-07: Submit's 401 goes through this exit. The submission's retry key
// (an attempt whose reply may be lost) stays for the same person signing back
// in, with their drafts, so a resent Submit cannot count twice.
test("a 401 exit keeps the submission retry key and the drafts", () => {
  candidateAFinished();
  const retry = "ams_pending_submission:session-of-A:P1";
  localStorage.setItem(retry, '{"idempotencyKey":"k"}');
  endParticipantSession("expired", clearCache);
  assert.equal(localStorage.getItem(retry), '{"idempotencyKey":"k"}');
  assert.equal(localStorage.getItem(bufferKey("session-of-A", "P1")), "draft of A");
});

test("a resume record whose owner is unknown is never handed to whoever signs in next", async () => {
  candidateAFinished();
  // An undecodable token, or records left by a build that did not mark them.
  setToken("opaque-token", 3600);
  endParticipantSession("expired", clearCache);
  assert.equal(localStorage.getItem("ams_resume_owner"), null, "no mark for an unknown owner");
  await signIn(A);
  assert.equal(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), null);
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, '{"id":"left-over"}');
  await signIn(B);
  assert.equal(localStorage.getItem(STORAGE_KEYS.ACTIVE_SESSION), null);
});

test("Sign out removes everything of the participant; being signed out by the next person keeps unsent drafts", () => {
  candidateAFinished();
  endParticipantSession("replaced", clearCache);
  assert.deepEqual(
    Object.keys(localStorage).sort(),
    [bufferKey("session-of-A", "P1"), STORAGE_KEYS.DEVICE_ID, STORAGE_KEYS.THEME].sort()
  );
  candidateAFinished();
  endParticipantSession("signed-out", clearCache);
  assert.deepEqual(Object.keys(localStorage).sort(), [STORAGE_KEYS.DEVICE_ID, STORAGE_KEYS.THEME]);
  assert.equal(currentToken(), null);
  assert.equal(cacheClears, 2);
});

test("the font size and line wrap of the editor go with the settings beside them", () => {
  // Written here as the editor writes it: its module loads the whole editor.
  const source = readFileSync(
    new URL("../app/session/contest/editor-preferences.ts", import.meta.url),
    "utf8"
  );
  const [, key] = source.match(/EDITOR_PREFERENCES_KEY = "([^"]+)"/);
  for (const [kind, kept] of [
    ["signed-out", false],
    ["replaced", false],
    ["expired", true],
  ]) {
    candidateAFinished();
    localStorage.setItem(key, '{"fontSize":20,"wordWrap":false}');
    localStorage.setItem("ams_editor_theme", "light");
    localStorage.setItem("of-another-program", "x");
    endParticipantSession(kind, clearCache);
    assert.equal(localStorage.getItem(key) !== null, kept, kind);
    assert.equal(localStorage.getItem("ams_editor_theme") !== null, kept, kind);
    assert.equal(localStorage.getItem("of-another-program"), "x");
  }
});

test("a blocked store still signs the participant out", () => {
  candidateAFinished();
  localStorage.removeItem = () => {
    throw Error("blocked");
  };
  endParticipantSession("signed-out", clearCache);
  assert.equal(currentToken(), null);
  assert.equal(cacheClears, 1);
});

// The exit paths, enumerated. A new place that signs a participant out has to
// be added here, which is the point: it cannot skip the shared cleanup.
const EXIT_PATHS = {
  // Launch gate: the stored token answers 401; "Not you? Sign out".
  "app/page.tsx": ["expired", "replaced"],
  // Home: Sign out; the "Your sign-in expired" banner's Sign in button.
  "app/home/page.tsx": ["expired", "signed-out"],
  // Results: a 401 while loading submissions.
  "app/results/page.tsx": ["expired"],
  // Contest room: a confirmed 401 or a revoked login (redirect to /login).
  "app/session/contest/client.tsx": ["expired"],
};
// Home drops the token before its native cleanup, then runs the shared
// cleanup once that is confirmed. No other bare logout() is allowed.
const BARE_LOGOUT = { "app/home/page.tsx": 1 };

function sourceFiles(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) found.push(path);
  }
  return found;
}

test("every sign-out and 401 exit path runs the shared cleanup", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const exits = {};
  const bare = {};
  for (const file of sourceFiles(root)) {
    const name = relative(root, file).replaceAll("\\", "/");
    // Where logout and the shared cleanup are defined.
    if (["lib/proctor-api.ts", "lib/participant-exit.ts"].includes(name)) continue;
    const text = readFileSync(file, "utf8");
    const kinds = [
      ...text.matchAll(/endParticipantSession\(\s*"([a-z-]+)",\s*clearQueryCache\s*\)/g),
    ];
    if (kinds.length) exits[name] = kinds.map((match) => match[1]).sort();
    assert.equal(
      [...text.matchAll(/endParticipantSession\(/g)].length,
      kinds.length,
      `${name}: every exit must name its kind and clear the query cache`
    );
    const logouts = [...text.matchAll(/(?<![\w.])logout\(\)/g)].length;
    if (logouts) bare[name] = logouts;
  }
  assert.deepEqual(exits, EXIT_PATHS);
  assert.deepEqual(bare, BARE_LOGOUT);
  // The launch gate's 401 used to go to Welcome with the dead token and every record in place.
  const gate = readFileSync(join(root, "app/page.tsx"), "utf8");
  assert.match(
    gate,
    /if \(refused\) \{[^}]*?endParticipantSession\("expired", clearQueryCache\);\s*setGate\("welcome"\)/
  );
});

// Review item 1: the native uploader runs every few seconds, so a disarm
// strands whatever was spooled since its last upload unless the spool is
// flushed first. Every disarm site, found by search, waits for that flush.
test("every disarm of the native uploader awaits a bounded flush first", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const sites = [];
  for (const file of sourceFiles(root)) {
    const name = relative(root, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/"configure_event_stream",?\s*\{[^}]*sessionId: null/g)) {
      sites.push(name);
      const before = text.slice(Math.max(0, match.index - 700), match.index);
      const flushAt = before.lastIndexOf("flushNativeEvents(");
      assert.ok(flushAt >= 0, `${name}: disarm without a flush first`);
      assert.match(
        before.slice(flushAt - 6),
        /^await flushNativeEvents\(|^\s*void flushNativeEvents\([^)]*\)\s*\.then\(/,
        `${name}: the flush must be awaited before the disarm`
      );
    }
  }
  assert.deepEqual(sites.sort(), [
    "app/home/page.tsx",
    "app/page.tsx",
    "app/session/contest/client.tsx",
  ]);
  const quit = readFileSync(join(root, "components/MacQuitButton.tsx"), "utf8");
  assert.ok(
    quit.indexOf("await flushNativeEvents(") < quit.indexOf('invoke("quit_macos_when_idle")'),
    "quitting stops the uploader: flush first"
  );
});

// Review round 2, item 8: the setup screen never signs anyone out, and its
// route budget has about 2 KB left. Keep the shared cleanup out of the
// modules setup loads (reverting 04527c1 would pass the budget by 23 bytes).
/** Every source module `entry` loads, relative to src/. */
function loadedBy(entry) {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const resolve = (from, spec) => {
    const base = spec.startsWith("@/")
      ? join(src, spec.slice(2))
      : spec.startsWith(".")
        ? join(from, "..", spec)
        : null;
    if (!base) return null;
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      join(base, "index.ts"),
      join(base, "index.tsx"),
    ])
      try {
        if (
          readdirSync(join(candidate, "..")).includes(basename(candidate)) &&
          /\.tsx?$/.test(candidate)
        )
          return candidate;
      } catch {
        /* not there */
      }
    return null;
  };
  const seen = new Set();
  const queue = [join(src, entry)];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const next = resolve(file, match[1]);
      if (next && !seen.has(next)) queue.push(next);
    }
  }
  return [...seen].map((file) => relative(src, file).replaceAll("\\", "/"));
}

test("the setup screen does not load the sign-out cleanup", () => {
  const loaded = loadedBy("app/session/onboarding/page.tsx");
  assert.ok(loaded.includes("lib/proctor-api.ts"), "the walk reaches proctor-api");
  assert.ok(!loaded.includes("lib/participant-exit.ts"), "setup must not load participant-exit");
});

// Integration with #535 (tester V25): the launch route has about 1 KB of
// budget left. The cleanup's draft-key test must not pull the whole answer
// buffer module (drafts, restore choice) onto the launch screen.
test("the launch screen does not load the answer buffer module", () => {
  const loaded = loadedBy("app/page.tsx");
  assert.ok(loaded.includes("lib/participant-exit.ts"), "the walk reaches the cleanup");
  assert.ok(!loaded.includes("app/session/contest/answer-buffer.ts"));
});

test("the cleanup recognises exactly the draft keys the answer buffer writes", () => {
  // Every key builder of the draft family (#535: buffers, kept copies and the
  // records that decide a restore), against what a "replaced" exit keeps.
  const built = [
    bufferKey("session-1", "A"),
    keptKey("session-1", "A"),
    recordsKey("session-1", "A"),
  ];
  assert.ok(built[0].startsWith(BUFFER_KEY_PREFIX));
  const candidates = [
    ...built,
    `${BUFFER_KEY_PREFIX}x`,
    "ams_contest_answer_buffer",
    "ams_contest_answer_kept",
    "ams_contest_answer_recordsX:s:A",
    "ams_other",
  ];
  for (const key of candidates) {
    const store = makeLocalStorage();
    store.setItem(key, "x");
    endParticipantSession("replaced", () => {}, store);
    assert.equal(store.getItem(key) !== null, isDraftKey(key), key);
  }
  for (const key of built) assert.equal(isDraftKey(key), true, key);
});

// #535's draft family in each exit mode. Signing out removes them (Home asks
// first); a replaced or expired exit keeps them: they are keyed by session,
// so only that session's participant gets them back.
test("each exit mode treats buffers, kept copies and draft records alike", () => {
  for (const [kind, kept] of [
    ["signed-out", false],
    ["replaced", true],
    ["expired", true],
  ]) {
    const store = makeLocalStorage();
    const keys = [bufferKey("s", "A"), keptKey("s", "A"), recordsKey("s", "A")];
    for (const key of keys) store.setItem(key, "x");
    // The signing-out participant's own session (item 3: only theirs go).
    store.setItem(STORAGE_KEYS.ACTIVE_SESSION, JSON.stringify({ id: "s", contest_id: "c" }));
    endParticipantSession(kind, () => {}, store);
    for (const key of keys) assert.equal(store.getItem(key) !== null, kept, `${kind} ${key}`);
  }
});

// Solo-round follow-up item 3: a shared machine. Candidate A left drafts
// (signed out by the next person, or a 401); candidate B is signed in. B's
// sign-out warns about B's own unsent work only and deletes B's drafts only.
// A draft whose owner the stored records cannot tell is neither warned about
// nor deleted. All three key families of draft-keys.ts, both candidates.
const families = [
  ["buffer", bufferKey],
  ["kept", keptKey],
  ["records", recordsKey],
];
function sharedMachine() {
  candidateAFinished();
  for (const [, key] of families) localStorage.setItem(key("session-of-A", "P1"), "work of A");
  endParticipantSession("replaced", clearCache);
  setToken(tokenFor(B), 3600);
  localStorage.setItem(
    STORAGE_KEYS.ACTIVE_SESSION,
    JSON.stringify({ id: "session-of-B", contest_id: "contest-Y" })
  );
  for (const [, key] of families) localStorage.setItem(key("unknown-session", "P1"), "whose?");
}

test("B's sign-out deletes B's drafts of every family and keeps A's and unknown ones", () => {
  for (const [name, ownKey] of families) {
    sharedMachine();
    localStorage.setItem(ownKey("session-of-B", "P1"), "work of B");
    localStorage.setItem(ownKey("session-of-B", "P2"), "more work of B");
    endParticipantSession("signed-out", clearCache);
    assert.equal(localStorage.getItem(ownKey("session-of-B", "P1")), null, `B's ${name}`);
    assert.equal(localStorage.getItem(ownKey("session-of-B", "P2")), null, `B's ${name}`);
    for (const [other, key] of families) {
      assert.equal(localStorage.getItem(key("session-of-A", "P1")), "work of A", `A's ${other}`);
      assert.equal(localStorage.getItem(key("unknown-session", "P1")), "whose?", other);
    }
    for (const key of Object.keys(localStorage)) localStorage.removeItem(key);
  }
});

test("B is warned about B's own unsent work only", () => {
  sharedMachine();
  assert.equal(hasOwnUnsentWork(localStorage, B), false, "warned about A's or unknown drafts");
  for (const [name, key] of families) {
    localStorage.setItem(key("session-of-B", "P1"), "work of B");
    // Records decide a restore; they are not work on their own.
    assert.equal(hasOwnUnsentWork(localStorage, B), name !== "records", name);
    localStorage.removeItem(key("session-of-B", "P1"));
  }
});

test("a session is B's only through B's session records", () => {
  sharedMachine();
  localStorage.setItem(
    STORAGE_KEYS.LAST_SESSION,
    JSON.stringify({ id: "finished-of-B", contest_id: "contest-Z" })
  );
  assert.deepEqual([...ownSessionIds(localStorage, B)].sort(), ["finished-of-B", "session-of-B"]);
  // Records an expired exit marked for someone else are not B's.
  localStorage.setItem("ams_resume_owner", A);
  assert.deepEqual([...ownSessionIds(localStorage, B)], []);
  localStorage.setItem(bufferKey("session-of-B", "P1"), "work");
  assert.equal(hasOwnUnsentWork(localStorage, B), false);
  endParticipantSession("signed-out", clearCache);
  assert.equal(localStorage.getItem(bufferKey("session-of-B", "P1")), "work");
  // Unreadable records name no session.
  const store = makeLocalStorage();
  store.setItem(STORAGE_KEYS.ACTIVE_SESSION, "{not json");
  assert.deepEqual([...ownSessionIds(store, B)], []);
  const blocked = {
    getItem() {
      throw new Error("blocked");
    },
  };
  assert.deepEqual([...ownSessionIds(blocked, B)], []);
  assert.equal(hasOwnUnsentWork(blocked, B), false);
});

// Review of #541, item 1: the retry key of an uncertain Submit
// (`ams_pending_submission:<session>:<problem>`) holds the request and its
// idempotency key. Lost, A's next press mints a new key and may be counted
// twice. It is kept and removed exactly like the draft family.
const PENDING_A = "ams_pending_submission:session-of-A:P1";
const pendingOfA = JSON.stringify({
  sessionId: "session-of-A",
  problemLabel: "P1",
  language: "cpp17",
  source: "A's source code",
  idempotencyKey: "key-A-1",
});

test("B's sign-out keeps A's submission retry key", async () => {
  candidateAFinished();
  localStorage.setItem(PENDING_A, pendingOfA);
  endParticipantSession("expired", clearCache);
  assert.equal(localStorage.getItem(PENDING_A), pendingOfA, "expired keeps it");
  await signIn(B);
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, JSON.stringify({ id: "session-of-B" }));
  localStorage.setItem("ams_pending_submission:session-of-B:P1", "B's");
  endParticipantSession("signed-out", clearCache);
  assert.equal(localStorage.getItem(PENDING_A), pendingOfA, "B's sign-out deleted A's retry key");
  assert.equal(localStorage.getItem("ams_pending_submission:session-of-B:P1"), null);
});

test("a replaced exit keeps the submission retry key; the owner's sign-out removes it", () => {
  candidateAFinished();
  localStorage.setItem(PENDING_A, pendingOfA);
  endParticipantSession("replaced", clearCache);
  assert.equal(localStorage.getItem(PENDING_A), pendingOfA, "replaced deleted A's retry key");
  candidateAFinished();
  localStorage.setItem(PENDING_A, pendingOfA);
  endParticipantSession("signed-out", clearCache);
  assert.equal(localStorage.getItem(PENDING_A), null, "A's own sign-out keeps A's retry key");
});

test("a retry key a full device kept in the window follows the same rule", () => {
  candidateAFinished();
  sessionStorage.setItem(PENDING_A, pendingOfA);
  sessionStorage.setItem("ams_pending_submission:session-of-B:P1", "B's");
  const events = "ams_proctor_pending_events:session-of-A";
  sessionStorage.setItem(events, "[]");
  sessionStorage.setItem("ams_own_cases", "{}");
  endParticipantSession("expired", clearCache);
  assert.equal(sessionStorage.getItem(PENDING_A), pendingOfA);
  assert.equal(sessionStorage.getItem(events), "[]");
  assert.equal(sessionStorage.getItem("ams_own_cases"), null, "the room's own way to sign-in");
  candidateAFinished();
  sessionStorage.setItem("ams_own_cases", "{}");
  endParticipantSession("replaced", clearCache);
  assert.equal(sessionStorage.getItem(PENDING_A), pendingOfA);
  assert.equal(sessionStorage.getItem(events), null, "as the ones on the disk");
  assert.equal(sessionStorage.getItem("ams_own_cases"), null, "nobody else sees them");
  candidateAFinished();
  sessionStorage.setItem("ams_own_cases", "{}");
  endParticipantSession("signed-out", clearCache);
  assert.equal(sessionStorage.getItem("ams_own_cases"), null, "nothing of theirs stays");
  assert.equal(sessionStorage.getItem(PENDING_A), null);
  assert.equal(sessionStorage.getItem("ams_pending_submission:session-of-B:P1"), "B's");
});

// Review of #541, should-fix 2: the active and last session records name
// one or two sessions; a candidate's earlier sittings were nobody's, so
// their drafts survived that candidate's own sign-out with no warning. The
// room records an owner per session (participant id only); ownership is the
// recorded owner, or the session records as before. Sessions written by
// v5.10.0 or earlier have no owner and are neither warned about nor deleted.
const familiesWithRetry = [
  ...families,
  ["retry", (session, problem) => `ams_pending_submission:${session}:${problem}`],
];
function sitting(session) {
  markSessionOwner(session);
  for (const [, key] of familiesWithRetry) localStorage.setItem(key(session, "P1"), session);
  localStorage.setItem(
    STORAGE_KEYS.ACTIVE_SESSION,
    JSON.stringify({ id: session, contest_id: "contest" })
  );
}
const left = (session) =>
  familiesWithRetry.map(([, key]) => localStorage.getItem(key(session, "P1"))).filter(Boolean)
    .length;
// Home's sign-out drops the token before its cleanup runs.
function homeSignOut() {
  beginSignOut();
  logout();
  endParticipantSession("signed-out", clearCache);
}

test("three sittings each: a sign-out warns about and removes every sitting of its own", async () => {
  for (const [, key] of familiesWithRetry) localStorage.setItem(key("legacy", "P1"), "v5.10");
  await signIn(A);
  for (const session of ["A1", "A2", "A3"]) sitting(session);
  endParticipantSession("replaced", clearCache);
  for (const session of ["A1", "A2", "A3"]) assert.equal(left(session), 4, session);
  await signIn(B);
  assert.equal(hasOwnUnsentWork(localStorage, B), false, "B warned about A's sittings");
  for (const session of ["B1", "B2", "B3"]) sitting(session);
  assert.deepEqual([...ownSessionIds(localStorage, B)].sort(), ["B1", "B2", "B3"]);
  assert.equal(hasOwnUnsentWork(localStorage, B), true);
  homeSignOut();
  for (const session of ["B1", "B2", "B3"]) {
    assert.equal(left(session), 0, `B's ${session} survived B's sign-out`);
    assert.equal(localStorage.getItem(`ams_session_owner:${session}`), null);
  }
  for (const session of ["A1", "A2", "A3"]) assert.equal(left(session), 4, `A's ${session}`);
  // A comes back: no session records name A's sittings, the owners do.
  await signIn(A);
  assert.deepEqual([...ownSessionIds(localStorage, A)].sort(), ["A1", "A2", "A3"]);
  assert.equal(hasOwnUnsentWork(localStorage, A), true);
  homeSignOut();
  for (const session of ["A1", "A2", "A3"]) {
    assert.equal(left(session), 0, `A's ${session} survived A's sign-out`);
    assert.equal(localStorage.getItem(`ams_session_owner:${session}`), null);
  }
  // Written before owners were recorded: nobody's, so it stays.
  assert.equal(left("legacy"), 4);
});

test("an owner entry goes with its session's last key, and is never overwritten", async () => {
  await signIn(A);
  markSessionOwner("A1");
  await signIn(B);
  markSessionOwner("A1");
  assert.equal(localStorage.getItem("ams_session_owner:A1"), A);
  // No work left for A1: the next exit removes its entry.
  endParticipantSession("replaced", clearCache);
  assert.equal(localStorage.getItem("ams_session_owner:A1"), null);
  // Without a token nothing is recorded.
  markSessionOwner("nobody");
  assert.equal(localStorage.getItem("ams_session_owner:nobody"), null);
});

// Home's sign-out asks before it deletes unsent code. Once every contest that
// code belongs to is over it can no longer be submitted, so the advice to
// resume and submit it first cannot be followed. Only the server says so, asked
// while the dialog is open: the list on Home may be from before more time was added.
const answers = (phases) => (id) =>
  phases[id] instanceof Error ? Promise.reject(phases[id]) : Promise.resolve({ phase: phases[id] });

test("unsent work is over only when the server says so of every contest it belongs to", async () => {
  sharedMachine();
  const phases = { "contest-X": "ended", "contest-Y": "running" };
  const ask = () => unsentWorkIsOver(localStorage, B, answers(phases));
  markSessionOwner("first-of-B");
  localStorage.setItem(finishedContestKey(B, "contest-X"), JSON.stringify({ id: "first-of-B" }));
  assert.equal(await ask(), false, "no work at all");
  localStorage.setItem(bufferKey("first-of-B", "P1"), "typed in the last minute");
  assert.equal(await ask(), true);
  for (const answer of ["running", "verification", undefined, new Error("no connection")]) {
    phases["contest-X"] = answer;
    assert.equal(await ask(), false, String(answer));
  }
  phases["contest-X"] = "ended";

  // A second sitting this device cannot place: today's advice stays.
  markSessionOwner("second-of-B");
  localStorage.setItem(bufferKey("second-of-B", "P1"), "work");
  assert.equal(await ask(), false);
  // The app closed in the middle of it: only the session record names its contest.
  localStorage.setItem(
    STORAGE_KEYS.ACTIVE_SESSION,
    JSON.stringify({ id: "second-of-B", contest_id: "contest-Y" })
  );
  assert.equal(await ask(), false, "that contest is still open");
  phases["contest-Y"] = "ended";
  assert.equal(await ask(), true);
});

test("another participant's finished mark does not place B's work", async () => {
  sharedMachine();
  markSessionOwner("sitting");
  localStorage.setItem(bufferKey("sitting", "P1"), "work of B");
  localStorage.setItem(finishedContestKey(A, "contest-X"), JSON.stringify({ id: "sitting" }));
  localStorage.setItem(finishedContestKey(B, "contest-X"), "{not json");
  assert.equal(await unsentWorkIsOver(localStorage, B, async () => ({ phase: "ended" })), false);
});

/** The real part of Home that decides which advice its sign-out dialog gives. */
function signOutDialog(getContest) {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const start = home.indexOf("  const [discardIsOver, setDiscardIsOver]");
  assert.ok(start > 0, "Home asks the server when the dialog opens");
  const code = ts.transpileModule(
    home.slice(start, home.indexOf("  }, [confirmDiscardOpen]);", start) + 27),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const dialog = { over: false, late: null, asked: [] };
  const world = {
    useState: () => [dialog.over, (next) => (dialog.over = next)],
    useEffect: (effect) => (dialog.close = effect()),
    unsentWorkIsOver,
    localStorage,
    currentParticipantUid,
    getContest: (...call) => (dialog.asked.push(call), getContest()),
    setTimeout: (f, ms) => ((dialog.late = f), (dialog.limit = ms), 1),
    clearTimeout: () => (dialog.late = null),
  };
  const run = new Function("confirmDiscardOpen", ...Object.keys(world), code);
  dialog.open = (open = true) => run(open, ...Object.values(world));
  return dialog;
}
const settled = () => new Promise((done) => setImmediate(done));

test("the sign-out dialog says the contest is over only after a fresh answer of the server", async () => {
  sharedMachine();
  localStorage.setItem(bufferKey("session-of-B", "P1"), "work of B");

  // Home's list still says "ended", but the contest got more time.
  let dialog = signOutDialog(async () => ({ phase: "running" }));
  dialog.open(false);
  assert.deepEqual(dialog.asked, [], "nothing is asked while it is closed");
  dialog.open();
  await settled();
  assert.deepEqual(dialog.asked, [["contest-Y", { includeReference: false }]]);
  assert.equal(dialog.over, false);

  dialog = signOutDialog(async () => {
    throw new Error("no connection");
  });
  dialog.open();
  await settled();
  assert.equal(dialog.over, false);

  let answer;
  const slow = () => new Promise((done) => (answer = done));
  dialog = signOutDialog(slow);
  dialog.open();
  await settled();
  assert.equal(dialog.over, false, "today's advice while the answer is on its way");
  answer({ phase: "ended" });
  await settled();
  assert.equal(dialog.over, true);
  dialog.close();
  assert.equal(dialog.over, false, "the next time it asks again");

  // Too late: nobody reads a sentence that changes under their finger.
  dialog = signOutDialog(slow);
  dialog.open();
  assert.ok(dialog.limit <= 3000);
  dialog.late();
  answer({ phase: "ended" });
  await settled();
  assert.equal(dialog.over, false);

  dialog = signOutDialog(slow);
  dialog.open();
  dialog.close();
  answer({ phase: "ended" });
  await settled();
  assert.equal(dialog.over, false, "closed before the answer came");
});

test("Home's sign-out dialog keeps today's advice unless the work is over", () => {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const dialog = home.slice(home.indexOf('title="Discard unsubmitted work?"')).replace(/\s+/g, " ");
  assert.match(
    dialog,
    /cannot be recovered\.\{" "\} \{over \? "The contest is over, so this code can no longer be submitted\. What you already submitted is not affected\." : "Stay signed in to resume your session and submit or restore it first\."\}/
  );
  // Both sentences keep their room, so the buttons stay where they are.
  assert.match(
    dialog,
    /gridArea: "1 \/ 1", visibility: over === discardIsOver \? "visible" : "hidden"/
  );
});
