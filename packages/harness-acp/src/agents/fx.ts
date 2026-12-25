// fx exposes a read-only catalog per backend via CLI JSON probes.
// Never open an ACP session during discovery: every `fx acp` session is saved
// permanently under `~/.fx` and ACP has no session delete.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  harnessUsageLimitFailureCode,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
} from "@opensteer/core";
import type {
  HarnessCatalogCompleteness,
  HarnessDefaultModelAlias,
  HarnessModelDescriptor,
  HarnessProcessLaunch,
  HarnessSessionContext,
  HarnessSubProvider,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import type { AcpNormalizedUpdate, AcpToolCall } from "../types.js";
import type { CliJsonProbeResult } from "./probe.js";

/** Session `_meta` enabling fx's profile-configured MCP servers. */
export const fxSessionMetadata = { fx: { profileMcpServers: true } } as const;

/**
 * fx ends a turn whose model request was refused like any other, and only says so as the reply's
 * last paragraph: `API request failed · HTTP 402 · insufficient_funds: …`. Taken for an answer, a
 * task that never reached a model was reported to whoever waited for it as completed.
 */
export function fxReplyFailure(reply: string): OpensteerError | undefined {
  const paragraph =
    reply
      .trim()
      .split(/\n\s*\n/u)
      .at(-1) ?? "";
  const failure = /(?:^|\n)(API request failed · HTTP (\d{3})\b[^]*)$/u.exec(paragraph);
  if (!failure) return undefined;
  const message = failure[1]!.slice(0, 2_000);
  const status = Number(failure[2]);
  if (status === 401 || status === 403)
    return new OpensteerError({
      code: "unauthorized",
      message: "Sign in to this agent in AI settings.",
    });
  if (status === 402 || status === 429)
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      message,
      retryable: status === 429,
    });
  return new OpensteerError({ code: "harness_error", message, retryable: status >= 500 });
}

/**
 * Parses an fx subagent tool result payload (`{"ok":true|false,"result":"..."}`),
 * recovering truncated JSON strings cleanly just like T3 Code's `fxSubagentOutcome`.
 */
export function fxSubagentOutcome(
  text: string,
): { readonly ok: boolean; readonly result: string | null } | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      isRecord(parsed) &&
      typeof parsed.ok === "boolean" &&
      (typeof parsed.result === "string" || parsed.result === null)
    ) {
      return { ok: parsed.ok, result: parsed.result };
    }
  } catch {
    // Fall through to truncated-JSON prefix recovery.
  }
  const match = /^\{"ok":(true|false),"result":"((?:[^"\\]|\\.)*)/u.exec(text);
  if (!match) return undefined;
  const raw = match[2] ?? "";
  let decoded: string | null = null;
  for (const candidate of [`"${raw}"`, `"${raw.replace(/\\u[0-9a-fA-F]{0,3}$/u, "")}"`]) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (typeof value === "string") {
        decoded = value;
        break;
      }
    } catch {
      // Try next truncated-escape candidate.
    }
  }
  const truncated = text[match[0].length] !== '"';
  return {
    ok: match[1] === "true",
    result: decoded !== null ? `${decoded}${truncated ? "…" : ""}` : null,
  };
}

function fxToolContentTexts(call: AcpToolCall): readonly (string | undefined)[] {
  if (!Array.isArray(call.content)) return [];
  return call.content.map((entry) =>
    isRecord(entry) && isRecord(entry.content) && typeof entry.content.text === "string"
      ? entry.content.text
      : undefined,
  );
}

/**
 * Detects fx tool calls whose execution was cancelled (matching T3 Code's
 * `fxToolCallWasCancelled`: `"Cancelled"` text, structured `Cancelled` error
 * JSON, or an indeterminate `command_result` without an error payload).
 */
