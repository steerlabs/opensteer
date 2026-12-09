import type { RunnerId } from "@opensteer/core";
import type { Command } from "@opensteer/protocol/command-table";
import { type Kysely, type Selectable } from "kysely";
import { OpensteerError, raisedBeforeEffect } from "@opensteer/core";
import {
  admitCommand,
  admitExecution,
  admitPluginHomeSource,
  commandNotFoundMessage,
  type AuthoritySubject,
} from "./resource-access.js";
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

/** Who publishes or installs a plugin, as data: it crosses to the engine, which commits a sandbox. */
export interface PluginPublisherStanding {
  readonly subject: AuthoritySubject;
  /** An agent's own command, which answers to its command rule; absent for a person's. */
  readonly command?: Command;
  /** A part is read out of Agent home: the Files switch of the computer that holds it. */
  readonly homeSource: boolean;
}

/** The publisher's standing now: read where a publish starts and in the transaction that commits. */
export async function admitPluginPublisher(
  db: Kysely<DatabaseSchema>,
  ownerUserId: import("@opensteer/core").UserId,
  standing: PluginPublisherStanding,
  activity?: Parameters<typeof admitPluginHomeSource>[2],
) {
  const execution = standing.command
    ? await admitPluginServerCommand(db, ownerUserId, standing.subject, standing.command)
    : await admitExecution(db, { ownerUserId, subject: standing.subject });
  if (standing.homeSource) {
    const source = await admitPluginHomeSource(db, execution, activity);
    if (standing.command ? source.answer !== "now" : source.answer === "not_found")
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: commandNotFoundMessage }),
      );
  }
  return execution;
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
