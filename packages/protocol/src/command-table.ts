import {
  approvedCommandResult,
  isLoopbackHostname,
  isOpensteerCommandTool,
  type CompanyOnly,
  type ToolIdentity,
} from "@opensteer/core";
import { parseHttpEndpointBaseUrl } from "@opensteer/shared/httpEndpoint";
import { z } from "zod";
import { UiBuildSchema } from "./ui-builds.js";
import { accessChangeTarget, accessTargetKey } from "./access.js";
import { PluginLinkProposalSchema, PluginWebhookProposalSchema } from "./plugins.js";
import {
  hostApi,
  AccountUnlinkSchema,
  AgentThreadSendMessageSchema,
  AgentThreadStartSchema,
  HarnessSignInProposalSchema,
  InterfaceChoiceSchema,
  IphoneScreenAttachProposalSchema,
  type HostApiCommand,
} from "./host-api.js";

/**
 * What every Home command governs and what it does, as data. One row per command type of
 * `hostApi["commands.dispatch"]`; the mapped type below makes a type without a row, or a row
 * without a type, a compile error. The answer a caller gets is not written here: it is
 * `commandRule` in `@opensteer/database` (resource-access.ts), read from these classes and
 * scopes. `command-table.rows.json` holds the expected answer for every type, face and caller,
 * and `command-table.test.ts` / `command-rule.test.ts` check this file and the rule against it.
 */
export type CommandType = HostApiCommand["type"];
export type Command<K extends CommandType = CommandType> = Extract<
  HostApiCommand,
  { readonly type: K }
>;

/** The groups `opensteer_commands` pages by. */
export const commandFamilies = [
  "tasks",
  "settings",
  "engines",
  "devices",
  "home",
  "connections",
  "plugins",
  "chats",
  "browser",
  "tabs-apps",
  "automations",
] as const;
export type CommandFamily = (typeof commandFamilies)[number];

/**
 * What a command does to authority. `narrow` takes authority away or ends something;
 * `widen-self` gives the caller's own work more; `approve` lifts a gate the person set;
 * `widen-other` gives authority to another principal; `person-view` is the person's own screen
 * and device state, and their own approval of what an agent proposed, never an agent's to change
 * or to ask about.
 */
export const effectClasses = [
  "read",
  "preference",
  "narrow",
  "widen-self",
  "approve",
  "widen-other",
  "destroy",
  "secret",
  "identity",
  "person-view",
] as const;
export type EffectClass = (typeof effectClasses)[number];

/**
 * How the rule reads the resource a command governs:
 * - `task`: work of a task (its inputs, Runs, Requests, tabs, automations). Your own agent below
 *   Full access may change it when it is its own task work; a connection, in its lineage.
 * - `nameable`: something a selected grant can name (a browser profile, a paired Chrome, a plugin, a
 *   device with what belongs to it).
 * - `new`: a new nameable thing; outside any selected grant until the person grants it.
 * - `home`: Home-wide (engines, defaults, devices as such, Remote access); a selected grant never
 *   names it.
 * - `connection`: a connection; a connected agent reaches only its own.
 * - `other-connection`: always another principal's connection (a consent, a settled entry, a chat
 *   account and its chats): never a connected agent's, `everything` included.
 */
export type CommandScope = "task" | "nameable" | "new" | "home" | "connection" | "other-connection";

export interface CommandFace {
  readonly class: EffectClass;
  /** A second class that applies to the same face (a new device also returns a secret). */
  readonly also?: "secret";
  /**
   * What it registers is code that runs later, unattended, with nothing asking along the way: below
   * Full access the person is asked, even on the caller's own task work, since the mode would not
   * be there to ask when it runs.
   */
  readonly fullAccess?: true;
  /**
   * An effect the mode's read-write ceiling governs (Full access or Auto): in Approval required,
   * even on its own task work, the person is asked, as every tool that writes asks there.
   */
  readonly readWrite?: true;
  /** Only the person may do this. Agents cannot even propose this face for review. */
  readonly personOnly?: true;
  /**
   * What it starts goes on after the command returns. True uses the governed thing's lineage.
   * "person" means the effect has no connection lineage that can Stop or Disconnect it.
   */
  readonly lineage?: true | "person";
}

export type CommandResourceKind = (typeof commandResourceKinds)[number];
/** Every kind of thing a command can govern. */
export const commandResourceKinds = [
  "task",
  "request",
  "automation",
  "tabs",
  "tab-group",
  "assignment",
  "app",
  "engine",
  "device",
  "device-session",
  "enrollment",
  "session",
  "connection",
  "browser-profile",
  "browser-session",
  "chrome",
  "plugin",
  "plugin-account",
  "plugin-sign-in",
  "skill",
  "access",
  "chat-account",
  "home",
] as const;

/**
 * The thing a command changes, read from its input and nothing else: stable ids, sorted, no
 * prose, so two commands that change the same thing name it the same way. `id` is null for a new
 * or Home-wide one; `ids` holds a set of them (sorted); `task` is the task the input says the
 * effect happens in; `mode` is the access mode new work asks for.
 */
export interface CommandResource {
  readonly kind: CommandResourceKind;
  readonly id: string | null;
  readonly ids?: readonly string[];
  readonly task?: string;
  readonly mode?: string;
}

/** The resource as one canonical string: the same thing always reads the same. */
export function commandResourceKey(resource: CommandResource): string {
  return JSON.stringify([
    resource.kind,
    resource.id,
    resource.ids ? [...resource.ids].sort() : null,
    resource.task ?? null,
    resource.mode ?? null,
  ]);
}

/** Which existing ask the person already has, when this command is the answer to it. */
export interface CommandAnsweredAsk {
  readonly kind: "request" | "consent";
  readonly id: string;
}

export type CommandRow<K extends CommandType = CommandType> = CommandFacts<K> &
  (AddingRow<K> | OtherRow<K>);
/** What a company may keep the person's own of out (`limits.companyOnly`), or null for none of it. */
type Adds<K extends CommandType> =
  CompanyOnly | null | ((command: Command<K>) => CompanyOnly | null);
interface AddingRow<K extends CommandType> {
  readonly scope: CommandScope;
  /** `faces[0]` is the primary class. */
  readonly faces: readonly [CommandFace, ...CommandFace[]];
  /**
   * What it adds of the person's own, which their company may not allow. Every row that makes a new
   * thing, gives somebody else authority or says who something is has to say it. Stopping, removing,
   * signing out and reducing add nothing. Plugins have a door of their own, since the company's come
   * through it too; a tool added to an engine's own setup counts as one here.
   */
  readonly adds: Adds<K>;
}
interface OtherRow<K extends CommandType> {
  readonly scope: Exclude<CommandScope, "new" | "other-connection">;
  readonly faces: readonly [OwnFace, ...OwnFace[]];
  readonly adds?: Adds<K>;
}
type OwnFace = CommandFace & {
  readonly class: Exclude<EffectClass, "identity" | "widen-other">;
};

interface CommandFacts<K extends CommandType> {
  readonly family: CommandFamily;
  /** Changes the interface that runs with the person's session on the Home. */
  readonly personOnHome?: true;
  /** A narrower input than the personal command, for both discovery and execution. */
  readonly agentSchemas?: (selected: boolean) => readonly z.ZodObject[];
  /**
   * Which face the input shows. Undefined when only the stored state can tell: then the store
   * decides at commit and the caller is held to the strictest face until it does.
   */
  readonly face?: (command: Command<K>) => number | undefined;
  /**
   * The kinds of thing `governs` names, as data: what a selected grant must hold of for the type
   * to be listed, by the same reach rule admission applies to the thing itself.
   */
  readonly governsKinds: readonly CommandResourceKind[];
  readonly governs: (command: Command<K>) => CommandResource;
  /**
   * Input paths that carry secret values (dotted, nested included): redacted from stored Requests,
   * command identities, and schemas for asking callers. Unless also listed in `agentMaySet`, an
   * agent may never send them, even when admitted `now`.
   */
  readonly secretFields?: readonly string[];
  /**
   * Subset of `secretFields` that an agent admitted `now` may supply directly (only
   * `trigger.secrets.set.set`, where an own-lineage Full-access agent can already write the
   * script that reads them). Every other `secretFields` path stays person-only.
   */
  readonly agentMaySet?: readonly string[];
  /**
   * The faces that answer an ask the person already has (a Request, a consent, a setup), allowing
   * or declining it, and what they answer. The answer is the person's own input: an agent is
   * pointed at that ask, never runs it and never opens another one.
   */
  readonly answersAsk?: {
    readonly faces: readonly number[];
    readonly of: (command: Command<K>) => CommandAnsweredAsk;
  };
  /**
   * A narrower goal completed on the person's own screen. The agent can only
   * propose it. Omit the local inputs when matching a successful personal write.
   */
  readonly personProposal?: {
    readonly localFields: readonly string[];
    readonly next: string;
  };
  /** Facts for the agent about what remains after success and who can complete it. */
  readonly after?: (output: unknown) => string | undefined;
  /** Where the person reviews and changes it before approving; null where no screen exists. */
  readonly editor?: CommandEditor | null;
  /**
   * Its handler changes the Home's database alone, in one transaction, with nothing after the
   * commit that can fail: a throw means nothing happened. Absent, it may act outside the Home's
   * database (a Runner, a browser, a device, a provider, files) or after its commit, so a throw
   * leaves its outcome unknown. Each row's reason, with its handler's line, is in the rows file.
   */
  readonly effect?: "database";
  /** Even at Full access, an eligible agent must ask the person to approve this command. */
  readonly requiresHumanApproval?: true;
}

