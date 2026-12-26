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
  const { main, helpers } = await runningApp();
  for (const { pid } of [...main, ...helpers]) if (alive(pid)) process.kill(pid, "SIGKILL");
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
