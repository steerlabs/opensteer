import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { IDBFactory } from "fake-indexeddb";
import { controlledClientSession } from "@opensteer/client/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserMessageRecords } from "./message-outbox-records.js";
import {
  initializeBrowserMessageOutbox,
  restoreComposerDraft,
  sendMessageCommand,
} from "./message-outbox.js";
import {
  createMessageOutbox,
  HostClientRequestError,
  createMessageOutboxStorage,
  hostMessageOutbox,
  disposeMessageOutbox,
  type StoredCommand,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  clientLoginId,
  createId,
  messageTextPartMaxLength,
  ModelSelectionSchema,
} from "@opensteer/core";

import {
  composerDraftKey,
  createComposerDraftStore,
  type DraftStorage,
} from "../components/composer-drafts.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("queues an explicit context boundary without compacting the previous session", () => {
  const command = sendMessageCommand(createId("thread"), {
    body: "Start here",
    attachments: [],
    idempotencyKey: "clear-once",
    freshContext: true,
    compaction: "compactFirst",
  });
  expect(command).toMatchObject({ delivery: "auto", freshContext: true });
  expect(command).not.toHaveProperty("compaction");
});

it.each(["characters", "bytes"])(
  "says a message over the limit in %s never left the device",
  async (limit) => {
    const dispatch = vi.fn();
    const outbox = createMessageOutbox({
      session: controlledClientSession(),
      storage: createMessageOutboxStorage({
        read: async () => null,
        write: vi.fn(),
        remove: vi.fn(),
      }),
      dispatch,
      drafts: { restore: async () => "restored" },
    });
    try {
      const body =
        limit === "characters" ? "x".repeat(messageTextPartMaxLength + 1) : "字".repeat(130_000);
      const send = async () => {
        const command = sendMessageCommand(createId("thread"), {
          body,
          attachments: [],
          idempotencyKey: "oversized",
        });
        await outbox.enqueue(command);
      };
      const issue = await send().catch((error: unknown) =>
        clientIssue(error, { operation: "action", label: "save this message" }),
      );
      expect(issue && presentClientIssue(issue).title).toMatch(/not sent.*too long/iu);
      expect(dispatch).not.toHaveBeenCalled();
      expect(outbox.getSnapshot().messages).toEqual([]);
    } finally {
      outbox.dispose();
    }
  },
);

it("persists and sends messages through IndexedDB without Web Locks", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const session = controlledClientSession();
  session.change({ phase: "recovering" });
  const storage = createMessageOutboxStorage(browserMessageRecords());
  const acknowledgement = Promise.withResolvers<{ messageId: string; threadId: string }>();
  const dispatch = vi.fn(() => acknowledgement.promise);
  const outbox = createMessageOutbox({
    session,
    storage,
    dispatch,
    drafts: { restore: async () => "restored" },
  });
  try {
    const command = sendMessageCommand(createId("thread"), {
      body: "Stays on this device until the Host is ready",
      attachments: [],
      idempotencyKey: "no-locks",
    });
    await outbox.enqueue(command);
    const scope = session.connection.getSnapshot().scope!;
    expect((await storage.load(scope))[0]?.command).toEqual(command);
    expect(dispatch).not.toHaveBeenCalled();
    session.change({ phase: "ready", readyRevision: 2 });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce(), { timeout: 1_000 });
    acknowledgement.resolve({ messageId: "ack", threadId: "thread" });
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]), { timeout: 1_000 });
  } finally {
    acknowledgement.resolve({ messageId: "ack", threadId: "thread" });
    outbox.dispose();
  }
});

