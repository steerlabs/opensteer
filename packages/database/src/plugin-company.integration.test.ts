import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { accessSubject } from "./access-target.js";
import { companyOf } from "./company.js";
import { putCompanyInForce } from "./company.test-support.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { savePluginRule } from "./plugin-agent-store.test-support.js";
import { companyPluginStanding, refusedPlugins } from "./plugin-company.js";
import { publishTestPlugin, seedRetainedPackage } from "./plugin-publication.test-support.js";
import { admitPluginSchedule, configurePluginSchedule } from "./plugin-schedule-store.js";
import { PluginStore, type PluginReserveInput, type PluginUpstream } from "./plugin-store.js";
import { pluginOn } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";

const sandbox = (deploymentId: string) => ({
  deploymentId,
  buildId: "build",
  sourceCommit: "commit",
  sourceRef: "ref",
  hasPage: true,
});
const strict = { name: "Acme", limits: { companyOnly: ["plugins"] } };
const upstream = (id: string, digest: string, more: Partial<PluginUpstream> = {}) => ({
  id,
  digest,
  ...more,
});
const fromCatalog = (id: string, digest = "one") => ({
  source: { origin: "catalog" as const, id, installed: { version: 1, digest } },
  upstream: upstream(id, digest),
});

/** Publishes as the person does, or as the company's own change. */
function publish(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  name: string,
  more: Partial<PluginReserveInput> & { upstream?: PluginUpstream; deployment?: string } = {},
) {
  const { deployment = `deployment-${randomUUID()}`, ...rest } = more;
  return publishTestPlugin(database, {
    ownerId,
    name,
    namespace: name.toLowerCase().replaceAll(" ", "-"),
    publishKey: randomUUID(),
    sandbox: sandbox(deployment),
    pageSource: "sandbox",
    ...rest,
  } as never);
}

