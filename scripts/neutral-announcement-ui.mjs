// A pending announcement on the neutral entry screen (solo-round follow-up 5).
//
// The neutral screen ("Opening your contest...") waits for the team probe,
// and the contest load waits with it. An announcement (a postponement, say)
// must still reach the candidate there, and stay the same required dialog
// when the screen hands over to the room: focus held inside it, Escape never
// dismissing it (in the page or through the native rule), one
// acknowledgement sent, never shown twice, and Help waiting behind it.
import assert from "node:assert/strict";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The room hears of an announcement on its next heartbeat (every 60 s) and
// fetches it up to 10 s later: 5 s steps, with room to spare.
const ANNOUNCEMENT_STEPS = 30;

async function advance(page, times, step = 5_000) {
  for (let i = 0; i < times; i++) {
    await page.clock.runFor(step).catch(() => {});
    await delay(200);
  }
}

const state = (page) =>
  page.evaluate(() => {
    const dialog = document.querySelector("[aria-labelledby=announcement-title]");
    const help = document.querySelector("#support-chat-title");
    const helpBox = help?.getBoundingClientRect();
    return {
      screen: /Opening your contest/.test(document.body.innerText)
        ? "neutral"
        : document.querySelector(".cm-editor")
          ? "room"
          : "other",
      announcements: document.querySelectorAll("#announcement-title").length,
      focusInside: Boolean(dialog?.contains(document.activeElement)),
      help: Boolean(help && helpBox && helpBox.height > 0),
      helpDraft:
        help?.parentElement?.querySelector("textarea")?.value ??
        document.querySelector("textarea")?.value ??
        null,
      escapeBlocked: window.__escapeBlocked?.at(-1) ?? null,
    };
  });

