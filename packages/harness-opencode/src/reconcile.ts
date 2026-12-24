import type { OpencodeApi } from "./api.js";
import { harnessFailure, providerFailure } from "./failures.js";
import {
  historyClockSkewGraceMs,
  type HistoryMessage,
  type OpencodeForm,
  type OpencodeJob,
  type PermissionRequest,
} from "./protocol.js";
import { whileAlive } from "./server.js";
import type { OpencodeTurn, TurnOutcome } from "./turn.js";

interface ReconcileOptions {
  readonly api: OpencodeApi;
  readonly turn: OpencodeTurn;
  readonly signal: AbortSignal;
  readonly secrets: readonly string[];
  readonly settleMs: number;
  readonly serverRestarted?: boolean;
  readonly serverExitCause?: unknown;
  readonly promptDelivered: (at: number) => void;
  readonly registerJob: (job: OpencodeJob) => void;
  readonly permission: (request: PermissionRequest) => void;
  readonly form: (form: OpencodeForm) => void;
  readonly closeMissingRequests: (ids: ReadonlySet<string>, sessions: ReadonlySet<string>) => void;
}

export async function reconcileTurn(options: ReconcileOptions): Promise<void> {
  const { turn, signal, secrets } = options;
  const api = options.api.withSignal(signal);
  const wait = <T>(promise: Promise<T>) => whileAlive(signal, promise);
  const [active, subagents, images, inbox, root] = await wait(
    Promise.all([
      api.activeSessions(),
      api.jobs(turn.root, "subagent", true),
      api.jobs(turn.root, "image", true),
      api.inbox(turn.root),
      backfill(api, turn.root, turn.startedAt, turn.promptId),
    ]),
  );
  if (turn.terminal) return;
  const inboxIds = new Set(inbox.map((item) => item.id));
  if (root.foundPrompt) options.promptDelivered(root.foundPrompt.time.created);
  if (!turn.delivered) {
    if (options.serverRestarted && !turn.sending && turn.admitted && !inboxIds.has(turn.promptId)) {
      turn.executionOpen = false;
      turn.outcome ??= turn.interruptRequested
        ? { status: "interrupted" }
        : {
            status: "failed",
            error: harnessFailure(
              options.serverExitCause ?? new Error("OpenCode server restarted before prompt ran"),
              "OpenCode server exited during turn",
              secrets,
            ),
          };
      turn.delivered = true;
    }
    return;
  }

  const running = new Set(Object.keys(active));
  const jobs = [...subagents, ...images].filter(
    (job) =>
      turn.jobs.has(job.id) || job.time.started >= turn.startedAt || job.status === "running",
  );
  // Nested jobs refer to their parent sessions. Register parents first even when
  // the API's ordering differs from the order in which the jobs began.
  const jobsByParent = new Map<string, OpencodeJob[]>();
  for (const job of jobs) {
    const siblings = jobsByParent.get(job.sessionID) ?? [];
    siblings.push(job);
    jobsByParent.set(job.sessionID, siblings);
  }
  const parents = new Set([turn.root, ...turn.children.keys()]);
  for (const parent of parents) {
    for (const job of jobsByParent.get(parent) ?? []) {
      options.registerJob(job);
      if (job.childSessionID) parents.add(job.childSessionID);
    }
  }

  const sessions = new Set([turn.root, ...turn.children.keys()]);
  const history = await wait(
    Promise.all(
      [...sessions].map((id) => (id === turn.root ? root : backfill(api, id, turn.startedAt))),
    ),
  );
  if (turn.terminal) return;

  const requestResults = await wait(
    Promise.all(
      [...sessions].map(async (id) => {
        if (id !== turn.root && !running.has(id)) return { permissions: [], forms: [] };
        const [permissions, forms] = await Promise.all([api.permissions(id), api.forms(id)]);
        return { permissions, forms };
      }),
    ),
  );
  const pending = new Set<string>();
  for (const { permissions, forms } of requestResults) {
    for (const request of permissions) {
      pending.add(request.id);
      options.permission(request);
    }
    for (const form of forms) {
      pending.add(form.id);
      options.form(form);
    }
  }
  options.closeMissingRequests(pending, sessions);

  if (turn.terminal) return;
  const historyIds = new Set(root.messages.map((item) => item.id));
  for (const item of inbox) {
    if (item.type === "synthetic")
      turn.noteSynthetic(turn.root, item.id, item.payload?.metadata, item.payload?.text, true);
  }
  for (const id of turn.steers.keys()) {
    if (
      historyIds.has(id) ||
      (turn.steers.get(id)?.delivery !== "sending" && !running.has(turn.root) && !inboxIds.has(id))
    ) {
      turn.settleInbox(id);
    }
  }
  let index = 0;
  for (const sessionId of sessions) {
    const result = history[index++];
    if (!result) continue;
    if (sessionId !== turn.root && running.has(sessionId)) turn.ensureChildNode(sessionId);
    for (const item of result.messages) turn.backfillMessage(sessionId, item);
    if (sessionId === turn.root || running.has(sessionId)) continue;
    if (result.idle) {
      const status = idleOutcome(result.idle, secrets).status;
      const knownJob = [...turn.jobs.values()].find(
        ({ info }) => info.childSessionID === sessionId,
      );
      if (
        knownJob?.info.status === "running" &&
        result.idle.time.created >= knownJob.info.time.started
      ) {
        turn.noteJob({
          ...knownJob.info,
          status:
            status === "interrupted" ? "cancelled" : status === "failed" ? "error" : "completed",
        });
      }
      turn.finishChild(sessionId, status);
    }
  }

  if (running.has(turn.root) && (!root.idle || (await wait(api.activeSessions()))[turn.root])) {
    turn.executionOpen = true;
    return;
  }
  if (root.foundPrompt && root.idle && root.idle.time.created >= turn.lastIdleAt) {
    turn.lastIdleAt = root.idle.time.created;
    turn.executionOpen = false;
    const outcome = idleOutcome(root.idle, secrets, turn.freeModel);
    if (outcome.status !== "interrupted" || turn.outcome?.status !== "failed")
      turn.outcome = outcome;
  } else if (options.serverRestarted && !inboxIds.has(turn.promptId)) {
    // The previous server crashed before persisting a terminal idle record and is
    // no longer executing this session on restart: flush partial text and settle.
    turn.closeOpenBlocks();
    turn.executionOpen = false;
    turn.outcome ??= turn.interruptRequested
      ? { status: "interrupted" }
      : {
          status: "failed",
          error: harnessFailure(
            options.serverExitCause ?? new Error("OpenCode server restarted before turn finished"),
            "OpenCode server exited during turn",
            secrets,
          ),
        };
  }
  if (inbox.length === 0) turn.releaseLostReports(Date.now(), options.settleMs);
}

