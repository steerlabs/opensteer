import { AccessAsk } from "../apps/host/src/access/access-ask.js";
import { RequestHold } from "../apps/host/src/mcp/request-hold.js";
import { localToolPath } from "../apps/host/src/plugins/provider-names.js";
import { type PersonalCommitReaction } from "../packages/database/src/personal-mutation.js";
import { test, expect, vi } from "vitest";
import { mkdir, writeFile, readFile, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  everythingAgentGrant,
  RequestIdSchema,
  type ToolScope,
  type RequestId,
} from "../packages/core/src/index.js";
import {
  PluginStore,
  type PluginExecutionRecord,
  AgentConnectionStore,
} from "../packages/database/src/index.js";
import {
  recordPluginAuthor,
  savePluginRule,
} from "../packages/database/src/plugin-agent-store.test-support.js";
import { jsonValue } from "../packages/database/src/store-primitives.js";
import { startPersonalQueuedRunFixture } from "../packages/database/src/personal-run-fixture.test-support.js";
import { withFolderPluginPackage } from "../apps/host/src/plugins/folder-plugin-package.js";
import { choosePlugin } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import type { SandboxPublication } from "../apps/host/src/plugins/engine-protocol.js";
import { pluginSourceFiles } from "../apps/host/src/plugins/plugin-source.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { fixtureConnectionCaller } from "./connection-caller.test-support.js";
import { pluginAccessView } from "../apps/host/src/access/plugin-access-view.js";
import { pluginFixtureFiles } from "../scripts/plugin-engine/fixture.js";
import { continuationMessage } from "../apps/host/src/agents/continuation-service.js";
import { pendingEvent } from "../packages/database/src/store.integration.test-support.js";
import { ContinuationService } from "../apps/host/src/agents/continuation-service.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { NativeFsHelper } from "@opensteer/shared/files/native-fs-helper";
import {
  agentWork,
  answer,
  call,
  commandRequests,
  connect,
  connectedRun,
  crashEngine,
  createPluginAuthority,
  createPluginExecutions,
  createPluginMcp,
  createPluginService,
  database,
  deadline,
  directory,
  discoverDocument,
  doorWorkflowRun,
  effects,
  errors,
  events,
  expectRemoved,
  handlers,
  home,
  homeFiles,
  interactionTtlMs,
  ownerCommandContext,
  ownerContext,
  pendingRequest,
  personal,
  plugin,
  pluginOwnerApi,
  program,
  readCall,
  realtime,
  record,
  records,
  ruleFor,
  run,
  store,
  usePluginAgentHome,
  wired,
  workStop,
  writeCall,
} from "./plugin-agent.test-support.js";

usePluginAgentHome();

