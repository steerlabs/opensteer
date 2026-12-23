import assert from "node:assert/strict";
import { clientLoginId, ClientOperationError, clientScopeKey } from "@opensteer/client/connections";
import {
  createMessageOutbox,
  createMessageOutboxStorage,
  draftSendKey,
  type MessageOutboxStorage,
  type MessageRecordStorage,
  type OutboxCommand,
  type PendingSendCommand,
  type PendingStartCommand,
  type StoredCommand,
  type StoredMessage,
} from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { createId, ModelSelectionSchema } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { createComposerDraftStore } from "../components/composer-drafts.js";

function disk() {
  const records = new Map<string, string>();
  let interrupted = false;
  let diskFailures = 0;
  const port = {
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => void records.set(key, value),
    remove: async (key) => void records.delete(key),
    mutate: async (key, change) => {
      const before = records.get(key) ?? null;
      const value = change(before);
      if (interrupted && value !== before) {
        interrupted = false;
        diskFailures++;
        throw new Error("injected disk failure");
      }
      if (value === null) records.delete(key);
      else records.set(key, value);
    },
  } satisfies MessageRecordStorage;
  return {
    records,
    port,
    get diskFailures() {
      return diskFailures;
    },
    interrupt: (value: boolean) => {
      interrupted = value;
    },
  };
}

function draftDisk() {
  const contents = new Map<string, string>();
  return {
    getItem: (key: string) => contents.get(key) ?? null,
    key: (index: number) => [...contents.keys()][index] ?? null,
    get length() {
      return contents.size;
    },
    removeItem: (key: string) => void contents.delete(key),
    setItem: (key: string, raw: string) => void contents.set(key, raw),
  };
}

const scope = controlledClientSession().connection.getSnapshot().scope!;
const threadId = createId("thread");
const message = (key: string, text = key): PendingSendCommand => ({
  type: "thread.sendMessage",
  threadId,
  idempotencyKey: key,
  delivery: "queue",
  content: [{ type: "text", text }],
});
const refused = () =>
  new ClientOperationError("Refused", "blocked", {
    kind: "rejection",
    provenance: "host",
    retryable: false,
  });

afterEach(() => vi.useRealTimers());

it("settles an orphaned claim on reopen when the replay is refused", async () => {
  vi.useFakeTimers();
  const { port } = disk();
  const session = controlledClientSession();
  const accepted = new Map<string, string>();
  const outbox = (dispatch: Parameters<typeof createMessageOutbox>[0]["dispatch"]) =>
    createMessageOutbox({
      session,
      storage: createMessageOutboxStorage(port),
      drafts: { restore: async () => "restored" },
      dispatch,
    });
  const interrupted = Promise.withResolvers<{ messageId: string; threadId: string }>();
  const first = outbox(() => interrupted.promise);
  await first.enqueue(message("abandoned"));
  await first.enqueue(message("next"));
  await vi.advanceTimersByTimeAsync(0);
  expect(first.getSnapshot().messages[0]?.phase).toBe("sending");
  first.dispose();

  const second = outbox(async ({ idempotencyKey }) => {
    const prior = accepted.get(idempotencyKey);
    if (prior) return { messageId: prior, threadId };
    if (idempotencyKey === "abandoned") throw refused();
    const messageId = "host-" + idempotencyKey;
    accepted.set(idempotencyKey, messageId);
    return { messageId, threadId };
  });
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(second.getSnapshot().messages[0]).toMatchObject({
      localId: "abandoned",
      phase: "rejected",
      rejection: { code: "unconfirmed" },
    });
    await expect(second.restoreDraft("abandoned")).resolves.toBe("sent");
    await second.removeLocalCopy("abandoned");
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted.has("next")).toBe(true);
  } finally {
    second.dispose();
  }
});

const draftKey = "opensteer:composer-draft:v1:deployment:viewer:task:home";
const taskStart = (key: string, text: string): PendingStartCommand => ({
  type: "thread.start",
  idempotencyKey: key,
  environmentId: createId("environment"),
  execution: {
    accessMode: "auto",
    harnessInstanceId: createId("harnessInstance"),
    modelSelection: ModelSelectionSchema.parse({
      modelId: "claude",
      options: {},
      providerId: "anthropic",
    }),
  },
  content: [{ type: "text", text }],
});

