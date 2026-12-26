"""Stand-in for ams-api: only what a candidate's desktop asks for, in memory.

Shapes follow ams-api `schemas/common.py`, and the CORS rules follow its
`main.py` and `config.py`: a request from an origin the live server does not
know gets no CORS headers here either, so a changed page origin fails loudly.
"""

import base64
import json
import re
import threading
import uuid
from datetime import datetime, timedelta, timezone

from e2e import lab

ALLOWED_ORIGINS = {"tauri://localhost"}
ALLOWED_HEADERS = "authorization, content-type, x-ams-client-version, x-device-id, x-request-id, if-none-match"
USER_UID = "11111111-1111-4111-8111-111111111111"
CONTEST_UID = "22222222-2222-4222-8222-222222222222"
PRACTICE_UID = "33333333-3333-4333-8333-333333333333"

STARTER = "#include <iostream>\n\nint main() {\n    return 0;\n}\n"
PRINTED = "the program printed this"
# The app offers no update to it, whatever its own version is.
OLDEST_VERSION = "2.0.0"
PROBLEMS = {"A": "Add Two Numbers", "B": "Balanced Brackets"}


def iso(moment):
    return moment.isoformat().replace("+00:00", "Z")


def now():
    return datetime.now(timezone.utc)


class Refused(Exception):
    def __init__(self, status, detail):
        super().__init__(detail)
        self.status, self.detail = status, detail


