import net from "node:net";
import { fileURLToPath } from "node:url";

export const HELPER_SOCKET = "/private/var/run/ams-proctor.sock";

/** One request to the helper over its socket, in the app's protocol. */
export function askHelper(request, { socketPath = HELPER_SOCKET, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let answer = "";
    const finish = (settle, value) => {
      socket.destroy();
      settle(value);
    };
    socket.setTimeout(timeoutMs, () => finish(reject, new Error("the helper did not answer")));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("error", (error) => finish(reject, error));
    socket.on("close", () => finish(reject, new Error("the helper closed the connection")));
    socket.setEncoding("utf8").on("data", (text) => {
      answer += text;
      if (answer.includes("\n")) finish(resolve, JSON.parse(answer.split("\n")[0]));
    });
  });
}

/**
 * Run as a program: arm the lockdown and stay alive holding it, like the app
 * does during an exam. The test kills this process to stand for a crash.
 */
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const answer = await askHelper(JSON.parse(process.argv[2]));
  console.log(JSON.stringify(answer));
  if (!answer.ok) process.exit(1);
  setInterval(() => {}, 60_000);
}
