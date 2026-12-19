import { isRecord } from "@opensteer/shared/isRecord";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export interface ClaudeTranscriptMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: unknown;
}

const INTERRUPTED_BY_USER = "[Request interrupted by user]";
const INTERRUPTED_FOR_TOOL_USE = "[Request interrupted by user for tool use]";
const TOOL_USE_DECLINED_PREFIX = "The user doesn't want to proceed with this tool use.";

const transcriptTailReadSizes = [16_384, 2_097_152, 33_554_432] as const;

/**
 * True when the conversation history ends on a synthetic failed request
 * (`model: "<synthetic>"`), in which case Claude must not be told to resume an
 * interrupted turn.
 */
export function claudeHistoryEndsOnFailedRequest(
  messages: readonly ClaudeTranscriptMessage[],
): boolean {
  const last = messages.at(-1);
  return (
    last?.type === "assistant" && isRecord(last.message) && last.message.model === "<synthetic>"
  );
}

/**
 * Counts how many leading messages precede any trailing interrupted-turn /
 * aborted-tool stubs written by Claude Code when a previous turn was stopped or
 * crashed mid-tool-use.
 */
export function claudeMessagesBeforeTrailingAborts(
  messages: readonly ClaudeTranscriptMessage[],
): number {
  let end = messages.length;
  let sawToolAbort = false;
  while (end > 0) {
    const entry = messages[end - 1];
    if (!entry || entry.type !== "user" || !isRecord(entry.message)) break;
    const rawContent = entry.message.content;
    const blocks =
      typeof rawContent === "string"
        ? [{ type: "text", text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent
          : [];
    if (blocks.length === 0) break;
    if (
      blocks.every(
        (block) =>
          isRecord(block) &&
          block.type === "text" &&
          (block.text === INTERRUPTED_BY_USER || block.text === INTERRUPTED_FOR_TOOL_USE),
      )
    ) {
      if (blocks.some((block) => isRecord(block) && block.text === INTERRUPTED_FOR_TOOL_USE)) {
        sawToolAbort = true;
      }
      end -= 1;
    } else if (
      sawToolAbort &&
      blocks.every(
        (block) =>
          isRecord(block) &&
          block.type === "tool_result" &&
          block.is_error === true &&
          typeof block.content === "string" &&
          block.content.startsWith(TOOL_USE_DECLINED_PREFIX),
      )
    ) {
      end -= 1;
    } else {
      break;
    }
  }
  return end;
}

/**
 * Returns the UUID to pass as `resumeSessionAt` when rewinding past trailing
 * interrupted-turn stubs (and any queued command frames directly before them).
 * Returns `undefined` when the transcript does not end on interrupt stubs.
 */
export function claudeResumeSessionAt(
  messages: readonly ClaudeTranscriptMessage[],
): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages);
  if (end === messages.length) return undefined;
  while (end > 0 && messages[end - 1]?.isQueuedCommand === true) {
    end -= 1;
  }
  return messages[end - 1]?.uuid;
}

/**
 * True when the conversation transcript ended mid-turn (on a user message or an
 * assistant message awaiting tool results) rather than a completed assistant
 * reply or a `<synthetic>` failed request.
 */
export function claudeHistoryEndedMidTurn(messages: readonly ClaudeTranscriptMessage[]): boolean {
  if (messages.length === 0 || claudeHistoryEndsOnFailedRequest(messages)) return false;
  const last = messages.at(-1);
  if (!last || !isRecord(last.message)) return false;
  if (last.type === "user") return true;
  if (last.type === "assistant") {
    const stopReason = last.message.stop_reason;
    if (stopReason === "tool_use") return true;
    const content = last.message.content;
    if (
      Array.isArray(content) &&
      content.some((block) => isRecord(block) && block.type === "tool_use") &&
      typeof stopReason !== "string"
    ) {
      return true;
    }
  }
  return false;
}

function isClaudeTranscriptConversationLine(value: unknown): value is {
  readonly type: "assistant" | "user";
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly isSidechain?: unknown;
  readonly isMeta?: unknown;
  readonly isCompactSummary?: unknown;
  readonly message: {
    readonly content: unknown;
    readonly model?: unknown;
    readonly stop_reason?: unknown;
  };
} {
  if (!isRecord(value)) return false;
  const type = value.type;
  if (type !== "assistant" && type !== "user") return false;
  if (typeof value.uuid !== "string" || value.uuid.length === 0) return false;
  if (!isRecord(value.message)) return false;
  const content = value.message.content;
  if (type === "assistant") return Array.isArray(content);
  return Array.isArray(content) || typeof content === "string";
}

/**
 * Inspects JSONL transcript lines to determine whether messages were appended
 * externally after the last UUID observed by the warm live process. Returns
 * `undefined` when none of `emittedMessageUuids` appeared in the scanned tail.
 */
