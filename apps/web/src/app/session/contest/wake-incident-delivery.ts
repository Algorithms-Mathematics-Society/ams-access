// One session owns the queue, request deadline and retry timer. Delivery is
// best effort: the incident endpoint does not deduplicate a lost response.
const RETENTION_MS = 120_000;
// Leave room for another attempt before the occurrence expires.
const MAX_RETRY_AFTER_MS = RETENTION_MS / 2;
const REQUEST_MS = 10_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_PENDING = 8;
const MAX_ATTEMPTS = 4;
// Four attempts cover slow Wi-Fi rejoin without increasing the request budget.
const RETRY_DELAYS_MS = [15_000, 20_000, 30_000];

type Pending = { body: unknown; expires: number; attempts: number; ready: number };
type Send = (body: unknown, signal: AbortSignal) => Promise<Response>;

function retryAfter(response: Response): number {
  const value = response.headers.get("Retry-After");
  if (!value) return 0;
  const seconds = /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  const delay = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isNaN(delay) ? 0 : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delay));
}

export function createWakeIncidentDelivery(send: Send) {
  const queue: Pending[] = [];
  let stopped = false;
  let active: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let deadline: ReturnType<typeof setTimeout> | null = null;
  let nextStart = 0;

  function stop() {
    stopped = true;
    queue.length = 0;
    if (timer !== null) clearTimeout(timer);
    if (deadline !== null) clearTimeout(deadline);
    timer = deadline = null;
    active?.abort();
  }

  function pump() {
    if (stopped || active || timer !== null) return;
    while (queue.length && queue[0].expires <= Date.now()) {
      queue.shift();
      console.warn("Wake incident delivery expired");
    }
    const item = queue[0];
    if (!item) return;
    const start = Math.max(item.ready, nextStart);
    if (start > Date.now()) {
      timer = setTimeout(
        () => {
          timer = null;
          pump();
        },
        Math.min(start, item.expires) - Date.now()
      );
      return;
    }
    const controller = new AbortController();
    active = controller;
    item.attempts++;
    nextStart = Date.now() + MIN_INTERVAL_MS;
    // Race the owned abort as well as passing its signal to fetch, so a late
    // or non-settling transport cannot retain the queue after its deadline.
    let onAbort: () => void;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    deadline = setTimeout(
      () => controller.abort(),
      Math.min(REQUEST_MS, item.expires - Date.now())
    );
    void (async () => {
      let response: Response | null = null;
      try {
        response = await Promise.race([
          Promise.resolve().then(() =>
            controller.signal.aborted ? null : send(item.body, controller.signal)
          ),
          aborted,
        ]);
      } catch {
        // Transport failures are transient; HTTP outcomes are classified below.
      } finally {
        controller.signal.removeEventListener("abort", onAbort!);
        if (deadline !== null) clearTimeout(deadline);
        deadline = null;
        active = null;
      }
      if (stopped) return;
      if (response?.status === 401 || response?.status === 403) {
        console.warn("Wake incident delivery stopped after authorization rejection");
        stop();
        return;
      }
      const transient =
        !response ||
        response.status === 408 ||
        response.status === 429 ||
        (response.status >= 500 && response.status < 600);
      // Server throttling applies to this session, including later occurrences
      // after the current item exhausts its attempts or retention window.
      if (response && transient) {
        nextStart = Math.max(nextStart, Date.now() + retryAfter(response));
      }
      if (response?.ok || !transient || item.attempts >= MAX_ATTEMPTS) {
        queue.shift();
        if (!response?.ok) console.warn("Wake incident delivery failed");
      } else {
        const jitter = Math.random() * Math.min(5_000, 2_000 * 2 ** (item.attempts - 1));
        item.ready = Date.now() + RETRY_DELAYS_MS[item.attempts - 1] + jitter;
      }
      pump();
    })();
  }

  return {
    enqueue(body: unknown) {
      if (stopped) return;
      if (queue.length >= MAX_PENDING) {
        console.warn("Wake incident delivery queue is full");
        return;
      }
      queue.push({ body, attempts: 0, expires: Date.now() + RETENTION_MS, ready: Date.now() });
      pump();
    },
    stop,
  };
}
