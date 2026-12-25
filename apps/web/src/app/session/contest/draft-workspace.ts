import {
  activeContent,
  chooseRestore,
  keep,
  noteConfirmed,
  read,
  readKept,
  readRecords,
  type KeptAnswer,
  sameContent,
  serverIsOurs,
  write,
  type BufferedAnswer,
  type KeyValueStore,
  type BufferedFile,
  type ServerDraft,
} from "./answer-buffer.ts";
import {
  isCompilationUnit,
  sourceWorkspaceError,
  workspaceFingerprint,
} from "./source-workspace.ts";

/** Deferred writes retain their question and source, even when the user navigates. */
export function createDraftSaveQueue() {
  type Job = { save: () => Promise<boolean>; resolve: Array<(value: boolean) => void> };
  let running = false;
  const pending = new Map<string, Job>();
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending.size) {
        const [key, job] = pending.entries().next().value!;
        pending.delete(key);
        let result = false;
        try {
          result = await job.save();
        } catch {
          /* A failed question must not strand the rest. */
        }
        for (const resolve of job.resolve) resolve(result);
      }
    } finally {
      running = false;
    }
  }
  return (questionKey: string, save: () => Promise<boolean>): Promise<boolean> =>
    new Promise((resolve) => {
      const waiting = pending.get(questionKey);
      // Coalesce only the same question. A pending A can never turn into B.
      if (waiting) {
        waiting.save = save;
        waiting.resolve.push(resolve);
      } else pending.set(questionKey, { save, resolve: [resolve] });
      void drain();
    });
}

/** Restore all local tabs, not just their active source; never enumerate only server drafts. */
export function restoreDraftWorkspace(
  questionId: string,
  mainName: string,
  buffered: BufferedAnswer | null,
  server: ServerDraft | null,
  serverIsOurs: boolean | null = null
) {
  const choice = chooseRestore(buffered, server, serverIsOurs);
  if (buffered && (choice === "buffer" || choice === "same")) {
    return {
      files: buffered.files,
      activeFileId: buffered.activeFileId,
      entrypoint: buffered.entrypoint,
      language: buffered.language,
      recovered: choice === "buffer",
      superseded: false,
    };
  }
  // A newer server draft, or the only copy (a spare machine, cleared site
  // data), wins the active answer; scratch work has no server copy.
  if (!server) return null;
  // The buffer that lost differs from what opens: it must not be dropped
  // silently. The caller keeps it aside and offers it back.
  const superseded = buffered !== null && !sameContent(buffered, server);
  if (server.source_files?.length && server.entrypoint) {
    const files: BufferedFile[] = server.source_files.map((file) => ({
      id: `${questionId}:source:${file.path}`,
      name: file.path,
      content: file.content,
    }));
    return {
      files,
      activeFileId: files.find((file) => file.name === server.entrypoint)?.id ?? files[0].id,
      entrypoint: server.entrypoint,
      language: server.language,
      recovered: false,
      superseded,
    };
  }
  const scratch = buffered?.files.filter((file) => file.id !== `${questionId}:main`) ?? [];
  const main: BufferedFile = { id: `${questionId}:main`, name: mainName, content: server.source };
  return {
    files: [main, ...scratch],
    activeFileId: main.id,
    entrypoint: undefined,
    language: server.language,
    recovered: false,
    superseded,
  };
}

/**
 * One problem's restore, as the room runs it for every problem on the paper.
 *
 * When the server's copy opens, the device buffer is rewritten with it at the
 * server's revision. The buffer used to be rewritten only for the problem on
 * screen, so for any other problem the backup sent the stale buffer over the
 * newer copy that had just won. A different buffer that lost is kept aside
 * first (`keep`); if that cannot be stored, nothing is rewritten and the
 * problem is `held`: the room keeps the text in memory, offers it back, and
 * neither writes nor backs up that problem until the candidate chooses.
 */
export function restoreProblem(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  mainName: string,
  buffered: BufferedAnswer | null,
  server: ServerDraft | null,
  serverFingerprint: string | undefined
) {
  const ours =
    server && serverFingerprint !== undefined
      ? serverIsOurs(
          readRecords(store, sessionId, questionId),
          server.client_revision,
          serverFingerprint
        )
      : null;
  const workspace = restoreDraftWorkspace(questionId, mainName, buffered, server, ours);
  let kept: KeptAnswer | null = readKept(store, sessionId, questionId);
  let held = false;
  if (workspace?.superseded && buffered) {
    // Kept beside any code kept earlier, never over it (see `keep`). If it
    // cannot be stored it is offered from memory and the problem is held.
    held = !keep(store, sessionId, questionId, buffered);
    kept = held
      ? { ...buffered, ...(kept ? { more: (kept.more ?? 0) + 1 } : {}), inMemory: true }
      : readKept(store, sessionId, questionId);
  }
  if (!held && server && serverFingerprint !== undefined && workspace && !workspace.recovered) {
    held = !write(store, sessionId, questionId, {
      language: workspace.language,
      files: workspace.files,
      activeFileId: workspace.activeFileId,
      ...(workspace.entrypoint ? { entrypoint: workspace.entrypoint } : {}),
      savedAtMs: Date.now(),
      revision: server.client_revision,
    });
    // Only once the buffer holds it: typing from here builds on that copy.
    if (!held)
      noteConfirmed(store, sessionId, questionId, {
        revision: server.client_revision,
        fingerprint: serverFingerprint,
      });
  }
  return { workspace, kept, held };
}

