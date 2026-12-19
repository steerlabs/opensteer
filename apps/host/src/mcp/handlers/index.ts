import type { AgentPersonTools } from "./agent-person.js";
import { refused } from "@opensteer/core";
import { discoverHandler } from "./discover.js";
import { TabToolHandlers } from "./tabs.js";
import type { BrowserToolHandlers } from "./browser.js";
import { administrationToolHandlers, type AdministrationToolHandlers } from "./administration.js";

import type { ProductToolHandlers } from "./product.js";
import type { DeviceToolHandlers } from "./devices.js";
import type { TriggerToolHandlers } from "./triggers.js";

export type { AgentToolHandlers, ToolCall, ToolInput } from "./types.js";
import type { AgentToolHandlers, ToolCall } from "./types.js";
import type { PluginToolHandlers } from "./plugins.js";
import type { CommandTools } from "./commands.js";

export function agentToolHandlers(options: {
  readonly administration: AdministrationToolHandlers;
  readonly product: ProductToolHandlers;
  readonly visuals?: Pick<AgentToolHandlers, "html_preview" | "html_render">;
  readonly agentPerson?: AgentPersonTools;
  readonly devices: DeviceToolHandlers;
  readonly triggers: TriggerToolHandlers;
  readonly tabs: TabToolHandlers;
  readonly discoverSources?: Parameters<typeof discoverHandler>[1];
  /** The browser for connected agents; absent on a Home without direct work. */
  readonly browser?: BrowserToolHandlers;
  readonly plugins?: PluginToolHandlers;
  /** Home commands through the one door; absent on a Home without the door wired. */
  readonly commands?: CommandTools;
}): Partial<AgentToolHandlers> {
  const p = options.product,
    d = options.devices,
    t = options.triggers;
  const agentPerson = () => {
    if (!options.agentPerson)
      throw refused("conflict", "This Home cannot open a Request for direct work.");
    return options.agentPerson;
  };
  const commands = options.commands;
  const door = () => {
    if (!commands) throw refused("not_found", "Unknown Opensteer tool");
    return commands;
  };
  // The older task tools write through the same door (rule 2, A3).
  if (commands) p?.useDoor(commands);
  const handlers: Partial<AgentToolHandlers> = {
    ...administrationToolHandlers(options.administration),
    ...options.visuals,
    ...(commands
      ? {
          opensteer_commands: (c: ToolCall<"opensteer_commands">) => commands.opensteer_commands(c),
          opensteer_command: (c: ToolCall<"opensteer_command">) => commands.opensteer_command(c),
          opensteer_state: (c: ToolCall<"opensteer_state">) => commands.opensteer_state(c),
        }
      : {}),
    ...options.plugins?.handlers(),
    // Publishing and running a plugin's server change the Home: through the one door (rule 2).
    opensteer_plugin_publish: (c) =>
      door().opensteer_command({
        ...c,
        input: { command: { type: "plugins.publish", ...c.input } },
      }),
    opensteer_plugin_start: (c) =>
      door().opensteer_command({
        ...c,
        input: { command: { type: "plugins.server.start", pluginId: c.input.pluginId } },
      }),
    opensteer_plugin_stop: (c) =>
      door().opensteer_command({
        ...c,
        input: { command: { type: "plugins.server.stop", pluginId: c.input.pluginId } },
      }),
    // Every backing's numbered version and its removal: the person's own commands, as this agent.
    opensteer_plugin_activate: (c) =>
      door().opensteer_command({
        ...c,
        input: { command: { type: "plugins.version.activate", ...c.input } },
      }),
    opensteer_plugin_remove: (c) =>
      door().opensteer_command({
        ...c,
        input: { command: { type: "plugins.remove", pluginId: c.input.pluginId } },
      }),
    ...(options.browser
      ? {
          browser_use: (c: ToolCall<"browser_use">) => options.browser!.browser_use(c),
          browser_connect: (c: ToolCall<"browser_connect">) => options.browser!.browser_connect(c),
        }
      : {}),
    tab_list: (c) => options.tabs.tab_list(c),
    // Opening a tab is the Home's `tab.open`, through the one door like every other caller's.
    tab_open: async (c) => {
      const outcome = await door().opensteer_command({
        ...c,
        input: { command: { type: "tab.open", target: c.input.target } },
      });
      const result =
        outcome.status === "done"
          ? outcome.result
          : outcome.status === "answered" && outcome.outcome.status === "done"
            ? outcome.outcome.result
            : undefined;
      const tab = (result as { readonly tab?: unknown } | undefined)?.tab;
      if (tab) return { tab } as Awaited<ReturnType<AgentToolHandlers["tab_open"]>>;
      if (outcome.status === "pending")
        return {
          status: "pending",
          requestId: outcome.requestId,
          ...("next" in outcome ? { next: outcome.next } : {}),
        };
      // The person's answer to the same call again: what it came to, never a tab it did not open.
      return {
        status:
          outcome.status === "answered" && outcome.outcome.status === "unknown"
            ? "unknown"
            : "failed",
        ...("requestId" in outcome ? { requestId: outcome.requestId } : {}),
      };
    },
    tab_close: (c) => options.tabs.tab_close(c),
    tab_organize: (c) => options.tabs.tab_organize(c),
    tab_group_update: (c) => options.tabs.tab_group_update(c),
    opensteer_ai_account_list: async (c) => await p.opensteer_ai_account_list(c),
    opensteer_task_create: Object.assign(
      async (c: ToolCall<"opensteer_task_create">) =>
        p.opensteer_task_delegate({ ...c, input: { ...c.input, create: true } }),
      {
        authorize: async (c: ToolCall<"opensteer_task_create">) => {
          await p.authorizeDelegation({ ...c, input: { ...c.input, create: true } });
        },
      },
    ),
    opensteer_subagent_read: async (c) => p.opensteer_task_read({ ...c, input: { ...c.input } }),
    opensteer_subagent_stop: Object.assign(
      async (c: ToolCall<"opensteer_subagent_stop">) => p.opensteer_delegation_cancel(c),
      { targets: (c: ToolCall<"opensteer_subagent_stop">) => p.assignmentTargets(c) },
    ),
    opensteer_delegation_wait: async (c) => p.opensteer_task_wait(c),
    opensteer_task_resume: async (c) =>
      p.opensteer_task_queue({ ...c, input: { ...c.input, action: "resume" } }),
    opensteer_task_read: async (c) => await p.opensteer_task_read(c),
    opensteer_task_list: async (c) => await p.opensteer_task_list(c),
    opensteer_task_delegate: Object.assign(
      async (c: ToolCall<"opensteer_task_delegate">) => await p.opensteer_task_delegate(c),
      {
        authorize: async (c: ToolCall<"opensteer_task_delegate">) => {
          await p.authorizeDelegation(c);
        },
      },
    ),
    opensteer_task_wait: async (c) => await p.opensteer_task_wait(c),
    opensteer_task_configure: async (c) => await p.opensteer_task_configure(c),
    opensteer_task_queue: async (c) => await p.opensteer_task_queue(c),
    opensteer_task_send: async (c) => await p.opensteer_task_send(c),
    opensteer_task_update: async (c) => await p.opensteer_task_update(c),
    opensteer_task_interrupt: async (c) => await p.opensteer_task_interrupt(c),
    opensteer_delegation_status: async (c) => await p.opensteer_delegation_status(c),
    opensteer_delegation_cancel: Object.assign(
      async (c: ToolCall<"opensteer_delegation_cancel">) => p.opensteer_delegation_cancel(c),
      {
        targets: (c: ToolCall<"opensteer_delegation_cancel">) => p.assignmentTargets(c),
      },
    ),
    ask_person: (c) =>
      c.caller.kind === "connection"
        ? agentPerson().question({ ...c, caller: c.caller })
        : p.ask_person(c),
    send_to_person: async (c) => await p.send_to_person(c),
    show_to_person: Object.assign(
      async (c: ToolCall<"show_to_person">) => await p.show_to_person(c),
      {
        targets: async (c: ToolCall<"show_to_person">) =>
          "taskId" in c.input.target ? [c.input.target.taskId] : [],
        authorize: async (c: ToolCall<"show_to_person">) => {
          await p.preparePersonShow(c);
        },
      },
    ),
    opensteer_request_list: async (c) =>
      p.opensteer_request_answer({ ...c, input: { ...c.input, action: "list" } }),
    opensteer_request_read: async (c) =>
      p.opensteer_request_answer({ ...c, input: { ...c.input, action: "read", limit: 50 } }),
    opensteer_request_answer: async (c) =>
      await p.opensteer_request_answer({
        ...c,
        input: { ...c.input, action: "respond", limit: 50 },
      }),
    opensteer_request_withdraw: async (c) => await p.opensteer_request_withdraw(c),
    card_request: (c) =>
      c.caller.kind === "connection"
        ? agentPerson().credentials({ ...c, caller: c.caller }, "card")
        : p.card_request(c),
    saved_login_request: (c) =>
      c.caller.kind === "connection"
        ? agentPerson().credentials({ ...c, caller: c.caller }, "login")
        : p.saved_login_request(c),
    chrome_cookies_request: async (c) => await p.chrome_cookies_request(c),
    // One ask, whatever it is for: each kind goes to the domain that grants it.
    access_request: async (c) => {
      const { ask } = c.input;
      switch (ask.kind) {
        case "computer":
          if (ask.access === "apps" || ask.access === "files" || ask.access === "commands")
            return d.requestAppAccess(c, ask);
          return await p.requestComputerAccess(c, ask);
        case "browser-profile":
          return await p.requestBrowserProfile(c, ask);
        case "plugin-account":
          if (!options.plugins) throw refused("conflict", "This Home has no plugins.");
          return await options.plugins.requestAccount(c, ask);
        default:
          return await d.requestAppAccess(c, ask);
      }
    },
    opensteer_automation_read: async (c) => t.read(c),
    opensteer_automation_update: async (c) => t.write(c),
    opensteer_automation_control: async (c) => t.write(c),
    opensteer_automation_list: async (c) => await t.read(c),
    opensteer_automation_create: async (c) => await t.write(c),
    computer_use: async (c) => await d.computer_use(c),
    computer_apps: async (c) => await d.computer_apps(c),
  };
  if (options.discoverSources) {
    const discover = discoverHandler(handlers, options.discoverSources);
    handlers.discover = (call) => {
      if (call.caller.kind !== "connection") throw refused("not_found", "Unknown Opensteer tool");
      return discover({ ...call, caller: call.caller });
    };
  }
  return handlers;
}
