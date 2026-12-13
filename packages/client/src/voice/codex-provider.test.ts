import { createId } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostApiClient } from "@opensteer/protocol";
import { voiceLeaseMs, voiceRenewIntervalMs } from "@opensteer/protocol/voice";
import type { HostClient } from "../host/client.js";
import { VoiceStartError, type VoiceCallEvent, type VoiceMediaPort } from "./contract.js";
import { createCodexVoiceProvider, type RealtimeVoiceProviderInput } from "./codex-provider.js";
import { VoiceController, voiceAccount } from "./controller.js";
import { voiceBar } from "./bar.js";
import { settle, voiceHost, voiceTestId } from "./voice.test-support.js";

class FakePeer extends EventTarget {
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel = {
    readyState: "open",
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onmessage: null as ((event: { data: string }) => void) | null,
    send: vi.fn(),
    close: vi.fn(),
  };
  addTransceiver = vi.fn();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async (): Promise<RTCSessionDescriptionInit> => ({
    type: "offer",
    sdp: "offer",
  }));
  setLocalDescription = vi.fn(async (description: RTCSessionDescriptionInit) => {
    this.localDescription = description;
  });
  setRemoteDescription = vi.fn(async (_description: RTCSessionDescriptionInit) => {});
  close = vi.fn(() => {
    this.connectionState = "closed";
    this.onconnectionstatechange?.();
  });
  getStats = vi.fn(
    async () =>
      new Map([
        ["input", { type: "media-source", kind: "audio", audioLevel: 0.4 }],
        ["output", { type: "inbound-rtp", kind: "audio", audioLevel: 2 }],
        ["video", { type: "inbound-rtp", kind: "video", audioLevel: 1 }],
      ]),
  );
  receive(data: unknown) {
    this.channel.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const started = {
  answer: "answer",
  threadId: createId("thread"),
  runId: createId("run"),
};

function setup(
  driverKind = "codex",
  subscribeMetering?: RealtimeVoiceProviderInput["subscribeMetering"],
) {
  const peer = new FakePeer();
  const track = {
    enabled: true,
    stop: vi.fn(),
    readyState: "live",
    onended: null as (() => void) | null,
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  const stopPlayback = vi.fn();
  const media: VoiceMediaPort = {
    getUserMedia: vi.fn(async () => stream),
    releaseStream: vi.fn((released: MediaStream) => {
      for (const each of released.getTracks()) each.stop();
    }),
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    unavailableReason: () => null,
    playRemote: vi.fn(() => stopPlayback),
  };
  const rpc = {
    "voice.start": vi.fn<HostApiClient["voice.start"]>(async () => ({
      ok: true,
      data: started,
    })),
    "voice.renew": vi.fn<HostApiClient["voice.renew"]>(async () => ({ ok: true, data: {} })),
    "voice.say": vi.fn<HostApiClient["voice.say"]>(async () => ({ ok: true, data: {} })),
    "voice.context": vi.fn<HostApiClient["voice.context"]>(async () => ({ ok: true, data: {} })),
    "voice.stop": vi.fn<HostApiClient["voice.stop"]>(async () => ({ ok: true, data: {} })),
  };
  const events: VoiceCallEvent[] = [];
  const abort = new AbortController();
  const provider = createCodexVoiceProvider({
    media,
    driverKind,
    ...(subscribeMetering ? { subscribeMetering } : {}),
    rpc,
    environmentId: "environment",
    harnessInstanceId: "account",
    createId: () => voiceTestId,
  });
  return {
    peer,
    track,
    stream,
    stopPlayback,
    media,
    rpc,
    events,
    abort,
    open: () => provider.open({ signal: abort.signal, onEvent: (event) => events.push(event) }),
  };
}

function refusal(reason: string) {
  return {
    ok: false as const,
    error: { code: "conflict" as const, message: "Refused", reason, retryable: false },
  };
}

describe("Codex voice provider", () => {
  it("polls only while the active call has a meter listener and audible tracks", async () => {
    let demand!: (active: boolean) => void;
    const detach = vi.fn();
    const f = setup("codex", (setActive) => {
      demand = setActive;
      return detach;
    });
    const call = await f.open();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.peer.getStats).not.toHaveBeenCalled();
    demand(true);
    demand(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.peer.getStats).toHaveBeenCalledOnce();
    demand(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.peer.getStats).toHaveBeenCalledOnce();
    call.setMuted(true);
    demand(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.peer.getStats).toHaveBeenCalledOnce();
    call.setMuted(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.peer.getStats).toHaveBeenCalledTimes(2);
    await call.close();
    expect(detach).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an unconfirmed answer out of audio and captions without submitting another request", async () => {
    const f = setup();
    const { host } = voiceHost();
    const account = voiceAccount(host.getSnapshot())!;
    Object.defineProperty(host, "rpc", {
      value: {
        ...f.rpc,
        "voice.open": async () => ({ ok: true, data: { threadId: started.threadId, ...account } }),
      },
    });
    const controller = new VoiceController({
      hostClient: host,
      media: f.media,
      createId: () => voiceTestId,
    });
    await controller.start();
    const speaker = { enabled: true };
    f.peer.ontrack?.({ streams: [{ getAudioTracks: () => [speaker] } as unknown as MediaStream] });
    f.peer.receive({
      type: "turn.created",
      turn: { role: "user", id: "u1", transcript: "Open the second task" },
    });
    expect(speaker.enabled).toBe(false);
    expect(f.track.enabled).toBe(true);
    f.peer.receive({
      type: "turn.done",
      turn: { role: "user", id: "u1", transcript: "Open the second task" },
    });
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "other" },
    });
    f.peer.receive({ type: "output_transcript.added", item: { text: "I opened it" } });
    f.peer.receive({
      type: "turn.created",
      turn: { role: "assistant", id: "a1", transcript: "I opened it" },
    });
    f.peer.receive({
      type: "turn.done",
      turn: { role: "assistant", id: "a1", transcript: "I opened it" },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(speaker.enabled).toBe(false);
    expect(controller.getSnapshot()).toMatchObject({
      phase: "listening",
      spoken: null,
      heard: "Open the second task",
    });
    expect(voiceBar(controller.getSnapshot())).toMatchObject({
      words: "Request unconfirmed",
      status: "Request unconfirmed",
      speaker: null,
    });
    expect(f.peer.channel.send).not.toHaveBeenCalled();
    expect(f.rpc["voice.say"]).toHaveBeenCalledExactlyOnceWith({
      sessionId: voiceTestId,
      id: "delivery:turn:1",
      text: "I couldn't confirm delivery of that request.",
    });
    expect(f.rpc["voice.start"]).toHaveBeenCalledOnce();

    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "u1" },
    });
    expect(controller.getSnapshot().notice).toBeNull();
    expect(speaker.enabled).toBe(false);
    f.peer.receive({ type: "output_transcript.added", item: { text: "I opened it" } });
    expect(controller.getSnapshot().spoken).toBeNull();
    f.peer.receive({ type: "session.context.appended" });
    expect(speaker.enabled).toBe(true);
    f.peer.receive({ type: "output_transcript.added", item: { text: "Taking a look" } });
    expect(controller.getSnapshot().spoken).toBe("Taking a look");
    await controller.stop();
    controller.dispose();
    host.dispose();
  });

  it("keeps delivery separate from an earlier task's news, even with a late audio track", async () => {
    const f = setup();
    const call = await f.open();
    const speaker = { enabled: true };
    f.peer.receive({ type: "turn.created", turn: { role: "user", id: "first" } });
    f.peer.ontrack?.({ streams: [{ getAudioTracks: () => [speaker] } as unknown as MediaStream] });
    expect(speaker.enabled).toBe(false);
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "first" },
    });
    f.peer.receive({
      type: "turn.done",
      turn: { role: "user", id: "first", transcript: "Look up my task" },
    });
    expect(f.events.some((e) => e.type === "delivery" && !e.confirmed)).toBe(false);
    expect(speaker.enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.events.at(-1)).toEqual({ type: "level", input: 0.4, output: 0 });
    f.peer.receive({ type: "session.context.appended" });
    expect(speaker.enabled).toBe(true);
    f.peer.receive({ type: "turn.created", turn: { role: "user", id: "next" } });
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "first" },
    });
    expect(speaker.enabled).toBe(false);
    f.peer.receive({ type: "session.context.appended", start_ms: 5, end_ms: 10 });
    f.peer.receive({
      type: "turn.done",
      turn: { role: "user", id: "next", transcript: "What is on my calendar?" },
    });
    f.peer.receive({
      type: "turn.done",
      turn: { role: "assistant", id: "a", transcript: "Your task finished" },
    });
    expect(speaker.enabled).toBe(true);
    expect(f.events).toContainEqual({ type: "speaking", text: "Your task finished" });
    expect(f.events.filter((e) => e.type === "delivery")).toEqual([
      { type: "delivery", confirmed: true },
      { type: "delivery", confirmed: false, turnId: "turn:2" },
    ]);
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "next" },
    });
    expect(f.events.at(-1)).toEqual({ type: "delivery", confirmed: true });
    await call.close();
  });

  it("rejects an already ended microphone before offering audio", async () => {
    const f = setup();
    f.track.readyState = "ended";
    await expect(f.open()).rejects.toMatchObject({ failure: "microphone-unavailable" });
    expect(f.rpc["voice.start"]).not.toHaveBeenCalled();
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["connecting", "open"])(
    "ends the %s call when the microphone disappears",
    async (state) => {
      const f = setup();
      f.peer.channel.readyState = state;
      const opening = f.open();
      await settle();
      if (state === "open") await opening;
      expect(f.rpc["voice.start"]).toHaveBeenCalledOnce();
      f.track.onended!();
      if (state === "connecting") {
        await expect(opening).rejects.toMatchObject({ failure: "connection-failed" });
        expect(f.events).not.toContainEqual(expect.objectContaining({ type: "closed" }));
      } else {
        expect(f.events.at(-1)).toEqual({ type: "closed", reason: "connection-lost" });
      }
      expect(f.track.onended).toBeNull();
      expect(f.rpc["voice.stop"]).toHaveBeenCalledOnce();
      expect(f.peer.close).toHaveBeenCalledOnce();
      expect(f.track.stop).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("leaves replies from an engine that handles its own audio alone", async () => {
    const f = setup("direct-audio");
    const call = await f.open();
    f.peer.receive({ type: "turn.created", turn: { role: "user", id: "one" } });
    f.peer.receive({ type: "turn.done", turn: { role: "user", id: "one", transcript: "Hello" } });
    f.peer.receive({
      type: "turn.done",
      turn: { role: "assistant", id: "two", transcript: "Hello there" },
    });
    expect(f.events).toContainEqual({ type: "speaking", text: "Hello there" });
    expect(f.events.some((e) => e.type === "delivery" && !e.confirmed)).toBe(false);
    await call.close();
  });

  it("holds the peer from the first words and accepts a receipt before the turn ID arrives", async () => {
    const f = setup();
    const call = await f.open();
    const speaker = { enabled: true };
    f.peer.ontrack?.({ streams: [{ getAudioTracks: () => [speaker] } as unknown as MediaStream] });
    f.peer.receive({ type: "input_transcript.added", item: { text: "Show" } });
    expect(speaker.enabled).toBe(false);
    f.peer.receive({ type: "output_transcript.added", item: { text: "I opened it" } });
    expect(f.events.some((e) => e.type === "speaking")).toBe(false);
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "one" },
    });
    expect(speaker.enabled).toBe(false);
    f.peer.receive({ type: "session.context.appended" });
    f.peer.receive({ type: "turn.created", turn: { role: "user", id: "one" } });
    f.peer.receive({ type: "input_transcript.added", item: { text: " my list" } });
    f.peer.receive({ type: "turn.done", turn: { role: "user", id: "one" } });
    expect(speaker.enabled).toBe(true);
    expect(f.events.some((e) => e.type === "delivery" && !e.confirmed)).toBe(false);
    await call.close();
  });

  it("treats a request without an opening frame or a receipt ID as unconfirmed", async () => {
    const f = setup();
    const call = await f.open();
    const speaker = { enabled: true };
    f.peer.ontrack?.({ streams: [{ getAudioTracks: () => [speaker] } as unknown as MediaStream] });
    f.peer.receive({ type: "turn.done", turn: { role: "user", transcript: "Read my note" } });
    f.peer.receive({ type: "turn.done", turn: { role: "assistant", transcript: "A guess" } });
    expect(speaker.enabled).toBe(false);
    expect(f.events).toContainEqual({ type: "delivery", confirmed: false, turnId: "turn:1" });
    expect(f.events.some((e) => e.type === "speaking")).toBe(false);
    await call.close();
  });

  it("negotiates sendrecv audio, plays remote audio, receives V3, meters, mutes, renews and closes without any channel writes", async () => {
    const f = setup();
    const call = await f.open();
    expect(f.media.getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    expect(f.peer.addTransceiver).toHaveBeenCalledWith(f.track, {
      direction: "sendrecv",
      streams: [f.stream],
    });
    expect(f.peer.createDataChannel).toHaveBeenCalledWith("oai-events", { ordered: true });
    expect(f.rpc["voice.start"]).toHaveBeenCalledWith(
      {
        sessionId: voiceTestId,
        environmentId: "environment",
        harnessInstanceId: "account",
        offer: "offer",
      },
      { signal: f.abort.signal },
    );
    expect(f.peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "answer" });
    f.peer.ontrack?.({ streams: [f.stream] });
    expect(f.media.playRemote).toHaveBeenCalledWith(f.stream);
    f.peer.receive("not-json");
    f.peer.receive({ type: "delegation.created", item: { content: [] } });
    f.peer.receive({ type: "input_transcript.added", item: { text: 42 } });
    f.peer.receive({ type: "turn.created", turn: { role: "user" } });
    f.peer.receive({ type: "input_transcript.added", item: { text: "Show", future: true } });
    f.peer.receive({ type: "input_transcript.added", item: { text: " Gmail" } });
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "u1" },
    });
    f.peer.receive({ type: "session.context.appended" });
    f.peer.receive({
      type: "turn.done",
      turn: { id: "u1", role: "user", transcript: "Show Gmail" },
    });
    f.peer.receive({
      type: "turn.done",
      turn: { id: "u1", role: "user", transcript: "Show Gmail" },
    });
    f.peer.receive({ type: "turn.created", turn: { role: "assistant" } });
    f.peer.receive({ type: "output_transcript.added", item: { text: "Sure" } });
    f.peer.receive({ type: "output_transcript.added", item: { text: ", checking" } });
    f.peer.receive({ type: "turn.done", turn: { role: "assistant" } });
    f.peer.receive({ type: "input_transcript.added", item: { text: "Next" } });
    f.peer.receive({ type: "turn.done", turn: { role: "user" } });
    expect(f.events).toEqual([
      { type: "speech-started" },
      { type: "hearing", text: "Show" },
      { type: "hearing", text: "Show Gmail" },
      { type: "heard", text: "Show Gmail", turnId: "turn:1" },
      { type: "speaking", text: "Sure" },
      { type: "speaking", text: "Sure, checking" },
      { type: "spoke" },
      { type: "hearing", text: "Next" },
      { type: "heard", text: "Next", turnId: "turn:2" },
      { type: "delivery", confirmed: false, turnId: "turn:2" },
    ]);
    f.peer.receive({ type: "session.context.appended" });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.events.at(-1)).toEqual({ type: "level", input: 0.4, output: 1 });
    call.setMuted(true);
    expect(f.track.enabled).toBe(false);
    call.setMuted(false);
    expect(f.track.enabled).toBe(true);
    // After start, the Host knows the call by its session alone.
    const { answer: _answer, ...identity } = started;
    expect(call.identity).toEqual(identity);
    await call.say("message:one", "Hello");
    expect(f.rpc["voice.say"]).toHaveBeenCalledWith({
      sessionId: voiceTestId,
      id: "message:one",
      text: "Hello",
    });
    const view = { threadId: started.threadId, tabId: null };
    await call.view(view);
    expect(f.rpc["voice.context"]).toHaveBeenCalledWith({ sessionId: voiceTestId, view });
    await vi.advanceTimersByTimeAsync(voiceRenewIntervalMs - 100);
    expect(f.rpc["voice.renew"]).toHaveBeenCalledExactlyOnceWith({ sessionId: voiceTestId });
    await call.close();
    await call.close();
    expect(f.peer.close).toHaveBeenCalledTimes(1);
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.stopPlayback).toHaveBeenCalledTimes(1);
    expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toEqual({ type: "closed", reason: "stopped" });
    expect(f.peer.channel.send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps mute during setup and binds the caller's view before a handoff can beat the first caption", async () => {
    const f = setup();
    const { host } = voiceHost();
    const bind = vi.fn<NonNullable<HostClient["bindWorkspace"]>>(() => () => {});
    const { threadId, runId } = started;
    const account = voiceAccount(host.getSnapshot())!;
    Object.defineProperties(host, {
      workspaceAvailable: { value: true },
      bindWorkspace: { value: bind },
      rpc: {
        value: {
          ...f.rpc,
          "voice.open": async () => ({ ok: true, data: { threadId, ...account } }),
        },
      },
    });
    const first = createId("thread");
    const second = createId("thread");
    let visibleIds = [first, second];
    const controller = new VoiceController({
      hostClient: host,
      media: f.media,
      createId: () => voiceTestId,
      currentView: () => ({ threadId: null, tabId: null, visibleIds }),
    });
    const attached = vi.fn(() => f.track.enabled);
    f.peer.addTransceiver.mockImplementation(attached);
    const opening = controller.start();
    controller.setMuted(true);
    await opening;
    expect(attached).toHaveReturnedWith(false);
    expect(f.track.enabled).toBe(false);
    controller.setMuted(false);
    expect(f.track.enabled).toBe(true);
    const read = async () =>
      (
        await bind.mock.calls[0]![1](
          { type: "host.workspace", threadId, runId, id: crypto.randomUUID() },
          f.abort.signal,
        )
      ).view;

    f.peer.receive({ type: "turn.created", turn: { id: "u1", role: "user" } });
    visibleIds = [second, first];
    f.peer.receive({ type: "turn.created", turn: { id: "u1", role: "user" } });
    f.peer.receive({ type: "delegation.created" });
    expect(controller.getSnapshot()).toMatchObject({ phase: "listening", heard: null });
    expect(await read()).toMatchObject({
      visibleIds,
      atSpeech: { visibleIds: [first, second] },
    });
    f.peer.receive({ type: "input_transcript.added", item: { text: "Open" } });
    f.peer.receive({
      type: "turn.done",
      turn: { id: "u1", role: "user", transcript: "Open the second task" },
    });
    expect((await read())?.atSpeech?.visibleIds).toEqual([first, second]);
    expect(controller.getSnapshot().phase).toBe("thinking");

    // V3 can also deliver words before it announces the turn.
    f.peer.receive({ type: "input_transcript.added", item: { text: "Show" } });
    visibleIds = [first, second];
    f.peer.receive({ type: "turn.created", turn: { id: "u2", role: "user", transcript: null } });
    f.peer.receive({ type: "input_transcript.added", item: { text: " me" } });
    expect(controller.getSnapshot()).toMatchObject({ phase: "hearing", heard: "Show me" });
    f.peer.receive({ type: "turn.done", turn: { id: "u2", role: "user" } });
    expect((await read())?.atSpeech?.visibleIds).toEqual([second, first]);
    // A late announcement for an already completed turn cannot recapture the screen.
    f.peer.receive({ type: "turn.created", turn: { id: "u1", role: "user" } });
    expect((await read())?.atSpeech?.visibleIds).toEqual([second, first]);
    controller.dispose();
    host.dispose();
  });

  it("sends the gathered offer only after ICE completes or its three-second cap", async () => {
    const f = setup();
    f.peer.iceGatheringState = "gathering";
    const opening = f.open();
    await settle();
    expect(f.peer.setLocalDescription, "local offer was never set").toHaveBeenCalled();
    expect(f.rpc["voice.start"]).not.toHaveBeenCalled();
    f.peer.localDescription = { type: "offer", sdp: "with candidates" };
    await vi.advanceTimersByTimeAsync(3_000);
    const call = await opening;
    expect(f.rpc["voice.start"].mock.calls[0]?.[0].offer).toBe("with candidates");
    await call.close();

    const g = setup();
    g.peer.iceGatheringState = "gathering";
    const second = g.open();
    await settle();
    expect(g.peer.setLocalDescription, "second offer was never set").toHaveBeenCalled();
    g.peer.iceGatheringState = "complete";
    g.peer.dispatchEvent(new Event("icegatheringstatechange"));
    await (await second).close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["voice-runner-unsupported", "update-computer"],
    ["voice-engine-unsupported", "update-engine"],
    ["voice-configuration-unavailable", "configuration"],
    ["voice-busy", "busy"],
    ["voice-account-unavailable", "no-account"],
    ["voice-refused", "refused"],
    ["other", "connection-failed"],
  ])("maps %s to %s and releases the microphone", async (reason, failure) => {
    const f = setup();
    f.rpc["voice.start"].mockResolvedValue(refusal(reason));
    await expect(f.open()).rejects.toMatchObject({ failure });
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.peer.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["NotAllowedError", "permission-denied"],
    ["NotFoundError", "microphone-unavailable"],
    ["NotReadableError", "microphone-unavailable"],
  ])("maps microphone %s", async (name, failure) => {
    const f = setup();
    vi.mocked(f.media.getUserMedia).mockRejectedValue(Object.assign(new Error(), { name }));
    await expect(f.open()).rejects.toMatchObject({ failure });
    expect(f.rpc["voice.start"]).not.toHaveBeenCalled();
  });

  it("checks platform availability before asking for permission", async () => {
    const f = setup();
    f.media.unavailableReason = () => "insecure-context";
    await expect(f.open()).rejects.toMatchObject({ failure: "insecure-context" });
    expect(f.media.getUserMedia).not.toHaveBeenCalled();
  });

  it("cancels a pending start immediately and stops a late admission with the same sessionId", async () => {
    const f = setup();
    let admit!: (result: Awaited<ReturnType<HostApiClient["voice.start"]>>) => void;
    f.rpc["voice.start"].mockImplementation(
      () =>
        new Promise((resolve) => {
          admit = resolve;
        }),
    );
    const opening = f.open();
    const rejected = expect(opening).rejects.toMatchObject({ failure: "connection-failed" });
    await settle();
    expect(f.rpc["voice.start"], "start was never submitted").toHaveBeenCalled();
    f.abort.abort();
    await rejected;
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.rpc["voice.stop"]).toHaveBeenCalledWith({ sessionId: voiceTestId });
    admit({ ok: true, data: { ...started, answer: "late" } });
    await opening.catch(() => {});
    expect(f.peer.setRemoteDescription).not.toHaveBeenCalled();
    expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a microphone granted after cancellation", async () => {
    const f = setup();
    let grant!: (stream: MediaStream) => void;
    vi.mocked(f.media.getUserMedia).mockImplementation(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const opening = f.open();
    const rejected = expect(opening).rejects.toMatchObject({ failure: "connection-failed" });
    f.abort.abort();
    await rejected;
    grant(f.stream);
    await Promise.resolve();
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.rpc["voice.start"]).not.toHaveBeenCalled();
  });

  it("keeps one caption per turn when V3 sends a turn's words before announcing it", async () => {
    const f = setup();
    const call = await f.open();
    // The order the live backend uses: words, then the turn that holds them.
    f.peer.receive({ type: "turn.created", turn: { role: "user", transcript: "What is" } });
    f.peer.receive({
      type: "delegation.created",
      item: { target: "client", user_bidi_turn_id: "u1" },
    });
    f.peer.receive({ type: "session.context.appended" });
    f.peer.receive({
      type: "turn.done",
      turn: { id: "u1", role: "user", transcript: "What is two plus two?" },
    });
    f.peer.receive({ type: "output_transcript.added", item: { text: " Yep," } });
    f.peer.receive({
      type: "turn.created",
      turn: { id: "a1", role: "assistant", transcript: " Yep," },
    });
    f.peer.receive({ type: "output_transcript.added", item: { text: " still four." } });
    f.peer.receive({
      type: "turn.done",
      turn: { id: "a1", role: "assistant", transcript: " Yep, still four." },
    });
    expect(f.events.filter((event) => event.type !== "level")).toEqual([
      { type: "hearing", text: "What is" },
      { type: "heard", text: "What is two plus two?", turnId: "turn:1" },
      { type: "speaking", text: "Yep," },
      { type: "speaking", text: "Yep," },
      { type: "speaking", text: "Yep, still four." },
      { type: "speaking", text: "Yep, still four." },
      { type: "spoke" },
    ]);
    await call.close();
  });

  it.each(["failed", "closed"])("ends exactly once on peer %s", async (state) => {
    const f = setup();
    const call = await f.open();
    f.peer.connectionState = state;
    f.peer.onconnectionstatechange?.();
    await call.close();
    expect(f.events).toEqual([{ type: "closed", reason: "connection-lost" }]);
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes on renewal refusal and ignores any later speech or meter callback", async () => {
    const f = setup();
    const busy = { ok: false as const, error: { ...refusal("other").error, retryable: true } };
    // A Host that is restarting answers retryably: the call and its controls carry on.
    f.rpc["voice.renew"].mockResolvedValueOnce(busy).mockResolvedValue(refusal("voice-ended"));
    f.rpc["voice.say"].mockResolvedValueOnce(busy);
    const call = await f.open();
    await vi.advanceTimersByTimeAsync(voiceRenewIntervalMs);
    expect(f.events.some((event) => event.type === "closed")).toBe(false);
    await expect(call.say("message:one", "Hi")).rejects.not.toBeInstanceOf(VoiceStartError);
    expect(f.events.some((event) => event.type === "closed")).toBe(false);
    await vi.advanceTimersByTimeAsync(voiceRenewIntervalMs);
    expect(f.rpc["voice.renew"]).toHaveBeenCalledTimes(2);
    expect(f.events.at(-1)).toEqual({ type: "closed", reason: "replaced" });
    const count = f.events.length;
    f.peer.receive({ type: "turn.done", turn: { role: "user", transcript: "late" } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.events).toHaveLength(count);
    await expect(call.say("late", "late")).rejects.toMatchObject({ failure: "connection-failed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stays connected to the Host but doesn't announce listening until media negotiation completes", async () => {
    const f = setup();
    f.peer.channel.readyState = "connecting";
    const ready = vi.fn();
    const opening = f.open().then((call) => {
      ready();
      return call;
    });
    await vi.advanceTimersByTimeAsync(voiceRenewIntervalMs);
    expect(f.peer.setRemoteDescription).toHaveBeenCalledOnce();
    expect(f.rpc["voice.renew"]).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    f.peer.channel.readyState = "open";
    f.peer.channel.onopen?.();
    const call = await opening;
    expect(ready).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.rpc["voice.renew"]).toHaveBeenCalledOnce();
    await call.close();
    expect(f.peer.channel.onopen).toBeNull();
    expect(f.peer.channel.onclose).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["onclose", "onerror"] as const)(
    "stops once when the event channel emits %s",
    async (event) => {
      const f = setup();
      const call = await f.open();
      f.peer.channel[event]?.();
      await call.close();
      expect(f.events).toEqual([{ type: "closed", reason: "connection-lost" }]);
      expect(f.track.stop).toHaveBeenCalledTimes(1);
      expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["offer", "start", "answer", "peer connection"])(
    "releases the microphone if setup stalls at %s",
    async (stage) => {
      const f = setup();
      const stalled = new Promise<never>(() => {});
      if (stage === "offer") f.peer.createOffer.mockReturnValue(stalled);
      if (stage === "start") f.rpc["voice.start"].mockReturnValue(stalled);
      if (stage === "answer") f.peer.setRemoteDescription.mockReturnValue(stalled);
      if (stage === "peer connection") f.peer.channel.readyState = "connecting";
      const failure = expect(f.open()).rejects.toMatchObject({ failure: "connection-failed" });
      await vi.advanceTimersByTimeAsync(voiceLeaseMs);
      await failure;
      expect(f.track.stop).toHaveBeenCalledTimes(1);
      expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(stage === "offer" ? 0 : 1);
      expect(f.rpc["voice.renew"]).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("counts time applying the answer toward the first renewal", async () => {
    const f = setup();
    const answer = Promise.withResolvers<void>();
    f.peer.setRemoteDescription.mockReturnValue(answer.promise);
    const opening = f.open();
    await vi.advanceTimersByTimeAsync(voiceLeaseMs - 1_000);
    expect(f.rpc["voice.renew"]).not.toHaveBeenCalled();
    answer.resolve();
    const call = await opening;
    await settle();
    expect(f.rpc["voice.renew"]).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.track.stop).not.toHaveBeenCalled();
    await call.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["offline", "retryable", "pending"])(
    "expires locally when renewals stay %s",
    async (kind) => {
      const f = setup();
      const pending = Promise.withResolvers<Awaited<ReturnType<HostApiClient["voice.renew"]>>>();
      if (kind === "pending") f.rpc["voice.renew"].mockReturnValue(pending.promise);
      else if (kind === "offline") f.rpc["voice.renew"].mockRejectedValue(new TypeError("offline"));
      else
        f.rpc["voice.renew"].mockResolvedValue({
          ok: false,
          error: { ...refusal("restarting").error, retryable: true },
        });
      await f.open();
      await vi.advanceTimersByTimeAsync(voiceLeaseMs - 1);
      expect(f.track.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      pending.resolve({ ok: true, data: {} });
      await settle();
      expect(f.events.at(-1)).toEqual({ type: "closed", reason: "expired" });
      expect(f.track.stop).toHaveBeenCalledTimes(1);
      expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("recovers from a slow renewal failure before expiry and starts a fresh lease", async () => {
    const f = setup();
    const slow = Promise.withResolvers<Awaited<ReturnType<HostApiClient["voice.renew"]>>>();
    f.rpc["voice.renew"].mockReturnValueOnce(slow.promise);
    const call = await f.open();
    await vi.advanceTimersByTimeAsync(voiceLeaseMs - 5_000);
    expect(f.rpc["voice.renew"]).toHaveBeenCalledTimes(1);
    slow.reject(new TypeError("offline"));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(f.rpc["voice.renew"]).toHaveBeenCalledTimes(2);
    expect(f.track.stop).not.toHaveBeenCalled();
    await call.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels while gathering ICE and clears the listener and deadline", async () => {
    const f = setup();
    f.peer.iceGatheringState = "gathering";
    const opening = f.open();
    const rejected = expect(opening).rejects.toMatchObject({ failure: "connection-failed" });
    await settle();
    expect(f.peer.setLocalDescription, "offer was never set").toHaveBeenCalled();
    f.abort.abort();
    await rejected;
    expect(f.rpc["voice.stop"]).toHaveBeenCalledWith({ sessionId: voiceTestId });
    expect(f.rpc["voice.start"]).not.toHaveBeenCalled();
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up even if a native release throws, and rejects speech on a refused call", async () => {
    const f = setup();
    const call = await f.open();
    f.peer.ontrack?.({ streams: [f.stream] });
    f.peer.close.mockImplementation(() => {
      throw new Error("native close failed");
    });
    f.rpc["voice.say"].mockResolvedValue(refusal("voice-ended"));
    await expect(call.say("hello", "hello")).rejects.toMatchObject({
      failure: "connection-failed",
    });
    expect(f.track.stop).toHaveBeenCalledTimes(1);
    expect(f.stopPlayback).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toEqual({ type: "closed", reason: "replaced" });
    await call.close();
    expect(f.rpc["voice.stop"]).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
