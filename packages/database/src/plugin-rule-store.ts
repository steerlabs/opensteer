import { ruledDevice } from "./device-access-compiler.js";
import { lockAccessAsks, lockAccessAskTasks, settleAccessAsks } from "./command-request-store.js";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  accessRuleWidens,
  toolScopeWithin,
  decidePluginAccess,
  narrowestTools,
  allTools,
  pluginAccountRule,
  toolScopeOf,
  type ToolScope,
  OpensteerError,
  readOnlyTools,
  type AccessRule,
  type DeviceId,
  type DeviceReachRule,
  type PluginAccountAccess,
  type RuledTool,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import type { IntegrationToolMaterial } from "@opensteer/integration-core";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import type {
  AccessSetCommand,
  AccessSetResult,
  AccessTarget,
  MachineAccessShare,
  PluginSource,
} from "@opensteer/protocol";
import { sql, type Kysely, type Transaction, type Selectable } from "kysely";
import type { CommandIdentity } from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { lockPlugin } from "./plugin-store.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { assertPluginSourceAllowed, companyPluginStanding } from "./plugin-company.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export type PluginRules = Pick<
  Selectable<DatabaseSchema["pluginAgentSettings"]>,
  "decision" | "tools" | "accountRules" | "askUnlisted"
>;
export const defaultPluginRules: PluginRules = {
  decision: "allow",
  tools: allTools,
  accountRules: [],
  askUnlisted: false,
};

export function effectivePluginRule(settings: PluginRules, accountId?: string): AccessRule {
  if (!accountId) return { decision: settings.decision, tools: settings.tools };
  return pluginAccountRule(
    settings,
    settings.accountRules.find((row) => row.accountId === accountId),
    settings.askUnlisted,
  );
}

export type InstallationRule = Pick<
  Selectable<DatabaseSchema["pluginServers"]>,
  "accessRule" | "accessLevel" | "accessTools"
>;

/**
 * What a copy of a plugin starts with on the computer it comes to: the strictest decision and the
 * narrowest tools saved for any copy, so that no copy is looser than one there already is. The
 * person may have made that choice when it was the only one, meaning the plugin.
 *
 * `copies` includes suspended installations: a version without a server keeps its copies'
 * choices, while removing one clears them. `from` is the one this continues, when it moves or
 * comes back. An Allow limits nothing, so a further copy inherits instead; one that moves keeps
 * its own, unless the computer it comes to asks first.
 */
export async function arrivingRule(
  tx: Transaction<DatabaseSchema>,
  input: {
    readonly copies: readonly InstallationRule[];
    readonly from: InstallationRule & { readonly computerId: RunnerId };
    readonly computerId: RunnerId;
    readonly tools: readonly RuledTool[];
  },
): Promise<InstallationRule> {
  const { copies, from, computerId } = input;
  const saved = (rule: "refuse" | "ask") => copies.some(({ accessRule }) => accessRule === rule);
  const scope = narrowestTools(
    copies.map((row) => toolScopeOf(row.accessLevel ?? "read-write", row.accessTools)),
    input.tools,
  );
  const keepsAllow = async () =>
    from.accessRule === "allow" &&
    (from.computerId === computerId || !(await computerAsksFirst(tx, computerId)));
  return {
    accessRule: saved("refuse")
      ? "refuse"
      : saved("ask")
        ? "ask"
        : (await keepsAllow())
          ? "allow"
          : null,
    ...installationTools(scope),
  };
}

export const ruledTools = (
  tools: readonly Pick<IntegrationToolMaterial, "name" | "annotations">[],
): RuledTool[] =>
  tools.map(({ name, annotations }) => ({
    name,
    readOnly: integrationToolEffect(annotations) === "read",
  }));

async function computerAsksFirst(tx: Transaction<DatabaseSchema>, computerId: RunnerId) {
  const device = await tx
    .selectFrom("deviceDrivers as driver")
    .innerJoin("devices as device", "device.id", "driver.deviceId")
    .select("device.accessPolicy")
    .where("driver.runnerId", "=", computerId)
    .where("driver.role", "=", "self")
    .where("driver.detachedAt", "is", null)
    .executeTakeFirst();
  return !device || ruledDevice(device.accessPolicy).rules.preset === "ask";
}

