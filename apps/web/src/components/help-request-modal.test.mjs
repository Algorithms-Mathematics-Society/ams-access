import { startSupportPolling } from "../lib/support-poll.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as loginHelp from "../lib/login-help.ts";
import {
  mergeSupportMessages,
  matchesSupportOperation,
  parseSupportReceipt,
  parseGuestIssueDraft,
  matchesGuestIssueDraft,
  SUPPORT_STORAGE_KEY,
} from "../lib/support-chat.ts";
const GUEST_STORAGE_KEY = `${SUPPORT_STORAGE_KEY}_guest_request`;

const { outputText } = ts.transpileModule(
  readFileSync(new URL("./HelpRequestModal.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }
);
const ACCESS = { uid: "11111111-1111-4111-8111-111111111111", token: "a".repeat(64) };
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MESSAGE_UID = "22222222-2222-4222-8222-222222222222";
const message = (uid = MESSAGE_UID, body = "I can help") => ({
  uid,
  sender: "staff",
  body,
  created_at: "2026-10-24T12:00:00Z",
});
const history = (messages = [], extra = {}) => ({
  ...ACCESS,
  name: "Candidate",
  email: "candidate@example.test",
  phone: "+91 9999999999",
  status: "open",
  messages,
  has_more: false,
  ...extra,
});
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

function harness({
  stored,
  storageFails = false,
  sharedStorage,
  newAccess = ACCESS,
  kind,
  participantToken = "participant-token",
  attached,
} = {}) {
  const states = [],
    refs = [],
    effects = [],
    requests = [],
    timers = new Map(),
    listeners = new Map();
  const storage =
    sharedStorage ??
    new Map(stored ? [[SUPPORT_STORAGE_KEY, JSON.stringify({ owner: OWNER, ...stored })]] : []);
  let stateIndex = 0,
    refIndex = 0,
    effectIndex = 0,
    clockNow = 0,
    authVersion = 0,
    timerId = 0,
    dirty = false;
  let props = {
    open: true,
    onClose() {},
    kind: kind ?? (stored ? "OTHER" : "LOGIN"),
    summary: "I cannot sign in.",
    attached,
  };
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    Error,
    Date,
    AbortController,
    crypto: { randomUUID: () => MESSAGE_UID },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem(key, value) {
        if (storageFails) throw new Error("storage blocked");
        storage.set(key, value);
      },
      removeItem: (key) => storage.delete(key),
    },
    window: {
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name, fn) => {
        if (listeners.get(name) === fn) listeners.delete(name);
      },
    },
    document: {
      hidden: false,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name, fn) => {
        if (listeners.get(name) === fn) listeners.delete(name);
      },
    },
    setTimeout(fn, ms) {
      const id = ++timerId;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    require(name) {
      if (name === "@/lib/login-help") return loginHelp;
      if (name === "react")
        return {
          useState(initial) {
            const i = stateIndex++;
            if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
            return [
              states[i],
              (value) => {
                const next = typeof value === "function" ? value(states[i]) : value;
                dirty ||= states[i] !== next;
                states[i] = next;
              },
            ];
          },
          useRef(initial) {
            return (refs[refIndex++] ??= { current: initial });
          },
          useEffect(fn, deps) {
            const i = effectIndex++;
            const old = effects[i];
            if (!old || deps.some((d, n) => d !== old.deps[n]))
              effects[i] = { deps, fn, cleanup: old?.cleanup, pending: true };
          },
        };
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "fragment" };
      if (name === "react-dom")
        return {
          flushSync(change) {
            change();
            h.render();
          },
        };
      if (name.endsWith("api-base")) return { resolveApiBase: () => "https://example.test" };
      if (name.endsWith("proctor-api"))
        return {
          currentToken: () => participantToken,
          authGeneration: () => authVersion,
          currentParticipantUid: () => (participantToken ? OWNER : null),
          subscribeAuthChanges: (fn) => {
            listeners.set("auth", fn);
            return () => listeners.delete("auth");
          },
        };
      if (name.endsWith("support-poll"))
        return {
          startSupportPolling: (task, options) =>
            startSupportPolling(task, options, {
              document: context.document,
              window: context.window,
              now: () => clockNow,
              random: () => 0,
              setTimeout: context.setTimeout,
              clearTimeout: context.clearTimeout,
            }),
        };
      if (name.endsWith("support-chat"))
        return {
          SUPPORT_STORAGE_KEY,
          mergeSupportMessages,
          matchesSupportOperation,
          parseSupportReceipt,
          parseGuestIssueDraft,
          matchesGuestIssueDraft,
          newSupportAccess: () => ({ ...newAccess }),
          currentToken: () => participantToken,
          supportRequest: (base, path, access, body) =>
            new Promise((resolve, reject) =>
              requests.push({ base, path, access, body, resolve, reject })
            ),
        };
      if (name.endsWith("candidate-auth"))
        throw new Error("Support must not import account credentials");
      const component = name.split("/").at(-1);
      return { [component]: component, VStack: "VStack", HStack: "HStack" };
    },
  };
  vm.runInNewContext(outputText, context);
  const h = {
    requests,
    storage,
    timers,
    context,
    render(next = {}) {
      props = { ...props, ...next };
      let passes = 0;
      do {
        if (++passes > 20) throw new Error("Render did not settle");
        dirty = false;
        stateIndex = refIndex = effectIndex = 0;
        h.tree = context.exports.HelpRequestModal(props);
        for (const effect of effects)
          if (effect.pending) {
            effect.pending = false;
            effect.cleanup?.();
            effect.cleanup = effect.fn();
          }
      } while (dirty);
      return h.tree;
    },
    all(type) {
      const found = [];
      const visit = (node) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) return node.forEach(visit);
        if (node.type === type) found.push(node);
        visit(node.props?.children);
      };
      visit(h.tree);
      return found;
    },
    field(label, value) {
      const field = [...h.all("TextInput"), ...h.all("TextArea")].find(
        (n) => n.props.label === label
      );
      assert.ok(field, `Missing ${label}`);
      field.props.onChange(value);
      h.render();
    },
    click(label) {
      const button = h.all("Button").find((n) => n.props.label === label);
      assert.ok(button, `Missing ${label}`);
      button.props.onClick();
      h.render();
    },
    send(valid = true) {
      assert.ok(h.all("form")[0]);
      h.all("form")[0].props.onSubmit({
        preventDefault() {},
        currentTarget: { reportValidity: () => valid },
      });
      h.render();
    },
    text() {
      return JSON.stringify(h.tree);
    },
    receipt() {
      return JSON.parse(storage.get(SUPPORT_STORAGE_KEY));
    },
    authChange(nextToken) {
      participantToken = nextToken;
      authVersion += 1;
      storage.delete(SUPPORT_STORAGE_KEY);
      listeners.get("auth")?.();
      h.render();
    },
    timer() {
      const entry = [...timers.entries()].find(([, t]) => t.ms >= 4000);
      assert.ok(entry, "Expected poll timer");
      timers.delete(entry[0]);
      clockNow += entry[1].ms;
      entry[1].fn();
    },
    unmount() {
      for (const effect of effects) effect.cleanup?.();
    },
  };
  h.render();
  return h;
}
function contact(h) {
  if (!h.all("TextInput").some((n) => n.props.label === "Email")) {
    h.field("Message", "The password is rejected.");
    return;
  }
  h.field("Email", " candidate@example.test ");
  h.field("Phone number", " +91 9999999999 ");
  h.field("Name", " Candidate ");
  h.field("Your issue", " The password is rejected. ");
}
async function active(h, messages = []) {
  h.requests.at(-1).resolve(history(messages));
  await flush();
  h.render();
}

