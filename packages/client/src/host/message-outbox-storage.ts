import { ClientOperationError } from "../connections/operation-error.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { ThreadFolderSchema } from "@opensteer/core";
import { hostApi } from "@opensteer/protocol";
import {
  clientLoginId,
  clientScopeKey,
  type ClientLoginId,
  type ClientScope,
} from "../connections/connection-controller.js";
import { isOutboxCommand, outboxLane, type OutboxCommand } from "./pending-send.js";
import {
  compareOutboxOrder,
  matchesOutboxScope,
  sameStoredMessage,
  type ClearedOutboxMessage,
  type MessageOutbox,
  type MessageOutboxScope,
  type MessageOutboxReview,
  type MessageOutboxStorage,
  type ConsumedDraftRevision,
  type MessageOutboxWrite,
  type KeptElsewhere,
  type StoredMessage,
} from "./message-outbox.js";

// A saved task can name a folder that a new task can no longer choose. Check
// everything else against the dispatch schema and keep the person's choice for Edit.
export const storedOutboxCommandSchema = z.union([
  hostApi["commands.dispatch"].payload.refine(isOutboxCommand),
  z
    .looseObject({ type: z.literal("thread.start"), folder: ThreadFolderSchema })
    .transform(({ folder, ...start }, ctx) => {
      const parsed = hostApi["commands.dispatch"].payload.safeParse(start);
      if (!parsed.success || parsed.data.type !== "thread.start") {
        ctx.addIssue({ code: "custom", message: "Invalid saved task." });
        return z.NEVER;
      }
      return { ...parsed.data, folder };
    }),
]);

const entrySchema = z
  .object({
    localId: z.string().min(1).max(255),
    command: storedOutboxCommandSchema,
    createdAt: z.string().min(1).max(40),
    signIn: z.string().min(1).max(255).transform(clientLoginId).optional(),
    order: z.number().int().safe(),
    attempted: z.boolean(),
    attemptId: z.uuid().optional(),
    inFlight: z.array(z.uuid()).optional(),
    lease: z.object({ id: z.uuid(), expiresAt: z.number().int().safe() }).optional(),
    uncertain: z.literal(true).optional(),
    migrated: z.literal(true).optional(),
    inTranscript: z.literal(true).optional(),
    phase: z.enum(["waiting", "sending", "rejected", "restoring"]),
    localAttachmentUris: z.array(z.string().min(1).max(2048).nullable()).max(20).optional(),
    rejection: z
      .object({ code: z.enum(["rejected", "unconfirmed"]), reason: z.string().max(255).optional() })
      .optional(),
  })
  .refine(
    (entry) =>
      entry.localId === entry.command.idempotencyKey &&
      (entry.phase !== "rejected" || entry.rejection !== undefined) &&
      (entry.phase !== "sending" || entry.attempted),
  );
const recordSchema = z.object({
  version: z.literal(1),
  scope: z.string(),
  entries: z.array(z.unknown()).max(96),
  takenBack: z.array(z.string().length(64)).optional(),
  migrated: z.array(z.string().min(1).max(255)).optional(),
  // Earlier versions kept a hash of the payload beside the key.
  handoffs: z
    .array(
      z.union([
        z.string().min(1).max(255),
        z
          .tuple([z.string().min(1).max(255), z.string().length(64)])
          .transform(([localId]) => localId),
      ]),
    )
    .optional(),
});

const placeSchema = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string().nullable(),
]);
/** The place a record says it was written for: the reverse of `clientScopeKey`. */
function recordPlace(raw: string): ClientScope {
  const { scope } = z.object({ scope: z.string() }).parse(JSON.parse(raw));
  const [authorityKey, deploymentId, viewerId, loginId, accountLoginId] = placeSchema.parse(
    JSON.parse(scope),
  );
  return {
    authorityKey,
    deploymentId,
    viewerId,
    loginId: loginId as ClientLoginId,
    ...(accountLoginId === null ? {} : { accountLoginId }),
  };
}
/**
 * Whether two places of one Opensteer have different keys, so that it moved in between. An address
 * says nothing about the key behind it, so an address and a key prove no move.
 */
