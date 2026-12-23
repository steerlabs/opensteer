import type { UserId } from "@opensteer/core";
import {
  hostFeatureCapabilities,
  type HostApiCommand,
  type HostApiCommandOutput,
} from "@opensteer/protocol";
import type { CommandType } from "@opensteer/protocol/command-table";
import type { HostedHome } from "../browser/hosted-home.js";
import type { BrowserExits } from "../browser/browser-exit.js";

export const browserExitCapability = "hosted-browser-exit-v1" as const;

/** The same installed service backs the Home descriptor, command discovery and execution. */
export function offersBrowserExits(
  hosted: HostedHome | undefined,
): hosted is HostedHome & { exits: BrowserExits } {
  return !!hosted?.exits;
}

/** Released clients still know this wire name. No Home can execute it. */
export function retiredHomeCommand(type: CommandType): boolean {
  return type === "browser.pool.restart";
}

export function homeOffersCommand(
  type: CommandType,
  home?: { readonly offersBrowserExits: () => boolean },
): boolean {
  if (retiredHomeCommand(type)) return false;
  return (
    hostFeatureCapabilities[`command ${type}`] !== browserExitCapability ||
    home?.offersBrowserExits() === true
  );
}

/**
 * The Home's own commands an agent the command door admitted runs as the owner: the person's code
 * for them, with no session. Each one's store does not admit the agent again, so the door records
 * its attempt under the last admission before it acts (`ActorCommandHandler.record`).
 */
export const ownerCoreTypes = [
  "settings.plugin.enabled.set",
  "assignment.cancel",
  "thread.icon.set",
  "thread.group.set",
  "thread.access.update",
  "node.stop",
  "harness.create",
  "harness.update",
  "harness.automaticUpdates.set",
  "harness.delete",
  "harness.authentication.cancel",
  "harness.authentication.logout",
  "machine.access.update",
  "personal.remoteAccess.request",
  "session.revoke",
  "runner.enrollment.retire",
  "browser.session.start",
  "browser.session.close",
  "device.exit.enable",
  "device.exit.disable",
  "browser.exit.set",
] as const satisfies readonly CommandType[];

export type OwnerCoreCommand = Extract<
  HostApiCommand,
  { readonly type: (typeof ownerCoreTypes)[number] }
>;

const ownerCoreTypeSet: ReadonlySet<string> = new Set(ownerCoreTypes);

export function isOwnerCoreCommand(command: HostApiCommand): command is OwnerCoreCommand {
  return ownerCoreTypeSet.has(command.type);
}

/** The other families' commands an agent runs as the owner, each by its family's own code. */
export type OwnerCommand =
  | { readonly kind: "core"; readonly command: OwnerCoreCommand }
  | {
      readonly kind: "device";
      readonly command: Extract<
        HostApiCommand,
        {
          readonly type:
            | "integration.computer.setup.cancel"
            | "integration.computer.session.stop"
            | "integration.computer.policy.set"
            | "integration.computer.app.block";
        }
      >;
    }
  | {
      readonly kind: "connection";
      readonly command: Extract<
        HostApiCommand,
        { readonly type: "connection.update" | "connection.revoke" | "connection.remove" }
      >;
    }
  | {
      readonly kind: "browser-source";
      readonly command: Extract<
        HostApiCommand,
        { readonly type: "browser.source.rename" | "browser.source.revoke" }
      >;
    }
  | {
      readonly kind: "plugin-oauth";
      readonly command: Extract<
        HostApiCommand,
        { readonly type: "plugin.authorization.cancel" | "plugin.oauthApp.remove" }
      >;
    };

/** Runs one owner command for an agent the door admitted; `idempotencyKey` names it in logs. */
export type OwnerCommandRun = (
  userId: UserId,
  command: OwnerCommand,
  idempotencyKey: string,
) => Promise<HostApiCommandOutput>;

const ownerFamilies: Readonly<Record<string, OwnerCommand["kind"]>> = {
  ...Object.fromEntries(ownerCoreTypes.map((type) => [type, "core"])),
  "integration.computer.setup.cancel": "device",
  "integration.computer.session.stop": "device",
  "integration.computer.policy.set": "device",
  "integration.computer.app.block": "device",
  "connection.update": "connection",
  "connection.revoke": "connection",
  "connection.remove": "connection",
  "browser.source.rename": "browser-source",
  "browser.source.revoke": "browser-source",
  "plugin.authorization.cancel": "plugin-oauth",
  "plugin.oauthApp.remove": "plugin-oauth",
};

/** The family an owner command goes to, or undefined for a type the owner path does not run. */
export function ownerCommand(command: HostApiCommand): OwnerCommand | undefined {
  const kind = Object.hasOwn(ownerFamilies, command.type) ? ownerFamilies[command.type] : undefined;
  return kind ? ({ kind, command } as OwnerCommand) : undefined;
}

/** Whether the owner path runs this type for agents. */
export function isOwnerCommandType(type: CommandType): boolean {
  return Object.hasOwn(ownerFamilies, type);
}
