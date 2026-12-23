import assert from "node:assert/strict";

/** Rendered-state coverage in a disposable browser, not native Mac acceptance.
 * Dispatching the existing stage state avoids unrelated face capture/model work.
 * Production gates and source are unchanged; all media/native calls are fixtures.
 */
export async function runMacOnboardingRecoveryScenes({ browser, base, capture, audit }) {
  const results = [];
  for (const [stage, kind] of [
    [6, "camera"],
    [9, "microphone"],
  ]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === base.origin && !url.pathname.includes("/participant/"))
          return route.continue();
        return route.abort();
      });
      await page.routeWebSocket("**/*", (socket) => socket.close());
      await page.addInitScript(() => {
        localStorage.setItem("ams_participant_token_v5", "mac-setup-ui-fixture");
        localStorage.setItem("ams_theme", "dark");
        window.__recoveryCalls = [];
        window.__recoveryUnknown = [];
        const pending = () => new Promise(() => {});
        const invoke = async (command) => {
          window.__recoveryCalls.push(command);
          if (command === "get_platform") return { os: "macos" };
          if (command === "request_macos_microphone_permission")
            throw "Microphone access was not granted. You may continue without it.";
          if (command === "relaunch_app") throw "Fixture restart refused";
          if (command === "get_lockdown_restore_status") return { pending: false, items: [] };
          if (
            [
              "unlock_desktop",
              "disable_keyboard_intercept",
              "disable_network_lockdown",
              "set_escape_blocked",
              "set_setup_open",
              "update_cancel",
            ].includes(command)
          )
            return null;
          if (command === "get_battery_status") return pending();
          window.__recoveryUnknown.push(command);
          throw Error(`Unexpected recovery fixture invoke: ${command}`);
        };
        window.__TAURI__ = {
          core: { invoke },
          event: { listen: async () => () => {} },
          window: {
            getCurrentWindow: () => ({
              setFullscreen: async () => {},
              setSimpleFullscreen: async () => {},
              setAlwaysOnTop: async () => {},
              setDecorations: async () => {},
              setResizable: async () => {},
            }),
          },
        };
        window.__TAURI_INTERNALS__ = {
          invoke,
          transformCallback: () => 1,
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        };
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: {
            getUserMedia: async () => {
              throw new DOMException("Fixture camera denied", "NotAllowedError");
            },
            enumerateDevices: async () => [],
            addEventListener() {},
            removeEventListener() {},
          },
        });
      });
      await page.goto(`${base.origin}/session/onboarding/?mode=dry-run`);
      await page
        .getByRole("button", { name: "Begin setup", exact: true })
        .waitFor({ timeout: 30_000 });
      await page.evaluate((stage) => {
        // Match the unique initial setup hook values, independent of production minification.
        const candidates = new Set();
        for (const element of document.querySelectorAll("*")) {
          const key = Object.keys(element).find((key) => key.startsWith("__reactFiber$"));
          for (let fiber = key && element[key]; fiber; fiber = fiber.return) {
            if (candidates.has(fiber)) continue;
            candidates.add(fiber);
            const hooks = [];
            for (let hook = fiber.memoizedState; hook; hook = hook.next)
              if (hook.queue?.dispatch) hooks.push(hook);
            if (
              hooks[0]?.memoizedState === false &&
              hooks[1]?.memoizedState === "skipped" &&
              hooks[2]?.memoizedState === 0
            ) {
              hooks[2].queue.dispatch(stage);
              return;
            }
          }
        }
        throw Error("Setup rendered-state fixture did not find the expected initial hooks");
      }, stage);
      const button = page.getByRole("button", { name: "Quit & reopen AMS Access", exact: true });
      await button.waitFor({ timeout: 15_000 });
      await button.scrollIntoViewIfNeeded();
      const name = `MacOnboardingRecovery-${kind}-permission`;
      await capture(page, name);
      const findings = await audit(page, "body");
      await button.click();
      await page
        .getByText(
          "AMS Access could not safely reopen. Use Exit setup or Close app, then open AMS Access again.",
          { exact: true }
        )
        .waitFor();
      const calls = await page.evaluate(() => window.__recoveryCalls);
      assert.equal(calls.filter((command) => command === "relaunch_app").length, 1);
      const restoration = calls.indexOf("get_lockdown_restore_status");
      assert(restoration >= 0 && restoration < calls.indexOf("relaunch_app"));
      assert(!calls.includes("start_secure_session"));
      assert.deepEqual(await page.evaluate(() => window.__recoveryUnknown), []);
      assert.deepEqual(errors, []);
      results.push({ scene: `MacOnboardingRecovery/${kind}`, findings });
    } finally {
      await context.close();
    }
  }
  return results;
}
