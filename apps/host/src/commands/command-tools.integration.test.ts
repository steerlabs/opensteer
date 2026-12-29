import { BrowserService } from "../browser/browser-service.js";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { agentToolHostRoutePath } from "@opensteer/protocol/agent-tool-relay";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newTaskSelection } from "../agents/new-task-selection.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { writeStamp } from "../ui/ui-builds.test-support.js";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import pg from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  createId,
  AgentConnectionIdSchema,
  HarnessInstanceIdSchema,
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  RequestIdSchema,
  type AgentGrant,
  type ThreadId,
} from "@opensteer/core";
import { RunnerRegistry } from "@opensteer/orchestration";
import {
  AgentConnectionStore,
  PluginStore,
  CommandRequestStore,
  admitCommand,
  openAgentWork,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi } from "vitest";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import {
  acceptCallerRun,
  dispatchCallerRun,
  waitForExecute,
  startPrivateMachineHost,
  waitForValue,
} from "../runtime/private-machine-host.test-support.js";
import { commandActivity } from "./activity.js";
import { CommandRequestService, type ProposerLineageKey } from "./requests.js";
import { pluginFixture } from "../plugins/parts/server-runner.test-support.js";
import { registeredHostRoutes } from "../server.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { injectRpcRequest, testRpcData } from "../server/test-host-api-request.js";
import { seedDeviceApproval } from "../mcp/device-approvals.test-support.js";
import { macAppTarget } from "../mcp/device-things.test-support.js";
import { commandHome } from "./command-home.test-support.js";

async function taskReview(
  close: (() => Promise<unknown>)[],
  shared?: Awaited<ReturnType<typeof commandHome>>,
  accessMode: "approval-required" | "auto" = "approval-required",
) {
  const home = shared ?? (await commandHome(close, { steers: true }));
  const { host, owner, connect } = home;
  const agent = await connect({ scope: "everything" });
  const { database, requests } = host.store;
  await database
    .updateTable("agentConnections")
    .set({ accessMode })
    .where("id", "=", agent.id)
    .execute();
  await openAgentWork(database, { userId: owner, connectionId: agent.id });
  const service = new CommandRequestService({
    store: new CommandRequestStore(database, requests),
    database,
    requests,
  });
  type Proposal = Parameters<CommandRequestService["propose"]>[0];
  const propose = async (
    command: Proposal["command"],
    origin: Proposal["origin"] = { connectionId: agent.id },
    face = 0,
  ) => {
    const proposerId = ("connectionId" in origin && origin.connectionId) || agent.id;
    const result = await service.propose({
      ownerUserId: owner,
      command,
      ask: { status: "ask", reason: "mode" },
      face,
      proposer: {
        kind: "runId" in origin ? "run" : "connection",
        name: "Commands agent",
        taskTitle: null,
        key: `connection:${proposerId}` as ProposerLineageKey,
        connectionId: proposerId,
        grantRevision: 1,
      },
      origin,
      callKey: randomUUID(),
    });
    if (result.status !== "pending") throw new Error(result.status);
    const { requestId } = result;
    return { requestId, expectedRevision: (await requests.revision(requestId))! };
  };
  const approve = (proposal: Awaited<ReturnType<typeof propose>>) =>
    testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "request.command.approve", idempotencyKey: randomUUID(), ...proposal },
      { headers: host.ownerHeaders },
    );
  const queue = (threadId: ThreadId) =>
    propose({
      type: "thread.sendMessage",
      idempotencyKey: randomUUID(),
      threadId,
      delivery: "queue",
      content: [{ type: "text", text: "Continue" }],
    });
  const inputs = (threadId: ThreadId) =>
    database
      .selectFrom("threadInputs")
      .select("connectionId")
      .where("threadId", "=", threadId)
      .execute();
  return { ...home, agent, database, requests, propose, approve, queue, inputs };
}

it("applies each reviewed task command to the named task", async () => {
  const close: (() => Promise<unknown>)[] = [];
  const recheck = vi.spyOn(RunnerRegistry.prototype, "recheckThreadStop").mockResolvedValue({
    proven: false,
  });
  try {
    const { host, owner, database, machine, task, agent, propose, approve, queue, call, mcp } =
      await taskReview(close);
    const exceptions = {
      "task.group.create": "Home list operation",
      "task.group.rename": "Home list operation",
      "task.group.delete": "Home list operation",
      "assignment.cancel": "Ends an existing delegation tree",
      "node.stop": "Ends one existing subagent",
      "request.respond": "Answers the originating request",
    };
    const expected = (Object.keys(commandTable) as CommandType[]).filter((type) => {
      const row = commandTable[type];
      return (
        row.family === "tasks" &&
        row.faces.some((face) => face.class !== "person-view") &&
        !Object.hasOwn(exceptions, type)
      );
    });
    const checked = new Set<CommandType>();
    const apply = async (command: Parameters<typeof propose>[0]) => {
      const admission = await admitCommand(database, {
        ownerUserId: owner,
        subject: { kind: "connection", agentConnectionId: agent.id },
        command,
      });
      expect(admission.answer, command.type).toBe("ask");
      const card = await propose(command, undefined, admission.face ?? 0);
      const key = `command-request:${card.requestId}`;
      if (command.type === "thread.start" || command.type === "thread.sendMessage") {
        expect((await host.store.requests.get(card.requestId))?.command?.command).toMatchObject({
          execution: command.execution,
          ...(command.type === "thread.start" ? { folder: command.folder } : {}),
        });
      }
      expect(await approve(card), command.type).toMatchObject({ outcome: { status: "done" } });
      // These effects use commandAttempts. A queued send also writes the input's own source.
      if (
        command.type === "thread.sendMessage" ||
        command.type === "thread.access.update" ||
        command.type === "thread.stop.recheck"
      ) {
        expect(
          await database
            .selectFrom("commandAttempts")
            .select(["connectionId", "state"])
            .where("idempotencyKey", "=", key)
            .executeTakeFirstOrThrow(),
          command.type,
        ).toEqual({ connectionId: agent.id, state: "done" });
      } else {
        const row = await database
          .selectFrom("commands")
          .select("authoritySource")
          .where("idempotencyKey", "=", key)
          .executeTakeFirstOrThrow();
        expect(row.authoritySource, command.type).toMatchObject({ connectionId: agent.id });
      }
      // The agent's history says an approved act once, as the person's answer.
      const { entries } = await commandActivity(
        database,
        { name: async () => null },
        { userId: owner, connectionId: agent.id },
      );
      const said = entries.filter(({ type }) => type === command.type);
      expect(said.map(({ requestId }) => requestId)).toContain(card.requestId);
      expect(said.map(({ requestId }) => requestId)).not.toContain(null);
      checked.add(command.type);
    };
    const state = (id: ThreadId) =>
      database.selectFrom("threads").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const target = await task("Review", "full-access");
    const base = (threadId = target) => ({ threadId, idempotencyKey: randomUUID() });
    const execution = {
      harnessInstanceId: machine.harnessInstanceId,
      modelSelection: ModelSelectionSchema.parse({
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        options: { effort: "medium" },
      }),
    };
    const group = await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "task.group.create", idempotencyKey: randomUUID(), name: "Review" },
      { headers: host.ownerHeaders },
    );
    if (group.type !== "task.group.create") throw new Error(group.type);
    const edits = [
      [{ ...base(), type: "thread.rename", title: "Revised" }, { title: "Revised" }],
      [{ ...base(), type: "thread.icon.set", icon: "calendar" }, { icon: "calendar" }],
      [
        { ...base(), type: "thread.group.set", groupId: group.group.id },
        { groupId: group.group.id },
      ],
      [
        { ...base(), type: "thread.execution.update", ...execution },
        { modelSelection: { options: { effort: "medium" } } },
      ],
    ] as const;
    for (const [command, change] of edits) {
      await apply(command);
      expect(await state(target), command.type).toMatchObject(change);
    }

    const chat = await task("Conversation", "full-access");
    await apply({ ...base(chat), type: "thread.chat.set", chat: true });
    expect((await state(chat)).chat).toBe(true);
    await apply({ ...base(), type: "thread.stop.recheck" });
    expect(recheck).toHaveBeenCalledWith(machine.environmentId, target, expect.anything());
    await apply({ ...base(), type: "thread.stop" });
    expect((await state(target)).inputQueuePaused).toBe(true);
    await apply({ ...base(), type: "thread.inputQueue.resume" });
    expect((await state(target)).inputQueuePaused).toBe(false);

    const background = await task("Background", "full-access");
    await database
      .updateTable("threads")
      .set({
        backgroundWork: {
          runnerBootId: randomUUID(),
          sequence: 1,
          items: [{ kind: "command", id: "job", label: "Review" }],
        },
      })
      .where("id", "=", background)
      .execute();
    await apply({ ...base(background), type: "thread.backgroundWork.stop" });
    expect((await state(background)).backgroundWork?.stopping).toBe(true);

    const limited = await task("Limit", "full-access");
    const prior = await dispatchCallerRun(host, machine, {
      key: "limit",
      title: "Limit",
      threadId: limited,
    });
    await prior.complete();
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    await database
      .updateTable("runs")
      .set({
        status: "failed",
        failure: {
          code: harnessUsageLimitFailureCode,
          status: "failed",
          retryable: false,
          message: "Usage limit",
          usageLimitResetAt: resetAt,
        },
      })
      .where("id", "=", prior.runId)
      .execute();
    await database
      .updateTable("threads")
      .set({
        status: "failed",
        failureCode: harnessUsageLimitFailureCode,
        usageLimitResetAt: new Date(resetAt),
        inputQueuePaused: true,
      })
      .where("id", "=", limited)
      .execute();
    await apply({
      ...base(limited),
      type: "thread.limitRecovery.set",
      runId: prior.runId,
      resetAt,
      autoResume: true,
    });
    expect((await state(limited)).limitRecovery).toMatchObject({
      runId: prior.runId,
      autoResume: true,
    });

    const threadId = await task("Inputs", "full-access");
    const turn = await dispatchCallerRun(host, machine, {
      key: "inputs",
      title: "Inputs",
      threadId,
    });
    const enqueue = async (text: string) =>
      (
        await host.store.enqueueThreadInput({
          ...base(threadId),
          requestedBy: owner,
          source: { kind: "human" },
          policy: "queue",
          content: [{ type: "text", text }],
        })
      ).message.id;
    const first = await enqueue("First");
    const last = await enqueue("Last");
    const queued = (messageId: typeof first) =>
      database
        .selectFrom("threadInputs")
        .select(["queueRank", "state", "runId", "steerCommandId"])
        .where("messageId", "=", messageId)
        .executeTakeFirstOrThrow();
    await apply({
      ...base(threadId),
      type: "thread.input.move",
      messageId: last,
      beforeMessageId: first,
    });
    expect(Number((await queued(last)).queueRank)).toBeLessThan(
      Number((await queued(first)).queueRank),
    );
    await apply({ ...base(threadId), type: "thread.input.cancel", messageId: first });
    expect((await queued(first)).state).toBe("cancelled");
    const waiting = async (target: ThreadId) => {
      expect(await approve(await queue(target))).toMatchObject({ outcome: { status: "done" } });
      return (
        await database
          .selectFrom("threadInputs")
          .select("messageId")
          .where("threadId", "=", target)
          .where("connectionId", "=", agent.id)
          .where("state", "=", "pending")
          .executeTakeFirstOrThrow()
      ).messageId;
    };
    const agentMessage = await waiting(threadId);
    const refused = async (
      target: ThreadId,
      expectedRunId: typeof turn.runId,
      messageId: typeof first,
    ) => {
      const cards = () => database.selectFrom("requests").select("id").orderBy("id").execute();
      const before = await cards();
      const result = await call(agent.client, "opensteer_command", {
        command: { type: "thread.input.steer", threadId: target, expectedRunId, messageId },
        onPending: "return",
      });
      expect(result.structuredContent).toMatchObject({ error: { code: "not_found" } });
      expect(await cards()).toEqual(before);
      expect(await queued(messageId)).toMatchObject({
        state: "pending",
        runId: null,
        steerCommandId: null,
      });
      expect(
        await database
          .selectFrom("commands")
          .select("id")
          .where("runId", "=", expectedRunId)
          .where("type", "in", ["run.steer", "run.restart"])
          .execute(),
      ).toEqual([]);
    };
    await refused(threadId, turn.runId, agentMessage);
    await refused(threadId, turn.runId, last);

    const connected = await task("Connected inputs", "full-access");
    const sent = waitForExecute(machine.primary.socket, undefined, connected);
    expect(await approve(await queue(connected))).toMatchObject({ outcome: { status: "done" } });
    const active = await acceptCallerRun(host, machine, await sent);
    const human = await host.store.enqueueThreadInput({
      ...base(connected),
      requestedBy: owner,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "Mine" }],
    });
    await refused(connected, active.runId, human.message.id);
    const own = await waiting(connected);
    await apply({
      ...base(connected),
      type: "thread.input.steer",
      messageId: own,
      expectedRunId: active.runId,
    });
    expect(await queued(own)).toMatchObject({
      runId: active.runId,
      steerCommandId: expect.any(String),
    });
    await expect(
      host.store.admitExecution({
        ownerUserId: owner,
        subject: { kind: "binding", bindingId: `run:${active.runId}` },
      }),
    ).resolves.toMatchObject({
      mode: "approval-required",
      agentConnection: { agentConnectionId: agent.id },
    });
    const ownTask = await task("Run inputs", "approval-required");
    await database
      .updateTable("threads")
      .set({ originConnectionId: agent.id })
      .where("id", "=", ownTask)
      .execute();
    const ownRun = await dispatchCallerRun(host, machine, {
      key: "run-inputs",
      title: "Run inputs",
      threadId: ownTask,
    });
    const runClient = await mcp(
      new URL(hostInternalRoutePaths.mcp, host.origin),
      ownRun.toolsToken,
    );
    const runCommand = async (command: object) => {
      const result = await call(runClient, "opensteer_command", { command, onPending: "return" });
      expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
        status: "done",
      });
    };
    await runCommand({
      type: "thread.sendMessage",
      threadId: ownTask,
      delivery: "queue",
      content: [{ type: "text", text: "From this Run" }],
    });
    const pending = () =>
      database
        .selectFrom("threadInputs")
        .select(["messageId", "connectionId", "authoritySource"])
        .where("threadId", "=", ownTask)
        .where("state", "=", "pending");
    const authored = await pending().executeTakeFirstOrThrow();
    expect(authored).toMatchObject({
      connectionId: agent.id,
      authoritySource: { kind: "thread-agent", runId: ownRun.runId },
    });
    const typed = await host.store.enqueueThreadInput({
      ...base(ownTask),
      requestedBy: owner,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "From the person" }],
    });
    expect(
      await pending().where("messageId", "=", typed.message.id).executeTakeFirstOrThrow(),
    ).toMatchObject({ connectionId: agent.id, authoritySource: { kind: "user-session" } });
    await refused(ownTask, ownRun.runId, typed.message.id);
    await runCommand({
      type: "thread.input.steer",
      threadId: ownTask,
      expectedRunId: ownRun.runId,
      messageId: authored.messageId,
    });
    expect(await queued(authored.messageId)).toMatchObject({
      runId: ownRun.runId,
      steerCommandId: expect.any(String),
    });
    expect(await queued(typed.message.id)).toMatchObject({
      state: "pending",
      steerCommandId: null,
    });
    await apply({ ...base(threadId), type: "run.interrupt", runId: turn.runId });
    expect(
      await database
        .selectFrom("commands")
        .select("type")
        .where("runId", "=", turn.runId)
        .where("type", "=", "run.interrupt")
        .executeTakeFirst(),
    ).toBeDefined();

    const folder = "/tmp/review";
    await apply({
      type: "thread.start",
      idempotencyKey: randomUUID(),
      parentThreadId: target,
      folder,
      execution: { ...execution, accessMode: "full-access" },
      content: [{ type: "text", text: "Review" }],
      title: "Child",
    });
    const child = await database
      .selectFrom("threads")
      .select(["id", "originConnectionId", "folder", "accessMode"])
      .where("parentThreadId", "=", target)
      .executeTakeFirstOrThrow();
    expect(child).toMatchObject({
      originConnectionId: agent.id,
      accessMode: "full-access",
      folder,
    });

    const inbox = await task("Inbox", "full-access");
    await apply({
      ...base(inbox),
      type: "thread.sendMessage",
      delivery: "queue",
      execution: { ...execution, accessMode: "full-access" },
      content: [{ type: "text", text: "Review" }],
    });
    const input = await database
      .selectFrom("threadInputs")
      .select(["authoritySource", "connectionId", "execution"])
      .where("threadId", "=", inbox)
      .executeTakeFirstOrThrow();
    expect(input).toMatchObject({
      authoritySource: { connectionId: agent.id },
      connectionId: agent.id,
      execution: { accessMode: "full-access", modelSelection: { options: { effort: "medium" } } },
    });
    for (const id of [inbox, child.id]) {
      const run = await database
        .selectFrom("runs")
        .select(["id", "connectionId"])
        .where("threadId", "=", id)
        .executeTakeFirstOrThrow();
      expect(run.connectionId).toBe(agent.id);
      await expect(
        host.store.admitExecution({
          ownerUserId: owner,
          subject: { kind: "binding", bindingId: `run:${run.id}` },
        }),
      ).resolves.toMatchObject({ mode: "approval-required" });
    }
    const finishing = await task("Finish", "full-access");
    await apply({ ...base(finishing), type: "thread.done.set", done: true });
    expect((await state(finishing)).doneAt).not.toBeNull();
    const mode = await task("Mode", "full-access");
    await apply({ ...base(mode), type: "thread.access.update", accessMode: "auto" });
    expect((await state(mode)).accessMode).toBe("auto");
    expect([...checked].sort()).toEqual(expected.sort());
  } finally {
    recheck.mockRestore();
    for (const step of close) await step().catch(() => undefined);
  }
}, 120_000);

