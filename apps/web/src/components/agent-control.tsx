import type { ConnectedAgentRosterLine, HostClient } from "@opensteer/client/host";
import { useConnectedAgents, useResumeDelay } from "@opensteer/client/react";
import { AgentConnectionIdSchema } from "@opensteer/core";
import { useState } from "react";
import { ActionLine } from "./action-line.js";
import { agentActionLabel } from "./agent-work.js";
import { actionLine } from "./use-action.js";

/** The same action and error beside an agent, its work, or the thing it is using. */
export function AgentControl({
  client,
  line,
  quiet = false,
}: {
  client: HostClient;
  line: ConnectedAgentRosterLine;
  quiet?: boolean;
}) {
  const active = line.state === "working" || line.state === "asking";
  const kind = line.state === "stopped" ? "resume" : "stop";
  const visible = !line.connection.refused && (active || kind === "resume" || quiet);
  const agents = useConnectedAgents(visible ? client : null);
  const [pressed, setPressed] = useState(false);
  const id = AgentConnectionIdSchema.safeParse(line.connectionId).data;
  const control = agents[kind];
  const delaying = useResumeDelay(visible ? kind : undefined, {
    client,
    connectionId: line.connectionId,
  });
  if (!visible || !control || !id) return null;
  const busy = agents.pending === id && agents.pendingAction === kind;
  const label = agentActionLabel(
    kind === "stop" ? "work.stop" : "work.resume",
    line.agent,
    line.distinction ?? undefined,
  );
  const issue =
    pressed && !busy && agents.issue && !agents.readFailed ? actionLine(agents.issue, null) : null;
  return (
    <>
      <button
        key={id + kind}
        aria-label={label}
        className={quiet ? "btn agent-control" : "btn btn--small agent-control"}
        disabled={busy || delaying}
        onClick={() => {
          setPressed(true);
          void control(id);
        }}
        title={kind === "stop" ? "Stop until you press Resume" : label}
        type="button"
      >
        {kind === "stop" ? "Stop" : "Resume"}
      </button>
      {issue ? <ActionLine line={issue} wrap /> : null}
    </>
  );
}
