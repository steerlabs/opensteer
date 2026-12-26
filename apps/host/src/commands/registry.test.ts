import { describe, expect, it, vi } from "vitest";
import type { AuthenticatedSession } from "@opensteer/core";
import type { HostApiCommand, HostApiServerContext } from "@opensteer/protocol";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";

const routed = vi.hoisted(() => ({ family: [] as string[] }));
vi.mock("../triggers/trigger-routes.js", () => ({
  handleTriggerCommand: async (_s: unknown, c: { type: string }) => {
    routed.family.push("triggers");
    return { type: c.type };
  },
}));
vi.mock("../devices/device-routes.js", () => ({
  handleDeviceCommand: async (_s: unknown, c: { type: string }) => {
    routed.family.push("devices");
    return { type: c.type };
  },
}));
vi.mock("../channels/channel-handlers.js", () => ({
  handleChannelCommand: async (_s: unknown, c: { type: string }) => {
    routed.family.push("channels");
    return { type: c.type };
  },
}));
vi.mock("../server/browser-source-registration.js", async (original) => ({
  ...(await original<object>()),
  handleBrowserSourceCommand: async (_s: unknown, c: { type: string }) => {
    routed.family.push("browser-sources");
    return { type: c.type };
  },
}));
vi.mock("../plugins/plugin-oauth-routes.js", async (original) => ({
  ...(await original<object>()),
  handlePluginOAuthCommand: async (_s: unknown, c: { type: string }) => {
    routed.family.push("plugin-sign-in");
    return { type: c.type };
  },
}));

const { createCommandRegistry } = await import("./registry.js");
const { dispatchCommand } = await import("./dispatch.js");
const { personActor } = await import("./actor.js");

/** Where the person's `commands.dispatch` sent each type before the door existed. */
const expectedFamily = (type: CommandType): string => {
  if (type.startsWith("ui.")) return "ui";
  if (type === "request.command.approve") return "command-requests";
  if (type === "computer.view.close" || type === "computer.view.renew") return "computer-views";
  if (type.startsWith("plugins.")) return "plugins";
  if (
    type.startsWith("browser.source.") ||
    type === "browser.site.remove" ||
    type === "browser.session.sign-in" ||
    type === "browser.sign-in.copy" ||
    type === "browser.sign-in.respond" ||
    type === "browser.password-sign-in.respond"
  )
    return "browser-sources";
  if (type.startsWith("plugin.authorization.") || type.startsWith("plugin.oauthApp."))
    return "plugin-sign-in";
  if (type.startsWith("trigger.")) return "triggers";
  if (type === "access.set") return "access";
  if (type.startsWith("integration.")) return "devices";
  if (type.startsWith("channel.")) return "channels";
  if (type.startsWith("company.")) return "company";
  return "core";
};

describe("the command registry", () => {
  it("sends every type to the family the person's dispatch always used", async () => {
    const context = {
      session: { id: "ses_1", user: { id: "usr_1" } } as unknown as AuthenticatedSession,
    } as unknown as HostApiServerContext;
    const registry = createCommandRegistry({
      triggers: {} as never,
      access: async () => {
        routed.family.push("access");
        return { type: "access.set", outcome: "saved", decision: "ask", revision: "1" };
      },
      channels: {} as never,
      browserSources: {} as never,
      approveCommand: async (_actor, command) => {
        routed.family.push("command-requests");
        return { type: command.type } as never;
      },
      handleCoreCommand: async (command) => {
        routed.family.push("core");
        return { type: command.type } as never;
      },
      computerViews: {
        command: async () => {
          routed.family.push("computer-views");
          return {} as never;
        },
      } as never,
      plugins: {
        command: async (command: { type: string }) => {
          routed.family.push("plugins");
          return { type: command.type };
        },
      } as never,
      company: {
        command: async (_actor, command) => {
          routed.family.push("company");
          return { type: command.type } as never;
        },
      },
      ui: {
        command: async (_actor, command) => {
          routed.family.push("ui");
          return { type: "ui.activate", platform: command.platform, active: null };
        },
      },
      secretDigestKey: Buffer.alloc(32, 0x33),
    });
    // Every plugin command goes through the door to the owner API, for the person and for an
    // admitted agent alike, as do the ui commands; every other family is the person's.
    const agentHandler = (type: CommandType) =>
      type.startsWith("plugins.") || type.startsWith("ui.");
    for (const type of Object.keys(commandTable) as CommandType[]) {
      routed.family.length = 0;
      expect(registry[type].accepts, type).toBe(agentHandler(type) ? "any" : "person");
      await dispatchCommand(
        personActor(context),
        { type } as HostApiCommand,
        { registry },
        context,
      );
      expect({ type, family: routed.family }).toEqual({ type, family: [expectedFamily(type)] });
    }
  });
});
