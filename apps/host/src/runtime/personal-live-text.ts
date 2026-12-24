import { randomUUID } from "node:crypto";
import {
  surrogateSafeCut,
  type ExecutionNodeId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import { toolCallId, transcriptIdentity } from "@opensteer/database";
import type { PersonalLiveUpdate, RealtimeHub } from "@opensteer/orchestration";
import type { RunnerToHostMessage } from "@opensteer/protocol";
import type { PersonalScope, ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import { CoalescedWake } from "@opensteer/shared/coalescedWake";

import { markdownBoundary, scanMarkdown } from "./markdown-live-boundary.js";

type RunnerLive = Extract<RunnerToHostMessage, { type: "runner.live" }>;
type Replacement = Extract<PersonalLiveUpdate["update"], { operation: "replace" }>;
type TextFrame = PersonalLiveUpdate & { update: Replacement };
type Paragraph = {
  readonly scan: ReturnType<typeof scanMarkdown>;
  readonly boundary: number;
  through: number;
  lastFlushAt: number;
  pendingSince: number;
  maxAt: number;
  quietAt: number;
  dueAt: number;
};

type DetailScope = Exclude<PersonalScope, { kind: "shell" }>;
type Resync = Extract<ScopedClientMessage, { type: "client.live.resync" }>;
type Stream = {
  readonly scope: DetailScope;
  readonly subject?: DetailScope;
  readonly frame: PersonalLiveUpdate;
  readonly bytes: number;
  readonly shellBytes?: number;
  readonly textUtf8Bytes?: number;
  readonly textJsonBytes?: number;
  readonly paragraph?: Paragraph;
  /** A provisional card waiting for its thread's tail before its first frame goes out. */
  readonly held?: true;
};
type Binding = {
  readonly attemptId: RunAttemptId;
  readonly bindingGeneration: number;
  readonly threadId: ThreadId;
};
type TrackedBinding = Binding & { readonly nodes: Map<ExecutionNodeId, ExecutionNodeId | null> };

const maxStreamText = 12 * 1024;
const maxRunStreams = 16;
const maxHostBytes = 16 * 1024 * 1024;
const maxBindings = 4096;
const paragraphIntervalMs = 400;
const paragraphQuietMs = 800;

function boundedTail(text: string) {
  if (
    (text.length * 3 <= maxStreamText || Buffer.byteLength(text, "utf8") <= maxStreamText) &&
    text.isWellFormed()
  )
    return text;
  const bytes = Buffer.from(text);
  let from = Math.max(0, bytes.length - maxStreamText);
  while ((bytes[from]! & 0xc0) === 0x80) from++;
  return bytes.subarray(from).toString("utf8");
}

/** Extra UTF-8 bytes JSON.stringify adds to a well-formed UTF-16 string (excluding quotes). */
function jsonEscapeExtraBytes(text: string): number {
  let extra = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x22 && code !== 0x5c) continue;
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      extra += 1;
    } else {
      extra += 5;
    }
  }
  return extra;
}

function jsonStringContentBytes(value: string): number {
  if (!value.isWellFormed()) return Buffer.byteLength(JSON.stringify(value)) - 2;
  return Buffer.byteLength(value, "utf8") + jsonEscapeExtraBytes(value);
}

function integerBytes(value: number): number {
  if (!Number.isSafeInteger(value)) return Buffer.byteLength(JSON.stringify(value));
  if (value < 0) return 1 + integerBytes(-value);
  if (value < 10) return 1;
  if (value < 100) return 2;
  if (value < 1_000) return 3;
  if (value < 10_000) return 4;
  if (value < 100_000) return 5;
  if (value < 1_000_000) return 6;
  return String(value).length;
}

function textThrough(frame: TextFrame, through: number): TextFrame {
  if (through === frame.update.totalLength) return frame;
  const text = frame.update.text.slice(0, through - frame.update.offset);
  return {
    ...frame,
    update: {
      ...frame.update,
      text,
      totalLength: through,
      incomplete: text.length < through,
    },
  };
}

