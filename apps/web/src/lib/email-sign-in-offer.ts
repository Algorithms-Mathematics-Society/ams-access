import type { ClientVersionInfo } from "./client-update.ts";
import { jitteredDelayMs } from "./retry-jitter.ts";

type Timer = ReturnType<typeof setTimeout>;

const MAX_ASKS = 9;

/** How long a slow server may hold back the sign-in form. */
const OFFER_WAIT_MS = 3_000;

/** What is left of that when the question went out `askedMsAgo` before. */
export const offerWaitLeft = (askedMsAgo: number) => Math.max(0, OFFER_WAIT_MS - askedMsAgo);

/**
 * Whether the login ID form may still give way to the email form: nothing was
 * typed or sent (`begun`), and the student is not busy elsewhere on the screen,
 * such as in the help window, where the email field would take the focus away.
 */
export function signInFormIsFree(begun: boolean, focused: Element | null): boolean {
  if (begun) return false;
  return (
    !focused ||
    focused === focused.ownerDocument.body ||
    focused.closest("[data-login-form]") !== null
  );
}

/**
 * Learn whether the server offers email sign-in, on a login screen reached
 * before anything could tell it.
 *
 * `onAnswer(null)` means "not known yet, show the password form". The question
 * is then repeated, slowly and with jitter: a candidate who was only given an
 * email address must not be stuck on the password form because the network
 * came up a moment after the app did.
 *
 * A question that this screen only joined is part over already. When nothing
 * comes of it, the first one of its own follows at once.
 */
export function watchEmailSignIn(
  onAnswer: (offered: boolean | null) => void,
  deps: {
    ask: () => Promise<Pick<ClientVersionInfo, "email_sign_in"> | null>;
    /** Whether `ask` now joins a question that is out already. */
    joins?: () => boolean;
    random?: () => number;
    setTimer?: (fn: () => void, ms: number) => Timer | number;
    clearTimer?: (id: Timer | number) => void;
  }
): () => void {
  const {
    ask,
    joins = () => false,
    random = Math.random,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id as Timer),
  } = deps;
  let stopped = false;
  let timer: Timer | number | undefined;
  let asks = 0;

  async function run(): Promise<void> {
    const joined = joins();
    if (!joined) asks += 1;
    const info = await ask();
    if (stopped) return;
    if (!info && joined) return run();
    onAnswer(info ? info.email_sign_in : null);
    if (info || asks >= MAX_ASKS) return;
    timer = setTimer(
      () => void run(),
      jitteredDelayMs(asks - 1, { baseMs: 5_000, capMs: 60_000, floorMs: 5_000, random })
    );
  }
  void run();

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimer(timer);
  };
}