test("signed-out form has required contact fields in requested order and native email validation", () => {
  const h = harness();
  assert.deepEqual(
    h
      .all("TextInput")
      .map((n) => n.props.label)
      .slice(0, 3),
    ["Email", "Phone number", "Name"]
  );
  for (const field of [...h.all("TextInput").slice(0, 3), h.all("TextArea")[0]]) {
    const input = { setCustomValidity() {} };
    field.props.ref(input);
    assert.equal(input.required, true);
  }
  assert.equal(h.all("TextInput")[0].props.type, "email");
  assert.match(h.text(), /support team/);
  h.send(false);
  assert.equal(h.requests.length, 0);
  h.unmount();
});

test("guest issue uses trimmed contacts and never opens or polls a chat", async () => {
  const h = harness();
  contact(h);
  h.send();
  h.send();
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.path, "/support/issues");
  assert.equal(request.access, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(request.body)), {
    uid: MESSAGE_UID,
    email: "candidate@example.test",
    phone: "+91 9999999999",
    name: "Candidate",
    category: "LOGIN",
    body: "The password is rejected.",
  });
  assert.equal(JSON.parse(h.storage.get(GUEST_STORAGE_KEY)).uid, MESSAGE_UID);
  assert.equal(h.storage.has(SUPPORT_STORAGE_KEY), false);
  request.resolve({ received: true });
  await flush();
  h.render();
  assert.match(h.text(), /Request sent/);
  assert.equal(h.storage.has(GUEST_STORAGE_KEY), false);
  assert.equal(h.requests.length, 1, "guest request is one way and must not poll");
  h.unmount();
});

