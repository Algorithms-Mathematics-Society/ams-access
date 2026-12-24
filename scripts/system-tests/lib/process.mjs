import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export { sleep };

/**
 * Run a command to its end. Rejects on a nonzero exit unless `allowFailure`,
 * and always after `timeoutMs`, so no step can wait on a hidden prompt.
 */
export function run(command, args = [], options = {}) {
  const { input, timeoutMs = 30_000, allowFailure = false, env = process.env, cwd } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, windowsHide: true });
    const output = { stdout: "", stderr: "" };
    const shown = [command, ...args].join(" ").slice(0, 200);
    // Settle at once: a program the command started may keep its output open.
    const timer = setTimeout(() => {
      const said = (output.stderr || output.stdout).trim().slice(-500);
      reject(new Error(`${shown}: no end within ${timeoutMs} ms${said && `: ${said}`}`));
      stop(child, command);
    }, timeoutMs);
    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (text) => (output[name] += text));
    }
    child.stdin.on("error", () => {}); // The command may exit without reading it.
    child.stdin.end(input);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !allowFailure) {
        reject(new Error(`${shown}: exit ${code}: ${(output.stderr || output.stdout).trim()}`));
      } else resolve({ code, ...output });
    });
  });
}

/** sudo runs as root, so only root may end it. It passes the signal on to what it runs. */
function stop(child, command) {
  if (path.basename(command) === "sudo") {
    const kill = ["-n", "/bin/kill", "-TERM", String(child.pid)];
    spawn(command, kill, { stdio: "ignore" }).on("error", () => {});
  } else child.kill("SIGKILL");
  child.stdout.destroy();
  child.stderr.destroy();
}

/**
 * Wait for `probe` to return something truthy, and return that. A probe that
 * throws counts as "not yet"; its last error is part of the timeout message.
 */
export async function until(what, probe, { timeoutMs = 15_000, everyMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
      last = "";
    } catch (error) {
      last = `: ${error.message}`;
    }
    if (Date.now() >= deadline) throw new Error(`${what}: not within ${timeoutMs} ms${last}`);
    await sleep(everyMs);
  }
}

export function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Whether a process still runs. */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
