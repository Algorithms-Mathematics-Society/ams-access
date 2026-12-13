import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLAYBACK_STILL_BLOCKED,
  outputRetryFailure,
  voiceErrorAdvice,
  voiceNoticeText,
  voiceStatusText,
} from "./team-voice-presentation.ts";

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
    "Audio output did not respond. Playback is paused; choose Retry audio output.",
    "Audio output could not be changed. The previous output is still in use; choose another output to try again.",
  ])
    assert.equal(voiceErrorAdvice(message), message);
  // The selector already shows the confirmed output, and choosing it again
  // does nothing: the advice must not send the user there.
  assert.doesNotMatch(
    voiceErrorAdvice(
      "Audio output did not respond. Playback is paused; choose Retry audio output."
    ),
    /choose an output/i
  );
});

test("gain advice distinguishes requested sliders from actual playback", () => {
  for (const message of [
    "Volume change was refused. Sliders show requested levels; playback is not yet confirmed. Adjust volume to retry.",
    "Volume change is pending. Sliders show requested levels; playback is not yet confirmed.",
  ])
    assert.equal(voiceErrorAdvice(message), message);
});

test("the newest relevant line wins between an engine error and an action message", () => {
  const failed = "A teammate audio connection failed.";
  const output = "Audio output did not respond. Playback is paused; choose Retry audio output.";
  // No action message: the engine advice, then the projection.
  assert.equal(voiceNoticeText(null, { text: null, seen: null }, "Team status"), "Team status");
  assert.equal(
    voiceNoticeText(output, { text: null, seen: null }, "Team status"),
    voiceErrorAdvice(output)
  );
  // An action result after a lasting engine error is newer: it shows.
  assert.equal(
    voiceNoticeText(failed, { text: "That microphone could not be used.", seen: failed }, null),
    "That microphone could not be used."
  );
  // An engine error that appeared after the action message is newer: it shows.
  assert.equal(
    voiceNoticeText(output, { text: "That microphone could not be used.", seen: failed }, null),
    voiceErrorAdvice(output)
  );
  assert.equal(
    voiceNoticeText(output, { text: "That microphone could not be used.", seen: null }, null),
    voiceErrorAdvice(output)
  );
  // Once that engine error clears, the action message is still the newest.
  assert.equal(
    voiceNoticeText(null, { text: "That microphone could not be used.", seen: failed }, null),
    "That microphone could not be used."
  );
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

test("a refused play() during Retry audio output is reported as playback, with the playback advice", () => {
  assert.equal(
    outputRetryFailure(new Error("Allow audio playback to hear your team.")),
    PLAYBACK_STILL_BLOCKED
  );
  assert.equal(
    PLAYBACK_STILL_BLOCKED,
    "Playback is still blocked. Check system audio output and retry."
  );
  const output =
    "Audio output still did not respond. Check your speakers or headset, or choose another output.";
  assert.equal(
    outputRetryFailure(
      new Error("Audio output did not respond. Playback is paused; choose Retry audio output.")
    ),
    output
  );
  assert.equal(outputRetryFailure(undefined), output);
});
