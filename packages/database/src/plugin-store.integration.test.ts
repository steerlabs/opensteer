import { randomUUID } from "node:crypto";
import { sql, type KyselyPlugin } from "kysely";
import { expect } from "vitest";
import { PluginStore } from "./plugin-store.js";
import { PluginSettingsStore } from "./plugin-settings-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { publishTestPlugin, seedRetainedPackage } from "./plugin-publication.test-support.js";
import { describeStore } from "./store.integration.test-support.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { jsonValue } from "./store-primitives.js";

describeStore("personal plugin packages", (test) => {
  test("scrubs expired Workspace results and Request details while preserving pending work", async ({
    storeFixture: f,
  }) => {
    const owner = await f.startRunFixture("workspace-retention");
    const records = new PluginAgentStore(f.database);
    const cutoff = new Date("2026-10-01T00:00:00Z");
    const old = new Date("2026-09-30T00:00:00Z");
    const fresh = new Date("2026-10-02T00:00:00Z");
    const workspace = { id: "calendar-app", namespace: "calendar", path: "tools.calendar" };
    const canary = "workspace-private-content";
    const result = {
      data: { value: canary },
      targets: [{ plugin: workspace.id, version: "workspace-v1" }],
    };
    const legacy = { execution: { toolCalls: [{ name: "tools.calendar.list", value: canary }] } };
    const insert = async (
      id: string,
      createdAt: Date,
      state: "completed" | "waiting" | "answered",
      data: typeof result | typeof legacy,
    ) => {
      const { request } = await f.store.requests.create({
        callId: id,
        kind: "plugin.input",
        mode: "durable",
        originatingThreadId: owner.threadId,
        originatingRunId: owner.runId,
        requestedBy: owner.userId,
        requiredActor: "owner",
        payload: { kind: "plugin.input", executionId: id, interactionId: "interaction" },
        presentation: {
          kind: "external",
          title: "Review plugin input",
          detail: canary,
          subject: { kind: "plugin.input", id },
          plugin: {
            plugin: { id: workspace.id, name: "Calendar", author: "catalog" },
            decision: {
              kind: "input",
              executionId: id,
              tool: "list",
              schema: {},
              arguments: { text: canary },
            },
          },
        },
      });
      if (state !== "waiting")
        await f.store.requests.settlePluginRequest({
          requestId: request.id,
          decision: "fulfilled",
          resolvedBy: owner.userId,
        });
      await f.database
        .updateTable("requests")
        .set({
          createdAt,
          ...(state === "waiting"
            ? {}
            : { response: jsonValue({ kind: "external", value: { text: canary } }) }),
        })
        .where("id", "=", request.id)
        .execute();
      await records.insert({
        id,
        createdAt,
        ownerUserId: owner.userId,
        threadId: owner.threadId,
        runId: owner.runId,
        occurrenceId: null,
        watchActivationId: null,
        caller: "fixture",
        mode: "ask",
        state,
        requestId: request.id,
        interactionId: "interaction",
        handoff: false,
        result: data,
        reason: null,
      });
      return request.id;
    };
    const expired = await insert("expired", old, "completed", result);
    const older = await insert("legacy", old, "completed", legacy);
    const recent = await insert("recent", fresh, "completed", result);
    const waiting = await insert("waiting", old, "waiting", result);
    const answered = await insert("answered", old, "answered", result);
    const unaffected = await insert("unaffected", old, "completed", {
      ...result,
      targets: [{ version: "other-v1", plugin: "other-app" }],
    });
    await f.database
      .updateTable("requests")
      .set({
        presentation: jsonValue({
          kind: "external",
          title: "Another plugin",
          detail: canary,
          subject: { kind: "plugin.input", id: "unaffected" },
        }),
      })
      .where("id", "=", unaffected)
      .execute();
    await f.database
      .updateTable("requests")
      .set({
        createdAt: fresh,
        presentation: jsonValue({
          kind: "external",
          title: "Mixed plugin execution",
          detail: canary,
          subject: { kind: "plugin.input", id: "legacy" },
        }),
      })
      .where("id", "=", older)
      .execute();

    const sweep = () =>
      records.scrubWorkspacePayloads(
        owner.userId,
        { versions: ["workspace-v1"], pluginIds: [workspace.id], namespaces: [workspace] },
        cutoff,
      );
    await sweep();
    await sweep();
    for (const [id, request] of [
      ["expired", expired],
      ["legacy", older],
    ] as const) {
      expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });
      const receipt = await f.store.requests.get(request);
      expect(receipt).toMatchObject({
        status: "fulfilled",
        presentation: { title: "Plugin data expired" },
        response: { kind: "external", value: { decision: "fulfilled" } },
      });
      expect(JSON.stringify(receipt)).not.toContain(canary);
    }
    for (const [id, request] of [
      ["recent", recent],
      ["waiting", waiting],
      ["answered", answered],
      ["unaffected", unaffected],
    ] as const) {
      expect(JSON.stringify((await records.execution(id))?.result)).toContain(canary);
      expect(JSON.stringify(await f.store.requests.get(request))).toContain(canary);
    }
    expect(await f.store.requests.get(waiting)).toMatchObject({ status: "pending" });

    // Account authorization loss invokes this same disconnect scrub, irrespective of age.
    await records.purgeAccountData(owner.userId, [workspace], []);
    expect(await records.execution("recent")).toMatchObject({ state: "interrupted", result: null });
    expect(await f.store.requests.get(waiting)).toMatchObject({ status: "cancelled" });
    expect(JSON.stringify(await f.store.requests.get(recent))).not.toContain(canary);
    expect(JSON.stringify(await f.store.requests.get(waiting))).not.toContain(canary);
  });

  test("keeps the owner's skill package switch across active version changes", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-update");
    const plugins = new PluginStore(f.database);
    const settings = new PluginSettingsStore(f.database);
    const pluginId = randomUUID();
    await seedRetainedPackage(f.database, {
      id: pluginId,
      ownerId: owner.userId,
      name: "mine",
      digest: "old",
    });
    await settings.setEnabled(owner.userId, {
      type: "settings.plugin.enabled.set",
      target: { kind: "plugin", pluginId },
      enabled: false,
      expectedRevision: 0,
      idempotencyKey: "off",
    });
    await publishTestPlugin(f.database, {
      ownerId: owner.userId,
      pluginId,
      name: "mine",
      publishKey: "add-page",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 5 },
    });
    expect(await plugins.versions(owner.userId, pluginId)).toHaveLength(2);
    await commitPersonalMutation(f.database, (tx) =>
      plugins.activateVersion(tx, {
        ownerId: owner.userId,
        pluginId,
        version: 1,
        expectedVersion: 2,
      }),
    );
    expect(await plugins.packages(owner.userId)).toEqual([]);
    expect(await settings.row(owner.userId, { kind: "plugin", pluginId })).toMatchObject({
      placement: { enabled: false, revision: 1 },
    });
  });

  test("reserves only one plugin for concurrent first publications using the same key", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-one-key");
    const plugins = new PluginStore(f.database);
    const publish = () =>
      publishTestPlugin(f.database, {
        ownerId: owner.userId,
        name: "office-light",
        publishKey: "office-light",
        pageSource: "pages",
        pages: { sha256: "a".repeat(64), sizeBytes: 6 },
      });
    const first = await Promise.all([publish(), publish(), publish()]);
    expect(first).toEqual([first[0], first[0], first[0]]);
    expect((await plugins.inventoryPage(owner.userId, { limit: 500 })).items).toHaveLength(1);
    expect(await publish()).toEqual(first[0]);
  });

  test("reads growing package inventories with one statement and restricts them to the owner", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-query-count");
    const outsider = await f.store.createUser("Other person");
    let queries = 0;
    const counter: KyselyPlugin = {
      transformQuery({ node }) {
        queries++;
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    };
    const plugins = new PluginStore(f.database.withPlugin(counter));
    const insert = (name: string) =>
      seedRetainedPackage(f.database, {
        id: randomUUID(),
        name,
        digest: name,
        ownerId: owner.userId,
      });
    await insert("first");
    expect(await plugins.packages(owner.userId)).toHaveLength(1);
    expect(queries).toBe(1);
    for (let i = 0; i < 12; i++) await insert(`package-${i}`);
    queries = 0;
    expect(await plugins.packages(owner.userId)).toHaveLength(13);
    expect(queries).toBe(1);
    expect(await plugins.packages(outsider)).toEqual([]);
  });

  test("requires the personal owner to reserve a plugin without adding integration grants", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-owner");
    const outsider = await f.store.createUser("Other person");
    const publish = (ownerId = owner.userId) =>
      publishTestPlugin(f.database, {
        ownerId,
        name: "private",
        publishKey: "private",
        pageSource: "pages",
        pages: { sha256: "a".repeat(64), sizeBytes: 6 },
      });
    await expect(publish(outsider)).rejects.toMatchObject({ code: "forbidden" });
    await publish();
    expect(await f.database.selectFrom("integrationGrants").selectAll().execute()).toEqual([]);
    expect(
      (await new PluginStore(f.database).inventoryPage(outsider, { limit: 500 })).items,
    ).toEqual([]);
  });

  test("returns only active, non-deleting catalog IDs installed by the owner", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-catalog-ids");
    const outsider = await f.store.createUser("Other person");
    const plugins = new PluginStore(f.database);
    const installCatalog = async (catalogId: string, name: string, commit = true) => {
      const reserved = await plugins.reserve({
        ownerId: owner.userId,
        name,
        callerKey: "person",
        publishKey: `install-${catalogId}`,
        command: "plugins.install",
        source: { origin: "catalog", catalogId },
      });
      if (reserved.kind === "replay") return reserved.receipt.pluginId;
      if (commit) {
        await commitPersonalMutation(f.database, (tx) =>
          plugins.commitVersion(tx, {
            ownerId: owner.userId,
            pluginId: reserved.pluginId,
            nextVersion: reserved.nextVersion,
            callerKey: "person",
            publishKey: `install-${catalogId}`,
            command: "plugins.install",
            name,
            pageSource: "pages",
            pages: { sha256: "b".repeat(64), sizeBytes: 4 },
          }),
        );
      }
      return reserved.pluginId;
    };

    const legacyId = await installCatalog("google-calendar", "Google Calendar", true);
    const deletingId = await installCatalog("linear", "Linear", true);
    await installCatalog("draft-only", "Draft Only", false);
    await f.database
      .updateTable("plugins")
      .set({ deleting: true })
      .where("id", "=", deletingId)
      .execute();

    expect([...(await plugins.installedCatalogIds(owner.userId, []))]).toEqual([]);
    // Same display name ("Google Calendar") does not match a different catalog ID.
    expect([
      ...(await plugins.installedCatalogIds(owner.userId, [
        "google-calendar",
        "google-calendar-mcp",
        "linear",
        "draft-only",
      ])),
    ]).toEqual(["google-calendar"]);
    expect([...(await plugins.installedCatalogIds(outsider, ["google-calendar"]))]).toEqual([]);
    expect(legacyId).toBeTruthy();

    // Migrated catalog plugins without `source.catalogId` recover exact ID from `copied_from.reference`.
    const migratedLinear = await installCatalog("linear-temp", "Linear", true);
    const migratedCal = await installCatalog("cal-temp", "Google Calendar", true);
    await f.database
      .updateTable("plugins")
      .set({ source: { origin: "catalog" } })
      .where("id", "in", [migratedLinear, migratedCal])
      .execute();
    await sql`create schema if not exists plugin_engine`.execute(f.database);
    await sql`
      create table if not exists plugin_engine.plugin_engine_apps (
        id varchar(255) primary key,
        copied_from jsonb
      )
    `.execute(f.database);
    await sql`
      insert into plugin_engine.plugin_engine_apps (id, copied_from)
      values
        (${migratedLinear}, ${jsonValue({
          reference: `https://catalog.opensteer.com/apps/slack/${"a".repeat(64)}.json`,
          name: "@opensteer-plugins/slack",
          commit: null,
        })}),
        (${migratedCal}, ${jsonValue({
          reference: "https://catalog.opensteer.com/apps/google-calendar.json",
          name: "@opensteer-plugins/google-calendar",
          commit: null,
        })})
      on conflict (id) do update set copied_from = excluded.copied_from
    `.execute(f.database);

    expect(
      [
        ...(await plugins.installedCatalogIds(owner.userId, [
          "slack",
          "google-calendar-mcp",
          "google-calendar",
        ])),
      ].sort(),
    ).toEqual(["google-calendar", "slack"]);
  });
});
