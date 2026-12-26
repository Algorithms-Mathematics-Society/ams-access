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

type MediaAvailability = { cameraAvailable: boolean; microphoneAvailable: boolean | null };
let availabilityInFlight: { deviceId: string | null; result: Promise<MediaAvailability> } | null =
  null;

/** Share overlapping baseline/preflight probes; never cache a finished hardware check. */
export function getBrowserMediaAvailability(
  /** The camera chosen in Settings, which setup opens and no other. */
  deviceId: string | null = null
): Promise<MediaAvailability> {
  if (availabilityInFlight?.deviceId === deviceId) return availabilityInFlight.result;
  // Only camera is checked here. Microphone permission belongs to its explicit
  // onboarding step (or the user-initiated Settings test). Allow
  // 30s for the candidate to answer. Release each successful stream immediately.
  const probe = async (constraints: MediaStreamConstraints) => {
    try {
      const stream = await getUserMediaWithTimeout(constraints, 30_000);
      stream.getTracks().forEach((track) => track.stop());
      return true;
    } catch {
      return false;
    }
  };
  const request = {
    deviceId,
    result: probe({ video: deviceId ? { deviceId: { exact: deviceId } } : true })
      .then((cameraAvailable) => ({ cameraAvailable, microphoneAvailable: null }))
      .finally(() => {
        if (availabilityInFlight === request) availabilityInFlight = null;
      }),
  };
  availabilityInFlight = request;
  return request.result;
}
