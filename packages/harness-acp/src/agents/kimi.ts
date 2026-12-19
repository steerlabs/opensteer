// Adapted from T3 Code's kimiAcp. Kimi can return ACP end_turn even when the
// main agent failed. Only a new turn.ended record for this session overrides it.
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { harnessUsageLimitFailureCode, OpensteerError } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import type { HarnessSessionContext } from "@opensteer/harness";
import type { AcpNativeHooks } from "../types.js";

const readChunkBytes = 65_536;

export function resolveKimiSessionsRoot(
  context: Pick<HarnessSessionContext, "environment" | "providerState">,
): string | undefined {
  const explicitHome = context.environment.KIMI_CODE_HOME?.trim();
  if (explicitHome) return join(explicitHome, "sessions");
  if (context.providerState.providerHomeDirectory) {
    return join(context.providerState.providerHomeDirectory, ".kimi-code", "sessions");
  }
  const envHome = context.environment.HOME?.trim() || homedir();
  return envHome ? join(envHome, ".kimi-code", "sessions") : undefined;
}

async function findWire(sessionsRoot: string, id: string) {
  const resolvedRoot = await realpath(sessionsRoot);
  for (const workspace of await readdir(resolvedRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const file = join(resolvedRoot, workspace.name, id, "agents", "main", "wire.jsonl");
    const stat = await lstat(file).catch(() => undefined);
    if (stat?.isFile() && (await realpath(file)) === file) return { file, size: stat.size };
  }
  return undefined;
}

/**
 * Incrementally streams newly appended bytes from `cursor.offset` in 64 KiB
 * chunks, advancing `cursor.offset` only past complete newline-terminated lines
 * so large turns (>64 KiB) or partial writes never drop `turn.ended` events.
 */
async function readNewEndedEvent(
  file: string,
  cursor: { offset: number },
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if ((await realpath(file)) !== file) return undefined;
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= cursor.offset) return undefined;
    const chunks: Buffer[] = [];
    let position = cursor.offset;
    for (;;) {
      const buf = Buffer.allocUnsafe(readChunkBytes);
      const { bytesRead } = await handle.read(buf, 0, buf.length, position);
      if (bytesRead === 0) break;
      chunks.push(buf.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (chunks.length === 0) return undefined;
    const combined = Buffer.concat(chunks);
    const completeLength = combined.lastIndexOf(0x0a) + 1;
    if (completeLength <= 0) return undefined;
    cursor.offset += completeLength;

    let latest: Readonly<Record<string, unknown>> | undefined;
    const text = combined.subarray(0, completeLength).toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.includes('"turn.ended"')) continue;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        isRecord(event) &&
        event.type === "turn.ended" &&
        event.agentId === "main" &&
        typeof event.reason === "string"
      ) {
        latest = event;
      }
    }
    return latest;
  } finally {
    await handle.close();
  }
}

export function classifyKimiTurnFailure(error: Readonly<Record<string, unknown>>): OpensteerError {
  const providerCode = typeof error.code === "string" ? error.code : undefined;
  const message =
    typeof error.message === "string" && error.message.trim()
      ? error.message.slice(0, 2_000)
      : "Kimi stopped this turn because of an error.";
  if (providerCode === "provider.rate_limit") {
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      details: { failureClass: "usage_limit", providerErrorCode: providerCode },
      message,
      retryable: error.retryable === undefined ? true : error.retryable === true,
    });
  }
  if (providerCode === "provider.connection_error") {
    return new OpensteerError({
      code: "harness_error",
      details: { failureClass: "transport_error", providerErrorCode: providerCode },
      message,
      retryable: error.retryable === undefined ? true : error.retryable === true,
    });
  }
  return new OpensteerError({
    code: "harness_error",
    ...(providerCode
      ? { details: { failureClass: "provider_error", providerErrorCode: providerCode } }
      : {}),
    message,
    retryable: error.retryable === true,
  });
}

export const kimiOutcome: NonNullable<AcpNativeHooks["watchPromptOutcome"]> = async ({
  context,
  providerSessionReference: id,
}) => {
  if (!/^[-\w]+$/u.test(id)) return undefined;
  const sessionsRoot = resolveKimiSessionsRoot(context);
  if (!sessionsRoot) return undefined;
  const before = await findWire(sessionsRoot, id).catch(() => undefined);
  const cursor = { offset: before?.size ?? 0 };
  return async (result) => {
    if (result.stopReason !== "end_turn") return undefined;
    // Kimi sometimes flushes the outcome just after answering the prompt.
    let wire = before;
    for (let attempt = 0; attempt <= 40 && !context.signal.aborted; attempt += 1) {
      if (attempt) await delay(50, undefined, { signal: context.signal }).catch(() => undefined);
      if (context.signal.aborted) return undefined;
      wire ??= await findWire(sessionsRoot, id).catch(() => undefined);
      if (!wire) continue;
      const event = await readNewEndedEvent(wire.file, cursor).catch(() => undefined);
      if (!event) continue;
      if (event.reason !== "failed") return undefined;
      const error = isRecord(event.error) ? event.error : {};
      return { error: classifyKimiTurnFailure(error) };
    }
    return undefined;
  };
};
