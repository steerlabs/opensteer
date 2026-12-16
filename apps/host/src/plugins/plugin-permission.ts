import {
  allTools,
  decideAccess,
  readOnlyTools,
  type AccessRule,
  type RuledTool,
} from "@opensteer/core";
import type { PluginAuthorizationResult } from "./engine-protocol.js";

const enabled: AccessRule = { decision: "allow", tools: allTools };
export const pluginAskMessage =
  "The person must be asked first before an agent can use this plugin or account.";

export function pluginDecision(
  permission: PluginAuthorizationResult,
  plugin: string,
  tool?: RuledTool,
  accountId?: string,
) {
  const rule = permission.rules?.[plugin] ?? enabled;
  const names = permission.givenTools?.[plugin];
  const accounts = permission.accountAccess?.[plugin];
  const account = accountId ? accounts?.find((row) => row.accountId === accountId) : undefined;
  const limited = permission.readOnlyGrant?.includes(plugin) || account?.access === "read";
  const outside =
    (permission.visible && !permission.visible.includes(plugin)) ||
    (tool &&
      ((names && !names.includes(tool.name)) ||
        (account?.tools && !account.tools.includes(tool.name))));
  const unlisted = !!accountId && !!accounts && !account;
  const ask = unlisted && permission.askAccounts?.[plugin]?.includes(accountId);
  return decideAccess({
    rule: ask ? { ...rule, decision: "ask" } : rule,
    given: outside || (unlisted && !ask) ? null : limited ? readOnlyTools : allTools,
    ...(tool ? { tool } : {}),
  });
}
