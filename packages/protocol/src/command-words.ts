import {
  commandTable,
  type Command,
  type CommandEditor,
  type CommandFamily,
  type CommandResource,
  type CommandType,
  type EffectClass,
} from "./command-table.js";

import { taskModeNames } from "./access.js";

/**
 * What each command is called where an agent lists them and where the person reviews one: plain
 * words, the screen's words, never the agent's. Exhaustive over the table, like the table itself.
 */
export const commandTitles: { readonly [K in CommandType]: string } = {
  "thread.start": "Start a task with a message",
  "thread.create": "Open a task",
  "thread.rename": "Rename a task",
  "thread.continueOnMainComputer": "Continue a task on your main computer",
  "thread.icon.set": "Change a task's icon",
  "thread.chat.set": "Show a task as a chat",
  "thread.sendMessage": "Send a message to a task",
  "thread.inputQueue.resume": "Resume a task's waiting messages",
  "thread.limitRecovery.set": "Change auto-resume after a usage limit",
  "thread.stop.recheck": "Check whether a stopped task has ended",
  "thread.backgroundWork.stop": "Stop what a task left running",
  "thread.input.steer": "Send a waiting message now",
  "thread.input.cancel": "Cancel a waiting message",
  "thread.input.move": "Reorder a waiting message",
  "thread.input.lease.take": "Edit a waiting message",
  "thread.input.lease.renew": "Keep editing a waiting message",
  "thread.input.lease.release": "Stop editing a waiting message",
  "thread.input.edit": "Change a waiting message",
  "thread.fork": "Fork a task",
  "thread.rewind": "Edit from here",
  "thread.reminder": "Set a task reminder",
  "thread.markUnread": "Mark a task unread",
  "thread.visit": "Mark a task read",
  "thread.place": "Move or pin a task in your list",
  "thread.group.set": "Move a task to a group",
  "task.group.create": "Create a task group",
  "task.group.rename": "Rename a task group",
  "task.group.move": "Move a task group in your list",
  "task.group.delete": "Delete a task group",
  "thread.done.set": "Mark a task done or not done",
  "thread.execution.update": "Change a task's AI engine or model",
  "thread.access.update": "Change a task's access mode",
  "run.interrupt": "Stop a task's current run",
  "thread.stop": "Stop a task and its delegated work",
  "node.stop": "Stop a subagent",
  "assignment.cancel": "Cancel handed-out work",
  "request.respond": "Answer a Request",
  "request.command.approve": "Approve a change an agent proposed",
  "attachment.upload.create": "Start an upload",
  "attachment.upload.discard": "Discard an upload",
  "execution.preferences.remember": "Change the defaults for new tasks",
  "ui.publish": "Publish an interface build",
  "ui.activate": "Switch the active interface",
  "viewer.quietTasks.update": "Change quiet days for tasks",
  "viewer.name.update": "Change your name",
  "settings.aiSetup.finish": "Finish AI setup",
  "settings.idleCompaction.set": "Change idle compaction for Claude",
  "settings.usageLimitRecovery.set": "Change auto-resume after usage limits",
  "notification.preview.register": "Register this device's notification key",
  "harness.create": "Add an AI engine account",
  "harness.update": "Update an AI engine",
  "harness.automaticUpdates.set": "Change automatic updates for AI engines",
  "harness.install": "Install an AI engine",
  "harness.delete": "Remove an AI engine account",
  "harness.model.configure": "Change a model's settings",
  "harness.extraModels.set": "Change an account's extra models",
  "harness.rename": "Rename an AI engine account",
  "harness.enabled.set": "Turn an AI engine account on or off",
  "harness.default.set": "Make an AI engine account the default",
  "harness.authentication.begin": "Sign in to an AI engine account",
  "harness.mcpServer.signIn": "Sign in to an AI engine's MCP server",
  "harness.mcpServer.set": "Turn an AI engine's MCP server on or off",
  "harness.authentication.submit": "Enter an AI engine sign-in",
  "harness.authentication.cancel": "Cancel an AI engine sign-in",
  "harness.authentication.browse": "Open an AI engine sign-in page",
  "harness.authentication.logout": "Sign out of an AI engine account",
  "access.set": "Change what agents may use",
  "machine.keepAwake.set": "Change whether a Mac stays awake while plugged in",
  "machine.rename": "Rename a device",
  "machine.revoke": "Remove a device",
  "machine.access.session.stop": "End a shell session on a device",
  "machine.session.bind": "Link this sign-in to its device",
  "connection.notice.dismiss": "Dismiss an agent access notice",
  "machine.service.stop": "Stop a service a task set up",
  "machine.notice.dismiss": "Dismiss a new device notice",
  "iphone.screen.attach": "Add a Mac to an existing iPhone screen",
  "iphone.screen.detach": "Disconnect an iPhone screen",
  "phone.screen.attach": "Add screen control to a phone",
  "phone.screen.detach": "Turn off screen control on a phone",
  "computer.view.close": "Close a live view",
  "computer.view.renew": "Keep a live view open",
  "runner.enrollment.createLocal": "Add a computer",
  "runner.enrollment.createPhone": "Add a phone",
  "runner.enrollment.retire": "Cancel adding a device",
  "computer.session.stop": "Stop a computer-use session",
  "skill.enabled.set": "Turn a skill on or off",
  "personal.remoteAccess.request": "Change whether your devices reach Opensteer",
  "personal.accountLink.approve": "Add Opensteer to an Opensteer account",
  "personal.accountLink.complete": "Finish adding Opensteer to an Opensteer account",
  "personal.accountLink.resume": "Resume adding Opensteer to an Opensteer account",
  "personal.accountLink.unlink": "Remove Opensteer from its Opensteer account",
  "mainComputer.change.start": "Run your agents on another computer",
  "mainComputer.restore.resume": "Resume after restoring a backup",
  "mainComputer.change.cancel": "Stop moving Opensteer",
  "mainComputer.change.notNow": "Put off moving Opensteer",
  "company.join": "Join a company",
  "company.cancel": "Stop joining a company",
  "company.leave": "Leave the company",
  "company.check": "Check the company's rules now",
  "session.revoke": "Sign out another device",
  "connection.authorize": "Answer a connected agent's request to connect",
  "connection.update": "Change a connected agent's access",
  "connection.revoke": "Disconnect a connected agent",
  "agent.stop": "Stop a connected agent",
  "agent.resume": "Resume a stopped agent",
  "connection.remove": "Remove a disconnected agent from the list",
  "connection.uncertain.acknowledge": "Mark a connected agent's last action checked",
  "connection.intent.create": "Start connecting an agent",
  "connection.token.create": "Create an access token for an agent",
  "plugins.publish": "Publish a plugin",
  "plugins.connection.set": "Change a plugin's connection",
  "plugins.install": "Install a plugin",
  "plugins.update": "Update a plugin",
  "plugins.version.activate": "Switch a plugin's version",
  "plugins.remove": "Remove a plugin",
  "plugins.rename": "Rename a plugin",
  "plugins.share.grant": "Share a plugin's page with anyone who has the link",
  "plugins.share.revoke": "Stop sharing a plugin's page",
  "plugins.server.secrets.set": "Enter a plugin server's secrets",
  "plugins.server.start": "Start a plugin server",
  "plugins.server.install": "Install a plugin server",
  "plugins.server.uninstall": "Uninstall a plugin server",
  "plugins.server.stop": "Stop a plugin server",
  "plugins.hosted.exec": "Run a command on a live app server",
  "plugins.hosted.inspect": "Check a plugin’s cloud release and logs",
  "plugins.hosted.deploy": "Publish a plugin to Opensteer's cloud",
  "plugins.hosted.cancel": "Cancel a cloud plugin publish",
  "plugins.hosted.remove": "Remove a plugin's cloud copy",
  "plugins.account.create": "Add a plugin account",
  "plugins.account.update": "Rename a plugin account",
  "plugins.account.remove": "Remove a plugin account",
  "plugins.account.link": "Link an account to a plugin",
  "plugins.account.unlink": "Unlink an account from a plugin",
  "plugins.schedule.configure": "Change a plugin's schedule",
  "plugins.schedule.run": "Run a plugin schedule now",
  "plugins.workflow.start": "Run a plugin workflow",
  "plugins.workflow.stop": "Stop a plugin workflow",
  "plugins.webhook.remove": "Remove a plugin webhook",
  "plugins.webhook.removal.confirm": "Confirm a webhook was removed at the provider",
  "plugins.webhook.setup.complete": "Finish setting up a webhook",
  "plugin.authorization.prepare": "Prepare a plugin sign-in",
  "plugin.authorization.begin": "Sign in to a plugin account",
  "plugin.authorization.return": "Finish a plugin sign-in",
  "plugin.authorization.cancel": "Cancel a plugin sign-in",
  "plugin.oauthApp.save": "Save a custom sign-in app",
  "plugin.oauthApp.remove": "Remove a custom sign-in app",
  "channel.connection.create": "Connect a chat account",
  "channel.connection.credentials.replace": "Replace a chat account's credentials",
  "channel.connection.computer.create": "Connect Messages on a Mac",
  "channel.connection.status.set": "Pause, resume or disconnect a chat account",
  "channel.chat.create": "Start a chat others can write in",
  "channel.me.link": "Link your own chat identity",
  "browser.session.start": "Open a browser",
  "browser.session.close": "Close a browser",
  "browser.profile.create": "Create a browser profile",
  "browser.profile.rename": "Rename a browser profile",
  "browser.profile.delete": "Delete a browser profile",
  "browser.history.remove": "Remove a page from a profile's history",
  "browser.history.clear": "Clear a profile's history",
  "browser.site.remove": "Remove a site's Chrome sign-in",
  "browser.source.pair": "Pair Chrome",
  "browser.source.rename": "Rename a paired Chrome",
  "browser.source.revoke": "Unpair a Chrome",
  "browser.session.sign-in": "Copy a Chrome sign-in into a browser your agents use",
  "browser.sign-in.copy.dismiss": "Dismiss a sign-in copy result",
  "browser.sign-in.copy": "Copy sign-ins between browsers",
  "browser.sign-in.respond": "Answer a Chrome sign-in Request",
  "browser.password-sign-in.respond": "Answer a saved login or card Request",
  "device.exit.enable": "Add a computer for Cloud Browser traffic",
  "device.exit.disable": "Stop carrying Cloud Browser traffic",
  "browser.exit.set": "Change the Cloud Browser exit for all tabs and agents",
  "tab.open": "Open a tab",
  "tab.close": "Close tabs",
  "tab.reopen": "Reopen a closed tab",
  "tab.activate": "Show a tab",
  "tab.organize": "Arrange tabs",
  "tab.group.update": "Change a tab group",
  "tab.group.delete": "Delete a tab group",
  "tab.group.close": "Close a tab group and its tabs",
  "tab.registerLocal": "Register a local tab",
  "tab.syncLocal": "Sync local tabs",
  "trigger.create": "Create an automation",
  "trigger.update": "Change an automation",
  "trigger.status.set": "Pause, resume or archive an automation",
  "trigger.reschedule": "Reschedule the next automation run",
  "trigger.run": "Run an automation now",
  "trigger.cancel": "Cancel an automation's pending runs",
  "trigger.secrets.set": "Change an automation's secrets",
};

