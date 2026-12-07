import { randomUUID } from "node:crypto";
import type { KyselyPlugin } from "kysely";
import { expect } from "vitest";
import { PluginPackageStore } from "./plugin-store.js";
import { PluginSettingsStore } from "./plugin-settings-store.js";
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

  test("updates package versions without changing the owner's Off setting", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-update");
    const plugins = new PluginPackageStore(f.database),
      settings = new PluginSettingsStore(f.database);
    const pluginId = randomUUID();
    await plugins.install({
      id: pluginId,
      name: "mine",
      actorUserId: owner.userId,
      source: {},
      digest: "old",
      packageFormat: "test",
      manifest: { name: "mine" },
    });
    await settings.setEnabled(owner.userId, {
      type: "settings.plugin.enabled.set",
      target: { kind: "plugin", pluginId },
      enabled: false,
      expectedRevision: 0,
      idempotencyKey: "off",
    });
    await plugins.update({
      pluginId,
      digest: "new",
      packageFormat: "test",
      manifest: { name: "mine" },
    });
    expect((await plugins.list())[0]!.versions).toHaveLength(2);
    expect(await plugins.current(owner.userId)).toEqual([]);
    await expect(
      plugins.update({
        pluginId,
        digest: "renamed",
        packageFormat: "test",
        manifest: { name: "changed" },
      }),
    ).rejects.toThrow("keep its name");
    expect((await plugins.list())[0]!.versions).toHaveLength(2);
  });

  test("keeps one plugin per person and name, however many first registrations race", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-one-name");
    const plugins = new PluginPackageStore(f.database);
    const install = () =>
      plugins.install({
        id: randomUUID(),
        name: "office-light",
        actorUserId: owner.userId,
        source: {},
        digest: "first",
        packageFormat: "test",
        manifest: { name: "office-light" },
      });
    const settled = await Promise.allSettled([install(), install(), install()]);
    expect(settled.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    for (const result of settled.filter(({ status }) => status === "rejected"))
      expect((result as PromiseRejectedResult).reason).toMatchObject({
        code: "conflict",
        message: "office-light was registered by another call at the same time.",
      });
    expect((await plugins.list()).filter(({ name }) => name === "office-light")).toHaveLength(1);
    await expect(install()).rejects.toMatchObject({ code: "conflict" });
  });

  test("reads growing inventories with a fixed number of queries", async ({ storeFixture: f }) => {
    const owner = await f.createRunFixture("plugin-query-count");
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
    const plugins = new PluginPackageStore(f.database.withPlugin(counter));
    const install = (name: string) =>
      plugins.install({
        id: randomUUID(),
        name,
        actorUserId: owner.userId,
        source: {},
        digest: name,
        packageFormat: "test",
        manifest: { name },
      });
    await install("first");
    queries = 0;
    expect(await plugins.list()).toHaveLength(1);
    const baseline = queries;
    for (let i = 0; i < 12; i++) await install(`package-${i}`);
    queries = 0;
    expect(await plugins.list()).toHaveLength(13);
    expect(queries).toBe(baseline);
  });

  test("reserves Opensteer's name and requires the personal owner", async ({ storeFixture: f }) => {
    const owner = await f.createRunFixture("plugin-owner");
    const plugins = new PluginPackageStore(f.database);
    const outsider = await f.store.createUser("Other person");
    const install = (name: string, actorUserId = owner.userId) =>
      plugins.install({
        id: randomUUID(),
        name,
        actorUserId,
        source: {},
        digest: name,
        packageFormat: "test",
        manifest: { name },
      });
    await expect(install("opensteer")).rejects.toThrow("reserved");
    await expect(install("private", outsider)).rejects.toMatchObject({ code: "forbidden" });
    await install("example");
    expect(await f.database.selectFrom("integrationGrants").selectAll().execute()).toEqual([]);
    await expect(plugins.listForUser(outsider)).rejects.toMatchObject({ code: "forbidden" });
  });
});
