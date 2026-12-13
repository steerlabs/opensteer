import { z } from "zod";
import type { MessageOrigin } from "@opensteer/core";
import type { HostApiClient } from "@opensteer/protocol";
import {
  VoiceSessionIdSchema,
  voiceLeaseMs,
  voiceRenewIntervalMs,
} from "@opensteer/protocol/voice";
import {
  VoiceStartError,
  type VoiceCall,
  type VoiceEndReason,
  type VoiceMediaPort,
  type VoiceProvider,
  voiceStartFailure,
} from "./contract.js";
import { voiceTimers, type VoiceTimer, type VoiceTimers } from "./timers.js";

export interface RealtimeVoiceProviderInput extends VoiceTimers {
  readonly rpc: Pick<
    HostApiClient,
    "voice.start" | "voice.renew" | "voice.say" | "voice.context" | "voice.stop"
  >;
  readonly media: VoiceMediaPort;
  /** Reports current meter demand and changes. A direct caller listens through onEvent. */
  readonly subscribeMetering?: (setActive: (active: boolean) => void) => () => void;
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  /** Only Codex's two-model transport requires a handoff to the working agent. */
  readonly driverKind?: string | undefined;
  /** Fresh lowercase UUID v4 for each call. */
  readonly createId: () => string;
  readonly workspace?: boolean | undefined;
  readonly origin?: MessageOrigin | undefined;
}

const transcriptEvent = z.object({
  type: z.enum(["input_transcript.added", "output_transcript.added"]),
  item: z.object({ text: z.string() }),
});
const turnEvent = z.object({
  type: z.enum(["turn.created", "turn.done"]),
  turn: z.object({
    id: z.string().optional(),
    role: z.enum(["user", "assistant"]),
    transcript: z.string().nullish(),
  }),
});
const handoff = z.object({
  type: z.literal("delegation.created"),
  item: z.object({ target: z.literal("client"), user_bidi_turn_id: z.string().min(1) }),
});
const audioStat = z.object({
  type: z.enum(["media-source", "inbound-rtp"]),
  kind: z.string().optional(),
  mediaType: z.string().optional(),
  audioLevel: z.number().finite(),
});

