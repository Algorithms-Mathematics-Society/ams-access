import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { alive, run, until } from "../lib/process.mjs";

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
  const mount = path.join("/Volumes", `ams-system-test-${process.pid}`);
  await run("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, image], {
    timeoutMs: 90_000,
  });
  try {
    await installApp(path.join(mount, "AMS Access.app"));
  } finally {
    await run("hdiutil", ["detach", "-force", mount], { timeoutMs: 60_000 });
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

/** Windows on screen [{pid, layer, x, y, width, height, id}], the display, the app in front. */
export async function screenState() {
  const script = path.join(import.meta.dirname, "windows.swift");
  const { stdout } = await run("swift", [script], { timeoutMs: 90_000 });
  return JSON.parse(stdout);
}

export function largestWindow(state, pid) {
  const own = state.windows.filter((window) => window.pid === pid);
  return own.sort((a, b) => b.width * b.height - a.width * a.height)[0];
}

export async function photographWindow(id, file) {
  await run("screencapture", ["-x", "-o", `-l${id}`, file]);
  return file;
}

export async function hasEnded(pid, timeoutMs = 20_000) {
  await until(`process ${pid} ends`, () => !alive(pid), { timeoutMs });
}

/** Crash reports of the app or its helper written after `since`. */
export function crashReports(since, folders = reportFolders()) {
  return folders
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => readdirSync(folder).map((name) => path.join(folder, name)))
    .filter((file) => /ams[-. ]access/i.test(path.basename(file)))
    .filter((file) => statSync(file).mtimeMs >= since);
}

function reportFolders() {
  const folder = "Library/Logs/DiagnosticReports";
  return [path.join(homedir(), folder), path.join("/", folder)];
}
