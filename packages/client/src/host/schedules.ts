import { createClientActionFamily, type ActionOutcome } from "../actions/client-action.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import type { HostApiCommandOutput } from "@opensteer/protocol";
import { createClientRead, type ClientRead, type ClientReadState } from "../reads/client-read.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import {
  ScheduleAnchorInvalidation,
  type ScheduleAnchorState,
} from "./schedule-anchor-invalidation.js";
import type { TriggerOccurrence, TriggerSummary, TriggerSource } from "@opensteer/triggers/models";
import { triggerOccurrenceErrorMessage } from "@opensteer/triggers/models";
import { type HostClient, type HostSnapshot, type TriggerDetail } from "./client.js";
import { tasksOffLabel } from "./thread-activity.js";
import { listAutomations } from "./list-automations.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { conversationName } from "./conversation-presentation.js";
import { taskMark, threadMark, type TaskMark } from "./task-marks.js";
import {
  automationReplyOutcome,
  describeEvent,
  describeRepeating,
  formatFullMoment,
  runOutcome,
  runControl,
  withAutomationWait,
  runOutput,
  scheduleStatusWord,
} from "./automation-presentation.js";

export interface ScheduleAnchor {
  readonly threadId: string;
  readonly title: string;
  readonly mark: TaskMark;

  /** A missing directory entry must not become a fabricated navigation target. */
  readonly visible: boolean;
}
export interface ScheduleItem {
  readonly id: string;
  readonly name: string;
  readonly kind: TriggerSummary["kind"];
  readonly status: TriggerSummary["status"];
  readonly pauseReason: string | null;
  /** Why an active one does not run now. */
  readonly waitingReason: string | null;
  readonly statusWord: string;
  readonly nextFireAt: string | null;
  readonly latestOccurrence: TriggerSummary["latestOccurrence"];
  /** The Home can name the task even when it is outside the loaded directory. */
  readonly anchorThreadTitle: string;
  readonly anchor: ScheduleAnchor;
  readonly timing: string;
  readonly source: TriggerSource;
  readonly updatedAt: string;
  /** A watch's last observed state; null for anything else, or before it first starts. */
  readonly watch: TriggerSummary["watch"];
}
export interface ScheduleDetail {
  readonly item: ScheduleItem;
  readonly definition: TriggerDetail;
  readonly occurrences: readonly {
    readonly occurrence: TriggerDetail["occurrences"][number];
    readonly error: string | null;
    readonly outcome: string;
    readonly output: string | null;
    readonly replies: readonly (TriggerDetail["downstreamRuns"][number] & {
      readonly outcome: string;
    })[];
  }[];
}
export type ScheduleState<T> = ClientReadState<T> & { readonly error: string | null };

