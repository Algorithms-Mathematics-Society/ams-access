/** macOS for the scenes in ../side-buttons.mjs. */
import { alive, run, until } from "../lib/process.mjs";
import {
  compile,
  covers,
  installApp,
  installFromDiskImage,
  largestWindow,
  photographScreen,
  pointer,
  preparePointer,
  prepareScreenState,
  runningApp,
  screenState,
  startApp,
} from "./mac-app.mjs";

let reader;

export { photographScreen as photograph, pointer };

export async function prepare() {
  await prepareScreenState();
  if (!(await preparePointer())) throw new Error("this program may not use the pointer");
  reader = await compile("screen");
}

export async function stopAll() {
  const { main, helpers, all } = await runningApp();
  // The question for the password outlives the app that asked it, and covers the next one.
  const questions = all.filter(({ command }) => command.includes("install a network component"));
  // Without the permission for the keyboard the app opens System Settings. They stay open too,
  // and in front of the next app they get the presses that are meant for it.
  const settings = all.filter(({ command }) =>
    command.includes("/System Settings.app/Contents/MacOS/")
  );
  for (const { pid } of [...main, ...helpers, ...questions, ...settings])
    if (alive(pid)) process.kill(pid, "SIGKILL");
  await until("no copy runs", async () => (await runningApp()).main.length === 0);
}

export const install = installFromDiskImage;
export const start = async () => startApp();
export async function startTest(app) {
  await installApp(app);
  return startApp();
}

export async function windowOf({ pid }) {
  const state = await screenState();
  const window = largestWindow(state, pid);
  if (!window) throw new Error(`process ${pid} has no window`);
  return { ...window, screen: state.display, front: state.frontmost === pid };
}

/** The window that gets a press at this place. */
export async function windowAt({ x, y }) {
  const { windows } = await screenState();
  return windows.find(
    (one) => x >= one.x && x < one.x + one.width && y >= one.y && y < one.y + one.height
  );
}

/** What macOS itself says about the lock: the window, and the programs that guard it. */
export async function lockState(app) {
  const window = await windowOf(app);
  const { helpers, all } = await runningApp();
  const guard = `/usr/bin/caffeinate -d -i -w ${app.pid}`;
  return {
    window: covers(window, window.screen) && window.layer > 0,
    watchdog: helpers.length === 1,
    sleepGuard: all.some(({ command }) => command.startsWith(guard)),
  };
}

export async function look({ pid }, { id = "", name = "" } = {}) {
  const reveal = id || name ? ["reveal", id, name] : [];
  const { stdout } = await run(reader, [String(pid), ...reveal], { timeoutMs: 45_000 });
  return JSON.parse(stdout);
}
export const type = (text) => run(reader, ["type", text]);
