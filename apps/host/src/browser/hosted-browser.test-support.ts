import { ofNoCompany } from "@opensteer/database/test-support/company";
import { createId, DeviceIdSchema, tabLayoutIds } from "@opensteer/core";
import { createDatabase, OpensteerStore } from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { personalFixtureOwner } from "@opensteer/database/test-support/personal-run";
import { sql } from "kysely";
import { HostedCatalog } from "./hosted-catalog.js";
export function page(id: string) {
  return { id, title: id, url: "https://example.test/" + id, openerId: null, documentId: "doc" };
}
export async function hostedFixture() {
  const clone = await cloneTestDatabase("host");
  const { db } = await ownTestDatabaseProducer(clone.url, async () => {
    const db = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 4 }));
    return { db, close: () => db.destroy() };
  });
  const { userId, runnerId, environmentId } = await personalFixtureOwner(db, clone.url);
  await db
    .updateTable("runners")
    .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
    .where("id", "=", runnerId)
    .execute();
  const store = new OpensteerStore(db);
  const catalog = (await HostedCatalog.create(
    store,
    "incarnation",
    userId,
    runnerId,
    [environmentId],
    () => {},
  ))!;
  const { tabs } = catalog;
  return {
    /** For a connection of one's own, as another process has. */
    url: clone.url,
    catalog,
    empty: { browserId: catalog.browserId, tabs: [], closed: [], visits: [] },
    id: (guest: string) => catalog.id(guest),
    rows: async () => (await tabs.snapshot(userId)).rows,
    order: async () => tabLayoutIds((await tabs.snapshot(userId)).layout),
    visits: async () =>
      (
        await db
          .selectFrom("browserHistoryEntries")
          .select("visitCount")
          .where("profileId", "=", catalog.profileId)
          .executeTakeFirst()
      )?.visitCount,
    local: async () => {
      const id = createId("tab");
      const localRunner = createId("runner");
      const tab = { tabId: id, profileId: null, title: "Mac", url: "https://local.example/" };
      await tabs.syncLocal(
        {
          ownerId: userId,
          computerId: DeviceIdSchema.parse(localRunner),
          tabs: [{ ...tab, profileName: null }],
        },
        { key: "paired-Mac", type: "tab.syncLocal", asked: { runnerId: localRunner, tabs: [tab] } },
      );
      return id;
    },
    close: clone.drop,
  };
}
