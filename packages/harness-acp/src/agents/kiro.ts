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

type Options = readonly AcpSessionConfigOption[];
/** One observer per connection. The config notification can arrive before
 * the model write resolves or shortly afterward. */
export class KiroSession {
  // The notification can arrive in the same stdout chunk as the queue receipt.
  // Subscribe before sending so receipt order never decides message delivery.
  readonly #receipts = new Set<(sessionId: string, id: string | undefined) => void>();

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

  normalize = (update: unknown, sessionId?: string): readonly AcpNormalizedUpdate[] => {
    if (!isRecord(update)) return [];
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.#latest = sessionOptions(update.configOptions);
      this.#changed.resolve();
      this.#changed = new Deferred<void>();
      return [];
    }
    const meta = isRecord(update._meta) ? update._meta.kiro : undefined;
    if (sessionId && update.sessionUpdate === "session_info_update" && isRecord(meta)) {
      if (meta.kind === "steering_injected" && typeof meta.messageId === "string") {
        for (const receive of this.#receipts) receive(sessionId, meta.messageId);
      } else if (meta.kind === "steering_cleared") {
        for (const receive of this.#receipts) receive(sessionId, undefined);
      }
    }
    const entries = normalizeAcpUpdate(update);
    if (!isRecord(meta) || meta.kind === "agent-subtask" || typeof meta.agentSubtaskId !== "string")
      return entries;
    const nodeKey = meta.agentSubtaskId;
    return entries.map((entry) => ({ ...entry, nodeKey }));
  };

  async forModel(model: string, initial: Options, signal: AbortSignal): Promise<Options> {
    const ready = (options: Options) =>
      options.some(
        (o) => (o.id === "model" || o.category === "model") && o.currentValue === model,
      ) && options.some((o) => o.id === "effortLevel");
    if (ready(initial)) return initial;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    while (!deadline.aborted && !ready(this.#latest)) {
      await withTimeout(this.#changed.promise, 2000, {
        signal: deadline,
        timeoutError: () => new Error("Timed out waiting for Kiro options"),
      }).catch(() => undefined);
    }
    signal.throwIfAborted();
    return ready(this.#latest) ? this.#latest : initial.filter((o) => o.id !== "effortLevel");
  }
}
