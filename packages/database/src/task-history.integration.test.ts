import { personalComputerGrant } from "./runner-store.js";
import { createId, HarnessIdSchema, SequenceSchema } from "@opensteer/core";
import { AttachmentStore } from "./attachment-store.js";
import { recordBackgroundWork } from "./background-work-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { detailThreadValue } from "./personal-snapshot-store.js";
import { expect, vi } from "vitest";
import { jsonValue } from "./store-primitives.js";
import {
  describeStore,
  enrollTestRunner,
  pendingEvent,
  testContinuationIdentity,
} from "./store.integration.test-support.js";
import { changeTaskHistory, wakeTaskReminders } from "./task-history.js";
import { searchTaskMessages } from "./thread-history.js";

describeStore("task history", (it) => {
  it("opens a reply once per key, never for a stranger, without replaying the Run", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("another");
    const { environmentId, runnerId, runnerBootId, threadId, runId, bindingGeneration, userId } =
      task;
    await f.database
      .updateTable("threads")
      .set({ folder: "scores" })
      .where("id", "=", threadId)
      .execute();
    const messageId = createId("message");
    const event = { environmentId, threadId, runId, bindingGeneration };
    for (const next of [
      pendingEvent({
        ...event,
        ordinal: 1,
        type: "assistant.message",
        data: { messageId, content: [{ type: "text", text: "Tests failed" }] },
      }),
      pendingEvent({
        ...event,
        ordinal: 2,
        type: "run.completed",
        data: { status: "completed", nativeTurnId: "checkpoint" },
      }),
    ])
      await f.store.commitRunnerEvent({ environmentId, runnerId, runnerBootId, event: next });
    const command = {
      type: "thread.fork",
      threadId,
      messageId,
      withFiles: true,
      idempotencyKey: "another",
    } as const;
    const open = vi.fn(async (): Promise<{ copied: true } | { reason: "missing" }> => ({
      copied: true,
    }));
    const fork = (who = userId) => changeTaskHistory(f.database, who, command, open);
    await expect(fork(createId("user"))).rejects.toMatchObject({ code: "not_found" });
    expect(open).not.toHaveBeenCalled();
    const lost = new Error("Runner disconnected");
    open.mockRejectedValue(lost);
    await Promise.all([expect(fork()).rejects.toBe(lost), expect(fork()).rejects.toBe(lost)]);
    expect(open).toHaveBeenCalledTimes(1);
    open.mockClear().mockResolvedValue({ copied: true });
    const expiredSession = async () => {
      throw new Error("Session ended while waiting");
    };
    const [a, b] = await Promise.all([
      fork(),
      fork(),
      expect(changeTaskHistory(f.database, userId, command, open, expiredSession)).rejects.toThrow(
        "Session ended while waiting",
      ),
      expect(
        changeTaskHistory(f.database, userId, { ...command, messageId: createId("message") }, open),
      ).rejects.toMatchObject({ code: "conflict" }),
    ]);
    expect(a).toEqual(b);
    expect(open).toHaveBeenCalledTimes(1);
    if (a.type !== "thread.fork") throw new Error("Expected fork");
    const copy = await f.database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", a.threadId)
      .executeTakeFirstOrThrow();
    expect(copy).toMatchObject({
      status: "idle",
      folder: expect.stringMatching(/^Forks\/try-[a-f0-9]{32}$/u),
      forkAfterMessageId: null,
    });
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ runnerId, runId, bindingGeneration }),
      copy.folder,
    );
    expect(
      await f.database.selectFrom("runs").select("id").where("threadId", "=", copy.id).execute(),
    ).toEqual([]);
    expect(
      await f.database
        .selectFrom("messages")
        .select("kind")
        .where("threadId", "=", copy.id)
        .orderBy("sequence")
        .execute(),
    ).toEqual([{ kind: "input" }, { kind: "assistant" }]);
    expect(
      await f.database
        .selectFrom("threads")
        .select("folder")
        .where("id", "=", threadId)
        .executeTakeFirst(),
    ).toEqual({ folder: "scores" });
    expect(copy.title).toBe(task.thread.title + " fork");
    expect(copy.forkedFrom).toMatchObject({
      threadId,
      messageId,
      original: { threadId, messageId },
    });
    const detail = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, userId, copy.id),
    );
    expect(detail?.forkedFrom).toEqual({
      threadId,
      messageId,
      title: task.thread.title,
      copyMessageId: copy.forkedFrom!.copyMessageId,
    });
    open.mockClear().mockResolvedValue({ reason: "missing" });
    expect(await fork()).toEqual(a);
    expect(open).not.toHaveBeenCalled();
    const expired = await changeTaskHistory(
      f.database,
      userId,
      { ...command, idempotencyKey: "expired" },
      open,
    );
    if (expired.type !== "thread.fork") throw new Error("Expected fork");
    expect(
      await f.database
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", expired.threadId)
        .executeTakeFirst(),
    ).toMatchObject({
      title: task.thread.title + " fork",
      folder: null,
      forkAfterMessageId: null,
      forkedFrom: { chatOnly: expect.stringContaining("no saved folder") },
    });
    open.mockClear().mockResolvedValue({ copied: true });
    const fromCopy = await changeTaskHistory(
      f.database,
      userId,
      {
        ...command,
        idempotencyKey: "another-copy",
        threadId: copy.id,
        messageId: copy.forkedFrom!.copyMessageId!,
      },
      open,
    );
    if (fromCopy.type !== "thread.fork") throw new Error("Expected fork");
    expect(open).toHaveBeenCalledWith({ runnerId, runId, bindingGeneration }, expect.any(String));
    expect(
      await f.database
        .selectFrom("threads")
        .select(["title", "folder"])
        .where("id", "=", fromCopy.threadId)
        .executeTakeFirst(),
    ).toEqual({
      title: copy.title + " fork",
      folder: expect.stringMatching(/^Forks\/try-/u),
    });

    await f.database
      .updateTable("threads")
      .set({ folder: "/elsewhere/project" })
      .where("id", "=", threadId)
      .execute();
    open.mockClear();
    const outside = await changeTaskHistory(
      f.database,
      userId,
      { ...command, idempotencyKey: "outside" },
      open,
    );
    if (outside.type !== "thread.fork") throw new Error("Expected fork");
    expect(open).not.toHaveBeenCalled();
    const info = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, userId, outside.threadId),
    );
    expect(info?.forkedFrom?.chatOnly).toContain("outside Agent home");
    await f.database
      .updateTable("threads")
      .set({ folder: "C:\\Users\\person\\scores" })
      .where("id", "=", threadId)
      .execute();
    const unsupported = await changeTaskHistory(
      f.database,
      userId,
      { ...command, idempotencyKey: "unsupported" },
      async () => ({ reason: "unavailable" }),
    );
    if (unsupported.type !== "thread.fork") throw new Error("Expected fork");
    const windows = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, userId, unsupported.threadId),
    );
    expect(windows?.forkedFrom?.chatOnly).toContain("can’t");
    const { agentHomePath } = await f.database
      .selectFrom("personalSettings")
      .select("agentHomePath")
      .where("ownerId", "=", userId)
      .executeTakeFirstOrThrow();
    await f.database
      .updateTable("threads")
      .set({ folder: agentHomePath + "/." })
      .where("id", "=", threadId)
      .execute();
    const root = await changeTaskHistory(
      f.database,
      userId,
      { ...command, idempotencyKey: "root" },
      open,
    );
    if (root.type !== "thread.fork") throw new Error("Expected fork");
    const noFolder = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, userId, root.threadId),
    );
    expect(noFolder?.forkedFrom?.chatOnly).toContain("subfolder");
    await f.database
      .updateTable("threads")
      .set({ folder: "scores" })
      .where("id", "=", threadId)
      .execute();
    await f.database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", copy.id)
      .execute();
    const third = await f.database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", fromCopy.threadId)
      .executeTakeFirstOrThrow();
    const fourth = await changeTaskHistory(
      f.database,
      userId,
      {
        ...command,
        idempotencyKey: "fourth",
        threadId: third.id,
        messageId: third.forkedFrom!.copyMessageId!,
      },
      open,
    );
    if (fourth.type !== "thread.fork") throw new Error("Expected fork");
    expect(open).toHaveBeenCalledWith({ runnerId, runId, bindingGeneration }, expect.any(String));
    await f.enablePersonalRemoteAccess();
    const elsewhere = createId("environment");
    await enrollTestRunner(f.store, {
      allowedModules: personalComputerGrant,
      initialAccess: { use: true, agents: true, files: true, apps: true, browser: true },
      createdBy: userId,
      environmentId: elsewhere,
      runnerId: createId("runner"),
      runnerKind: "local",
      name: "Other computer",
      tokenSuffix: "other-computer",
    });
    const account = await f.store.createHarnessInstance({
      environmentId: elsewhere,
      config: {},
      name: "Same engine there",
      driverKind: HarnessIdSchema.parse(task.harnessInstance.driverKind),
      stateKind: "isolated",
    });
    await f.database
      .updateTable("threads")
      .set({ environmentId: elsewhere, harnessInstanceId: account.id })
      .where("id", "=", third.id)
      .execute();
    open.mockClear();
    const moved = await changeTaskHistory(
      f.database,
      userId,
      {
        ...command,
        idempotencyKey: "elsewhere",
        threadId: third.id,
        messageId: third.forkedFrom!.copyMessageId!,
      },
      open,
    );
    if (moved.type !== "thread.fork") throw new Error("Expected fork");
    expect(open).not.toHaveBeenCalled();
    const chat = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, userId, moved.threadId),
    );
    expect(chat?.forkedFrom?.chatOnly).toContain("another computer");
    // Authority changes while the Runner is opening the files. The transaction must
    // read the source again instead of attaching the copy to a different task.
    await expect(
      changeTaskHistory(f.database, userId, { ...command, idempotencyKey: "moved" }, async () => {
        await f.database
          .updateTable("threads")
          .set({ folder: "moved" })
          .where("id", "=", threadId)
          .execute();
        return { copied: true };
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
  it("forks only through the chosen message, once, without the original work", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("branch");
    const [hit] = await searchTaskMessages(f.database, task.userId, "Fixture");
    const fork = () =>
      changeTaskHistory(f.database, task.userId, {
        type: "thread.fork",
        threadId: task.threadId,
        messageId: hit!.messageId,
        idempotencyKey: "fork",
      });
    await expect(fork()).rejects.toThrow("Wait for this reply");
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerId: task.runnerId,
      runnerBootId: task.runnerBootId,
      event: pendingEvent({
        environmentId: task.environmentId,
        threadId: task.threadId,
        runId: task.runId,
        bindingGeneration: task.bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });
    const [first, replay] = await Promise.all([fork(), fork()]);
    expect(first).toEqual(replay);
    if (first.type !== "thread.fork") throw new Error("Expected fork");
    expect(first.threadId).not.toBe(task.threadId);
    const copy = await f.database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", first.threadId)
      .executeTakeFirstOrThrow();
    expect(copy).toMatchObject({
      lineageRootThreadId: first.threadId,
      originConnectionId: null,
      accessMode: task.thread.accessMode,
      parentThreadId: null,
      backgroundWork: null,
      environmentId: task.environmentId,
      harnessInstanceId: task.harnessInstance.id,
      modelSelection: task.thread.modelSelection,
      forkedFrom: { threadId: task.threadId },
    });
    expect(
      await f.database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", copy.id)
        .execute(),
    ).toEqual([]);
    expect(
      await f.database.selectFrom("runs").select("id").where("threadId", "=", copy.id).execute(),
    ).toEqual([]);
    expect(
      (await searchTaskMessages(f.database, task.userId, "Fixture")).filter(
        (hit) => hit.threadId === copy.id,
      ),
    ).toHaveLength(1);
    const queued = await f.store.enqueueThreadInput({
      threadId: copy.id,
      requestedBy: task.userId,
      content: [{ type: "text", text: "continue" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "continue",
    });
    await f.store.claimCommand(queued.command!.id, "fixture");
    const claimed = await f.database
      .selectFrom("runs")
      .select(["initialContext", "providerSessionId"])
      .where("id", "=", queued.run!.id)
      .executeTakeFirstOrThrow();
    const [copied] = await f.database
      .selectFrom("messages")
      .select("id")
      .where("threadId", "=", copy.id)
      .orderBy("sequence")
      .execute();
    expect(claimed.initialContext?.messageIds).toEqual([copied!.id]);
    const original = await f.database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", task.runId)
      .executeTakeFirstOrThrow();
    expect(claimed.providerSessionId).not.toBe(original.providerSessionId);
  });
  it("finds a task by its name, at its newest message, for its owner alone", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("named");
    await f.database
      .updateTable("threads")
      .set({ title: "Compare the Printer 100%_offers" })
      .where("id", "=", task.threadId)
      .execute();
    const named = async (query: string, owner = task.userId) =>
      (await searchTaskMessages(f.database, owner, query)).filter((hit) => hit.byTitle);
    const [hit, ...more] = await named("printer comp");
    expect(more).toEqual([]);
    expect(hit).toMatchObject({
      threadId: task.threadId,
      title: "Compare the Printer 100%_offers",
      excerpt: expect.stringContaining("Fixture"),
    });
    expect(await named("0%_off")).toHaveLength(1);
    expect(await named("printer garden")).toEqual([]);
    await expect(named("printer", createId("user"))).rejects.toThrow();
  });
  it("refuses to fork a task that a chat or another agent takes part in", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("shared");
    const [hit] = await searchTaskMessages(f.database, task.userId, "Fixture");
    const id = createId("agentConnection");
    await f.database
      .insertInto("agentConnections")
      .values({
        id,
        userId: task.userId,
        label: "Other agent",
        clientName: "other",
        clientFingerprint: null,
        credential: "oauth",
        accessMode: "full-access",
        consentVersion: 2,
        grant: jsonValue({ scope: "everything" }),
        resource: "https://example.test/mcp",
        connectedAt: new Date(),
        createdAt: new Date(),
        lastUsedAt: null,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .execute();
    await f.database
      .updateTable("threadInputs")
      .set({ connectionId: id })
      .where("threadId", "=", task.threadId)
      .execute();
    await expect(
      changeTaskHistory(f.database, task.userId, {
        type: "thread.fork",
        threadId: task.threadId,
        messageId: hit!.messageId,
        idempotencyKey: "fork",
      }),
    ).rejects.toThrow("can’t be forked");
  });
  it("uses an exact terminal checkpoint only for a fork ending on the agent reply", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("checkpoint");
    const messageId = createId("message");
    const { environmentId, runnerId, runnerBootId, threadId, runId, bindingGeneration } = task;
    const event = { environmentId, threadId, runId, bindingGeneration };
    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        ...event,
        ordinal: 1,
        type: "assistant.message",
        data: { messageId, content: [{ type: "text", text: "Ready" }] },
      }),
    });
    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        ...event,
        ordinal: 2,
        type: "run.completed",
        data: { status: "completed", nativeTurnId: "checkpoint" },
      }),
    });
    const fork = await changeTaskHistory(f.database, task.userId, {
      type: "thread.fork",
      threadId,
      messageId,
      idempotencyKey: "fork",
    });
    if (fork.type !== "thread.fork") throw new Error("Expected a fork");
    const next = await f.store.enqueueThreadInput({
      requestedBy: task.userId,
      threadId: fork.threadId,
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "next",
      content: [{ type: "text", text: "continue" }],
    });
    await f.store.claimCommand(next.command!.id, "fixture");
    const binding = await f.store.acquireExecutionBinding({
      runnerId,
      runnerBootId,
      threadId: fork.threadId,
      runId: next.run!.id,
      harnessInstanceId: task.harnessInstance.id,
      bindingLeaseExpiresAt: new Date(Date.now() + 60000),
      continuationIdentity: testContinuationIdentity,
      leaseTokenHash: "next",
    });
    expect(binding.providerSessionReference).toBeNull();
    expect(binding.nativeFork).toEqual({ reference: "fixture:" + threadId, turnId: "checkpoint" });
  });
  it("refuses a live reply, fences stale clients and replays the restored prompt once", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("rewind");
    const [hit] = await searchTaskMessages(f.database, task.userId, "Fixture");
    const revision = async () =>
      SequenceSchema.parse(
        (
          await f.database
            .selectFrom("threads")
            .select("revision")
            .where("id", "=", task.threadId)
            .executeTakeFirstOrThrow()
        ).revision,
      );
    const edit = (
      expectedRevision: Awaited<ReturnType<typeof revision>>,
      idempotencyKey = "rewind",
    ) =>
      changeTaskHistory(f.database, task.userId, {
        type: "thread.rewind",
        threadId: task.threadId,
        messageId: hit!.messageId,
        idempotencyKey,
        expectedRevision,
      });
    const stale = await revision();
    await expect(edit(stale)).rejects.toThrow("Stop the current reply");
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerId: task.runnerId,
      runnerBootId: task.runnerBootId,
      event: pendingEvent({
        environmentId: task.environmentId,
        threadId: task.threadId,
        runId: task.runId,
        bindingGeneration: task.bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });
    await expect(edit(stale)).rejects.toThrow("task changed");
    const report = (sequence: number) =>
      recordBackgroundWork(
        f.database,
        { environmentIds: [task.environmentId], runnerBootId: task.runnerBootId },
        {
          threadId: task.threadId,
          sequence,
          items: sequence === 1 ? [{ kind: "command", id: "dev", label: "dev server" }] : [],
        },
      );
    await report(1);
    await expect(edit(await revision())).rejects.toThrow("work left running");
    await report(2);
    await f.database
      .updateTable("threads")
      .set({
        taskList: jsonValue({ sessionId: null, steps: [{ text: "Old step", status: "pending" }] }),
      })
      .where("id", "=", task.threadId)
      .execute();
    const head = await revision();
    const result = await edit(head);
    expect(result).toMatchObject({ content: [{ text: "Fixture input" }] });
    expect(await edit(head)).toEqual(result);
    await expect(edit(head, "second-device")).rejects.toMatchObject({ code: "not_found" });
    expect(await searchTaskMessages(f.database, task.userId, "Fixture")).toEqual([]);
    expect(
      await f.database
        .selectFrom("providerSessions")
        .select("id")
        .where("threadId", "=", task.threadId)
        .where("active", "=", true)
        .execute(),
    ).toEqual([]);
    // The to-do list and the fill of the conversation taken back leave with it.
    const shown = await commitPersonalMutation(f.database, (tx) =>
      detailThreadValue(tx, task.userId, task.threadId),
    );
    expect(shown?.taskList).toBeUndefined();
    expect(shown?.context).toBeUndefined();
  });
  it("keeps only the earlier turn when the person resends a later prompt", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("earlier");
    const { environmentId, runnerId, threadId, runnerBootId, userId } = task;
    const complete = async ({
      runId,
      bindingGeneration,
    }: Pick<typeof task, "runId" | "bindingGeneration">) =>
      f.store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId,
        event: pendingEvent({
          runId,
          bindingGeneration,
          threadId,
          environmentId,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
    const send = (text: string) =>
      f.enqueueHumanTrigger({
        threadId,
        requestedBy: userId,
        content: [{ type: "text", text }],
        idempotencyKey: text,
      });
    await complete(task);
    const second = await send("discarded");
    await complete(await startPersonalQueuedRunFixture(f.store, second.run.id));
    const [hit] = await searchTaskMessages(f.database, userId, "discarded");
    const { revision } = await f.database
      .selectFrom("threads")
      .select("revision")
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    await changeTaskHistory(f.database, userId, {
      type: "thread.rewind",
      threadId,
      messageId: hit!.messageId,
      expectedRevision: SequenceSchema.parse(revision),
      idempotencyKey: "edit",
    });
    const revised = await send("replacement");
    await f.store.claimCommand(revised.command.id, "fixture");
    const { initialContext } = await f.database
      .selectFrom("runs")
      .select("initialContext")
      .where("id", "=", revised.run.id)
      .executeTakeFirstOrThrow();
    const [first] = await searchTaskMessages(f.database, userId, "Fixture");
    expect(initialContext?.messageIds).toEqual([first!.messageId]);
    expect(await searchTaskMessages(f.database, userId, "discarded")).toEqual([]);
  });
  it("keeps a file for its author and for a copy, but not for later runs of the edited task", async ({
    storeFixture: f,
  }) => {
    const { userId, threadId, runnerId, environmentId } = await f.createRunFixture("file");
    const files = new AttachmentStore(f.database);
    const metadata = { name: "draft.txt", mediaType: "text/plain", sizeBytes: 5 };
    const reserved = await files.reserve({
      ...metadata,
      uploaderId: userId,
      idempotencyKey: "draft",
    });
    await files.complete({
      attachmentId: reserved.id,
      uploaderId: userId,
      install: async () => {},
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    const content = [
      { type: "text" as const, text: "readfile" },
      { ...metadata, artifactId: reserved.id, type: "artifact" as const },
    ];
    const send = (idempotencyKey: string) =>
      f.enqueueHumanTrigger({ threadId, requestedBy: userId, content, idempotencyKey });
    const original = await send("ask");
    const { runId, bindingGeneration, runnerBootId } = await startPersonalQueuedRunFixture(
      f.store,
      original.run.id,
    );
    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId,
        bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });
    const [hit] = await searchTaskMessages(f.database, userId, "readfile");
    const fork = await changeTaskHistory(f.database, userId, {
      type: "thread.fork",
      threadId,
      messageId: hit!.messageId,
      idempotencyKey: "fork",
    });
    if (fork.type !== "thread.fork") throw new Error("Expected a fork");
    const { revision } = await f.database
      .selectFrom("threads")
      .select("revision")
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    const result = await changeTaskHistory(f.database, userId, {
      type: "thread.rewind",
      threadId,
      messageId: hit!.messageId,
      expectedRevision: SequenceSchema.parse(revision),
      idempotencyKey: "edit",
    });
    expect(result).toMatchObject({ content });
    await expect(
      files.getForRun({ attachmentId: reserved.id, threadId, runId }),
    ).rejects.toMatchObject({ code: "not_found" });
    const next = await send("resend");
    await startPersonalQueuedRunFixture(f.store, next.run.id);
    const resent = { attachmentId: reserved.id, threadId, runId: next.run.id };
    expect(await files.getForRun(resent)).toMatchObject({ id: reserved.id });
    const copied = await f.enqueueHumanTrigger({
      threadId: fork.threadId,
      requestedBy: userId,
      content: [{ type: "text", text: "continue" }],
      idempotencyKey: "continue",
    });
    const inFork = { threadId: fork.threadId, runId: copied.run.id };
    expect(await files.listForRun({ ...inFork, after: null, limit: 10 })).toMatchObject([
      { id: reserved.id },
    ]);
    const other = await f.createRunFixture("other");
    await expect(files.getForRun({ ...resent, threadId: other.threadId })).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("marks a task unread, honors visits and wakes a reminder once after a restart", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("remind");
    const threadId = task.threadId;
    const read = () =>
      f.database
        .selectFrom("threads")
        .select(["markedUnreadAt", "snoozedUntil"])
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow();
    const count = async () =>
      (
        await f.database
          .selectFrom("clientSyncState")
          .select("unreadTaskCount")
          .executeTakeFirstOrThrow()
      ).unreadTaskCount;
    const mark = () =>
      changeTaskHistory(f.database, task.userId, {
        type: "thread.markUnread",
        threadId,
        idempotencyKey: "mark",
      });
    await mark();
    expect(await count()).toBe(1);
    await f.store.recordThreadVisit({
      threadId,
      userId: task.userId,
      visitedAt: (await read()).markedUnreadAt!.toISOString(),
    });
    await mark();
    expect(await count()).toBe(0);
    const until = new Date(Date.now() + 3600000);
    await changeTaskHistory(f.database, task.userId, {
      type: "thread.reminder",
      threadId,
      idempotencyKey: "remind",
      until: until.toISOString(),
    });
    expect((await read()).snoozedUntil).toEqual(until);
    expect(await wakeTaskReminders(f.database, new Date())).toBe(0);
    expect(await wakeTaskReminders(f.database, until)).toBe(1);
    expect(await wakeTaskReminders(f.database, until)).toBe(0);
    expect(await read()).toEqual({ markedUnreadAt: until, snoozedUntil: null });
    expect(await count()).toBe(1);
  });
  it("keeps ordinary completions snoozed but wakes a new question", async ({ storeFixture: f }) => {
    const task = await f.startRunFixture("normal");
    const { environmentId, threadId, runnerId, runnerBootId, runId, bindingGeneration, userId } =
      task;
    const until = new Date(Date.now() + 3600000);
    const snooze = async (id: string) =>
      changeTaskHistory(f.database, userId, {
        type: "thread.reminder",
        threadId: task.threadId,
        until: until.toISOString(),
        idempotencyKey: id,
      });
    await snooze("later");
    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId,
        bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });
    expect(
      (
        await f.database
          .selectFrom("threads")
          .select("snoozedUntil")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow()
      ).snoozedUntil,
    ).toEqual(until);
    const asking = await f.startRunFixture("ask");
    await changeTaskHistory(f.database, userId, {
      type: "thread.reminder",
      threadId: asking.threadId,
      until: until.toISOString(),
      idempotencyKey: "ask-later",
    });
    await f.openLiveRequest(asking, createId("request"));
    expect(
      (
        await f.database
          .selectFrom("threads")
          .select("snoozedUntil")
          .where("id", "=", asking.threadId)
          .executeTakeFirstOrThrow()
      ).snoozedUntil,
    ).toBeNull();
  });
  it("rewinds in transcript order when the person reordered two waiting prompts", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("reordered");
    const { threadId, userId, runnerId, runnerBootId, environmentId } = task;
    const caller = { requestedBy: userId, threadId };
    const enqueue = (text: string) =>
      f.store.enqueueThreadInput({
        ...caller,
        source: { kind: "human" },
        policy: "queue",
        content: [{ type: "text", text }],
        idempotencyKey: text,
      });
    const later = await enqueue("discardthis");
    const earlier = await enqueue("keepthis");
    await f.store.moveThreadInput({
      ...caller,
      messageId: earlier.message.id,
      beforeMessageId: later.message.id,
      idempotencyKey: "move",
    });
    const end = ({ runId, bindingGeneration }: Pick<typeof task, "runId" | "bindingGeneration">) =>
      f.store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId,
        event: pendingEvent({
          environmentId,
          threadId,
          runId,
          bindingGeneration,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
    await end(task);
    for (let i = 0; i < 2; i++) {
      const queued = await f.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", threadId)
        .where("status", "=", "queued")
        .executeTakeFirst();
      if (!queued) break;
      await end(await startPersonalQueuedRunFixture(f.store, queued.id));
    }
    const { revision } = await f.database
      .selectFrom("threads")
      .select("revision")
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    await changeTaskHistory(f.database, userId, {
      type: "thread.rewind",
      threadId,
      messageId: later.message.id,
      expectedRevision: SequenceSchema.parse(revision),
      idempotencyKey: "edit",
    });
    expect(await searchTaskMessages(f.database, userId, "keepthis")).toHaveLength(1);
    expect(await searchTaskMessages(f.database, userId, "discardthis")).toEqual([]);
  });
  it("searches what was said, excluding waiting messages and other viewers", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("search");
    const threadId = task.threadId;
    await f.store.enqueueThreadInput({
      threadId,
      requestedBy: task.userId,
      content: [{ type: "text", text: "Fixture waiting" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "waiting",
    });
    expect(await searchTaskMessages(f.database, task.userId, "FIXTURE")).toMatchObject([
      { threadId, excerpt: "Fixture input" },
    ]);
    await expect(searchTaskMessages(f.database, createId("user"), "fixture")).rejects.toMatchObject(
      { code: "forbidden" },
    );
  });
});
