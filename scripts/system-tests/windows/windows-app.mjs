import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { alive, expect, run, until } from "../lib/process.mjs";

export const INSTALLED_PROGRAM = path.join(
  process.env.ProgramFiles ?? "C:\\Program Files",
  "AMS Access",
  "ams-access.exe"
);
/** Where the app keeps sign-in, settings and drafts. */
export const APP_DATA = path.join(process.env.LOCALAPPDATA ?? "", "com.ams.access");

/** Run one of the scripts beside this file and read its JSON. */
export async function readState(script, ...args) {
  const file = path.join(import.meta.dirname, script);
  const { stdout } = await run(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args],
    { timeoutMs: 60_000 }
  );
  return stdout.trim() ? JSON.parse(stdout) : null;
}

export const desktopState = (pid = 0) => readState("desktop-state.ps1", "-AppPid", String(pid));
/** The windows that the web view opens itself, such as a right-click menu. */
export async function webViewWindows() {
  const processes = await readState("web-view-processes.ps1");
  return processes.length ? (await desktopState(processes)).windows : [];
}
/** What Windows makes of a key that is pressed three times. */
export const pressKey = async () => (await readState("press-key.ps1")).presses;
/** One key press in whatever has the keyboard, for example "F5" or "Ctrl+R". */
export async function tapKey(name) {
  const [key, ctrl] = name.split("+").reverse();
  const code = /^F\d+$/.test(key) ? 0x6f + Number(key.slice(1)) : key.charCodeAt(0);
  await readState("tap-key.ps1", "-Key", String(code), ...(ctrl ? ["-Ctrl"] : []));
}
/** Another program is clicked over the exam so many times; how long it kept the keyboard. */
export async function takeFront(kind, examPid, times) {
  const wanted = ["-Kind", kind, "-ExamPid", String(examPid), "-Times", String(times)];
  return (await readState("take-front.ps1", ...wanted)).times;
}
/**
 * Real input from Windows at a place on the screen, in physical pixels: "move",
 * "click", "right-click", "back", "forward", "scroll", and "drag" to a second place.
 */
export async function pointer(action, { x, y }, to) {
  const target = to ? ["-ToX", String(to.x), "-ToY", String(to.y)] : [];
  const place = ["-Action", action, "-X", String(x), "-Y", String(y), ...target];
  const done = await readState("pointer.ps1", ...place);
  expect(done.taken === done.sent, `Windows refused input: ${JSON.stringify(done)}`);
  const { x: endX, y: endY } = to ?? { x, y };
  const off = Math.max(Math.abs(done.at.x - endX), Math.abs(done.at.y - endY));
  expect(off <= 2, `the pointer is not where it was moved: ${JSON.stringify({ x, y, to, done })}`);
  return done;
}
export const crashEvents = (since) => readState("crash-events.ps1", "-SinceUnixMs", String(since));
export const installedState = () => readState("installed-state.ps1");

function spawnApp(program) {
  const child = spawn(program, [], { stdio: "ignore" });
  const app = { pid: child.pid, exitCode: undefined };
  child.on("exit", (code) => (app.exitCode = code));
  child.on("error", (error) => (app.exitCode = error.message));
  return app;
}

/** Start a program once the last one has let go of the data folder they share. */
export async function startApp(program = INSTALLED_PROGRAM) {
  // Two web views share a folder only if they were started with the same options.
  const webViewEnded = async () => (await readState("web-view-processes.ps1")).length === 0;
  await until("the former web view ends", webViewEnded, { timeoutMs: 30_000 });
  return spawnApp(program);
}

/**
 * Wait for the launch screen of the program as it ships. It is watched from
 * outside: its window, and its page's first request, which is for the version.
 */
export async function launchScreen(app, api, since) {
  const window = await until("the app's window", async () => {
    const { windows } = await desktopState(app.pid);
    return windows.find(({ width, height }) => width >= 800 && height >= 600);
  });
  await until("the launch screen asks for the version", () => api.asked("/client/version", since), {
    timeoutMs: 45_000,
  });
  return window;
}

/** Start the program while it already runs. */
export const startSecondCopy = () => spawnApp(INSTALLED_PROGRAM);

/** Close the window, as a person does. */
export async function closeApp(app) {
  await run("taskkill", ["/PID", String(app.pid)]);
  await hasEnded(app);
}

export async function killApp(app) {
  await run("taskkill", ["/F", "/PID", String(app.pid)]);
  await hasEnded(app);
}

function hasEnded(app, timeoutMs = 30_000) {
  const what = `process ${app.pid} ends`;
  return until(what, () => app.exitCode !== undefined && !alive(app.pid), { timeoutMs });
}

/** Stop every copy, whoever started it. */
export function stopAll() {
  return run("taskkill", ["/F", "/T", "/IM", "ams-access.exe"], { allowFailure: true });
}

/** Photograph the screen, or a part of it: {x, y, width, height}. */
export async function photographScreen(file, part) {
  const area = part
    ? `[System.Drawing.Rectangle]::new(${part.x}, ${part.y}, ${part.width}, ${part.height})`
    : "[System.Windows.Forms.SystemInformation]::VirtualScreen";
  mkdirSync(path.dirname(file), { recursive: true });
  const script = `
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $area = ${area}
    $picture = New-Object System.Drawing.Bitmap $area.Width, $area.Height
    [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
    $picture.Save('${file.replaceAll("'", "''")}')`;
  await run("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script]);
}
