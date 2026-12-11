import { AgentConnectionIdSchema, OpensteerError, type UserId } from "@opensteer/core";
import {
  AgentConnectionStore,
  agentOperationCursor,
  listAgentOperations,
  type DatabaseSchema,
} from "@opensteer/database";
import type { AgentConnection } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { withConnectionIdentity } from "./connections/connection-oauth.js";

const activityPageSize = 50;

/**
 * A connection that still stands, as Settings lists it by default (`connectedAgentConnected`):
 * active or paused. One that is stopping, stopped, expired or revoked has ended.
 */
function standing(connection: AgentConnection): boolean {
  return (
    connection.state === undefined || connection.state === "active" || connection.state === "paused"
  );
}

function connectionNotFound(): OpensteerError {
  return new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}

/** Scope is already admitted. Narrow the query before reading any rows. */
export async function readConnectionDirectory(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  visible: "all" | readonly string[],
  input: { readonly connectionId?: string | undefined; readonly before?: string | undefined },
) {
  const connections = new AgentConnectionStore(database);
  const { connectionId, before } = input;
  if (connectionId) {
    if (visible !== "all" && !visible.includes(connectionId)) throw connectionNotFound();
    const [connection] = await connections.list(userId, { ids: [connectionId] });
    if (!connection || !standing(connection)) throw connectionNotFound();
    const page = await listAgentOperations(database, {
      userId,
      connectionId: AgentConnectionIdSchema.parse(connection.id),
      limit: activityPageSize,
      ...(before ? { before: agentOperationCursor(before)! } : {}),
    });
    return {
      operations: page.operations.map((operation) => ({
        id: operation.id,
        tool: operation.tool,
        effect: operation.effect,
        target: {
          kind: operation.target.grant.kind,
          name: operation.target.name,
          device: operation.target.device?.name ?? null,
        },
        state: operation.state,
        outcome: operation.outcome,
        decidedBy: operation.decision?.by ?? null,
        requestId: operation.requestId,
        at: operation.createdAt,
        endedAt: operation.completedAt,
      })),
      nextBefore: page.nextBefore,
    };
  }

  const rows = (
    await connections.list(userId, visible === "all" ? { includeRevoked: true } : { ids: visible })
  ).map(withConnectionIdentity);
  const listed = rows.filter(standing);
  const endedConnections = visible === "all" ? rows.filter((row) => !standing(row)) : [];
  if (!listed.length) return { connections: [], endedConnections };
  const newest = new Map(
    (
      await database
        .selectFrom("agentOperations")
        .select(["connectionId", (eb) => eb.fn.max("createdAt").as("lastOperationAt")])
        .where("userId", "=", userId)
        .where(
          "connectionId",
          "in",
          listed.map(({ id }) => id),
        )
        .groupBy("connectionId")
        .execute()
    ).map((row) => [row.connectionId, row.lastOperationAt]),
  );
  return {
    connections: listed.map((connection) => {
      const last = newest.get(connection.id);
      return {
        ...connection,
        name: connection.label,
        verified:
          connection.identityAtConsent?.kind === "verified" &&
          connection.verificationWithdrawnAt === undefined,
        state: connection.state ?? "active",
        connectedAt: connection.connectedAt ?? connection.createdAt,
        lastOperationAt: last ? new Date(last).toISOString() : null,
      };
    }),
    endedConnections,
  };
}