/** Where the problem on screen is in a paper that replaces the one shown. Its
 * label is its identity: the API sends no other, it outlives a new version of
 * the package, and drafts and attempts are stored under it. */
export function indexAfterReload(questions: readonly { id: string }[], onScreen: string): number {
  return Math.max(
    0,
    questions.findIndex((question) => question.id === onScreen)
  );
}

/** What the editor holds for a problem, and the other copy it offers. */
export type ScreenDraft = Pick<ReturnType<typeof restoreProblem>, "workspace" | "kept">;

/**
 * The room's restore for the whole paper: `restoreProblem` for every problem,
 * and the set of held problems rebuilt from the results (a problem is held
 * only for the restore that held it).
 *
 * `onScreen` are the problems whose latest code this device could not store,
 * when the paper is loaded again behind an open editor. The editor holds the
 * only copy, so they are not restored but handed back as they are, and one
 * that was held stays held.
 */
export function restorePaper(
  store: KeyValueStore,
  sessionId: string,
  items: readonly {
    id: string;
    mainName: string;
    buffered?: BufferedAnswer | null;
    server: ServerDraft | null;
    fingerprint: string | undefined;
  }[],
  held: Set<string>,
  onScreen: Readonly<Record<string, ScreenDraft>> = {}
) {
  const wasHeld = new Set(held);
  held.clear();
  const results: Record<string, ReturnType<typeof restoreProblem>> = {};
  for (const item of items) {
    const result = onScreen[item.id]
      ? { ...onScreen[item.id], held: wasHeld.has(item.id) }
      : restoreProblem(
          store,
          sessionId,
          item.id,
          item.mainName,
          item.buffered === undefined ? read(store, sessionId, item.id) : item.buffered,
          item.server,
          item.fingerprint
        );
    if (result.held) held.add(item.id);
    results[item.id] = result;
  }
  return results;
}

/** How often the device buffer is backed up to the server, when it changed. */
export const DRAFT_BACKUP_MS = 45_000;

/** How long the last save may hold up a finish, over all its attempts. */
export const LAST_SAVE_MS = 4_000;

/**
 * One last backup before the finish is sent: the edits since the latest backup
 * (up to `DRAFT_BACKUP_MS`) are only on this device, and a finished session
 * takes no more drafts. It never fails and never takes more than `limitMs` for
 * one press of Finish, however often the finish is tried. A save that runs out
 * of time counts as unanswered, so the copy on this device stays.
 */
export function createLastSave(
  save: (isOver: () => boolean) => Promise<void>,
  limitMs = LAST_SAVE_MS,
  now: () => number = () => performance.now()
): () => Promise<void> {
  let left = limitMs;
  return async () => {
    if (left <= 0) return;
    const started = now();
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const saving = (async () => save(() => over))().catch(() => {});
    await Promise.race([
      saving,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
    over = true;
    clearTimeout(timer);
    left -= now() - started;
  };
}

/** What the server would hold for this buffer; null when it is not a valid
 * workspace to send. */
export function bufferFingerprint(buffered: BufferedAnswer, multiFile: boolean): string | null {
  return draftPayload(buffered, multiFile)?.fingerprint ?? null;
}

/** What to back up for one problem, or null when the server already holds it.
 * `fingerprint` is what the caller records once the server accepts it. */
export function draftBackup(
  buffered: BufferedAnswer | null,
  serverHolds: string | undefined,
  multiFile = false
) {
  if (!buffered) return null;
  const payload = draftPayload(buffered, multiFile);
  return payload && payload.fingerprint !== serverHolds ? payload : null;
}

function draftPayload(buffered: BufferedAnswer, multiFile: boolean) {
  const source = activeContent(buffered);
  const sourceFiles =
    multiFile && buffered.entrypoint
      ? buffered.files.map((file) => ({ path: file.name, content: file.content }))
      : undefined;
  const compilationUnits = sourceFiles
    ?.filter((file) => isCompilationUnit(file.path))
    .map((file) => file.path);
  if (
    sourceFiles &&
    sourceWorkspaceError(
      {
        source_files: sourceFiles,
        entrypoint: buffered.entrypoint!,
        compilation_units: compilationUnits ?? [],
      },
      true
    )
  )
    return null;
  const fingerprint = sourceFiles
    ? workspaceFingerprint(buffered.language, {
        source_files: sourceFiles,
        entrypoint: buffered.entrypoint!,
        compilation_units: compilationUnits ?? [],
      })
    : `${buffered.language}\n${source}`;
  return {
    source,
    language: buffered.language,
    fingerprint,
    ...(sourceFiles ? { sourceFiles, entrypoint: buffered.entrypoint, compilationUnits } : {}),
  };
}

/** Also a 409, and about this one draft: the server has several files for a
 * problem that this device opened with one. ams-api gives it no code of its own. */
const holdsSeveralFiles = (status: number, message: string) =>
  status === 409 && /contains multiple files/i.test(message);

/** A session or contest that no longer accepts drafts stops backups.
 * Transient failures are retried on the next tick. The device copy is primary. */
export function stopsDraftBackup(status: number, message = ""): boolean {
  return status === 409 && !holdsSeveralFiles(status, message);
}

/** The server refused this one draft (too large, malformed, no such problem).
 * Sending it again will not help, and it says nothing about the other
 * problems, so the backup moves on to them. It used to end the whole pass, on
 * every pass: one refused draft left every later problem without a backup. */
export function skipsDraftBackup(status: number, message = ""): boolean {
  return [400, 404, 413, 422].includes(status) || holdsSeveralFiles(status, message);
}
