/**
 * Kept for 0.1.808: the command types and agent tools Stable 0.1.808 has that this tree retired,
 * each with what replaced it. A saved automation script, a skill or a connected agent written
 * against 0.1.808 calls them by name; each is answered `bad_request` naming its replacement, where
 * any other name it does not know reads as not found. A type or tool name reveals no target, so
 * this tells a caller under a grant nothing about what it may reach.
 *
 * A retired name would be kept as an alias only where its replacement takes the same input and
 * gives the same output. None does: every `app.*` command and `app_*` tool names the app by
 * `appId` where its replacement names it by `pluginId`, and answers with the app's view where the
 * replacement answers the plugin command's result; a 0.1.808 local server's or package's ID is not
 * the ID of the plugin it became; and a schedule's ask is no longer answered by a command.
 */
interface RetiredName {
  /** What replaced it: a command type, a tool, or how it is done now. */
  readonly now: string;
  /** What a caller needs to use the replacement. */
  readonly how?: string;
}

const appIsPlugin = "An app is now a plugin, and its ID is the same: pass it as pluginId.";
const localServerIsPlugin =
  "A local server is now a plugin's server part, with an ID of its own: find it with opensteer_plugin_list.";

export const retiredNames = {
  // Command types (`opensteer_command`).
  "app.rename": { now: "plugins.rename", how: appIsPlugin },
  "app.start": { now: "plugins.server.start", how: appIsPlugin },
  "app.stop": { now: "plugins.server.stop", how: appIsPlugin },
  "app.delete": { now: "plugins.remove", how: appIsPlugin },
  "app.access.grant": { now: "plugins.share.grant", how: appIsPlugin },
  "app.access.revoke": { now: "plugins.share.revoke", how: appIsPlugin },
  "app.host.deploy": { now: "plugins.hosted.deploy", how: appIsPlugin },
  "app.host.cancel": { now: "plugins.hosted.cancel", how: appIsPlugin },
  "app.host.remove": { now: "plugins.hosted.remove", how: appIsPlugin },
  "integration.server.secrets.set": { now: "plugins.server.secrets.set", how: localServerIsPlugin },
  "plugin.remove": { now: "plugins.remove", how: localServerIsPlugin },
  "plugins.schedule.answer": {
    now: "a Request",
    how: "The person answers a schedule's ask in Needs you; see it with opensteer_state, area requests.",
  },
  // Agent tools, for a run, a program and a connected agent alike.
  app_publish: { now: "opensteer_plugin_publish", how: appIsPlugin },
  app_list: {
    now: "opensteer_plugin_list",
    how: "An app is now a plugin with a page: pass hasPage true.",
  },
  app_start: { now: "opensteer_plugin_start", how: appIsPlugin },
  app_stop: { now: "opensteer_plugin_stop", how: appIsPlugin },
  app_delete: { now: "opensteer_plugin_remove", how: appIsPlugin },
  local_server_add: { now: "opensteer_plugin_publish", how: localServerIsPlugin },
  local_server_list: { now: "opensteer_plugin_list", how: localServerIsPlugin },
  local_server_remove: { now: "opensteer_plugin_remove", how: localServerIsPlugin },
} as const satisfies Readonly<Record<string, RetiredName>>;

/** What a caller of a retired command type or tool is told, or undefined for any other name. */
export function retiredNameMessage(name: string): string | undefined {
  if (!Object.hasOwn(retiredNames, name)) return undefined;
  const retired: RetiredName = retiredNames[name as keyof typeof retiredNames];
  return `${name} is now ${retired.now}.${retired.how ? ` ${retired.how}` : ""}`;
}