/** Product words people use that are missing from the command names and titles. */
export const commandAliases: Partial<Record<CommandType, string>> = {
  "ui.activate": "use this interface switch theme custom restore standard",
  "ui.publish": "publish switch theme custom interface",
  "settings.usageLimitRecovery.set": "auto-resume usage limit recovery reset",
  "thread.limitRecovery.set": "auto-resume usage limit recovery reset",
  "execution.preferences.remember": "default model default access mode",
  "notification.preview.register": "notifications alerts",
  "thread.chat.set": "personal manager assistant conversation text messages",
};

/** The screen of each family that performs its commands, on the web, the Mac app and the phone. */
const familyEditors: { readonly [F in CommandFamily]: CommandEditor } = {
  tasks: { screen: "task-settings" },
  settings: { screen: "general-settings" },
  engines: { screen: "ai-engines" },
  devices: { screen: "device-access" },
  home: { screen: "remote-access" },
  connections: { screen: "connected-agent" },
  plugins: { screen: "plugin" },
  chats: { screen: "messaging" },
  browser: { screen: "browser-profiles" },
  "tabs-apps": { screen: "tabs" },
  automations: { screen: "automation" },
};
/** Commands no existing screen performs: the person confirms them on a plain card. */
const noEditor = new Set<CommandType>([
  "trigger.reschedule",
  "connection.remove",
  "session.revoke",
  "plugins.webhook.removal.confirm",
  "runner.enrollment.retire",
  "iphone.screen.detach",
  "phone.screen.attach",
  "phone.screen.detach",
]);
const screenFor: Partial<Record<CommandType, CommandEditor>> = {
  "browser.source.pair": { screen: "chrome" },
  "runner.enrollment.createLocal": { screen: "add-device" },
  "runner.enrollment.createPhone": { screen: "add-device" },
  "browser.source.rename": { screen: "chrome" },
  "browser.source.revoke": { screen: "chrome" },
  "browser.site.remove": { screen: "chrome" },
  "browser.session.sign-in": { screen: "chrome" },
  "personal.accountLink.approve": { screen: "account-link" },
  "personal.accountLink.complete": { screen: "account-link" },
  "personal.accountLink.resume": { screen: "account-link" },
  "personal.accountLink.unlink": { screen: "account-link" },
  "mainComputer.change.start": { screen: "account-link" },
  "mainComputer.restore.resume": { screen: "account-link" },
  "mainComputer.change.cancel": { screen: "account-link" },
  "mainComputer.change.notNow": { screen: "account-link" },
};