it("keeps a reviewed mode change and a proposal from its Run in the connection's lineage", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, machine, database, agent, owner, task, requests, queue, propose, approve } =
      await taskReview(close);
    const threadId = await task("Inbox", "approval-required");
    const raise = await propose(
      {
        type: "thread.access.update",
        accessMode: "full-access",
        threadId,
        idempotencyKey: randomUUID(),
      },
      undefined,
      1,
    );
    expect(await approve(raise)).toMatchObject({ outcome: { status: "done" } });
    const state = () =>
      database
        .selectFrom("threads")
        .select(["title", "accessMode", "originConnectionId"])
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow();
    expect(await state()).toMatchObject({ accessMode: "full-access", originConnectionId: null });
    const message = await queue(threadId);
    const sent = waitForExecute(machine.primary.socket, undefined, threadId);
    expect(await approve(message)).toMatchObject({ outcome: { status: "done" } });
    const run = await acceptCallerRun(host, machine, await sent);
    const subject = { kind: "binding", bindingId: `run:${run.runId}` } as const;
    await expect(host.store.admitExecution({ ownerUserId: owner, subject })).resolves.toMatchObject(
      {
        mode: "approval-required",
        agentConnection: { agentConnectionId: agent.id },
      },
    );
    const command = {
      type: "thread.rename",
      threadId,
      title: "Updated",
      idempotencyKey: randomUUID(),
    } as const;
    expect((await admitCommand(database, { ownerUserId: owner, subject, command })).answer).toBe(
      "ask",
    );
    const card = await propose(command, { runId: run.runId, threadId });
    expect((await requests.get(card.requestId))?.originatingThreadId).toBe(threadId);
    expect(await approve(card)).toMatchObject({ outcome: { status: "done" } });
    expect(await state()).toMatchObject({ title: "Updated", originConnectionId: null });
    expect(
      await database
        .selectFrom("commands")
        .select("authoritySource")
        .where("idempotencyKey", "=", `command-request:${card.requestId}`)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ authoritySource: { connectionId: agent.id } });
    await run.complete();
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("limits answers in a shared task to the current Run or its connection", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, machine, database, owner, task, requests, queue, approve } =
      await taskReview(close);
    const threadId = await task("Questions", "full-access");
    const earlier = await dispatchCallerRun(host, machine, {
      key: "earlier",
      title: "Questions",
      threadId,
    });
    const question = async (originatingRunId: typeof earlier.runId) =>
      (
        await requests.create({
          callId: randomUUID(),
          kind: "person.question",
          mode: "durable",
          originatingRunId,
          originatingThreadId: threadId,
          payload: { kind: "person.question" },
          presentation: {
            kind: "form",
            title: `Which one? ${originatingRunId}`,
            fields: [
              { id: "a", prompt: "Which?", custom: true, multiSelect: false, secret: false },
            ],
          },
          requestedBy: owner,
          requiredActor: "requester",
        } as never)
      ).request.id;
    const prior = await question(earlier.runId);
    await earlier.complete();
    const sent = waitForExecute(machine.primary.socket, undefined, threadId);
    await approve(await queue(threadId));
    const current = await acceptCallerRun(host, machine, await sent);
    const own = await question(current.runId);
    for (const response of [
      { type: "request.respond", response: { kind: "external", value: { decision: "declined" } } },
      { type: "browser.sign-in.respond", decision: { decision: "decline" } },
      { type: "browser.password-sign-in.respond", decision: { kind: "decline" } },
    ]) {
      const answer = async (requestId: typeof own) =>
        (
          await admitCommand(database, {
            ownerUserId: owner,
            subject: { kind: "binding", bindingId: `run:${current.runId}` },
            command: { ...response, idempotencyKey: randomUUID(), requestId } as never,
          })
        ).answer;
      expect(await answer(prior), response.type).toBe("not_found");
      expect(await answer(own), response.type).toBe("ask");
    }
    await current.complete();
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("starts a separate Guest browser with the connection or Run that asked", async () => {
  const close: (() => Promise<unknown>)[] = [];
  const start = vi
    .spyOn(BrowserService.prototype, "start")
    .mockRejectedValue(new Error("No browser"));
  try {
    const {
      host,
      machine,
      task,
      agent,
      queue,
      propose,
      approve,
      connect,
      call,
      database,
      owner,
      runFor,
    } = await taskReview(close);
    const threadId = await task("Browser", "full-access");
    const command = () => ({
      type: "browser.session.start" as const,
      idempotencyKey: randomUUID(),
      input: {
        threadId,
        fresh: true as const,
        reuseExisting: true,
        initialUrl: "https://bank.example/",
      },
    });
    await approve(await propose(command())).catch(() => undefined);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "agent",
        opener: { kind: "agent", connectionId: agent.id },
        reuseExisting: false,
      }),
      undefined,
    );
    const sent = waitForExecute(machine.primary.socket, undefined, threadId);
    await approve(await queue(threadId));
    const { runId } = await acceptCallerRun(host, machine, await sent);
    await approve(await propose(command(), { runId, threadId })).catch(() => undefined);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "agent",
        opener: { kind: "task", threadId, runId },
        reuseExisting: false,
      }),
      undefined,
    );
    const direct = await connect({ scope: "everything" });
    const own = await task("Agent browser", "full-access");
    await database
      .updateTable("threads")
      .set({ originConnectionId: direct.id })
      .where("id", "=", own)
      .execute();
    await call(direct.client, "opensteer_command", {
      command: { type: "browser.session.start", input: { ...command().input, threadId: own } },
      onPending: "return",
    });
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "agent",
        opener: { kind: "agent", connectionId: direct.id },
        reuseExisting: false,
      }),
      undefined,
    );
    const personal = await runFor("full-access", "personal-browser");
    const { input } = command();
    await call(personal, "opensteer_command", {
      command: { type: "browser.session.start", input },
      onPending: "return",
    });
    expect(start.mock.calls.at(-1)).toStrictEqual([{ ...input, ownerId: owner }, { typed: false }]);
  } finally {
    start.mockRestore();
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("checks effective connection standing and the reviewed task state at the write", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const home = await commandHome(close);
    for (const change of [
      "mode",
      "stop",
      "disconnect",
      "grant",
      "task-mode",
      "done",
      "pause",
      "parent-mode",
      "parent-grant",
    ] as const) {
      const { host, owner, database, agent, task, propose, approve } = await taskReview(
        close,
        home,
        "auto",
      );
      const threadId = await task("Original", "full-access");
      let connectionId = agent.id;
      if (change === "parent-mode" || change === "parent-grant") {
        const plugins = new PluginStore(database);
        const selection = {
          ownerId: owner,
          callerKey: "person",
          name: `Tool ${randomUUID()}`,
          publishKey: randomUUID(),
          originConnectionId: agent.id,
        };
        const reserved = await plugins.reserve(selection);
        if (reserved.kind === "replay") throw new Error("Unexpected replay");
        await database.transaction().execute((tx) =>
          plugins.commitVersion(tx, {
            ...selection,
            ...reserved,
            pages: { sha256: "a".repeat(64), sizeBytes: 10 },
            pageSource: "pages",
          }),
        );
        await new AgentConnectionStore(database).bindPlugin({
          userId: owner,
          pluginId: reserved.pluginId,
          subject: { kind: "connection", agentConnectionId: agent.id },
          connection: { grant: { scope: "everything" }, accessMode: "auto" },
          widening: "parent-delegation",
        });
        connectionId = AgentConnectionIdSchema.parse(
          (
            await database
              .selectFrom("agentConnections")
              .select("id")
              .where("pluginId", "=", reserved.pluginId)
              .where("parentConnectionId", "=", agent.id)
              .executeTakeFirstOrThrow()
          ).id,
        );
        if (change === "parent-grant")
          await database
            .updateTable("threads")
            .set({ originConnectionId: connectionId })
            .where("id", "=", threadId)
            .execute();
      }
      const card = await propose(
        {
          type: "thread.rename",
          idempotencyKey: randomUUID(),
          threadId,
          title: "Reviewed",
        },
        { connectionId },
      );
      const write = host.store.renameThread.bind(host.store);
      const rename = vi.spyOn(host.store, "renameThread").mockImplementationOnce(async (input) => {
        const update = database.updateTable("agentConnections").where("id", "=", agent.id);
        const target = database.updateTable("threads").where("id", "=", threadId);
        switch (change) {
          case "task-mode":
            await target.set({ accessMode: "auto" }).execute();
            break;
          case "done":
            await target.set({ doneAt: new Date() }).execute();
            break;
          case "pause":
            await target.set({ inputQueuePaused: true, inputQueuePausedBy: owner }).execute();
            break;
          case "parent-mode":
          case "mode":
            await update.set({ accessMode: "approval-required", grantRevision: 2 }).execute();
            break;
          case "stop":
            await update.set({ stoppedAt: new Date() }).execute();
            break;
          case "disconnect":
            await update.set({ revokedAt: new Date(), revokedCause: "person" }).execute();
            break;
          case "parent-grant":
          case "grant":
            await update
              .set({
                grant: { scope: "selected", tasks: true, resources: [] },
                grantRevision: 2,
              })
              .execute();
            break;
        }
        return write(input);
      });
      try {
        const outcome = await approve(card).catch(() => undefined);
        if (outcome) expect(outcome, change).not.toMatchObject({ outcome: { status: "done" } });
        expect(rename, change).toHaveBeenCalledOnce();
        const saved = await database
          .selectFrom("threads")
          .select("title")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow();
        expect(saved.title, change).toBe("Original");
        expect(
          await database
            .selectFrom("commands")
            .select("id")
            .where("idempotencyKey", "=", `command-request:${card.requestId}`)
            .executeTakeFirst(),
          change,
        ).toBeUndefined();
      } finally {
        rename.mockRestore();
      }
    }
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 90_000);

it("stops an approved Run with its connection and leaves the person's queue alone", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, agent, database, task, queue, approve } = await taskReview(close);
    const target = await task("Inbox", "full-access");
    await approve(await queue(target));
    const run = await database
      .selectFrom("runs")
      .select(["id", "connectionId"])
      .where("threadId", "=", target)
      .executeTakeFirstOrThrow();
    expect(run.connectionId).toBe(agent.id);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "agent.stop", idempotencyKey: randomUUID(), connectionId: agent.id },
      { headers: host.ownerHeaders },
    );
    const stopped = await database
      .selectFrom("commands")
      .select(["authoritySource", "payload"])
      .where("threadId", "=", target)
      .where("type", "=", "thread.stop")
      .executeTakeFirstOrThrow();
    expect(stopped).toMatchObject({
      authoritySource: { stoppedWithAgent: true, stoppedByConnection: agent.id },
      payload: { runs: [{ runId: run.id, threadId: target }] },
    });
    expect(
      await database
        .selectFrom("threads")
        .select(["originConnectionId", "inputQueuePaused"])
        .where("id", "=", target)
        .executeTakeFirstOrThrow(),
    ).toEqual({ originConnectionId: null, inputQueuePaused: false });
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("keeps an approved message and its Run with the connection", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, owner, agent, database, task, queue, approve, inputs } = await taskReview(close);
    const target = await task("Inbox", "full-access");
    await approve(await queue(target));
    expect(await inputs(target)).toEqual([{ connectionId: agent.id }]);
    const run = await database
      .selectFrom("runs")
      .select(["id", "connectionId"])
      .where("threadId", "=", target)
      .executeTakeFirstOrThrow();
    expect(run.connectionId).toBe(agent.id);
    const execution = () =>
      host.store.admitExecution({
        ownerUserId: owner,
        subject: { kind: "binding", bindingId: `run:${run.id}` },
      });
    await expect(execution()).resolves.toMatchObject({ mode: "approval-required" });
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "connection.revoke", idempotencyKey: randomUUID(), connectionId: agent.id },
      { headers: host.ownerHeaders },
    );
    await expect(execution()).rejects.toThrow();
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("keeps a stopped queue paused and respects Stop before approval", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, owner, agent, database, task, queue, approve, inputs } = await taskReview(close);
    const target = await task("Paused", "full-access");
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, inputQueuePausedBy: owner })
      .where("id", "=", target)
      .execute();
    await approve(await queue(target));
    expect(await inputs(target)).toEqual([{ connectionId: agent.id }]);
    expect(
      await database
        .selectFrom("threads")
        .select(["inputQueuePaused", "inputQueuePausedBy"])
        .where("id", "=", target)
        .executeTakeFirstOrThrow(),
    ).toEqual({ inputQueuePaused: true, inputQueuePausedBy: owner });
    const next = await task("Next", "full-access");
    const pending = await queue(next);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "agent.stop", idempotencyKey: randomUUID(), connectionId: agent.id },
      { headers: host.ownerHeaders },
    );
    await expect(approve(pending)).rejects.toThrow();
    expect(await inputs(next)).toEqual([]);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("starts an approved child at the connection's mode", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { agent, database, task, propose, approve, machine } = await taskReview(close);
    const parentThreadId = await task("Plan", "full-access");
    await approve(
      await propose({
        type: "thread.start",
        idempotencyKey: randomUUID(),
        parentThreadId,
        title: "Outline",
        content: [{ type: "text", text: "Prepare the outline" }],
        execution: {
          harnessInstanceId: machine.harnessInstanceId,
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gpt-5.6-sol",
            options: { effort: "low" },
            providerId: "openai",
          }),
        },
      }),
    );
    expect(
      await database
        .selectFrom("threads")
        .select(["originConnectionId", "accessMode"])
        .where("parentThreadId", "=", parentThreadId)
        .execute(),
    ).toEqual([{ originConnectionId: agent.id, accessMode: "approval-required" }]);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("passes the proposing connection to the task stop transaction", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, agent, task, propose, approve, database } = await taskReview(close);
    const threadId = await task("Review", "full-access");
    const stop = vi.spyOn(host.store, "stopTask");
    try {
      await approve(await propose({ type: "thread.stop", idempotencyKey: randomUUID(), threadId }));
      expect(stop.mock.calls[0]?.[0]).toMatchObject({
        threadId,
        subject: { kind: "connection", agentConnectionId: agent.id },
        readmit: expect.any(Function),
      });
      expect(
        await database
          .selectFrom("threads")
          .select("inputQueuePaused")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ inputQueuePaused: true });
    } finally {
      stop.mockRestore();
    }
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("renews a task question after the task state changes", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { owner, database, task, requests, approve, queue, inputs } = await taskReview(close);
    for (const change of [
      { accessMode: "auto" as const },
      { inputQueuePaused: true, inputQueuePausedBy: owner },
      { doneAt: new Date() },
    ]) {
      const target = await task("Review", "full-access");
      const proposal = await queue(target);
      await database.updateTable("threads").set(change).where("id", "=", target).execute();
      await expect(approve(proposal)).rejects.toThrow();
      expect(await requests.revision(proposal.requestId)).not.toBe(proposal.expectedRevision);
      expect((await requests.get(proposal.requestId))?.status).toBe("pending");
      expect(await inputs(target)).toEqual([]);
    }
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("keeps unsupported commands out of discovery and refuses them before parsing", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, runFor, connect, call } = await commandHome(close);
    const run = await runFor("full-access", "no-browser-exit");
    const connection = await connect({ scope: "everything" });
    const requests = () =>
      host.store.database.selectFrom("requests").select("id").orderBy("id").execute();
    const before = await requests();
    for (const client of [run, connection.client]) {
      const list = async (family: string) => {
        const result = await call(client, "opensteer_commands", { family });
        const commands = result.structuredContent?.commands as { type: string }[] | undefined;
        return commands?.map((row) => row.type);
      };
      expect(await list("devices")).toEqual([
        "access.set",
        "machine.keepAwake.set",
        "machine.rename",
        "machine.revoke",
        "machine.access.session.stop",
        "iphone.screen.attach",
        "iphone.screen.detach",
        "phone.screen.attach",
        "phone.screen.detach",
        "runner.enrollment.retire",
        "computer.session.stop",
      ]);
      expect(await list("browser")).toEqual([
        "browser.session.start",
        "browser.session.close",
        "browser.profile.create",
        "browser.profile.rename",
        "browser.profile.delete",
        "browser.history.remove",
        "browser.history.clear",
        "browser.site.remove",
        "browser.source.pair",
        "browser.source.rename",
        "browser.source.revoke",
        "browser.session.sign-in",
        "browser.sign-in.copy",
      ]);
      const unknown = { type: "no.such.command" };
      const missing = await call(client, "opensteer_commands", unknown);
      const submit = (command: object) =>
        call(client, "opensteer_command", { command, onPending: "return" });
      const refused = await submit(unknown);
      for (const result of [missing, refused]) {
        expect.soft(result.structuredContent).toMatchObject({
          error: {
            code: "invalid_input",
            message:
              "No such command type. Use opensteer_commands with query or family to find one.",
          },
        });
      }
      for (const type of ["device.exit.enable", "device.exit.disable", "browser.exit.set"]) {
        const lookup = await call(client, "opensteer_commands", { type });
        expect(lookup.structuredContent).toMatchObject({
          error: { code: "access_denied", message: "This Home doesn't offer that command." },
        });
        expect(lookup.structuredContent).not.toHaveProperty("input");
        expect((await submit({ type })).content).toEqual(lookup.content);
        expect(
          (await submit({ type, setting: { kind: "proxy", source: "managed" } })).content,
        ).toEqual(lookup.content);
      }
    }
    expect(await requests()).toEqual(before);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("keeps the connection lineage when the owner asks a task to apply its preview", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const relay = new RunFileRelay();
    let files: HomeFilesTransport;
    const { host, connect, call, task, machine, mcp } = await commandHome(close, {
      homeFilesTransport: { relay, requestHomeFile: (...args) => files.requestHomeFile(...args) },
    });
    files = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    const path = "preview";
    const folder = join(host.agentHome.path, path);
    await writeStamp(folder);
    await writeFile(join(folder, "index.html"), "<!doctype html><title>Preview</title>");
    const connection = await connect({ scope: "everything" });
    const threadId = await task("Interface review", "full-access");
    await host.store.database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", threadId)
      .execute();
    // The owner sends a message to a task that a connection started.
    const run = await dispatchCallerRun(host, machine, {
      key: "interface-review",
      title: "Interface review",
      threadId,
    });
    const client = await mcp(new URL(hostInternalRoutePaths.mcp, host.origin), run.toolsToken);
    const send = (command: object) =>
      call(client, "opensteer_command", { command, onPending: "return" });
    const catalog = await call(client, "opensteer_commands", { query: "custom interface" });
    expect(catalog.structuredContent?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "ui.activate", answer: "person action" }),
        expect.objectContaining({ type: "ui.publish", answer: "now" }),
      ]),
    );
    const staged = await send({ type: "ui.publish", platform: "web", path, activate: false });
    expect(staged.structuredContent, JSON.stringify(staged.content)).toMatchObject({
      status: "done",
      next: expect.stringContaining("ui.activate"),
    });
    const { build } = staged.structuredContent!.result as { build: { buildId: string } };
    const choice = {
      type: "ui.activate",
      platform: "web",
      buildId: build.buildId,
      expectedActiveBuildId: null,
    };
    expect(staged.structuredContent?.next).toContain(JSON.stringify(choice));
    const pending = await send(choice);
    expect(pending.structuredContent, JSON.stringify(pending.content)).toMatchObject({
      status: "pending",
      waitingFor: "person-action",
    });
    const id = RequestIdSchema.parse(pending.structuredContent?.requestId);
    expect((await send(choice)).structuredContent?.requestId).toBe(id);
    expect(await host.store.requests.get(id)).toMatchObject({
      status: "pending",
      command: { proposer: { connectionId: connection.id }, secretPaths: ["confirmation"] },
    });
    const active = async () =>
      (await call(client, "opensteer_state", { area: "ui" })).structuredContent?.view;
    expect(await active()).toMatchObject({ platforms: { web: { active: null } } });
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "connection.revoke",
        idempotencyKey: randomUUID(),
        connectionId: connection.id,
      },
      { headers: host.ownerHeaders },
    );
    expect(await host.store.requests.get(id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("asks once per task change and applies only the message the person approves", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, connect, call, task, owner, machine } = await commandHome(close);
    const agent = await connect({ scope: "everything" });
    const { database, requests } = host.store;
    await database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", agent.id)
      .execute();
    const threadId = await task("Notes", "approval-required");
    const run = await dispatchCallerRun(host, machine, {
      key: "notes",
      title: "Notes",
      threadId,
    });
    const state = () =>
      database
        .selectFrom("threads")
        .innerJoin("runs", "runs.threadId", "threads.id")
        .select(["threads.title", "threads.doneAt", "threads.groupId", "runs.status"])
        .where("runs.id", "=", run.runId)
        .executeTakeFirstOrThrow();
    const before = await state();
    const ask = async (command: Record<string, unknown>) => {
      const response = await call(agent.client, "opensteer_command", { command });
      expect(response.structuredContent, JSON.stringify(response.content)).toMatchObject({
        status: "pending",
      });
      const requestId = RequestIdSchema.parse(response.structuredContent?.requestId);
      const waiting = await requests.waitingOnUserPage({ userId: owner, limit: 20 });
      const pending = waiting.requests.filter(
        ({ request }) => request.originatingConnectionId === agent.id,
      );
      expect(pending.map(({ request }) => request.id)).toEqual([requestId]);
      expect((await requests.get(requestId))?.command?.command).toMatchObject(command);
      return { requestId, expectedRevision: (await requests.revision(requestId))! };
    };
    const decline = async (proposal: Awaited<ReturnType<typeof ask>>) => {
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          ...proposal,
          response: { kind: "form", answers: { decision: ["decline"] } },
        },
        { headers: host.ownerHeaders },
      );
      expect((await requests.get(proposal.requestId))?.status).toBe("declined");
    };
    for (const command of [
      { type: "thread.stop" },
      { type: "thread.done.set", done: true },
      { type: "thread.done.set", done: false },
      { type: "thread.rename", title: "Changed" },
      { type: "thread.group.set", groupId: null },
      { type: "run.interrupt", runId: run.runId },
    ]) {
      await decline(await ask({ ...command, threadId }));
    }
    expect(await state()).toEqual(before);
    await run.complete();

    const target = await task("Inbox", "full-access");
    const queue = (text: string) =>
      ask({
        type: "thread.sendMessage",
        threadId: target,
        delivery: "queue",
        content: [{ type: "text", text }],
      });
    const inputs = () =>
      database
        .selectFrom("threadInputs")
        .innerJoin("messages", "messages.id", "threadInputs.messageId")
        .select(["messages.content", "threadInputs.connectionId"])
        .where("threadInputs.threadId", "=", target)
        .execute();
    const first = await queue("First");
    expect(await inputs()).toEqual([]);
    expect(
      await database.selectFrom("runs").select("id").where("threadId", "=", target).execute(),
    ).toEqual([]);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "request.command.approve", idempotencyKey: randomUUID(), ...first },
      { headers: host.ownerHeaders },
    );
    const accepted = [{ connectionId: agent.id, content: [{ type: "text", text: "First" }] }];
    expect(await inputs()).toEqual(accepted);
    const second = await queue("Second");
    expect(second.requestId).not.toBe(first.requestId);
    expect(await inputs()).toEqual(accepted);
    await decline(second);
    expect(await inputs()).toEqual(accepted);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("wakes a direct connection on the outcome after approval removed the request from attention", async () => {
  const close: (() => Promise<unknown>)[] = [];
  const release = Promise.withResolvers<void>();
  const settle = CommandRequestStore.prototype.settle;
  const delayed = vi
    .spyOn(CommandRequestStore.prototype, "settle")
    .mockImplementation(async function (this: CommandRequestStore, id, outcome) {
      await release.promise;
      return settle.call(this, id, outcome);
    });
  const inspected = vi.spyOn(CommandRequestService.prototype, "reconcile");
  try {
    const { host, connect, call, rename } = await commandHome(close);
    const agent = await connect({ scope: "everything" });
    await host.store.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", agent.id)
      .execute();
    const ask = await call(agent.client, "opensteer_command", rename("Awaiting approval"));
    const requestId = RequestIdSchema.parse(ask.structuredContent?.requestId);
    const approval = testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.command.approve",
        requestId,
        idempotencyKey: randomUUID(),
        expectedRevision: (await host.store.requests.revision(requestId))!,
      },
      { headers: host.ownerHeaders },
    );
    await vi.waitFor(() => expect(delayed).toHaveBeenCalled(), { timeout: 15_000 });
    const read = (waitMs: number) =>
      call(agent.client, "opensteer_request_read", { requestId, waitMs });
    expect((await read(0)).structuredContent).toMatchObject({
      request: { status: "approved-running" },
    });
    inspected.mockClear();
    const waiting = read(25_000);
    await vi.waitFor(() => expect(inspected).toHaveBeenCalledWith(requestId), { timeout: 10_000 });
    const releasedAt = Date.now();
    release.resolve();
    await approval;
    const result = await waiting;
    expect(Date.now() - releasedAt).toBeLessThan(15_000);
    expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
      request: {
        status: "approved-done",
        outcome: { status: "done", result: { type: "harness.rename" } },
      },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain("Awaiting approval");
  } finally {
    release.resolve();
    delayed.mockRestore();
    inspected.mockRestore();
    for (const step of close) await step().catch(() => undefined);
  }
}, 75_000);

