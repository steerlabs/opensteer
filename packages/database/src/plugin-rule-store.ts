import { lockAccessAsks, lockAccessAskTasks, settleAccessAsks } from "./command-request-store.js";
import { isDeepStrictEqual } from "node:util";
import {
  accessRuleWidens,
  allTools,
  pluginAccountRule,
  toolScopeOf,
  OpensteerError,
  raisedBeforeEffect,
  readOnlyTools,
  type AccessRule,
  type PluginAccountAccess,
  type UserId,
} from "@opensteer/core";
import type { AccessSetCommand, AccessSetResult } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction, type Selectable } from "kysely";
import type { CommandIdentity } from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { lockPlugin } from "./plugin-store.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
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

type InstallationRule = Pick<
  Selectable<DatabaseSchema["pluginServers"]>,
  "accessRule" | "accessLevel" | "accessTools"
>;
export function installationRule(parent: AccessRule, row: InstallationRule): AccessRule {
  return pluginAccountRule(
    parent,
    {
      decision: row.accessRule,
      ...(row.accessLevel ? { tools: toolScopeOf(row.accessLevel, row.accessTools) } : {}),
    },
    false,
  );
}

export function installationOnDevice(
  db: Kysely<DatabaseSchema>,
  pluginId: string,
  deviceId: import("@opensteer/core").DeviceId,
) {
  return db
    .selectFrom("pluginServers as server")
    .innerJoin("deviceDrivers as driver", "driver.runnerId", "server.computerId")
    .innerJoin("devices as device", "device.id", "driver.deviceId")
    .where("driver.role", "=", "self")
    .where("driver.detachedAt", "is", null)
    .where("driver.deviceId", "=", deviceId)
    .where("device.removedAt", "is", null)
    .where("server.pluginId", "=", pluginId)
    .where("server.retired", "=", false)
    .select([
      "server.accessRule",
      "server.accessLevel",
      "server.accessTools",
      "server.installationId",
      "device.name",
    ]);
}

function widens(before: PluginRules, after: PluginRules) {
  if (accessRuleWidens(before, after) || (before.askUnlisted && !after.askUnlisted)) return true;
  // Compare saved choices under the same default too, even while the plugin is off.
  const previous = { ...before, decision: "allow" as const };
  const next = { ...after, decision: "allow" as const };
  return [...before.accountRules, ...after.accountRules].some(
    ({ accountId: id }) =>
      accessRuleWidens(effectivePluginRule(previous, id), effectivePluginRule(next, id)) ||
      accessRuleWidens(effectivePluginRule(before, id), effectivePluginRule(after, id)),
  );
}

export type PluginAgentAccess = "all" | "off";
interface LegacyEdit {
  access: PluginAgentAccess;
  accountAccess?: PluginAccountAccess | null | undefined;
  expectedAccountAccess?: PluginAccountAccess | null | undefined;
}

