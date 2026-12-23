import type { PluginAccountAccess } from "@opensteer/core";
import type {
  ConnectedAccountView,
  PluginAccountView,
  PluginOwnAppView,
  PluginSignInView,
} from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { unwrapRpcResult } from "../host/host-session-client.js";

export type { PluginAccountView, PluginOwnAppView, PluginSignInView } from "@opensteer/protocol";

/**
 * Every saved account with the plugins it is linked to, and the person's own sign-in apps with
 * the services that take one: one read. An older Host says nothing of the apps.
 */
export function readPluginAccounts(client: Pick<HostClient, "rpc">) {
  return client.rpc["plugins.accounts.list"]({}).then(unwrapRpcResult);
}

/**
 * The services a search leaves, by their own name or that of a plugin that signs in there; the
 * ones a name starts with it first.
 */
export function matchingSignIns(signIns: readonly PluginSignInView[], search: string) {
  const wanted = search.trim().toLocaleLowerCase();
  const rank = ({ plugins, service }: PluginSignInView) => {
    const names = [service.name, ...plugins.map(({ pluginName }) => pluginName)];
    const found = names.map((name) => name.toLocaleLowerCase().indexOf(wanted));
    return found.includes(0) ? 0 : found.some((at) => at > 0) ? 1 : 2;
  };
  return [0, 1].flatMap((wantedRank) => signIns.filter((signIn) => rank(signIn) === wantedRank));
}

/** "Gmail, Sheets, BigQuery and 2 more": what one app of the person's own would sign in for. */
export function signInPluginsText({ plugins, service }: PluginSignInView) {
  const names = plugins.map(({ pluginName }) => pluginName);
  if (names.length === 1 && names[0] === service.name) return null;
  return names.length <= 3
    ? listText(names)
    : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

/** Why a plugin didn't build is for its author, so it is left to the catalog, where one looks. */
export const ownAppInstallFailure = ({ name }: { readonly name: string }) =>
  `${name} couldn't be installed. Install it from the catalog to see why.`;

/** The confirmation removing an app of the person's own asks for. */
export function pluginOwnAppRemoval({ service }: PluginOwnAppView) {
  return {
    title: `Remove your ${service.name} app?`,
    message: `Accounts already signed in with it keep working. Next time you connect ${service.name}, Opensteer's app is used, or you're asked for yours again if it has none.`,
    confirm: "Remove app",
  };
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
