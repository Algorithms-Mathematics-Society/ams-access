import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { randomBytes } from "node:crypto";

/** Long enough for a slow answer, short enough to see that nothing comes. */
const ANSWER_MS = 4_000;

function answered(start, timeoutMs = ANSWER_MS) {
  return new Promise((resolve) => {
    let stop = () => {};
    const finish = (value) => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    stop = start(finish);
  });
}

/** Whether a new TCP connection is accepted. */
export function tcpAnswers(host, port, timeoutMs) {
  return answered((finish) => {
    const socket = net.connect({ host, port, family: 4 });
    socket.on("connect", () => finish(true)).on("error", () => finish(false));
    return () => socket.destroy();
  }, timeoutMs);
}

/** A connection between two programs on this Mac that stays open, here with ourselves. */
export async function openLoopback() {
  const server = net.createServer((socket) => socket.on("error", () => {}).pipe(socket));
  await new Promise((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const socket = net.connect(server.address().port, "127.0.0.1").on("error", () => {});
  return {
    answers: () =>
      answered((finish) => {
        const got = () => finish(true);
        socket.once("data", got).write("?");
        return () => socket.off("data", got);
      }),
    close: () => {
      socket.destroy();
      server.close();
    },
  };
}

/** Whether `server` answers a DNS question over UDP. */
export function dnsAnswers(server, name = `${randomBytes(6).toString("hex")}.example.com`) {
  return answered((finish) => {
    const socket = dgram.createSocket("udp4");
    const question = dnsQuestion(name);
    socket.on("message", (reply) => finish(isAnswerTo(question, reply)));
    socket.on("error", () => finish(false));
    socket.send(question, 53, server, (error) => error && finish(false));
    return () => socket.close();
  });
}

/** An address question. Any answer counts, also "no such name". */
export function dnsQuestion(name) {
  const labels = name
    .split(".")
    .map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label, "ascii")]));
  const header = Buffer.concat([randomBytes(2), Buffer.from("01000001000000000000", "hex")]);
  return Buffer.concat([header, ...labels, Buffer.from("0000010001", "hex")]);
}

export function isAnswerTo(question, reply) {
  const RESPONSE = 0x80;
  return (
    reply.length >= 12 &&
    reply.subarray(0, 2).equals(question.subarray(0, 2)) &&
    (reply[2] & RESPONSE) !== 0
  );
}

/** A TLS connection that stays open, to see what a lockdown does to it. */
export async function openConnection(host, servername) {
  const socket = tls.connect({ host, port: 443, servername, ALPNProtocols: ["http/1.1"] });
  const secure = await answered((finish) => {
    socket.once("secureConnect", () => finish(true)).on("error", () => finish(false));
    return () => {};
  });
  if (!secure) {
    socket.destroy();
    throw new Error(`no TLS connection to ${host}`);
  }
  let endedByServer = false;
  socket.once("end", () => (endedByServer = true));
  return { answers: () => sameConnectionAnswers(), close: () => socket.destroy() };

  /**
   * Whether the server still answers a request on this same connection. A
   * server that hangs up by itself is an error: it would look like a lockdown.
   */
  async function sameConnectionAnswers() {
    const answer = await answered((finish) => {
      const got = () => finish(true);
      const lost = () => finish(false);
      socket.once("data", got).once("close", lost);
      if (socket.destroyed) lost();
      else socket.write(`HEAD / HTTP/1.1\r\nHost: ${servername}\r\n\r\n`);
      return () => socket.off("data", got).off("close", lost);
    });
    if (!answer && endedByServer) throw new Error(`${host} closed the connection by itself`);
    return answer;
  }
}
