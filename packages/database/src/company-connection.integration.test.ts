import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { databaseLockRank } from "./lock-order.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";

const person = jsonValue({ id: "u-ann", name: "Ann", email: "ann@acme.com" });
const joined = {
  singletonKey: "primary",
  source: "server",
  server: "https://opensteer.acme.com",
  name: "Acme",
  person,
  instance: "hst_1",
  keySealed: Buffer.from("sealed"),
} as const;

describeStore("What a Home keeps of its company", (it) => {
  it("holds one row, which makes sense by itself", async ({ storeFixture }) => {
    const { database } = storeFixture;
    const insert = (row: object) =>
      database
        .insertInto("companyConnection")
        .values(row as never)
        .execute();
    expect(await database.selectFrom("companyConnection").selectAll().execute()).toEqual([]);
    for (const wrong of [
      { ...joined, singletonKey: "second" },
      // A server's company has an address, a folder's has none and no key.
      { ...joined, server: null },
      { singletonKey: "primary", source: "folder", server: joined.server },
      { singletonKey: "primary", source: "folder", nextKeySealed: Buffer.from("sealed") },
      // A key belongs to the Host instance it was made for.
      { ...joined, instance: null },
      { ...joined, secretsSealed: Buffer.from("sealed") },
      { ...joined, lastAnswer: "maybe" },
    ])
      await expect(insert(wrong)).rejects.toThrow(/company_connection/u);

    // A locked computer waits for a person to join.
    await insert({
      singletonKey: "primary",
      source: "server",
      server: joined.server,
      heldBecause: "Join Acme first.",
    });
    await expect(insert(joined)).rejects.toThrow(/company_connection_pkey/u);
    // Rules are kept as they were sent, whatever text a company file holds.
    const rules = JSON.stringify({ revision: "r1", files: { "AGENTS.md": "a\u0000b" } });
    await database
      .updateTable("companyConnection")
      .set({ ...joined, rules })
      .execute();
    expect(
      await database.selectFrom("companyConnection").selectAll().executeTakeFirstOrThrow(),
    ).toMatchObject({
      server: joined.server,
      person: { email: "ann@acme.com" },
      locked: false,
      rules,
      freshUntil: null,
      lastAnswer: null,
    });
  });

  it("is locked after the main computer and before the accounts and plugins it decides on", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("company-locks");
    await database
      .insertInto("companyConnection")
      .values(joined as never)
      .execute();
    const company = (tx: Kysely<DatabaseSchema>) =>
      sql`select 1 from company_connection where singleton_key = 'primary' for share`.execute(tx);
    const account = (tx: Kysely<DatabaseSchema>) =>
      sql`select 1 from harness_instances order by id limit 1 for no key update`.execute(tx);
    await database.transaction().execute(async (tx) => {
      await sql`select 1 from main_computer for share`.execute(tx);
      await company(tx);
      await account(tx);
    });
    // In that order a claim, and a company's new rules, never wait for each other in a circle. The
    // checker this suite runs under refuses the other way round.
    const ranks = [
      "client_sync_state",
      "main_computer",
      "company_connection",
      "agent_connections",
      "runs",
      "harness_instances",
      "plugins",
    ].map(databaseLockRank);
    expect(ranks).not.toContain(-1);
    expect(ranks).toEqual(ranks.toSorted((left, right) => left - right));
  });

  it("gives an account at most one live row for each of the company's keys", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("company-account");
    const row = await database
      .selectFrom("harnessInstances")
      .selectAll()
      .limit(1)
      .executeTakeFirstOrThrow();
    // The person's own account says nothing of a company.
    expect(row).toMatchObject({ providedBy: null, providedDigest: null });
    const add = (id: string, more: object) =>
      database
        .insertInto("harnessInstances")
        .values({
          ...row,
          config: jsonValue(row.config),
          extraModels: jsonValue(row.extraModels),
          id: id as never,
          isDefault: false,
          name: id,
          ...more,
        })
        .execute();
    await add("hin_company_1", { providedBy: "ai", providedDigest: "d1" });
    await expect(add("hin_company_2", { providedBy: "ai" })).rejects.toThrow(
      /harness_instances_live_provided_by/u,
    );
    await add("hin_company_3", { providedBy: "other" });
    await add("hin_company_4", { providedBy: "ai", enabled: false, removedAt: new Date() });
    await expect(add("hin_company_5", { providedDigest: "d1" })).rejects.toThrow(/check/u);
  });
});