const otherScope = { ...scope, loginId: clientLoginId("replacement") };
const accounts = [scope, otherScope] as const;
const epoch = Date.UTC(2026, 0, 1);
const holdMs = 100;
type Claim = NonNullable<Awaited<ReturnType<MessageOutboxStorage["claim"]>>>;

function randomInt(seed: number) {
  let state = seed;
  return (max: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % Math.max(1, max);
  };
}

function queued(command: OutboxCommand): StoredMessage {
  return {
    localId: command.idempotencyKey,
    command: command as StoredCommand,
    createdAt: new Date(epoch).toISOString(),
    order: 0,
    attempted: false,
    phase: "waiting",
  };
}

/**
 * Drive the actual durable transitions directly so several thousand schedules
 * need no real timers. The tests above exercise the app-lifetime scheduler and
 * composer retry through the two reported crash boundaries.
 */
async function runSeed(seed: number, clock: { now: number }) {
  const choose = randomInt(seed);
  const database = disk();
  const drafts = draftDisk();
  const window = (login = 0) => ({
    login,
    online: true,
    closed: false,
    storage: createMessageOutboxStorage(database.port),
    draft: createComposerDraftStore(() => drafts),
  });
  type Window = ReturnType<typeof window>;
  const windows = Array.from({ length: 2 + choose(2) }, () => window());
  const store = createMessageOutboxStorage(database.port);
  const owned = new Map<string, { login: number; command: OutboxCommand }>();
  const accepted = new Map<string, OutboxCommand>();
  const attempts: { owner: Window; login: number; claim: Claim; sent: boolean }[] = [];
  const removed = new Set<string>();
  const takenBack = new Set<string>();
  const returned = new Map<string, OutboxCommand>();
  const trace: string[] = [];
  const visible: (readonly StoredMessage[])[] = [[], []];
  let sequence = 0;

  const add = async (owner: Window, command: PendingSendCommand, legacy = false) => {
    const row = queued(command);
    const saved = await owner.storage.put(
      accounts[owner.login]!,
      legacy
        ? { ...row, attempted: true, phase: "rejected", rejection: { code: "unconfirmed" } }
        : row,
      legacy ? { migrated: true } : { append: true },
    );
    if (saved) owned.set(row.localId, { login: owner.login, command });
  };

  const acquire = async (owner: Window, row: StoredMessage) => {
    const login = owner.login;
    const ownerScope = accounts[login]!;
    const claim = await owner.storage.claim(
      ownerScope,
      row,
      globalThis.crypto.randomUUID(),
      holdMs,
      choose(2) === 0 ? true : undefined,
      () => !owner.closed && owner.online && owner.login === login,
    );
    if (claim) {
      assert.equal(claim.row.lease?.expiresAt, clock.now + holdMs);
      if (row.attempted) assert.equal(claim.row.inTranscript, row.inTranscript);
      attempts.push({ owner, login, claim, sent: false });
    }
  };

  const startRequest = async (attempt: (typeof attempts)[number]) => {
    const { owner, claim, login } = attempt;
    if (attempt.sent || owner.closed || !owner.online || owner.login !== login) return;
    if (claim.row.lease!.expiresAt <= clock.now) return;
    const row = (await owner.storage.load(accounts[login]!)).find(
      (row) => row.localId === claim.row.localId,
    );
    if (!row) {
      assert(accepted.has(claim.row.localId));
      return;
    }
    assert.equal(row.lease?.id, claim.row.lease?.id);
    assert.deepEqual(row.command, claim.row.command);
    assert.equal(owned.get(row.localId)?.login, login);
    assert(!takenBack.has(row.localId));
    attempt.sent = true;
  };

  const reply = async (attempt: (typeof attempts)[number], outcome: "ack" | "lost" | "refuse") => {
    if (!attempt.sent) return;
    const { row } = attempt.claim;
    const ownerScope = accounts[attempt.login]!;
    if (outcome === "ack" || outcome === "lost") {
      assert(!takenBack.has(row.localId), "a taken-back request reached the Host");
      const prior = accepted.get(row.localId);
      if (prior) assert.deepEqual(prior, row.command);
      else accepted.set(row.localId, row.command);
    }
    if (!attempt.owner.closed) {
      if (outcome === "ack" || (outcome === "refuse" && accepted.has(row.localId)))
        await attempt.owner.storage.remove(ownerScope, row.localId);
      else await attempt.claim.settle(outcome === "refuse" ? { code: "rejected" } : "uncertain");
    }
  };

  const edit = async (owner: Window, row: StoredMessage, cleanup: boolean) => {
    const canEdit =
      !row.lease &&
      (row.phase === "restoring" ||
        (row.phase === "waiting" && !row.attempted) ||
        (row.phase === "rejected" && row.rejection?.code === "rejected"));
    if (!canEdit) return;
    const ownerScope = accounts[owner.login]!;
    const restore = { ...row, phase: "restoring" as const };
    if (!(await owner.storage.replace(ownerScope, row, restore))) return;
    assert(!accepted.has(row.localId), "take-back succeeded after Host admission");
    assert(
      !attempts.some((attempt) => attempt.sent && attempt.claim.row.localId === row.localId),
      "take-back succeeded with a request still in transit",
    );
    if (!cleanup) return; // The renderer closed before the draft write.
    returned.set(row.localId, row.command);
    takenBack.add(row.localId);
    await owner.storage.replace(ownerScope, restore, null, true);
  };

  /** A new task sent from Home: one durable command, then the draft it came from is let go. */
  const start = async (owner: Window, keepReceipt: boolean) => {
    const draft = owner.draft.read(draftKey);
    if (!draft?.text || !owner.online) return;
    const { login } = owner;
    const ownerScope = accounts[login]!;
    const scopeKey = clientScopeKey(ownerScope)!;
    const revision = draft.revision!;
    if (draft.replyScope !== undefined && draft.replyScope !== scopeKey) {
      assert.throws(() => owner.draft.bindSend(draftKey, scopeKey, revision));
      return;
    }
    const command = taskStart(draftSendKey(ownerScope, draftKey, revision), draft.text);
    const row = await owner.storage.put(ownerScope, queued(command), {
      handoff: true,
      append: true,
      assertCurrent: () => owner.draft.bindSend(draftKey, scopeKey, revision),
    });
    if (row) owned.set(row.localId, { login, command });
    if (keepReceipt) return; // It is durable and the composer never heard back.
    assert(owner.draft.clear(draftKey));
    // Its receipt only saves space, so failing to drop it changes nothing.
    await owner.storage.forgetHandoff?.(ownerScope, command.idempotencyKey).catch(() => {});
  };

  const verify = async () => {
    const rows = new Map<string, StoredMessage>();
    for (const [login, identity] of accounts.entries()) {
      const entries = await store.load(identity);
      visible[login] = entries;
      for (const row of entries) {
        assert.equal(owned.get(row.localId)?.login, login);
        assert.deepEqual(owned.get(row.localId)?.command, row.command);
        assert(!rows.has(row.localId), "a message crossed logins");
        if (row.lease) assert(Number.isFinite(row.lease.expiresAt));
        if (takenBack.has(row.localId)) assert.equal(row.phase, "restoring");
        rows.set(row.localId, row);
      }
    }
    for (const [key, { command }] of owned) {
      const held = rows.get(key)?.command ?? accepted.get(key) ?? returned.get(key);
      if (!removed.has(key)) assert.deepEqual(held, command, "durable content was lost");
      if (takenBack.has(key)) assert(!accepted.has(key));
    }
  };

  try {
    clock.now = epoch;
    let legacy: PendingSendCommand | undefined;
    const actions = [
      "enqueue",
      "claim",
      "send",
      "reply",
      "clock",
      "close",
      "login",
      "take-back",
      "discard",
      "observe",
      "legacy",
      "edit-home",
      "start",
      "offline",
    ] as const;
    for (let step = 0; step < 26; step++) {
      const index = choose(windows.length);
      const owner = windows[index]!;
      const action = actions[choose(actions.length)]!;
      trace.push(`${index}/${owner.login}:${action}`);
      const ownerScope = accounts[owner.login]!;
      const rows = visible[owner.login]!;
      const candidate = rows[choose(rows.length)];
      const attempt = attempts[choose(attempts.length)];
      const diskFailures = database.diskFailures;
      const draftText = action === "start" ? owner.draft.read(draftKey)?.text : undefined;
      database.interrupt(choose(8) === 0);
      try {
        switch (action) {
          case "enqueue":
            await add(owner, message("message-" + ++sequence));
            break;
          case "claim":
            if (candidate) await acquire(owner, candidate);
            break;
          case "send":
            if (attempt) await startRequest(attempt);
            break;
          case "reply":
            if (attempt) {
              const at = attempts.indexOf(attempt);
              await reply(attempt, (["ack", "lost", "refuse"] as const)[choose(3)]!);
              attempts.splice(at, 1);
            }
            break;
          case "clock":
            clock.now += holdMs * (1 + choose(4));
            break;
          case "close":
            owner.closed = true;
            windows[index] = window(owner.login);
            break;
          case "login":
            owner.login = 1 - owner.login;
            break;
          case "take-back":
            if (candidate) await edit(owner, candidate, choose(3) !== 0);
            break;
          case "discard":
            if (
              candidate &&
              ((candidate.phase === "waiting" && !candidate.attempted) ||
                candidate.phase === "rejected")
            ) {
              if (await owner.storage.replace(ownerScope, candidate, null, true)) {
                removed.add(candidate.localId);
                if (candidate.rejection?.code !== "unconfirmed") takenBack.add(candidate.localId);
              }
            }
            break;
          case "observe":
            if (candidate && accepted.has(candidate.localId))
              await owner.storage.remove(ownerScope, candidate.localId);
            break;
          case "legacy":
            if (!legacy) {
              legacy = message("legacy-" + ++sequence);
              await add(owner, legacy, true);
            }
            break;
          case "edit-home": {
            const existing = owner.draft.read(draftKey);
            if (!existing?.replyScope || existing.replyScope === clientScopeKey(ownerScope)) {
              const text = choose(3) === 0 ? "" : `Draft revision ${++sequence}`;
              assert(owner.draft.update(draftKey, { text }));
              assert.equal(owner.draft.read(draftKey)?.text ?? "", text);
            }
            break;
          }
          case "start":
            await start(owner, choose(2) === 0);
            break;
          case "offline":
            owner.online = !owner.online;
            break;
        }
      } catch (error) {
        if (
          !(error instanceof Error) ||
          database.diskFailures === diskFailures ||
          (error.message !== "injected disk failure" &&
            error.message !== "Message storage is unavailable.")
        )
          throw error;
        if (action === "start") assert.equal(owner.draft.read(draftKey)?.text, draftText);
      } finally {
        database.interrupt(false);
      }
      await verify();
    }

    // Give every outstanding state an exit once storage, the clock and the Host cooperate.
    for (const [login, identity] of accounts.entries()) {
      const reopened = window(login);
      if (reopened.draft.read(draftKey)?.replyScope === clientScopeKey(identity)) {
        await start(reopened, false);
        assert.equal(reopened.draft.read(draftKey), null);
      }
      const rows = await store.load(identity);
      for (const row of rows) {
        if (row.phase === "restoring") await edit(reopened, row, true);
      }
      for (const row of rows) {
        if (row.phase === "restoring") continue;
        clock.now += holdMs + 1;
        if (accepted.has(row.localId)) {
          await store.remove(identity, row.localId);
        } else if (row.rejection?.code === "rejected") {
          await edit(reopened, row, true);
        } else {
          const candidate =
            row.rejection?.code === "unconfirmed"
              ? {
                  ...row,
                  phase: "waiting" as const,
                  rejection: undefined,
                  uncertain: true as const,
                }
              : row;
          if (candidate !== row) assert(await store.replace(identity, row, candidate));
          await acquire(reopened, candidate);
          const attempt = attempts.pop()!;
          assert.equal(attempt.claim.row.localId, row.localId);
          await startRequest(attempt);
          await reply(attempt, "ack");
        }
        await verify();
      }
      assert.deepEqual(await store.load(identity), []);
    }
  } catch (error) {
    throw new Error(
      `Outbox model seed ${seed}. Replay with OPENSTEER_OUTBOX_MODEL_SEED=${seed}.\n${trace.join(" ")}`,
      { cause: error },
    );
  }
}

const replay = process.env.OPENSTEER_OUTBOX_MODEL_SEED;
const batches =
  replay === undefined
    ? Array.from({ length: 32 }, (_, batch) => ({ first: batch * 64 + 1, last: (batch + 1) * 64 }))
    : [{ first: Number(replay), last: Number(replay) }];

it.each(batches)(
  "keeps durable message and draft invariants (seeds $first–$last)",
  async ({ first, last }) => {
    const clock = { now: epoch };
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    try {
      for (let seed = first; seed <= last; seed++) await runSeed(seed, clock);
    } finally {
      now.mockRestore();
    }
  },
);