function boundFrame(frame: TextFrame, exactBytes?: number): { bytes: number; trimmed: boolean } {
  let bytes = exactBytes ?? Buffer.byteLength(JSON.stringify(frame));
  let trimmed = false;
  while (bytes > 15 * 1024 && frame.update.text) {
    trimmed = true;
    const { text, totalLength } = frame.update;
    frame.update.text = text.slice(surrogateSafeCut(text, Math.floor(text.length / 2)));
    frame.update.offset = totalLength - frame.update.text.length;
    frame.update.incomplete = true;
    bytes = Buffer.byteLength(JSON.stringify(frame));
  }
  return { bytes, trimmed };
}

/** Records what was just sent, so later text continues from it and nothing sent is still due. */
function markSent(paragraph: Paragraph, through: number, now: number) {
  paragraph.through = through;
  paragraph.lastFlushAt = now;
  paragraph.pendingSince = now;
  paragraph.maxAt = Infinity;
  paragraph.dueAt = Infinity;
}

function provisional(stream: Stream) {
  return stream.frame.item !== undefined && stream.frame.update.operation !== "close";
}

function matches(a: DetailScope, b: DetailScope) {
  return (
    a.threadId === b.threadId &&
    (a.kind === "node" ? b.kind === "node" && a.nodeId === b.nodeId : b.kind === "thread")
  );
}

export class PersonalLiveText {
  readonly #bootId = randomUUID();
  readonly #bindings = new Map<RunId, TrackedBinding>();
  readonly #threadBindings = new Map<ThreadId, Set<RunId>>();
  readonly #runs = new Map<RunId, Map<string, Stream>>();
  #bytes = 0;
  readonly #hub: Pick<RealtimeHub, "publishLive">;
  readonly #pending = new Set<Stream>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #timerAt = Infinity;
  readonly #request: (runId: RunId) => void;
  readonly #readTail: (threadId: ThreadId) => Promise<string | undefined>;
  readonly #onError: (error: unknown) => void;
  /** Tail reads under way; a commit during one asks for one more. */
  readonly #tailReads = new Map<ThreadId, CoalescedWake>();
  readonly #repairs = new Set<RunId>();
  /** Where the next durable card of each tracked thread goes, so provisional cards draw last. */
  readonly #tails = new Map<ThreadId, string>();

  constructor(
    hub: Pick<RealtimeHub, "publishLive">,
    request: (runId: RunId) => void,
    /** The thread's last allocated transcript position; undefined when it cannot be read. */
    readTail: (threadId: ThreadId) => Promise<string | undefined> = async () => undefined,
    onError: (error: unknown) => void = () => undefined,
  ) {
    this.#hub = hub;
    this.#request = request;
    this.#readTail = readTail;
    this.#onError = onError;
  }

