// Camera stays bound however the contest entry resolves (PR #537 review, D-01).
//
// The room mounts the camera <video> only once the lobby or the paper is on
// screen. A neutral boot screen, a slow team probe or a failed first poll all
// delay that mount; the stream must still be bound to the element that finally
// appears, and the footer must say "Camera active" only when it is.
//
// Scenes: a team round whose board arrives at once, after 600 ms, after
// 1500 ms, or after a 503; a solo round whose probe answers at once, after
// 1500 ms, or after two 500s.
import assert from "node:assert/strict";

const SOLO = { detail: "this contest is not a team round" };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function cameraBindingScenes(lobbyBoard) {
  const after = (ms, answer) => async (route, json) => {
    await delay(ms);
    return answer(json);
  };
  const failing = (times, status, detail, answer) => {
    let n = 0;
    return async (route, json) => (++n <= times ? json({ detail }, status) : answer(json));
  };
  const board = (json) => json(lobbyBoard());
  const solo = (json) => json(SOLO, 404);
  return [
    ["team-board-at-once", () => after(0, board), "team"],
    ["team-board-after-600ms", () => after(600, board), "team"],
    ["team-board-after-1500ms", () => after(1500, board), "team"],
    ["team-503-then-board", () => failing(1, 503, "Team service is restarting.", board), "team"],
    ["solo-at-once", () => after(0, solo), "paper"],
    ["solo-slow-probe-1500ms", () => after(1500, solo), "paper"],
    ["solo-probe-500-twice", () => failing(2, 500, "Internal Server Error", solo), "paper"],
  ];
}

export async function runCameraBindingScenes({ openScene, lobbyBoard, contest, capture }) {
  const summary = [];
  for (const [name, make, screen] of cameraBindingScenes(lobbyBoard)) {
    const scene = `CameraBinding/${name}`;
    const { page, context } = await openScene(scene, {
      team: null,
      extra: { [`/contests/${contest}/team`]: make() },
    });
    let last;
    for (let i = 0; i < 60; i++) {
      await delay(500);
      if (i % 4 === 3) await page.clock.runFor(2_000).catch(() => {});
      last = await page.evaluate(() => {
        const video = document.querySelector("video");
        const text = document.body.innerText;
        return {
          bound: Boolean(video?.srcObject),
          rendering: Boolean(video && video.videoWidth > 0),
          active: /Camera (active|on)\b/.test(text),
          broken: /Camera not responding|Waiting for a live camera frame/.test(text),
          screen: document.querySelector(".cm-editor")
            ? "paper"
            : document.querySelector("[data-team-lobby='true']")
              ? "team"
              : "other",
        };
      });
      if (last.screen === screen && last.bound && last.rendering && last.active && !last.broken)
        break;
    }
    await capture(page, `camera-binding-${name}`);
    const findings = [
      last.screen !== screen && `reached ${last.screen}, expected ${screen}`,
      !last.bound && "the camera <video> has no stream",
      !last.rendering && "the camera <video> shows no frames",
      (!last.active || last.broken) && `camera label is not active: ${JSON.stringify(last)}`,
    ].filter(Boolean);
    console.log(`CAMERA ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(last)}`);
    summary.push({ scene, findings });
    await context.close();
  }
  const failed = summary.filter((s) => s.findings.length);
  assert.equal(
    failed.length,
    0,
    failed.map((s) => `${s.scene}: ${s.findings.join("; ")}`).join("\n")
  );
  return summary;
}