test("closing during creation preserves acknowledgement and guards duplicate clicks", async () => {
  const h = harness({ kind: "OTHER" });
  contact(h);
  h.send();
  assert.equal(h.render({ open: false }), null);
  h.requests[0].resolve({ uid: ACCESS.uid });
  await flush();
  h.render({ open: true, summary: "A different problem" });
  assert.equal(h.requests.filter((r) => r.path === "/participant/support/conversations").length, 1);
  assert.equal(h.receipt().access.uid, ACCESS.uid);
  await active(h);
  h.unmount();
});

test("failed create retries the exact saved request after close, context changes and reload", async () => {
  const h = harness({ kind: "OTHER" });
  contact(h);
  h.send();
  const original = JSON.parse(JSON.stringify(h.requests[0].body));
  h.requests[0].reject(new Error("Delivery unconfirmed"));
  await flush();
  h.render();
  assert.match(h.text(), /Request not confirmed/);
  assert.equal(h.requests.length, 1);
  h.render({ open: false });
  h.render({ open: true, summary: "Changed caller" });
  h.send();
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests[1].body)), original);
  h.requests[1].reject(new Error("Still offline"));
  await flush();
  h.unmount();
  const resumed = harness({ stored: h.receipt(), kind: "OTHER" });
  assert.equal(resumed.requests.length, 0);
  resumed.send();
  assert.deepEqual(JSON.parse(JSON.stringify(resumed.requests[0].body)), original);
  resumed.requests[0].resolve({ uid: ACCESS.uid });
  await flush();
  resumed.render();
  await active(resumed);
  resumed.unmount();
});

test("missing create acknowledgement retains capability and retry payload", async () => {
  const h = harness({ kind: "OTHER" });
  contact(h);
  h.send();
  h.requests[0].resolve({ uid: "wrong" });
  await flush();
  h.render();
  assert.match(h.text(), /did not confirm/);
  assert.ok(h.receipt().pendingParticipantStart);
  h.unmount();
});

test("message retry retains UUID and body until acknowledged, including after reload", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h, [message()]);
  h.field("Message", " Can you check my login? ");
  h.send();
  const sent = h.requests.at(-1);
  assert.equal(sent.path, `/support/conversations/${ACCESS.uid}/messages`);
  assert.equal(sent.body.uid, MESSAGE_UID);
  assert.equal(sent.body.body, "Can you check my login?");
  sent.reject(new Error("Connection interrupted"));
  await flush();
  h.render();
  assert.match(h.text(), /Message not confirmed/);
  assert.equal(h.receipt().pendingMessage.uid, MESSAGE_UID);
  h.unmount();
  const resumed = harness({ stored: h.receipt() });
  await active(resumed);
  assert.equal(resumed.all("TextArea")[0].props.value, "Can you check my login?");
  resumed.send();
  const retry = resumed.requests.at(-1);
  assert.equal(retry.body.uid, MESSAGE_UID);
  assert.equal(retry.body.body, sent.body.body);
  retry.resolve({ uid: MESSAGE_UID });
  await flush();
  resumed.render();
  assert.equal(resumed.receipt().pendingMessage, undefined);
  assert.equal(resumed.all("TextArea")[0].props.value, "");
  resumed.unmount();
});

test("polling preserves loaded messages on failure, reports the error and resumes from last UUID", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h, [message()]);
  h.timer();
  assert.match(h.requests.at(-1).path, new RegExp(`after=${MESSAGE_UID}$`));
  h.requests.at(-1).reject(new Error("Refresh unavailable"));
  await flush();
  h.render();
  assert.match(h.text(), /I can help/);
  assert.match(h.text(), /Chat refresh interrupted/);
  h.timer();
  h.requests
    .at(-1)
    .resolve(history([message(), message("33333333-3333-4333-8333-333333333333", "Try now")]));
  await flush();
  h.render();
  assert.doesNotMatch(h.text(), /Chat refresh interrupted/);
  assert.equal(h.all("Text").filter((n) => n.props.children === "I can help").length, 1);
  assert.match(h.text(), /Try now/);
  h.unmount();
});

