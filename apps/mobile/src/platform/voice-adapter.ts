import type { VoiceMediaPort } from "@opensteer/client/voice";
import { Linking } from "react-native";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

const awakeTag = "opensteer-voice";

export function loadVoiceMediaPort(
  present: boolean,
  load: () => typeof import("react-native-webrtc"),
): VoiceMediaPort | null {
  if (!present) return null;
  let rtc: typeof import("react-native-webrtc") | null = null;
  // Defer evaluating react-native-webrtc (and its native event emitters) until a voice call starts.
  return createVoiceMediaPort(() => (rtc ??= load()));
}

export function createVoiceMediaPort(
  rtc: typeof import("react-native-webrtc") | (() => typeof import("react-native-webrtc")),
): VoiceMediaPort {
  const resolveRtc = typeof rtc === "function" ? rtc : () => rtc;
  return {
    async getUserMedia(constraints) {
      // The library implements the browser media subset used by the provider, with
      // native stream/track objects. Keep that type mismatch at the SDK boundary.
      const media = resolveRtc().mediaDevices as unknown as Pick<MediaDevices, "getUserMedia">;
      try {
        return await media.getUserMedia({ ...constraints, video: false });
      } catch (cause) {
        // RN WebRTC calls OS microphone refusal SecurityError.
        if (
          typeof cause === "object" &&
          cause !== null &&
          "name" in cause &&
          cause.name === "SecurityError"
        ) {
          const error = new Error("Microphone permission denied", { cause });
          error.name = "NotAllowedError";
          throw error;
        }
        throw cause;
      }
    },
    releaseStream(stream) {
      // A stopped native track only goes quiet; release frees the tracks and stream natively.
      for (const track of stream.getTracks()) track.stop();
      (stream as unknown as { release(releaseTracks?: boolean): void }).release(true);
    },
    createPeerConnection(configuration) {
      const PeerConnection = resolveRtc().RTCPeerConnection as unknown as typeof RTCPeerConnection;
      return new PeerConnection(configuration);
    },
    playRemote(stream) {
      // WebRTC renders remote audio natively; there is no HTML audio element.
      const tracks = stream.getAudioTracks();
      for (const track of tracks) track.enabled = true;
      return () => {
        for (const track of tracks) track.enabled = false;
      };
    },
    unavailableReason: () => null,
    openMicrophoneSettings: () => {
      void Linking.openSettings().catch(() => {});
    },
    keepAwake(on) {
      if (on) void activateKeepAwakeAsync(awakeTag).catch(() => {});
      else void deactivateKeepAwake(awakeTag).catch(() => {});
    },
  };
}
