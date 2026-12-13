import type { UserId } from "@opensteer/core";
import type { Kysely } from "kysely";
import { expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import {
  PluginHostStore,
  type PluginHostRunUpdate,
  type PluginHostToolListing,
} from "./plugin-host-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { PluginStore } from "./plugin-store.js";
import type { DatabaseSchema, PluginHostCall, PluginHostCode } from "./schema.js";
import { describeStore } from "./store.integration.test-support.js";

const digest = (char: string) => char.repeat(64);
const code = (build: string): PluginHostCode => ({
  build,
  sourceDigest: digest("f"),
  appsVersion: "2.0.0",
  effectVersion: "4.1.6",
  contractVersion: 2,
  bytes: 1_234,
});
const engineSandbox = {
  deploymentId: "dep_accounts",
  buildId: "build_accounts",
  sourceRef: "ref",
  sourceCommit: null,
  hasPage: false,
};
const accountsOnly = { ...engineSandbox, accountsOnly: true } as const;
const listing = (
  name: string,
  extra: Partial<PluginHostToolListing> = {},
): PluginHostToolListing => ({
  name,
  title: null,
  description: `${name} things`,
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object" },
  outputSchema: null,
  meta: {},
  blocked: null,
  ...extra,
});
const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 10, minute));

async function publishHost(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  input: { pluginId?: string; key: string; build: string; sandbox?: typeof accountsOnly },
) {
  await new PluginHostStore(database).recordBuild(input.build, { contractVersion: 2 });
  return publishTestPlugin(database, {
    ownerId,
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    name: "Host plugin",
    publishKey: input.key,
    pageSource: null,
    host: code(input.build),
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
  });
}

