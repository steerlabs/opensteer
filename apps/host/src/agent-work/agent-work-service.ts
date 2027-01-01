import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  AgentGrantSchema,
  AgentOperationEndingSchema,
  OpensteerError,
  ToolBlockedError,
  agentOperationEndingOf,
  agentOperationEndingSentence,
  agentOperationEndingWords,
  agentOperationHoldMs,
  operationReview,
  agentWorkIdleMs,
  consentAllowsSignInCopies,
  refused,
  requestOperationCallsMaxLength,
  type BrowserProfileId,
  type AgentConnectionId,
  type AgentLive,
  type AgentOperationDecision,
  type AgentOperationEnding,
  type AgentOperationId,
  type AgentOperationTarget,
  type RequestId,
  type RequestResponse,
  type RequestPresentation,
  type TabId,
  type ThreadAccessMode,
  type ToolFailureReceipt,
  type UserId,
} from "@opensteer/core";
import {
  admitAgentOperation,
  ownsConsentBrowser,
  waitingForAccess,
  agentOperationGrantTarget,
  agentWorkBinding,
  agentWorkOpen,
  admitExecution,
  assertHomeMayStartWork,
  askForAgentOperation,
  closeAgentWork,
  connectionEndReason,
  decideAgentOperation,
  type AgentOperationWrittenDecision,
  type OperationReviewTarget,
  expireAgentOperationRequests,
  findAgentOperation,
  findSignInQuestion,
  signInChangeTool,
  signInCopyTool,
  signInQuestionTool,
  handOffAgentOperation,
  idleAgentWork,
  anyAgentWorkOpen,
  openAgentWork,
  operationPage,
  reachesTarget,
  readAgentOperation,
  refuseUnsentHandedOffAgentOperation,
  reopenAgentOperation,
  respondToAgentOperation,
  resumeAgent,
  settleAgentOperation,
  settleOrphanedAgentOperations,
  stopAgent,
  touchAgentWork,
  type AgentOperationRow,
  type AgentWorkBinding,
  type AgentWorkCloseReason,
  type AgentWorkClosing,
  type ExecutionAuthority,
  type ExecutionGrantTarget,
  type OpensteerStore,
} from "@opensteer/database";
import { browserProfileAccessWarning, controlWarning } from "@opensteer/protocol";
import { quotedName } from "@opensteer/protocol/command-review";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { DeadlineDrain } from "@opensteer/shared/deadlineDrain";
import { isConfirmedCommandFailure } from "../commands/command-effect.js";
import { AgentLiveWork, type AgentWorkGeneration } from "./agent-live-work.js";
import { isSettledScriptDeadline } from "../computer-use/computer-repl/computer-repl-service.js";
import { ReplFailureSchema, type ReplFailure } from "../computer-use/computer-repl/messages.js";

import type { TabActor } from "../tabs/ports.js";
import { signInQuestion } from "./sign-in-question.js";

/** How long one executor call may take before its signal aborts. */
const defaultExecutionMs = 120_000;

type PruneBindingTabs = (
  connectionId: string,
  actor: Extract<TabActor, { kind: "browser-binding" }>,
  watchedTab: TabId | null,
  canRelease: (grantRevision: number | undefined) => boolean,
) => Promise<boolean | null>;

function directOperationAction(tool: string, target: string): string {
  switch (tool) {
    case "tab_open":
      return `open a tab in ${target}`;
    case "tab_close":
      return `close a tab in ${target}`;
    case "tab_list":
      return `list tabs in ${target}`;
    case "browser_use":
      return `run a script in ${target}`;
    case "browser_connect":
      return `take direct control of ${target}`;
    case "computer_use":
      return `use ${target}`;
    case "plugin_call":
      return `change ${target}`;
    case "plugin_execute":
      return `run a script using ${target}`;
    case "plugin_resume":
      return `continue work using ${target}`;
    case "ask_person":
      return "ask you a question";
    case "saved_login_request":
      return `use a saved login in ${target}`;
    case "card_request":
      return `use a saved card in ${target}`;
    default:
      return `act on ${target}`;
  }
}

export function directOperationCopy(
  tool: string,
  target: OperationReviewTarget,
  agent: string,
  effect: "read" | "write" = "write",
) {
  const phone = target.grant.kind === "device-thing" && target.grant.thing === "screen";
  const device = target.device?.name;
  const action =
    directOperationAction(tool, target.name) +
    (tool === "computer_use" && device && !phone ? ` on ${device}` : "");
  const quotedAgent = quotedName(agent);
  const title =
    tool === "browser_connect" || tool === "computer_use" || tool === "plugin_call"
      ? `Let ${quotedAgent} ${action}?`
      : `${action[0]!.toUpperCase()}${action.slice(1)}?`;
  const context = device ? (phone ? device : `${target.name} · ${device}`) : null;
  const profile = target.grant.kind === "browser-profile";
  const description =
    profile && tool === "browser_connect" ? `control its own pages in ${target.name}` : action;
  const warning =
    profile && (tool === "browser_connect" || tool === "browser_use")
      ? browserProfileAccessWarning
      : tool === "computer_use" && effect === "write"
        ? controlWarning(target.grant)
        : null;
  const sentence = `${quotedAgent} wants to ${description}.${warning ? ` ${warning}` : ""}`;
  return { title, summary: context ? `${context}\n${sentence}` : sentence };
}

/** What an executor gets: a signal tied to Stop, Disconnect, narrowing and its deadline. */
export interface DirectOperationContext {
  readonly connectionId: AgentConnectionId;
  /** The generation of the agent's open work it runs in. */
  readonly generation: number;
  readonly operationId: AgentOperationId;
  readonly requestId: RequestId | null;
  readonly requiresOwnBrowser?: true;
  readonly browserApprovalExpiresAt?: number;
  readonly grantRevision: number;
  readonly mode: ThreadAccessMode;
  /** The binding every downstream check resolves (`agent:<connectionId>:<generation>`). */
  readonly bindingId: AgentWorkBinding;
  readonly ownerUserId: UserId;
  readonly signal: AbortSignal;
  readonly deadline: number;
  /**
   * Re-admits the agent's open work and the exact target under the authority this operation was
   * handed off with. Call it before every command, including on a cached binding; it throws a
   * refusal once the work closed, the person stopped the agent, the grant changed or the target is
   * no longer reached.
   */
  recheck(): Promise<void>;
  /** The REPL hands a command to the browser only after this check passes. */
  beforeBrowserCommand(): Promise<void>;
  /** One step already changed the target. A later refusal cannot undo it. */
  committedStep(): void;

  /** Bound to this execution, even if another call uses the same binding. */
  workingIn(tabId: TabId): void;
  readonly computerSubmitted?: () => void;
  readonly computerStopped?: () => never;
}

/** An executor's way to say it cannot tell whether its effect happened. */
export class OperationOutcomeUnknown extends Error {
  /** Why, where the Home knows it (the standing a recheck read); else its words may name it. */
  readonly ending: AgentOperationEnding | null;
  readonly next: string | null;
  constructor(
    message?: string,
    ending: AgentOperationEnding | null = null,
    next: string | null = null,
  ) {
    super(message);
    this.ending = ending;
    this.next = next;
  }
}

export class AgentOperationFailure extends Error {
  readonly receipt: ToolFailureReceipt;
  override readonly cause: unknown;

  constructor(cause: unknown, receipt: ToolFailureReceipt) {
    super(cause instanceof Error ? cause.message : "The operation failed.");
    this.cause = cause;
    this.receipt = receipt;
  }
}

export interface DirectOperation<Result> {
  readonly ownerUserId: UserId;
  readonly agentConnectionId: AgentConnectionId;
  readonly operationKey: string;
  readonly tool:
    | "browser_use"
    | "browser_connect"
    | "computer_use"
    | "computer_apps"
    | "tab_list"
    | "plugin_call"
    | "plugin_execute"
    | "plugin_resume"
    | "ask_person"
    | "show_to_person"
    | "card_request"
    | "saved_login_request"
    | typeof signInQuestionTool
    | typeof signInCopyTool
    | typeof signInChangeTool;
  /** The call's canonical arguments; their digest makes a repeat idempotent. */
  readonly input: unknown;
  /** The concrete target, or null for a read the tool itself filters by the grant. */
  readonly target: AgentOperationTarget | null;
  /** Shown for a null target, such as "Your tabs". */
  readonly targetName?: string;
  readonly targetGeneration?: string | null;

