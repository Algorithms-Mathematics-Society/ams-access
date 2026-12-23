// A MediaStream for tests: Node has none.
export class FakeMediaStream {
  constructor(tracks = []) {
    this.tracks = tracks;
  }
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}
globalThis.MediaStream = FakeMediaStream;

export const cameraStream = () => new FakeMediaStream([{ kind: "video", readyState: "live" }]);
