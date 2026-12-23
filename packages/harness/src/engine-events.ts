import { randomUUID } from "node:crypto";
import { normalizeToolOutput } from "@opensteer/core";
import { HarnessCommandSchema, maxHarnessCommands, type HarnessCommand } from "@opensteer/protocol";
import type { HarnessEvent } from "./types.js";

export function contextMeasurement(usedTokens: number, windowTokens?: number): HarnessEvent {
  return {
    type: "run.context-measured",
    data: {
      usedTokens,
      ...(windowTokens && Number.isSafeInteger(windowTokens) ? { windowTokens } : {}),
      measuredAt: Date.now(),
      requestStartedAt: null,
      promptCacheTtlMs: null,
    },
  };
}

export function planEvents(
  namespace: string,
  plan: readonly { step: string; status: string }[],
): HarnessEvent[] {
  const callId = randomUUID();
  return [
    {
      type: "tool.started",
      data: { callId, tool: { name: "update_plan", namespace }, arguments: { plan } },
    },
    {
      type: "tool.completed",
      data: {
        callId,
        isError: false,
        output: normalizeToolOutput(
          plan.map(({ status, step }) => status + " — " + step).join("\n"),
        ),
      },
    },
  ];
}

/** A list shows one line of each; skill descriptions are written for models and run long. */
const commandDescriptionMax = 240;
const commandArgumentHintMax = 120;

/** An engine's commands and skills as its catalog lists them, the first of a name kept. */
export function engineCommands(
  entries: readonly {
    name: unknown;
    description?: unknown;
    kind?: string;
    argumentHint?: unknown;
  }[],
): HarnessCommand[] {
  const commands = new Map<string, HarnessCommand>();
  for (const entry of entries) {
    if (typeof entry.name !== "string") continue;
    const name = entry.name.trim().replace(/^\/+/u, "").trim();
    if (commands.has(name) || !HarnessCommandSchema.shape.name.safeParse(name).success) continue;
    const description = oneLine(entry.description, commandDescriptionMax);
    const argumentHint = oneLine(entry.argumentHint, commandArgumentHintMax);
    commands.set(name, {
      name,
      kind: entry.kind === "skill" ? "skill" : "command",
      ...(description ? { description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
    });
    if (commands.size === maxHarnessCommands) break;
  }
  return [...commands.values()];
}

function oneLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
