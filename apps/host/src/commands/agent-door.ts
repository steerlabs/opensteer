import { OpensteerError } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { appShareNext, type HostApiCommand } from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import type { Kysely } from "kysely";
import {
  agentAdministrationTypes,
  type AdministrationCommand,
  type AdministrationService,
} from "../administration/administration-service.js";
import type { AppService } from "../apps/app-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import type { PluginOwnerApi } from "../plugins/plugin-owner-api.js";
import { commandAttempts } from "./command-effect.js";
import {
  agentCommandAdmission,
  agentCommandReadmission,
  agentCommandScope,
  type AgentCommandDoor,
  type CommandAuthority,
} from "./dispatch.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import { pluginServerCommandHandler, uiCommandHandler, type CommandRegistry } from "./registry.js";

export type TriggerCommand = Extract<HostApiCommand, { readonly type: `trigger.${string}` }>;

export const agentAutomationTypes: ReadonlySet<CommandType> = new Set([
  "trigger.create",
  "trigger.update",
  "trigger.status.set",
  "trigger.run",
  "trigger.cancel",
  "trigger.secrets.set",
]);

/** The app commands a handler runs for agents as well as the person: access list and cloud hosting. */
export const agentAppTypes: ReadonlySet<CommandType> = new Set([
  "app.start",
  "app.stop",
  "app.access.grant",
  "app.access.revoke",
  "app.host.deploy",
  "app.host.cancel",
  "app.host.remove",
]);
type AppDoorCommand = Extract<
  HostApiCommand,
  {
    readonly type:
      | "app.start"
      | "app.stop"
      | "app.access.grant"
      | "app.access.revoke"
      | "app.host.deploy"
      | "app.host.cancel"
      | "app.host.remove";
  }
>;

export interface AgentAutomationExecutor {
  execute(
    actor: AgentCaller,
    command: TriggerCommand,
    authority: CommandAuthority,
  ): Promise<unknown>;
}

/**
 * The registry agents meet: a command the administration or automation handler runs for agents
 * takes the agent and admits it again at commit; every other command is still the person's, so
 * the door puts it to them.
 */
export function agentCommandRegistry(
  administration: AdministrationService,
  automations?: AgentAutomationExecutor,
  apps?: Pick<
    AppService,
    | "get"
    | "start"
    | "stop"
    | "grantAccess"
    | "revokeAccess"
    | "deployHosted"
    | "cancelHosted"
    | "removeHosted"
  >,
  ui?: Pick<UiBuildService, "command">,
  plugins?: PluginOwnerApi,
): CommandRegistry {
  const personOnly = {
    accepts: "person" as const,
    run: async (): Promise<never> => {
      throw new OpensteerError({
        code: "internal",
        message: "The person's handler is not on the agents' door",
      });
    },
  };
  return Object.fromEntries(
    (Object.keys(commandTable) as CommandType[]).map((type) => [
      type,
      uiCommandHandler(type, ui) ??
        (plugins && pluginServerCommandHandler(type, plugins)) ??
        (agentAdministrationTypes.has(type)
          ? {
              accepts: "any" as const,
              run: async (
                actor: { readonly kind: string },
                command: unknown,
                { authority }: { readonly authority: CommandAuthority | null },
              ) => {
                if (actor.kind === "person" || !authority)
                  throw new OpensteerError({ code: "internal", message: "Not the person's door" });
                // Admitted again where it is written as the door admitted it: the same subject.
                return administration.execute(
                  actor as AgentCaller,
                  command as AdministrationCommand,
                  undefined,
                  authority.subject,
                );
              },
            }
          : apps && agentAppTypes.has(type)
            ? {
                accepts: "any" as const,
                run: async (
                  actor: { readonly kind: string },
                  command: unknown,
                  {
                    authority,
                    replaying,
                  }: { readonly authority: CommandAuthority | null; readonly replaying?: boolean },
                ) => {
                  if (actor.kind === "person" || !authority)
                    throw new OpensteerError({
                      code: "internal",
                      message: "Not the person's door",
                    });
                  // The store admits it again where it writes, as the door admitted it.
                  const appCmd = command as AppDoorCommand;
                  const agentActor = { kind: "agent" as const, authority };
                  switch (appCmd.type) {
                    case "app.start":
                    case "app.stop":
                      return {
                        type: appCmd.type,
                        app: replaying
                          ? await apps.get(authority.caller.userId, appCmd.appId)
                          : await apps[appCmd.type === "app.start" ? "start" : "stop"](
                              { kind: "command", authority, command: appCmd },
                              appCmd.appId,
                            ),
                      };
                    case "app.access.grant":
                      return {
                        type: appCmd.type,
                        shared: true,
                        next: appShareNext,
                        ...(await apps.grantAccess(agentActor, appCmd)),
                      };
                    case "app.access.revoke":
                      return {
                        type: appCmd.type,
                        ...(await apps.revokeAccess(agentActor, appCmd)),
                      };
                    case "app.host.deploy":
                      return {
                        type: appCmd.type,
                        app: (await apps.deployHosted(agentActor, appCmd)).app,
                      };
                    case "app.host.cancel":
                      return {
                        type: appCmd.type,
                        app: await apps.cancelHosted(agentActor, appCmd),
                      };
                    case "app.host.remove":
                      return {
                        type: appCmd.type,
                        app: await apps.removeHosted(agentActor, appCmd),
                      };
                  }
                },
              }
            : automations && agentAutomationTypes.has(type)
              ? {
                  accepts: "any" as const,
                  run: async (
                    actor: { readonly kind: string },
                    command: unknown,
                    { authority }: { readonly authority: CommandAuthority | null },
                  ) => {
                    if (actor.kind === "person")
                      throw new OpensteerError({
                        code: "internal",
                        message: "Not the person's door",
                      });
                    return automations.execute(
                      actor as AgentCaller,
                      command as TriggerCommand,
                      authority!,
                    );
                  },
                }
              : personOnly),
    ]),
  ) as unknown as CommandRegistry;
}

/** The door for one agent's call: the one admission, the scope as the Home has it, its asks. */
export function agentCommandDoor(input: {
  readonly database: Kysely<DatabaseSchema>;
  readonly registry: CommandRegistry;
  readonly propose?: AgentCommandDoor["propose"];
  /** A connection's direct-session task it named: what it does there is its own work. */
  readonly taskId?: string;
  readonly secretDigestKey: Buffer;
}): AgentCommandDoor {
  return {
    registry: input.registry,
    admit: agentCommandAdmission(input.database, input.taskId),
    scope: agentCommandScope(input.database, input.taskId),
    attempts: commandAttempts(input.database),
    readmit: agentCommandReadmission(),
    ...(input.propose ? { propose: input.propose } : {}),
    secretDigestKey: input.secretDigestKey,
  };
}