test("pagination drains immediately and closing stops polls and late updates", async () => {
  const h = harness({ stored: { access: ACCESS } });
  h.requests[0].resolve(history([message()], { has_more: true }));
  await flush();
  h.render();
  assert.equal(h.requests.length, 2);
  h.render({ open: false });
  h.requests[1].resolve(history([message("33333333-3333-4333-8333-333333333333", "Late reply")]));
  await flush();
  assert.equal(h.timers.size, 0);
  h.unmount();
});

test("resolved conversations remain readable and have no message composer", async () => {
  const h = harness({ stored: { access: ACCESS } });
  h.requests[0].resolve(history([message()], { status: "resolved" }));
  await flush();
  h.render();
  assert.match(h.text(), /Issue resolved/);
  assert.match(h.text(), /I can help/);
  assert.equal(h.all("form").length, 0);
  h.click("Forget chat / new request");
  assert.equal(h.storage.has(SUPPORT_STORAGE_KEY), false);
  assert.equal(h.all("TextArea")[0].props.label, "Message");
  h.unmount();
});

test("blocked storage warns without losing in-memory access or duplicating creation", async () => {
  const h = harness({ storageFails: true, kind: "OTHER" });
  contact(h);
  h.send();
  h.requests[0].resolve({ uid: ACCESS.uid });
  await flush();
  h.render();
  assert.match(h.text(), /Conversation recovery is unavailable/);
  assert.equal(h.requests.at(-1).access.token, ACCESS.token);
  await active(h);
  h.unmount();
});

test("reopening adopts another help surface's saved chat without mixing histories or drafts", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h, [message()]);
  h.field("Message", "Draft for the first issue");
  h.render({ open: false });
  const other = { uid: "44444444-4444-4444-8444-444444444444", token: "b".repeat(64) };
  h.storage.set(SUPPORT_STORAGE_KEY, JSON.stringify({ owner: OWNER, access: other }));
  h.render({ open: true });
  assert.equal(h.requests.at(-1).access.token, other.token);
  assert.doesNotMatch(h.text(), /I can help/);
  assert.equal(h.all("TextArea")[0].props.value, "");
  h.requests.at(-1).resolve(history([], { uid: other.uid }));
  await flush();
  h.render();
  h.unmount();
});

test("a storage write failure preserves in-memory conversation across close and reopen", async () => {
  const h = harness({ storageFails: true, kind: "OTHER" });
  contact(h);
  h.send();
  h.requests[0].resolve({ uid: ACCESS.uid });
  await flush();
  h.render();
  await active(h, [message()]);
  h.render({ open: false });
  h.render({ open: true });
  assert.equal(h.requests.at(-1).access?.uid, ACCESS.uid);
  assert.equal(h.all("TextInput").length, 0);
  assert.match(h.text(), /I can help/);
  h.unmount();
});

test("contest host can render the form without mounting a native dialog above security overlays", () => {
  const h = harness();
  h.render({ renderDialog: (children) => ({ type: "ContestOverlay", props: { children } }) });
  assert.equal(h.all("AccessDialog").length, 0);
  assert.equal(h.all("ContestOverlay").length, 1);
  assert.equal(h.all("form").length, 1);
  h.unmount();
});

test("secondary action is rendered in composing and chat footers without becoming a submit", async () => {
  const action = { type: "Button", props: { type: "button", label: "Open resources" } };
  const composing = harness();
  composing.render({ secondaryAction: action });
  assert.equal(
    composing.all("Button").find((button) => button.props.label === "Open resources")?.props.type,
    "button"
  );
  assert.equal(
    composing.all("Button").filter((button) => button.props.type === "submit").length,
    1
  );
  composing.unmount();

  const chat = harness({ stored: { access: ACCESS } });
  await active(chat, [message()]);
  chat.render({ secondaryAction: action });
  assert.equal(
    chat.all("Button").find((button) => button.props.label === "Open resources")?.props.type,
    "button"
  );
  assert.equal(chat.all("form").length, 1);
  chat.unmount();
});