/** Codex V3 only receives on oai-events: an unsupported outbound event ends the call. */
export function createCodexVoiceProvider(input: RealtimeVoiceProviderInput): VoiceProvider {
  const timers = voiceTimers(input);
  return {
    async open({ signal, startMuted, onEvent }): Promise<VoiceCall> {
      const unavailable = input.media.unavailableReason();
      if (unavailable)
        throw new VoiceStartError(
          unavailable === "insecure-context" ? unavailable : "connection-failed",
        );
      // Every call after start names only the session; the Host knows the rest.
      const address = { sessionId: VoiceSessionIdSchema.parse(input.createId()) };
      let local: MediaStream | null = null;
      let microphoneTrack: MediaStreamTrack | undefined;
      let pc: RTCPeerConnection | null = null;
      let channel: RTCDataChannel | null = null;
      let playback: (() => void) | null = null;
      let output: MediaStream | undefined;
      let renewTimer: VoiceTimer | null = null;
      let leaseTimer: VoiceTimer | null = null;
      let levelTimer: VoiceTimer | null = null;
      let unsubscribeMetering: (() => void) | undefined;
      let metering = !input.subscribeMetering;
      let sampling = false;
      let ended = false;
      let opened = false;
      let hostMayHoldCall = false;
      let stopPromise: Promise<void> | null = null;
      let rejectClosed!: (error: VoiceStartError) => void;
      const closed = new Promise<never>((_, reject) => {
        rejectClosed = reject;
      });
      void closed.catch(() => {});
      // Microphone permission and native WebRTC promises may settle after cancellation.
      const pending = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, closed]);
      let hearing = "";
      let speaking = "";
      let userTurn: { id?: string } | undefined;
      let nextTurn = 0;
      const finishedTurns = new Set<string>();
      // A receipt identifies a request. Playback has a different lifetime:
      // the agent can speak about earlier work, even while a request is pending.
      // Never submit a second copy of a request from a caption.
      let waitingFor: string | undefined;
      let handedOff: string | undefined;
      const requiresHandoff = input.driverKind === "codex";
      let playbackHeld = false;
      const holdPlayback = (held: boolean) => {
        if (held === playbackHeld) return;
        playbackHeld = held;
        try {
          for (const track of output?.getAudioTracks() ?? []) track.enabled = !held;
          syncMetering();
        } catch {
          void finish("failed");
        }
      };
      // V3 can stream words before creating the turn. Hold from the first
      // frame, once, so a later ID cannot mute an agent reply already playing.
      const beginUserTurn = (id?: string) => {
        const first = !userTurn;
        userTurn ??= {};
        if (first && requiresHandoff) {
          waitingFor = undefined;
          holdPlayback(true);
        }
        if (id && !userTurn.id) {
          userTurn.id = id;
          if (requiresHandoff && id !== handedOff) waitingFor = id;
        }
        return first;
      };
      const stopHost = (): Promise<void> => {
        if (!hostMayHoldCall) return Promise.resolve();
        stopPromise ??= input.rpc["voice.stop"](address).then(
          () => {},
          () => {},
        );
        return stopPromise;
      };
      const finish = (reason: VoiceEndReason): Promise<void> => {
        if (ended) return stopHost();
        ended = true;
        signal.removeEventListener("abort", abort);
        timers.clear(renewTimer);
        timers.clear(leaseTimer);
        timers.clear(levelTimer);
        if (channel) {
          channel.onmessage = null;
          channel.onopen = null;
          channel.onclose = null;
          channel.onerror = null;
        }
        if (pc) {
          pc.ontrack = null;
          pc.onconnectionstatechange = null;
        }
        // One native release failing must not retain the other media resources.
        for (const release of [
          () => {
            if (microphoneTrack) microphoneTrack.onended = null;
          },
          () => unsubscribeMetering?.(),
          () => channel?.close(),
          () => pc?.close(),
          () => {
            if (local) input.media.releaseStream(local);
          },
          () => playback?.(),
        ]) {
          try {
            release();
          } catch {
            /* Continue releasing the call. */
          }
        }
        rejectClosed(new VoiceStartError("connection-failed"));
        if (opened) onEvent({ type: "closed", reason });
        return stopHost();
      };
      const abort = () => {
        hostMayHoldCall = true;
        void finish("stopped");
      };
      signal.addEventListener("abort", abort, { once: true });
      // Also handle a signal that was already aborted before open.
      if (signal.aborted) abort();
      const receive = (event: MessageEvent) => {
        if (ended) return;
        let value: unknown;
        try {
          value = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (typeof value !== "object" || !value || !("type" in value)) return;
        if (value.type === "delegation.created") {
          const receipt = handoff.safeParse(value);
          if (receipt.success) {
            const id = receipt.data.item.user_bidi_turn_id;
            if (finishedTurns.has(id) && waitingFor !== id) return;
            handedOff = id;
            if (waitingFor === handedOff) {
              waitingFor = undefined;
              onEvent({ type: "delivery", confirmed: true });
            }
          }
          return;
        }
        if (value.type === "session.context.appended") {
          // Only agent speech (appendSpeech) releases the peer's reply. A
          // handoff alone does not make the peer's own answer authoritative.
          holdPlayback(false);
          return;
        }
        const chunk = transcriptEvent.safeParse(value);
        if (chunk.success) {
          if (chunk.data.type === "input_transcript.added") {
            beginUserTurn();
            hearing += chunk.data.item.text;
            onEvent({ type: "hearing", text: hearing.trimStart() });
          } else if (!playbackHeld) {
            speaking += chunk.data.item.text;
            onEvent({ type: "speaking", text: speaking.trimStart() });
          }
          return;
        }
        const parsed = turnEvent.safeParse(value);
        if (!parsed.success) return;
        const { type, turn } = parsed.data;
        if (turn.id && finishedTurns.has(turn.id)) return;
        const first = turn.role === "user" && beginUserTurn(turn.id);
        if (type === "turn.created") {
          if (!turn.transcript?.trim()) {
            if (first) onEvent({ type: "speech-started" });
            return;
          }
          if (turn.role === "user") {
            hearing = turn.transcript;
            onEvent({ type: "hearing", text: hearing.trimStart() });
          } else if (!playbackHeld) {
            speaking = turn.transcript;
            onEvent({ type: "speaking", text: speaking.trimStart() });
          }
          return;
        }
        const id = turn.id ?? (turn.role === "user" ? userTurn?.id : undefined);
        if (id) finishedTurns.add(id);
        if (turn.role === "user") {
          userTurn = undefined;
          const text = (turn.transcript ?? hearing).trim();
          const turnId = `turn:${++nextTurn}`;
          onEvent({ type: "heard", turnId, text });
          if (!text) {
            waitingFor = undefined;
            holdPlayback(false);
          } else if (requiresHandoff && (!id || waitingFor === id)) {
            onEvent({ type: "delivery", confirmed: false, turnId });
          }
          hearing = "";
        } else {
          if (!playbackHeld && turn.transcript)
            onEvent({ type: "speaking", text: turn.transcript.trim() });
          onEvent({ type: "spoke" });
          speaking = "";
        }
      };
      // The audio connection can outlive the Host connection. Bound microphone
      // ownership during setup, then extend it only on a confirmed lease.
      const armExpiry = () => {
        timers.clear(leaseTimer);
        leaseTimer = timers.set(() => {
          void finish("expired");
        }, voiceLeaseMs);
      };
      const scheduleRenew = (since: number) => {
        renewTimer = timers.set(
          () => {
            void renew();
          },
          Math.max(0, since + voiceRenewIntervalMs - timers.now()),
        );
      };
      const renew = async () => {
        const startedAt = timers.now();
        try {
          const result = await input.rpc["voice.renew"](address);
          if (ended) return;
          if (!result.ok && !result.error.retryable) {
            await finish(result.error.reason === "voice-ended" ? "replaced" : "refused");
            return;
          }
          if (result.ok) armExpiry();
        } catch {
          // A missed renewal may recover during the current lease.
        }
        if (!ended) scheduleRenew(startedAt);
      };
      const needsLevels = () =>
        opened &&
        !ended &&
        metering &&
        pc?.connectionState !== "disconnected" &&
        (microphoneTrack?.enabled || (output && !playbackHeld));
      const syncMetering = () => {
        if (!needsLevels()) {
          timers.clear(levelTimer);
          levelTimer = null;
        } else if (levelTimer === null && !sampling) {
          levelTimer = timers.set(() => void levels(), 100);
        }
      };
      const levels = async () => {
        levelTimer = null;
        if (!needsLevels() || !pc) return;
        sampling = true;
        try {
          const stats = await pc.getStats();
          if (!needsLevels()) return;
          let mic = 0;
          let output = 0;
          stats.forEach((value: unknown) => {
            const stat = audioStat.safeParse(value);
            if (!stat.success || (stat.data.kind ?? stat.data.mediaType ?? "audio") !== "audio")
              return;
            const level = Math.max(0, Math.min(1, stat.data.audioLevel));
            if (stat.data.type === "media-source") mic = Math.max(mic, level);
            else output = Math.max(output, level);
          });
          onEvent({
            type: "level",
            input: microphoneTrack?.enabled ? mic : 0,
            output: playbackHeld ? 0 : output,
          });
        } catch {
          /* Metering cannot end a healthy call. */
        } finally {
          sampling = false;
          syncMetering();
        }
      };
      try {
        if (ended) throw new VoiceStartError("connection-failed");
        const microphone = input.media.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        void microphone.then(
          (stream) => {
            if (ended) input.media.releaseStream(stream);
          },
          () => {},
        );
        try {
          local = await pending(microphone);
        } catch (error) {
          const name = error instanceof Error ? error.name : "";
          throw new VoiceStartError(
            name === "NotAllowedError"
              ? "permission-denied"
              : name === "NotFoundError" || name === "NotReadableError"
                ? "microphone-unavailable"
                : "connection-failed",
          );
        }
        if (ended) {
          input.media.releaseStream(local);
          throw new VoiceStartError("connection-failed");
        }
        armExpiry();
        pc = input.media.createPeerConnection();
        microphoneTrack = local.getAudioTracks()[0];
        if (!microphoneTrack || microphoneTrack.readyState === "ended")
          throw new VoiceStartError("microphone-unavailable");
        microphoneTrack.onended = () => void finish("connection-lost");
        if (startMuted) microphoneTrack.enabled = false;
        pc.addTransceiver(microphoneTrack, { direction: "sendrecv", streams: [local] });
        channel = pc.createDataChannel("oai-events", { ordered: true });
        channel.onmessage = receive;
        const channelLost = () => {
          void finish("connection-lost");
        };
        channel.onclose = channelLost;
        channel.onerror = channelLost;
        pc.ontrack = (event) => {
          if (ended || !event.streams[0]) return;
          try {
            playback?.();
            output = event.streams[0];
            playback = input.media.playRemote(output);
            if (playbackHeld) for (const track of output.getAudioTracks()) track.enabled = false;
            syncMetering();
          } catch {
            void finish("failed");
          }
        };
        pc.onconnectionstatechange = () => {
          if (pc?.connectionState === "failed" || pc?.connectionState === "closed")
            void finish("connection-lost");
          else syncMetering();
        };
        const offer = await pending(pc.createOffer());
        await pending(pc.setLocalDescription(offer));
        await pending(
          new Promise<void>((resolve) => {
            const peer = pc!;
            const done = () => {
              peer.removeEventListener("icegatheringstatechange", changed);
              signal.removeEventListener("abort", done);
              timers.clear(timer);
              resolve();
            };
            const changed = () => {
              if (peer.iceGatheringState === "complete") done();
            };
            const timer = timers.set(done, 3_000);
            peer.addEventListener("icegatheringstatechange", changed);
            signal.addEventListener("abort", done, { once: true });
            if (peer.iceGatheringState === "complete" || ended) done();
            void closed.catch(done);
          }),
        );
        if (ended) throw new VoiceStartError("connection-failed");
        const sdp = pc.localDescription?.sdp;
        if (!sdp) throw new VoiceStartError("connection-failed");
        hostMayHoldCall = true;
        const starting = input.rpc["voice.start"](
          {
            ...address,
            environmentId: input.environmentId,
            harnessInstanceId: input.harnessInstanceId,
            offer: sdp,
            ...(input.workspace ? { workspace: true } : {}),
            ...(input.origin ? { origin: input.origin } : {}),
          },
          { signal },
        );
        // Stop once more after a late admission, in case the first stop overtook start.
        const stopLateStart = () => {
          if (ended) void input.rpc["voice.stop"](address).catch(() => {});
        };
        void starting.then(stopLateStart, stopLateStart);
        const result = await pending(starting);
        if (ended) throw new VoiceStartError("connection-failed");
        if (!result.ok) throw new VoiceStartError(voiceStartFailure(result.error.reason));
        const admittedAt = timers.now();
        armExpiry();
        await pending(pc.setRemoteDescription({ type: "answer", sdp: result.data.answer }));
        // The answer only starts ICE negotiation. Until the peer can carry
        // events, keep the microphone muted and the setup deadline in force.
        if (!ended && channel.readyState !== "open") {
          const events = channel;
          await pending(
            new Promise<void>((resolve) => {
              events.onopen = () => resolve();
            }),
          );
          events.onopen = null;
        }
        if (ended) throw new VoiceStartError("connection-failed");
        opened = true;
        scheduleRenew(admittedAt);
        unsubscribeMetering = input.subscribeMetering?.((active) => {
          metering = active;
          syncMetering();
        });
        syncMetering();
        const { threadId, runId } = result.data;
        // A refusal ends the call; a transport failure has an unknown outcome and is the caller's to retry.
        const control = async (
          send: () => ReturnType<RealtimeVoiceProviderInput["rpc"]["voice.say"]>,
        ): Promise<void> => {
          if (ended) throw new VoiceStartError("connection-failed");
          const value = await send();
          if (value.ok) return;
          if (value.error.retryable) throw value.error;
          void finish(value.error.reason === "voice-ended" ? "replaced" : "refused");
          throw new VoiceStartError(voiceStartFailure(value.error.reason));
        };
        return {
          identity: { threadId, runId },
          say: (id, text) => control(() => input.rpc["voice.say"]({ ...address, id, text })),
          view: (view) => control(() => input.rpc["voice.context"]({ ...address, view })),
          setMuted(muted) {
            if (!ended)
              local?.getAudioTracks().forEach((track) => {
                track.enabled = !muted;
              });
            syncMetering();
          },
          close: () => finish("stopped"),
        };
      } catch (error) {
        void finish("failed");
        throw error instanceof VoiceStartError ? error : new VoiceStartError("connection-failed");
      }
    },
  };
}
