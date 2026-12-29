/**
 * The exam room with as many problems as there are titles, against the server in memory.
 * For the scripts that look at the room; exam-room-ui-verify.mjs has one that can fail.
 */
import { ATTEMPT, CONTEST, ExamServer, SESSION } from "./exam-room-server.mjs";

/** A, B, C: what the problems are called. */
export const letter = (i) => String.fromCharCode(65 + i);

/** The fixture's two problems, as many as there are titles. */
function widen(body, titles) {
  const paper = body?.contest ?? body;
  if (!Array.isArray(paper?.problems)) return body;
  const [first] = paper.problems;
  const all = (one) =>
    titles.map((title, i) => ({ ...one, label: letter(i), title: `${letter(i)}. ${title}` }));
  const contest = { ...paper, problems: all(first) };
  if (!body.contest) return contest;
  const [{ problem }] = body.problems;
  return { contest, problems: all(problem).map((one) => ({ label: one.label, problem: one })) };
}

/** The room, open. `desktop`: more answers of the native side. `camera: false`: it does not open. */
export async function openRoom(
  browser,
  base,
  { viewport, titles, theme = "dark", camera = true, desktop = {}, server = new ExamServer() }
) {
  const page = await (await browser.newContext({ viewport })).newPage();
  await page.addInitScript(
    ({ CONTEST, SESSION, ATTEMPT, theme, camera, desktop }) => {
      localStorage.setItem("ams_theme", theme);
      Object.defineProperty(navigator, "platform", { value: "Linux x86_64" });
      localStorage.setItem("ams_participant_token_v5", "fixture-not-a-real-token");
      localStorage.setItem(
        "ams_participant_token_expires_at_v5",
        String(Date.now() + 12 * 3600_000)
      );
      const attempt = { contestId: CONTEST, id: ATTEMPT };
      const handoff = { contestId: CONTEST, sessionId: SESSION, entryAttemptId: ATTEMPT };
      localStorage.setItem(
        "ams_active_session",
        JSON.stringify({ id: SESSION, contest_id: CONTEST, contest_title: "Fixture" })
      );
      sessionStorage.setItem("ams_setup_entry_attempt", JSON.stringify(attempt));
      sessionStorage.setItem("ams_completed_setup_handoff", JSON.stringify(handoff));
      if (!camera)
        navigator.mediaDevices.getUserMedia = async () => {
          throw new DOMException("Could not start video source", "NotReadableError");
        };
      const native = {
        is_lockdown_engaged: true,
        set_escape_blocked: null,
        get_check_coverage: [],
        count_monitors: 1,
        ...desktop,
      };
      const invoke = (command) =>
        command in native ? Promise.resolve(native[command]) : new Promise(() => {});
      window.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke,
        metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      };
      window.__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
    },
    { CONTEST, SESSION, ATTEMPT, theme, camera, desktop }
  );
  await page.route("**/*", async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (/^\/(mediapipe|models|tfjs-wasm)\//.test(pathname)) return route.abort();
    const at = pathname.indexOf("/participant/");
    if (at < 0) return origin === base.origin ? route.continue() : route.abort();
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "*",
      "Access-Control-Allow-Methods": "*",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {
      // A photo.
    }
    const path = pathname.slice(at + "/participant".length);
    const reply = await server.answer(request.method(), path, body);
    // The page may have gone meanwhile.
    await (
      reply
        ? route.fulfill({ status: reply.status, headers, json: widen(reply.body, titles) })
        : route.abort()
    ).catch(() => {});
  });
  await page.routeWebSocket("**/*", (socket) => socket.close());
  await page.clock.install({ time: server.now });
  await page.goto(`${base.origin}/session/contest/?contestId=${CONTEST}`);
  await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
  return page;
}
