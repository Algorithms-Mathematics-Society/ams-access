import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { alive, expect, run, until } from "../lib/process.mjs";
import { readChanges } from "./front.mjs";

export const INSTALLED_APP = "/Applications/AMS Access.app";
const EXECUTABLE = "Contents/MacOS/ams-access";
const HELPER_MODES = ["--lockdown-watchdog", "--lockdown-restore"];

export const executableOf = (app) => path.join(app, EXECUTABLE);

/** Put a freshly built app where a person drags it. */
export async function installApp(source) {
  if (!existsSync(executableOf(source))) throw new Error(`no app at ${source}`);
  await run("rm", ["-rf", INSTALLED_APP]);
  await run("ditto", [source, INSTALLED_APP], { timeoutMs: 60_000 });
}

/** Take the app out of a disk image, as a person does. */
export async function installFromDiskImage(image) {
  const mount = mkdtempSync(path.join(tmpdir(), "ams-disk-image-"));
  const attach = ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, image];
  // A Mac that just started may say "Resource busy" to the first attempt.
  await until("the disk image opens", () => run("hdiutil", attach, { timeoutMs: 60_000 }), {
    timeoutMs: 30_000,
    everyMs: 3_000,
  });
  try {
    await installApp(path.join(mount, "AMS Access.app"));
  } finally {
    // An image that stays mounted does not change what the installed copy does.
    const detach = ["detach", "-force", mount];
    await run("hdiutil", detach, { timeoutMs: 60_000, allowFailure: true });
  }
}

/** Start the program directly, which keeps its messages and its exit code. */
export function startApp(app = INSTALLED_APP, env = {}) {
  const child = spawn(executableOf(app), [], { env: { ...process.env, ...env } });
  const started = { pid: child.pid, output: "", exitCode: undefined };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text) => (started.output += text));
  }
  child.on("exit", (code, signal) => (started.exitCode = code ?? signal));
  child.on("error", (error) => (started.exitCode = error.message));
  return started;
}

/** Rows of `ps -axo pid=,ppid=,command=`. */
export function parseProcesses(text) {
  return text
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, parent, command]) => ({ pid: Number(pid), parent: Number(parent), command }));
}

/** The app's processes, with its watchdog apart from its windows. */
export function appProcesses(processes, app = INSTALLED_APP) {
  const own = processes.filter(({ command }) => command.startsWith(executableOf(app)));
  const isHelper = ({ command }) => HELPER_MODES.some((flag) => command.includes(flag));
  return { main: own.filter((one) => !isHelper(one)), helpers: own.filter(isHelper) };
}

export async function runningApp(app = INSTALLED_APP) {
  const { stdout } = await run("ps", ["-axww", "-o", "pid=,ppid=,command="]);
  return { ...appProcesses(parseProcesses(stdout), app), all: parseProcesses(stdout) };
}

let windowReader;
let pointerProgram;
let overlayProgram;
let rivalProgram;

/** Compile a program beside this file, once: run as a script it takes seconds each time. */
export async function compile(name) {
  const program = path.join(mkdtempSync(path.join(tmpdir(), `ams-${name}-`)), name);
  const source = path.join(import.meta.dirname, `${name}.swift`);
  // The first use of the compiler on a new machine also fills its caches.
  await run("xcrun", ["swiftc", source, "-o", program], { timeoutMs: 180_000 });
  return program;
}

/** Compile the program that lists the windows. */
export async function prepareScreenState() {
  windowReader = await compile("windows");
  await screenState(); // macOS looks at a new program once, which can take a while.
}

/** Compile the program that uses the pointer, and ask macOS whether it may. */
export async function preparePointer() {
  pointerProgram = await compile("pointer");
  const { stdout } = await run(pointerProgram, ["allowed"], { timeoutMs: 15_000 });
  return JSON.parse(stdout).allowed;
}

/**
 * Real input at a place on the screen, in points: "move", "click",
 * "right-click", "back", "forward", "scroll", and "drag" to a second place.
 */
export async function pointer(action, { x, y }, to) {
  expect(pointerProgram, "the program that uses the pointer was not compiled");
  const places = [x, y, ...(to ? [to.x, to.y] : [])].map(String);
  const done = JSON.parse((await run(pointerProgram, [action, ...places])).stdout);
  const end = to ?? { x, y };
  const off = Math.max(Math.abs(done.at.x - end.x), Math.abs(done.at.y - end.y));
  expect(off <= 2, `the pointer is not where it was moved: ${JSON.stringify({ x, y, to, done })}`);
  return done;
}

/** Press and release one letter, wherever the keyboard goes. */
export async function typeLetter() {
  expect(pointerProgram, "the program that uses the pointer was not compiled");
  await run(pointerProgram, ["type"]);
}