export function legacyPluginAccess(settings: PluginRules, linked: readonly string[] = []) {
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

function olderEdit(before: PluginRules, edit: LegacyEdit, linked: readonly string[]): PluginRules {
  const current = legacyPluginAccess(before, linked);
  if (
    edit.expectedAccountAccess !== undefined &&
    (current.access !== "all" ||
      !isDeepStrictEqual(current.accountAccess ?? null, edit.expectedAccountAccess))
  )
    throw raisedBeforeEffect(
      new OpensteerError({
        code: "conflict",
        message: "Plugin access changed. Read the plugin again before updating its accounts.",
      }),
    );
  const decision =
    edit.access === "off" ? "refuse" : current.access === "all" ? before.decision : "allow";
  const next = edit.accountAccess;
  if (next === undefined || isDeepStrictEqual(current.accountAccess ?? null, next))
    return { ...before, decision };
  const rows = new Map(before.accountRules.map((row) => [row.accountId, row]));
  for (const row of before.accountRules) {
    if (row.decision !== "allow" || next?.some((item) => item.accountId === row.accountId))
      continue;
    if (row.tools.kind === "selected")
      rows.set(row.accountId, { ...row, decision: next ? "ask" : "allow" });
    else rows.delete(row.accountId);
  }
  for (const entry of next ?? []) {
    const { accountId, access } = entry;
    const prior = rows.get(accountId);
    if (
      current.accountAccess?.some((item) => item.accountId === accountId && item.access === access)
    ) {
      if (!prior) rows.set(accountId, { accountId, decision: "allow", tools: before.tools });
      continue;
    }
    if (prior?.tools.kind === "selected")
      throw raisedBeforeEffect(
        new OpensteerError({
          code: "bad_request",
          message: "Update Opensteer to change access to specific tools for this account.",
        }),
      );
    rows.set(accountId, {
      accountId,
      decision: "allow",
      tools: access === "read" ? readOnlyTools : allTools,
    });
  }
  return { ...before, decision, askUnlisted: next !== null, accountRules: [...rows.values()] };
}

type PluginChange = Extract<AccessSetCommand["change"], { kind: "plugin" }>;
async function changeRule(
  tx: Transaction<DatabaseSchema>,
  before: PluginRules,
  { pluginId, source, rule, tools }: PluginChange,
): Promise<PluginRules> {
  if (source.kind === "device")
    throw new OpensteerError({ code: "bad_request", message: "Choose an installed plugin." });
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
  if (before.decision === "refuse" && (rule === "allow" || rule === "ask")) {
    // Lifting Off for this account must not restore another account's saved access.
    const linked = (await linkedPluginAccounts(tx, [pluginId])).get(pluginId) ?? [];
    const rows = new Map(accountRules.map((row) => [row.accountId, row]));
    for (const id of new Set([...linked, ...rows.keys()]))
      if (id !== accountId)
        rows.set(id, {
          accountId: id,
          decision: "refuse",
          tools: rows.get(id)?.tools ?? before.tools,
        });
    return { ...before, decision: "ask", accountRules: [...rows.values()] };
  }
  return { ...before, accountRules };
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

export interface PluginRuleEffect {
  pluginId: string;
  accessChanged: boolean;
  narrowed: boolean;
  off: boolean;
}

interface PluginRuleWriter {
  ownerUserId: UserId;
  identity?: Pick<CommandIdentity, "face">;
  widens?: ((tx: Transaction<DatabaseSchema>) => Promise<void>) | undefined;
  /** Pass the effect to PluginOwnerApi.ruleChanged once the transaction commits. */
  pluginChanged?: ((effect: PluginRuleEffect) => void) | undefined;
}

export async function setPluginRule(
  database: Kysely<DatabaseSchema>,
  input: AccessSetCommand | ({ pluginId: string } & LegacyEdit),
  writer: PluginRuleWriter,
): Promise<AccessSetResult> {
  const { ownerUserId: owner, identity } = writer;
  const edit = "change" in input ? input.change : input;
  if ("kind" in edit && edit.kind !== "plugin")
    throw new OpensteerError({ code: "bad_request", message: "Choose an installed plugin." });
  const { pluginId } = edit;
  return commitPersonalMutation(database, async (tx, mutation) => {
    await requirePersonalOwner(tx, owner);
    await lockAccessAskTasks(tx, owner, { pluginId });
    if ("kind" in edit) await lockPlugin(tx, owner, pluginId);
    // An installation's rule is written beside the plugin's, and turning one back on turns the
    // others off: its installations are locked in the global order, before its asks and settings.
    if ("kind" in edit && edit.source.kind === "device")
      await tx
        .selectFrom("pluginServers")
        .select("installationId")
        .where("pluginId", "=", pluginId)
        .where("retired", "=", false)
        .orderBy("installationId")
        .forNoKeyUpdate()
        .execute();
    await lockAccessAsks(tx, owner, { pluginId });
    const stored = await tx
      .selectFrom("pluginAgentSettings")
      .select(["decision", "tools", "accountRules", "askUnlisted", "revision"])
      .where("ownerUserId", "=", owner)
      .where("pluginId", "=", pluginId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const { revision, ...before } = stored ?? { ...defaultPluginRules, revision: 0 };
    if (
      "change" in input &&
      input.expectedRevision !== undefined &&
      String(revision) !== input.expectedRevision
    ) {
      await identity?.face?.(tx, { face: "narrow" });
      return { type: "access.set", outcome: "conflict", decision: null, revision: null };
    }
    let parent: PluginRules = before;
    let installation:
      | { previous: AccessRule; current: AccessRule; changed: boolean; savedWidens: boolean }
      | undefined;
    if ("kind" in edit && edit.source.kind === "device") {
      const row = await installationOnDevice(tx, pluginId, edit.source.deviceId)
        .forNoKeyUpdate("server")
        .executeTakeFirst();
      if (!row)
        throw new OpensteerError({
          code: "not_found",
          message: "That plugin is not installed on this device.",
        });
      const patch: InstallationRule = {
        accessRule: edit.rule === undefined ? row.accessRule : edit.rule,
        accessLevel: edit.tools
          ? edit.tools.kind === "readOnly"
            ? "read"
            : "read-write"
          : edit.rule === null
            ? null
            : row.accessLevel,
        accessTools: edit.tools
          ? edit.tools.kind === "selected"
            ? edit.tools.names
            : null
          : edit.rule === null
            ? null
            : row.accessTools,
      };
      const changed =
        row.accessRule !== patch.accessRule ||
        row.accessLevel !== patch.accessLevel ||
        !isDeepStrictEqual(row.accessTools, patch.accessTools);
      const enable = before.decision === "refuse" && (edit.rule === "allow" || edit.rule === "ask");
      if (enable) {
        // Only this device was chosen. Leave every other installation off.
        parent = { ...before, decision: "ask" };
        await tx
          .updateTable("pluginServers")
          .set({ accessRule: "refuse", updatedAt: new Date() })
          .where("pluginId", "=", pluginId)
          .where("installationId", "!=", row.installationId)
          .execute();
      }
      // Compare saved choices even when Off masks both decisions.
      const enabled = { ...before, decision: "allow" as const };
      installation = {
        savedWidens: accessRuleWidens(
          installationRule(enabled, row),
          installationRule(enabled, patch),
        ),
        previous: installationRule(before, row),
        current: installationRule(parent, patch),
        changed: changed || enable,
      };
      if (changed)
        await tx
          .updateTable("pluginServers")
          .set({ ...patch, updatedAt: new Date() })
          .where("installationId", "=", row.installationId)
          .execute();
    }
    const next = installation
      ? parent
      : "kind" in edit
        ? await changeRule(tx, before, edit)
        : olderEdit(
            before,
            edit,
            !before.askUnlisted && before.accountRules.length
              ? ((await linkedPluginAccounts(tx, [pluginId])).get(pluginId) ?? [])
              : [],
          );
    if (next.accountRules !== before.accountRules)
      next.accountRules.sort((a, b) =>
        a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
      );
    const changed = installation?.changed ?? !isDeepStrictEqual(before, next);
    const wider =
      changed &&
      (installation
        ? installation.savedWidens || accessRuleWidens(installation.previous, installation.current)
        : widens(before, next));
    await identity?.face?.(tx, { face: wider ? "approve" : "narrow" });
    if (wider) await writer.widens?.(tx);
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
      narrowed:
        changed &&
        (installation
          ? accessRuleWidens(installation.current, installation.previous)
          : widens(next, before)),
      off: legacyPluginAccess(next).access === "off",
    });
    const id = "kind" in edit && edit.source.kind === "account" ? edit.source.accountId : undefined;
    return {
      type: "access.set",
      outcome: "saved",
      decision: installation?.current.decision ?? effectivePluginRule(next, id).decision,
      revision: String(revision + Number(changed)),
    };
  });
}
