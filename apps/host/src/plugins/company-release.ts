import { createHash } from "node:crypto";
import type { CompanyPlugin, RuntimeMode } from "@opensteer/core";
import { companyElsewhere, wholeCompanyOf, type PluginStore } from "@opensteer/database";
import { homeAddressesOnWire, type ThisHomeAddresses } from "@opensteer/shared/homeAddress";
import { noCompanyInEngine, type EngineCompany } from "./engine-protocol.js";
import type { CatalogRelease } from "./plugin-catalog.js";

/** What the catalog calls a plugin the company gives, beside the ids of its own. */
export const companyCatalogId = (key: string) => `company:${key}`;
/** The company's key that such an id names, or null for one of the catalog's own. */
export const companyKeyOfCatalogId = (id: string) =>
  id.startsWith("company:") ? id.slice("company:".length) : null;

/** Hashed once for the rules it came with: the files of all plugins can be many megabytes. */
const digests = new WeakMap<CompanyPlugin, string>();
function digestOf(plugin: CompanyPlugin, parts: readonly string[]): string {
  let digest = digests.get(plugin);
  if (digest === undefined) {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part);
    digests.set(plugin, (digest = hash.digest("hex")));
  }
  return digest;
}

/** The one account an MCP server can have, as the rules and its generated source both name it. */
const mcpAccount = "server";

/**
 * A plugin of the company's as a release of the one catalog, so that one installer and one updater
 * serve both. Undefined for one of our catalog's that it does not list, or not yet, and for one only
 * a later version can read.
 *
 * A release is new when its digest is: the hash of a plugin's files, the catalog's own for one of
 * its plugins, and the address with how it signs in for an MCP server. What the company says about
 * it beside that (its name, its secrets, its private origins) is no release: it is applied in place.
 */
export function companyRelease(
  key: string,
  plugin: CompanyPlugin,
  listed: (id: string) => CatalogRelease | undefined,
): CatalogRelease | undefined {
  const company = { key, required: plugin.required };
  const { from } = plugin;
  if (from.kind === "later") return undefined;
  if (from.kind === "catalog") {
    const release = listed(from.id);
    return release && { ...release, default: false, name: plugin.name ?? release.name, company };
  }
  const own = { id: key, default: false, iconRef: null, company } as const;
  if (from.kind === "mcp") {
    const name = plugin.name ?? key;
    const bearer = plugin.accounts[mcpAccount] !== undefined;
    const { privateOrigins } = plugin;
    return {
      ...own,
      name,
      description: "",
      digest: digestOf(plugin, [JSON.stringify([from.url, bearer, name])]),
      document: async () => ({
        source: {
          kind: "mcp",
          url: from.url,
          name,
          ...(bearer ? { bearer: true } : {}),
          privateOrigins: [...privateOrigins],
        },
      }),
    };
  }
  const files = [...from.files]
    .map(([path, content]) => ({ path, content }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = manifestOf(from.files.get("package.json"));
  return {
    ...own,
    name: plugin.name ?? (manifest.name?.replace(/^@[^/]*\//u, "") || key),
    description: manifest.description?.slice(0, 1_000) ?? "",
    digest: digestOf(
      plugin,
      files.flatMap(({ path, content }) => [JSON.stringify([path, content.length]), content]),
    ),
    document: async () => ({ files }),
  };
}

function manifestOf(text: string | undefined): { name?: string; description?: string } {
  try {
    const manifest: unknown = JSON.parse(text ?? "{}");
    const read = (key: "name" | "description") => {
      const value = (manifest as Record<string, unknown> | null)?.[key];
      return typeof value === "string" ? { [key]: value.trim() } : {};
    };
    return { ...read("name"), ...read("description") };
  } catch {
    return {};
  }
}

/** The fields of each account the company fills, and the secrets it names but has not sent. */
export function companyPluginAccounts(
  plugin: Pick<CompanyPlugin, "accounts">,
  secrets: ReadonlyMap<string, string>,
): {
  readonly accounts: Record<string, Record<string, string>>;
  readonly missing: readonly string[];
} {
  const missing = new Set<string>();
  const accounts = Object.entries(plugin.accounts).flatMap(([account, fields]) => {
    const values = Object.entries(fields).flatMap(([field, secret]) => {
      const value = secrets.get(secret);
      if (value === undefined) missing.add(secret);
      return value === undefined ? [] : [[field, value] as const];
    });
    // An account with half its fields is none.
    return values.length === Object.keys(fields).length
      ? [[account, Object.fromEntries(values)] as const]
      : [];
  });
  return { accounts: Object.fromEntries(accounts), missing: [...missing] };
}

/**
 * What the plugin engine has to know of the company now: what is in force, where on a private
 * network each plugin it gave may go, and the addresses that are this Home's own, where none may.
 */
export async function companyInEngine(
  plugins: Pick<PluginStore, "database" | "defaultPluginSettings" | "ofCompany">,
  home: ThisHomeAddresses,
  mode: RuntimeMode,
): Promise<EngineCompany> {
  const company = wholeCompanyOf(plugins.database);
  if (!company.current) return noCompanyInEngine;
  const given = async () => {
    const settings = await plugins.defaultPluginSettings();
    return settings ? plugins.ofCompany(settings.ownerId) : [];
  };
  // While nobody can read which they are, they go nowhere private.
  const here = await given().catch(() => []);
  // Only now: of two that ask at once, the one that answers last says what is in force last.
  const { current } = company;
  const reached = current?.suspended ? undefined : current?.rules?.plugins;
  return {
    inForce: companyElsewhere(current),
    origins: Object.fromEntries(
      here.flatMap(({ id, key }) => {
        const reach = reached?.get(key)?.privateOrigins;
        return reach?.length ? [[id, [...reach]]] : [];
      }),
    ),
    home: homeAddressesOnWire(home) ?? noCompanyInEngine.home,
    ...(mode === "development" ? { development: true as const } : {}),
  };
}
