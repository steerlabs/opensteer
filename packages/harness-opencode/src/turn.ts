import {
  createId,
  createToolOutput,
  freeModelUnreachable,
  RunUsageSchema,
  type ExecutionNodeId,
  type OpensteerError,
  type RunUsage,
} from "@opensteer/core";
import {
  Deferred,
  contextMeasurement,
  generatedImage,
  ProviderRetryTracker,
  SubagentNodes,
  toolOutputWithImages,
  type HarnessEvent,
  type HarnessRunInput,
  type ToolImageStore,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { randomUUID } from "node:crypto";
import { freeModelRefused } from "./failures.js";
import type {
  HistoryMessage,
  OpencodeEvent,
  OpencodeJob,
  StructuredError,
  Tokens,
  ToolContent,
} from "./protocol.js";
import { opencodeToolIdentity, opencodeToolInput } from "./tools.js";

/**
 * How often a free model may refuse a turn that has shown nothing yet. OpenCode goes on for about
 * 80 seconds; this is about eight, and there is nothing to lose by asking the person again.
 */
const freeModelRefusals = 4;

export type TurnOutcome =
  { status: "completed" | "interrupted" } | { status: "failed"; error: OpensteerError };
type BlockKind = "text" | "reasoning";
type BlockEvent = { sessionID: string; assistantMessageID: string; ordinal: number };

interface TextBlock {
  kind: BlockKind;
  data: BlockEvent;
  text: string;
  complete: boolean;
  /** Suffix added by the most recent mid-stream reconcile snapshot (for pending-replay overlap detection only). */
  snapshotTail: string;
  /** Overlapping pending-replay deltas to skip before resuming live delta emission. */
  skipReplayDeltas: number;
}

interface ToolCall {
  name: string;
  sessionId: string;
  status: "streaming" | "running" | "completed";
  input?: Record<string, unknown>;
  output?: string;
}

interface JobHold {
  info: OpencodeJob;
  awaitingReport: boolean;
  endedAt?: number;
}

interface Usage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export class OpencodeTurn {
  readonly completion = new Deferred<void>();
  readonly children = new Map<string, string>();
  readonly jobs = new Map<string, JobHold>();
  readonly steers = new Map<
    string,
    { delivery: "sending" | "accepted" | "unknown"; task?: Promise<void> }
  >();
  readonly nodes: SubagentNodes;
  readonly retry: ProviderRetryTracker;
  readonly promptId: string;
  readonly calls = new Map<string, ToolCall>();
  readonly #usage = new Map<string, Usage>();
  readonly #total = emptyUsage();
  readonly #usageMessages = new Set<string>();
  readonly #blocks = new Map<string, TextBlock>();
  readonly #reportInbox = new Set<string>();
  readonly #reportedJobs = new Set<string>();
  readonly #imageJobs = new Map<
    string,
    { callId: string; path: string; trackedAt: number; nodeId?: ExecutionNodeId }
  >();
  readonly #imageReports = new Map<string, { text: string; state: unknown }>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #publish: (event: HarnessEvent) => void;
  readonly #onFreeModelUnreachable: (() => void) | undefined;
  /** The person has seen something of this turn: words, thoughts or a tool at work. */
  #shown = false;
  #compactionReason: "manual" | "automatic" | undefined;
  started = false;
  admitted = false;
  delivered = false;
  deliveredAt: number | undefined;
  sending = false;
  executionOpen = false;
  interruptRequested = false;
  interruptWork: Promise<void> | undefined;
  steerCleanup: Promise<void> | undefined;
  terminal = false;
  outcome: TurnOutcome | undefined;
  lastIdleAt = -1;
  settleTimer: ReturnType<typeof setTimeout> | undefined;
  settleAt: number | undefined;
  interruptBackfill: Promise<void> | undefined;
  steerSequence = 0;

  readonly root: string;
  readonly run: HarnessRunInput;
  readonly startedAt: number;
  readonly freeModel: boolean;
  private readonly imageStore: ToolImageStore | undefined;

  constructor(
    root: string,
    run: HarnessRunInput,
    startedAt: number,
    imageStore: ToolImageStore | undefined,
    publish: (event: HarnessEvent) => void,
    {
      onFreeModelUnreachable,
      ...retryOptions
    }: Omit<ConstructorParameters<typeof ProviderRetryTracker>[0], "publish"> & {
      /** Given when the turn runs on a free model: nothing answers there, so end it now. */
      readonly onFreeModelUnreachable?: () => void;
    },
  ) {
    this.root = root;
    this.run = run;
    this.startedAt = startedAt;
    this.imageStore = imageStore;
    this.freeModel = onFreeModelUnreachable !== undefined;
    this.#onFreeModelUnreachable = onFreeModelUnreachable;

    this.promptId = `msg_os_${run.runId}_${randomUUID()}`;
    this.#publish = publish;
    this.nodes = new SubagentNodes(publish);
    this.retry = new ProviderRetryTracker({ ...retryOptions, publish });
  }

  get hasJobHolds(): boolean {
    return (
      [...this.jobs.values()].some(
        ({ info, awaitingReport }) => info.status === "running" || awaitingReport,
      ) ||
      this.#reportInbox.size > 0 ||
      this.#imageJobs.size > 0
    );
  }

  get canSettle(): boolean {
    return (
      !this.terminal &&
      this.delivered &&
      !this.sending &&
      !this.executionOpen &&
      this.outcome !== undefined &&
      this.steers.size === 0 &&
      !this.hasJobHolds
    );
  }

  get waitingForReports(): boolean {
    return (
      !this.executionOpen &&
      this.outcome !== undefined &&
      ![...this.jobs.values()].some(({ info }) => info.status === "running") &&
      this.hasJobHolds
    );
  }

  get firstUnreportedJobEnd(): number | undefined {
    let earliest: number | undefined;
    for (const hold of this.jobs.values()) {
      if (!hold.awaitingReport || hold.endedAt === undefined) continue;
      earliest = Math.min(earliest ?? hold.endedAt, hold.endedAt);
    }
    for (const [id, image] of this.#imageJobs) {
      if (this.jobs.has(id)) continue;
      earliest = Math.min(earliest ?? image.trackedAt, image.trackedAt);
    }
    return earliest;
  }

  ensureChildNode(id: string, parent = this.children.get(id)): void {
    this.nodes.ensure(id, {
      ...(parent ? { parentKey: parent } : {}),
      sessionRef: id,
      nativeRef: id,
      stopSupported: true,
    });
  }

  addChild(id: string, parent: string): boolean {
    if (this.children.has(id)) return false;
    this.children.set(id, parent);
    this.ensureChildNode(id, parent);
    return true;
  }

  noteJob(info: OpencodeJob, now = Date.now()): void {
    const previous = this.jobs.get(info.id);
    if (previous?.info.status === info.status && previous.info.time.started >= info.time.started)
      return;
    if (
      previous &&
      previous.info.status !== "running" &&
      info.status === "running" &&
      previous.info.time.started >= info.time.started
    )
      return;
    const isNewInvocation = !previous || previous.info.time.started < info.time.started;
    if (previous && previous.info.time.started < info.time.started)
      this.#reportedJobs.delete(info.id);
    this.jobs.set(info.id, {
      info,
      awaitingReport: info.status !== "running" && !this.#reportedJobs.has(info.id),
      ...(info.status === "running"
        ? {}
        : {
            endedAt:
              previous?.info.time.started === info.time.started ? (previous.endedAt ?? now) : now,
          }),
    });
    if (info.childSessionID) {
      if (info.status === "running" || isNewInvocation) {
        this.ensureChildNode(info.childSessionID, info.sessionID);
      }
      this.nodes.update(info.childSessionID, { title: info.title ?? info.description ?? null });
    }
  }

  finishChild(id: string, status: "completed" | "failed" | "interrupted"): void {
    this.retry.recover(id);
    if (!this.nodes.nodeId(id)) return;
    this.nodes.complete(id, status, { usage: this.usage(id) ?? null });
    this.#usage.delete(id);
  }

  noteSynthetic(
    sessionId: string,
    inboxId: string,
    metadata?: Record<string, unknown>,
    text?: string,
    pending = false,
  ): void {
    const source = metadata?.source;
    if (source !== "subagent" && source !== "shell" && source !== "experimental_image_generate")
      return;
    const id = source === "subagent" ? metadata?.childID : (metadata?.jobID ?? metadata?.shellID);
    if (typeof id !== "string") return;
    this.#reportedJobs.add(id);
    const job = this.jobs.get(id);
    if (job) job.awaitingReport = false;
    if (pending) this.#reportInbox.add(inboxId);
    else this.#reportInbox.delete(inboxId);
    if (source === "subagent" && text) this.nodes.noteResult(id, text);
    if (source === "experimental_image_generate") {
      this.#imageReports.set(id, {
        state: metadata?.state,
        text: text ?? "Image generation finished",
      });
      this.#finishImage(id);
    }
    if (sessionId !== this.root && !this.children.has(sessionId)) this.#reportInbox.delete(inboxId);
  }

  settleInbox(id: string): void {
    this.steers.delete(id);
    this.#reportInbox.delete(id);
  }

  releaseLostReports(now: number, settleMs: number): void {
    this.#reportInbox.clear();
    for (const hold of this.jobs.values()) {
      if (hold.endedAt === undefined || now - hold.endedAt < settleMs) continue;
      hold.awaitingReport = false;
      const image = this.#imageJobs.get(hold.info.id);
      if (image) {
        this.#imageReports.set(hold.info.id, {
          state: hold.info.status,
          text: "OpenCode finished image generation without a result",
        });
        this.#finishImage(hold.info.id);
      }
    }
    for (const [id, image] of this.#imageJobs) {
      if (this.jobs.has(id) || now - image.trackedAt < settleMs) continue;
      this.#imageReports.set(id, {
        state: "error",
        text: "OpenCode finished image generation without a result",
      });
      this.#finishImage(id);
    }
  }

  cancelImages(): void {
    for (const { callId, nodeId } of this.#imageJobs.values()) {
      this.#publish({
        type: "tool.completed",
        data: {
          callId,
          nodeId,
          isError: true,
          outcome: "cancelled",
          output: createToolOutput("Image generation cancelled"),
        },
      });
    }
    this.#imageJobs.clear();
  }

  noteCompactionStarted(sessionId: string, reason?: string): void {
    if (sessionId !== this.root) return;
    const normalized: "manual" | "automatic" = reason === "manual" ? "manual" : "automatic";
    this.#compactionReason = normalized;
    this.retry.recover(sessionId);
    this.#publish({
      type: "run.compaction",
      data: { status: "running", reason: normalized },
    });
  }

  noteCompactionDelta(sessionId: string): void {
    this.retry.recover(sessionId);
  }

  noteCompactionEnded(
    sessionId: string,
    reason?: string,
    messageId?: string,
    tokens?: Tokens,
    cost?: number,
  ): void {
    if (messageId && tokens) this.noteUsage(sessionId, messageId, tokens, cost);
    if (sessionId !== this.root) return;
    const normalized: "manual" | "automatic" =
      reason === "manual" ? "manual" : (this.#compactionReason ?? "automatic");
    this.#compactionReason = undefined;
    this.retry.recover(sessionId);
    this.#publish({
      type: "run.compaction",
      data: { status: "created", reason: normalized },
    });
  }

  noteCompactionFailed(sessionId: string, reason?: string): void {
    if (sessionId !== this.root) return;
    const normalized: "manual" | "automatic" =
      reason === "manual" ? "manual" : (this.#compactionReason ?? "automatic");
    this.#compactionReason = undefined;
    this.#publish({
      type: "run.compaction",
      data: { status: "failed", reason: normalized },
    });
  }

  endOpenCompaction(status: "failed" | "stopped"): void {
    if (!this.#compactionReason) return;
    const reason = this.#compactionReason;
    this.#compactionReason = undefined;
    this.#publish({
      type: "run.compaction",
      data: { status, reason },
    });
  }

  /**
   * Computes prefix overlap between buffered SSE deltas collected while
   * `reconcile()` was in flight and any mid-stream snapshot just applied, so
   * already-included deltas are not duplicated while all subsequent deltas
   * continue streaming live without freezing.
   */
  preparePendingReplay(events: readonly OpencodeEvent[]): void {
    const deltasByKey = new Map<string, string[]>();
    for (const event of events) {
      if (event.type !== "session.text.delta" && event.type !== "session.reasoning.delta") {
        continue;
      }
      const kind: BlockKind = event.type === "session.text.delta" ? "text" : "reasoning";
      const key = this.#blockKey(kind, event.data);
      const list = deltasByKey.get(key) ?? [];
      list.push(event.data.delta);
      deltasByKey.set(key, list);
    }
    for (const [key, deltas] of deltasByKey) {
      const block = this.#blocks.get(key);
      if (!block || block.complete || !block.snapshotTail) continue;
      let bestSkip = 0;
      let combined = "";
      for (let index = 0; index < deltas.length; index += 1) {
        combined += deltas[index]!;
        if (combined.length > block.snapshotTail.length) break;
        if (block.text.endsWith(combined)) {
          bestSkip = index + 1;
        }
      }
      block.skipReplayDeltas = bestSkip;
      block.snapshotTail = "";
    }
    for (const block of this.#blocks.values()) {
      block.snapshotTail = "";
    }
  }

  textDelta(kind: BlockKind, data: BlockEvent, delta: string): void {
    const block = this.#block(kind, data);
    if (block.complete) return;
    if (block.skipReplayDeltas > 0) {
      block.skipReplayDeltas -= 1;
      return;
    }
    block.snapshotTail = "";
    this.#emitDelta(kind, data, delta);
    block.text += delta;
  }

  textSnapshot(kind: BlockKind, data: BlockEvent, text: string, done: boolean): void {
    const block = this.#block(kind, data);
    if (block.complete) return;
    if (text.startsWith(block.text)) {
      const added = text.slice(block.text.length);
      if (added) {
        this.#emitDelta(kind, data, added);
        block.text = text;
        block.snapshotTail = done ? "" : block.snapshotTail + added;
      }
    } else if (block.text.startsWith(text)) {
      // Stale snapshot behind already-streamed live deltas; preserve streamed text.
      if (done) block.snapshotTail = "";
    } else if (done) {
      let common = 0;
      while (
        common < block.text.length &&
        common < text.length &&
        block.text[common] === text[common]
      ) {
        common += 1;
      }
      if (common === block.text.length) {
        this.#emitDelta(kind, data, text.slice(common));
      }
      block.text = text;
      block.snapshotTail = "";
    }
    if (!done) return;
    block.complete = true;
    block.snapshotTail = "";
    block.skipReplayDeltas = 0;
    if (!block.text) return;
    const completeText = block.text;
    block.text = "";
    const key = this.#blockKey(kind, data);
    if (data.sessionID !== this.root) {
      if (kind === "text") this.nodes.message(data.sessionID, completeText);
      else this.nodes.reasoning(data.sessionID, key, completeText);
    } else if (kind === "text") {
      this.#publish({
        type: "assistant.message",
        data: {
          messageId: createId("message"),
          content: [{ type: "text", text: completeText }],
        },
      });
    } else {
      this.#publish({
        type: "reasoning.completed",
        data: { blockId: key, text: completeText.slice(0, 300_000) },
      });
    }
  }

  get hasOpenBlocks(): boolean {
    return [...this.#blocks.values()].some((block) => !block.complete);
  }

  closeOpenBlocks(): void {
    for (const block of this.#blocks.values())
      this.textSnapshot(block.kind, block.data, block.text, true);
  }

  #blockKey(kind: BlockKind, data: BlockEvent): string {
    return `${data.assistantMessageID}:${kind}:${data.ordinal}`;
  }

  #block(kind: BlockKind, data: BlockEvent): TextBlock {
    const key = this.#blockKey(kind, data);
    let block = this.#blocks.get(key);
    if (!block) {
      block = {
        kind,
        data,
        text: "",
        complete: false,
        snapshotTail: "",
        skipReplayDeltas: 0,
      };
      this.#blocks.set(key, block);
    }
    return block;
  }

  #emitDelta(kind: BlockKind, data: BlockEvent, text: string): void {
    if (!text) return;
    this.#shown = true;
    this.retry.recover(data.sessionID);
    if (data.sessionID !== this.root) return;
    if (kind === "text") this.#publish({ type: "assistant.delta", data: { text } });
    else
      this.#publish({
        type: "reasoning.delta",
        data: { blockId: this.#blockKey(kind, data), text },
      });
  }

  nameTool(sessionId: string, id: string, name: string): void {
    if (!this.calls.has(id)) this.calls.set(id, { name, sessionId, status: "streaming" });
  }

  startTool(id: string, input: Record<string, unknown>): void {
    const call = this.calls.get(id);
    if (!call || call.status !== "streaming") return;
    this.#shown = true;
    call.status = "running";
    call.input = opencodeToolInput(call.name, input);
    this.retry.recover(call.sessionId);
    this.#publish({
      type: "tool.started",
      data: {
        callId: id,
        arguments: call.input,
        nodeId: this.nodes.nodeId(call.sessionId),
        tool: opencodeToolIdentity(call.name),
      },
    });
  }

  noteToolProgress(id: string, metadata?: Record<string, unknown>): string | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    this.retry.recover(call.sessionId);
    if (
      call.name === "shell" &&
      call.status === "running" &&
      typeof metadata?.output === "string"
    ) {
      const previous = call.output ?? "";
      const text = metadata.output.startsWith(previous)
        ? metadata.output.slice(previous.length)
        : metadata.output;
      call.output = metadata.output;
      if (text) this.#publish({ type: "tool.delta", data: { callId: id, text } });
    }
    if (call.name === "subagent" && typeof metadata?.sessionID === "string") {
      const child = metadata.sessionID;
      this.nodes.update(child, {
        parentKey: call.sessionId,
        originCallId: id,
        title: typeof call.input?.description === "string" ? call.input.description : null,
        prompt: typeof call.input?.prompt === "string" ? call.input.prompt : null,
      });
      return child;
    }
    return undefined;
  }

  finishTool(
    id: string,
    content: readonly ToolContent[],
    metadata?: Record<string, unknown>,
    error?: StructuredError,
  ): void {
    const call = this.calls.get(id);
    if (!call || call.status === "completed") return;
    this.startTool(id, {});
    call.status = "completed";
    const nodeId = this.nodes.nodeId(call.sessionId);
    if (call.name === "subagent" && typeof metadata?.sessionID === "string") {
      const child = metadata.sessionID;
      const model = isRecord(metadata.model) ? metadata.model : undefined;
      this.nodes.update(child, {
        parentKey: call.sessionId,
        originCallId: id,
        title: typeof call.input?.description === "string" ? call.input.description : null,
        prompt: typeof call.input?.prompt === "string" ? call.input.prompt : null,
        model:
          typeof model?.providerID === "string" && typeof model.id === "string"
            ? `${model.providerID}/${model.id}`
            : null,
      });
    }
    if (
      call.name === "experimental_image_generate" &&
      !error &&
      typeof metadata?.jobID === "string" &&
      typeof metadata.path === "string"
    ) {
      this.#imageJobs.set(metadata.jobID, {
        callId: id,
        path: metadata.path,
        trackedAt: Date.now(),
        ...(nodeId ? { nodeId } : {}),
      });
      this.#finishImage(metadata.jobID);
      return;
    }
    const exitCode =
      call.name === "shell" &&
      typeof metadata?.exit === "number" &&
      Number.isSafeInteger(metadata.exit)
        ? metadata.exit
        : undefined;
    const output = content.flatMap<Record<string, string>>((item) => {
      if (item.type === "text") return [{ type: "text", text: item.text ?? "" }];
      if (item.type === "file" && item.mime?.startsWith("image/") && item.uri) {
        return [{ type: "file", mime: item.mime, url: item.uri }];
      }
      return [];
    });
    this.#publish({
      type: "tool.completed",
      data: {
        callId: id,
        nodeId,
        isError: error !== undefined || Boolean(exitCode),
        output: {
          ...toolOutputWithImages(
            error?.message ?? (output.length ? output : (call.output ?? output)),
            this.imageStore,
          ),
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      },
    });
  }

  #finishImage(id: string): void {
    const job = this.#imageJobs.get(id);
    const report = this.#imageReports.get(id);
    if (!job || !report) return;
    const saved = /Saved image: (.+) \([^\n]+\)\./u.exec(report.text)?.[1];
    this.#publish({
      type: "tool.completed",
      data: {
        callId: job.callId,
        nodeId: job.nodeId,
        isError: report.state !== "completed",
        ...(report.state === "cancelled" ? { outcome: "cancelled" } : {}),
        output: createToolOutput(
          report.text,
          report.state === "completed" && saved?.startsWith(job.path + ".")
            ? generatedImage(saved)
            : [],
        ),
      },
    });
    this.#imageJobs.delete(id);
    this.#imageReports.delete(id);
  }

  noteUsage(sessionId: string, messageId: string, tokens?: Tokens, cost?: number): void {
    if (!tokens || this.#usageMessages.has(messageId)) return;
    this.#usageMessages.add(messageId);
    const used = tokens.input + tokens.cache.read + tokens.cache.write + tokens.output;
    if (sessionId === this.root && Number.isSafeInteger(used) && used > 0)
      this.#publish(contextMeasurement(used));
    const usage = this.#usage.get(sessionId) ?? emptyUsage();
    this.#usage.set(sessionId, usage);
    for (const total of [usage, this.#total]) {
      total.inputTokens += Math.max(0, tokens.input);
      total.outputTokens += Math.max(0, tokens.output) + Math.max(0, tokens.reasoning);
      total.reasoningTokens += Math.max(0, tokens.reasoning);
      total.cachedInputTokens += Math.max(0, tokens.cache.read);
      total.cacheWriteTokens += Math.max(0, tokens.cache.write);
      total.costUsd += Math.max(0, cost ?? 0);
    }
  }

  usage(sessionId?: string): RunUsage | undefined {
    const usage =
      sessionId === undefined
        ? this.#usageMessages.size
          ? this.#total
          : undefined
        : this.#usage.get(sessionId);
    if (!usage) return undefined;
    const parsed = RunUsageSchema.safeParse({
      inputTokens: Math.round(usage.inputTokens),
      outputTokens: Math.round(usage.outputTokens),
      reasoningTokens: Math.round(usage.reasoningTokens),
      cachedInputTokens: Math.round(usage.cachedInputTokens),
      cacheWriteTokens: Math.round(usage.cacheWriteTokens),
      ...(usage.costUsd > 0 ? { costUsd: usage.costUsd } : {}),
    });
    return parsed.success ? parsed.data : undefined;
  }

  noteRetry(
    sessionId: string,
    messageId: string,
    retry: { attempt: number; at: number; error: StructuredError },
  ): void {
    if ((this.#retryAttempts.get(messageId) ?? 0) >= retry.attempt) return;
    this.#retryAttempts.set(messageId, retry.attempt);
    const refused = freeModelRefused(retry.error, this.freeModel);
    this.retry.noteRetry({
      source: sessionId,
      attempt: retry.attempt,
      retryDelayMs: Math.max(0, retry.at - Date.now()),
      message: refused ? freeModelUnreachable.title : retry.error.message,
      code: retry.error.type,
    });
    if (refused && !this.#shown && retry.attempt >= freeModelRefusals)
      this.#onFreeModelUnreachable?.();
  }

  backfillMessage(sessionID: string, message: HistoryMessage): void {
    if (message.type === "synthetic")
      this.noteSynthetic(sessionID, message.id, message.metadata, message.text);
    if (message.type === "compaction" && sessionID === this.root) {
      if (message.status === "running" && this.#compactionReason === undefined) {
        this.noteCompactionStarted(sessionID, message.reason);
      } else if (message.status === "completed" && this.#compactionReason !== undefined) {
        this.noteCompactionEnded(
          sessionID,
          message.reason,
          message.id,
          message.tokens,
          message.cost,
        );
      } else if (message.status === "failed" && this.#compactionReason !== undefined) {
        this.noteCompactionFailed(sessionID, message.reason);
      }
      return;
    }
    if (message.type !== "assistant") return;
    if (message.retry) this.noteRetry(sessionID, message.id, message.retry);
    if (message.time.completed !== undefined)
      this.noteUsage(sessionID, message.id, message.tokens, message.cost);
    const ordinals = { text: 0, reasoning: 0 };
    message.content?.forEach((block, index, blocks) => {
      if ((block.type === "text" || block.type === "reasoning") && block.text !== undefined) {
        this.textSnapshot(
          block.type,
          { sessionID, assistantMessageID: message.id, ordinal: ordinals[block.type]++ },
          block.text,
          message.time.completed !== undefined ||
            block.time?.completed !== undefined ||
            index < blocks.length - 1,
        );
      }
      if (block.type === "tool" && block.id && block.name && block.state) {
        this.nameTool(sessionID, block.id, block.name);
        if (block.state.status !== "streaming" && block.state.input)
          this.startTool(block.id, block.state.input);
        if (block.state.status === "completed" || block.state.status === "error") {
          this.finishTool(
            block.id,
            block.state.content ?? [],
            block.state.metadata,
            block.state.error ??
              (block.state.status === "error"
                ? { type: "tool", message: "OpenCode tool failed" }
                : undefined),
          );
        }
      }
    });
  }
}

function emptyUsage(): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
}
