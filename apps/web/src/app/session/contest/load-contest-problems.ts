/**
 * Loading the paper, from the participant API.
 *
 * Replaces `fetchSessionQuestions`, which called
 * `GET /sessions/:id/questions`, an endpoint that no longer exists, and ran
 * the result through a validator built for a contract with no field for
 * sample tests and no per-family metadata. Those are the two things a
 * candidate most needs, so the contract was revised rather than reimplemented
 * (see `services/projection.py` in ams-api).
 *
 * The output is the `CandidateQuestion` shape the contest room already reads,
 * so ~3,500 lines of working editor did not have to move. Same reasoning as
 * `toInvitedContest` on the home screen: the data source changed, the
 * interface did not.
 */

import {
  ENTRY_TIMEOUT_MS,
  fetchProblemAsset,
  getContest,
  getProblem,
  request,
  type ContestIndex,
  type ProblemProjection,
  type ProctorSession,
} from "@/lib/proctor-api";
import { jitteredDelayMs } from "@/lib/retry-jitter";
import type { CandidateQuestion } from "./candidate-question-projection";
import { parseCpQuestionInfo } from "./cp-question";

/** One megabyte, for the limits the editor reports in bytes. */
const MB = 1024 * 1024;

/**
 * The one file a single-file editor opens on, and Reset code restores.
 *
 * A pack can carry its starter two ways and ams-api keeps them apart
 * (`services/projection.py`): the legacy `starter`, written only when the
 * pack has one, and `starter_files`, the declared attachments, with
 * `entrypoint` naming the one that compiles. Reading only `starter` left a
 * problem authored the second way opening on the generic template.
 *
 * The file is the attachment the server's own `entrypoint` names. When the
 * pack has one, that is also the file a benchmark baseline is measured from
 * (`api/routes/bench_rounds.py`), so the editor and the baseline agree.
 * Without one they can differ: the server then takes the first attachment,
 * and the editor the rules below. The legacy `starter` comes next: ams-api
 * fills it from the alphabetically first declared C++ file
 * (`services/packages.py`), so with main.cpp and helper.hpp it is the header.
 * Then the only attachment when there is exactly one. Several attachments
 * with no entrypoint among them give no way to tell which is the starter, so
 * none is chosen. A file with no source counts as absent.
 */
function singleFileStarter(
  projection: ProblemProjection
): { filename: string; source: string; sha256: string; size_bytes: number } | null {
  const files = projection.starter_files ?? [];
  const entry = files.find((file) => file.path === projection.entrypoint && file.content);
  if (!entry && projection.starter?.source) return projection.starter;
  const chosen = entry ?? (files.length === 1 ? files[0] : undefined);
  if (!chosen?.content) return null;
  return {
    filename: chosen.path.split("/").pop() || chosen.path,
    source: chosen.content,
    sha256: chosen.sha256,
    size_bytes: chosen.size_bytes,
  };
}

