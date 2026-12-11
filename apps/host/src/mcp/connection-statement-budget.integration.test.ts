import type { AgentGrant, RunId, ThreadId } from "@opensteer/core";
import { describeStore, testModelSelection } from "@opensteer/database/test-support/store";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import pg from "pg";
import { expect, vi } from "vitest";
import { ThreadWaitService } from "../threads/thread-wait.js";
import { connection, createTask, queuedRun, serveMcp } from "./connection-caller.test-support.js";

/**
 * Every statement this process sends while `action` runs. With `hold`, a statement matching
 * `hold.statement` is sent only once one matching `hold.until` has been sent: one concurrent
 * branch made late, as a slower machine may run it.
 */
async function statements(
  action: () => Promise<unknown>,
  hold?: { readonly statement: RegExp; readonly until: RegExp },
): Promise<string[]> {
  const sent: string[] = [];
  const reached = Promise.withResolvers<void>();
  const prototype: { query(...args: unknown[]): unknown } = pg.Client.prototype;
  const query = prototype.query;
  const text = (first: unknown) =>
    typeof first === "string"
      ? first
      : first && typeof first === "object" && "text" in first && typeof first.text === "string"
        ? first.text
        : "<unknown>";
  const spy = vi.spyOn(prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const sql = text(args[0]);
    const send = () => {
      sent.push(sql);
      if (hold?.until.test(sql)) reached.resolve();
      return Reflect.apply(query, this, args);
    };
    return hold?.statement.test(sql) ? reached.promise.then(send) : send();
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  return sent;
}

/** The rule's read of what a connection's grant covers of the person's device approvals. */
const lendingStatement =
  /from "integration_connections" inner join "integration_servers".*inner join "devices"/su;

describeStore("a connected agent's reads stay within their statement budgets", (it) => {
  it("discovers, waits on a child task and reads a task in a fixed number of statements", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("connection-statements");
    const url = await serveMcp(storeFixture);
    const everything = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
    });
    const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };
    const selected = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: tasksOnly,
    });
    const own = await createTask(selected, f, "statements-own");
    const ownRun = await startPersonalQueuedRunFixture(
      storeFixture.store,
      (await queuedRun(storeFixture, own)).id,
    );
    const requestIds: string[] = [];
    for (const callId of ["statements-first", "statements-second", "statements-third"]) {
      const { request } = await storeFixture.store.requests.create({
        callId,
        kind: "person.question",
        mode: "durable",
        originatingRunId: ownRun.runId as RunId,
        originatingThreadId: own as ThreadId,
        requestedBy: f.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Question",
          fields: [
            { id: "answer", prompt: "Ready?", secret: false, custom: true, multiSelect: false },
          ],
        },
      });
      // A resolved Request is an item of the task's activity.
      await storeFixture.store.requests.withdraw({
        requestId: request.id,
        threadId: own as ThreadId,
        withdrawnBy: f.userId,
      });
      requestIds.push(request.id);
    }
    const child = await storeFixture.store.delegateThread({
      accessMode: "full-access",
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "statements-child",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: ownRun.runId, parentThreadId: own },
      task: [{ type: "text", text: "Sub-work" }],
      title: "Child of the connection's task",
    });
    // A settled child answers on its first snapshot, so the count does not depend on timing.
    await storeFixture.database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", child.run.id)
      .execute();
    const openChild = await storeFixture.store.delegateThread({
      accessMode: "full-access",
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "statements-open-child",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: ownRun.runId, parentThreadId: own },
      task: [{ type: "text", text: "Open sub-work" }],
      title: "Open child of the connection's task",
    });
    await startPersonalQueuedRunFixture(storeFixture.store, openChild.run.id);

    // Deterministic timed-out wait: run against an open running child and trigger
    // ThreadWaitService's wait timer only after the first snapshot read resolves and
    // parks idle, so timing never races an in-flight read.
    const controlledTimedOutWait = async () => {
      const waitTimeoutMarkerMs = 29_999;
      let fireTimeout: (() => void) | undefined;
      const realSetTimeout = globalThis.setTimeout;
      const timerSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (delay === waitTimeoutMarkerMs && typeof callback === "function") {
          fireTimeout = () => callback(...args);
          return realSetTimeout(() => undefined, waitTimeoutMarkerMs);
        }
        return realSetTimeout(callback, delay, ...args);
      }) as typeof setTimeout);
      const originalWait = ThreadWaitService.prototype.wait;
      const waitSpy = vi.spyOn(ThreadWaitService.prototype, "wait").mockImplementation(function (
        this: ThreadWaitService,
        ...args: Parameters<ThreadWaitService["wait"]>
      ) {
        const originalRead = this.options.read;
        let fired = false;
        const mutableOptions = this.options as {
          read: ThreadWaitService["options"]["read"];
        };
        mutableOptions.read = async (readInput) => {
          const snapshot = await originalRead(readInput);
          if (!fired) {
            fired = true;
            queueMicrotask(() => {
              queueMicrotask(() => fireTimeout?.());
            });
          }
          return snapshot;
        };
        return originalWait.apply(this, args);
      });
      try {
        return await selected.client.callTool({
          name: "opensteer_task_wait",
          arguments: { taskId: openChild.thread.id, timeoutMs: waitTimeoutMarkerMs },
        });
      } finally {
        waitSpy.mockRestore();
        timerSpy.mockRestore();
      }
    };

    const calls = {
      discover: () => everything.client.callTool({ name: "discover", arguments: {} }),
      childWaitSettled: () =>
        selected.client.callTool({
          name: "opensteer_task_wait",
          // Give the settled child's first snapshot room to complete instead of racing a 1ms timer.
          arguments: { taskId: child.thread.id, timeoutMs: 5_000 },
        }),
      childWaitTimedOut: controlledTimedOutWait,
      taskRead: () =>
        selected.client.callTool({
          name: "opensteer_task_read",
          arguments: { taskId: own, view: "activity" },
        }),
    };
    const counts: Record<string, number> = {};
    const listed: Record<string, string[]> = {};
    for (const [name, call] of Object.entries(calls)) {
      const warm = await call();
      expect(warm.isError, JSON.stringify(warm.content)).not.toBe(true);
      if (name === "childWaitSettled")
        expect((warm.structuredContent as { status?: string }).status).toBe("settled");
      if (name === "childWaitTimedOut")
        expect((warm.structuredContent as { status?: string }).status).toBe("timed_out");
      if (name === "taskRead")
        for (const id of requestIds) expect(JSON.stringify(warm.structuredContent)).toContain(id);
      // discover's owner Requests are read beside its tool listing (gatherComputerAccess): that
      // read is sent only after the listing's lending, as a slower machine may send it.
      listed[name] = await statements(
        call,
        name === "discover"
          ? {
              statement: /from "requests" inner join "integration_request_details"/u,
              until: lendingStatement,
            }
          : undefined,
      );
      counts[name] = listed[name].length;
    }
    // Discover still reads the grant's device lending once when the concurrent owner
    // Requests branch sends its read after the lending.
    const discovered = listed.discover!;
    const sent = (shape: RegExp) => discovered.filter((sql) => shape.test(sql)).length;
    const discoverQueries = {
      lending: sent(lendingStatement),
      standing: sent(
        /^select "agent_connections"\."id", "agent_connections"\."label", "agent_connections"\."grant", "agent_connections"\."grant_revision"[\s\S]*from "agent_connections" left join "agent_connections" as "parent"/u,
      ),
      owner: sent(/^select "deployments"\."deployment_shape"/u),
      home: sent(/^select "host_computer"\."id" as "hosting_computer_id"/u),
    };
    // TaskWork adds a grant check and a batched read in one read transaction on the
    // first settled or timed-out wait snapshot and on task read. A task's taskId names no kind of
    // work: a connected agent's direct work is in no task, so no snapshot reads the task's worker.
    expect({ ...counts, discoverQueries }).toEqual({
      discover: 22,
      childWaitSettled: 82,
      childWaitTimedOut: 82,
      taskRead: 31,
      discoverQueries: { lending: 1, standing: 4, owner: 3, home: 2 },
    });
  });
});