/** A choice of tools as an installation's row keeps it; every tool is no choice. */
function installationTools(scope: ToolScope): Omit<InstallationRule, "accessRule"> {
  if (scope.kind === "all") return { accessLevel: null, accessTools: null };
  return {
    accessLevel: scope.kind === "readOnly" ? "read" : "read-write",
    accessTools: scope.kind === "selected" ? [...scope.names] : null,
  };
}

type Installation = InstallationRule & {
  readonly accessPolicy: import("@opensteer/protocol").StoredDevicePolicy | null;
};
type SavedInstallation = Installation & {
  readonly pluginId: string;
  readonly installationId: string;
  readonly deviceId: DeviceId | null;
};
export function decideInstallation(
  parent: AccessRule,
  row: Installation,
  input: Pick<Parameters<typeof decidePluginAccess>[0], "given" | "tool" | "unattended">,
) {
  const device = row.accessPolicy
    ? ruledDevice(row.accessPolicy)
    : { off: true, rules: { preset: "ask" as const } };
  return decidePluginAccess({
    ...input,
    device,
    plugin: parent,
    own: {
      decision: row.accessRule,
      tools: toolScopeOf(row.accessLevel ?? "read-write", row.accessTools),
    },
  });
}

export function installationRule(parent: AccessRule, row: Installation): AccessRule {
  const own = toolScopeOf(row.accessLevel ?? "read-write", row.accessTools);
  const tools =
    parent.tools.kind === "all"
      ? own
      : own.kind === "all"
        ? parent.tools
        : parent.tools.kind === "readOnly" && own.kind === "readOnly"
          ? readOnlyTools
          : {
              kind: "selected" as const,
              names:
                parent.tools.kind === "selected" && own.kind === "selected"
                  ? parent.tools.names.filter((name) => own.names.includes(name))
                  : [],
            };
  return { decision: decideInstallation(parent, row, { given: allTools }).answer, tools };
}

function installations(db: Kysely<DatabaseSchema>) {
  return db
    .selectFrom("pluginServers as server")
    .leftJoin("deviceDrivers as driver", (join) =>
      join
        .onRef("driver.runnerId", "=", "server.computerId")
        .on("driver.role", "=", "self")
        .on("driver.detachedAt", "is", null),
    )
    .leftJoin("devices as device", (join) =>
      join.onRef("device.id", "=", "driver.deviceId").on("device.removedAt", "is", null),
    )
    .where("server.retired", "=", false)
    .orderBy("server.installationId")
    .select([
      "server.pluginId",
      "server.accessRule",
      "server.accessLevel",
      "server.accessTools",
      "server.installationId",
      "device.id as deviceId",
      "device.name",
      "device.accessPolicy",
    ]);
}

export function installationOnDevice(
  db: Kysely<DatabaseSchema>,
  pluginId: string,
  deviceId: DeviceId,
) {
  return installations(db)
    .where("server.pluginId", "=", pluginId)
    .where("device.id", "=", deviceId);
}

const ruleColumns = ["decision", "tools", "accountRules", "askUnlisted", "revision"] as const;

/** The plugins a device runs, each with the rules it works under. */
export async function devicePluginRules(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  deviceId: DeviceId,
) {
  const copies = await installations(db).where("device.id", "=", deviceId).execute();
  const saved = await db
    .selectFrom("pluginAgentSettings")
    .select(["pluginId", ...ruleColumns])
    .where("ownerUserId", "=", owner)
    .where(sql<boolean>`plugin_id = any(${copies.map(({ pluginId }) => pluginId)}::text[])`)
    .execute();
  return copies.map((copy) => ({
    copy,
    rules: saved.find(({ pluginId }) => pluginId === copy.pluginId) ?? defaultPluginRules,
  }));
}