it("shows what waited before the Opensteer moved, and sends it only when asked", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const session = controlledClientSession();
  const home = session.connection.getSnapshot().scope!;
  const records = browserMessageRecords();
  const storage = createMessageOutboxStorage(records);
  const command = sendMessageCommand(createId("thread"), {
    body: "Written while the Opensteer moved",
    attachments: [],
    idempotencyKey: "in-the-pause",
  });
  await storage.put(
    home,
    {
      localId: "in-the-pause",
      command: command as StoredCommand,
      createdAt: new Date().toISOString(),
      order: 1,
      attempted: true,
      uncertain: true,
      phase: "waiting",
    },
    // A draft's own mark stands beside the messages in the same store.
    { consumedDraft: { key: "a draft", revision: "1" } },
  );
  expect(await records.keys!()).toHaveLength(2);
  const scope = {
    ...home,
    authorityKey: "the key after the move",
    loginId: clientLoginId("sign-in after the move"),
  };
  session.change({ scope, epoch: 2 });
  const dispatch = vi.fn(async () => ({ messageId: "ack", threadId: "thread" }));
  const outbox = createMessageOutbox({
    session,
    storage,
    dispatch,
    drafts: { restore: async () => "restored" },
  });
  try {
    await vi.waitFor(() =>
      expect(outbox.getSnapshot().messages).toMatchObject([
        { localId: "in-the-pause", phase: "rejected", rejection: { code: "unconfirmed" } },
      ]),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(await storage.load(home)).toEqual([]);
    await outbox.retry("in-the-pause");
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(command, scope);
  } finally {
    outbox.dispose();
  }
});

it("fences a paused dispatch in another window after a refusal is edited", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const a = controlledClientSession();
  const b = controlledClientSession();
  a.change({ phase: "recovering" });
  b.change({ phase: "recovering" });
  const first = createMessageOutboxStorage(browserMessageRecords());
  const other = createMessageOutboxStorage(browserMessageRecords());
  const held = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const second = {
    ...other,
    async claim(...args: Parameters<typeof other.claim>) {
      if (args[1].localId === "take-back") {
        held.resolve();
        await resume.promise;
      }
      return other.claim(...args);
    },
  };
  const acknowledgement = Promise.withResolvers<never>();
  const sentA = vi.fn(() => acknowledgement.promise);
  const sentB = vi.fn(async () => ({ messageId: "delivered", threadId: "thread" }));
  const drafts = { restore: async () => "restored" as const };
  const writer = createMessageOutbox({ session: a, storage: first, dispatch: sentA, drafts });
  const reader = createMessageOutbox({ session: b, storage: second, dispatch: sentB, drafts });
  try {
    const pending = sendMessageCommand(createId("thread"), {
      body: "Take this back",
      attachments: [],
      idempotencyKey: "take-back",
    });
    await writer.enqueue(pending);
    await reader.enqueue(pending);
    b.change({ phase: "ready", readyRevision: 2 });
    await vi.waitFor(() => expect(reader.getSnapshot().messages).toHaveLength(1), {
      timeout: 1000,
    });
    let paused = false;
    void held.promise.then(() => {
      paused = true;
    });
    await vi.waitFor(() => expect(paused).toBe(true), { timeout: 1000 });
    a.change({ phase: "ready", readyRevision: 2 });
    await vi.waitFor(() => expect(sentA).toHaveBeenCalledOnce(), { timeout: 1000 });
    acknowledgement.reject(
      new HostClientRequestError({
        code: "forbidden",
        status: 403,
        message: "Refused",
        retryable: false,
      }),
    );
    await vi.waitFor(() => expect(writer.getSnapshot().messages[0]?.phase).toBe("rejected"), {
      timeout: 1000,
    });
    await expect(writer.restoreDraft("take-back")).resolves.toBe("restored");
    resume.resolve();
    await expect(reader.enqueue(pending)).rejects.toThrow("removed");
    await reader.enqueue({ ...pending, idempotencyKey: "follows" });
    await vi.waitFor(() => expect(reader.getSnapshot().messages).toEqual([]), { timeout: 1000 });
    expect(sentB.mock.calls).toEqual([
      [expect.objectContaining({ idempotencyKey: "follows" }), b.connection.getSnapshot().scope],
    ]);
  } finally {
    resume.resolve();
    acknowledgement.resolve(undefined as never);
    writer.dispose();
    reader.dispose();
  }
});