export async function runNeutralAnnouncementScenes({ openScene, contest, session, capture }) {
  const summary = [];
  const announcement = {
    uid: "0b7c1e5a-1d2e-4f3a-9b8c-7d6e5f4a3b2c",
    title: "Start postponed by ten minutes",
    body: "Please wait at your desk. The paper opens at 10:10.",
    created_at: "2026-12-01T09:58:00Z",
    acknowledged: false,
  };
  for (const [name, viewport, theme] of [
    ["1366-dark", { width: 1366, height: 768 }, "dark"],
    ["1024-light", { width: 1024, height: 640 }, "light"],
  ]) {
    const scene = `NeutralAnnouncement/${name}`;
    let solo = false;
    // Held back until Help holds its draft: Help waits behind an announcement,
    // so one that arrived first would leave nothing to type into.
    let announced = false;
    const acks = [];
    const fetches = [];
    const heartbeat = () => ({
      uid: session,
      contest_uid: contest,
      status: "active",
      started_at: "2026-12-01T10:00:00Z",
      ended_at: null,
      violation_count: 0,
      resume_count: 0,
      server_time: "2026-12-01T10:00:00Z",
      remaining_ms: 3 * 3600_000,
      ends_at: "2026-12-01T13:00:00Z",
      phase: "running",
      ...(announced ? { announcement_revision: 1 } : {}),
    });
    const { page, context } = await openScene(scene, {
      team: null,
      viewport,
      theme,
      extra: {
        [`/contests/${contest}/team`]: (route, json) =>
          solo
            ? json({ detail: "this contest is not a team round" }, 404)
            : json({ detail: "down" }, 503),
        [`/sessions/${session}/heartbeat`]: (route, json) => json(heartbeat()),
        [`/contests/${contest}/announcements`]: (route, json) => {
          fetches.push(Date.now());
          return json(announced ? [announcement] : []);
        },
        [`/contests/${contest}/announcements/${announcement.uid}/ack`]: (route) => {
          acks.push(route.request().method());
          return route.fulfill({
            status: 204,
            headers: { "access-control-allow-origin": "*" },
          });
        },
      },
    });
    const findings = [];
    const check = (ok, message) => ok || findings.push(message);
    // Help opened first, with something typed: it waits behind the announcement.
    await page.getByRole("button", { name: "Help", exact: true }).click({ timeout: 30_000 });
    const box = page.locator("#support-chat-title").locator("xpath=..").locator("textarea");
    await box.waitFor();
    await box.fill("Is the start delayed?");
    // Record what the native Escape rule is told.
    await page.evaluate(() => {
      window.__escapeBlocked = [];
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === "set_escape_blocked") window.__escapeBlocked.push(args?.blocked);
        return invoke(command, args);
      };
    });
    announced = true;
    let s;
    for (let i = 0; i < ANNOUNCEMENT_STEPS; i++) {
      await advance(page, 1);
      s = await state(page);
      if (s.announcements) break;
    }
    check(s.screen === "neutral", `not on the neutral screen: ${s.screen}`);
    check(s.announcements === 1, `announcement on the neutral screen: ${s.announcements}`);
    check(s.focusInside, "focus is not in the announcement");
    check(!s.help, "Help is shown over the announcement");
    await capture(page, `neutral-announcement-${name}-neutral`);
    // Escape, plain or modified, never dismisses it.
    for (const key of ["Escape", "Shift+Escape", "Control+Escape", "Alt+Escape", "Meta+Escape"])
      await page.keyboard.press(key);
    await delay(300);
    s = await state(page);
    check(s.announcements === 1, "Escape dismissed the announcement on the neutral screen");
    check(
      s.escapeBlocked === true,
      `the native rule is not blocking Escape on the neutral screen: ${s.escapeBlocked}`
    );
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press(i % 2 ? "Shift+Tab" : "Tab");
      check((await state(page)).focusInside, `Tab ${i + 1} left the announcement (neutral)`);
    }
    // Hand-over to the room: the same dialog, focus still held.
    solo = true;
    for (let i = 0; i < 30 && (await state(page)).screen !== "room"; i++)
      await advance(page, 1, 2_000);
    await delay(800);
    s = await state(page);
    check(s.screen === "room", `did not reach the room: ${s.screen}`);
    check(s.announcements === 1, `announcement after the hand-over: ${s.announcements}`);
    check(s.focusInside, "focus left the announcement at the hand-over");
    check(!s.help, "Help is shown over the announcement in the room");
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      check((await state(page)).focusInside, `Tab ${i + 1} left the announcement (room)`);
    }
    await page.keyboard.press("Escape");
    await delay(300);
    s = await state(page);
    check(s.announcements === 1, "Escape dismissed the announcement in the room");
    check(
      s.escapeBlocked === true,
      `the native rule is not blocking Escape in the room: ${s.escapeBlocked}`
    );
    await capture(page, `neutral-announcement-${name}-room`);
    // One acknowledgement; never shown again; Help comes back with its draft.
    // The button counts once there was time to read.
    await advance(page, 1, 2_000);
    await page.getByRole("button", { name: "I understand", exact: true }).click();
    await delay(600);
    await advance(page, 14);
    s = await state(page);
    check(acks.length === 1, `acknowledgements sent: ${acks.length}`);
    check(s.announcements === 0, "the announcement was shown again");
    check(s.help, "Help did not come back after the acknowledgement");
    check(s.helpDraft === "Is the start delayed?", `Help draft: ${JSON.stringify(s.helpDraft)}`);
    await capture(page, `neutral-announcement-${name}-after`);
    console.log(
      `ANNOUNCEMENT ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify({ ...s, acks: acks.length, fetches: fetches.length })}`
    );
    summary.push({ scene, findings });
    await context.close();
  }
  // The camera-off warning raised on the neutral screen (review of #541,
  // 4c and 4d): one dialog across the hand-over, focus held, its own Escape;
  // under an announcement it neither takes focus nor lets Escape through.
  for (const withAnnouncement of [false, true]) {
    const scene = `NeutralAnnouncement/camera-warning${withAnnouncement ? "-under-announcement" : "-handover"}`;
    let solo = false;
    // Held back until the warning is up: a heartbeat that announced from the
    // start could put the announcement there first, on a slow machine.
    let announced = false;
    const acks = [];
    const { page, context } = await openScene(scene, {
      team: null,
      extra: {
        [`/contests/${contest}/team`]: (route, json) =>
          solo
            ? json({ detail: "this contest is not a team round" }, 404)
            : json({ detail: "down" }, 503),
        [`/sessions/${session}/heartbeat`]: (route, json) =>
          json({
            uid: session,
            contest_uid: contest,
            status: "active",
            started_at: "2026-12-01T10:00:00Z",
            ended_at: null,
            violation_count: 0,
            resume_count: 0,
            server_time: "2026-12-01T10:00:00Z",
            remaining_ms: 3 * 3600_000,
            ends_at: "2026-12-01T13:00:00Z",
            phase: "running",
            ...(announced ? { announcement_revision: 1 } : {}),
          }),
        [`/contests/${contest}/announcements`]: (route, json) =>
          json(announced ? [announcement] : []),
        [`/contests/${contest}/announcements/${announcement.uid}/ack`]: (route) => {
          acks.push(1);
          return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
        },
      },
    });
    const findings = [];
    const check = (ok, message) => ok || findings.push(message);
    const warning = () =>
      page.evaluate(() => {
        const dialog = document.querySelector("[aria-labelledby=media-toggle-warning-title]");
        const announcement = document.querySelector("[aria-labelledby=announcement-title]");
        return {
          open: Boolean(dialog),
          focusInside: Boolean(dialog?.contains(document.activeElement)),
          focusInAnnouncement: Boolean(announcement?.contains(document.activeElement)),
          announcements: document.querySelectorAll("#announcement-title").length,
          room: Boolean(document.querySelector(".cm-editor")),
          escapeBlocked: window.__escapeBlocked?.at(-1) ?? null,
        };
      });
    await page.evaluate(() => {
      window.__escapeBlocked = [];
      const invoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = (command, args) => {
        if (command === "set_escape_blocked") window.__escapeBlocked.push(args?.blocked);
        return invoke(command, args);
      };
    });
    await page.getByRole("button", { name: "Turn camera off" }).first().click({ timeout: 30_000 });
    await delay(400);
    let w = await warning();
    check(w.open && w.focusInside, `warning on the neutral screen: ${JSON.stringify(w)}`);
    if (withAnnouncement) {
      announced = true;
      for (let i = 0; i < ANNOUNCEMENT_STEPS && !(await warning()).announcements; i++)
        await advance(page, 1);
      await delay(300);
      w = await warning();
      check(
        w.announcements === 1 && w.focusInAnnouncement,
        `announcement on top: ${JSON.stringify(w)}`
      );
      check(w.escapeBlocked === true, `native Escape under the announcement: ${w.escapeBlocked}`);
      await page.keyboard.press("Escape");
      await delay(300);
      w = await warning();
      check(w.open && w.announcements === 1, "Escape closed a dialog under the announcement");
      await capture(page, "neutral-camera-warning-under-announcement");
    }
    solo = true;
    for (let i = 0; i < 30 && !(await warning()).room; i++) await advance(page, 1, 2_000);
    await delay(800);
    w = await warning();
    check(w.room, "did not reach the room");
    if (withAnnouncement) {
      check(w.focusInAnnouncement, "focus left the announcement at the hand-over");
      await advance(page, 1, 2_000);
      await page.getByRole("button", { name: "I understand", exact: true }).click();
      await delay(600);
      w = await warning();
      check(acks.length === 1, `acknowledgements: ${acks.length}`);
    }
    check(w.open && w.focusInside, `warning after the hand-over: ${JSON.stringify(w)}`);
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press(i % 2 ? "Shift+Tab" : "Tab");
      check((await warning()).focusInside, `Tab ${i + 1} left the camera warning (room)`);
    }
    await capture(
      page,
      `neutral-camera-warning-${withAnnouncement ? "after-ack" : "handover"}-room`
    );
    // A dismissible dialog: its own Escape closes it.
    await page.keyboard.press("Escape");
    await delay(400);
    check(!(await warning()).open, "Escape did not close the camera warning in the room");
    console.log(`ANNOUNCEMENT ${findings.length ? "FAIL" : "OK  "} ${scene} ${JSON.stringify(w)}`);
    summary.push({ scene, findings });
    await context.close();
  }
  const failed = summary.filter((entry) => entry.findings.length);
  assert.equal(
    failed.length,
    0,
    failed.map((entry) => `${entry.scene}: ${entry.findings.join("; ")}`).join("\n")
  );
  return summary;
}