function widens(before: PluginRules, after: PluginRules) {
  if (before.askUnlisted && !after.askUnlisted) return true;
  // Compare saved choices under the same default too, even while the plugin is off.
  const previous = { ...before, decision: "allow" as const };
  const next = { ...after, decision: "allow" as const };
  // A limit on tools that is lifted while something is off is gone once it is on again.
  const more = (from: AccessRule, to: AccessRule) =>
    accessRuleWidens(from, to) || !toolScopeWithin(to.tools, from.tools);
  return (
    more(before, after) ||
    [...before.accountRules, ...after.accountRules].some(
      ({ accountId: id }) =>
        more(effectivePluginRule(previous, id), effectivePluginRule(next, id)) ||
        more(effectivePluginRule(before, id), effectivePluginRule(after, id)),
    )
  );
}

export type PluginAgentAccess = "all" | "off";
export function pluginAgentAccess(settings: PluginRules, linked: readonly string[] = []) {
  const access: PluginAgentAccess =
    settings.decision === "allow" ||
    (settings.decision === "ask" && settings.accountRules.some((row) => row.decision === "allow"))
      ? "all"
      : "off";
  if (!settings.askUnlisted && !settings.accountRules.length) return { access };
  const ids = new Set([...linked, ...settings.accountRules.map((row) => row.accountId)]);
  const accountAccess: PluginAccountAccess = [];
  const restored =
    settings.decision === "refuse" ? { ...settings, decision: "allow" as const } : settings;
  for (const accountId of [...ids].sort()) {
    const rule = effectivePluginRule(restored, accountId);
    if (rule.decision === "allow")
      accountAccess.push({ accountId, access: rule.tools.kind === "all" ? "read-write" : "read" });
  }
  return { access, accountAccess };
}

type PluginChange = Extract<AccessSetCommand["change"], { kind: "plugin" }>;
async function changeRule(
  db: Kysely<DatabaseSchema>,
  before: PluginRules,
  { pluginId, source, rule, tools }: PluginChange,
): Promise<PluginRules> {
  const lifting = before.decision === "refuse" && (rule === "allow" || rule === "ask");
  /** Lifting Off for one thing must not restore the saved access of any account but this one. */
  const lifted = async (own: PluginRules["accountRules"], except?: string) => {
    const linked = (await linkedPluginAccounts(db, [pluginId])).get(pluginId) ?? [];
    const rows = new Map(own.map((row) => [row.accountId, row]));
    for (const id of new Set([...linked, ...rows.keys()]))
      if (id !== except)
        rows.set(id, {
          accountId: id,
          decision: "refuse",
          tools: rows.get(id)?.tools ?? before.tools,
        });
    return { ...before, decision: "ask" as const, accountRules: [...rows.values()] };
  };
  if (source.kind === "device") return lifting ? lifted(before.accountRules) : before;
  if (source.kind === "plugin")
    return {
      ...before,
      decision: rule === null ? "allow" : (rule ?? before.decision),
      tools: tools ?? before.tools,
    };
  const { accountId } = source;
  const own = before.accountRules.find((row) => row.accountId === accountId);
  const accountRules = before.accountRules.filter((row) => row.accountId !== accountId);
  const decision = rule === undefined ? (own?.decision ?? null) : rule;
  if (decision !== null || tools || (own && !isDeepStrictEqual(own.tools, before.tools)))
    accountRules.push({ accountId, decision, tools: tools ?? own?.tools ?? before.tools });
  return lifting ? lifted(accountRules, accountId) : { ...before, accountRules };
}

function installationEdit(
  row: Installation,
  parent: PluginRules,
  edit: PluginChange,
): InstallationRule {
  let accessRule = edit.rule === undefined ? row.accessRule : edit.rule;
  const every = edit.source.kind === "plugin";
  if (every && edit.rule) {
    // Store only exceptions to inheritance. No access still wins while the device is off.
    const inherited = decideInstallation(
      parent,
      {
        ...row,
        accessRule: null,
        accessPolicy: row.accessPolicy && { ...row.accessPolicy, use: true },
      },
      { given: allTools },
    );
    if (inherited.answer === edit.rule) accessRule = null;
  }
  if (edit.tools && !every)
    return {
      accessRule,
      accessLevel: edit.tools.kind === "readOnly" ? "read" : "read-write",
      accessTools: edit.tools.kind === "selected" ? edit.tools.names : null,
    };
  const clear = edit.rule === null || !!edit.tools;
  return {
    accessRule,
    accessLevel: clear ? null : row.accessLevel,
    accessTools: clear ? null : row.accessTools,
  };
}