/** Where the person reviews this command, filled in; null where only a plain card can. */
export function commandEditor(type: CommandType): CommandEditor | null {
  const row = commandTable[type];
  if (row.editor !== undefined) return row.editor;
  if (noEditor.has(type)) return null;
  return screenFor[type] ?? familyEditors[row.family];
}

/**
 * The change in the screen's words, from the table and the command's input only: the title, and
 * what it is done to as the Home names it (a task's title, a device's name). Never the agent's.
 */
export function commandSentence(
  command: Command,
  name: (resource: CommandResource) => string | null,
): string {
  const title =
    command.type === "harness.update" ||
    command.type === "harness.automaticUpdates.set" ||
    command.type === "channel.chat.create"
      ? chosenTitle(command)
      : commandTitles[command.type];
  const resource = (commandTable[command.type].governs as (c: Command) => CommandResource)(command);
  const named = name(resource);
  return named ? `${title}: ${named}` : title;
}

/** Each title's first word as it reads once done: activity says what an agent did (C5). */
const pastTense: Readonly<Record<string, string>> = {
  Add: "added",
  Answer: "answered",
  Approve: "approved",
  Publish: "published",
  Put: "put",
  Archive: "archived",
  Arrange: "arranged",
  Ask: "asked",
  Back: "backed",
  Block: "blocked",
  Cancel: "cancelled",
  Change: "changed",
  Continue: "continued",
  Check: "checked",
  Clear: "cleared",
  Close: "closed",
  Confirm: "confirmed",
  Connect: "connected",
  Copy: "copied",
  Create: "created",
  Delete: "deleted",
  Discard: "discarded",
  Disconnect: "disconnected",
  Dismiss: "dismissed",
  Edit: "edited",
  End: "ended",
  Enter: "entered",
  Finish: "finished",
  Fork: "forked",
  Host: "hosted",
  Install: "installed",
  Uninstall: "uninstalled",
  Join: "joined",
  Keep: "kept",
  Leave: "left",
  Let: "let",
  Link: "linked",
  Make: "made",
  Mark: "marked",
  Move: "moved",
  Open: "opened",
  Pair: "paired",
  Pause: "paused",
  Prepare: "prepared",
  Register: "registered",
  Remove: "removed",
  Rename: "renamed",
  Reopen: "reopened",
  Reorder: "reordered",
  Replace: "replaced",
  Restart: "restarted",
  Resume: "resumed",
  Reschedule: "rescheduled",
  Run: "ran",
  Save: "saved",
  Send: "sent",
  Set: "set",
  Show: "showed",
  Share: "shared",
  Sign: "signed",
  Start: "started",
  Stop: "stopped",
  Switch: "switched",
  Sync: "synced",
  Turn: "turned",
  Unlink: "unlinked",
  Unpair: "unpaired",
  Update: "updated",
};

