import { clientSendKeyWireReserve } from "@opensteer/protocol/transcript";
import type { DatabaseSchema } from "./schema.js";
import { sql, type Expression, type Kysely, type Selectable, type Transaction } from "kysely";
import { addAbortListener } from "node:events";
import {
  harnessUsageLimitFailureCode,
  type DeploymentId,
  type DeviceId,
  type EnvironmentId,
  type HarnessInstanceId,
  type ExecutionNodeId,
  type MessageId,
  type NotificationId,
  type RequestId,
  type RunAttemptId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  PersonalChangeSchema,
  personalChangesFrameMaxBytes,
  personalShellEntityKinds,
} from "@opensteer/protocol/personal-sync";
import { namingFrequentStatements, withDatabaseTransaction } from "./connection.js";
import { databaseOperation, withoutDatabaseOperationSignal } from "./operation-budget.js";
import { aPersonWaits, personFirst } from "./person-first.js";
import {
  inheritExecutionClock,
  isOfflineSettlement,
  runOfflineSettlement,
} from "./personal-transaction.js";
import type {
  ClientChangeOperation,
  ClientEntityKind,
  ClientSyncStateTable,
  DurablePersonalResourceKind,
  PersonalAttentionTable,
  PersonalScopeKey,
  TranscriptItemTable,
} from "./personal-state-schema.js";
import type { RevokedRunGrant } from "./run-grants.js";
import {
  publishThreadSummary,
  publishThreadSummaryValues,
  writeThreadSummary,
} from "./thread-status.js";
import { readTaskWorkClosure } from "./task-work.js";
import { writeThreadQueues } from "./personal-queue-view.js";

import { refreshAssignmentWorkerSummaries, settleIdleAssignments } from "./assignment-store.js";

const retainedRows = 4_096;
const retainedBytes = 32 * 1024 * 1024;
// Pruning frees this many rows at once, so most commits that fill the feed delete nothing.
const pruneChunkRows = 512;
/** The same for a feed that fills up by size. */
const pruneChunkBytes = 4 * 1024 * 1024;
const maxCommitRows = 128;
const maxChangeBytes = 500 * 1024;
const maxCommitBytes = personalChangesFrameMaxBytes;
const scopeEnvelopeReserve = 1024;

type TargetDb = Kysely<DatabaseSchema>;
export type PersonalMutationTransaction = Transaction<DatabaseSchema>;
type State = Selectable<ClientSyncStateTable>;
type Counter = "pendingRequestCount" | "unreadTaskCount";

interface ChangeIdentity {
  readonly scopeKey: PersonalScopeKey;
  readonly entityKind: ClientEntityKind;
  readonly entityId: string;
  readonly operation: ClientChangeOperation;
}

interface Change extends ChangeIdentity {
  readonly payloadJson: string;
  readonly bytes: number;
}

function postgresJsonOverhead(value: unknown): number {
  if (Array.isArray(value))
    return (
      Math.max(0, value.length - 1) +
      value.reduce<number>((size, item) => size + postgresJsonOverhead(item), 0)
    );
  if (value === null || typeof value !== "object") return 0;
  const entries = Object.values(value);
  return (
    Math.max(0, entries.length * 2 - 1) +
    entries.reduce<number>((size, item) => size + postgresJsonOverhead(item), 0)
  );
}

function validChangeScope(identity: ChangeIdentity) {
  const kind = identity.entityKind;
  if (kind === "scope") return false;
  const shell = (personalShellEntityKinds as readonly string[]).includes(kind);
  if (identity.scopeKey === "shell") return shell;
  if (shell) return false;
  const root = identity.scopeKey.startsWith("thread:");
  if (kind === "run-queue" || kind === "queue-entry" || kind === "assignment") return root;
  if (kind === "node") return !root;
  return true;
}

export interface CommitNotice {
  readonly deploymentId: DeploymentId;
  readonly head: string;
  readonly floor: string;
  readonly changedScopes: ReadonlySet<string>;
  readonly resourceKinds: ReadonlySet<DurablePersonalResourceKind>;
  /** The catalog tabs this commit changed, so a listener can tell whose they are. */
  readonly changedTabs: ReadonlySet<string>;
}

export type ExecutionRunChange = {
  readonly runId: RunId;
  readonly threadId: ThreadId;
} & (
  | {
      readonly transition:
        "started" | "status" | "background" | "foreground" | "restarted" | "finishing";
    }
  | { readonly transition: "usage-limit"; readonly harnessInstanceId: HarnessInstanceId }
);