// A stricter parent or an off device can hide a change to a saved choice. Compare
// the two stored scopes directly too, even when their intersection is not representable.
function savedWidens(row: InstallationRule, patch: InstallationRule) {
  const before = toolScopeOf(row.accessLevel ?? "read-write", row.accessTools);
  const after = toolScopeOf(patch.accessLevel ?? "read-write", patch.accessTools);
  return (
    !toolScopeWithin(after, before) ||
    (row.accessRule !== patch.accessRule &&
      accessRuleWidens(
        { decision: row.accessRule ?? "ask", tools: before },
        { decision: patch.accessRule ?? "allow", tools: after },
      ))
  );
}

export async function linkedPluginAccounts(database: Kysely<DatabaseSchema>, ids: string[]) {
  const accounts = new Map<string, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return accounts;

  const schema = await sql<{
    installed: boolean;
  }>`select to_regclass('plugin_engine.opensteer_account_links') is not null as installed`.execute(
    database,
  );
  if (!schema.rows[0]?.installed) return accounts;
  const { rows } = await sql<{
    app: string;
    ids: string[];
  }>`select app, array_agg(distinct account) as ids from plugin_engine.opensteer_account_links
    where scope='user' and app=any(${ids}::text[]) group by app`.execute(database);
  for (const row of rows) accounts.set(row.app, row.ids);
  return accounts;
}

/** What agents may do with one thing, as the person's rules stand. */
export interface AccessStanding {
  readonly thing:
    | AccessTarget
    | { readonly kind: "tasks"; readonly deviceId: DeviceId }
    | { readonly kind: "browser"; readonly deviceId: DeviceId };
  /** `selected`: only the apps or folders picked. */
  readonly decision: DeviceReachRule;
  /** Each limit on its tools; none where every tool may be used, or nothing at all. */
  readonly tools: readonly ToolScope[];
  readonly folders?: readonly MachineAccessShare[];
}
export function standing(
  thing: AccessStanding["thing"],
  decision: DeviceReachRule,
  ...tools: readonly ToolScope[]
): AccessStanding {
  const limits = new Map(
    tools.flatMap((scope) => (scope.kind === "all" ? [] : [[canonicalJson(scope), scope]])),
  );
  return { thing, decision, tools: decision === "refuse" ? [] : [...limits.values()] };
}

/** What a change of a rule would do, as it is read before it is known for whom. */
export interface RuleEffect {
  /** Agents could use or ask for something more, now or once something is turned on again. */
  readonly gives: boolean;
  /** Everything the change can touch, in the same order: as it stands, and as it would. */
  readonly before: readonly AccessStanding[];
  readonly after: readonly AccessStanding[];
  readonly revision: string;
  /** The choices it is made over, those that make no difference now among them. */
  readonly saved: unknown;
}

/**
 * All that a change of a rule would do, for the person who is asked. The same comparison is made
 * again where it is saved, and a yes is only to the one it was given to (`AccessWriter.compared`).
 */
export interface AccessRuleChange extends Omit<RuleEffect, "saved"> {
  /** The connected agents it is for (`agentsReached`). */
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  /** `comparedDigest` of all of this, and of what it is made over. */
  readonly compared: string;
}

/** What is chosen for a plugin on one computer by itself. */
export const copyChoice = (
  copy: InstallationRule & { readonly pluginId: string; readonly deviceId: DeviceId | null },
) => [copy.pluginId, copy.deviceId, copy.accessRule, copy.accessLevel, copy.accessTools];

/** One plugin on one computer, under the plugin's own rule and the computer's. */
export function copyStanding(
  rules: PluginRules,
  copy: Installation & { readonly pluginId: string },
  deviceId: DeviceId,
): AccessStanding {
  return standing(
    { kind: "plugin", pluginId: copy.pluginId, source: { kind: "device", deviceId } },
    decideInstallation(rules, copy, { given: allTools }).answer,
    rules.tools,
    toolScopeOf(copy.accessLevel ?? "read-write", copy.accessTools),
  );
}

