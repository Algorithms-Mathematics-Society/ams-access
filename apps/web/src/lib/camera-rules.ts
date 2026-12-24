import { withCameraTimeout } from "./camera-readiness.ts";
import type { ObjectSample } from "./object-watch.ts";
import { ANOMALY_STREAK, PRESENCE_SAMPLE_MS, type PresenceSample } from "./presence-monitor.ts";
import type { StaffEvents } from "./staff-events.ts";

/**
 * What the looks at the camera mean, over time. One look is not evidence: the
 * models miss people who bend over their paper, and take other things for a
 * phone. Scratch paper is allowed and looking down is never a sign of anything.
 */

/** A person without a visible face is told after this long, as information. */
const FACE_HIDDEN_MS = 5 * 60_000;
/** Looks further apart than this do not confirm each other. */
const CONFIRM_MS = 30_000;
/** After a first suspicion the next look comes this soon, not after five seconds. */
export const LOOK_AGAIN_MS = 1_000;
/** But only where a look is this fast. A slow computer keeps its rhythm. */
export const QUICK_LOOK_MS = 400;

/** The object detector's word on the same moment, or null when it has none. In
 * time for the next look, so that a detector that hangs hides nobody's absence. */
export const personWithin = (
  look: Promise<boolean | null>,
  ms = PRESENCE_SAMPLE_MS - 1_000
): Promise<boolean | null> => withCameraTimeout(look, ms, "").catch(() => null);

/** No face is nobody only when no person is seen either. Without an answer
 * about persons it is nobody, as it was before there was that answer. */
export const faceHidden = (sample: PresenceSample, person: boolean | null): boolean =>
  sample.status === "face_missing" && person === true;

type Look = { at: number; score: number; thumbnail: string | null };

export function createCameraRules(deps: {
  staff: StaffEvents;
  now: () => number;
  contestId: string;
}) {
  const { staff, now, contestId } = deps;
  let looks: Look[] = [];
  /** The score of the clearest picture so far; a better one goes with the end. */
  let bestScore = 0;
  // Bad samples in a row, of any kind and of the kind seen last. A candidate
  // who steps away for two minutes is one incident, not twenty-four.
  let anomalyStreak = 0;
  let anomalyKind = "";
  let kindStreak = 0;
  let anomalySince = 0;
  let hiddenSince: number | null = null;
  let faceLookAt = 0;

  return {
    /** One look for a phone. `flagged`: staff hear of it. `again`: one more
     * look can decide it. The picture is taken only when it is needed. */
    phone(
      found: ObjectSample | null,
      picture: () => string | null
    ): { flagged: boolean; again: boolean } {
      const at = now();
      const kind = "object_suspected";
      const open = staff.isOpen(kind);
      const score = found ? Number(found.score.toFixed(3)) : 0;
      if (open && !found) {
        staff.clear(kind);
        return { flagged: false, again: false };
      }
      const wanted = found && (!open || score > bestScore + 0.1);
      const look = { at, score, thumbnail: wanted ? picture() : null };
      looks = [...looks.filter((one) => at - one.at < CONFIRM_MS), look].slice(-3);
      const hits = looks.filter((one) => one.score > 0);
      if (!found || (!open && hits.length < 2))
        return { flagged: false, again: looks.slice(-2).some((one) => one.score > 0) };
      const best = open ? look : hits.reduce((a, b) => (b.score > a.score ? b : a));
      if (wanted) bestScore = best.score;
      const evidence = { score: best.score, thumbnail: best.thumbnail };
      staff.seen(
        {
          kind,
          // Advisory, with a picture, for a human to look at. At webcam
          // resolution a dark rectangle is a phone, a wallet or a calculator
          // case, so this decides nothing.
          severity: "warning",
          sentence: "Something that looks like a phone was in the camera picture.",
          ended: "Nothing that looks like a phone was in the camera picture any more.",
          evidence: { label: found.label, contest_id: contestId, ...(open ? {} : evidence) },
          since: open ? undefined : hits[0].at,
          everyMs: PRESENCE_SAMPLE_MS,
        },
        open && wanted ? evidence : undefined
      );
      return { flagged: true, again: false };
    },

    /** One look for faces, with what the object detector says about persons. */
    face(sample: PresenceSample, person: boolean | null, picture: () => string | null): void {
      const at = now();
      const hidden = faceHidden(sample, person);
      // Nobody looked for a while, because the camera was off for example. That
      // time says nothing about the person, so counting starts again.
      if (at - faceLookAt > CONFIRM_MS) {
        anomalyStreak = kindStreak = 0;
        anomalyKind = "";
        hiddenSince = null;
      }
      faceLookAt = at;
      for (const kind of ["face_missing", "multiple_faces"])
        if (hidden || kind !== sample.status) staff.clear(kind);
      if (sample.status !== "face_missing") {
        hiddenSince = null;
        staff.clear("face_not_visible");
      }
      if (hidden) {
        hiddenSince ??= at;
        if (at - hiddenSince >= FACE_HIDDEN_MS)
          staff.seen({
            kind: "face_not_visible",
            severity: "info",
            sentence:
              `A person was there, but the face could not be seen for ${FACE_HIDDEN_MS / 60_000} minutes. ` +
              "Writing on paper and looking down are honest reasons, and both are allowed.",
            ended: "The time in which a person was there without a visible face is over.",
            evidence: { contest_id: contestId },
            since: hiddenSince,
            everyMs: PRESENCE_SAMPLE_MS,
          });
      }
      if (hidden || sample.status === "presence_ok") {
        anomalyStreak = kindStreak = 0;
        anomalyKind = "";
        return;
      }
      // Recorded only once it persists. At a five-second cadence a glance at
      // the keyboard or a blink caught mid-frame makes one bad sample, which
      // is noise; ANOMALY_STREAK of them in a row is fifteen seconds, which is
      // not.
      if (anomalyStreak === 0) anomalySince = at;
      anomalyStreak += 1;
      kindStreak = sample.status === anomalyKind ? kindStreak + 1 : 1;
      anomalyKind = sample.status;
      const open = staff.isOpen(sample.status);
      const other = staff.isOpen("face_missing") || staff.isOpen("multiple_faces");
      if (!open && (other ? kindStreak : anomalyStreak) < ANOMALY_STREAK) return;
      const missing = sample.status === "face_missing";
      if (missing) {
        hiddenSince = null;
        staff.clear("face_not_visible");
      }
      staff.seen({
        kind: sample.status,
        severity: "warning",
        sentence: missing
          ? "No face was seen in the camera picture."
          : "More than one face was seen in the camera picture.",
        ended: missing
          ? "Somebody was seen in the camera picture again."
          : "Only one face or none was seen in the camera picture again.",
        evidence: open
          ? undefined
          : {
              faces: sample.faces,
              samples: anomalyStreak,
              contest_id: contestId,
              // A readable frame, not the 96px indicator thumbnail: this is
              // the one an invigilator opens.
              thumbnail: picture() ?? sample.thumbnail,
              framing: sample.framing,
            },
        since: other ? undefined : anomalySince,
        everyMs: PRESENCE_SAMPLE_MS,
      });
    },
  };
}
