import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, until } from "../lib/process.mjs";

const CONTROL_PORT = 47616;
/** What a hosted machine does not have. Staff can permit a candidate to go on without it. */
export const PERMITTED = ["camera", "microphone", "external_display", "remote_server"];

/**
 * The exam server of the Linux lab in place of the live one, for `replaceLiveApi`. It takes
 * a candidate through a whole round.
 *
 * `order` changes the round (see ControlHandler in tests/linux-e2e/e2e/internet.py) and
 * returns what the server has seen until now.
 */
export async function startExamServer({ port, host, tls }) {
  const certificate = path.join(path.dirname(tls.certificateFile), "both.pem");
  writeFileSync(certificate, `${tls.cert}\n${tls.key}`);
  const python = process.platform === "win32" ? "python" : "python3";
  const script = path.join(import.meta.dirname, "exam_server.py");
  const server = spawn(python, [script, certificate, host, String(port), String(CONTROL_PORT)], {
    windowsHide: true,
  });
  let said = "";
  for (const stream of [server.stdout, server.stderr])
    stream.setEncoding("utf8").on("data", (text) => (said = (said + text).slice(-2_000)));
  server.on("error", (error) => (said += error.message));
  await until(
    "the exam server starts",
    () => {
      expect(said.includes("ready"), said);
      return true;
    },
    { timeoutMs: 30_000 }
  );
  const order = async (change = {}) => {
    const body = JSON.stringify(change);
    const reply = await fetch(`http://127.0.0.1:${CONTROL_PORT}/`, { method: "POST", body });
    return reply.json();
  };
  await order({ waived_checks: PERMITTED });
  return { order, close: () => server.kill("SIGKILL") };
}
