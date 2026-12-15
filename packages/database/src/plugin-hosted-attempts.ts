import { OpensteerError, type AppHostedKind, type UserId } from "@opensteer/core";
import type { Command } from "@opensteer/protocol/command-table";
import type { Kysely, Selectable } from "kysely";
import { commitPersonalMutation } from "./personal-mutation.js";
import { admitPluginServerCommand } from "./plugin-server-attempts.js";
import {
  assertHomeMayStartWork,
  assertHomeTakesChanges,
  type AuthoritySubject,
} from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * A hosted publish's durable attempt, the source of truth for whether it is in flight. Its ID is
 * the operation ID the Home sends to the hosted service; its plugin and version are exact. It is
 * written before `register()`, any upload or any other request leaves the Home, and it outlives
 * the plugin and its hosted row. It ends only on terminal evidence: the service's exact status,
 * or contact lost, which leaves its outcome unknown and is never retried.
 */
export interface HostedAttempt {
  readonly id: string;
  readonly pluginId: string;
  readonly version: number;
  readonly sourceDigest: string;
  readonly connectionId: string | null;
  readonly threadId: string | null;
  readonly outcome: HostedAttemptOutcome | null;
  readonly terminalEvidenceAt: Date | null;
  readonly contactLostAt: Date | null;
  readonly createdAt: Date;
}

/** `verified`: the private check passed. `live`: links serve it. `failed`: it ended and live stayed. `cancelled`: it never took effect. */
export type HostedAttemptOutcome = "verified" | "live" | "failed" | "cancelled";

/** The exact source a hosted version ships. */
export interface HostedSource {
  readonly pluginId: string;
  readonly version: number;
  readonly kind: AppHostedKind;
  readonly snapshotDigest: string;
  readonly archiveSha256: string;
}

export type HostedAttemptActor =
  | { readonly kind: "person"; readonly ownerId: UserId }
  | {
      readonly kind: "command";
      readonly ownerId: UserId;
      readonly subject: AuthoritySubject;
      readonly command: Command;
    };

function attempt(row: Selectable<DatabaseSchema["pluginServerAttempts"]>): HostedAttempt {
  return {
    id: row.id,
    pluginId: row.resourceId,
    version: row.generation,
    sourceDigest: row.sourceDigest!,
    connectionId: row.connectionId,
    threadId: row.threadId,
    outcome: row.previewVerifiedAt ? "verified" : row.outcome,
    terminalEvidenceAt: row.terminalEvidenceAt,
    contactLostAt: row.contactLostAt,
    createdAt: row.createdAt,
  };
}

const conflict = () =>
  new OpensteerError({
    code: "conflict",
    message:
      "A cloud publish is already in progress. Cancel it or wait for it to finish before making another change.",
  });

/**
 * Records a hosted attempt and pins its version's source, in one transaction. An agent's attempt
 * is admitted again here, under its connection's row lock, and carries the grant revision and
 * mode it was admitted with, so Disconnect and narrowing stop it. Answers `replayed` when this
 * same operation was already recorded for the same plugin, version and source.
 */