describeStore("a company's plugins", (test) => {
  test("every reader of a saved rule refuses the person's own under the limit, and gives it back unchanged", async ({
    storeFixture: f,
  }) => {
    const { database } = f;
    const { userId: owner } = await f.createRunFixture("company-limit");
    const plugins = new PluginStore(database);
    const agents = new PluginAgentStore(database);
    const { pluginId: notes } = await publish(database, owner, "Notes", { deployment: "notes-1" });
    const { pluginId: asks } = await publish(database, owner, "Asks");
    const { pluginId: crm } = await publish(database, owner, "CRM", {
      company: true,
      source: { origin: "company", id: "crm", installed: { version: 1, digest: "one" } },
      upstream: upstream("crm", "one", { origin: "company", company: { key: "crm" } }),
    });
    await savePluginRule(database, owner, notes, "allow", "account-one");
    await savePluginRule(database, owner, asks, "ask");
    await configurePluginSchedule(database, owner, { kind: "person" }, notes, "daily", true);
    const firing = () =>
      admitPluginSchedule(database, owner, {
        id: randomUUID(),
        pluginId: notes,
        schedule: "daily",
        deploymentId: "notes-1",
        tool: "sync",
        input: null,
      });
    const read = async () => {
      const { items } = await plugins.inventoryPage(owner, { limit: 10 });
      const settings = await agents.settings(owner);
      const target = { kind: "plugin", pluginId: notes, source: { kind: "plugin" } } as const;
      const subject = await accessSubject(database, owner, target);
      return {
        inventory: items.map(({ name, access, decision }) => [name, access, decision ?? null]),
        record: (await plugins.get(owner, notes))?.access,
        sandbox: (await plugins.activeSandbox(owner, notes))?.deploymentId ?? null,
        rules: Object.fromEntries(
          settings.map((row) => [row.pluginId, [row.access, row.decision]]),
        ),
        on: await pluginOn(database, owner, notes),
        rule: subject?.rule.decision,
        reason: subject?.refused,
      };
    };
    const before = await read();
    expect(before).toMatchObject({
      inventory: [
        ["Asks", "off", "ask"],
        ["CRM", "all", "allow"],
        ["Notes", "all", "allow"],
      ],
      record: "all",
      sandbox: "notes-1",
      on: true,
      rule: "allow",
      reason: null,
    });
    const saved = () =>
      database.selectFrom("pluginAgentSettings").selectAll().orderBy("pluginId").execute();
    const kept = await saved();
    expect(await firing()).toBe("run");

    const crmGiven = { plugins: { crm: { mcp: "https://mcp.acme.com" } } };
    putCompanyInForce(database, { ...strict, ...crmGiven });
    expect(await read()).toEqual({
      inventory: [
        ["Asks", "off", "refuse"],
        ["CRM", "all", "allow"],
        ["Notes", "off", "refuse"],
      ],
      record: "off",
      sandbox: null,
      rules: { [notes]: ["off", "refuse"], [asks]: ["off", "refuse"], [crm]: ["all", "allow"] },
      on: false,
      rule: "refuse",
      reason: "Not allowed by Acme.",
    });
    expect(await firing()).toBe("decline");
    await expect(
      configurePluginSchedule(database, owner, { kind: "person" }, notes, "hourly", true),
    ).rejects.toMatchObject({ code: "not_found" });
    // One with no saved row at all is refused too.
    await database.deleteFrom("pluginAgentSettings").where("pluginId", "=", asks).execute();
    expect((await read()).rules[asks]).toEqual(["off", "refuse"]);
    await database
      .insertInto("pluginAgentSettings")
      .values(
        kept
          .filter((row) => row.pluginId === asks)
          .map((row) => ({
            ...row,
            tools: JSON.stringify(row.tools) as never,
            accountRules: JSON.stringify(row.accountRules) as never,
            versionAuthors: JSON.stringify(row.versionAuthors) as never,
          })),
      )
      .execute();

    putCompanyInForce(database, crmGiven);
    expect(await read()).toEqual(before);
    expect(await saved()).toEqual(kept);
    expect(await firing()).toBe("run");
    // What the company stops giving is refused before anything has removed it.
    putCompanyInForce(database, { name: "Acme" });
    expect((await agents.settings(owner)).find((row) => row.pluginId === crm)?.access).toBe("off");
    expect(
      (await plugins.inventoryPage(owner, { limit: 1, pluginIds: [crm] })).items[0],
    ).toMatchObject({
      access: "off",
      company: { refused: "Acme no longer provides this plugin." },
    });
    companyOf(database).set(null);
  });

  test("sends no computer the files of a package that may not run", async ({ storeFixture: f }) => {
    const { database } = f;
    const { userId: ownerId } = await f.createRunFixture("company-packages");
    const id = `app_${randomUUID()}`;
    const digest = "a".repeat(64);
    await seedRetainedPackage(database, { ownerId, id, name: "Skills", digest });
    const packages = () => new PluginStore(database).packages(ownerId);
    expect(await packages()).toEqual([{ id, name: "Skills", digest }]);
    putCompanyInForce(database, strict);
    expect(await packages()).toEqual([]);
    putCompanyInForce(database, { name: "Acme" });
    expect(await packages()).toEqual([{ id, name: "Skills", digest }]);
    companyOf(database).set(null);
  });

  test("lets nobody but the company write what it gave, and nothing of the person's be made under the limit", async ({
    storeFixture: f,
  }) => {
    const { database } = f;
    const { userId: owner } = await f.createRunFixture("company-writes");
    const plugins = new PluginStore(database);
    const given = { origin: "company" as const, company: { key: "crm" } };
    const release = { company: true as const, upstream: upstream("crm", "one", given) };
    const source = {
      origin: "company" as const,
      id: "crm",
      installed: { version: 1, digest: "one" },
    };
    const { pluginId } = await publish(database, owner, "CRM", { ...release, source });
    const rules = { plugins: { crm: { required: true, mcp: "https://mcp.acme.com" } } };
    putCompanyInForce(database, { name: "Acme", ...rules });
    const managed = { reason: "company-managed", message: expect.stringContaining("Acme manages") };
    await expect(publish(database, owner, "CRM", { pluginId })).rejects.toMatchObject(managed);
    await expect(plugins.rename(owner, pluginId, "Mine")).rejects.toMatchObject(managed);
    // The company's next version is its own to make.
    await publish(database, owner, "CRM", {
      pluginId,
      company: true,
      upstream: upstream("crm", "two", given),
    });
    expect((await plugins.get(owner, pluginId))?.source).toEqual({
      ...source,
      installed: { version: 2, digest: "two" },
    });
    await expect(
      database
        .transaction()
        .execute((tx) =>
          plugins.activateVersion(tx, { ownerId: owner, pluginId, version: 1, expectedVersion: 2 }),
        ),
    ).rejects.toMatchObject(managed);
    // It is required: it can be made to ask, never turned off.
    await expect(savePluginRule(database, owner, pluginId, "refuse")).rejects.toMatchObject({
      message: "Acme requires this plugin, so it can't be turned off.",
    });
    expect(await savePluginRule(database, owner, pluginId, "ask")).toMatchObject({
      result: { outcome: "saved", decision: "ask" },
    });

    const { pluginId: mine } = await publish(database, owner, "Mine");
    putCompanyInForce(database, { ...strict, ...rules });
    const refused = { reason: "company-not-allowed", message: "Not allowed by Acme." };
    await expect(publish(database, owner, "Another")).rejects.toMatchObject(refused);
    await expect(publish(database, owner, "Mine", { pluginId: mine })).rejects.toMatchObject(
      refused,
    );
    // A choice about one that waits is still saved, and says what counts now.
    expect(await savePluginRule(database, owner, mine, "ask")).toMatchObject({
      result: { outcome: "saved", decision: "refuse" },
    });
    await publish(database, owner, "CRM", {
      pluginId,
      company: true,
      upstream: upstream("crm", "three", given),
    });
    companyOf(database).set(null);
  });

  test("takes over what the person has from the catalog as it is, and gives it back", async ({
    storeFixture: f,
  }) => {
    const { database } = f;
    const { userId: owner } = await f.createRunFixture("company-take-over");
    const plugins = new PluginStore(database);
    const { pluginId } = await publish(database, owner, "Calendar", fromCatalog("google-calendar"));
    const { pluginId: edited } = await publish(database, owner, "Mail", fromCatalog("mail"));
    await publish(database, owner, "Mail", { pluginId: edited });
    const source = async (id: string) => (await plugins.get(owner, id))?.source;
    const own = {
      origin: "catalog",
      id: "google-calendar",
      installed: { version: 1, digest: "one" },
    };
    expect(await plugins.followCompany(owner)).toEqual([]);

    const calendar = { calendar: { catalog: "google-calendar", required: true } };
    const mail = { mail: { catalog: "mail" } };
    putCompanyInForce(database, { ...strict, plugins: { ...calendar, ...mail } });
    expect(await plugins.followCompany(owner)).toEqual([pluginId]);
    expect(await plugins.followCompany(owner)).toEqual([]);
    expect(await source(pluginId)).toEqual({ ...own, company: { key: "calendar", own: true } });
    // It was theirs a moment ago, and goes on under the limit without a new version.
    expect(await plugins.get(owner, pluginId)).toMatchObject({ access: "all", activeVersion: 1 });
    // One they changed is not the company's code: it waits for the version that is.
    expect([...(await refusedPlugins(database, owner))]).toEqual([
      [edited, "Not allowed by Acme."],
    ]);
    await publish(database, owner, "Mail", {
      pluginId: edited,
      company: true,
      upstream: upstream("mail", "one", { asked: true, company: { key: "mail" } }),
    });
    expect(await source(edited)).toEqual({
      origin: "catalog",
      id: "mail",
      installed: { version: 3, digest: "one" },
      company: { key: "mail", own: true },
    });
    expect((await plugins.ofCompany(owner)).map(({ id, key }) => [id, key]).sort()).toEqual(
      [
        [pluginId, "calendar"],
        [edited, "mail"],
      ].sort(),
    );

    // One whose entry only a later version can read stays the company's as it is.
    const later = { calendar: { ...calendar.calendar, privateOrigins: {}, network: "crm" } };
    putCompanyInForce(database, { ...strict, plugins: { ...later, ...mail } });
    expect(await plugins.followCompany(owner)).toEqual([]);
    expect(companyPluginStanding(database, await source(pluginId))).toEqual({
      managed: true,
      required: true,
      refused: null,
    });

    // One that holds the company's secrets is refused, and stays the company's, until it does not.
    await plugins.setProvided(owner, pluginId, "digest");
    putCompanyInForce(database, { name: "Acme", plugins: mail });
    expect((await plugins.get(owner, pluginId))?.access).toBe("off");
    expect(await plugins.followCompany(owner)).toEqual([]);
    await plugins.setProvided(owner, pluginId, null);
    expect(await plugins.followCompany(owner)).toEqual([pluginId]);
    expect(await source(pluginId)).toEqual(own);
    expect((await plugins.get(owner, pluginId))?.access).toBe("all");
    // While the company is suspended nothing changes hands, and what it gave waits: all but what
    // the last good rules had given back, once none of its secrets are in it.
    for (const settings of [null, { name: "Acme" }, { name: "Acme", plugins: mail }]) {
      putCompanyInForce(database, settings, { suspended: true });
      expect(await plugins.followCompany(owner)).toEqual([]);
      for (const provided of ["digest", null]) {
        await plugins.setProvided(owner, edited, provided);
        const theirs = settings !== null && !("plugins" in settings) && provided === null;
        expect((await refusedPlugins(database, owner)).has(edited)).toBe(!theirs);
        expect((await plugins.activeSandbox(owner, edited)) !== null).toBe(theirs);
      }
    }
    expect((await plugins.get(owner, edited))?.access).toBe("off");
    putCompanyInForce(database, { name: "Acme", plugins: mail }, { closed: "Join Acme first." });
    expect([...(await refusedPlugins(database, owner)).values()]).toEqual([
      "Join Acme first.",
      "Join Acme first.",
    ]);
    // Its name in the rules may change without anybody losing anything.
    putCompanyInForce(database, { name: "Acme", plugins: { post: { catalog: "mail" } } });
    expect(await plugins.followCompany(owner)).toEqual([edited]);
    expect(await source(edited)).toMatchObject({ company: { key: "post", own: true } });
    companyOf(database).set(null);
    expect(await sql`select 1`.execute(database)).toBeTruthy();
  });
});