it("returns, waits or continues according to the originating task and only delivers a proposal outcome once", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, machine, task, mcp, call, rename } = await commandHome(close);
    const { toolsToken } = await dispatchCallerRun(host, machine, {
      key: "command-waits",
      title: "command-waits",
      threadId: await task("command-waits", "approval-required"),
    });
    const client = await mcp(new URL(hostInternalRoutePaths.mcp, host.origin), toolsToken);
    const ask = async (name: string, onPending: "return" | "notify" | "hold") => {
      const reply = await call(client, "opensteer_command", { ...rename(name), onPending });
      expect(reply.structuredContent, JSON.stringify(reply.content)).toMatchObject({
        status: "pending",
        waitingFor: "approval",
      });
      return {
        id: RequestIdSchema.parse(reply.structuredContent?.requestId),
        delivery: reply.structuredContent?.onPending,
      };
    };
    const read = (requestId: string, waitMs?: number) =>
      call(client, "opensteer_request_read", { requestId, ...(waitMs ? { waitMs } : {}) });
    const approve = async (requestId: ReturnType<typeof RequestIdSchema.parse>) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.command.approve",
          requestId,
          idempotencyKey: randomUUID(),
          expectedRevision: (await host.store.requests.revision(requestId))!,
        },
        { headers: host.ownerHeaders },
      );
    const deliveries = (requestId: ReturnType<typeof RequestIdSchema.parse>) =>
      host.store.database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", requestId)
        .execute();

    const manual = await ask("First name", "return");
    expect(manual.delivery).toBe("return");
    expect(await ask("First name", "notify")).toEqual(manual);
    expect((await read(manual.id, 5)).structuredContent).toMatchObject({
      request: { id: manual.id, status: "pending" },
    });
    await approve(manual.id);
    expect((await read(manual.id, 100)).structuredContent).toMatchObject({
      request: {
        id: manual.id,
        status: "approved-done",
        outcome: { status: "done", result: { type: "harness.rename" } },
      },
    });
    expect(await deliveries(manual.id)).toEqual([]);

    const notified = await ask("Second name", "notify");
    expect(notified.delivery).toBe("notify");
    expect(await ask("Second name", "return")).toEqual(notified);
    const waiting = read(notified.id, 15_000);
    await approve(notified.id);
    const receipt = await waiting;
    expect(receipt.structuredContent, JSON.stringify(receipt.content)).toMatchObject({
      request: {
        id: notified.id,
        status: "approved-done",
        outcome: { status: "done", result: { type: "harness.rename" } },
      },
    });
    expect(await deliveries(notified.id)).toEqual([{ status: "delivered" }]);
    expect(receipt.structuredContent).toMatchObject({ timedOut: false, deliveredHere: true });
    expect((await read(notified.id)).structuredContent).toEqual({
      request: receipt.structuredContent?.request,
    });
    expect(await deliveries(notified.id)).toEqual([{ status: "delivered" }]);

    const plain = await ask("Third name", "notify");
    await approve(plain.id);
    expect((await read(plain.id)).structuredContent).toMatchObject({
      request: { status: "approved-done" },
    });
    // A script can discard its result before the model sees it.
    const relay = await fetch(new URL(agentToolHostRoutePath, host.origin), {
      method: "POST",
      headers: { authorization: `Bearer ${toolsToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        callId: randomUUID(),
        name: "opensteer_request_read",
        input: { requestId: plain.id, waitMs: 100 },
      }),
    });
    expect(await relay.json()).toMatchObject({
      structuredContent: { request: { status: "approved-done" } },
    });
    expect(await deliveries(plain.id)).toEqual([{ status: "waiting" }]);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
});

it("describes the grant at the start of each session on the same connection", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, connect, connections, owner, mcp } = await commandHome(close);
    const agent = await connect({ scope: "selected", tasks: true, resources: [] });
    expect(agent.client.getInstructions()).not.toContain("Nothing was shared");
    expect((await agent.client.listTools()).tools.map(({ name }) => name)).toContain(
      "opensteer_task_create",
    );
    await connections.update(owner, {
      connectionId: agent.id,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: false, resources: [] },
    });
    const next = await mcp(new URL(mcpResourcePath, host.origin), agent.token);
    expect((await next.listTools()).tools.map(({ name }) => name)).toEqual(["opensteer_state"]);
    expect(next.getInstructions()).toContain(
      "Nothing was shared with you when this session began.",
    );
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
});

it("tells an agent to ask for Tasks instead of main computer files without opening a card", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const { host, machine, connect, call } = await commandHome(close);
    const agent = await connect({ scope: "selected", tasks: true, resources: [] });
    const home = await host.store.requireSelfDeviceId(machine.runnerId);
    const answer = await call(agent.client, "opensteer_command", {
      command: {
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: false, resources: [], files: [home] },
      },
    });
    expect(answer.structuredContent, JSON.stringify(answer.content)).toMatchObject({
      error: {
        code: "invalid_input",
        message: "Ask for Tasks to use files and commands on the main computer.",
      },
    });
    expect(
      await host.store.database
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .execute(),
    ).toEqual([]);
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
});

/**
 * The three tools (A5) on a real Home: what a caller may change is listed from the one rule,
 * a command goes through the one door, and what waits for the person opens a Request.
 */
it("lists, runs and puts to the person a Home command, for each kind of agent", async () => {
  const close: (() => Promise<unknown>)[] = [];
  try {
    const {
      host,
      machine,
      owner,
      clients,
      runFor,
      runIds,
      connections,
      connect,
      call,
      rename,
      task,
    } = await commandHome(close);
    // Your own agent at Full access: it lists the change, reads its input, and makes it now.
    const full = await runFor("full-access", "commands-full");
    const useStandard = { command: { type: "ui.activate", platform: "web", buildId: null } };
    expect((await call(full, "opensteer_command", useStandard)).isError).toBe(true);
    const available = (await call(full, "opensteer_commands", { family: "home" })).structuredContent
      ?.commands as { type: string }[];
    expect(available).toContainEqual(
      expect.objectContaining({ type: "ui.publish", answer: "now" }),
    );
    const search = async (client: Client, query: string) =>
      (await call(client, "opensteer_commands", { query })).structuredContent?.commands as {
        type: string;
        answer: string;
      }[];
    for (const query of ["custom interface", "theme", "switch"]) {
      const found = await search(full, query);
      expect(found.map(({ type }) => type)).toEqual(
        expect.arrayContaining(["ui.activate", "ui.publish"]),
      );
      expect(found.map(({ type }) => type)).not.toContain("ui.update");
    }
    expect((await search(full, "activate preferred design")).map(({ type }) => type)).toContain(
      "ui.activate",
    );
    expect((await search(full, "auto")).map(({ type }) => type)).toContain("trigger.status.set");
    expect((await search(full, "ui.activate"))[0]).toEqual({
      type: "ui.activate",
      answer: "person action",
      title: "Switch the active interface",
      family: "home",
    });
    expect((await search(full, "default model"))[0]?.type).toBe("execution.preferences.remember");
    expect((await search(full, "auto-resume usage limit")).map(({ type }) => type)).toContain(
      "settings.usageLimitRecovery.set",
    );
    expect(await search(full, "notifications")).toEqual([]);
    expect(await search(full, "time zone")).toEqual([]);
    expect(await search(full, "plugins")).toHaveLength(15);
    for (const type of ["thread.visit"]) {
      const lookup = await call(full, "opensteer_commands", { type });
      expect(lookup.structuredContent).toMatchObject({
        error: { code: "access_denied", message: "Only the person can do this, in Opensteer." },
      });
      expect((await call(full, "opensteer_command", { command: { type } })).content).toEqual(
        lookup.content,
      );
    }
    expect(available).toContainEqual(
      expect.objectContaining({ type: "ui.activate", answer: "person action" }),
    );
    expect(
      (await call(full, "opensteer_commands", { type: "ui.activate" })).structuredContent?.input,
    ).toMatchObject({
      required: expect.arrayContaining(["expectedActiveBuildId", "platform", "buildId"]),
    });
    expect(available.map((item) => item.type)).not.toContain("ui.update");
    const families = await call(full, "opensteer_commands", {});
    expect(families.structuredContent?.families).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          family: "engines",
          samples: expect.arrayContaining(["Add an AI engine account"]),
        }),
      ]),
    );
    // Its mode as the Home has it now marks its list, never the one its token was minted with
    // (G1): the person lowers this Run's mode, and the same command now asks.
    const marked = async () =>
      (
        ((await call(full, "opensteer_commands", { family: "engines" })).structuredContent
          ?.commands ?? []) as { type: string; answer: string }[]
      ).find(({ type }) => type === "harness.rename")?.answer;
    expect(await marked()).toBe("now");
    await host.store.database
      .updateTable("runs")
      .set({ accessMode: "approval-required" })
      .where("id", "=", runIds["commands-full"] as never)
      .execute();
    expect(await marked()).toBe("ask");
    expect((await search(full, "ui.publish"))[0]?.answer).toBe("ask");
    expect((await search(full, "ui.activate"))[0]?.answer).toBe("person action");
    const rejected = await call(full, "opensteer_command", {
      command: { type: "ui.publish", platform: "web", path: "sample", activate: true },
      onPending: "return",
    });
    expect(rejected.structuredContent).toMatchObject({ error: { code: "invalid_input" } });

    await host.store.database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", runIds["commands-full"] as never)
      .execute();
    const page = await call(full, "opensteer_commands", { family: "engines" });
    const engineCounts = (
      families.structuredContent!.families as {
        family: string;
        now: number;
        ask: number;
        nowOrAsk: number;
      }[]
    ).find(({ family }) => family === "engines")!;
    expect(engineCounts.now + engineCounts.ask + engineCounts.nowOrAsk).toBe(
      (page.structuredContent!.commands as unknown[]).length,
    );
    expect(page.structuredContent?.commands).toEqual(
      expect.arrayContaining([
        { type: "harness.rename", title: expect.any(String), answer: "now" },
      ]),
    );
    const schema = await call(full, "opensteer_commands", { type: "harness.rename" });
    expect(JSON.stringify(schema.structuredContent?.input)).not.toContain("idempotencyKey");
    expect((await call(full, "opensteer_command", rename("Work"))).structuredContent).toMatchObject(
      { status: "done" },
    );
    expect(await host.store.getHarnessInstance(machine.harnessInstanceId as never)).toMatchObject({
      name: "Work",
    });
    for (const command of [
      { type: "viewer.quietTasks.update", quietTaskDays: 7 },
      { type: "settings.aiSetup.finish" },
      { type: "settings.idleCompaction.set", policy: { mode: "off" } },
    ]) {
      const changed = await call(full, "opensteer_command", { command });
      expect(
        changed.structuredContent,
        JSON.stringify({ command, content: changed.content }),
      ).toMatchObject({
        status: "done",
      });
    }
    expect(
      (await call(full, "opensteer_state", { area: "settings" })).structuredContent,
    ).toMatchObject({
      area: "settings",
      view: {
        accessMode: expect.any(String),
        quietTaskDays: 7,
        aiSetup: "done",
        idleCompactionPolicy: { mode: "off" },
      },
    });

    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "viewer.quietTasks.update",
        idempotencyKey: randomUUID(),
        quietTaskDays: 1,
      },
      { headers: host.ownerHeaders },
    );
    expect(
      (await call(full, "opensteer_state", { area: "settings" })).structuredContent,
    ).toMatchObject({
      view: { quietTaskDays: 1, idleCompactionPolicy: { mode: "off" } },
    });

    // A door command's admission from a Run reads that Run's row once, in a counted number of
    // statements (rule 7: your own agents' paths stay as cheap as before).
    const counted = await dispatchCallerRun(host, machine, {
      key: "commands-counted",
      title: "commands-counted",
      threadId: await task("commands-counted", "full-access"),
    });
    // Counted on the admission's own connection only: the Home's background work runs on others.
    const issued: { readonly client: pg.Client; readonly text: string }[] = [];
    const query = pg.Client.prototype.query;
    const counting = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0] as string | { readonly text?: string } | undefined;
      issued.push({
        client: this,
        text: typeof first === "string" ? first : (first?.text ?? "<unknown>"),
      });
      return Reflect.apply(query, this, args) as never;
    });
    const marker = "select 'admission counted from here' as marker";
    try {
      await host.store.database.transaction().execute(async (transaction) => {
        await sql.raw(marker).execute(transaction);
        await admitCommand(transaction, {
          ownerUserId: owner,
          subject: { kind: "binding", bindingId: `run:${counted.runId}` },
          command: rename("Counted").command as never,
        });
      });
    } finally {
      counting.mockRestore();
    }
    // Its slot is the computer's: the Runs below need it.
    await counted.complete();
    const start = issued.findIndex((statement) => statement.text === marker);
    const admitting = issued[start]!.client;
    const admission = issued
      .slice(start + 1)
      .filter((statement) => statement.client === admitting)
      .map((statement) => statement.text);
    admission.splice(admission.findIndex((statement) => /^commit\b/iu.test(statement)));
    expect(
      admission.filter((statement) => /from "runs" inner join "threads"/u.test(statement)),
      admission.join("\n"),
    ).toHaveLength(1);
    // The Run's row, the owner, the Home's settings: the Run read once, not twice.
    expect(admission, admission.join("\n")).toHaveLength(3);

    // Supervised: the same command waits for the person; a Run's call is held for the answer.
    const supervised = await runFor("approval-required", "commands-supervised");
    const held = call(supervised, "opensteer_command", { ...rename("Asked"), reason: "Clearer" });
    const request = await waitForValue(
      async () =>
        (await host.store.database
          .selectFrom("requests")
          .select(["id", "command"])
          .where("status", "=", "pending")
          .where("command", "is not", null)
          .executeTakeFirst()) ?? undefined,
    );
    expect(request.command).toMatchObject({ type: "harness.rename", agentReason: "Clearer" });
    // Another agent's answer to that Request opens nothing for the person to approve: it is
    // pointed at the Request they already have, in the words every tool uses for it.
    const answering = await connect({ scope: "everything" }, "Answering agent");
    expect(
      (
        await call(answering.client, "opensteer_command", {
          command: {
            type: "request.respond",
            requestId: request.id,
            expectedRevision: (await host.store.requests.revision(request.id))!,
            response: { kind: "form", answers: { decision: ["approve"] } },
          },
        })
      ).structuredContent,
    ).toEqual({
      status: "pending",
      requestId: request.id,
      link: `[Request](opensteer:${request.id})`,
      waitingFor: "person-action",
      onPending: "return",
      next: `Tell the person Opensteer is waiting for their OK at ${new URL(host.origin).origin}/?ask=${request.id}. This waits for the person in Opensteer. opensteer_request_read with requestId shows the status or waits for a decision.`,
    });
    expect(await host.store.requests.get(request.id)).toMatchObject({ status: "pending" });
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: request.id,
        expectedRevision: (await host.store.requests.revision(request.id))!,
        response: { kind: "form", answers: { decision: ["decline"] } },
      } as never,
      { headers: host.ownerHeaders },
    );
    const declined = await held;
    expect(declined.isError).not.toBe(true);
    expect(declined.structuredContent).toMatchObject({ status: "declined", requestId: request.id });
    expect(await host.store.requests.get(request.id)).toMatchObject({ status: "declined" });
    expect(await host.store.getHarnessInstance(machine.harnessInstanceId as never)).toMatchObject({
      name: "Work",
    });

    // A connected agent with everything: through the door as the connection, recorded by the
    // store as the connection's, and no direct-work operation.
    const everything = await connect({ scope: "everything" });
    expect((await call(everything.client, "opensteer_command", useStandard)).isError).toBe(true);
    expect(
      (await call(everything.client, "opensteer_state", { area: "ui" })).structuredContent,
    ).toMatchObject({
      area: "ui",
      view: {
        hostApiVersion: expect.any(Number),
        platforms: {
          web: { active: null, builds: [] },
          mobile: { active: null, builds: [] },
        },
      },
    });

    const done = await call(everything.client, "opensteer_command", rename("From a connection"));
    expect(done.structuredContent).toMatchObject({ status: "done" });
    const ledger = await host.store.database
      .selectFrom("commands")
      .select(["type", "authoritySource"])
      .where("type", "=", "harness.rename")
      .execute();
    expect(ledger).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          authoritySource: expect.objectContaining({ callerKey: `connection:${everything.id}` }),
        }),
      ]),
    );
    expect(
      await host.store.database
        .selectFrom("agentOperations")
        .select("id")
        .where("connectionId", "=", everything.id)
        .execute(),
    ).toEqual([]);

    // Every area reads what the person's apps read, cut to the caller (AC1).
    for (const area of [
      "settings",
      "connections",
      "devices",
      "access",
      "chats",
      "engines",
      "requests",
      "activity",
    ]) {
      const read = await call(full, "opensteer_state", { area });
      expect(read.isError, `${area}: ${JSON.stringify(read.content)}`).not.toBe(true);
      expect(read.structuredContent).toMatchObject({ area });
    }
    // A selected grant sees the devices of the apps it holds, and no other.
    const devicesSeen = async (client: Client) =>
      (
        (await call(client, "opensteer_state", { area: "devices" })).structuredContent!.view as {
          machines: { id: string }[];
        }
      ).machines.map(({ id }) => id);
    const everyDevice = await devicesSeen(full);
    expect(everyDevice.length).toBeGreaterThan(0);
    // The devices of what the grant is lent now: an app the person allows shows its device, and so
    // does one they never chose, which follows the device; one they refuse and one on no device
    // show none, byte for byte alike.
    const mac = everyDevice[0]!;
    const approve = (name: string, bundleId: string, rule: "allow" | "refuse") =>
      seedDeviceApproval(host.store.database, {
        id: randomUUID(),
        ownerUserId: host.ownerId,
        deviceId: mac,
        name,
        app: { bundleId, displayName: name },
        blockedAt: rule === "refuse" ? new Date() : null,
      });
    await approve("Notes", "com.apple.Notes", "allow");
    await approve("Mail", "com.apple.mail", "refuse");
    const devicesState = async (bundleId: string, deviceId = mac) => {
      const holder = await connect({
        scope: "selected",
        tasks: false,
        resources: [{ ...macAppTarget(deviceId, bundleId), access: "read-write" }],
      });
      return JSON.stringify(
        (await call(holder.client, "opensteer_state", { area: "devices" })).structuredContent,
      );
    };
    expect(await devicesState("com.apple.Notes")).toContain(mac);
    const never = await devicesState("com.apple.mail", createId("device"));
    expect(never).not.toContain(mac);
    expect(await devicesState("com.apple.mail")).toBe(never);
    expect(await devicesState("com.apple.Safari")).toContain(mac);
    // Engine accounts as the person's own snapshot reads them, with the work location their
    // commands name, and none of the source fields the person typed (ruling 3). Whose account one
    // was before a move is for the person alone.
    await host.store.database
      .updateTable("harnessInstances")
      .set({ wasSignedInAs: "me@example.test" })
      .where("id", "=", machine.harnessInstanceId as never)
      .execute();
    const forThePerson = await testRpcData(
      host.origin,
      "resources.detail.get",
      { kind: "harness" },
      { headers: host.ownerHeaders },
    );
    expect(JSON.stringify(forThePerson)).toContain('"wasSignedInAs":"me@example.test"');
    for (const [tool, input] of [
      ["opensteer_state", { area: "engines" }],
      ["opensteer_ai_account_list", {}],
    ] as const) {
      const read = await call(full, tool, input);
      expect(read.isError, JSON.stringify(read.content)).not.toBe(true);
      expect(JSON.stringify(read)).toContain(machine.harnessInstanceId);
      expect(JSON.stringify(read)).not.toMatch(/me@example\.test|wasSignedInAs|cameFrom/u);
    }
    const engines = await call(full, "opensteer_state", { area: "engines" });
    const harnesses = (engines.structuredContent!.view as { harnesses: Record<string, unknown>[] })
      .harnesses;
    expect(harnesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: machine.harnessInstanceId,
          environmentId: machine.environmentId,
          name: expect.any(String),
          enabled: expect.any(Boolean),
        }),
      ]),
    );
    for (const harness of harnesses) expect(harness).not.toHaveProperty("config");
    expect(engines.structuredContent).toMatchObject({
      view: {
        drivers: expect.arrayContaining([
          expect.objectContaining({
            environmentId: machine.environmentId,
            driverKind: expect.any(String),
            readiness: expect.any(String),
          }),
        ]),
      },
    });
    expect(JSON.stringify(engines.structuredContent)).not.toMatch(
      /manualCommand|verificationUrl|authorizationUrl|userCode|defaultValue/iu,
    );
    const configuration = await call(full, "opensteer_commands", {
      type: "harness.model.configure",
    });
    expect(configuration.structuredContent).toMatchObject({
      sources: { nativeModelId: expect.stringContaining("modelPage") },
    });
    const modelPage = { harnessInstanceId: machine.harnessInstanceId };
    const modelRead = await call(full, "opensteer_state", { area: "engines", modelPage });
    expect(modelRead.structuredContent, JSON.stringify(modelRead.content)).toMatchObject({
      view: {
        models: expect.arrayContaining([
          expect.objectContaining({ nativeModelId: expect.any(String) }),
        ]),
      },
    });
    expect((await call(full, "opensteer_state", { area: "devices", modelPage })).isError).toBe(
      true,
    );
    // A model the engine does not list: named for the account, then set for new tasks.
    const setModels = (modelIds: string[]) =>
      call(full, "opensteer_command", {
        command: {
          type: "harness.extraModels.set",
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
          modelIds,
        },
      });
    expect((await setModels(["openai/gpt-9-sol", "house-model"])).structuredContent).toMatchObject({
      status: "done",
      result: { harness: { extraModelIds: ["openai/gpt-9-sol", "house-model"] } },
    });
    const accountId = HarnessInstanceIdSchema.parse(machine.harnessInstanceId);
    const withExtra = await host.store.getHarnessCatalog(machine.environmentId, accountId);
    expect(withExtra?.models.slice(-2)).toMatchObject([
      { modelId: "gpt-9-sol", nativeModelId: "openai/gpt-9-sol", providerId: "openai" },
      { modelId: "house-model", options: [] },
    ]);
    const { driverKind } = (await host.store.getHarnessInstance(accountId))!;
    const setDefault = (defaultModel: object | null) =>
      call(full, "opensteer_command", {
        command: { type: "execution.preferences.remember", defaultModel },
      });
    await setDefault({
      driverKind,
      modelSelection: { modelId: "gpt-9-sol", options: {}, providerId: "openai" },
    });
    const starts = () => newTaskSelection(host.store, host.ownerId, machine.environmentId);
    expect(await starts()).toMatchObject({
      harnessInstanceId: machine.harnessInstanceId,
      modelSelection: { modelId: "gpt-9-sol" },
    });
    // Without the model the account goes back to what it ran before, and nothing fails.
    await setModels([]);
    expect((await starts())?.modelSelection.modelId).not.toBe("gpt-9-sol");
    await setDefault(null);
    const addEngine = await call(full, "opensteer_commands", { type: "harness.create" });
    expect(addEngine.structuredContent).toMatchObject({
      sources: {
        driverKind: expect.stringContaining("drivers[].driverKind"),
        sourceId: expect.stringContaining("drivers[].sources[].sourceId"),
      },
    });
    const sessions = await call(full, "opensteer_state", { area: "sessions" });
    expect(sessions.structuredContent, JSON.stringify(sessions.content)).toMatchObject({
      view: {
        sessions: expect.arrayContaining([
          expect.objectContaining({ id: expect.any(String), lastSeenAt: expect.any(String) }),
        ]),
      },
    });
    expect(JSON.stringify(sessions.structuredContent)).not.toMatch(
      /userAgent|current|accessHash|cookie|token/iu,
    );
    const sources = await call(full, "opensteer_state", { area: "browser-sources" });
    expect(sources.structuredContent, JSON.stringify(sources.content)).toMatchObject({
      view: { sources: expect.any(Array) },
    });
    const remote = await call(full, "opensteer_state", { area: "remote-access" });
    expect(remote.structuredContent, JSON.stringify(remote.content)).toMatchObject({
      view: { mode: expect.any(String), generation: expect.any(Number) },
    });
    // Below Full access, your own agent's requests area is its own task tree's, not every task's.
    const asker = await runFor("approval-required", "commands-asker");
    const stranger = await runFor("approval-required", "commands-stranger");
    const asked = call(asker, "opensteer_command", { ...rename("Asked again"), reason: "Mine" });
    const treeAsk = await waitForValue(
      async () =>
        (await host.store.database
          .selectFrom("requests")
          .select("id")
          .where("status", "=", "pending")
          .where("command", "is not", null)
          .executeTakeFirst()) ?? undefined,
    );
    const requestsOf = async (client: Client) =>
      (
        (await call(client, "opensteer_state", { area: "requests" })).structuredContent!.view as {
          requests: { request: { id: string } }[];
        }
      ).requests.map(({ request }) => request.id);
    expect(await requestsOf(asker)).toContain(treeAsk.id);
    expect(await requestsOf(stranger)).not.toContain(treeAsk.id);
    expect(await requestsOf(full)).toContain(treeAsk.id);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: treeAsk.id,
        expectedRevision: (await host.store.requests.revision(treeAsk.id))!,
        response: { kind: "form", answers: { decision: ["decline"] } },
      } as never,
      { headers: host.ownerHeaders },
    );
    expect((await asked).isError).not.toBe(true);
    const someone = await connect({ scope: "everything" });
    const other = await connect({ scope: "everything" }, "Another connected agent");
    const seen = await call(someone.client, "opensteer_state", { area: "connections" });
    expect(
      (seen.structuredContent!.view as { connections: { id: string }[] }).connections.map(
        ({ id }) => id,
      ),
    ).toEqual(expect.arrayContaining([someone.id, other.id]));
    const directoryActivity = await call(someone.client, "opensteer_state", {
      area: "connections",
      connectionId: other.id,
    });
    expect(directoryActivity.isError).not.toBe(true);
    expect(directoryActivity.structuredContent).toMatchObject({
      area: "connections",
      view: { operations: [], nextBefore: null },
    });
    // Chats are other connections, for every connected agent.
    const chats = await call(someone.client, "opensteer_state", { area: "chats" });
    expect(chats.isError).toBe(true);
    const otherConnection = await call(someone.client, "opensteer_commands", {
      type: "channel.me.link",
    });
    expect(otherConnection.structuredContent).toMatchObject({
      error: { code: "access_denied", message: expect.stringContaining("another connection") },
    });
    expect(
      (await call(someone.client, "opensteer_command", { command: { type: "channel.me.link" } }))
        .content,
    ).toEqual(otherConnection.content);
    const tasksOnly = await connect({ scope: "selected", tasks: true, resources: [] });
    const automations = await call(tasksOnly.client, "opensteer_automation_list", {});
    expect(automations.structuredContent, JSON.stringify(automations.content)).toMatchObject({
      automations: [],
    });
    const automationRead = await call(tasksOnly.client, "opensteer_commands", {
      type: "trigger.cancel",
    });
    expect(automationRead.structuredContent, JSON.stringify(automationRead.content)).toMatchObject({
      sources: {
        triggerId: "opensteer_automation_list → automations[].id",
        occurrenceId: "opensteer_automation_read → occurrences[].id",
      },
    });
    const selectedDirectory = await call(tasksOnly.client, "opensteer_state", {
      area: "connections",
    });
    expect(selectedDirectory.structuredContent!.view).toMatchObject({
      connections: [{ id: tasksOnly.id }],
    });
    const forbiddenDirectoryActivity = await call(tasksOnly.client, "opensteer_state", {
      area: "connections",
      connectionId: other.id,
    });
    expect(forbiddenDirectoryActivity.isError).toBe(true);
    const selectedUi = await call(tasksOnly.client, "opensteer_command", useStandard);
    expect(selectedUi.isError).toBe(true);
    expect(selectedUi.structuredContent).toMatchObject({
      error: { code: "access_denied", message: expect.stringContaining("whole-Home") },
    });
    for (const area of [
      "settings",
      "engines",
      "chats",
      "ui",
      "sessions",
      "browser-sources",
      "remote-access",
    ])
      // Area names are public: the refusal names the connection's own limit, not a missing item.
      expect(
        (await call(tasksOnly.client, "opensteer_state", { area })).structuredContent,
        area,
      ).toMatchObject({
        error: {
          code: "access_denied",
          message: `This connection's access doesn't include the ${area} area.`,
        },
      });
    // A family is public too: one this connection holds nothing in lists nothing; a typo says so.
    expect(
      (await call(tasksOnly.client, "opensteer_commands", { family: "engines" })).structuredContent,
    ).toEqual({ family: "engines", commands: [] });
    expect(
      (await call(tasksOnly.client, "opensteer_commands", { family: "no-such-family" }))
        .structuredContent,
    ).toMatchObject({
      error: { code: "invalid_input", message: expect.stringContaining("No such family.") },
    });
    const own = await call(tasksOnly.client, "opensteer_state", { area: "activity" });
    expect(own.isError).not.toBe(true);

    // State is admitted like a command, from the live grant (AD2): narrowed, it is seen at once.
    const narrowing = await connect({ scope: "everything" });
    expect(
      (await call(narrowing.client, "opensteer_state", { area: "settings" })).isError,
    ).not.toBe(true);
    await connections.update(owner, {
      connectionId: narrowing.id,
      expectedRevision: 1,
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const narrowed = await call(narrowing.client, "opensteer_state", { area: "settings" });
    // Not offered any longer, so not there: the tool is gone from its list.
    expect(narrowed.isError).toBe(true);

    // A Supervised connection: exactly one Request, the door's; Disconnect closes it, and
    // nothing runs (X9).
    const asking = await connect({ scope: "everything" });
    await host.store.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", asking.id)
      .execute();
    const pending = await call(asking.client, "opensteer_command", rename("Asked by a connection"));
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    const askedBy = await host.store.database
      .selectFrom("requests")
      .select(["id", "command", "status", "originatingThreadId"])
      .where("originatingConnectionId", "=", asking.id)
      .execute();
    expect(askedBy).toHaveLength(1);
    expect(askedBy[0]!.command).toMatchObject({ type: "harness.rename" });
    // The connection asked for itself: no task holds its ask.
    expect(askedBy[0]!.originatingThreadId).toBeNull();
    // The person's Disconnect, as the app sends it: it stops the lineage.
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "connection.revoke", idempotencyKey: randomUUID(), connectionId: asking.id } as never,
      { headers: host.ownerHeaders },
    );
    await waitForValue(async () =>
      (await host.store.requests.get(askedBy[0]!.id as never))?.status === "cancelled"
        ? true
        : undefined,
    );
    expect(await host.store.getHarnessInstance(machine.harnessInstanceId as never)).toMatchObject({
      name: "From a connection",
    });

    // Activity says who did it, in one list (C5, AC5): a connection by its own name, done,
    // asked, declined and approved.
    type Activity = {
      operations: unknown[];
      commands?: { sentence: string; status: string; outcome: string | null; type: string }[];
    };
    const activityOf = async (input: { connectionId: string }) =>
      (await testRpcData(host.origin, "connections.activity", input as never, {
        headers: host.ownerHeaders,
      })) as Activity;
    const doneByConnection = await activityOf({ connectionId: everything.id });
    expect(doneByConnection.commands).toEqual([
      expect.objectContaining({
        type: "harness.rename",
        status: "done",
        sentence: expect.stringMatching(/^Commands agent renamed an AI engine account/u),
      }),
    ]);
    const reviewed = await connect({ scope: "everything" }, "Reviewed agent");
    await host.store.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", reviewed.id)
      .execute();
    const askOf = async (name: string) => {
      expect(
        (await call(reviewed.client, "opensteer_command", rename(name))).structuredContent,
      ).toMatchObject({ status: "pending" });
      return waitForValue(
        async () =>
          (await host.store.database
            .selectFrom("requests")
            .select(["id", "command"])
            .where("status", "=", "pending")
            .where(sql<string>`command->'proposer'->>'key'`, "=", `connection:${reviewed.id}`)
            .executeTakeFirst()) ?? undefined,
      );
    };
    const first = await askOf("Approved name");
    expect((await activityOf({ connectionId: reviewed.id })).commands).toEqual([
      expect.objectContaining({
        status: "asked",
        sentence: expect.stringMatching(/^Reviewed agent asked to rename an AI engine account/u),
      }),
    ]);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.command.approve",
        idempotencyKey: randomUUID(),
        requestId: first.id,
        expectedRevision: (await host.store.requests.revision(first.id))!,
      } as never,
      { headers: host.ownerHeaders },
    );
    await waitForValue(async () =>
      ((await activityOf({ connectionId: reviewed.id })).commands ?? []).some(
        ({ outcome }) => outcome === "done",
      )
        ? true
        : undefined,
    );
    // A declined ask is answered at once as declined for a while after, so the other is second.
    const second = await askOf("Declined name");
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: second.id,
        expectedRevision: (await host.store.requests.revision(second.id))!,
        response: { kind: "form", answers: { decision: ["decline"] } },
      } as never,
      { headers: host.ownerHeaders },
    );
    const settled = (await activityOf({ connectionId: reviewed.id })).commands ?? [];
    // One list, newest first: the declined ask, then the approved one, done.
    expect(settled.map(({ status, outcome }) => [status, outcome])).toEqual([
      ["declined", null],
      ["approved", "done"],
    ]);
    for (const { sentence } of settled) expect(sentence).toMatch(/^Reviewed agent asked to /u);

    // Caller policy is independent of inputs. A denied type never reveals a schema.
    const selected = await connect({ scope: "selected", tasks: true, resources: [] });
    const listed = await call(selected.client, "opensteer_commands", {});
    expect(JSON.stringify(listed.structuredContent)).not.toContain("engines");
    const outside = await call(selected.client, "opensteer_command", rename("Outside"));
    const unknown = await call(selected.client, "opensteer_command", {
      command: { type: "no.such.command" },
    });
    expect(unknown.isError).toBe(true);
    expect(outside.isError).toBe(true);
    expect(unknown.structuredContent).toMatchObject({ error: { code: "invalid_input" } });
    expect(outside.structuredContent).toMatchObject({
      error: { code: "access_denied", message: expect.stringContaining("whole-Home") },
    });
    for (const type of ["harness.rename", "ui.activate", "ui.publish"]) {
      const lookup = await call(selected.client, "opensteer_commands", { type });
      const bad = await call(selected.client, "opensteer_command", {
        command: { type, invalid: "ignored" },
      });
      expect(lookup.isError).toBe(true);
      expect(bad.isError).toBe(true);
      expect(lookup.content).toEqual(outside.content);
      expect(bad.content).toEqual(outside.content);
      expect(lookup.structuredContent).not.toHaveProperty("input");
      expect(JSON.stringify(lookup)).not.toContain("expectedActiveBuildId");
    }
    expect(await search(selected.client, "Use this interface")).toEqual([]);
    const mixed = (await search(selected.client, "rename interface")).map(({ type }) => type);
    expect(mixed).toContain("thread.rename");
    expect(mixed).not.toContain("ui.activate");
    expect(mixed).not.toContain("ui.publish");
    // A selected grant with Tasks can rename in its lineage. All other targets look absent.
    const lineageTask = await task("Started by the selected agent", "full-access");
    await host.store.database
      .updateTable("threads")
      .set({ originConnectionId: selected.id } as never)
      .where("id", "=", lineageTask)
      .execute();
    // The older task tools are the same commands through the same door (rule 2, A3): one of the
    // person's own agents, at Full access, resuming or reconfiguring this connection's task gives
    // that lineage more than it holds; the door puts it to the person and nothing changes.
    const ownAgent = full;
    await host.store.database
      .updateTable("threads")
      .set({ inputQueuePaused: true, inputQueuePausedBy: owner } as never)
      .where("id", "=", lineageTask)
      .execute();
    const lineageState = async () =>
      host.store.database
        .selectFrom("threads")
        .select(["inputQueuePaused", "modelSelection"])
        .where("id", "=", lineageTask)
        .executeTakeFirstOrThrow();
    const before = await lineageState();
    const resumed = await call(ownAgent, "opensteer_task_resume", { taskId: lineageTask });
    const configured = await call(ownAgent, "opensteer_task_configure", {
      taskId: lineageTask,
      modelSelection: { modelId: "gpt-5.6-sol", options: { effort: "high" }, providerId: "openai" },
    });
    for (const response of [resumed, configured]) {
      expect(response.isError).not.toBe(true);
      const requestId = RequestIdSchema.parse(response.structuredContent?.requestId);
      expect(response.structuredContent).toMatchObject({
        status: "pending",
        waitingFor: "approval",
        link: `[Request](opensteer:${requestId})`,
        next: expect.stringContaining("opensteer_request_read"),
      });
    }
    expect(await lineageState()).toEqual(before);
    await host.store.database
      .updateTable("threads")
      .set({ inputQueuePaused: false, inputQueuePausedBy: null } as never)
      .where("id", "=", lineageTask)
      .execute();

    const renameTask = (threadId: ThreadId, title: string) => ({
      command: { type: "thread.rename", threadId, title },
    });
    // Its own lineage's task is within its reach, and the connection is at Full access: the rule
    // runs the rename now, by the agents' task handler, and nothing is put to the person.
    const renaming = await call(
      selected.client,
      "opensteer_command",
      renameTask(lineageTask, "Renamed by it"),
    );
    expect(renaming.structuredContent).toMatchObject({
      status: "done",
      result: { type: "thread.rename", thread: { id: lineageTask, title: "Renamed by it" } },
    });
    expect(
      (
        await host.store.database
          .selectFrom("threads")
          .select("title")
          .where("id", "=", lineageTask)
          .executeTakeFirstOrThrow()
      ).title,
    ).toBe("Renamed by it");
    expect(
      await host.store.database
        .selectFrom("requests")
        .select("id")
        .where("originatingConnectionId", "=", selected.id)
        .execute(),
    ).toEqual([]);
    const theirs = await task("The person's lineageTask task", "full-access");
    const recheck = vi
      .spyOn(RunnerRegistry.prototype, "recheckThreadStop")
      .mockResolvedValue({ proven: false });
    try {
      for (const type of ["thread.stop.recheck", "thread.backgroundWork.stop"]) {
        const stop = (threadId: ThreadId) =>
          call(selected.client, "opensteer_command", {
            command: { type, threadId },
            onPending: "return",
          });
        expect((await stop(lineageTask)).structuredContent).toMatchObject({
          status: "done",
          result: type === "thread.stop.recheck" ? { type, proven: false } : { type },
        });
        const outside = await stop(theirs);
        expect(outside.structuredContent).toMatchObject({ error: { code: "not_found" } });
        expect(outside.content).toEqual((await stop(createId("thread"))).content);
      }
      expect(recheck).toHaveBeenCalledTimes(1);
    } finally {
      recheck.mockRestore();
    }
    const elsewhere = await call(
      selected.client,
      "opensteer_command",
      renameTask(theirs, "Not its to rename"),
    );
    expect(elsewhere.isError).toBe(true);
    const absent = await call(
      selected.client,
      "opensteer_command",
      renameTask(createId("thread"), "Absent"),
    );
    expect(elsewhere.structuredContent).toMatchObject({ error: { code: "not_found" } });
    expect(elsewhere.content).toEqual(absent.content);
    expect(elsewhere.structuredContent).toEqual(absent.structuredContent);
    expect(
      (
        await host.store.database
          .selectFrom("threads")
          .select("title")
          .where("id", "=", theirs)
          .executeTakeFirstOrThrow()
      ).title,
    ).toBe("The person's lineageTask task");

    // The operation is about the thing the command governs (AC3): a grant holding profile A
    // has its session admit an operation on A, and never one on B, whose answer reads as
    // something that does not exist (AC2).
    const profile = (name: string) =>
      host.store.createBrowserProfile({
        name,
        ownerId: owner,
        homeRunnerId: machine.runnerId,
        idempotencyKey: randomUUID(),
      });
    const [a, b] = [await profile("Work"), await profile("Private")];
    const holdsA = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: a.id }],
    });
    for (const area of ["sessions", "remote-access", "browser-sources", "engines", "ui"])
      expect((await call(holdsA.client, "opensteer_state", { area })).isError).toBe(true);
    const renameProfile = (profileId: string) => ({
      command: { type: "browser.profile.rename", profileId, name: "Renamed" },
    });
    const onA = await call(holdsA.client, "opensteer_command", renameProfile(a.id));
    expect(onA.isError, JSON.stringify(onA.content)).not.toBe(true);
    const onB = await call(holdsA.client, "opensteer_command", renameProfile(b.id));
    const nothing = await call(
      holdsA.client,
      "opensteer_command",
      renameProfile(createId("browserProfile")),
    );
    expect(onB.isError).toBe(true);
    expect(JSON.stringify(onB.content)).toBe(JSON.stringify(nothing.content));
    // A browser grant alone can see its own proposals. It cannot see a task's
    // or another connection's request, even if both use the same profile.
    await host.store.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", holdsA.id)
      .execute();
    const direct = await call(holdsA.client, "opensteer_command", renameProfile(a.id));
    expect(direct.structuredContent, JSON.stringify(direct.content)).toMatchObject({
      status: "pending",
      onPending: "return",
    });
    const profileRequest = RequestIdSchema.parse(direct.structuredContent?.requestId);
    const directRead = await call(holdsA.client, "opensteer_request_read", {
      requestId: profileRequest,
      waitMs: 10,
    });
    expect(directRead.structuredContent, JSON.stringify(directRead.content)).toMatchObject({
      request: { id: profileRequest, status: "pending" },
    });
    expect(
      (await call(holdsA.client, "opensteer_request_read", { requestId: request.id })).isError,
    ).toBe(true);
    expect(
      (await call(everything.client, "opensteer_request_read", { requestId: profileRequest }))
        .isError,
    ).toBe(true);
    const watching = call(holdsA.client, "opensteer_request_read", {
      requestId: profileRequest,
      waitMs: 5_000,
    });
    await call(holdsA.client, "opensteer_command", { withdraw: profileRequest });
    expect((await watching).structuredContent).toMatchObject({
      request: { id: profileRequest, status: "withdrawn" },
    });
    // Nor can a selected grant learn through its own Request what lies outside it (rule 5): one
    // that holds Tasks (so it reads its Requests) and profile A proposes a grant naming profile B,
    // and reads that Request back. The person's card names the profile; what the agent reads
    // carries no note at all.
    const profileAsker = await connect(
      {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "browser-profile", profileId: a.id }],
      },
      "Asking agent",
    );
    const widening = await call(profileAsker.client, "opensteer_command", {
      command: {
        type: "connection.update",
        connectionId: profileAsker.id,
        expectedRevision: 1,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [
            { kind: "browser-profile", profileId: a.id },
            { kind: "browser-profile", profileId: b.id },
          ],
        },
      },
    });
    expect(widening.structuredContent, JSON.stringify(widening.content)).toMatchObject({
      status: "pending",
    });
    const widenAsk = (await host.store.requests.get(
      (widening.structuredContent as { requestId: string }).requestId as never,
    ))!;
    expect(widenAsk.command!.notes).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "“Private”" })]),
    );
    const readBack = await call(profileAsker.client, "opensteer_state", { area: "requests" });
    const readText = JSON.stringify(readBack.structuredContent);
    expect(readText).toContain(widenAsk.id);
    expect(readText).not.toContain("Private");
    expect(readText).not.toContain('"notes"');
    // What it reads of its own proposal is what it sent and a status: never the Home's sentence.
    expect(readText).not.toContain("Change a connected agent");
    // C1: once the person takes away what a proposal is about, the agent no longer sees it at all,
    // in its requests or its activity, while the person keeps a faithful record.
    const holdsAWithTasks = await connect(
      {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "browser-profile", profileId: a.id }],
      },
      "Renaming agent",
    );
    // Supervised, so its rename of a profile it holds is put to the person: at Full access the
    // rule runs it now (as `holdsA` did above), and there would be no proposal to take away.
    await host.store.database
      .updateTable("agentConnections")
      .set({ accessMode: "approval-required" })
      .where("id", "=", holdsAWithTasks.id)
      .execute();
    const profileRenaming = await call(holdsAWithTasks.client, "opensteer_command", {
      command: { type: "browser.profile.rename", profileId: a.id, name: "Asked name" },
    });
    expect(
      profileRenaming.structuredContent,
      JSON.stringify(profileRenaming.content),
    ).toMatchObject({
      status: "pending",
    });
    const renameRequest = (profileRenaming.structuredContent as { requestId: string }).requestId;
    const visible = async () =>
      JSON.stringify(
        (await call(holdsAWithTasks.client, "opensteer_state", { area: "requests" }))
          .structuredContent,
      ) +
      JSON.stringify(
        (await call(holdsAWithTasks.client, "opensteer_state", { area: "activity" }))
          .structuredContent,
      );
    expect(await visible()).toContain(renameRequest);
    const watchingBeforeChange = call(holdsAWithTasks.client, "opensteer_request_read", {
      requestId: renameRequest,
      waitMs: 2_000,
    });
    const revision = (
      await host.store.database
        .selectFrom("agentConnections")
        .select("grantRevision")
        .where("id", "=", holdsAWithTasks.id)
        .executeTakeFirstOrThrow()
    ).grantRevision;
    await connections.update(owner, {
      connectionId: holdsAWithTasks.id,
      expectedRevision: revision,
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    expect(await visible()).not.toContain(renameRequest);
    expect((await watchingBeforeChange).isError).toBe(true);
    expect(await host.store.requests.get(renameRequest as never)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    // M2: nor does withdrawing it tell the agent the ask exists: it reads exactly like an id that
    // never existed (rule 5). And nothing is said to it of the close.
    const neverAsked = `req_${randomUUID()}`;
    const withdrawGone = await call(holdsAWithTasks.client, "opensteer_command", {
      withdraw: renameRequest,
    });
    const withdrawNever = await call(holdsAWithTasks.client, "opensteer_command", {
      withdraw: neverAsked,
    });
    expect(withdrawNever.isError).toBe(true);
    expect(withdrawGone.isError).toBe(true);
    expect(JSON.stringify(withdrawGone.content)).toBe(JSON.stringify(withdrawNever.content));
    expect(
      await host.store.database
        .selectFrom("requestContinuations")
        .select("requestId")
        .where("requestId", "=", renameRequest as never)
        .execute(),
    ).toEqual([]);
    // Q2: an ask whose value only the person types is still the agent's own to read and to
    // withdraw: it proposes it with the value left out, as the tool tells it to.
    const submitter = await connect({ scope: "everything" }, "Signing-in agent");
    const submitAsk = await call(submitter.client, "opensteer_command", {
      command: {
        type: "plugin.oauthApp.save",
        input: { issuer: "https://oauth.example.test", clientId: "client_123" },
      },
    });
    expect(submitAsk.structuredContent, JSON.stringify(submitAsk.content)).toMatchObject({
      status: "pending",
    });
    const submitRequest = (submitAsk.structuredContent as { requestId: string }).requestId;
    expect(
      JSON.stringify(
        (await call(submitter.client, "opensteer_state", { area: "requests" })).structuredContent,
      ),
    ).toContain(submitRequest);
    const submitWithdrawn = await call(submitter.client, "opensteer_command", {
      withdraw: submitRequest,
    });
    expect(
      submitWithdrawn.structuredContent,
      JSON.stringify(submitWithdrawn.content),
    ).toMatchObject({ status: "withdrawn" });
    // M3: an answered ask reads, on every agent surface, as one value-free status, with nothing
    // of who answered or on which of the person's devices: here the asking agent's own requests,
    // on the ask the person approved above.
    const reviewedRequests = (
      (await call(reviewed.client, "opensteer_state", { area: "requests" })).structuredContent!
        .view as { requests: { request: Record<string, unknown> }[] }
    ).requests;
    const answered = reviewedRequests.find(({ request }) => request.id === first.id)?.request;
    expect(answered?.status).toBe("approved-done");
    expect(answered).not.toHaveProperty("settlementProvenance");
    expect(JSON.stringify(reviewedRequests)).not.toMatch(/deviceLabel|settlementProvenance/u);
    // A task's Run reads none of it: a connected agent's own asks are in no task.
    expect((await call(full, "opensteer_request_read", { requestId: first.id })).isError).toBe(
      true,
    );
    expect(
      JSON.stringify((await call(full, "opensteer_request_list", {})).structuredContent),
    ).not.toContain(first.id);

    // The reads sent as POST write nothing (AD10 2d): every statement the Home issues while the
    // person makes each is a read, apart from what signing a request in does for any call, which
    // a plain GET of the same session shows.
    const readTask = await task("Read only", "full-access");
    const reads: readonly (readonly [string, Record<string, unknown>])[] = [
      [
        "asset.urls",
        {
          assets: [
            { source: { kind: "path", path: "/tmp/opensteer-read-only.png" }, variant: "preview" },
          ],
        },
      ],
      ["attention.get", {}],
      ["browser.password-sign-in.get", { requestId: `req_${randomUUID()}` }],
      ["browser.sources.inspect", { url: "https://example.com" }],
      ["channel.connection.check", { connectionId: `con_${randomUUID()}` }],
      [
        "computer.app.windows",
        {
          machineId: machine.runnerId,
          app: { bundleId: "com.apple.notes", displayName: "Notes", teamId: null },
        },
      ],
      ["computer.apps.installed", { runnerId: machine.runnerId }],
      ["file.open", { threadId: readTask, source: { kind: "path", path: "/tmp/none.txt" } }],
      ["file.search", { place: { threadId: readTask }, query: "notes" }],
      [
        "harness.mcpServers.list",
        {
          environmentId: machine.environmentId,
          harnessInstanceId: machine.harnessInstanceId,
        },
      ],
      ["harness.modelServers.discover", { environmentId: machine.environmentId }],
      ["needsYou.get", {}],
      ["references.resolve", { ids: [readTask] }],
      ["task.preview", { threadId: readTask, port: 3000, path: "/", theme: "dark" }],
      ["thread.browserUsage.get", { threadId: readTask, runIds: [] }],
      ["thread.messages.list", { threadId: readTask }],
    ];
    // Every agent's MCP client is done before the reads are traced: one still listening signs in
    // again on its own (its connection's last use), which is not the read's write.
    await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
    // Each read is sent in process and traced in its own async context, so a statement counts for
    // the request that issued it, or for work that request started, and never for the Home's
    // background work. A Runner heartbeat that renews a Run's lease is made to land inside every
    // read: it is counted for none of them (it once was, by time alone). Each read's statements
    // are taken only at the end, so a write a read leaves running is still that read's.
    const served = (host as unknown as { runtime: { app: FastifyInstance } }).runtime.app;
    const ownStatements = new AsyncLocalStorage<string[]>();
    let leaseRenewals = 0;
    const clientQuery = pg.Client.prototype.query;
    const traced = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0] as string | { readonly text?: string } | undefined;
      const text = typeof first === "string" ? first : (first?.text ?? "<unknown>");
      if (/^\s*update "provider_sessions" set "lease_expires_at"/u.test(text)) leaseRenewals++;
      ownStatements.getStore()?.push(text);
      return Reflect.apply(clientQuery, this, args) as never;
    });
    expect(machine.primary.activeRunIds.length).toBeGreaterThan(0);
    const heartbeatRenews = async () => {
      const before = leaseRenewals;
      machine.primary.socket.send(
        JSON.stringify({
          ...machine.primary.fence,
          activeRunIds: [...machine.primary.activeRunIds],
          activeTriggerOccurrenceIds: [],
          activeWatchActivationIds: [],
          sentAt: new Date().toISOString(),
          type: "runner.heartbeat",
        }),
      );
      await vi.waitFor(() => expect(leaseRenewals).toBeGreaterThan(before), { timeout: 10_000 });
    };
    const traces: { readonly name: string; readonly statements: string[] }[] = [];
    const tracedRead = async (name: string, send: () => Promise<unknown>) => {
      const statements: string[] = [];
      traces.push({ name, statements });
      const renewed = ownStatements.exit(heartbeatRenews);
      await ownStatements.run(statements, () => send().catch(() => undefined));
      await renewed;
    };
    const writes = (statements: readonly string[]) =>
      statements.filter((statement) =>
        /^\s*(?:insert|update|delete|merge)\b|\bfor (?:no key )?update\b/iu.test(statement),
      );
    try {
      await tracedRead("sign-in", () =>
        injectRpcRequest(served, "channels.get", {}, host.ownerHeaders),
      );
      for (const [name, input] of reads) {
        await tracedRead(name, () =>
          injectRpcRequest(served, name as never, input, host.ownerHeaders),
        );
        expect(doorRoutes.get(`POST /v1/rpc/${name}`), name).toMatchObject({
          kind: "not a Home command",
          why: expect.stringContaining("writes nothing"),
        });
      }
      // The extension's pair challenge (ruling 3): it signs the extension's nonce with this Home's
      // key and returns it. No row is written, with or without a pairing the person started, so
      // nothing it leaves can outlive the pairing.
      await tracedRead("pair/challenge", async () => {
        const challenged = await served.inject({
          method: "POST",
          url: hostInternalRoutePaths.browserSourcePairChallenge,
          headers: {
            host: new URL(host.origin).host,
            "content-type": "application/json",
            origin: `chrome-extension://${"a".repeat(32)}`,
          },
          payload: JSON.stringify({
            origin: new URL(host.origin).origin,
            routeGeneration: null,
            nonce: randomUUID(),
          }),
        });
        expect(challenged.statusCode, challenged.body).toBe(200);
      });
      // Every signed-in read was traced in its own context: its sign-in's statements are its own.
      // The pair challenge signs in nobody and issues none.
      for (const { name, statements } of traces)
        if (name !== "pair/challenge") expect(statements.length, name).toBeGreaterThan(0);
      const [signIn, ...rest] = traces;
      const signedIn = new Set(writes(signIn!.statements));
      const wrote = rest.flatMap(({ name, statements }) =>
        writes(statements)
          .filter((statement) => !signedIn.has(statement))
          .map((statement) => `${name}: ${statement.slice(0, 160)}`),
      );
      expect(wrote).toEqual([]);
    } finally {
      traced.mockRestore();
    }

    // A change to the Home is a command through one door, whoever sends it (AD10): every route
    // that can change something is the door itself, sends its command there, or is listed here
    // with why it is not a Home command. A route added without a word here fails.
    const app = (host as unknown as { runtime: { app: FastifyInstance } }).runtime.app;
    const mutating = [
      ...new Set(
        registeredHostRoutes(app)
          .filter(({ method }) => !["GET", "HEAD", "OPTIONS"].includes(method))
          .map(({ method, url }) => `${method} ${url}`),
      ),
    ].sort();
    console.log(`MUTATING_ROUTES ${JSON.stringify(mutating)}`);
    expect(mutating).toEqual([...doorRoutes.keys()].sort());
  } finally {
    for (const step of close) await step().catch(() => undefined);
  }
}, 180_000);

