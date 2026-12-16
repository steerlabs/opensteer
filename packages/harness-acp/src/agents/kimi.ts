// Adapted from T3 Code's kimiAcp. Kimi can return ACP end_turn even when the
// main agent failed. Only a new turn.ended record for this session overrides it.
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { harnessUsageLimitFailureCode, OpensteerError } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import type { AcpNativeHooks } from "../types.js";

async function findWire(home: string, id: string) {
  const sessions = join(await realpath(home), ".kimi-code", "sessions");
  if ((await realpath(sessions)) !== sessions) return;
  for (const workspace of await readdir(sessions, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const file = join(sessions, workspace.name, id, "agents", "main", "wire.jsonl");
    const stat = await lstat(file).catch(() => undefined);
    if (stat?.isFile() && (await realpath(file)) === file) return { file, size: stat.size };
  }
  return undefined;
}

async function ended(file: string, start: number) {
  if ((await realpath(file)) !== file) return;
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= start) return;
    // Read the tail, not the agent's transcript. Ignore incomplete lines.
    const offset = Math.max(start, info.size - 64 * 1024);
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(info.size - offset),
      0,
      info.size - offset,
      offset,
    );
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    lines.pop();
    if (offset !== start) lines.shift();
    for (const line of lines.reverse()) {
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
      )
        return event;
    }
    return undefined;
  } finally {
    await handle.close();
  }
}

export const kimiOutcome: NonNullable<AcpNativeHooks["watchPromptOutcome"]> = async ({
  context,
  providerSessionReference: id,
}) => {
  const home = context.providerState.providerHomeDirectory;
  if (!home || context.providerState.kind !== "isolated" || !/^[-\w]+$/u.test(id)) return;
  const before = await findWire(home, id).catch(() => undefined);
  return async (result) => {
    if (result.stopReason !== "end_turn") return;
    // Kimi sometimes flushes the outcome just after answering the prompt.
    let wire = before;
    for (let attempt = 0; attempt <= 40 && !context.signal.aborted; attempt++) {
      if (attempt) await delay(50, undefined, { signal: context.signal }).catch(() => undefined);
      if (context.signal.aborted) return;
      wire ??= await findWire(home, id).catch(() => undefined);
      if (!wire) continue;
      const event = await ended(wire.file, before?.size ?? 0).catch(() => undefined);
      if (!event) continue;
      if (event.reason !== "failed") return;
      const error = isRecord(event.error) ? event.error : {};
      return {
        error: new OpensteerError({
          code:
            error.code === "provider.rate_limit" ? harnessUsageLimitFailureCode : "harness_error",
          message:
            typeof error.message === "string" && error.message.trim()
              ? error.message.slice(0, 2000)
              : "Kimi stopped this turn because of an error.",
          retryable: error.retryable === true,
        }),
      };
    }
    return undefined;
  };
};