it("allows a replay after lease expiry, while a delayed original still fences take-back", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const first = controlledClientSession();
  const second = controlledClientSession();
  const scope = {
    ...first.connection.getSnapshot().scope!,
    loginId: clientLoginId("outstanding-send"),
  };
  for (const session of [first, second]) session.change({ scope, phase: "recovering" });
  const firstReply = Promise.withResolvers<{ messageId: string; threadId: string }>();
  const secondReply = Promise.withResolvers<{ messageId: string; threadId: string }>();
  const sendA = vi.fn(() => firstReply.promise);
  const sendB = vi.fn(() => secondReply.promise);
  const restore = vi.fn(async () => "restored" as const);
  const firstStorage = createMessageOutboxStorage(browserMessageRecords());
  const otherStorage = createMessageOutboxStorage(browserMessageRecords());
  const a = createMessageOutbox({
    session: first,
    dispatch: sendA,
    drafts: { restore },
    storage: firstStorage,
  });
  const b = createMessageOutbox({
    session: second,
    dispatch: sendB,
    drafts: { restore },
    storage: otherStorage,
  });
  const message = sendMessageCommand(createId("thread"), {
    body: "Take this back",
    attachments: [],
    idempotencyKey: "outstanding-send",
  });
  const refusal = new HostClientRequestError({
    code: "forbidden",
    status: 403,
    message: "Refused",
    retryable: false,
  });
  try {
    await a.enqueue(message);
    await b.enqueue(message);
    first.change({ phase: "ready", readyRevision: 2 });
    await vi.waitFor(() => expect(sendA).toHaveBeenCalledOnce(), { timeout: 1000 });
    const lease = (await firstStorage.load(scope))[0]!.lease!;
    vi.spyOn(Date, "now").mockReturnValue(lease.expiresAt + 1);
    second.change({ phase: "ready", readyRevision: 2 });
    await vi.waitFor(() => expect(sendB).toHaveBeenCalledOnce(), { timeout: 1000 });
    secondReply.reject(refusal);
    await vi.waitFor(
      () => expect(b.getSnapshot().messages[0]?.rejection?.code).toBe("unconfirmed"),
      {
        timeout: 1000,
      },
    );
    second.change({ phase: "recovering" });

    await expect(b.restoreDraft(message.idempotencyKey)).resolves.toBe("sent");
    await expect(b.discard(message.idempotencyKey)).rejects.toMatchObject({
      failure: { reason: "message-unconfirmed" },
    });
    expect(restore).not.toHaveBeenCalled();
    expect(await firstStorage.load(scope)).toHaveLength(1);

    firstReply.resolve({ messageId: "confirmed-by-the-original", threadId: "thread" });
    await vi.waitFor(() => expect(a.getSnapshot().messages).toEqual([]), { timeout: 1000 });
    expect(await firstStorage.load(scope)).toEqual([]);
  } finally {
    firstReply.resolve({ messageId: "finished-a", threadId: "thread" });
    secondReply.resolve({ messageId: "finished-b", threadId: "thread" });
    a.dispose();
    b.dispose();
  }
});

it("keeps a shared take-back fenced when one window cannot restore its copy", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const first = controlledClientSession();
  const second = controlledClientSession();
  const scope = {
    ...first.connection.getSnapshot().scope!,
    loginId: clientLoginId("simultaneous-edit"),
  };
  for (const session of [first, second]) session.change({ scope, phase: "recovering" });
  const occupied = Promise.withResolvers<"occupied">();
  const restored = Promise.withResolvers<"restored">();
  const dispatch = vi.fn(async () => ({ messageId: "should-not-send", threadId: "thread" }));
  const outbox = (session: typeof first, restore: () => Promise<"occupied" | "restored">) =>
    createMessageOutbox({
      session,
      dispatch,
      drafts: { restore },
      storage: createMessageOutboxStorage(browserMessageRecords()),
    });
  const restoreA = vi.fn(() => occupied.promise);
  const restoreB = vi.fn(() => restored.promise);
  const a = outbox(first, restoreA);
  const b = outbox(second, restoreB);
  const pending = sendMessageCommand(createId("thread"), {
    body: "Restore this message",
    attachments: [],
    idempotencyKey: "shared-edit",
  });
  try {
    await a.enqueue(pending);
    await b.enqueue(pending);
    const editingA = a.restoreDraft(pending.idempotencyKey);
    await vi.waitFor(() => expect(restoreA).toHaveBeenCalledOnce(), { timeout: 1000 });
    const editingB = b.restoreDraft(pending.idempotencyKey).catch((error: unknown) => error);
    await vi.waitFor(() => expect(restoreB).toHaveBeenCalledOnce(), { timeout: 1000 });
    occupied.resolve("occupied");
    await expect(editingA).resolves.toBe("occupied");
    expect(a.getSnapshot().messages[0]?.phase).toBe("restoring");
    first.change({ phase: "ready", readyRevision: 2 });
    restored.resolve("restored");
    await expect(editingB).resolves.toBe("restored");
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    occupied.resolve("occupied");
    restored.resolve("restored");
    a.dispose();
    b.dispose();
  }
});