  readonly effect: "read" | "write";
  /**
   * `false`: when the person must answer, return `pending` with its Request at once instead of
   * holding the call. A plugin's sandbox code asks this; it reads the outcome by the same key later.
   */
  readonly hold?: false;
  /** The exact script or calls, shown in full to the person who reviews it. */
  readonly calls: string;
  /** The agent's own reason, kept apart and marked as its words. */
  readonly reason?: string | undefined;
  readonly timeoutMs?: number;
  readonly question?: () => Promise<Extract<RequestPresentation, { kind: "form" }>>;
  /** Passwords owns the sole approval Request and never fills during this operation. */
  readonly passwordsApproval?: true;
  /** A resumed plugin run continues the program the person already approved. */
  readonly continuationApproval?: Pick<
    AgentOperationRow,
    "decision" | "generation" | "grantRevision"
  >;
  readonly reportReplay?: true;
  readonly replay?: (
    row: AgentOperationRow,
    execution: ExecutionAuthority,
  ) => Promise<Result | undefined>;
  readonly execute: (context: DirectOperationContext) => Promise<Result>;
  /** A bounded, redacted record of the result, for the activity list. */
  readonly summarize?: (result: Result) => Readonly<Record<string, unknown>> | null;
  readonly scriptFailure?: (result: Result) => ReplFailure | undefined;
}

export type DirectOperationResult<Result> = { readonly replayed?: true } & (
  | {
      readonly status: "completed";
      readonly operationId: AgentOperationId;
      /** Absent on a repeat of a finished call: the summary is all the Home keeps. */
      readonly result?: Result;
      readonly summary?: Readonly<Record<string, unknown>> | null;
    }
  | {
      readonly status: "pending";
      readonly operationId: AgentOperationId;
      readonly requestId: RequestId | null;
      readonly next: string;
    }
  | {
      readonly status: "failed";
      readonly operationId: AgentOperationId;
      readonly next: string;
      readonly scriptError?: ReplFailure;
      readonly result?: Result;
    }
  | {
      readonly status: "unknown";
      readonly operationId: AgentOperationId;
      readonly next: string;
      readonly result?: Result;
      readonly scriptError?: ReplFailure;
    }
);

export const pendingNext = `Call the same tool again with the same arguments and this operationId to wait up to ${agentOperationHoldMs / 1_000} seconds for the person. If it is still pending, call again, but not in a tight loop.`;
export const unknownNext = agentOperationEndingSentence("contact-lost");
export const scriptFailedNext =
  "Earlier steps may have taken effect. Check the current state before trying again.";

export function failedScriptNext(
  summary: Readonly<Record<string, unknown>> | null,
  error: ReplFailure,
): string {
  return (summary?.settledScriptDeadline === true && error.next) || scriptFailedNext;
}

function keepsScriptDiagnostics(ending: AgentOperationEnding | null): boolean {
  return ending === null || ending === "contact-lost";
}

export function storedScriptError(row: Pick<AgentOperationRow, "ending" | "resultSummary">) {
  return keepsScriptDiagnostics(row.ending)
    ? ReplFailureSchema.safeParse(row.resultSummary?.scriptError).data
    : undefined;
}
const interruptedNext =
  "Part of it may have happened. Check the current state before doing anything else.";

/** The cause of a connection's cleanup, as an operation it cut reads it. */
export function connectionCleanupEnding(
  reason: "revoked" | "expired" | "narrowed",
): AgentOperationEnding {
  return reason === "revoked" ? "disconnected" : reason;
}

/**
 * The abort a cause sends to work in flight. The agent reads its message; the operation's record
 * keeps the cause (`details.ending`). Without a known cause, the access ended. The person's Stop
 * carries the reason every later call of the agent is refused with (`AgentStopped`).
 */
function endedBy(
  ending: AgentOperationEnding | null,
  reason = ending === "stopped" ? agentStoppedReason : "authority-changed",
): OpensteerError {
  return new OpensteerError({
    code: "forbidden",
    reason,
    message: ending
      ? agentOperationEndingWords[ending].message
      : "The connected agent's access to this work ended.",
    ...(ending ? { details: { ending } } : {}),
  });
}

/** The reason the person's Stop refuses with: the store's (`AgentStopped`) and an abort's alike. */
const agentStoppedReason = "agent-stopped";
/**
 * The reason the person's Stop of the device a call works on refuses with: it ends that work and
 * never the agent, so nothing sends the agent to Resume.
 */
const workStoppedReason = "work-stopped";
const macStopMessage =
  "The person stopped your work on this Mac. You can continue elsewhere. Do not use this Mac again unless the person asks you to.";

function macStopFailure(operationId: AgentOperationId, status: "refused" | "unknown") {
  return new AgentOperationFailure(
    new OpensteerError({
      code: "forbidden",
      reason: workStoppedReason,
      message: macStopMessage,
      next: status === "refused" ? "Nothing was sent." : "Part of it may have happened.",
    }),
    { operationId, status, ending: "stopped" },
  );
}

/** A repeat keeps the scope of the original Stop, even after the work has closed. */
export function throwIfMacStopped(row: AgentOperationRow) {
  if (
    row.tool === "computer_use" &&
    row.ending === "stopped" &&
    row.resultSummary?.reason === workStoppedReason &&
    (row.state === "refused" || row.state === "unknown")
  )
    throw macStopFailure(row.id, row.state);
}

/** The cause an abort carries, if any. */
function endingOfAbort(error: OpensteerError): AgentOperationEnding | null {
  return AgentOperationEndingSchema.safeParse(error.details?.ending).data ?? null;
}

/**
 * What the agent reads for an operation whose outcome is unknown, by its recorded cause: the live
 * answer and every replay of it. Where the executor said in the Home's own words what was lost
 * (which call of a batch, which device), those words stand in for the general sentence.
 */
export function unknownOperationNext(
  ending: AgentOperationEnding | null | undefined,
  words?: string,
): string {
  return words
    ? `${words} ${agentOperationEndingWords["contact-lost"].next}`
    : agentOperationEndingSentence(ending ?? "contact-lost");
}

const unknownWordsMaxLength = 500;

/**
 * The executor's own words for an unknown outcome the Home knows no cause of, bounded for the
 * operation's row. Every thrower composes them from the Home's sentences: never a server's or a
 * tool's output.
 */
function unknownOutcomeWords(
  error: unknown,
  ending: AgentOperationEnding | null,
): string | undefined {
  if (ending !== null || !(error instanceof OperationOutcomeUnknown)) return undefined;
  return error.message.trim().slice(0, unknownWordsMaxLength) || undefined;
}

/** Those words as the operation's row keeps them, for every replay of its answer. */
export function storedUnknownWords(
  row: Pick<AgentOperationRow, "state" | "ending" | "resultSummary">,
): string | undefined {
  const words = row.resultSummary?.unknown;
  return row.state === "unknown" && row.ending === null && typeof words === "string"
    ? words
    : undefined;
}

/** What an operation cut by its work's close reads as its cause; going quiet is none. */
const closeEnding: Readonly<Record<AgentWorkCloseReason, AgentOperationEnding | null>> = {
  stopped: "stopped",
  revoked: "disconnected",
  expired: "expired",
  narrowed: "narrowed",
  idle: null,
};

export function operationArgumentDigest(tool: string, input: unknown): string {
  const args =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? Object.fromEntries(
          Object.entries(input).filter(
            ([key]) => !["taskId", "operationId", "operationKey"].includes(key),
          ),
        )
      : input;
  return createHash("sha256")
    .update(canonicalJson({ tool, input: args }))
    .digest("hex");
}

/** A raw browser connection as its agent copies sign-ins from the browser it reaches. */
interface SignInCopy {
  readonly work: AgentWorkGeneration;
  readonly ownerUserId: UserId;
  readonly target: AgentOperationTarget;
  readonly browserSessionId: string;
}

export const signInsUnavailable = "This agent may not use the cookies of this browser.";
const signInsAsked =
  "Opensteer asked the person whether you may copy sign-ins from this browser. They have not answered yet. Try again once they have.";
const signInsDeclined =
  "The person did not allow copying sign-ins from this browser. Go on without its cookies.";