export async function recordHostedAttempt(
  database: Kysely<DatabaseSchema>,
  actor: HostedAttemptActor,
  input: {
    readonly operationId: string;
    readonly pluginId: string;
    readonly source: HostedSource;
  },
): Promise<{ readonly attempt: HostedAttempt; readonly replayed: boolean }> {
  return commitPersonalMutation(database, async (tx) => {
    // A shared app follows the active version on the owner's behalf, outside
    // command dispatch. Hold the main computer row through this claim so a
    // move cannot seal the Home between admission and recording the attempt.
    if (actor.kind === "person") {
      await assertHomeTakesChanges(tx);
      await assertHomeMayStartWork(tx);
    }
    const execution =
      actor.kind === "command"
        ? await admitPluginServerCommand(tx, actor.ownerId, actor.subject, actor.command)
        : null;
    const plugin = await tx
      .selectFrom("plugins")
      .select(["id", "deleting"])
      .where("id", "=", input.pluginId)
      .where("ownerId", "=", actor.ownerId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!plugin || plugin.deleting)
      throw new OpensteerError({ code: "not_found", message: "App not found" });
    const recorded = await tx
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("id", "=", input.operationId)
      .executeTakeFirst();
    if (recorded) {
      if (
        recorded.backend !== "hosted" ||
        recorded.resourceId !== input.pluginId ||
        recorded.generation !== input.source.version ||
        recorded.sourceDigest !== input.source.archiveSha256
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This publish already named another version. Start a new publish instead.",
        });
      return { attempt: attempt(recorded), replayed: true };
    }
    const open = await tx
      .selectFrom("pluginServerAttempts")
      .select("id")
      .where("backend", "=", "hosted")
      .where("resourceId", "=", input.pluginId)
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirst();
    if (open) throw conflict();
    await tx
      .insertInto("pluginHostedSources")
      .values({ ...input.source, pluginId: input.pluginId })
      .onConflict((oc) => oc.columns(["pluginId", "version"]).doNothing())
      .execute();
    const pinned = await tx
      .selectFrom("pluginHostedSources")
      .select(["snapshotDigest", "archiveSha256"])
      .where("pluginId", "=", input.pluginId)
      .where("version", "=", input.source.version)
      .executeTakeFirstOrThrow();
    if (
      pinned.snapshotDigest !== input.source.snapshotDigest ||
      pinned.archiveSha256 !== input.source.archiveSha256
    )
      throw new OpensteerError({
        code: "conflict",
        message: "This version's hosted source changed. Publish a new version instead.",
      });
    const connection = execution?.agentConnection;
    const row = await tx
      .insertInto("pluginServerAttempts")
      .values({
        id: input.operationId,
        backend: "hosted",
        resourceId: input.pluginId,
        generation: input.source.version,
        sourceDigest: input.source.archiveSha256,
        connectionId: connection?.agentConnectionId ?? null,
        admittedGrantRevision: connection ? connection.grantRevision : null,
        admittedAccessMode: connection ? execution.mode : null,
        threadId: execution?.threadId ?? null,
        runnerId: null,
        runnerBootId: null,
        runnerConnectionId: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { attempt: attempt(row), replayed: false };
  });
}

export async function hostedSource(
  database: Kysely<DatabaseSchema>,
  pluginId: string,
  version: number,
): Promise<HostedSource | undefined> {
  return database
    .selectFrom("pluginHostedSources")
    .select(["pluginId", "version", "kind", "snapshotDigest", "archiveSha256"])
    .where("pluginId", "=", pluginId)
    .where("version", "=", version)
    .executeTakeFirst();
}

export async function hostedAttempt(
  database: Kysely<DatabaseSchema>,
  id: string,
): Promise<HostedAttempt | undefined> {
  const row = await database
    .selectFrom("pluginServerAttempts")
    .selectAll()
    .where("id", "=", id)
    .where("backend", "=", "hosted")
    .executeTakeFirst();
  return row && attempt(row);
}

/** The plugin's one attempt in flight, if any. */
export async function openHostedAttempt(
  database: Kysely<DatabaseSchema>,
  pluginId: string,
): Promise<HostedAttempt | undefined> {
  const row = await database
    .selectFrom("pluginServerAttempts")
    .selectAll()
    .where("backend", "=", "hosted")
    .where("resourceId", "=", pluginId)
    .where("terminalEvidenceAt", "is", null)
    .executeTakeFirst();
  return row && attempt(row);
}

/** Every attempt in flight, whether or not its plugin still exists, for a starting Host. */
export async function openHostedAttempts(
  database: Kysely<DatabaseSchema>,
): Promise<HostedAttempt[]> {
  const rows = await database
    .selectFrom("pluginServerAttempts")
    .selectAll()
    .where("backend", "=", "hosted")
    .where("terminalEvidenceAt", "is", null)
    .orderBy("resourceId")
    .execute();
  return rows.map(attempt);
}

/**
 * Ends exactly this attempt on terminal evidence. `contact-lost` leaves its outcome unknown.
 * Answers false when it had already ended.
 */
export async function settleHostedAttempt(
  database: Kysely<DatabaseSchema>,
  id: string,
  outcome: HostedAttemptOutcome | "contact-lost",
): Promise<boolean> {
  const now = new Date();
  const result = await database
    .updateTable("pluginServerAttempts")
    .set({
      terminalEvidenceAt: now,
      previewVerifiedAt: outcome === "verified" ? now : null,
      outcome: outcome === "contact-lost" || outcome === "verified" ? null : outcome,
      contactLostAt: outcome === "contact-lost" ? now : null,
    })
    .where("id", "=", id)
    .where("backend", "=", "hosted")
    .where("terminalEvidenceAt", "is", null)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}
