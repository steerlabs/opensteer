import { randomUUID } from "node:crypto";
import type {
  EnvironmentId,
  RunId,
  RunnerId,
  ThreadAccessMode,
  ThreadId,
  TriggerOccurrenceId,
  UserId,
} from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import type { ProgramCaller, RunCaller } from "../mcp/agent-caller.js";

/** What a started Run fixture names of its live binding. */
export interface RunBindingFixture {
  readonly userId: UserId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly environmentId: EnvironmentId;
  readonly runnerId: RunnerId;
  readonly runnerBootId: string;
  readonly bindingGeneration: number;
}

/** A Run as the Home authenticates it, carrying its live binding claims. */
export function runCallerOf(
  f: RunBindingFixture,
  accessMode: ThreadAccessMode = "full-access",
): RunCaller {
  const now = Math.floor(Date.now() / 1000);
  const claims: RunToolScope = {
    aud: "opensteer-run-tools",
    iss: "opensteer-host",
    iat: now,
    exp: now + 3600,
    jti: randomUUID(),
    requestedBy: f.userId,
    threadId: f.threadId,
    runId: f.runId,
    environmentId: f.environmentId,
    runnerId: f.runnerId,
    runnerBootId: f.runnerBootId,
    bindingGeneration: f.bindingGeneration,
  };
  return {
    kind: "run",
    key: `run:${f.runId}`,
    userId: f.userId,
    accessMode,
    claims,
    thread: { id: f.threadId, environmentId: f.environmentId, accessMode, purpose: "task" },
  } as unknown as RunCaller;
}

/** A firing as the Home authenticates it: the claims of its running occurrence, read from it. */
export async function firingCallerOf(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly threadId: ThreadId;
    readonly occurrenceId: TriggerOccurrenceId;
    readonly accessMode?: ThreadAccessMode;
  },
): Promise<ProgramCaller> {
  const row = await database
    .selectFrom("triggerOccurrences")
    .select(["environmentId", "executionGeneration", "runnerId", "runnerBootId", "triggerId"])
    .where("id", "=", input.occurrenceId)
    .executeTakeFirstOrThrow();
  if (!row.runnerId || !row.runnerBootId) throw new Error("The firing has not started");
  const accessMode = input.accessMode ?? "full-access";
  const now = Math.floor(Date.now() / 1000);
  return {
    kind: "program",
    key: `trigger:${input.occurrenceId}`,
    userId: input.userId,
    accessMode,
    anchor: { id: input.threadId, environmentId: row.environmentId, accessMode },
    program: {
      kind: "trigger",
      aud: "opensteer-trigger-control",
      iss: "opensteer-host",
      iat: now,
      exp: now + 3600,
      jti: randomUUID(),
      environmentId: row.environmentId,
      executionGeneration: row.executionGeneration,
      occurrenceId: input.occurrenceId,
      requestedBy: input.userId,
      runnerBootId: row.runnerBootId,
      runnerId: row.runnerId,
      threadId: input.threadId,
      triggerId: row.triggerId,
    },
  } as unknown as ProgramCaller;
}
