import { test } from "node:test";
import assert from "node:assert/strict";
import { createTeamVoiceSession } from "./team-voice-engine.ts";
const turn = {
  ice_servers: [{ urls: ["turn:relay.test:3478"], username: "u", credential: "c" }],
  expires_at: 3600,
};
function harness(extra = {}, moreDeps = {}) {
  let now = 0,
    next = 0;
  const timers = new Map(),
    sockets = [],
    pcs = [],
    audios = [],
    tracks = [];
  function track() {
    const t = {
      kind: "audio",
      enabled: true,
      stops: 0,
      stop() {
        this.stops++;
      },
    };
    tracks.push(t);
    return t;
  }
  const stream = (ts) => ({
    getTracks: () => ts,
    getAudioTracks: () => ts.filter((t) => t.kind === "audio"),
  });
  class PC {
    signalingState = "stable";
    connectionState = "new";
    remoteDescription = null;
    localDescription = null;
    candidates = [];
    configs = [];
    closed = false;
    constructor(config) {
      this.configs.push(config);
      pcs.push(this);
    }
    senders = [];
    addTrack(added) {
      const sender = {
        track: added,
        replaceTrack: async (next) => {
          sender.track = next;
        },
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async (p) => {
          this.parameters = p;
        },
      };
      this.senders.push(sender);
      return sender;
    }
    getSenders() {
      return this.senders;
    }
    async setLocalDescription() {
      this.localDescription = {
        type: this.remoteDescription?.type === "offer" ? "answer" : "offer",
        sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        toJSON() {
          return { type: this.type, sdp: this.sdp };
        },
      };
    }
    async setRemoteDescription(value) {
      this.remoteDescription = value;
      this.signalingState = value.type === "offer" ? "have-remote-offer" : "stable";
    }
    async addIceCandidate(value) {
      this.candidates.push(value);
    }
    setConfiguration(config) {
      this.configs.push(config);
    }
    async getStats() {
      return new Map();
    }
    close() {
      this.closed = true;
    }
  }
  const deps = {
    socket(url) {
      const s = {
        url,
        readyState: 1,
        bufferedAmount: 0,
        sent: [],
        send(raw) {
          this.sent.push(JSON.parse(raw));
          if (JSON.parse(raw).type === "ping" && this.autoPong)
            this.onmessage?.({ data: '{\"type\":\"pong\"}' });
        },
        close() {
          this.closed = true;
        },
      };
      sockets.push(s);
      return s;
    },
    rtc: (config) => new PC(config),
    audio: () => {
      const audio = {
        sinks: [],
        play: async () => {},
        pause() {},
        setSinkId: async (id) => {
          audio.sinks.push(id);
        },
      };
      audios.push(audio);
      return audio;
    },
    stream,
    now: () => now,
    random: () => 0,
    timeout(cb, ms) {
      const id = ++next;
      timers.set(id, { cb, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    fetch: async () => ({ ok: true, json: async () => turn }),
    ...moreDeps,
  };
  const session = createTeamVoiceSession({
    contestUid: "contest",
    apiBase: "https://api.test",
    token: "secret",
    acquireMicrophone: async (deviceId) => {
      const t = track();
      t.deviceId = deviceId ?? null;
      return stream([t]);
    },
    deps,
    ...extra,
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  async function tick(ms) {
    const end = now + ms;
    while (true) {
      const first = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > end) break;
      now = first[1].at;
      timers.delete(first[0]);
      first[1].cb();
      await flush();
    }
    now = end;
    await flush();
  }
  function message(value) {
    sockets.at(-1).onmessage?.({ data: JSON.stringify(value) });
  }
  async function welcome(me = "a", count = 1) {
    await session.start();
    message({
      type: "welcome",
      me,
      peers: Array.from({ length: count }, (_, i) => ({
        member_uid: `peer${i}`,
        display_name: "Peer",
      })),
      ...turn,
    });
    await flush();
  }
  return {
    session,
    timers,
    sockets,
    pcs,
    audios,
    tracks,
    stream,
    track,
    message,
    welcome,
    tick,
    flush,
  };
}
test("relay only, four peers, audio bitrate and immediate owned mute cleanup", async () => {
  const h = harness();
  await h.welcome("a", 9);
  assert.equal(h.pcs.length, 4);
  assert.equal(h.session.getSnapshot().peers.length, 4);
  for (const pc of h.pcs) {
    assert.equal(pc.configs[0].iceTransportPolicy, "relay");
    assert.equal(pc.parameters.encodings[0].maxBitrate, 32000);
  }
  assert.equal(h.tracks[0].enabled, false);
  h.session.setMuted(false);
  assert.equal(h.tracks[0].enabled, true);
  h.session.setMemberVolume("peer0", 0.3);
  assert.equal(h.session.getSnapshot().peers[0].volume, 0.3);
  h.session.stop();
  assert.equal(h.tracks[0].stops, 1);
  assert.equal(h.timers.size, 0);
  assert.ok(h.pcs.every((pc) => pc.closed));
});
test("native session uses helper media and the same bounded signaling engine", async () => {
  const calls = [];
  let onEvent;
  let stops = 0;
  let captures = 0;
  const h = harness({
    acquireMicrophone: async () => {
      captures++;
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start(listener) {
        onEvent = listener;
        return "native-1";
      },
      stop() {
        stops++;
      },
      async call(request) {
        calls.push(request);
        if (request.op === "local_description")
          return { type: request.type, sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
        return {};
      },
      async stats() {
        return 0;
      },
    }),
  });
  await h.welcome("z");
  assert.equal(captures, 0);
  assert.equal(h.pcs.length, 0);
  assert.deepEqual(calls.find((call) => call.op === "peer_create")?.ice_servers, turn.ice_servers);
  onEvent({ v: 1, event: "negotiation", session: "native-1", peer: "peer0" });
  await h.flush();
  await h.tick(100);
  assert.ok(h.sockets[0].sent.some((message) => message.kind === "offer"));
  h.message({
    type: "signal",
    from: "peer0",
    kind: "answer",
    data: {
      type: "answer",
      sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
    },
  });
  await h.flush();
  assert.ok(
    calls.some((call) => call.op === "remote_description" && call.description.type === "answer")
  );
  h.session.setMuted(false);
  h.session.setVolume(0.4);
  await h.flush();
  assert.ok(calls.some((call) => call.op === "mute" && call.muted === false));
  assert.ok(calls.some((call) => call.op === "volume" && call.volume === 0.4));
  h.session.stop();
  assert.equal(stops, 1);
});

test("native mic changes serialize and only announce acknowledged state", async () => {
  const calls = [];
  let resolveMute, rejectMute, onEvent;
  const h = harness({
    nativeVoice: () => ({
      async start(listener) {
        onEvent = listener;
        return "native-mute";
      },
      stop() {},
      async call(request) {
        if (request.op !== "mute") return {};
        calls.push(request.muted);
        return new Promise((resolve, reject) => {
          resolveMute = resolve;
          rejectMute = reject;
        });
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z", 1);
  const state = () => h.session.getSnapshot();
  const signals = () =>
    h.sockets[0].sent.map((m) => m.type).filter((type) => ["mute", "unmute"].includes(type));
  for (const target of [false, true]) {
    const previous = !target;
    h.session.setMuted(target);
    h.session.setMuted(target);
    h.session.setMuted(previous);
    assert.deepEqual(calls.splice(0), [target]);
    assert.equal(state().mutePending, true);
    assert.equal(state().muted, previous);
    const sent = signals();
    await h.tick(500);
    assert.deepEqual(signals(), sent);
    rejectMute(new Error("queue full"));
    await h.flush();
    assert.equal(state().status, "connected");
    assert.equal(state().mutePending, false);
    assert.equal(state().muted, previous);
    assert.equal(state().error, "Native microphone could not be changed.");
    await h.tick(500);
    assert.deepEqual(signals(), sent);
    h.session.setMuted(target);
    assert.deepEqual(calls.splice(0), [target]);
    resolveMute({});
    await h.flush();
    assert.equal(state().mutePending, false);
    assert.equal(state().muted, target);
    assert.equal(state().error, null);
    await h.tick(500);
    assert.deepEqual(signals(), [...sent, target ? "mute" : "unmute"]);
  }
  onEvent({ v: 1, session: "native-mute", event: "ended", peer: "peer0", reason: "sink" });
  assert.equal(state().error, "Audio output is unavailable.");
  h.session.setMuted(false);
  rejectMute(new Error("queue full"));
  await h.flush();
  assert.equal(state().error, "Native microphone could not be changed.");
  h.session.setMuted(false);
  resolveMute({});
  await h.flush();
  assert.equal(state().error, "Audio output is unavailable.");
});

test("native lower UID answers browser offers and stale peer events are ignored", async () => {
  const calls = [];
  let onEvent;
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start(listener) {
        onEvent = listener;
        return "native-low";
      },
      stop() {},
      async call(request) {
        calls.push(request);
        if (request.op === "local_description")
          return { type: request.type, sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("a");
  onEvent({ v: 1, event: "negotiation", session: "native-low", peer: "peer0" });
  await h.flush();
  assert.equal(
    calls.some((call) => call.op === "local_description" && call.type === "offer"),
    false
  );
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: {
      type: "offer",
      sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
    },
  });
  await h.flush();
  await h.tick(100);
  assert.ok(calls.some((call) => call.op === "local_description" && call.type === "answer"));
  assert.ok(h.sockets[0].sent.some((message) => message.kind === "answer"));
  h.message({ type: "peer-left", member_uid: "peer0" });
  onEvent({ v: 1, event: "state", session: "native-low", peer: "peer0", state: "failed" });
  await h.tick(60_000);
  assert.equal(h.session.getSnapshot().peers.length, 0);
  h.session.stop();
});

test("native helper receives credentialed TURN URLs from a mixed ICE list", async () => {
  const calls = [];
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start() {
        return "native-turn";
      },
      stop() {},
      async call(request) {
        calls.push(request);
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.session.start();
  h.message({
    type: "welcome",
    me: "z",
    peers: [{ member_uid: "peer0", display_name: "Peer" }],
    ice_servers: [
      { urls: ["stun:relay.test:3478"] },
      {
        urls: ["stun:relay.test:3478", "turn:relay.test:3478", "turns:relay.test:443"],
        username: "u",
        credential: "c",
      },
    ],
    expires_at: 3600,
  });
  await h.flush();
  assert.deepEqual(calls.find((call) => call.op === "peer_create")?.ice_servers, [
    { urls: ["turn:relay.test:3478", "turns:relay.test:443"], username: "u", credential: "c" },
  ]);
  h.session.stop();
});

test("native peer close failure ends the helper instead of leaving audio behind", async () => {
  let stops = 0;
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start() {
        return "native-close";
      },
      stop() {
        stops++;
      },
      async call(request) {
        if (request.op === "peer_close") throw new Error("queue rejected");
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z");
  h.message({ type: "peer-left", member_uid: "peer0" });
  await h.flush();
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(stops, 1);
});

test("late native start is stopped and never opens signaling", async () => {
  let resolveStart;
  let stops = 0;
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      start: () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      stop: () => {
        stops++;
      },
      call: async () => ({}),
      stats: async () => null,
    }),
  });
  const starting = h.session.start();
  await h.flush();
  h.session.stop();
  resolveStart("late");
  await starting;
  assert.ok(stops >= 1);
  assert.equal(h.sockets.length, 0);
});

test("native fatal event during start closes before opening signaling", async () => {
  let stops = 0;
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start(listener) {
        listener({ v: 1, event: "ended", session: "early-native" });
        return "early-native";
      },
      stop() {
        stops++;
      },
      async call() {
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.session.start();
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.session.getSnapshot().muted, true);
  assert.equal(h.sockets.length, 0);
  assert.equal(stops, 1);
});

test("native recovery is bounded and only the higher UID offers", async () => {
  for (const [uid, expectedOffers] of [
    ["z", 3],
    ["a", 0],
  ]) {
    const calls = [];
    let onEvent;
    const h = harness({
      nativeVoice: () => ({
        async start(listener) {
          onEvent = listener;
          return "native";
        },
        stop() {},
        async call(request) {
          calls.push(request);
          if (request.op === "local_description")
            return { type: request.type, sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
          return {};
        },
        async stats() {
          return null;
        },
      }),
      acquireMicrophone: async () => {
        throw new Error("browser capture used");
      },
    });
    await h.welcome(uid);
    h.sockets[0].autoPong = true;
    onEvent({ v: 1, event: "state", session: "native", peer: "peer0", state: "failed" });
    for (let attempt = 0; attempt < 3; attempt++) {
      await h.flush();
      if (uid === "z") {
        h.message({
          type: "signal",
          from: "peer0",
          kind: "answer",
          data: {
            type: "answer",
            sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
          },
        });
        await h.flush();
      }
      await h.tick(15_000);
    }
    assert.equal(
      calls.filter((call) => call.op === "local_description" && call.ice_restart).length,
      expectedOffers
    );
    assert.equal(h.session.getSnapshot().peers[0].link, "unavailable");
    h.session.stop();
  }
});

test("native reconnect creates a new helper session and restores explicit mute choice", async () => {
  const starts = [];
  const calls = [];
  const events = [];
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start(listener) {
        const session = `native-${starts.length + 1}`;
        starts.push(session);
        events.push(listener);
        return session;
      },
      stop() {},
      async call(request) {
        calls.push(request);
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z", 0);
  h.session.setMuted(false);
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  assert.deepEqual(starts, ["native-1", "native-2"]);
  assert.ok(
    calls.some((call) => call.op === "mute" && call.session === "native-2" && call.muted === false)
  );
  events[0]({ v: 1, event: "ended", session: "native-1" });
  assert.equal(h.session.getSnapshot().status, "reconnecting");
  assert.equal(h.pcs.length, 0);
});
test("a disconnect during mute cannot reopen the mic on the replacement helper", async () => {
  const calls = [];
  let acknowledge;
  let starts = 0;
  const h = harness({
    nativeVoice: () => ({
      async start() {
        return `native-${++starts}`;
      },
      stop() {},
      async call(request) {
        if (request.op !== "mute") return {};
        calls.push([request.session, request.muted]);
        if (request.muted)
          return new Promise((resolve) => {
            acknowledge = resolve;
          });
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z", 0);
  h.session.setMuted(false);
  await h.flush();
  h.session.setMuted(true);
  h.sockets[0].onclose({ code: 1006 });
  h.session.setMuted(false);
  await h.tick(2000);
  acknowledge({});
  await h.flush();
  assert.equal(starts, 2);
  assert.deepEqual(calls, [
    ["native-1", false],
    ["native-1", true],
  ]);
  assert.equal(h.session.getSnapshot().muted, true);
  assert.equal(h.session.getSnapshot().mutePending, false);
});
test("missing TURN cannot silently enable direct traffic", async () => {
  const h = harness();
  await h.session.start();
  h.message({
    type: "welcome",
    me: "a",
    peers: [],
    ice_servers: [{ urls: "stun:example.test" }],
    expires_at: 3600,
  });
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.timers.size, 0);
});
test("only 4410 ends the round; other application closes stay retryable", async () => {
  for (const [code, status] of [
    [4401, "unavailable"],
    [4403, "unavailable"],
    [4410, "closed"],
    [4411, "replaced"],
    [4499, "unavailable"],
  ]) {
    const h = harness();
    await h.welcome();
    h.sockets[0].onclose({ code });
    await h.tick(100000);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.timers.size, 0);
    assert.equal(h.session.getSnapshot().status, status);
  }
  const limited = harness();
  await limited.welcome();
  limited.sockets[0].onclose({ code: 4429 });
  await limited.tick(9999);
  assert.equal(limited.session.getSnapshot().status, "reconnecting");
  assert.equal(limited.sockets.length, 1);
  await limited.tick(1);
  assert.equal(limited.sockets.length, 2);
  limited.session.stop();
  const h = harness();
  await h.welcome();
  h.message({ type: "replaced" });
  await h.tick(100000);
  assert.equal(h.session.getSnapshot().status, "replaced");
  assert.equal(h.sockets.length, 1);
});
test("late owned acquisition is stopped after exit without resurrecting socket", async () => {
  let resolve;
  const h = harness({
    acquireMicrophone: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  const starting = h.session.start();
  await h.flush();
  h.session.stop();
  const track = h.track();
  resolve(h.stream([track]));
  await starting;
  assert.equal(track.stops, 1);
  assert.equal(h.sockets.length, 0);
});
test("permission denial is unavailable and cleans timers", async () => {
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("denied");
    },
  });
  await h.session.start();
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.timers.size, 0);
});
test("finite reconnect budget and jittered bounded delays", async () => {
  const h = harness();
  await h.welcome();
  for (let i = 0; i < 6; i++) {
    h.sockets.at(-1).onclose({ code: 1006 });
    // random() is 0 in the harness, so each retry waits exactly the 2 s floor.
    await h.tick(2000);
    h.message({ type: "welcome", me: "a", peers: [], ...turn });
    await h.flush();
  }
  h.sockets.at(-1).onclose({ code: 1006 });
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.sockets.length, 7);
  assert.equal(h.timers.size, 0);
});
test("glare ignores impolite collision; polite peer accepts offer", async () => {
  for (const me of ["a", "z"]) {
    const h = harness();
    await h.welcome(me);
    h.pcs[0].signalingState = "have-local-offer";
    h.message({
      type: "signal",
      from: "peer0",
      kind: "offer",
      data: { type: "offer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
    });
    await h.flush();
    assert.equal(Boolean(h.pcs[0].remoteDescription), me === "a");
    h.session.stop();
  }
});
test("only the higher UID sends the first browser offer", async () => {
  for (const me of ["a", "z"]) {
    const h = harness();
    await h.welcome(me);
    h.pcs[0].onnegotiationneeded();
    await h.flush();
    await h.tick(100);
    assert.equal(
      h.sockets[0].sent.some((message) => message.kind === "offer"),
      me === "z"
    );
    h.session.stop();
  }
});
test("malformed and excessive ICE/SDP cannot grow candidate queue or peers", async () => {
  const h = harness();
  await h.welcome();
  h.message({
    type: "signal",
    from: "unknown",
    kind: "offer",
    data: { type: "offer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  });
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: { type: "answer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  });
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: { type: "offer", sdp: "x".repeat(50000) },
  });
  for (let i = 0; i < 200; i++)
    h.message({
      type: "signal",
      from: "peer0",
      kind: "ice",
      data: { candidate: "candidate:test" },
    });
  await h.flush();
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: { type: "offer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
  });
  await h.flush();
  assert.ok(h.pcs[0].candidates.length <= 96);
  assert.equal(h.pcs.length, 1);
  h.session.stop();
});
test("contest capped credentials remain usable until expiry without refresh polling", async () => {
  let calls = 0;
  const h = harness({
    refreshCredentials: async () => {
      calls++;
      return turn;
    },
  });
  await h.welcome();
  h.sockets[0].autoPong = true;
  await h.tick(3540000);
  assert.equal(calls, 1);
  assert.equal(h.session.getSnapshot().status, "connected");
  await h.tick(60000);
  assert.equal(h.session.getSnapshot().status, "connected");
  await h.tick(5000);
  assert.equal(h.session.getSnapshot().status, "closed");
  assert.equal(h.timers.size, 0);
});
test("heartbeat every25 seconds and missing pong causes finite reconnect", async () => {
  const h = harness();
  await h.welcome();
  await h.tick(25000);
  assert.ok(h.sockets[0].sent.some((m) => m.type === "ping"));
  await h.tick(19000);
  assert.equal(h.sockets.length, 1);
  // The missed pong closes by 45.2 s; the reconnect follows after the 2 s floor.
  await h.tick(3200);
  assert.equal(h.sockets.length, 2);
  h.session.stop();
});

test("peer-joined replaces an existing member connection without a peer-left", async () => {
  const h = harness();
  await h.welcome();
  const old = h.pcs[0];
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Peer again" });
  await h.flush();
  assert.equal(old.closed, true);
  assert.equal(h.pcs.length, 2);
  assert.equal(h.session.getSnapshot().peers.length, 1);
  h.session.stop();
});

test("rejects video, data and multiple audio sections before RTC allocation", async () => {
  const h = harness();
  await h.welcome();
  for (const sdp of [
    "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
  ])
    h.message({ type: "signal", from: "peer0", kind: "offer", data: { type: "offer", sdp } });
  await h.flush();
  assert.equal(h.pcs[0].remoteDescription, null);
  h.session.stop();
});

test("global signaling pacer bounds four-peer ICE bursts below server rate", async () => {
  const h = harness();
  await h.welcome("a", 4);
  for (const pc of h.pcs)
    for (let i = 0; i < 100; i++)
      pc.onicecandidate({ candidate: { toJSON: () => ({ candidate: "candidate:relay" }) } });
  await h.tick(1000);
  assert.ok(h.sockets[0].sent.length <= 11);
  await h.tick(14000);
  assert.ok(h.sockets[0].sent.length <= 129);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});
test("microphone timeout releases a late owned clone", async () => {
  let resolve;
  const h = harness({
    acquireMicrophone: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  const starting = h.session.start();
  await h.flush();
  await h.tick(59999);
  assert.equal(h.session.getSnapshot().status, "connecting");
  await h.tick(1);
  assert.equal(h.session.getSnapshot().status, "unavailable");
  const track = h.track();
  resolve(h.stream([track]));
  await starting;
  assert.equal(track.stops, 1);
  assert.equal(h.sockets.length, 0);
});

test("owned microphone ending surfaces unavailable and releases the session", async () => {
  const h = harness();
  await h.welcome();
  h.tracks[0].onended();
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.tracks[0].onended, null);
  assert.equal(h.timers.size, 0);
  assert.equal(h.pcs[0].closed, true);
});

test("queued SDP and ICE cannot reach a replacement with the same member uid", async () => {
  const h = harness();
  await h.welcome();
  const old = h.pcs[0];
  old.onicecandidate({ candidate: { toJSON: () => ({ candidate: "obsolete-ice" }) } });
  old.onnegotiationneeded();
  await h.flush();
  assert.equal(h.sockets[0].sent.filter((m) => m.type === "signal").length, 0);
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Replacement" });
  await h.flush();
  h.pcs[1].onicecandidate({ candidate: { toJSON: () => ({ candidate: "replacement-ice" }) } });
  await h.tick(500);
  const signals = h.sockets[0].sent.filter((m) => m.type === "signal");
  assert.deepEqual(
    signals.map((m) => m.data.candidate),
    ["replacement-ice"]
  );
  assert.equal(old.closed, true);
  assert.equal(h.pcs[1].closed, false);
  h.session.stop();
});

test("microphone failures retain their cause without opening a voice socket", async () => {
  for (const [name, expected] of [
    ["NotAllowedError", "Microphone access was denied."],
    ["NotFoundError", "No microphone was found."],
    ["NotReadableError", "Microphone could not be opened."],
  ]) {
    const h = harness({
      acquireMicrophone: async () => {
        throw new DOMException("private detail", name);
      },
    });
    await h.session.start();
    assert.equal(h.session.getSnapshot().status, "unavailable");
    assert.equal(h.session.getSnapshot().error, expected);
    assert.equal(h.sockets.length, 0);
    h.session.stop();
  }
});

// Browser timer methods reject an arbitrary receiver. Exercise the production
// defaults: the ordinary harness replaces these and cannot catch this failure.
test("default browser timers preserve their receiver during join and teardown", async (t) => {
  const pending = new Set();
  let nextTimer = 0;
  t.mock.method(globalThis, "setTimeout", function () {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    const id = ++nextTimer;
    pending.add(id);
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", function (id) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    pending.delete(id);
  });
  let stopped = false;
  let opened = false;
  const track = {
    kind: "audio",
    enabled: true,
    stop() {
      stopped = true;
    },
  };
  const session = createTeamVoiceSession({
    contestUid: "contest",
    apiBase: "https://api.test",
    token: "test",
    acquireMicrophone: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    deps: {
      inputMeter: () => ({ read: () => null, stop() {}, resume() {} }),
      socket: () => {
        opened = true;
        return { readyState: 0, close() {} };
      },
    },
  });
  try {
    await session.start();
    assert.equal(opened, true, "join must reach signaling using the production timer defaults");
    assert.equal(session.getSnapshot().status, "connecting");
    assert.ok(pending.size > 0);
  } finally {
    session.stop();
  }
  assert.equal(stopped, true);
  assert.equal(pending.size, 0);
});

test("failed peer retries ICE three times without duplicating peers or microphone capture", async () => {
  const h = harness();
  await h.welcome();
  h.sockets[0].autoPong = true;
  const pc = h.pcs[0];
  let restarts = 0;
  pc.restartIce = () => restarts++;
  pc.connectionState = "failed";
  pc.onconnectionstatechange();
  pc.onconnectionstatechange();
  assert.equal(restarts, 1);
  assert.equal(h.session.getSnapshot().peers.length, 1);
  await h.tick(30_000);
  assert.equal(restarts, 3);
  await h.tick(15_000);
  assert.equal(restarts, 3);
  assert.equal(pc.closed, true);
  assert.equal(h.session.getSnapshot().peers[0].link, "unavailable");
  assert.equal(h.pcs.length, 1);
  assert.equal(h.tracks.length, 1);
  assert.match(h.session.getSnapshot().error, /teammate audio connection failed/);
  h.message({ type: "peer-joined", member_uid: "peer0" });
  assert.equal(h.session.getSnapshot().peers[0].link, "connecting");
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("a peer stalled before connecting enters recovery and clears it on connection", async () => {
  const h = harness();
  await h.welcome();
  h.sockets[0].autoPong = true;
  const pc = h.pcs[0];
  let restarts = 0;
  pc.restartIce = () => restarts++;
  assert.equal(h.session.getSnapshot().peers[0].link, "connecting");
  await h.tick(19_999);
  assert.equal(restarts, 0);
  await h.tick(1);
  assert.equal(restarts, 1);
  assert.equal(h.session.getSnapshot().peers[0].link, "reconnecting");
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  await h.tick(60_000);
  assert.equal(restarts, 1);
  assert.equal(h.session.getSnapshot().peers[0].link, undefined);
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("recovered peer resets its bounded retry budget and stale timers do not restart connected audio", async () => {
  const h = harness();
  await h.welcome();
  h.sockets[0].autoPong = true;
  const pc = h.pcs[0];
  let restarts = 0;
  pc.restartIce = () => restarts++;
  pc.connectionState = "failed";
  pc.onconnectionstatechange();
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  await h.tick(15_000);
  assert.equal(restarts, 1);
  pc.connectionState = "failed";
  pc.onconnectionstatechange();
  assert.equal(restarts, 2);
  await h.tick(30_000);
  assert.equal(restarts, 4);
  assert.equal(h.session.getSnapshot().peers.length, 1);
  h.session.stop();
  await h.tick(60_000);
  assert.equal(restarts, 4);
});

test("peer departure prevents its pending ICE recovery from restarting audio", async () => {
  const h = harness();
  await h.welcome();
  const pc = h.pcs[0];
  let restarts = 0;
  pc.restartIce = () => restarts++;
  pc.connectionState = "failed";
  pc.onconnectionstatechange();
  h.message({ type: "peer-left", member_uid: "peer0" });
  await h.tick(15_000);
  assert.equal(restarts, 1);
  assert.equal(pc.closed, true);
  h.session.stop();
});

test("unavailable or throwing restartIce closes only the failed peer", async () => {
  for (const unsupported of [true, false]) {
    const h = harness();
    await h.welcome("a", 2);
    const pc = h.pcs[0];
    if (!unsupported)
      pc.restartIce = () => {
        throw new Error("closed connection");
      };
    pc.connectionState = "failed";
    assert.doesNotThrow(() => pc.onconnectionstatechange());
    assert.equal(pc.closed, true);
    assert.deepEqual(
      h.session.getSnapshot().peers.map((peer) => [peer.memberUid, peer.link]),
      [
        ["peer1", "connecting"],
        ["peer0", "unavailable"],
      ]
    );
    assert.equal(h.pcs[1].closed, false);
    assert.equal(h.tracks[0].stops, 0);
    h.session.stop();
  }
});

test("remote ICE restart can exchange fresh candidates after the first 24, with a fixed lifetime cap", async () => {
  const h = harness();
  await h.welcome();
  h.sockets[0].autoPong = true;
  const pc = h.pcs[0];
  const candidate = { toJSON: () => ({ candidate: "candidate:test" }) };
  const sendCandidates = (count) => {
    for (let i = 0; i < count; i++) {
      pc.onicecandidate({ candidate });
      h.message({ type: "signal", from: "peer0", kind: "ice", data: candidate.toJSON() });
    }
  };
  sendCandidates(24);
  await h.tick(5_000);
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: { type: "offer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:restart\r\n" },
  });
  for (let i = 0; i < 20; i++) await h.flush();
  assert.match(pc.remoteDescription.sdp, /ice-ufrag:restart/);
  sendCandidates(1);
  await h.tick(5_000);
  const sentIce = () =>
    h.sockets[0].sent.filter((message) => message.type === "signal" && message.kind === "ice")
      .length;
  assert.equal(sentIce(), 25);
  assert.equal(pc.candidates.length, 25);
  pc.connectionState = "connected";
  pc.onconnectionstatechange();
  sendCandidates(100);
  for (let i = 0; i < 30; i++) await h.flush();
  await h.tick(15_000);
  assert.equal(sentIce(), 96);
  assert.equal(pc.candidates.length, 96);
  // Another restart offer cannot replenish the lifetime budget.
  h.message({
    type: "signal",
    from: "peer0",
    kind: "offer",
    data: { type: "offer", sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:again\r\n" },
  });
  await h.flush();
  sendCandidates(1);
  await h.tick(5_000);
  assert.equal(sentIce(), 96);
  assert.equal(pc.candidates.length, 96);
  h.session.stop();
});

test("native helper refusals and peer media failures stay scoped to one teammate", async () => {
  const calls = [];
  let onEvent;
  let stops = 0;
  const h = harness({
    acquireMicrophone: async () => {
      throw new Error("browser capture used");
    },
    nativeVoice: () => ({
      async start(listener) {
        onEvent = listener;
        return "native-scoped";
      },
      stop() {
        stops++;
      },
      async call(request) {
        calls.push(request);
        if (request.op === "local_description" && request.peer === "peer0")
          throw new Error("description limit");
        if (request.op === "local_description")
          return { type: request.type, sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
        return {};
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z", 2);
  onEvent({ v: 1, event: "negotiation", session: "native-scoped", peer: "peer0" });
  await h.flush();
  assert.ok(calls.some((call) => call.op === "peer_close" && call.peer === "peer0"));
  assert.equal(h.session.getSnapshot().status, "connected");
  assert.equal(h.session.getSnapshot().error, "A teammate audio connection failed.");
  onEvent({
    v: 1,
    event: "ended",
    session: "native-scoped",
    peer: "peer1",
    state: "media-failed",
    reason: "sink",
  });
  await h.flush();
  assert.ok(calls.some((call) => call.op === "peer_close" && call.peer === "peer1"));
  assert.equal(h.session.getSnapshot().status, "connected");
  assert.equal(h.session.getSnapshot().error, "Audio output is unavailable.");
  assert.equal(stops, 0);
  onEvent({ v: 1, event: "level", session: "native-scoped", level: 0.4 });
  assert.equal(h.session.getSnapshot().inputLevel, 0.4);
  onEvent({ v: 1, event: "level", session: "native-scoped", level: 7 });
  assert.equal(h.session.getSnapshot().inputLevel, 1);
  onEvent({
    v: 1,
    event: "ended",
    session: "native-scoped",
    state: "media-failed",
    reason: "no-source",
  });
  assert.equal(h.session.getSnapshot().status, "unavailable");
  assert.equal(h.session.getSnapshot().error, "Microphone disconnected.");
  assert.equal(stops, 1);
});

test("a refused volume leaves the peer on the call, and a drag sends only the last value", async () => {
  const calls = [];
  let fail = false;
  const h = harness({
    nativeVoice: () => ({
      async start() {
        return "native-1";
      },
      stop() {},
      async call(request) {
        calls.push(request);
        if (request.op === "volume" && fail) throw new Error("busy");
        if (request.op === "local_description")
          return { type: request.type, sdp: "m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
        return {};
      },
      async stats() {
        return 0;
      },
    }),
  });
  await h.welcome("z", 2);
  assert.equal(h.session.getSnapshot().peers.length, 2);

  // A volume call that the helper refuses must not take the teammate with it.
  fail = true;
  h.session.setMemberVolume("peer0", 0.2);
  await h.flush();
  assert.equal(
    h.session.getSnapshot().peers.length,
    2,
    "a refused volume removed the peer from the call"
  );
  assert.ok(h.session.getSnapshot().peers.some((p) => p.memberUid === "peer0"));

  // A slider drag: one call goes, the rest collapse into the newest value.
  fail = false;
  const before = calls.filter((call) => call.op === "volume").length;
  for (const value of [0.3, 0.4, 0.5, 0.6, 0.7]) h.session.setMemberVolume("peer0", value);
  await h.flush();
  const sent = calls.filter((call) => call.op === "volume").slice(before);
  const forPeer0 = sent.filter((call) => call.peer === "peer0");
  assert.ok(forPeer0.length <= 2, `a drag sent ${forPeer0.length} calls for one peer`);
  assert.equal(
    forPeer0.at(-1).volume,
    0.7,
    "the value that lands is the one the slider stopped at"
  );
  assert.equal(h.session.getSnapshot().peers.find((p) => p.memberUid === "peer0").volume, 0.7);
  h.session.stop();
});

test("choosing a microphone swaps the live track and keeps every peer connected", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const first = h.tracks[0];
  assert.equal(first.deviceId, null);
  assert.ok(h.pcs.every((pc) => pc.senders.every((s) => s.track === first)));

  h.session.setMuted(false);
  await h.session.setInputDevice("headset");
  await h.flush();
  const swapped = h.tracks.at(-1);
  assert.equal(swapped.deviceId, "headset");
  assert.equal(h.session.getSnapshot().inputDevice, "headset");
  // Every sender carries the new track: nobody reconnects to be heard.
  assert.ok(h.pcs.every((pc) => pc.senders.every((s) => s.track === swapped)));
  assert.equal(h.pcs.length, 2, "no peer was rebuilt");
  assert.ok(h.pcs.every((pc) => !pc.closed));
  // The old microphone is released, and the mute choice survives the swap.
  assert.equal(first.stops, 1);
  assert.equal(swapped.enabled, true);

  h.session.setMuted(true);
  assert.equal(swapped.enabled, false);
  h.session.stop();
  assert.equal(swapped.stops, 1);
});

test("a microphone that will not open leaves the call on the one that works", async () => {
  const working = {
    kind: "audio",
    enabled: true,
    stops: 0,
    stop() {
      this.stops++;
    },
  };
  const h = harness({
    acquireMicrophone: async (deviceId) => {
      if (deviceId === "gone") throw Object.assign(new Error("missing"), { name: "NotFoundError" });
      return { getTracks: () => [working], getAudioTracks: () => [working] };
    },
  });
  await h.welcome("a", 1);
  await assert.rejects(
    h.session.setInputDevice("gone"),
    /no longer available/,
    "the failure names the device, not the call"
  );
  assert.equal(h.session.getSnapshot().status, "connected", "the call stays up");
  assert.equal(h.session.getSnapshot().inputDevice, "", "the choice is not recorded");
  assert.equal(working.stops, 0, "the working microphone is not released");
  h.session.stop();
});

test("a call that refuses the new microphone on one peer puts the old one back on the rest", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const first = h.tracks[0];
  const [ok, bad] = h.pcs.map((pc) => pc.senders[0]);
  const realReplace = bad.replaceTrack;
  bad.replaceTrack = async (next) => {
    if (next !== first) throw new Error("renegotiation failed");
    return realReplace(next);
  };
  await assert.rejects(h.session.setInputDevice("headset"), /would not take that microphone/);
  assert.equal(ok.track, first, "the sender that switched got the old track back");
  assert.equal(bad.track, first);
  assert.equal(first.stops, 0, "the working microphone is kept");
  assert.equal(h.tracks.at(-1).stops, 1, "the refused microphone is released");
  assert.equal(h.session.getSnapshot().inputDevice, "");
  h.session.stop();
});

test("two quick microphone picks end on the second and never use the first", async () => {
  const h = harness();
  await h.welcome("a", 1);
  const one = h.session.setInputDevice("usb");
  const two = h.session.setInputDevice("headset");
  await Promise.all([one, two]);
  await h.flush();
  const used = h.tracks.filter((t) => t.deviceId === "usb");
  assert.ok(
    used.every((t) => t.stops > 0),
    "a skipped pick is never left open"
  );
  assert.equal(h.session.getSnapshot().inputDevice, "headset");
  const live = h.tracks.find((t) => t.deviceId === "headset");
  assert.ok(h.pcs.every((pc) => pc.senders.every((s) => s.track === live)));
  h.session.stop();
});

test("muting while the swap is pending leaves the new track matching the final mute state", async () => {
  const h = harness();
  await h.welcome("a", 1);
  h.session.setMuted(false);
  let release;
  const sender = h.pcs[0].senders[0];
  const realReplace = sender.replaceTrack;
  sender.replaceTrack = (next) =>
    new Promise((resolve) => {
      release = () => resolve(realReplace(next));
    });
  const pending = h.session.setInputDevice("headset");
  await h.flush();
  h.session.setMuted(true);
  release();
  await pending;
  const swapped = h.tracks.at(-1);
  assert.equal(swapped.deviceId, "headset");
  assert.equal(h.session.getSnapshot().muted, true);
  assert.equal(swapped.enabled, false);
  h.session.stop();
});

const volumeOf = (h, uid) => h.session.getSnapshot().peers.find((p) => p.memberUid === uid)?.volume;

test("a teammate's volume survives a rebuilt link, a rejoin and a voice reconnect", async () => {
  const h = harness();
  await h.welcome("a", 2);
  h.sockets[0].autoPong = true;
  h.session.setVolume(0.5);
  h.session.setMemberVolume("peer0", 0.4);
  assert.equal(h.audios[0].volume, 0.2);

  // The link fails for good and is rebuilt from scratch after the backoff.
  await h.tick(20_000);
  assert.equal(
    h.session.getSnapshot().peers.find((p) => p.memberUid === "peer0").link,
    "unavailable"
  );
  assert.equal(volumeOf(h, "peer0"), 0.4, "the failed row forgot the chosen volume");
  // The slider on a failed row still records the choice for the rebuilt link.
  h.session.setMemberVolume("peer0", 0.3);
  assert.equal(volumeOf(h, "peer0"), 0.3);
  await h.tick(15_000);
  assert.equal(h.pcs.length, 4);
  assert.equal(volumeOf(h, "peer0"), 0.3, "the rebuilt link reset the volume");
  assert.equal(h.audios.at(-2).volume, 0.15);
  assert.equal(volumeOf(h, "peer1"), 1);

  // The teammate's app reconnects: the server announces the same member again.
  h.message({ type: "peer-left", member_uid: "peer0" });
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Peer" });
  assert.equal(volumeOf(h, "peer0"), 0.3, "a rejoin reset the volume");
  assert.equal(h.audios.at(-1).volume, 0.15);

  // Our own socket drops and the whole room is welcomed again.
  h.sockets.at(-1).onclose({ code: 1006 });
  await h.tick(2000);
  h.message({
    type: "welcome",
    me: "a",
    peers: [{ member_uid: "peer0" }, { member_uid: "peer1" }],
    ...turn,
  });
  assert.equal(h.session.getSnapshot().status, "connected");
  assert.equal(volumeOf(h, "peer0"), 0.3, "a voice reconnect reset the volume");
  assert.equal(volumeOf(h, "peer1"), 1);
  assert.equal(h.audios.at(-2).volume, 0.15);
  assert.equal(h.audios.at(-1).volume, 0.5);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("a rebuilt native peer is created at the teammate's chosen volume", async () => {
  const calls = [];
  const h = harness({
    nativeVoice: () => {
      const session = `native-${calls.filter((call) => call === "start").length + 1}`;
      return {
        async start() {
          calls.push("start");
          return session;
        },
        stop() {},
        async call(request) {
          calls.push(request);
          return {};
        },
        async stats() {
          return null;
        },
      };
    },
  });
  await h.welcome("z", 1);
  h.session.setVolume(0.5);
  h.session.setMemberVolume("peer0", 0.4);
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "z", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  const volumes = calls.filter((call) => call.op === "volume" && call.session === "native-2");
  assert.deepEqual(
    volumes.map((call) => [call.peer, call.volume]),
    [["peer0", 0.2]]
  );
  assert.equal(volumeOf(h, "peer0"), 0.4);
  h.session.stop();
});

test("native volume: a refused first level keeps the peer, a slider touches one peer, and a stalled call cannot freeze the next session", async () => {
  const calls = [];
  let starts = 0;
  let refuse = true;
  let stall = false;
  const h = harness({
    nativeVoice: () => {
      const session = `native-${++starts}`;
      return {
        async start() {
          return session;
        },
        stop() {},
        call(request) {
          calls.push(request);
          if (request.op === "volume" && refuse) return Promise.reject(new Error("queue full"));
          // A helper that never answers: the call neither resolves nor rejects.
          if (request.op === "volume" && stall) return new Promise(() => {});
          return Promise.resolve({});
        },
        async stats() {
          return null;
        },
      };
    },
  });
  await h.welcome("z", 2);
  assert.equal(calls.filter((call) => call.op === "volume").length, 2);
  assert.deepEqual(
    h.session.getSnapshot().peers.map((p) => p.link),
    [undefined, undefined],
    "a refused first volume failed the teammate link"
  );
  // The default level is not a user change: its refusal is not advice (#525).
  assert.equal(h.session.getSnapshot().error, null);
  assert.ok(!calls.some((call) => call.op === "peer_close"));

  refuse = false;
  calls.length = 0;
  h.session.setMemberVolume("peer0", 0.6);
  await h.flush();
  assert.deepEqual(
    calls.filter((call) => call.op === "volume").map((call) => call.peer),
    ["peer0"],
    "one teammate's slider sent volume calls for the others"
  );

  stall = true;
  h.session.setMemberVolume("peer0", 0.5);
  await h.flush();
  stall = false;
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "z", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  calls.length = 0;
  h.session.setMemberVolume("peer0", 0.25);
  await h.flush();
  assert.deepEqual(
    calls.filter((call) => call.op === "volume").map((call) => [call.session, call.volume]),
    [["native-2", 0.25]],
    "a call stalled on the old helper froze this teammate's volume"
  );
  h.session.stop();
});

test("a speaker choice that lands during a reconnect is kept, and one that lands after leaving is not", async () => {
  const h = harness();
  await h.welcome();
  let landed;
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      landed = resolve;
    });
  const choice = h.session.setOutputDevice("headset");
  h.sockets[0].onclose({ code: 1006 });
  assert.equal(h.session.getSnapshot().status, "reconnecting");
  landed();
  await choice;
  assert.equal(h.session.getSnapshot().outputDevice, "headset", "the reconnect dropped the choice");
  await h.tick(2000);
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.deepEqual(h.audios.at(-1).sinks, ["headset"]);

  h.audios.at(-1).setSinkId = () =>
    new Promise((resolve) => {
      landed = resolve;
    });
  const late = h.session.setOutputDevice("speakers");
  h.session.stop();
  landed();
  await late;
  assert.equal(h.session.getSnapshot().outputDevice, "headset");
  assert.equal(h.session.getSnapshot().status, "idle");
});

test("a teammate who joins while the microphone is being swapped ends on the new microphone", async () => {
  const h = harness();
  await h.welcome("a", 1);
  let swapped;
  const sender = h.pcs[0].getSenders()[0];
  sender.replaceTrack = (next) =>
    new Promise((resolve) => {
      swapped = () => {
        sender.track = next;
        resolve();
      };
    });
  const pick = h.session.setInputDevice("headset");
  await h.flush();
  // The swap is waiting on the first peer when a second teammate arrives.
  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const joined = h.pcs[1].getSenders()[0];
  assert.equal(joined.track, h.tracks[0]);
  swapped();
  await pick;
  await h.flush();
  assert.equal(h.tracks[0].stops, 1);
  assert.equal(joined.track, h.tracks[1], "the late teammate was left on the stopped microphone");
  assert.equal(joined.track.deviceId, "headset");
  assert.equal(h.session.getSnapshot().peers.length, 2);
  h.session.stop();
});

function nativeVolumeHarness(answer = () => Promise.resolve({})) {
  const calls = [];
  const events = [];
  let starts = 0;
  const h = harness({
    nativeVoice: () => {
      const session = `native-${++starts}`;
      return {
        async start(listener) {
          events.push(listener);
          return session;
        },
        stop() {},
        call(request) {
          calls.push(request);
          return request.op === "volume" ? answer(request) : Promise.resolve({});
        },
        async stats() {
          return null;
        },
      };
    },
  });
  const volumes = () => calls.filter((call) => call.op === "volume");
  return { h, calls, events, volumes };
}

test("a refused first native volume is sent again once the peer connects, and only once", async () => {
  let refuse = false;
  const { h, calls, events, volumes } = nativeVolumeHarness(() =>
    refuse ? Promise.reject(new Error("queue full")) : Promise.resolve({})
  );
  await h.welcome("z", 1);
  h.session.setMemberVolume("peer0", 0);
  await h.flush();

  // The teammate rejoins while the helper is refusing: the remembered 0 does not land.
  refuse = true;
  calls.length = 0;
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Peer" });
  await h.flush();
  assert.deepEqual(
    volumes().map((call) => call.volume),
    [0]
  );
  assert.equal(volumeOf(h, "peer0"), 0);
  assert.equal(h.session.getSnapshot().peers[0].link, undefined);

  // Connecting is the next natural moment: the level the slider shows is sent again.
  refuse = false;
  const connected = {
    v: 1,
    event: "state",
    session: "native-1",
    peer: "peer0",
    state: "connected",
  };
  events[0](connected);
  await h.flush();
  assert.deepEqual(
    volumes().map((call) => call.volume),
    [0, 0],
    "the helper was left at its default while the slider showed the remembered level"
  );
  // Confirmed: later connects send nothing.
  events[0](connected);
  await h.flush();
  assert.equal(volumes().length, 2);

  // A refusal is repeated once per connect, never in a loop.
  refuse = true;
  h.session.setMemberVolume("peer0", 0.3);
  await h.flush();
  assert.equal(volumes().length, 3);
  events[0](connected);
  await h.tick(5000);
  assert.equal(volumes().length, 4);
  assert.ok(!calls.some((call) => call.op === "peer_close" && call !== calls[0]));
  assert.equal(h.session.getSnapshot().peers[0].link, undefined);
  h.session.stop();
});

test("a teammate set to exactly 0 is still at 0 after the link is rebuilt", async () => {
  const h = harness();
  await h.welcome("a", 1);
  h.sockets[0].autoPong = true;
  h.session.setMemberVolume("peer0", 0);
  assert.equal(h.audios[0].volume, 0);
  // No restartIce in this runtime: the link fails, then is rebuilt after the backoff.
  await h.tick(35_000);
  assert.equal(h.pcs.length, 2);
  assert.equal(volumeOf(h, "peer0"), 0, "a muted teammate came back at full volume");
  assert.equal(h.audios[1].volume, 0);
  h.session.stop();

  const native = nativeVolumeHarness();
  await native.h.welcome("z", 1);
  native.h.session.setMemberVolume("peer0", 0);
  await native.h.flush();
  native.calls.length = 0;
  native.events[0]({ v: 1, event: "ended", session: "native-1", peer: "peer0" });
  assert.equal(native.h.session.getSnapshot().peers[0].link, "unavailable");
  await native.h.tick(15_000);
  assert.equal(native.h.session.getSnapshot().peers[0].link, undefined);
  assert.equal(volumeOf(native.h, "peer0"), 0);
  assert.deepEqual(
    native.volumes().map((call) => call.volume),
    [0],
    "a muted native teammate was rebuilt at full volume"
  );
  native.h.session.stop();
});

test("a late joiner that refuses the new microphone is rebuilt, not left on the stopped one", async () => {
  const h = harness();
  await h.welcome("a", 1);
  h.sockets[0].autoPong = true;
  let swapped;
  const sender = h.pcs[0].getSenders()[0];
  sender.replaceTrack = (next) =>
    new Promise((resolve) => {
      swapped = () => {
        sender.track = next;
        resolve();
      };
    });
  const pick = h.session.setInputDevice("headset");
  await h.flush();
  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const joined = h.pcs[1].getSenders()[0];
  joined.replaceTrack = async () => {
    throw new Error("InvalidModificationError");
  };
  swapped();
  await pick;
  await h.flush();
  const late = () => h.session.getSnapshot().peers.find((p) => p.memberUid === "late");
  assert.equal(late().link, "unavailable", "the late joiner kept sending a stopped microphone");
  assert.equal(h.pcs[1].closed, true);
  assert.equal(h.session.getSnapshot().inputDevice, "headset");
  assert.equal(h.pcs[0].closed, false);
  // The rebuilt link is made from the microphone that is live now.
  await h.tick(15_000);
  assert.equal(h.pcs.length, 3);
  assert.equal(h.pcs[2].getSenders()[0].track, h.tracks[1]);
  assert.equal(late().link, "connecting");
  h.session.stop();
});

test("a native volume answered after the teammate was replaced never reaches the new peer", async () => {
  const pending = [];
  const { h, calls, volumes } = nativeVolumeHarness(
    () => new Promise((resolve) => pending.push(resolve))
  );
  await h.welcome("z", 1);
  pending.shift()();
  await h.flush();
  h.session.setMemberVolume("peer0", 0.9);
  // Still unanswered when a newer level queues behind it on the old peer.
  h.session.setMemberVolume("peer0", 0.8);
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Peer" });
  await h.flush();
  h.session.setMemberVolume("peer0", 0.2);
  await h.flush();
  calls.length = 0;
  // The old peer's call is answered last: its queued 0.8 belongs to nobody now.
  for (const answer of pending.splice(0)) answer({});
  await h.flush();
  for (const answer of pending.splice(0)) answer({});
  await h.flush();
  assert.ok(
    !volumes().some((call) => call.volume === 0.8),
    "a level queued for the replaced peer was sent to the new one"
  );
  assert.equal(volumeOf(h, "peer0"), 0.2);
  h.session.stop();
});

for (const failed of [0, 1, 2])
  test(`output transaction restores actual prior sinks when peer ${failed} refuses`, async () => {
    const h = harness();
    await h.welcome("a", 3);
    const prior = ["first", "second", "third"];
    h.audios.forEach((audio, index) => {
      audio.sinkId = prior[index];
      audio.setSinkId = async (id) => {
        if (id === "headset" && index === failed) throw new Error("gone");
        audio.sinkId = id;
      };
    });
    await assert.rejects(h.session.setOutputDevice("headset"));
    assert.deepEqual(
      h.audios.map((audio) => audio.sinkId),
      prior
    );
    assert.equal(h.session.getSnapshot().outputDevice, "");
    assert.match(h.session.getSnapshot().error, /output/i);
    h.session.stop();
  });

test("output rollback waits for every forward change and reports rollback failure", async () => {
  const h = harness();
  await h.welcome("a", 2);
  let finish;
  h.audios[0].sinkId = "old";
  h.audios[0].setSinkId = (id) => {
    if (id === "old") return Promise.reject(new Error("old device also gone"));
    return new Promise((resolve) => {
      finish = () => {
        h.audios[0].sinkId = id;
        resolve();
      };
    });
  };
  h.audios[1].setSinkId = async () => {
    throw new Error("gone");
  };
  let settled = false;
  const choice = h.session.setOutputDevice("headset").finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(choice, /restore|paused/i);
  await h.flush();
  assert.equal(settled, false, "returned before a delayed sink settled");
  finish();
  await rejected;
  assert.match(h.session.getSnapshot().error, /restore|paused/i);
  h.session.stop();
});

test("rollback failure from a departed peer cannot pause restored teammates", async () => {
  const h = harness();
  await h.welcome("a", 3);
  let rejectRollback;
  h.audios.forEach((audio, index) => {
    audio.sinkId = "old";
    audio.setSinkId = async (id) => {
      if (id === "headset" && index === 2) throw new Error("unavailable");
      if (id === "old" && index === 0)
        return new Promise((_, reject) => {
          rejectRollback = reject;
        });
      audio.sinkId = id;
    };
  });
  const choice = assert.rejects(h.session.setOutputDevice("headset"), /could not be changed/);
  await h.flush();
  h.message({ type: "peer-left", member_uid: "peer0" });
  rejectRollback(new Error("departed"));
  await choice;
  assert.doesNotMatch(h.session.getSnapshot().error, /paused/);
  assert.equal(h.audios[1].sinkId, "old");
  h.session.stop();
});

test("output choices serialize and coalesce to the latest choice", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const calls = [];
  let finish;
  h.audios.forEach((audio, index) => {
    audio.sinkId = "";
    audio.setSinkId = (id) => {
      calls.push([index, id]);
      if (index === 0 && id === "A")
        return new Promise((resolve) => {
          finish = () => {
            audio.sinkId = id;
            resolve();
          };
        });
      audio.sinkId = id;
      return Promise.resolve();
    };
  });
  const first = h.session.setOutputDevice("A");
  const skipped = h.session.setOutputDevice("B");
  const latest = h.session.setOutputDevice("");
  await h.flush();
  assert.deepEqual(calls, [
    [0, "A"],
    [1, "A"],
  ]);
  finish();
  await Promise.all([first, skipped, latest]);
  assert.deepEqual(
    h.audios.map((audio) => audio.sinkId),
    ["", ""]
  );
  assert.equal(h.session.getSnapshot().outputDevice, "");
  assert.ok(!calls.some(([, id]) => id === "B"));
  h.session.stop();
});

test("output queued latest failure restores the preceding successful choice", async () => {
  const h = harness();
  await h.welcome("a", 2);
  let finish;
  h.audios.forEach((audio, index) => {
    audio.sinkId = "";
    audio.setSinkId = (id) => {
      if (id === "B" && index === 1) return Promise.reject(new Error("gone"));
      if (id === "A" && index === 0 && !finish)
        return new Promise((resolve) => {
          finish = () => {
            audio.sinkId = id;
            resolve();
          };
        });
      audio.sinkId = id;
      return Promise.resolve();
    };
  });
  const first = h.session.setOutputDevice("A");
  const latest = assert.rejects(h.session.setOutputDevice("B"));
  finish();
  await Promise.all([first, latest]);
  assert.equal(h.session.getSnapshot().outputDevice, "A");
  assert.deepEqual(
    h.audios.map((audio) => audio.sinkId),
    ["A", "A"]
  );
  h.session.stop();
});

test("output completion after stop and restart cannot mutate the new session", async () => {
  const h = harness();
  await h.welcome();
  let finish;
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const old = h.session.setOutputDevice("stale");
  h.session.stop();
  await h.welcome();
  await h.session.setOutputDevice("current");
  finish();
  await old;
  assert.equal(h.session.getSnapshot().outputDevice, "current");
  h.session.stop();
});

test("remote audio waits for routing, and a new choice blocks playback on the older route", async () => {
  const h = harness();
  await h.welcome();
  await h.session.setOutputDevice("headset");
  h.message({ type: "peer-joined", member_uid: "late" });
  const audio = h.audios.at(-1);
  let routed;
  const played = [];
  audio.sinkId = "";
  audio.setSinkId = (id) =>
    new Promise((resolve) => {
      routed = () => {
        audio.sinkId = id;
        resolve();
      };
    });
  audio.play = async () => {
    played.push(audio.sinkId);
  };
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(audio.autoplay, false);
  assert.deepEqual(played, []);
  const next = h.session.setOutputDevice("speakers");
  routed();
  await h.flush();
  assert.deepEqual(played, []);
  routed();
  await next;
  assert.deepEqual(played, ["speakers"]);
  h.session.stop();
});

test("new peer route failure never plays default, including playback retry, and recovers explicitly", async () => {
  const h = harness();
  await h.welcome();
  await h.session.setOutputDevice("headset");
  h.message({ type: "peer-joined", member_uid: "late" });
  const audio = h.audios.at(-1);
  let plays = 0,
    refused = true;
  audio.play = async () => {
    plays++;
  };
  audio.setSinkId = async (id) => {
    if (refused) throw new Error("unplugged");
    audio.sinkId = id;
  };
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(plays, 0);
  assert.match(h.session.getSnapshot().error, /output/i);
  await assert.rejects(h.session.retryPlayback());
  assert.equal(plays, 0);
  refused = false;
  await h.session.retryPlayback();
  assert.equal(plays, 1);
  assert.equal(audio.sinkId, "headset");
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("removed peer never plays after pending routing, while unsupported default output still plays", async () => {
  const h = harness();
  await h.welcome();
  let routed,
    plays = 0;
  h.audios[0].play = async () => {
    plays++;
  };
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      routed = resolve;
    });
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  h.message({ type: "peer-left", member_uid: "peer0" });
  routed();
  await h.flush();
  assert.equal(plays, 0);
  h.message({ type: "peer-joined", member_uid: "fresh" });
  h.audios[1].setSinkId = undefined;
  h.audios[1].play = async () => {
    plays++;
  };
  h.pcs[1].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(plays, 1);
  h.session.stop();
});

test("routed playback rejection stays visible and successful retry clears it", async () => {
  const h = harness();
  await h.welcome();
  let refuse = true;
  h.audios[0].play = async () => {
    if (refuse) throw new Error("gesture");
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.match(h.session.getSnapshot().error, /playback/i);
  await assert.rejects(h.session.retryPlayback(), /playback/i);
  refuse = false;
  await h.session.retryPlayback();
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("an unanswered play promise cannot block a newer output route", async () => {
  const h = harness();
  await h.welcome();
  let finishPlay;
  h.audios[0].play = () =>
    new Promise((resolve) => {
      finishPlay = resolve;
    });
  h.audios[0].setSinkId = async (id) => {
    h.audios[0].sinkId = id;
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  const next = h.session.setOutputDevice("new-headset");
  await h.flush();
  assert.equal(h.audios[0].sinkId, "new-headset");
  finishPlay();
  await next;
  h.session.stop();
});

test("a departed peer's delayed routing failure does not roll back current peers", async () => {
  const h = harness();
  await h.welcome("a", 2);
  let refuse;
  h.audios[0].setSinkId = () =>
    new Promise((_, reject) => {
      refuse = reject;
    });
  h.audios[1].setSinkId = async (id) => {
    h.audios[1].sinkId = id;
  };
  const choice = h.session.setOutputDevice("headset");
  h.message({ type: "peer-left", member_uid: "peer0" });
  refuse(new Error("departed"));
  await choice;
  assert.equal(h.audios[1].sinkId, "headset");
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("native requested volume stays explicitly pending and refusal keeps the last acknowledged level", async () => {
  let answer = () => Promise.resolve({});
  const { h, calls } = nativeVolumeHarness((request) => answer(request));
  await h.welcome("a", 2);
  let refuse;
  answer = () =>
    new Promise((_, reject) => {
      refuse = reject;
    });
  h.session.setMemberVolume("peer0", 0);
  assert.equal(volumeOf(h, "peer0"), 0);
  assert.match(h.session.getSnapshot().error, /pending.*requested/i);
  refuse(new Error("busy"));
  await h.flush();
  assert.match(h.session.getSnapshot().error, /refused.*requested/i);
  assert.equal(h.session.getSnapshot().peers.length, 2);
  assert.equal(calls.filter((call) => call.op === "peer_close").length, 0);
  answer = () => Promise.resolve({});
  h.session.setMemberVolume("peer1", 0.5);
  await h.flush();
  assert.match(h.session.getSnapshot().error, /refused/i, "another peer cannot clear the refusal");
  h.session.setMemberVolume("peer0", 0);
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("native superseded gain failure stays pending until latest effective gain is acknowledged", async () => {
  let answer = () => Promise.resolve({});
  const { h, volumes } = nativeVolumeHarness((request) => answer(request));
  await h.welcome();
  const pending = [];
  answer = () =>
    new Promise((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  h.session.setVolume(0);
  h.session.setMemberVolume("peer0", 0.2);
  h.session.setVolume(0.5);
  assert.equal(pending.length, 1);
  pending[0].reject(new Error("busy"));
  await h.flush();
  assert.equal(pending.length, 2);
  assert.equal(volumes().at(-1).volume, 0.1);
  assert.match(h.session.getSnapshot().error, /pending/i);
  assert.doesNotMatch(h.session.getSnapshot().error, /refused/i);
  pending[1].resolve({});
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("native stale gain failures cannot affect a replacement peer or a stopped session", async () => {
  let answer = () => Promise.resolve({});
  const { h } = nativeVolumeHarness((request) => answer(request));
  await h.welcome();
  let refuse;
  answer = () =>
    new Promise((_, reject) => {
      refuse = reject;
    });
  h.session.setMemberVolume("peer0", 0);
  assert.match(h.session.getSnapshot().error, /pending/i);
  h.message({ type: "peer-left", member_uid: "peer0" });
  answer = () => Promise.resolve({});
  h.message({ type: "peer-joined", member_uid: "peer0" });
  await h.flush();
  refuse(new Error("old"));
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
  answer = () =>
    new Promise((_, reject) => {
      refuse = reject;
    });
  h.session.setVolume(0);
  h.session.stop();
  refuse(new Error("stopped"));
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
});

test("native return to acknowledged volume stays pending behind an older in-flight change", async () => {
  let answer = () => Promise.resolve({});
  const { h, volumes } = nativeVolumeHarness((request) => answer(request));
  await h.welcome();
  h.session.setMemberVolume("peer0", 0.2);
  await h.flush();
  const pending = [];
  answer = () =>
    new Promise((resolve) => {
      pending.push(resolve);
    });
  h.session.setMemberVolume("peer0", 0.8);
  h.session.setMemberVolume("peer0", 0.2);
  assert.match(h.session.getSnapshot().error, /pending/i);
  assert.equal(pending.length, 1);
  pending[0]({});
  await h.flush();
  assert.equal(volumes().at(-1).volume, 0.2);
  assert.match(h.session.getSnapshot().error, /pending/i);
  pending[1]({});
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("native refusal remains uncertain when the requested value matches an older acknowledgement", async () => {
  let answer = () => Promise.resolve({});
  const { h } = nativeVolumeHarness((request) => answer(request));
  await h.welcome();
  h.session.setMemberVolume("peer0", 0.2);
  await h.flush();
  const pending = [];
  answer = () =>
    new Promise((_, reject) => {
      pending.push(reject);
    });
  h.session.setMemberVolume("peer0", 0.8);
  h.session.setMemberVolume("peer0", 0.2);
  pending[0](new Error("response lost"));
  await h.flush();
  pending[1](new Error("response lost"));
  await h.flush();
  assert.match(h.session.getSnapshot().error, /refused.*not yet confirmed/i);
  h.session.stop();
});

test("microphone acquisition across reconnect keeps selected input on rebuilt peers", async () => {
  let resolve;
  let h;
  h = harness({
    acquireMicrophone: (id) => {
      const owned = h.stream([Object.assign(h.track(), { deviceId: id ?? null })]);
      return id
        ? new Promise((r) => {
            resolve = () => r(owned);
          })
        : Promise.resolve(owned);
    },
  });
  await h.welcome("a", 1);
  const old = h.tracks[0];
  const pick = h.session.setInputDevice("headset");
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  resolve();
  await pick;
  await h.flush();
  assert.equal(h.session.getSnapshot().inputDevice, "headset");
  assert.equal(h.pcs.at(-1).senders[0].track, h.tracks[1]);
  assert.equal(old.stops, 1);
  assert.equal(h.tracks[1].stops, 0);
  h.session.stop();
});
test("microphone replacement across reconnect ignores retired peer failures and updates new peers", async () => {
  const h = harness();
  await h.welcome("a", 1);
  let reject;
  h.pcs[0].senders[0].replaceTrack = () =>
    new Promise((_, r) => {
      reject = r;
    });
  const pick = h.session.setInputDevice("headset");
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  reject(new Error("retired sender"));
  await pick;
  await h.flush();
  assert.equal(h.session.getSnapshot().inputDevice, "headset");
  assert.equal(h.pcs.at(-1).senders[0].track, h.tracks[1]);
  assert.equal(h.tracks[1].stops, 0);
  h.session.stop();
});
test("stopped microphone acquisition cannot overwrite a restarted session or block a new pick", async () => {
  let resolve, h;
  h = harness({
    acquireMicrophone: (id) => {
      const owned = h.stream([Object.assign(h.track(), { deviceId: id ?? null })]);
      return id === "old"
        ? new Promise((r) => {
            resolve = () => r(owned);
          })
        : Promise.resolve(owned);
    },
  });
  await h.welcome();
  const old = h.session.setInputDevice("old");
  await h.flush();
  h.session.stop();
  await h.welcome();
  const fresh = h.session.setInputDevice("new");
  await h.flush();
  assert.equal(
    h.session.getSnapshot().inputDevice,
    "new",
    "old capture must not block fresh lifetime"
  );
  resolve();
  await old;
  await fresh;
  assert.equal(h.session.getSnapshot().inputDevice, "new");
  assert.equal(h.tracks.find((t) => t.deviceId === "old").stops, 1);
  h.session.stop();
});
test("a newer microphone pick supersedes an already pending acquisition", async () => {
  let resolve, h;
  h = harness({
    acquireMicrophone: (id) => {
      const owned = h.stream([Object.assign(h.track(), { deviceId: id ?? null })]);
      return id === "old"
        ? new Promise((r) => {
            resolve = () => r(owned);
          })
        : Promise.resolve(owned);
    },
  });
  await h.welcome();
  const old = h.session.setInputDevice("old");
  await h.flush();
  const seen = [];
  const off = h.session.subscribe((s) => seen.push(s.inputDevice));
  const fresh = h.session.setInputDevice("new");
  resolve();
  await old;
  await fresh;
  assert.equal(seen.includes("old"), false);
  assert.equal(h.session.getSnapshot().inputDevice, "new");
  off();
  h.session.stop();
});
test("initial capture resolving after explicit selection cannot overwrite its owned stream", async () => {
  let resolve, h;
  h = harness({
    acquireMicrophone: (id) => {
      const owned = h.stream([Object.assign(h.track(), { deviceId: id ?? null })]);
      return !id
        ? new Promise((r) => {
            resolve = () => r(owned);
          })
        : Promise.resolve(owned);
    },
  });
  const start = h.session.start();
  await h.flush();
  await h.session.setInputDevice("headset");
  resolve();
  await start;
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  assert.equal(h.pcs[0].senders[0].track.deviceId, "headset");
  assert.equal(h.tracks[0].stops, 1);
  h.session.stop();
});

test("a superseded microphone acquisition failure does not reject a newer selection", async () => {
  let reject, h;
  h = harness({
    acquireMicrophone: (id) =>
      id === "old"
        ? new Promise((_, r) => {
            reject = r;
          })
        : Promise.resolve(h.stream([Object.assign(h.track(), { deviceId: id ?? null })])),
  });
  await h.welcome();
  const old = h.session.setInputDevice("old");
  await h.flush();
  const fresh = h.session.setInputDevice("new");
  reject(new Error("stale device failure"));
  await old;
  await fresh;
  assert.equal(h.session.getSnapshot().inputDevice, "new");
  h.session.stop();
});
test("a stopped sender replacement cannot interfere with a restarted microphone", async () => {
  const h = harness();
  await h.welcome();
  let release;
  const sender = h.pcs[0].senders[0];
  sender.replaceTrack = (track) =>
    new Promise((r) => {
      release = () => {
        sender.track = track;
        r();
      };
    });
  const old = h.session.setInputDevice("old");
  await h.flush();
  h.session.stop();
  await h.welcome();
  await h.session.setInputDevice("new");
  release();
  await old;
  assert.equal(h.session.getSnapshot().inputDevice, "new");
  assert.equal(h.pcs.at(-1).senders[0].track.deviceId, "new");
  assert.equal(h.tracks.find((t) => t.deviceId === "old").stops, 1);
  h.session.stop();
});

test("late initial capture rejection does not discard an already selected microphone", async () => {
  let reject, h;
  h = harness({
    acquireMicrophone: (id) =>
      !id
        ? new Promise((_, r) => {
            reject = r;
          })
        : Promise.resolve(h.stream([Object.assign(h.track(), { deviceId: id })])),
  });
  const start = h.session.start();
  await h.flush();
  await h.session.setInputDevice("headset");
  reject(new Error("default unavailable"));
  await start;
  assert.equal(h.session.getSnapshot().status, "connecting");
  assert.equal(h.sockets.length, 1);
  assert.equal(h.tracks[0].stops, 0);
  h.session.stop();
});

function playingPair(h) {
  const plays = h.audios.map(() => 0);
  h.audios.forEach((audio, index) => {
    audio.sinkId = "";
    audio.play = async () => {
      plays[index]++;
    };
  });
  h.pcs.forEach((pc) => pc.ontrack({ track: { kind: "audio" }, streams: [h.stream([])] }));
  return plays;
}

test("a speaker switch that never answers is given up: the call keeps playing and a later choice works", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const plays = playingPair(h);
  await h.flush();
  assert.deepEqual(plays, [1, 1]);
  h.audios.forEach((audio, index) => {
    audio.setSinkId = (id) => {
      if (id === "hung" && index === 0) return new Promise(() => {});
      audio.sinkId = id;
      return Promise.resolve();
    };
  });
  let outcome;
  void h.session.setOutputDevice("hung").then(
    () => (outcome = "resolved"),
    (error) => (outcome = error.message)
  );
  await h.tick(4999);
  assert.equal(outcome, undefined);
  await h.tick(1);
  assert.match(String(outcome), /could not be changed/, "a hung switch never settled");
  const snapshot = h.session.getSnapshot();
  assert.match(snapshot.error, /could not be changed/);
  assert.equal(snapshot.outputDevice, "");
  assert.deepEqual(
    h.audios.map((audio) => audio.sinkId),
    ["", ""]
  );
  assert.deepEqual(plays, [2, 2], "the call stayed paused after the switch was given up");
  await h.session.setOutputDevice("speakers");
  assert.equal(h.session.getSnapshot().outputDevice, "speakers");
  assert.equal(h.session.getSnapshot().error, null);
  assert.deepEqual(
    h.audios.map((audio) => audio.sinkId),
    ["speakers", "speakers"]
  );
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("a hung rollback is bounded too and leaves playback paused with its advice", async () => {
  const h = harness();
  await h.welcome("a", 2);
  playingPair(h);
  await h.flush();
  h.audios.forEach((audio, index) => {
    audio.setSinkId = (id) => {
      if (id === "headset" && index === 1) return Promise.reject(new Error("gone"));
      if (id === "" && index === 0) return new Promise(() => {});
      audio.sinkId = id;
      return Promise.resolve();
    };
  });
  let outcome;
  void h.session.setOutputDevice("headset").catch((error) => (outcome = error.message));
  await h.flush();
  await h.tick(4999);
  assert.equal(outcome, undefined);
  await h.tick(1);
  assert.match(String(outcome), /paused/);
  assert.match(h.session.getSnapshot().error, /paused/);
  h.session.stop();
});

test("a reconnect lets go of a switch that never answers", async () => {
  const h = harness();
  await h.welcome();
  h.audios[0].setSinkId = () => new Promise(() => {});
  void h.session.setOutputDevice("hung");
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  let plays = 0;
  h.audios.at(-1).play = async () => {
    plays++;
  };
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(plays, 1, "the rebuilt teammate never played");
  let settled = false;
  void h.session.setOutputDevice("").then(() => (settled = true));
  await h.flush();
  assert.equal(settled, true, "a choice after the reconnect waited on the dead switch");
  // The dead switch answering nobody is not a confirmed route.
  await h.tick(5000);
  assert.equal(h.session.getSnapshot().outputDevice, "");
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("a dead switch the reconnect let go of is not applied by itself after its timeout", async () => {
  const h = harness();
  await h.welcome();
  h.audios[0].setSinkId = () => new Promise(() => {});
  void h.session.setOutputDevice("hung");
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.tick(6000);
  assert.equal(h.session.getSnapshot().outputDevice, "", "a switch nobody answered was kept");
  h.session.stop();
});

test("a switch the reconnect let go of cannot land over a newer choice", async () => {
  const h = harness();
  await h.welcome();
  let landed;
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      landed = resolve;
    });
  void h.session.setOutputDevice("old");
  await h.flush();
  h.sockets[0].onclose({ code: 1006 });
  await h.session.setOutputDevice("new");
  landed();
  await h.flush();
  assert.equal(h.session.getSnapshot().outputDevice, "new");
  h.session.stop();
});

test("a timed-out switch that answers late is not left over the newer route", async () => {
  const h = harness();
  await h.welcome();
  playingPair(h);
  await h.flush();
  let late;
  const calls = [];
  h.audios[0].setSinkId = (id) => {
    calls.push(id);
    if (id === "hung")
      return new Promise((resolve) => {
        late = () => {
          h.audios[0].sinkId = id;
          resolve();
        };
      });
    h.audios[0].sinkId = id;
    return Promise.resolve();
  };
  void h.session.setOutputDevice("hung").catch(() => {});
  await h.tick(5000);
  await h.session.setOutputDevice("speakers");
  late();
  await h.flush();
  assert.equal(h.session.getSnapshot().outputDevice, "speakers");
  assert.equal(h.session.getSnapshot().error, null);
  assert.equal(
    h.audios[0].sinkId,
    "speakers",
    "the late answer moved the teammate off the shown output"
  );
  assert.deepEqual(calls, ["hung", "speakers", "speakers"]);
  h.session.stop();
});

test("a switch still pending at Leave cannot land in the next session, even without a newer choice", async () => {
  const h = harness();
  await h.welcome();
  let landed;
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      landed = resolve;
    });
  void h.session.setOutputDevice("stale");
  await h.flush();
  h.session.stop();
  await h.welcome();
  landed();
  await h.flush();
  assert.equal(h.session.getSnapshot().outputDevice, "");
  h.session.stop();
});

test("a switch still pending at Leave cannot free the next session's queue", async () => {
  const h = harness();
  await h.welcome();
  let landed;
  h.audios[0].setSinkId = () =>
    new Promise((resolve) => {
      landed = resolve;
    });
  void h.session.setOutputDevice("stale");
  await h.flush();
  h.session.stop();
  await h.welcome("a", 2);
  const [first, second] = h.audios.slice(-2);
  const calls = [];
  let finishA;
  first.setSinkId = (id) => {
    calls.push(id);
    if (id === "A")
      return new Promise((resolve) => {
        finishA = () => {
          first.sinkId = id;
          resolve();
        };
      });
    first.sinkId = id;
    return Promise.resolve();
  };
  second.setSinkId = async (id) => {
    if (id === "A") throw new Error("gone");
    second.sinkId = id;
  };
  const a = h.session.setOutputDevice("A").catch(() => {});
  const b = h.session.setOutputDevice("B");
  await h.flush();
  // The old session's switch answers while A is still running.
  landed();
  await h.flush();
  finishA();
  await Promise.all([a, b]);
  await h.flush();
  // One at a time: A fails and is rolled back, then B lands on both.
  assert.deepEqual(calls, ["A", "", "B"], "two output transactions ran at once");
  assert.equal(h.session.getSnapshot().outputDevice, "B");
  assert.equal(first.sinkId, "B");
  h.session.stop();
});

function countingAudio(audio) {
  const log = { plays: 0, pauses: 0, sinks: [] };
  audio.play = async () => {
    log.plays++;
  };
  audio.pause = () => {
    log.pauses++;
  };
  audio.setSinkId = async (id) => {
    log.sinks.push(id);
    audio.sinkId = id;
  };
  return log;
}

test("a teammate who joins is routed and started alone: everyone already playing is left alone", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const logs = h.audios.map(countingAudio);
  await h.session.setOutputDevice("headset");
  h.pcs.forEach((pc) => pc.ontrack({ track: { kind: "audio" }, streams: [h.stream([])] }));
  await h.flush();
  assert.deepEqual(
    logs.map((log) => log.plays),
    [1, 1]
  );
  const before = logs.map((log) => ({ pauses: log.pauses, sinks: log.sinks.length }));

  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const late = countingAudio(h.audios.at(-1));
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.deepEqual(late.sinks, ["headset"]);
  assert.equal(late.plays, 1);
  assert.deepEqual(
    logs.map((log) => ({ pauses: log.pauses, sinks: log.sinks.length })),
    before,
    "a joiner paused or re-routed teammates who were already playing"
  );

  // A joiner whose device refuses is paused alone; nobody is rolled back.
  h.message({ type: "peer-joined", member_uid: "broken", display_name: "Broken" });
  const broken = h.audios.at(-1);
  let brokenPlays = 0;
  broken.play = async () => {
    brokenPlays++;
  };
  broken.setSinkId = async () => {
    throw new Error("gone");
  };
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(brokenPlays, 0);
  assert.match(h.session.getSnapshot().error, /output/i);
  assert.equal(h.session.getSnapshot().outputDevice, "headset");
  assert.deepEqual(
    logs.map((log) => ({ pauses: log.pauses, sinks: log.sinks.length })),
    before,
    "one joiner's failed route touched the others"
  );
  h.session.stop();
});

test("a rebuilt teammate link is routed alone", async () => {
  const h = harness();
  await h.welcome("a", 2);
  h.sockets[0].autoPong = true;
  const logs = h.audios.map(countingAudio);
  await h.session.setOutputDevice("headset");
  h.pcs[1].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  const before = { pauses: logs[1].pauses, sinks: logs[1].sinks.length };
  // peer0 fails (no restartIce in this runtime) and is rebuilt after the backoff.
  h.pcs[0].connectionState = "failed";
  h.pcs[0].onconnectionstatechange();
  await h.tick(15_000);
  assert.equal(h.pcs.length, 3);
  const rebuilt = countingAudio(h.audios.at(-1));
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.deepEqual(rebuilt.sinks, ["headset"]);
  assert.equal(rebuilt.plays, 1);
  assert.deepEqual({ pauses: logs[1].pauses, sinks: logs[1].sinks.length }, before);
  h.session.stop();
});

test("a teammate who joins during a speaker switch plays at once and then follows the switch", async () => {
  const h = harness();
  await h.welcome("a", 1);
  let landed;
  h.audios[0].setSinkId = (id) =>
    new Promise((resolve) => {
      landed = () => {
        h.audios[0].sinkId = id;
        resolve();
      };
    });
  const choice = h.session.setOutputDevice("speakers");
  await h.flush();
  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const late = countingAudio(h.audios.at(-1));
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.deepEqual(late.sinks, [""], "the joiner waited on another teammate's switch");
  assert.equal(late.plays, 1);
  landed();
  await choice;
  await h.flush();
  assert.equal(h.session.getSnapshot().outputDevice, "speakers");
  assert.deepEqual(late.sinks, ["", "speakers"], "the joiner stayed on the old output");
  h.session.stop();
});

test("after a refused choice a joiner goes to the output still shown, and plays", async () => {
  const h = harness();
  await h.welcome("a", 1);
  const first = countingAudio(h.audios[0]);
  await h.session.setOutputDevice("headset");
  h.audios[0].setSinkId = async (id) => {
    first.sinks.push(id);
    if (id === "broken") throw new Error("gone");
    h.audios[0].sinkId = id;
  };
  await assert.rejects(h.session.setOutputDevice("broken"));
  assert.equal(h.session.getSnapshot().outputDevice, "headset");
  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const late = countingAudio(h.audios.at(-1));
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.deepEqual(late.sinks, ["headset"], "the joiner was sent to the refused output");
  assert.equal(late.plays, 1);
  assert.doesNotMatch(h.session.getSnapshot().error, /paused/);
  h.session.stop();
});

test("retrying playback after a refused choice routes only the stalled teammate, to the shown output", async () => {
  const h = harness();
  await h.welcome("a", 1);
  const first = countingAudio(h.audios[0]);
  await h.session.setOutputDevice("headset");
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  h.message({ type: "peer-joined", member_uid: "late", display_name: "Late" });
  const lateAudio = h.audios.at(-1);
  const late = countingAudio(lateAudio);
  let refuse = true;
  lateAudio.setSinkId = async (id) => {
    late.sinks.push(id);
    if (refuse) throw new Error("busy");
    lateAudio.sinkId = id;
  };
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(late.plays, 0);
  h.audios[0].setSinkId = async (id) => {
    first.sinks.push(id);
    if (id === "broken") throw new Error("gone");
    h.audios[0].sinkId = id;
  };
  await assert.rejects(h.session.setOutputDevice("broken"));
  const before = { pauses: first.pauses, sinks: first.sinks.length };
  refuse = false;
  late.sinks.length = 0;
  await h.session.retryPlayback();
  assert.deepEqual(late.sinks, ["headset"], "the retry used the refused output");
  assert.equal(late.plays, 1);
  assert.deepEqual(
    { pauses: first.pauses, sinks: first.sinks.length },
    before,
    "the retry paused or re-routed a teammate who was playing"
  );
  h.session.stop();
});

test("a speaker choice that was applied resolves even when playback is refused", async () => {
  const h = harness();
  await h.welcome();
  h.audios[0].play = async () => {
    throw new Error("NotAllowedError");
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  await h.session.setOutputDevice("headset");
  assert.equal(h.session.getSnapshot().outputDevice, "headset");
  assert.equal(h.audios[0].sinks.at(-1), "headset");
  await h.flush();
  assert.match(h.session.getSnapshot().error, /Allow audio playback/);
  h.session.stop();
});

test("a play() answered after its teammate left neither plays again nor reports", async () => {
  const h = harness();
  await h.welcome();
  let plays = 0,
    refusePlay;
  h.audios[0].play = () => {
    plays++;
    return new Promise((_, reject) => {
      refusePlay = reject;
    });
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(plays, 1);
  // A second start while the first play() is unanswered asks to play again.
  await h.session.retryPlayback();
  h.message({ type: "peer-left", member_uid: "peer0" });
  refusePlay(new Error("NotAllowedError"));
  await h.flush();
  assert.equal(plays, 1, "a teammate who left was played again");
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("without setSinkId only the system default is accepted, and it still plays", async () => {
  const h = harness();
  await h.welcome();
  let plays = 0;
  h.audios[0].setSinkId = undefined;
  h.audios[0].play = async () => {
    plays++;
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  assert.equal(plays, 1);
  await assert.rejects(h.session.setOutputDevice("headset"), /could not be changed/);
  assert.equal(
    h.session.getSnapshot().outputDevice,
    "",
    "an output that cannot be selected was shown"
  );
  await h.flush();
  assert.equal(plays, 2, "the call did not resume on the system default");
  await h.session.setOutputDevice("");
  assert.equal(h.session.getSnapshot().error, null);
  h.session.stop();
});

test("audio output unavailable outranks volume advice", async () => {
  const { h, events } = nativeVolumeHarness(() => new Promise(() => {}));
  await h.welcome("z", 2);
  h.session.setMemberVolume("peer0", 0.5);
  await h.flush();
  assert.match(h.session.getSnapshot().error, /pending/);
  events[0]({ v: 1, event: "ended", session: "native-1", peer: "peer1", reason: "sink" });
  await h.flush();
  assert.equal(h.session.getSnapshot().error, "Audio output is unavailable.");
  h.session.stop();
});

test("a fresh native join shows no volume advice until the user changes a level", async () => {
  const { h } = nativeVolumeHarness(() => new Promise(() => {}));
  await h.welcome("z", 2);
  assert.equal(h.session.getSnapshot().error, null, "an untouched join said a volume was pending");
  h.session.setMemberVolume("peer0", 0.4);
  assert.match(h.session.getSnapshot().error, /pending/);
  h.session.stop();
});

test("a remembered level is reported pending until the rebuilt helper peer confirms it", async () => {
  const calls = [];
  let stallCreate = false;
  const h = harness({
    nativeVoice: () => ({
      async start() {
        return "native-1";
      },
      stop() {},
      call(request) {
        calls.push(request);
        if (request.op === "peer_create" && stallCreate) return new Promise(() => {});
        return Promise.resolve({});
      },
      async stats() {
        return null;
      },
    }),
  });
  await h.welcome("z", 1);
  h.session.setMemberVolume("peer0", 0);
  await h.flush();
  assert.equal(h.session.getSnapshot().error, null);
  stallCreate = true;
  h.message({ type: "peer-joined", member_uid: "peer0", display_name: "Peer" });
  await h.flush();
  assert.equal(volumeOf(h, "peer0"), 0);
  assert.match(
    h.session.getSnapshot().error,
    /pending/,
    "the slider showed 0 while the new helper peer was still at its default"
  );
  h.session.stop();
});

test("enabling the microphone meter never pauses or re-routes audio", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const logs = h.audios.map(countingAudio);
  await h.session.setOutputDevice("headset");
  h.pcs.forEach((pc) => pc.ontrack({ track: { kind: "audio" }, streams: [h.stream([])] }));
  await h.flush();
  const before = JSON.stringify(logs);
  h.session.resumeInputMeter();
  await h.flush();
  assert.equal(JSON.stringify(logs), before);
  h.session.stop();
});

test("output failures use the copy the presentation passes through", async () => {
  const h = harness();
  await h.welcome("a", 2);
  h.audios.forEach((audio, index) => {
    audio.sinkId = "";
    audio.setSinkId = async (id) => {
      if (id === "headset" && index === 1) throw new Error("gone");
      if (id === "" && index === 0) throw new Error("also gone");
      audio.sinkId = id;
    };
  });
  await assert.rejects(h.session.setOutputDevice("headset"));
  assert.equal(
    h.session.getSnapshot().error,
    "Audio output did not respond. Playback is paused; choose Retry audio output."
  );
  h.session.stop();
  const ok = harness();
  await ok.welcome();
  ok.audios[0].setSinkId = async () => {
    throw new Error("gone");
  };
  await assert.rejects(ok.session.setOutputDevice("headset"));
  assert.equal(
    ok.session.getSnapshot().error,
    "Audio output could not be changed. The previous output is still in use; choose another output to try again."
  );
  ok.session.stop();
});

test("Retry audio output re-routes a teammate whose rollback failed and clears the paused advice", async () => {
  const h = harness();
  await h.welcome("a", 2);
  const plays = playingPair(h);
  await h.flush();
  let stuck = true;
  h.audios.forEach((audio, index) => {
    audio.setSinkId = async (id) => {
      if (id === "headset" && index === 1) throw new Error("gone");
      if (id === "" && index === 0 && stuck) throw new Error("also gone");
      audio.sinkId = id;
    };
  });
  await assert.rejects(h.session.setOutputDevice("headset"), /paused/);
  await h.flush();
  assert.match(h.session.getSnapshot().error, /Retry audio output/);
  // The teammate whose rollback worked is back on the confirmed output and playing.
  assert.equal(plays[1], 2);
  assert.equal(plays[0], 1);
  assert.equal(h.session.getSnapshot().outputPaused, true);
  stuck = false;
  await h.session.retryPlayback();
  assert.equal(h.session.getSnapshot().outputPaused, false);
  assert.equal(h.audios[0].sinkId, "");
  assert.equal(plays[0], 2);
  assert.doesNotMatch(h.session.getSnapshot().error, /paused/);
  assert.match(h.session.getSnapshot().error, /could not be changed/);
  h.session.stop();
});

test("a rollback the reconnect let go of cannot report a failure over a newer choice that landed", async () => {
  const h = harness();
  await h.welcome("a", 2);
  playingPair(h);
  await h.flush();
  // The first teammate takes "Y" but its rollback hangs; the second refuses "Y".
  h.audios.forEach((audio, index) => {
    audio.setSinkId = (id) => {
      if (id === "" && index === 0) return new Promise(() => {});
      if (id === "Y" && index === 1) return Promise.reject(new Error("gone"));
      audio.sinkId = id;
      return Promise.resolve();
    };
  });
  let old;
  void h.session.setOutputDevice("Y").then(
    () => (old = "resolved"),
    (error) => (old = error.message)
  );
  await h.flush();
  // A reconnect while the rollback hangs, then a newer choice that lands.
  h.sockets.at(-1).onclose({ code: 1006 });
  await h.tick(2000);
  h.message({ type: "welcome", me: "a", peers: [{ member_uid: "peer0" }], ...turn });
  await h.flush();
  const rebuilt = countingAudio(h.audios.at(-1));
  h.pcs.at(-1).ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  await h.session.setOutputDevice("Z");
  assert.equal(h.session.getSnapshot().outputDevice, "Z");
  assert.equal(h.session.getSnapshot().error, null);
  // The old rollback gives up after its timeout.
  await h.tick(5000);
  const snapshot = h.session.getSnapshot();
  assert.equal(snapshot.outputDevice, "Z");
  assert.equal(snapshot.error, null, "a stale rollback reported a failure over the newer choice");
  assert.equal(old, "resolved", "a superseded choice was rejected into the newer state");
  assert.deepEqual(rebuilt.sinks, ["", "Z"]);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("Retry audio output reports a paused output over a refused play(), whichever settles first", async () => {
  const h = harness();
  await h.welcome("a", 2);
  playingPair(h);
  await h.flush();
  // The first teammate refuses the switch and stays routed, but its play() is
  // refused; the second takes it, cannot be put back, and stays paused.
  h.audios[0].setSinkId = (id) =>
    id === "headset" ? Promise.reject(new Error("gone")) : Promise.resolve();
  let answer;
  h.audios[1].setSinkId = (id) =>
    id === "headset"
      ? Promise.resolve()
      : new Promise((resolve, reject) => {
          answer = reject;
        });
  const choice = assert.rejects(h.session.setOutputDevice("headset"), /paused/);
  await h.flush();
  answer(new Error("rollback gone"));
  await choice;
  await h.flush();
  assert.equal(h.session.getSnapshot().outputPaused, true);
  h.audios[0].play = () => Promise.reject(new Error("NotAllowedError"));
  const retry = h.session.retryPlayback();
  await h.flush();
  answer(new Error("still gone"));
  await assert.rejects(retry, { message: /Audio output did not respond/ });
  h.session.stop();
});

test("repeated Retry audio output clicks on a hung output share one route, so the next switch is not held behind them", async () => {
  const h = harness();
  await h.welcome();
  // The confirmed output never answers; another one does.
  const calls = [];
  h.audios[0].setSinkId = (id) => {
    calls.push(id);
    if (id === "") return new Promise(() => {});
    h.audios[0].sinkId = id;
    return Promise.resolve();
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.tick(5000);
  assert.equal(h.session.getSnapshot().outputPaused, true);
  calls.length = 0;
  const retries = Array.from({ length: 5 }, () =>
    h.session.retryPlayback().then(
      () => "resolved",
      (error) => error.message
    )
  );
  await h.flush();
  assert.deepEqual(calls, [""], "each click queued another route on the hung element");
  let done = false;
  void h.session.setOutputDevice("Z").then(() => (done = true));
  await h.tick(5000);
  assert.equal(done, true, "the switch waited behind one route per click");
  assert.deepEqual(calls, ["", "Z"]);
  // The user's switch superseded the shared route: every click settles, quietly.
  assert.deepEqual(await Promise.all(retries), Array(5).fill("resolved"));
  assert.equal(h.session.getSnapshot().outputDevice, "Z");
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("a speaker choice still waiting on a hung output settles at Leave, like a queued one", async () => {
  const h = harness();
  await h.welcome();
  h.audios[0].setSinkId = () => new Promise(() => {});
  let live = "pending",
    queued = "pending";
  void h.session.setOutputDevice("hung").then(
    () => (live = "resolved"),
    (error) => (live = error.message)
  );
  await h.flush();
  void h.session.setOutputDevice("next").then(
    () => (queued = "resolved"),
    (error) => (queued = error.message)
  );
  await h.flush();
  h.session.stop();
  await h.flush();
  assert.equal(queued, "resolved");
  assert.equal(live, "resolved", "the in-flight choice never settled after Leave");
  assert.equal(h.timers.size, 0);
  assert.equal(h.session.getSnapshot().error, null);
});

test("a call queued behind a hung route on the same element never starts after Leave", async () => {
  const h = harness();
  await h.welcome();
  const calls = [];
  h.audios[0].setSinkId = (id) => {
    calls.push(id);
    return new Promise(() => {});
  };
  // The teammate's own route hangs; a speaker switch queues behind it.
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  let live = "pending";
  void h.session.setOutputDevice("hung").then(
    () => (live = "resolved"),
    (error) => (live = error.message)
  );
  await h.flush();
  assert.deepEqual(calls, [""]);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    h.session.stop();
    await h.flush();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [""], "the queued call reached the removed element");
    assert.equal(h.timers.size, 0, "a timer was armed after Leave");
    assert.equal(live, "resolved", "the switch stayed pending after Leave");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a Retry audio output click after a newer route does not reuse the superseded retry", async () => {
  const h = harness();
  await h.welcome();
  // The link is up, so only the output is failing for the whole test.
  h.pcs[0].connectionState = "connected";
  h.pcs[0].onconnectionstatechange();
  const calls = [];
  h.audios[0].setSinkId = (id) => {
    calls.push(id);
    return new Promise(() => {});
  };
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.tick(5000);
  assert.equal(h.session.getSnapshot().outputPaused, true);
  const outcome = (promise) =>
    promise.then(
      () => "resolved",
      (error) => error.message
    );
  const first = outcome(h.session.retryPlayback());
  await h.flush();
  // A newer route on the same element (the teammate's media restarts).
  h.pcs[0].ontrack({ track: { kind: "audio" }, streams: [h.stream([])] });
  await h.flush();
  const second = outcome(h.session.retryPlayback());
  await h.tick(30000);
  // The superseded retry ends quietly; the later click is its own route and
  // reports that the output still did not respond.
  assert.equal(await first, "resolved");
  assert.match(await second, /did not respond/, "the click reused a superseded retry");
  assert.equal(h.session.getSnapshot().outputPaused, true);
  h.session.stop();
  assert.equal(h.timers.size, 0);
});

test("the microphone level is told only while the settings are open, and only when it reads differently", async () => {
  let level = 0.1;
  const m = harness({}, { inputMeter: () => ({ read: () => level, resume() {}, stop() {} }) });
  await m.welcome("a", 0);
  let told = 0;
  m.session.subscribe(() => told++);
  const run = async (values) => {
    told = 0;
    for (level of values) await m.tick(250);
    return told;
  };
  assert.equal(await run([0.2, 0.3, 0.4]), 0, "closed: nobody is told");
  assert.equal(m.session.getSnapshot().inputLevel, 0.4, "but the snapshot is right");
  const release = m.session.watchInputLevel();
  assert.equal(await run([0.401, 0.402, 0.403]), 0, "open: 40% stays 40%");
  assert.equal(await run([0.5, 0.6]), 2);
  assert.equal(await run([0.021, 0.019]), 2, "the muted note turns on above 0.02 and off below");
  assert.equal(await run([null, 0.3]), 2, "a meter that stops or starts is always told");
  release();
  release();
  assert.equal(await run([0.7, 0.8]), 0);
  assert.equal(await run([null]), 1);
  m.session.stop();
});
