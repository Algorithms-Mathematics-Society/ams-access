import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { dnsQuestion, isAnswerTo, tcpAnswers, openLoopback } from "./network-probe.mjs";

test("asks a well formed question for an address", () => {
  const question = dnsQuestion("ab.example");
  assert.equal(
    question.subarray(2).toString("hex"),
    "01000001000000000000" + "026162" + "076578616d706c65" + "0000010001"
  );
});

test("takes any reply to this question as an answer, and nothing else", () => {
  const question = dnsQuestion("ab.example");
  const reply = Buffer.from(question);
  assert.equal(isAnswerTo(question, reply), false, "a question is no answer");
  reply[2] |= 0x80;
  assert.equal(isAnswerTo(question, reply), true);
  reply[0] ^= 1;
  assert.equal(isAnswerTo(question, reply), false, "an answer to someone else");
  assert.equal(isAnswerTo(question, Buffer.alloc(3)), false);
});

test("tells an open port from a closed one", async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await tcpAnswers("127.0.0.1", port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await tcpAnswers("127.0.0.1", port), false);
});

test("a connection on this machine answers, again and again, until it is closed", async () => {
  const loopback = await openLoopback();
  assert.equal(await loopback.answers(), true);
  assert.equal(await loopback.answers(), true);
  loopback.close();
});
