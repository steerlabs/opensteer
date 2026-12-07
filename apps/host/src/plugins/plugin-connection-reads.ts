import { OpensteerError, type UserId } from "@opensteer/core";
import {
  AgentConnectionStore,
  agentOperationCursor,
  listAgentOperations,
  type DatabaseSchema,
} from "@opensteer/database";
import type { AgentConnection } from "@opensteer/protocol";
import type { Kysely } from "kysely";

/**
 * What a plugin page with the owner's Home authority reads of connected agents: the stored facts Opensteer's own
 * list is built from, never a summary in words, a derived "working now", a session or a hidden
 * task. Nothing here writes; answering a Request stays with `ui.openRequest`.
 */
export interface PluginConnectionSummary {
  readonly id: string;
  /** The connection's label. */
  readonly name: string;
  /** The name the client gave itself: self-asserted, never proof of who it is. */
  readonly client: string;
  /** The Home recorded a verified identity at consent, and has not withdrawn it since. */
  readonly verified: boolean;
  /** Where the Home says it stands (`active`, `paused`, `stopping`, ...). */
  readonly state: string;
  readonly connectedAt: string;
  /** When its newest direct operation was admitted; null when it has none. */
  readonly lastOperationAt: string | null;
}

export interface PluginConnectionOperation {
  readonly id: string;
  readonly tool: string;
  readonly effect: "read" | "write";
  readonly target: {
    /** The grant kind it acted on (`browser-profile`, `chrome-tabs`, `computer-app`, ...). */
    readonly kind: string;
    readonly name: string;
    /** The device it ran on, by name; null when none. */
    readonly device: string | null;
  };
  readonly state: string;
  readonly outcome: string | null;
  /** Who allowed it, or `refused`; null while undecided. */
  readonly decidedBy: string | null;
  readonly requestId: string | null;
  readonly at: string;
  readonly endedAt: string | null;
}

export interface PluginConnectionReads {
  /** The owner's connections that still stand (not revoked, expired or removed), newest first. */
  list(userId: UserId): Promise<readonly PluginConnectionSummary[]>;
  /** One standing connection's operations, newest first; any other id reads as not found. */
  activity(
    userId: UserId,
    connectionId: string,
    before?: string,
  ): Promise<{
    readonly operations: readonly PluginConnectionOperation[];
    readonly nextBefore: string | null;
  }>;
}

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

export function connectionNotFound(): OpensteerError {
  return new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}

export function pluginConnectionReads(database: Kysely<DatabaseSchema>): PluginConnectionReads {
  const connections = new AgentConnectionStore(database);
  return {
    async list(userId) {
      // The same standing list Settings shows by default; ended ones are left out, which also
      // spares their per-row cleanup reads.
      const listed = (await connections.list(userId)).filter(standing);
      if (!listed.length) return [];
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
      return listed.map((connection) => {
        const last = newest.get(connection.id);
        return {
          id: connection.id,
          name: connection.label,
          client: connection.clientName,
          verified:
            connection.identityAtConsent?.kind === "verified" &&
            connection.verificationWithdrawnAt === undefined,
          state: connection.state ?? "active",
          connectedAt: connection.connectedAt ?? connection.createdAt,
          lastOperationAt: last ? new Date(last).toISOString() : null,
        };
      });
    },
    async activity(userId, connectionId, before) {
      const [connection] = await connections.list(userId, { ids: [connectionId] });
      if (!connection || !standing(connection)) throw connectionNotFound();
      const page = await listAgentOperations(database, {
        userId,
        connectionId,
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
    },
  };
}
