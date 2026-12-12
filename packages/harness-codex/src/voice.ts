import { OpensteerError } from "@opensteer/core";
import type { HarnessVoiceCall } from "@opensteer/harness";
import type { VoiceRefusalReason } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { CodexStdioClient } from "./process.js";

// Codex delegates from this speech peer to the agent running the actual tools.
// Keep the role at the instructions level. The peer has no private startup context.
const speechInstructions = [
  "You are Opensteer's voice interface.",
  "On every user turn, immediately use your delegation tool to pass the user's exact request to the backend agent. Do this before any speech.",
  "Only the agent can see the workspace, take actions, and answer.",
  "Remain silent until the backend responds. Speak the agent's replies naturally in the user's language. Never invent a reply or an acknowledgement.",
].join(" ");

export function voiceError(reason: VoiceRefusalReason): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason,
    message: "This voice call could not continue.",
  });
}

export async function startRealtime(
  client: CodexStdioClient,
  threadId: string,
  call: HarnessVoiceCall,
  timeoutMs: number,
): Promise<void> {
  const offer = await withTimeout(call.offer, timeoutMs, {
    signal: call.signal,
    timeoutError: () => voiceError("voice-ended"),
  });
  // Codex retains a TRACE SQLite log in the account's state home; it cannot be disabled.
  // Explicitly select V3 (WebRTC defaults to V1).
  await client.request(
    "thread/realtime/start",
    {
      threadId,
      transport: { type: "webrtc", sdp: offer },
      version: "v3",
      clientManagedHandoffs: true,
      prompt: speechInstructions,
      // The agent says what it's doing itself, so the voice has nothing to make up.
      delegationAckFiller: false,
      includeStartupContext: false,
      outputModality: "audio",
    },
    timeoutMs,
  );
}