export function scheduleTiming(source: TriggerSource): string {
  if (source.kind !== "schedule") return describeEvent(source.kind, null);
  return source.schedule.kind === "cron"
    ? `${describeRepeating(source.schedule)} · ${source.schedule.timezone}`
    : `Once, ${formatFullMoment(source.schedule.at)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}
function scheduleItem(
  summary: TriggerSummary,
  snapshot: HostSnapshot,
  anchor?: TriggerDetail["anchorThread"],
): ScheduleItem {
  summary = withAutomationWait(summary, snapshot.environments);
  const thread =
    anchor === undefined ? threadInDirectory(summary.anchorThreadId, snapshot) : anchor;
  return {
    id: summary.id,
    name: summary.name,
    kind: summary.kind,
    status: summary.status,
    pauseReason: summary.pauseReason,
    waitingReason: summary.status === "active" ? (summary.waitingReason ?? null) : null,
    statusWord: scheduleStatusWord(summary.status, summary.pauseReason),
    nextFireAt:
      summary.status === "active" && summary.kind === "schedule" ? summary.nextFireAt : null,
    latestOccurrence: summary.latestOccurrence,
    timing: scheduleTiming(summary.source),
    source: summary.source,
    updatedAt: summary.updatedAt,
    watch: summary.watch,
    anchorThreadTitle: summary.anchorThreadTitle,
    anchor: {
      threadId: summary.anchorThreadId,
      visible: thread !== null,
      title: thread?.title ?? "Unavailable task",
      mark: thread ? taskMark(thread) : threadMark(summary.anchorThreadId, snapshot),
    },
  };
}
export function scheduleList(
  summaries: readonly TriggerSummary[],
  snapshot: HostSnapshot,
): readonly ScheduleItem[] {
  return summaries
    .filter(({ status }) => status !== "archived")
    .map((summary) => scheduleItem(summary, snapshot))
    .sort(
      (a, b) =>
        Number(a.status === "paused") - Number(b.status === "paused") ||
        (a.nextFireAt ?? "￿").localeCompare(b.nextFireAt ?? "￿") ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
}
export function scheduleDetail(
  detail: TriggerDetail,
  snapshot: HostSnapshot,
  now = Date.now(),
): ScheduleDetail {
  const latest = detail.occurrences[0];
  const summary: TriggerSummary = {
    ...detail.trigger,
    anchorThreadTitle: detail.anchorThreadTitle,
    source: detail.revision.source,
    watch: detail.activation
      ? {
          observed: detail.activation.observed,
          lastError: detail.activation.lastError,
          contactLostAt: detail.activation.contactLostAt ?? null,
        }
      : null,
    latestOccurrence: latest
      ? {
          id: latest.id,
          environmentId: latest.environmentId,
          sent: latest.sent,
          status: latest.status,
          createdAt: latest.createdAt,
          completedAt: latest.completedAt,
          contactLostAt: latest.contactLostAt ?? null,
          exitCode: latest.exitCode,
          error: triggerOccurrenceErrorMessage(latest.error),
          source: latest.event.source.kind,
        }
      : null,
  };
  return {
    item: scheduleItem(summary, snapshot, detail.anchorThread),
    definition: detail,
    occurrences: detail.occurrences.map((occurrence) => {
      const replies = detail.downstreamRuns
        .filter((reply) => reply.occurrenceId === occurrence.id)
        .map((reply) => ({
          ...reply,
          outcome: automationReplyOutcome(conversationName(reply.threadTitle), reply.run.status),
        }));
      // Only a single task can stand in for the script's successful outcome.
      const reply = replies.length === 1 ? replies[0] : undefined;
      return {
        occurrence,
        replies,
        error: triggerOccurrenceErrorMessage(occurrence.error),
        outcome:
          replies.length > 1 && occurrence.status === "succeeded"
            ? "Script finished"
            : runOutcome(
                occurrence,
                reply ? conversationName(reply.threadTitle) : null,
                reply?.run.status ?? null,
                now,
                snapshot.environments,
              ),
        output: runOutput(occurrence),
      };
    }),
  };
}

export class ScheduleResource<Wire, Data> {
  readonly resource: ClientRead<Wire>;
  readonly client: HostClient;
  readonly #present: (wire: Wire, snapshot: HostSnapshot) => Data;
  readonly #listeners = new Set<() => void>();
  readonly #anchors = new ScheduleAnchorInvalidation();
  #wire: Wire | undefined;
  #wireChanged: (() => void) | null = null;
  #source: ClientReadState<Wire> | null = null;
  #projection = "";
  #state: ScheduleState<Data> = { status: "waiting", data: null, issue: null, error: null };
  constructor(
    client: HostClient,
    read: () => Promise<Wire>,
    present: (wire: Wire, snapshot: HostSnapshot) => Data,
    detail = false,
    anchorThreads: (
      wire: Wire,
      snapshot: HostSnapshot,
    ) => readonly ({ id: string } & ScheduleAnchorState)[] = () => [],
  ) {
    this.client = client;
    this.#present = present;
    this.resource = createClientRead(client, {
      key: detail ? "schedule-detail" : "schedules",
      label: "schedules",
      remember: true,
      read: async (signal) => {
        const revision = this.#anchors.controlRevision;
        const wire = await read();
        signal.throwIfAborted();
        if (revision !== this.#anchors.controlRevision) {
          this.resource.invalidate();
          throw new DOMException("The anchor changed while reading.", "AbortError");
        }
        this.#wire = wire;
        const held = new Map(this.#anchors.anchors);
        this.#anchors.anchors.clear();
        for (const anchor of anchorThreads(wire, client.getSnapshot()))
          this.#anchors.anchors.set(anchor.id, { ...held.get(anchor.id), ...anchor });
        this.#wireChanged?.();
        if (revision !== this.#anchors.controlRevision) this.resource.invalidate();
        return wire;
      },
      subscribeInvalidation: (invalidate) => {
        const release = this.#anchors.retain(client);
        let signature = "";
        const changed = (notify = true) => {
          const snapshot = client.getSnapshot();
          const next = JSON.stringify([
            snapshot.triggerRevision,
            this.#anchors.revision,
            snapshot.threads
              .filter((row) => this.#anchors.anchors.has(row.id))
              .map(
                ({
                  id,
                  status,
                  doneAt,
                  inputQueuePaused,
                  environmentId,
                  harnessInstanceId,
                  modelSelection,
                  accessMode,
                }) => [
                  id,
                  status,
                  doneAt,
                  inputQueuePaused,
                  environmentId,
                  harnessInstanceId,
                  modelSelection,
                  accessMode,
                ],
              ),
            // Running and waiting tasks are shell rows on every client: a Run of it starting or
            // finishing in any of them rereads it.
            this.#wire !== undefined && detail
              ? snapshot.activeTasks.map(({ thread }) => [thread.id, thread.status])
              : null,
          ]);
          if (next !== signature) {
            if (signature && notify) invalidate();
            signature = next;
          }
          this.#listeners.forEach((listener) => listener());
        };
        this.#wireChanged = () => changed(false);
        const unsubscribe = client.subscribe(changed);
        changed();
        return () => {
          unsubscribe();
          release();
          this.#wire = undefined;
          this.#wireChanged = null;
        };
      },
    });
  }
  get retained(): boolean {
    return this.#listeners.size > 0;
  }
  getSnapshot = (): ScheduleState<Data> => {
    const source = this.resource.getSnapshot();
    if (source.status !== "ready" && source === this.#source) return this.#state;
    const snapshot = this.client.getSnapshot();
    const projection = JSON.stringify([
      snapshot.threads.map(({ id, title, icon, color }) => [id, title, icon, color]),
      snapshot.tasks,
      snapshot.activeTasks,
      snapshot.environments.map((env) => [env.id, tasksOffLabel(env)]),
      Math.floor(Date.now() / 60_000),
    ]);
    if (source === this.#source && projection === this.#projection) return this.#state;
    this.#source = source;
    this.#projection = projection;
    this.#state =
      source.status === "ready"
        ? {
            ...source,
            data: this.#present(source.data, snapshot),
            error: source.issue ? presentClientIssue(source.issue).title : null,
          }
        : { ...source, error: source.issue ? presentClientIssue(source.issue).title : null };
    return this.#state;
  };
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    const release = this.resource.subscribe(listener);
    return () => {
      release();
      this.#listeners.delete(listener);
    };
  };
  refresh = (): Promise<void> => this.resource.refresh();
  invalidate = (): void => this.resource.invalidate();
  evict = (): void => this.resource.evict();
  dispose = (): void => this.resource.dispose();
}

interface ManualRunRequest {
  readonly key: string;
  readonly scope: string | null;
  readonly before: ReadonlySet<string> | undefined;
  receipt?: Pick<TriggerOccurrence, "id" | "createdAt">;
}

// triggers.get returns the running occurrence first, then the most recent ones.
const detailHistoryLimit = 25;

function inProgress(run: TriggerOccurrence) {
  return run.status === "pending" || run.status === "running";
}

export class SchedulesClient {
  readonly list: ScheduleResource<readonly TriggerSummary[], readonly ScheduleItem[]>;
  readonly #byThread = new Map<
    string,
    ScheduleResource<readonly TriggerSummary[], readonly ScheduleItem[]>
  >();
  readonly #details = new Map<string, ScheduleResource<TriggerDetail, ScheduleDetail>>();
  readonly #runs = new Map<string, ManualRunRequest>();
  readonly #actions: ReturnType<
    typeof createClientActionFamily<
      {
        readonly triggerId: string;
        readonly action: "pause" | "resume" | "run";
        readonly idempotencyKey: string;
      },
      HostApiCommandOutput
    >
  >;
  readonly client: HostClient;
  readonly deploymentId: string | undefined;
  constructor(client: HostClient, deploymentId?: string) {
    this.client = client;
    this.deploymentId = deploymentId;
    this.#actions = createClientActionFamily(client, {
      label: "change this schedule",
      execute: ({ triggerId, action, idempotencyKey }) =>
        client.dispatch(
          action === "run"
            ? { type: "trigger.run", triggerId, idempotencyKey }
            : {
                type: "trigger.status.set",
                triggerId,
                idempotencyKey,
                status: action === "pause" ? "paused" : "active",
              },
        ),
    });
    this.list = this.#listResource();
  }
  #listResource(
    anchorThreadId?: string,
  ): ScheduleResource<readonly TriggerSummary[], readonly ScheduleItem[]> {
    return new ScheduleResource<readonly TriggerSummary[], readonly ScheduleItem[]>(
      this.client,
      () => listAutomations(this.client, anchorThreadId),
      scheduleList,
      false,
      (summaries, snapshot) =>
        summaries.map(
          ({ anchorThreadId: id }) => snapshot.threads.find((row) => row.id === id) ?? { id },
        ),
    );
  }
  #invalidateLists(): void {
    this.list.invalidate();
    for (const resource of this.#byThread.values()) resource.invalidate();
  }
  listFor(
    anchorThreadId?: string | null,
  ): ScheduleResource<readonly TriggerSummary[], readonly ScheduleItem[]> {
    if (!anchorThreadId) return this.list;
    let resource = this.#byThread.get(anchorThreadId);
    if (!resource) {
      resource = this.#listResource(anchorThreadId);
      this.#byThread.set(anchorThreadId, resource);
    }
    return resource;
  }
  detail(triggerId: string): ScheduleResource<TriggerDetail, ScheduleDetail> {
    let resource = this.#details.get(triggerId);
    if (!resource) {
      resource = new ScheduleResource<TriggerDetail, ScheduleDetail>(
        this.client,
        async () => unwrapRpcResult(await this.client.rpc["triggers.get"]({ triggerId })),
        scheduleDetail,
        true,
        (wire, snapshot) => [
          wire.anchorThread ??
            snapshot.threads.find(({ id }) => id === wire.trigger.anchorThreadId) ?? {
              id: wire.trigger.anchorThreadId,
            },
        ],
      );
      this.#details.set(triggerId, resource);
    }
    return resource;
  }
  async endRun(occurrence: TriggerOccurrence) {
    const { id: occurrenceId, triggerId } = occurrence;
    const action = runControl(occurrence);
    if (!action) return null;
    const answer = await this.client.dispatch({
      idempotencyKey: mutationIdempotencyKey(`trigger-cancel:${occurrenceId}`),
      occurrenceId,
      triggerId,
      ...(action !== "Mark unknown" && occurrence.canStop ? { stopRunning: true as const } : {}),
      type: "trigger.cancel",
    });
    this.detail(triggerId).invalidate();
    this.#invalidateLists();
    if (answer.type !== "trigger.cancel") return null;
    if (answer.stoppingOccurrenceId === occurrenceId) return "Stopping";
    if (!answer.canceledOccurrenceIds.includes(occurrenceId)) return null;
    return action === "Mark unknown" ? "Marked unknown" : "Canceled";
  }
  #runEnded(triggerId: string, request: ManualRunRequest): boolean {
    const state = this.detail(triggerId).resource.getSnapshot();
    if (state.status !== "ready") return false;
    const runs = state.data.occurrences;
    const receipt = request.receipt;
    if (receipt) {
      const run = runs.find(({ id }) => id === receipt.id);
      // A terminal state stays terminal while history refreshes.
      if (run) return !inProgress(run);
      // The receipt can also fall off a full page of newer completed runs.
      const createdAt = Date.parse(receipt.createdAt);
      return (
        !state.stale &&
        runs.length >= detailHistoryLimit &&
        runs.every((r) => !inProgress(r) && Date.parse(r.createdAt) >= createdAt)
      );
    }
    // With no receipt, look for a new manual run since the tap. The Home supplies its input.
    const before = request.before;
    if (!before || state.stale || runs.some(inProgress)) return false;
    return runs.some((run) => run.event.source.kind === "manual" && !before.has(run.id));
  }
  prepareRun(triggerId: string) {
    const prior = this.#runs.get(triggerId);
    if (prior && prior.scope === clientScopeKey(this.client.connection.getSnapshot().scope)) {
      const sending = this.#actions.for(`${triggerId}:run`).getSnapshot().running;
      if (sending || !this.#runEnded(triggerId, prior)) return { key: prior.key, retry: true };
    }
    return { key: mutationIdempotencyKey(`schedule:${triggerId}:run`), retry: false };
  }
  act(
    triggerId: string,
    action: "pause" | "resume" | "run",
    idempotencyKey?: string,
  ): Promise<ActionOutcome<HostApiCommandOutput>> {
    const identity = `${triggerId}:${action}`;
    const owner = this.#actions.for(identity);
    const key =
      idempotencyKey ??
      (action === "run"
        ? this.prepareRun(triggerId).key
        : mutationIdempotencyKey(`schedule:${identity}`));
    const joined = owner.getSnapshot().running;
    const pending = owner.run({ triggerId, action, idempotencyKey: key });
    if (joined) return pending;
    const prior = this.#runs.get(triggerId);
    if (action === "run" && prior?.key !== key) {
      const detail = this.detail(triggerId).resource.getSnapshot();
      this.#runs.set(triggerId, {
        key,
        scope: clientScopeKey(this.client.connection.getSnapshot().scope),
        before:
          detail.status === "ready" && !detail.stale
            ? new Set(detail.data.occurrences.map(({ id }) => id))
            : undefined,
      });
    }
    void pending.then((outcome) => {
      const request = this.#runs.get(triggerId);
      if (action === "run" && request?.key === key) {
        if (outcome.kind === "confirmed" && outcome.value.type === "trigger.run") {
          const run = outcome.value.occurrence;
          if (inProgress(run)) request.receipt = { id: run.id, createdAt: run.createdAt };
          else this.#runs.delete(triggerId);
        } else if (prior !== request && outcome.kind !== "unconfirmed") {
          this.#runs.delete(triggerId);
        }
      }
      if (outcome.kind === "confirmed") {
        this.detail(triggerId).invalidate();
        this.#invalidateLists();
      } else if (outcome.kind === "unconfirmed") this.detail(triggerId).invalidate();
    });
    return pending;
  }
}
const clients = new WeakMap<HostClient, Map<string, SchedulesClient>>();
export function schedulesClient(client: HostClient, deploymentId?: string): SchedulesClient {
  let scopes = clients.get(client);
  if (!scopes) {
    scopes = new Map();
    clients.set(client, scopes);
  }
  const key = deploymentId ?? "";
  let schedules = scopes.get(key);
  if (!schedules) {
    schedules = new SchedulesClient(client, deploymentId);
    scopes.set(key, schedules);
  }
  return schedules;
}
