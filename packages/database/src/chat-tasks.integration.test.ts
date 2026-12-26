import { createHash, randomUUID } from "node:crypto";
import {
  createId,
  harnessUsageLimitFailureCode,
  type RunFailure,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { NotificationStore, type NotificationTransition } from "./notification-store.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { readTranscriptPage } from "./personal-sync-store.js";
import { readPersonalTaskPage } from "./personal-task-store.js";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { threadIsQuiet } from "./quiet-tasks.js";
import { recordThreadVisit } from "./thread-visits.js";

describeStore("chat tasks", (it) => {
  /** A chat the person began, whose first reply they have read. */
  async function openChat(f: StoreFixture) {
    const task = await f.startRunFixture("chat");
    type Started = { readonly runId: RunId; readonly bindingGeneration: number };
    const emit = async (
      run: Started,
      runnerBootId: string,
      event: Pick<Parameters<typeof pendingEvent>[0], "type" | "data">,
    ) => {
      const { nextRunnerOrdinal: ordinal } = await f.database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", run.runId)
        .executeTakeFirstOrThrow();
      await f.store.commitRunnerEvent({
        environmentId: task.environmentId,
        runnerId: task.runnerId,
        runnerBootId,
        event: pendingEvent({
          environmentId: task.environmentId,
          threadId: task.threadId,
          runId: run.runId,
          bindingGeneration: run.bindingGeneration,
          ordinal,
          ...event,
        } as Parameters<typeof pendingEvent>[0]),
      });
    };
    const finish = (run: Started, runnerBootId: string, failure?: Partial<RunFailure>) =>
      emit(
        run,
        runnerBootId,
        failure
          ? {
              type: "run.failed",
              data: {
                code: "failed",
                message: "It broke",
                retryable: false,
                status: "failed",
                ...failure,
              },
            }
          : { type: "run.completed", data: { status: "completed" } },
      );
    await finish(task, task.runnerBootId);
    await f.store.setThreadChat({
      threadId: task.threadId,
      requestedBy: task.userId,
      chat: true,
      idempotencyKey: "chat",
    });
    await recordThreadVisit(f.database, {
      threadId: task.threadId,
      userId: task.userId,
      visitedAt: new Date().toISOString(),
    });
    const thread = async () => (await f.store.getThreadForOwner(task.threadId, task.userId))!;
    const unread = async () =>
      (
        await f.database
          .selectFrom("clientSyncState")
          .select("unreadTaskCount")
          .executeTakeFirstOrThrow()
      ).unreadTaskCount;
    /** The chat's own automation sends it something to look at. */
    const wake = async (key: string) => {
      const occurrence = await f.startTriggerOccurrence(task, key);
      return f.store.enqueueThreadInput({
        content: [{ type: "text", text: `Look around ${key}` }],
        idempotencyKey: key,
        policy: "queue",
        requestedBy: task.userId,
        source: { kind: "trigger", occurrenceId: occurrence.id },
        threadId: task.threadId,
      });
    };
    /** A Run of its own, which nobody wrote in. */
    const ownRun = async (key: string) =>
      startPersonalQueuedRunFixture(f.store, (await wake(key)).run!.id, key);
    /** The chat's Runs, first to last. */
    const runs = () =>
      f.database
        .selectFrom("runs")
        .select(["id", "status", "personWaited"])
        .where("threadId", "=", task.threadId)
        .orderBy("runOrdinal")
        .execute();
    /** What the end of a Run alerts the person of. */
    const alerts = (runId: RunId, outcome: "completed" | "failed") =>
      new NotificationStore(f.database).decide({
        type: "runFinished",
        attemptId: null,
        bindingGeneration: null,
        outcome,
        runId,
        threadId: task.threadId,
      });
    const say = (run: Awaited<ReturnType<typeof ownRun>>, message: string) =>
      f.store.publishPersonMessage({
        admission: {
          action: "person.message",
          bindingGeneration: run.bindingGeneration,
          environmentId: task.environmentId,
          requestFingerprint: createHash("sha256").update(message).digest("hex"),
          requestId: randomUUID(),
          requestedBy: task.userId,
          runId: run.runId,
          runnerBootId: run.runnerBootId,
          runnerId: task.runnerId,
          sourceThreadId: task.threadId,
        },
        message,
      });
    /** The person's message, sent as the apps send it: it joins the Run under way when it can. */
    const write = async (text: string, joins?: Started & { readonly runnerBootId: string }) => {
      const sent = await f.store.enqueueThreadInput({
        content: [{ type: "text", text }],
        idempotencyKey: text,
        policy: "auto",
        requestedBy: task.userId,
        source: { kind: "human" },
        threadId: task.threadId,
      });
      expect(sent.disposition).toBe(joins ? "steering" : "run-queued");
      if (joins) {
        await f.store.claimCommand(sent.command!.id, text);
        await emit(joins, joins.runnerBootId, {
          type: "message.injected",
          data: { messageId: sent.message.id },
        });
      }
      return sent;
    };
    const visit = () =>
      recordThreadVisit(f.database, {
        threadId: task.threadId,
        userId: task.userId,
        visitedAt: new Date().toISOString(),
      });
    /** Whether the person waits for the Run under way, as the row its apps hold last heard. */
    const waiting = async () => {
      const { payload } = await f.database
        .selectFrom("clientChanges")
        .select("payload")
        .where("scopeKey", "=", "shell")
        .where("entityKind", "=", "task")
        .where("entityId", "=", task.threadId)
        .orderBy("sequence", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      const { tasks } = await readPersonalTaskPage(f.database, {
        viewerId: task.userId,
        window: "active",
      });
      const row = tasks.find(({ id }) => id === task.threadId);
      expect(payload).toMatchObject({ personWaiting: row?.personWaiting });
      return row?.personWaiting;
    };
    /** What the conversation shows of it (`view: "chat"`), oldest first. */
    const said = async () => {
      const page = await readTranscriptPage(f.database, {
        viewerId: task.userId,
        scope: { kind: "thread", threadId: task.threadId },
        view: "chat",
      });
      if (page.kind !== "page") throw new Error("Expected a page");
      return page.items.flatMap((item) => (item.kind === "message" ? [item.text] : []));
    };
    return {
      alerts,
      emit,
      finish,
      ownRun,
      runs,
      said,
      say,
      task,
      thread,
      unread,
      visit,
      waiting,
      wake,
      write,
    };
  }

  it("keeps a Run nobody wrote in quiet, says what it sent, and says when one fails", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const read = (await chat.thread()).latestRunCompletedAt;
    expect(read).not.toBeNull();
    expect(await chat.unread()).toBe(0);

    // Under way or over, its own Run is no news, and hides nothing the person was told before.
    const quiet = await chat.ownRun("quiet");
    expect((await chat.thread()).latestRunCompletedAt).toBe(read);
    await chat.finish(quiet, "quiet");
    expect((await chat.thread()).latestRunCompletedAt).toBe(read);
    expect(await chat.unread()).toBe(0);

    const spoke = await chat.ownRun("spoke");
    const { message } = await chat.say(spoke, "Your flight moved to 6.");
    await chat.finish(spoke, "spoke");
    expect(await chat.unread()).toBe(1);
    const decided = await new NotificationStore(f.database).decide({
      type: "replyPublished",
      addressedToUserId: chat.task.userId,
      messageId: message.id,
      runId: spoke.runId,
      threadId: chat.task.threadId,
    });
    expect(decided).toMatchObject([
      { view: { kind: "reply-published", body: "Your flight moved to 6." } },
    ]);
    // Its own words to itself, the Run's reply, alert nobody.
    const notifications = new NotificationStore(f.database);
    await f.database
      .updateTable("messages")
      .set({ addressedToUserId: null })
      .where("id", "=", message.id)
      .execute();
    const reply = {
      type: "replyPublished" as const,
      messageId: message.id,
      runId: spoke.runId,
      threadId: chat.task.threadId,
    };
    expect(await notifications.decide(reply)).toEqual([]);
    await f.database.updateTable("threads").set({ chat: false }).execute();
    expect(await notifications.decide(reply)).toHaveLength(1);
    await f.database.updateTable("threads").set({ chat: true }).execute();
    await recordThreadVisit(f.database, {
      threadId: chat.task.threadId,
      userId: chat.task.userId,
      visitedAt: new Date().toISOString(),
    });
    expect(await chat.unread()).toBe(0);

    await chat.finish(await chat.ownRun("broke"), "broke", {});
    expect(await chat.unread()).toBe(1);
  });

  /** Work a chat hands out, and what the person hears of the Runs it comes back in. */
  function handsOut(f: StoreFixture, chat: Awaited<ReturnType<typeof openChat>>) {
    type Run = Awaited<ReturnType<typeof chat.ownRun>>;
    const asked = async (text: string) =>
      startPersonalQueuedRunFixture(f.store, (await chat.write(text)).run!.id, text);
    const handOut = (from: Run, key: string) =>
      f.store.delegateThread({
        accessMode: "auto",
        createdBy: chat.task.userId,
        environmentId: chat.task.environmentId,
        harnessInstanceId: chat.task.harnessInstance.id,
        idempotencyKey: key,
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: from.runId, parentThreadId: chat.task.threadId },
        task: [{ type: "text", text: key }],
        title: key,
      });
    type Work = Awaited<ReturnType<typeof handOut>>;
    const end = async (run: Run) => {
      await chat.finish(run, run.runnerBootId);
      await chat.visit();
    };
    /** Does the work, and leaves its result with the chat. */
    const comesBack = async (work: Work) => {
      await f.runDelegatedTurn(chat.task, work.run, {
        end: "completed",
        replies: ["Supplier B is cheapest."],
        suffix: work.thread.title,
      });
      await f.store.drainAssignmentReturn(work.assignment.id);
    };
    /** The Run a result started. */
    const answers = async (key: string) => {
      const result = (await chat.runs()).at(-1)!;
      expect(result.status).toBe("queued");
      return startPersonalQueuedRunFixture(f.store, result.id, key);
    };
    /** The Run under way takes what a result left it. */
    const takes = async (run: Run, work: Work) => {
      const { messageId, steerCommandId } = await f.database
        .selectFrom("threadInputs")
        .innerJoin("delegations", "delegations.resultMessageId", "threadInputs.messageId")
        .select(["threadInputs.messageId", "threadInputs.steerCommandId"])
        .where("delegations.id", "=", work.assignment.id)
        .executeTakeFirstOrThrow();
      await f.store.claimCommand(steerCommandId!, `takes-${messageId}`);
      await chat.emit(run, run.runnerBootId, { type: "message.injected", data: { messageId } });
    };
    /** What the person hears of a Run that says one thing and ends. */
    const heard = async (run: Run) => {
      await chat.emit(run, run.runnerBootId, {
        type: "assistant.message",
        data: {
          messageId: createId("message"),
          content: [{ type: "text", text: "Order from supplier B?" }],
        },
      });
      await chat.finish(run, run.runnerBootId);
      const alerts = (await chat.alerts(run.runId, "completed")).map(({ view }) => view.body);
      const unread = await chat.unread();
      await chat.visit();
      return { alerts, unread };
    };
    return { answers, asked, comesBack, end, handOut, heard, takes };
  }
  const told = { alerts: ["Order from supplier B?"], unread: 1 };
  const quiet = { alerts: [], unread: 0 };

  it("answers for the work it handed out while the person waited, and keeps its own to itself", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const { answers, asked, comesBack, end, handOut, heard, takes } = handsOut(f, chat);

    const first = await asked("clay");
    const clay = await handOut(first, "clay-work");
    await end(first);
    await comesBack(clay);
    expect(await heard(await answers("clay-answer"))).toEqual(told);

    // The result finds a Run of its own under way, and joins it.
    const second = await asked("glaze");
    const glaze = await handOut(second, "glaze-work");
    await end(second);
    const wake = await chat.ownRun("wake");
    await comesBack(glaze);
    await takes(wake, glaze);
    expect(await heard(wake)).toEqual(told);

    const own = await chat.ownRun("own");
    const chore = await handOut(own, "own-work");
    await end(own);
    await comesBack(chore);
    expect(await heard(await answers("own-answer"))).toEqual(quiet);
  });

  it("alerts once for all it handed out together, and not for what Stop ended", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const { answers, asked, comesBack, end, handOut, heard } = handsOut(f, chat);
    const ask = await asked("suppliers");
    const works = [await handOut(ask, "supplier-a"), await handOut(ask, "supplier-b")] as const;
    await end(ask);
    await comesBack(works[0]);
    // It is there to read, without a push for each.
    expect(await heard(await answers("one"))).toEqual({ alerts: [], unread: 1 });
    await comesBack(works[1]);
    expect(await heard(await answers("both"))).toEqual(told);

    const dropped = await asked("kiln");
    const work = await handOut(dropped, "kiln-work");
    await end(dropped);
    const stop = {
      type: "thread.stop" as const,
      idempotencyKey: "stop",
      threadId: chat.task.threadId,
      requestedBy: chat.task.userId,
      subject: { kind: "person" as const },
      authoritySource: { kind: "user-session" as const, userId: chat.task.userId },
    };
    const { threadIds } = await f.store.taskStopScope(stop);
    await f.store.stopTask(stop, new Set(threadIds));
    await f.store.drainAssignmentReturn(work.assignment.id);
    await chat.visit();
    // Its next wake is told of the stopped work, and is still its own.
    expect(await heard(await chat.ownRun("after-stop"))).toEqual(quiet);
  });

  it("is news when the person wrote in the Run, and in a task that is no chat", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    expect(await chat.waiting()).toBe(false);
    const joined = await chat.ownRun("joined");
    expect(await chat.waiting()).toBe(false);
    // The person's message joins the Run the automation began, and they wait for it from then on.
    await chat.write("What time is dinner?", joined);
    expect(await chat.waiting()).toBe(true);
    expect(await chat.said()).toContain("What time is dinner?");
    // Answered, with something left running: they wait again when it has more to say.
    for (const phase of ["background", "turn"] as const) {
      await chat.emit(joined, "joined", { type: "run.phase", data: { phase } });
      expect(await chat.waiting(), phase).toBe(phase === "turn");
    }
    await chat.finish(joined, "joined");
    expect(await chat.waiting()).toBe(false);
    expect(await chat.unread()).toBe(1);
    await chat.visit();
    await chat.finish(await chat.ownRun("quiet"), "quiet");
    expect(await chat.unread()).toBe(0);
    // As an ordinary task again, what it did on its own is news like any task's.
    const back = await f.store.setThreadChat({
      threadId: chat.task.threadId,
      requestedBy: chat.task.userId,
      chat: false,
      idempotencyKey: "task",
    });
    expect(back.thread.chat).toBe(false);
    expect(await chat.unread()).toBe(1);
  });

  /** What a Run says turn by turn while its work goes on in the background, and what is heard of it. */
  async function speaks(f: StoreFixture, chat: Awaited<ReturnType<typeof openChat>>) {
    const announced: NotificationTransition[] = [];
    f.store.onPersonMessageReady((message) => void announced.push(message));
    return (run: Awaited<ReturnType<typeof chat.ownRun>>, boot: string) => ({
      says: async (...texts: string[]) => {
        for (const text of texts)
          await chat.emit(run, boot, {
            type: "assistant.message",
            data: { messageId: createId("message"), content: [{ type: "text", text }] },
          });
      },
      goes: (phase: "background" | "turn", holdsCompletion = true) =>
        chat.emit(run, boot, { type: "run.phase", data: { phase, holdsCompletion } }),
      ends: async () => {
        await chat.finish(run, boot);
        return (await chat.alerts(run.runId, "completed")).map(({ view }) => view.body);
      },
      /**
       * What the person was told as messages, what is unread, and what alerted them since; then
       * they read it, or not.
       */
      heard: async (reads = true) => {
        const told = await f.database
          .selectFrom("transcriptItems")
          .innerJoin("messages", "messages.id", "transcriptItems.messageId")
          .select("messages.content")
          .where("messages.runId", "=", run.runId)
          .where(sql<boolean>`view->>'direct' = 'true'`)
          .orderBy("transcriptItems.position")
          .execute();
        const pushed: string[] = [];
        for (const message of announced.splice(0))
          for (const { view } of await new NotificationStore(f.database).decide(message))
            pushed.push(view.body);
        const seen = {
          told: told.map(({ content }) => (content as readonly { text: string }[])[0]!.text),
          unread: await chat.unread(),
          pushed,
        };
        if (reads) await chat.visit();
        return seen;
      },
    });
  }

  it.for(["nothing more", "more", "much left open"] as const)(
    "says a turn's reply when the turn ends, once, though its Run goes on and ends with %s",
    async (ending, { storeFixture: f }) => {
      const chat = await openChat(f);
      const speaking = await speaks(f, chat);
      const { run } = await chat.write("Book dinner");
      const asked = await startPersonalQueuedRunFixture(f.store, run!.id, "asked");
      const { ends, goes, heard, says } = speaking(asked, "asked");
      await says("Let me look.", "I'm on it.");
      expect(await chat.unread()).toBe(0);
      await goes("background");
      const first = { told: ["I'm on it."], unread: 1, pushed: ["I'm on it."] };
      expect(await heard()).toEqual(first);
      expect(await chat.waiting()).toBe(false);
      // Still in the background, then at it again: it was said, and the person waits for the next.
      await goes("background", false);
      await goes("turn");
      expect(await chat.waiting()).toBe(true);
      expect(await heard()).toEqual({ ...first, unread: 0, pushed: [] });
      await says("Table for two at 8.");
      await goes("background");
      const both = { told: ["I'm on it.", "Table for two at 8."], unread: 1 };
      expect(await heard()).toEqual({ ...both, pushed: ["Table for two at 8."] });
      if (ending === "more") {
        await goes("turn");
        await says("They confirmed.");
      }
      // More than one commit can settle, so the Run's end is written down before it is done.
      if (ending === "much left open")
        for (let index = 0; index < 130; index += 1)
          await chat.emit(asked, "asked", {
            type: "tool.started",
            data: {
              callId: `call-${index}`,
              tool: { namespace: "claude", name: "Read" },
              arguments: {},
            },
          });
      expect(await ends()).toEqual(ending === "more" ? ["They confirmed."] : []);
      expect(await heard()).toEqual({ ...both, unread: ending === "more" ? 1 : 0, pushed: [] });
      if (ending !== "much left open")
        expect(await chat.said()).toEqual([
          "Fixture input",
          "Book dinner",
          "Let me look.",
          ...both.told,
          ...(ending === "more" ? ["They confirmed."] : []),
        ]);
      // The Run ended on its last words, told as a message or not: it is no Run without a reply.
      const reply = await f.database
        .selectFrom("runs")
        .innerJoin("messages", "messages.id", "runs.terminalReplyMessageId")
        .select("messages.content")
        .where("runs.id", "=", run!.id)
        .executeTakeFirst();
      expect(reply?.content).toEqual([
        { type: "text", text: ending === "more" ? "They confirmed." : "Table for two at 8." },
      ]);
    },
  );

  it("keeps a turn of its own Run to itself, also once the person's message joins it", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const speaking = await speaks(f, chat);
    const own = await chat.ownRun("own");
    const { ends, goes, heard, says } = speaking(own, "own");
    const nothing = { told: [], unread: 0, pushed: [] };
    await says("Nothing new in the mail.");
    await goes("background", false);
    expect(await heard()).toEqual(nothing);
    await chat.write("What time is dinner?", { ...own, runnerBootId: "own" });
    // It holds the Run for the message it has yet to answer.
    await goes("background");
    expect(await heard()).toEqual(nothing);
    await goes("turn");
    await says("At 8.");
    await goes("background");
    expect(await heard(false)).toEqual({ told: ["At 8."], unread: 1, pushed: ["At 8."] });
    // Not read yet, it is no news again when the Run ends on it.
    expect(await ends()).toEqual([]);
    expect(await heard()).toEqual({ told: ["At 8."], unread: 1, pushed: [] });
    expect(await chat.unread()).toBe(0);
    // What was said before the person joined is told apart by who wrote each message.
    const page = await readTranscriptPage(f.database, {
      viewerId: chat.task.userId,
      scope: { kind: "thread", threadId: chat.task.threadId },
      view: "chat",
    });
    if (page.kind !== "page") throw new Error("Expected a page");
    expect(
      page.items.flatMap((item) =>
        item.kind === "message" && item.runId === own.runId ? [[item.author?.kind, item.text]] : [],
      ),
    ).toEqual([
      ["trigger", "Look around own"],
      ["agent", "Nothing new in the mail."],
      ["human", "What time is dinner?"],
      ["agent", "At 8."],
    ]);
  });

  it("leaves the reply of an ordinary task to the end of its Run", async ({ storeFixture: f }) => {
    const chat = await openChat(f);
    await f.database.updateTable("threads").set({ chat: false }).execute();
    const speaking = await speaks(f, chat);
    const { run } = await chat.write("Book dinner");
    const { ends, goes, heard, says } = speaking(
      await startPersonalQueuedRunFixture(f.store, run!.id, "asked"),
      "asked",
    );
    await says("I'm on it.");
    await goes("background");
    expect(await heard()).toEqual({ told: [], unread: 0, pushed: [] });
    expect(await ends()).toEqual([]);
    expect(await chat.unread()).toBe(1);
  });

  it("says once that its own work keeps failing, until some of it succeeds", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const ownFailure = async (key: string, failure: Partial<RunFailure> = {}) => {
      const run = await chat.ownRun(key);
      await chat.finish(run, key, failure);
      const page = await readTranscriptPage(f.database, {
        viewerId: chat.task.userId,
        scope: { kind: "thread", threadId: chat.task.threadId },
        view: "chat",
      });
      if (page.kind !== "page") throw new Error("Expected a page");
      const seen = {
        alerts: (await chat.alerts(run.runId, "failed")).length,
        inChat: page.items.some((item) => item.kind === "run" && item.runId === run.runId),
        unread: await chat.unread(),
      };
      await chat.visit();
      return seen;
    };
    const news = { alerts: 1, inChat: true, unread: 1 };
    const nothing = { alerts: 0, inChat: false, unread: 0 };
    expect(await ownFailure("first")).toEqual(news);
    expect(await ownFailure("second")).toEqual(nothing);
    expect(await ownFailure("third")).toEqual(nothing);
    // Something else is wrong now.
    expect(await ownFailure("other", { code: "disk_full" })).toEqual(news);
    expect(await ownFailure("still", { code: "disk_full" })).toEqual(nothing);
    await chat.finish(await chat.ownRun("worked"), "worked");
    expect(await ownFailure("again")).toEqual(news);
    // What the person asked for is theirs to hear of, however often it fails.
    const { run } = await chat.write("What time is dinner?");
    await chat.finish(await startPersonalQueuedRunFixture(f.store, run!.id, "asked"), "asked", {});
    expect(await chat.unread()).toBe(1);
    expect(await chat.alerts(run!.id, "failed")).toHaveLength(1);
  });

  it.for(["Continue", "the limit's reset"] as const)(
    "goes on for the person with what they asked, through %s and own work that failed since",
    async (how, { storeFixture: f }) => {
      const chat = await openChat(f);
      const limit = { code: harnessUsageLimitFailureCode };
      const asked = await chat.write("What time is dinner?");
      expect(await chat.waiting()).toBe(true);
      await chat.finish(
        await startPersonalQueuedRunFixture(f.store, asked.run!.id, "asked"),
        "asked",
        limit,
      );
      expect(await chat.waiting()).toBe(false);
      const wake = await chat.ownRun("wake");
      await chat.finish(wake, "wake", limit);
      await chat.visit();
      const resume = (runId: RunId, key: string) =>
        how === "Continue"
          ? f.store.resumeThreadInputQueue({
              idempotencyKey: key,
              requestedBy: chat.task.userId,
              runId,
              threadId: chat.task.threadId,
            })
          : f.store.setThreadLimitRecovery({
              autoResume: true,
              idempotencyKey: key,
              requestedBy: chat.task.userId,
              resetAt: new Date().toISOString(),
              runId,
              threadId: chat.task.threadId,
            });
      await resume(wake.runId, "go-on");
      expect(await chat.waiting()).toBe(true);
      const again = (await chat.runs()).at(-1)!;
      expect(again).toMatchObject({ status: "queued", personWaited: true });
      await chat.finish(await startPersonalQueuedRunFixture(f.store, again.id, "again"), "again");
      expect(await chat.unread()).toBe(1);

      // Answered: from here on its own work goes on as its own.
      const alone = await chat.ownRun("alone");
      await chat.finish(alone, "alone", limit);
      await resume(alone.runId, "go-on-alone");
      expect(await chat.waiting()).toBe(false);
      expect((await chat.runs()).at(-1)).toMatchObject({ status: "queued", personWaited: false });
    },
  );

  it.for(["Stop", "a usage limit", "an engine that retired"] as const)(
    "shows what goes on after %s in a chat and an ordinary task",
    async (what, { storeFixture: f }) => {
      const chat = await openChat(f);
      const ends = async (key: string) => {
        const run = await chat.ownRun(key);
        await chat.wake(`${key}-next`);
        if (what === "a usage limit")
          await chat.finish(run, key, { code: harnessUsageLimitFailureCode });
        else {
          if (what === "Stop")
            await f.store.enqueueRunnerControl({
              type: "run.interrupt",
              idempotencyKey: `stop-${key}`,
              requestedBy: chat.task.userId,
              runId: run.runId,
              threadId: chat.task.threadId,
            });
          await chat.emit(run, key, {
            type: "run.interrupted",
            data: {
              status: "interrupted",
              ...(what === "Stop" ? {} : { cause: "engine-retired" as const }),
            },
          });
        }
        return { held: (await chat.thread()).inputQueuePaused, last: (await chat.runs()).at(-1)! };
      };
      const { held, last } = await ends("chat");
      expect(held).toBe(false);
      expect(last).toMatchObject({ status: "queued", personWaited: false });
      await chat.finish(await startPersonalQueuedRunFixture(f.store, last.id, "next"), "next");

      await f.database.updateTable("threads").set({ chat: false }).execute();
      const heldInTask = what !== "an engine that retired";
      const latestRunStatus =
        what === "a usage limit" ? "failed" : what === "Stop" ? "interrupted" : null;
      expect(await ends("task")).toMatchObject({
        held: heldInTask,
        last: { status: latestRunStatus ?? "queued" },
      });
      const { tasks } = await readPersonalTaskPage(f.database, {
        viewerId: chat.task.userId,
        window: heldInTask ? "recent" : "active",
      });
      expect(tasks.find(({ id }) => id === chat.task.threadId)).toMatchObject({ latestRunStatus });
      const change = await f.database
        .selectFrom("clientChanges")
        .select("payload")
        .where("scopeKey", "=", "shell")
        .where("entityKind", "=", "task")
        .where("entityId", "=", chat.task.threadId)
        .orderBy("sequence", "desc")
        .limit(1)
        .executeTakeFirstOrThrow();
      expect(change.payload).toMatchObject({ latestRunStatus });
    },
  );

  it("shows of what no Run took only what the person wrote", async ({ storeFixture: f }) => {
    const chat = await openChat(f);
    for (const [key, send] of [
      ["wake", () => chat.wake("never")],
      ["ask", () => chat.write("What time is dinner?")],
    ] as const) {
      expect((await send()).run).not.toBeNull();
      const done = { requestedBy: chat.task.userId, threadId: chat.task.threadId };
      await f.store.setThreadDone({ ...done, done: true, idempotencyKey: `${key}-done` });
      await f.store.setThreadDone({ ...done, done: false, idempotencyKey: `${key}-reopen` });
    }
    expect(await chat.said()).toEqual(["Fixture input", "What time is dinner?"]);
  });

  it("pages what was said past its own work, and tells who was in each Run", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    for (const key of ["one", "two", "three"]) {
      const run = await chat.ownRun(key);
      if (key === "two") await chat.say(run, "One thing for you.");
      await chat.finish(run, key);
    }
    const query = {
      viewerId: chat.task.userId,
      scope: { kind: "thread" as const, threadId: chat.task.threadId },
    };
    for (const acceptDeferredWork of [true, false]) {
      const said = await readTranscriptPage(f.database, {
        ...query,
        view: "chat",
        ...(acceptDeferredWork ? { acceptDeferredWork } : {}),
      });
      if (said.kind !== "page") throw new Error("Expected a page");
      expect(
        said.items.flatMap((item) => (item.kind === "message" ? [item.text] : [])),
        `folded ${acceptDeferredWork}`,
      ).toEqual(["Fixture input", "One thing for you."]);
      expect(said.hasMore).toBe(false);
      expect(
        said.items.flatMap((item) => (item.kind === "run" ? [item.personWaited] : [])),
      ).toEqual([true]);
      // The message's own Run comes beside the page, saying nobody wrote in it.
      expect(said.runs).toMatchObject([{ kind: "run", personWaited: false }]);
    }
    const whole = await readTranscriptPage(f.database, query);
    if (whole.kind !== "page") throw new Error("Expected a page");
    expect(whole.items.filter((item) => item.kind === "run")).toHaveLength(4);
  });

  it("starts as a chat, which keeps the initial of its name and is a task of the person's own", async ({
    storeFixture: f,
  }) => {
    const { task } = await openChat(f);
    const start = (input: { readonly parentThreadId?: ThreadId; readonly chat?: true }) =>
      f.store.createThread({
        createdBy: task.userId,
        environmentId: task.environmentId,
        harnessInstanceId: task.harnessInstance.id,
        idempotencyKey: JSON.stringify(input),
        modelSelection: testModelSelection,
        title: "Ada",
        ...input,
      });
    const { thread } = await start({ chat: true });
    expect(thread.chat).toBe(true);
    // Nothing picks a symbol for it: the picture of whoever it is with is not what it began with.
    const iconSource = async (id: ThreadId) =>
      (
        await f.database
          .selectFrom("threads")
          .select("iconSource")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).iconSource;
    expect(await iconSource(thread.id)).toBe("chosen");
    expect(await iconSource((await start({})).thread.id)).toBe("provisional");
    await expect(start({ chat: true, parentThreadId: task.threadId })).rejects.toThrow();
  });

  it("says hello whoever starts it, an agent or a connection, and as a task that became one", async ({
    storeFixture: f,
  }) => {
    const { ownRun, task, unread } = await openChat(f);
    const { runId } = await ownRun("starter");
    const connections = new AgentConnectionStore(f.database);
    const connection = await connections.create({
      userId: task.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: "hello" });
    const waits = async (threadId: ThreadId) =>
      (
        await readPersonalTaskPage(f.database, { viewerId: task.userId, window: "active" })
      ).tasks.find(({ id }) => id === threadId)?.personWaiting;
    const sources = {
      agent: { kind: "agent", runId },
      connection: { kind: "connection", connectionId: connection.id },
    } as const;
    let heard = await unread();
    for (const [key, source] of Object.entries(sources)) {
      const { thread } = await f.store.createThread({
        createdBy: task.userId,
        environmentId: task.environmentId,
        harnessInstanceId: task.harnessInstance.id,
        idempotencyKey: `hello-${key}`,
        modelSelection: testModelSelection,
        title: key,
        chat: true,
      });
      const { run } = await f.store.enqueueThreadInput({
        content: [{ type: "text", text: "You are my manager" }],
        idempotencyKey: `hello-${key}-first`,
        policy: "queue",
        requestedBy: task.userId,
        source,
        threadId: thread.id,
      });
      expect(await waits(thread.id), key).toBe(true);
      const started = await startPersonalQueuedRunFixture(f.store, run!.id, key);
      await f.store.commitRunnerEvent({
        environmentId: task.environmentId,
        runnerId: task.runnerId,
        runnerBootId: key,
        event: pendingEvent({
          environmentId: task.environmentId,
          threadId: thread.id,
          runId: run!.id,
          bindingGeneration: started.bindingGeneration,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
      heard += 1;
      expect(await unread(), key).toBe(heard);
    }
  });

  it("is never moved to Done for being quiet, as an ordinary task is", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    await f.database.updateTable("personalSettings").set({ quietTaskDays: 1 }).execute();
    const later = new Date(Date.now() + 60 * 86_400_000);
    const quiet = () => threadIsQuiet(f.database, chat.task.threadId, later);
    expect(await quiet()).toBe(false);
    await f.database.updateTable("threads").set({ chat: false }).execute();
    expect(await quiet()).toBe(true);
  });

  it("lists an open chat with the active tasks, and a Done one with neither", async ({
    storeFixture: f,
  }) => {
    const chat = await openChat(f);
    const ids = async (window: "active" | "recent") =>
      (await readPersonalTaskPage(f.database, { viewerId: chat.task.userId, window })).tasks.map(
        ({ id }) => id,
      );
    expect(await ids("active")).toEqual([chat.task.threadId]);
    expect(await ids("recent")).toEqual([]);
    // Once, too, while it works.
    const run = await chat.ownRun("busy");
    expect(await ids("active")).toEqual([chat.task.threadId]);
    await chat.finish(run, "busy");
    await f.store.setThreadDone({
      threadId: chat.task.threadId,
      requestedBy: chat.task.userId,
      done: true,
      idempotencyKey: "done",
    });
    expect(await ids("active")).toEqual([]);
  });
});
