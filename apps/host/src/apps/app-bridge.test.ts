import { describe, expect, it, vi } from "vitest";
import {
  createId,
  type AgentSessionId,
  type AppId,
  type AuthSessionId,
  type Message,
  type PendingRequest,
  type RunId,
  type Sequence,
  type Tab,
  type TabId,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { AppApiStatus, AppKvEntry } from "@opensteer/database";
import { RealtimeHub } from "@opensteer/orchestration";
import { AppBridgeService, type AppBridgeServiceOptions } from "./app-bridge.js";
import { connectionNotFound, type AppConnectionReads } from "./app-connections.js";

function makeFixture(
  overrides: {
    readonly access?: "none" | "read" | "read-write";
    readonly stale?: boolean;
    readonly activeRunId?: RunId | null;
    readonly now?: () => number;
  } = {},
) {
  const userId = createId("user");
  const appId = `app_${crypto.randomUUID()}` as AppId;
  const sessionId = createId("authSession");
  const envId = createId("environment");
  const harnessId = createId("harnessInstance");
  const approvalThreadId = createId("thread");
  const fullAccessThreadId = createId("thread");
  const unlistedThreadId = createId("thread");
  // A connected agent's direct-work session task: listed like a task, but `worker` external.
  const sessionThreadId = createId("thread");
  const agentSessionId = createId("agentSession");
  const connectionId = `mcn_${crypto.randomUUID()}`;
  const sessionRequestId = createId("request");
  const tabId = `tab_${crypto.randomUUID()}` as TabId;
  const createdAt = "2026-12-03T12:00:00.000Z";

  const makeThread = (
    id: ThreadId,
    title: string,
    accessMode: Thread["accessMode"],
    extra: Partial<Thread> = {},
  ): Thread => ({
    id,
    title,
    accessMode,
    createdBy: userId,
    environmentId: envId,
    harnessInstanceId: harnessId,
    modelSelection: {
      modelId: "claude-sonnet-4-5",
      options: {},
    } as unknown as Thread["modelSelection"],
    continuationIdentity: null,
    parentThreadId: null,
    lineageRootThreadId: id,
    inputQueuePaused: false,
    listed: true,
    pendingRequests: 0,
    purpose: "task" as Thread["purpose"],
    providerSessionId: null,
    status: "idle",
    doneAt: null,
    doneReason: null,
    icon: null,
    color: "blue",
    createdAt,
    updatedAt: createdAt,
    lastVisitedAt: null,
    latestRunCompletedAt: null,
    ...extra,
  });

  const threadsMap = new Map<ThreadId, Thread>([
    [
      approvalThreadId,
      makeThread(approvalThreadId, "LinkedIn draft", "approval-required", { pendingRequests: 1 }),
    ],
    [fullAccessThreadId, makeThread(fullAccessThreadId, "Admin deploy", "full-access")],
    [
      unlistedThreadId,
      makeThread(unlistedThreadId, "Internal pass", "full-access", { listed: false }),
    ],
    [
      sessionThreadId,
      makeThread(sessionThreadId, "Claude Code: inbox", "approval-required", {
        startedByOther: true,
      }),
    ],
  ]);
  const externalThreads = new Set<ThreadId>([sessionThreadId]);
  const native = (nativeOnly: boolean | undefined) => (thread: Thread) =>
    !nativeOnly || !externalThreads.has(thread.id);

  let currentAccess: "none" | "read" | "read-write" = overrides.access ?? "read-write";
  let currentStale = overrides.stale ?? false;
  const kvStore = new Map<string, AppKvEntry>();
  const bridgeRevokedListeners = new Set<(id: AppId) => void>();

  const realtime = new RealtimeHub();
  const threadCreate = vi.fn(async (_actor, command) => {
    const newId = createId("thread");
    const created = makeThread(
      newId,
      command.title,
      command.accessMode ?? "approval-required",
      command.folder ? { folder: command.folder } : {},
    );
    threadsMap.set(newId, created);
    return {
      thread: created,
      asOfSequence: "1" as Sequence,
      type: "thread.create" as const,
      wasDuplicate: false,
    };
  });
  const threadSend = vi.fn(async () => ({}) as never);
  const threadInterrupt = vi.fn(async () => ({ wasDuplicate: false }));
  const renameThread = vi.fn(async (input: { threadId: ThreadId; title: string }) => {
    const current = threadsMap.get(input.threadId)!;
    const updated = { ...current, title: input.title };
    threadsMap.set(input.threadId, updated);
    return { thread: updated, asOfSequence: "2", wasDuplicate: false };
  });
  const setThreadDone = vi.fn(async (input: { threadId: ThreadId; done: boolean }) => {
    const current = threadsMap.get(input.threadId)!;
    const updated = { ...current, doneAt: input.done ? createdAt : null };
    threadsMap.set(input.threadId, updated);
    return { thread: updated, asOfSequence: "3", wasDuplicate: false };
  });
  const setThreadIcon = vi.fn(async (input: { threadId: ThreadId; icon: Thread["icon"] }) => {
    const current = threadsMap.get(input.threadId)!;
    const updated = { ...current, icon: input.icon };
    threadsMap.set(input.threadId, updated);
    return { thread: updated, asOfSequence: "4", wasDuplicate: false };
  });

  const tabsOpen = vi.fn(async (_actor, target) => ({
    tab: {
      tabId,
      kind: target.kind,
      title: target.kind === "page" ? "Opened page" : "Opened app",
      ...(target.kind === "page" ? { url: target.url } : {}),
      ...(target.kind === "app" ? { appId: target.appId } : {}),
      groupId: null,
    } as unknown as Tab,
  }));
  const tabsClose = vi.fn(async (_actor, ids: TabId[]) => ({
    closed: ids,
    failed: [],
  }));
  const tabsOrganize = vi.fn(async () => ({
    tabs: [
      {
        tabId,
        kind: "page",
        title: "LinkedIn",
        url: "https://linkedin.com",
        groupId: null,
      } as unknown as Tab,
    ],
    groups: [],
  }));

  const connections: AppConnectionReads = {
    list: vi.fn(async () => [
      {
        id: connectionId,
        name: "Claude Code",
        client: "Claude Code",
        verified: false,
        state: "active",
        connectedAt: createdAt,
        lastOperationAt: createdAt,
      },
    ]),
    activity: vi.fn(async (_user, id: string) => {
      if (id !== connectionId) throw connectionNotFound();
      return { operations: [], nextBefore: null };
    }),
    connectionsOfSessions: vi.fn(
      async (_user: UserId, ids: readonly AgentSessionId[]) =>
        new Map(
          ids
            .filter((id) => id === agentSessionId)
            .map((id): [AgentSessionId, string] => [id, connectionId]),
        ),
    ),
  };

  const options: AppBridgeServiceOptions = {
    apps: {
      checkApiAccess: vi.fn(async (): Promise<AppApiStatus> => ({
        appId,
        name: "LinkedIn Room",
        kind: "html",
        version: 2,
        latestVersion: 2,
        access: currentAccess,
        approvedVersion: currentAccess === "none" ? (currentStale ? 1 : null) : 2,
        stale: currentStale,
      })),
      list: vi.fn(async () => [
        {
          appId,
          name: "LinkedIn Room",
          kind: "html" as const,
          state: "running" as const,
          version: 2,
          createdAt,
          updatedAt: createdAt,
          access: [
            { accessId: crypto.randomUUID(), kind: "link", url: "https://secret-share-link" },
          ],
          folder: "/secret/path",
        } as never,
      ]),
      kvGet: vi.fn(async (_u, _a, key) => kvStore.get(key) ?? null),
      kvList: vi.fn(async (_u, _a, prefix) =>
        [...kvStore.values()].filter((entry) => !prefix || entry.key.startsWith(prefix)),
      ),
      kvSet: vi.fn(async (_u, _a, key, value) => {
        const entry: AppKvEntry = { key, value, updatedAt: new Date(createdAt) };
        kvStore.set(key, entry);
        return entry;
      }),
      kvDelete: vi.fn(async (_u, _a, key) => kvStore.delete(key)),
      onBridgeRevoked: (listener) => {
        bridgeRevokedListeners.add(listener);
        return () => bridgeRevokedListeners.delete(listener);
      },
    },
    store: {
      listThreadsForOwner: vi.fn(async (_owner, _limit, options) =>
        [...threadsMap.values()].filter(native(options?.nativeOnly)),
      ),
      getThreadForOwner: vi.fn(async (id, _owner, _lineage, nativeOnly) => {
        const thread = threadsMap.get(id);
        return thread && native(nativeOnly)(thread) ? thread : null;
      }),
      threadMessagePageForOwner: vi.fn(async (input) => {
        if (!threadsMap.has(input.threadId)) return null;
        return {
          messages: [
            {
              id: createId("message"),
              author: { kind: "human", userId },
              content: [{ type: "text", text: "Draft a launch post" }],
              createdAt,
            } as unknown as Message,
          ],
          window: { hasMore: false, nextBefore: null },
        } as never;
      }),
      listEnvironmentsForUser: vi.fn(async () => [{ id: envId, name: "Mac" } as never]),
      listHarnessInstances: vi.fn(async () => [
        {
          id: harnessId,
          environmentId: envId,
          driverKind: "claude-code",
          sourceId: "src-1",
          isDefault: true,
          enabled: true,
          removedAt: null,
        } as never,
      ]),
      listHarnessCatalogs: vi.fn(async () => [
        {
          harnessInstanceId: harnessId,
          catalog: {
            status: "ready",
            defaultProviderId: "anthropic",
            defaultModelId: "claude-sonnet-4-5",
            models: [
              {
                providerId: "anthropic",
                modelId: "claude-sonnet-4-5",
                displayName: "Sonnet",
                isDefault: true,
                options: [],
              },
            ],
          },
        } as never,
      ]),
      getHarnessCatalog: vi.fn(async () => null),
      getAgentHomeSettings: vi.fn(async () => ({ settings: {} }) as never),
      requests: {
        waitingOnUserPage: vi.fn(
          async () =>
            ({
              requests: [
                {
                  request: {
                    id: createId("request"),
                    originatingThreadId: approvalThreadId,
                    kind: "approval",
                    status: "pending",
                    presentation: { title: "Approve LinkedIn post?" },
                    createdAt,
                  } as unknown as PendingRequest,
                  presentation: null,
                  assignments: [],
                  subagent: null,
                },
                {
                  request: {
                    id: sessionRequestId,
                    originatingThreadId: sessionThreadId,
                    originatingAgentSessionId: agentSessionId,
                    kind: "form",
                    status: "pending",
                    presentation: { title: "Allow Claude Code to open LinkedIn?" },
                    createdAt,
                  } as unknown as PendingRequest,
                  presentation: null,
                  assignments: [],
                  subagent: null,
                },
              ],
              reviewedRevisions: {},
              window: { hasMore: false, nextBefore: null, totalCount: 2 },
              pendingRequestsRevision: "1",
            }) as never,
        ),
      },
    },
    threads: {
      create: threadCreate,
      sendMessage: threadSend,
      interrupt: threadInterrupt,
    },
    commands: {
      renameThread: renameThread as never,
      setThreadDone: setThreadDone as never,
      setThreadIcon: setThreadIcon as never,
    },
    tabs: {
      list: vi.fn(async () => ({
        tabs: [
          {
            tabId,
            kind: "page",
            title: "LinkedIn",
            url: "https://linkedin.com",
            groupId: null,
          } as unknown as Tab,
        ],
        groups: [],
        nextCursor: null,
      })),
      open: tabsOpen,
      close: tabsClose,
      organize: tabsOrganize,
    },
    triggers: {
      list: vi.fn(async () => [
        {
          id: createId("trigger"),
          name: "Daily LinkedIn digest",
          kind: "webhook",
          status: "active",
          anchorThreadId: approvalThreadId,
          webhookRouteKey: "whk_super_secret_token",
          webhook: { scope: "public", url: "https://host/hooks/v1/whk_super_secret_token" },
          script: "secret script body",
          createdAt,
          updatedAt: createdAt,
        } as never,
      ]),
    },
    realtime,
    connections,
    activeRunIdForThread: vi.fn(async () => overrides.activeRunId ?? null),
    ...(overrides.now ? { now: overrides.now } : {}),
  };

  const service = new AppBridgeService(options);
  return {
    service,
    store: options.store,
    userId,
    appId,
    sessionId,
    approvalThreadId,
    fullAccessThreadId,
    unlistedThreadId,
    sessionThreadId,
    connectionId,
    connections,
    sessionRequestId,
    tabId,
    realtime,
    threadCreate,
    threadSend,
    threadInterrupt,
    renameThread,
    setThreadDone,
    setThreadIcon,
    tabsOpen,
    tabsClose,
    setAccess: (access: "none" | "read" | "read-write", stale = false) => {
      currentAccess = access;
      currentStale = stale;
    },
    revokeBridge: (id: AppId = appId) => {
      for (const listener of bridgeRevokedListeners) listener(id);
    },
  };
}

describe("AppBridgeService", () => {
  it("allows per-app KV in tier none while refusing Host API reads with explicit stale reasons", async () => {
    const f = makeFixture({ access: "none", stale: false });
    expect(await f.service.info(f.userId, f.appId, "dark")).toMatchObject({
      available: true,
      appId: f.appId,
      access: "none",
      stale: false,
      theme: "dark",
    });

    await f.service.rpc(f.userId, f.appId, {
      method: "kv.set",
      params: { key: "room:notes", value: { pinned: true } },
    });
    expect(
      await f.service.rpc(f.userId, f.appId, {
        method: "kv.get",
        params: { key: "room:notes" },
      }),
    ).toMatchObject({ entry: { key: "room:notes", value: { pinned: true } } });

    await expect(
      f.service.rpc(f.userId, f.appId, { method: "tasks.list", params: {} }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-not-granted" });

    f.setAccess("none", true);
    await expect(
      f.service.rpc(f.userId, f.appId, { method: "tasks.list", params: {} }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-approval-stale" });
  });

  it("enforces read tier, strips secrets from apps.list and automations.list, and blocks writes", async () => {
    const f = makeFixture({ access: "read" });
    const tasks = (await f.service.rpc(f.userId, f.appId, { method: "tasks.list" })) as {
      tasks: { id: string }[];
    };
    expect(tasks.tasks.map((t) => t.id)).toEqual([f.approvalThreadId, f.fullAccessThreadId]);

    const detail = (await f.service.rpc(f.userId, f.appId, {
      method: "tasks.get",
      params: { taskId: f.approvalThreadId },
    })) as { messages: { role: string; text: string }[] };
    expect(detail.messages).toEqual([
      expect.objectContaining({ role: "user", text: "Draft a launch post" }),
    ]);

    const apps = (await f.service.rpc(f.userId, f.appId, { method: "apps.list" })) as {
      apps: Record<string, unknown>[];
    };
    expect(apps.apps[0]).toEqual({
      appId: f.appId,
      name: "LinkedIn Room",
      kind: "html",
      state: "running",
      version: 2,
    });
    expect(apps.apps[0]).not.toHaveProperty("access");
    expect(apps.apps[0]).not.toHaveProperty("folder");

    const automations = (await f.service.rpc(f.userId, f.appId, {
      method: "automations.list",
    })) as { automations: Record<string, unknown>[] };
    expect(automations.automations[0]).not.toHaveProperty("webhook");
    expect(automations.automations[0]).not.toHaveProperty("webhookRouteKey");
    expect(automations.automations[0]).not.toHaveProperty("script");

    await expect(
      f.service.rpc(f.userId, f.appId, {
        method: "tasks.create",
        params: { message: "Start work" },
      }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-read-write-required" });
  });

  it("prevents privilege escalation on tasks.create, tasks.send, and tasks.update", async () => {
    const f = makeFixture({ access: "read-write" });

    // tasks.create MUST force approval-required
    const created = (await f.service.rpc(f.userId, f.appId, {
      method: "tasks.create",
      params: { message: "Check LinkedIn mentions" },
      idempotencyKey: "k1",
    })) as { task: { accessMode: string } };
    expect(created.task.accessMode).toBe("approval-required");
    expect(f.threadCreate).toHaveBeenCalledWith(
      { kind: "person", userId: f.userId },
      expect.objectContaining({ accessMode: "approval-required" }),
    );
    expect(f.threadSend).toHaveBeenCalledWith(
      { kind: "person", userId: f.userId },
      expect.objectContaining({ delivery: "queue" }),
    );

    // tasks.send succeeds on approval-required tasks and enforces accessMode/listed inside the DB write lock
    expect(
      await f.service.rpc(f.userId, f.appId, {
        method: "tasks.send",
        params: { taskId: f.approvalThreadId, text: "Add two bullet points" },
      }),
    ).toEqual({ accepted: true });
    expect(f.threadSend).toHaveBeenLastCalledWith(
      { kind: "person", userId: f.userId },
      expect.objectContaining({ threadId: f.approvalThreadId, delivery: "queue" }),
      undefined,
      { requireAccessMode: "approval-required", requireListed: true },
    );

    // Calling rpc or info with a mismatched document version fails closed (prevents unapproved v2 borrowing v1 grant)
    await expect(
      f.service.rpc(f.userId, f.appId, { method: "tasks.list", params: {} }, { calledVersion: 99 }),
    ).rejects.toMatchObject({ code: "forbidden", reason: "app-version-changed" });
    await expect(f.service.info(f.userId, f.appId, "dark", 99)).resolves.toMatchObject({
      access: "none",
      stale: true,
    });

    // tasks.send MUST refuse full-access tasks and direct to ui.draftMessage
    await expect(
      f.service.rpc(f.userId, f.appId, {
        method: "tasks.send",
        params: { taskId: f.fullAccessThreadId, text: "Run rm -rf" },
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      reason: "task-requires-person-send",
    });

    // tasks.update rejects accessMode / execution fields
    await expect(
      f.service.rpc(f.userId, f.appId, {
        method: "tasks.update",
        params: { taskId: f.approvalThreadId, accessMode: "full-access" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // tasks.update allows title and done
    const updated = (await f.service.rpc(f.userId, f.appId, {
      method: "tasks.update",
      params: { taskId: f.approvalThreadId, title: "Updated", done: true },
    })) as { task: { title: string; done: boolean } };
    expect(updated.task).toMatchObject({ title: "Updated", done: true });

    // tabs.open forces guest: true for URLs and refuses non-http schemes
    await f.service.rpc(f.userId, f.appId, {
      method: "tabs.open",
      params: { target: { kind: "url", url: "https://linkedin.com/feed" } },
    });
    expect(f.tabsOpen).toHaveBeenCalledWith(
      { kind: "person", ownerId: f.userId },
      { kind: "page", url: "https://linkedin.com/feed", guest: true },
      expect.any(String),
    );
    await expect(
      f.service.rpc(f.userId, f.appId, {
        method: "tabs.open",
        params: { target: { kind: "url", url: "javascript:alert(1)" } },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Privileged Host RPCs are never reachable
    for (const forbiddenMethod of [
      "settings.set",
      "request.respond",
      "app.publish",
      "app.delete",
    ]) {
      await expect(
        f.service.rpc(f.userId, f.appId, { method: forbiddenMethod, params: {} }),
      ).rejects.toMatchObject({ code: "bad_request", reason: "unknown-method" });
    }
  });

  it("interrupts active runs and returns false when idle", async () => {
    const runId = createId("run");
    const active = makeFixture({ access: "read-write", activeRunId: runId });
    expect(
      await active.service.rpc(active.userId, active.appId, {
        method: "tasks.interrupt",
        params: { taskId: active.approvalThreadId },
      }),
    ).toEqual({ interrupted: true });
    expect(active.threadInterrupt).toHaveBeenCalledWith(
      { kind: "person", userId: active.userId },
      expect.objectContaining({ type: "run.interrupt", threadId: active.approvalThreadId, runId }),
    );

    const idle = makeFixture({ access: "read-write", activeRunId: null });
    expect(
      await idle.service.rpc(idle.userId, idle.appId, {
        method: "tasks.interrupt",
        params: { taskId: idle.approvalThreadId },
      }),
    ).toEqual({ interrupted: false });
  });

  it("enforces write rate limits per app", async () => {
    const f = makeFixture({ access: "none", now: () => 1_000_000 });
    for (let i = 0; i < 30; i++) {
      await f.service.rpc(f.userId, f.appId, {
        method: "kv.set",
        params: { key: `k-${i}`, value: i },
      });
    }
    await expect(
      f.service.rpc(f.userId, f.appId, {
        method: "kv.set",
        params: { key: "k-overflow", value: 31 },
      }),
    ).rejects.toMatchObject({ code: "resource_exhausted", reason: "app-write-rate-limit" });
  });

  it("scopes SSE events to KV in tier none, coalesces Host events in read tier, and aborts immediately on revoke or logout", async () => {
    vi.useFakeTimers();
    try {
      // Tier none: receives kv events only, ignores shell/tab invalidations
      const noneFixture = makeFixture({ access: "none" });
      const noneChunks: string[] = [];
      const noneEnd = vi.fn();
      const noneAbort = new AbortController();
      await noneFixture.service.openEvents({
        userId: noneFixture.userId,
        appId: noneFixture.appId,
        sessionId: noneFixture.sessionId,
        signal: noneAbort.signal,
        write: (chunk) => noneChunks.push(chunk),
        end: noneEnd,
      });
      noneFixture.realtime.wake("1", new Set(["shell"]));
      noneFixture.realtime.resourcesChanged(new Set(["tab"]));
      await vi.advanceTimersByTimeAsync(150);
      expect(noneChunks.filter((c) => c.startsWith("event:"))).toEqual([]);

      await noneFixture.service.rpc(noneFixture.userId, noneFixture.appId, {
        method: "kv.set",
        params: { key: "k", value: 1 },
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(noneChunks.join("")).toContain('"kinds":["kv"]');
      noneAbort.abort();
      expect(noneEnd).toHaveBeenCalledTimes(1);

      // Tier read: coalesces tasks/requests/tabs and aborts immediately on revoke & session close
      const readFixture = makeFixture({ access: "read" });
      const chunks: string[] = [];
      const end = vi.fn();
      const abort = new AbortController();
      await readFixture.service.openEvents({
        userId: readFixture.userId,
        appId: readFixture.appId,
        sessionId: readFixture.sessionId,
        signal: abort.signal,
        write: (chunk) => chunks.push(chunk),
        end,
      });
      readFixture.realtime.wake("2", new Set(["shell"]));
      readFixture.realtime.resourcesChanged(new Set(["tab"]));
      await vi.advanceTimersByTimeAsync(150);
      const joined = chunks.join("");
      expect(joined).toContain("tasks");
      expect(joined).toContain("requests");
      expect(joined).toContain("tabs");

      readFixture.revokeBridge();
      expect(end).toHaveBeenCalledTimes(1);

      // Session close also immediately terminates SSE stream
      const sessionEnd = vi.fn();
      await readFixture.service.openEvents({
        userId: readFixture.userId,
        appId: readFixture.appId,
        sessionId: readFixture.sessionId,
        signal: new AbortController().signal,
        write: () => undefined,
        end: sessionEnd,
      });
      readFixture.realtime.closeSession(readFixture.sessionId);
      expect(sessionEnd).toHaveBeenCalledTimes(1);

      // Enforces max 16 concurrent streams per app
      const controllers = Array.from({ length: 16 }, () => new AbortController());
      for (const controller of controllers) {
        await readFixture.service.openEvents({
          userId: readFixture.userId,
          appId: readFixture.appId,
          sessionId: createId("authSession") as AuthSessionId,
          signal: controller.signal,
          write: () => undefined,
          end: () => undefined,
        });
      }
      await expect(
        readFixture.service.openEvents({
          userId: readFixture.userId,
          appId: readFixture.appId,
          sessionId: createId("authSession") as AuthSessionId,
          signal: new AbortController().signal,
          write: () => undefined,
          end: () => undefined,
        }),
      ).rejects.toMatchObject({ code: "resource_exhausted", reason: "app-stream-limit" });
      for (const controller of controllers) controller.abort();
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes task folders, filters tasks.list by folder, and restricts tasks.create folders to Agent home", async () => {
    const fixture = makeFixture({ access: "read-write" });

    // Creating a task in a relative subfolder inside Agent home succeeds and normalizes the folder.
    const created = (await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "tasks.create",
      params: { message: "Sort 2026 receipts", folder: "taxes-2026//q1/" },
    })) as { task: { id: string; folder: string | null } };
    expect(created.task.folder).toBe("taxes-2026/q1");

    // tasks.list filters cleanly by folder and returns the folder field on summaries.
    const filtered = (await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "tasks.list",
      params: { folder: "taxes-2026/q1" },
    })) as { tasks: { id: string; folder: string | null }[] };
    expect(filtered.tasks).toHaveLength(1);
    expect(filtered.tasks[0]?.folder).toBe("taxes-2026/q1");

    // Absolute paths outside Agent home and '..' traversal are refused for programmatic tasks.create.
    await expect(
      fixture.service.rpc(fixture.userId, fixture.appId, {
        method: "tasks.create",
        params: { message: "Escape", folder: "/Users/me/.ssh" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      fixture.service.rpc(fixture.userId, fixture.appId, {
        method: "tasks.create",
        params: { message: "Escape", folder: "../outside" },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("refuses bridge write methods (tasks.send, tasks.update, tasks.interrupt) on hidden unlisted tasks", async () => {
    const fixture = makeFixture({ access: "read-write" });
    for (const request of [
      { method: "tasks.send", params: { taskId: fixture.unlistedThreadId, text: "hi" } },
      { method: "tasks.update", params: { taskId: fixture.unlistedThreadId, title: "Renamed" } },
      { method: "tasks.interrupt", params: { taskId: fixture.unlistedThreadId } },
    ] as const) {
      await expect(
        fixture.service.rpc(fixture.userId, fixture.appId, request),
      ).rejects.toMatchObject({
        code: "not_found",
      });
    }
  });

  it("reads a connected agent's session task exactly as a missing task in every tasks.* method", async () => {
    const fixture = makeFixture({ access: "read-write", activeRunId: createId("run") });
    const listed = (await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "tasks.list",
      params: { includeDone: true, query: "Claude" },
    })) as { tasks: { id: string }[] };
    expect(listed.tasks).toEqual([]);
    const missingId = createId("thread");
    const refusal = async (method: string, params: Record<string, unknown>) => {
      try {
        await fixture.service.rpc(fixture.userId, fixture.appId, { method, params });
      } catch (error) {
        const { code, message, reason, next } = error as Record<string, unknown>;
        return { code, message, reason, next };
      }
      throw new Error(`${method} was not refused`);
    };
    for (const [method, params] of [
      ["tasks.get", {}],
      ["tasks.send", { text: "hi" }],
      ["tasks.update", { title: "Renamed" }],
      ["tasks.interrupt", {}],
    ] as const) {
      const session = await refusal(method, { ...params, taskId: fixture.sessionThreadId });
      expect(session).toMatchObject({ code: "not_found", message: "Task not found." });
      expect(session).toEqual(await refusal(method, { ...params, taskId: missingId }));
    }
    expect(fixture.threadSend).not.toHaveBeenCalled();
    expect(fixture.threadInterrupt).not.toHaveBeenCalled();
    expect(fixture.renameThread).not.toHaveBeenCalled();
  });

  it("names the asking connection, never its session task, in requests.list", async () => {
    const fixture = makeFixture({ access: "read" });
    const { requests } = (await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "requests.list",
    })) as { requests: Record<string, unknown>[] };
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ threadId: fixture.approvalThreadId });
    expect(requests[0]).not.toHaveProperty("connectionId");
    expect(requests[1]).toEqual({
      id: fixture.sessionRequestId,
      threadId: null,
      connectionId: fixture.connectionId,
      kind: "form",
      status: "pending",
      title: "Allow Claude Code to open LinkedIn?",
      createdAt: expect.any(String),
    });
    expect(JSON.stringify(requests)).not.toContain(fixture.sessionThreadId);
    expect(fixture.connections.connectionsOfSessions).toHaveBeenCalledTimes(1);
    // Filtering by the hidden task finds nothing, as for any task that does not exist.
    const filtered = (await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "requests.list",
      params: { taskId: fixture.sessionThreadId },
    })) as { requests: unknown[] };
    expect(filtered.requests).toEqual([]);
  });

  it("serves connections.list and connections.activity at read tier, read-only", async () => {
    const none = makeFixture({ access: "none" });
    for (const method of ["connections.list", "connections.activity"]) {
      await expect(
        none.service.rpc(none.userId, none.appId, {
          method,
          params: method === "connections.activity" ? { connectionId: none.connectionId } : {},
        }),
      ).rejects.toMatchObject({ code: "forbidden", reason: "app-api-not-granted" });
    }
    expect(none.connections.list).not.toHaveBeenCalled();

    const fixture = makeFixture({ access: "read" });
    expect(
      await fixture.service.rpc(fixture.userId, fixture.appId, { method: "connections.list" }),
    ).toEqual({
      connections: [
        {
          id: fixture.connectionId,
          name: "Claude Code",
          client: "Claude Code",
          verified: false,
          state: "active",
          connectedAt: expect.any(String),
          lastOperationAt: expect.any(String),
        },
      ],
    });
    expect(fixture.connections.list).toHaveBeenCalledWith(fixture.userId);
    expect(
      await fixture.service.rpc(fixture.userId, fixture.appId, {
        method: "connections.activity",
        params: { connectionId: fixture.connectionId, before: "cursor" },
      }),
    ).toEqual({ operations: [], nextBefore: null });
    expect(fixture.connections.activity).toHaveBeenCalledWith(
      fixture.userId,
      fixture.connectionId,
      "cursor",
    );
    await expect(
      fixture.service.rpc(fixture.userId, fixture.appId, {
        method: "connections.activity",
        params: { connectionId: "mcn_someone-else" },
      }),
    ).rejects.toMatchObject({ code: "not_found", message: "Connection not found." });
    await expect(
      fixture.service.rpc(fixture.userId, fixture.appId, {
        method: "connections.list",
        params: { includeRevoked: true },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    for (const method of [
      "connections.revoke",
      "connections.disconnect",
      "connections.stop",
      "requests.respond",
      "requests.answer",
    ]) {
      await expect(
        fixture.service.rpc(fixture.userId, fixture.appId, { method, params: {} }),
      ).rejects.toMatchObject({ code: "bad_request", reason: "unknown-method" });
    }
  });

  it("emits connections on connection notices and task wakes, only with API access", async () => {
    vi.useFakeTimers();
    try {
      const open = async (fixture: ReturnType<typeof makeFixture>) => {
        const chunks: string[] = [];
        const abort = new AbortController();
        await fixture.service.openEvents({
          userId: fixture.userId,
          appId: fixture.appId,
          sessionId: fixture.sessionId,
          signal: abort.signal,
          write: (chunk) => chunks.push(chunk),
          end: () => undefined,
        });
        const events = () =>
          chunks
            .filter((chunk) => chunk.startsWith("event: changed"))
            .map((chunk) => (JSON.parse(chunk.split("data: ")[1]!) as { kinds: string[] }).kinds);
        return { abort, events };
      };

      const none = makeFixture({ access: "none" });
      const noneStream = await open(none);
      none.realtime.publishConnectionsChanged(none.userId);
      await vi.advanceTimersByTimeAsync(150);
      expect(noneStream.events()).toEqual([]);
      noneStream.abort.abort();

      const fixture = makeFixture({ access: "read" });
      const stream = await open(fixture);
      fixture.realtime.publishConnectionsChanged(fixture.userId);
      await vi.advanceTimersByTimeAsync(150);
      expect(stream.events()).toEqual([["connections"]]);
      fixture.realtime.sendToUsers([fixture.userId], {
        type: "host.agent-working-in",
      } as never);
      await vi.advanceTimersByTimeAsync(150);
      expect(stream.events().at(-1)).toEqual(["connections"]);
      fixture.realtime.wake("3", new Set(["shell"]));
      await vi.advanceTimersByTimeAsync(150);
      expect(stream.events().at(-1)).toEqual(["tasks", "requests", "connections"]);
      stream.abort.abort();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefers Home over away computers and skips environments with agentsOn disabled", async () => {
    const fixture = makeFixture({ access: "read-write" });
    const awayEnvId = createId("environment");
    const homeEnvId = createId("environment");
    const offEnvId = createId("environment");
    const awayHarnessId = createId("harnessInstance");
    const homeHarnessId = createId("harnessInstance");
    vi.mocked(fixture.store.listEnvironmentsForUser).mockResolvedValue([
      { id: offEnvId, kind: "main", name: "Off Home", agentsOn: false } as never,
      { id: awayEnvId, kind: "local", name: "Away Box", agentsOn: true } as never,
      { id: homeEnvId, kind: "main", name: "Home Mac", agentsOn: true } as never,
    ]);
    vi.mocked(fixture.store.listHarnessInstances).mockImplementation(async (options) => {
      const envId = options?.environmentIds?.[0];
      if (envId === awayEnvId) {
        return [
          {
            id: awayHarnessId,
            environmentId: awayEnvId,
            driverKind: "claude-code",
            sourceId: "src-away",
            isDefault: true,
            enabled: true,
            removedAt: null,
          } as never,
        ];
      }
      if (envId === homeEnvId) {
        return [
          {
            id: homeHarnessId,
            environmentId: homeEnvId,
            driverKind: "claude-code",
            sourceId: "src-home",
            isDefault: true,
            enabled: true,
            removedAt: null,
          } as never,
        ];
      }
      return [];
    });
    vi.mocked(fixture.store.listHarnessCatalogs).mockImplementation(async ([envId]) => [
      {
        harnessInstanceId: envId === homeEnvId ? homeHarnessId : awayHarnessId,
        catalog: {
          status: "ready",
          defaultProviderId: "anthropic",
          defaultModelId: "claude-sonnet-4-5",
          models: [
            {
              providerId: "anthropic",
              modelId: "claude-sonnet-4-5",
              displayName: "Sonnet",
              isDefault: true,
              options: [],
            },
          ],
        },
      } as never,
    ]);

    await fixture.service.rpc(fixture.userId, fixture.appId, {
      method: "tasks.create",
      params: { message: "Check home placement", folder: "reports" },
    });
    expect(fixture.threadCreate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        environmentId: homeEnvId,
        harnessInstanceId: homeHarnessId,
        folder: "reports",
      }),
    );
  });
});
