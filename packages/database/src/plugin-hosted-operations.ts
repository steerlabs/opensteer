import { OpensteerError } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { connectionState } from "./connection-liveness.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * The Home's record of one hosted publish attempt, kept on the plugin's hosted row:
 * `operation_id` names the attempt to the hosted service, `operation_source_digest` the exact
 * archive it ships, and `operation_connection_id` the connected agent it is charged to.
 *
 * Disconnect set before handoff: the attempt is written here, under the connection's row lock,
 * before the archive or any request leaves the Home. Unknown stays unknown: an attempt is
 * settled only on terminal evidence from the service and is never retried by the Home.
 */
export interface HostedHandoff {
  readonly pluginId: string;
  /** The UUID the deploy metadata carries; replaying it names the same attempt. */
  readonly operationId: string;
  /** SHA-256 of the archive's uncompressed tar stream (`appArchiveSha256`). */
  readonly sourceDigest: string;
  /** The connected agent this publish acts for, or null when the person publishes. */
  readonly connection: { readonly id: string; readonly grantRevision: number } | null;
}

export type HostedHandoffResult = "recorded" | "replayed";

/**
 * Records an attempt before it is handed to the hosted service. The plugin's hosted row must
 * already exist. Runs in its own transaction: the connection row ranks before the hosted row, so
 * no caller may hold a hosted or app row when it calls this.
 */
export async function recordHostedHandoff(
  database: Kysely<DatabaseSchema>,
  input: HostedHandoff,
): Promise<HostedHandoffResult> {
  return database.transaction().execute(async (tx) => {
    if (input.connection) {
      const connection = await tx
        .selectFrom("agentConnections")
        .select("grantRevision")
        .select(connectionState().as("state"))
        .where("id", "=", input.connection.id)
        .forShare()
        .executeTakeFirst();
      if (
        !connection ||
        connection.state !== "live" ||
        connection.grantRevision !== input.connection.grantRevision
      )
        throw new Error("The agent connection changed before this publish could be sent");
    }
    const connectionId = input.connection?.id ?? null;
    const row = await tx
      .selectFrom("pluginHostedDeployments")
      .select(["operationId", "operationSourceDigest", "operationConnectionId"])
      .where("pluginId", "=", input.pluginId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) throw new OpensteerError({ code: "not_found", message: "Hosted plugin not found" });
    if (row.operationId === input.operationId) {
      if (
        row.operationSourceDigest !== input.sourceDigest ||
        row.operationConnectionId !== connectionId
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This publish operation already names a different version",
        });
      return "replayed";
    }
    if (row.operationId !== null)
      throw new OpensteerError({
        code: "conflict",
        message: "Another publish of this plugin is still in progress",
      });
    await tx
      .updateTable("pluginHostedDeployments")
      .set({
        operationId: input.operationId,
        operationSourceDigest: input.sourceDigest,
        operationConnectionId: connectionId,
      })
      .where("pluginId", "=", input.pluginId)
      .execute();
    return "recorded";
  });
}

/**
 * Terminal evidence for one attempt. `live`: the service serves this attempt's archive.
 * `failed`: it ended without replacing what links serve. `cancelled`: it ended, or was fenced
 * before arriving, and changed nothing.
 */
export type HostedOperationOutcome = "live" | "failed" | "cancelled";

/** Settles exactly the named attempt; false when it is no longer the plugin's open attempt. */
export async function settleHostedOperation(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly pluginId: string;
    readonly operationId: string;
    readonly outcome: HostedOperationOutcome;
  },
): Promise<boolean> {
  const cleared = {
    operationId: null,
    operationSourceDigest: null,
    operationConnectionId: null,
  } as const;
  const result = await database
    .updateTable("pluginHostedDeployments")
    .set(
      input.outcome === "live"
        ? { ...cleared, liveSourceDigest: sql<string | null>`operation_source_digest` }
        : input.outcome === "failed"
          ? { ...cleared, failureSourceDigest: sql<string | null>`operation_source_digest` }
          : cleared,
    )
    .where("pluginId", "=", input.pluginId)
    .where("operationId", "=", input.operationId)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

export interface OpenHostedAttempt {
  readonly pluginId: string;
  readonly operationId: string;
  readonly sourceDigest: string | null;
}

/** The hosted attempts still open for a connection: Disconnect stops each one exactly. */
export async function openHostedAttempts(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
): Promise<OpenHostedAttempt[]> {
  const rows = await database
    .selectFrom("pluginHostedDeployments")
    .select(["pluginId", "operationId", "operationSourceDigest"])
    .where("operationConnectionId", "=", connectionId)
    .where("operationId", "is not", null)
    .orderBy("pluginId")
    .execute();
  return rows.map((row) => ({
    pluginId: row.pluginId,
    operationId: row.operationId!,
    sourceDigest: row.operationSourceDigest,
  }));
}

/** Every archive digest a hosted row still names: live, in flight, or the failed attempt. */
export async function referencedHostedDigests(
  database: Kysely<DatabaseSchema>,
): Promise<Set<string>> {
  const rows = await database
    .selectFrom("pluginHostedDeployments")
    .select(["liveSourceDigest", "operationSourceDigest", "failureSourceDigest"])
    .where((eb) =>
      eb.or([
        eb("liveSourceDigest", "is not", null),
        eb("operationSourceDigest", "is not", null),
        eb("failureSourceDigest", "is not", null),
      ]),
    )
    .execute();
  const digests = new Set<string>();
  for (const row of rows)
    for (const digest of [row.liveSourceDigest, row.operationSourceDigest, row.failureSourceDigest])
      if (digest) digests.add(digest);
  return digests;
}