test.each(["Stop", "Disconnect"] as const)(
  "%s ends a connected plugin call in flight",
  async (action) => {
    const caller = await connect("full-access", "read");
    const entered = Promise.withResolvers<void>();
    wired.waitingForPlugin = entered.resolve;
    const work = call(caller, "plugin_call", { calls: { path: "tools.fixture.wait", input: {} } });
    const observed = work.catch((error: unknown) => error);
    try {
      await deadline(
        Promise.race([
          entered.promise,
          work.then(() => {
            throw new Error("Plugin call ended before reaching its service");
          }),
        ]),
        "Plugin call did not reach its service",
      );
      if (action === "Stop") {
        expect(
          await agentWork.stop({ ownerUserId: caller.userId, connectionId: caller.connectionId }),
        ).toEqual({
          stopped: true,
          stoppedAt: expect.any(Date),
          connectionIds: [caller.connectionId],
        });
      } else {
        await new AgentConnectionStore(database).revoke(caller.userId, caller.connectionId);
        const cleanup = await store.driveConnectionCleanups({
          stopper: {
            stopDirectOperation: (attempt) => agentWork.stopDirectOperation(attempt.id),
            async stop(attempt, cleanup) {
              if (attempt.kind === "plugin") {
                return await wired.executions.stopConnectionExecution(
                  attempt.id,
                  cleanup.connectionId,
                );
              }
              return undefined;
            },
          },
        });
        expect(cleanup.failures).toEqual([]);
      }
      await workStop;
      expect(await deadline(observed, "Plugin call did not stop")).not.toMatchObject({
        status: "completed",
      });
      await agentWork.drain();
      await wired.executions.settled();
      const execution = await database
        .selectFrom("pluginExecutions")
        .select(["state", "terminalEvidenceAt"])
        .where("originatingConnectionId", "=", caller.connectionId)
        .executeTakeFirstOrThrow();
      expect(execution).toMatchObject({
        state: expect.stringMatching(/^(cancelled|interrupted)$/u),
        terminalEvidenceAt: expect.any(Date),
      });
    } finally {
      wired.waitingForPlugin = undefined;
    }
  },
);
test.each(["background", "voice"] as const)(
  "%s Runs retain plugin call authority, with non-foreground waits pending immediately",
  async (kind) => {
    const caller = await run();
    if (kind === "background")
      await database
        .updateTable("runs")
        .set({ phase: "background" })
        .where("id", "=", caller.claims.runId)
        .execute();
    if (kind === "voice")
      await database
        .updateTable("runs")
        .set({ voiceSessionId: randomUUID() })
        .where("id", "=", caller.claims.runId)
        .execute();
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.read", input: { amount: 1 } } },
        true,
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.reviewed", input: { amount: 2 } } },
        true,
      ),
    ).toMatchObject({ status: "pending" });
  },
);
test("an Off plugin keeps its tools visible and refuses every call, read or write", async () => {
  const caller = await run();
  await savePluginRule(database, personal.userId, plugin, "refuse");
  const blocked = {
    code: "access_denied",
    message: expect.stringContaining("Off"),
    next: expect.stringMatching(/person.*Plugins/u),
  };
  for (const [path, input] of [
    ["tools.fixture.read", { amount: 1 }],
    ["tools.fixture.reviewed", { amount: 2 }],
  ] as const) {
    // Off keeps the whole plugin, so its namespace says so once.
    for (const found of [
      await call(caller, "plugin_search", { namespace: "fixture" }),
      await call(caller, "plugin_describe", { paths: [path] }),
    ]) {
      const items = found.items as { path: string; blocked?: unknown }[];
      expect(items.map((item) => item.path)).toContain(path);
      expect(found.namespaces).toEqual([expect.objectContaining({ blocked })]);
      expect(items.filter((item) => "blocked" in item)).toEqual([]);
    }
    expect(await call(caller, "plugin_call", { calls: { path, input } }, true)).toMatchObject({
      error: blocked,
    });
    // Inside a program the refused call fails with the Host's code, as every refusal there does.
    expect(
      await call(caller, "plugin_execute", {
        code: `try { return await ${path}(${JSON.stringify(input)}); } catch (error) { return { refused: JSON.parse(error.message) }; }`,
      }),
    ).toMatchObject({
      result: {
        execution: {
          ok: true,
          value: {
            refused: {
              code: blocked.code,
              message: blocked.message,
              recovery: { instructions: blocked.next },
            },
          },
        },
      },
    });
  }
  expect(await call(caller, "opensteer_plugin_list", {})).toEqual({
    plugins: [],
    local: [],
    cursor: null,
  });
});
test.each(["approval-required", "auto-accept-edits"] as const)(
  "asks for unmarked writes in %s on a Run, delegated work and an automation",
  async (mode) => {
    const delegated = await connectedRun(
      await connect("full-access", "read-write", plugin, true),
      mode,
    );
    for (const caller of [await run(mode), delegated, await program("trigger", mode)]) {
      expect(await call(caller, "plugin_call", readCall)).toMatchObject({ status: "completed" });
      for (const allow of [true, false]) {
        const before = effects;
        const pending = await call(caller, "plugin_call", {
          calls: { path: "tools.fixture.unmarked", input: { amount: 4 } },
        });
        expect(pending).toMatchObject({ status: "pending" });
        const id = RequestIdSchema.parse(pending.requestId);
        expect(await store.requests.get(id)).toMatchObject({ kind: "plugin.approval" });
        expect(effects).toBe(before);
        await answer(id, allow);
        const result = await call(caller, "plugin_resume", { executionId: pending.executionId });
        expect(result).toMatchObject({
          status: "completed",
          result: { execution: { value: allow ? { ok: true, value: 14 } : { ok: false } } },
        });
        if (!allow) expect(JSON.stringify(result)).toContain("declined");
        await call(caller, "plugin_resume", { executionId: pending.executionId });
        expect(effects).toBe(before + Number(allow));
      }
    }
  },
  60_000,
);
test.each(["waiting", "approved"] as const)(
  "narrowing a task stops a write even between asking modes (%s)",
  async (state) => {
    const caller = await run("auto-accept-edits");
    const before = effects;
    const pending = await call(caller, "plugin_call", writeCall);
    const id = RequestIdSchema.parse(pending.requestId);
    if (state === "approved") await answer(id);
    await database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", caller.thread.id)
      .execute();
    if (state === "waiting") await expect(answer(id)).rejects.toThrow(/authority changed/iu);
    const stopped = await call({ ...caller, accessMode: "approval-required" }, "plugin_resume", {
      executionId: pending.executionId,
    });
    expect(stopped).toMatchObject({ status: "interrupted" });
    expect(effects).toBe(before);
  },
);
test("a connection's new grant cannot spend the earlier delegated approval", async () => {
  const connection = await connect("approval-required", "read-write", plugin, true);
  const caller = { ...(await connectedRun(connection)), accessMode: connection.accessMode };
  const before = effects;
  const pending = await call(caller, "plugin_call", writeCall);
  const id = RequestIdSchema.parse(pending.requestId);
  await database
    .updateTable("agentConnections")
    .set({ grantRevision: connection.grantRevision + 1 })
    .where("id", "=", connection.connectionId)
    .execute();
  await expect(answer(id)).rejects.toThrow();
  expect(effects).toBe(before);
});
test("an ask-mode held write returns the actual result after the person approves", async () => {
  const caller = await run();
  const attaching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const attachInteraction = records.attachInteraction.bind(records);
  const attach = vi.spyOn(records, "attachInteraction").mockImplementation(async (...args) => {
    attaching.resolve();
    await release.promise;
    return attachInteraction(...args);
  });
  const work = call(
    caller,
    "plugin_call",
    { calls: { path: "tools.fixture.reviewed", input: { amount: 7 } } },
    true,
  );
  try {
    await Promise.race([
      attaching.promise,
      work.then((result) => {
        throw new Error(
          `Plugin call ended before attaching its Request: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    const premature = await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    expect(premature).toBeUndefined();
  } finally {
    release.resolve();
    attach.mockRestore();
  }
  const request = await pendingRequest(caller);
  expect(request.kind).toBe("plugin.approval");
  expect(request.presentation.plugin).toMatchObject({
    plugin: { id: plugin, author: "agent" },
    decision: { kind: "approval", tool: "reviewed", arguments: { amount: 7 } },
  });
  await answer(request.id);
  expect(await deadline(work, "Held plugin call did not return")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: 8 } } },
  });
});
test("stopping a Run before its plugin input Request attaches rolls back the Request", async ({
  signal,
}) => {
  const caller = await run("full-access");
  const attaching = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const abort = () => release.resolve();
  signal.addEventListener("abort", abort, { once: true });
  const attachInteraction = records.attachInteraction.bind(records);
  const attach = vi.spyOn(records, "attachInteraction").mockImplementation(async (...args) => {
    attaching.resolve();
    await release.promise;
    return attachInteraction(...args);
  });
  const work = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "Interrupted input" } },
  });
  try {
    await Promise.race([
      attaching.promise,
      work.then((result) => {
        throw new Error(
          `Plugin call ended before attaching its Request: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    await wired.executions.stopRun(caller.claims.runId);
  } finally {
    release.resolve();
    signal.removeEventListener("abort", abort);
    attach.mockRestore();
  }
  expect(await work).toMatchObject({ status: "cancelled" });
  expect(
    await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .where("kind", "=", "plugin.input")
      .execute(),
  ).toEqual([]);
});
test("declining a held approval returns a refusal without executing the approved mutation", async () => {
  const caller = await run("auto-accept-edits");
  const work = call(
    caller,
    "plugin_call",
    { calls: { path: "tools.fixture.reviewed", input: { amount: 4 } } },
    true,
  );
  const request = await Promise.race([
    pendingRequest(caller),
    work.then((result) => {
      throw new Error(`Plugin call ended before its approval Request: ${JSON.stringify(result)}`);
    }),
  ]);
  await answer(request.id, false);
  expect(await deadline(work, "Declined plugin call remained held")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: false } } },
  });
});
test("hold handoff wakes the task; a later Run can resume and another task cannot", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_execute", {
    code: "const first=await tools.fixture.reviewed({amount:1});return first+await tools.fixture.reviewed({amount:2});",
  });
  const id = z.string().parse(pending.executionId);
  const requestFor = (run: RunCaller) =>
    pendingRequest(run).catch(async (cause: unknown) => {
      const execution = await records.execution(id);
      const request = execution?.requestId ? await store.requests.get(execution.requestId) : null;
      throw new Error(
        `No pending Request for the ${run === caller ? "original" : "resumed"} Run. ` +
          `Execution: ${execution?.state ?? "missing"}; Request: ${request?.status ?? "missing"}.`,
        { cause },
      );
    });
  expect(
    await wired.executions.hold({
      caller,
      record: pending,
      limitMs: 1,
      admittedAt: Date.now() - 2,
      steersAtAdmission: 0,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ status: "pending" });
  const request = await requestFor(caller);
  const original = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", caller.claims.runId)
    .executeTakeFirstOrThrow();
  await store.commitRunnerEvent({
    environmentId: caller.claims.environmentId,
    runnerId: caller.claims.runnerId,
    runnerBootId: caller.claims.runnerBootId,
    event: pendingEvent({
      type: "run.interrupted",
      environmentId: caller.claims.environmentId,
      bindingGeneration: caller.claims.bindingGeneration,
      ordinal: original.nextRunnerOrdinal,
      runId: caller.claims.runId,
      threadId: caller.thread.id,
      data: { status: "interrupted" },
    }),
  });
  await answer(request.id);
  const queued: unknown[] = [];
  const continuations = new ContinuationService({
    requests: store.requests,
    commands: {
      enqueueThreadInput: async (input) => {
        const delivered = await store.enqueueThreadInput(input);
        if (input.threadId === caller.thread.id) queued.push(delivered);
        return delivered;
      },
    },
    onError: (e) => errors.push(e),
  });
  continuations.notify();
  await continuations.close();
  expect(queued).toHaveLength(1);
  expect(JSON.stringify(queued)).toContain(
    `The person answered plugin Request ${request.id} for execution ${id}.`,
  );
  expect(JSON.stringify(queued)).not.toContain("plugin_resume");
  const other = await run();
  await expect(call(other, "plugin_resume", { executionId: id })).rejects.toMatchObject({
    code: "forbidden",
    message: "Plugin execution is unavailable to this caller.",
  });
  await expect(call(caller, "plugin_resume", { executionId: randomUUID() })).rejects.toMatchObject({
    code: "not_found",
    message: "Plugin execution is unavailable to this caller.",
  });
  const continued = z.object({ run: z.object({ id: z.string() }) }).parse(queued[0]);
  const resumedRun = await startPersonalQueuedRunFixture(
    store,
    continued.run.id as RunCaller["claims"]["runId"],
  );
  const claims = await store.runCapabilityScope(resumedRun.run.id);
  if (!claims) throw new Error("Continuation has no live Run scope");
  const later: RunCaller = {
    ...caller,
    key: `run:${resumedRun.run.id}`,
    claims: {
      ...claims,
      aud: "opensteer-run-tools",
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
    },
  };
  const continuedWork = call(later, "plugin_resume", { executionId: id }, true);
  const nextRequest = await requestFor(later);
  expect(nextRequest.originatingRunId).toBe(later.claims.runId);
  await answer(nextRequest.id);
  expect(
    await deadline(continuedWork, "Resumed plugin call did not consume its second answer"),
  ).toMatchObject({ status: "completed", result: { execution: { value: 5 } } });
});
test.each(["auto", "full-access"] as const)(
  "%s accepts tool approval rules without opening a Request",
  async (mode) => {
    const caller = await run(mode);
    expect(
      await call(
        caller,
        "plugin_call",
        { calls: { path: "tools.fixture.reviewed", input: { amount: 2 } } },
        true,
      ),
    ).toMatchObject({ status: "completed" });
    expect(
      await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", caller.claims.runId)
        .execute(),
    ).toEqual([]);
  },
);
test("input always goes to the person, and its answer reaches only that execution", async () => {
  const caller = await run("auto");
  const first = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "first" } },
  });
  const second = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.input", input: { label: "second" } },
  });
  expect(first, JSON.stringify(first)).toMatchObject({
    status: "pending",
    requestId: expect.any(String),
  });
  expect(second, JSON.stringify(second)).toMatchObject({
    status: "pending",
    requestId: expect.any(String),
  });
  const firstRequest = await store.requests.get(z.custom<RequestId>().parse(first.requestId));
  expect(firstRequest?.kind).toBe("plugin.input");
  expect(firstRequest?.presentation.plugin?.decision).toMatchObject({
    kind: "input",
    schema: { required: ["name"] },
  });
  await answer(firstRequest!.id, true, { name: "private answer" });
  expect(await call(caller, "plugin_resume", { executionId: first.executionId })).toMatchObject({
    status: "completed",
    result: {
      execution: {
        value: {
          ok: true,
          value: { label: "first", response: { content: { name: "private answer" } } },
        },
      },
    },
  });
  expect(await call(caller, "plugin_resume", { executionId: second.executionId })).toMatchObject({
    status: "pending",
  });
  expect(JSON.stringify(await store.requests.get(firstRequest!.id))).not.toContain(
    "private answer",
  );
});
test.each([
  { reply: { action: "accept", content: { approval_choice: "DENY_ONCE" } }, status: "declined" },
  { reply: { action: "cancel" }, status: "declined" },
  { reply: { action: "decline" }, status: "declined" },
  {
    reply: { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } },
    status: "fulfilled",
  },
] as const)(
  "settles a Workspace form as $status and delivers $reply",
  async ({ reply, status }) => {
    const caller = await run("auto");
    const pending = await call(caller, "plugin_call", {
      calls: {
        path: "tools.fixture.workspace_input",
        input: { label: "Synthetic calendar event" },
      },
    });
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect(await store.requests.get(requestId)).toMatchObject({
      presentation: {
        title: "Google Calendar: create_event",
        detail: "**Review** Synthetic calendar event\n\nCalendar: primary",
        plugin: {
          decision: {
            tool: "create_event",
            arguments: { label: "Synthetic calendar event" },
            schema: {
              properties: {
                approval_choice: {
                  enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                  enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                },
              },
            },
          },
        },
      },
    });
    await wired.executions.respond({
      requestId,
      expectedRevision: (await store.requests.revision(requestId))!,
      resolvedBy: personal.userId,
      response: { kind: "external", value: reply },
    });
    expect(await store.requests.get(requestId)).toMatchObject({ status });
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      {
        status: "completed",
        result: { execution: { value: { ok: true, value: reply } } },
      },
    );
  },
);
test.each(["approval-required", "auto-accept-edits"] as const)(
  "downgrading an automatic program to %s interrupts it at answer delivery and resume",
  async (mode) => {
    for (const stage of ["answer", "resume"] as const) {
      const caller = await run("full-access");
      const pending = await call(caller, "plugin_execute", {
        code: 'await tools.fixture.input({label:"before write"}); return await tools.fixture.reviewed({amount:2});',
      });
      expect(pending).toMatchObject({ status: "pending" });
      const requestId = RequestIdSchema.parse(pending.requestId);
      if (stage === "resume") await answer(requestId, true, { name: "answer" });
      await database
        .updateTable("threads")
        .set({ accessMode: mode })
        .where("id", "=", caller.thread.id)
        .execute();
      if (stage === "answer")
        await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
          /authority changed/iu,
        );
      const ended = await wired.executions.resume(caller, String(pending.executionId));
      expect(ended).toMatchObject({
        status: "interrupted",
        reason: expect.stringMatching(/authority changed/iu),
        next: expect.stringContaining("never rerun blindly"),
      });
      expect((await store.requests.get(requestId))?.cancellationReason).toBe("plugin-interrupted");
    }
  },
);
test.each(["trigger", "watch", "voice", "background"] as const)(
  "%s work loses captured automatic approval when its task is downgraded",
  async (kind) => {
    const caller =
      kind === "trigger" || kind === "watch"
        ? await program(kind, "full-access")
        : await run("full-access");
    if (caller.kind === "connection") throw new Error("Invalid program fixture");
    if (caller.kind === "run")
      await database
        .updateTable("runs")
        .set(kind === "voice" ? { voiceSessionId: randomUUID() } : { phase: "background" })
        .where("id", "=", caller.claims.runId)
        .execute();
    const pending = await call(caller, "plugin_execute", {
      code: 'await tools.fixture.input({label:"before write"}); return await tools.fixture.reviewed({amount:2});',
    });
    expect(pending).toMatchObject({ status: "pending" });
    const requestId = RequestIdSchema.parse(pending.requestId);
    await database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", caller.kind === "run" ? caller.thread.id : caller.anchor.id)
      .execute();
    await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
      /authority changed/iu,
    );
    expect(await wired.executions.resume(caller, String(pending.executionId))).toMatchObject({
      status: "interrupted",
    });
    // An answer that arrives after the interruption is told the same thing.
    await expect(answer(requestId, true, { name: "answer" })).rejects.toThrow(
      /authority changed/iu,
    );
  },
);
test("task and plugin settings commit while source export is in flight", async () => {
  const caller = await run("full-access");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  wired.exportWait = async () => {
    entered.resolve();
    await deadline(release.promise, "Export was never released");
  };
  const pending = call(caller, "opensteer_plugin_export", {
    pluginId: plugin,
    directory: "blocked-export",
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await deadline(entered.promise, "Export did not reach its pending file write");
    const changed = Promise.all([
      store.updateThreadAccessMode({
        threadId: caller.thread.id,
        requestedBy: personal.userId,
        accessMode: "approval-required",
      }),
      savePluginRule(database, personal.userId, plugin, "refuse"),
    ]);
    await withTimeout(changed, 3000, {
      timeoutError: () => new Error("A person's setting change waited for plugin export"),
    });
    release.resolve();
    expect(await deadline(pending, "Narrowed export did not return")).toHaveProperty("error");
  } finally {
    wired.exportWait = undefined;
    release.resolve();
    await pending;
  }
});
test("cancelling an export during the root lookup leaves no draft", async () => {
  const caller = await run("full-access");
  wired.current = caller;
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = NativeFsHelper.prototype.directoryIdentity;
  const lookup = vi
    .spyOn(NativeFsHelper.prototype, "directoryIdentity")
    .mockImplementationOnce(async function (this: NativeFsHelper, ...args) {
      const identity = await original.apply(this, args);
      entered.resolve();
      await deadline(release.promise, "Export root lookup was never released");
      return identity;
    });
  const pending = wired.mcp
    .callTool(
      "token",
      "opensteer_plugin_export",
      { pluginId: plugin, directory: "cancelled-export" },
      { caller, operationKey: randomUUID(), signal: controller.signal },
    )
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  try {
    await deadline(
      Promise.race([
        entered.promise,
        pending.then((outcome) => {
          throw new Error("Export ended before the hosting Runner looked up its root", {
            cause: "error" in outcome ? outcome.error : outcome.value,
          });
        }),
      ]),
      "Export never looked up its root",
    );
    controller.abort();
    release.resolve();
    expect(await deadline(pending, "Cancelled export never returned")).toHaveProperty("error");
    await expect(stat(join(directory, "cancelled-export"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    release.resolve();
    lookup.mockRestore();
    await pending;
  }
});
test("a later discovery call leaves the submitted execution's approval mode intact", async () => {
  const caller = await run();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  wired.authorizationWait = async (input) => {
    if (input.operation !== "call" || input.plugin) return;
    entered.resolve();
    await deadline(release.promise, "Original execution was never released");
  };
  const pending = call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  try {
    await deadline(entered.promise, "Original execution did not reach engine admission");
    await store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "auto",
    });
    const automatic = { ...caller, accessMode: "auto" as const };
    await call(automatic, "plugin_search", { namespace: "fixture" });
    release.resolve();
    const result = await deadline(pending, "Original execution did not ask for approval");
    expect(result.status).toBe("pending");
    expect((await records.execution(String(result.executionId)))?.mode).toBe("ask");
    await answer(z.custom<RequestId>().parse(result.requestId));
    expect(await wired.executions.resume(automatic, String(result.executionId))).toMatchObject({
      status: "completed",
    });
  } finally {
    wired.authorizationWait = undefined;
    release.resolve();
    await pending.catch(() => undefined);
  }
});
test("raising a task to automatic never answers its existing approval Request", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  await database
    .updateTable("threads")
    .set({ accessMode: "full-access" })
    .where("id", "=", caller.thread.id)
    .execute();
  const automatic = { ...caller, accessMode: "full-access" as const };
  expect(await wired.executions.resume(automatic, String(pending.executionId))).toMatchObject({
    status: "pending",
  });
  expect((await store.requests.get(z.custom<RequestId>().parse(pending.requestId)))?.status).toBe(
    "pending",
  );
  await answer(z.custom<RequestId>().parse(pending.requestId));
  expect(await wired.executions.resume(automatic, String(pending.executionId))).toMatchObject({
    status: "completed",
  });
});
test("Home startup identifies expired Workspace payloads from stored plugin versions", async () => {
  const caller = await run();
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Workspace retention fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace retention fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const id = randomUUID();
  await records.insert({
    id,
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000),
    ownerUserId: caller.userId,
    threadId: caller.thread.id,
    runId: caller.claims.runId,
    occurrenceId: null,
    watchActivationId: null,
    caller: "retention-fixture",
    mode: "automatic",
    state: "completed",
    requestId: null,
    interactionId: null,
    handoff: false,
    result: {
      data: { value: "synthetic workspace content" },
      targets: [{ plugin: installed.plugin.id, version: installed.version.id, write: false }],
    },
    reason: null,
  });
  const maintenance = createPluginExecutions(wired.service);
  try {
    expect((await records.execution(id))?.result).not.toBeNull();
    await maintenance.startWorkspacePayloadRetention(7);
    expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });
  } finally {
    await maintenance.close();
  }
});
test("removing a Workspace plugin scrubs resolved account Requests and completed results", async () => {
  const caller = await run();
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Workspace removal fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace removal fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const pluginId = installed.plugin.id;
  const canary = "Synthetic private Workspace content";
  const pending = await call(caller, "access_request", {
    ask: { kind: "plugin-account", pluginId, requirement: "service", scope: "user" },
    reason: canary,
  });
  const requestId = RequestIdSchema.parse(pending.requestId);
  await commandRequests.decline({
    requestId,
    expectedRevision: (await store.requests.revision(requestId))!,
    resolvedBy: caller.userId,
    response: { kind: "external", value: { decision: "declined" } },
  });
  const accountRequest = await store.requests.get(requestId);
  expect(accountRequest?.payload).not.toHaveProperty("executionId");
  expect(accountRequest?.command?.agentReason).toContain(canary);
  const { request: unsettled } = await store.requests.create({
    callId: "another-account",
    kind: "plugin.account",
    mode: "durable",
    originatingRunId: caller.claims.runId,
    originatingThreadId: caller.thread.id,
    requestedBy: caller.userId,
    requiredActor: "owner",
    payload: {
      kind: "plugin.account",
      plugin: pluginId,
      requirement: "other-account",
      scope: "user",
      consent: { digest: "b".repeat(64), sites: ["api.fixture.invalid"], credential: "sealed" },
    },
    presentation: {
      kind: "external",
      title: "Another account",
      detail: canary,
      subject: { kind: "plugin.account", id: pluginId },
    },
  });

  const results: PluginExecutionRecord["result"][] = [
    {
      data: { value: canary },
      targets: [{ plugin: pluginId, version: installed.version.id, write: false }],
    },
    {
      execution: {
        toolCalls: [{ name: localToolPath(installed.plugin.slug, "read"), value: canary }],
      },
    },
  ];
  const resultIds: string[] = [];
  for (const result of results) {
    const id = randomUUID();
    resultIds.push(id);
    await records.insert({
      id,
      ownerUserId: caller.userId,
      threadId: caller.thread.id,
      runId: caller.claims.runId,
      occurrenceId: null,
      watchActivationId: null,
      caller: "retention-fixture",
      mode: "automatic",
      state: "completed",
      requestId: null,
      interactionId: null,
      handoff: false,
      result,
      reason: null,
    });
  }

  await wired.service.remove({ plugin: pluginId }, ownerContext);
  expect(await wired.service.installed({ plugins: [pluginId] }, ownerContext)).toEqual([]);
  const receipt = await store.requests.get(requestId);
  expect(receipt).toMatchObject({
    status: "declined",
    presentation: { title: "Plugin removed" },
    command: {
      type: "plugins.account.link",
      command: { pluginId, requirement: "service", scope: "user" },
      agentReason: null,
      notes: [],
    },
  });
  expect(JSON.stringify(receipt)).not.toContain(canary);
  for (const id of resultIds)
    expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });

  // A Request can finish after cleanup. Its deployment history still identifies it as Workspace.
  await store.requests.settlePluginRequest({
    requestId: unsettled.id,
    decision: "declined",
    resolvedBy: caller.userId,
  });
  await database
    .updateTable("requests")
    .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
    .where("id", "=", unsettled.id)
    .execute();
  const maintenance = createPluginExecutions(wired.service);
  try {
    await maintenance.startWorkspacePayloadRetention(7);
    expect((await store.requests.get(unsettled.id))?.presentation).toMatchObject({
      title: "Plugin data expired",
    });
  } finally {
    await maintenance.close();
  }
});
test("retention still names a Workspace plugin removed before its versions had numbers, by the deployments its author map lists", async () => {
  const caller = await run();
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Workspace removed earlier fixture",
      files: pluginFixtureFiles(1, ["calendarmcp.googleapis.com"]),
      publication: await home.publication("Workspace removed earlier fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Workspace fixture did not install");
  const pluginId = installed.plugin.id;
  const canary = "Synthetic private Workspace content";
  // Its other account's Request names no Workspace site: only the plugin's ID ties it to Workspace.
  const { request } = await store.requests.create({
    callId: "removed-earlier-account",
    kind: "plugin.account",
    mode: "durable",
    originatingRunId: caller.claims.runId,
    originatingThreadId: caller.thread.id,
    requestedBy: caller.userId,
    requiredActor: "owner",
    payload: {
      kind: "plugin.account",
      plugin: pluginId,
      requirement: "other-account",
      scope: "user",
      consent: { digest: "c".repeat(64), sites: ["api.fixture.invalid"], credential: "sealed" },
    },
    presentation: {
      kind: "external",
      title: "Another account",
      detail: canary,
      subject: { kind: "plugin.account", id: pluginId },
    },
  });
  // The Home as an earlier removal left it: the engine's app and the plugin's row both gone, its
  // deployments kept as history, and the author map still listing them by deployment.
  await wired.service.remove({ plugin: pluginId }, ownerContext);
  expect(await new PluginStore(database).remove(caller.userId, pluginId)).toBe(true);
  expect(
    await database
      .selectFrom("pluginVersions")
      .select("version")
      .where("pluginId", "=", pluginId)
      .execute(),
  ).toEqual([]);
  await database
    .insertInto("pluginAgentSettings")
    .values({
      ownerUserId: caller.userId,
      pluginId,
      decision: "allow",
      author: "agent",
      versionAuthors: jsonValue({ [installed.version.id]: "agent" }),
    })
    .onConflict((c) =>
      c
        .columns(["ownerUserId", "pluginId"])
        .doUpdateSet({ versionAuthors: jsonValue({ [installed.version.id]: "agent" }) }),
    )
    .execute();
  await store.requests.settlePluginRequest({
    requestId: request.id,
    decision: "declined",
    resolvedBy: caller.userId,
  });
  await database
    .updateTable("requests")
    .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
    .where("id", "=", request.id)
    .execute();
  expect(JSON.stringify(await store.requests.get(request.id))).toContain(canary);
  const maintenance = createPluginExecutions(wired.service);
  try {
    await maintenance.startWorkspacePayloadRetention(7);
    const receipt = await store.requests.get(request.id);
    expect(receipt).toMatchObject({
      status: "declined",
      presentation: { title: "Plugin data expired" },
    });
    expect(JSON.stringify(receipt)).not.toContain(canary);
  } finally {
    await maintenance.close();
  }
});
test.each(["off", "remove", "unlink", "delete account"] as const)(
  "plugin %s cancels execution and preserves only still-actionable link requests",
  async (change) => {
    const caller = await run();
    const files = pluginFixtureFiles(1, ["api.fixture.invalid"]);
    if (change === "delete account") {
      const source = files.find(({ path }) => path === "index.ts")!;
      source.content = source.content.replace(
        "tools: router({",
        `tools: router({
  cache_probe: query({ input: object({ value: string() }) }, async (ctx, { value }) => {
    if (value) await ctx.cache.write([{ key: "fixture-entry", value }], "1 hour");
    return (await ctx.cache.read("fixture-entry", string())) ?? "empty";
  }),`,
      );
    }
    const installed = await wired.service.install(
      {
        kind: "files",
        name: `Cancellation fixture ${change}`,
        files,
        publication: await home.publication(`Cancellation fixture ${change}`),
      },
      ownerContext,
    );
    if (installed.status !== "installed") throw new Error("Cancellation fixture did not install");
    const pluginId = installed.plugin.id;
    const target = { plugin: pluginId, requirement: "service", scope: "user" as const };
    const account = await wired.service.createApiKeyAccount(
      {
        provider: installed.plugin.requirements.accounts.service!.provider,
        method: "key",
        fields: { token: "fixture-cancellation-key" },
      },
      ownerContext,
    );
    await wired.service.linkAccount(
      {
        ...target,
        account: account.id,
        consent: await wired.service.reviewAccountLink(target, ownerContext),
      },
      ownerContext,
    );
    const accountRequest = await call(caller, "access_request", {
      ask: {
        kind: "plugin-account",
        pluginId,
        requirement: target.requirement,
        scope: target.scope,
      },
      reason: "Review this link",
    });
    // Released clients persisted a different kind with the disclosure at
    // the time of asking. Replacing an account must still resolve those rows.
    const { request: legacy } = await store.requests.create({
      callId: "legacy-link",
      kind: "plugin.account",
      mode: "durable",
      originatingRunId: caller.claims.runId,
      originatingThreadId: caller.thread.id,
      requestedBy: caller.userId,
      requiredActor: "owner",
      payload: {
        kind: "plugin.account",
        ...target,
        consent: { digest: "e".repeat(64), sites: ["old.fixture.invalid"], credential: "sealed" },
      },
      presentation: {
        kind: "external",
        title: "Connect this plugin",
        subject: { kind: "plugin.account", id: pluginId },
      },
    });
    // Replaying a previously completed authorization is no new evidence.
    await handlers.accountLinked({
      owner: personal.userId,
      ...target,
      consent: await wired.service.reviewAccountLink(target, ownerContext),
    });
    expect((await store.requests.get(legacy.id))?.status).toBe("pending");
    expect(
      (await store.requests.get(z.custom<RequestId>().parse(accountRequest.requestId)))?.status,
    ).toBe("pending");
    let earlier: Record<string, unknown> | undefined;
    let unrelated: Record<string, unknown> | undefined;
    const cachedExecutions: string[] = [];
    const probePath = `tools[${JSON.stringify(installed.plugin.slug)}].cache_probe`;
    if (change === "delete account") {
      for (const value of ["Synthetic retained value", ""]) {
        const cached = await call(caller, "plugin_call", {
          calls: { path: probePath, input: { value } },
        });
        expect(cached).toMatchObject({
          result: { execution: { value: { value: "Synthetic retained value" } } },
        });
        cachedExecutions.push(String(cached.executionId));
      }
      // This completed read has no Request to discover it by.
      const row = (await records.execution(cachedExecutions[0]!))!;
      const { targets: _targets, ...legacy } = row.result!;
      await database
        .updateTable("pluginExecutions")
        .set({ result: jsonValue(legacy) })
        .where("id", "=", row.id)
        .execute();
      earlier = await call(caller, "plugin_call", {
        calls: {
          path: `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`,
          input: { amount: 12345678 },
        },
      });
      await answer(RequestIdSchema.parse(earlier.requestId));
      expect(
        await call(caller, "plugin_resume", { executionId: earlier.executionId }),
      ).toMatchObject({
        status: "completed",
      });
      unrelated = await call(caller, "plugin_call", {
        calls: { path: "tools.fixture.read", input: { amount: 321 } },
      });
    }
    const api = pluginOwnerApi();
    const key = { pluginId, idempotencyKey: randomUUID() };
    const changeCommand =
      change === "off"
        ? null
        : change === "remove"
          ? { ...key, type: "plugins.remove" as const }
          : change === "delete account"
            ? {
                type: "plugins.account.remove" as const,
                idempotencyKey: key.idempotencyKey,
                accountId: account.id,
              }
            : {
                ...key,
                type: "plugins.account.unlink" as const,
                requirement: target.requirement,
                scope: target.scope,
                accountId: account.id,
              };
    const pending = await call(caller, "plugin_call", {
      calls: {
        path: `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`,
        input: { amount: 1 },
      },
    });
    expect(pending).toMatchObject({ status: "pending" });
    const requestId = RequestIdSchema.parse(pending.requestId);
    if (changeCommand) await api.command(changeCommand, ownerCommandContext());
    else await choosePlugin(database, api, personal.userId, pluginId, "refuse");
    expect(await store.requests.get(requestId)).toMatchObject({
      status: "cancelled",
      cancellationReason: "plugin-interrupted",
    });
    const accountRequestId = z.custom<RequestId>().parse(accountRequest.requestId);
    const continuation = () =>
      database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", accountRequestId)
        .executeTakeFirst();
    if (change === "remove" || change === "off") {
      expect((await store.requests.get(legacy.id))?.status).toBe("cancelled");
      expect(await store.requests.get(accountRequestId)).toMatchObject({
        status: "cancelled",
        cancellationReason: "plugin-interrupted",
      });
      await expect(continuation()).resolves.toEqual({ status: "waiting" });
    } else {
      expect((await store.requests.get(legacy.id))?.status).toBe("pending");
      expect((await store.requests.get(accountRequestId))?.status).toBe("pending");
      await expect(continuation()).resolves.toBeUndefined();
      const replacement = await wired.service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "replacement-key" },
        },
        ownerContext,
      );
      const consent = await wired.service.reviewAccountLink(target, ownerContext);
      await wired.service.linkAccount(
        { ...target, account: replacement.id, consent },
        ownerContext,
      );
      await handlers.accountLinked({ owner: personal.userId, ...target, consent });
      await vi.waitFor(
        async () => expect((await store.requests.get(accountRequestId))?.status).toBe("fulfilled"),
        { timeout: 10000 },
      );
      expect((await store.requests.get(legacy.id))?.status).toBe("fulfilled");
      await expect(continuation()).resolves.toEqual({ status: "waiting" });
      await wired.service.unlinkAccount({ ...target, account: replacement.id }, ownerContext);
      const history = await store.requests.get(accountRequestId);
      expect(history).toMatchObject({
        status: "fulfilled",
        presentation: { title: "Plugin account disconnected" },
        command: { agentReason: null, notes: [] },
      });
      expect(JSON.stringify(history)).not.toContain("Review this link");
    }
    if (earlier && unrelated) {
      for (const id of cachedExecutions) {
        expect(await records.execution(id)).toMatchObject({ state: "completed", result: null });
      }
      expect(await records.execution(String(earlier.executionId))).toMatchObject({
        state: "completed",
        result: null,
      });
      expect(await records.execution(String(unrelated.executionId))).toMatchObject({
        state: "completed",
        result: expect.any(Object),
      });
      for (const id of [requestId, RequestIdSchema.parse(earlier.requestId)]) {
        const request = await store.requests.get(id);
        expect(request?.presentation).toMatchObject({ title: "Plugin account disconnected" });
        expect(request?.presentation).not.toHaveProperty("plugin");
        expect(request?.presentation).not.toHaveProperty("detail");
      }
      const replacement = await wired.service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "replacement-fixture-key" },
        },
        ownerContext,
      );
      await wired.service.linkAccount(
        {
          ...target,
          account: replacement.id,
          consent: await wired.service.reviewAccountLink(target, ownerContext),
        },
        ownerContext,
      );
      expect(
        await call(caller, "plugin_call", { calls: { path: probePath, input: { value: "" } } }),
      ).toMatchObject({ result: { execution: { value: { value: "empty" } } } });
    }
    await expect(answer(requestId)).rejects.toThrow();
    expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject(
      {
        status: "interrupted",
      },
    );
  },
);
test("a refused plugin update leaves the active SQLite schema and version intact", async () => {
  const readSource = pluginFixtureFiles(1).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content: file.content.replace(
            "async (_ctx, { amount }) => amount + 1",
            'async (ctx) => ctx.sql.exec("SELECT value FROM counter").one().value',
          ),
        },
  );
  const files = [
    ...readSource,
    {
      path: "migrations/0001_counter.sql",
      content: "CREATE TABLE counter (value INTEGER); INSERT INTO counter VALUES (7);",
    },
  ];
  const prior = await wired.service.install(
    {
      kind: "files",
      name: "Migration fixture",
      files,
      publication: await home.publication("Migration fixture"),
    },
    ownerContext,
  );
  if (prior.status !== "installed") throw new Error("Migration fixture did not install");
  const caller = await run("full-access");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  wired.authorizationWait = async (input) => {
    if (input.operation !== "install" || input.plugin !== prior.plugin.id) return;
    entered.resolve();
    await deadline(release.promise, "Update was never released");
  };
  const nextVersion = await home.publication("Migration fixture", prior.plugin.id);
  const update = wired.authority
    .scoped(caller, () =>
      wired.service.install(
        {
          kind: "files",
          publication: nextVersion,
          files: [
            ...files,
            {
              path: "migrations/0002_rename.sql",
              content: "ALTER TABLE counter RENAME COLUMN value TO renamed;",
            },
          ],
        },
        wired.authority.admit(caller),
      ),
    )
    .catch((error: unknown) => error);
  try {
    await deadline(entered.promise, "Update did not pass admission before its build");
    await store.updateThreadAccessMode({
      threadId: caller.thread.id,
      requestedBy: personal.userId,
      accessMode: "approval-required",
    });
    wired.authorizationWait = undefined;
    release.resolve();
    expect(await deadline(update, "Refused update did not end")).toMatchObject({
      code: "forbidden",
    });
    expect(
      (await wired.service.detail({ plugin: prior.plugin.id }, ownerContext)).plugin.activeVersion,
    ).toBe(prior.version.id);
    expect(
      (
        await wired.service.call(
          {
            calls: {
              path: `tools[${JSON.stringify(prior.plugin.slug)}].read`,
              input: { amount: 0 },
            },
          },
          ownerContext,
        )
      ).result,
    ).toMatchObject({ execution: { value: { ok: true, value: 7 } } });
  } finally {
    wired.authorizationWait = undefined;
    release.resolve();
    await update;
  }
});
test("Stop discards an execution and cancels its Request", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 9 } },
  });
  expect(pending).toMatchObject({ status: "pending" });
  await store.enqueueRunnerControl({
    type: "run.interrupt",
    runId: caller.claims.runId,
    threadId: caller.thread.id,
    requestedBy: personal.userId,
    idempotencyKey: randomUUID(),
  });
  await vi.waitFor(
    async () =>
      expect(await records.execution(z.string().parse(pending.executionId))).toMatchObject({
        state: "cancelled",
      }),
    { timeout: 3000 },
  );
  expect(await store.requests.get(z.custom<RequestId>().parse(pending.requestId))).toMatchObject({
    status: "cancelled",
    cancellationReason: "run-ended",
  });
  await expect(
    call(caller, "plugin_resume", { executionId: pending.executionId }),
  ).rejects.toThrow();
});
/** `first` runs whenever the plugin's code does, before it says which tools it has. */
const calendarFiles = (first = "") =>
  pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content:
            file.content.slice(0, file.content.indexOf("export default")) +
            `
    export default defineApp({app:{accounts:{shared:service}},user:{accounts:{service:service.many()}}},async (ctx)=>{const {app,user}=ctx;${first}return{
      tools:router({
        list:query({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
        write:mutation({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
        shared:mutation({input:object({})},async()=>({app:app.accounts.shared.id,user:user.accounts.service.map(a=>a.id)})),
      })
    }});
  `,
        },
  );