export function toCandidateQuestion(
  projection: ProblemProjection,
  orderIndex: number,
  contestUid: string = "",
  /** Blob URLs for this problem's statement images, keyed by content hash.
   *  Absent entries simply leave a gap, see `loadStatementAssets`. */
  objectUrls: ReadonlyMap<string, string> = new Map()
): CandidateQuestion {
  const starter = singleFileStarter(projection);
  return {
    // The contest-problem *label* is the identifier now. It is what the
    // submission and draft endpoints take, and unlike a uuid it is the thing
    // the candidate sees on screen and says out loud to an invigilator.
    id: projection.label,
    label: projection.label,
    title: projection.title,
    description: projection.statement.markdown,
    starter_code: starter?.source ?? null,
    starter_filename: starter?.filename ?? null,
    multi_file_enabled: projection.multi_file_enabled === true,
    starter_files:
      projection.multi_file_enabled === true
        ? projection.starter_files?.map((file) => ({ path: file.path, content: file.content }))
        : undefined,
    reference_docs:
      projection.multi_file_enabled === true
        ? projection.reference_docs?.map((file) => ({ path: file.path, content: file.content }))
        : undefined,
    entrypoint: projection.multi_file_enabled === true ? projection.entrypoint : undefined,
    compilation_units:
      projection.multi_file_enabled === true ? projection.compilation_units : undefined,
    order_index: orderIndex,
    question_type: "coding",
    points: projection.score,
    // A Polygon problem keeps the cxxprobe block below, because that is what
    // the statement renderer and the image resolver read; `cp` adds what is
    // different about it (languages, per-language limits, subtasks).
    judge_engine: projection.judge === "cp" ? "cp" : "cxxprobe",
    // Checked, not cast: the pane and the language picker read this on every
    // render, and a missing list there is a crash in the middle of a paper.
    cp:
      projection.judge === "cp"
        ? parseCpQuestionInfo(projection.cp, projection.limits.cpu_time_ms)
        : null,
    time_limit_ms: projection.limits.cpu_time_ms || null,
    memory_limit_mb: projection.limits.memory_mb || null,
    samples: projection.samples,
    families: projection.families,
    // Carried so the marking block can say "unknown" rather than "none" for a
    // version uploaded before projections existed.
    backfilled: projection.backfilled ?? false,
    cxxprobe: {
      // No whole-document digest: v2 dropped it. It guarded a connection that
      // is already TLS- and certificate-pinned, and the per-artifact hashes
      // below are the ones that catch the failure this actually has, which is
      // truncation.
      bundle_sha256: "",
      projection_sha256: "",
      problem_name: projection.title,
      language: "cpp",
      standard: "c++23",
      limits: {
        memory_bytes: (projection.limits.memory_mb || 0) * MB,
        cpu_time_ms: projection.limits.cpu_time_ms,
        wall_time_ms: projection.limits.wall_time_ms,
        max_pids: 0,
      },
      statement: {
        // The path the markdown was authored at, inside the pack. It has to
        // be the real one: relative image references are resolved against
        // this directory, so `statement.md` at the problem root would make
        // `![](figure.png)` look for `A/figure.png` while the asset is at
        // `A/statement/figure.png`, and every image would silently miss.
        path: `${projection.label}/statement/problem.md`,
        sha256: projection.statement.sha256,
        size_bytes: projection.statement.size_bytes,
        content: projection.statement.markdown,
      },
      starter: starter
        ? {
            path: `${projection.label}/${starter.filename}`,
            filename: starter.filename,
            language: "cpp",
            sha256: starter.sha256,
            size_bytes: starter.size_bytes,
            content: starter.source,
          }
        : null,
      // `path` is prefixed with the label so it sits in the same namespace as
      // `statement.path` above, which is what the resolver walks.
      assets: (projection.assets ?? [])
        .map((asset) => ({
          id: asset.sha256,
          path: `${projection.label}/${asset.path}`,
          filename: asset.path.split("/").pop() ?? asset.path,
          media_type: asset.content_type,
          sha256: asset.sha256,
          size_bytes: asset.size_bytes,
          // The API URL is recorded for diagnostics only. Nothing renders from
          // it, an <img> cannot carry the bearer token, so the blob URL is
          // what actually reaches the DOM.
          url:
            `/participant/contests/${contestUid}/problems/` +
            `${projection.label}/assets/${asset.sha256}`,
          object_url: objectUrls.get(asset.sha256) ?? "",
        }))
        .filter((asset) => asset.object_url !== ""),
    },
  };
}

/** How many problems, and images of one problem, are read at once. */
const AT_ONCE = 3;
async function inLanes(count: number, run: (at: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < count) await run(next++);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
}
export type PaperProgress = {
  loaded: number;
  total: number;
  /** Why the last request is being repeated, or null while all is well. */
  trouble: "busy" | "offline" | null;
};
type PaperOptions = {
  /** False once the screen no longer wants the paper: nothing more is sent. */
  isCurrent?: () => boolean;
  onProgress?: (progress: PaperProgress) => void;
};

/**
 * Whether an entry reply is a session's first contact with the running
 * contest. The server stamps `started_at` at that moment, so it is seconds
 * old here and older for anyone coming back.
 *
 * For such an entry the session read that used to follow is redundant: the
 * server builds both replies with the same function, the entry has just
 * activated the session, and the one check the read adds (which device holds
 * the session) applies only once a session has been resumed.
 */
export function isFirstEntry(session: ProctorSession): boolean {
  const age = Date.parse(session.server_time) - Date.parse(session.started_at ?? "");
  return (
    session.status === "active" &&
    session.phase === "running" &&
    session.resume_count === 0 &&
    age >= 0 &&
    age < 30_000
  );
}

/** Repeats a request the server was too busy for, or that never arrived, until
 * it is answered. Any other refusal is an answer, and is thrown. */
