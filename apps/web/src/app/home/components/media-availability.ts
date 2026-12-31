import { otherCamera } from "../../../lib/camera-replacement.ts";

/** Wait for permission without leaving a rejected side-promise or a late stream running. */
export function getUserMediaWithTimeout(
  constraints: MediaStreamConstraints,
  ms = 8000
): Promise<MediaStream> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${constraints.video ? "Camera" : "Microphone"} request timed out`));
    }, ms);
    // Promise.resolve also catches a synchronous error (e.g. no mediaDevices).
    void Promise.resolve()
      .then(() => navigator.mediaDevices.getUserMedia(constraints))
      .then(
        (stream) => {
          clearTimeout(timer);
          if (timedOut) stream.getTracks().forEach((track) => track.stop());
          else resolve(stream);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        }
      );
  });
}

/** Tracks request ownership and synchronously releases microphone resources. */
export function createMediaRequestOwner() {
  let generation = 0;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let frame: number | null = null;
  let trackCleanup: (() => void) | null = null;
  const release = (cancelFrame: (id: number) => void) => {
    trackCleanup?.();
    trackCleanup = null;
    if (frame !== null) cancelFrame(frame);
    frame = null;
    analyser = null;
    const oldContext = context;
    context = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (oldContext) void oldContext.close().catch(() => {});
  };
  return {
    begin(cancelFrame: (id: number) => void = () => {}) {
      release(cancelFrame);
      generation += 1;
      return generation;
    },
    owns(request: number) {
      return generation === request;
    },
    cancel(cancelFrame: (id: number) => void = () => {}) {
      generation += 1;
      release(cancelFrame);
    },
    setTrackCleanup(cleanup: () => void) {
      trackCleanup?.();
      trackCleanup = cleanup;
    },
    setStream(value: MediaStream) {
      stream = value;
    },
    setContext(value: AudioContext) {
      context = value;
    },
    setAnalyser(value: AnalyserNode) {
      analyser = value;
    },
    setFrame(value: number) {
      frame = value;
    },
    getAnalyser() {
      return analyser;
    },
  };
}

/** What names the microphone of the last good test in the browser's list. */
let testedMicrophone: { key: "groupId" | "deviceId"; value: string } | null = null;

/** Null without an answer. */
async function listMicrophones(): Promise<MediaDeviceInfo[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const devices = await Promise.race([
      navigator.mediaDevices.enumerateDevices(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2_000);
      }),
    ]);
    return devices?.filter(({ kind }) => kind === "audioinput") ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Call it with the track of a test that went well, while it runs. */
export async function rememberMicrophone(track: MediaStreamTrack): Promise<void> {
  const settings = track.getSettings();
  const microphones = (await listMicrophones()) ?? [];
  testedMicrophone = null;
  // The group counts most: "default" names another device once this one is pulled out.
  for (const key of ["deviceId", "groupId"] as const) {
    const value = settings[key];
    if (value && microphones.some((device) => device[key] === value))
      testedMicrophone = { key, value };
  }
}

/** True only when the browser's list shows it: without an answer, or without names, false. */
export async function testedMicrophoneGone(): Promise<boolean> {
  const microphones = await listMicrophones();
  if (!microphones) return false;
  if (microphones.length === 0) return true;
  if (!testedMicrophone) return false;
  const { key, value } = testedMicrophone;
  return microphones.every((device) => device[key] && device[key] !== value);
}

type MediaAvailability = {
  cameraAvailable: boolean;
  microphoneAvailable: boolean | null;
  /** The computer has no camera at all, as opposed to one that cannot be opened. */
  cameraMissing?: true;
};
let availabilityInFlight: { deviceId: string | null; result: Promise<MediaAvailability> } | null =
  null;

/** Share overlapping baseline/preflight probes; never cache a finished hardware check. */
export function getBrowserMediaAvailability(
  /** The camera chosen in Settings, which setup opens as long as it is there. */
  deviceId: string | null = null
): Promise<MediaAvailability> {
  if (availabilityInFlight?.deviceId === deviceId) return availabilityInFlight.result;
  // Only camera is checked here. Microphone permission belongs to its explicit
  // onboarding step (or the user-initiated Settings test). Allow
  // 30s for the candidate to answer. Release each successful stream immediately.
  const probe = async (constraints: MediaStreamConstraints): Promise<MediaAvailability> => {
    try {
      const stream = await getUserMediaWithTimeout(constraints, 30_000).catch(async (error) => {
        // As in setup, which opens another camera when the chosen one is gone.
        const chosen = deviceId && { id: deviceId, name: null };
        if (!chosen || !(await otherCamera(navigator.mediaDevices, chosen, error))) throw error;
        return getUserMediaWithTimeout({ video: true }, 30_000);
      });
      stream.getTracks().forEach((track) => track.stop());
      return { cameraAvailable: true, microphoneAvailable: null };
    } catch (error) {
      const missing = (error as { name?: string } | null)?.name === "NotFoundError";
      return {
        cameraAvailable: false,
        microphoneAvailable: null,
        ...(missing && { cameraMissing: true as const }),
      };
    }
  };
  const request = {
    deviceId,
    result: probe({ video: deviceId ? { deviceId: { exact: deviceId } } : true }).finally(() => {
      if (availabilityInFlight === request) availabilityInFlight = null;
    }),
  };
  availabilityInFlight = request;
  return request.result;
}
