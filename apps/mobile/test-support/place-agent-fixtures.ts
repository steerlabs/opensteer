import { workOwnerKey, type AgentConnectionId, type ThreadId } from "@opensteer/core";
import type { StandingAgent } from "../src/browser/place-agents.js";

/*
 * A tab's occupants as `placeAgents` names them, with what each does there: a task of the
 * person's own, or a connected agent working as itself.
 */

const at = "2026-10-13T00:00:00.000Z";

export function standingTask(
  threadId: string,
  title: string,
  standing: StandingAgent["standing"],
): StandingAgent {
  const owner = { kind: "task", threadId: threadId as ThreadId } as const;
  return {
    kind: "task",
    key: workOwnerKey(owner),
    owner,
    acting: standing === "acting",
    lastActiveAt: at,
    mark: null,
    standing,
    title,
  };
}

export function standingConnectedAgent(
  connectionId: string,
  name: string,
  standing: StandingAgent["standing"],
): StandingAgent {
  const owner = { kind: "agent", connectionId: connectionId as AgentConnectionId } as const;
  return {
    kind: "agent",
    key: workOwnerKey(owner),
    owner,
    agent: { name, initial: name[0] ?? "A", providerId: null, who: null },
    acting: standing === "acting",
    lastActiveAt: at,
    standing,
    title: name,
  };
}