/**
 * Every route a Home answers that can change something, and what it is: the door itself or a
 * route that sends its table command there; the executor's step of a command the door admitted,
 * refused without that operation; or not a Home command, and why. Nothing else.
 */
type DoorRoute =
  | { readonly kind: "door" }
  | { readonly kind: "executor"; readonly of: string; readonly why?: string }
  | { readonly kind: "not a Home command"; readonly why: string };
const doorRoutes = new Map<string, DoorRoute>([
  ["POST /v1/rpc/commands.dispatch", { kind: "door" }],
  [
    "POST /v1/rpc/browser.hosted.open",
    {
      kind: "not a Home command",
      why: "records the owner’s session for revocation and asks Account for a one-use person or Watch address",
    },
  ],
  [
    "POST /v1/rpc/browser.hosted.hint",
    {
      kind: "not a Home command",
      why: "syncs the owner’s catalog with observed hosted tabs and visits without issuing actions to the browser",
    },
  ],
  [
    "POST /v1/rpc/needsYou.get",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/machines.wakeWorkspace",
    {
      kind: "not a Home command",
      why: "asks Account to wake the owner's linked Linux device without changing Home state or submitting work",
    },
  ],
  [
    "POST /v1/rpc/:method",
    {
      kind: "not a Home command",
      why: "answers a newer app that this Home does not have the method it called; runs nothing",
    },
  ],
  [
    "POST /v1/rpc/plugins.call",
    {
      kind: "not a Home command",
      why: "runs a declared plugin tool and records its execution",
    },
  ],
  [
    "POST /v1/rpc/task.preview",
    {
      kind: "not a Home command",
      why: "opens or closes the signed-in person's own view of what their task serves on its computer, held in memory: writes nothing",
    },
  ],
  ["POST /v1/personal-remote-access/account-link/consume", { kind: "door" }],
  ["POST /v1/personal-remote-access/account-link/proof", { kind: "door" }],
  ["POST /v1/personal-remote-access/account-link/resume", { kind: "door" }],
  ["POST /v1/personal-remote-access/account-unlink/remove-link", { kind: "door" }],
  ["POST /v1/personal-remote-access/account-unlink/revoke-sessions", { kind: "door" }],
  ["POST /v1/personal-remote-access/reach-request", { kind: "door" }],
  ["PUT /v1/personal-remote-access", { kind: "executor", of: "personal.remoteAccess.request" }],
  [
    "DELETE /v1/personal-remote-access/connect-resource",
    {
      kind: "executor",
      of: "personal.remoteAccess.request",
      why: "takes away only: needs no operation, so the Mac app's startup cleanup is never refused; recorded as remote-access.connect-removed",
    },
  ],
  [
    "PUT /v1/personal-remote-access/connect-projection",
    {
      kind: "executor",
      of: "personal.remoteAccess.request",
      why: "as off it takes away only and needs no operation (recorded as remote-access.connect-off); as on it is refused without its operation",
    },
  ],
  [
    "POST /v1/personal-remote-access/executor/connect-provision",
    { kind: "executor", of: "personal.remoteAccess.request" },
  ],
  [
    "POST /v1/personal-remote-access/executor/connect-rotate",
    { kind: "executor", of: "personal.remoteAccess.request" },
  ],
  [
    "DELETE /v1/personal-remote-access/executor/main-computer-lease",
    {
      kind: "not a Home command",
      why: "releases the main computer's lease at sign-out (removes authority only); requires the local supervisor token",
    },
  ],
  [
    "POST /v1/personal-remote-access/executor/main-computer-lease/renew",
    {
      kind: "not a Home command",
      why: "wakes the Host's own authenticated lease renewal early without accepting any target or mutation input; requires the local supervisor token",
    },
  ],
  ["POST /internal/v1/browser-sources/pair", { kind: "executor", of: "browser.source.pair" }],
  [
    "POST /internal/v1/browser-sources/pair/challenge",
    {
      kind: "not a Home command",
      why: "signs the extension’s challenge with the invitation’s key so it knows this Home; writes nothing",
    },
  ],
  [
    "POST /v1/runner/leave",
    {
      kind: "not a Home command",
      why: "a device’s own sign-out with its own key, as signing out is; it removes only that device and records device.left",
    },
  ],
  [
    "DELETE /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "PATCH /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "POST /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "PUT /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "QUERY /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "TRACE /v1/plugin-pages/:appId/:theme/:token/*",
    {
      kind: "not a Home command",
      why: "a plugin’s own page, served to it: what it changes is the plugin’s",
    },
  ],
  [
    "DELETE /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "PATCH /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "POST /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "PUT /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "QUERY /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "TRACE /hooks/v1/plugins/:plugin/:subscription",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an installed plugin’s subscription, answered by the plugin",
    },
  ],
  [
    "DELETE /hooks/v1/:routeKey",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an automation’s webhook trigger, which starts work the person set up",
    },
  ],
  [
    "PATCH /hooks/v1/:routeKey",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an automation’s webhook trigger, which starts work the person set up",
    },
  ],
  [
    "POST /hooks/v1/:routeKey",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an automation’s webhook trigger, which starts work the person set up",
    },
  ],
  [
    "PUT /hooks/v1/:routeKey",
    {
      kind: "not a Home command",
      why: "an outside service’s event for an automation’s webhook trigger, which starts work the person set up",
    },
  ],
  [
    "POST /internal/v1/agent-tools/call",
    {
      kind: "not a Home command",
      why: "the agents’ tools: a direct tool goes through AgentWorkService.run(), opensteer_command through the door",
    },
  ],
  [
    "POST /mcp",
    {
      kind: "not a Home command",
      why: "connected agents’ MCP endpoint: a direct tool goes through AgentWorkService.run(), opensteer_command through the door",
    },
  ],
  [
    "DELETE /mcp",
    {
      kind: "not a Home command",
      why: "ends a connected agent’s MCP transport session, not anything of the Home’s",
    },
  ],
  [
    "POST /internal/v1/mcp",
    {
      kind: "not a Home command",
      why: "the agents’ MCP endpoint: a direct tool goes through AgentWorkService.run(), opensteer_command through the door",
    },
  ],
  [
    "DELETE /internal/v1/mcp",
    {
      kind: "not a Home command",
      why: "ends an agent’s MCP transport session, not anything of the Home’s",
    },
  ],
  [
    "POST /internal/v1/browser-agent/pages/bind",
    {
      kind: "not a Home command",
      why: "a Runner binding a page it already opened for a Run to that Run’s session",
    },
  ],
  [
    "POST /maintenance/v1/archive",
    {
      kind: "not a Home command",
      why: "the owner’s own download of their whole Opensteer; reads only, by the owner’s session, never an agent’s token",
    },
  ],
  [
    "POST /maintenance/v1/desktop-update",
    {
      kind: "not a Home command",
      why: "the Mac app’s own update of itself, by its supervisor’s credential",
    },
  ],
  [
    "POST /oauth/mcp/register",
    {
      kind: "not a Home command",
      why: "a connected agent registering as an OAuth client; it holds nothing until the person consents (connection.authorize, a door command)",
    },
  ],
  [
    "POST /oauth/mcp/token",
    {
      kind: "not a Home command",
      why: "a connected agent’s OAuth token exchange for a consent the person gave",
    },
  ],
  [
    "POST /v1/auth/account-adoption/proofs",
    {
      kind: "not a Home command",
      why: "signing in: proof for adopting an Opensteer account sign-in",
    },
  ],
  [
    "POST /v1/auth/account-adoption/proofs/:proofId/consume",
    { kind: "not a Home command", why: "signing in: consuming that proof" },
  ],
  [
    "POST /v1/rpc/auth.native.complete",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.oidc.begin",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.password.recover",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.password.signIn",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.password.signUp",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.setup.claim",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.setup.exchange",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/auth.signOut",
    { kind: "not a Home command", why: "signing in or out: the person’s own session" },
  ],
  [
    "POST /v1/rpc/asset.urls",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/attention.get",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/browser.password-sign-in.get",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/browser.sources.inspect",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/channel.connection.check",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/computer.app.windows",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/computer.apps.installed",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/file.open",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/file.search",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/harness.mcpServers.list",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/harness.modelServers.discover",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/references.resolve",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/thread.browserUsage.get",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/thread.messages.list",
    { kind: "not a Home command", why: "a read sent as POST: its handler writes nothing" },
  ],
  [
    "POST /v1/rpc/attachment.upload",
    {
      kind: "not a Home command",
      why: "the bytes of an attachment the person is writing; the message that carries it is a command",
    },
  ],
  [
    "POST /v1/rpc/file.put",
    {
      kind: "not a Home command",
      why: "the bytes of a file the signed-in person brings to a task’s folder, under the rule that opens files there; it writes on that task’s computer, never over a file that is there, and no row of the Home’s",
    },
  ],
  [
    "POST /v1/rpc/harness.catalog.refresh",
    {
      kind: "not a Home command",
      why: "re-reads what an engine offers from its computer; nothing the person chose changes",
    },
  ],
  [
    "POST /v1/rpc/voice.context",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "POST /v1/rpc/voice.open",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "POST /v1/rpc/voice.renew",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "POST /v1/rpc/voice.say",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "POST /v1/rpc/voice.start",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "POST /v1/rpc/voice.stop",
    {
      kind: "not a Home command",
      why: "the person’s own live voice call on their signed-in session, as the table’s person-view rows",
    },
  ],
  [
    "PUT /v1/runner/file-transfers/:id",
    { kind: "not a Home command", why: "the bytes of a file a Run moves between computers" },
  ],
  [
    "PUT /v1/tabs/:tabId/preview",
    {
      kind: "not a Home command",
      why: "a binary thumbnail image uploaded directly for an existing owned tab",
    },
  ],
]);

it.each(["everything", "selected"] as const)(
  "reports a failed plugin build and the installed ID without widening the %s grant",
  async (scope) => {
    const database = await cloneTestDatabase("host");
    const client = new Client({ name: "plugin-install", version: "1" });
    const { pluginFixtureRegistry, pluginFixtureFiles } = await pluginFixture();
    const registry = await pluginFixtureRegistry(
      undefined,
      pluginFixtureFiles(1, ["api.fixture.invalid"]),
    );
    const host = await startPrivateMachineHost(database.url, {
      logger: false,
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    const realInstall = host.runtime.plugins.install.bind(host.runtime.plugins);
    const building = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const message = "The OpenAPI document contains no supported operations.";
    const install = vi.spyOn(host.runtime.plugins, "install").mockImplementation(async () => {
      building.resolve();
      await finish.promise;
      return {
        status: "build-error",
        error: { message: message.replace("operations", "oper\u202eations\u200b") },
      };
    });
    try {
      const url = new URL(mcpResourcePath, host.origin);
      const connections = new AgentConnectionStore(host.store.database);
      const grant: AgentGrant =
        scope === "everything" ? { scope } : { scope, tasks: true, resources: [] };
      const connection = await connections.create({
        userId: host.ownerId,
        label: "Plugin installer",
        clientName: "Plugin installer",
        accessMode: "approval-required",
        resource: url.href,
        expiresAt: new Date(Date.now() + 5 * 60_000),
        grant,
      });
      const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
      expect(await connections.connect(connection.id, { accessHash: credentialHash(token) })).toBe(
        true,
      );
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }) as unknown as Transport,
      );
      const asked = await client.callTool({
        name: "opensteer_command",
        arguments: {
          command: {
            type: "plugins.install",
            source: { kind: "openapi", name: "Petstore", url: "https://example.test/openapi.json" },
          },
        },
      });
      expect(asked.isError, JSON.stringify(asked.content)).not.toBe(true);
      expect(asked.structuredContent).toMatchObject({
        status: "pending",
        requestId: expect.any(String),
      });
      expect(install).not.toHaveBeenCalled();
      const requestId = RequestIdSchema.parse(
        (asked.structuredContent as { requestId?: unknown } | undefined)?.requestId,
      );
      const input = {
        type: "request.command.approve",
        idempotencyKey: randomUUID(),
        requestId,
        expectedRevision: (await host.store.requests.revision(requestId))!,
      } as const;
      const approve = () =>
        testRpcData(host.origin, "commands.dispatch", input, { headers: host.ownerHeaders });
      const approval = approve();
      void approval.catch(() => undefined);
      try {
        await Promise.race([building.promise, approval]);
        expect(install).toHaveBeenCalledTimes(1);
        expect.soft(await host.store.requests.get(requestId)).toMatchObject({
          status: "fulfilled",
          command: { outcome: { status: "running" } },
          presentation: { detail: expect.stringContaining("it is being done") },
        });
      } finally {
        finish.resolve();
      }
      const outcome = {
        status: "failed",
        message: `The plugin did not build: ${message}`,
        result: { type: "plugins.install", result: { status: "build-error", message } },
      };
      expect(await approval).toMatchObject({ outcome });
      const attempt = await host.store.database
        .selectFrom("commandAttempts")
        .selectAll()
        .where("callerKey", "=", `request:${requestId}`)
        .executeTakeFirstOrThrow();
      expect(attempt).toMatchObject({ state: "failed", outcome });
      expect(await host.store.requests.get(requestId)).toMatchObject({
        status: "fulfilled",
        command: { outcome },
        presentation: {
          title: expect.stringMatching(/^Did not happen/u),
          detail: expect.stringContaining(
            `You allowed this, but the plugin did not build: ${message}`,
          ),
        },
      });
      // If writing the Request's receipt was interrupted, the same approval reads what the
      // attempt recorded. It never sends another install.
      await host.store.database
        .updateTable("requests")
        .set({ command: sql`jsonb_set(command, '{outcome}', '{"status":"running"}')` })
        .where("id", "=", requestId)
        .execute();
      expect(await approve()).toMatchObject({ outcome });
      expect(install).toHaveBeenCalledTimes(1);
      const seen = await client.callTool({
        name: "opensteer_state",
        arguments: { area: "requests" },
      });
      expect(seen.isError, JSON.stringify(seen.content)).not.toBe(true);
      expect(seen.structuredContent).toMatchObject({
        view: {
          requests: expect.arrayContaining([
            {
              request: expect.objectContaining({
                id: requestId,
                status: "approved-failed",
                message: outcome.message,
              }),
            },
          ]),
        },
      });
      expect(await host.store.database.selectFrom("plugins").select("id").execute()).toEqual([]);
      const askAgain = async (name: string, catalogId?: string) => {
        const result = await client.callTool({
          name: "opensteer_command",
          arguments: {
            command: {
              type: "plugins.install",
              source: catalogId
                ? { kind: "catalog", catalogId }
                : { kind: "openapi", name, url: `https://example.test/${name}.json` },
            },
          },
        });
        expect(result.structuredContent).toMatchObject({ status: "pending" });
        return RequestIdSchema.parse(
          (result.structuredContent as { requestId?: unknown } | undefined)?.requestId,
        );
      };
      const declinedId = await askAgain("Declined");
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "request.respond",
          idempotencyKey: randomUUID(),
          requestId: declinedId,
          expectedRevision: (await host.store.requests.revision(declinedId))!,
          response: { kind: "form", answers: { decision: ["decline"] } },
        },
        { headers: host.ownerHeaders },
      );
      expect(install).toHaveBeenCalledTimes(1);
      expect(await host.store.requests.get(declinedId)).toMatchObject({ status: "declined" });
      const warnings = ["GET /orders — This operation cannot be exposed as a tool."];
      // Keep a warning on the real catalog build to exercise its projection as well.
      install.mockImplementationOnce(async (...args) => {
        const built = await realInstall(...args);
        return built.status === "installed" ? { ...built, warnings } : built;
      });
      const catalog = await client.callTool({
        name: "opensteer_plugin_catalog",
        arguments: { search: "fixture" },
      });
      expect(catalog.structuredContent, JSON.stringify(catalog.content)).toMatchObject({
        items: expect.arrayContaining([expect.objectContaining({ id: "fixture" })]),
      });
      const { id: catalogId } = (
        catalog.structuredContent as { items: { id: string }[] }
      ).items.find((item) => item.id === "fixture")!;
      const installedId = await askAgain("Installed", catalogId);
      await testRpcData(
        host.origin,
        "commands.dispatch",
        {
          ...input,
          idempotencyKey: randomUUID(),
          requestId: installedId,
          expectedRevision: (await host.store.requests.revision(installedId))!,
        },
        { headers: host.ownerHeaders },
      );
      const installed = await host.store.database
        .selectFrom("plugins")
        .select("id")
        .executeTakeFirstOrThrow();
      const receipt = await client.callTool({
        name: "opensteer_request_read",
        arguments: { requestId: installedId },
      });
      expect(receipt.structuredContent).toMatchObject({
        request: {
          id: installedId,
          status: "approved-done",
          outcome: {
            status: "done",
            result: {
              type: "plugins.install",
              result: { status: "installed", pluginId: installed.id },
            },
          },
        },
      });
      expect(JSON.stringify(receipt.structuredContent)).not.toContain(warnings[0]);
      if (scope === "selected") {
        // Installation creates an item. Only a separate grant change can make
        // that item reachable to the connection that asked for it.
        const target = { pluginId: installed.id, requirement: "service", scope: "user" } as const;
        const requestLink = () =>
          client.callTool({
            name: "opensteer_command",
            arguments: { command: { type: "plugins.account.link", ...target } },
          });
        expect((await requestLink()).structuredContent).toMatchObject({
          error: { code: "access_denied" },
        });
        const directory = await client.callTool({
          name: "opensteer_state",
          arguments: { area: "connections" },
        });
        const row = (
          directory.structuredContent as {
            view: { connections: { id: string; grantRevision: number }[] };
          }
        ).view.connections[0]!;
        expect(row).toMatchObject({ id: connection.id, grantRevision: 1, grant });
        const change = await client.callTool({
          name: "opensteer_command",
          arguments: {
            command: {
              type: "connection.update",
              connectionId: row.id,
              expectedRevision: row.grantRevision,
              grant: {
                scope,
                tasks: true,
                resources: [
                  {
                    kind: "plugin",
                    target: { kind: "installed", pluginId: installed.id },
                    access: "read-write",
                  },
                ],
              },
            },
          },
        });
        expect(change.structuredContent, JSON.stringify(change.content)).toMatchObject({
          status: "pending",
        });
        expect((await requestLink()).structuredContent).toMatchObject({
          error: { code: "access_denied" },
        });
        expect(await connections.list(host.ownerId, { ids: [connection.id] })).toMatchObject([
          { grant, grantRevision: 1 },
        ]);
        const grantRequest = RequestIdSchema.parse(
          (change.structuredContent as { requestId?: string }).requestId,
        );
        const granted = await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            ...input,
            idempotencyKey: randomUUID(),
            requestId: grantRequest,
            expectedRevision: (await host.store.requests.revision(grantRequest))!,
          },
          { headers: host.ownerHeaders },
        );
        expect(granted).toMatchObject({ outcome: { status: "done" } });
        const grantedConnections = await connections.list(host.ownerId, { ids: [connection.id] });
        expect(grantedConnections).toMatchObject([
          {
            grantRevision: 2,
            grant: {
              scope: "selected",
              resources: [
                {
                  kind: "plugin",
                  target: { kind: "installed", pluginId: installed.id },
                  access: "read-write",
                },
              ],
            },
          },
        ]);
        const link = await requestLink();
        expect(link.structuredContent, JSON.stringify(link.content)).toMatchObject({
          status: "pending",
          waitingFor: "person-action",
          onPending: "return",
        });
        const linkId = RequestIdSchema.parse(
          (link.structuredContent as { requestId?: string }).requestId,
        );
        const follow = (waitMs = 0) =>
          client.callTool({
            name: "opensteer_request_read",
            arguments: { requestId: linkId, ...(waitMs ? { waitMs } : {}) },
          });
        const pending = await follow();
        expect(pending.structuredContent).toMatchObject({
          request: {
            id: linkId,
            type: "plugins.account.link",
            status: "pending",
            waitingFor: "person-action",
          },
        });
        const owner = { headers: host.ownerHeaders };
        const review = await testRpcData(host.origin, "plugins.account.review", target, owner);
        const connected = await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "plugins.account.create",
            idempotencyKey: randomUUID(),
            provider: review.requirement.provider,
            method: review.methods[0]!.method,
            fields: { token: "fixture-account-key" },
            link: { ...target, consent: review.consent },
          },
          owner,
        );
        if (connected.type !== "plugins.account.create")
          throw new Error("Expected a linked fixture account");
        const finished = await follow(10000);
        expect(finished.structuredContent).toMatchObject({
          request: { id: linkId, type: "plugins.account.link", status: "done-by-person" },
        });
        const seen = JSON.stringify([link, pending, finished]);
        for (const value of ["fixture-account-key", review.consent.digest, connected.account.id])
          expect(seen).not.toContain(value);
        expect((await connections.list(host.ownerId, { ids: [connection.id] }))[0]).toMatchObject({
          grant: grantedConnections[0]!.grant,
          grantRevision: 2,
        });
      }
      const settled = await client.callTool({
        name: "opensteer_state",
        arguments: { area: "requests" },
      });
      expect(settled.structuredContent).toMatchObject({
        view: {
          requests: expect.arrayContaining([
            {
              request: expect.objectContaining({
                id: declinedId,
                status: "declined",
                next: "The person declined. Do not ask again unless something changes.",
              }),
            },
            {
              request: expect.objectContaining({
                id: installedId,
                status: "approved-done",
                warnings,
              }),
            },
          ]),
        },
      });
    } finally {
      finish.resolve();
      install.mockRestore();
      await client.close();
      await host.close();
      await registry.close();
      await database.drop();
    }
  },
);

it("keeps the plugin engine idle when a connected agent discovers an empty inventory", async () => {
  const database = await cloneTestDatabase("host");
  const clients: Client[] = [];
  let host: Awaited<ReturnType<typeof startPrivateMachineHost>> | undefined;
  try {
    host = await startPrivateMachineHost(database.url, { logger: false });
    await vi.waitFor(() => expect(host!.runtime.plugins.state().status).toBe("idle"));
    const idle = host.runtime.plugins.state();
    const url = new URL(mcpResourcePath, host.origin);
    const connections = new AgentConnectionStore(host.store.database);
    const grants: AgentGrant[] = [
      { scope: "everything" },
      {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: "absent-plugin" },
            access: "read",
          },
        ],
      },
      {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: `app_${randomUUID()}` },
            access: "read",
          },
        ],
      },
      { scope: "selected", tasks: true, resources: [] },
    ];
    for (const grant of grants) {
      const record = await connections.create({
        userId: host.ownerId,
        label: "Discovery agent",
        clientName: "Discovery agent",
        accessMode: "full-access",
        resource: url.href,
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
      expect(await connections.connect(record.id, { accessHash: credentialHash(token) })).toBe(
        true,
      );
      const client = new Client({ name: "empty-plugin-discovery", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }) as unknown as Transport,
      );
      const found = await client.callTool({ name: "discover", arguments: {} });
      expect(found.isError, JSON.stringify(found.content)).not.toBe(true);
      expect(host.runtime.plugins.state()).toEqual(idle);
    }
    expect(
      await testRpcData(host.origin, "plugins.installed.list", {}, { headers: host.ownerHeaders }),
    ).toMatchObject({ plugins: [], engine: { status: "idle" } });
    expect(
      await testRpcData(host.origin, "plugins.accounts.list", {}, { headers: host.ownerHeaders }),
    ).toMatchObject({ accounts: [] });
    expect(host.runtime.plugins.state()).toEqual(idle);

    // Kill only the child this disposable Host launched. SIGKILL alone does
    // not identify the sender, and must not start another child.
    const context = { caller: "personal", mode: "automatic" } as const;
    const engine = await host.runtime.plugins.health({}, context);
    process.kill(engine.pid, "SIGKILL");
    await vi.waitFor(() =>
      expect(host!.runtime.plugins.state()).toMatchObject({
        status: "unavailable",
        generation: idle.generation + 1,
        reason: "The plugin engine was killed.",
      }),
    );
    await host.runtime.plugins.waitForCleanup();
    await expect(host.runtime.plugins.health({}, context)).rejects.toThrow(
      "The plugin engine was killed.",
    );
    for (const [index, client] of clients.entries()) {
      const partial = await client.callTool({ name: "discover", arguments: {} });
      expect(partial.isError, JSON.stringify(partial.content)).not.toBe(true);
      expect(partial.structuredContent).toMatchObject({ items: expect.any(Array) });
      if (index < 3)
        expect(partial.structuredContent).toHaveProperty(
          "next",
          "Results are incomplete. Installed plugins are currently unavailable.",
        );
      // Only tasks are shared with this connection.
      else {
        expect(partial.structuredContent).toHaveProperty(
          "next",
          "No browser, app or plugin is listed here. No computer can run tasks right now.",
        );
        const miss = await client.callTool({ name: "discover", arguments: { query: "missing" } });
        expect(miss.isError).not.toBe(true);
        expect(miss.structuredContent).toMatchObject({
          items: [],
          next: "No shared items matched.",
        });
      }
    }
    expect(host.runtime.plugins.state().generation).toBe(idle.generation + 1);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await host?.close();
    await database.drop();
  }
});
