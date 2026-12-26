/** Windows for the scenes in ../side-buttons.mjs. */
import path from "node:path";
import { run } from "../lib/process.mjs";
import {
  desktopState,
  photographScreen,
  pointer,
  pressKey,
  readState,
  startApp,
  stopAll,
} from "./windows-app.mjs";

/** The settings that a lockdown changes: LOCKED_SETTINGS of app.mjs. */
const SWITCHED_OFF = { DisableTaskMgr: 1, AppCaptureEnabled: 0, GameDVR_Enabled: 0 };

export { photographScreen as photograph, pointer, stopAll };
export const prepare = async () => {};

export async function install(setup) {
  await run(path.resolve(setup), ["/S"], { timeoutMs: 120_000 });
}
export const start = () => startApp();
/** The test program, from where it is: it uses the same data folder. */
export const startTest = (program) => startApp(path.resolve(program));

export async function windowOf({ pid }) {
  const { windows, screen } = await desktopState(pid);
  const [window] = windows.sort((a, b) => b.width * b.height - a.width * a.height);
  if (!window) throw new Error(`process ${pid} has no window`);
  return { ...window, screen };
}

/** What Windows itself says about the lock: its settings, the window, and a key. */
export async function lockState(app) {
  const { settings } = await desktopState();
  const { screen, topmost, width, height } = await windowOf(app);
  const presses = await pressKey();
  return {
    settings: Object.entries(SWITCHED_OFF).every(([name, value]) => settings[name] === value),
    window: topmost && width >= screen.width && height >= screen.height,
    keys: presses.every(({ shortcut }) => !shortcut),
  };
}

export const look = ({ pid }, { id = "", name = "" } = {}) => {
  const reveal = id ? ["-RevealId", id] : name ? ["-RevealName", name] : [];
  return readState("screen.ps1", "-AppPid", String(pid), ...reveal);
};
export const type = (text) => readState("screen.ps1", "-Type", text);
