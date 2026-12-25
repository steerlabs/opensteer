import { randomUUID } from "node:crypto";
import type { KyselyPlugin } from "kysely";
import { expect } from "vitest";
import { PluginStore, type PluginUpstream } from "./plugin-store.js";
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
    // Finished work keeps how it ended, without its result. Work that was open ends here.
    const reason = "Plugin account disconnected. Reconnect it before starting new work.";
    expect(await records.execution("recent")).toMatchObject({
      state: "completed",
      result: null,
      reason,
    });
    for (const id of ["waiting", "answered"])
      expect(await records.execution(id)).toMatchObject({
        state: "interrupted",
        result: null,
        reason,
      });
    expect(await f.store.requests.get(waiting)).toMatchObject({ status: "cancelled" });
    expect(JSON.stringify(await f.store.requests.get(recent))).not.toContain(canary);
    expect(JSON.stringify(await f.store.requests.get(waiting))).not.toContain(canary);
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
    expect(await f.database.selectFrom("deviceRules").selectAll().execute()).toEqual([]);
    expect(
      (await new PluginStore(f.database).inventoryPage(outsider, { limit: 500 })).items,
    ).toEqual([]);
  });

  test("records what the Home installed from the catalog, and leaves a version somebody made alone", async ({
    storeFixture: f,
  }) => {
    const owner = await f.createRunFixture("plugin-upstream");
    const plugins = new PluginStore(f.database);
    let key = 0;
    const publish = async (input: {
      pluginId?: string;
      name?: string;
      upstream?: PluginUpstream;
      moved?: true;
      commit?: false;
    }) => {
      const { upstream, commit } = input;
      const selection = {
        ownerId: owner.userId,
        name: input.name ?? "Mail",
        callerKey: "person",
        publishKey: `publish-${(key += 1)}`,
      };
      const reserved = await plugins.reserve({
        ...selection,
        ...(input.pluginId ? { pluginId: input.pluginId } : {}),
        ...(upstream
          ? {
              source: {
                origin: "catalog" as const,
                id: upstream.id,
                installed: { version: 1, digest: upstream.digest },
              },
            }
          : {}),
      });
      if (reserved.kind === "replay" || commit === false) return "";
      await commitPersonalMutation(f.database, (tx) =>
        plugins.commitVersion(tx, {
          ...selection,
          ...(upstream ? { upstream } : {}),
          ...(input.moved ? { moved: true } : {}),
          pluginId: reserved.pluginId,
          nextVersion: reserved.nextVersion,
          pageSource: "pages",
          pages: { sha256: "b".repeat(64), sizeBytes: 4 },
        }),
      );
      return reserved.pluginId;
    };
    const installed = async () =>
      (await plugins.fromCatalog(owner.userId)).map(({ activeVersion, source }) => ({
        id: source.id,
        activeVersion,
        ...source.installed,
      }));
    const defaults = async () => (await plugins.defaultPluginSettings())?.defaultPlugins;
    const mail = (digest: string) => ({ id: "mail", digest, default: true }) as const;

    const pluginId = await publish({ upstream: mail("one") });
    // Neither a plugin of the person's own nor an install that never finished is the catalog's.
    await publish({ name: "Notes" });
    await publish({ upstream: { id: "draft", digest: "one" }, commit: false });
    expect(await installed()).toEqual([
      { id: "mail", activeVersion: 1, version: 1, digest: "one" },
    ]);
    expect(await defaults()).toEqual({ mail: pluginId });
    // It is installed once, whoever asks twice.
    await expect(publish({ upstream: mail("one") })).rejects.toThrow("Mail is already installed");

    // An update keeps the name the person gave it.
    await plugins.rename(owner.userId, pluginId, "Work mail");
    await publish({ pluginId, upstream: mail("two") });
    expect(await installed()).toEqual([
      { id: "mail", activeVersion: 2, version: 2, digest: "two" },
    ]);
    expect((await plugins.get(owner.userId, pluginId))?.name).toBe("Work mail");

    // The same content on another computer is still what the Home installed.
    await publish({ pluginId, moved: true });
    expect(await installed()).toEqual([
      { id: "mail", activeVersion: 3, version: 3, digest: "two" },
    ]);

    // A version somebody made, and one they went back to, wait for the person.
    await publish({ pluginId, name: "Mine" });
    const edited = { id: "mail", activeVersion: 4, version: 3, digest: "two" };
    expect(await installed()).toEqual([edited]);
    await expect(publish({ pluginId, upstream: mail("three") })).rejects.toThrow("version changed");
    await publish({ pluginId, moved: true });
    expect(await installed()).toEqual([{ ...edited, activeVersion: 5 }]);
    await publish({ pluginId, upstream: { ...mail("three"), asked: true } });
    expect(await installed()).toEqual([
      { id: "mail", activeVersion: 6, version: 6, digest: "three" },
    ]);
    // Never another catalog plugin's document.
    await expect(
      publish({ pluginId, upstream: { id: "chat", digest: "one", asked: true } }),
    ).rejects.toThrow("version changed");

    // Removing a default is remembered; installing it again by hand is too.
    await plugins.markDeleting(owner.userId, pluginId);
    expect(await installed()).toEqual([]);
    expect(await defaults()).toEqual({ mail: null });
    const again = await publish({ upstream: mail("three") });
    expect(await defaults()).toEqual({ mail: again });
  });

  test("puts one copy of a catalog plugin in a Home, and goes on with two from before", async ({
    storeFixture: f,
  }) => {
    const { userId: ownerId } = await f.createRunFixture("plugin-copies");
    const plugins = new PluginStore(f.database);
    const reserve = (key: string, id: string | null, pluginId?: string) =>
      plugins.reserve({
        ownerId,
        name: key,
        callerKey: "person",
        publishKey: key,
        ...(pluginId ? { pluginId } : {}),
        ...(id
          ? {
              source: {
                origin: "catalog" as const,
                id,
                installed: { version: 1, digest: "one" },
              },
            }
          : {}),
      });
    const commit = async (
      key: string,
      reserved: Awaited<ReturnType<typeof reserve>>,
      upstream?: PluginUpstream,
    ) => {
      if (reserved.kind !== "reserved") throw new Error("Expected a new version");
      await commitPersonalMutation(f.database, (tx) =>
        plugins.commitVersion(tx, {
          ownerId,
          name: key,
          callerKey: "person",
          publishKey: key,
          ...(upstream ? { upstream } : {}),
          pluginId: reserved.pluginId,
          nextVersion: reserved.nextVersion,
          pageSource: "pages",
          pages: { sha256: "b".repeat(64), sizeBytes: 4 },
        }),
      );
      return reserved.pluginId;
    };
    const one = { id: "mail", digest: "one" };

    // Two installs that were both being built: the second to finish is refused, and writes nothing.
    const first = await reserve("first", "mail");
    const second = await reserve("second", "mail");
    const mail = await commit("first", first, one);
    await expect(commit("second", second, one)).rejects.toMatchObject({
      code: "conflict",
      message: "second is already installed.",
    });
    // A later one is refused before anything is built. Another plugin is not.
    await expect(reserve("third", "mail")).rejects.toThrow("already installed");
    await commit("chat", await reserve("chat", "chat"), { id: "chat", digest: "one" });
    // The first one's own key still answers with what it made.
    expect(await reserve("first", "mail")).toMatchObject({ kind: "replay" });

    // A Home that has two from before keeps both, and each goes on by itself.
    const twin = await commit("twin", await reserve("twin", null));
    await f.database
      .updateTable("plugins")
      .set({
        source: jsonValue({
          origin: "catalog",
          id: "mail",
          installed: { version: 1, digest: "one" },
        }),
      })
      .where("id", "=", twin)
      .execute();
    for (const pluginId of [mail, twin])
      await commit(`update ${pluginId}`, await reserve(`update ${pluginId}`, "mail", pluginId), {
        id: "mail",
        digest: "two",
      });
    const copies = async () =>
      (await plugins.fromCatalog(ownerId))
        .filter(({ source }) => source.id === "mail")
        .map(({ id, activeVersion }) => [id, activeVersion]);
    expect(await copies()).toEqual(
      expect.arrayContaining([
        [mail, 2],
        [twin, 2],
      ]),
    );
    // There is room for a new one only once both are gone.
    await plugins.markDeleting(ownerId, mail);
    await expect(reserve("fourth", "mail")).rejects.toThrow("already installed");
    await plugins.markDeleting(ownerId, twin);
    expect(await reserve("fifth", "mail")).toMatchObject({ kind: "reserved" });
  });
});
