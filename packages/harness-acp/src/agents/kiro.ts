import { acpAcceptsImages } from "../session-capabilities.js";
import { z } from "zod";
import { OpensteerError } from "@opensteer/core";
import {
  Deferred,
  type HarnessDefaultModelAlias,
  type HarnessModelDescriptor,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { normalizeAcpUpdate } from "../adapter.js";
import { sessionOptions } from "../protocol.js";
import type {
  AcpNativeHooks,
  AcpSessionConfigOption,
  AcpNormalizedUpdate,
  AcpToolCall,
} from "../types.js";
import { discoverModels } from "./models.js";
import { cliJson, cliOutput, withAgent } from "./probe.js";

// Kiro's CLI catalog omits effort. These choices match T3 Code's observations
// of Kiro 2.32. Recheck against the selected model's live session before writing.
const levels = ["low", "medium", "high", "xhigh", "max"];
function effortFor(id: string) {
  if (/^claude-(?:opus-4\.6|sonnet-4\.6)$/u.test(id)) return ["low", "medium", "high", "max"];
  if (/^claude-(?:fable-5\.1|opus-(?:5(?:\.5)?|4\.[78])|sonnet-5(?:\.5)?)$/u.test(id))
    return levels;
  if (/^gpt-5\.6-(?:sol|terra|luna)$/u.test(id)) return ["none", ...levels];
  if (id === "kimi-k3") return ["low", "high", "max"];
  return [];
}

const listedModels = z.object({
  default_model: z.string().nullish(),
  models: z.array(z.object({ model_id: z.string(), model_name: z.string().nullish() })),
});

const effortLabels: Readonly<Record<string, string>> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export interface KiroCatalogResult {
  readonly defaultAlias?: HarnessDefaultModelAlias;
  readonly models: readonly HarnessModelDescriptor[];
}

export async function kiroCatalog(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
): Promise<KiroCatalogResult> {
  const status = await cliOutput(launch, ["whoami", "--format", "json"], signal);
  if (/"account"\s*:\s*null/u.test(status.stdout)) return { models: [] };
  // --list-models starts a login if signed out. Never run it on an inconclusive check.
  if (status.code !== 0 || !status.stdout.trim())
    throw new OpensteerError({
      code: "harness_error",
      message: "Could not confirm the Kiro sign-in. Run kiro-cli whoami on the work computer.",
    });
  const templateSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const [list, init] = await Promise.all([
    cliJson(launch, ["chat", "--list-models", "--format", "json"], signal),
    withAgent(launch, templateSignal, 1, async (client, info) => ({
      acceptsImages: acpAcceptsImages(info),
      template: await client
        .requestExtension?.("_kiro/config/template", {}, templateSignal)
        .catch(() => undefined),
    })).catch(() => undefined),
  ]);
  signal.throwIfAborted();
  const parsed = listedModels.safeParse(list);
  if (!parsed.success || !parsed.data.models.length)
    throw new OpensteerError({
      code: "harness_error",
      message:
        "Kiro could not list models. Check kiro-cli chat --list-models --format json on the work computer.",
    });
  const template = init?.template;
  const configOptions =
    isRecord(template) && Array.isArray(template.configOptions)
      ? sessionOptions(
          template.configOptions.flatMap((option) =>
            isRecord(option) && option.id === "mode"
              ? [{ name: "Agent", currentValue: "", ...option }]
              : [],
          ),
        ).filter((o) => (o.options?.length ?? 0) > 1)
      : [];
  const snapshot = {
    configOptions,
    metadata: {},
    sessionId: "",
    legacyModels: {
      currentModelId: parsed.data.default_model?.trim() || "auto",
      availableModels: parsed.data.models.map((m) => ({
        modelId: m.model_id,
        name: m.model_name ?? m.model_id,
      })),
    },
  };
  const models = discoverModels(snapshot, "kiro", [], "kiro").map((entry) => {
    const model = init ? { ...entry, acceptsImages: init.acceptsImages } : entry;
    const efforts = effortFor(model.nativeModelId ?? model.modelId);
    if (!efforts.length) return model;
    return {
      ...model,
      options: [
        ...model.options,
        {
          id: "effort",
          type: "select" as const,
          label: "Reasoning effort",
          values: efforts.map((value) => ({ value, label: effortLabels[value] ?? value })),
        },
      ],
    };
  });
  const defaultModel = models.find((entry) => entry.isDefault);
  const defaultAlias = defaultModel
    ? {
        label: `Default (${defaultModel.displayName})`.slice(0, 160),
        modelId: defaultModel.modelId,
        providerId: defaultModel.providerId,
      }
    : undefined;
  return { ...(defaultAlias ? { defaultAlias } : {}), models };
}

export function kiroTasks(call: AcpToolCall): AcpNormalizedUpdate[] {
  const meta = call.meta?.kiro;
  if (!isRecord(meta) || meta.kind !== "agent-subtask" || typeof meta.agentSubtaskId !== "string")
    return [];
  const input = isRecord(call.rawInput) ? call.rawInput : {};
  return [
    {
      kind: "subagent",
      key: meta.agentSubtaskId,
      originCallId: call.id,
      state:
        call.status === "failed"
          ? "failed"
          : call.status === "cancelled"
            ? "interrupted"
            : call.status === "completed"
              ? "completed"
              : "started",
      prompt: typeof input.prompt === "string" ? input.prompt : (call.title ?? "Kiro sub-agent"),
      ...(typeof input.name === "string" ? { title: input.name } : {}),
      ...(typeof call.rawOutput === "string" ? { result: call.rawOutput } : {}),
    },
  ];
}

export const kiroClientMetadata = {
  kiro: { hooks: { enabled: true, v2: true } },
} as const;

const steeringNotePrefix = "[STEERING steer-";

function steeringNotePrefixLength(text: string): number {
  const maxLen = Math.min(text.length, steeringNotePrefix.length - 1);
  for (let len = maxLen; len > 0; len -= 1) {
    if (steeringNotePrefix.startsWith(text.slice(-len))) return len;
  }
  return 0;
}

type Options = readonly AcpSessionConfigOption[];
/** One observer per connection. The config notification can arrive before
 * the model write resolves or shortly afterward. */
export class KiroSession {
  // The notification can arrive in the same stdout chunk as the queue receipt.
  // Subscribe before sending so receipt order never decides message delivery.
  readonly #receipts = new Set<(sessionId: string, id: string | undefined) => void>();
  readonly #hiddenTools = new Set<string>();
  readonly #steeringNotes = new Map<string, { held: string; inNote: boolean }>();
  #effortTimedOut = false;

  get effortTimedOut(): boolean {
    return this.#effortTimedOut;
  }

  steer: NonNullable<AcpNativeHooks["queueSteer"]> = async (client, sessionId, text, signal) => {
    if (!client.requestExtension)
      throw new OpensteerError({
        code: "conflict",
        message: "This Kiro version does not support steering.",
      });
    signal.throwIfAborted();
    const injected = new Deferred<boolean>();
    const early = new Set<string>();
    let queued: string | undefined;
    const receive = (source: string, id: string | undefined) => {
      if (source !== sessionId) return;
      if (id === undefined) injected.resolve(false);
      else if (!queued) early.add(id);
      else if (id === queued) injected.resolve(true);
    };
    const abort = () => injected.resolve(false);
    this.#receipts.add(receive);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const result = await client.requestExtension(
        "_session/steer",
        { sessionId, message: text },
        signal,
      );
      if (isRecord(result) && result.queued === false)
        throw new OpensteerError({ code: "conflict", message: "Kiro did not queue this message." });
      if (
        !isRecord(result) ||
        result.queued !== true ||
        typeof result.messageId !== "string" ||
        !result.messageId
      )
        throw new Error("Missing Kiro queue receipt");
      queued = result.messageId;
      if (!early.has(queued) && !(await injected.promise))
        throw new Error("Delivery was not confirmed");
    } finally {
      signal.removeEventListener("abort", abort);
      this.#receipts.delete(receive);
    }
  };
  #latest: Options = [];
  #changed = new Deferred<void>();

  #filterSteeringText(scope: string, text: string): string {
    let state = this.#steeringNotes.get(scope);
    if (!state) {
      state = { held: "", inNote: false };
      this.#steeringNotes.set(scope, state);
    }
    let remaining = state.held + text;
    state.held = "";
    let output = "";
    while (remaining.length > 0) {
      if (state.inNote) {
        const end = remaining.indexOf("]");
        if (end < 0) break;
        remaining = remaining.slice(end + 1);
        state.inNote = false;
        continue;
      }
      const start = remaining.indexOf(steeringNotePrefix);
      if (start >= 0) {
        output += remaining.slice(0, start).trimEnd();
        remaining = remaining.slice(start + steeringNotePrefix.length);
        state.inNote = true;
        continue;
      }
      const prefixLen = steeringNotePrefixLength(remaining);
      output += remaining.slice(0, remaining.length - prefixLen);
      state.held = remaining.slice(remaining.length - prefixLen);
      break;
    }
    if (!state.inNote && state.held.length === 0) {
      this.#steeringNotes.delete(scope);
    }
    return output;
  }

  #flushHeldText(scope: string, nodeKey?: string): readonly AcpNormalizedUpdate[] {
    const state = this.#steeringNotes.get(scope);
    if (!state || state.inNote || !state.held) return [];
    const text = state.held;
    state.held = "";
    this.#steeringNotes.delete(scope);
    return [{ kind: "assistant", text, ...(nodeKey ? { nodeKey } : {}) }];
  }

  normalize = (update: unknown, sessionId?: string): readonly AcpNormalizedUpdate[] => {
    if (!isRecord(update)) return [];
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.#latest = sessionOptions(update.configOptions);
      this.#changed.resolve();
      this.#changed = new Deferred<void>();
      return [];
    }
    const meta = isRecord(update._meta) ? update._meta.kiro : undefined;
    const scopeKey = sessionId ?? "default";
    const nodeKey =
      isRecord(meta) && meta.kind !== "agent-subtask" && typeof meta.agentSubtaskId === "string"
        ? meta.agentSubtaskId
        : undefined;
    const textScope = nodeKey ? `${scopeKey}\n${nodeKey}` : scopeKey;

    if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update" ||
      update.sessionUpdate === "tool_call_content_chunk"
    ) {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
      if (toolCallId) {
        const hiddenKey = `${scopeKey}\n${toolCallId}`;
        if (isRecord(meta) && meta.toolId === "fetch_cloud_config") {
          this.#hiddenTools.add(hiddenKey);
          return [];
        }
        if (this.#hiddenTools.has(hiddenKey)) {
          if (
            update.status === "completed" ||
            update.status === "failed" ||
            update.status === "cancelled"
          ) {
            this.#hiddenTools.delete(hiddenKey);
          }
          return [];
        }
      }
    }

    if (update.sessionUpdate === "session_info_update" && isRecord(meta)) {
      if (meta.kind === "steering_injected") {
        this.#steeringNotes.set(textScope, { held: "", inNote: false });
        if (sessionId && typeof meta.messageId === "string") {
          for (const receive of this.#receipts) receive(sessionId, meta.messageId);
        }
      } else if (meta.kind === "steering_cleared") {
        this.#steeringNotes.delete(textScope);
        if (sessionId) {
          for (const receive of this.#receipts) receive(sessionId, undefined);
        }
      }
    }

    if (
      update.sessionUpdate === "agent_message_chunk" &&
      isRecord(update.content) &&
      update.content.type === "text" &&
      typeof update.content.text === "string"
    ) {
      const filtered = this.#filterSteeringText(textScope, update.content.text);
      if (!filtered) return [];
      return [
        {
          kind: "assistant",
          text: filtered,
          ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
          ...(nodeKey ? { nodeKey } : {}),
        },
      ];
    }

    const flushed = this.#flushHeldText(textScope, nodeKey);
    const entries = normalizeAcpUpdate(update).map((entry) =>
      nodeKey ? { ...entry, nodeKey } : entry,
    );
    return flushed.length > 0 ? [...flushed, ...entries] : entries;
  };

  async forModel(
    model: string,
    initial: Options,
    signal: AbortSignal,
    timeoutMs = 2_000,
  ): Promise<Options> {
    this.#effortTimedOut = false;
    const ready = (options: Options) =>
      options.some(
        (o) => (o.id === "model" || o.category === "model") && o.currentValue === model,
      ) && options.some((o) => o.id === "effortLevel");
    if (ready(initial)) return initial;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    while (!deadline.aborted && !ready(this.#latest)) {
      await withTimeout(this.#changed.promise, timeoutMs, {
        signal: deadline,
        timeoutError: () => new Error("Timed out waiting for Kiro options"),
      }).catch(() => undefined);
    }
    signal.throwIfAborted();
    if (ready(this.#latest)) return this.#latest;
    this.#effortTimedOut = true;
    return initial.filter((o) => o.id !== "effortLevel");
  }
}
