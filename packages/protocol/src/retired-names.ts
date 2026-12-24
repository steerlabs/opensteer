/**
 * The command types and agent tools released Homes had that this tree retired, each with what
 * replaced it. A saved automation script, a skill or a connected agent calls them by name; each is answered `bad_request` naming its replacement only
 * when the caller holds (command door) or is offered (tool door) that replacement, and reads as
 * not found otherwise.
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

interface RetiredCommandName extends RetiredName {
  /**
   * When `now` is not a single command type, the command types on the same subject whose holding
   * admits naming the replacement.
   */
  readonly heldWith?: readonly string[];
}

const appIsPlugin = "An app is now a plugin, and its ID is the same: pass it as pluginId.";
const oneRule =
  "Name what the rule is about: a device, its apps or files, one app, a phone's screen, photos, location, calendar, contacts or reminders, or a plugin on one computer or account.";
const localServerIsPlugin =
  "A local server is now a plugin's server part, with an ID of its own: find it with opensteer_plugin_list.";

export const retiredCommandNames = {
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
  "plugins.access.set": { now: "access.set", how: oneRule },
  "machine.access.update": { now: "access.set", how: oneRule },
  "integration.computer.setup.request": { now: "access.set", how: oneRule },
  "integration.computer.app.block": { now: "access.set", how: oneRule },
  "integration.disconnect": { now: "access.set", how: oneRule },
  "integration.computer.session.stop": { now: "computer.session.stop" },
  "settings.plugin.enabled.set": {
    now: "skill.enabled.set",
    how: "It takes the skill's name. A plugin follows its rule: use access.set.",
  },
  "plugins.schedule.answer": {
    now: "a Request",
    heldWith: ["plugins.schedule.configure", "plugins.schedule.run"],
    how: "The person answers a schedule's ask in its task; see it with opensteer_state, area requests.",
  },
} as const satisfies Readonly<Record<string, RetiredCommandName>>;

export const retiredToolNames = {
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

function formatRetiredName(name: string, retired: RetiredName): string {
  return `${name} is now ${retired.now}.${retired.how ? ` ${retired.how}` : ""}`;
}

/** What a caller of a retired command type is told, or undefined for any other name. */
export function retiredCommand(
  name: string,
): (RetiredCommandName & { readonly message: string }) | undefined {
  if (!Object.hasOwn(retiredCommandNames, name)) return undefined;
  const retired: RetiredCommandName = retiredCommandNames[name as keyof typeof retiredCommandNames];
  return { ...retired, message: formatRetiredName(name, retired) };
}

/** What a caller of a retired agent tool is told, or undefined for any other name. */
export function retiredTool(
  name: string,
): (RetiredName & { readonly message: string }) | undefined {
  if (!Object.hasOwn(retiredToolNames, name)) return undefined;
  const retired: RetiredName = retiredToolNames[name as keyof typeof retiredToolNames];
  return { ...retired, message: formatRetiredName(name, retired) };
}