export type PersonalCommitReaction =
  | {
      readonly type: "harnessCatalogRecorded";
      readonly environmentId: EnvironmentId;
      readonly harnessInstanceId: HarnessInstanceId;
      readonly status: import("@opensteer/protocol").HarnessInstanceCatalog["status"];
      readonly inspectedAt: number;
      /** Set only when the connected account's reading reports an exhausted window with a reset. */
      readonly exhaustedUsage?: import("@opensteer/protocol").HarnessObservedUsage;
    }
  | { readonly type: "executionDeadlinesChanged" }
  | { readonly type: "executionCommandsChanged" }
  | { readonly type: "continuationsChanged" }
  | { readonly type: "automationFailuresChanged" }
  | { readonly type: "deadlinesChanged" }
  /** A chat has something new to be sent. */
  | { readonly type: "channelDeliveriesChanged" }
  | { readonly type: "usageLimitRecoveryChanged" }
  | { readonly type: "idleCompactionChanged" }
  /** Something a task left running was ordered to end, `left` on a computer its task has left. */
  | {
      readonly type: "backgroundWorkStopped";
      readonly left?: readonly import("./background-work-store.js").BackgroundWorkStop[];
    }
  /** A service a task keeps was ordered to end, on any computer or on one. */
  | { readonly type: "keptServicesStopped"; readonly environmentId?: EnvironmentId }
  | { readonly type: "grantsRevoked"; readonly grants: readonly RevokedRunGrant[] }
  | { readonly type: "runnerRevoked"; readonly runnerId: RunnerId }
  /** A plugin's own connection was replaced or ended: its owner's connections changed. */
  | { readonly type: "pluginBindingChanged"; readonly ownerUserId: UserId }
  /** A connected agent was made, or what it may use was edited. */
  | { readonly type: "agentGrantChanged" }
  /** A plugin's active page declaration settled: its record and served page changed. */
  | { readonly type: "pluginPageChanged"; readonly ownerUserId: UserId; readonly pluginId: string }
  | {
      readonly type: "agentAccess";
      readonly noticeId: NotificationId;
      readonly ownerUserId: UserId;
    }
  | {
      readonly type: "deviceConnected";
      readonly deviceId: DeviceId;
      readonly ownerUserId: UserId;
    }
  | { readonly type: "triggerSchedulesChanged" }
  | { readonly type: "triggerPaused" }
  | { readonly type: "watchesChanged"; readonly environmentId: EnvironmentId }
  | {
      readonly type: "requestChanged";
      readonly requestId: RequestId;
      readonly kind: DatabaseSchema["requests"]["kind"];
      readonly status: DatabaseSchema["requests"]["status"];
      readonly opened: boolean;
      /** Null for a Request with no task (an agent's own ask, or a Home ask). */
      readonly threadId: ThreadId | null;
      readonly runId: RunId | null;
    }
  | ({ readonly type: "runChanged"; readonly environmentId: EnvironmentId } & ExecutionRunChange)
  | {
      readonly type: "teamStep";
      readonly runId: RunId;
      readonly toolName: string;
      readonly isIntegration: boolean;
    }
  | {
      readonly type: "runFinished";
      readonly attemptOnly?: true;
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly attemptId: RunAttemptId | null;
      readonly bindingGeneration: number | null;
      readonly outcome: "completed" | "failed" | "interrupted";
    }
  | {
      readonly type: "nodeProgressPlacement";
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly nodeId: ExecutionNodeId;
      readonly parentNodeId: ExecutionNodeId | null;
      readonly active: boolean;
    }
  | {
      readonly type: "runLiveClosed";
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly attemptId: RunAttemptId | null;
      readonly bindingGeneration: number | null;
    }
  | {
      readonly type: "liveClosed";
      readonly itemId: string;
      readonly runId: RunId;
      readonly attemptId: RunAttemptId | null;
      readonly bindingGeneration: number | null;
      readonly threadId: ThreadId;
      readonly nodeId: ExecutionNodeId | null;
      readonly afterSequence: string;
    };

interface PersonalMutationHooks {
  wake(notice: CommitNotice): void;
  react?(reaction: PersonalCommitReaction): void | Promise<void>;
  onFailure(error: unknown, operation: "wake" | "reaction"): void;
}

/**
 * Every Personal write holds the `client_sync_state` row from its first statement to its commit, so
 * one of them works at a time. This many are at the row, which keeps it busy between two commits.
 * The others wait in this process, before they take a connection: the pool stays free for all that
 * needs no row, such as opening a task or its list.
 *
 * What the person waits for goes first (`personFirst`): at nine o'clock a hundred automations may
 * start in one second, each with several writes. Of the rest, what a Run reports gives way: with
 * many agents at work hundreds of its writes wait. Every other turn is still a report's.
 */
const writesAtTheRow = 2;
interface WriteLine {
  atTheRow: number;
  /** Writes a person waits for, in the line or at the row. */
  peopleWaiting: number;
  reportsTurn: boolean;
  readonly persons: PromiseWithResolvers<void>[];
  readonly reports: PromiseWithResolvers<void>[];
  readonly others: PromiseWithResolvers<void>[];
}
const lines = new WeakMap<TargetDb, WriteLine>();

function lineOf(database: TargetDb): WriteLine {
  let line = lines.get(database);
  if (!line) {
    line = {
      atTheRow: 0,
      peopleWaiting: 0,
      reportsTurn: false,
      persons: [],
      reports: [],
      others: [],
    };
    lines.set(database, line);
  }
  return line;
}

async function inLine<Result>(
  database: TargetDb,
  report: boolean,
  write: () => Promise<Result>,
): Promise<Result> {
  const line = lineOf(database);
  if (report || !aPersonWaits()) return inTurn(line, report ? line.reports : line.others, write);
  line.peopleWaiting += 1;
  try {
    return await inTurn(line, line.persons, write);
  } finally {
    line.peopleWaiting -= 1;
  }
}

