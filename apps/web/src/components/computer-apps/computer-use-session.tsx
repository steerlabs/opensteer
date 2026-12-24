import { computerUseSessionTitle, computerUseStops } from "@opensteer/client/integrations";
import { namedAgent, type HostClient } from "@opensteer/client/host";
import { useComputerUseStop, useConnectedAgents } from "@opensteer/client/react";
import type { ComputerUseSessionSummary } from "@opensteer/protocol";
import { Link } from "react-router";
import { observeVisibleAnimation } from "../../lib/visible-animation.js";
import { Icon } from "../icon.js";
import { InlineFailure } from "../notice.js";
import { agentViewPath, taskPath } from "../workspace/navigation.js";

/**
 * One task using this Mac, and its Stop. The Stop is the same one the task's
 * own line and live view show, so pressing it here is seen there too.
 */
export function ComputerUseSessionRow({
  hostClient,
  machineName,
  owned,
  session,
}: {
  hostClient: HostClient;
  machineName: string;
  owned: boolean;
  session: ComputerUseSessionSummary;
}) {
  const stop = useComputerUseStop(hostClient, session.sessionId);
  const stopping = stop?.phase === "stopping" || stop?.phase === "stopped";
  return (
    <div className="computer-use__session" role="status">
      <span ref={observeVisibleAnimation} aria-hidden className="agent-dot" />
      <span className="computer-use__session-text">
        <strong>{computerUseSessionTitle(session)}</strong>
        <span aria-hidden> · </span>
        <SessionOwnerLink hostClient={hostClient} session={session} />
        {stop?.phase === "failed" ? <InlineFailure>{stop.message}</InlineFailure> : null}
      </span>
      {owned ? (
        <button
          aria-label={`Stop ${computerUseSessionTitle(session)} on ${machineName}`}
          className="btn btn--small btn--danger"
          disabled={stopping}
          onClick={() =>
            computerUseStops(hostClient).stop({
              machineName,
              runId: session.runId,
              sessionId: session.sessionId,
            })
          }
          type="button"
        >
          <Icon name="stop" />
          {stopping ? "Stopping…" : "Stop"}
        </button>
      ) : null}
    </div>
  );
}

/** Whose session it is, as a link: a task's conversation, or a connected agent's view. */
function SessionOwnerLink({
  hostClient,
  session,
}: {
  readonly hostClient: HostClient;
  readonly session: ComputerUseSessionSummary;
}) {
  const { owner } = session;
  const { connections } = useConnectedAgents(owner.kind === "agent" ? hostClient : null);
  if (owner.kind === "agent")
    return (
      <Link to={agentViewPath(owner.connectionId)}>
        {namedAgent(connections?.find(({ id }) => id === owner.connectionId) ?? null).name}
      </Link>
    );
  return <Link to={taskPath(owner.threadId)}>{session.threadTitle ?? "Untitled thread"}</Link>;
}
