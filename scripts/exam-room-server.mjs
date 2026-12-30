/**
 * An exam server that lives in memory and fails when it is told to.
 *
 * It answers the requests of the exam room (`/participant/...`) with the shapes
 * and the draft rules of ams-api, so that the whole room can run against it in
 * a browser. `fail(name, answer)` breaks one kind of request until `heal(name)`.
 * An answer is a status number, "lost" (no connection), or a function that
 * returns one of these or null for "answer as usual".
 */
export const CONTEST = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
export const SESSION = "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
export const ATTEMPT = "8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
export const T0 = Date.parse("2026-12-01T10:00:00Z");
const LABELS = ["A", "B"];
const iso = (ms) => new Date(ms).toISOString();

/** What each request is called in `fail` and `count`. */
function nameOf(method, path) {
  if (path === `/contests/${CONTEST}/team`) return "team";
  if (path === `/contests/${CONTEST}/paper`) return "paper";
  if (path === `/contests/${CONTEST}`) return "contest";
  if (path === `/contests/${CONTEST}/overrides`) return "waivers";
  if (path === `/contests/${CONTEST}/readiness-reports`) return "report";
  if (path === `/contests/${CONTEST}/announcements`) return "announcements";
  if (path.startsWith(`/contests/${CONTEST}/announcements/`)) return "acknowledged";
  if (path === `/contests/${CONTEST}/reference-sheet`) return "reference";
  if (path.startsWith(`/contests/${CONTEST}/docs-assistant`)) return "docs";
  if (path.startsWith(`/contests/${CONTEST}/problems/`)) return "problem";
  if (path === "/contests") return "contests";
  if (path === "/sessions" && method === "POST") return "entry";
  if (path === `/sessions/${SESSION}` && method === "GET") return "session";
  if (path === `/sessions/${SESSION}/heartbeat`) return "heartbeat";
  if (path === `/sessions/${SESSION}/finish`) return "finish";
  if (path === `/sessions/${SESSION}/resume-request` && method === "GET") return "approval";
  if (path === `/sessions/${SESSION}/events`) return "events";
  if (path === `/sessions/${SESSION}/incidents`) return "incident";
  if (path === `/sessions/${SESSION}/drafts`) return "drafts";
  if (path.startsWith(`/sessions/${SESSION}/drafts/`)) return "draft";
  if (path.startsWith(`/sessions/${SESSION}/submissions`)) return "submissions";
  if (path.startsWith(`/sessions/${SESSION}/runs`)) return "runs";
  if (path === `/sessions/${SESSION}/identity-photo`) return "photo";
  return `${method} ${path}`;
}

export class ExamServer {
  now = T0 + 5 * 60_000;
  /** From here on the contest is over: no drafts and no submissions any more. */
  endsAt = T0 + 3 * 3600_000;
  sessionStatus = "active";
  /** The attempt that setup asked to enter with. */
  #attempt = ATTEMPT;
  statementRevision = 1;
  statement = "Add the two numbers.";
  /** The organizer's reference sheet, if the contest has one. */
  sheet = null;
  /** label -> its own statement. */
  statements = {};
  /** label -> { source, language, client_revision } */
  drafts = {};
  /** Every backup that was sent, and whether it was taken. */
  saves = [];
  waivers = [];
  /** What a computer said about its checks, for the staff who can permit one. */
  reports = [];
  /** What staff have told everybody. The next heartbeat says that there is something new. */
  announcements = [];
  /** Every event that reached staff. */
  events = [];
  /** Every submission, newest first. All code here is right. */
  submissions = [];
  /** The judge has not answered: submissions stay without a verdict. */
  verdictsOut = false;
  /** What the judge says about the next Runs instead of "every test passes". */
  runResult = null;
  #runs = [];
  /** Every photo, and the server time it came at. */
  photos = [];
  /** Requests this server does not know: a gap in this fixture. */
  unknown = new Set();
  requests = {};
  /** Server time of the last request of each kind. */
  askedAt = {};
  #faults = new Map();

  fail(name, answer) {
    this.#faults.set(name, typeof answer === "function" ? answer : () => answer);
  }
  heal(name) {
    this.#faults.delete(name);
  }
  count(name) {
    return this.requests[name] ?? 0;
  }
  announce(title, body = "Please read this before you go on.") {
    this.announcements.push({
      uid: `announcement-${this.announcements.length + 1}`,
      title,
      body,
      created_at: iso(this.now),
      acknowledged: false,
    });
  }

  /** `path` starts after `/participant`. Null: the connection is lost. */
  async answer(method, path, body) {
    const name = nameOf(method, path);
    this.requests[name] = this.count(name) + 1;
    this.askedAt[name] = this.now;
    const fault = await this.#faults.get(name)?.({ method, path, body });
    if (fault === "lost") return null;
    if (typeof fault === "number") return { status: fault, body: { detail: `fixture ${fault}` } };
    if (fault) return fault;
    // Only solo rounds here.
    if (name === "team")
      return { status: 404, body: { detail: "this contest is not a team round" } };
    // Nobody has asked to come back in.
    if (name === "approval") return { status: 200, body: null };
    const reply = this.#reply(name, path, body, method);
    if (typeof reply === "string") return { status: 409, body: { detail: reply } };
    if (reply) return { status: 200, body: reply };
    this.unknown.add(name);
    return { status: 503, body: { detail: "No fixture for this request" } };
  }