  /**
   * A durable card may have been placed. A provisional one on screen moves past it; with none, the
   * known tail is stale, and the next card reads its own place. A read under way may be too.
   */
  committed(changedScopes: ReadonlySet<string>) {
    for (const scope of changedScopes) {
      if (!scope.startsWith("thread:")) continue;
      const threadId = scope.slice("thread:".length) as ThreadId;
      if (this.#hasProvisional(threadId) || this.#tailReads.has(threadId))
        this.#followTail(threadId);
      else this.#tails.delete(threadId);
    }
  }

  #hasProvisional(threadId: ThreadId) {
    for (const runId of this.#threadBindings.get(threadId) ?? [])
      for (const stream of this.#runs.get(runId)?.values() ?? [])
        if (provisional(stream)) return true;
    return false;
  }

  #followTail(threadId: ThreadId) {
    let reads = this.#tailReads.get(threadId);
    if (!reads) {
      reads = new CoalescedWake({
        run: async () => {
          const position = await this.#readTail(threadId);
          if (position !== undefined) this.observeTail(threadId, position);
        },
        onError: this.#onError,
        onSettled: () => this.#tailReads.delete(threadId),
      });
      this.#tailReads.set(threadId, reads);
    }
    reads.wake();
  }

  /**
   * Records a thread's last allocated transcript position. A provisional card always draws after
   * every durable card the viewer holds: a held card goes out now, and a card the tail passed
   * (a tool committed before the reply did) is sent again at the new tail.
   */
  observeTail(threadId: ThreadId, lastPosition: string) {
    const runIds = this.#threadBindings.get(threadId);
    if (!runIds) return;
    const next = (BigInt(lastPosition) + 1n).toString();
    const known = this.#tails.get(threadId);
    if (known !== undefined && BigInt(next) <= BigInt(known)) return;
    this.#tails.set(threadId, next);
    const now = Date.now();
    for (const runId of runIds) {
      const streams = this.#runs.get(runId);
      if (!streams) continue;
      for (const [itemId, stream] of streams) {
        const item = stream.frame.item;
        if (!provisional(stream) || !item) continue;
        if (!stream.held && BigInt(item.position) >= BigInt(next)) continue;
        const frame = { ...stream.frame, item: { ...item, position: next } };
        const { held: _held, ...rest } = stream;
        // The replaced stream must not stay pending: it would send its old card after a close.
        this.#pending.delete(stream);
        if (stream.paragraph && frame.update.operation === "replace")
          markSent(stream.paragraph, frame.update.totalLength, now);
        streams.set(itemId, { ...rest, frame });
        this.#hub.publishLive(stream.scope, frame, { replace: true, identify: true });
      }
    }
    if (!this.#pending.size) this.#clearTimer();
  }

  knows(runId: RunId, bindingGeneration: number) {
    return this.#bindings.get(runId)?.bindingGeneration === bindingGeneration;
  }

  track(runId: RunId, binding: Binding) {
    const previous = this.#bindings.get(runId);
    if (previous && previous.bindingGeneration >= binding.bindingGeneration) return;
    if (previous) {
      this.#dropRun(runId);
      this.#unlinkBinding(runId, previous.threadId, previous.threadId !== binding.threadId);
    }
    this.#bindings.set(runId, { ...binding, nodes: new Map() });
    this.#linkBinding(runId, binding.threadId);
    const oldest = this.#bindings.keys().next().value;
    if (this.#bindings.size > maxBindings && oldest) {
      const oldestBinding = this.#bindings.get(oldest);
      this.#dropRun(oldest);
      this.#bindings.delete(oldest);
      if (oldestBinding)
        this.#unlinkBinding(
          oldest,
          oldestBinding.threadId,
          oldestBinding.threadId !== binding.threadId,
        );
    }
    this.#followTail(binding.threadId);
  }

  placeNode(
    change: Extract<PersonalCommitReaction, { type: "nodeProgressPlacement" }>,
    afterSequence: string,
  ) {
    const binding = this.#bindings.get(change.runId);
    if (!binding || binding.attemptId !== change.attemptId) return;
    const prior = binding.nodes.get(change.nodeId);
    const itemId = `node:${change.nodeId}`;
    if (!change.active) {
      binding.nodes.delete(change.nodeId);
      this.closeItem({
        type: "liveClosed",
        runId: change.runId,
        threadId: binding.threadId,
        attemptId: change.attemptId,
        bindingGeneration: binding.bindingGeneration,
        nodeId: change.parentNodeId,
        itemId,
        afterSequence,
      });
      return;
    }
    if (prior === undefined && binding.nodes.size >= 256) return;
    binding.nodes.set(change.nodeId, change.parentNodeId);
    const streams = this.#runs.get(change.runId);
    const stream = streams?.get(itemId);
    if (!stream || prior === change.parentNodeId) return;
    const scope: DetailScope = change.parentNodeId
      ? { kind: "node", threadId: binding.threadId, nodeId: change.parentNodeId }
      : { kind: "thread", threadId: binding.threadId };
    const frame = { ...stream.frame, afterSequence };
    streams?.set(itemId, { ...stream, scope, frame });
    this.#hub.publishLive(scope, frame, { replace: true });
  }

  accept(live: RunnerLive, afterSequence: string) {
    const { runId, threadId } = live.progress;
    const binding = this.#bindings.get(runId);
    if (
      !binding ||
      binding.bindingGeneration !== live.bindingGeneration ||
      binding.threadId !== threadId
    )
      return;
    const { attemptId, bindingGeneration } = binding;
    const streams = this.#runs.get(runId) ?? new Map<string, Stream>();
    this.#runs.delete(runId);
    this.#runs.set(runId, streams);
    for (const item of live.progress.items) {
      const parentNodeId = item.stream === "node" ? binding.nodes.get(item.nodeId) : null;
      if (parentNodeId === undefined) continue;
      const nodeId = item.stream === "tool" ? (item.nodeId ?? null) : parentNodeId;
      const scope: DetailScope = nodeId
        ? { kind: "node", threadId, nodeId }
        : { kind: "thread", threadId };
      const itemId =
        item.stream === "placement"
          ? `run:${runId}`
          : item.stream === "assistant"
            ? live.assistantMessageId
            : item.stream === "reasoning"
              ? transcriptIdentity(
                  "reasoning",
                  runId,
                  attemptId,
                  bindingGeneration,
                  nodeId,
                  item.blockId,
                )
              : item.stream === "node"
                ? `node:${item.nodeId}`
                : `tool:${toolCallId({ runId, attemptId, bindingGeneration, nodeId, callId: item.callId })}`;
      if (!itemId) continue;
      const existing = streams.get(itemId);
      const previous = existing?.frame.update;
      if (previous?.operation === "close") continue;
      const continuing = item.op === "append" && (previous?.totalLength ?? 0) === item.at;
      const prefix = continuing ? (previous?.text ?? "") : "";
      const totalLength = item.op === "append" ? item.at + item.text.length : item.length;
      const deltaWellFormed = item.text.isWellFormed();
      const deltaUtf8Bytes = deltaWellFormed ? Buffer.byteLength(item.text, "utf8") : -1;
      let text: string;
      let textUtf8Bytes: number;
      let textJsonBytes: number;
      if (
        continuing &&
        existing?.textUtf8Bytes !== undefined &&
        existing.textJsonBytes !== undefined &&
        deltaWellFormed &&
        existing.textUtf8Bytes + deltaUtf8Bytes <= maxStreamText
      ) {
        text = prefix + item.text;
        textUtf8Bytes = existing.textUtf8Bytes + deltaUtf8Bytes;
        textJsonBytes = existing.textJsonBytes + deltaUtf8Bytes + jsonEscapeExtraBytes(item.text);
      } else if (!continuing && deltaWellFormed && deltaUtf8Bytes <= maxStreamText) {
        text = item.text;
        textUtf8Bytes = deltaUtf8Bytes;
        textJsonBytes = deltaUtf8Bytes + jsonEscapeExtraBytes(item.text);
      } else {
        text = boundedTail(prefix + item.text);
        textUtf8Bytes = Buffer.byteLength(text, "utf8");
        textJsonBytes = textUtf8Bytes + jsonEscapeExtraBytes(text);
      }
      const base = {
        liveBootId: this.#bootId,
        runId,
        attemptId,
        bindingGeneration,
        itemId,
        streamId: itemId,
        afterSequence,
      };
      const createdAt = existing?.frame.item?.createdAt ?? new Date().toISOString();
      const position =
        existing && !existing.held ? existing.frame.item?.position : this.#tails.get(threadId);
      const card = {
        id: itemId,
        revision: afterSequence,
        position: position ?? "1",
        runId,
        attemptId,
        nodeId,
        isTurnStart: false,
        createdAt,
        view: {},
      };
      const preview: PersonalLiveUpdate["item"] =
        item.stream === "assistant" && live.assistantMessageId
          ? {
              ...card,
              kind: "message",
              messageId: live.assistantMessageId,
              messageKind: "assistant",
            }
          : item.stream === "reasoning"
            ? { ...card, kind: "reasoning", blockId: item.blockId, bindingGeneration }
            : undefined;
      const frame: TextFrame = {
        ...base,
        ...(preview ? { item: preview } : {}),
        update: {
          operation: "replace",
          text,
          totalLength,
          offset: totalLength - text.length,
          incomplete: text.length < totalLength,
        },
      };
      if (existing) this.#pending.delete(existing);
      this.#bytes -= existing?.bytes ?? 0;
      streams.delete(itemId);
      const canReuseShell =
        existing?.shellBytes !== undefined &&
        (existing.frame.item !== undefined) === (preview !== undefined) &&
        existing.frame.item?.kind === preview?.kind &&
        existing.frame.item?.nodeId === preview?.nodeId &&
        existing.frame.item?.createdAt === createdAt;
      const shellBytes = canReuseShell
        ? existing.shellBytes!
        : Buffer.byteLength(
            JSON.stringify({
              ...base,
              afterSequence: "",
              ...(preview ? { item: { ...preview, revision: "", position: "" } } : {}),
              update: {
                operation: "replace",
                text: "",
                totalLength: 0,
                offset: 0,
                incomplete: false,
              },
            }),
          );
      const afterSeqBytes = jsonStringContentBytes(afterSequence);
      const posBytes = preview ? jsonStringContentBytes(preview.position) : 0;
      const estimatedBytes =
        shellBytes +
        afterSeqBytes * (preview ? 2 : 1) +
        posBytes +
        textJsonBytes +
        (integerBytes(frame.update.totalLength) - 1) +
        (integerBytes(frame.update.offset) - 1) +
        (frame.update.incomplete ? -1 : 0);
      const { bytes, trimmed } = boundFrame(frame, estimatedBytes);
      if (bytes > 15 * 1024) continue;
      if (trimmed) {
        textUtf8Bytes = Buffer.byteLength(frame.update.text, "utf8");
        textJsonBytes = textUtf8Bytes + jsonEscapeExtraBytes(frame.update.text);
      }
      const now = Date.now();
      const paragraph =
        item.stream === "assistant" || item.stream === "reasoning"
          ? this.#paragraph(frame, continuing ? existing?.paragraph : undefined, now)
          : undefined;
      const subject: DetailScope | undefined =
        item.stream === "node" ? { kind: "node", threadId, nodeId: item.nodeId } : undefined;
      const held = preview !== undefined && position === undefined;
      const stream: Stream = {
        scope,
        frame,
        bytes,
        shellBytes,
        textUtf8Bytes,
        textJsonBytes,
        ...(paragraph ? { paragraph } : {}),
        ...(subject ? { subject } : {}),
        ...(held ? { held: true as const } : {}),
      };
      streams.set(itemId, stream);
      this.#bytes += bytes;
      if (streams.size > maxRunStreams) {
        const oldest = streams.keys().next().value!;
        const evicted = streams.get(oldest)!;
        this.#pending.delete(evicted);
        this.#bytes -= evicted.bytes;
        streams.delete(oldest);
      }
      while (this.#bytes > maxHostBytes) {
        const oldest = this.#runs.keys().next().value;
        if (!oldest) break;
        this.#dropRun(oldest);
      }
      if (this.#runs.get(runId) !== streams) continue;
      if (held) {
        this.#followTail(threadId);
        continue;
      }
      if (paragraph) this.#flushParagraph(stream, now, !continuing);
      else {
        this.#hub.publishLive(scope, frame);
        if (subject) this.#hub.publishLive(subject, frame);
      }
    }
    if (streams.size === 0) this.#runs.delete(runId);
    if (!this.#pending.size) this.#clearTimer();
  }

  #paragraph(frame: TextFrame, previous: Paragraph | undefined, now: number): Paragraph {
    const { text, offset } = frame.update;
    const scan = scanMarkdown(text, offset, previous?.scan);
    const pending = previous && Number.isFinite(previous.dueAt);
    const lastFlushAt = previous?.lastFlushAt ?? -Infinity;
    const pendingSince = pending ? previous.pendingSince : now;
    return {
      scan,
      boundary: markdownBoundary(scan, text, offset),
      through: previous?.through ?? 0,
      lastFlushAt,
      pendingSince,
      maxAt: pending ? Math.max(pendingSince, lastFlushAt) + paragraphIntervalMs : Infinity,
      quietAt: now + paragraphQuietMs,
      dueAt: Infinity,
    };
  }

  #flushParagraph(stream: Stream, now: number, replace = false) {
    const paragraph = stream.paragraph!;
    if (stream.frame.update.operation !== "replace") return;
    const frame = { ...stream.frame, update: stream.frame.update };
    const { totalLength, offset } = frame.update;
    const boundary =
      paragraph.boundary > Math.max(paragraph.through, offset) ? paragraph.boundary : Infinity;
    const boundaryAt = Number.isFinite(boundary)
      ? paragraph.lastFlushAt + paragraphIntervalMs
      : Infinity;
    const through =
      replace || now >= Math.min(paragraph.maxAt, paragraph.quietAt)
        ? totalLength
        : now >= boundaryAt
          ? boundary
          : paragraph.through;
    let dueAt = Infinity;
    if (replace || through > paragraph.through) {
      markSent(paragraph, through, now);
      this.#hub.publishLive(stream.scope, textThrough(frame, through), {
        immediate: true,
        replace,
      });
      if (through < totalLength) dueAt = paragraph.quietAt;
    } else if (through < totalLength) {
      dueAt = Math.min(boundaryAt, paragraph.maxAt, paragraph.quietAt);
    }
    paragraph.dueAt = dueAt;
    if (Number.isFinite(dueAt)) {
      this.#pending.add(stream);
      this.#armTimer(dueAt);
    } else {
      this.#pending.delete(stream);
    }
  }

  #armTimer(at: number) {
    if (at >= this.#timerAt) return;
    this.#clearTimer();
    this.#timerAt = at;
    this.#timer = setTimeout(
      () => {
        this.#clearTimer();
        const now = Date.now();
        for (const stream of this.#pending) {
          if (stream.paragraph!.dueAt <= now) this.#flushParagraph(stream, now);
          else this.#armTimer(stream.paragraph!.dueAt);
        }
      },
      Math.max(0, at - Date.now()),
    );
    this.#timer.unref();
  }

  #clearTimer() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerAt = Infinity;
  }

  read(scope: DetailScope, request?: Resync): PersonalLiveUpdate[] {
    const out: PersonalLiveUpdate[] = [];
    let bytes = 0;
    let runs: (Map<string, Stream> | undefined)[];
    if (request) {
      runs = [this.#runs.get(request.runId)];
    } else {
      const threadRuns = this.#threadBindings.get(scope.threadId);
      if (!threadRuns || threadRuns.size === 0) return out;
      if (threadRuns.size === 1) {
        const onlyRunId = threadRuns.values().next().value!;
        runs = [this.#runs.get(onlyRunId)];
      } else {
        runs = [];
        for (const [runId, streams] of this.#runs) {
          if (threadRuns.has(runId)) runs.push(streams);
        }
        runs.reverse();
      }
    }
    for (const streams of runs) {
      for (const {
        scope: owner,
        subject,
        frame,
        bytes: size,
        paragraph,
        held,
      } of streams?.values() ?? []) {
        if (
          held ||
          (!matches(owner, scope) && (!subject || !matches(subject, scope))) ||
          frame.update.operation === "close" ||
          (request && !request.streamIds.includes(frame.streamId))
        )
          continue;
        if (frame.update.operation !== "replace") continue;
        const through = paragraph?.through ?? frame.update.totalLength;
        if (through <= frame.update.offset && through !== frame.update.totalLength) continue;
        if (bytes + size > 32 * 1024) return out;
        out.push(textThrough({ ...frame, update: frame.update }, through));
        bytes += size;
      }
    }
    if (
      request &&
      request.streamIds.some((id) => !this.#runs.get(request.runId)?.has(id)) &&
      this.#bindings.get(request.runId)?.threadId === scope.threadId &&
      !this.#repairs.has(request.runId)
    ) {
      this.#repairs.add(request.runId);
      this.#request(request.runId);
    }
    return out;
  }

  closeItem(change: Extract<PersonalCommitReaction, { type: "liveClosed" }>) {
    const streams = this.#runs.get(change.runId);
    const stream = streams?.get(change.itemId);
    if (
      !stream ||
      stream.frame.attemptId !== change.attemptId ||
      stream.frame.bindingGeneration !== change.bindingGeneration
    )
      return;
    const { item: _item, ...identity } = stream.frame;
    const frame: PersonalLiveUpdate = {
      ...identity,
      afterSequence: change.afterSequence,
      update: { operation: "close" },
    };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    this.#pending.delete(stream);
    if (!this.#pending.size) this.#clearTimer();
    streams?.set(change.itemId, { ...stream, frame, bytes });
    this.#bytes += bytes - stream.bytes;
    this.#hub.publishLive(stream.scope, frame, { immediate: stream.paragraph !== undefined });
    if (stream.subject) this.#hub.publishLive(stream.subject, frame);
  }

  /** Ends every live stream of the Run; later frames from that binding are ignored. */
  finish(
    change: Extract<PersonalCommitReaction, { type: "runFinished" | "runLiveClosed" }>,
    afterSequence: string,
  ) {
    if (!this.knows(change.runId, change.bindingGeneration ?? 0)) return;
    for (const { frame, scope } of this.#runs.get(change.runId)?.values() ?? []) {
      this.closeItem({
        ...change,
        type: "liveClosed",
        itemId: frame.itemId,
        nodeId: scope.kind === "node" ? scope.nodeId : null,
        afterSequence,
      });
    }
    this.#dropRun(change.runId);
    const threadId = this.#bindings.get(change.runId)?.threadId;
    this.#bindings.delete(change.runId);
    if (threadId) this.#unlinkBinding(change.runId, threadId, true);
  }

  close() {
    this.#tails.clear();
    this.#clearTimer();
    this.#pending.clear();
    this.#runs.clear();
    this.#bindings.clear();
    this.#threadBindings.clear();
    this.#repairs.clear();
    this.#bytes = 0;
  }

  #linkBinding(runId: RunId, threadId: ThreadId) {
    let runs = this.#threadBindings.get(threadId);
    if (!runs) {
      runs = new Set();
      this.#threadBindings.set(threadId, runs);
    }
    runs.add(runId);
  }

  #unlinkBinding(runId: RunId, threadId: ThreadId, clearTail: boolean) {
    const runs = this.#threadBindings.get(threadId);
    if (!runs) return;
    runs.delete(runId);
    if (runs.size === 0) {
      this.#threadBindings.delete(threadId);
      if (clearTail) this.#tails.delete(threadId);
    }
  }

  #dropRun(runId: RunId) {
    this.#repairs.delete(runId);
    for (const stream of this.#runs.get(runId)?.values() ?? []) {
      this.#pending.delete(stream);
      this.#bytes -= stream.bytes;
    }
    if (!this.#pending.size) this.#clearTimer();
    this.#runs.delete(runId);
  }
}
