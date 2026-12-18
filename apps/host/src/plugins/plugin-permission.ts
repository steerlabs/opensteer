import { accessUnavailable, type AccessAsk } from "../access/access-ask.js";
import { IntegrationConnectionIdSchema } from "@opensteer/integration-core";
import { PluginAccountIdSchema, OpensteerError } from "@opensteer/core";
import type { AccessTarget } from "@opensteer/protocol";
import type { AgentCaller } from "../mcp/agent-caller.js";
import { PluginStore } from "@opensteer/database";
import {
  allTools,
  toolScopeOf,
  type PluginAccountAccess,
  decideAccess,
  readOnlyTools,
  type AccessRule,
  type RuledTool,
} from "@opensteer/core";
import type { PluginAuthorizationResult } from "./engine-protocol.js";

const enabled: AccessRule = { decision: "allow", tools: allTools };
export const pluginAskMessage =
  "The person must be asked first before an agent can use this plugin or account.";

/** Before resolution any reachable source suffices. An empty selection means the app
 * alone. Once resolved every named account must independently authorize the call. */
export function pluginDecision(
  permission: PluginAuthorizationResult,
  plugin: string,
  tool?: RuledTool,
  userAccounts?: readonly string[],
) {
  const rule = permission.rules?.[plugin] ?? enabled;
  const names = permission.givenTools?.[plugin];
  const accounts = permission.accountAccess?.[plugin];
  const asks = permission.askAccounts?.[plugin];
  const outside =
    (permission.visible && !permission.visible.includes(plugin)) ||
    (tool && names && !names.includes(tool.name));
  const readOnly = permission.readOnlyGrant?.includes(plugin);
  const decide = (id?: string) => {
    const allowed = id && accounts?.find((row) => row.accountId === id);
    const account = allowed || (id && asks?.find((row) => row.accountId === id));
    const missing = id && accounts && !account;
    const excluded = account && tool && account.tools && !account.tools.includes(tool.name);
    return decideAccess({
      rule: account ? { decision: allowed ? "allow" : "ask", tools: allTools } : rule,
      given:
        outside || missing || excluded
          ? null
          : readOnly || (account && account.access === "read")
            ? readOnlyTools
            : allTools,
      ...(tool ? { tool } : {}),
    });
  };
  if (userAccounts === undefined) {
    const answers = [
      decide(),
      ...[...(accounts ?? []), ...(asks ?? [])].map((row) => decide(row.accountId)),
    ];
    return (
      answers.find((row) => row.answer === "allow") ??
      answers.find((row) => row.answer === "ask") ??
      answers[0]!
    );
  }
  if (!userAccounts.length) return decide();
  const answers = userAccounts.map(decide);
  return (
    answers.find((row) => row.answer === "refuse") ??
    answers.find((row) => row.answer === "ask") ??
    answers[0]!
  );
}

/** Match one resolved engine path to the device, plugin or linked account it uses. */
export async function pluginAccessTarget(
  access: AccessAsk,
  caller: AgentCaller,
  plugin: string,
  tool: RuledTool | undefined,
  input: unknown,
  linked?: readonly string[],
): Promise<Extract<AccessTarget, { kind: "plugin" }> | null> {
  if (plugin.startsWith("app_device_")) {
    const id = IntegrationConnectionIdSchema.parse(plugin.slice("app_device_".length));
    const row = await access.database
      .selectFrom("integrationConnections")
      .select(["deviceId", "integrationDefinitionId"])
      .where("ownerUserId", "=", caller.userId)
      .where("id", "=", id)
      .where("status", "!=", "revoked")
      .executeTakeFirst();
    return row?.deviceId && row.integrationDefinitionId
      ? {
          kind: "plugin",
          pluginId: row.integrationDefinitionId,
          source: { kind: "device", deviceId: row.deviceId },
        }
      : null;
  }
  if (plugin.startsWith("app_server_")) {
    const id = plugin.slice("app_server_".length);
    const item = (
      await new PluginStore(access.database).inventoryPage(caller.userId, {
        serverProviderId: id,
        limit: 1,
      })
    ).items[0];
    const row = item?.installations.find(
      (i) =>
        (i.installationId === item.id ? (item.transportId ?? item.id) : i.installationId) === id,
    );
    return item && row?.deviceId
      ? { kind: "plugin", pluginId: item.id, source: { kind: "device", deviceId: row.deviceId } }
      : null;
  }
  const pluginId = plugin;
  if (!pluginId) return null;
  const whole = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
  const account = (accountId: string) => ({
    ...whole,
    source: { kind: "account" as const, accountId },
  });
  const named = PluginAccountIdSchema.safeParse(
    input && typeof input === "object" && "accountId" in input ? input.accountId : null,
  );
  if (named.success && linked?.length) {
    if (!linked.includes(named.data)) throw accessUnavailable(account(named.data));
    return account(named.data);
  }
  if (!linked?.length) return whole;
  const choices = await Promise.all(
    linked.map(async (id) => ({ id, decision: await access.decision(caller, account(id), tool) })),
  );
  if (choices.some((c) => c.decision.answer === "allow")) return null;
  const asks = choices.filter((c) => c.decision.answer === "ask");
  if (asks.length === 1) return account(asks[0]!.id);
  if (asks.length > 1)
    throw new OpensteerError({
      code: "bad_request",
      message:
        "Name one linked account with accountId. These accounts ask first. " +
        asks.map((c) => c.id).join(", "),
    });
  // None can serve. The remaining app-bound target follows the plugin itself.
  // An unnamed, refused link must never appear in a caller's error.
  return whole;
}

/** Apply the current account ceiling before a plugin can evaluate its tools or see a label.
 * Resolve many() with every readable link for queries and only writable links for mutations.
 * App links belong to the plugin and are separately checked against the reviewed requirement. */
export function scopedAccountLinks<T extends { id: string }>(
  links: Readonly<Record<string, { cardinality: "one" | "many"; accounts: readonly T[] }>>,
  access: PluginAccountAccess | undefined,
  write = false,
  tool?: string,
) {
  if (!access) return links;
  const allowed = new Set(
    access
      .filter((row) => {
        if (!tool) return (!write || row.access === "read-write") && row.tools?.length !== 0;
        return (
          decideAccess({
            given: toolScopeOf(row.access),
            rule: {
              decision: "allow",
              tools: row.tools ? { kind: "selected", names: row.tools } : allTools,
            },
            tool: { name: tool, readOnly: !write },
          }).answer === "allow"
        );
      })
      .map((row) => row.accountId),
  );
  return Object.fromEntries(
    Object.entries(links).map(([name, slot]) => {
      const accounts = slot.cardinality === "one" ? slot.accounts.slice(-1) : slot.accounts;
      return [name, { ...slot, accounts: accounts.filter((row) => allowed.has(row.id)) }];
    }),
  );
}
