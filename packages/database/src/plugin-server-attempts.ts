import { randomUUID } from "node:crypto";
import type { RunnerId } from "@opensteer/core";
import type { Command } from "@opensteer/protocol/command-table";
import { sql, type Kysely, type Selectable } from "kysely";
import { OpensteerError } from "@opensteer/core";
import { admitCommand, commandNotFoundMessage, type AuthoritySubject } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

export interface PluginServerFence {
  readonly runnerId: RunnerId;
  readonly runnerBootId: string;
  readonly runnerConnectionId: string;
}

export interface PluginServerHandoff extends PluginServerFence {
  readonly backend: "http" | "mcp" | "http-mcp";
  readonly resourceId: string;
  readonly transportResourceId?: string | null;
  readonly generation: number;
}

/** Call in the transaction that already holds the command's connection before the placement. */
export async function recordPluginServerHandoff(
  tx: Kysely<DatabaseSchema>,
  execution: Awaited<ReturnType<typeof admitPluginServerCommand>>,
  handoff: PluginServerHandoff,
  id: string = randomUUID(),
) {
  const connection = execution.agentConnection;
  if (!connection) return;
  const resourceId =
    handoff.backend === "mcp"
      ? (
          await tx
            .selectFrom("pluginServers as placement")
            .innerJoin("pluginRegistryVersions as version", (join) =>
              join
                .onRef("version.pluginId", "=", "placement.pluginId")
                .onRef("version.version", "=", "placement.version"),
            )
            .select("placement.pluginId")
            .where(sql<boolean>`version.server->>'backendServerId' = ${handoff.resourceId}`)
            .where("placement.computerId", "=", handoff.runnerId)
            .where("placement.generation", "=", handoff.generation)
            .executeTakeFirstOrThrow()
        ).pluginId
      : handoff.resourceId;
  await tx
    .insertInto("pluginServerAttempts")
    .values({
      ...handoff,
      resourceId,
      transportResourceId: handoff.resourceId === resourceId ? null : handoff.resourceId,
      id,
      connectionId: connection.agentConnectionId,
      admittedGrantRevision: connection.grantRevision,
      admittedAccessMode: execution.mode,
      threadId: execution.threadId,
    })
    .execute();
}

export async function admitPluginServerCommand(
  db: Kysely<DatabaseSchema>,
  ownerUserId: import("@opensteer/core").UserId,
  subject: AuthoritySubject,
  command: Command,
) {
  const admission = await admitCommand(db, { ownerUserId, subject, command });
  if (admission.answer === "now" && admission.execution) return admission.execution;
  throw new OpensteerError({
    code: admission.answer === "ask" ? "forbidden" : "not_found",
    message:
      admission.answer === "ask"
        ? "This agent's access changed before the change was made."
        : commandNotFoundMessage,
    ...(admission.answer === "ask" ? { reason: "authority-changed" } : {}),
  });
}

/** Stop evidence applies to generations the Runner's exact stream acknowledged stopping. */
export async function confirmPluginServerStop(
  db: Kysely<DatabaseSchema>,
  stop: PluginServerHandoff,
  exact = false,
) {
  await db
    .updateTable("pluginServerAttempts")
    .set({ terminalEvidenceAt: new Date() })
    .where("backend", "in", stop.backend === "http" ? ["http", "http-mcp"] : [stop.backend])
    .where((eb) =>
      eb.or([
        eb("resourceId", "=", stop.resourceId),
        eb("transportResourceId", "=", stop.transportResourceId ?? stop.resourceId),
      ]),
    )
    .where("generation", exact ? "=" : "<=", stop.generation)
    .where("runnerId", "=", stop.runnerId)
    .where("runnerBootId", "=", stop.runnerBootId)
    .where("runnerConnectionId", "=", stop.runnerConnectionId)
    .where("terminalEvidenceAt", "is", null)
    .execute();
}

/** A Runner-placed server attempt: the table's shape check holds its connection and stream. */
export type RunnerServerAttempt = Omit<
  Selectable<DatabaseSchema["pluginServerAttempts"]>,
  | "backend"
  | "connectionId"
  | "admittedGrantRevision"
  | "admittedAccessMode"
  | "runnerId"
  | "runnerBootId"
  | "runnerConnectionId"
> &
  PluginServerHandoff & {
    readonly connectionId: string;
    readonly admittedGrantRevision: number;
    readonly admittedAccessMode: NonNullable<
      Selectable<DatabaseSchema["pluginServerAttempts"]>["admittedAccessMode"]
    >;
  };

export async function pluginServerAttempt(
  db: Kysely<DatabaseSchema>,
  id: string,
): Promise<RunnerServerAttempt | undefined> {
  const row = await db
    .selectFrom("pluginServerAttempts")
    .selectAll()
    .where("id", "=", id)
    .where("backend", "<>", "hosted")
    .executeTakeFirst();
  return row as RunnerServerAttempt | undefined;
}