/** A title's words after the first, as they follow a verb: "Rename a task" gives "a task". */
function titleRest(title: string): { readonly verb: string; readonly rest: string } {
  const space = title.indexOf(" ");
  return space < 0
    ? { verb: title, rest: "" }
    : { verb: title.slice(0, space), rest: title.slice(space) };
}

/**
 * A title that names several changes, as the one this command made: one title covers pausing,
 * resuming and disconnecting a chat account, and activity says which.
 */
function chosenTitle(command: CommandWordsInput): string {
  const input = command as {
    readonly status?: string;
    readonly enabled?: boolean;
    readonly done?: boolean;
    readonly senders?: string;
  };
  switch (command.type) {
    case "channel.chat.create":
      return input.senders === "owner"
        ? "Start a chat with your agents"
        : commandTitles[command.type];
    case "channel.connection.status.set":
      return input.status === "paused"
        ? "Pause a chat account"
        : input.status === "revoked"
          ? "Disconnect a chat account"
          : "Resume a chat account";
    case "trigger.status.set":
      return input.status === "paused"
        ? "Pause an automation"
        : input.status === "archived"
          ? "Archive an automation"
          : "Resume an automation";
    case "harness.update":
      return typeof command.automaticUpdates === "boolean"
        ? `Turn ${command.automaticUpdates ? "on" : "off"} automatic updates for an AI engine`
        : commandTitles[command.type];
    case "harness.automaticUpdates.set":
      return input.enabled === false
        ? "Turn off automatic updates for AI engines"
        : "Turn on automatic updates for AI engines";
    case "harness.enabled.set":
      return input.enabled === false
        ? "Turn off an AI engine account"
        : "Turn on an AI engine account";
    case "skill.enabled.set":
      return input.enabled === false ? "Turn off a skill" : "Turn on a skill";
    case "thread.done.set":
      return input.done === false ? "Mark a task not done" : "Mark a task done";
    default:
      return commandTitles[command.type];
  }
}

