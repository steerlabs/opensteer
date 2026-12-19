import {
  allTools,
  decideAccess,
  readOnlyTools,
  toolScopeOf,
  type AccessRule,
  type PluginAccountAccess,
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