test("malformed or nonadvancing history stops pagination and preserves visible messages", async () => {
  const h = harness({ stored: { access: ACCESS } });
  h.requests[0].resolve(history([message()], { has_more: true }));
  await flush();
  h.render();
  assert.equal(h.requests.length, 2);
  h.requests[1].resolve(history([message()], { has_more: true }));
  await flush();
  h.render();
  assert.equal(h.requests.length, 2, "a repeated page must wait for the polling delay");
  assert.match(h.text(), /history did not advance/);
  assert.match(h.text(), /I can help/);
  h.timer();
  h.requests.at(-1).resolve(history([], { uid: "another-thread" }));
  await flush();
  h.render();
  assert.match(h.text(), /response was incomplete/);
  assert.match(h.text(), /I can help/);
  h.unmount();
});

const NEW_ACCESS = { uid: "44444444-4444-4444-8444-444444444444", token: "b".repeat(64) };
const NEXT_MESSAGE_UID = "55555555-5555-4555-8555-555555555555";

test("late creation acknowledgement cannot replace a newer help surface's conversation", async () => {
  const sharedStorage = new Map();
  const a = harness({ sharedStorage, kind: "OTHER" });
  contact(a);
  a.send();
  const late = a.requests[0];
  a.render({ open: false });
  const b = harness({ sharedStorage, newAccess: NEW_ACCESS, kind: "OTHER" });
  b.click("Edit message");
  contact(b);
  b.send();
  assert.equal(b.receipt().access.uid, NEW_ACCESS.uid);
  late.resolve({ uid: ACCESS.uid });
  await flush();
  a.render();
  assert.equal(b.receipt().access.uid, NEW_ACCESS.uid);
  assert.ok(b.receipt().pendingParticipantStart);
  a.unmount();
  b.unmount();
});

test("late message acknowledgement cannot replace an adopted conversation or its pending creation", async () => {
  const sharedStorage = new Map([
    [SUPPORT_STORAGE_KEY, JSON.stringify({ owner: OWNER, access: ACCESS })],
  ]);
  const a = harness({ sharedStorage, kind: "OTHER" });
  await active(a);
  a.field("Message", "Old message");
  a.send();
  const late = a.requests.at(-1);
  a.render({ open: false });
  const b = harness({ sharedStorage, newAccess: NEW_ACCESS, kind: "OTHER" });
  await active(b);
  b.click("Forget chat / new request");
  contact(b);
  b.send();
  a.render({ open: true });
  late.resolve({ uid: MESSAGE_UID });
  await flush();
  a.render();
  assert.equal(a.receipt().access.uid, NEW_ACCESS.uid);
  assert.equal(
    a.all("TextArea")[0].props.label,
    "Message",
    "the adopted participant request stays displayed"
  );
  assert.ok(a.receipt().pendingParticipantStart);
  a.unmount();
  b.unmount();
});

test("late duplicate acknowledgement preserves a newer pending message on the same conversation", async () => {
  const sharedStorage = new Map([
    [SUPPORT_STORAGE_KEY, JSON.stringify({ owner: OWNER, access: ACCESS })],
  ]);
  const a = harness({ sharedStorage, kind: "OTHER" });
  await active(a);
  a.field("Message", "First message");
  a.send();
  const late = a.requests.at(-1);
  a.render({ open: false });
  const b = harness({ sharedStorage, kind: "OTHER" });
  await active(b);
  b.send();
  b.requests.at(-1).resolve({ uid: MESSAGE_UID });
  await flush();
  b.render();
  await active(b);
  b.context.crypto.randomUUID = () => NEXT_MESSAGE_UID;
  b.field("Message", "Second message");
  b.send();
  late.resolve({ uid: MESSAGE_UID });
  await flush();
  a.render();
  assert.equal(b.receipt().pendingMessage.uid, NEXT_MESSAGE_UID);
  assert.equal(b.receipt().pendingMessage.body, "Second message");
  a.unmount();
  b.unmount();
});

test("a late failure does not attach the old request's error to an adopted conversation", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h);
  h.field("Message", "Old message");
  h.send();
  const late = h.requests.at(-1);
  h.render({ open: false });
  h.storage.set(SUPPORT_STORAGE_KEY, JSON.stringify({ owner: OWNER, access: NEW_ACCESS }));
  h.render({ open: true });
  h.requests.at(-1).resolve(history([], { uid: NEW_ACCESS.uid }));
  await flush();
  h.render();
  late.reject(new Error("Old conversation failed"));
  await flush();
  h.render();
  assert.doesNotMatch(h.text(), /Old conversation failed/);
  assert.equal(h.receipt().access.uid, NEW_ACCESS.uid);
  h.unmount();
});

