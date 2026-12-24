// Help on the neutral entry screen works whatever the network state (PR #537 review round 2).
//
// The neutral screen ("Opening your contest...") can last as long as the team
// probe fails. Help is the candidate's way to an organizer there, so it must
// open, and stay open, when the exam server or the network is down, and say
// plainly when a message cannot be sent from this computer.
import assert from "node:assert/strict";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const UNREACHABLE =
  "We cannot reach the exam server from this computer. Tell your invigilator in person.";

const helpState = (page) =>
  page.evaluate((unreachable) => {
    const title = document.querySelector("#support-chat-title");
    const rect = title?.getBoundingClientRect();
    return {
      open: Boolean(title && rect && rect.height > 0),
      unreachable: document.body.innerText.includes(unreachable),
      neutral: /Opening your contest/.test(document.body.innerText),
    };
  }, UNREACHABLE);

async function advance(page, times) {
  for (let i = 0; i < times; i++) {
    await page.clock.runFor(5_000).catch(() => {});
    await delay(200);
  }
}

/** A scene handler returns this to leave a request to the harness. */
export const PASS = Symbol("pass");

export async function runNeutralHelpScenes({ openScene, contest, session, capture }) {
  const team = `/contests/${contest}/team`;
  const heartbeat = `/sessions/${session}/heartbeat`;
  // The room asks the server again within seconds of losing it, so a dropped
  // connection has to stop the heartbeat too, not only the browser's own flag.
  let dropped = false;
  const scenes = [
    [
      "heartbeat-failing",
      {
        [team]: (route, json) => json({ detail: "down" }, 503),
        [heartbeat]: (route, json) => json({ detail: "down" }, 503),
      },
      async (page) => {
        await advance(page, 12);
        await page.getByRole("button", { name: "Help", exact: true }).click();
      },
    ],
    [
      "offline",
      { [team]: (route) => route.abort(), [heartbeat]: (route) => route.abort() },
      async (page, context) => {
        await context.setOffline(true);
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await advance(page, 6);
        await page.getByRole("button", { name: "Help", exact: true }).click();
      },
    ],
    [
      "help-then-connection-drops",
      {
        [team]: (route) => route.abort(),
        [heartbeat]: (route) => (dropped ? route.abort() : PASS),
      },
      async (page, context) => {
        await page.getByRole("button", { name: "Help", exact: true }).click();
        await delay(600);
        dropped = true;
        await context.setOffline(true);
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        await advance(page, 6);
      },
    ],
  ];
  const summary = [];
  for (const [name, extra, act] of scenes) {
    const scene = `NeutralHelp/${name}`;
    const { page, context } = await openScene(scene, { team: null, extra });
    await page.getByRole("button", { name: "Help", exact: true }).waitFor({ timeout: 30_000 });
    await act(page, context);
    let last;
    for (let i = 0; i < 20; i++) {
      await delay(250);
      last = await helpState(page);
      if (last.open && last.unreachable) break;
    }
    await capture(page, `neutral-help-${name}`);
    const findings = [
      !last.neutral && "left the neutral entry screen",
      !last.open && "Help is not open",
      !last.unreachable && "Help does not say the exam server cannot be reached",
    ].filter(Boolean);
    console.log(`HELP ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(last)}`);
    summary.push({ scene, findings });
    await context.close();
  }
  // Text typed in Help survives the hand-over from the neutral screen to the
  // room (one Help instance), and the room's Help carries no network banner.
  {
    const scene = "NeutralHelp/draft-survives-handover";
    let solo = false;
    const { page, context } = await openScene(scene, {
      team: null,
      extra: {
        [team]: (route, json) =>
          solo
            ? json({ detail: "this contest is not a team round" }, 404)
            : json({ detail: "down" }, 503),
      },
    });
    await page.getByRole("button", { name: "Help", exact: true }).click();
    const box = page.locator("#support-chat-title").locator("xpath=..").locator("textarea");
    await box.waitFor();
    await box.fill("My camera light is off");
    solo = true;
    await advance(page, 6);
    await page.locator(".cm-content").first().waitFor({ timeout: 30_000 });
    const after = await page.evaluate(() => ({
      open: Boolean(document.querySelector("#support-chat-title")),
      text: document.querySelector("#support-chat-title")?.parentElement?.querySelector("textarea")
        ?.value,
      banner: document.body.innerText.includes("We cannot reach the exam server"),
    }));
    await capture(page, "neutral-help-draft-survives-handover");
    const findings = [
      !after.open && "Help closed at the hand-over",
      after.text !== "My camera light is off" && `draft lost: ${JSON.stringify(after.text)}`,
      after.banner && "the room's Help shows the network banner",
    ].filter(Boolean);
    console.log(`HELP ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(after)}`);
    summary.push({ scene, findings });
    await context.close();
  }
  // At a small window the camera tile must not cover the screen's buttons.
  for (const viewport of [
    { width: 390, height: 640 },
    { width: 1024, height: 640 },
  ]) {
    const scene = `NeutralHelp/layout-${viewport.width}x${viewport.height}`;
    const { page, context } = await openScene(scene, {
      team: null,
      viewport,
      extra: { [team]: (route, json) => json({ detail: "down" }, 503) },
    });
    await page.getByRole("button", { name: "Leave workspace", exact: true }).waitFor();
    await page.waitForFunction(() => Boolean(document.querySelector("video")?.srcObject));
    await delay(500);
    const layout = await page.evaluate(() => {
      const box = (el) => el?.getBoundingClientRect();
      const tile = box(document.querySelector("#contest-camera-preview"));
      const buttons = [...document.querySelectorAll("button")]
        .filter((b) => ["Help", "Leave workspace"].includes(b.textContent.trim()))
        .map(box);
      const overlaps = (a, b) =>
        a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return {
        covered: buttons.some((b) => overlaps(tile, b)),
        buttons: buttons.length,
        tileVisible: tile.height > 0 && tile.width > 0,
      };
    });
    await capture(page, `neutral-help-layout-${viewport.width}x${viewport.height}`);
    const findings = [
      layout.covered && "the camera tile covers Help or Leave workspace",
      layout.buttons !== 2 && "Help or Leave workspace is missing",
      !layout.tileVisible && "the camera tile is not shown",
    ].filter(Boolean);
    console.log(`HELP ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(layout)}`);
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
