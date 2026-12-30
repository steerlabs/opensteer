import { useThreadTranscript } from "@opensteer/client/react";
import type { VoiceAsk } from "@opensteer/client/voice";
import { useShell } from "./app-shell.js";
import { RequestStack, useRequestDock } from "./input-surface.js";
import { PasswordsSuggestion } from "./passwords-suggestion.js";

export function VoiceAskCards({ ask }: { readonly ask: VoiceAsk }) {
  const { voiceThreadId } = useShell().snapshot;
  if (!voiceThreadId) return null;
  return ask.kind === "passwords" ? (
    <div className="voice-ask">
      <PasswordsSuggestion offer={ask.offer} />
    </div>
  ) : (
    <VoiceRequests threadId={voiceThreadId} />
  );
}

function VoiceRequests({ threadId }: { readonly threadId: string }) {
  const { hostClient } = useShell();
  const dock = useRequestDock(
    hostClient,
    threadId,
    useThreadTranscript(hostClient, threadId).requests,
  );
  return (
    <RequestStack
      disabled={false}
      items={dock.items}
      onOpen={dock.setOpenId}
      openId={dock.openId}
      scope={threadId}
    />
  );
}
