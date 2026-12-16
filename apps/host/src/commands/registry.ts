import { OpensteerError } from "@opensteer/core";
import type { AccessWriter } from "@opensteer/database";
import {
  type AccessSetCommand,
  type AccessSetResult,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiServerContext,
  type PluginCommand,
} from "@opensteer/protocol";
import { commandTable, type Command, type CommandType } from "@opensteer/protocol/command-table";
import type { ChannelService } from "../channels/channel-service.js";
import { handleChannelCommand, type ChannelCommand } from "../channels/channel-handlers.js";
import type { ComputerViewService } from "../computer-use/computer-view-service.js";
import {
  handleDeviceCommand,
  type DeviceCommand,
  type DeviceRpcOptions,
} from "../devices/device-routes.js";
import { handlePluginOAuthCommand, isPluginOAuthCommand } from "../plugins/plugin-oauth-routes.js";
import type { PluginOAuthService } from "../plugins/plugin-oauth-service.js";
import {
  isPluginCommand,
  pluginCommandsAdmittedAtEffect,
  type PluginOwnerApi,
} from "../plugins/plugin-owner-api.js";
import {
  handleBrowserSourceCommand,
  isBrowserSourceCommand,
  type BrowserSourceCommand,
  type BrowserSourceRpcOptions,
} from "../server/browser-source-registration.js";
import { requireSession } from "../server/rpc-context.js";
import { handleTriggerCommand } from "../triggers/trigger-routes.js";
import type { TriggerService } from "../triggers/trigger-service.js";
import type { UiBuildService, UiCommand } from "../ui/ui-build-service.js";
import type { Actor, CommandProposal, PersonActor } from "./actor.js";
import type { CommandAuthority } from "./dispatch.js";
import { presenceFor, type PresenceCheck } from "./presence.js";

/**
 * A handler written for the person: it reaches the store with the session's user as authority, so
 * only a `PersonActor` may call it. An agent's command for it waits for the person instead.
 */
export interface PersonCommandHandler<K extends CommandType> {
  readonly accepts: "person";
  run(
    actor: PersonActor,
    command: Command<K>,
    context: HostApiServerContext,
  ): Promise<HostApiCommandOutput>;
}
/**
 * A handler written for agents too: it takes the actor and hands its store the authority the door
 * made, which the store admits again in the effect's transaction. The person reaches it with no
 * authority, as today.
 */
export interface ActorCommandHandler<K extends CommandType> {
  readonly accepts: "any";
  /**
   * Its store does not admit the agent again in the effect's own transaction: the door records
   * the attempt under its last admission before it acts, whatever its effect, so a Disconnect
   * meanwhile waits for it and nothing runs for a caller that may no longer act.
   */
  readonly record?: true;
  run(
    actor: Actor,
    command: Command<K>,
    on: {
      readonly context: HostApiServerContext | null;
      readonly authority: CommandAuthority | null;
      readonly replaying?: boolean;
    },
  ): Promise<HostApiCommandOutput>;
}
export type CommandHandler<K extends CommandType> =
  PersonCommandHandler<K> | ActorCommandHandler<K>;
export type CommandRegistry = { readonly [K in CommandType]: CommandHandler<K> };

type TriggerCommand = Extract<HostApiCommand, { readonly type: `trigger.${string}` }>;
export type CoreCommand = Exclude<
  HostApiCommand,
  | Extract<HostApiCommand, { type: `computer.view.${string}` }>
  | Extract<HostApiCommand, { type: "access.set" }>
  | TriggerCommand
  | DeviceCommand
  | ChannelCommand
  | BrowserSourceCommand
  | PluginCommand
  | UiCommand
>;

/** `access.set`, the one write to what agents may use, as the Host wires it. */
export type AccessCommand = (
  command: AccessSetCommand,
  writer: AccessWriter,
) => Promise<AccessSetResult>;

/** The families the person's commands reach, as the Host wires them. */
export interface CommandFamilies {
  /** The person's approval of a command an agent proposed: it runs that command through the door. */
  readonly approveCommand?: (
    actor: PersonActor,
    command: Command<"request.command.approve">,
    context: HostApiServerContext,
  ) => Promise<HostApiCommandOutput>;
  readonly triggers: TriggerService;
  readonly devices: DeviceRpcOptions;
  readonly channels: ChannelService;
  readonly browserSources: BrowserSourceRpcOptions;
  readonly access?: AccessCommand | undefined;
  readonly handleCoreCommand: (
    command: CoreCommand,
    context: HostApiServerContext,
    readmit?: CommandProposal["readmit"],
  ) => Promise<HostApiCommandOutput>;
  readonly computerViews?: ComputerViewService | undefined;
  readonly plugins?: PluginOwnerApi | undefined;
  readonly pluginOAuth?: PluginOAuthService | undefined;
  readonly secretDigestKey: Buffer;
  readonly ui?: Pick<UiBuildService, "command"> | undefined;
  /** The one presence check, for a handler that asks only when its change widens. */
  readonly presence?: PresenceCheck;
}