export async function patiently<T>(
  read: () => Promise<T>,
  isCurrent: () => boolean,
  onTrouble: (trouble: PaperProgress["trouble"]) => void
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const failed = error as { status?: number; retryAfterSeconds?: number } | null;
      const status = failed?.status;
      const passing =
        status === 0 || status === 408 || status === 429 || (status !== undefined && status >= 500);
      if (!passing || !isCurrent()) throw error;
      onTrouble(status === 0 ? "offline" : "busy");
      const wait = jitteredDelayMs(attempt, {
        baseMs: 1000,
        capMs: 15_000,
        floorMs: 500,
        random: Math.random,
      });
      // Retry-After is a floor, with the random part on top: a room told the
      // same number must not come back together.
      await new Promise((resume) =>
        setTimeout(resume, Math.min(failed?.retryAfterSeconds ?? 0, 60) * 1000 + wait)
      );
      if (!isCurrent()) throw error;
    }
  }
}

type StatementAssets = NonNullable<CandidateQuestion["cxxprobe"]>["assets"];
export type WholePaper = {
  index: ContestIndex;
  questions: CandidateQuestion[];
  /** Problems whose images are not all here yet, by label. */
  imagesPending: string[];
  /**
   * Reads the missing images, a few at a time, while `wanted` says so. Call it
   * once, when the room has the questions. `show` gets every image a problem has
   * by now, or null when none came with this try, and whether it was the last try.
   */
  loadLateImages: (
    show: (label: string, assets: StatementAssets | null, last: boolean) => void,
    wanted: () => boolean
  ) => Promise<void>;
};
/** How often an image that never arrived is asked for again: about four minutes. */
const LATE_IMAGE_ROUNDS = 10;

/**
 * The whole paper in one reply, for the first load of a solo contest.
 *
 * Null when the server does not offer it: an older one, or a team round (both
 * 404). Also null for a refusal the older routes word better, an unreadable
 * reply, and a link too slow to bring it all inside one request twice over.
 * The caller then reads the index and each problem as before.
 *
 * The room opens with the images of the first problem, the one on screen. The
 * others follow (`loadLateImages`): one slow image must not hold a contest back.
 *
 * The reply carries no reference sheet; see `referenceDueRef` in the room.
 */
export async function loadWholePaper(
  contestUid: string,
  { isCurrent = () => true, onProgress }: PaperOptions = {}
): Promise<WholePaper | null> {
  let loaded = 0;
  let timeouts = 0;
  type Reply = {
    contest?: ContestIndex;
    problems?: { label: string; problem: ProblemProjection }[];
  };
  const paper = await patiently<Reply | null>(
    async () => {
      try {
        return await request<Reply>(
          "GET",
          `/participant/contests/${encodeURIComponent(contestUid)}/paper`,
          undefined,
          ENTRY_TIMEOUT_MS
        );
      } catch (error) {
        const { status, code } = error as { status?: number; code?: string };
        if (status === 403 || status === 404 || status === 405) return null;
        if (code === "TIMEOUT" && ++timeouts > 1) return null;
        throw error;
      }
    },
    isCurrent,
    (trouble) => onProgress?.({ loaded: 0, total: 0, trouble })
  );
  if (!paper?.contest || !Array.isArray(paper.problems)) return null;
  const { contest: index, problems } = paper;
  const report = () => onProgress?.({ loaded, total: problems.length, trouble: null });
  report();
  const all = problems.map(({ problem }) => ({
    problem,
    urls: new Map<string, string>(),
    lost: false,
  }));
  const read = async (one: (typeof all)[number]) => {
    one.lost = false;
    await loadStatementAssets(contestUid, one.problem, one.urls, () => (one.lost = true));
  };
  if (all.length && isCurrent()) await read(all[0]);
  loaded = all.length;
  report();
  const late = all.filter((one, at) => one.lost || (at > 0 && one.problem.assets?.length));
  return {
    index,
    // Left half way: the caller releases the images that came.
    questions: all.map(({ problem, urls }, at) =>
      toCandidateQuestion(problem, at, contestUid, urls)
    ),
    imagesPending: late.map(({ problem }) => problem.label),
    loadLateImages: async (show, wanted) => {
      let left = late;
      for (let round = 1; left.length && wanted(); round++) {
        await inLanes(left.length, async (i) => {
          if (!wanted()) return;
          const one = left[i];
          const had = new Set(one.urls.values());
          await read(one);
          const came = Array.from(one.urls.values()).filter((url) => !had.has(url));
          if (!wanted()) return came.forEach((url) => URL.revokeObjectURL(url));
          const last = !one.lost || round === LATE_IMAGE_ROUNDS;
          const { cxxprobe } = toCandidateQuestion(one.problem, 0, contestUid, one.urls);
          if (came.length || last)
            show(one.problem.label, came.length ? (cxxprobe?.assets ?? []) : null, last);
        });
        left = round === LATE_IMAGE_ROUNDS ? [] : left.filter((one) => one.lost);
        if (left.length)
          await new Promise((resume) =>
            setTimeout(
              resume,
              jitteredDelayMs(round, {
                baseMs: 5000,
                capMs: 60_000,
                floorMs: 3000,
                random: Math.random,
              })
            )
          );
      }
    },
  };
}