function pluginStandings(
  pluginId: string,
  accountIds: readonly string[],
  rules: PluginRules,
  copies: readonly SavedInstallation[],
): AccessStanding[] {
  const at = (source: PluginSource, { decision, tools }: AccessRule) =>
    standing({ kind: "plugin", pluginId, source }, decision, tools);
  return [
    at({ kind: "plugin" }, rules),
    ...accountIds.map((accountId) =>
      at({ kind: "account", accountId }, effectivePluginRule(rules, accountId)),
    ),
    ...copies.flatMap((copy) => (copy.deviceId ? [copyStanding(rules, copy, copy.deviceId)] : [])),
  ];
}

/** What a change makes of a plugin's rules and its copies, and what that gives agents. No writes. */
async function pluginEdit(
  db: Kysely<DatabaseSchema>,
  before: PluginRules,
  rows: readonly SavedInstallation[],
  edit: PluginChange,
) {
  const { source } = edit;
  const target =
    source.kind === "device" ? rows.find((row) => row.deviceId === source.deviceId) : undefined;
  if (source.kind === "device" && !target)
    throw new OpensteerError({
      code: "not_found",
      message: "That plugin is not installed on this device.",
    });
  const next = await changeRule(db, before, edit);
  if (next.accountRules !== before.accountRules)
    next.accountRules.sort((a, b) =>
      a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
    );
  // Lifting Off for one computer or account must leave every other installation off.
  const lifted = source.kind !== "plugin" && before.decision !== next.decision;
  const copies = rows.map((row): readonly [now: SavedInstallation, next: SavedInstallation] => {
    if (source.kind === "plugin" || row === target)
      return [row, { ...row, ...installationEdit(row, next, edit) }];
    return [row, lifted ? { ...row, accessRule: "refuse" } : row];
  });
  const changedCopies = copies.filter(
    ([a, b]) =>
      a.accessRule !== b.accessRule ||
      a.accessLevel !== b.accessLevel ||
      !isDeepStrictEqual(a.accessTools, b.accessTools),
  );
  const changed = !isDeepStrictEqual(before, next) || changedCopies.length > 0;
  const wider =
    widens(before, next) ||
    copies.some(
      ([a, b]) =>
        savedWidens(a, b) ||
        accessRuleWidens(installationRule(before, a), installationRule(next, b)),
    );
  const own = copies.find(([row]) => row === target);
  const accountId = source.kind === "account" ? source.accountId : undefined;
  return {
    next,
    copies: copies.map(([, copy]) => copy),
    lifted,
    changed,
    changedCopies: changedCopies.map(([, copy]) => copy),
    decision: own
      ? installationRule(next, own[1]).decision
      : effectivePluginRule(next, accountId).decision,
    narrowed:
      widens(next, before) ||
      copies.some(([a, b]) =>
        accessRuleWidens(installationRule(next, b), installationRule(before, a)),
      ),
    gives: changed && wider,
  };
}

/** What a change of a plugin's rule would do (`accessRuleChange`). */
export async function pluginRuleChange(
  db: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  edit: PluginChange,
): Promise<RuleEffect | null> {
  const { pluginId, source } = edit;
  const stored = await db
    .selectFrom("pluginAgentSettings")
    .select(ruleColumns)
    .where("ownerUserId", "=", ownerUserId)
    .where("pluginId", "=", pluginId)
    .executeTakeFirst();
  const rows = await installations(db).where("server.pluginId", "=", pluginId).execute();
  if (source.kind === "device" && !rows.some((row) => row.deviceId === source.deviceId))
    return null;
  const { revision, ...before } = stored ?? { ...defaultPluginRules, revision: 0 };
  const { copies, gives, next } = await pluginEdit(db, before, rows, edit);
  const linked = (await linkedPluginAccounts(db, [pluginId])).get(pluginId) ?? [];
  const ruled = [...before.accountRules, ...next.accountRules].map(({ accountId }) => accountId);
  const accountIds = [...new Set([...linked, ...ruled])].sort();
  return {
    gives,
    before: pluginStandings(pluginId, accountIds, before, rows),
    after: pluginStandings(pluginId, accountIds, next, copies),
    revision: String(revision),
    saved: [before, rows.map(copyChoice)],
  };
}

