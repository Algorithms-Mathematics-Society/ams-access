/**
 * The durable part of proctoring-event delivery, with no dependencies.
 *
 * Exam-centre networks drop. If a violation is reported with a bare `fetch`
 * and that call fails, the record is gone, and the events most likely to
 * coincide with a network problem are exactly the ones worth keeping
 * (someone pulling a cable, disabling an adapter, tethering to a phone).
 *
 * Events are therefore persisted first and removed only once the server has
 * acknowledged them. Delivery is at-least-once: the server may see a
 * duplicate when a response is lost in flight, which is the right way round.
 * A duplicated violation is noise in a review; a dropped one is a hole in the
 * record that nobody knows about.
 *
 * Storage and transport are injected so this can be exercised without a
 * browser or a network, the failure modes that matter here (offline, quota
 * exhausted, corrupt storage, concurrent flush) are all awkward to reach
 * through the real ones.
 */

/** One stored queue per session. A single global key sent whatever was left
 * over (a practice run's events, or the previous candidate's on a lab Mac)
 * into the next session to flush. The `ams_` prefix is what sign-out clears. */
export function storageKey(sessionUid: string): string {
  return `ams_proctor_pending_events:${sessionUid}`;
}

/** The old global key. Its events cannot be attributed to a session, so they
 * are discarded rather than sent anywhere. */
export const LEGACY_STORAGE_KEY = "ams.proctor.pending-events";

/** Above this the oldest are dropped: a stuck detector could otherwise fill
 * storage and take the exam UI down, losing the whole record rather than
 * part of it. */
export const MAX_PENDING = 1000;

/** Sent once per session when the device takes no more events. */
export const STORAGE_FULL_KIND = "device_storage_full";
/** Marks that it was, for a page that reloads. `storageKey` starts alike. */
export const storageFullKey = (sessionUid: string) => `ams_proctor_storage_full:${sessionUid}`;

/** Per flush. Matches the server's own cap on a batch. */
export const MAX_BATCH = 200;

export type QueuedEvent = {
  kind: string;
  severity?: "info" | "warning" | "critical";
  detail?: string;
  evidence?: Record<string, unknown>;
  occurred_at?: string;
};

export type StoredEvent = QueuedEvent & { occurred_at: string };

/** Only the methods used, so a Map-backed fake is a complete stand-in. */
export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
};

/** Rejects with `{ permanent: true }` when retrying can never succeed. */
export type SendBatch = (events: StoredEvent[]) => Promise<unknown>;

export function isPermanentFailure(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  if (typeof status !== "number") return false;
  // 429 is a request to slow down, not a refusal, retry it. 401 is about
  // the token, not the batch: the events still belong to this session and go
  // out once the candidate is signed in again.
  return status >= 400 && status < 500 && status !== 429 && status !== 401;
}

export class ViolationQueue {
  private flushing = false;
  private readonly store: KeyValueStore;
  private readonly send: SendBatch;
  private readonly key: string;
  private readonly now: () => Date;
  private readonly fullKey: string;
  private readonly inWindow: () => KeyValueStore | null;
  /** The newest events when the disk is full: they follow those on the disk. */
  private rest: StoredEvent[] | null = null;
  /** Events at the head of the disk's list that are gone, when even a shorter
   * list could not be written over it. */
  private gone = 0;
  private fullReported = false;
  /** Events dropped from the head while a batch is being sent. */
  private trimmed = 0;

  // Fields are declared and assigned rather than using parameter properties:
  // those emit code rather than only types, so Node's strip-only TypeScript
  // mode, which is what runs these tests, refuses them.
  constructor(
    store: KeyValueStore,
    send: SendBatch,
    sessionUid: string,
    now: () => Date = () => new Date(),
    /** This window's own storage, for what the disk does not take. */
    inWindow: () => KeyValueStore | null = () => null
  ) {
    this.store = store;
    this.send = send;
    this.key = storageKey(sessionUid);
    this.fullKey = storageFullKey(sessionUid);
    this.now = now;
    this.inWindow = inWindow;
  }

  /** Every event still to be sent, oldest first. */
  read(): StoredEvent[] {
    return [...this.onDisk(), ...this.offDisk()];
  }

  private onDisk(): StoredEvent[] {
    return this.list(this.store).slice(this.gone);
  }

  private offDisk(): StoredEvent[] {
    // After a reload: what this window still holds.
    this.rest ??= this.list(this.window());
    return this.rest;
  }

  private window(): KeyValueStore | null {
    try {
      return this.inWindow();
    } catch {
      return null;
    }
  }