class ExamApi:
    """State of one candidate's round. `handle` is called from many threads."""

    def __init__(self):
        self.lock = threading.RLock()
        self.reset()

    def reset(self):
        with self.lock:
            self.requests = []
            self.sessions = {}
            self.drafts = {}
            self.submissions = {}
            self.events = []
            self.unanswered = []
            self.waived_checks = []
            self.refuses_drafts = False
            # The end of a path: "request" (it gets no further) or "answer" (that one
            # is late). `held` has what was held up.
            self.holds = {}
            self.held = []
            self.latest_version = OLDEST_VERSION
            self.started = now() - timedelta(minutes=5)

    # Called by the control port.
    def snapshot(self):
        with self.lock:
            return {
                "requests": list(self.requests),
                "sessions": self.sessions,
                "drafts": self.drafts,
                "submissions": self.submissions,
                "events": self.events,
                "unanswered": self.unanswered,
                "held": self.held,
            }

    def handle(self, method, path, query, headers, body):
        with self.lock:
            self.requests.append(
                {
                    "at": iso(now()),
                    "method": method,
                    "path": path,
                    "origin": headers.get("Origin"),
                    "client_version": headers.get("X-AMS-Client-Version"),
                    "signed_in": headers.get("Authorization", "").startswith("Bearer "),
                }
            )
            for verb, pattern, action in ROUTES:
                match = re.fullmatch(pattern, path)
                if verb == method and match:
                    if action not in PUBLIC:
                        self._require_token(headers)
                    return action(self, body or {}, *match.groups())
            self.unanswered.append(f"{method} {path}")
        raise Refused(404, "Not found")

    @staticmethod
    def _require_token(headers):
        if headers.get("Authorization") != f"Bearer {token()}":
            raise Refused(401, "Sign in again")

    def client_version(self, body):
        return 200, {
            "minimum": OLDEST_VERSION,
            "latest": self.latest_version,
            "download_url": "https://amsaccess.com/download",
            "email_sign_in": True,
        }

    # Sign-in
    def email_code(self, body):
        return 200, {"challenge_id": str(uuid.uuid4()), "expires_in": 600, "resend_after": 60}

    def email_login(self, body):
        if body.get("code") != lab.SIGN_IN_CODE:
            raise Refused(401, "That code is not right.")
        return self._signed_in()

    def slip_login(self, body):
        if (body.get("login_id"), body.get("password")) != (lab.LOGIN_ID, lab.PASSWORD):
            raise Refused(401, "Incorrect login ID or password.")
        return self._signed_in()

    def _signed_in(self):
        return 200, {
            "token": token(),
            "expires_in": 86400,
            "user": {
                "uid": USER_UID,
                "display_name": lab.CANDIDATE_NAME,
                "username": lab.LOGIN_ID,
            },
            "server_time": iso(now()),
            "contest": None,
        }

    # Contests
    def _phase(self, uid):
        if uid == PRACTICE_UID or now() >= self.started:
            return "running"
        return "verification"  # The device checks are open, the paper is not.

    def _contest(self, uid):
        practice = uid == PRACTICE_UID
        ends = None if practice else self.started + timedelta(hours=3)
        return {
            "uid": uid,
            "title": "Practice environment" if practice else "Lab Round",
            "description": "",
            "status": "ACTIVE",
            "starts_at": iso(self.started),
            "ends_at": ends and iso(ends),
            "is_practice": practice,
            "frozen": False,
            "organization_name": "Lab",
            "verification_window_minutes": 30,
            "freeze_minutes_before_end": 0,
            "scoring_mode": "ams",
            "server_time": iso(now()),
            "remaining_ms": ends and int((ends - now()).total_seconds() * 1000),
            "phase": self._phase(uid),
            "benchmarked": False,
            "lockdown": None,
            "problems": [
                {
                    "uid": str(uuid.uuid5(uuid.NAMESPACE_URL, label)),
                    "label": label,
                    "title": title,
                    "score": 100,
                    "time_limit_ms": 2000,
                    "memory_limit_mb": 256,
                }
                for label, title in PROBLEMS.items()
            ],
        }

    def contests(self, body):
        return 200, [self._contest(CONTEST_UID), self._contest(PRACTICE_UID)]

    def contest(self, body, uid):
        return 200, self._contest(uid)

    def contest_session(self, body, uid):
        for session in self.sessions.values():
            if session["contest_uid"] == uid:
                return 200, self._session(session["uid"])
        raise Refused(404, "No session")

    def team(self, *_):
        # The app proves a solo contest by exactly this sentence.
        raise Refused(404, "this contest is not a team round")

    def overrides(self, body, uid):
        expires = int((now() + timedelta(hours=3)).timestamp() * 1000)
        return 200, [
            {"check_kind": kind, "expires_at_ms": expires, "issued_by": "Lab"}
            for kind in self.waived_checks
        ]

    def problem(self, body, uid, label):
        if label not in PROBLEMS:
            raise Refused(404, "No such problem")
        if self._phase(uid) != "running":
            raise Refused(409, "this contest is not open")
        return 200, {
            "problem": {
                "label": label,
                "title": PROBLEMS[label],
                "score": 100,
                "schema_version": 2,
                "language": "cpp",
                "standard": "c++23",
                "limits": {"cpu_time_ms": 1000, "wall_time_ms": 2000, "memory_mb": 256},
                "statement": {
                    "markdown": f"Statement of problem {label}.\n\nPrint $a^2+b$.\n\n## Constraints\n- $1 \\le n \\le 10$",
                    "sha256": f"statement-{label}",
                    "size_bytes": 64,
                },
                "starter": {
                    "filename": "solution.cpp",
                    "source": STARTER,
                    "sha256": "starter",
                    "size_bytes": len(STARTER),
                },
                "samples": [{"label": "Example 1", "input": "1 2", "output": "3"}],
                "assets": [],
                "families": {
                    "io": {"graded": True, "weight": 100, "count": 1},
                    "behavior": {"graded": False, "weight": 0, "count": 0, "present": False},
                    "symbolic": {"graded": False, "gate": True, "rules": [], "count": 0},
                },
            }
        }

    # Sessions
    def _session(self, uid, attempt=None):
        record = self.sessions.get(uid)
        if record is None:
            raise Refused(404, "No such session")
        contest = self._contest(record["contest_uid"])
        return {
            **record,
            "entry_attempt_id": attempt,
            "violation_count": 0,
            "server_time": iso(now()),
            "remaining_ms": contest["remaining_ms"],
            "ends_at": contest["ends_at"],
            "phase": contest["phase"],
            "announcement_revision": 0,
            "statement_revision": 0,
            "reference_revision": 0,
        }

    def start_session(self, body):
        contest_uid = body.get("contest_uid")
        for record in self.sessions.values():
            if record["contest_uid"] == contest_uid:
                if record["status"] != "active":
                    raise Refused(409, {"error": "Already finished", "code": "SESSION_FINISHED"})
                return 201, self._session(record["uid"], body.get("entry_attempt_id"))
        uid = str(uuid.uuid4())
        self.sessions[uid] = {
            "uid": uid,
            "contest_uid": contest_uid,
            "status": "active",
            "started_at": iso(now()),
            "ended_at": None,
            "resume_count": 0,
        }
        return 201, self._session(uid, body.get("entry_attempt_id"))

    def session(self, body, uid):
        return 200, self._session(uid)

    def finish(self, body, uid):
        self._session(uid)
        self.sessions[uid].update(status="submitted", ended_at=iso(now()))
        return 200, self._session(uid)

    def record_events(self, body, uid):
        events = body.get("events", [])
        # As the real one: an entry that does not say how serious it is counts as a warning.
        self.events.extend({"severity": "warning", **event} for event in events)
        return 202, {"recorded": len(events), "total": len(self.events)}

    def list_drafts(self, body, uid):
        return 200, list(self.drafts.get(uid, {}).values())

    def save_draft(self, body, uid, label):
        if self.refuses_drafts:
            raise Refused(503, "drafts are not taken now")
        saved = self.drafts.setdefault(uid, {}).get(label)
        if saved is None or body["client_revision"] > saved["client_revision"]:
            saved = {
                "problem_label": label,
                "source": body.get("source") or "",
                "source_files": body.get("source_files"),
                "entrypoint": body.get("entrypoint"),
                "compilation_units": body.get("compilation_units"),
                "language": body["language"],
                "client_revision": body["client_revision"],
                "updated_at": iso(now()),
            }
            self.drafts[uid][label] = saved
        return 200, saved

    def judge(self, body, uid):
        result = {
            "uid": str(uuid.uuid4()),
            "problem_label": body["problem_label"],
            "language": body["language"],
            "status": "completed",
            "created_at": iso(now()),
            "verdict": "AC",
            "score": 100,
            "passed_count": 1,
            "total_count": 1,
            "max_runtime_ms": 12,
            "max_memory_kb": 1024,
            "compile_output": "",
            "testcases": [
                {
                    "kind": "io",
                    "testcase_no": 1,
                    "label": "Example 1",
                    "verdict": "AC",
                    "runtime_ms": 12,
                    "memory_kb": 1024,
                    "checker_message": "",
                    "stdout_text": PRINTED if body.get("custom_cases") else None,
                }
            ],
            "source": body.get("source"),
        }
        self.submissions.setdefault(uid, []).append(result)
        return 201, result

    def list_submissions(self, body, uid):
        return 200, list(reversed(self.submissions.get(uid, [])))

    def run_result(self, body, uid, run_uid):
        for result in self.submissions.get(uid, []):
            if result["uid"] == run_uid:
                return 200, result
        raise Refused(404, "No such run")

    def accepted(self, body, *_):
        return 201, {"received": True}

    def empty_list(self, body, *_):
        return 200, []

    def nothing(self, body, *_):
        return 200, None

    def reference_sheet(self, body, uid):
        return 200, {"revision": 0, "reference_sheet": None}