/** A command as activity reads it: its type, and whatever input says which change it made. */
export type CommandWordsInput = { readonly type: CommandType } & Readonly<Record<string, unknown>>;

/** What the command did, in the past and lower case: "renamed a task". */
export function commandDoneWords(command: CommandWordsInput): string {
  const { verb, rest } = titleRest(chosenTitle(command));
  return `${pastTense[verb] ?? verb.toLowerCase()}${rest}`;
}

/** What the agent asked for, in its own clause: "asked to rename a task". */
export function commandAskedWords(command: CommandWordsInput): string {
  const { verb, rest } = titleRest(chosenTitle(command));
  return `asked to ${verb.toLowerCase()}${rest}`;
}

/** Whether every title's first word has its past form here: the table's words test it. */
export function commandPastTenseKnown(type: CommandType): boolean {
  return titleRest(chosenTitle({ type })).verb in pastTense;
}

/** The class of a face, from the worst it can do to the least, for the one a card speaks of. */
const severity: readonly EffectClass[] = [
  "identity",
  "secret",
  "widen-other",
  "approve",
  "destroy",
  "widen-self",
  "narrow",
  "preference",
  "read",
  "person-view",
];

/** The face a card speaks of: the one admitted, or the most it could be while only the store can tell. */
export function commandAskedFace(type: CommandType, face: number | undefined): number {
  const faces = commandTable[type].faces;
  if (face !== undefined && faces[face]) return face;
  let worst = 0;
  faces.forEach((candidate, index) => {
    if (severity.indexOf(candidate.class) < severity.indexOf(faces[worst]!.class)) worst = index;
  });
  return worst;
}

/**
 * Where an automation's script would run, and as whom, as the Home read it from the anchor task's
 * device (T4): the parts of one sentence, the device's own name already quoted as an outside name.
 * Nothing about a sandbox: a script runs as that user, with what that user may do.
 */
export interface CommandScriptPlace {
  /** "on your Mac", "on this Cloud Computer", "on this server", "on the computer". */
  readonly where: string;
  /** The device's name, quoted, where it is not the Home's own computer. */
  readonly name: string | null;
  /** "you" on the person's Mac; "its user" elsewhere. */
  readonly as: "you" | "its user";
}

/**
 * Facts the Home read about an automation when building approval words (O2): never agent-supplied.
 */