describeStore("plugins of the host format", (it) => {
  it("commits a host version only with a recorded build, and never beside engine code", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-versions");
    const plugins = new PluginStore(f.database);
    const publish = (key: string, parts: object) =>
      publishTestPlugin(f.database, {
        ownerId: userId,
        name: "Refused",
        publishKey: key,
        pageSource: null,
        ...parts,
      });
    await expect(publish("unrecorded", { host: code(digest("1")) })).rejects.toMatchObject({
      code: "conflict",
      message: "The plugin's host build is not recorded.",
    });
    await new PluginHostStore(f.database).recordBuild(digest("1"), {});
    await expect(
      publish("both", { host: code(digest("1")), sandbox: engineSandbox }),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: "A plugin version runs either engine code or host code, not both.",
    });
    await expect(publish("accounts-alone", { sandbox: accountsOnly })).rejects.toMatchObject({
      code: "bad_request",
      message: "An accounts-only sandbox belongs to a version with host code.",
    });
    for (const host of [
      { ...code(digest("1")), build: "short" },
      { ...code(digest("1")), sourceDigest: "SHA" },
      { ...code(digest("1")), contractVersion: 1 },
      { ...code(digest("1")), bytes: 0 },
      { ...code(digest("1")), appsVersion: "" },
    ])
      await expect(publish(`invalid-${JSON.stringify(host)}`, { host })).rejects.toMatchObject({
        code: "bad_request",
        message: "The plugin's host build is invalid.",
      });

    const first = await publishHost(f.database, userId, {
      key: "with-accounts",
      build: digest("1"),
      sandbox: accountsOnly,
    });
    expect(await plugins.versions(userId, first.pluginId)).toMatchObject([
      { version: 1, host: code(digest("1")), sandbox: accountsOnly },
    ]);
    expect(await plugins.activeHost(userId, first.pluginId)).toEqual({
      version: 1,
      host: code(digest("1")),
      activationGeneration: first.activationGeneration,
    });
    const engine = await publishTestPlugin(f.database, {
      ownerId: userId,
      name: "Engine plugin",
      publishKey: "engine",
      pageSource: null,
      sandbox: { ...engineSandbox, deploymentId: "dep_engine" },
    });
    expect(await plugins.activeHost(userId, engine.pluginId)).toBeNull();
    expect((await plugins.versions(userId, engine.pluginId))[0]?.host).toBeNull();
  });

  it("keeps every host version when old versions' payloads are pruned", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-pruning");
    const { pluginId } = await publishHost(f.database, userId, { key: "v1", build: digest("1") });
    for (let version = 2; version <= 22; version++)
      await publishHost(f.database, userId, { pluginId, key: `v${version}`, build: digest("1") });
    const versions = await new PluginStore(f.database).versions(userId, pluginId);
    expect(versions).toHaveLength(22);
    expect(versions.filter(({ prunedAt }) => prunedAt !== null)).toEqual([]);
  });

  it("records builds once, names those versions use, and forgets the rest after a grace", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-builds");
    const host = new PluginHostStore(f.database);
    await publishHost(f.database, userId, { key: "used", build: digest("1") });
    await host.recordBuild(digest("2"), { contractVersion: 2, appsVersion: "2.0.0" });
    expect(await host.build(digest("2"))).toEqual({ contractVersion: 2, appsVersion: "2.0.0" });
    expect(await host.build(digest("9"))).toBeNull();
    expect(await host.referencedDigests()).toEqual({
      builds: [digest("1")],
      sources: [digest("f")],
    });

    // Both are older than the grace; only the one no version names goes.
    await f.database
      .updateTable("pluginHostBuilds")
      .set({ createdAt: at(0) })
      .execute();
    expect(await host.deleteUnreferencedBuilds(at(1))).toEqual([digest("2")]);
    expect(await host.build(digest("1"))).toEqual({ contractVersion: 2 });

    // Recorded again just now: inside the grace, so it stays.
    await host.recordBuild(digest("3"), {});
    await f.database
      .updateTable("pluginHostBuilds")
      .set({ createdAt: at(0) })
      .where("digest", "=", digest("3"))
      .execute();
    await host.recordBuild(digest("3"), {});
    expect(await host.deleteUnreferencedBuilds(at(1))).toEqual([]);
  });

  it("replaces the active build's tools whole, and never with a replaced build's listing", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-tools");
    const host = new PluginHostStore(f.database);
    const plugins = new PluginStore(f.database);
    const { pluginId } = await publishHost(f.database, userId, { key: "v1", build: digest("1") });
    const other = await publishHost(f.database, userId, { key: "other", build: digest("1") });

    expect(
      await host.replaceTools(pluginId, digest("1"), [
        listing("search"),
        listing("archive", {
          annotations: {},
          outputSchema: { type: "object" },
          meta: { "io.opensteer/approval": "always" },
          blocked: { message: "Link an account first." },
        }),
      ]),
    ).toBe(true);
    expect(await host.replaceTools(other.pluginId, digest("1"), [listing("other")])).toBe(true);
    expect(await host.tools(userId, [pluginId])).toMatchObject([
      {
        pluginId,
        build: digest("1"),
        name: "archive",
        outputSchema: { type: "object" },
        meta: { "io.opensteer/approval": "always" },
        blocked: { message: "Link an account first." },
      },
      { pluginId, build: digest("1"), name: "search", annotations: { readOnlyHint: true } },
    ]);
    expect((await host.tools(userId)).map(({ name }) => name).sort()).toEqual([
      "archive",
      "other",
      "search",
    ]);

    await publishHost(f.database, userId, { pluginId, key: "v2", build: digest("2") });
    expect(await host.replaceTools(pluginId, digest("1"), [listing("stale")])).toBe(false);
    expect(await host.tool(userId, pluginId, "stale")).toBeUndefined();
    expect(await host.replaceTools(pluginId, digest("2"), [listing("search")])).toBe(true);
    expect(await host.tools(userId, [pluginId])).toMatchObject([
      { name: "search", build: digest("2") },
    ]);
    expect(await host.tool(userId, pluginId, "search")).toMatchObject({ build: digest("2") });

    const outsider = await f.store.createUser("Someone else");
    expect(await host.tools(outsider)).toEqual([]);
    expect(await host.tool(outsider, pluginId, "search")).toBeUndefined();

    await plugins.markDeleting(userId, pluginId);
    expect(await host.tools(userId, [pluginId])).toEqual([]);
    expect(await host.replaceTools(pluginId, digest("2"), [listing("late")])).toBe(false);
  });

  it("mirrors each report and wakes only active host plugins that are due", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-state");
    const host = new PluginHostStore(f.database);
    const plugins = new PluginStore(f.database);
    const due = await publishHost(f.database, userId, { key: "due", build: digest("1") });
    const later = await publishHost(f.database, userId, { key: "later", build: digest("1") });
    const removed = await publishHost(f.database, userId, { key: "removed", build: digest("1") });
    // Each commit recorded its version's first wake, due at once.
    expect((await host.due(new Date())).map(({ pluginId }) => pluginId).sort()).toEqual(
      [due, later, removed].map(({ pluginId }) => pluginId).sort(),
    );

    const failure = {
      reason: "missing-setting",
      message: "TOKEN has no value.",
      settings: ["TOKEN"],
      at: 1,
    } as const;
    const parked = [{ kind: "workflow", name: "sync", runs: 2 }] as const;
    await host.report(due.pluginId, { nextWakeAt: at(30), failure, parked });
    expect(await host.state(due.pluginId)).toMatchObject({
      nextWakeAt: at(30),
      failure,
      parked,
    });
    await host.report(due.pluginId, { nextWakeAt: at(5), failure: null, parked: [] });
    expect(await host.state(due.pluginId)).toMatchObject({
      nextWakeAt: at(5),
      failure: null,
      parked: [],
    });
    await host.report(later.pluginId, { nextWakeAt: at(20), failure: null, parked: [] });
    await host.report(removed.pluginId, { nextWakeAt: at(1), failure: null, parked: [] });
    await plugins.markDeleting(userId, removed.pluginId);

    expect(await host.nextWakeAt()).toEqual(at(5));
    expect(await host.due(at(10))).toEqual([
      { pluginId: due.pluginId, ownerId: userId, nextWakeAt: at(5) },
    ]);
    expect((await host.due(at(20))).map(({ pluginId }) => pluginId)).toEqual([
      due.pluginId,
      later.pluginId,
    ]);
    await host.report(due.pluginId, { nextWakeAt: null, failure: null, parked: [] });
    expect(await host.nextWakeAt()).toEqual(at(20));
  });

  it("records a version's first wake in the commit that makes it active, which also ends a stop of its background work", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-first-wake");
    const host = new PluginHostStore(f.database);
    const plugins = new PluginStore(f.database);
    const before = new Date();
    // Nothing runs after the commit, as when the Home stops right after it.
    const { pluginId } = await publishHost(f.database, userId, { key: "v1", build: digest("1") });
    const [first] = await host.due(new Date());
    expect(first).toMatchObject({ pluginId, ownerId: userId });
    expect(first!.nextWakeAt.getTime()).toBeGreaterThanOrEqual(before.getTime());

    // A wake asked for while another ran only ever brings the next one earlier.
    await host.report(pluginId, { nextWakeAt: at(30), failure: null, parked: [] });
    expect(await host.wakeBy(pluginId, digest("1"), at(40))).toBe(true);
    expect(await host.state(pluginId)).toMatchObject({ nextWakeAt: at(30) });
    expect(await host.wakeBy(pluginId, digest("1"), at(20))).toBe(true);
    expect(await host.state(pluginId)).toMatchObject({ nextWakeAt: at(20) });
    expect(await host.wakeBy(pluginId, digest("2"), at(10))).toBe(false);
    expect(await host.state(pluginId)).toMatchObject({ nextWakeAt: at(20) });

    // Stopped background work is not due, and says why, until the next version commits.
    expect(await host.stopBackground(pluginId, digest("2"), "Stopped")).toBeUndefined();
    expect(await host.stopBackground(pluginId, digest("1"), "Stopped")).toBe(userId);
    expect(await host.state(pluginId)).toMatchObject({ backgroundStopped: "Stopped" });
    expect(await host.due(at(59))).toEqual([]);
    expect(await host.nextWakeAt()).toBeNull();
    await new PluginHostStore(f.database).recordBuild(digest("2"), { contractVersion: 2 });
    await publishHost(f.database, userId, { pluginId, key: "v2", build: digest("2") });
    expect(await host.state(pluginId)).toMatchObject({ backgroundStopped: null, failure: null });
    expect((await host.due(new Date())).map((row) => row.pluginId)).toEqual([pluginId]);

    // Activating an earlier version records its first wake the same way.
    expect(await host.stopBackground(pluginId, digest("2"), "Stopped")).toBe(userId);
    await commitPersonalMutation(f.database, (tx) =>
      plugins.activateVersion(tx, { ownerId: userId, pluginId, version: 1, expectedVersion: 2 }),
    );
    expect(await host.state(pluginId)).toMatchObject({ backgroundStopped: null });
    expect((await host.due(new Date())).map((row) => row.pluginId)).toEqual([pluginId]);

    // Activating the version already active starts stopped background work again, now.
    expect(await host.stopBackground(pluginId, digest("1"), "Stopped")).toBe(userId);
    expect(await host.due(new Date())).toEqual([]);
    expect(await host.resumeBackground(pluginId, digest("2"))).toBeUndefined();
    expect(await host.resumeBackground(pluginId, digest("1"))).toBe(userId);
    expect(await host.state(pluginId)).toMatchObject({ backgroundStopped: null });
    expect((await host.due(new Date())).map((row) => row.pluginId)).toEqual([pluginId]);
  });

  it("records runs as reported, keyed within their job or workflow, and pages and retires them", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-runs");
    const host = new PluginHostStore(f.database);
    const { pluginId } = await publishHost(f.database, userId, { key: "runs", build: digest("1") });
    const workflow = { kind: "workflow", name: "sync", runKey: "exec-1" } as const;
    const slot = "2026-12-12T10:00:00.000Z";
    const update = (input: Partial<PluginHostRunUpdate> & Pick<PluginHostRunUpdate, "time">) =>
      ({ ...workflow, status: "running", ...input }) as PluginHostRunUpdate;

    await host.recordRuns(pluginId, [
      update({ time: at(0), payload: { since: "yesterday" }, forUser: "member-1" }),
      update({ time: at(1), status: "sleeping", wakeAt: at(9) }),
      { kind: "scheduled", name: "digest", runKey: slot, status: "running", time: at(2) },
      { kind: "scheduled", name: "cleanup", runKey: slot, status: "completed", time: at(2) },
    ]);
    expect(await host.runs(pluginId, { kind: "workflow", limit: 10 })).toMatchObject({
      items: [
        {
          ...workflow,
          status: "sleeping",
          startedAt: at(0),
          updatedAt: at(1),
          wakeAt: at(9),
          payload: { since: "yesterday" },
          forUser: "member-1",
          stateCleared: false,
        },
      ],
      nextCursor: null,
    });

    // A report that overtook this one: its older status is not applied, what was missing is.
    await host.recordRuns(pluginId, [
      update({
        time: at(4),
        status: "failed",
        error: { tag: "Boom", message: "It broke", detail: null },
        forUser: "member-2",
      }),
    ]);
    await host.recordRuns(pluginId, [update({ time: at(3), status: "running" })]);
    await host.recordRuns(pluginId, [{ ...update({ time: at(5) }), stateCleared: true }]);
    expect((await host.runs(pluginId, { kind: "workflow", limit: 10 })).items).toMatchObject([
      {
        status: "failed",
        updatedAt: at(4),
        wakeAt: null,
        error: { tag: "Boom", message: "It broke", detail: null },
        payload: { since: "yesterday" },
        forUser: "member-1",
        stateCleared: true,
      },
    ]);

    const first = await host.runs(pluginId, { kind: "scheduled", limit: 1 });
    expect(first.items).toMatchObject([{ name: "digest", runKey: slot, status: "running" }]);
    expect(first.nextCursor).toEqual({ updatedAt: at(2), name: "digest", runKey: slot });
    expect(
      await host.runs(pluginId, { kind: "scheduled", limit: 1, cursor: first.nextCursor! }),
    ).toMatchObject({ items: [{ name: "cleanup", status: "completed" }], nextCursor: null });
    expect(
      (await host.runs(pluginId, { kind: "scheduled", name: "cleanup", limit: 10 })).items,
    ).toHaveLength(1);

    // Ended runs past the retention go; one still running stays however old.
    expect(await host.deleteEndedRuns(at(10))).toBe(2);
    expect((await host.runs(pluginId, { kind: "scheduled", limit: 10 })).items).toMatchObject([
      { name: "digest", status: "running" },
    ]);
    expect((await host.runs(pluginId, { kind: "workflow", limit: 10 })).items).toEqual([]);
  });

  it("generates a plugin's settings once and keeps the first values", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-settings");
    const host = new PluginHostStore(f.database);
    const { pluginId } = await publishHost(f.database, userId, {
      key: "settings",
      build: digest("1"),
    });
    expect(await host.settings(pluginId)).toEqual([]);
    expect(
      await host.generateSettings(pluginId, [{ name: "SIGNING_KEY", encryptedValue: "sealed-1" }]),
    ).toEqual([{ name: "SIGNING_KEY", encryptedValue: "sealed-1" }]);
    expect(
      await host.generateSettings(pluginId, [
        { name: "SIGNING_KEY", encryptedValue: "sealed-2" },
        { name: "WEBHOOK_SECRET", encryptedValue: "sealed-3" },
      ]),
    ).toEqual([
      { name: "SIGNING_KEY", encryptedValue: "sealed-1" },
      { name: "WEBHOOK_SECRET", encryptedValue: "sealed-3" },
    ]);
    expect(await host.generateSettings(pluginId, [])).toHaveLength(2);
  });

  it("removes a plugin's tools, state, runs and settings with it, and keeps the shared build", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("host-removal");
    const host = new PluginHostStore(f.database);
    const plugins = new PluginStore(f.database);
    const { pluginId } = await publishHost(f.database, userId, { key: "gone", build: digest("1") });
    const kept = await publishHost(f.database, userId, { key: "kept", build: digest("1") });
    for (const id of [pluginId, kept.pluginId]) {
      await host.replaceTools(id, digest("1"), [listing("search")]);
      await host.report(id, { nextWakeAt: at(1), failure: null, parked: [] });
      await host.recordRuns(id, [
        { kind: "workflow", name: "sync", runKey: "1", status: "running", time: at(0) },
      ]);
      await host.generateSettings(id, [{ name: "KEY", encryptedValue: "sealed" }]);
    }
    await plugins.markDeleting(userId, pluginId);
    expect(await plugins.remove(userId, pluginId)).toBe(true);

    const rows = async (
      table: "pluginHostTools" | "pluginHostState" | "pluginHostRuns" | "pluginHostSettings",
    ) =>
      (await f.database.selectFrom(table).select("pluginId").execute()).map((row) => row.pluginId);
    expect(await rows("pluginHostTools")).toEqual([kept.pluginId]);
    expect(await rows("pluginHostState")).toEqual([kept.pluginId]);
    expect(await rows("pluginHostRuns")).toEqual([kept.pluginId]);
    expect(await rows("pluginHostSettings")).toEqual([kept.pluginId]);
    expect(await host.build(digest("1"))).toEqual({ contractVersion: 2 });
  });

  it("claims a host execution's send once per round, and tells runners apart", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.startRunFixture("host-executions");
    const executions = new PluginAgentStore(f.database);
    const hostCall: PluginHostCall = {
      plugin: "app_host",
      version: 1,
      build: digest("1"),
      calls: [{ tool: "search", inputDigest: digest("2"), readOnly: true }],
      sentAt: null,
      round: 0,
      pending: null,
      answers: {},
    };
    const base = {
      ownerUserId: fixture.userId,
      threadId: fixture.threadId,
      runId: fixture.runId,
      occurrenceId: null,
      watchActivationId: null,
      caller: "agent",
      mode: "ask",
      state: "running",
      requestId: null,
      interactionId: null,
      handoff: false,
      result: null,
      reason: null,
    } as const;
    await executions.insert({ ...base, id: "pex_engine" });
    await executions.insert({ ...base, id: "pex_host", runner: "host", hostCall });
    expect(await executions.execution("pex_engine")).toMatchObject({
      runner: "engine",
      hostCall: null,
    });
    expect((await executions.unfinished("host")).map(({ id }) => id)).toEqual(["pex_host"]);
    expect((await executions.unfinished("engine")).map(({ id }) => id)).toEqual(["pex_engine"]);
    expect((await executions.unfinished()).map(({ id }) => id).sort()).toEqual([
      "pex_engine",
      "pex_host",
    ]);

    expect(await executions.claimHostSend("pex_engine", 0)).toBeUndefined();
    expect(await executions.claimHostSend("pex_host", 1)).toBeUndefined();
    const claimed = await executions.claimHostSend("pex_host", 0);
    expect(claimed?.hostCall).toMatchObject({ ...hostCall, sentAt: expect.any(String) });
    expect(Number.isNaN(Date.parse(claimed!.hostCall!.sentAt!))).toBe(false);
    expect(await executions.claimHostSend("pex_host", 0)).toBeUndefined();

    // The plugin asked a question: the next round is claimed afresh once it runs again.
    const asked = {
      ...hostCall,
      round: 1,
      sentAt: null,
      pending: {
        requestState: "sealed-state",
        inputRequests: { q1: { method: "elicitation/create" } },
      },
    };
    await executions.updateLive("pex_host", { state: "waiting", hostCall: asked });
    expect(await executions.claimHostSend("pex_host", 1)).toBeUndefined();
    await executions.updateLive("pex_host", {
      state: "running",
      hostCall: { ...asked, answers: { q1: { action: "accept" } } },
    });
    expect((await executions.claimHostSend("pex_host", 1))?.hostCall).toMatchObject({
      round: 1,
      sentAt: expect.any(String),
      answers: { q1: { action: "accept" } },
    });

    await expect(executions.insert({ ...base, id: "pex_bare", runner: "host" })).rejects.toThrow(
      /plugin_executions_host_call/u,
    );
  });
});