export function fxToolCallWasCancelled(call: AcpToolCall): boolean {
  const texts = fxToolContentTexts(call);
  const first = texts[0];
  if (first !== undefined) {
    if (/^Cancelled\.?$/u.test(first)) return true;
    try {
      const parsed: unknown = JSON.parse(first);
      if (
        isRecord(parsed) &&
        isRecord(parsed.error) &&
        (parsed.error.code === "Cancelled" ||
          (isRecord(parsed.error.details) && parsed.error.details.error === "Cancelled"))
      ) {
        return true;
      }
    } catch {
      // Ignore non-JSON text.
    }
  }
  const cmd = isRecord(call.meta?.command_result)
    ? call.meta.command_result
    : isRecord(call.rawOutput) && isRecord(call.rawOutput.command_result)
      ? call.rawOutput.command_result
      : undefined;
  if (
    cmd &&
    cmd.exit_code == null &&
    cmd.signal == null &&
    cmd.timed_out === false &&
    cmd.termination_indeterminate === true &&
    texts.every((text) => text === undefined || !/^\s*\{\s*"error"\s*:/u.test(text))
  ) {
    return true;
  }
  return false;
}

function parseFxErrorText(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
    const err = parsed.error;
    if (isRecord(err.details) && typeof err.details.error === "string") return err.details.error;
    if (typeof err.message === "string") return err.message;
    if (typeof err.code === "string") return err.code;
  } catch {
    // Non-JSON payload.
  }
  return undefined;
}

/**
 * Projects fx subagent tool calls (`action: "run"` and `action: "message"`),
 * detecting `{ ok: false }` outcomes and error envelopes even when fx reports
 * tool `status: "completed"`.
 */
export function extractFxSubagentUpdate(call: AcpToolCall): AcpNormalizedUpdate[] {
  const raw = call.rawInput;
  if (!isRecord(raw)) return [];
  const input = isRecord(raw.request) ? raw.request : raw;
  let prompt: string | undefined;
  let title: string | undefined;
  if (input.action === "run" && typeof input.task === "string") {
    prompt = input.task;
    if (typeof input.description === "string") title = input.description;
  } else if (
    input.action === "message" &&
    typeof input.agent === "string" &&
    typeof input.message === "string"
  ) {
    prompt = input.message;
    title = input.agent;
  } else {
    return [];
  }

  const contentText = fxToolContentTexts(call)[0];
  const rawOutputText =
    typeof call.rawOutput === "string"
      ? call.rawOutput
      : isRecord(call.rawOutput) && typeof call.rawOutput.content === "string"
        ? call.rawOutput.content
        : undefined;
  const outputText = contentText ?? rawOutputText;
  const outcome = outputText !== undefined ? fxSubagentOutcome(outputText) : undefined;
  const parsedError = outputText !== undefined ? parseFxErrorText(outputText) : undefined;
  const state =
    call.status === "cancelled" || fxToolCallWasCancelled(call)
      ? ("interrupted" as const)
      : call.status === "failed"
        ? ("failed" as const)
        : call.status === "completed" && input.mode !== "background"
          ? outcome?.ok === false
            ? ("failed" as const)
            : ("completed" as const)
          : ("started" as const);
  const result = state === "started" ? undefined : (outcome?.result ?? parsedError ?? outputText);
  return [
    {
      key: call.id,
      kind: "subagent",
      originCallId: call.id,
      prompt,
      state,
      ...(title ? { title } : {}),
      ...(typeof input.model === "string" ? { model: input.model } : {}),
      ...(result !== undefined && result !== null ? { result } : {}),
    },
  ];
}

interface BuiltInFxBackend {
  readonly id: string;
  readonly label: string;
  readonly loginCommand: string;
}

const builtInBackends: readonly BuiltInFxBackend[] = [
  { id: "gateway", label: "Vercel AI Gateway", loginCommand: "fx login" },
  { id: "google", label: "Google", loginCommand: "fx login google" },
  { id: "codex", label: "Codex subscription", loginCommand: "fx login codex" },
  { id: "grok", label: "Grok subscription", loginCommand: "fx login grok" },
];

const builtInByLabel = new Map(builtInBackends.map((entry) => [entry.label, entry]));
const builtInById = new Map(builtInBackends.map((entry) => [entry.id, entry]));

const effortLabels: Readonly<Record<string, string>> = {
  auto: "Auto",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

function formatEffortLabel(value: string): string {
  const known = effortLabels[value.toLowerCase()];
  if (known) return known;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const catalogResponseSchema = z.object({
  ids: z.array(z.string()),
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().nullish(),
        efforts: z.array(z.string()).nullish(),
        fast: z.boolean().nullish(),
        ultrafast: z.boolean().nullish(),
      }),
    )
    .nullish(),
});