test("resolved conversation retains an unconfirmed message and can acknowledge a committed retry", async () => {
  const pendingMessage = { uid: MESSAGE_UID, body: "My login is still broken" };
  const h = harness({ stored: { access: ACCESS, pendingMessage } });
  h.requests[0].resolve(history([], { status: "resolved" }));
  await flush();
  h.render();
  assert.match(h.text(), /Issue resolved/);
  assert.equal(h.all("TextArea")[0].props.value, pendingMessage.body);
  assert.match(h.text(), /Awaiting confirmation/);
  h.send();
  assert.equal(h.requests.at(-1).body.uid, MESSAGE_UID);
  h.requests.at(-1).resolve({ uid: MESSAGE_UID });
  await flush();
  h.render();
  assert.equal(h.receipt().pendingMessage, undefined);
  assert.equal(h.all("form").length, 0);
  h.unmount();
});

test("resolved conversation keeps an uncommitted retry and its rejection visible", async () => {
  const pendingMessage = { uid: MESSAGE_UID, body: "My latest issue" };
  const h = harness({ stored: { access: ACCESS, pendingMessage } });
  h.requests[0].resolve(history([], { status: "resolved" }));
  await flush();
  h.render();
  h.send();
  h.requests.at(-1).reject(new Error("Issue resolved. Ask staff to reopen it."));
  await flush();
  h.render();
  assert.equal(h.receipt().pendingMessage.body, pendingMessage.body);
  assert.match(h.text(), /Ask staff to reopen/);
  assert.equal(h.all("TextArea")[0].props.value, pendingMessage.body);
  h.unmount();
});

test("logout clears mounted history and rejects late replies even when storage is unavailable", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h, [message()]);
  h.timer();
  const oldRead = h.requests.at(-1);
  h.authChange(null);
  assert.doesNotMatch(h.text(), /I can help/);
  oldRead.resolve(history([message(MESSAGE_UID, "Private old reply")]));
  await flush();
  h.render();
  assert.doesNotMatch(h.text(), /Private old reply/);
  assert.equal(h.storage.has(SUPPORT_STORAGE_KEY), false);
  h.unmount();
});

test("account switch during creation never resurrects the old conversation", async () => {
  const h = harness({ kind: "OTHER" });
  contact(h);
  h.send();
  const oldCreate = h.requests.at(-1);
  h.authChange("other-participant-token");
  oldCreate.resolve({ uid: ACCESS.uid });
  await flush();
  h.render();
  assert.equal(h.storage.has(SUPPORT_STORAGE_KEY), false);
  assert.equal(h.all("form").length, 1);
  assert.doesNotMatch(h.text(), new RegExp(ACCESS.uid));
  h.unmount();
});

test("a receipt for another account cannot be recovered even when storage cannot be cleared", () => {
  const stale = new Map([
    [
      SUPPORT_STORAGE_KEY,
      JSON.stringify({
        owner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        access: ACCESS,
      }),
    ],
  ]);
  stale.delete = () => {
    throw new Error("storage blocked");
  };
  const h = harness({ kind: "OTHER", sharedStorage: stale, storageFails: true });
  assert.equal(h.requests.length, 0, "never fetch another account's capability");
  assert.equal(h.all("form").length, 1);
  assert.doesNotMatch(h.text(), new RegExp(ACCESS.uid));
  h.unmount();
});

