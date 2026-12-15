import type { PluginAccountAccess } from "@opensteer/core";
import type { ConnectedAccountView, PluginAccountView } from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { unwrapRpcResult } from "../host/host-session-client.js";

export type { PluginAccountView } from "@opensteer/protocol";

/** Every saved account, its provider's name and the plugins it is linked to: one read. */
export async function readPluginAccounts(
  client: Pick<HostClient, "rpc">,
): Promise<readonly PluginAccountView[]> {
  return (await client.rpc["plugins.accounts.list"]({}).then(unwrapRpcResult)).accounts;
}

/** The editable name is only a hint. Keep provider-reported identity visible alongside it. */
export function pluginAccountDetail(account: ConnectedAccountView) {
  return [account.identity !== account.label && account.identity, account.description]
    .filter(Boolean)
    .join(" · ");
}

/** What a row says under the account's label. */
export function pluginAccountRowDetail(account: PluginAccountView) {
  const usage = account.links.length
    ? `${account.providerName} · Used by ${listText(account.links.map(({ pluginName }) => pluginName))}`
    : `${account.providerName} · Not used by any plugin`;
  return [pluginAccountDetail(account), usage].filter(Boolean).join(" · ");
}

/** The confirmation removing a saved account asks for: what it breaks, and what it can't undo. */
export function pluginAccountRemoval(account: PluginAccountView) {
  const label = account.label || account.id;
  const breaks = account.links.length
    ? `${listText(account.links.map(({ pluginName }) => pluginName))} ${
        account.links.length === 1 ? "loses" : "lose"
      } this account, and any of their tools, schedules or webhooks that need it stop working until you connect another.`
    : "No plugin uses it.";
  return {
    title: `Remove ${label}?`,
    message: `${breaks} It's removed from this computer even if ${account.providerName} can't be reached. Opensteer requests revocation when supported. Revoke API keys at ${account.providerName}.`,
    confirm: "Remove account",
  };
}

function listText(items: readonly string[]) {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

export const accountChoices = [
  { value: "off", label: "Off" },
  { value: "read", label: "Read only" },
  { value: "read-write", label: "Read and write" },
] as const;
export type AccountChoice = (typeof accountChoices)[number]["value"];
export type AccountOption = Pick<ConnectedAccountView, "id" | "label" | "identity">;
export const selectedAccountsNote =
  "Only these saved accounts are allowed. New accounts are off by default.";
export const allAccountsNote = "Includes future accounts. Change an account below to limit access.";

/** Moving from all accounts to a selection snapshots today's IDs. Names never grant access. */
export function accountAccessRows(
  users: readonly AccountOption[],
  selected: PluginAccountAccess | undefined,
  fallback: "read" | "read-write" = "read-write",
) {
  const initial = selected ?? users.map(({ id }) => ({ accountId: id, access: fallback }));
  return users.map(({ id, label, identity }) => ({
    id,
    label: identity && identity !== label ? `${label} · ${identity}` : label,
    value: initial.find((a) => a.accountId === id)?.access ?? ("off" as AccountChoice),
    choices: accountChoices,
    change(value: AccountChoice): PluginAccountAccess {
      const rest = initial.filter((a) => a.accountId !== id);
      return value === "off" ? rest : [...rest, { accountId: id, access: value }];
    },
  }));
}

export function linkedUserAccounts(data: import("@opensteer/protocol").InstalledPluginView) {
  return [
    ...new Map(
      data.requirements
        .filter((r) => r.scope === "user")
        .flatMap((r) =>
          r.links.filter((l) => l.current).map((l) => [l.account.id, l.account] as const),
        ),
    ).values(),
  ];
}