/** The whole paper: the contest index, and every problem in label order.
 *
 * The index is returned rather than discarded because it carries `ends_at`,
 * `remaining_ms`, `phase` and `server_time`, everything the room needs to
 * run a clock the candidate cannot move. It used to be thrown away here while
 * the room asked a *staff* route for the same thing, unauthenticated, which
 * 403'd, which is why every candidate got a fabricated one-hour timer.
 *
 * The first problem is read alone, then the others a few at a time, and all
 * are awaited together: the room needs the full list before it can render its
 * problem tabs, arriving progressively would only let a candidate click a tab
 * that has no statement behind it yet. A busy server is waited out here, one
 * request at a time, so what has already arrived is never asked for again.
 */
export async function loadContestPaper(
  contestUid: string,
  problemLabel?: string | readonly string[],
  { isCurrent = () => true, onProgress }: PaperOptions = {}
): Promise<{ index: ContestIndex; questions: CandidateQuestion[] }> {
  let loaded = 0;
  let total = 0;
  const report = (trouble: PaperProgress["trouble"] = null) =>
    onProgress?.({ loaded, total, trouble });
  const readIndex = () => patiently(() => getContest(contestUid), isCurrent, report);
  const readProblems = async (index: ContestIndex) => {
    const labels = index.problems
      .map((problem) => problem.label)
      .filter(
        (label) =>
          !problemLabel ||
          (typeof problemLabel === "string" ? label === problemLabel : problemLabel.includes(label))
      );
    loaded = 0;
    total = labels.length;
    report();
    const read: { projection: ProblemProjection; urls: Map<string, string> }[] = [];
    let failed = false;
    const readOne = async (at: number) => {
      if (failed || !isCurrent()) return;
      const projection = await patiently(
        () => getProblem(contestUid, labels[at]),
        () => !failed && isCurrent(),
        report
      );
      const urls = await loadStatementAssets(contestUid, projection);
      if (failed) return void urls.forEach((url) => URL.revokeObjectURL(url));
      read[at] = { projection, urls };
      loaded += 1;
      report();
    };
    try {
      if (total) await readOne(0);
      await inLanes(total - 1, (at) => readOne(at + 1));
      if (loaded < total) throw new DOMException("The paper is no longer wanted.", "AbortError");
    } catch (error) {
      failed = true;
      for (const problem of read) problem?.urls.forEach((url) => URL.revokeObjectURL(url));
      throw error;
    }
    return read;
  };

  let index = await readIndex();
  let problems = await readProblems(index);
  // Statements are available only once the contest starts. If the index was
  // fetched just before that boundary, pick up the final published reference
  // and running clock before mounting the workspace. Normal entry stays one call.
  if (index.phase === "verification" || index.phase === "before_window") {
    for (const problem of problems) problem.urls.forEach((url) => URL.revokeObjectURL(url));
    index = await readIndex();
    // Keep the paper aligned if the organizer also finalized its problem list.
    problems = await readProblems(index);
  }
  return {
    index,
    questions: problems.map(({ projection, urls }, i) =>
      toCandidateQuestion(projection, i, contestUid, urls)
    ),
  };
}

/**
 * Fetch a problem's statement images and turn them into blob URLs.
 *
 * Blob URLs rather than direct `src` attributes to the API: the image element
 * cannot carry an Authorization header, and the alternative, a presigned or
 * unauthenticated URL, would make every diagram in a live contest readable
 * by anyone holding the link.
 *
 * Failures are dropped, not thrown. A missing diagram leaves a gap in a
 * statement the candidate can still read; failing the paper load over one
 * image would turn a cosmetic problem into an exam-stopping one. The
 * remaining images still load, because each is settled independently.
 *
 * `urls` may already hold images from an earlier try: only the others are read.
 * Revoke these with `releaseCandidateQuestionAssets` when the room unmounts.
 */
export async function loadStatementAssets(
  contestUid: string,
  projection: ProblemProjection,
  urls = new Map<string, string>(),
  onLost?: () => void
): Promise<Map<string, string>> {
  const assets = (projection.assets ?? []).filter(({ sha256 }) => !urls.has(sha256));
  if (assets.length === 0) return urls;

  await inLanes(assets.length, async (i) => {
    const { sha256 } = assets[i];
    const blob = await fetchProblemAsset(contestUid, projection.label, sha256, onLost);
    if (blob) urls.set(sha256, URL.createObjectURL(blob));
  });
  return urls;
}
