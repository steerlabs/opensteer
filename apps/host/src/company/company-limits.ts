import {
  companyAccountSays,
  harnessDriverLabel,
  notAllowedBy,
  notAllowedByCompany,
  type CompanyOnly,
  type CompanyPolicy,
} from "@opensteer/core";
import type { CompanyInForce } from "@opensteer/database";
import { taskModeNames, type CompanyRefusable, type CompanyState } from "@opensteer/protocol";
import { commandAdds, type Command } from "@opensteer/protocol/command-table";

/**
 * What the company keeps to its own (`limits.companyOnly`), where the person or an agent would add
 * or use something of another. Stopping, removing, signing out and reducing never ask here.
 */
export function assertCompanyAllows(policy: CompanyPolicy | null, kind: CompanyOnly): void {
  if (policy?.only.has(kind)) throw notAllowedByCompany(notAllowedBy(policy));
}

/**
 * Why the Home takes no more of the person's own, by kind, as its apps read it. A Home on its own
 * server or in the cloud has no other way in than another device, so only one on the person's
 * computer (`loopback`) refuses those.
 */
export function refusedByCompany(
  policy: CompanyPolicy | null,
  loopback: boolean,
): CompanyState["limits"]["refused"] {
  if (!policy) return {};
  const kinds: readonly CompanyRefusable[] = [
    ...policy.only,
    ...(loopback && policy.only.has("computers") ? ["phones" as const] : []),
  ];
  return Object.fromEntries(kinds.map((kind) => [kind, notAllowedBy(policy)]));
}

/** Every limit there is, as its apps say it: what a new one means is known here and nowhere else. */
export function limitsInWords(policy: CompanyPolicy | null, loopback: boolean): readonly string[] {
  if (!policy) return [];
  const { access, by, only } = policy;
  const kept: Readonly<Record<CompanyOnly, string>> = {
    accounts: `Only AI accounts from ${by} can be used.`,
    plugins: `Only plugins from ${by} can be used.`,
    agents: "Agents from outside Opensteer can’t connect.",
    computers: `Other computers${loopback ? " and phones" : ""} can’t be added.`,
  };
  return [
    // Full access is no limit.
    ...(access && access !== "full-access"
      ? [`Agents get “${taskModeNames[access]}” access at most.`]
      : []),
    ...Object.entries(kept).flatMap(([kind, words]) =>
      only.has(kind as CompanyOnly) ? words : [],
    ),
  ];
}

/**
 * Why the company lets a Runner of this kind in no more; null while it may come. The main computer
 * and the cloud's temporary workers are the Home's own.
 */
export function runnerRefused(
  policy: CompanyPolicy | null,
  kind: "main" | "local" | "managed",
): string | null {
  return kind === "local" && policy?.only.has("computers") ? notAllowedBy(policy) : null;
}

export function assertCommandWithinCompany(policy: CompanyPolicy | null, command: Command): void {
  const kind = policy && commandAdds(command);
  if (kind) assertCompanyAllows(policy, kind);
}

/**
 * What a task is told whose AI account from the company went while it ran, or while it waited to
 * start, and why it has to choose.
 */
export function accountGone(
  row: { readonly driverKind: string; readonly providedBy: string },
  company: CompanyInForce | null,
  when: "running" | "waiting",
): string {
  const account = company?.rules?.accounts.get(row.providedBy);
  return account
    ? companyAccountSays.setUpAnew(
        account.name,
        harnessDriverLabel(row.driverKind),
        harnessDriverLabel(account.engine),
      )
    : companyAccountSays.takenBack(company?.policy ?? null, when);
}
