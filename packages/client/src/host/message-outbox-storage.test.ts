import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { expect, it } from "vitest";
import { createId } from "@opensteer/core";
import { createMessageOutboxStorage, messageStorageFingerprint } from "./message-outbox-storage.js";
import { clientLoginId, clientScopeKey } from "../connections/connection-controller.js";
import { controlledClientSession } from "../test-support/client-connection.js";
import type { StoredMessage } from "./message-outbox.js";

it("isolates durable records by login and rejects corrupt or mismatched commands", async () => {
  const records = new Map<string, string>();
  const storage = createMessageOutboxStorage({
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => {
      records.set(key, value);
    },
    remove: async (key) => {
      records.delete(key);
    },
  });
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const entry: StoredMessage = {
    localId: "frozen-key",
    command: {
      type: "thread.sendMessage",
      threadId: createId("thread"),
      idempotencyKey: "frozen-key",
      content: [{ type: "text", text: "Private words" }],
      delivery: "queue",
    },
    createdAt: new Date().toISOString(),
    order: 1,
    attempted: false,
    phase: "waiting",
  };
  await storage.put(scope, entry);
  expect(await storage.load(scope)).toEqual([entry]);
  expect(await storage.load({ ...scope, loginId: clientLoginId("new-login") })).toEqual([]);
  const [key, raw] = [...records.entries()][0]!;
  const corrupted = JSON.parse(raw) as { entries: { localId: string }[] };
  corrupted.entries[0]!.localId = "different-key";
  records.set(key, JSON.stringify(corrupted));
  await expect(storage.load(scope)).rejects.toThrow();
  records.set(key, "{ interrupted write");
  await expect(storage.load(scope)).rejects.toThrow();
});

it("replays old claims as uncertain and drops their permanent owners", async () => {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const id = globalThis.crypto.randomUUID();
  const threadId = createId("thread");
  let raw = JSON.stringify({
    version: 1,
    scope: clientScopeKey(scope),
    entries: [
      {
        localId: "old-claim",
        command: {
          type: "thread.sendMessage",
          threadId,
          idempotencyKey: "old-claim",
          content: [{ type: "text", text: "Held across upgrade" }],
        },
        createdAt: new Date().toISOString(),
        order: 1,
        attempted: true,
        phase: "sending",
        attemptId: id,
        inFlight: [id],
      },
    ],
  });
  const storage = createMessageOutboxStorage({
    read: async () => raw,
    write: async (_key, value) => {
      raw = value;
    },
    remove: async () => {},
  });
  const [waiting] = await storage.load(scope);
  expect(waiting).toMatchObject({ phase: "waiting", attempted: true, uncertain: true });
  const claim = await storage.claim(
    scope,
    waiting!,
    globalThis.crypto.randomUUID(),
    100,
    undefined,
    () => true,
  );
  await claim!.settle({ code: "rejected" });
  expect(await storage.load(scope)).toMatchObject([
    { phase: "rejected", rejection: { code: "unconfirmed" } },
  ]);
  expect(raw).not.toContain(id);
});

it("keeps concurrent windows' writes and enforces the thread bound atomically", async () => {
  const records = new Map<string, string>(),
    queue = new MutationQueue();
  const port = {
    read: async (key: string) => records.get(key) ?? null,
    write: async (key: string, value: string) => {
      records.set(key, value);
    },
    remove: async (key: string) => {
      records.delete(key);
    },
    mutate: (key: string, edit: (raw: string | null) => string | null) =>
      queue.run(async () => {
        const value = edit(records.get(key) ?? null);
        if (value === null) records.delete(key);
        else records.set(key, value);
      }),
  };
  const first = createMessageOutboxStorage(port),
    second = createMessageOutboxStorage(port);
  const scope = controlledClientSession().connection.getSnapshot().scope!,
    threadId = createId("thread");
  const entry = (index: number): StoredMessage => ({
    localId: `key-${index}`,
    command: {
      type: "thread.sendMessage",
      threadId,
      idempotencyKey: `key-${index}`,
      content: [{ type: "text", text: String(index) }],
      delivery: "auto",
    },
    createdAt: new Date().toISOString(),
    order: index,
    attempted: false,
    phase: "waiting",
  });
  const results = await Promise.allSettled(
    Array.from({ length: 21 }, (_, i) => (i % 2 ? first : second).put(scope, entry(i))),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(20);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const saved = await first.load(scope);
  expect(saved).toHaveLength(20);
  expect(new Set(saved.map((entry) => entry.localId)).size).toBe(20);
});

it("finds a waiting or refused message's copies where the device keeps them now", async () => {
  const records = new Map<string, string>();
  const port = {
    read: async (key: string) => records.get(key) ?? null,
    write: async (key: string, value: string) => void records.set(key, value),
    remove: async (key: string) => void records.delete(key),
  };
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const message = (key: string, patch: Partial<StoredMessage> = {}): StoredMessage => ({
    localId: key,
    command: {
      type: "thread.sendMessage",
      threadId: createId("thread"),
      delivery: "queue",
      idempotencyKey: key,
      content: [{ type: "text", text: key }],
    },
    createdAt: "2026-12-23T12:00:00.000Z",
    order: 1,
    phase: "waiting",
    attempted: false,
    localAttachmentUris: [`file:///old/${key}`, null],
    ...patch,
  });
  const before = createMessageOutboxStorage(port);
  await before.put(scope, message("waiting"));
  await before.put(
    scope,
    message("refused", { attempted: true, phase: "rejected", rejection: { code: "rejected" } }),
  );
  const after = createMessageOutboxStorage(port, (uri) => uri.replace("/old/", "/new/"));
  const rows = await after.load(scope);
  expect(rows.map(({ localAttachmentUris }) => localAttachmentUris)).toEqual([
    ["file:///new/refused", null],
    ["file:///new/waiting", null],
  ]);
  // What was read is still the row on disk, so Edit and Delete still find it.
  const refused = rows[0]!;
  expect(await after.replace(scope, refused, { ...refused, phase: "restoring" })).toBe(true);
});

it("counts unreadable entries and preserves them when a readable neighbour is sent", async () => {
  const scope = controlledClientSession().connection.getSnapshot().scope!;
  const broken = { localId: "other", command: { type: "unavailable" }, extra: [1, "keep"] };
  const reply: StoredMessage = {
    localId: "reply",
    command: {
      type: "thread.sendMessage",
      threadId: createId("thread"),
      idempotencyKey: "reply",
      delivery: "queue",
      content: [{ type: "text", text: "hello" }],
    },
    createdAt: new Date().toISOString(),
    order: 2,
    attempted: false,
    phase: "waiting",
  };
  const key = `message-outbox-v1-${messageStorageFingerprint(clientScopeKey(scope)!)}`;
  let raw = JSON.stringify({ version: 1, scope: clientScopeKey(scope), entries: [broken, reply] });
  const storage = createMessageOutboxStorage({
    read: async () => raw,
    write: async (_, value) => {
      raw = value;
    },
    remove: async () => {
      raw = "";
    },
    keys: async () => [key],
  });
  expect.soft(await storage.count!({ only: scope.deploymentId })).toBe(2);
  expect(await storage.load(scope)).toEqual([reply]);
  const claim = await storage.claim(
    scope,
    reply,
    crypto.randomUUID(),
    30000,
    undefined,
    () => true,
  );
  expect(claim).not.toBeNull();
  await storage.remove(scope, reply.localId);
  expect(JSON.parse(raw).entries).toEqual([broken]);
  expect(await storage.count!({ only: scope.deploymentId })).toBe(1);
});