/** The screen that performs a command, filled in for the person to review. */
export interface CommandEditor {
  readonly screen: string;
}

export type CommandTable = { readonly [K in CommandType]: CommandRow<K> };

const resource = (kind: CommandResourceKind, id: string | null = null): CommandResource => ({
  kind,
  id,
});
const task = (command: { readonly threadId: string }) => resource("task", command.threadId);
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();
/**
 * Whether an engine account's source fields send its tasks to a server other than the engine's
 * own: a base URL that is not this device's loopback (read the way model servers are), or a
 * Google Cloud project. An address that does not parse is treated as elsewhere.
 */
function sendsTasksElsewhere(config: Readonly<Record<string, string>> | undefined): boolean {
  if (!config) return false;
  if (
    config.gcpProject !== undefined ||
    config.foundryResource !== undefined ||
    config.enterpriseDomain !== undefined
  ) {
    return true;
  }
  if (config.baseUrl === undefined) return false;
  const url = parseHttpEndpointBaseUrl(config.baseUrl);
  return url === null || !isLoopbackHostname(url.hostname);
}
const home = (area: string) => () => resource("home", area);
const one = <Class extends EffectClass>(cls: Class, extra: Omit<CommandFace, "class"> = {}) =>
  [{ class: cls, ...extra }] as const;
const personView = { class: "person-view" } as const;
const two = <First extends CommandFace, Second extends CommandFace>(first: First, second: Second) =>
  [first, second] as const;
/** The store's view decides (the stored policy, revision or Request kind). */
const stored = () => undefined;