def token():
    """Same outer form as the live one: base64 claims, a dot, a signature."""
    claims = json.dumps({"sub": USER_UID}).encode()
    return base64.urlsafe_b64encode(claims).decode().rstrip("=") + ".lab-signature"


SESSION = r"/participant/sessions/([^/]+)"
CONTEST = r"/participant/contests/([^/]+)"
PUBLIC = {
    ExamApi.client_version,
    ExamApi.email_code,
    ExamApi.email_login,
    ExamApi.slip_login,
}
ROUTES = [
    ("GET", r"/client/version", ExamApi.client_version),
    ("POST", r"/participant/email-code", ExamApi.email_code),
    ("POST", r"/participant/email-login", ExamApi.email_login),
    ("POST", r"/participant/login", ExamApi.slip_login),
    ("GET", r"/participant/contests", ExamApi.contests),
    ("GET", CONTEST, ExamApi.contest),
    ("GET", CONTEST + r"/session", ExamApi.contest_session),
    ("GET", CONTEST + r"/overrides", ExamApi.overrides),
    ("GET", CONTEST + r"/team", ExamApi.team),
    ("GET", CONTEST + r"/problems/([^/]+)", ExamApi.problem),
    ("GET", CONTEST + r"/announcements", ExamApi.empty_list),
    ("GET", CONTEST + r"/reference-sheet", ExamApi.reference_sheet),
    ("GET", CONTEST + r"/docs-assistant/messages", ExamApi.empty_list),
    ("POST", CONTEST + r"/readiness-reports", ExamApi.accepted),
    ("POST", r"/participant/sessions", ExamApi.start_session),
    ("GET", SESSION, ExamApi.session),
    ("POST", SESSION + r"/heartbeat", ExamApi.session),
    ("POST", SESSION + r"/finish", ExamApi.finish),
    ("POST", SESSION + r"/events", ExamApi.record_events),
    ("POST", SESSION + r"/incidents", ExamApi.accepted),
    ("POST", SESSION + r"/identity-photo", ExamApi.accepted),
    ("GET", SESSION + r"/drafts", ExamApi.list_drafts),
    ("PUT", SESSION + r"/drafts/([^/]+)", ExamApi.save_draft),
    ("POST", SESSION + r"/runs", ExamApi.judge),
    ("GET", SESSION + r"/runs/([^/]+)", ExamApi.run_result),
    ("POST", SESSION + r"/submissions", ExamApi.judge),
    ("GET", SESSION + r"/submissions", ExamApi.list_submissions),
    ("GET", SESSION + r"/resume-request", ExamApi.nothing),
]