/** One entry per command type: the family handler the person's `commands.dispatch` used. */
export function createCommandRegistry(families: CommandFamilies): CommandRegistry {
  const registry: Partial<Record<CommandType, CommandHandler<CommandType>>> = {};
  for (const type of Object.keys(commandTable) as CommandType[])
    registry[type] = uiCommandHandler(type, families.ui) ??
      pluginCommandHandler(type, families.plugins, families.presence) ?? {
        accepts: "person",
        run: familyHandler(type, families),
      };
  registry["access.set"] = {
    accepts: "person",
    run: async (actor, command, context) => {
      if (command.type !== "access.set" || !families.access)
        throw new OpensteerError({ code: "not_found", message: "Access settings unavailable." });
      const { type, idempotencyKey, ...request } = command;
      return families.access(command, {
        ownerUserId: actor.userId,
        identity: {
          type,
          idempotencyKey,
          request,
          requestedBy: actor.userId,
          authoritySource: { kind: "person", ...actor.proposal?.proposedBy },
          ...(actor.proposal?.readmit ? { admit: actor.proposal.readmit } : {}),
        },
        widens: presenceFor(families.presence, actor.session, command, context),
      });
    },
  };
  return registry as CommandRegistry;
}

/** Every plugin command, for the person and for agents the door admitted. */
export function pluginCommandHandler(
  type: CommandType,
  plugins: PluginOwnerApi | undefined,
  presence?: PresenceCheck,
): ActorCommandHandler<CommandType> | undefined {
  if (!isPluginCommand({ type })) return;
  return {
    accepts: "any",
    ...(pluginCommandsAdmittedAtEffect.has(type) ? {} : { record: true as const }),
    run(actor, command, { authority, context }) {
      if (!plugins)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      const plugin = command as PluginCommand;
      return authority
        ? plugins.agentCommand(plugin, authority)
        : plugins.command(
            plugin,
            context!,
            actor.kind === "person" ? actor.proposal : undefined,
            context?.session ? presenceFor(presence, context.session, command, context) : undefined,
          );
    },
  };
}

export function uiCommandHandler(
  type: CommandType,
  ui: Pick<UiBuildService, "command"> | undefined,
): ActorCommandHandler<CommandType> | undefined {
  if (!type.startsWith("ui.")) return;
  return {
    accepts: "any",
    run(actor, command, { authority, context }) {
      if (!ui)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      return ui.command(actor, command as UiCommand, authority, context?.signal);
    },
  };
}

/** The family a command type goes to, in the order the person's dispatch has always tried them. */
function familyHandler(
  type: CommandType,
  families: CommandFamilies,
): (
  actor: PersonActor,
  command: HostApiCommand,
  context: HostApiServerContext,
) => Promise<HostApiCommandOutput> {
  const probe = { type } as HostApiCommand;
  if (type === "request.command.approve")
    return async (actor, command, context) => {
      if (!families.approveCommand)
        throw new OpensteerError({ code: "not_found", message: "Request not found" });
      return families.approveCommand(actor, command as Command<"request.command.approve">, context);
    };
  if (type === "computer.view.close" || type === "computer.view.renew")
    return async (_actor, command, context) => {
      const owner = requireSession(context).user.id;
      const computerViews = families.computerViews;
      if (!computerViews)
        throw new OpensteerError({
          code: "conflict",
          reason: "computer-view-unsupported",
          message: "This Host does not support owner views.",
        });
      return {
        type: command.type,
        view: await computerViews.command(
          owner,
          command as Command<"computer.view.close" | "computer.view.renew">,
        ),
      } as HostApiCommandOutput;
    };
  if (isBrowserSourceCommand(probe))
    return (_actor, command, context) =>
      handleBrowserSourceCommand(families.browserSources, command as BrowserSourceCommand, context);
  // Plugin account sign-in.
  if (isPluginOAuthCommand(probe))
    return (_actor, command, context) =>
      handlePluginOAuthCommand(
        families.pluginOAuth,
        command as Parameters<typeof handlePluginOAuthCommand>[1],
        context,
      );
  if (type.startsWith("trigger."))
    return (actor, command, context) =>
      handleTriggerCommand(
        families.triggers,
        command as TriggerCommand,
        context,
        actor,
        families.secretDigestKey,
      );
  if (isDeviceCommand(type))
    return (_actor, command, context) =>
      handleDeviceCommand(families.devices, command as DeviceCommand, context);
  if (type.startsWith("channel."))
    return (_actor, command, context) =>
      handleChannelCommand(families.channels, command as ChannelCommand, context);
  return (actor, command, context) =>
    families.handleCoreCommand(command as CoreCommand, context, actor.proposal?.readmit);
}

function isDeviceCommand(type: CommandType): boolean {
  switch (type) {
    case "integration.disconnect":
    case "integration.computer.setup.request":
    case "integration.computer.setup.cancel":
    case "integration.computer.session.stop":
    case "integration.computer.setup.set":
    case "integration.computer.setup.respond":
    case "integration.computer.policy.set":
    case "integration.computer.app.block":
    case "integration.grant.create":
    case "integration.grant.revoke":
      return true;
    default:
      return false;
  }
}
