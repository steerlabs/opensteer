import { z } from "zod";
import { OpensteerError } from "@opensteer/core";
import { Deferred, type HarnessProcessLaunch } from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { normalizeAcpUpdate } from "../adapter.js";
import { sessionOptions } from "../protocol.js";
import type { AcpSessionConfigOption, AcpNormalizedUpdate, AcpToolCall } from "../types.js";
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

export async function kiroCatalog(launch: HarnessProcessLaunch, signal: AbortSignal) {
  const status = await cliOutput(launch, ["whoami", "--format", "json"], signal);
  if (/"account"\s*:\s*null/u.test(status.stdout)) return [];
  // --list-models starts a login if signed out. Never run it on an inconclusive check.
  if (status.code !== 0 || !status.stdout.trim())
    throw new OpensteerError({
      code: "harness_error",
      message: "Could not confirm the Kiro sign-in. Run kiro-cli whoami on the work computer.",
    });
  const templateSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const [list, template] = await Promise.all([
    cliJson(launch, ["chat", "--list-models", "--format", "json"], signal),
    withAgent(launch, templateSignal, 1, async (client) =>
      client.requestExtension?.("_kiro/config/template", {}, templateSignal),
    ).catch(() => undefined),
  ]);
  signal.throwIfAborted();
  const parsed = listedModels.safeParse(list);
  if (!parsed.success || !parsed.data.models.length)
    throw new OpensteerError({
      code: "harness_error",
      message:
        "Kiro could not list models. Check kiro-cli chat --list-models --format json on the work computer.",
    });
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
  return discoverModels(snapshot, "kiro", [], "kiro").map((model) => {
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
          values: efforts.map((value) => ({ value, label: value })),
        },
      ],
    };
  });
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
  #latest: Options = [];
  #changed = new Deferred<void>();

  normalize = (update: unknown): readonly AcpNormalizedUpdate[] => {
    if (!isRecord(update)) return [];
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.#latest = sessionOptions(update.configOptions);
      this.#changed.resolve();
      this.#changed = new Deferred<void>();
      return [];
    }
    const meta = isRecord(update._meta) ? update._meta.kiro : undefined;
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
