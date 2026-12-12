/**
 * What a new-format plugin may declare at this stage. The worker has already checked the
 * description's shape; these are the Home's own limits, each refused with what to do instead.
 */
import type { Description } from "@opensteer/plugin-host/protocol";
import { invalidPublication } from "../parts/sandbox-part.js";

/** The parts of a description the Home's limits read. */
export type DescribedPlugin = Pick<Description, "settings" | "publicPaths"> & {
  readonly accounts: readonly {
    readonly name: string;
    readonly provider: { readonly name: string; readonly hosts: readonly string[] };
  }[];
};

const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");

/** The first limit the description breaks, as a sentence, or null when it keeps them all. */
export function hostDescriptionProblem(description: DescribedPlugin): string | null {
  const unsealed = description.accounts.filter(({ provider }) => provider.hosts.length === 0);
  if (unsealed.length)
    return `Account ${quoted(unsealed.map(({ name }) => name))} must declare the hosts its credentials may be sent to.`;
  const unset = description.settings.filter(
    ({ kind, default: value }) => kind !== "generated" && value === null,
  );
  if (unset.length)
    return `Setting ${quoted(unset.map(({ name }) => name))} needs a default: setting values cannot be entered for this plugin format yet.`;
  if (description.publicPaths.length)
    return `Public paths (${quoted(description.publicPaths)}) are not supported in this plugin format yet, so it cannot receive inbound webhooks. Remove them from Access.declare.`;
  return null;
}

/** Refuses a description this stage cannot run, before anything of the version is kept. */
export function checkHostDescription(description: DescribedPlugin): void {
  const problem = hostDescriptionProblem(description);
  if (problem) throw invalidPublication(problem);
}
