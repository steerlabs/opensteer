import { AppSchema, OpensteerError } from "@opensteer/core";
import { appListItem, type AppActor, type AppService } from "../../apps/app-service.js";
import type { AgentCaller } from "../agent-caller.js";
import { requireRun } from "../operations.js";
import type { AgentToolHandlers, ToolCall } from "./types.js";
import type { CommandTools } from "./commands.js";

type AppToolName = "app_publish" | "app_list" | "app_start" | "app_stop" | "app_delete";

/** Agents reach the same person-owned lifecycle the Apps page uses. */
export function appToolHandlers(
  apps: Pick<AppService, "publish" | "list" | "start" | "stop" | "delete">,
  commands?: Pick<CommandTools, "opensteer_command">,
): Pick<AgentToolHandlers, AppToolName> {
  const actor = (caller: AgentCaller): AppActor => {
    if (caller.kind === "run") return { kind: "run", claims: caller.claims };
    if (caller.kind === "program") return { kind: "program", caller };
    return { kind: "run", claims: requireRun(caller).claims };
  };
  const lifecycle = async (
    action: "start" | "stop",
    c: ToolCall<"app_start"> | ToolCall<"app_stop">,
  ) => {
    if (!commands || (c.caller.kind !== "connection" && !c.caller.agentConnection))
      return { app: await apps[action](actor(c.caller), c.input.appId, c) };
    c.signal?.throwIfAborted();
    const result = await commands.opensteer_command({
      ...c,
      input: {
        command: { type: action === "start" ? "app.start" : "app.stop", appId: c.input.appId },
      },
    });
    const outcome = result.status === "answered" ? result.outcome : result;
    if (outcome.status === "done" || outcome.status === "done-by-person") {
      const data = "result" in outcome ? outcome.result : undefined;
      const app = AppSchema.safeParse(
        data && typeof data === "object" && "app" in data ? data.app : undefined,
      );
      if (app.success) return { app: app.data };
      const reader =
        c.caller.kind === "connection"
          ? { kind: "connection" as const, caller: c.caller }
          : actor(c.caller);
      const current = (await apps.list(reader, undefined, c)).find(
        ({ appId }) => appId === c.input.appId,
      );
      if (!current)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      return { app: current };
    }
    const requestId = "requestId" in result ? result.requestId : undefined;
    if (outcome.status === "pending")
      throw new OpensteerError({
        code: "conflict",
        reason: "asks-person",
        message: "This needs the person in Opensteer.",
        details: { requestId },
      });
    throw new OpensteerError({
      code: "conflict",
      reason: outcome.status === "unknown" ? "outcome_unknown" : outcome.status,
      message:
        "message" in outcome && typeof outcome.message === "string"
          ? outcome.message
          : `The app ${action} request ended with status ${outcome.status}.`,
      ...(requestId ? { details: { requestId } } : {}),
    });
  };
  return {
    app_publish: async (c) =>
      apps.publish(
        c.caller.kind === "program"
          ? { kind: "program", caller: c.caller }
          : requireRun(c.caller).claims,
        c.operationKey,
        c.input,
        c,
      ),
    app_list: async (c) => ({
      apps: (
        await apps.list(
          c.caller.kind === "connection"
            ? { kind: "connection", caller: c.caller }
            : actor(c.caller),
          c.input.query,
          c,
        )
      ).map(appListItem),
    }),
    app_start: (c) => lifecycle("start", c),
    app_stop: (c) => lifecycle("stop", c),
    app_delete: async (c) => {
      await apps.delete(actor(c.caller), c.input.appId, c);
      return { appId: c.input.appId, deleted: true as const };
    },
  };
}