  #session() {
    return {
      uid: SESSION,
      contest_uid: CONTEST,
      entry_attempt_id: this.#attempt,
      status: this.sessionStatus,
      started_at: iso(this.now - 1000),
      ended_at: null,
      violation_count: 0,
      resume_count: 0,
      statement_revision: this.statementRevision,
      announcement_revision: this.announcements.length,
      ...this.#clock(),
    };
  }
  #over() {
    return this.now >= this.endsAt;
  }
  #clock() {
    return {
      server_time: iso(this.now),
      remaining_ms: Math.max(0, this.endsAt - this.now),
      ends_at: iso(this.endsAt),
      phase: this.#over() ? "ended" : this.now < T0 ? "verification" : "running",
    };
  }
  #contest() {
    return {
      uid: CONTEST,
      title: "Failing server fixture",
      description: "",
      status: "ACTIVE",
      starts_at: iso(T0),
      is_practice: false,
      frozen: false,
      organization_name: "AMS",
      ...(this.sheet && { reference_sheet: this.sheet }),
      problems: LABELS.map((label) => ({
        label,
        title: `Problem ${label}`,
        score: 100,
        time_limit_ms: 2000,
        memory_limit_mb: 256,
      })),
      ...this.#clock(),
    };
  }
  #problem(label) {
    return {
      label,
      title: `Problem ${label}`,
      score: 100,
      schema_version: 2,
      language: "cpp",
      standard: "c++23",
      limits: { cpu_time_ms: 1000, wall_time_ms: 2000, memory_mb: 256 },
      statement: { markdown: this.statements[label] ?? this.statement, sha256: "fixture", size_bytes: 80 },
      starter: {
        source: `// starter of ${label}\nint main() {\n    return 0;\n}\n`,
        filename: "main.cpp",
        sha256: "fixture",
        size_bytes: 60,
      },
      samples: [{ label: "Example 1", input: "1 2", output: "3" }],
      assets: [],
      families: {
        io: { graded: true, weight: 100, count: 1 },
        behavior: { graded: false, weight: 0, count: 0, present: false },
        symbolic: { graded: false, gate: true, rules: [], count: 0 },
      },
    };
  }
  draftList() {
    return Object.entries(this.drafts).map(([label, draft]) => ({
      problem_label: label,
      ...draft,
      updated_at: iso(this.now),
    }));
  }

  /** What the judge says about this code: every test passes. */
  #judged(body, uid) {
    return {
      uid,
      problem_label: body.problem_label,
      language: body.language,
      status: "completed",
      created_at: iso(this.now),
      verdict: "AC",
      score: 100,
      passed_count: 1,
      total_count: 1,
      max_runtime_ms: 12,
      max_memory_kb: 4096,
      compile_output: "",
      testcases: [{ testcase_no: 1, kind: "io", verdict: "AC", runtime_ms: 12, memory_kb: 4096 }],
      ...(this.verdictsOut ? { status: "running", verdict: null, score: 0, testcases: [] } : {}),
    };
  }
  /** As in ams-api: one key makes one submission, however often it is sent. */
  submit(body) {
    const uid = `submission-${body.idempotency_key}`;
    const known = this.submissions.find((row) => row.uid === uid);
    if (!known) this.submissions.unshift(this.#judged(body, uid));
    return known ?? this.submissions[0];
  }

  /** A text is a refusal: ams-api answers 409 with it. */
  #reply(name, path, body, method) {
    switch (name) {
      case "paper":
        return {
          contest: this.#contest(),
          problems: LABELS.map((label) => ({ label, problem: this.#problem(label) })),
        };
      case "contest":
        return this.#contest();
      case "problem":
        return { problem: this.#problem(path.split("/").at(-1)) };
      case "contests":
        return [];
      case "announcements":
        return this.announcements;
      case "acknowledged":
        this.announcements.find(({ uid }) => uid === path.split("/").at(-2)).acknowledged = true;
        return {};
      case "docs":
        if (method === "GET") return [];
        return { exchange_uid: "docs-1", outcome: "answered", text: "See `std::sort`.", images: [] };
      case "incident":
        return {};
      case "submissions":
        if (method !== "POST") return this.submissions;
        return this.#over() ? "this contest has ended" : this.submit(body);
      case "runs":
        if (method === "POST")
          this.#runs.push({
            ...this.#judged(body, `run-${this.#runs.length + 1}`),
            ...this.runResult,
          });
        return this.#runs.at(-1);
      case "report":
        this.reports.push(body);
        return { status: "recorded" };
      case "waivers":
        return this.waivers;
      case "reference":
        return { revision: 0, reference_sheet: null };
      case "entry":
        this.#attempt = body.entry_attempt_id;
        return this.#session();
      case "session":
      case "heartbeat":
        return this.#session();
      case "finish":
        // As in ams-api: this ends a running session, and a closed one stays as it is.
        if (this.sessionStatus === "active") this.sessionStatus = "submitted";
        return this.#session();
      case "events":
        this.events.push(...body.events);
        return { recorded: body.events.length, total: this.events.length };
      case "photo":
        this.photos.push({ kind: body.kind, sequence: body.sequence, at: this.now });
        return {};
      case "drafts":
        return this.draftList();
      case "draft": {
        // As in ams-api: only a higher revision replaces the stored copy, and
        // the answer is what is stored afterwards.
        const label = path.split("/").at(-1);
        const taken = this.sessionStatus === "active" && !this.#over();
        this.saves.push({ label, source: body.source, at: this.now, taken });
        if (!taken) return "the contest has ended: drafts are closed";
        const stored = this.drafts[label];
        if (!stored || body.client_revision > stored.client_revision)
          this.drafts[label] = {
            source: body.source,
            language: body.language,
            client_revision: body.client_revision,
          };
        return { problem_label: label, ...this.drafts[label], updated_at: iso(this.now) };
      }
    }
    return null;
  }
}