export const commandTable: CommandTable = {
  // Tasks, inputs, Requests
  "thread.start": {
    family: "tasks",
    agentSchemas: () => [AgentThreadStartSchema],
    scope: "task",
    faces: one("widen-self"),
    governsKinds: ["task"],
    governs: (c) => ({
      ...resource("task", c.parentThreadId ?? null),
      ...(c.execution?.accessMode ? { mode: c.execution.accessMode } : {}),
    }),
    effect: "database",
  },
  // Released apps only: an agent starts a task with its message.
  "thread.create": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: (c) => ({
      ...resource("task", c.parentThreadId ?? null),
      ...(c.accessMode ? { mode: c.accessMode } : {}),
    }),
    effect: "database",
  },
  "thread.rename": {
    family: "tasks",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.continueOnMainComputer": {
    family: "tasks",
    scope: "task",
    // It leaves the computer its files are on, or a Run there nobody saw stop: the person's word.
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.icon.set": {
    family: "tasks",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.chat.set": {
    family: "tasks",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.sendMessage": {
    family: "tasks",
    agentSchemas: () => [AgentThreadSendMessageSchema],
    scope: "task",
    faces: one("widen-self"),
    governsKinds: ["task"],
    governs: (c) => ({
      ...task(c),
      ...(c.execution?.accessMode ? { mode: c.execution.accessMode } : {}),
    }),
  },
  "thread.inputQueue.resume": {
    family: "tasks",
    scope: "task",
    // The inputs it releases run in the task's lineage, or their own (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.limitRecovery.set": {
    family: "tasks",
    scope: "task",
    // It lets a stopped task go on, now or at its reset, in that task's lineage (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.stop.recheck": {
    family: "tasks",
    scope: "task",
    faces: one("narrow", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
  },
  "thread.backgroundWork.stop": {
    family: "tasks",
    scope: "task",
    faces: one("narrow", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.steer": {
    family: "tasks",
    scope: "task",
    // A waiting input steers the running Run, in that Run's lineage (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.cancel": {
    family: "tasks",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.move": {
    family: "tasks",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.lease.take": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.lease.renew": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.lease.release": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.input.edit": {
    family: "tasks",
    scope: "task",
    // The new revision is written as the person's own words and may carry their files: only they
    // edit it. An agent withdraws its own message and sends another.
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.fork": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.rewind": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.reminder": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.markUnread": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.visit": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.place": {
    family: "tasks",
    scope: "task",
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.group.set": {
    family: "tasks",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  // Made from a task, it arranges the person's list as `thread.place` does.
  "task.group.create": {
    family: "tasks",
    scope: "home",
    faces: two({ class: "preference" }, personView),
    face: (c) => (c.threadId === undefined ? 0 : 1),
    governsKinds: ["home"],
    governs: home("task-groups"),
    effect: "database",
  },
  "task.group.rename": {
    family: "tasks",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("task-groups"),
    effect: "database",
  },
  // Where a person's groups stand in their list is theirs, as where their tasks stand is.
  "task.group.move": {
    family: "tasks",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("task-groups"),
    effect: "database",
  },
  "task.group.delete": {
    family: "tasks",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("task-groups"),
    effect: "database",
  },
  "thread.done.set": {
    family: "tasks",
    scope: "task",
    faces: two({ class: "narrow" }, { class: "widen-self" }),
    face: (c) => (c.done ? 0 : 1),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.execution.update": {
    family: "tasks",
    scope: "task",
    // What engine and model the task's later Runs use, in the task's lineage (X11).
    faces: one("preference", { lineage: true }),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.access.update": {
    family: "tasks",
    scope: "task",
    // Lower or equal to the stored mode narrows; higher lifts a gate.
    faces: two({ class: "narrow" }, { class: "approve" }),
    face: stored,
    governsKinds: ["task"],
    governs: task,
  },
  "run.interrupt": {
    family: "tasks",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "thread.stop": {
    family: "tasks",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "node.stop": {
    family: "tasks",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "assignment.cancel": {
    family: "tasks",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["assignment"],
    governs: (c) => resource("assignment", c.assignmentId),
    effect: "database",
  },
  "request.respond": {
    family: "tasks",
    scope: "task",
    // An answer to an agent's question; allowing a permission; declining. The Request decides.
    faces: [
      // Answering lets the Run that asked go on, in its own lineage (X11).
      { class: "widen-self", lineage: true },
      { class: "approve" },
      { class: "narrow" },
    ],
    face: stored,
    governsKinds: ["request"],
    governs: (c) => resource("request", c.requestId),
    answersAsk: { faces: [1, 2], of: (c) => ({ kind: "request", id: c.requestId }) },
  },
  "request.command.approve": {
    family: "tasks",
    scope: "task",
    // The person's own approval of an agent's proposal, on their own screen: no agent's, not even
    // to ask about, so to an agent it reads as a command that does not exist (rule 5).
    faces: [personView],
    governsKinds: ["request"],
    governs: (c) => resource("request", c.requestId),
    editor: null,
  },
  "attachment.upload.create": {
    family: "tasks",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("attachments"),
    effect: "database",
  },
  "attachment.upload.discard": {
    family: "tasks",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("attachments"),
  },

  // Settings and defaults
  "execution.preferences.remember": {
    family: "settings",
    scope: "home",
    // Raising the mode new tasks start in lifts a gate the person set; only the stored default
    // says whether it rises.
    faces: two({ class: "preference" }, { class: "approve" }),
    face: (c) =>
      c.allowedModels === undefined &&
      (c.accessMode === undefined || c.accessMode === "approval-required")
        ? 0
        : undefined,
    governsKinds: ["home"],
    governs: home("defaults"),
    effect: "database",
  },
  "ui.publish": {
    family: "home",
    scope: "home",
    personOnHome: true,
    agentSchemas: () => {
      const variants = hostApi["commands.dispatch"].payload as unknown as z.ZodUnion<z.ZodObject[]>;
      const publish = variants.options.find(
        (schema) => (schema.shape.type as z.ZodLiteral).value === "ui.publish",
      )!;
      return [publish.extend({ activate: z.literal(false).optional() })];
    },
    after: (output) => {
      const build = z.object({ build: UiBuildSchema }).safeParse(output).data?.build;
      if (!build) return;
      const { platform, buildId, replaces } = build;
      return `Published. Ask the owner to use this interface with opensteer_command ${JSON.stringify({ command: { type: "ui.activate", platform, buildId, expectedActiveBuildId: replaces } })}.`;
    },
    editor: null,
    faces: one("preference"),
    governsKinds: ["home"],
    governs: (command) => home(`ui-${command.platform}`)(),
  },
  "ui.activate": {
    family: "home",
    scope: "home",
    personOnHome: true,
    agentSchemas: () => [InterfaceChoiceSchema],
    personProposal: {
      localFields: ["confirmation"],
      next: "The owner chooses this exact interface in the request. opensteer_state ui shows the active build for each platform.",
    },
    editor: { screen: "general-settings" },
    faces: one("preference"),
    governsKinds: ["home"],
    governs: (command) => home(`ui-${command.platform}`)(),
    effect: "database",
  },
  "viewer.quietTasks.update": {
    family: "settings",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("quiet-tasks"),
    effect: "database",
  },
  "viewer.name.update": {
    family: "settings",
    scope: "home",
    faces: one("identity"),
    adds: null,
    governsKinds: ["home"],
    governs: home("name"),
  },
  "settings.aiSetup.finish": {
    effect: "database",
    family: "settings",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("ai-setup"),
  },
  "settings.idleCompaction.set": {
    family: "settings",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("idle-compaction"),
  },
  "settings.usageLimitRecovery.set": {
    family: "settings",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["home"],
    governs: home("usage-limit-recovery"),
  },
  "notification.preview.register": {
    family: "settings",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("notification-key"),
  },

  // Engines
  "harness.create": {
    family: "engines",
    scope: "home",
    // Where an engine sends a task's conversation is who else receives it: a server other than
    // this device's own (or a Google Cloud project it names) is another principal.
    faces: two({ class: "widen-self" }, { class: "widen-other" }),
    face: (c) => (sendsTasksElsewhere(c.config) ? 1 : 0),
    adds: "accounts",
    governsKinds: ["engine"],
    governs: () => resource("engine"),
    effect: "database",
  },
  "harness.update": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.driverKind),
  },
  "harness.automaticUpdates.set": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: () => resource("engine"),
  },
  "harness.install": {
    family: "engines",
    scope: "home",
    faces: one("identity"),
    adds: null,
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.driverKind),
  },
  "harness.delete": {
    family: "engines",
    scope: "home",
    faces: one("destroy"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  "harness.model.configure": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    effect: "database",
  },
  "harness.extraModels.set": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    effect: "database",
  },
  "harness.rename": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    effect: "database",
  },
  "harness.enabled.set": {
    family: "engines",
    scope: "home",
    faces: two({ class: "narrow" }, { class: "widen-self" }),
    face: (c) => (c.enabled ? 1 : 0),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    effect: "database",
  },
  "harness.default.set": {
    family: "engines",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    effect: "database",
  },
  "harness.authentication.begin": {
    family: "engines",
    scope: "home",
    agentSchemas: () => [HarnessSignInProposalSchema],
    personProposal: {
      localFields: ["methodId"],
      next: "The person signs in from the Request on their device. Starting sign-in leaves it pending. opensteer_state engines shows the account’s connection status.",
    },
    faces: one("secret"),
    adds: "accounts",
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  // Both act on the list the person has open: an agent has no list to name a server from.
  "harness.mcpServer.signIn": {
    family: "engines",
    scope: "home",
    faces: one("secret", { personOnly: true }),
    adds: "plugins",
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  "harness.mcpServer.set": {
    family: "engines",
    scope: "home",
    faces: [personView],
    adds: (c) => (c.enabled ? "plugins" : null),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  "harness.authentication.submit": {
    family: "engines",
    scope: "home",
    // Only the person supplies a sign-in response. Agents use harness.authentication.begin.
    faces: one("secret", { personOnly: true }),
    adds: "accounts",
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
    secretFields: ["value"],
  },
  "harness.authentication.cancel": {
    family: "engines",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  "harness.authentication.browse": {
    family: "engines",
    scope: "home",
    // Only the sign-in client can open a live challenge. Agents use harness.authentication.begin.
    faces: one("secret", { personOnly: true }),
    adds: "accounts",
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },
  "harness.authentication.logout": {
    family: "engines",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["engine"],
    governs: (c) => resource("engine", c.harnessInstanceId),
  },

  // What agents may use
  "access.set": {
    family: "devices",
    scope: "nameable",
    // The store judges the saved and the effective authority, whatever the change names.
    faces: two({ class: "narrow" }, { class: "approve" }),
    face: stored,
    governsKinds: ["access"],
    governs: (c) => resource("access", accessTargetKey(accessChangeTarget(c.change))),
    requiresHumanApproval: true,
  },

  // Devices
  "machine.keepAwake.set": {
    family: "devices",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.deviceId),
  },
  "machine.rename": {
    family: "devices",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.machineId),
    effect: "database",
  },
  "machine.revoke": {
    family: "devices",
    scope: "home",
    faces: one("destroy"),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.machineId),
    requiresHumanApproval: true,
  },
  "machine.access.session.stop": {
    family: "devices",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["device-session"],
    governs: (c) => resource("device-session", c.sessionId),
  },
  "machine.session.bind": {
    family: "devices",
    scope: "home",
    faces: [personView],
    governsKinds: ["device"],
    governs: (c) => resource("device", c.machineId),
    effect: "database",
  },
  "machine.service.stop": {
    family: "devices",
    scope: "home",
    // An agent ends its own on the computer itself.
    faces: [personView],
    governsKinds: ["task"],
    governs: task,
    effect: "database",
  },
  "machine.notice.dismiss": {
    family: "devices",
    scope: "home",
    faces: [personView],
    governsKinds: ["device"],
    governs: (c) => resource("device", c.machineId),
    effect: "database",
  },
  "iphone.screen.attach": {
    family: "devices",
    scope: "home",
    editor: { screen: "device-access" },
    agentSchemas: () => [IphoneScreenAttachProposalSchema],
    personProposal: {
      localFields: ["identityHash", "target.expectedGeneration"],
      next: "The person pairs the iPhone on the selected Mac. opensteer_state devices lists paired Macs in phoneDisplay.drivers and reports current availability separately.",
    },
    // Pairing a phone's screen with a Mac names a physical device: the person's own identity.
    faces: one("identity"),
    adds: (c) => (c.target.kind === "new" ? "computers" : null),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.target.kind === "existing" ? c.target.deviceId : null),
    requiresHumanApproval: true,
  },
  "iphone.screen.detach": {
    family: "devices",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.deviceId),
  },
  "phone.screen.attach": {
    family: "devices",
    scope: "home",
    // Naming which phone a plugged-in screen helper is: the person's own identity, set up by cable.
    faces: one("identity"),
    // Its helper is one of the devices already (`runner.enrollment.createPhone`).
    adds: null,
    governsKinds: ["device"],
    governs: (c) => resource("device", c.target.kind === "phone" ? c.target.deviceId : null),
    requiresHumanApproval: true,
  },
  "phone.screen.detach": {
    family: "devices",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["device"],
    governs: (c) => resource("device", c.deviceId),
  },
  "computer.view.close": {
    family: "devices",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("live-view"),
  },
  "computer.view.renew": {
    family: "devices",
    scope: "home",
    faces: [personView],
    governsKinds: ["home"],
    governs: home("live-view"),
  },
  "runner.enrollment.createLocal": {
    family: "devices",
    scope: "home",
    // The new device must consume its own one-use enrollment material.
    faces: one("widen-other", { also: "secret", personOnly: true }),
    adds: "computers",
    governsKinds: ["enrollment"],
    governs: () => resource("enrollment"),
    requiresHumanApproval: true,
  },
  "runner.enrollment.createPhone": {
    family: "devices",
    scope: "home",
    // The phone must consume its own one-use enrollment material.
    faces: one("widen-other", { also: "secret", personOnly: true }),
    adds: "computers",
    governsKinds: ["enrollment"],
    governs: () => resource("enrollment"),
    requiresHumanApproval: true,
  },
  "runner.enrollment.retire": {
    family: "devices",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["enrollment"],
    governs: (c) => resource("enrollment", c.enrollmentId),
    effect: "database",
  },

  "computer.session.stop": {
    family: "devices",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["device-session"],
    governs: (c) => resource("device-session", c.sessionId),
  },

  // Remote access, account link, sign-ins
  "personal.remoteAccess.request": {
    family: "home",
    scope: "home",
    faces: two({ class: "widen-other" }, { class: "narrow" }),
    // Turning it off, unlinking or repairing an existing Connect route widens nothing; anything else may open the Home to another client.
    face: (c) =>
      c.intent.action === "unlink" ||
      c.intent.action === "repair" ||
      (c.intent.action === "configure" && c.intent.mode === "off")
        ? 1
        : 0,
    adds: null,
    governsKinds: ["home"],
    governs: home("remote-access"),
  },
  "personal.accountLink.approve": {
    family: "home",
    scope: "home",
    // Proof exchanged by the Account service and the person’s signed-in app.
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("account-link"),
  },
  "personal.accountLink.complete": {
    family: "home",
    scope: "home",
    // Proof exchanged by the Account service and the person’s signed-in app.
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("account-link"),
  },
  "personal.accountLink.resume": {
    family: "home",
    scope: "home",
    faces: one("identity"),
    adds: null,
    governsKinds: ["home"],
    governs: home("account-link"),
  },
  "personal.accountLink.unlink": {
    agentSchemas: () => [AccountUnlinkSchema],
    family: "home",
    scope: "home",
    faces: one("identity"),
    adds: null,
    governsKinds: ["home"],
    governs: home("account-link"),
  },
  "mainComputer.change.start": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("main-computer"),

    // Moving Opensteer pauses every agent: only the owner can start it.
    requiresHumanApproval: true,
  },
  "mainComputer.restore.resume": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("main-computer"),
  },
  "mainComputer.change.notNow": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("main-computer"),
    effect: "database",
  },
  "mainComputer.change.cancel": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("main-computer"),
  },
  // Who the Home works for is the person's alone. Leaving also lifts the company's limits.
  "company.join": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("company"),
  },
  "company.cancel": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("company"),
  },
  "company.leave": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("company"),
  },
  "company.check": {
    family: "home",
    scope: "home",
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["home"],
    governs: home("company"),
  },
  "session.revoke": {
    family: "home",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["session"],
    governs: (c) => resource("session", c.sessionId),
    requiresHumanApproval: true,
  },

  // Connected agents
  "connection.authorize": {
    family: "connections",
    scope: "other-connection",
    // Only the person sees this consent, which is not a Home Request.
    faces: two({ class: "widen-other", personOnly: true }, { class: "narrow", personOnly: true }),
    face: (c) => (c.decision.kind === "deny" ? 1 : 0),
    adds: (c) => (c.decision.kind === "deny" ? null : "agents"),
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.requestId),
    answersAsk: { faces: [0, 1], of: (c) => ({ kind: "consent", id: c.requestId }) },
    // The code shown where the sign-in started is the person's to type, never an agent's.
    secretFields: ["decision.confirmationCode"],
    requiresHumanApproval: true,
  },
  "connection.intent.create": {
    family: "connections",
    scope: "other-connection",
    // Only the person says what they are connecting; it approves nothing.
    faces: [personView],
    adds: "agents",
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.agent),
  },
  "connection.token.create": {
    family: "connections",
    scope: "other-connection",
    // A new principal's credential, shown once to the person who made it: never an agent's, not even to ask.
    faces: [personView],
    adds: "agents",
    governsKinds: ["connection"],
    governs: () => resource("connection"),
    effect: "database",
    requiresHumanApproval: true,
  },
  "connection.update": {
    family: "connections",
    scope: "connection",
    // Narrow when the store finds the grant a subset and the mode no higher (its `narrowed`).
    faces: two({ class: "narrow" }, { class: "widen-other" }),
    face: stored,
    adds: null,
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
    requiresHumanApproval: true,
  },
  "connection.notice.dismiss": {
    family: "connections",
    scope: "home",
    faces: [personView],
    governsKinds: ["connection"],
    governs: () => resource("connection"),
    effect: "database",
  },
  "connection.revoke": {
    family: "connections",
    scope: "connection",
    faces: one("narrow"),
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
  },
  "agent.stop": {
    family: "connections",
    scope: "connection",
    // The person's control over an agent's work, as Resume is: an agent never stops itself.
    faces: one("narrow", { personOnly: true }),
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
  },
  "agent.resume": {
    family: "connections",
    scope: "connection",
    // Only the person lifts their own Stop: never an agent, its own or another, not even to ask.
    faces: one("widen-other", { personOnly: true }),
    adds: null,
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
    effect: "database",
  },
  "connection.remove": {
    family: "connections",
    scope: "other-connection",
    faces: one("preference"),
    adds: null,
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
    effect: "database",
  },
  "connection.uncertain.acknowledge": {
    family: "connections",
    scope: "connection",
    faces: [personView],
    governsKinds: ["connection"],
    governs: (c) => resource("connection", c.connectionId),
    effect: "database",
  },

  // Plugins
  "plugins.publish": {
    family: "plugins",
    scope: "nameable",
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin", "device"],
    governs: (c) => resource("plugin", c.pluginId),
    // Creating or widening an unparented plugin connection asks the person; a connected agent within its grant runs now.
  },
  "plugins.connection.set": {
    family: "plugins",
    scope: "nameable",
    faces: two({ class: "narrow" }, { class: "widen-self", lineage: true }),
    face: (command) => (command.connection === null ? 0 : 1),
    governsKinds: ["plugin"],
    governs: (command) => resource("plugin", command.pluginId),
    effect: "database",
    // Creating or widening an unparented plugin connection asks the person; narrowing, removing, or a connected agent within its grant never.
  },
  "plugins.install": {
    family: "plugins",
    scope: "new",
    // A new plugin belongs to the installer's lineage, like a new publication (X11).
    faces: one("widen-self", { lineage: true }),
    adds: null,
    governsKinds: ["plugin"],
    governs: () => resource("plugin"),
  },
  "plugins.update": {
    family: "plugins",
    scope: "nameable",
    // As an install: the catalog's code, which the plugin's schedules and workflows run from now on.
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.version.activate": {
    family: "plugins",
    // It names a plugin that exists: what a selected grant holds of it, as admission reaches it.
    scope: "nameable",
    // What the plugin's schedules and workflows run from now on (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.remove": {
    family: "plugins",
    scope: "nameable",
    faces: one("destroy"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.rename": {
    family: "plugins",
    scope: "nameable",
    faces: one("preference"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.share.grant": {
    family: "plugins",
    scope: "nameable",
    // Anyone with the link may open the page. The hosted link survives the publisher's Stop and
    // Disconnect, so even a connection that published the plugin asks the person (X11).
    faces: one("widen-self", { lineage: "person" }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.share.revoke": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.server.secrets.set": {
    family: "plugins",
    scope: "nameable",
    faces: one("secret"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
    secretFields: ["secrets"],
  },
  "plugins.server.start": {
    family: "plugins",
    scope: "nameable",
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["device"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.server.install": {
    family: "plugins",
    scope: "nameable",
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["device"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.server.uninstall": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.server.stop": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.hosted.exec": {
    family: "plugins",
    scope: "nameable",
    // A command can read the live environment or change the database. Require the app itself.
    faces: one("widen-self", { lineage: true, fullAccess: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.hosted.inspect": {
    family: "plugins",
    scope: "nameable",
    // A server log can contain user data. Restrict inspection to maintainers of this plugin.
    faces: one("read", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.hosted.deploy": {
    family: "plugins",
    scope: "nameable",
    // Ships one exact, pinned version to Opensteer's hosted-apps service, where it keeps running
    // after the command returns (X11). Its attempt is charged to the connection for Disconnect.
    // Optional `env` carries runtime secrets (`secretFields` + `agentMaySet`).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
    secretFields: ["env"],
    agentMaySet: ["env"],
  },
  "plugins.hosted.cancel": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.hosted.remove": {
    family: "plugins",
    scope: "nameable",
    faces: one("destroy"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "skill.enabled.set": {
    family: "plugins",
    scope: "nameable",
    faces: two({ class: "narrow" }, { class: "approve" }),
    face: (c) => (c.enabled ? 1 : 0),
    governsKinds: ["skill"],
    governs: (c) => resource("skill", c.name),
  },
  "plugins.account.create": {
    family: "plugins",
    scope: "nameable",
    // Credentials are provided on the Connect screen. Agents request plugins.account.link.
    faces: one("secret", { personOnly: true }),
    governsKinds: ["plugin-account"],
    governs: () => resource("plugin-account"),
    secretFields: ["fields"],
  },
  // One saved name can appear in several plugins. Only Home-wide access covers it.
  "plugins.account.update": {
    family: "plugins",
    scope: "home",
    faces: one("preference"),
    governsKinds: ["plugin-account"],
    governs: (c) => resource("plugin-account", c.accountId),
  },
  "plugins.account.remove": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin-account"],
    governs: (c) => resource("plugin-account", c.accountId),
  },
  "plugins.account.link": {
    family: "plugins",
    scope: "nameable",
    agentSchemas: () => [PluginLinkProposalSchema],
    personProposal: {
      localFields: ["accountId", "consent"],
      next: "The person chooses an account and reviews plugin access in the Request. A done-by-person status confirms the link. Your grant stays the same.",
    },
    faces: one("approve"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.account.unlink": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.schedule.configure": {
    family: "plugins",
    scope: "nameable",
    // A fresh schedule runs under its enabler. A connection asks to re-enable another lineage's.
    faces: two({ class: "widen-self", lineage: true }, { class: "narrow" }),
    face: (c) => (c.enabled ? 0 : 1),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.schedule.run": {
    family: "plugins",
    scope: "nameable",
    // Running a copy early uses its saved enabler's authority; another lineage's asks (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.workflow.start": {
    family: "plugins",
    scope: "nameable",
    // Its steps run under the recorded starter's authority (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.workflow.stop": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.webhook.remove": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.webhook.removal.confirm": {
    family: "plugins",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
  },
  "plugins.webhook.setup.complete": {
    family: "plugins",
    scope: "nameable",
    // The trusted setup form holds the current revision, provider fields
    // and signing secret. Agents can identify the subscription by ID.
    agentSchemas: () => [PluginWebhookProposalSchema],
    personProposal: {
      localFields: ["revision", "state"],
      next: "The person completes setup with the provider from the Request. A done-by-person status confirms the webhook is active.",
    },
    faces: one("secret"),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.pluginId),
    // The signing secret the person copies from the provider.
    secretFields: ["secret"],
  },
  "plugin.authorization.prepare": {
    family: "plugins",
    scope: "nameable",
    // The Connect screen owns OAuth. Agents request plugins.account.link.
    faces: one("secret", { personOnly: true }),
    governsKinds: ["plugin"],
    governs: (c) => resource("plugin", c.input.plugin),
  },
  "plugin.authorization.begin": {
    family: "plugins",
    scope: "nameable",
    // The Connect screen owns OAuth. Agents request plugins.account.link.
    faces: one("secret", { personOnly: true }),
    governsKinds: ["plugin-sign-in"],
    governs: () => resource("plugin-sign-in"),
    secretFields: ["input.client.clientSecret"],
  },
  "plugin.authorization.return": {
    family: "plugins",
    scope: "nameable",
    // The Connect screen owns OAuth. Agents request plugins.account.link.
    faces: one("secret", { personOnly: true }),
    governsKinds: ["plugin-sign-in"],
    governs: (c) => resource("plugin-sign-in", c.attemptId),
    // The proof the provider's redirect handed to the person's browser.
    secretFields: ["returnProof"],
  },
  "plugin.authorization.cancel": {
    family: "plugins",
    scope: "nameable",
    // Only Connect holds the attempt. The agent can withdraw its link Request.
    faces: one("narrow", { personOnly: true }),
    governsKinds: ["plugin-sign-in"],
    governs: (c) => resource("plugin-sign-in", c.attemptId),
  },
  "plugin.oauthApp.save": {
    family: "plugins",
    scope: "home",
    faces: one("secret"),
    governsKinds: ["home"],
    governs: home("oauth-apps"),
    secretFields: ["input.clientSecret"],
  },
  "plugin.oauthApp.remove": {
    family: "plugins",
    scope: "home",
    faces: one("narrow"),
    governsKinds: ["home"],
    governs: home("oauth-apps"),
  },

  // Chats
  "channel.connection.create": {
    family: "chats",
    scope: "other-connection",
    faces: one("widen-other", { also: "secret" }),
    adds: "agents",
    governsKinds: ["chat-account"],
    governs: () => resource("chat-account"),
    secretFields: ["credentials"],
  },
  "channel.connection.credentials.replace": {
    family: "chats",
    scope: "other-connection",
    faces: one("secret"),
    adds: null,
    governsKinds: ["chat-account"],
    governs: (c) => resource("chat-account", c.connectionId),
    secretFields: ["credentials"],
  },
  "channel.connection.computer.create": {
    family: "chats",
    scope: "other-connection",
    faces: one("widen-other"),
    adds: "agents",
    governsKinds: ["chat-account"],
    governs: () => resource("chat-account"),
  },
  "channel.connection.status.set": {
    family: "chats",
    scope: "other-connection",
    // Paused or revoked narrows; connected lets the chat's senders reach the Home again.
    faces: two({ class: "narrow" }, { class: "widen-other" }),
    face: (c) => (c.status === "connected" ? 1 : 0),
    adds: null,
    governsKinds: ["chat-account"],
    governs: (c) => resource("chat-account", c.connectionId),
  },
  "channel.chat.create": {
    family: "chats",
    scope: "other-connection",
    faces: one("widen-other"),
    adds: "agents",
    governsKinds: ["chat-account"],
    governs: (c) => resource("chat-account", c.accountId),
    // A chat is a new connection with its own grant, made on its consent: it always asks.
    requiresHumanApproval: true,
  },
  "channel.me.link": {
    family: "chats",
    scope: "other-connection",
    personProposal: {
      localFields: ["code"],
      next: "The person links their identity from the Request. opensteer_state chats shows the account’s me entry.",
    },
    faces: one("identity"),
    adds: null,
    governsKinds: ["chat-account"],
    governs: (c) => resource("chat-account", c.accountId),
  },

  // Browser
  "browser.session.start": {
    family: "browser",
    scope: "task",
    // A browser session goes on after it starts, for the task it was started for (X11).
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["browser-profile"],
    governs: (c) => ({
      ...resource("browser-profile", "profileId" in c.input ? (c.input.profileId ?? null) : null),
      ...(c.input.threadId ? { task: c.input.threadId } : {}),
    }),
  },
  "browser.session.close": {
    family: "browser",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["browser-session"],
    governs: (c) => resource("browser-session", c.sessionId),
  },
  "browser.profile.create": {
    family: "browser",
    scope: "new",
    faces: one("widen-self"),
    adds: null,
    governsKinds: ["browser-profile"],
    governs: () => resource("browser-profile"),
  },
  "browser.profile.rename": {
    family: "browser",
    scope: "nameable",
    faces: one("preference"),
    governsKinds: ["browser-profile"],
    governs: (c) => resource("browser-profile", c.profileId),
  },
  "browser.profile.delete": {
    family: "browser",
    scope: "nameable",
    faces: one("destroy"),
    governsKinds: ["browser-profile"],
    governs: (c) => resource("browser-profile", c.profileId),
  },
  "browser.history.remove": {
    family: "browser",
    scope: "nameable",
    // Removing for good, as the lead decided: a removed history entry cannot be put back.
    faces: one("destroy"),
    governsKinds: ["browser-profile"],
    governs: (c) => resource("browser-profile", c.profileId),
  },
  "browser.history.clear": {
    family: "browser",
    scope: "nameable",
    faces: one("destroy"),
    governsKinds: ["browser-profile"],
    governs: (c) => resource("browser-profile", c.profileId),
  },
  "browser.site.remove": {
    family: "browser",
    scope: "home",
    // Removing for good, as the lead decided: a removed site signs the person out and cannot be put back.
    faces: one("destroy"),
    governsKinds: ["home"],
    governs: home("chrome-sign-ins"),
  },
  "browser.source.pair": {
    family: "browser",
    scope: "home",
    personProposal: {
      localFields: ["pairing"],
      next: "The person opens the Request on the computer with Chrome to pair it. opensteer_state browser-sources shows the paired source and its connection status.",
    },
    faces: one("widen-other", { also: "secret" }),
    adds: null,
    governsKinds: ["chrome"],
    governs: () => resource("chrome"),
  },
  "browser.source.rename": {
    family: "browser",
    scope: "nameable",
    faces: one("preference"),
    governsKinds: ["chrome"],
    governs: (c) => resource("chrome", c.sourceId),
  },
  "browser.source.revoke": {
    family: "browser",
    scope: "nameable",
    faces: one("narrow"),
    governsKinds: ["chrome"],
    governs: (c) => resource("chrome", c.sourceId),
  },
  "browser.session.sign-in": {
    family: "browser",
    scope: "nameable",
    faces: one("approve"),
    governsKinds: ["chrome"],
    governs: (c) => resource("chrome", c.sourceId),
  },
  "browser.sign-in.copy": {
    family: "browser",
    scope: "task",
    faces: two({ class: "widen-self", readWrite: true }, { class: "approve" }),
    face: (c) => (c.from.startsWith("bsr_") ? 1 : 0),
    governsKinds: ["browser-profile", "chrome"],
    governs: (c) =>
      c.from.startsWith("bsr_")
        ? { ...resource("chrome", c.from), ids: [c.to] }
        : { ...resource("browser-profile", c.to), ids: sorted([c.from, c.to]) },
    after: () => "Some sites will ask you to sign in again.",
  },
  "browser.sign-in.copy.dismiss": {
    family: "browser",
    scope: "home",
    faces: [personView],
    governsKinds: ["browser-profile"],
    governs: () => resource("browser-profile"),
    effect: "database",
  },
  "browser.sign-in.respond": {
    family: "browser",
    scope: "task",
    faces: two({ class: "approve" }, { class: "narrow" }),
    face: (c) => (c.decision.decision === "allow" ? 0 : 1),
    governsKinds: ["request"],
    governs: (c) => resource("request", c.requestId),
    answersAsk: { faces: [0, 1], of: (c) => ({ kind: "request", id: c.requestId }) },
  },
  "browser.password-sign-in.respond": {
    family: "browser",
    scope: "task",
    // Releasing a saved login or a card to a page lifts a gate; declining ends the ask.
    faces: two({ class: "approve" }, { class: "narrow" }),
    face: (c) => (c.decision.kind === "decline" ? 1 : 0),
    governsKinds: ["request"],
    governs: (c) => resource("request", c.requestId),
    answersAsk: { faces: [0, 1], of: (c) => ({ kind: "request", id: c.requestId }) },
  },
  "device.exit.enable": {
    family: "devices",
    scope: "home",
    requiresHumanApproval: true,
    faces: one("identity"),
    // The Cloud Browser's way out through one of the person's other computers uses that computer.
    adds: "computers",
    governsKinds: ["device"],
    governs: (c) => resource("device", c.deviceId),
  },
  "device.exit.disable": {
    family: "devices",
    scope: "home",
    requiresHumanApproval: true,
    faces: one("identity", { personOnly: true }),
    adds: null,
    governsKinds: ["device"],
    governs: (c) => resource("device", c.deviceId),
  },
  "browser.exit.set": {
    family: "browser",
    scope: "home",
    requiresHumanApproval: true,
    faces: one("identity"),
    adds: (c) => (c.setting.kind === "device" ? "computers" : null),
    governsKinds: ["home", "device"],
    governs: (c) =>
      c.setting.kind === "device"
        ? resource("device", c.setting.deviceId)
        : resource("home", "browser"),
  },
  // Tabs and apps
  "tab.open": {
    family: "tabs-apps",
    scope: "task",
    // Today's tab_open refuses below the read-write ceiling (D0a recording, X12).
    faces: one("widen-self", { readWrite: true }),
    governsKinds: ["browser-profile", "tabs"],
    governs: (c) =>
      c.target.kind === "page" && "profileId" in c.target
        ? resource("browser-profile", c.target.profileId)
        : resource("tabs"),
  },
  "tab.close": {
    family: "tabs-apps",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["tabs"],
    governs: (c) => ({ ...resource("tabs"), ids: sorted(c.tabIds) }),
  },
  "tab.reopen": {
    family: "tabs-apps",
    scope: "task",
    faces: one("widen-self"),
    // The last closed tab: it names no tab, so no selected grant reaches it.
    governsKinds: [],
    governs: (c) => ({ ...resource("tabs"), ...(c.tabId ? { ids: [c.tabId] } : {}) }),
  },
  "tab.activate": {
    family: "tabs-apps",
    scope: "task",
    faces: [personView],
    governsKinds: ["tabs"],
    governs: (c) => ({ ...resource("tabs"), ids: [c.tabId] }),
  },
  "tab.organize": {
    family: "tabs-apps",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["tabs"],
    governs: (c) => ({ ...resource("tabs"), ids: sorted(c.tabIds) }),
  },
  "tab.group.update": {
    family: "tabs-apps",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["tab-group"],
    governs: (c) => resource("tab-group", c.groupId),
  },
  "tab.group.delete": {
    family: "tabs-apps",
    scope: "task",
    faces: one("preference"),
    governsKinds: ["tab-group"],
    governs: (c) => resource("tab-group", c.groupId),
  },
  "tab.group.close": {
    family: "tabs-apps",
    scope: "task",
    // It closes the group's tabs, so it answers as closing those tabs does (tab.close).
    faces: one("narrow"),
    governsKinds: ["tab-group"],
    governs: (c) => resource("tab-group", c.groupId),
  },
  "tab.registerLocal": {
    family: "tabs-apps",
    scope: "task",
    faces: [personView],
    governsKinds: ["tabs"],
    governs: (c) => ({ ...resource("tabs"), ids: [c.tabId] }),
    effect: "database",
  },
  "tab.syncLocal": {
    family: "tabs-apps",
    scope: "task",
    faces: [personView],
    governsKinds: ["tabs"],
    governs: (c) => ({
      ...resource("tabs"),
      ids: sorted([
        ...(Array.isArray(c.tabs) ? c.tabs.map((tab) => tab.tabId) : []),
        ...(Array.isArray(c.closedTabs) ? c.closedTabs.map((tab) => tab.tabId) : []),
        ...(Array.isArray(c.closedTabIds) ? c.closedTabIds : []),
      ]),
    }),
    effect: "database",
  },

  // Automations
  "trigger.create": {
    family: "automations",
    scope: "task",
    // Its script runs later unattended (`fullAccess`).
    // It takes its anchor task's lineage (`trigger-store.ts:2437`), and runs on there (X11).
    faces: one("widen-self", { fullAccess: true, lineage: true }),
    governsKinds: ["task"],
    governs: (c) => resource("task", c.input.anchorThreadId),
    effect: "database",
  },
  "trigger.update": {
    family: "automations",
    scope: "task",
    // A name is the caller's own task work. What it will run (its program or its source) runs
    // later unattended and goes on in the automation's lineage (X11).
    faces: [{ class: "widen-self" }, { class: "widen-self", fullAccess: true, lineage: true }],
    face: (c) => (c.input.script !== undefined || c.input.source !== undefined ? 1 : 0),
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    effect: "database",
  },
  "trigger.status.set": {
    family: "automations",
    scope: "task",
    // Pausing and archiving (remove) narrow: now below Full access for anyone with authority over
    // the task (T2); resuming widens, starting the automation again in its own lineage (X11).
    faces: [{ class: "narrow" }, { class: "narrow" }, { class: "widen-self", lineage: true }],
    face: (c) => (c.status === "paused" ? 0 : c.status === "archived" ? 1 : 2),
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    effect: "database",
  },
  "trigger.reschedule": {
    family: "automations",
    scope: "task",
    // Moving the next firing can start work sooner. Use the same lineage rule as resume.
    faces: one("widen-self", { lineage: true }),
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    effect: "database",
  },
  "trigger.run": {
    family: "automations",
    scope: "task",
    // The occurrence is recorded as the automation's lineage's (`trigger-store.ts:1879`).
    faces: one("widen-self", { fullAccess: true, lineage: true }),
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    effect: "database",
  },
  "trigger.cancel": {
    family: "automations",
    scope: "task",
    faces: one("narrow"),
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    effect: "database",
  },
  "trigger.secrets.set": {
    family: "automations",
    scope: "task",
    // Removing a secret destroys data the person entered and cannot be undone (`destroy`, like
    // `app.delete`: Full access runs now, below Full access and selected grants ask). Setting or
    // replacing a secret with `set` needs Full access in the automation's own lineage (same
    // admission as changing the script, trigger.update face 1). Proposing secret `names` without
    // values always asks the person (`secret`), who enters them on the automation's Secrets screen.
    faces: [
      { class: "destroy" },
      { class: "widen-self", fullAccess: true, lineage: true },
      { class: "secret" },
    ],
    face: (c) =>
      c.clearAll === true ||
      (c.remove !== undefined &&
        c.remove.length > 0 &&
        (c.set === undefined || Object.keys(c.set).length === 0) &&
        (c.names === undefined || c.names.length === 0))
        ? 0
        : c.set !== undefined && Object.keys(c.set).length > 0
          ? 1
          : 2,
    governsKinds: ["automation"],
    governs: (c) => resource("automation", c.triggerId),
    secretFields: ["set"],
    agentMaySet: ["set"],
    editor: { screen: "automation-secrets" },
    effect: "database",
  },
};

export function commandRow<K extends CommandType>(type: K): CommandRow<K> {
  return commandTable[type] as CommandRow<K>;
}

/** What a command would add of the person's own that a company may keep out; null for nothing. */
export function commandAdds(command: Command): CompanyOnly | null {
  const { adds } = commandRow(command.type) as CommandRow;
  return (typeof adds === "function" ? adds(command) : adds) ?? null;
}

/** The face the input shows, or undefined when only the stored state can decide. */
export function commandFace(command: Command): number | undefined {
  const row = commandRow(command.type) as CommandRow;
  return row.face ? row.face(command) : 0;
}

/**
 * Whether a command may take authority away or remove something: the face its input shows is
 * `narrow` or `destroy`, or, where only the stored state can tell, one of its faces is.
 */
export function commandMayNarrow(command: Command): boolean {
  if (!Object.hasOwn(commandTable, command.type)) return false;
  const row = commandRow(command.type) as CommandRow;
  const at = commandFace(command);
  return (at === undefined ? row.faces : [row.faces[at]!]).some(
    (face) => face.class === "narrow" || face.class === "destroy",
  );
}
/**
 * Where a command's effect can be: only the Home's database, or possibly beyond it. Unknown is
 * the default: a row says `database` only where its handler was read to do one transaction.
 */
/**
 * The kinds of thing a command type can govern, read from its own `governs` (every kind it can
 * name, whichever its input selects): what a listing cut by kind asks a grant about.
 */
/** The kinds of thing a type governs, as its row declares them. */
export function commandGovernedKinds(type: CommandType): readonly CommandResourceKind[] {
  return (commandTable[type] as CommandRow).governsKinds;
}

export function commandEffect(row: Pick<CommandRow, "effect">): "database" | "outside" {
  return row.effect ?? "outside";
}

/**
 * A sensitive command or an approved change under a grant shares only explicitly
 * projected facts. A device token, pairing code or sign-in link stays on the person's screen.
 */
export function commandAgentOutput(
  command: Command,
  output: unknown,
  /**
   * The caller works under a connection's grant (a connected agent, or a Run or an automation in
   * its lineage). The person's reply may name things beyond that grant.
   * Only fields explicitly allowed in approvedCommandResult can cross it.
   */
  grantBound = false,
): unknown {
  const row = commandRow(command.type) as CommandRow;
  // `trigger.secrets.set` has face 2 (`secret`, which asks) alongside face 0/1 (which return
  // names only on run-now). Keep the global any-sensitive-face rule unchanged for every other
  // command family.
  const faces =
    command.type === "trigger.secrets.set"
      ? (() => {
          const faceIndex = commandFace(command);
          return faceIndex !== undefined && row.faces[faceIndex]
            ? [row.faces[faceIndex]!]
            : row.faces;
        })()
      : row.faces;
  const sensitive = faces.some(
    (face) => face.class === "secret" || face.class === "identity" || face.also === "secret",
  );
  if (sensitive || grantBound) return approvedCommandResult(command.type, output);
  // A tab command answers with the person's whole layout: never an agent's to read.
  if (
    command.type.startsWith("tab.") &&
    output &&
    typeof output === "object" &&
    "layout" in output
  ) {
    const { layout: _layout, ...rest } = output as Record<string, unknown>;
    return rest;
  }
  return output;
}

export const REDACTED_SECRET_MARKER = "[redacted]";

interface NestedFieldShape {
  /** Schema-derived shape when the field holds a plain object (undefined for array-only fields). */
  readonly shape: AllowedShape | undefined;
  /** Schema-derived shape for plain-object elements when the field holds an array of objects. */
  readonly arrayElementShape: AllowedShape | undefined;
  /** True when the field's schema admits non-object, non-null values (primitives, arrays, etc.). */
  readonly allowsNonObject: boolean;
}

interface AllowedShape {
  /** Schema-declared keys kept as-is (primitives, open records/unknown, never secret). */
  readonly allowedKeys: ReadonlySet<string>;
  /** Schema-declared keys whose nested object or array-of-object values are checked recursively. */
  readonly nested: ReadonlyMap<string, NestedFieldShape>;
}

/** Non-command top-level arguments declared by `opensteer_command` (recorded as they are). */
const opensteerCommandPassthroughKeys: ReadonlySet<string> = new Set([
  "onPending",
  "reason",
  "withdraw",
  "taskId",
]);

let cachedCommandShapes: Map<string, AllowedShape> | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface FieldSchemaInfo {
  readonly objectSchemas: z.ZodObject[];
  readonly arrayElementSchemas: z.ZodObject[];
  /** True when the schema admits arbitrary keys (`record`, `unknown`, `any`, or non-`never` catchall). */
  openObject: boolean;
  /** True when the schema admits non-object, non-null values (primitives, arrays, etc.). */
  allowsNonObject: boolean;
}

function collectObjectSchemas(
  schema: unknown,
  out: z.ZodObject[],
  seen = new Set<unknown>(),
): void {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  seen.add(schema);
  const def = (schema as { readonly def?: Record<string, unknown> }).def;
  if (!def || typeof def.type !== "string") return;
  if (def.type === "object" && "shape" in schema) {
    out.push(schema as z.ZodObject);
    return;
  }
  if ((def.type === "union" || def.type === "discriminatedUnion") && Array.isArray(def.options)) {
    for (const option of def.options) collectObjectSchemas(option, out, seen);
    return;
  }
  if (def.type === "pipe") {
    const outDef = (def.out as { readonly def?: { readonly type?: string } } | undefined)?.def;
    collectObjectSchemas(outDef?.type === "transform" ? def.in : def.out, out, seen);
    return;
  }
  if (def.type === "lazy" && typeof def.getter === "function") {
    collectObjectSchemas((def.getter as () => unknown)(), out, seen);
    return;
  }
  if (def.innerType) {
    collectObjectSchemas(def.innerType, out, seen);
  }
}

function inspectFieldSchema(
  schema: unknown,
  info: FieldSchemaInfo,
  seen = new Set<unknown>(),
): void {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  seen.add(schema);
  const def = (schema as { readonly def?: Record<string, unknown> }).def;
  if (!def || typeof def.type !== "string") return;
  switch (def.type) {
    case "object": {
      if ("shape" in schema) {
        info.objectSchemas.push(schema as z.ZodObject);
      }
      const catchallType = (
        def.catchall as { readonly def?: { readonly type?: string } } | undefined
      )?.def?.type;
      if (catchallType && catchallType !== "never") {
        info.openObject = true;
      }
      return;
    }
    case "record":
    case "unknown":
    case "any":
      info.openObject = true;
      info.allowsNonObject = true;
      return;
    case "union":
    case "discriminatedUnion":
      if (Array.isArray(def.options)) {
        for (const option of def.options) inspectFieldSchema(option, info, seen);
      }
      return;
    case "pipe": {
      const outDef = (def.out as { readonly def?: { readonly type?: string } } | undefined)?.def;
      inspectFieldSchema(outDef?.type === "transform" ? def.in : def.out, info, seen);
      return;
    }
    case "lazy":
      if (typeof def.getter === "function") {
        inspectFieldSchema((def.getter as () => unknown)(), info, seen);
      }
      return;
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
    case "catch":
      if (def.innerType) inspectFieldSchema(def.innerType, info, seen);
      return;
    case "array": {
      info.allowsNonObject = true;
      if (def.element) {
        const elemInfo: FieldSchemaInfo = {
          objectSchemas: [],
          arrayElementSchemas: [],
          openObject: false,
          allowsNonObject: false,
        };
        inspectFieldSchema(def.element, elemInfo, new Set(seen));
        if (!elemInfo.openObject && elemInfo.objectSchemas.length > 0) {
          info.arrayElementSchemas.push(...elemInfo.objectSchemas);
        }
      }
      return;
    }
    case "null":
    case "undefined":
    case "void":
    case "never":
      return;
    default:
      info.allowsNonObject = true;
  }
}

function buildAllowedShape(
  schemas: readonly z.ZodObject[],
  secretPaths: readonly (readonly string[])[],
  ancestors: ReadonlySet<z.ZodObject> = new Set(),
): AllowedShape {
  const fieldInfos = new Map<string, FieldSchemaInfo>();
  for (const obj of schemas) {
    for (const [key, fieldSchema] of Object.entries(obj.shape)) {
      let info = fieldInfos.get(key);
      if (!info) {
        info = {
          objectSchemas: [],
          arrayElementSchemas: [],
          openObject: false,
          allowsNonObject: false,
        };
        fieldInfos.set(key, info);
      }
      inspectFieldSchema(fieldSchema, info);
    }
  }
  const secretLeaves = new Set<string>();
  const nestedSecretPaths = new Map<string, string[][]>();
  for (const path of secretPaths) {
    if (path.length === 1) {
      secretLeaves.add(path[0]!);
    } else if (path.length > 1) {
      const parent = path[0]!;
      const rest = nestedSecretPaths.get(parent) ?? [];
      rest.push(path.slice(1));
      nestedSecretPaths.set(parent, rest);
    }
  }
  const nextAncestors = new Set(ancestors);
  for (const obj of schemas) nextAncestors.add(obj);

  const allowedKeys = new Set<string>();
  const nested = new Map<string, NestedFieldShape>();
  for (const [key, info] of fieldInfos) {
    if (secretLeaves.has(key)) continue;
    const childSecretPaths = nestedSecretPaths.get(key);
    if (childSecretPaths) {
      nested.set(key, {
        shape: buildAllowedShape(info.objectSchemas, childSecretPaths, nextAncestors),
        arrayElementShape: undefined,
        allowsNonObject: false,
      });
      continue;
    }
    if (info.openObject) {
      allowedKeys.add(key);
      continue;
    }
    const freshObjectSchemas = info.objectSchemas.filter((s) => !nextAncestors.has(s));
    const freshArraySchemas = info.arrayElementSchemas.filter((s) => !nextAncestors.has(s));
    const cyclicObject = info.objectSchemas.length > 0 && freshObjectSchemas.length === 0;
    const cyclicArray = info.arrayElementSchemas.length > 0 && freshArraySchemas.length === 0;
    if (cyclicObject || cyclicArray) {
      allowedKeys.add(key);
      continue;
    }
    if (freshObjectSchemas.length > 0 || freshArraySchemas.length > 0) {
      nested.set(key, {
        shape:
          freshObjectSchemas.length > 0
            ? buildAllowedShape(freshObjectSchemas, [], nextAncestors)
            : undefined,
        arrayElementShape:
          freshArraySchemas.length > 0
            ? buildAllowedShape(freshArraySchemas, [], nextAncestors)
            : undefined,
        allowsNonObject: info.allowsNonObject,
      });
    } else {
      allowedKeys.add(key);
    }
  }
  // If a secret path names a parent not found in `schemas`, still fail closed for it.
  for (const [parent, childSecretPaths] of nestedSecretPaths) {
    if (!nested.has(parent)) {
      nested.set(parent, {
        shape: buildAllowedShape([], childSecretPaths, nextAncestors),
        arrayElementShape: undefined,
        allowsNonObject: false,
      });
    }
  }
  return { allowedKeys, nested };
}

function getCommandShape(type: string): AllowedShape | undefined {
  if (!Object.hasOwn(commandTable, type)) return undefined;
  if (!cachedCommandShapes) {
    cachedCommandShapes = new Map();
    const byType = new Map<string, z.ZodObject[]>();
    const members: z.ZodObject[] = [];
    collectObjectSchemas(hostApi["commands.dispatch"].payload, members);
    for (const member of members) {
      const literal = (member.shape.type as { readonly value?: unknown } | undefined)?.value;
      if (typeof literal === "string" && Object.hasOwn(commandTable, literal)) {
        const list = byType.get(literal) ?? [];
        list.push(member);
        byType.set(literal, list);
      }
    }
    for (const commandType of Object.keys(commandTable) as CommandType[]) {
      const secretFields = commandTable[commandType].secretFields ?? [];
      cachedCommandShapes.set(
        commandType,
        buildAllowedShape(
          byType.get(commandType) ?? [],
          secretFields.map((path) => path.split(".")),
        ),
      );
    }
  }
  return cachedCommandShapes.get(type);
}

function redactNestedField(value: unknown, field: NestedFieldShape): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    if (field.arrayElementShape) {
      let cloned: unknown[] | null = null;
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const next = isPlainObject(item)
          ? redactByAllowedShape(item, field.arrayElementShape)
          : item;
        if (next !== item) {
          cloned ??= value.slice();
          cloned[i] = next;
        }
      }
      return cloned ?? value;
    }
    return field.allowsNonObject ? value : REDACTED_SECRET_MARKER;
  }
  if (isPlainObject(value)) {
    if (field.shape) return redactByAllowedShape(value, field.shape);
    return field.allowsNonObject ? value : REDACTED_SECRET_MARKER;
  }
  if (typeof value === "string") {
    if (field.shape && !field.allowsNonObject) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (isPlainObject(parsed)) {
          const redacted = redactByAllowedShape(parsed, field.shape);
          return redacted === parsed ? value : JSON.stringify(redacted);
        }
      } catch {
        // Unparseable string where schema expects an object: fail closed.
      }
      return REDACTED_SECRET_MARKER;
    }
    return field.allowsNonObject ? value : REDACTED_SECRET_MARKER;
  }
  return field.allowsNonObject ? value : REDACTED_SECRET_MARKER;
}

/**
 * Redacts an object against a command's schema-derived allow-list: only schema-declared
 * non-secret keys are preserved (recursing into nested schema objects); every secret leaf and
 * every undeclared/misspelled key is replaced with `REDACTED_SECRET_MARKER`. Returns the original
 * reference unchanged when nothing needed redaction.
 */
function redactByAllowedShape(value: unknown, shape: AllowedShape): unknown {
  if (!isPlainObject(value)) {
    return REDACTED_SECRET_MARKER;
  }
  let cloned: Record<string, unknown> | null = null;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (child === undefined) continue;
    if (shape.allowedKeys.has(key)) continue;
    const nestedField = shape.nested.get(key);
    const next = nestedField ? redactNestedField(child, nestedField) : REDACTED_SECRET_MARKER;
    if (next !== child) {
      cloned ??= { ...value };
      cloned[key] = next;
    }
  }
  return cloned ?? value;
}

/**
 * Redacts a `command` argument of `opensteer_command` strictly:
 * - any known command type in `commandTable` -> schema-derived allow-list (declared non-secret
 *   keys kept byte-identical; secret leaves and any undeclared keys replaced with `[redacted]`);
 * - anything else (missing/unknown `type`, string that does not parse to an object with a known
 *   type, array, deeper wrapper) -> keep `type` if it is a string on an object, and replace
 *   everything else with `REDACTED_SECRET_MARKER`.
 */
function redactOpensteerCommandValue(command: unknown): unknown {
  if (command === null || command === undefined) return command;
  if (typeof command === "string") {
    try {
      const parsed = JSON.parse(command) as unknown;
      if (isPlainObject(parsed)) {
        const type = parsed.type;
        if (typeof type === "string") {
          const shape = getCommandShape(type);
          if (shape) {
            const redacted = redactByAllowedShape(parsed, shape);
            return redacted === parsed ? command : JSON.stringify(redacted);
          }
        }
      }
    } catch {
      // Unparseable (e.g. truncated, BOM/NBSP, invalid) string command: fail closed.
    }
    return REDACTED_SECRET_MARKER;
  }
  if (!isPlainObject(command)) return REDACTED_SECRET_MARKER;
  const type = command.type;
  if (typeof type === "string") {
    const shape = getCommandShape(type);
    if (shape) return redactByAllowedShape(command, shape);
  }
  let cloned: Record<string, unknown> | null = null;
  for (const key in command) {
    if (!Object.hasOwn(command, key)) continue;
    const child = command[key];
    if (child === undefined) continue;
    if (key === "type" && typeof child === "string") continue;
    if (child !== REDACTED_SECRET_MARKER) {
      cloned ??= { ...command };
      cloned[key] = REDACTED_SECRET_MARKER;
    }
  }
  return cloned ?? command;
}

function redactOpensteerCommandArgsObject(
  record: Record<string, unknown>,
): Record<string, unknown> {
  let cloned: Record<string, unknown> | null = null;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const child = record[key];
    if (child === undefined) continue;
    let next: unknown;
    if (key === "command") {
      next = redactOpensteerCommandValue(child);
    } else if (opensteerCommandPassthroughKeys.has(key)) {
      continue;
    } else {
      next = REDACTED_SECRET_MARKER;
    }
    if (next !== child) {
      cloned ??= { ...record };
      cloned[key] = next;
    }
  }
  return cloned ?? record;
}

/**
 * Redacts `command` for a single `opensteer_command` payload. Never mutates the caller's object.
 */
export function redactCommandSecrets(command: unknown): unknown {
  return redactOpensteerCommandValue(command);
}

/**
 * Redacts tool arguments before durable storage:
 * - For `{ namespace: "opensteer", name: "opensteer_command" }`, applies the strict schema-derived
 *   allow-list to every known command type (keeping declared non-secret keys byte-identical and
 *   replacing secret leaves and undeclared keys with `[redacted]`), fails closed on unknown/missing
 *   `type` or unparseable/non-object shapes, and keeps declared top-level fields (`reason`,
 *   `withdraw`, `taskId`) as they are.
 * - For any other tool identity, performs only constant-time object property checks: if `args` is a
 *   plain object whose `command` is a plain object carrying a known `commandTable` `type`, applies
 *   the same `opensteer_command` redaction as an identity-independent backstop; otherwise returns
 *   `args` immediately without parsing, regex, or traversal (byte-for-byte identical).
 */
export function redactToolArgumentsForStorage(args: unknown, tool: ToolIdentity): unknown {
  if (!isOpensteerCommandTool(tool)) {
    if (
      isPlainObject(args) &&
      isPlainObject(args.command) &&
      typeof args.command.type === "string" &&
      Object.hasOwn(commandTable, args.command.type)
    ) {
      return redactOpensteerCommandArgsObject(args);
    }
    return args;
  }
  if (args === null || args === undefined) return args;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (isPlainObject(parsed)) {
        const redacted = redactOpensteerCommandArgsObject(parsed);
        return redacted === parsed ? args : JSON.stringify(redacted);
      }
    } catch {
      // Unparseable top-level string arguments to `opensteer_command`: fail closed.
    }
    return REDACTED_SECRET_MARKER;
  }
  if (!isPlainObject(args)) return REDACTED_SECRET_MARKER;
  return redactOpensteerCommandArgsObject(args);
}
