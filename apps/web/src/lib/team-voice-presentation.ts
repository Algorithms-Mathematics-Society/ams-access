import type { TeamVoiceSnapshot } from "./team-voice-engine";

export function voiceStatusText(status: TeamVoiceSnapshot["status"]): string {
  return {
    idle: "Ready · microphone starts muted",
    connecting: "Connecting to your team…",
    connected: "In voice",
    reconnecting: "Reconnecting to your team…",
    unavailable: "Team voice is unavailable",
    closed: "Voice has ended for this round",
    replaced: "Voice moved to another window or device. This one has stopped.",
  }[status];
}

/** Only known, candidate-facing advice crosses the engine/UI boundary. */
export function voiceErrorAdvice(error: string | null): string | null {
  if (!error) return null;
  switch (error) {
    case "Microphone access was denied.":
      return "Allow microphone access in system settings, then choose Retry voice.";
    case "No microphone was found.":
    case "Microphone disconnected.":
      return "Connect a microphone, then choose Retry voice.";
    case "Microphone request timed out.":
      return "The microphone did not respond. Check the permission prompt and try again.";
    case "Microphone could not be opened.":
      return "Your microphone could not be opened. Check your audio device and try again.";
    case "Audio service is unavailable.":
      return "Your computer’s sound service is not running. Restart it or your computer, then try voice again.";
    case "Voice check could not finish. Try again.":
    case "Audio output did not respond. Playback is paused; choose Retry audio output.":
    case "Audio output could not be changed. The previous output is still in use; choose another output to try again.":
    case "Volume change was refused. Sliders show requested levels; playback is not yet confirmed. Adjust volume to retry.":
    case "Volume change is pending. Sliders show requested levels; playback is not yet confirmed.":
      return error;
    case "Audio output is unavailable.":
      return "Audio output is unavailable. Connect speakers or a headset, then try voice again.";
    case "Native microphone could not be changed.":
      return "Your microphone setting could not be changed. Check your system audio settings and try again.";
    case "Native audio stopped.":
      return "Audio on this computer stopped. Check your microphone and speakers, then choose Retry voice.";
    case "Allow audio playback to hear your team.":
      return "Audio playback is blocked. Choose Retry audio playback to hear your team.";
    case "Your sign-in has expired.":
      return "Your sign-in has expired. Sign in again, then choose Retry voice.";
    case "Team voice is not available to you.":
      return "Your account cannot join team voice for this round. Ask a proctor for help.";
    case "A teammate audio connection failed.":
      return "A teammate’s audio connection dropped. Voice keeps retrying; if it does not come back, leave and join voice again.";
    case "Voice relay credentials could not be renewed.":
    case "Voice relay credentials expired.":
    case "Team voice relay is unavailable.":
      return "The team voice service is unavailable. Choose Retry voice to reconnect.";
    default:
      return "The voice connection failed. Check your connection, then choose Retry voice.";
  }
}

/** The status line under the voice controls: the newest relevant line wins.
 *  `message` is the last local action result, with the engine error that was
 *  showing when it was set. An engine error that appeared since then is newer
 *  and replaces it; one that was already showing does not hide it. */
export function voiceNoticeText(
  error: string | null,
  message: { text: string | null; seen: string | null },
  projectionMessage: string | null
): string | null {
  const advice = voiceErrorAdvice(error);
  if (error && error !== message.seen) return advice;
  return message.text ?? advice ?? projectionMessage;
}

/** What Retry audio playback says when play() is still refused. */
export const PLAYBACK_STILL_BLOCKED =
  "Playback is still blocked. Check system audio output and retry.";

/** Why Retry audio output or Retry audio playback failed: both route a paused
 *  teammate and start the rest. A refused play() is a playback problem and
 *  gets the playback advice; anything else is the output not responding. */
export function outputRetryFailure(error: unknown): string {
  return error instanceof Error && error.message === "Allow audio playback to hear your team."
    ? PLAYBACK_STILL_BLOCKED
    : "Audio output still did not respond. Check your speakers or headset, or choose another output.";
}