function idleOutcome(
  idle: HistoryMessage,
  secrets: readonly string[],
  freeModel = false,
): TurnOutcome {
  if (idle.outcome === "succeeded") return { status: "completed" };
  if (
    idle.outcome === "interrupted" &&
    (idle.reason === undefined || idle.reason === "user" || idle.reason === "superseded") &&
    (idle.error === undefined || idle.error.type === "user" || idle.error.type === "superseded")
  )
    return { status: "interrupted" };
  return {
    status: "failed",
    error: providerFailure(
      idle.error ??
        (idle.reason
          ? { type: idle.reason, message: `OpenCode interrupted the execution (${idle.reason})` }
          : undefined),
      secrets,
      freeModel,
    ),
  };
}

async function backfill(api: OpencodeApi, sessionId: string, startedAt: number, promptId?: string) {
  const messages: HistoryMessage[] = [];
  let foundPrompt: HistoryMessage | undefined;
  let idle: HistoryMessage | undefined;
  for await (const item of api.paginateMessages(sessionId)) {
    if (item.id === promptId) {
      foundPrompt = item;
      break;
    }
    if (item.time.created < startedAt - historyClockSkewGraceMs) break;
    if (item.time.created < startedAt && !promptId) continue;
    messages.push(item);
    if (!idle && item.type === "idle") idle = item;
  }
  if (promptId && !foundPrompt) return { foundPrompt, messages: [] };
  return { foundPrompt, idle, messages: messages.reverse() };
}
