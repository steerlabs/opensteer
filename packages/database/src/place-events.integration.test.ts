import { BrowserSurfaceIdSchema, type CommandId, type RunId, type ThreadId } from "@opensteer/core";
import { BrowserSessionIdSchema } from "@opensteer/core";
import { PendingAgentEventSchema } from "@opensteer/protocol";
import { expect } from "vitest";
import { OpensteerStore } from "./store.js";
import { readTranscriptPage, readTranscriptItem } from "./personal-sync-store.js";
import { readPersonalDetailSnapshot } from "./snapshot-store.js";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  testContinuationIdentity,
} from "./store.integration.test-support.js";
describeStore("durable Run place entries", (it) => {
  it("deduplicates only the last place across restarts, pages negotiated history and fences terminal Runs", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const f = await startRunFixture("place-entries");
    const a = {
      kind: "browser" as const,
      sessionId: BrowserSessionIdSchema.parse("bsn_11111111-1111-4111-8111-111111111111"),
      surfaceId: BrowserSurfaceIdSchema.parse("A"),
    };
    const b = {
      ...a,
      surfaceId: BrowserSurfaceIdSchema.parse("B"),
    };
    const input = {
      runId: f.run.id,
      bindingGeneration: f.bindingGeneration,
      data: {
        tabId: a.surfaceId,
        title: ("A".repeat(255) + "😀").slice(0, 256),
        site: "https://example.com",
      },
    };
    expect(await store.recordRunTabPlace(input)).toBe(true);
    // A task opened later reads the Run's place on its queue row, at the Run's revision (the
    // place item's), even when its loaded transcript holds no place item. Live, the place item
    // itself tells it; the place costs the bind no queue publish (personal hot paths).
    const placed = await readPersonalDetailSnapshot(database, {
      viewerId: f.userId,
      scope: { kind: "thread", threadId: f.thread.id },
    });
    if (placed.kind !== "snapshot") throw new Error("Expected a task detail snapshot");
    const placeItem = await database
      .selectFrom("transcriptItems")
      .select("revision")
      .where("runId", "=", f.run.id)
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    expect(placed.snapshot.queue?.runs).toMatchObject([
      { id: f.run.id, place: { tabId: a.surfaceId, site: input.data.site } },
    ]);
    expect(String(placed.snapshot.queue?.runs[0]?.revision)).toBe(String(placeItem.revision));
    expect(
      await store.recordRunTabPlace({
        ...input,
        data: { ...input.data, title: "Navigated" },
      }),
    ).toBe(false);
    expect(await new OpensteerStore(database).recordRunTabPlace(input)).toBe(false);
    expect(
      await store.recordRunTabPlace({
        ...input,
        data: { ...input.data, tabId: b.surfaceId },
      }),
    ).toBe(true);
    expect(await store.recordRunTabPlace(input)).toBe(true);
    expect(await new OpensteerStore(database).latestRunPlace(f.run.id)).toMatchObject({
      tabId: a.surfaceId,
    });
    expect(
      await store.recordRunTabPlace({
        ...input,
        bindingGeneration: f.bindingGeneration + 1,
      }),
    ).toBe(false);

    const scope = { kind: "thread", threadId: f.thread.id } as const;
    const page = await readTranscriptPage(database, { viewerId: f.userId, scope, limit: 2 });
    if (page.kind !== "page") throw new Error("Expected a place page");
    expect(page.items.map(({ kind }) => kind)).toEqual(["place", "place"]);
    expect(page.hasMore).toBe(true);
    const older = await readTranscriptPage(database, {
      viewerId: f.userId,
      scope,
      cursor: page.nextBefore!,
    });
    if (older.kind !== "page") throw new Error("Expected an older place page");
    const firstPlace = older.items.find(({ kind }) => kind === "place")!;
    const stored = await readTranscriptItem(database, {
      viewerId: f.userId,
      scope,
      itemId: firstPlace.id,
    });
    expect(stored).toMatchObject({
      kind: "item",
      body: { kind: "place", place: { tabId: a.surfaceId, site: input.data.site } },
    });
    const delegated = await store.delegateThread({
      accessMode: "auto",
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "place-worker",
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: f.run.id,
        parentThreadId: f.thread.id,
      },
      task: [
        {
          type: "text",
          text: "Inspect the page",
        },
      ],
      title: "Page worker",
    });
    await store.claimCommand(delegated.command.id, "place-worker-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: f.harnessInstance.id,
      leaseTokenHash: "place-worker-lease",
      runnerBootId: "place-worker-boot",
      runnerId: f.runnerId,
      runId: delegated.run.id,
      threadId: delegated.thread.id,
    });
    await expect(
      store.resolvePlaceActors({
        agentBindingIds: [`run:${f.run.id}`],
        ownerIds: [f.userId],
      }),
    ).resolves.toMatchObject([
      {
        owner: { kind: "task", threadId: f.thread.id },
      },
    ]);
    // Workers that are not sidebar tasks, without an Assignment, stay unrepresented.
    await database
      .updateTable("threads")
      .set({
        purpose: "background-job",
      })
      .where("id", "=", f.thread.id)
      .execute();
    await expect(
      store.resolvePlaceActors({
        agentBindingIds: [`run:${f.run.id}`],
        ownerIds: [f.userId],
      }),
    ).resolves.toEqual([]);
    await database
      .updateTable("threads")
      .set({
        purpose: "task",
      })
      .where("id", "=", f.thread.id)
      .execute();
    const actors = await store.resolvePlaceActors({
      agentBindingIds: [`run:${delegated.run.id}`],
      ownerIds: [f.userId],
    });
    expect(actors[0]?.owner).toEqual({ kind: "task", threadId: f.thread.id });
    expect(
      await store.recordRunTabPlace({
        ...input,
        runId: delegated.run.id,
        bindingGeneration: binding.bindingGeneration,
      }),
    ).toBe(true);
    const appPlace = {
      tabId: BrowserSurfaceIdSchema.parse("native-tab"),
      title: "Notes",
      site: null,
    };
    await store.recordRunTabPlace({
      ...input,
      data: appPlace,
    });
    await store.recordRunTabPlace({
      ...input,
      runId: delegated.run.id,
      bindingGeneration: binding.bindingGeneration,
      data: {
        tabId: BrowserSurfaceIdSchema.parse("phone-tab"),
        title: "Phone",
        site: null,
      },
    });
    const cut = await readPersonalDetailSnapshot(database, { viewerId: f.userId, scope });
    if (cut.kind !== "snapshot") throw new Error("Expected task detail");
    expect(cut.snapshot.items).toContainEqual(
      expect.objectContaining({ kind: "place", runId: f.run.id, place: appPlace }),
    );
    expect(await store.latestRunPlace(f.run.id)).toEqual(appPlace);
    expect(Buffer.byteLength(JSON.stringify(cut.snapshot))).toBeLessThanOrEqual(128 * 1024);
    const outsider = await store.createUser("Outsider");
    await expect(
      readPersonalDetailSnapshot(database, { viewerId: outsider, scope }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await store.latestRunPlace(delegated.run.id)).toMatchObject({
      title: "Phone",
      site: null,
    });
    const terminalEvent = pendingEvent({
      bindingGeneration: f.bindingGeneration,
      data: {
        status: "completed",
      },
      environmentId: f.environmentId,
      ordinal: 1,
      runId: f.run.id,
      threadId: f.thread.id,
      type: "run.completed",
    });
    expect(
      PendingAgentEventSchema.safeParse({
        ...terminalEvent,
        type: "place.entered",
        data: input.data,
      }).success,
    ).toBe(false);
    const terminal = await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: terminalEvent,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    expect(terminal.throughOrdinal).toBe(1);
    expect(
      await store.recordRunTabPlace({
        ...input,
        data: {
          ...input.data,
          tabId: b.surfaceId,
        },
      }),
    ).toBe(false);
  });
  it("finds the sidebar task of a Run nobody delegated by where its task is placed", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const f = await startRunFixture("placed-run");
    const bind = async (
      work: { readonly commandId: CommandId; readonly runId: RunId; readonly threadId: ThreadId },
      key: string,
    ) => {
      await store.claimCommand(work.commandId, `${key}-dispatcher`);
      await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: f.harnessInstance.id,
        leaseTokenHash: `${key}-lease`,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        runId: work.runId,
        threadId: work.threadId,
      });
      return work.runId;
    };
    const actorOf = async (runId: RunId) =>
      (
        await store.resolvePlaceActors({ agentBindingIds: [`run:${runId}`], ownerIds: [f.userId] })
      ).map(({ owner, lineageThreadIds }) => ({ owner, lineageThreadIds }));
    // An automation's own task: inside the task that made it, and started by no delegation.
    const { thread: monitor } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "placed-monitor",
      modelSelection: testModelSelection,
      parentThreadId: f.thread.id,
      title: "Reply monitor",
    });
    const woken = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Check the inbox" }],
      idempotencyKey: "placed-monitor-wake",
      policy: "queue",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: monitor.id,
    });
    const monitorRun = await bind(
      { commandId: woken.command!.id, runId: woken.run!.id, threadId: monitor.id },
      "placed-monitor",
    );
    const owner = { kind: "task", threadId: f.thread.id };
    expect(await actorOf(monitorRun)).toEqual([
      { owner, lineageThreadIds: [monitor.id, f.thread.id] },
    ]);
    // What it opens is its own all the same.
    expect(await store.browserSessionOpenerForBinding(`run:${monitorRun}`, f.userId)).toEqual({
      kind: "task",
      threadId: monitor.id,
      runId: monitorRun,
    });
    // A worker it hands out goes up by the delegation, then by where the monitor is placed.
    const delegate = async (key: string, topLevel?: true) => {
      const worker = await store.delegateThread({
        ...(topLevel ? { topLevel } : {}),
        accessMode: "auto",
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: key,
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: monitorRun, parentThreadId: monitor.id },
        task: [{ type: "text", text: key }],
        title: key,
      });
      const threadId = worker.thread.id;
      return {
        threadId,
        runId: await bind({ commandId: worker.command.id, runId: worker.run.id, threadId }, key),
      };
    };
    const inside = await delegate("placed-worker");
    expect(await actorOf(inside.runId)).toEqual([
      { owner, lineageThreadIds: [inside.threadId, monitor.id, f.thread.id] },
    ]);
    // A task of its own in the sidebar stays the one shown, whoever it works for.
    const top = await delegate("placed-top", true);
    expect(await actorOf(top.runId)).toEqual([
      {
        owner: { kind: "task", threadId: top.threadId },
        lineageThreadIds: [top.threadId, monitor.id, f.thread.id],
      },
    ]);
  });
});