export interface PluginRuleEffect {
  pluginId: string;
  accessChanged: boolean;
  narrowed: boolean;
  off: boolean;
}

interface PluginRuleWriter {
  ownerUserId: UserId;
  identity?: Pick<CommandIdentity, "face">;
  /** Pass the effect to PluginOwnerApi.ruleChanged once the transaction commits. */
  pluginChanged?: ((effect: PluginRuleEffect) => void) | undefined;
}

export async function setPluginRule(
  database: Kysely<DatabaseSchema>,
  input: AccessSetCommand,
  writer: PluginRuleWriter,
): Promise<AccessSetResult> {
  const { ownerUserId: owner, identity } = writer;
  const edit = input.change;
  if (edit.kind !== "plugin")
    throw new OpensteerError({ code: "bad_request", message: "Choose an installed plugin." });
  const { pluginId } = edit;
  return commitPersonalMutation(database, async (tx, mutation) => {
    await requirePersonalOwner(tx, owner);
    await lockAccessAskTasks(tx, owner, { pluginId });
    const { source: from } = await lockPlugin(tx, owner, pluginId);
    if (edit.rule === "refuse") assertPluginSourceAllowed(tx, from, "turned off");
    // Lock all installations before asks and settings, also when enabling just one, and also those
    // that wait for a version with a server.
    await tx
      .selectFrom("pluginServers")
      .select("installationId")
      .where("pluginId", "=", pluginId)
      .orderBy("installationId")
      .forNoKeyUpdate()
      .execute();
    const rows = await installations(tx).where("server.pluginId", "=", pluginId).execute();
    await lockAccessAsks(tx, owner, { pluginId });
    const stored = await tx
      .selectFrom("pluginAgentSettings")
      .select(ruleColumns)
      .where("ownerUserId", "=", owner)
      .where("pluginId", "=", pluginId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const { revision, ...before } = stored ?? { ...defaultPluginRules, revision: 0 };
    if (input.expectedRevision !== undefined && String(revision) !== input.expectedRevision) {
      await identity?.face?.(tx, { face: "narrow" });
      return { type: "access.set", outcome: "conflict", decision: null, revision: null };
    }
    const { changed, changedCopies, decision, gives, lifted, narrowed, next } = await pluginEdit(
      tx,
      before,
      rows,
      edit,
    );
    for (const { accessLevel, accessRule, accessTools, installationId } of changedCopies)
      await tx
        .updateTable("pluginServers")
        .set({ accessLevel, accessRule, accessTools, updatedAt: new Date() })
        .where("installationId", "=", installationId)
        .execute();
    // A copy that waits for a version with a server keeps its choice for then. With an Allow, or
    // with none, which Off leaves behind and which would now follow the plugin, it would come back on.
    if (lifted)
      await tx
        .updateTable("pluginServers")
        .set({ accessRule: "refuse", updatedAt: new Date() })
        .where("pluginId", "=", pluginId)
        .where("suspended", "=", true)
        .execute();
    await identity?.face?.(tx, { face: gives ? "approve" : "narrow" });
    if (changed) {
      const patch = {
        ...next,
        tools: jsonValue(next.tools),
        accountRules: jsonValue(next.accountRules),
        revision: revision + 1,
      };
      await tx
        .insertInto("pluginAgentSettings")
        .values({ ownerUserId: owner, pluginId, author: "agent", versionAuthors: {}, ...patch })
        .onConflict((c) => c.columns(["ownerUserId", "pluginId"]).doUpdateSet(patch))
        .execute();
      await settleAccessAsks(tx, owner, { pluginId });
      mutation.bumpResource("plugin");
    }
    writer.pluginChanged?.({
      pluginId,
      accessChanged: before.decision !== next.decision,
      narrowed: changed && narrowed,
      off: pluginAgentAccess(next).access === "off",
    });
    return {
      type: "access.set",
      outcome: "saved",
      // What is saved counts again once the company allows it: until then nothing of it runs.
      decision: companyPluginStanding(tx, from).refused === null ? decision : "refuse",
      revision: String(revision + Number(changed)),
    };
  });
}
