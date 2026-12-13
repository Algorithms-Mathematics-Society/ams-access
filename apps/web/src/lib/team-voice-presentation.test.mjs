import { test } from "node:test";
import assert from "node:assert/strict";
import { voiceErrorAdvice, voiceStatusText } from "./team-voice-presentation.ts";

test("voice statuses explain terminal and connected states", () => {
  for (const status of [
    "idle",
    "connecting",
    "connected",
    "reconnecting",
    "unavailable",
    "closed",
    "replaced",
  ]) {
    assert.notEqual(voiceStatusText(status), status);
    assert.ok(voiceStatusText(status));
  }
  assert.match(voiceStatusText("replaced"), /another window or device/);
});
test("only denied microphones get permission advice; unknown engine details stay private", () => {
  assert.match(voiceErrorAdvice("Microphone access was denied."), /system settings/);
  for (const reason of [
    "Team voice relay is unavailable.",
    "Voice relay credentials expired.",
    "Voice connection could not be restored.",
    "private backend detail",
  ]) {
    assert.doesNotMatch(voiceErrorAdvice(reason), /microphone|system settings|private backend/);
    assert.match(voiceErrorAdvice(reason), /Retry voice/);
  }
  assert.match(voiceErrorAdvice("No microphone was found."), /Connect a microphone/);
});

test("native device problems get specific advice, not the network message", () => {
  const network = voiceErrorAdvice("private backend detail");
  for (const [reason, advice] of [
    ["No microphone was found.", /Connect a microphone/],
    ["Microphone disconnected.", /Connect a microphone/],
    ["Audio output is unavailable.", /speakers or a headset/],
    ["Audio service is unavailable.", /sound service/],
    ["Native microphone could not be changed.", /microphone setting could not be changed/],
    ["Native audio stopped.", /microphone and speakers/],
  ]) {
    assert.match(voiceErrorAdvice(reason), advice);
    assert.notEqual(voiceErrorAdvice(reason), network);
  }
});

test("routing failures explain the preserved or paused output without network advice", () => {
  for (const message of [
    "Audio output could not be restored. Playback is paused; choose an output to retry.",
    "Audio output could not be changed. Choose an available output to retry.",
  ])
    assert.equal(voiceErrorAdvice(message), message);
});

test("gain advice distinguishes requested sliders from actual playback", () => {
  for (const message of [
    "Volume change was refused. Sliders show requested levels; playback is not yet confirmed. Adjust volume to retry.",
    "Volume change is pending. Sliders show requested levels; playback is not yet confirmed.",
  ])
    assert.equal(voiceErrorAdvice(message), message);
});

test("temporary native probe failures retain retry-check guidance", () => {
  assert.equal(
    voiceErrorAdvice("Voice check could not finish. Try again."),
    "Voice check could not finish. Try again."
  );
});