function moved(before: ClientScope, now: ClientScope): boolean {
  return before.authorityKey !== now.authorityKey && named(before) === named(now);
}
const named = ({ authorityKey }: ClientScope) => authorityKey.startsWith("[");
/**
 * Whether this very sign-in kept something under the bare address, before it knew the key behind it.
 * A sign-in is one Opensteer's own, so that is the same place under another name. Only in this
 * direction: two windows that know the place differently must not take it from each other in turn.
 */
function sameSignIn(before: ClientScope, now: ClientScope): boolean {
  return (
    !named(before) &&
    named(now) &&
    before.loginId === now.loginId &&
    before.accountLoginId === now.accountLoginId
  );
}

export interface MessageRecordStorage {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** The names of everything kept here, to find what waited before the Opensteer moved. */
  keys?(): Promise<readonly string[]>;
  exclusive?<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** A supplied draft revision needs to commit with the outbox record. */
  mutate?(
    key: string,
    change: (raw: string | null) => string | null,
    consumedDraft?: ConsumedDraftRevision,
  ): Promise<void>;
  subscribe?(listener: () => void): () => void;
}
export function changedTaskDraft(
  reason: "draft-changed" | "draft-superseded" = "draft-changed",
): ClientOperationError {
  return new ClientOperationError("The saved draft changed.", "blocked", {
    kind: "local",
    reason,
    retryable: false,
  });
}

export function assertDraftLogin(owner: string | undefined, login: string): void {
  if (owner !== undefined && owner !== login)
    throw new ClientOperationError("This saved draft belongs to another sign-in.", "blocked", {
      kind: "local",
      reason: "draft-previous-login",
      retryable: false,
    });
}

export function messageStorageFingerprint(value: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(value)));
}

/** The key of what one saved draft revision sends: a reply by its task, a new task by its draft. */
export function draftSendKey(scope: ClientScope, target: string, revision: string): string {
  const key = messageStorageFingerprint(JSON.stringify([clientScopeKey(scope), target, revision]));
  return `message:draft:${key}`;
}

/** A saved revision is the send intent. Its receipt survives until the editor consumes it. */
export function enqueueDraft(
  outbox: MessageOutbox,
  scope: ClientScope,
  command: OutboxCommand,
  draft: {
    /** What the revision was written in: the task's id, or a new task's draft. */
    readonly target: string;
    readonly revision: string;
    readonly assertCurrent: () => void;
    readonly draftKey?: string;
    readonly bindDraft?: () => Promise<void>;
    readonly localAttachmentUris?: readonly (string | null)[];
  },
): Promise<string> {
  return outbox.enqueue(
    { ...command, idempotencyKey: draftSendKey(scope, draft.target, draft.revision) },
    {
      handoff: true,
      expectedLogin: scope,
      assertCurrent: draft.assertCurrent,
      ...(draft.draftKey
        ? { consumedDraft: { key: draft.draftKey, revision: draft.revision } }
        : {}),
      ...(draft.bindDraft ? { bindDraft: draft.bindDraft } : {}),
      ...(draft.localAttachmentUris ? { localAttachmentUris: draft.localAttachmentUris } : {}),
    },
  );
}