async function inTurn<Result>(
  line: WriteLine,
  waiting: PromiseWithResolvers<void>[],
  write: () => Promise<Result>,
): Promise<Result> {
  if (line.atTheRow < writesAtTheRow) line.atTheRow += 1;
  else {
    const turn = Promise.withResolvers<void>();
    waiting.push(turn);
    const signal = databaseOperation()?.signal;
    const abort =
      signal &&
      addAbortListener(signal, () => {
        const index = waiting.indexOf(turn);
        if (index < 0) return;
        waiting.splice(index, 1);
        turn.reject(signal.reason);
      });
    try {
      await turn.promise;
    } finally {
      abort?.[Symbol.dispose]();
    }
  }
  try {
    return await write();
  } finally {
    let next = line.persons.shift();
    if (!next) {
      const [first, second] = line.reportsTurn
        ? [line.reports, line.others]
        : [line.others, line.reports];
      line.reportsTurn = !line.reportsTurn;
      next = first.shift() ?? second.shift();
    }
    if (next) next.resolve();
    else line.atTheRow -= 1;
  }
}

const hooks = new WeakMap<TargetDb, PersonalMutationHooks>();
const active = new WeakMap<PersonalMutationTransaction, Mutation>();

export function installPersonalMutationHooks(database: TargetDb, listener: PersonalMutationHooks) {
  if (hooks.has(database)) throw new Error("Personal mutation hooks are already installed");
  hooks.set(database, listener);
  return () => {
    if (hooks.get(database) === listener) hooks.delete(database);
  };
}

/** One committed personal mutation's notice and owner reactions, as plain data. */
export interface PersonalCommit {
  readonly notice: {
    readonly deploymentId: DeploymentId;
    readonly head: string;
    readonly floor: string;
    readonly changedScopes: readonly string[];
    readonly resourceKinds: readonly DurablePersonalResourceKind[];
    readonly changedTabs: readonly string[];
  };
  readonly reactions: readonly PersonalCommitReaction[];
}

/**
 * Collects what personal mutations on `database` publish, for a transaction that `database` only
 * borrows (the plugin engine's): its own release is not the commit, so the owner of the real
 * transaction hands `take()` to the Home's hooks once that commits (`deliverPersonalCommits`), and
 * drops it on rollback. A change of authority needs the Home's dispatch fence inside the
 * transaction, which a borrowed one cannot reach: it is refused, as with no hooks at all.
 */
export function collectPersonalCommits(database: TargetDb) {
  const commits: { notice: PersonalCommit["notice"]; reactions: PersonalCommitReaction[] }[] = [];
  const remove = installPersonalMutationHooks(database, {
    wake: (notice) => {
      commits.push({
        notice: {
          deploymentId: notice.deploymentId,
          head: notice.head,
          floor: notice.floor,
          changedScopes: [...notice.changedScopes],
          resourceKinds: [...notice.resourceKinds],
          changedTabs: [...notice.changedTabs],
        },
        reactions: [],
      });
    },
    react: (reaction) => {
      // Each commit wakes before it reacts.
      commits.at(-1)?.reactions.push(reaction);
    },
    // Only a closure reaction runs here (none of the borrowing stores registers one), and what
    // runs after a commit cannot undo it.
    onFailure: (error) => console.warn("A borrowed personal mutation's reaction failed", error),
  });
  return {
    take(): PersonalCommit[] {
      remove();
      return commits.splice(0);
    },
  };
}

/** Commits another transaction made, published through `database`'s hooks as its own are. */
export function deliverPersonalCommits(database: TargetDb, commits: readonly PersonalCommit[]) {
  const listener = hooks.get(database);
  if (!listener) return;
  for (const { notice, reactions } of commits) {
    notify(listener, "wake", () =>
      listener.wake({
        ...notice,
        changedScopes: new Set(notice.changedScopes),
        resourceKinds: new Set(notice.resourceKinds),
        changedTabs: new Set(notice.changedTabs),
      }),
    );
    if (listener.react)
      for (const reaction of reactions)
        notify(listener, "reaction", () => listener.react?.(reaction));
  }
}

function notify(
  listener: PersonalMutationHooks | undefined,
  operation: Parameters<PersonalMutationHooks["onFailure"]>[1],
  callback: () => void | Promise<unknown>,
) {
  const onFailure = (error: unknown) => {
    try {
      listener?.onFailure(error, operation);
    } catch {
      // A diagnostic callback cannot undo the committed mutation or its acknowledgement.
    }
  };
  try {
    // What a commit wakes is work of its own: it must not keep the committer's time limit, which a
    // loop's timer would otherwise carry into every later pass, long after the limit ran out.
    const pending = withoutDatabaseOperationSignal(callback);
    if (pending) void pending.catch(onFailure);
  } catch (error) {
    onFailure(error);
  }
}

type TranscriptPlacement = Pick<
  Selectable<TranscriptItemTable>,
  "position" | "visible" | "nodeId" | "isTurnStart"
>;
type ProjectionWrite = () => Promise<void>;