const validBackend = /^[a-zA-Z][\w-]{0,99}$/u;

function formatBackendLabel(id: string): string {
  const builtIn = builtInById.get(id);
  if (builtIn) return builtIn.label;
  return id
    .split(/[-_]+/u)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

function backendLoginHint(id: string, authHelp?: string): string {
  const builtIn = builtInById.get(id);
  if (builtIn) {
    return `Run ${builtIn.loginCommand} on the computer running the task to use ${builtIn.label}.`;
  }
  if (authHelp?.trim()) return authHelp.trim().slice(0, 500);
  return `Configure credentials for ${formatBackendLabel(id)} in fx settings on the computer running the task.`;
}

async function configuredBackends(env: HarnessProcessLaunch["environment"]): Promise<string[]> {
  const home = env.FX_HOME || (env.HOME && join(env.HOME, ".fx"));
  if (!home) return [];
  try {
    const settings: unknown = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    if (isRecord(settings) && isRecord(settings.providers)) {
      return Object.keys(settings.providers)
        .filter((id) => validBackend.test(id))
        .slice(0, 16);
    }
  } catch {
    // fx may have no profile settings yet.
  }
  return [];
}

export function fxLaunch(
  launch: HarnessProcessLaunch,
  selection: HarnessSessionContext["modelSelection"],
): HarnessProcessLaunch {
  const model = selection.nativeModelId;
  if (!model || !selection.modelId.endsWith("/" + model)) return launch;
  const provider = selection.modelId.slice(0, -model.length - 1);
  if (!validBackend.test(provider)) return launch;
  return {
    ...launch,
    environment: { ...launch.environment, FX_PROVIDER: provider, FX_MODEL: model },
  };
}

export interface FxCatalogResult {
  readonly authenticated: boolean;
  readonly completeness: HarnessCatalogCompleteness;
  readonly defaultAlias?: HarnessDefaultModelAlias;
  readonly detail?: string;
  readonly models: readonly HarnessModelDescriptor[];
  /** Present when the CLI probe itself failed (crash/timeout/invalid JSON) rather than confirmed sign-out. */
  readonly probeError?: string;
  readonly subProviders: readonly HarnessSubProvider[];
}

type Query = (
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
) => Promise<CliJsonProbeResult | unknown>;

function isStructuredProbeResult(value: unknown): value is CliJsonProbeResult {
  return isRecord(value) && typeof value.ok === "boolean";
}

async function runProbeQuery(
  query: Query,
  launch: HarnessProcessLaunch,
  args: string[],
  signal: AbortSignal,
): Promise<CliJsonProbeResult> {
  try {
    const raw = await query(launch, args, signal);
    if (isStructuredProbeResult(raw)) return raw;
    if (raw === undefined) {
      return {
        ok: false,
        kind: "command-failed",
        code: null,
        detail: `No output from ${args.join(" ")}`,
      };
    }
    return { ok: true, value: raw };
  } catch (error) {
    if (signal.aborted) throw error;
    return {
      ok: false,
      kind: "command-failed",
      code: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function isUnknownProviderDetail(detail: string): boolean {
  return /unknown (?:configured )?provider/iu.test(detail);
}

function normalizeFxDisplayName(
  rawName: string,
  providerLabel: string,
  providerId: string,
): string {
  let cleaned = rawName.trim();
  for (const prefix of [providerLabel, providerId, "gateway"]) {
    const pattern = new RegExp(
      `^${prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*[·:]\\s*`,
      "iu",
    );
    if (pattern.test(cleaned)) {
      cleaned = cleaned.replace(pattern, "").trim();
      break;
    }
  }
  return cleaned;
}

export async function fxCatalog(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
  query: Query,
): Promise<FxCatalogResult> {
  const initialProbe = await runProbeQuery(query, launch, ["status", "--json"], signal);
  if (!initialProbe.ok || !isRecord(initialProbe.value)) {
    const detail = !initialProbe.ok
      ? `Could not read fx status (${initialProbe.detail}). Check fx status --json on the computer running the task.`
      : "Could not read fx status. Check fx status --json on the computer running the task.";
    return {
      authenticated: false,
      completeness: "complete",
      detail,
      models: [],
      probeError: detail,
      subProviders: [],
    };
  }
  const initial = initialProbe.value;

  const rawSource =
    typeof initial.model_source === "string" ? initial.model_source.trim() : "Vercel AI Gateway";
  const activeBackend =
    builtInByLabel.get(rawSource)?.id ?? (validBackend.test(rawSource) ? rawSource : "gateway");
  const configured = await configuredBackends(launch.environment);
  const providers = [
    ...new Set([activeBackend, ...builtInBackends.map((entry) => entry.id), ...configured]),
  ].filter((id) => validBackend.test(id));

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const fxProviderId = ModelProviderIdSchema.parse("fx");

  interface BackendOutcome {
    readonly authenticated: boolean;
    readonly failedListing: boolean;
    readonly models: readonly HarnessModelDescriptor[];
    readonly subProvider?: HarnessSubProvider;
    readonly unknown: boolean;
  }

  async function probeBackend(provider: string): Promise<BackendOutcome> {
    const isActive = provider === activeBackend;
    const label = formatBackendLabel(provider);
    const backendLaunch = isActive
      ? launch
      : {
          ...launch,
          environment: { ...launch.environment, FX_PROVIDER: provider, FX_MODEL: "default" },
        };

    let status: unknown;
    if (isActive) {
      status = initial;
    } else {
      const statusProbe = await runProbeQuery(query, backendLaunch, ["status", "--json"], deadline);
      if (!statusProbe.ok) {
        if (statusProbe.kind === "command-failed" && isUnknownProviderDetail(statusProbe.detail)) {
          return { authenticated: false, failedListing: false, models: [], unknown: true };
        }
        return {
          authenticated: false,
          failedListing: true,
          models: [],
          subProvider: {
            id: provider,
            label,
            unavailableReason: `Could not check ${label} status in fx.`,
          },
          unknown: false,
        };
      }
      status = statusProbe.value;
    }

    if (!isRecord(status)) {
      return {
        authenticated: false,
        failedListing: true,
        models: [],
        subProvider: {
          id: provider,
          label,
          unavailableReason: `Could not check ${label} status in fx.`,
        },
        unknown: false,
      };
    }

    const auth = typeof status.auth === "string" ? status.auth.trim() : "";
    const authHelp = typeof status.auth_help === "string" ? status.auth_help : undefined;
    if (!auth || auth === "missing") {
      return {
        authenticated: false,
        failedListing: false,
        models: [],
        subProvider: {
          id: provider,
          label,
          unavailableReason: backendLoginHint(provider, authHelp),
        },
        unknown: false,
      };
    }

    const modelsProbe = await runProbeQuery(query, backendLaunch, ["models", "--json"], deadline);
    if (!modelsProbe.ok) {
      return {
        authenticated: true,
        failedListing: true,
        models: [],
        subProvider: {
          id: provider,
          label,
          unavailableReason: `Could not load models from ${label}. Refresh to try again.`,
        },
        unknown: false,
      };
    }

    const parsed = catalogResponseSchema.safeParse(modelsProbe.value);
    if (!parsed.success) {
      return {
        authenticated: true,
        failedListing: true,
        models: [],
        subProvider: {
          id: provider,
          label,
          unavailableReason: `Could not read the model list from ${label}.`,
        },
        unknown: false,
      };
    }

    const metadataById = new Map(parsed.data.models?.map((entry) => [entry.id, entry]));
    const statusEffort =
      typeof status.effort === "string" && status.effort.trim() ? status.effort.trim() : undefined;
    const activeDefaultNativeId =
      isActive && typeof status.model === "string" && status.model.trim()
        ? status.model.trim()
        : undefined;

    const models: HarnessModelDescriptor[] = [];
    for (const nativeId of new Set(parsed.data.ids.map((id) => id.trim()).filter(Boolean))) {
      const modelId = ModelIdSchema.safeParse(`${provider}/${nativeId}`);
      if (!modelId.success) continue;
      const info = metadataById.get(nativeId);
      const rawEfforts = [
        ...new Set(
          info?.efforts?.map((item) => item.trim()).filter((item) => item && item.length <= 120),
        ),
      ].slice(0, 30);

      const options: HarnessModelDescriptor["options"][number][] = [];
      // Only expose effort levels when the backend reports supported efforts,
      // always including "auto" so fx's default maps to a valid option value.
      if (rawEfforts.length > 0) {
        const effortValues = rawEfforts.includes("auto") ? rawEfforts : ["auto", ...rawEfforts];
        const defaultEffort =
          statusEffort && effortValues.includes(statusEffort)
            ? statusEffort
            : effortValues.includes("auto")
              ? "auto"
              : effortValues.includes("medium")
                ? "medium"
                : effortValues[0];
        options.push({
          id: "effort",
          type: "select",
          label: "Reasoning effort",
          values: effortValues.map((value) => ({ label: formatEffortLabel(value), value })),
          ...(defaultEffort ? { defaultValue: defaultEffort } : {}),
        });
      }

      if (info?.fast === true || info?.ultrafast === true) {
        const speedValues: { readonly label: string; readonly value: string }[] = [
          { label: "Standard", value: "standard" },
        ];
        if (info.fast === true) speedValues.push({ label: "Fast", value: "fast" });
        if (info.ultrafast === true) speedValues.push({ label: "Ultra Fast", value: "ultrafast" });
        options.push({
          id: "speed",
          type: "select",
          label: "Speed",
          defaultValue: "standard",
          values: speedValues,
        });
      }

      const rawDisplayName = info?.name?.trim() || nativeId;
      const displayName = (
        normalizeFxDisplayName(rawDisplayName, label, provider) || nativeId
      ).slice(0, 120);
      const isDefault = activeDefaultNativeId !== undefined && activeDefaultNativeId === nativeId;
      models.push({
        ...(nativeId.length <= 120 ? { aliases: [nativeId] } : {}),
        displayName,
        isDefault,
        modelId: modelId.data,
        nativeModelId: nativeId,
        options,
        providerId: fxProviderId,
        subProviderId: provider,
      });
      if (models.length >= 8192) break;
    }

    // Put the active backend's configured default model at the top so it is
    // immediately visible instead of buried deep in a 200+ model gateway list.
    const defaultIndex = models.findIndex((entry) => entry.isDefault);
    if (defaultIndex > 0) {
      const [defaultEntry] = models.splice(defaultIndex, 1);
      models.unshift(defaultEntry!);
    }

    return {
      authenticated: true,
      failedListing: false,
      models,
      subProvider: { id: provider, label },
      unknown: false,
    };
  }

  const outcomes: BackendOutcome[] = [];
  for (let index = 0; index < providers.length && !deadline.aborted; index += 4) {
    const batch = await Promise.all(providers.slice(index, index + 4).map(probeBackend));
    outcomes.push(...batch);
  }
  signal.throwIfAborted();

  let authenticated = false;
  let partial = false;
  const subProviders: HarnessSubProvider[] = [];
  const models: HarnessModelDescriptor[] = [];

  for (const outcome of outcomes) {
    if (outcome.unknown) continue;
    if (outcome.authenticated) authenticated = true;
    if (outcome.failedListing) partial = true;
    if (outcome.subProvider) subProviders.push(outcome.subProvider);
    if (models.length < 8192 && outcome.models.length > 0) {
      models.push(...outcome.models.slice(0, 8192 - models.length));
    }
  }

  if (models.length > 0 && !models.some((entry) => entry.isDefault)) {
    models[0] = { ...models[0]!, isDefault: true };
  }

  const defaultModel = models.find((entry) => entry.isDefault);
  const defaultAlias: HarnessDefaultModelAlias | undefined = defaultModel
    ? {
        label: `Default (${defaultModel.displayName})`.slice(0, 160),
        modelId: defaultModel.modelId,
        providerId: defaultModel.providerId,
      }
    : undefined;

  return {
    authenticated,
    completeness: partial ? "partial" : "complete",
    ...(defaultAlias ? { defaultAlias } : {}),
    ...(partial
      ? { detail: "Some fx backends could not be refreshed. Refresh to try again." }
      : {}),
    models,
    subProviders,
  };
}
