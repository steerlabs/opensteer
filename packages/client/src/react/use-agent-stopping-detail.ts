import type { AgentConnection } from "@opensteer/protocol";
import { useEffect, useState } from "react";
import { agentWords } from "../host/connected-agents-copy.js";

/** Only the page's explanation changes with time. Only the Home can say the Stop is over. */
export function useAgentStoppingDetail(
  connection: Pick<AgentConnection, "stoppedAt" | "stopPending"> | null,
): string | null {
  const stoppedAt = connection?.stopPending ? connection.stoppedAt : null;
  const [elapsed, setElapsed] = useState<string | null>(null);
  const changeAt = stoppedAt ? Date.parse(stoppedAt) + 120_000 : null;
  const waiting = changeAt !== null && (elapsed === stoppedAt || Date.now() >= changeAt);
  useEffect(() => {
    if (!stoppedAt || changeAt === null || waiting) return;
    const timer = setTimeout(() => setElapsed(stoppedAt), changeAt - Date.now());
    return () => clearTimeout(timer);
  }, [changeAt, stoppedAt, waiting]);
  if (!stoppedAt) return null;
  return agentWords(waiting ? "agent.status.awaitingStop" : "agent.status.stoppingDetail");
}