export function createMessageOutboxStorage(
  records: MessageRecordStorage,
  /** Where a private copy saved under this address is now, on a device that moves its files. */
  currentCopy: (saved: string) => string = (saved) => saved,
): MessageOutboxStorage {
  const keyPrefix = "message-outbox-v1-";
  const key = (scope: ClientScope) =>
    `${keyPrefix}${messageStorageFingerprint(clientScopeKey(scope)!)}`;
  const maxBytes = 10 * 1024 * 1024;
  const exceeds = (value: string, limit: number) =>
    new TextEncoder().encode(value).byteLength > limit;
  let writes: Promise<void> = Promise.resolve();
  type Record = {
    entries: StoredMessage[];
    originals: Map<StoredMessage, unknown>;
    unreadable: { index: number; value: unknown }[];
    migrated?: string[] | undefined;
    handoffs?: string[] | undefined;
    takenBack?: string[] | undefined;
  };
  const parse = (scope: ClientScope, raw: string | null): Record => {
    const entries: StoredMessage[] = [];
    const unreadable: Record["unreadable"] = [];
    const originals = new Map<StoredMessage, unknown>();
    if (raw === null) return { entries, originals, unreadable };
    if (exceeds(raw, 2 * maxBytes)) throw new Error("Message storage exceeds its bound.");
    const record = recordSchema.parse(JSON.parse(raw));
    if (record.scope !== clientScopeKey(scope))
      throw new Error("Message storage belongs to another login.");
    record.entries.forEach((value, index) => {
      try {
        const { attemptId: _attemptId, inFlight, rejection, ...entry } = entrySchema.parse(value);
        // Older sending rows have no expiry. They can replay immediately, with
        // the same uncertainty as a lease whose owner disappeared.
        if (!entry.lease && (entry.phase === "sending" || inFlight?.length)) {
          entry.phase = "waiting";
          entry.uncertain = true;
        }
        if (entry.attempted && entry.phase === "waiting") entry.uncertain = true;
        const saved: StoredMessage = {
          ...entry,
          ...(entry.localAttachmentUris
            ? {
                localAttachmentUris: entry.localAttachmentUris.map((uri) =>
                  uri === null ? null : currentCopy(uri),
                ),
              }
            : {}),
          ...(rejection
            ? {
                rejection: {
                  code: rejection.code,
                  ...(rejection.reason ? { reason: rejection.reason } : {}),
                },
              }
            : {}),
        };
        entries.push(saved);
        originals.set(saved, value);
      } catch {
        unreadable.push({ index, value });
      }
    });
    return {
      entries,
      originals,
      unreadable,
      migrated: record.migrated,
      handoffs: record.handoffs,
      takenBack: record.takenBack,
    };
  };
  const load = async (scope: ClientScope): Promise<readonly StoredMessage[]> => {
    const record = parse(scope, await records.read(key(scope)));
    if (!record.entries.length && record.unreadable.length)
      throw new Error("The waiting messages couldn't be read.");
    return record.entries;
  };
  const update = (
    scope: ClientScope,
    change: (record: Record) => boolean,
    consumedDraft?: ConsumedDraftRevision,
  ): Promise<void> => {
    const edit = (raw: string | null): string | null => {
      const record = parse(scope, raw);
      if (!change(record)) return raw;
      if (
        !record.entries.length &&
        !record.unreadable.length &&
        !record.migrated?.length &&
        !record.handoffs?.length &&
        !record.takenBack?.length
      )
        return null;
      // Carry through untouched rows, including ones this version can't read.
      const entries: unknown[] = record.entries.map(
        (entry) => record.originals.get(entry) ?? entrySchema.parse(entry),
      );
      for (const { index, value } of record.unreadable) entries.splice(index, 0, value);
      const value = JSON.stringify(
        recordSchema.parse({ ...record, entries, version: 1, scope: clientScopeKey(scope) }),
      );
      if (exceeds(value, 2 * maxBytes)) throw new Error("Message storage exceeds its bound.");
      return value;
    };
    const work = async () => {
      if (records.mutate) return records.mutate(key(scope), edit, consumedDraft);
      const write = async () => {
        const previous = await records.read(key(scope));
        const value = edit(previous);
        if (value === previous) return;
        if (value === null) await records.remove(key(scope));
        else await records.write(key(scope), value);
      };
      await (records.exclusive?.(`${key(scope)}:write`, write) ?? write());
    };
    const pending = writes.catch(() => {}).then(work);
    writes = pending;
    return pending;
  };
  const put = async (
    scope: ClientScope,
    entry: StoredMessage,
    options?: MessageOutboxWrite,
  ): Promise<StoredMessage | null> => {
    let saved: StoredMessage | null = null;
    await update(
      scope,
      (record) => {
        const { entries } = record;
        options?.assertCurrent?.();
        if (options?.sourceExists?.() === false) return false;
        if (options?.migrated && record.migrated?.includes(entry.localId)) return false;
        if (options?.handoff && record.handoffs?.includes(entry.localId)) return false;
        if (record.takenBack?.includes(messageStorageFingerprint(entry.localId))) {
          if (options?.append) throw new Error("This message was removed.");
          return false;
        }
        const existing = entries.find((row) => row.localId === entry.localId);
        const lane = options?.migrated ? entries.filter((row) => row.migrated) : entries;
        if (
          !existing &&
          (lane.length >= 48 ||
            lane.filter((row) => outboxLane(row.command) === outboxLane(entry.command)).length >=
              20)
        )
          throw new ClientOperationError("Too many messages waiting.", "blocked", {
            kind: "local",
            reason: "queue-full",
            retryable: false,
          });
        if (
          existing &&
          (options?.append || options?.handoff) &&
          JSON.stringify(existing.command) !== JSON.stringify(entry.command)
        )
          throw new Error("The message key is already in use.");
        saved = options?.append
          ? (existing ?? {
              ...entry,
              order: Math.max(0, ...entries.map((row) => row.order)) + 1,
              inTranscript: entries.some(
                (row) => outboxLane(row.command) === outboxLane(entry.command),
              )
                ? undefined
                : entry.inTranscript,
            })
          : (options?.migrated || options?.handoff) && existing
            ? existing
            : entry;
        if (saved !== existing)
          record.entries = [...entries.filter((row) => row.localId !== entry.localId), saved].sort(
            compareOutboxOrder,
          );
        if (options?.append || options?.migrated) {
          const budget = options.migrated
            ? record.entries.filter((row) => row.migrated)
            : record.entries;
          if (exceeds(JSON.stringify(budget), maxBytes))
            throw new Error("Message storage exceeds its bound.");
        }
        if (options?.migrated) (record.migrated ??= []).push(entry.localId);
        if (options?.handoff) (record.handoffs ??= []).push(entry.localId);
        return saved !== existing || options?.migrated === true || Boolean(options?.handoff);
      },
      options?.consumedDraft,
    );
    return saved;
  };
  const beforeMove = async (scope: ClientScope) => {
    const found: KeptElsewhere[] = [];
    for (const name of await records.keys!()) {
      if (!name.startsWith(keyPrefix) || name === key(scope)) continue;
      try {
        const raw = await records.read(name);
        if (raw === null) continue;
        const place = recordPlace(raw);
        if (
          key(place) !== name ||
          place.deploymentId !== scope.deploymentId ||
          place.viewerId !== scope.viewerId
        )
          continue;
        const waits = sameSignIn(place, scope);
        const comes = waits || moved(place, scope);
        for (const entry of parse(place, raw).entries) {
          // Without a move only the sign-in differs, and a message is private to its sign-in. One
          // that came along with a move and still waits is not: a computer can sign in there twice.
          const again =
            !comes &&
            place.authorityKey === scope.authorityKey &&
            Boolean(entry.migrated && entry.signIn) &&
            (entry.phase === "waiting" || entry.phase === "sending");
          if (comes || again) found.push({ place, entry, waits, again });
        }
      } catch {
        // A record no one can read keeps nothing else from coming back.
      }
    }
    return found;
  };
  const fingerprint = (record: Record, entry: StoredMessage) =>
    messageStorageFingerprint(JSON.stringify(record.originals.get(entry)));

  const review = async (scope: MessageOutboxScope): Promise<MessageOutboxReview> => {
    await writes.catch(() => {});
    const selected = new Map<ClientScope, ReadonlySet<string>>();
    let messages = 0;
    let unreadable = 0;
    for (const name of await records.keys!()) {
      if (!name.startsWith(keyPrefix)) continue;
      try {
        const raw = await records.read(name);
        if (raw === null) continue;
        const place = recordPlace(raw);
        if (!matchesOutboxScope(place.deploymentId, scope)) continue;
        if (name !== key(place)) throw new Error("Message storage belongs to another login.");
        const record = parse(place, raw);
        unreadable += record.unreadable.length;
        const waiting = record.entries.filter((entry) => entry.phase !== "restoring");
        messages += waiting.length;
        if (waiting.length)
          selected.set(place, new Set(waiting.map((entry) => fingerprint(record, entry))));
      } catch {
        unreadable++;
      }
    }
    return { messages, unreadable, selected };
  };
  const count = async (scope: MessageOutboxScope): Promise<number> => {
    const { messages, unreadable } = await review(scope);
    return messages + unreadable;
  };
  const clear = async (
    scope: MessageOutboxScope,
    reviewed?: MessageOutboxReview | null,
  ): Promise<readonly ClearedOutboxMessage[]> => {
    if (!reviewed) return [];
    const cleared: ClearedOutboxMessage[] = [];
    for (const [place, approved] of reviewed.selected) {
      if (!matchesOutboxScope(place.deploymentId, scope)) continue;
      const files: ClearedOutboxMessage[] = [];
      try {
        await update(place, (record) => {
          const before = record.entries.length;
          record.entries = record.entries.filter((entry) => {
            if (entry.phase === "restoring" || !approved.has(fingerprint(record, entry)))
              return true;
            if (entry.localAttachmentUris?.some((uri) => uri !== null))
              files.push({
                scope: place,
                command: entry.command,
                localAttachmentUris: entry.localAttachmentUris,
              });
            return false;
          });
          return record.entries.length !== before;
        });
        cleared.push(...files);
      } catch {
        // Keep the files with a message that couldn't be removed.
      }
    }
    return cleared;
  };
  return {
    load,
    put,
    ...(records.keys ? { beforeMove, count, review, clear } : {}),
    forgetHandoff: (scope, id) =>
      update(scope, (record) => {
        if (!record.handoffs?.includes(id)) return false;
        record.handoffs = record.handoffs.filter((held) => held !== id);
        return true;
      }),
    forgetMigrations: (scope, sourceExists) =>
      update(scope, (record) => {
        const existing = record.migrated ?? [];
        const pending = existing.filter(sourceExists);
        if (pending.length === existing.length) return false;
        record.migrated = pending;
        return true;
      }),
    async claim(scope, candidate, id, leaseMs, inTranscript, canStart) {
      let claim: StoredMessage | null = null;
      let before: StoredMessage | undefined;
      await update(scope, (record) => {
        const index = record.entries.findIndex(
          (row) => outboxLane(row.command) === outboxLane(candidate.command),
        );
        const head = record.entries[index];
        const now = Date.now();
        if (
          !head ||
          head.localId !== candidate.localId ||
          (head.phase !== "waiting" && head.phase !== "sending") ||
          (head.lease && head.lease.expiresAt > now) ||
          !canStart()
        )
          return false;
        before = head;
        claim = {
          ...head,
          phase: "sending",
          attempted: true,
          uncertain: head.lease ? true : head.uncertain,
          inTranscript: head.attempted ? head.inTranscript : inTranscript,
          lease: { id, expiresAt: now + leaseMs },
        };
        record.entries[index] = claim;
        return true;
      });
      if (!claim || !before) return null;
      const previous = before;
      return {
        row: claim,
        settle: async (outcome) => {
          await update(scope, (record) => {
            const index = record.entries.findIndex((row) => row.localId === candidate.localId);
            const held = record.entries[index];
            if (held?.lease?.id !== id) return false;
            const { lease: _lease, ...row } = held;
            record.entries[index] =
              outcome === "not-started"
                ? { ...previous, lease: undefined, phase: "waiting", uncertain: held.uncertain }
                : outcome === "uncertain"
                  ? { ...row, phase: "waiting", uncertain: true }
                  : {
                      ...row,
                      phase: "rejected",
                      rejection: held.uncertain ? { code: "unconfirmed" } : outcome,
                    };
            return true;
          });
        },
      };
    },
    async replace(scope, previous, next, takeBack) {
      let replaced = false;
      await update(scope, (record) => {
        const index = record.entries.findIndex((row) => row.localId === previous.localId);
        const held = record.entries[index];
        if (held && next?.phase === "restoring" && sameStoredMessage(held, next)) {
          replaced = true;
          return false;
        }
        if (
          !held ||
          !sameStoredMessage(held, previous) ||
          (Boolean(held.lease) && (takeBack || next?.phase === "restoring")) ||
          (next?.phase === "restoring" &&
            record.entries.some(
              (row) =>
                row.localId !== held.localId &&
                outboxLane(row.command) === outboxLane(held.command) &&
                row.phase === "restoring",
            ))
        )
          return false;
        if (next) record.entries[index] = next;
        else record.entries.splice(index, 1);
        if (takeBack) (record.takenBack ??= []).push(messageStorageFingerprint(previous.localId));
        replaced = true;
        return true;
      });
      return replaced;
    },
    remove: (scope, id) =>
      update(scope, (record) => {
        const index = record.entries.findIndex((row) => row.localId === id);
        if (index === -1) return false;
        record.entries.splice(index, 1);
        return true;
      }),
    ...(records.exclusive
      ? {
          exclusive: <T>(scope: ClientScope, work: () => Promise<T>) =>
            records.exclusive!(key(scope), work),
        }
      : {}),
    ...(records.subscribe ? { subscribe: records.subscribe } : {}),
  };
}