export interface CommandAutomationContext {
  /** Existing secret names on the automation, so a names-only ask can note replacements. */
  readonly existingSecretNames?: readonly string[];
  /** Whether the proposing agent can change this automation's script without asking. */
  readonly proposerCanChangeScript?: boolean;
  /** How many secrets this automation holds (count only, never values or names), or `"unknown"` for an unbackfilled pre-0119 sealed row. */
  readonly secretCount?: number | "unknown";
  /** Whether a connected agent is proposing to act on the person's own automation. */
  readonly runsAsOwner?: boolean;
}

/**
 * What a command gives, and to whom, when it widens something, in the person's words; null when
 * it gives nothing to anyone, or when only what is stored can tell: a change of access is compared
 * with that by the Home, which says it itself. From the table and the input only, never the
 * agent's description, and, for a script an automation will run, the place the Home read (`place`)
 * and automation facts.
 */
export function commandGives(
  command: Command,
  face: number,
  place?: CommandScriptPlace | null,
  automation?: CommandAutomationContext | null,
): string | null {
  const shape = commandTable[command.type].faces[face];
  if (!shape || shape.class === "narrow") return null;
  const input = command as unknown as Record<string, unknown>;
  switch (command.type) {
    case "browser.exit.set":
      return command.applyNow
        ? "This restarts the Cloud Browser for all tabs and agents. Unsaved page changes will be lost."
        : "All Cloud Browser tabs and agents will use this connection.";
    case "device.exit.enable":
      return "Sites the Cloud Browser opens could see that computer’s internet address.";
    case "channel.connection.create":
    case "channel.connection.computer.create":
      return "Opensteer could receive and send messages with that account.";
    case "channel.chat.create":
      return input.senders === "anyone"
        ? "Anyone in that conversation could ask your agents to work."
        : "You could ask your agents to work from that conversation.";
    case "channel.connection.status.set":
      return "Its chats reach your agents again.";
    case "personal.remoteAccess.request":
      // The rest renews or repeats what the person set before.
      return command.intent.action !== "configure"
        ? null
        : command.intent.mode === "private"
          ? "Your other devices could reach Opensteer over your private network."
          : "Your other devices could reach Opensteer over the internet.";
    case "runner.enrollment.createLocal":
    case "runner.enrollment.createPhone":
      return "It adds a device your agents may then use.";
    case "browser.source.pair":
      return "This Home could use approved site sign-ins from Chrome.";
    case "harness.authentication.begin":
      return "Tasks using this AI engine can run under the account you choose.";
    case "channel.me.link":
      return "Opensteer will recognize the chat account that sends the code as yours.";
    case "iphone.screen.attach":
      return "This Mac could connect to your iPhone screen.";
    case "phone.screen.attach":
      return "Agents could use this phone's screen, as far as you allow it.";
    case "plugins.webhook.setup.complete":
      return "This plugin could receive events from the provider.";
    case "ui.activate":
      return command.buildId && command.platform === "web"
        ? "The custom interface runs with your Opensteer session and can act on your behalf."
        : null;
    case "thread.access.update":
      return `This task would be set to ${taskModeNames[command.accessMode]}.`;
    case "execution.preferences.remember": {
      const changes = [];
      if (command.accessMode !== undefined)
        changes.push(`New tasks would be set to ${taskModeNames[command.accessMode]}.`);
      if (command.allowedModels !== undefined)
        changes.push(
          command.allowedModels === null
            ? "Agents could use all available models."
            : "Only the listed models and providers would be available to agents.",
        );
      if (command.defaultModel !== undefined)
        changes.push(
          command.defaultModel === null
            ? "New tasks would start with the model you used last."
            : `New tasks would start with ${command.defaultModel.modelSelection.modelId}.`,
        );
      if (command.selection !== undefined) changes.push("New tasks would use the selected model.");
      return changes.join(" ") || null;
    }
    case "plugins.schedule.configure":
      return "Its scheduled runs would start by themselves.";
    case "skill.enabled.set":
      return "Agents could use it again.";
    case "plugins.publish":
      return command.pluginId ? "Its new code runs with all the access this plugin has." : null;
    case "plugins.version.activate":
      return "That version's code runs with all the access this plugin has.";
    case "plugins.share.grant":
      return `Anyone who has the link could open this plugin's page, and each new version of it, without an Opensteer account, until ${command.expiresAt ? "the link expires or " : ""}you turn the link off.`;
    case "plugins.hosted.exec":
      return "This can wake the server, read its secrets and change or delete live app data.";
    case "plugins.hosted.deploy":
      return input.previewOnly
        ? "This uploads and privately tests the server in Opensteer's cloud. The live release stays unchanged."
        : "This version can read the app's secrets and change its live data. Existing links will serve it.";
    case "browser.sign-in.copy":
      return shape.class === "approve"
        ? "Your Chrome sign-ins would be copied into a browser your agents use."
        : null;
    case "plugins.account.link":
      return "This plugin could act with that account.";
    case "harness.create":
    case "harness.update":
      return shape.class === "widen-other"
        ? "What your tasks say would be sent to that server."
        : null;
    case "trigger.create":
    case "trigger.update":
    case "trigger.reschedule":
    case "trigger.run":
    case "trigger.status.set": {
      // Only a face that puts a program on the computer (its script, or when it runs).
      if (!shape.lineage) return null;
      const authority = automation?.runsAsOwner ? "It will still use your access." : null;
      if (!place) return authority;
      const parts = [
        `Its script runs ${place.where}${place.name ? ` ${place.name}` : ""}, as ${place.as}.`,
      ];
      const changingScript =
        command.type === "trigger.update" &&
        typeof input.input === "object" &&
        input.input !== null &&
        (input.input as Record<string, unknown>).script !== undefined;
      const secretCount = automation?.secretCount ?? 0;
      if (changingScript && secretCount === "unknown") {
        parts.push("The new script receives this automation's stored secrets.");
      } else if (changingScript && typeof secretCount === "number" && secretCount > 0) {
        parts.push(
          `The new script receives this automation's ${secretCount === 1 ? "1 secret" : `${secretCount} secrets`}.`,
        );
      }
      if (authority) parts.push(authority);
      return parts.join(" ");
    }
    case "trigger.secrets.set": {
      if (shape.class === "destroy") {
        return "Removing a secret cannot be undone; the automation stops receiving it.";
      }
      const rawNames = Array.isArray(input.names)
        ? input.names.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
      const existingSet = new Set(automation?.existingSecretNames ?? []);
      const replacingNames = rawNames.filter((name) => existingSet.has(name));
      const addingNames = rawNames.filter((name) => !existingSet.has(name));
      const formatList = (list: readonly string[]) => {
        const envNames = list.slice(0, 8).map((name) => `OPENSTEER_SECRET_${name}`);
        return `${envNames.join(", ")}${list.length > envNames.length ? ` (+${list.length - envNames.length} more)` : ""}`;
      };
      const valueNoun = rawNames.length === 1 ? "this value" : "these values";
      let base: string;
      if (addingNames.length > 0 && replacingNames.length > 0) {
        base = `Add ${formatList(addingNames)} and replace existing ${formatList(replacingNames)} on the automation's Secrets screen; its script receives ${valueNoun} in its environment.`;
      } else if (replacingNames.length > 0) {
        base = `Replace existing ${formatList(replacingNames)} on the automation's Secrets screen; its script receives ${valueNoun} in its environment.`;
      } else if (addingNames.length > 0) {
        base = `Add ${formatList(addingNames)} on the automation's Secrets screen; its script receives ${valueNoun} in its environment.`;
      } else {
        base =
          "Add these values on the automation's Secrets screen; its script receives them in its environment.";
      }
      if (automation?.proposerCanChangeScript === true) {
        return `${base} This agent can change the script that will read the value without asking you.`;
      }
      if (automation?.proposerCanChangeScript === false) {
        return `${base} This agent cannot change that script without asking you.`;
      }
      return base;
    }
    case "thread.input.edit":
      return "The changed message would be sent as yours.";
    case "viewer.name.update":
    case "personal.accountLink.resume":
    case "personal.accountLink.unlink":
      return "It concerns who you are or your Opensteer account.";
    default:
      return shape.class === "secret"
        ? "Only you type the value, on its own screen in Opensteer; the agent does not send it."
        : null;
  }
}
