import type { EngineAccountMetadata } from "./engine-protocol.js";
import type { Blocked } from "@opensteer/core";
import { accessRequestCall } from "@opensteer/agent-tools/access";

export function pluginTargetBlocked(input: {
  id: string;
  name: string;
  reason: string;
  requirements: Readonly<Record<string, { scope: "app" | "user" }>>;
  canRequestAccount?: boolean;
  /** A connected agent asks through the shared command API. */
  connection?: boolean;
  readiness: EngineAccountMetadata["readiness"];
}): Blocked {
  const missing = Object.entries(input.requirements).filter(([requirement]) => {
    const state = input.readiness[requirement]?.state;
    return state === "consent-needs-review" || state === "required-but-missing";
  });
  const review = missing.some(([name]) => input.readiness[name]?.state === "consent-needs-review");
  return missing.length
    ? {
        code: "sign_in_required",
        message: review
          ? `${input.name} needs its account link reviewed.`
          : `${input.name} needs a connected account.`,
        next:
          input.canRequestAccount === false
            ? "Ask the person to review this account in Plugins. This access does not allow requesting a link."
            : missing
                .map(([requirement, { scope }]) => {
                  const target = { pluginId: input.id, requirement, scope };
                  return input.connection
                    ? `Call opensteer_command ${JSON.stringify({ command: { type: "plugins.account.link", ...target }, reason: "<why you need it>" })}.`
                    : `Call ${accessRequestCall({ kind: "plugin-account", ...target })}.`;
                })
                .join(" ")
                .slice(0, 2000),
      }
    : {
        code: "unavailable",
        message: input.reason.slice(0, 2000),
        next: "The person can check this plugin’s setup in Plugins.",
      };
}

export function pluginAccessBlocked(
  access: "all" | "off" | "read-only" | undefined,
  write: boolean,
): Blocked | undefined {
  if (access !== "off" && !(access === "read-only" && write)) return undefined;
  return {
    code: "access_denied",
    message:
      access === "off" ? "This plugin is Off for agents." : "This plugin is set to Read-only.",
    next: "The person can change this plugin’s access in Plugins.",
  };
}

/** A tool outside a connection's grant: read as absent wherever it is listed or called. */
export const outsideGrant: Blocked = {
  code: "access_required",
  message: "Plugin tool is unavailable to this caller.",
  next: "Continue with the tools you can use.",
};

/**
 * The Home has no listing yet of the tools this agent may find. It prepares one by itself, at its
 * own moments (`PluginListings`); an agent that looks never makes it.
 */
export const pluginNotListed: Blocked = {
  code: "unavailable",
  message: "Opensteer has not been able to read this plugin's tools for you yet.",
  next: "Try again in a minute. If it stays like this, tell the person to check the plugin in Plugins.",
};

/**
 * An agent can publish a plugin's version by itself, and to list its tools that version's code runs
 * with the accounts they are for. So one an agent wrote is listed for no account that asks first.
 */
export const pluginListedOnceAllowed: Blocked = {
  code: "access_denied",
  message:
    "This plugin or its accounts ask first, and an agent wrote this version. The tools of what asks are listed once the person allows it.",
  next: "Tell the person to allow the plugin or an account for agents in Plugins, then look again.",
};

/** A tool that went, or is another than the agent was told of. The call was not sent. */
export const localToolGone: Blocked = {
  code: "not_found",
  message: "This local tool was removed or changed.",
  next: "Search for tools again.",
};

/**
 * Why a plugin tool cannot be called now: the one order every listing (projectTool), every call
 * (callTool) and a connected agent's own path read it in, so a listing never says one reason and
 * the call another.
 * 1. A tool the connection's grant does not hold (a write in an app it holds for reading): outside
 *    the grant, read as absent (`outsideGrant`).
 * 2. The person's own setting for the plugin: Off, or Read-only for a change. The app is in the
 *    grant, so saying it is no leak.
 * 3. For a local provider, its operation's own reason, in the order LocalProviders gives it: the
 *    device's own refusal (its Apps switch, offline, asleep, stopped), then the app's state there
 *    (a permission missing, its helper not running), then the approval's read-only, then the
 *    task's mode.
 */
export function pluginToolReason(input: {
  readonly tool: string;
  readonly write: boolean;
  readonly outsideGrant: boolean;
  readonly setting: "all" | "read-only" | "off" | undefined;
  readonly local?: {
    readonly blocked?: Blocked | undefined;
    readonly toolBlockers?: Readonly<Record<string, Blocked>> | undefined;
  };
}): Blocked | undefined {
  if (input.outsideGrant) return outsideGrant;
  return (
    pluginAccessBlocked(input.setting, input.write) ??
    input.local?.toolBlockers?.[input.tool] ??
    input.local?.blocked
  );
}
