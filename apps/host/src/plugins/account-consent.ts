import { createHash } from "node:crypto";
import { withoutHelp } from "apps/contracts";
import { AppRequirements, type AccountRequirement } from "@opensteer/plugin-engine-sdk/core";
import { Option, Schema } from "effect";
import type { PluginAccountNeedView } from "@opensteer/protocol";
import { ConsentSchema, type PluginConsent } from "./engine-protocol.js";
import { pluginIconRefOf } from "./plugin-icons.js";

export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) =>
    field !== null && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a.localeCompare(b)))
      : field,
  );

/** What a person agreed to for one account, whatever the plugin's own words about it are now. */
export const consentDigest = (required: unknown, credential: PluginConsent["credential"]) =>
  createHash("sha256").update(canonical({ required, credential })).digest("hex");

/** The terms of a requirement: what it is, less the words its plugin explains it with. */
export const consentTerms = (required: AccountRequirement) => ({
  ...required,
  definition: withoutHelp(required.definition),
});

const decode = Schema.decodeUnknownOption(Schema.toCodecJson(AppRequirements));

/**
 * The accounts a plugin's active version asks for and how each stands, from its stored
 * declaration and links, with its icon: what a list says without the engine. Whether plugin code
 * holds the credential itself is the build's own fact, which the plugin's page checks.
 */
export function storedRequirements(
  declared: unknown,
  links: readonly {
    readonly requirement: string;
    readonly scope: string;
    readonly consent: string;
  }[],
): { readonly accounts: PluginAccountNeedView[]; readonly iconRef: string | null } {
  const requirements = Option.getOrUndefined(decode(declared));
  if (!requirements) return { accounts: [], iconRef: null };
  const accounts = Object.entries(requirements.accounts).map(([requirement, required]) => {
    const held = links.filter(
      (link) => link.requirement === requirement && link.scope === required.scope,
    );
    const changed = held.some(({ consent }) => {
      const reviewed = ConsentSchema.safeParse(JSON.parse(consent)).data;
      return reviewed?.digest !== consentDigest(consentTerms(required), reviewed!.credential);
    });
    return {
      requirement: requirement.slice(0, 240),
      scope: required.scope,
      providerName: required.definition.name.slice(0, 240),
      readiness: changed
        ? ("consent-needs-review" as const)
        : required.cardinality === "one" && !held.length
          ? ("required-but-missing" as const)
          : ("usable" as const),
    };
  });
  return {
    accounts: accounts.slice(0, 50),
    iconRef: pluginIconRefOf(requirements.icons, "plugin"),
  };
}