/** Compile the program that shows a window in front of everything. */
export async function prepareOverlay() {
  overlayProgram = await compile("overlay");
}

/** An app folder: what macOS and the exam app know a program by. */
export function bundleFiles(folder, name, bundleId) {
  const contents = path.join(folder, `${name}.app`, "Contents");
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>CFBundleExecutable</key><string>${name}</string>`,
    `<key>CFBundleIdentifier</key><string>${bundleId}</string>`,
    `<key>CFBundleName</key><string>${name}</string>`,
    "<key>CFBundlePackageType</key><string>APPL</string>",
    "</dict></plist>",
  ].join("\n");
  return {
    app: path.join(folder, `${name}.app`),
    program: path.join(contents, "MacOS", name),
    info: path.join(contents, "Info.plist"),
    plist,
  };
}

/**
 * Show that window from an app with this name and id. Another folder than a new
 * temporary one is for programs that macOS keeps in a place of their own.
 */
export async function startOverlay(name, bundleId, folder) {
  expect(overlayProgram, "the program that shows a window was not compiled");
  const { app, program } = await makeApp(overlayProgram, name, bundleId, folder);
  const child = spawn(program, [], { stdio: "ignore" });
  child.on("error", () => {});
  const end = () => {
    child.kill("SIGKILL");
    rmSync(app, { recursive: true, force: true });
  };
  return { pid: child.pid, name, end };
}

/** An app folder on this disk with a compiled program in it. */
async function makeApp(compiled, name, bundleId, folder) {
  const home = folder ?? mkdtempSync(path.join(tmpdir(), "ams-overlay-"));
  const files = bundleFiles(home, name, bundleId);
  mkdirSync(path.dirname(files.program), { recursive: true });
  copyFileSync(compiled, files.program);
  writeFileSync(files.info, files.plist);
  // Signed on this Mac without an account, as a program somebody built at home.
  await run("codesign", ["--force", "--sign", "-", files.app]);
  return files;
}

/** Compile the ordinary app that takes the front. */
export async function prepareRival() {
  rivalProgram = await compile("rival");
}

/**
 * Start that app as a person does, through Launch Services, which also gives it the
 * front. `show` does the same again, like a click on its icon in the Dock.
 */
export async function startRival({ fullScreen = false } = {}) {
  expect(rivalProgram, "the app that takes the front was not compiled");
  const { app } = await makeApp(rivalProgram, "AMS Test Rival", "org.ams.system-test.rival");
  const file = path.join(path.dirname(app), "changes.jsonl");
  const changes = () => (existsSync(file) ? readChanges(readFileSync(file, "utf8")) : []);
  const show = () => run("open", [app]);
  const end = () => {
    const pid = changes()[0]?.pid;
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(path.dirname(app), { recursive: true, force: true });
  };
  await run("open", ["-n", app, "--args", file, ...(fullScreen ? ["full-screen"] : [])]);
  try {
    const { pid } = await until("the other app is up", () => changes()[0]);
    return { pid, changes, show, end };
  } catch (error) {
    end();
    throw error;
  }
}

/** Windows on screen [{pid, layer, x, y, width, height, id}], the display, the app in front. */
export async function screenState() {
  expect(windowReader, "the program that lists the windows was not compiled");
  const { stdout } = await run(windowReader, [], { timeoutMs: 15_000 });
  return JSON.parse(stdout);
}

/** Whether a window leaves no part of the display free. */
export function covers(window, display) {
  return (
    window.x <= 0 &&
    window.y <= 0 &&
    window.x + window.width >= display.width &&
    window.y + window.height >= display.height
  );
}

export function largestWindow(state, pid) {
  const own = state.windows.filter((window) => window.pid === pid);
  return own.sort((a, b) => b.width * b.height - a.width * a.height)[0];
}

export async function photographWindow(id, file) {
  await run("screencapture", ["-x", "-o", `-l${id}`, file]);
  return file;
}

export async function photographScreen(file) {
  await run("screencapture", ["-x", file], { timeoutMs: 20_000 });
}

export async function hasEnded(pid, timeoutMs = 20_000) {
  await until(`process ${pid} ends`, () => !alive(pid), { timeoutMs });
}

/** Reports of any program written after `since`. */
export function reportsSince(since, folders = reportFolders()) {
  return folders
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => readdirSync(folder, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => statSync(file).mtimeMs >= since);
}

/**
 * Crash reports of the app or its helper written after `since`. Notes about a
 * program that was only slow or busy end in .diag, .spin or .hang.
 */
export function crashReports(since, folders) {
  return reportsSince(since, folders).filter((file) =>
    /ams[-. ]access.*\.(ips|crash)$/i.test(path.basename(file))
  );
}

function reportFolders() {
  const folder = "Library/Logs/DiagnosticReports";
  return [path.join(homedir(), folder), path.join("/", folder)];
}
