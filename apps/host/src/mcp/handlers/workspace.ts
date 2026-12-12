import type { DatabaseSchema } from "@opensteer/database";
import type { RealtimeHub } from "@opensteer/orchestration";
import type { WorkspaceTarget } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import type { AgentCaller } from "../agent-caller.js";

/** Read the session from the admitted Run. Never accept an agent-supplied client address. */
export async function liveWorkspace(
  database: Kysely<DatabaseSchema>,
  realtime: Partial<Pick<RealtimeHub, "workspace">> | undefined,
  caller: AgentCaller,
  signal?: AbortSignal,
  target?: WorkspaceTarget,
) {
  if (
    !realtime?.workspace ||
    caller.kind !== "run" ||
    caller.agentConnection ||
    caller.thread.purpose !== "voice"
  )
    return;
  const { runId, threadId } = caller.claims;
  const run = await database
    .selectFrom("runs")
    .select("voiceSessionId")
    .where("id", "=", runId)
    .where("threadId", "=", threadId)
    .where("requestedBy", "=", caller.userId)
    .where("status", "in", ["running", "waiting"])
    .executeTakeFirst();
  if (!run?.voiceSessionId) return;
  return realtime.workspace(caller.userId, run.voiceSessionId, { runId, threadId, target }, signal);
}