it("allocates distinct send order inside IndexedDB for two writers with the same snapshot", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", new EventTarget());
  const session = controlledClientSession();
  const scope = {
    ...session.connection.getSnapshot().scope!,
    loginId: clientLoginId("simultaneous-enqueue"),
  };
  const one = createMessageOutboxStorage(browserMessageRecords());
  const two = createMessageOutboxStorage(browserMessageRecords());
  const threadId = createId("thread");
  const row = (localId: string) => ({
    localId,
    order: 1,
    createdAt: new Date().toISOString(),
    attempted: false,
    phase: "waiting" as const,
    command: sendMessageCommand(threadId, {
      body: localId,
      attachments: [],
      idempotencyKey: localId,
    }) as StoredCommand,
  });
  await Promise.all([
    one.put(scope, row("z-first"), { append: true }),
    two.put(scope, row("a-next"), { append: true }),
  ]);
  expect((await one.load(scope)).map(({ localId, order }) => ({ localId, order }))).toEqual([
    { localId: "z-first", order: 1 },
    { localId: "a-next", order: 2 },
  ]);
});

it.each(["foreground", "recovery"] as const)(
  "reloads the committed queue on %s when the browser could not signal another window",
  async (wake) => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", {
      setItem: () => {
        throw new Error("denied");
      },
    });
    const session = controlledClientSession();
    session.change({
      scope: { ...session.connection.getSnapshot().scope!, loginId: clientLoginId(wake) },
    });
    const dispatch = vi.fn(async () => ({ messageId: "delivered", threadId: "thread" }));
    const reader = createMessageOutbox({
      session,
      dispatch,
      storage: createMessageOutboxStorage(browserMessageRecords()),
      drafts: { restore: async () => "restored" },
    });
    const scope = session.connection.getSnapshot().scope!;
    const writer = createMessageOutboxStorage(browserMessageRecords());
    try {
      await vi.waitFor(() => expect(reader.getSnapshot().loading).toBe(false), { timeout: 1000 });
      if (wake === "foreground") session.change({ visibility: "background" });
      else session.change({ phase: "recovering" });
      const command = sendMessageCommand(createId("thread"), {
        body: "Saved in another window",
        attachments: [],
        idempotencyKey: "missed-notice",
      });
      await writer.put(scope, {
        localId: command.idempotencyKey,
        command: command as StoredCommand,
        phase: "waiting",
        attempted: false,
        createdAt: new Date().toISOString(),
        order: 1,
      });
      expect(reader.getSnapshot().messages).toEqual([]);
      if (wake === "foreground") session.change({ visibility: "foreground" });
      else session.change({ phase: "ready", readyRevision: 2 });
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith(command, scope), {
        timeout: 1000,
      });
    } finally {
      reader.dispose();
    }
  },
);