export class AgentWorkService {
  readonly #store: OpensteerStore;
  readonly #controls = new KeyedMutationQueue();
  readonly #closeBinding: (bindingId: AgentWorkBinding, reason: string) => void | Promise<void>;
  readonly #onError: (error: unknown) => void;
  /** One controller per generation of open work with work in this process; aborted as it closes. */
  readonly #work = new Map<
    AgentWorkBinding,
    { readonly controller: AbortController; work: number }
  >();
  /**
   * The latest generation of each agent's work this process saw close (or start closing, while a
   * Disconnect waits on its device), with the abort it sent: work handed off on it after that
   * moment, a hand-off that committed just before a Stop, never runs.
   */
  readonly #closed = new Map<
    AgentConnectionId,
    { readonly generation: number; readonly signal: AbortSignal }
  >();
  /**
   * Each agent's open work this process ran, with its owner and the grant it last ran under, until
   * its close is handled: what it left open elsewhere (a tab it holds, a script context, a raw CDP
   * client) outlives its calls, so a connection's change closes it even when no call is running.
   */
  readonly #worked = new Map<
    AgentConnectionId,
    { readonly ownerUserId: UserId; readonly generation: number; grantRevision: number }
  >();
  /** Concurrent resumes join an operation already executing. */
  readonly #running = new Map<
    AgentOperationId,
    {
      readonly controller: AbortController;
      readonly result: Promise<DirectOperationResult<unknown>>;
      readonly connectionId: AgentConnectionId;
      readonly generation: number;
      readonly profileId?: string;
      /** The grant revision it was admitted under: a narrowing stops it only when it is older. */
      readonly grantRevision: number;
      readonly mode: ThreadAccessMode;
    }
  >();
  readonly #decisions = new EventEmitter();
  /** Each agent's question about copying sign-ins, while its commands wait on the answer. */
  readonly #signInQuestions = new Map<AgentConnectionId, Promise<AgentOperationRow>>();
  /** What each agent is doing now and where, for its owner; in memory only. */
  readonly liveWork: AgentLiveWork;
  readonly #resetBinding: (
    bindingId: AgentWorkBinding,
    minimumGrantRevision?: number,
  ) => void | Promise<void>;
  readonly #releaseBindingPlaces: (bindingId: AgentWorkBinding) => void;
  readonly #pruneBindingTabs: PruneBindingTabs;

  readonly #resetRevision = new Map<AgentConnectionId, number>();
  readonly #holdMs: number;
  readonly #executionMs: number;
  readonly #sweeper: DeadlineDrain;
  /** Work last active before this is the last process's: nothing here holds it (`start`). */
  readonly #startedAt = new Date();
  #sweeping = false;

  constructor(options: {
    readonly store: OpensteerStore;
    /**
     * Closes what a closed binding holds open elsewhere: raw CDP, browser attachments and script
     * state, computer work, plugin runs.
     */
    readonly closeBinding?: (bindingId: AgentWorkBinding, reason: string) => void | Promise<void>;
    readonly onError?: (error: unknown) => void;
    /** How long a call waits for the person's decision before it returns pending. */
    readonly holdMs?: number;
    /** An operation's own bound when it names none (two minutes; tests shorten it). */
    readonly executionMs?: number;
    /** Tells the person who owns the Home what an agent is doing now and where, when that changes. */
    readonly onLiveWork?: (ownerUserId: UserId, notice: AgentLive) => void;
    /**
     * After older work settles on a narrowing: dispose the old script contexts and attachments.
     */
    readonly resetBinding?: (
      bindingId: AgentWorkBinding,
      minimumGrantRevision?: number,
    ) => void | Promise<void>;
    /** Let go of all the tabs a binding holds. */
    readonly releaseBindingPlaces?: (bindingId: AgentWorkBinding) => void;
    /** Release unreachable tabs; returns whether Watch lost its tab, or null if deferred. */
    readonly pruneBindingTabs?: PruneBindingTabs;
  }) {
    this.#store = options.store;
    this.liveWork = new AgentLiveWork(options.onLiveWork ?? (() => {}));
    this.#resetBinding = options.resetBinding ?? (() => {});
    this.#releaseBindingPlaces = options.releaseBindingPlaces ?? (() => {});
    this.#pruneBindingTabs = options.pruneBindingTabs ?? (async () => false);

    this.#holdMs = options.holdMs ?? agentOperationHoldMs;
    this.#executionMs = options.executionMs ?? defaultExecutionMs;
    this.#closeBinding = options.closeBinding ?? (() => {});
    this.#onError = options.onError ?? (() => {});
    this.#decisions.setMaxListeners(0);
    this.#sweeper = new DeadlineDrain({
      onError: this.#onError,
      drain: async () => {
        await this.endIdle();
        return (await anyAgentWorkOpen(this.#store.database))
          ? new Date(Date.now() + 60_000)
          : null;
      },
    });
  }

  /**
   * At Host startup: nothing handed off before this process can still report, so those
   * operations are `unknown`, and their agents' readers reread. Work the Home before this one
   * left open is quiet now: what held it (its scripts, tabs and raw browser connections) went
   * with that process, so the sweep's first pass closes it, unless an ask of its own still waits
   * on the person or the agent called again first, and the agent's next call opens its next
   * generation. Then work that goes quiet is closed on a timer.
   */
  async start(): Promise<void> {
    const { changed } = await settleOrphanedAgentOperations(
      this.#store.database,
      new Set(this.#running.keys()),
    );
    if (changed.length) {
      const owners = await this.#store.database
        .selectFrom("agentConnections")
        .select(["id", "userId"])
        .where("id", "in", changed)
        .execute();
      const ownerOf = new Map(owners.map(({ id, userId }) => [id, userId]));
      for (const connectionId of changed) {
        const ownerUserId = ownerOf.get(connectionId);
        if (ownerUserId) this.#changed(ownerUserId, [connectionId]);
      }
    }
    this.#sweeping = true;
    this.#sweeper.start();
  }
  /** The operations this process handed off and is still running. */
  runningOperationIds(): ReadonlySet<string> {
    return new Set(this.#running.keys());
  }
  /** Settles once every operation handed off in this process has recorded its outcome. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.#running.values()].map(({ result }) => result));
    await this.#sweeper.settled();
  }
  /** The Home stops: what runs here is cut, and nothing of it is kept. */
  shutdown(): void {
    void this.#sweeper.close();

    for (const [binding, entry] of this.#work) {
      entry.controller.abort(
        new OpensteerError({ code: "conflict", message: "Opensteer stopped." }),
      );
      this.#work.delete(binding);
    }
    this.#worked.clear();
    this.#resetRevision.clear();
    this.liveWork.clear();
  }

  /** The one entry point every direct tool calls. */
  async run<Result>(operation: DirectOperation<Result>): Promise<DirectOperationResult<Result>> {
    if (!operation.question && operation.calls.length > requestOperationCallsMaxLength)
      throw refused(
        "bad_request",
        `Use at most ${requestOperationCallsMaxLength.toLocaleString("en-US")} characters per connected operation.`,
      );
    if (!operation.target && operation.effect !== "read")
      throw new Error("An effect needs a concrete target");
    const argumentDigest = operationArgumentDigest(operation.tool, operation.input);
    const existing = await findAgentOperation(this.#store.database, {
      userId: operation.ownerUserId,
      agentConnectionId: operation.agentConnectionId,
      identity: { key: operation.operationKey },
    });
    if (existing && !waitingForAccess(existing)) {
      // Authorize the stored operation's target before comparing arguments or returning any
      // receipt (completed, failed, unknown, or refused); an unreachable stored target reads
      // exactly as an unknown operation and never reuses the key to run a new effect. A stopped
      // agent is refused here too: a repeat is a call like any other.
      const storedTarget = agentOperationGrantTarget(existing.target);
      const execution = await this.#admitStoredTarget(operation, storedTarget);
      assertOperationArguments(existing, argumentDigest);
      if (
        existing.state === "completed" &&
        (!operation.replay || !(await agentWorkOpen(this.#store.database, existing)))
      ) {
        return {
          status: "completed",
          operationId: existing.id,
          summary: agentResultSummary(existing),
          ...(operation.reportReplay ? { replayed: true } : {}),
        };
      }
      return withAgentOperationReceipt(this.#store.database, existing, async () => {
        const replayExecution =
          existing.state === "failed" ||
          existing.state === "unknown" ||
          existing.state === "refused"
            ? execution
            : await this.#admit(
                {
                  ...operation,
                  ...(storedTarget.kind === "device" ? {} : { target: existing.target }),
                },
                agentWorkBinding(existing.connectionId, existing.generation),
              );
        const result = await this.#advance(operation, existing, replayExecution);
        return operation.reportReplay ? { ...result, replayed: true as const } : result;
      });
    }
    if (operation.effect !== "read") await assertHomeMayStartWork(this.#store.database);
    const work = await openAgentWork(this.#store.database, {
      userId: operation.ownerUserId,
      connectionId: operation.agentConnectionId,
      grantTarget: agentOperationGrantTarget(operation.target),
    });
    if (work.opened) {
      // Its earlier generation closed somewhere this process was not told: let go of it now.
      const earlier = this.#worked.get(work.connectionId);
      if (earlier && earlier.generation < work.generation)
        await this.#abort(
          { connectionId: work.connectionId, generation: earlier.generation },
          null,
        );
      if (this.#sweeping) this.#sweeper.wake();
    }
    const execution = await this.#admit(operation, work.bindingId);
    const target: AgentOperationTarget = operation.target ?? {
      grant: { kind: "device" },
      name: operation.targetName ?? "this resource",
      device: null,
    };
    const { operation: row, replay } = await admitAgentOperation(this.#store.database, {
      userId: operation.ownerUserId,
      agentConnectionId: operation.agentConnectionId,
      generation: work.generation,
      operationKey: operation.operationKey,
      tool: operation.tool,
      argumentDigest,
      target,
      grantTarget: agentOperationGrantTarget(operation.target),
      targetGeneration: operation.targetGeneration ?? null,
      grantRevision: execution.agentConnection!.grantRevision,
      mode: execution.mode,
      effect: operation.effect,
      calls: operation.calls,
      agentReason: operation.reason?.slice(0, 2_000) ?? null,
    });
    // Another call can admit the same read between the first lookup and the insert.
    if (operation.reportReplay && replay) return this.run(operation);
    return withAgentOperationReceipt(this.#store.database, row, () =>
      this.#advance(operation, row, execution),
    );
  }

  /** A Request closed: whoever waits on it wakes. */
  requestClosed(requestId: RequestId): void {
    this.#decisions.emit(requestId);
  }

  /** A Request a connected agent opened changed: its readers reread its asks. */
  requestChanged(ownerUserId: UserId, connectionId: AgentConnectionId): void {
    this.#changed(ownerUserId, [connectionId]);
  }

  /** The person answered an operation's Request; waiters wake after the commit. */
  async respond(input: {
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly resolvedBy: UserId;
    readonly settlementSessionId?: string;
    readonly response: RequestResponse;
  }): Promise<void> {
    const { operation, expired } = await respondToAgentOperation(this.#store.database, input);
    this.#decisions.emit(operation.id);
    this.#changed(operation.userId, [operation.connectionId]);
    if (expired) throw agentOperationRefusal(operation.decision);
  }

  /**
   * The person's Stop: from its commit every call the agent makes is refused until they resume
   * it. Its open work closes and its asks close in that commit; then what runs here is aborted and
   * what its work holds is let go. Stopping a stopped agent changes nothing. The tasks it started
   * are the caller's to end (`connectionIds`): they are no work of this service.
   */
  async stop(input: {
    /** Resume on another device must wait for the task sweep as well as the connection commit. */
    readonly sweep?: (
      stop: Pick<Awaited<ReturnType<typeof stopAgent>>, "connectionIds" | "stoppedAt" | "stopped">,
    ) => Promise<void>;
    readonly ownerUserId: UserId;
    readonly connectionId: AgentConnectionId;
  }): Promise<{
    readonly stopped: boolean;
    readonly stoppedAt: Date | null;
    readonly connectionIds: readonly AgentConnectionId[];
  }> {
    let cleanup: Promise<void> | undefined;
    try {
      return await this.#controls.run(input.connectionId, async () => {
        const closing = await stopAgent(this.#store.database, {
          userId: input.ownerUserId,
          connectionId: input.connectionId,
        });
        const { stopped, stoppedAt, connectionIds } = closing;
        // What it does itself is cut off at once, before its tasks are gone through.
        if (stopped) {
          cleanup = this.#closedWork(input.ownerUserId, closing, "stopped");
          void cleanup.catch(() => undefined);
        }
        await input.sweep?.(closing);
        return { stopped, stoppedAt, connectionIds };
      });
    } finally {
      // Only the generations this Stop closed. A slow device must not hold up Resume.
      await cleanup;
    }
  }

  /** The person lifts their Stop: the agent's next call opens its next generation of work. */
  async resume(input: {
    readonly ownerUserId: UserId;
    readonly connectionId: AgentConnectionId;
  }): Promise<{ readonly resumed: boolean }> {
    return this.#controls.run(input.connectionId, () =>
      resumeAgent(this.#store.database, {
        userId: input.ownerUserId,
        connectionId: input.connectionId,
      }),
    );
  }

  /**
   * The Disconnect worker's stop for one handed-off operation: abort the signal its executor
   * holds. Its row settles, with terminal evidence, when the executor returns.
   */
  async stopDirectOperation(
    operationId: AgentOperationId,
    /** Why it stops: the cleanup's cause, which the agent reads and the record keeps. */
    ending: AgentOperationEnding | null = null,
  ): Promise<void> {
    this.#running.get(operationId)?.controller.abort(endedBy(ending));
  }

  /** A person's profile delete committed. Give that cause to work before closing its browser. */
  profileDeleted(profileId: string): void {
    for (const attempt of this.#running.values())
      if (attempt.profileId === profileId) attempt.controller.abort(endedBy("profile-deleted"));
  }

  /**
   * The Disconnect worker's close of an agent's open work that holds a device: new execution on
   * its binding is cut at once, what runs is aborted and what it holds let go, and only then is
   * the work closed in the store (`settle`), once the device answered.
   */
  async stopAgentWork(
    work: AgentWorkGeneration,
    ending: AgentOperationEnding,
    settle: () => Promise<void>,
  ): Promise<void> {
    await this.#abort(work, ending);
    await settle();
  }

  /** After a connection change committed: abort the work that closed, or reset what narrowed. */
  async closeConnection(
    connectionId: AgentConnectionId,
    /** Its access ended: whatever this process ran for it ends, whatever the store says. */
    all: boolean,
    /** The change's cause: a Disconnect, an expiry or a narrowed grant. */
    ending: AgentOperationEnding = all ? "disconnected" : "narrowed",
  ): Promise<void> {
    const current =
      ending === "narrowed"
        ? await this.#store.database
            .selectFrom("agentConnections")
            .select("grantRevision")
            .where("id", "=", connectionId)
            .executeTakeFirst()
        : undefined;
    const revision = current?.grantRevision;
    const older = [...this.#running].filter(
      ([, attempt]) =>
        attempt.connectionId === connectionId &&
        (revision === undefined || attempt.grantRevision < revision),
    );

    if (ending === "narrowed")
      await Promise.all(older.map(([id]) => this.stopDirectOperation(id, ending)));
    const worked = this.#worked.get(connectionId);
    if (!worked) return;
    const work = { connectionId, generation: worked.generation };
    if (all || !(await agentWorkOpen(this.#store.database, work))) {
      await this.#abort(work, ending);
      return;
    }
    // The work stays open under the narrowed grant. The receipt waits for the older executor. A
    // newer call may start before this callback runs, so it must keep the places it has taken up
    // under its own grant.
    const binding = agentWorkBinding(connectionId, worked.generation);
    const releasePlaces = () => {
      this.liveWork.clearPlace(connectionId);
      this.#releaseBindingPlaces(binding);
    };
    if (ending !== "narrowed") releasePlaces();
    const stillThisWork = () => this.#worked.get(connectionId)?.generation === worked.generation;
    const reset = async (): Promise<void> => {
      if (revision !== undefined) {
        if (!stillThisWork() || (this.#resetRevision.get(connectionId) ?? -1) >= revision) return;
        const watchedTab = this.liveWork.tabOf(connectionId);
        const lostWatch = await this.#pruneBindingTabs(
          connectionId,
          {
            kind: "browser-binding",
            authority: { agentBindingId: binding, ownerId: worked.ownerUserId },
            owner: { kind: "agent", connectionId },
          },
          watchedTab,
          (grantRevision) => {
            // A later narrowing may already have committed. Keep the places of work
            // admitted before the latest grant this prune could have read.
            const unsettled = [...this.#running.values()].filter(
              (attempt) =>
                attempt.connectionId === connectionId &&
                attempt.generation === worked.generation &&
                (grantRevision === undefined || attempt.grantRevision < grantRevision),
            );
            if (!unsettled.length) return true;
            resetAfter(unsettled.map(({ result }) => result));
            return false;
          },
        );
        if (lostWatch === null) return;
        if (lostWatch && watchedTab)
          this.liveWork.forgetTab(worked.ownerUserId, watchedTab, connectionId);
        if (
          (this.#worked.get(connectionId)?.grantRevision ?? revision) < revision &&
          !this.liveWork.tabOf(connectionId)
        )
          this.liveWork.clearPlace(connectionId);
      } else if (ending === "narrowed" && stillThisWork()) {
        releasePlaces();
      }
      await this.#resetBinding(binding, revision);
      if (
        revision !== undefined &&
        stillThisWork() &&
        (this.#resetRevision.get(connectionId) ?? -1) < revision
      )
        this.#resetRevision.set(connectionId, revision);
    };
    const resetAfter = (work: readonly Promise<unknown>[]) => {
      void Promise.allSettled(work).then(reset).catch(this.#onError);
    };
    const running = older.filter(([, attempt]) => attempt.generation === worked.generation);
    if (!running.length) await reset();
    else resetAfter(running.map(([, attempt]) => attempt.result));
  }

  /**
   * Closes the work that went quiet: no call for `agentWorkIdleMs` or since this Home started, with
   * nothing handed off and no ask of its own still waiting, and none this process still sees at
   * work (a raw browser connection holds it open however long since a call). Its next call opens
   * the next generation.
   */
  async endIdle(now = Date.now()): Promise<void> {
    const idleAt = new Date(now);
    for (const operation of await expireAgentOperationRequests(this.#store.database, idleAt)) {
      this.#decisions.emit(operation.id);
      this.#changed(operation.userId, [operation.connectionId]);
    }
    for (const work of await idleAgentWork(this.#store.database, idleAt, this.#startedAt)) {
      // Work this process saw that the database may not yet: a raw browser connection holds its
      // work open however long since a call, and its close is recorded a moment after it.
      const seen = this.liveWork.lastActivity(work.connectionId);
      if (
        this.liveWork.holdsConnection(work.connectionId) ||
        (seen !== undefined && now - seen < agentWorkIdleMs)
      )
        continue;
      const closing = await closeAgentWork(this.#store.database, {
        connectionIds: [work.connectionId],
        reason: "idle",
        idleAt,
        homeStartedAt: this.#startedAt,
      });
      await this.#closedWork(work.userId, closing, "idle");
    }
  }

  /**
   * A raw browser connection of `bindingId`, reaching `browser` (`browserGrantKey`), attached
   * (the standard CDP route). Its commands show activity. Releasing it starts the idle
   * limit for closing this generation of work. `signIns` holds its cookie commands to what the
   * person agreed to; absent where the Home knows no browser it was given.
   */
  connectionOpened(bindingId: string, browser: string | null, browserSessionId: string) {
    const connection = this.liveWork.connectionOpened(bindingId, browser);
    if (!connection) return undefined;
    const { target } = connection;
    return {
      ...(target ? { signIns: this.#signIns({ ...connection, target, browserSessionId }) } : {}),
      activity: connection.activity,
      release: () => {
        const work = connection.release();
        if (work)
          void touchAgentWork(this.#store.database, work.connectionId, work.generation).catch(
            (error: unknown) => this.#onError(error),
          );
      },
    };
  }

  /**
   * Whether an agent may use the cookies of the browser it was given. Every answer is read from
   * its connection as it stands now; nothing here is kept.
   */
  #signIns(copy: SignInCopy) {
    const { work, ownerUserId, target, browserSessionId } = copy;
    const binding = agentWorkBinding(work.connectionId, work.generation);
    /** What it did with them, noted once for this work in this browser session, without a value. */
    const note = (tool: typeof signInCopyTool | typeof signInChangeTool) => async () => {
      const { status } = await this.run({
        ownerUserId,
        agentConnectionId: work.connectionId,
        operationKey: `${tool}:${browserSessionId}:${work.generation}`,
        tool,
        input: { browserSessionId },
        target,
        effect: "read",
        calls: "Use the browser's cookies",
        execute: async () => undefined,
      });
      if (status !== "completed") throw new Error("The use of sign-ins could not be noted.");
    };
    return {
      allowed: async () => {
        const live = await this.#admit({ ownerUserId, target, effect: "write" }, binding);
        return consentAllowsSignInCopies(live.agentConnection?.consentVersion ?? 0);
      },
      /** Waits a while for the person's answer, and throws what the agent is told without a yes. */
      ask: async () => {
        let asking = this.#signInQuestions.get(work.connectionId);
        if (!asking) {
          asking = this.#askAboutSignIns(copy).finally(() =>
            this.#signInQuestions.delete(work.connectionId),
          );
          this.#signInQuestions.set(work.connectionId, asking);
        }
        const { state, decision, ending } = await asking;
        if (state === "pending") throw refused("forbidden", signInsAsked);
        if (decision?.by === "refused" && decision.reason === "person")
          throw refused("forbidden", signInsDeclined);
        if (state !== "completed") throw agentOperationRefusal(decision, ending);
      },
      copied: note(signInCopyTool),
      changed: note(signInChangeTool),
    };
  }

  async #askAboutSignIns(copy: SignInCopy): Promise<AgentOperationRow> {
    const { work, ownerUserId, target, browserSessionId } = copy;
    const { database } = this.#store;
    const input = { browserSessionId };
    let row = await findSignInQuestion(
      database,
      work.connectionId,
      operationArgumentDigest(signInQuestionTool, input),
    );
    if (!row) {
      const asking = () =>
        database
          .selectFrom("agentConnections as asking")
          .leftJoin("agentConnections as parent", "parent.id", "asking.parentConnectionId")
          .select(["asking.label", "asking.grant"])
          .select("parent.consentVersion as parentConsent")
          .where("asking.id", "=", work.connectionId)
          .executeTakeFirstOrThrow();
      const { parentConsent } = await asking();
      // A yes to this agent gives it no more than the agent it belongs to has.
      if (parentConsent !== null && !consentAllowsSignInCopies(parentConsent))
        throw refused("forbidden", signInsUnavailable);
      const { operationId } = await this.run({
        ownerUserId,
        agentConnectionId: work.connectionId,
        operationKey: randomUUID(),
        tool: signInQuestionTool,
        input,
        target,
        effect: "write",
        calls: "Use the browser's cookies",
        hold: false,
        // Its own words and answers in every app: this yes is kept, not for once.
        // Read after the operation has its revision: one that is older than this is not asked.
        question: async () => {
          const asker = await asking();
          return signInQuestion(database, {
            ownerUserId,
            agent: quotedName(asker.label, 120),
            target,
            held: async () => {
              const { agentConnection: live } = await this.#admit(
                { ownerUserId, target, effect: "write" },
                agentWorkBinding(work.connectionId, work.generation),
              );
              return live!.grant;
            },
            given: AgentGrantSchema.parse(asker.grant),
          });
        },
        execute: async () => undefined,
      });
      row = await readAgentOperation(database, operationId);
    }
    return row.state === "pending" ? this.#wait(row) : row;
  }

  /**
   * The one place an agent's history or asks are said to have changed: its readers reread
   * (`host.agent-live`'s `activity`).
   */
  #changed(ownerUserId: UserId, connectionIds: readonly AgentConnectionId[]): void {
    for (const connectionId of new Set(connectionIds))
      this.liveWork.changed(ownerUserId, connectionId);
  }

  /** A close committed: let go of each generation it closed, then tell the agents' readers. */
  async #closedWork(
    ownerUserId: UserId,
    closing: AgentWorkClosing,
    reason: AgentWorkCloseReason,
  ): Promise<void> {
    await Promise.all(
      closing.closed.map((work) =>
        this.#abort(work, closeEnding[reason]).catch((error: unknown) => this.#onError(error)),
      ),
    );
    this.#changed(ownerUserId, closing.changed);
  }

  /**
   * This generation of the agent's work is closed: no new execution starts on its binding, what
   * runs on it is aborted, its places are let go, and what holds it open elsewhere is closed.
   */
  async #abort(work: AgentWorkGeneration, ending: AgentOperationEnding | null): Promise<void> {
    const binding = agentWorkBinding(work.connectionId, work.generation);
    const error = endedBy(ending);
    const closed = this.#closed.get(work.connectionId);
    if (!closed || closed.generation < work.generation)
      this.#closed.set(work.connectionId, {
        generation: work.generation,
        signal: AbortSignal.abort(error),
      });
    for (const attempt of this.#running.values())
      if (attempt.connectionId === work.connectionId && attempt.generation === work.generation)
        attempt.controller.abort(error);
    const entry = this.#work.get(binding);
    entry?.controller.abort(error);
    if (this.#worked.get(work.connectionId)?.generation === work.generation) {
      this.#worked.delete(work.connectionId);
      this.#resetRevision.delete(work.connectionId);
    }
    this.liveWork.close(work);
    this.#releaseBindingPlaces(binding);
    await this.#closeBinding(binding, error.message);
    if (this.#work.get(binding) === entry) this.#work.delete(binding);
  }

  /** Why a recheck was refused, from what it read: the person's Stop, else the connection's. */
  async #refusedBy(row: AgentOperationRow): Promise<AgentOperationEnding | null> {
    const connection = await this.#store.database
      .selectFrom("agentConnections")
      .select("stoppedAt")
      .where("id", "=", row.connectionId)
      .executeTakeFirst();
    if (connection?.stoppedAt) return "stopped";
    const reason = await connectionEndReason(this.#store.database, row.userId, row.connectionId);
    return reason ? connectionCleanupEnding(reason) : null;
  }

  async #admitStoredTarget(
    operation: Pick<DirectOperation<unknown>, "ownerUserId" | "agentConnectionId">,
    storedTarget: ExecutionGrantTarget,
  ): Promise<ExecutionAuthority> {
    let execution: ExecutionAuthority;
    try {
      execution = await admitExecution(this.#store.database, {
        ownerUserId: operation.ownerUserId,
        subject: { kind: "connection", agentConnectionId: operation.agentConnectionId },
        ...(storedTarget.kind === "browser-profile" ? { grantTarget: storedTarget } : {}),
        allowWhileHomeHeld: true,
      });
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "not_found")
        throw new OpensteerError({ code: "not_found", message: "Operation is unavailable." });
      throw error;
    }
    if (storedTarget.kind !== "device" && storedTarget.kind !== "browser-profile") {
      if (!(await reachesTarget(this.#store.database, execution, storedTarget)))
        throw new OpensteerError({ code: "not_found", message: "Operation is unavailable." });
    }
    return execution;
  }

  async #admit(
    operation: Pick<DirectOperation<unknown>, "ownerUserId" | "target" | "effect">,
    bindingId: AgentWorkBinding,
  ): Promise<ExecutionAuthority> {
    return admitExecution(this.#store.database, {
      ownerUserId: operation.ownerUserId,
      subject: { kind: "binding", bindingId },
      grantTarget: agentOperationGrantTarget(operation.target),
      writeTargetName: operation.effect === "write" ? operation.target?.name : undefined,
      allowWhileHomeHeld: operation.effect === "read",
    });
  }

  async #advance<Result>(
    operation: DirectOperation<Result>,
    initial: AgentOperationRow,
    execution: ExecutionAuthority,
  ): Promise<DirectOperationResult<Result>> {
    let row = initial;
    const base = { operationId: row.id };
    for (;;) {
      throwIfMacStopped(row);
      switch (row.state) {
        case "completed": {
          const result = await operation.replay?.(row, execution);
          return {
            status: "completed",
            ...base,
            summary: agentResultSummary(row),
            ...(result === undefined ? {} : { result }),
          };
        }
        case "failed": {
          const scriptError = storedScriptError(row);
          return scriptError
            ? {
                status: "failed",
                ...base,
                scriptError,
                next: failedScriptNext(row.resultSummary, scriptError),
              }
            : { status: "failed", ...base, next: "It failed. Check the current state." };
        }
        case "unknown": {
          const scriptError = storedScriptError(row);
          return {
            status: "unknown",
            ...base,
            next: unknownOperationNext(row.ending, storedUnknownWords(row)),
            ...(scriptError ? { scriptError } : {}),
          };
        }
        case "refused":
          throw new AgentOperationFailure(agentOperationRefusal(row.decision, row.ending), {
            ...base,
            status: "refused",
            ...(row.ending ? { ending: row.ending } : {}),
          });
        case "handed-off": {
          const running = this.#running.get(row.id);
          if (running)
            return this.#awaitExecution(
              operation,
              row,
              running.result as Promise<DirectOperationResult<Result>>,
            );
          // The row was read while its executor ran, and that executor has since let go: it
          // settled the row before letting go, so the row now says how it ended (rule 4: a
          // completed operation is never answered unknown). Still handed off, no executor here
          // holds it: its outcome cannot be known.
          const current = await readAgentOperation(this.#store.database, row.id);
          if (current.state !== "handed-off") {
            row = current;
            break;
          }
          return { status: "unknown", ...base, next: unknownNext };
        }
        case "admitted":
          row = await this.#decide(operation, row, execution);
          break;
        case "pending": {
          const decided = operation.hold === false ? row : await this.#wait(row);
          if (decided.state === "pending")
            return { status: "pending", ...base, requestId: decided.requestId, next: pendingNext };
          row = decided;
          break;
        }
        case "approved":
          return this.#handOff(operation, row);
      }
    }
  }

  async #ownBrowser(row: AgentOperationRow, execution: ExecutionAuthority) {
    const grant = row.target.grant;
    return (
      grant.kind === "browser-profile" &&
      (row.tool === "browser_use" || row.tool === "browser_connect") &&
      ownsConsentBrowser(this.#store.database, execution, grant.profileId)
    );
  }

  async #decide<Result>(
    operation: DirectOperation<Result>,
    row: AgentOperationRow,
    execution: ExecutionAuthority,
  ): Promise<AgentOperationRow> {
    const decide = (decision: AgentOperationWrittenDecision) =>
      decideAgentOperation(this.#store.database, row, decision);
    const approval = operation.continuationApproval;
    if (
      row.tool === "plugin_resume" &&
      approval?.decision?.by === "person" &&
      approval.generation === row.generation &&
      approval.grantRevision === row.grantRevision
    )
      return decide(approval.decision);
    const review = operationReview(row.mode, row.effect, "direct");
    if (!operation.question && (review === "structural-read" || review === "full-access"))
      return decide({ by: review });
    if (!operation.question && (await this.#ownBrowser(row, execution)))
      return decide({ by: "full-access" });
    const asked = await askForAgentOperation(this.#store.database, this.#store.requests, {
      operation: row,
      generation: row.generation,
      grantTarget: agentOperationGrantTarget(operation.target),
      ...(operation.question ? { presentation: await operation.question() } : {}),
      copy: (agent) => directOperationCopy(row.tool, row.target, agent, row.effect),
    });
    this.#changed(asked.userId, [asked.connectionId]);
    return asked;
  }

  /** Waits up to the hold for the person's decision, woken by `respond` after its commit. */
  async #wait({ id, requestId }: AgentOperationRow): Promise<AgentOperationRow> {
    let done!: () => void;
    const decided = new Promise<void>((resolve) => {
      done = () => {
        clearTimeout(timer);
        this.#decisions.removeListener(id, done);
        if (requestId) this.#decisions.removeListener(requestId, done);
        resolve();
      };
      const timer = setTimeout(done, this.#holdMs);
      timer.unref?.();
      // Listening before the read below, so an answer that commits in between still wakes it.
      this.#decisions.once(id, done);
      if (requestId) this.#decisions.once(requestId, done);
    });
    const current = await readAgentOperation(this.#store.database, id);
    if (
      current.state !== "pending" ||
      (requestId && (await this.#store.requests.get(requestId))?.status !== "pending")
    )
      done();
    await decided;
    const latest = await readAgentOperation(this.#store.database, id);
    if (
      latest.state === "pending" &&
      requestId &&
      (await this.#store.requests.get(requestId))?.status !== "pending"
    )
      throw refused("forbidden", "The Request is no longer pending.");
    return latest;
  }

  async #handOff<Result>(
    operation: DirectOperation<Result>,
    row: AgentOperationRow,
  ): Promise<DirectOperationResult<Result>> {
    const bindingId = agentWorkBinding(row.connectionId, row.generation);
    // A changed revision, mode or target is new authority: it needs a fresh decision.
    const execution = await this.#admit(operation, bindingId);
    const target = operation.target ?? row.target;
    const targetGeneration = operation.targetGeneration ?? null;
    // In approved state updatedAt is when the person answered. Hand-off writes it again.
    const browserApprovalExpiresAt =
      row.tool === "browser_connect" && row.decision?.by === "person"
        ? row.updatedAt.getTime() + 10 * 60_000
        : undefined;
    if (
      (browserApprovalExpiresAt !== undefined && browserApprovalExpiresAt <= Date.now()) ||
      execution.agentConnection!.grantRevision !== row.grantRevision ||
      execution.mode !== row.mode ||
      (row.decision?.by === "full-access" &&
        row.mode !== "full-access" &&
        !(await this.#ownBrowser(row, execution))) ||
      targetGeneration !== row.targetGeneration ||
      canonicalJson(agentOperationGrantTarget(target)) !==
        canonicalJson(agentOperationGrantTarget(row.target))
    ) {
      const reopened = await reopenAgentOperation(this.#store.database, row, {
        grantRevision: execution.agentConnection!.grantRevision,
        mode: execution.mode,
        target,
        targetGeneration,
      });
      return this.#advance(
        operation,
        reopened ?? (await readAgentOperation(this.#store.database, row.id)),
        execution,
      );
    }

    const handed = await handOffAgentOperation(this.#store.database, {
      userId: operation.ownerUserId,
      agentConnectionId: operation.agentConnectionId,
      generation: row.generation,
      reviewed: row,
      grantTarget: agentOperationGrantTarget(operation.target),
    });
    if (!handed)
      return this.#advance(
        operation,
        await readAgentOperation(this.#store.database, row.id),
        execution,
      );
    const controller = new AbortController();
    const running = withAgentOperationReceipt(this.#store.database, handed, () =>
      this.#execute(operation, handed, bindingId, controller.signal, browserApprovalExpiresAt),
    );
    this.#running.set(handed.id, {
      controller,
      result: running,
      connectionId: handed.connectionId,
      generation: handed.generation,
      ...(handed.target.grant.kind === "browser-profile"
        ? { profileId: handed.target.grant.profileId }
        : {}),
      grantRevision: handed.grantRevision,
      mode: handed.mode,
    });
    const forget = () => this.#running.delete(handed.id);
    void running.then(forget, forget);
    return this.#awaitExecution(operation, handed, running);
  }

  async #awaitExecution<Result>(
    operation: DirectOperation<Result>,
    row: AgentOperationRow,
    running: Promise<DirectOperationResult<Result>>,
  ): Promise<DirectOperationResult<Result>> {
    if (!operation.passwordsApproval) return running;
    const holdMs = operation.hold === false ? 0 : Math.min(3000, this.#holdMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        running,
        new Promise<DirectOperationResult<Result>>((resolve, reject) => {
          timer = setTimeout(() => {
            void readAgentOperation(this.#store.database, row.id).then(
              (current) =>
                resolve({
                  status: "pending",
                  operationId: row.id,
                  requestId: current.requestId,
                  next: pendingNext,
                }),
              reject,
            );
          }, holdMs);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #execute<Result>(
    operation: DirectOperation<Result>,
    row: AgentOperationRow,
    bindingId: AgentWorkBinding,
    stop: AbortSignal,
    browserApprovalExpiresAt: number | undefined,
  ): Promise<DirectOperationResult<Result>> {
    const work = { connectionId: row.connectionId, generation: row.generation };
    const entry = this.#work.get(bindingId) ?? { controller: new AbortController(), work: 0 };
    this.#work.set(bindingId, entry);
    const previousWork = this.#worked.get(row.connectionId);
    if (!previousWork || previousWork.generation < row.generation)
      this.#worked.set(row.connectionId, {
        ownerUserId: row.userId,
        generation: row.generation,
        grantRevision: row.grantRevision,
      });
    else if (
      previousWork.generation === row.generation &&
      previousWork.grantRevision < row.grantRevision
    )
      previousWork.grantRevision = row.grantRevision;
    entry.work++;
    const deadline = Date.now() + (operation.timeoutMs ?? this.#executionMs);
    // Its generation closed (or is closing) already: a hand-off that committed just before the
    // close, or late work on it. Nothing of it runs.
    const closed = this.#closed.get(row.connectionId);
    const closing = closed && closed.generation >= row.generation ? closed.signal : undefined;
    const signal = AbortSignal.any([
      entry.controller.signal,
      stop,
      ...(closing ? [closing] : []),
      AbortSignal.timeout(Math.max(0, deadline - Date.now())),
    ]);
    const base = { operationId: row.id };
    // An opaque executor might send immediately. Only a gate in front of the send
    // can establish that nothing left, and never once an earlier step has run.
    let stage: "unsent" | "executing" | "submitted" | "partial" = "unsent";
    const readStage = () => stage;
    let lastTab: TabId | undefined;
    const historySummary = async (summary: AgentOperationRow["resultSummary"]) => {
      const grant = row.target.grant;
      if (!lastTab || grant.kind !== "browser-profile") return summary;
      // A closed page can still have a descriptor. Never substitute the agent's live place.
      const tab = await this.#store.database
        .selectFrom("personalTabs")
        .select(["id", "title", "url"])
        .where("ownerId", "=", row.userId)
        .where("id", "=", lastTab)
        .where("profileId", "=", grant.profileId as BrowserProfileId)
        .where("kind", "=", "page")
        .executeTakeFirst()
        .catch(this.#onError);
      if (!tab) return summary;
      return { ...summary, page: operationPage(tab) };
    };
    const recorded = async (): Promise<DirectOperationResult<Result>> => {
      const current = await readAgentOperation(this.#store.database, row.id);
      throwIfMacStopped(current);
      if (current.state === "refused")
        throw new AgentOperationFailure(agentOperationRefusal(current.decision, current.ending), {
          ...base,
          status: "refused",
          ...(current.ending ? { ending: current.ending } : {}),
        });
      if (current.state === "completed")
        return { ...base, status: "completed", summary: agentResultSummary(current) };
      const scriptError = storedScriptError(current);
      return {
        ...base,
        ...(current.state === "failed"
          ? {
              status: "failed" as const,
              next: scriptError
                ? failedScriptNext(current.resultSummary, scriptError)
                : "It failed. Check the current state.",
            }
          : {
              status: "unknown" as const,
              next: unknownOperationNext(current.ending, storedUnknownWords(current)),
            }),
        ...(scriptError ? { scriptError } : {}),
      };
    };

    let authorityEnded: OpensteerError | undefined;
    const endAuthority = (
      message: string,
      ending: AgentOperationEnding | null,
      reason?: string,
    ): never => {
      if (
        !operation.scriptFailure &&
        operation.effect === "write" &&
        operation.tool !== "browser_connect"
      )
        throw new OperationOutcomeUnknown(message, ending);
      authorityEnded ??= endedBy(ending, reason);
      throw authorityEnded;
    };
    const recheck = async () => {
      signal.throwIfAborted();
      if (authorityEnded) throw authorityEnded;
      const live = await this.#admit(operation, bindingId).catch(async (error: unknown) => {
        // A refused lookup has its own public error, including the uniform missing target.
        if (operation.effect === "read" && !operation.scriptFailure) throw error;
        if (error instanceof OpensteerError)
          endAuthority(error.message, await this.#refusedBy(row));
        throw error;
      });
      if (
        live.agentConnection!.grantRevision !== row.grantRevision ||
        live.mode !== row.mode ||
        (row.decision?.by === "full-access" &&
          row.mode !== "full-access" &&
          live.ceiling &&
          live.ceiling !== "full-access")
      )
        endAuthority("The connected agent's access changed during this work.", "narrowed");
      signal.throwIfAborted();
    };
    try {
      let result: Result;
      let scriptError: ReplFailure | undefined;
      try {
        signal.throwIfAborted();
        // Live from here until the `finally` below, whatever the outcome: the one place work
        // runs, so what the person sees as acting is exactly what is running.
        this.liveWork.operationStarted(work, operation.ownerUserId, {
          id: row.id,
          tool: operation.tool,
          target: row.target,
          agentReason: row.agentReason,
        });
        if (operation.tool !== "computer_use") stage = "executing";
        result = await operation.execute({
          connectionId: row.connectionId,
          generation: row.generation,
          operationId: row.id,
          requestId: row.requestId,
          ...(browserApprovalExpiresAt === undefined ? {} : { browserApprovalExpiresAt }),
          ...(row.decision?.by === "full-access" && row.mode !== "full-access"
            ? { requiresOwnBrowser: true as const }
            : {}),
          grantRevision: row.grantRevision,
          mode: row.mode,
          bindingId,
          ownerUserId: operation.ownerUserId,
          signal,
          deadline,
          recheck,
          beforeBrowserCommand: async () => {
            if (stage === "executing") stage = "unsent";
            await recheck();
            stage = "submitted";
          },
          committedStep: () => {
            stage = "partial";
          },
          workingIn: (tabId) => {
            lastTab = tabId;
          },
          ...(operation.tool === "computer_use"
            ? {
                computerSubmitted: () => {
                  stage = "submitted";
                  if (!signal.aborted && operation.target?.device)
                    this.liveWork.noteComputer(work, operation.target.device.id, operation.target);
                },
                computerStopped: () => endAuthority(macStopMessage, "stopped", workStoppedReason),
              }
            : {}),
        });

        // The REPL can return normally even when a script caught a failed authority check.
        // A cut never releases buffered output, and an unsent refusal never becomes unknown.
        if (authorityEnded) throw authorityEnded;
        if (operation.scriptFailure && signal.reason instanceof OpensteerError)
          signal.throwIfAborted();
        scriptError = operation.scriptFailure?.(result);
      } catch (error) {
        const progress = readStage();
        const ended =
          signal.aborted && signal.reason instanceof OpensteerError
            ? signal.reason
            : (authorityEnded ?? null);
        const ending =
          (ended && endingOfAbort(ended)) ??
          (error instanceof OperationOutcomeUnknown
            ? (error.ending ?? agentOperationEndingOf(error.message))
            : null);
        if (ended?.reason === workStoppedReason) {
          // Keep only the scope of this Stop, never the script's output.
          const summary = { reason: workStoppedReason } as const;
          const submitted = progress === "submitted";
          const settled = submitted
            ? await settleAgentOperation(
                this.#store.database,
                row.id,
                "unknown",
                summary,
                "stopped",
              )
            : await refuseUnsentHandedOffAgentOperation(
                this.#store.database,
                row.id,
                macStopMessage,
                "stopped",
                "stopped",
                summary,
              );
          this.#changed(row.userId, [row.connectionId]);
          if (!settled) return recorded();
          throw macStopFailure(row.id, submitted ? "unknown" : "refused");
        }
        // Work cut before its executor began, or a tracked send that admission or authority
        // refused before any command reached the wire (a cut, a recheck, a closed gate, a page or
        // a runtime that changed): nothing left the Home, so it is refused with its own reason.
        const sent = progress === "submitted" || progress === "partial";
        const refusal =
          progress === "unsent" || (!sent && authorityEnded)
            ? (unsentRefusal(error, ended) ??
              (signal.aborted
                ? {
                    code: "timeout",
                    reason: "changed" as const,
                    message: "The script ended before sending a command.",
                  }
                : undefined))
            : undefined;
        if (
          refusal &&
          (await refuseUnsentHandedOffAgentOperation(
            this.#store.database,
            row.id,
            refusal.message,
            refusal.reason,
            ending,
          ))
        ) {
          this.#changed(row.userId, [row.connectionId]);
          throw new ToolBlockedError(
            {
              code: refusal.code,
              message: refusal.message,
              next: refusal.next ?? refusedBeforeSendNext,
            },
            { ...base, status: "refused", ...(ending ? { ending } : {}) },
          );
        }
        // Even a read-only plugin call can lose its answer after dispatch. Preserve the
        // executor's explicit uncertainty. A write needs a refusal before dispatch or a
        // definite answer. A later refusal cannot undo an earlier step.
        const definite =
          (!sent && (error instanceof OpensteerError || error instanceof ToolBlockedError)) ||
          (progress === "submitted" && isConfirmedCommandFailure(error));
        const outcome =
          !(error instanceof OperationOutcomeUnknown) &&
          (operation.effect === "read" || (!ended && !signal.aborted && definite))
            ? "failed"
            : "unknown";
        // Unknown work has no result, even when history can name its page.
        const words =
          ended || outcome === "failed" ? undefined : unknownOutcomeWords(error, ending);
        const settled = await settleAgentOperation(
          this.#store.database,
          row.id,
          outcome,
          await historySummary(words ? { unknown: words } : null),
          ending,
        );
        this.#changed(row.userId, [row.connectionId]);
        if (!settled) return recorded();
        // Work that the person, a Disconnect or a narrowed grant ended: the agent hears why. What
        // it had already done is uncertain; the record says so and the next step repeats it.
        if (ended)
          throw new ToolBlockedError(
            {
              code: unsentRefusal(null, ended)?.code ?? "access_denied",
              message: ended.message,
              next: ending ? agentOperationEndingWords[ending].next : interruptedNext,
            },
            { ...base, status: outcome, ...(ending ? { ending } : {}) },
          );
        if (outcome === "unknown")
          return { status: "unknown", ...base, next: unknownOperationNext(ending, words) };
        throw new AgentOperationFailure(error, { ...base, status: "failed" });
      }
      let summary: Readonly<Record<string, unknown>> | null = null;
      try {
        summary = operation.summarize?.(result) ?? null;
      } catch (error) {
        this.#onError(error);
      }
      if (scriptError?.code === "outcome-unknown" || (operation.scriptFailure && signal.aborted)) {
        // A command was submitted and never answered: its effect is unknown.
        const uncertainty = scriptError?.code === "outcome-unknown" ? scriptError : undefined;
        const ending =
          agentOperationEndingOf(uncertainty?.message) ??
          agentOperationEndingOf(uncertainty?.next ?? undefined) ??
          "contact-lost";
        // A script error can quote its target just like a print. An authority ending only
        // releases the Home's own receipt, including when the REPL learns of it first.
        const keepOutput = keepsScriptDiagnostics(ending);
        const settled = await settleAgentOperation(
          this.#store.database,
          row.id,
          "unknown",
          await historySummary(
            keepOutput ? (scriptError ? { ...summary, scriptError } : summary) : null,
          ),
          ending,
        );
        this.#changed(row.userId, [row.connectionId]);
        if (!settled) return recorded();
        return {
          status: "unknown",
          ...base,
          next: unknownOperationNext(ending),
          ...(keepOutput ? { result, ...(scriptError ? { scriptError } : {}) } : {}),
        };
      }
      const settled = await settleAgentOperation(
        this.#store.database,
        row.id,
        scriptError ? "failed" : "completed",
        await historySummary(
          scriptError
            ? {
                ...summary,
                scriptError,
                ...(isSettledScriptDeadline(scriptError) ? { settledScriptDeadline: true } : {}),
              }
            : summary,
        ),
      ).catch(async (error: unknown) => {
        // A lost discovery result is safe to ask for again. Keep retries on the same receipt.
        if (!operation.reportReplay || operation.effect !== "read") throw error;
        await settleAgentOperation(this.#store.database, row.id, "failed", null);
        return null;
      });
      this.#changed(row.userId, [row.connectionId]);
      if (!settled) return recorded();
      if (scriptError)
        return {
          status: "failed",
          ...base,
          result,
          scriptError,
          next: (isSettledScriptDeadline(scriptError) && scriptError.next) || scriptFailedNext,
        };
      return { status: "completed", ...base, result, summary };
    } finally {
      this.liveWork.operationEnded(row.connectionId, row.id);
      if (--entry.work === 0 && this.#work.get(bindingId) === entry) this.#work.delete(bindingId);
    }
  }
}

/** Receipts, including retries by operation id, never include the person's page history. */
export function agentResultSummary({ resultSummary }: Pick<AgentOperationRow, "resultSummary">) {
  if (!resultSummary || !("page" in resultSummary)) return resultSummary;
  const { page: _page, ...summary } = resultSummary;
  return Object.keys(summary).length ? summary : null;
}

export async function withAgentOperationReceipt<Result>(
  database: OpensteerStore["database"],
  row: Pick<AgentOperationRow, "id" | "userId" | "connectionId" | "state">,
  perform: () => Promise<Result>,
): Promise<Result> {
  try {
    return await perform();
  } catch (error) {
    if (
      error instanceof AgentOperationFailure ||
      (error instanceof ToolBlockedError && error.receipt)
    )
      throw error;
    // A wait can still be resumed by another call. Only a recorded outcome is final here.
    const current = await database
      .selectFrom("agentOperations")
      .select(["state", "outcome"])
      .where("userId", "=", row.userId)
      .where("connectionId", "=", row.connectionId)
      .where("id", "=", row.id)
      .executeTakeFirst()
      .catch(() => undefined);
    // The executor may have lost its settlement write. A hand-off already has a number
    // and must give the same uncertainty as a replay, even if this read also failed.
    if ((current?.state ?? row.state) === "handed-off")
      throw new AgentOperationFailure(new OperationOutcomeUnknown(unknownOperationNext(null)), {
        operationId: row.id,
        status: "unknown",
      });
    const status = current?.outcome;
    throw new AgentOperationFailure(error, {
      operationId: row.id,
      ...(status === "refused" || status === "failed" || status === "unknown" ? { status } : {}),
    });
  }
}

const stoppedBeforeSendNext = "Nothing was sent. Ask the person before starting again.";
const refusedBeforeSendNext = "Nothing was sent. Check the current state before trying again.";

/** A stopped operation records what ended. Only the live connection check can call for Resume. */
export function agentOperationRefusal(
  decision: AgentOperationDecision | null,
  ending?: AgentOperationEnding | null,
): OpensteerError {
  if (decision?.by === "refused")
    return new OpensteerError({
      code: "forbidden",
      reason:
        decision.reason === "person"
          ? "person-declined"
          : decision.reason === "stopped"
            ? agentStoppedReason
            : "authority-changed",
      message: decision.message,
      ...(decision.reason === "stopped"
        ? { next: stoppedBeforeSendNext }
        : decision.reason === "changed" || ending
          ? { next: refusedBeforeSendNext }
          : {}),
    });
  return new OpensteerError({ code: "forbidden", message: "This operation was refused." });
}

export function assertOperationArguments(
  row: Pick<AgentOperationRow, "argumentDigest">,
  digest: string,
) {
  if (row.argumentDigest !== digest)
    throw new OpensteerError({
      code: "conflict",
      reason: "operation-key-reused",
      message: "This operationKey already names a different call.",
    });
}

/**
 * An admission or authority refusal before a tracked send, with the code a connected agent acts on
 * (`agent-tool-failure.ts`) and the decision's reason. Anything else is not a refusal.
 */
function unsentRefusal(
  error: unknown,
  ended: OpensteerError | null,
):
  | {
      readonly code: string;
      readonly reason: "authority" | "changed" | "stopped";
      readonly message: string;
      /** What the agent does next, where its refusal says more than nothing was sent. */
      readonly next?: string;
    }
  | undefined {
  const refusal = ended ?? (error instanceof OpensteerError ? error : null);
  if (!refusal) return undefined;
  const { message } = refusal;
  if (refusal.reason === agentStoppedReason || refusal.reason === workStoppedReason)
    return { code: "stopped_by_person", reason: "stopped", message, next: stoppedBeforeSendNext };
  if (refusal.reason === "authority-changed")
    return { code: "access_changed", reason: "authority", message };

  if (refusal.code === "not_found") return { code: "not_found", reason: "changed", message };
  if (refusal.code === "forbidden") return { code: "access_denied", reason: "authority", message };
  return undefined;
}
