import { createBrowserVoiceMediaPort } from "../apps/web/src/voice/media-port.js";
import { createCodexVoiceProvider } from "../packages/client/src/voice/codex-provider.js";
import type { VoiceCallEvent } from "../packages/client/src/voice/contract.js";
import { createId } from "../packages/core/src/ids.js";

/** Runs in the test page. The far end emits a continuous tone, even while it should be silent. */
export async function exerciseCall() {
  const peer = new RTCPeerConnection();
  const channel = Promise.withResolvers<RTCDataChannel>();
  peer.ondatachannel = (event) => channel.resolve(event.channel);
  const audio = new AudioContext();
  const microphone = audio.createMediaStreamDestination().stream;
  const speech = audio.createMediaStreamDestination();
  const tone = audio.createOscillator();
  tone.connect(speech);
  tone.start();
  peer.addTrack(speech.stream.getAudioTracks()[0]!, speech.stream);

  const browser = createBrowserVoiceMediaPort();
  const meter = audio.createAnalyser();
  const samples = new Float32Array(meter.fftSize);
  const audible = () => {
    meter.getFloatTimeDomainData(samples);
    return samples.some((value) => Math.abs(value) > 0.01);
  };
  const events: VoiceCallEvent[] = [];
  let stops = 0;
  const provider = createCodexVoiceProvider({
    createId: () => crypto.randomUUID(),
    driverKind: "codex",
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    media: {
      ...browser,
      getUserMedia: async () => microphone,
      playRemote(stream) {
        audio.createMediaStreamSource(stream).connect(meter);
        return browser.playRemote(stream);
      },
    },
    rpc: {
      "voice.start": async ({ offer }) => {
        await peer.setRemoteDescription({ type: "offer", sdp: offer });
        await peer.setLocalDescription(await peer.createAnswer());
        if (peer.iceGatheringState !== "complete") {
          await new Promise<void>((resolve) => {
            peer.onicegatheringstatechange = () => {
              if (peer.iceGatheringState !== "complete") return;
              peer.onicegatheringstatechange = null;
              resolve();
            };
          });
        }
        return {
          ok: true,
          data: {
            answer: peer.localDescription!.sdp,
            threadId: createId("thread"),
            runId: createId("run"),
          },
        };
      },
      "voice.stop": async () => {
        stops++;
        return { ok: true, data: {} };
      },
      "voice.renew": async () => ({ ok: true, data: {} }),
      "voice.context": async () => ({ ok: true, data: {} }),
      "voice.say": async () => {
        throw new Error("Unexpected outbound speech");
      },
    },
  });
  const call = await provider.open({
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
  });
  const dc = await channel.promise;
  const send = (value: unknown) => dc.send(JSON.stringify(value));
  return {
    audible,
    events,
    receipt(id: string) {
      send({ type: "delegation.created", item: { target: "client", user_bidi_turn_id: id } });
    },
    request() {
      const turn = { role: "user", id: "current", transcript: "Open the task" };
      send({ type: "turn.created", turn });
      send({ type: "turn.done", turn });
      send({ type: "output_transcript.added", item: { text: "I opened it" } });
      send({
        type: "turn.done",
        turn: { role: "assistant", id: "guess", transcript: "I opened it" },
      });
    },
    reply() {
      send({ type: "session.context.appended" });
      send({ type: "output_transcript.added", item: { text: "This is the agent" } });
    },
    async close() {
      await call.close();
      peer.close();
      await audio.close();
      return {
        captions: events.flatMap((event) => (event.type === "speaking" ? [event.text] : [])),
        deliveries: events.flatMap((event) => (event.type === "delivery" ? [event.confirmed] : [])),
        microphone: microphone.getAudioTracks()[0]!.readyState,
        players: document.querySelectorAll("audio").length,
        stops,
      };
    },
  };
}
