import { grantOffersTool } from "@opensteer/agent-tools";
import { OpensteerError, agentGrantAccess } from "@opensteer/core";
import {
  OpensteerStore,
  TriggerStore,
  lineageAllowsPersonalContext,
  resolveResourceAccess,
  type DatabaseSchema,
} from "@opensteer/database";
import type { Transaction } from "kysely";
import { callerLineage, callerThread } from "../agent-caller.js";
import type { LocalServerRegistry } from "../../local-servers/local-server-registry.js";
import { requireRun, operationId } from "../operations.js";
import { settings } from "../tool-access.js";
import type { AgentToolHandlers, ToolCall } from "./types.js";

type LocalServerMutation = "local_server_add" | "local_server_remove";

function authorization(tool: LocalServerMutation, call: ToolCall<LocalServerMutation>) {
  const { caller, signal } = call;
  return {
    checkLive: call.checkLive,
    authorizeInTransaction: async (transaction: Transaction<DatabaseSchema>) => {
      signal?.throwIfAborted();
      if (caller.kind === "connection") requireRun(caller);
      if (caller.kind === "run")
        await new OpensteerStore(transaction).assertActiveGrant(caller.claims);
      if (caller.kind === "program") {
        const triggers = new TriggerStore(transaction);
        if (caller.program.kind === "trigger")
          await triggers.assertActiveExecutionBinding(caller.program);
        else await triggers.assertActiveWatchBinding(caller.program);
      }
      const { execution } = await resolveResourceAccess(transaction, {
        ownerUserId: caller.userId,
        agentBindingId: caller.key,
        threadId: callerThread(caller).id,
        explicitAccess: "read-write",
      });
      const lineage = execution.agentConnection;
      // MCP uses the current task mode for the person's own Runs and programs.
      const accessMode = lineage ? execution.mode : (execution.taskMode ?? execution.mode);
      settings({ ...caller, accessMode }, []);
      if (
        !lineageAllowsPersonalContext(lineage) ||
        !grantOffersTool(lineage?.grant, tool, accessMode)
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      signal?.throwIfAborted();
    },
  };
}

export function localServerToolHandlers(registry: LocalServerRegistry): Partial<AgentToolHandlers> {
  return {
    local_server_add: async (c) => {
      if (c.caller.kind === "connection") requireRun(c.caller);
      const { operationKey: _operationKey, ...registration } = c.input;
      return registry.add(
        { userId: c.caller.userId, threadId: callerThread(c.caller).id },
        registration,
        operationId(c.caller, c.operationKey, "local_server_add"),
        authorization("local_server_add", c),
      );
    },
    local_server_list: async (c) => {
      // A selected grant sees only the local servers it names.
      const grant = callerLineage(c.caller)?.grant;
      return {
        servers: await registry.list(c.caller.userId, undefined, (serverId) =>
          grant?.scope === "selected"
            ? agentGrantAccess(grant, {
                kind: "plugin",
                target: { kind: "local-server", serverId },
              }) !== null
            : true,
        ),
      };
    },
    local_server_remove: async (c) => {
      if (c.caller.kind === "connection") requireRun(c.caller);
      return registry.remove(
        { userId: c.caller.userId },
        c.input.name,
        operationId(c.caller, c.operationKey, "local_server_remove"),
        authorization("local_server_remove", c),
      );
    },
  };
}