  private list(store: KeyValueStore | null): StoredEvent[] {
    try {
      const raw = store?.getItem(this.key);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as StoredEvent[]) : [];
    } catch {
      // Corrupt storage must not wedge the queue permanently.
      return [];
    }
  }

  /**
   * Replaces the queue with `events`: the present list without its first
   * `removed`, plus any new ones. True when the disk took them all.
   *
   * Never throws: taking down the detector that fired is worse than keeping
   * its event in this window only.
   */
  private write(events: StoredEvent[], removed: number): boolean {
    const wasOnDisk = this.onDisk().length;
    try {
      this.store.setItem(this.key, JSON.stringify(events));
      this.gone = 0;
      this.keepOffDisk([]);
      return true;
    } catch {
      // Quota exceeded, or private browsing.
    }
    // The disk keeps the events it has, less those removed. An event sent and
    // left there would be sent again.
    const stays = Math.max(0, wasOnDisk - removed);
    if (stays < wasOnDisk) {
      try {
        this.store.setItem(this.key, JSON.stringify(events.slice(0, stays)));
        this.gone = 0;
      } catch {
        this.gone += wasOnDisk - stays;
      }
    }
    this.keepOffDisk(events.slice(stays));
    return false;
  }

  private keepOffDisk(events: StoredEvent[]): void {
    const had = this.offDisk().length > 0;
    this.rest = events;
    if (!had && events.length === 0) return;
    const store = this.window();
    try {
      if (events.length) store?.setItem(this.key, JSON.stringify(events));
      else store?.removeItem?.(this.key);
    } catch {
      // In memory only. An older copy must not come back after a reload.
      try {
        store?.removeItem?.(this.key);
      } catch {
        // Nor can it be read then.
      }
    }
  }

  private stamped(event: QueuedEvent): StoredEvent {
    // Stamped at detection, not delivery. The server keeps this as the
    // client's *claim* and timestamps the row itself, so a wrong local
    // clock cannot rewrite when something happened.
    return { ...event, occurred_at: event.occurred_at ?? this.now().toISOString() };
  }

  private append(event: QueuedEvent): boolean {
    const pending = [...this.read(), this.stamped(event)];
    // Drop oldest first: recent events describe the state the candidate is
    // in now, which is what an invigilator acts on.
    const over = Math.max(0, pending.length - MAX_PENDING);
    this.trimmed += over;
    return this.write(pending.slice(over), over);
  }

  /** Staff should know why events of this session may be missing after a
   * restart. Once: the device usually stays full. */
  private reportFull(): void {
    if (this.fullReported) return;
    this.fullReported = true;
    const store = this.window();
    try {
      if (store?.getItem(this.fullKey)) return;
      store?.setItem(this.fullKey, "1");
    } catch {
      // Said again after a reload, at worst.
    }
    this.append({
      kind: STORAGE_FULL_KIND,
      severity: "info",
      detail:
        "The storage of this device is full or cannot be written. Events are kept in the open app until they are sent, and are lost if it closes first. This is not an action of the candidate.",
    });
  }

  /** Record an event. Safe to call from a detector's hot path. */
  enqueue(event: QueuedEvent): void {
    if (!this.append(event)) this.reportFull();
  }

  pendingCount(): number {
    return this.read().length;
  }

  clear(): void {
    this.write([], this.read().length);
  }

  /**
   * Deliver what is queued. Returns how many the server accepted.
   *
   * Safe to call on a timer: overlapping calls collapse, because two flushes
   * in flight would send the same events twice for no benefit.
   */
  async flush(): Promise<number> {
    if (this.flushing) return 0;

    const pending = this.read();
    if (pending.length === 0) return 0;

    this.flushing = true;
    this.trimmed = 0;
    const batch = pending.slice(0, MAX_BATCH);
    try {
      await this.send(batch);

      this.drop(batch.length);
      return batch.length;
    } catch (error) {
      if (isPermanentFailure(error)) {
        // The server refused this batch and always will, a malformed event,
        // or a session that no longer accepts them. Retrying forever would
        // block every later event behind it, so drop it and keep going.
        this.drop(batch.length);
      }
      // Anything else (offline, 5xx, timeout) stays queued for next time.
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  /** Removes a settled batch. Re-reads the list: a detector may have added
   * events while the request was in flight, and those must survive, also when
   * the limit has already dropped some of the batch. */
  private drop(settled: number): void {
    const count = Math.max(0, settled - this.trimmed);
    if (count > 0) this.write(this.read().slice(count), count);
  }
}
