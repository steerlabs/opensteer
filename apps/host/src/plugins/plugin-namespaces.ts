/**
 * The address agents reach a plugin's tools under (`tools.<namespace>`), with one rule for both
 * plugin formats. The engine allocates it when it makes an app: an old-format plugin's, and a
 * new-format plugin's that declares accounts (the engine holds those accounts as an app of its
 * own). The Home allocates it for a new-format plugin without accounts. Each avoids what the other
 * holds, and the registry keeps one plugin per namespace, so neither order of installing can make
 * two plugins answer to one address.
 */
import type { UserId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { appSlug } from "@opensteer/plugin-engine-sdk/core";
import { sql, type Kysely } from "kysely";
import { pluginOwnerId } from "./engine-protocol.js";
import { pluginNamespace } from "./provider-names.js";

/**
 * The name a new app is made under. The engine keeps one app per name and per address
 * (`tools.<address>`, derived from the name), so a name whose address one of the owner's apps
 * already has takes the next free one (`notes-2`, `notes-3`, …). A publish that names no plugin
 * therefore always makes a new plugin, and nobody learns from a refusal that another exists. The
 * name keeps its own words when its numbered address still holds the number.
 *
 * `taken` holds the engine's app addresses; `reserved` the namespaces the owner's other plugins
 * hold in the Home registry, which include plugins the engine has no app for.
 */
export function freeAppName(
  name: string,
  taken: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): string {
  const free = (address: string) => !taken.has(address) && !reserved.has(pluginNamespace(address));
  const base = appSlug(name);
  if (free(base)) return name;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const address = `${base.slice(0, 63 - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (!free(address)) continue;
    const numbered = `${name} ${n}`;
    return appSlug(numbered) === address ? numbered : address;
  }
}

/**
 * The namespace the Home gives a plugin the engine has no app for, as the engine would have given
 * it: free of every engine app's address and every other plugin's namespace. Read in the
 * transaction that commits it; the registry's uniqueness refuses one that lost a race.
 */
export async function freeHostNamespace(
  tx: Kysely<DatabaseSchema>,
  owner: UserId,
  pluginId: string,
  name: string,
) {
  // Temporary bridge until both formats share a namespace registry.
  const {
    rows: [schema],
  } = await sql<{ installed: boolean }>`
    select to_regclass('plugin_engine.plugin_engine_apps') is not null as installed
  `.execute(tx);
  const taken = schema?.installed
    ? (
        await sql<{ slug: string }>`
          select slug from plugin_engine.plugin_engine_apps
          where owner = ${pluginOwnerId} and id <> ${pluginId}
        `.execute(tx)
      ).rows.map(({ slug }) => slug)
    : [];
  const reserved = await tx
    .selectFrom("plugins")
    .select("namespace")
    .where("ownerId", "=", owner)
    .where("id", "<>", pluginId)
    .where("namespace", "is not", null)
    .execute();
  const chosen = freeAppName(
    name,
    new Set(taken),
    new Set(reserved.flatMap(({ namespace }) => (namespace ? [namespace] : []))),
  );
  return { namespace: pluginNamespace(appSlug(chosen)), accountName: chosen };
}
