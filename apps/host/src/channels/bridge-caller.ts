import { AgentConnectionIdSchema, OpensteerError, type UserId } from "@opensteer/core";
import {
  admitBridgeSender,
  chatTasksWithdrawnMessage,
  chatWaitingError,
  type BridgeChatSource,
  type OpensteerStore,
} from "@opensteer/database";
import type { ConnectionCaller } from "../mcp/agent-caller.js";

/**
 * A messaging bridge calling the task tools from inside the Home. It has no bearer: each
 * resolve asks the one bridge admission (the live row with grant, mode, policy and sender rule
 * in one statement, then who wrote), under the revision the message was admitted under.
 */
export async function resolveBridgeCaller(
  store: Pick<OpensteerStore, "database">,
  input: {
    readonly ownerUserId: UserId;
    readonly bridgeId: string;
    readonly chat: BridgeChatSource;
  },
): Promise<ConnectionCaller> {
  const admitted = await admitBridgeSender(store.database, {
    ownerUserId: input.ownerUserId,
    bridgeId: input.bridgeId,
    externalUserId: input.chat.sender.externalUserId,
    expectedRevision: input.chat.revision,
  });
  if (admitted.kind === "waiting") throw chatWaitingError();
  if (admitted.kind !== "admitted")
    throw new OpensteerError({
      code: "forbidden",
      message: chatTasksWithdrawnMessage,
    });
  const connection = admitted.connection;
  return {
    kind: "connection",
    key: `connection:${connection.agentConnectionId}`,
    connectionId: AgentConnectionIdSchema.parse(connection.agentConnectionId),
    userId: input.ownerUserId,
    accessMode: connection.accessMode,
    grant: connection.grant,
    grantRevision: connection.grantRevision,
    agentConnection: connection,
    // Its admission is the read that signs it in, and refuses it while the person has it stopped.
    stopped: false,
    chat: input.chat,
  };
}
