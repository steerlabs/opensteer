import {
  allTools,
  coversTool,
  decideAccess,
  readOnlyTools,
  toolScopeOf,
  type AccessRule,
  type PluginAccountAccess,
  type RuledTool,
} from "@opensteer/core";
import type { Blocked } from "@opensteer/core";
import { z } from "zod";
import type { PluginAuthorizationResult } from "./engine-protocol.js";

const enabled: AccessRule = { decision: "allow", tools: allTools };
export const pluginAskMessage =
  "The person must be asked first before an agent can use this plugin or account.";
export const callAsksFirst = "Call the tool. Opensteer asks the person before it starts.";
/** What every listing says of a plugin that asks first: it is there, and calling it asks. */
export const pluginAsksFirst: Blocked = {
  code: "access_denied",
  message: pluginAskMessage,
  next: callAsksFirst,
};
/** The same to a program, in the middle of which nobody can be asked. */
export const programAsksFirst: Blocked = {
  ...pluginAsksFirst,
  next: "Use plugin_call for this tool. Opensteer asks the person before it starts.",
};
/** The same of one whose Mac app macOS keeps from what it needs, in a task. */
export const callTurnsOn =
  "Call the tool. Opensteer asks the person to turn it on, then the call runs.";
/** Told where a call names no account and only several that ask first could serve it. */
export const nameOneAccount = (accountIds: readonly string[]) =>
  "Name one linked account with accountId. These accounts ask first. " + accountIds.join(", ");
/** Whether a call to what this keeps asks the person, rather than being refused. */
export const asksWhenCalled = (blocked: Blocked | undefined) =>
  blocked?.next === callAsksFirst || blocked?.next === callTurnsOn;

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
  const installed = permission.installedTools?.[plugin];
  if (tool && installed && !coversTool(installed, tool))
    return { answer: "refuse" as const, because: "tools" as const };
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

/** Whether an account of this ceiling may serve a tool. */
const accountServes = (row: PluginAccountAccess[number], tool: RuledTool) =>
  decideAccess({
    given: toolScopeOf(row.access),
    rule: {
      decision: "allow",
      tools: row.tools ? { kind: "selected", names: row.tools } : allTools,
    },
    tool,
  }).answer === "allow";

/** The accounts a tool takes by name, as `accountRouter` describes its input; empty where none. */
function toolAccounts(schema: unknown): readonly string[] {
  const branches = toolAccountsSchema.safeParse(schema).data?.anyOf ?? [];
  return branches.flatMap(({ properties: { accountId } }) => accountId.enum ?? [accountId.const!]);
}
const toolAccountsSchema = z.object({
  anyOf: z.array(
    z.object({
      properties: z.object({
        accountId: z
          .object({ const: z.string().optional(), enum: z.array(z.string()).optional() })
          .refine((choice) => choice.const !== undefined || choice.enum !== undefined),
      }),
    }),
  ),
});

/** The accounts that ask first and could serve a tool no account the caller may use now can. */
export function askingAccounts(
  permission: Pick<PluginAuthorizationResult, "accountAccess" | "askAccounts">,
  plugin: string,
  tool: RuledTool,
  named: readonly string[] = [],
): readonly string[] {
  const serving = (rows: PluginAccountAccess = []) =>
    rows.flatMap((row) =>
      accountServes(row, tool) && (!named.length || named.includes(row.accountId))
        ? [row.accountId]
        : [],
    );
  return serving(permission.accountAccess?.[plugin]).length
    ? []
    : serving(permission.askAccounts?.[plugin]);
}

/**
 * Whether calling a tool asks the person about one of the plugin's accounts: the one it names, or
 * the only one there is. A tool that takes no account by name runs without them where several ask.
 */
export function accountAsksFirst(
  permission: Pick<PluginAuthorizationResult, "accountAccess" | "askAccounts">,
  plugin: string,
  tool: RuledTool & { readonly inputSchema: unknown },
) {
  if (!permission.askAccounts?.[plugin]?.length) return false;
  const named = toolAccounts(tool.inputSchema);
  const asking = askingAccounts(permission, plugin, tool, named);
  return named.length ? asking.length > 0 : asking.length === 1;
}

/** Whether a tool takes its account by name, and none of those it names may serve it, asked or not. */
export function noAccountServes(
  permission: Pick<PluginAuthorizationResult, "accountAccess" | "askAccounts">,
  plugin: string,
  tool: RuledTool & { readonly inputSchema: unknown },
) {
  const allowed = permission.accountAccess?.[plugin];
  const named = allowed ? toolAccounts(tool.inputSchema) : [];
  return (
    named.length > 0 &&
    ![...allowed!, ...(permission.askAccounts?.[plugin] ?? [])].some(
      (row) => named.includes(row.accountId) && accountServes(row, tool),
    )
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
        return accountServes(row, { name: tool, readOnly: !write });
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

/**
 * Whether the Home may run a plugin to list its tools with these accounts, by itself and nobody being
 * asked. Each of the person's accounts counts by its own rule. Without one, the plugin's does: one
 * that asks first is not run with an account of its own, unless this version is the catalog's
 * (`listedAccounts`).
 */
export function mayList(
  permission: Pick<PluginAuthorizationResult, "accountAccess" | "listedAccounts" | "rules">,
  plugin: string,
  accounts: { readonly user: readonly string[]; readonly app: boolean },
) {
  const { decision, tools } = permission.rules?.[plugin] ?? enabled;
  const listed = permission.listedAccounts?.[plugin];
  if (decision === "refuse") return false;
  if (!accounts.user.length)
    return (
      !(tools.kind === "selected" && !tools.names.length) &&
      (decision === "allow" || listed !== undefined || !accounts.app)
    );
  const { chosen } = scopedAccountLinks(
    { chosen: { cardinality: "many", accounts: accounts.user.map((id) => ({ id })) } },
    listed ?? permission.accountAccess?.[plugin],
  );
  return chosen?.accounts.length === accounts.user.length;
}