it.each(["one malformed entry", "localStorage inaccessible"] as const)(
  "keeps the durable queue usable with %s",
  async (problem) => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 0 });
    const records = new Map<string, string>();
    const legacy = new Map<string, string>();
    if (problem === "localStorage inaccessible") {
      vi.stubGlobal(
        "localStorage",
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error("denied");
            },
          },
        ),
      );
    } else {
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => legacy.get(key) ?? null,
        removeItem: (key: string) => legacy.delete(key),
      });
    }
    try {
      await vi.advanceTimersByTimeAsync(0);
      const scope = client.connection.getSnapshot().scope!;
      const command = sendMessageCommand(createId("thread"), {
        body: "Legacy",
        attachments: [],
        idempotencyKey: "legacy",
      });
      if (problem === "one malformed entry") {
        const prefix = `opensteer:pending-send:v1:${scope.deploymentId}:${scope.viewerId}:`;
        legacy.set(prefix + createId("thread"), "{ invalid");
        legacy.set(prefix + command.threadId, JSON.stringify(command));
        for (const key of legacy.keys())
          Object.defineProperty(globalThis.localStorage, key, {
            enumerable: true,
            configurable: true,
          });
        globalThis.localStorage.removeItem = (key: string) => {
          legacy.delete(key);
          Reflect.deleteProperty(globalThis.localStorage, key);
        };
      }
      client.connection.stop();
      initializeBrowserMessageOutbox(client, {
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => {
          records.set(key, value);
        },
        remove: async (key) => {
          records.delete(key);
        },
      });
      const outbox = hostMessageOutbox(client)!;
      await vi.advanceTimersByTimeAsync(0);
      expect(outbox.getSnapshot().issue).toBeNull();
      if (problem === "one malformed entry")
        expect(outbox.getSnapshot().messages).toMatchObject([
          { localId: "legacy", phase: "rejected" },
        ]);
      const draft = sendMessageCommand(createId("thread"), {
        body: "New",
        attachments: [],
        idempotencyKey: "new",
      });
      await expect(outbox.enqueue(draft)).resolves.toBe("new");
    } finally {
      disposeMessageOutbox(client);
      client.dispose();
    }
  },
);

function memoryStorage(): DraftStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (key) => void entries.delete(key),
    setItem: (key, value) => void entries.set(key, value),
  };
}

describe("Edit's hand-back to the composer draft", () => {
  it("puts the whole message above a draft already there, and is idempotent", () => {
    const storage = memoryStorage();
    const drafts = createComposerDraftStore(() => storage);
    const scope = {
      authorityKey: "host",
      deploymentId: "deployment",
      viewerId: "viewer",
      loginId: clientLoginId("login"),
    };
    const threadId = createId("thread");
    const key = composerDraftKey(
      { deploymentId: "deployment", userId: "viewer" },
      { kind: "thread", threadId },
    );
    drafts.update(key, { text: "Newer draft" });
    const file = {
      artifactId: createId("attachment"),
      mediaType: "application/pdf",
      name: "agenda.pdf",
      sizeBytes: 2048,
      type: "artifact" as const,
    };
    const quotedMessageId = createId("message");
    const environmentId = createId("environment");
    const execution = {
      accessMode: "approval-required" as const,
      harnessInstanceId: createId("harnessInstance"),
      modelSelection: ModelSelectionSchema.parse({
        modelId: "muse",
        options: {},
        providerId: "meta",
      }),
    };
    const entry = {
      localId: "queued",
      command: {
        content: [{ text: "Queued words", type: "text" as const }, file],
        delivery: "queue" as const,
        idempotencyKey: "queued",
        freshContext: true,
        quotedMessageId,
        threadId,
        execution,
        type: "thread.sendMessage" as const,
      },
      createdAt: new Date().toISOString(),
      order: 1,
      attempted: false,
      phase: "waiting" as const,
    };
    drafts.update(key, {
      quote: { messageId: createId("message"), attribution: "Other", excerpt: "Other" },
    });
    expect(restoreComposerDraft(drafts, scope, entry, environmentId)).toBe("occupied");
    expect(drafts.read(key)?.text).toBe("Newer draft");
    drafts.update(key, { quote: null });
    expect(restoreComposerDraft(drafts, scope, entry, environmentId)).toBe("restored");
    expect(restoreComposerDraft(drafts, scope, entry, environmentId)).toBe("restored");
    expect(drafts.read(key)).toMatchObject({
      files: [{ part: file }],
      quote: { messageId: quotedMessageId },
      text: "Queued words\n\nNewer draft",
      // The AI it was sent with is its draft's pick again, on the computer the task runs on.
      pick: {
        freshContext: true,
        accessMode: "approval-required",
        selection: {
          environmentId,
          harnessInstanceId: execution.harnessInstanceId,
          modelSelection: execution.modelSelection,
        },
      },
    });
  });
});
