import { OpensteerError } from "@opensteer/core";
import { companyOf, type DatabaseSchema } from "@opensteer/database";
import type { HostApiCommand, HostApiCommandOutput } from "@opensteer/protocol";
import { commandTable, type Command, type CommandType } from "@opensteer/protocol/command-table";
import type { Kysely } from "kysely";
import {
  agentAdministrationTypes,
  type AdministrationCommand,
  type AdministrationService,
} from "../administration/administration-service.js";
import type { AgentCaller } from "../mcp/agent-caller.js";
import type { PluginOwnerApi } from "../plugins/plugin-owner-api.js";
import type { AgentTabCommand, TabToolHandlers } from "../mcp/handlers/tabs.js";
import type { ProductToolHandlers } from "../mcp/handlers/product.js";
import type { ThreadService } from "../threads/thread-service.js";
import { isOwnerCommandType, ownerCommand, type OwnerCommandRun } from "./owner-commands.js";
import { commandAttempts } from "./command-effect.js";
import {
  agentCommandAdmission,
  agentCommandReadmission,
  agentCommandScope,
  agentPluginBindingWidens,
  type AgentCommandDoor,
  type CommandAuthority,
} from "./dispatch.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import {
  pluginCommandHandler,
  uiCommandHandler,
  type AccessCommand,
  type ActorCommandHandler,
  type CommandRegistry,
} from "./registry.js";

export type TriggerCommand = Extract<HostApiCommand, { readonly type: `trigger.${string}` }>;

export const agentAutomationTypes: ReadonlySet<CommandType> = new Set([
  "trigger.create",
  "trigger.update",
  "trigger.status.set",
  "trigger.reschedule",
  "trigger.run",
  "trigger.cancel",
  "trigger.secrets.set",
]);

export interface AgentAutomationExecutor {
  execute(
    actor: AgentCaller,
    command: TriggerCommand,
    authority: CommandAuthority,
  ): Promise<unknown>;
}

/** What the agents' door runs for an admitted agent, as the Host wires it. */
export interface AgentCommandFamilies {
  readonly access?: () => AccessCommand | undefined;
  readonly administration: AdministrationService;
  readonly automations?: AgentAutomationExecutor | undefined;
  readonly ui?: Pick<UiBuildService, "command"> | undefined;
  readonly plugins?: PluginOwnerApi | undefined;
  readonly tabs?: Pick<TabToolHandlers, "command"> | undefined;
  readonly threads?: AgentThreads | undefined;
  readonly requests?: Pick<ProductToolHandlers, "answerRequest"> | undefined;
  /** The owner's own code for a command its store does not admit an agent in; set once wired. */
  readonly owner?: (() => OwnerCommandRun | undefined) | undefined;
}
export type AgentThreads = Pick<
  ThreadService,
  | "start"
  | "write"
  | "sendMessage"
  | "resume"
  | "setLimitRecovery"
  | "steer"
  | "cancel"
  | "move"
  | "configure"
  | "interrupt"
  | "stopBackgroundWork"
  | "recheckThreadStop"
  | "stopTask"
>;

const agentTabTypes: ReadonlySet<CommandType> = new Set([
  "tab.open",
  "tab.close",
  "tab.reopen",
  "tab.organize",
  "tab.group.update",
  "tab.group.delete",
  "tab.group.close",
]);
const agentThreadTypes: ReadonlySet<CommandType> = new Set([
  "thread.start",
  "thread.rename",
  "thread.done.set",
  "thread.sendMessage",
  "thread.inputQueue.resume",
  "thread.limitRecovery.set",
  "thread.input.steer",
  "thread.input.cancel",
  "thread.input.move",
  "thread.execution.update",
  "run.interrupt",
  "thread.stop.recheck",
  "thread.backgroundWork.stop",
  "thread.stop",
]);

/** An agent's command the door admitted: the agent and the authority it was admitted under. */
function agentHandler(
  run: (
    agent: AgentCaller,
    command: HostApiCommand,
    authority: CommandAuthority,
  ) => Promise<unknown>,
  record?: true,
): ActorCommandHandler<CommandType> {
  return {
    accepts: "any",
    ...(record ? { record } : {}),
    run: async (actor, command, { authority }) => {
      if (actor.kind === "person" || !authority)
        throw new OpensteerError({ code: "internal", message: "Not the person's door" });
      return (await run(actor, command as HostApiCommand, authority)) as HostApiCommandOutput;
    },
  };
}

/**
 * The registry agents meet: every command the rule may run now has a handler that takes the
 * agent. Its own family's store admits it again at commit where it can; where it cannot (the
 * owner's code, run with no session), the door records the attempt under its last admission
 * first. What stays the person's reads as asked by the rule, never for want of a handler.
 */