test("a sign-in request carries the app's own lines once, also after a retry", async () => {
  const lines = "AMS Access sign-in help\nApp version: 6.2.1\nLast sign-in result: TIMEOUT";
  let asked = 0;
  const h = harness({ attached: () => (asked++, lines) });
  contact(h);
  h.send();
  const sent = h.requests[0].body.body;
  assert.equal(sent, `The password is rejected.\n\n${lines}`);
  h.requests[0].reject(new Error("offline"));
  await flush();
  h.render();
  h.send();
  assert.equal(h.requests[1].body.body, sent, "the retry is the same request");
  assert.equal(asked, 1);
  h.unmount();
});
test("the lines never push a long message over the limit, and are there once", () => {
  const { withAttached, MAX_MESSAGE } = loginHelp;
  const long = withAttached("x".repeat(5000), "Head\ntail");
  assert.equal(long.length, MAX_MESSAGE);
  assert.ok(long.endsWith("\n\nHead\ntail"));
  const lines = helpLines({ status: 401 });
  const once = withAttached(" hi ", lines);
  assert.equal(once, `hi\n\n${lines}`);
  assert.equal(withAttached(once, lines), once);
});
test("a message that leaves no room for the lines is refused, never cut", () => {
  const { messageLimit, withAttached, MAX_MESSAGE } = loginHelp;
  const longest = Object.keys(loginHelp.LOGIN_HELP_TOPICS).flatMap((topic) =>
    ["TIMEOUT", "UNREACHABLE", "BAD_RESPONSE", null].map((diagnostic) =>
      helpLines({ topic, diagnostic, status: 500, version: `1234.1234.1234-${"x".repeat(40)}` })
    )
  );
  const limit = messageLimit("");
  for (const lines of longest) {
    const words = `${"x".repeat(limit - 10)}IMPORTANT!`;
    const sent = withAttached(words, lines);
    assert.equal(sent, `${words}\n\n${lines}`);
    assert.ok(sent.length <= MAX_MESSAGE);
    // The lines of the try before, which the field shows, take nothing from the student.
    assert.ok(sent.length <= messageLimit(sent));
  }
  for (const [attached, max] of [
    [() => "lines", limit],
    [undefined, MAX_MESSAGE],
  ]) {
    const h = harness({ attached });
    const field = () => h.all("TextArea")[0].props;
    assert.equal(field().maxLength, max);
    const said = () => {
      const el = { setCustomValidity: (text) => (el.text = text) };
      field().ref(el);
      return el.text;
    };
    h.field("Your issue", "x".repeat(max));
    assert.equal(said(), "");
    h.field("Your issue", "x".repeat(max + 1));
    assert.match(said(), new RegExp(`${max} characters`));
    h.unmount();
  }
});
test("the form says what is sent along with a request at sign-in", () => {
  const h = harness({ attached: () => "lines" });
  for (const fact of ["app version", "your system", "time on this computer", "last sign-in result"])
    assert.ok(h.text().includes(fact), fact);
  h.unmount();
});
const helpLines = ({ status = null, diagnostic = null, topic = "other", version = "6.2.1" }) =>
  loginHelp.buildLoginHelpSummary({
    ...{ version, diagnostic, topic, status },
    platform: "Win32",
    hasError: status !== null,
    openedAt: new Date(status === null ? NaN : 1_798_000_000_000 + status),
  });
test("an edited request carries the newest result, and every word of the student", () => {
  const { withAttached } = loginHelp;
  const older = [
    helpLines({ status: 0, diagnostic: "api.test · TIMEOUT", topic: "connection" }),
    helpLines({ status: 0, diagnostic: "api.test · UNREACHABLE", topic: "connection" }),
    helpLines({ status: 0, diagnostic: "api.test · BAD_RESPONSE", topic: "connection" }),
    helpLines({ status: 401, topic: "rejected" }),
    helpLines({ status: 500, version: "dev" }),
    helpLines({ status: 418 })
      .replace("Sign-in failed with status 418.", "")
      .concat("Sign-in did not complete. See the sign-in screen for the message."),
    helpLines({}),
  ];
  const newest = helpLines({ status: 503 });
  for (const lines of older) {
    const sent = withAttached("Nothing happens.", lines);
    assert.equal(withAttached(sent, newest), `Nothing happens.\n\n${newest}`);
    // The text field shows the lines, so the student may write after or in front of them.
    assert.equal(
      withAttached(`Asha here. ${sent} Now it says busy.\nPlease call.`, newest),
      `Asha here. Nothing happens.\n\nNow it says busy.\nPlease call.\n\n${newest}`
    );
  }
  // Lines that the student changed are their own words now.
  const changed = withAttached("Hi", older[2]).replace("Windows", "Windows 11, seat 14");
  assert.equal(withAttached(changed, newest), `${changed}\n\n${newest}`);
});
test("the topic follows the last failure", () => {
  assert.equal(loginHelp.loginHelpTopic(0), "connection");
  assert.equal(loginHelp.loginHelpTopic(401), "rejected");
  // A busy server says nothing about the details they typed.
  for (const status of [null, 404, 426, 429, 500, 503])
    assert.equal(loginHelp.loginHelpTopic(status), "other");
  assert.equal(loginHelp.loginHelpError(null, true, 503), "Sign-in failed with status 503.");
  assert.match(loginHelp.loginHelpError("host · TIMEOUT", true, 0), /TIMEOUT/);
  assert.match(loginHelp.loginHelpError(null, true, "503 secret"), /did not complete/);
});

