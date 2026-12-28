import { createId } from "@opensteer/core";
import { expect, test } from "vitest";
import type { ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import { MockPersonalSocket } from "../mock/mock-personal-host.js";
import { HttpHostClient } from "./host-session-client.js";
import { heldThread, taskList } from "./task-list.js";

const deploymentId = createId("deployment");
const viewerId = createId("user");
const session = {
  sessionId: createId("authSession"),
  sessionSurface: "canonical" as const,
  user: {
    id: viewerId,
    displayName: "Owner",
    email: "owner@example.test",
    image: null,
    emailVerified: true,
    disabledAt: null,
  },
  can: { createTasks: true, useVoice: true, manageComputers: true, managePrivateResources: true },
};
const epoch = crypto.randomUUID();
const threadId = createId("thread");
const time = "2026-11-17T18:00:00.000Z";
const shellScope = { kind: "shell" } as const;
const task = {
  id: threadId,
  title: "Fixture",
  revision: "1",
  status: "running",
  purpose: "task",
  askedAt: time,
  doneAt: null,
  doneReason: null,
  pendingRequestCount: 0,
  lastReplyPreview: null,
  failurePreview: null,
  latestRunCompletedAt: null,
  environmentId: createId("environment"),
  harnessInstanceId: createId("harnessInstance"),
  runQueued: false,
} as const;

function shellHost(tasks: readonly object[]) {
  let socket!: MockPersonalSocket;
  let head = 1;
  let delivered = "1";
  let shell = { subscriptionId: "shell" as const, scope: shellScope, generation: 0 };
  const shellCut = () => {
    delivered = String(head);
    socket.deliver({
      ...shell,
      type: "host.snapshot",
      throughSequence: String(head),
      snapshot: {
        deploymentId,
        viewerId,
        epoch,
        session,
        tasks,
        attention: [],
        attentionHasMore: false,
        visits: [],
        counts: {
          pendingRequestCount: 0,
          pendingRequestsRevision: "0",
          needsYouCount: 0,
          unreadTaskCount: 0,
        },
        activeTaskIds: [],
        activeNextBefore: null,
        recentTaskIds: [],
        nextBefore: null,
        taskCounts: { active: 0, open: 0 },
      },
    } as never);
    socket.deliver({
      ...shell,
      type: "host.synchronized",
      throughSequence: String(head),
    } as never);
  };
  return {
    connect: () =>
      (socket = new MockPersonalSocket((raw) => {
        const frame = JSON.parse(raw) as ScopedClientMessage;
        if (frame.type === "client.attach") {
          shell = { ...shell, generation: frame.generation };
          queueMicrotask(shellCut);
        }
        if (frame.type === "client.subscribe" && frame.subscriptionId === "shell") {
          shell = { ...shell, generation: frame.generation };
          queueMicrotask(shellCut);
        }
      })),
    publish(row: { readonly id: string; readonly [field: string]: unknown }) {
      head++;
      socket.deliver({
        ...shell,
        type: "host.changes",
        fromSequence: delivered,
        throughSequence: String(head),
        changes: [
          {
            operation: "upsert",
            entityKind: "task",
            entityId: row.id,
            value: row,
            sequence: String(head),
            ordinal: 0,
          },
        ],
      } as never);
      delivered = String(head);
    },
  };
}

test.each([
  ["omitted by an older Home", {}],
  ["sent as null", { runStartHoldReason: null }],
])(
  "a task's row clears an unconfirmed stop hold when the cleared field is %s",
  async (_label, clearedHold) => {
    const host = shellHost([
      { ...task, runQueued: true, runStartHoldReason: "previous-stop-unconfirmed" },
    ]);
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: host.connect,
      capabilities: [],
      fetch: async () =>
        Response.json({
          ok: false,
          error: { code: "not_found", message: "Unavailable", retryable: false },
        }),
    });
    const row = () =>
      taskList(client.getSnapshot()).open.find((held) => held.threadId === threadId);
    try {
      await client.load();
      expect(row()?.tone).toBe("waiting");

      host.publish({ ...task, revision: "2", ...clearedHold });
      expect(heldThread(client.getSnapshot(), threadId)?.revision).toBe("2");
      expect(heldThread(client.getSnapshot(), threadId)?.runStartHoldReason).toBeNull();
      expect(row()?.tone).toBe("working");

      host.publish({ ...task, revision: "3", status: "idle", ...clearedHold });
      expect(row()?.tone).toBe("finished");
    } finally {
      client.dispose();
    }
  },
);
