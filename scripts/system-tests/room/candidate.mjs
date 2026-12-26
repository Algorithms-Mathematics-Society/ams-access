/**
 * What a candidate does on the screens of the app, in the words of the screens: the same
 * way as in tests/linux-e2e/e2e/candidate.py, but from outside. The app is the one that
 * ships, and nothing can be run in its pages, so the screen is read as a screen reader
 * does, and the pointer and the keys are those of the system.
 *
 * A `screen` comes from `screenOf`, and what it shows is
 * { address, elements: [{ id, role, name, x, y, width, height, enabled }] }.
 */
import { expect, sleep, until } from "../lib/process.mjs";

const EMAIL = "candidate@example.test";
const CODE = "12345678"; // SIGN_IN_CODE of tests/linux-e2e/e2e/lab.py

/** Buttons that lead on in setup, in the order to prefer them. */
const ONWARD = [
  "Begin setup",
  "Continue",
  "Continue with organizer approval",
  "Continue, staff see a note about it",
  "Continue and ask for an invigilator review",
  "Continue with warning",
  // Whatever is open on a hosted machine stays open: after two looks one may go on.
  "Check apps again",
];
/** The screen of a running app. `system` is windows/side-buttons.mjs or that of macos. */
export const screenOf = (system, app) => ({
  look: () => system.look(app),
  type: system.type,
  /** Scrolls to an element, looks where it is then, and clicks its middle. */
  async press({ id, role, name }) {
    const { elements } = await system.look(app, id ? { id } : { name });
    const same = (one) => (id ? one.id === id : one.role === role && one.name === name);
    const now = elements.find((one) => same(one) && one.width > 0);
    expect(now, `"${name || id}" is no longer there`);
    const middle = { x: now.x + now.width / 2, y: now.y + now.height / 2 };
    return system.pointer("click", { x: Math.round(middle.x), y: Math.round(middle.y) });
  },
});

export const IN_ROOM = /\/session\/contest/;
export const WAITING = "Ready for the start.";

export const button = ({ elements }, name) =>
  elements.find((one) => one.role === "button" && one.name === name && one.enabled);
export const headings = ({ elements }) =>
  elements.filter(({ role, name }) => role === "heading" && name).map(({ name }) => name);
export const shows = ({ elements }, text) => elements.some(({ name }) => name?.includes(text));

/** For an error message: where the app is and what is there to press. */
export const describe = (seen) =>
  JSON.stringify({
    address: seen?.address,
    headings: seen && headings(seen),
    buttons: seen?.elements.filter(({ role }) => role === "button").map(({ name }) => name),
  });

async function waitFor(screen, what, find, timeoutMs = 45_000) {
  let seen;
  try {
    return await until(
      what,
      async () => {
        seen = await screen.look();
        return find(seen);
      },
      { timeoutMs, everyMs: 500 }
    );
  } catch (error) {
    throw new Error(`${error.message}. On the screen: ${describe(seen)}`);
  }
}

async function pressButton(screen, name, timeoutMs) {
  await screen.press(await waitFor(screen, `the button "${name}"`, (s) => button(s, name), timeoutMs));
}

async function fill(screen, id, text) {
  await screen.press(await waitFor(screen, `the field ${id}`, (s) => s.elements.find((one) => one.id === id)));
  await sleep(300);
  await screen.type(text);
}

/** From the launch screen to Home. After a crash the app still knows who it was. */
export async function signIn(screen) {
  const known = await waitFor(
    screen,
    "the sign-in",
    (s) =>
      (shows(s, "Continue as ") && button(s, "Continue")) ||
      s.elements.some(({ id }) => id === "login-email")
  );
  if (known !== true) {
    // The first click on a window that is not in front may only bring it there.
    for (let time = 0; time < 5; time += 1) {
      const still = button(await screen.look(), "Continue");
      if (!still) break;
      await screen.press(still).catch(({ message }) => console.log(message));
      await sleep(3_000);
    }
    return atHome(screen);
  }
  await fill(screen, "login-email", EMAIL);
  await pressButton(screen, "Send code");
  await fill(screen, "login-code", CODE);
  await pressButton(screen, "Sign in");
  return atHome(screen);
}

const atHome = (screen) =>
  waitFor(screen, "Home with the round", (s) => /\/home/.test(s.address) && shows(s, "Lab Round"));

/**
 * From Home through setup into the exam, or to the heading `stopAt`. Returns the headings
 * and buttons on the way.
 */
export async function goThroughSetup(screen, { stopAt, timeoutMs = 240_000 } = {}) {
  const entry = await waitFor(
    screen,
    "the way into the round",
    (s) => button(s, "Enter Contest") ?? button(s, "Begin Verification")
  );
  await screen.press(entry);
  await waitFor(screen, "device setup", (s) => /\/session\/onboarding/.test(s.address));
  const way = [];
  const deadline = Date.now() + timeoutMs;
  let seen;
  while (Date.now() < deadline) {
    seen = await screen.look();
    for (const heading of headings(seen)) if (!way.includes(heading)) way.push(heading);
    if (IN_ROOM.test(seen.address)) {
      expect(!stopAt, `the exam opened before "${stopAt}": ${way.join(", ")}`);
      return way;
    }
    if (stopAt && way.includes(stopAt)) return way;
    const next = ONWARD.map((name) => button(seen, name)).find(Boolean);
    if (next) {
      way.push(`[${next.name}]`);
      await screen.press(next).catch((error) => way.push(`(${error.message})`));
    }
    await sleep(700);
  }
  throw new Error(`setup did not end: ${way.join(", ")}. On the screen: ${describe(seen)}`);
}

/** The exam room with its first problem. */
export const paperIsOpen = (screen) =>
  waitFor(
    screen,
    "the first problem",
    (s) => IN_ROOM.test(s.address) && shows(s, "Statement of problem A") && { address: s.address },
    90_000
  );
