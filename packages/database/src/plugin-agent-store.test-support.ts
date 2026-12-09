import type { Kysely } from "kysely";
import type { UserId } from "@opensteer/core";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginStore, setPluginAuthor } from "./plugin-store.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * Records a published version's author as a publish does: by the store's own write, under the
 * plugin's version number. For a test that needs an author its install did not write. `version` is
 * that number, or the engine deployment that names it.
 */
export async function recordPluginAuthor(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  plugin: string,
  version: string | number,
  author: "catalog" | "agent",
) {
  await commitPersonalMutation(database, async (tx) => {
    const number =
      typeof version === "number"
        ? version
        : await new PluginStore(tx).versionForDeployment(tx, plugin, version);
    if (number === null) throw new Error(`No published version of ${plugin} is ${version}`);
    await setPluginAuthor(tx, owner, plugin, number, author);
  });
}