class Mutation {
  readonly state: State & { now: Date };
  readonly sequence: string;
  readonly resourceKinds = new Set<DurablePersonalResourceKind>();
  readonly #scopes = new Map<PersonalScopeKey, Map<string, Change>>();
  readonly #scopeByteTotals = new Map<PersonalScopeKey, number>();
  readonly #resetScopes = new Set<PersonalScopeKey>();
  readonly #derivedScopes = new Set<PersonalScopeKey>();
  readonly #reactions = new Set<() => void | Promise<unknown>>();
  readonly #ownerReactions: PersonalCommitReaction[] = [];
  readonly #transcript = new Map<
    string,
    { placement?: TranscriptPlacement; writes: ProjectionWrite[] }
  >();
  readonly #attention = new Map<
    string,
    { kind: PersonalAttentionTable["kind"] | null; write: ProjectionWrite }
  >();
  readonly #receipts: ((head: string) => Promise<void>)[] = [];
  #afterProjectionWrites?: ProjectionWrite[];
  readonly touchedThreads = new Set<ThreadId>();
  readonly #summaries = new Set<ThreadId>();
  readonly ownWorkDirty = new Set<ThreadId>();
  readonly subtreeWorkDirty = new Set<ThreadId>();
  readonly summariesWritten = new Set<ThreadId>();
  readonly #queues = new Map<ThreadId, Set<MessageId>>();
  readonly #inputQueues = new Set<ThreadId>();
  readonly #counters = {
    pendingRequestCount: 0,
    unreadTaskCount: 0,
  };
  #pendingRequestsChanged = false;
  #scopeChanges = 0;
  #scopeBytes = 0;
  #forgetsHistory = false;
  #reset = false;
  #resetOnly = false;

  constructor(state: State & { now: Date }) {
    this.state = state;
    this.sequence = (BigInt(state.sequence) + 1n).toString();
  }

  get hasVisibleChange() {
    return (
      this.#reset ||
      this.#pendingRequestsChanged ||
      this.#scopeChanges > 0 ||
      this.#derivedScopes.size > 0 ||
      this.resourceKinds.size > 0
    );
  }

  change(identity: ChangeIdentity, build: () => Record<string, unknown> = () => ({})) {
    const scope = identity.scopeKey;
    if (this.#reset || this.#resetScopes.has(scope)) return;
    if (this.#resetOnly) {
      this.resetScope(scope);
      return;
    }
    const { scopeKey: _scopeKey, ...address } = identity;
    const parsed = PersonalChangeSchema.safeParse({
      ...address,
      sequence: this.sequence,
      ordinal: maxCommitRows - 1,
      ...(identity.operation === "remove" ? {} : { value: build() }),
    });
    if (!parsed.success || !validChangeScope(identity)) {
      this.resetScope(scope);
      return;
    }
    const change = parsed.data;
    const hasValue = "value" in change;
    const payload = hasValue ? change.value : {};
    const viewId =
      "id" in payload
        ? payload.id
        : change.entityKind === "visit" && "threadId" in payload
          ? payload.threadId
          : null;
    const scopeMismatch =
      change.operation === "upsert" &&
      change.entityKind === "item" &&
      scope !==
        (change.value.nodeId
          ? `node:${change.value.nodeId}`
          : scope.startsWith("thread:")
            ? scope
            : null);
    const humanMessage =
      change.operation === "upsert" &&
      change.entityKind === "item" &&
      change.value.kind === "message" &&
      change.value.author?.kind === "human";
    // Serialize the payload once and derive both the wire byte budget (envelope + `,"value":` +
    // payload) and the Postgres jsonb check from the same string, and reuse it on insert.
    const payloadJson = hasValue ? JSON.stringify(payload) : "{}";
    const payloadBytes = Buffer.byteLength(payloadJson);
    const envelopeBytes = Buffer.byteLength(
      JSON.stringify({
        sequence: change.sequence,
        ordinal: change.ordinal,
        entityId: change.entityId,
        operation: change.operation,
        entityKind: change.entityKind,
      }),
    );
    const changeBytes = envelopeBytes + (hasValue ? 9 + payloadBytes : 0);
    const bytes = changeBytes + 1 + (humanMessage ? clientSendKeyWireReserve : 0);
    if (
      (viewId !== null && viewId !== identity.entityId) ||
      scopeMismatch ||
      "clientSendKey" in payload ||
      payloadBytes + postgresJsonOverhead(payload) > maxChangeBytes
    ) {
      this.resetScope(scope);
      return;
    }
    const changes = this.#scopes.get(scope) ?? new Map<string, Change>();
    const key = `${identity.entityKind}\0${identity.entityId}`;
    const prior = changes.get(key);
    const deltaBytes = bytes - (prior?.bytes ?? 0);
    changes.set(key, { ...identity, payloadJson, bytes });
    this.#scopes.set(scope, changes);
    this.#scopeChanges += prior ? 0 : 1;
    this.#scopeBytes += deltaBytes;
    const scopeBytes = (this.#scopeByteTotals.get(scope) ?? 0) + deltaBytes;
    this.#scopeByteTotals.set(scope, scopeBytes);
    if (
      changes.size > maxCommitRows ||
      scopeBytes + Buffer.byteLength(scope) + scopeEnvelopeReserve > maxCommitBytes
    )
      this.#markReset(scope);
    this.#boundCommit();
  }

  /** The scope's subscribers get a fresh snapshot instead of this commit's rows. */
  resetScope(scope: PersonalScopeKey) {
    if (this.#reset || this.#resetScopes.has(scope)) return;
    this.#markReset(scope);
    this.#boundCommit();
  }

  #markReset(scope: PersonalScopeKey) {
    this.#resetScopes.add(scope);
    const previous = this.#scopes.get(scope);
    if (previous) {
      this.#scopeChanges -= previous.size;
      this.#scopeBytes -= this.#scopeByteTotals.get(scope) ?? 0;
    }
    const change: Change = {
      scopeKey: scope,
      entityKind: "scope",
      entityId: "scope",
      operation: "reset",
      payloadJson: "{}",
      bytes: 160,
    };
    this.#scopes.set(scope, new Map([["scope", change]]));
    this.#scopeByteTotals.set(scope, change.bytes);
    this.#scopeChanges++;
    this.#scopeBytes += change.bytes;
  }

  // An oversized commit is repaired by snapshots, never by closing sockets: a reset is not a revocation.
  #boundCommit() {
    if (this.#scopeChanges <= maxCommitRows && this.#scopeBytes <= maxCommitBytes) return;
    if (!this.#resetOnly) {
      this.#resetOnly = true;
      for (const scope of this.#scopes.keys()) this.#markReset(scope);
      this.#boundCommit();
      return;
    }
    this.#reset = true;
    this.#scopes.clear();
    this.#scopeByteTotals.clear();
    this.#resetScopes.clear();
  }

  bumpResource(kind: DurablePersonalResourceKind) {
    this.resourceKinds.add(kind);
  }

  /**
   * A value this scope shows changed, and its readers derive it in their own cut: they are woken,
   * and nothing is written to the feed. `resumedThreadValue` knows which such values moved.
   */
  derivedChanged(scope: PersonalScopeKey) {
    this.#derivedScopes.add(scope);
  }

  readonly changedTabs = new Set<string>();
  /** These catalog tabs changed in this commit. */
  changeTabs(tabIds: Iterable<string>) {
    for (const id of tabIds) this.changedTabs.add(id);
  }

  count(counter: Counter, delta: number) {
    if (!Number.isInteger(delta)) throw new Error("Invalid personal counter delta");
    this.#counters[counter] += delta;
  }

  /**
   * The set of pending Requests, or something the Waiting Requests list shows for one, changed:
   * the shell's `pendingRequestsRevision` takes this commit's sequence.
   */
  pendingRequestsChanged() {
    this.#pendingRequestsChanged = true;
  }

  /**
   * This commit erases stored values, so the feed drops every value it held before it. The erased
   * rows themselves are ordinary changes: a client that is up to date gets just those, in place,
   * and one that is behind gets a snapshot. Nobody's access changed, so no socket closes.
   */
  forgetHistory() {
    this.#forgetsHistory = true;
  }

  reaction(dispatch: () => void | Promise<unknown>) {
    this.#reactions.add(dispatch);
  }
  react(reaction: PersonalCommitReaction) {
    if (
      (reaction.type === "executionCommandsChanged" ||
        reaction.type === "deadlinesChanged" ||
        reaction.type === "channelDeliveriesChanged") &&
      this.#ownerReactions.some(({ type }) => type === reaction.type)
    )
      return;
    this.#ownerReactions.push(reaction);
  }
  receipt(write: (head: string) => Promise<void>) {
    this.#receipts.push(write);
  }
  /** Stage a write whose lock ranks after the Personal projections. */
  afterProjectionWrites(write: ProjectionWrite) {
    (this.#afterProjectionWrites ??= []).push(write);
  }
  /** A Request or approval-gated input of this task changed; its pending count is recounted. */
  deferQueue(threadId: ThreadId, left: readonly MessageId[]) {
    const staged = this.#queues.get(threadId);
    if (staged) for (const id of left) staged.add(id);
    else this.#queues.set(threadId, new Set(left));
  }
  /** True the first time this commit changes the task's input queue. */
  firstInputQueueChange(threadId: ThreadId) {
    if (this.#inputQueues.has(threadId)) return false;
    this.#inputQueues.add(threadId);
    return true;
  }
  takeQueues() {
    const queues = [...this.#queues].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    this.#queues.clear();
    return queues;
  }
  ownWorkChanged(threadId: ThreadId) {
    this.ownWorkDirty.add(threadId);
  }
  subtreeWorkChanged(threadId: ThreadId) {
    this.subtreeWorkDirty.add(threadId);
  }
  deferSummary(threadId: ThreadId) {
    this.#summaries.add(threadId);
  }
  summaryPending(threadId: ThreadId) {
    return this.#summaries.has(threadId);
  }
  summaryWritten(threadId: ThreadId) {
    this.#summaries.delete(threadId);
    this.summariesWritten.add(threadId);
  }
  takeSummaries() {
    const ids = [...this.#summaries].sort();
    this.#summaries.clear();
    return ids;
  }
  touchThread(threadId: ThreadId) {
    this.touchedThreads.add(threadId);
  }

  #positions: Map<ThreadId, { first: string; last: string }> | undefined;

  /** The reports already hold these task rows in ID order. Take places only when an item needs one. */
  holdTranscriptPosition(threadId: ThreadId, position: string) {
    (this.#positions ??= new Map()).set(threadId, { first: position, last: position });
  }

  async allocateTranscriptPosition(tx: PersonalMutationTransaction, threadId: ThreadId) {
    const held = this.#positions?.get(threadId);
    if (held) {
      held.last = (BigInt(held.last) + 1n).toString();
      return held.last;
    }
    const thread = await tx
      .updateTable("threads")
      .set({
        nextTranscriptPosition: sql<string>`next_transcript_position + 1`,
        revision: this.sequence,
      })
      .where("id", "=", threadId)
      .returning("nextTranscriptPosition")
      .executeTakeFirstOrThrow();
    return thread.nextTranscriptPosition;
  }

  async writeTranscriptPositions(tx: PersonalMutationTransaction) {
    if (!this.#positions) return;
    const changed = [...this.#positions].filter(([, position]) => position.first !== position.last);
    this.#positions = undefined;
    if (!changed.length) return;
    // If another kind of write took a place too, roll back and record these Runs separately.
    const { rows } = await sql`
      update threads set next_transcript_position = places.last, revision = ${this.sequence}
      from unnest(
        ${changed.map(([id]) => id)}::text[],
        ${changed.map(([, p]) => p.first)}::bigint[],
        ${changed.map(([, p]) => p.last)}::bigint[]
      ) as places(id, first, last)
      where threads.id = places.id and threads.next_transcript_position = places.first
      returning threads.id
    `.execute(tx);
    if (rows.length !== changed.length)
      throw new Error("Transcript position changed during reports");
  }

  transcriptPlacement(id: string) {
    return this.#transcript.get(id)?.placement;
  }

  /** `whole`: the write carries all an earlier one of this commit would leave, so it stands alone. */
  stageTranscript(
    id: string,
    placement: TranscriptPlacement | undefined,
    write: ProjectionWrite,
    whole = false,
  ) {
    const staged = this.#transcript.get(id) ?? { writes: [] };
    if (placement) staged.placement = placement;
    if (whole) staged.writes.length = 0;
    staged.writes.push(write);
    this.#transcript.set(id, staged);
  }

  attentionKind(id: string) {
    return this.#attention.get(id)?.kind;
  }

  stageAttention(id: string, kind: PersonalAttentionTable["kind"] | null, write: ProjectionWrite) {
    this.#attention.set(id, { kind, write });
  }

  async write(
    tx: PersonalMutationTransaction,
    schema: "current" | "released",
  ): Promise<CommitNotice> {
    // Source rows and position counters are already settled before derived rows lock.
    for (const id of [...this.#transcript.keys()].sort())
      for (const write of this.#transcript.get(id)!.writes) await write();
    const state = this.state;
    const { deploymentId } = state;
    const head = this.hasVisibleChange ? this.sequence : state.sequence;
    const changes = Array.from(this.#scopes.values()).flatMap((scope) => [...scope.values()]);
    const at = new Date(Math.max(state.now.getTime(), state.lastCommitAt.getTime()));
    let floor = state.prunedThroughSequence;
    let count = state.retainedChangeCount;
    // The schemas repaired by 0153 and 0156 predate the byte total, which 0268 counts afterwards.
    let bytes = schema === "current" ? state.retainedChangeBytes : 0;
    for (const write of this.#receipts) await write(head);
    for (const id of [...this.#attention.keys()].sort()) await this.#attention.get(id)!.write();
    const feed = () => tx.deleteFrom("clientChanges").where("deploymentId", "=", deploymentId);
    /** Deletes the oldest commits up to and including `last`, so a replay never sees part of one. */
    const prune = async (last: Expression<string>) => {
      const pruned = await feed()
        .where("sequence", "<=", last)
        .returning(["sequence", "byteCount"])
        .execute();
      count -= pruned.length;
      for (const { sequence, byteCount } of pruned) {
        bytes -= byteCount;
        if (BigInt(sequence) > BigInt(floor)) floor = sequence;
      }
    };
    if (this.#reset || this.#forgetsHistory) {
      floor = this.#reset ? head : state.sequence;
      if (count > 0) count -= Number((await feed().executeTakeFirst()).numDeletedRows);
      bytes = 0;
    } else if (count + changes.length > retainedRows) {
      const cut = Math.min(count, count + changes.length - retainedRows + pruneChunkRows) - 1;
      await prune(
        tx
          .selectFrom("clientChanges")
          .select("sequence")
          .where("deploymentId", "=", deploymentId)
          .orderBy("sequence")
          .orderBy("ordinal")
          .offset(cut)
          .limit(1)
          .$asScalar(),
      );
    }
    if (changes.length) {
      const inserted = await tx
        .insertInto("clientChanges")
        .values(
          changes.map((change, ordinal) => ({
            deploymentId,
            sequence: head,
            scopeKey: change.scopeKey,
            ordinal,
            entityKind: change.entityKind,
            entityId: change.entityId,
            operation: change.operation,
            payload: sql<Record<string, unknown>>`${change.payloadJson}::jsonb`,
            createdAt: at,
          })),
        )
        .returning("byteCount")
        .execute();
      count += inserted.length;
      for (const { byteCount } of inserted) bytes += byteCount;
      // Large inline messages fill the feed by size long before they fill it by rows. Only then is
      // it read, for the oldest commits that hold what must go.
      if (bytes > retainedBytes)
        await prune(
          tx
            .selectFrom((eb) =>
              eb
                .selectFrom("clientChanges")
                .select([
                  "sequence",
                  sql<number>`sum(byte_count) over (order by sequence, ordinal)`.as("freed"),
                ])
                .where("deploymentId", "=", deploymentId)
                .as("oldest"),
            )
            .select("sequence")
            .where("freed", ">=", bytes - retainedBytes + pruneChunkBytes)
            .orderBy("sequence")
            .limit(1)
            .$asScalar(),
        );
    }
    if (
      this.hasVisibleChange ||
      count !== state.retainedChangeCount ||
      floor !== state.prunedThroughSequence ||
      Object.values(this.#counters).some(Boolean) ||
      this.#pendingRequestsChanged
    ) {
      const revisions = { ...state.resourceRevisions };
      for (const kind of this.resourceKinds) revisions[kind] = head;
      await tx
        .updateTable("clientSyncState")
        .set({
          sequence: head,
          prunedThroughSequence: floor,
          retainedChangeCount: count,
          ...(schema === "current" ? { retainedChangeBytes: bytes } : {}),
          lastCommitAt: this.hasVisibleChange ? at : state.lastCommitAt,
          ...(this.resourceKinds.size ? { resourceRevisions: revisions } : {}),
          pendingRequestCount: state.pendingRequestCount + this.#counters.pendingRequestCount,
          unreadTaskCount: state.unreadTaskCount + this.#counters.unreadTaskCount,
          ...(this.#pendingRequestsChanged ? { pendingRequestsRevision: head } : {}),
        })
        .where("deploymentId", "=", deploymentId)
        .execute();
    }
    if (this.#afterProjectionWrites) {
      for (const write of this.#afterProjectionWrites) await write();
    }
    return {
      deploymentId,
      head,
      floor,
      resourceKinds: this.resourceKinds,
      changedTabs: this.changedTabs,
      changedScopes: new Set([
        ...this.#scopes.keys(),
        ...this.#derivedScopes,
        ...[...this.changedTabs].map((id) => `tab:${id}`),
        ...(this.#pendingRequestsChanged ? ["requests"] : []),
        ...(Object.values(this.#counters).some(Boolean) || this.#pendingRequestsChanged
          ? ["shell"]
          : []),
        ...(this.#reset ? ["deployment"] : []),
      ]),
    };
  }

  publish(listener: PersonalMutationHooks | undefined, notice: CommitNotice) {
    if (listener) notify(listener, "wake", () => listener.wake(notice));
    for (const dispatch of this.#reactions) notify(listener, "reaction", dispatch);
    if (listener?.react)
      for (const reaction of this.#ownerReactions)
        notify(listener, "reaction", () =>
          listener.react?.(
            reaction.type === "liveClosed" ? { ...reaction, afterSequence: notice.head } : reaction,
          ),
        );
  }
}

export type PersonalMutation = Pick<
  Mutation,
  | "sequence"
  | "state"
  | "change"
  | "resetScope"
  | "count"
  | "pendingRequestsChanged"
  | "bumpResource"
  | "changeTabs"
  | "forgetHistory"
  | "receipt"
  | "afterProjectionWrites"
  | "touchThread"
  | "deferSummary"
  | "derivedChanged"
  | "ownWorkChanged"
  | "subtreeWorkChanged"
  | "deferQueue"
  | "firstInputQueueChange"
  | "summaryPending"
  | "summaryWritten"
  | "reaction"
  | "react"
  | "holdTranscriptPosition"
  | "allocateTranscriptPosition"
  | "writeTranscriptPositions"
  | "transcriptPlacement"
  | "stageTranscript"
  | "attentionKind"
  | "stageAttention"
>;

/** The Personal mutation this transaction commits, if it is one. */
export function activePersonalMutation(tx: Kysely<DatabaseSchema>): PersonalMutation | undefined {
  return active.get(tx as PersonalMutationTransaction);
}

export function markOwnWorkChanged(tx: PersonalMutationTransaction, threadId: ThreadId) {
  activePersonalMutation(tx)?.ownWorkChanged(threadId);
}

export function markDelegationTaskWorkChanged(
  tx: PersonalMutationTransaction,
  edge: { readonly parentThreadId: ThreadId; readonly childThreadId: ThreadId },
) {
  const mutation = activePersonalMutation(tx);
  mutation?.subtreeWorkChanged(edge.parentThreadId);
  mutation?.subtreeWorkChanged(edge.childThreadId);
}

function lockMutationState(tx: PersonalMutationTransaction) {
  return tx
    .selectFrom("clientSyncState")
    .selectAll()
    .select(sql<Date>`clock_timestamp()`.as("now"))
    .forNoKeyUpdate()
    .limit(1)
    .executeTakeFirst();
}

async function writePersonalMutation<Result>(
  tx: PersonalMutationTransaction,
  mutation: Mutation,
  action: (tx: PersonalMutationTransaction, mutation: PersonalMutation) => Promise<Result>,
  schema: "current" | "released" = "current",
) {
  active.set(tx, mutation);
  const result = await action(tx, mutation);
  for (const id of [...mutation.touchedThreads].sort())
    if (await recountPendingRequests(tx, mutation, id, schema)) {
      mutation.subtreeWorkChanged(id);
      await publishThreadSummary(tx, id);
      await refreshAssignmentWorkerSummaries(tx, id);
    }
  const changed = new Set([
    ...mutation.touchedThreads,
    ...mutation.ownWorkDirty,
    ...mutation.subtreeWorkDirty,
  ]);
  if (schema === "current" && !isOfflineSettlement(tx))
    await settleIdleAssignments(tx, [...changed]);
  // Each task's queue and summary are published once, from the commit's final rows.
  for (;;) {
    const queues = mutation.takeQueues();
    for (const [id, left] of queues) await writeThreadQueues(tx, id, [...left]);
    const summaries = mutation.takeSummaries();
    for (const id of summaries) await writeThreadSummary(tx, id);
    if (!queues.length && !summaries.length) break;
  }
  if (
    !isOfflineSettlement(tx) &&
    (mutation.summariesWritten.size || mutation.ownWorkDirty.size || mutation.subtreeWorkDirty.size)
  ) {
    const work = await readTaskWorkClosure(
      tx,
      [...mutation.subtreeWorkDirty],
      [...new Set([...mutation.summariesWritten, ...mutation.ownWorkDirty])],
    );
    await publishThreadSummaryValues(tx, mutation, mutation.summariesWritten, work, schema);
  }
  const notice = await mutation.write(tx, schema);
  return { result, notice, mutation };
}

/** Repairs stored projections inside the migrator's existing transaction. On an unconverted
 * Home, the subsequent conversion derives them from the repaired rows. */
export async function repairPersonalStateInMigration(
  tx: PersonalMutationTransaction,
  schema: "current" | "released",
  repair: (projectionsReady: boolean) => Promise<void>,
): Promise<void> {
  const state = await lockMutationState(tx);
  if (!state?.ready) {
    await runOfflineSettlement(tx, () => repair(false));
    return;
  }
  try {
    await writePersonalMutation(tx, new Mutation(state), () => repair(true), schema);
  } finally {
    active.delete(tx);
  }
}

export async function commitPersonalMutation<Result>(
  database: TargetDb,
  action: (tx: PersonalMutationTransaction, mutation: PersonalMutation) => Promise<Result>,
  retryDiscovery?: (error: unknown) => boolean,
  mode?: "non-retrying" | "run-report",
): Promise<Result> {
  if (database.isTransaction) {
    const tx = database as PersonalMutationTransaction;
    const mutation = active.get(tx);
    if (!mutation) throw new Error("Personal mutation was called outside its deployment fence");
    return action(tx, mutation);
  }
  return publishCommitted(
    database,
    await inLine(database, mode === "run-report", () =>
      commitAtTheRow(database, action, retryDiscovery, mode),
    ),
  );
}

/**
 * A turn at the row for reports. Whoever has one writes what waits beside it as well, so a turn can
 * come when nothing is left to write: `written` says so, and then no transaction opens. With the
 * row taken `action` learns whether a person waits behind it.
 */
export async function commitReportsInTurn<Result>(
  database: TargetDb,
  written: () => boolean,
  action: (
    tx: PersonalMutationTransaction,
    mutation: PersonalMutation,
    aPersonIsWaiting: boolean,
  ) => Promise<Result>,
): Promise<Result | undefined> {
  const committed = await inLine(database, true, async () =>
    written()
      ? undefined
      : commitAtTheRow(database, (tx, mutation) =>
          action(tx, mutation, lineOf(database).peopleWaiting > 0),
        ),
  );
  return committed && publishCommitted(database, committed);
}

function commitAtTheRow<Result>(
  database: TargetDb,
  action: (tx: PersonalMutationTransaction, mutation: PersonalMutation) => Promise<Result>,
  retryDiscovery?: (error: unknown) => boolean,
  mode?: "non-retrying" | "run-report",
) {
  const actionUnderFence = async (tx: PersonalMutationTransaction) => {
    inheritExecutionClock(database, tx);
    const state = await lockMutationState(tx);
    if (!state?.ready) throw new Error("Personal current state is unready");
    const write = () => writePersonalMutation(tx, new Mutation(state), action);
    // A kept plan can turn out outdated, which only running the write again cures.
    return mode === "non-retrying" ? write() : namingFrequentStatements(write);
  };
  return mode === "non-retrying"
    ? database.transaction().execute(actionUnderFence)
    : withDatabaseTransaction(database, actionUnderFence, undefined, retryDiscovery);
}

function publishCommitted<Result>(
  database: TargetDb,
  committed: { result: Result; notice: CommitNotice; mutation: Mutation },
): Result {
  // What a commit sets off is no longer what the person waits for.
  personFirst(false, () => committed.mutation.publish(hooks.get(database), committed.notice));
  return committed.result;
}

/** The Requests that wait on the person. */
const threadPendingRequestsCount = sql<number>`(
    (select count(*) from requests
      where originating_thread_id = threads.id and status = 'pending')
  )::integer`;

async function recountPendingRequests(
  tx: PersonalMutationTransaction,
  mutation: PersonalMutation,
  threadId: ThreadId,
  schema: "current" | "released",
) {
  const pending = threadPendingRequestsCount;
  const changed = await tx
    .updateTable("threads")
    .set({
      pendingRequestCount: pending,
      // The schemas repaired by 0153 and 0156 predate reminders.
      ...(schema === "current"
        ? {
            snoozedUntil: sql<Date | null>`case when ${pending}>pending_request_count then null else snoozed_until end`,
          }
        : {}),
    })
    .where("id", "=", threadId)
    .where("pendingRequestCount", "<>", pending)
    .returning(["id", "pendingRequestCount", "doneAt", "status", "failureCode"])
    .executeTakeFirst();
  if (
    changed &&
    changed.pendingRequestCount === 0 &&
    changed.doneAt === null &&
    changed.status === "failed" &&
    changed.failureCode === harnessUsageLimitFailureCode
  )
    mutation.react({ type: "usageLimitRecoveryChanged" });
  return changed !== undefined;
}

export function wakeExecutionCommands(tx: PersonalMutationTransaction) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "executionCommandsChanged" });
  });
}

/** A schedule's next fire time moved; the Host re-arms its schedule deadline at commit. */
export function wakeTriggerSchedules(tx: PersonalMutationTransaction) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "triggerSchedulesChanged" });
  });
}

/** An automation became active: its own task may have waited out a usage limit without it. */
export function wakeLimitRecovery(tx: PersonalMutationTransaction) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "usageLimitRecoveryChanged" });
  });
}

/** An automation was paused; the Host interrupts any running firing for it until settled (AA10). */
export function wakePausedTriggerInterrupts(tx: PersonalMutationTransaction) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "triggerPaused" });
  });
}

/** A task's hold state changed; the Host reconciles Watches on its environment. */
export function wakeWatches(tx: PersonalMutationTransaction, environmentId: EnvironmentId) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "watchesChanged", environmentId });
  });
}

export function wakeRequestDeadlines(tx: PersonalMutationTransaction) {
  return commitPersonalMutation(tx, async (_tx, mutation) => {
    mutation.react({ type: "deadlinesChanged" });
  });
}
