import { readTranscriptPage } from "./personal-sync-store.js";
import { BrowserSurfaceIdSchema, DeviceIdSchema } from "@opensteer/core";
import { createId, TabIdSchema } from "@opensteer/core";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { PluginStore } from "./plugin-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { admitExecution } from "./resource-access.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { OpensteerStore } from "./store.js";
import { TabStore } from "./tab-store.js";
import { createDatabase } from "./connection.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase } from "./test-database.test-support.js";

it("keeps person-owned apps and their fixed port through versions, HTML conversion and real task/Run deletion", async () => {
  const clone = await cloneTestDatabase("host");
  const seed = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
  installPersonalMutationHooks(database, {
    wake() {},
    suspend: () => ({ committed() {}, rolledBack() {} }),
    onFailure(error) {
      throw error;
    },
  });
  try {
    const p = await seedPrivatePublisher(seed);
    const store = new PluginStore(database);
    const servers = new PluginServerStore(database);
    const timeline = new OpensteerStore(database);
    await database
      .updateTable("runs")
      .set({ bindingGeneration: 1 })
      .where("id", "=", p.runId)
      .execute();
    const showPlace = (tab: string) =>
      timeline.recordRunTabPlace({
        runId: p.runId,
        bindingGeneration: 1,
        data: {
          tabId: BrowserSurfaceIdSchema.parse(tab),
          title: tab,
          site: "https://example.com",
        },
      });
    const scope = {
      threadId: p.threadId,
      runId: p.runId,
      ownerId: p.userId,
      callerKey: p.runId,
      source: { origin: "files" },
    };
    const server = {
      kind: "start",
      spec: { folder: { ...p.agentHome, path: `${p.agentHome.path}/app` }, command: "node s.js" },
    } as const;
    const input = { ...scope, publishKey: "first", name: "Notes" };
    const reservation = await store.reserve(input);
    if (reservation.kind !== "reserved") throw new Error("Expected a draft");
    const { pluginId } = reservation;
    expect(await store.reserve(input)).toEqual(reservation);
    expect((await store.inventoryPage(p.userId, { limit: 500 })).items).toEqual([]);
    expect(await store.get(p.userId, pluginId)).toBeNull();
    const other = await store.reserve({ ...input, publishKey: "other", name: "Other" });
    if (other.kind !== "reserved") throw new Error("Expected the second draft");
    const stage = (id: string) =>
      servers.stage({
        ownerId: p.userId,
        pluginId: id,
        computerId: p.runnerId,
        descriptor: server,
      });
    const staged = await stage(pluginId);
    expect(staged.port).toBeGreaterThanOrEqual(49_152);
    expect(staged.port).toBeLessThanOrEqual(65_535);
    const otherStage = await stage(other.pluginId);
    expect(otherStage.port).not.toBe(staged.port);
    const commit = (generation: number) =>
      commitPersonalMutation(database, (tx) =>
        store.commitVersion(tx, {
          ...input,
          ...reservation,
          pageSource: "server",
          server,
          stagedServer: { generation, computerId: p.runnerId, tools: [] },
        }),
      );
    expect(await servers.finishStage(pluginId, staged.generation, { confirmed: true })).toBe(true);
    const fresh = await stage(pluginId);
    await expect(commit(staged.generation)).rejects.toMatchObject({ code: "conflict" });
    const first = await commit(fresh.generation);
    expect(first.version).toBe(1);
    expect(await store.reserve(input)).toEqual({ kind: "replay", receipt: first });
    const stopped = await servers.setDesiredState({
      ownerId: p.userId,
      pluginId,
      desiredState: "stopped",
      expectedGeneration: fresh.generation,
    });
    expect(await showPlace("Budget source")).toBe(true);
    const html = await publishTestPlugin(database, {
      ...scope,
      pluginId,
      name: "Notes as HTML",
      publishKey: "html",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 10 },
    });
    expect(html.retiredServer).toMatchObject({ generation: stopped.generation });
    expect(await servers.get(p.userId, pluginId)).toMatchObject({
      retired: true,
      desiredState: "stopped",
    });
    const page = () =>
      readTranscriptPage(database, {
        viewerId: p.userId,
        scope: { kind: "thread", threadId: p.threadId },
      });
    const secondPage = await page();
    if (secondPage.kind !== "page") throw new Error("Expected app history");
    const projection = secondPage.items.find((item) => item.kind === "plugin");
    expect(projection).toMatchObject({
      id: `app:${p.threadId}:${pluginId}`,
      version: 2,
      view: { title: "Notes as HTML" },
    });
    expect(await showPlace("Budget review")).toBe(true);
    const third = await publishTestPlugin(database, {
      ...scope,
      pluginId,
      name: "Budget 3",
      publishKey: "third",
      pageSource: "pages",
      pages: { sha256: "b".repeat(64), sizeBytes: 10 },
    });
    expect(third.version).toBe(3);
    const latest = await page();
    if (latest.kind !== "page" || !projection) throw new Error("Expected latest app card");
    const cards = latest.items.filter((item) => item.kind === "plugin");
    expect(cards).toEqual([
      expect.objectContaining({
        id: projection.id,
        pluginId,
        version: 3,
        view: { title: "Budget 3" },
      }),
    ]);
    expect(BigInt(cards[0]!.position)).toBeGreaterThan(BigInt(projection.position));
    await expect(commit(fresh.generation)).resolves.toEqual(first);
    expect(await page()).toEqual(latest);
    const markers = latest.items.filter((item) => item.kind === "place");
    expect(markers).toHaveLength(2);
    expect(markers[0]!.id).not.toBe(markers[1]!.id);
    expect(BigInt(markers[0]!.position)).toBeLessThan(BigInt(projection.position));
    expect(BigInt(markers[1]!.position)).toBeGreaterThan(BigInt(projection.position));
    expect(BigInt(markers[1]!.position)).toBeLessThan(BigInt(cards[0]!.position));
    const overlap = await readTranscriptPage(database, {
      viewerId: p.userId,
      scope: { kind: "thread", threadId: p.threadId },
      anchorItemId: markers[1]!.id,
      limit: 3,
    });
    if (overlap.kind !== "page") throw new Error("Expected overlapping app history");
    expect(overlap.items.filter((item) => item.kind === "plugin")).toEqual(cards);
    const again = await stage(pluginId);
    expect(again.port).toBe(fresh.port);
    expect(await servers.finishStage(pluginId, again.generation, { confirmed: true })).toBe(true);
    expect(
      await servers.finishStage(other.pluginId, otherStage.generation, { confirmed: true }),
    ).toBe(true);

    await database
      .updateTable("runs")
      .set({ status: "completed" })
      .where("id", "=", p.runId)
      .execute();
    await expect(
      publishTestPlugin(database, {
        ...scope,
        pluginId,
        name: "Late",
        publishKey: "late",
        pageSource: "pages",
        pages: { sha256: "b".repeat(64), sizeBytes: 10 },
        admit: async (tx) => {
          await admitExecution(tx, {
            ownerUserId: p.userId,
            subject: { kind: "binding", bindingId: `run:${p.runId}` },
          });
        },
      }),
    ).rejects.toThrow("Task authority is no longer available");
    expect(await store.get(createId("user"), pluginId)).toBeNull();
    expect(await store.drafts(p.userId)).toEqual([other.pluginId]);

    // Deleting the origin chat for real only nulls provenance.
    await sql`delete from runs where id = ${p.runId}`.execute(database);
    await sql`delete from causal_chains where id = ${p.causalChainId}`.execute(database);
    await sql`delete from threads where id = ${p.threadId}`.execute(database);
    expect(
      await database.selectFrom("runs").select("id").where("id", "=", p.runId).execute(),
    ).toEqual([]);
    const survived = await store.get(p.userId, pluginId);
    expect(survived).toMatchObject({
      threadId: null,
      runId: null,
      name: "Budget 3",
      version: { version: 3 },
      placement: null,
    });
    expect(await servers.get(p.userId, pluginId)).toMatchObject({
      retired: true,
      port: fresh.port,
    });
    expect(
      (await database.selectFrom("pluginVersions").select("createdByRun").execute()).map(
        (row) => row.createdByRun,
      ),
    ).toEqual([null, null, null]);

    const tabs = new TabStore(database);
    const tabId = TabIdSchema.parse(`tab_${crypto.randomUUID()}`);
    await tabs.open(
      {
        id: tabId,
        kind: "plugin",
        pluginId,
        ownerId: p.userId,
        computerId: DeviceIdSchema.parse(p.agentHome.computerId),
        title: "Notes",
        openedBy: "person",
      },
      "open-app",
      { kind: "plugin", pluginId },
    );
    await tabs.close(p.userId, [tabId], "close-app");
    await store.markDeleting(p.userId, pluginId);
    expect(await store.get(p.userId, pluginId)).toBeNull();
    expect(await servers.get(p.userId, pluginId)).toMatchObject({ desiredState: "stopped" });
    expect(await tabs.get(p.userId, tabId, true)).toBeNull();
    expect(await store.remove(p.userId, pluginId)).toBe(true);
    expect(
      await database
        .selectFrom("pluginServers")
        .select("pluginId")
        .where("pluginId", "=", pluginId)
        .execute(),
    ).toEqual([]);
  } finally {
    await database.destroy();
    await seed.destroy();
    await clone.drop();
  }
});
