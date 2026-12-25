import { migrationProvider, type DefaultPluginDocuments } from "@opensteer/database";
import { defaultPlugins } from "@opensteer/plugin-engine-catalog/defaults";

/** The Mac plugin this Host carries for `id`, as the move to one plugin system installs it. */
function document(id: keyof DefaultPluginDocuments): DefaultPluginDocuments[typeof id] {
  for (const { entry, document } of defaultPlugins)
    if (entry.id === id && "server" in document && "permissions" in entry)
      return {
        digest: entry.sha256,
        package: { name: entry.name, description: entry.description },
        server: document.server,
        tools: document.tools,
        permissions: entry.permissions,
      };
  throw new Error(`This Host does not carry the plugin "${id}"`);
}

/** Every migration of a Home, wherever one is brought up to date or adopted. */
export const homeMigrations = migrationProvider({
  defaultPlugins: {
    "apple-messages": document("apple-messages"),
    "apple-calendar": document("apple-calendar"),
    "apple-contacts": document("apple-contacts"),
    "apple-reminders": document("apple-reminders"),
  },
});

/** Their names, oldest first. The last one is the newest database this Opensteer can read. */
export async function homeMigrationNames(): Promise<string[]> {
  return Object.keys(await homeMigrations.getMigrations()).sort();
}