/** What the open message field answers when the browser checks the form. */
function complaint(h) {
  let says;
  h.all("TextArea")[0].props.ref({ setCustomValidity: (text) => (says = text) });
  return says;
}

test("a message in an open conversation has the limit of the first one", async () => {
  const h = harness({ stored: { access: ACCESS } });
  await active(h, [message()]);
  h.field("Message", "x".repeat(4001));
  assert.equal(complaint(h), "Please shorten this to 4000 characters.");
  h.field("Message", "x".repeat(4000));
  assert.equal(complaint(h), "");
  h.unmount();
});

test("a conversation saved with a message that is too long can still be read", async () => {
  const pendingMessage = { uid: MESSAGE_UID, body: "x".repeat(4001) };
  const h = harness({ stored: { access: ACCESS, pendingMessage } });
  await active(h, [message()]);
  assert.match(h.text(), /I can help/);
  assert.equal(h.all("TextArea")[0].props.value.length, 4001);
  h.unmount();
});

const refusal = (status, text = "Enter a valid phone number") =>
  Object.assign(new Error(text), { status });
const shut = (h) => [...h.all("TextInput"), ...h.all("TextArea")].filter((n) => n.props.isDisabled);
const labels = (h) => h.all("Button").map((n) => n.props.label);

test("details the server refuses can be corrected at once, and go out as a new request", async () => {
  const h = harness();
  contact(h);
  h.send();
  h.context.crypto.randomUUID = () => NEXT_MESSAGE_UID;
  h.requests[0].reject(refusal(422));
  await flush();
  h.render();
  assert.match(h.text(), /Enter a valid phone number/);
  assert.doesNotMatch(h.text(), /awaiting confirmation/);
  assert.equal(shut(h).length, 0);
  assert.ok(labels(h).includes("Send request"));
  assert.equal(h.storage.has(GUEST_STORAGE_KEY), false);
  assert.equal(h.all("TextArea")[0].props.value.trim(), "The password is rejected.");
  h.field("Phone number", "9999999999");
  h.send();
  assert.equal(h.requests[1].body.uid, NEXT_MESSAGE_UID);
  assert.equal(h.requests[1].body.phone, "9999999999");
  h.unmount();
});

test("without a clear refusal the same request is kept and sent again", async () => {
  for (const error of [new Error("Connection interrupted"), refusal(409), refusal(503)]) {
    const h = harness();
    contact(h);
    h.send();
    h.context.crypto.randomUUID = () => NEXT_MESSAGE_UID;
    h.requests[0].reject(error);
    await flush();
    h.render();
    assert.equal(shut(h).length, 4);
    h.send();
    assert.equal(h.requests[1].body.uid, MESSAGE_UID);
    h.unmount();
  }
});

test("a refused first message and a refused later one both open their field again", async () => {
  const first = harness({ kind: "OTHER" });
  contact(first);
  first.send();
  first.requests[0].reject(refusal(422));
  await flush();
  first.render();
  assert.equal(shut(first).length, 0);
  assert.equal(first.storage.has(SUPPORT_STORAGE_KEY), false);
  assert.equal(first.all("TextArea")[0].props.value, "The password is rejected.");
  first.unmount();

  const pendingMessage = { uid: MESSAGE_UID, body: "x".repeat(4001) };
  const later = harness({ stored: { access: ACCESS, pendingMessage } });
  await active(later, [message()]);
  later.send();
  later.requests.at(-1).reject(refusal(422));
  await flush();
  later.render();
  assert.equal(shut(later).length, 0);
  assert.equal(later.receipt().pendingMessage, undefined);
  assert.equal(later.receipt().access.uid, ACCESS.uid);
  assert.equal(later.all("TextArea")[0].props.value.length, 4001);
  assert.match(later.text(), /I can help/);
  later.unmount();
});

test("a first message of spaces only is an empty field, not a request", () => {
  for (const kind of ["OTHER", "LOGIN"]) {
    const h = harness({ kind });
    contact(h);
    h.field(kind === "OTHER" ? "Message" : "Your issue", "  \n ");
    // What the field holds when the browser checks it.
    let checked;
    h.all("form")[0].props.onSubmit({
      preventDefault() {},
      currentTarget: {
        reportValidity: () => {
          checked = h.all("TextArea")[0].props.value;
          return checked !== "";
        },
      },
    });
    assert.equal(checked, "");
    assert.equal(h.requests.length, 0);
    h.unmount();
  }
});
