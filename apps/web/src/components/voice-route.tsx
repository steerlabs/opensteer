import { use, useContext } from "react";
import { useSearchParams } from "react-router";
import { VoiceContext, useHostSelector, useVoiceOn } from "@opensteer/client/react";
import { isVoiceThread } from "@opensteer/client/voice";
import { HostToComeContext } from "../desktop/host-to-come.js";
import { useShell } from "./app-shell.js";
import { ThreadSurface } from "./thread-view.js";
import { AreaHeader } from "./workspace/conversation-header.js";
import { Icon } from "./icon.js";

/**
 * Voice: control Opensteer by talking. Its own place, holding the calls'
 * history and anything a call asked; the tasks it starts are ordinary tasks.
 */
export function VoiceRoute() {
  const { hostClient } = useShell();
  const [params] = useSearchParams();
  const history = params.get("history");
  // Only the person's known histories can be opened here. The plain address
  // always follows the current conversation, including after a fresh start.
  const voiceThreadId = useHostSelector(hostClient, (snapshot) =>
    history && isVoiceThread(snapshot, history) ? history : snapshot.voiceThreadId,
  );
  const controller = useContext(VoiceContext);
  const onCall = useVoiceOn();
  if (voiceThreadId) return <ThreadSurface threadId={voiceThreadId} />;
  return (
    <div className="thread">
      <AreaHeader hostClient={hostClient} title="Voice" />
      <div className="hero">
        <div className="hero__inner">
          <h1 className="hero__title">Talk to Opensteer</h1>
          <p className="hero__subtitle">
            Talk from any screen. Your conversations will appear here.
          </p>
          <button
            className="btn btn--primary"
            disabled={!controller || onCall || use(HostToComeContext) !== null}
            onClick={() => void controller?.start()}
            type="button"
          >
            <Icon name="waveform" /> {onCall ? "Starting…" : "Start Voice"}
          </button>
        </div>
      </div>
    </div>
  );
}