export function agentCommandRegistry(families: AgentCommandFamilies): CommandRegistry {
  const { administration, automations, ui, plugins, tabs, threads, requests, owner } = families;
  const personOnly = {
    accepts: "person" as const,
    run: async (): Promise<never> => {
      throw new OpensteerError({
        code: "internal",
        message: "The person's handler is not on the agents' door",
      });
    },
  };
  const handler = (type: CommandType): CommandRegistry[CommandType] => {
    const shared = uiCommandHandler(type, ui) ?? (plugins && pluginCommandHandler(type, plugins));
    if (shared) return shared as CommandRegistry[CommandType];
    if (type === "access.set")
      return agentHandler(async (agent, command, authority) => {
        const run = families.access?.();
        if (!run || command.type !== "access.set")
          throw new OpensteerError({ code: "not_found", message: "Access settings unavailable." });
        return run(command, { ownerUserId: agent.userId, identity: authority.identity });
      });
    if (tabs && agentTabTypes.has(type))
      // As the subject the door admitted; the tab authority admits it again.
      return agentHandler((agent, command, authority) =>
        tabs.command(agent, authority.subject, command as AgentTabCommand, authority.agentReason),
      );
    if (threads && agentThreadTypes.has(type))
      return agentHandler((agent, command, door) => threadCommand(threads, agent, command, door));
    if (requests && type === "request.respond")
      return agentHandler((agent, command, door) =>
        requests.answerRequest(agent, command as Command<"request.respond">, door),
      );
    if (agentAdministrationTypes.has(type))
      // Admitted again where it is written as the door admitted it: the same subject.
      return agentHandler((agent, command, authority) =>
        administration.execute(
          agent,
          command as AdministrationCommand,
          undefined,
          authority.subject,
        ),
      );
    if (automations && agentAutomationTypes.has(type))
      return agentHandler((agent, command, authority) =>
        automations.execute(agent, command as TriggerCommand, authority),
      );
    if (owner && isOwnerCommandType(type))
      return agentHandler(async (agent, command, authority) => {
        const run = owner();
        const named = ownerCommand(command);
        if (!run || !named)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        return run(
          agent.userId,
          named,
          (command as { readonly idempotencyKey: string }).idempotencyKey,
          authority,
        );
      }, true);
    return personOnly as CommandRegistry[CommandType];
  };
  return Object.fromEntries(
    (Object.keys(commandTable) as CommandType[]).map((type) => [type, handler(type)]),
  ) as unknown as CommandRegistry;
}

/** A task command as the agent: the thread's store admits it again with the door's authority. */
export async function threadCommand(
  threads: AgentThreads,
  agent: AgentCaller,
  command: HostApiCommand,
  door: CommandAuthority,
) {
  switch (command.type) {
    case "thread.stop.recheck":
      return {
        type: command.type,
        ...(await threads.recheckThreadStop(agent, command, AbortSignal.timeout(35_000))),
      };
    case "thread.backgroundWork.stop":
      await threads.stopBackgroundWork(agent, command, door);
      return { type: command.type };
    case "thread.stop":
      return { type: command.type, ...(await threads.stopTask(agent, command, door)) };
    case "thread.start":
      return threads.start(agent, command, undefined, door);
    case "thread.rename": {
      const { thread, asOfSequence } = await threads.write(
        agent,
        {
          action: "rename",
          threadId: command.threadId,
          title: command.title,
          idempotencyKey: command.idempotencyKey,
        },
        door,
      );
      return { type: command.type, thread, asOfSequence };
    }
    case "thread.done.set": {
      const done = await threads.write(
        agent,
        {
          action: command.done ? "done" : "reopen",
          threadId: command.threadId,
          idempotencyKey: command.idempotencyKey,
        },
        door,
      );
      return {
        type: command.type,
        thread: done.thread,
        asOfSequence: done.asOfSequence,
        wasDuplicate: "wasDuplicate" in done ? done.wasDuplicate : false,
      };
    }
    case "thread.sendMessage":
      return threads.sendMessage(agent, command, undefined, door);
    case "thread.inputQueue.resume":
      return { ...(await threads.resume(agent, command, door)), type: command.type };
    case "thread.limitRecovery.set":
      return { ...(await threads.setLimitRecovery(agent, command, door)), type: command.type };
    case "thread.input.steer":
      return { ...(await threads.steer(agent, command, undefined, door)), type: command.type };
    case "thread.input.cancel":
      return { ...(await threads.cancel(agent, command, undefined, door)), type: command.type };
    case "thread.input.move":
      return { ...(await threads.move(agent, command, undefined, door)), type: command.type };
    case "thread.execution.update":
      return threads.configure(agent, command, door);
    case "run.interrupt":
      return { ...(await threads.interrupt(agent, command, door)), type: command.type };
    default:
      throw new OpensteerError({
        code: "internal",
        message: `No task handler for ${command.type}`,
      });
  }
}

/** The door for one agent's call: the one admission, the scope as the Home has it, its asks. */
export function agentCommandDoor(input: {
  readonly database: Kysely<DatabaseSchema>;
  readonly registry: CommandRegistry;
  readonly propose?: AgentCommandDoor["propose"];
  readonly secretDigestKey: Buffer;
  readonly counted?: AgentCommandDoor["counted"];
}): AgentCommandDoor {
  return {
    registry: input.registry,
    company: companyOf(input.database),
    admit: agentCommandAdmission(input.database),
    scope: agentCommandScope(input.database),
    attempts: commandAttempts(input.database),
    readmit: agentCommandReadmission(),
    pluginBindingWidens: agentPluginBindingWidens(input.database),
    ...(input.propose ? { propose: input.propose } : {}),
    ...(input.counted ? { counted: input.counted } : {}),
    secretDigestKey: input.secretDigestKey,
  };
}