export function claudeTranscriptHasUnseenMessages(
  lines: readonly string[],
  emittedMessageUuids: ReadonlySet<string>,
): boolean | undefined {
  let sawKnown = false;
  let trailing: ClaudeTranscriptMessage[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isClaudeTranscriptConversationLine(parsed)) continue;
    if (emittedMessageUuids.has(parsed.uuid)) {
      sawKnown = true;
      trailing = [];
    } else if (
      parsed.isSidechain !== true &&
      parsed.isMeta !== true &&
      parsed.isCompactSummary !== true
    ) {
      trailing.push({
        type: parsed.type,
        uuid: parsed.uuid,
        isQueuedCommand: parsed.isQueuedCommand,
        message: parsed.message,
      });
    }
  }
  return sawKnown ? claudeMessagesBeforeTrailingAborts(trailing) > 0 : undefined;
}

/** Finds the newest `<sessionId>.jsonl` under `<claudeConfigDir>/projects/*`. */
export async function findClaudeTranscriptFile(
  claudeConfigDir: string,
  sessionId: string,
): Promise<string | undefined> {
  const projectsDir = join(claudeConfigDir, "projects");
  let entries: string[];
  try {
    entries = await readdir(projectsDir);
  } catch {
    return undefined;
  }
  let newest: { readonly path: string; readonly mtimeMs: number } | undefined;
  for (const entry of entries) {
    const candidate = join(projectsDir, entry, `${sessionId}.jsonl`);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      if (!newest || info.mtimeMs > newest.mtimeMs) {
        newest = { path: candidate, mtimeMs: info.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return newest?.path;
}

/**
 * Reads conversation messages directly from a profile's `<sessionId>.jsonl`
 * transcript (used when `CLAUDE_CONFIG_DIR` differs from the Runner process's
 * own environment so the SDK's process-global `getSessionMessages` would look
 * in the wrong home).
 */
export async function readClaudeTranscriptMessages(
  claudeConfigDir: string,
  sessionId: string,
): Promise<ClaudeTranscriptMessage[] | undefined> {
  const filePath = await findClaudeTranscriptFile(claudeConfigDir, sessionId);
  if (!filePath) return undefined;
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  const messages: ClaudeTranscriptMessage[] = [];
  for (const line of content.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isClaudeTranscriptConversationLine(parsed)) continue;
    if (parsed.isSidechain === true || parsed.isMeta === true || parsed.isCompactSummary === true) {
      continue;
    }
    messages.push({
      type: parsed.type,
      uuid: parsed.uuid,
      isQueuedCommand: parsed.isQueuedCommand,
      message: parsed.message,
    });
  }
  return messages;
}

async function readTranscriptTailLines(
  filePath: string,
  maxBytes: number,
): Promise<{ readonly lines: readonly string[]; readonly wholeFile: boolean }> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    const size = info.size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return { lines: [], wholeFile: true };
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    if (start > 0 && maxBytes === transcriptTailReadSizes[0] && bytesRead !== length) {
      return { lines: [], wholeFile: false };
    }
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    lines.pop();
    if (start > 0) lines.shift();
    return { lines, wholeFile: start === 0 };
  } finally {
    await handle.close();
  }
}

/**
 * Checks whether the on-disk session transcript has been appended externally
 * since the warm live process last emitted a message.
 */
export async function liveProcessMissedTranscriptMessages(options: {
  readonly claudeConfigDir: string | undefined;
  readonly sessionId: string;
  readonly emittedMessageUuids: ReadonlySet<string>;
  readonly cachedTranscriptPath?: string | undefined;
}): Promise<{ readonly missed: boolean; readonly transcriptPath: string | undefined }> {
  if (options.emittedMessageUuids.size === 0 || !options.claudeConfigDir) {
    return { missed: false, transcriptPath: options.cachedTranscriptPath };
  }
  const transcriptPath =
    options.cachedTranscriptPath ??
    (await findClaudeTranscriptFile(options.claudeConfigDir, options.sessionId));
  if (!transcriptPath) return { missed: false, transcriptPath: undefined };
  try {
    for (const tailBytes of transcriptTailReadSizes) {
      const { lines, wholeFile } = await readTranscriptTailLines(transcriptPath, tailBytes);
      const unseen = claudeTranscriptHasUnseenMessages(lines, options.emittedMessageUuids);
      if (unseen !== undefined) return { missed: unseen, transcriptPath };
      if (wholeFile) break;
    }
  } catch {
    return { missed: false, transcriptPath };
  }
  return { missed: false, transcriptPath };
}

/** True when the resolved executable `realpath` changed on disk since the warm session started. */
export function claudeProgramWasReplaced(
  previousRealpath: string | undefined,
  currentRealpath: string | undefined,
): boolean {
  return (
    previousRealpath !== undefined &&
    currentRealpath !== undefined &&
    previousRealpath !== currentRealpath
  );
}

/**
 * Checks whether Claude settings in the profile or workspace explicitly set
 * `permissions.disableBypassPermissionsMode: "disable"`.
 */
export async function isBypassPermissionsDisabledInConfigDir(
  claudeConfigDir: string | undefined,
  workspacePath: string,
): Promise<boolean> {
  const candidates = [
    ...(claudeConfigDir
      ? [join(claudeConfigDir, "remote-settings.json"), join(claudeConfigDir, "settings.json")]
      : []),
    join(workspacePath, ".claude", "settings.json"),
    join(workspacePath, ".claude", "settings.local.json"),
  ];
  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) continue;
      if (
        isRecord(parsed.permissions) &&
        parsed.permissions.disableBypassPermissionsMode === "disable"
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}
