import { ofNoCompany } from "@opensteer/database/test-support/company";
import { createDatabase, OpensteerStore, TabStore } from "@opensteer/database";
import { personalFixtureOwner } from "@opensteer/database/test-support/personal-run";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";

export async function tabDatabaseFixture() {
  const clone = await cloneTestDatabase("host");
  const { database, legacy } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
    const legacy = ofNoCompany(createDatabase({ connectionString: clone.url }));
    return {
      database,
      legacy,
      close: async () => {
        await database.destroy();
        await legacy.destroy();
      },
    };
  });
  const personal = await personalFixtureOwner(legacy, clone.url);
  return {
    ...personal,
    ownerId: personal.userId,
    database,
    legacy,
    tabs: new TabStore(database),
    store: new OpensteerStore(legacy),
  };
}
