import { randomUUID } from "node:crypto";
import type { AccessChange } from "@opensteer/protocol";
import { setAccessRule } from "./access-rule-store.js";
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

/** Save a person's choice through the same access.set transaction as Settings. */
export function savePluginRule(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  pluginId: string,
  rule: "allow" | "ask" | "refuse",
  accountId?: string,
  tools?: import("@opensteer/core").ToolScope,
  expectedRevision?: string,
) {
  const idempotencyKey = randomUUID();
  const change: AccessChange = {
    kind: "plugin",
    pluginId,
    rule,
    source: accountId ? { kind: "account", accountId } : { kind: "plugin" },
    ...(tools ? { tools } : {}),
  };
  return setAccessRule(
    database,
    {
      type: "access.set",
      idempotencyKey,
      change,
      ...(expectedRevision ? { expectedRevision } : {}),
    },
    {
      ownerUserId: owner,
      identity: {
        type: "access.set",
        idempotencyKey,
        requestedBy: owner,
        authoritySource: { kind: "person" },
        request: { change },
      },
    },
  );
}