async function linkedCalendars(name: string) {
  const files = calendarFiles();
  const installed = await wired.service.install(
    { kind: "files", files, name, publication: await home.publication(name) },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id, slug, requirements } = installed.plugin;
  const target = { plugin: id, requirement: "service", scope: "user" as const };
  const link = async (
    label: string,
    slot: { plugin: string; requirement: string; scope: "user" | "app" } = target,
  ) => {
    const account = await wired.service.createApiKeyAccount(
      {
        provider: requirements.accounts[slot.requirement]!.provider,
        method: "key",
        label,
        fields: { token: "fixture-" + label },
      },
      ownerContext,
    );
    await wired.service.linkAccount(
      {
        ...slot,
        account: account.id,
        consent: await wired.service.reviewAccountLink(slot, ownerContext),
      },
      ownerContext,
    );
    return account.id;
  };
  const shared = await link("App", { plugin: id, requirement: "shared", scope: "app" });
  const work = await link("Work");
  const personalId = await link("Personal");
  return { installed, id, slug, link, shared, work, personalId };
}
test("a task told Not now, before a plugin call or in the middle of a program, is not told to ask again", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId } = await linkedCalendars("Later");
  const hold = new RequestHold({
    store,
    continuations: {
      outcome: async (request) =>
        request.status === "pending" ? null : { request, text: request.status },
    },
    realtime,
    onError: (error) => errors.push(error),
    onStopped: () => {},
  });
  // A Home has one of these for what asks before a call and what asks in the middle of a program.
  const access = new AccessAsk(database, () => commandRequests, hold);
  const before = [wired.authority.options.access, handlers.options.access] as const;
  wired.authority.options.access = () => access;
  handlers.options.access = () => access;
  onTestFinished(async () => {
    [wired.authority.options.access, handlers.options.access] = [before[0]!, before[1]!];
    await wired.service.remove({ plugin: id }, ownerContext);
  });
  // The app itself is available, and the only writable account asks first.
  await ruleFor(id, "allow", { kind: "readOnly" }, work);
  await ruleFor(id, "ask", { kind: "all" }, personalId);
  const path = `tools.${slug}.write`;
  const declined = "The person declined. Continue without this access.";
  for (const [tool, input] of [
    ["plugin_call", { calls: { path, input: {} } }],
    ["plugin_execute", { code: `return await ${path}({});` }],
  ] as const) {
    const caller = await run("full-access");
    const pending = call(caller, tool, input, true);
    const request = await pendingRequest(caller);
    expect(request.command).toMatchObject({
      type: "access.set",
      command: { change: { source: { kind: "account", accountId: personalId } } },
    });
    await commandRequests.decline({
      requestId: request.id,
      expectedRevision: (await store.requests.revision(request.id))!,
      resolvedBy: caller.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    const told = await pending;
    expect(JSON.stringify(told), tool).toContain(declined);
    expect(JSON.stringify(told), tool).not.toContain("opensteer_request_read");
    if (tool === "plugin_call") expect(told).toMatchObject({ status: "declined" });
    else
      expect(told).toMatchObject({
        result: { execution: { ok: false, error: { response: { code: "access_denied" } } } },
      });
  }
});
test("a new version's tools are listed with just the accounts agents may use without asking", async ({
  onTestFinished,
}) => {
  const name = "Versions";
  const { id, slug, work, personalId, link } = await linkedCalendars(name);
  onTestFinished(async () => {
    await wired.service.remove({ plugin: id }, ownerContext);
    wired.discoveryWrites = [];
  });
  const third = await link("Third");
  const all = { kind: "all" } as const;
  // Some seconds after a change the Home also looks for incoming webhooks, with every account or
  // not at all. One that is always refused keeps that out of what is counted here.
  await ruleFor(id, "refuse", all, await link("Refused"));
  // It tells which accounts it was run with, before anyone calls it.
  const files = calendarFiles(
    'await ctx.fetch("https://api.fixture.invalid/discover-with/"+user.accounts.service.map(a=>a.id).sort().join("+"),{method:"POST"});',
  );
  const ran = () => [
    ...new Set(wired.discoveryWrites.map(({ path }) => path.slice("/discover-with/".length))),
  ];
  const ranWith = async () => {
    wired.discoveryWrites = [];
    const result = await wired.service.install(
      { kind: "files", files, publication: await home.publication(name, id) },
      ownerContext,
    );
    expect(result, JSON.stringify(result)).toMatchObject({ status: "installed" });
    return ran();
  };
  expect(await ranWith()).toEqual([[work, personalId, third].sort().join("+")]);

  await ruleFor(id, "refuse", all, work);
  await ruleFor(id, "ask", all, personalId);
  expect(await ranWith()).toEqual([third]);
  // That is the list a connected agent looks for: it finds the tools, and nothing runs for it.
  const agent = await connect("full-access", "everything");
  const finds = async () =>
    expect(await call(agent, "discover", { id: `tools.${slug}` })).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ id: `tools.${slug}.list` })]),
    });
  wired.discoveryWrites = [];
  await finds();
  expect(wired.discoveryWrites).toEqual([]);

  // An account allowed again: once the Home has listed the tools with it, the agent finds them.
  await ruleFor(id, "allow", all, work);
  const list = (...accounts: string[]) =>
    wired.service.prepareTools({ plugin: id, accounts: [accounts] }, ownerContext);
  expect(await list(work, third)).toEqual([true]);
  await finds();
  expect(ran()).toEqual([[work, third].sort().join("+")]);

  // A rule saved after the Home chose the accounts, and before it runs the plugin with them.
  for (const [rule, tools] of [
    ["refuse", all],
    ["ask", all],
    ["allow", { kind: "selected", names: [] }],
  ] satisfies ["allow" | "refuse" | "ask", ToolScope][]) {
    await ruleFor(id, "allow", all, personalId);
    const original = wired.authority.authorize.bind(wired.authority);
    let saved = false;
    const authorize = vi
      .spyOn(wired.authority, "authorize")
      .mockImplementation(async (input, signal) => {
        const answer = await original(input, signal);
        if (!saved && input.plugin === id && input.operation === "prepareTools") {
          saved = true;
          await ruleFor(id, rule, tools, personalId);
        }
        return answer;
      });
    wired.discoveryWrites = [];
    try {
      expect(await list(work, third, personalId)).toEqual([false]);
    } finally {
      authorize.mockRestore();
    }
    expect(saved).toBe(true);
    expect(ran()).toEqual([]);
  }

  // While the plugin asks first, only the account allowed on its own is left; while it is off, none.
  await ruleFor(id, "ask", all);
  expect(await ranWith()).toEqual([work]);
  await ruleFor(id, "allow", { kind: "selected", names: [] }, work);
  expect(await ranWith()).toEqual([]);
  await ruleFor(id, "refuse", all);
  expect(await ranWith()).toEqual([]);
}, 60_000);
test("what the Home does by itself follows the rules also after a pause", async ({
  onTestFinished,
}) => {
  const { sql } = await import("kysely");
  const name = "Paused";
  const { id, work, link } = await linkedCalendars(name);
  onTestFinished(async () => {
    await wired.service.remove({ plugin: id }, ownerContext);
    wired.discoveryWrites = [];
  });
  await ruleFor(id, "refuse", { kind: "all" }, work);
  // The person's own request resumes the work. What goes on from then is not theirs.
  await wired.service.agentWork({ stopped: true }, ownerContext);
  await wired.service.agentWork({ stopped: false }, ownerContext);
  const files = calendarFiles(
    'await ctx.fetch("https://api.fixture.invalid/discover-paused/"+user.accounts.service.map(a=>a.id).join("+"),{method:"POST"});',
  );
  await wired.service.install(
    { kind: "files", files, publication: await home.publication(name, id) },
    ownerContext,
  );
  // Linking has the Home look for incoming webhooks, with every account or not at all.
  await link("Third");
  await vi.waitFor(
    async () => {
      const { rows } = await sql<{ status: string }>`
        select status from plugin_engine.plugin_engine_webhook_sources where app = ${id}`.execute(
        database,
      );
      expect(rows.map(({ status }) => status)).not.toContain("pending");
    },
    { timeout: 15_000 },
  );
  expect(wired.discoveryWrites).not.toEqual([]);
  expect(wired.discoveryWrites.filter(({ path }) => path.includes(work))).toEqual([]);
}, 60_000);
test("a program runs on the app's own account while several linked accounts ask first", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId, shared } = await linkedCalendars("Several");
  onTestFinished(async () => {
    await wired.service.remove({ plugin: id }, ownerContext);
  });
  for (const account of [work, personalId]) await ruleFor(id, "ask", { kind: "all" }, account);
  const caller = await run("full-access");
  const result = await call(
    caller,
    "plugin_execute",
    { code: `return await tools.${slug}.shared({});` },
    true,
  );
  expect(JSON.stringify(result)).toContain(shared);
  expect(JSON.stringify(result)).not.toContain(work);
  const { requests } = await store.requests.waitingOnUserPage({
    userId: personal.userId,
    limit: 50,
  });
  expect(
    requests.filter((row) => JSON.stringify(row.request.command ?? null).includes(id)),
  ).toEqual([]);
});
test("an account can allow what its plugin asks about or limits to reads", async ({
  onTestFinished,
}) => {
  const { id, slug, work, personalId, shared, link } = await linkedCalendars("Mailboxes");
  onTestFinished(async () => {
    await wired.service.remove({ plugin: id }, ownerContext);
  });
  const all = { kind: "all" } as const;
  const only = (accountId: string) =>
    connect("full-access", "read-write", id, false, [{ accountId, access: "read-write" }]);
  const workOnly = await only(work);
  const personalOnly = await only(personalId);
  const both = await connect("full-access", "everything");
  const path = (tool: string) => `tools.${slug}.${tool}`;
  const invoke = (caller: AgentCaller, tool: string) =>
    call(caller, "plugin_call", { calls: { path: path(tool), input: {} } }, true);
  await ruleFor(id, "ask", all);
  const list = { calls: { path: path("list"), input: {} } };
  const ask = async (caller: AgentCaller, accountId: string) => {
    const pending = record.parse(
      (
        await wired.mcp.callToolResult("token", "plugin_call", list, {
          caller,
          operationKey: randomUUID(),
          hold: false,
        })
      ).structuredContent,
    );
    expect(pending).toMatchObject({
      status: "pending",
      requestId: expect.any(String),
      operationId: expect.any(String),
    });
    const requestId = RequestIdSchema.parse(pending.requestId);
    expect((await store.requests.get(requestId))?.command).toMatchObject({
      type: "access.set",
      command: {
        change: {
          kind: "plugin",
          pluginId: id,
          source: { kind: "account", accountId },
          rule: "allow",
        },
      },
    });
    return { requestId, operationId: pending.operationId };
  };
  // Work was linked first, so its catalog is already published. A connection
  // never gets to evaluate a new dynamic listing on the person's behalf.
  const pending = await ask(workOnly, work);
  await ruleFor(id, "allow", { kind: "selected", names: ["list"] }, work);
  expect((await store.requests.get(pending.requestId))?.status).toBe("fulfilled");
  const resumed = await call(
    workOnly,
    "plugin_call",
    { ...list, operationId: pending.operationId },
    true,
  );
  expect(resumed, JSON.stringify(resumed)).toMatchObject({
    operationId: pending.operationId,
    status: "completed",
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const second = await ask(personalOnly, personalId);
  await ruleFor(id, "refuse", all, personalId);
  expect((await store.requests.get(second.requestId))?.status).toBe("cancelled");
  await ruleFor(id, "ask", all, personalId);
  const mixed = await call(
    both,
    "plugin_execute",
    {
      namespace: `tools.${slug}`,
      code: `await ${path("list")}({});return await ${path("write")}({});`,
    },
    true,
  );
  expect(JSON.stringify(mixed)).toMatch(/asked first/);
  const task = await run("full-access");
  for (const result of [
    await call(task, "plugin_search", { namespace: slug }),
    await call(task, "plugin_describe", { paths: [path("list"), path("write")] }, true),
  ]) {
    const items = result.items as { path: string; blocked?: { message: string } }[];
    expect(items.find((item) => item.path === path("list"))).toBeDefined();
    expect(items.find((item) => item.path === path("list"))?.blocked).toBeUndefined();
    expect(items.find((item) => item.path === path("write"))?.blocked?.message).toMatch(
      /asked first/,
    );
  }
  await ruleFor(id, "allow", { kind: "readOnly" });
  await ruleFor(id, "allow", all, work);
  expect(await invoke(both, "write")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const api = pluginOwnerApi();
  const choose = (rule: "refuse" | "allow") =>
    choosePlugin(database, api, personal.userId, id, rule);
  await choose("refuse");
  expect(JSON.stringify(await invoke(workOnly, "write"))).not.toContain(work);
  await choose("allow");
  expect(await invoke(both, "write")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const third = await link("Third");
  await choose("refuse");
  await ruleFor(id, "allow", all, personalId);
  const view = (await pluginAccessView(database, personal.userId, null)).find(
    (row) => row.pluginId === id,
  )!;
  for (const accountId of [work, personalId, third]) {
    const decision = accountId === personalId ? "allow" : "refuse";
    expect(
      view.sources.find(
        (row) => row.source.kind === "account" && row.source.accountId === accountId,
      ),
    ).toMatchObject({ own: decision, decision });
  }
  // The dynamic catalog for Personal alone has never been published. Connected
  // discovery cannot evaluate a plugin to build a new catalog on the caller's behalf.
  for (const caller of [task, both]) {
    expect(await invoke(caller, "write")).toMatchObject({
      result: { execution: { value: { ok: true, value: [personalId] } } },
    });
  }
  // No user link is eligible for this call. Its app-bound account follows the plugin.
  for (const rule of ["ask", "allow", "refuse"] as const) {
    await ruleFor(id, rule, all);
    const answer = await invoke(workOnly, "shared");
    if (rule === "allow")
      expect(answer).toMatchObject({
        result: { execution: { value: { ok: true, value: { app: shared, user: [] } } } },
      });
    else {
      expect(JSON.stringify(answer)).not.toContain(shared);
      if (rule === "ask") {
        // Lending just Work cannot authorize a proposal to allow the whole plugin.
        expect(answer).toMatchObject({ error: { code: "not_found" } });
        expect(answer.error).not.toHaveProperty("access");
        expect(JSON.stringify(answer)).not.toContain(personalId);
      }
    }
  }
}, 60000);
test("account selections reach discovery, direct calls and programs before plugin setup", async () => {
  const { installed, id, slug, link, shared, work, personalId } =
    await linkedCalendars("Calendars");
  const selection = [
    { accountId: work, access: "read" as const },
    { accountId: personalId, access: "read-write" as const },
  ];
  const caller = await connect("full-access", "read-write", id, false, selection);
  const other = await link("Other");
  const both = await connect("full-access", "everything");
  await ruleFor(id, "allow", { kind: "readOnly" }, work);
  await ruleFor(id, "ask", { kind: "all" }, other);
  const dispatches: import("../apps/host/src/plugins/engine-protocol.js").PluginAuthorization[] =
    [];
  wired.authorizationWait = async (input) => {
    if (input.operation === "call" && input.plugin === id && input.tool) dispatches.push(input);
  };
  const result = await call(both, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  wired.authorizationWait = undefined;
  expect(dispatches).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        tool: "list",
        version: installed.plugin.activeVersion,
        write: false,
        userAccounts: [work, personalId],
      }),
      expect.objectContaining({
        tool: "write",
        version: installed.plugin.activeVersion,
        write: true,
        userAccounts: [personalId],
      }),
    ]),
  );
  expect(result).toMatchObject({
    result: { execution: { value: [[work, personalId], [personalId]] } },
  });
  await ruleFor(id, "allow", { kind: "selected", names: ["write"] }, personalId);
  const byName = await call(both, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  expect(byName).toMatchObject({ result: { execution: { value: [[work], [personalId]] } } });
  const named = await connect(
    "full-access",
    "read-write",
    id,
    false,
    [
      { accountId: work, access: "read", tools: ["list", "write"] },
      { accountId: personalId, access: "read-write", tools: ["list"] },
    ],
    ["write", "list"],
  );
  const separate = await call(named, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return [await tools.${slug}.list({}),await tools.${slug}.write({})];`,
  });
  expect(separate).toMatchObject({ result: { execution: { value: [[work], []] } } });
  const view = (await pluginAccessView(database, personal.userId, null)).find(
    (row) => row.pluginId === id,
  );
  expect(view?.sources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "Work",
        own: "allow",
        tools: { kind: "readOnly" },
        agents: expect.arrayContaining([
          expect.objectContaining({ connectionId: caller.connectionId }),
        ]),
      }),
      expect.objectContaining({ name: "Other", own: "ask", decision: "ask" }),
    ]),
  );
  const cut = (await pluginAccessView(database, personal.userId, named.grant)).find(
    (row) => row.pluginId === id,
  );
  expect(cut?.sources.map((row) => row.name).sort()).toEqual(["Personal", "Work"]);
  expect(cut?.tools?.map((row) => row.name)).toEqual(["list", "write"]);
  expect(view?.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "list", readOnly: true }),
      expect.objectContaining({ name: "write", readOnly: false }),
    ]),
  );
  await ruleFor(id, "allow", { kind: "all" }, personalId);
  await ruleFor(id, "allow", { kind: "all" }, work);
  await ruleFor(id, "allow", { kind: "all" }, other);
  // The account name is shared across the whole Home, even across unrelated plugins.
  // A selected connection may use the account without editing that shared identity.
  const editLabel = (accountId: string) =>
    call(
      caller,
      "opensteer_command",
      {
        command: { type: "plugins.account.update", accountId, label: "Changed by a connection" },
      },
      true,
    );
  const missingAccount = await editLabel("acc_missing");
  expect(missingAccount).toMatchObject({
    error: {
      code: "access_denied",
      message: "This connection has selected access. That command needs whole-Home access.",
    },
  });
  expect(await editLabel(personalId)).toEqual(missingAccount);
  expect(await editLabel(work)).toEqual(missingAccount);
  const listing = await call(caller, "discover", { id: `tools.${slug}` });
  const writableLink = { accountId: personalId, requirement: "service", access: "read-write" };
  expect(record.parse(listing.item).accounts, JSON.stringify(listing.item)).toEqual([writableLink]);
  const selectedRun = await connectedRun(
    await connect("full-access", "read-write", id, true, selection),
  );
  const writable = await call(selectedRun, "opensteer_plugin_list", { pluginId: id });
  expect(writable.plugins).toMatchObject([
    {
      id,
      links: expect.arrayContaining([
        { requirement: "service", scope: "user", account: personalId, access: "read-write" },
        { requirement: "service", scope: "user", access: "read" },
      ]),
    },
  ]);
  for (const hidden of [shared, other, work, "identity", "label", "description", "accountAccess"]) {
    expect(JSON.stringify(listing.item)).not.toContain(hidden);
    expect(JSON.stringify(writable.plugins)).not.toContain(hidden);
  }
  expect(JSON.stringify(listing)).not.toContain(other);
  expect(JSON.stringify(listing)).toContain("list");
  const invoke = (who: AgentCaller, tool: string) =>
    call(who, "plugin_call", { calls: { path: `tools.${slug}.${tool}`, input: {} } });
  expect(await invoke(caller, "list")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: [work, personalId] } } },
  });
  expect(await invoke(caller, "write")).toMatchObject({
    status: "completed",
    result: { execution: { value: { ok: true, value: [personalId] } } },
  });
  const program = await call(caller, "plugin_execute", {
    namespace: `tools.${slug}`,
    code: `return await tools.${slug}.write({});`,
  });
  expect(JSON.stringify(program)).toContain(personalId);
  expect(JSON.stringify(program)).not.toContain(work);
  await savePluginRule(database, personal.userId, id, "refuse", other);
  await savePluginRule(database, personal.userId, id, "refuse", personalId);
  await savePluginRule(database, personal.userId, id, "allow", work);
  expect(await invoke(caller, "list")).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const wholeHome = await connect("full-access", "everything");
  const detail = await call(wholeHome, "discover", { id: `tools.${slug}` });
  expect(detail.item).toMatchObject({
    pluginId: id,
    accounts: [{ accountId: work, access: "read-write" }],
  });
  expect(JSON.stringify(detail)).not.toContain(personalId);
  expect(JSON.stringify(detail)).not.toContain(other);
  const scoped = await connectedRun(
    await connect("full-access", "read-write", id, true, selection),
  );
  const selectedListing = await call(scoped, "opensteer_plugin_list", { pluginId: id });
  expect(selectedListing.plugins).toMatchObject([
    {
      id,
      links: expect.arrayContaining([{ requirement: "service", scope: "user", access: "read" }]),
    },
  ]);
  for (const hidden of [
    work,
    shared,
    personalId,
    other,
    "accountAccess",
    "identity",
    "label",
    "description",
  ])
    expect(JSON.stringify(selectedListing.plugins)).not.toContain(hidden);
  const narrowed = await call(caller, "discover", { id: `tools.${slug}` });
  expect(narrowed.item).toMatchObject({ pluginId: id, requirements: expect.any(Object) });
  expect(narrowed.item).not.toHaveProperty("accountAccess");
  expect(narrowed.item).not.toHaveProperty("accounts");
  expect(narrowed.items).toContainEqual(expect.objectContaining({ id: `tools.${slug}.shared` }));
  // Home and connection have no writable user account in common. A mutation can
  // still use the app's own account, and receives no user accounts.
  const appOnly = {
    result: { execution: { value: { ok: true, value: { app: shared, user: [] } } } },
  };
  expect(await invoke(caller, "shared")).toMatchObject(appOnly);
  expect(JSON.stringify(narrowed)).not.toContain(personalId);
  const native = await run("full-access");
  expect(
    await call(native, "opensteer_command", {
      command: {
        type: "plugins.account.update",
        accountId: work,
        label: "Work calendar",
        description: "Team events",
      },
    }),
  ).toMatchObject({ status: "done" });
  expect(await call(native, "opensteer_plugin_list", { pluginId: id })).toMatchObject({
    plugins: [
      {
        links: expect.arrayContaining([
          expect.objectContaining({
            account: work,
            label: "Work calendar",
            description: "Team events",
          }),
        ]),
      },
    ],
  });
  const read = await invoke(native, "list");
  expect(read).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
  const resume = { executionId: read.executionId };
  expect(await call(native, "plugin_resume", resume)).toEqual(read);
  expect(
    (await savePluginRule(database, personal.userId, id, "refuse", work)).plugin,
  ).toMatchObject({ narrowed: true });
  expect(await call(native, "opensteer_plugin_list", { pluginId: id })).toMatchObject({
    plugins: [{ status: "active", access: "all", links: [{ scope: "app", account: shared }] }],
  });
  expect(await invoke(native, "shared")).toMatchObject(appOnly);
  const receipt = await call(native, "plugin_resume", resume);
  expect(receipt).toMatchObject({ ...resume, status: "completed" });
  expect(receipt).not.toHaveProperty("result");
  expect(await invoke(native, "list")).toMatchObject({
    result: { execution: { value: { ok: true, value: [] } } },
  });
  expect((await savePluginRule(database, personal.userId, id, "allow", work)).plugin).toMatchObject(
    { narrowed: false },
  );
  // The actual Request is open. The grant remains intact until the person acts.
  await expect(
    call(native, "opensteer_command", {
      command: {
        type: "access.set",
        change: {
          kind: "plugin",
          pluginId: id,
          source: { kind: "account", accountId: personalId },
          rule: "allow",
        },
      },
    }),
  ).resolves.toMatchObject({ status: "pending", waitingFor: "approval" });
  expect(await records.settings(personal.userId)).toContainEqual(
    expect.objectContaining({
      pluginId: id,
      access: "all",
      accountAccess: [{ accountId: work, access: "read-write" }],
    }),
  );
  await savePluginRule(database, personal.userId, id, "refuse");
  await savePluginRule(database, personal.userId, id, "allow");
  expect(await records.settings(personal.userId)).toContainEqual(
    expect.objectContaining({
      pluginId: id,
      accountAccess: [{ accountId: work, access: "read-write" }],
    }),
  );
  await wired.service.remove({ plugin: id }, ownerContext);
}, 60_000);
test("an empty many account slot is usable and changed consent needs owner review", async () => {
  const caller = await run();
  const source = (sites: string[]) =>
    pluginFixtureFiles(1, sites).map((file) =>
      file.path === "index.ts"
        ? {
            ...file,
            content: file.content.replace(
              "accounts: { service }",
              "accounts: { service: service.many() }",
            ),
          }
        : file,
    );
  const installed = await wired.service.install(
    {
      kind: "files",
      name: "Account readiness fixture",
      files: source(["api.fixture.invalid"]),
      publication: await home.publication("Account readiness fixture"),
    },
    ownerContext,
  );
  if (installed.status !== "installed")
    throw new Error("Account readiness fixture did not install");
  const { id, slug } = installed.plugin;
  const toolList = async () =>
    z
      .object({ plugins: z.array(z.record(z.string(), z.unknown())) })
      .parse(await call(caller, "opensteer_plugin_list", {}))
      .plugins.find((item) => item.id === id);
  const empty = await toolList();
  expect(empty).toMatchObject({ status: "active", links: [] });
  expect(empty).not.toHaveProperty("blocked");
  const target = { plugin: id, requirement: "service", scope: "user" as const };
  const account = await wired.service.createApiKeyAccount(
    {
      provider: installed.plugin.requirements.accounts.service!.provider,
      method: "key",
      fields: { token: "fixture-readiness-key" },
    },
    ownerContext,
  );
  await wired.service.linkAccount(
    {
      ...target,
      account: account.id,
      consent: await wired.service.reviewAccountLink(target, ownerContext),
    },
    ownerContext,
  );
  const updated = await wired.service.install(
    {
      kind: "files",
      files: source(["api.fixture.invalid", "other.fixture.invalid"]),
      publication: await home.publication("Account readiness fixture", id),
    },
    ownerContext,
  );
  if (updated.status !== "installed")
    throw new Error("Changed account declaration did not install");
  const guidance = {
    code: "sign_in_required",
    message: expect.stringContaining("account link reviewed"),
    next: expect.stringContaining(
      `access_request {"ask":{"kind":"plugin-account","pluginId":"${id}","requirement":"service","scope":"user"}`,
    ),
  };
  expect(await toolList()).toMatchObject({ status: "unavailable", blocked: guidance });
  const stoppedService = createPluginService(join(directory, "stopped-readiness"));
  const stoppedMcp = createPluginMcp(stoppedService);
  try {
    const stopped = stoppedService.state();
    expect(stopped.status).toBe("stopped");
    const listed = await stoppedMcp.callTool(
      "token",
      "opensteer_plugin_list",
      { pluginId: id },
      { caller, operationKey: randomUUID() },
    );
    const [sandbox] = z.object({ plugins: z.array(z.looseObject({})) }).parse(listed).plugins;
    expect.soft(sandbox).toMatchObject({ id, details: "load on use" });
    for (const field of ["status", "requirements", "links", "blocked"]) {
      expect.soft(sandbox).not.toHaveProperty(field);
    }
    expect(stoppedService.state()).toEqual(stopped);
  } finally {
    await stoppedMcp.close();
    await stoppedService.close();
  }
  expect(await call(caller, "plugin_search", { namespace: slug })).toMatchObject({
    unavailableApps: expect.arrayContaining([
      expect.objectContaining({ app: id, blocked: guidance }),
    ]),
  });
});
test("account Request uses current disclosure and both tools share the person-reviewed link", async () => {
  const caller = await run();
  // A new version can change the disclosure. The person reviews the current
  // version in Connect, while the Request only identifies the target.
  const older = await wired.service.install(
    {
      kind: "files",
      name: "Account fixture",
      files: pluginFixtureFiles(1, ["api.fixture.invalid"]),
      publication: await home.publication("Account fixture"),
    },
    ownerContext,
  );
  if (older.status !== "installed") throw new Error("Account fixture did not install");
  const installed = await wired.service.install(
    {
      kind: "files",
      files: pluginFixtureFiles(2, ["api.fixture.invalid"]),
      publication: await home.publication("Account fixture", older.plugin.id),
    },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error("Account fixture did not update");
  const target = { plugin: installed.plugin.id, requirement: "service", scope: "user" as const };
  await recordPluginAuthor(
    database,
    personal.userId,
    installed.plugin.id,
    older.version.id,
    "catalog",
  );
  await recordPluginAuthor(
    database,
    personal.userId,
    installed.plugin.id,
    installed.version.id,
    "agent",
  );
  const unavailable = await call(caller, "plugin_search", { namespace: installed.plugin.slug });
  expect(unavailable.unavailableApps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        app: target.plugin,
        blocked: {
          code: "sign_in_required",
          message: expect.any(String),
          next: expect.stringContaining(`"pluginId":"${target.plugin}"`),
        },
      }),
    ]),
  );
  const result = await call(caller, "access_request", {
    ask: {
      kind: "plugin-account",
      pluginId: target.plugin,
      requirement: target.requirement,
      scope: target.scope,
    },
    reason: "Read this account",
  });
  const request = (await store.requests.get(z.custom<RequestId>().parse(result.requestId)))!;
  expect(result).toMatchObject({ kind: "plugin.account", status: "pending" });
  const goal = {
    type: "plugins.account.link",
    pluginId: target.plugin,
    requirement: target.requirement,
    scope: target.scope,
  };
  expect(request).toMatchObject({
    kind: "person.question",
    mode: "durable",
    command: { command: goal, secretPaths: ["accountId", "consent"] },
  });
  expect(request.command?.command).toEqual(goal);
  expect(JSON.stringify(request)).not.toContain("api.fixture.invalid");
  const same = await call(caller, "opensteer_command", { command: goal });
  expect(same).toMatchObject({
    status: "pending",
    requestId: request.id,
    waitingFor: "person-action",
  });
  const reader = await connect("full-access", "read", target.plugin);
  const writer = await connect("full-access", "read-write", target.plugin);
  const discoveryId = localToolPath(installed.plugin.slug);
  const readable = await call(reader, "discover", { id: discoveryId });
  expect(readable.item).toMatchObject({ pluginId: target.plugin, access: "read-only" });
  expect(JSON.stringify(readable.item)).not.toContain("opensteer_command");
  await expect(call(reader, "opensteer_command", { command: goal })).rejects.toThrow();
  const writable = await call(writer, "discover", { id: discoveryId });
  expect(writable.item).toMatchObject({
    pluginId: target.plugin,
    access: "read-write",
    requirements: { service: { scope: "user" } },
    blocked: { next: expect.stringContaining("plugins.account.link") },
  });
  const grantBefore = structuredClone(writer.grant);
  const connectedKey = randomUUID();
  const external = await call(writer, "opensteer_command", { command: goal }, false, connectedKey);
  expect(external).toMatchObject({
    status: "pending",
    onPending: "return",
    waitingFor: "person-action",
  });
  expect(external.requestId).not.toBe(request.id);
  const requirement = installed.plugin.requirements.accounts.service!;
  const account = await wired.service.createApiKeyAccount(
    { provider: requirement.provider, method: "key", fields: { token: "fixture-key" } },
    ownerContext,
  );
  const consent = await wired.service.reviewAccountLink(target, ownerContext);
  await wired.service.linkAccount({ ...target, account: account.id, consent }, ownerContext);
  await handlers.accountLinked({ owner: personal.userId, ...target, consent });
  await vi.waitFor(
    async () => expect((await store.requests.get(request.id))?.status).toBe("fulfilled"),
    { timeout: 10000 },
  );
  const fulfilled = (await store.requests.get(request.id))!;
  expect(await continuationMessage(fulfilled, {} as never)).toContain("plugin_search");
  const receipt = await call(writer, "opensteer_command", { command: goal }, false, connectedKey);
  expect(receipt).toEqual({ status: "done-by-person", requestId: external.requestId });
  expect(
    (await new AgentConnectionStore(database).list(personal.userId)).find(
      (row) => row.id === writer.connectionId,
    )?.grant,
  ).toEqual(grantBefore);
  expect(JSON.stringify(receipt)).not.toContain(account.id);

  const manual = await call(caller, "opensteer_command", { command: goal, onPending: "return" });
  expect(manual).toMatchObject({ status: "pending", onPending: "return" });
  const follow = await call(
    caller,
    "access_request",
    {
      ask: {
        kind: "plugin-account",
        pluginId: target.plugin,
        requirement: target.requirement,
        scope: target.scope,
      },
      reason: "Use the account selected by the person",
    },
    true,
  );
  expect(follow).toMatchObject({
    status: "pending",
    requestId: manual.requestId,
    kind: "plugin.account",
    next: expect.stringContaining("opensteer_request_read"),
  });
});
test("a draft's build errors are data; an agent rolls back by version number and exports it", async () => {
  const caller = await run("full-access");
  const folder = "draft";
  await mkdir(join(directory, folder));
  for (const file of pluginFixtureFiles(1).filter((f) => !f.path.includes("/")))
    await writeFile(
      join(directory, folder, file.path),
      file.path === "index.ts" ? "invalid TypeScript [" : file.content,
    );
  // A draft in Agent home as a publication reads it; versions reach the engine as files.
  const install = async (input: { name?: string; key?: string }, publication: SandboxPublication) =>
    wired.service.install(
      {
        ...(await withFolderPluginPackage({
          directory: folder,
          files: homeFiles,
          install: pluginSourceFiles,
        })),
        ...input,
        publication,
      },
      ownerContext,
    );
  expect(await install({}, await home.publication("Draft"))).toMatchObject({
    status: "build-error",
    error: expect.any(Object),
  });
  const binary = Buffer.from([0, 255, 128, 10, 0, 127, 42]);
  await mkdir(join(directory, folder, "ui", "public"), { recursive: true });
  await writeFile(join(directory, folder, "ui", "public", "page-asset.bin"), binary);
  const source = pluginFixtureFiles(1).find((f) => f.path === "index.ts")!;
  await writeFile(join(directory, folder, "index.ts"), source.content);
  const installKey = randomUUID();
  // A replay is the same install again: the same key and the same reserved version.
  const draft = await home.publication("Draft");
  const first = await install({ name: "Draft", key: installKey }, draft);
  expect(await install({ name: "Draft", key: installKey }, draft)).toEqual(first);
  await expect(install({ name: "Opensteer" }, await home.publication("Opensteer"))).rejects.toThrow(
    "The plugin name opensteer is reserved",
  );
  if (first.status !== "installed") throw new Error("The fixed draft did not install");
  const deployed = record.parse(first.plugin);
  const version = record.parse(first.version);
  await writeFile(
    join(directory, folder, "index.ts"),
    source.content.replace("amount + 1", "amount + 2"),
  );
  const second = await install({}, await home.publication("Draft", z.string().parse(deployed.id)));
  if (second.status !== "installed") throw new Error("The second draft did not install");
  expect(record.parse(second.version).id).not.toBe(version.id);
  // The agent names versions by number, newest first.
  expect(await call(caller, "opensteer_plugin_list", { pluginId: deployed.id })).toMatchObject({
    plugins: [
      {
        id: deployed.id,
        version: 2,
        versions: [
          { version: 2, active: true },
          { version: 1, active: false },
        ],
      },
    ],
  });
  await call(caller, "opensteer_plugin_activate", { pluginId: deployed.id, version: 1 });
  expect(
    (await wired.service.detail({ plugin: z.string().parse(deployed.id) }, ownerContext)).plugin
      .activeVersion,
  ).toBe(version.id);
  await call(caller, "opensteer_plugin_export", { pluginId: deployed.id, directory: "exported" });
  expect(await readFile(join(directory, "exported", "index.ts"), "utf8")).toBe(source.content);
  expect(await readFile(join(directory, "exported", "ui", "public", "page-asset.bin"))).toEqual(
    binary,
  );
  await expect(
    call(caller, "opensteer_plugin_export", { pluginId: deployed.id, directory: "exported" }),
  ).rejects.toThrow();
  expect(await readFile(join(directory, "exported", "ui", "public", "page-asset.bin"))).toEqual(
    binary,
  );
  await symlink(directory, join(directory, "export-link"));
  await expect(
    call(caller, "opensteer_plugin_export", {
      pluginId: deployed.id,
      directory: "export-link/escaped",
    }),
  ).rejects.toThrow();
});
test("discovers a catalog entry, reads live skills and installs without asking the person", async () => {
  const caller = await run("full-access");
  const catalog = await call(caller, "opensteer_plugin_catalog", { search: "fixture", limit: 1 });
  expect(catalog).toMatchObject({
    items: [{ id: "fixture", name: "Catalog fixture", accounts: [] }],
    cursor: null,
  });
  const id = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(catalog).items[0]!.id;
  expect(
    JSON.stringify(await call(caller, "plugin_skills", { app: "fixture", name: "demo" })),
  ).toContain("Fixture skill");
  expect(
    await call(caller, "plugin_resources", { pluginId: plugin, resource: "workflows" }),
  ).toMatchObject({ items: [], definitions: [{ name: "quick" }] });
  expect(
    await call(caller, "opensteer_plugin_install", { source: { kind: "catalog", catalogId: id } }),
  ).toMatchObject({ status: "done", result: { type: "plugins.install" } });
  expect(
    await database
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", caller.claims.runId)
      .execute(),
  ).toEqual([]);
});
test("engine interaction expiry ends both the execution and its Request with that reason", async () => {
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 1 } },
  });
  const expired = Promise.withResolvers<void>();
  const listener = (reaction: Extract<PersonalCommitReaction, { type: "requestChanged" }>) => {
    if (reaction.status === "cancelled" && reaction.requestId === pending.requestId)
      expired.resolve();
  };
  events.on("requestChanged", listener);
  try {
    await deadline(expired.promise, "Engine interaction did not expire", interactionTtlMs + 15000);
  } finally {
    events.off("requestChanged", listener);
  }
  expect(await store.requests.get(z.custom<RequestId>().parse(pending.requestId))).toMatchObject({
    status: "cancelled",
    cancellationReason: "plugin-expired",
  });
  expect(await call(caller, "plugin_resume", { executionId: pending.executionId })).toMatchObject({
    status: "expired",
    next: expect.stringContaining("never rerun"),
  });
});
test("native plugin completion is reserved before IPC and replays only data still authorized", async () => {
  const caller = await run("full-access");
  const send = wired.service.call;
  const submission = vi
    .spyOn(wired.service, "call")
    .mockImplementationOnce(async (input, ...args) => {
      expect(input.executionId).toEqual(expect.any(String));
      expect(await records.execution(input.executionId!)).toMatchObject({
        runId: caller.claims.runId,
        connectionId: null,
        state: "running",
      });
      return send(input, ...args);
    });
  let first: Record<string, unknown>;
  try {
    first = await call(caller, "plugin_call", writeCall);
    expect(first).toMatchObject({
      status: "completed",
      result: { execution: { value: { ok: true, value: 8 } } },
    });
    expect(submission).toHaveBeenCalledOnce();
  } finally {
    submission.mockRestore();
  }
  const input = { executionId: first.executionId };
  const effectCount = effects;
  expect(await call(caller, "plugin_resume", input)).toEqual(first);
  await expect(call(await run("full-access"), "plugin_resume", input)).rejects.toThrow(
    "unavailable",
  );
  await savePluginRule(database, personal.userId, plugin, "refuse");
  const receipt = await call(caller, "plugin_resume", input);
  expect(receipt).toMatchObject({ ...input, status: "completed" });
  expect(receipt).not.toHaveProperty("result");
  expect(effects).toBe(effectCount);
});
test("engine loss preserves unsent writes and consumes each answer only once", async () => {
  const before = effects;
  const caller = await run();
  const pending = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 5 } },
  });
  const answered = await call(caller, "plugin_call", {
    calls: { path: "tools.fixture.reviewed", input: { amount: 6 } },
  });
  await answer(z.custom<RequestId>().parse(answered.requestId));
  const lost = Promise.withResolvers<void>();
  events.once("restarting", () => {
    void wired.executions.recover().then(() => lost.resolve(), lost.reject);
  });
  const health = await wired.service.health({}, ownerContext);
  crashEngine(health.pid);
  await deadline(lost.promise, "Engine loss did not recover executions");
  // Start Home's plugin services with no live caller, driver or engine state.
  await wired.mcp.close();
  await wired.service.close();
  await wired.executions.close();
  wired.authority = createPluginAuthority();
  wired.service = createPluginService();
  wired.executions = createPluginExecutions(wired.service);
  wired.mcp = createPluginMcp();
  await wired.executions.recover();
  const requestId = RequestIdSchema.parse(pending.requestId);
  expect(await store.requests.get(requestId)).toMatchObject({ status: "pending" });
  await answer(requestId);
  expect(effects).toBe(before);
  for (const [result, value] of [
    [pending, 6],
    [answered, 7],
  ] as const) {
    for (let i = 0; i < 2; i++) {
      expect(
        await call(caller, "plugin_resume", { executionId: result.executionId }),
      ).toMatchObject({
        status: "completed",
        result: { execution: { value: { ok: true, value } } },
      });
    }
  }
  expect(effects).toBe(before + 2);
}, 30000);
test("a full-access Run starts workflows in its connection's lineage", async () => {
  const name = "Connected workflow fixture";
  const files = pluginFixtureFiles(1).map((file) =>
    file.path === "index.ts"
      ? {
          ...file,
          content: `
import { defineApp, mutation, object, router, userInterval, workflow } from "apps";
const periodic = mutation({ input: object({}) }, async () => "ran");
export default defineApp({}, {
  tools: router({ periodic }),
  schedules: { periodic: userInterval({ minutes: 1 }, periodic, {}) },
  workflows: { quick: workflow({ input: object({}) }, async () => "done") },
});
`,
        }
      : file,
  );
  const installed = await wired.service.install(
    {
      kind: "files",
      name,
      files,
      publication: await home.publication(name),
    },
    ownerContext,
  );
  if (installed.status !== "installed")
    throw new Error("Connected workflow fixture did not install");
  const pluginId = installed.plugin.id;
  const connection = await connect("full-access", "everything");
  const started = await run("full-access");
  await database
    .updateTable("runs")
    .set({ connectionId: connection.connectionId })
    .where("id", "=", started.claims.runId)
    .execute();
  const live = await store.admitExecution({
    ownerUserId: started.userId,
    subject: { kind: "binding", bindingId: started.key },
  });
  expect(live).toMatchObject({
    mode: "full-access",
    agentConnection: { agentConnectionId: connection.connectionId, grant: { scope: "everything" } },
  });
  const caller = { ...started, agentConnection: live.agentConnection! };
  const send = vi.spyOn(wired.service, "resourcesUpdate");
  let workflowId: string | undefined;
  try {
    const workflow = doorWorkflowRun.parse(
      await call(caller, "opensteer_plugin_resource_update", {
        pluginId,
        change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
      }),
    );
    workflowId = workflow.id;
    expect(
      await database
        .selectFrom("pluginWorkflowAuthority")
        .select("starterConnectionId")
        .where("runId", "=", workflowId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ starterConnectionId: connection.connectionId });
    const runSchedule = (scheduleId: string) =>
      call(caller, "opensteer_plugin_resource_update", {
        pluginId,
        change: { action: "schedule.run", schedule: "periodic", scheduleId },
      });
    await expect.soft(runSchedule(`sch_${randomUUID()}`)).rejects.toMatchObject({
      code: "conflict",
      message: "That schedule copy is unavailable. Check the plugin's schedules.",
    });
    const disabled = await wired.service.manage(
      {
        operation: "schedules.configure",
        input: { app: pluginId, name: "periodic", enabled: false, enabler: { kind: "person" } },
      },
      ownerContext,
    );
    const { id } = z.object({ id: z.string(), enabled: z.literal(false) }).parse(disabled);
    await expect.soft(runSchedule(id)).rejects.toMatchObject({
      code: "conflict",
      message: "The schedule is off, already running, or changed. Check its settings.",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", caller.claims.runId)
        .execute(),
    ).toEqual([]);
    expect
      .soft(
        await database
          .selectFrom("commandAttempts")
          .select("state")
          .where("connectionId", "=", connection.connectionId)
          .where("type", "=", "plugins.schedule.run")
          .execute(),
      )
      .toEqual([{ state: "failed" }, { state: "failed" }]);
    expect(
      await wired.service.manage(
        { operation: "schedules.list", input: { app: pluginId } },
        ownerContext,
      ),
    ).toEqual([disabled]);
    expect(
      await wired.service.manage(
        { operation: "schedules.runs", input: { app: pluginId } },
        ownerContext,
      ),
    ).toEqual([]);
    await new AgentConnectionStore(database).revoke(caller.userId, connection.connectionId);
    const pendingStop = await store.driveConnectionCleanups();
    expect(pendingStop.failures).toEqual([]);
    expect(pendingStop.settled).not.toContain(connection.connectionId);
    const { nextRunnerOrdinal } = await database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", caller.claims.runId)
      .executeTakeFirstOrThrow();
    const { environmentId, runnerId, runnerBootId, bindingGeneration, runId } = caller.claims;
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      verifiedContainment: true,
      event: pendingEvent({
        type: "run.interrupted",
        environmentId,
        bindingGeneration,
        ordinal: nextRunnerOrdinal,
        runId,
        threadId: caller.thread.id,
        data: { status: "interrupted" },
      }),
    });
    const stopped = await store.driveConnectionCleanups();
    expect(stopped.failures).toEqual([]);
    expect(stopped.settled).toContain(connection.connectionId);
  } finally {
    send.mockRestore();
    if (workflowId)
      await wired.service.manage(
        { operation: "workflowRuns.stop", input: { app: pluginId, run: workflowId } },
        ownerContext,
      );
    await wired.service.remove({ plugin: pluginId }, ownerContext);
  }
});
test("resource updates respect plugin settings and schedule run operations replay durably", async () => {
  const caller = await run("full-access");
  const configuration = {
    pluginId: plugin,
    change: { action: "schedule.configure", schedule: "periodic", enabled: true },
  };
  const configurationKey = randomUUID();
  const configured = await call(
    caller,
    "opensteer_plugin_resource_update",
    configuration,
    false,
    configurationKey,
  );
  expect(configured).toMatchObject({
    status: "done",
    result: { type: "plugins.schedule.configure" },
  });
  expect(configured).not.toHaveProperty("approvalMode");
  const { sql } = await import("kysely");
  await sql`update plugin_engine.plugin_engine_schedules set next_at = (now() at time zone 'UTC') + interval '1 hour', revision = 'configured' where app = ${plugin}`.execute(
    database,
  );
  expect(
    await call(caller, "opensteer_plugin_resource_update", configuration, false, configurationKey),
  ).toEqual(configured);
  const schedules = await wired.service.manage(
    { operation: "schedules.list", input: { app: plugin } },
    ownerContext,
  );
  const schedule = z.array(z.object({ id: z.string() })).parse(schedules)[0]!;
  const input = {
    pluginId: plugin,
    change: { action: "schedule.run", schedule: "periodic", scheduleId: schedule.id },
  };
  const key = randomUUID();
  const first = await call(caller, "opensteer_plugin_resource_update", input, false, key);
  // Simulate the scheduler consuming this intent; replay must return the saved revision.
  await sql`update plugin_engine.plugin_engine_schedules set next_at = (now() at time zone 'UTC') + interval '1 hour', active_run = null, revision = 'consumed' where id = ${schedule.id}`.execute(
    database,
  );
  expect(await call(caller, "opensteer_plugin_resource_update", input, false, key)).toEqual(first);
  await expect(
    wired.service.manage(
      {
        operation: "schedules.configure",
        input: { app: plugin, name: "periodic", enabled: true },
      },
      ownerContext,
    ),
  ).rejects.toThrow("Schedule enabler is required.");
  await savePluginRule(database, personal.userId, plugin, "refuse");
  // An Off plugin refuses every agent command about it at the door, a narrowing included.
  const off = { code: "forbidden", message: "This plugin is Off for agents." };
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "schedule.configure", schedule: "periodic", enabled: false },
    }),
  ).rejects.toMatchObject(off);
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
    }),
  ).rejects.toMatchObject(off);
  await expect(call(caller, "opensteer_plugin_resource_update", input)).rejects.toMatchObject(off);
  await expect(
    call(caller, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: {
        action: "schedule.configure",
        schedule: "periodic",
        enabled: false,
        approvalMode: "browser",
      },
    }),
  ).rejects.toMatchObject({ issues: [expect.objectContaining({ keys: ["approvalMode"] })] });
});
test.each(["cloud", "resource"] as const)(
  "task narrowing during %s account resolution prevents dispatch or commit",
  async (path) => {
    const caller = await run("full-access");
    let targetPlugin = plugin;
    let toolPath = "tools.fixture.reviewed";
    if (path === "cloud") {
      const files = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
        file.path === "index.ts"
          ? {
              ...file,
              content: file.content.replace(
                "async (_ctx, { amount }) => amount + 1),\n  wait:",
                'async (ctx, { amount }) => { await ctx.fetch("https://api.fixture.invalid/effect"); return amount + 1; }),\n  wait:',
              ),
            }
          : file,
      );
      const installed = await wired.service.install(
        {
          kind: "files",
          name: "Cloud admission",
          files,
          publication: await home.publication("Cloud admission"),
        },
        ownerContext,
      );
      if (installed.status !== "installed")
        throw new Error("Cloud admission fixture did not install");
      targetPlugin = installed.plugin.id;
      toolPath = `tools[${JSON.stringify(installed.plugin.slug)}].reviewed`;
      const target = { plugin: targetPlugin, requirement: "service", scope: "user" as const };
      const account = await wired.service.createApiKeyAccount(
        {
          provider: installed.plugin.requirements.accounts.service!.provider,
          method: "key",
          fields: { token: "synthetic-admission-key" },
        },
        ownerContext,
      );
      await wired.service.linkAccount(
        {
          ...target,
          account: account.id,
          consent: await wired.service.reviewAccountLink(target, ownerContext),
        },
        ownerContext,
      );
    }
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let armed = false;
    const before = effects;
    const history = await wired.service.manage(
      { operation: "workflowRuns.list", input: { app: plugin } },
      ownerContext,
    );
    if (path === "resource") {
      // A workflow starts through the command door: admitted, recorded, then handed off. Its
      // window is the door's, so a Run Supervised when it starts the workflow waits for the
      // person, and no run is made.
      await expect(
        call(await run("approval-required"), "opensteer_plugin_resource_update", {
          pluginId: plugin,
          change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
        }),
      ).resolves.toMatchObject({ status: "pending", waitingFor: "approval" });
      expect(
        await wired.service.manage(
          { operation: "workflowRuns.list", input: { app: plugin } },
          ownerContext,
        ),
      ).toEqual(history);
      return;
    }
    wired.authorizationWait = async (input) => {
      if (input.operation === (path === "cloud" ? "resumeInvocation" : "resourcesUpdate"))
        armed = true;
      if (armed && input.operation === "resolve" && input.plugin === targetPlugin) {
        armed = false;
        entered.resolve();
        await deadline(released.promise, "Account resolution was never released");
      }
    };
    const sent =
      path === "cloud"
        ? call(caller, "plugin_call", {
            calls: { path: toolPath, input: { amount: 1 } },
          })
        : call(caller, "opensteer_plugin_resource_update", {
            pluginId: plugin,
            change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
          });
    const outcome = sent.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await deadline(
        Promise.race([
          entered.promise,
          outcome.then((value) => {
            throw new Error(`Call ended before account resolution: ${JSON.stringify(value)}`);
          }),
        ]),
        "Call did not reach post-check account resolution",
      );
      await store.updateThreadAccessMode({
        threadId: caller.thread.id,
        requestedBy: personal.userId,
        accessMode: "approval-required",
      });
      released.resolve();
      const result = await deadline(outcome, "Narrowed call did not end");
      if (path === "cloud") {
        expect(result).not.toMatchObject({
          value: { result: { execution: { value: { ok: true } } } },
        });
        expect(effects).toBe(before);
      } else {
        expect(result).toHaveProperty("error");
        expect(
          await wired.service.manage(
            { operation: "workflowRuns.list", input: { app: plugin } },
            ownerContext,
          ),
        ).toEqual(history);
      }
    } finally {
      wired.authorizationWait = undefined;
      released.resolve();
      await outcome;
    }
  },
);
test("workflow history projects metadata when a plugin turns off before the engine handles the read", async () => {
  const caller = await run("full-access");
  await call(caller, "opensteer_plugin_resource_update", {
    pluginId: plugin,
    change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
  });
  const read = () => call(caller, "plugin_resources", { pluginId: plugin, resource: "workflows" });
  await vi.waitFor(
    async () => {
      expect(await read(), "The completed workflow output was never available").toMatchObject({
        items: [{ status: "complete", output: { preview: '"done"', truncated: false } }],
      });
    },
    { timeout: 10_000 },
  );
  const original = wired.authority.authorize.bind(wired.authority);
  const authorize = vi
    .spyOn(wired.authority, "authorize")
    .mockImplementation(async (input, signal) => {
      if (input.operation === "resourcesRead" && input.plugin === plugin)
        await savePluginRule(database, personal.userId, plugin, "refuse");
      return original(input, signal);
    });
  try {
    // A background authorization can arrive before the resource read.
    await wired.authority.authorize({ ...ownerContext, operation: "background", plugin });
    const history = await read();
    expect(history.items).toEqual([expect.objectContaining({ status: "complete" })]);
    expect(history.items).toEqual([expect.not.objectContaining({ output: expect.anything() })]);
  } finally {
    authorize.mockRestore();
  }
});
test("new plugin tools enforce their caller and standing-access matrix", async () => {
  const connections = new AgentConnectionStore(database);
  const connection = await connections.create({
    userId: personal.userId,
    label: "Matrix",
    clientName: "Fixture",
    accessMode: "full-access",
    grant: everythingAgentGrant,
    resource: "http://127.0.0.1/mcp",
    expiresAt: new Date(Date.now() + 60000),
  });
  await connections.connect(connection.id, { accessHash: "matrix-token-hash" });
  const callers: AgentCaller[] = [
    await run("full-access"),
    await run("approval-required"),
    await program("trigger", "full-access"),
    await program("watch", "full-access"),
    fixtureConnectionCaller(connection),
  ];
  const started = doorWorkflowRun.parse(
    await call(callers[0]!, "opensteer_plugin_resource_update", {
      pluginId: plugin,
      change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
    }),
  );
  await vi.waitFor(
    async () =>
      expect(
        await wired.service.manage(
          { operation: "workflowRuns.get", input: { app: plugin, run: started.id } },
          ownerContext,
        ),
      ).toMatchObject({ status: "complete" }),
    { timeout: 10000 },
  );
  for (const access of ["all", "off"] as const) {
    await savePluginRule(database, personal.userId, plugin, access === "all" ? "allow" : "refuse");
    for (const caller of callers) {
      if (caller.kind === "connection") {
        expect(
          await call(caller, "opensteer_plugin_catalog", { search: "fixture" }),
        ).toHaveProperty("items");
        const history = await call(caller, "plugin_resources", {
          resource: "workflows",
          pluginId: plugin,
        });
        expect(history).toMatchObject({
          definitions: null,
          items: expect.arrayContaining([
            expect.objectContaining({ id: started.id, status: "complete" }),
          ]),
        });
        const { items: records } = z
          .object({ items: z.array(z.record(z.string(), z.unknown())) })
          .parse(history);
        expect(records.filter((record) => "output" in record || "failure" in record)).toEqual([]);
        await expectRemoved(caller, "opensteer_plugin_resource_update", {
          pluginId: plugin,
          change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
        });
        if (access === "off") {
          await expect(call(caller, "discover", { id: "tools.fixture" })).rejects.toMatchObject({
            code: "not_found",
          });
        } else {
          const doc = await discoverDocument(caller, "fixture", "demo");
          expect(doc).toBeDefined();
          expect(JSON.stringify(await call(caller, "discover", { id: doc!.id }))).toContain(
            "Fixture skill",
          );
        }
        continue;
      }
      const catalog = call(caller, "opensteer_plugin_catalog", { search: "fixture" });
      await expect(catalog).resolves.toHaveProperty("items");
      const skills = call(caller, "plugin_skills", { app: "fixture", name: "demo" });
      if (access === "off") await expect(skills).rejects.toThrow();
      else expect(JSON.stringify(await skills)).toContain("Fixture skill");
      const resources = call(caller, "plugin_resources", {
        pluginId: plugin,
        resource: "workflows",
      });
      // Outputs reach the person's own agent (and its automations, per Brief T5) when the plugin is on.
      const items = z
        .array(z.object({ id: z.string() }).passthrough())
        .parse(record.parse(await resources).items);
      const run = items.find(({ id }) => id === started.id);
      expect(run).toMatchObject({ status: "complete" });
      if (access !== "off") expect(run?.output).toEqual({ preview: '"done"', truncated: false });
      else expect(items.filter((item) => "output" in item || "failure" in item)).toEqual([]);
      const update = call(caller, "opensteer_plugin_resource_update", {
        pluginId: plugin,
        change: { action: "workflow.start", workflow: "quick", input: {}, key: randomUUID() },
      });
      // The command rule alone decides: the person's own work at Full access, a Run's or an
      // automation program's, starts it now; a Supervised Run is asked.
      if (
        (caller.kind === "run" || caller.kind === "program") &&
        caller.accessMode === "full-access" &&
        access === "all"
      )
        await expect(update).resolves.toMatchObject({
          status: "done",
          result: { type: "plugins.workflow.start", runId: expect.any(String) },
        });
      else if (
        caller.kind === "run" &&
        caller.accessMode === "approval-required" &&
        access === "all"
      )
        await expect(update).resolves.toMatchObject({
          status: "pending",
          waitingFor: "approval",
          requestId: expect.any(String),
        });
      else await expect(update).rejects.toThrow();
    }
  }
});
