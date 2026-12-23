import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import type {
  McpServerConfig,
  ModelListItem,
  ModelParameterValue,
  ModelSelection as CursorSdkModelSelection,
} from "@cursor/sdk";
import {
  ModelIdSchema,
  ModelProviderIdSchema,
  canonicalModelReference,
  type ModelSelection,
} from "@opensteer/core";
import {
  attachLabSubProviders,
  reasoningEffortLabel,
  type HarnessModelDescriptor,
  type HarnessObservedUsage,
  type HarnessObservedUsageWindow,
  type HarnessSubProvider,
} from "@opensteer/harness";
import { z } from "zod";

export const defaultCursorBackendUrl = "https://api.cursor.com";
export const defaultCursorApiEndpoint = "https://api2.cursor.sh";
const catalogRequestTimeoutMs = 15_000;
const usageRequestTimeoutMs = 10_000;

const CursorSdkUserSchema = z.object({
  apiKeyName: z.string().optional(),
  createdAt: z.string().optional(),
  userEmail: z.string().optional(),
  userFirstName: z.string().optional(),
  userId: z.number().optional(),
  userLastName: z.string().optional(),
});

const CursorSdkModelParamValueSchema = z.object({
  id: z.string(),
  value: z.string(),
});

const CursorSdkModelParameterSchema = z.object({
  displayName: z.string().optional(),
  id: z.string(),
  values: z.array(
    z.object({
      displayName: z.string().optional(),
      value: z.string(),
    }),
  ),
});

const CursorSdkModelVariantSchema = z.object({
  description: z.string().optional(),
  displayName: z.string(),
  isDefault: z.boolean().optional(),
  isMaxMode: z.boolean().optional(),
  params: z.array(CursorSdkModelParamValueSchema),
});

export const CursorSdkModelItemSchema = z.object({
  aliases: z.array(z.string()).optional(),
  description: z.string().optional(),
  displayName: z.string(),
  id: z.string(),
  parameters: z.array(CursorSdkModelParameterSchema).optional(),
  variants: z.array(CursorSdkModelVariantSchema).optional(),
});

const CursorSdkModelsResponseSchema = z.object({
  items: z.array(CursorSdkModelItemSchema),
});

const CursorApiErrorBodySchema = z.object({
  code: z.string().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
  message: z.string().optional(),
});

export type CursorSdkUserInfo = z.infer<typeof CursorSdkUserSchema>;

export interface CursorSdkCatalogSnapshot {
  readonly models: readonly ModelListItem[];
  readonly user?: CursorSdkUserInfo;
}

export class CursorSdkCatalogError extends Error {
  readonly authenticationFailure: boolean;
  readonly code?: string;
  readonly status?: number;

  constructor(options: {
    readonly authenticationFailure: boolean;
    readonly cause?: unknown;
    readonly code?: string;
    readonly message?: string;
    readonly status?: number;
  }) {
    super(
      options.message ??
        (options.authenticationFailure
          ? "Cursor SDK authentication failed."
          : "Cursor SDK catalog request failed."),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "CursorSdkCatalogError";
    this.authenticationFailure = options.authenticationFailure;
    if (options.code !== undefined) this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
  }

  get planRequired(): boolean {
    return this.code === "plan_required";
  }

  get accountBlocked(): boolean {
    return this.status === 403 && !this.planRequired;
  }
}

export interface CursorSdkCatalogClient {
  readCatalog(options: {
    readonly apiKey: string;
    readonly backendUrl?: string;
    readonly signal: AbortSignal;
  }): Promise<CursorSdkCatalogSnapshot>;
  readUsageLimits?(options: {
    readonly apiEndpoint?: string;
    readonly apiKey: string;
    readonly signal: AbortSignal;
  }): Promise<HarnessObservedUsage | undefined>;
}

const cursorOptionIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const maxCursorOptions = 16;
const maxCursorOptionValues = 32;

/**
 * Maps a Cursor SDK parameter id to an Opensteer protocol option id.
 * Valid lowercase ids (`context`, `fast`, `effort`, `reasoning`,
 * `reasoning_effort`, `thinking`, ...) are kept verbatim; any non-conforming
 * future id (e.g. camelCase) is normalized to lowercase kebab-case.
 */
export function cursorSdkProviderOptionId(sdkParamId: string): string | undefined {
  const trimmed = sdkParamId.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 100 && cursorOptionIdPattern.test(trimmed)) return trimmed;
  const normalized = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/[._-]{2,}/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 100)
    .replace(/[._-]+$/gu, "");
  return normalized.length > 0 && cursorOptionIdPattern.test(normalized) ? normalized : undefined;
}

export function cursorSdkParameterId(
  optionId: string,
  sdkModel?: Pick<ModelListItem, "parameters">,
): string {
  const native = sdkModel?.parameters?.find(
    (parameter) => cursorSdkProviderOptionId(parameter.id) === optionId,
  );
  return native ? native.id.trim() : optionId;
}

function cursorSdkParameterPriority(sdkParamId: string): number {
  switch (sdkParamId) {
    case "effort":
    case "reasoning":
    case "reasoning_effort":
      return 0;
    case "context":
      return 1;
    case "fast":
      return 2;
    case "thinking":
      return 3;
    default:
      return 4;
  }
}

const cursorLegacyModelIds: Readonly<Record<string, string>> = {
  "claude-4-sonnet": "claude-sonnet-4",
  "claude-4.5-opus": "claude-opus-4-5",
  "claude-4.5-sonnet": "claude-sonnet-4-5",
  "claude-4.6-opus": "claude-opus-4-6",
  "claude-4.6-sonnet": "claude-sonnet-4-6",
};

export function canonicalCursorModelId(id: string): string {
  return cursorLegacyModelIds[id] ?? id;
}

const cursorVisionFamilies: ReadonlyMap<string, RegExp> = new Map([
  ["anthropic", /^claude-/u],
  ["google", /^gemini-/u],
  ["openai", /^gpt-(?:4o|4\.1|5|6)(?!.*[.-]spark(?:$|[.-]))(?:$|[.-])/u],
  ["xai", /^grok-4(?:$|[.-])/u],
]);

function cursorModelReadsImages(providerId: string, modelId: string): boolean {
  return cursorVisionFamilies.get(providerId)?.test(modelId) ?? false;
}

function toTitleCaseWords(value: string): string {
  return value
    .split(/[\s_-]+/gu)
    .filter((word) => word.length > 0)
    .map((word) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1).toLowerCase()}`)
    .join(" ");
}

function defaultSdkParameterValue(model: ModelListItem, paramId: string): string | undefined {
  return model.variants
    ?.find((variant) => variant.isDefault)
    ?.params.find((param) => param.id === paramId)?.value;
}

function parseContextTokens(raw: unknown): number | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  const match = /^(\d+)([km])$/iu.exec(text);
  if (!match?.[1] || !match[2]) return undefined;
  const tokens = Number(match[1]) * (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

function cursorOptionsFromSdkModel(model: ModelListItem): HarnessModelDescriptor["options"] {
  const seen = new Set<string>();
  const options: HarnessModelDescriptor["options"][number][] = [];
  const sortedParams = (model.parameters ?? [])
    .map((parameter, index) => ({ index, parameter }))
    .sort(
      (left, right) =>
        cursorSdkParameterPriority(left.parameter.id) -
          cursorSdkParameterPriority(right.parameter.id) || left.index - right.index,
    );
  for (const { parameter } of sortedParams) {
    if (options.length >= maxCursorOptions) break;
    const rawId = parameter.id.trim();
    const optionId = cursorSdkProviderOptionId(rawId);
    if (!rawId || !optionId || seen.has(optionId)) continue;
    seen.add(optionId);
    const values = parameter.values
      .flatMap((entry) => {
        const value = entry.value.trim();
        if (!value || value.length > 255) return [];
        const rawLabel =
          entry.displayName?.trim() ||
          (rawId === "effort" || rawId === "reasoning" || rawId === "reasoning_effort"
            ? reasoningEffortLabel(value)
            : value);
        const label = rawLabel.slice(0, 120);
        if (!label) return [];
        return [{ label, value }];
      })
      .slice(0, maxCursorOptionValues);
    if (values.length === 0) continue;
    const label = (parameter.displayName?.trim() || toTitleCaseWords(optionId)).slice(0, 120);
    const defaultValue = defaultSdkParameterValue(model, rawId);
    const lowered = new Set(values.map((entry) => entry.value.toLowerCase()));
    if (values.length === 2 && lowered.has("true") && lowered.has("false")) {
      options.push({
        // Keep Fast mode off unless explicitly selected, matching T3 Code's default policy.
        defaultValue: optionId === "fast" ? false : defaultValue === "true",
        id: optionId,
        label,
        type: "toggle",
      });
    } else {
      options.push({
        ...(defaultValue !== undefined && values.some((entry) => entry.value === defaultValue)
          ? { defaultValue }
          : values[0]
            ? { defaultValue: values[0].value }
            : {}),
        id: optionId,
        label,
        type: "select",
        values,
      });
    }
  }
  return options;
}

export function cursorModelDescriptorsFromSdk(
  sdkModels: readonly ModelListItem[],
  sourceId: string,
): {
  readonly models: readonly HarnessModelDescriptor[];
  readonly subProviders: readonly HarnessSubProvider[];
} {
  const seenIds = new Set<string>();
  const descriptors: HarnessModelDescriptor[] = [];
  for (const sdkModel of sdkModels) {
    const id = sdkModel.id.trim();
    const displayName = sdkModel.displayName.trim();
    if (!id || !displayName || seenIds.has(id)) continue;
    seenIds.add(id);
    const canonicalId = canonicalCursorModelId(id);
    const reference = canonicalModelReference(canonicalId, sourceId);
    const modelId = ModelIdSchema.safeParse(reference.modelId);
    const providerId = ModelProviderIdSchema.safeParse(reference.providerId);
    if (!modelId.success || !providerId.success) continue;
    const options = cursorOptionsFromSdkModel(sdkModel);
    const contextOption = options.find((opt) => opt.id === "context");
    const defaultContextTokens =
      contextOption?.type === "select" ? parseContextTokens(contextOption.defaultValue) : undefined;
    const aliases = sdkModel.aliases?.map((alias) => alias.trim()).filter(Boolean) ?? [];
    const isDefault = id === "default" || id === "auto" || aliases.includes("default");
    descriptors.push({
      ...(cursorModelReadsImages(providerId.data, modelId.data) ? { acceptsImages: true } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(defaultContextTokens === undefined ? {} : { contextWindow: defaultContextTokens }),
      ...(sdkModel.description?.trim() ? { description: sdkModel.description.trim() } : {}),
      displayName,
      isDefault,
      modelId: modelId.data,
      nativeModelId: id,
      options,
      providerId: providerId.data,
    });
  }
  let assignedDefault = false;
  const singleDefault = descriptors.map((descriptor) => {
    if (!descriptor.isDefault) return descriptor;
    if (assignedDefault) return { ...descriptor, isDefault: false };
    assignedDefault = true;
    return descriptor;
  });
  const normalized = assignedDefault
    ? singleDefault
    : singleDefault.map((descriptor, index) => ({ ...descriptor, isDefault: index === 0 }));
  return attachLabSubProviders(normalized);
}

function cursorSdkMaxMode(
  sdkModel: ModelListItem | undefined,
  params: readonly ModelParameterValue[],
): boolean {
  const variants = sdkModel?.variants ?? [];
  if (variants.length === 0) return false;
  if (params.length === 0) {
    const emptyVariants = variants.filter((variant) => variant.params.length === 0);
    return emptyVariants.length > 0 && emptyVariants.every((variant) => variant.isMaxMode === true);
  }
  const matchingVariants = variants.filter((variant) =>
    params.every((param) =>
      variant.params.some(
        (candidate) =>
          candidate.id.trim() === param.id.trim() && candidate.value.trim() === param.value.trim(),
      ),
    ),
  );
  return (
    matchingVariants.length > 0 && matchingVariants.every((variant) => variant.isMaxMode === true)
  );
}

/**
 * Translates an Opensteer `ModelSelection` to `@cursor/sdk`'s `ModelSelection`
 * (`{ id, params?, maxMode? }`), matching T3 Code's `cursorSdkModelSelection`.
 */
export function cursorSdkModelSelection(
  selection: Pick<ModelSelection, "modelId" | "nativeModelId" | "options">,
  descriptors: readonly HarnessModelDescriptor[] = [],
  sdkModels: readonly ModelListItem[] = [],
): CursorSdkModelSelection {
  const requestedId = selection.nativeModelId ?? selection.modelId;
  const descriptor = descriptors.find(
    (item) => item.nativeModelId === requestedId || item.modelId === selection.modelId,
  );
  const explicitEntries = Object.entries(selection.options).filter(([id, value]) => {
    if (!descriptor) return value !== undefined && value !== null;
    const option = descriptor.options.find((item) => item.id === id);
    return option?.type === "toggle"
      ? typeof value === "boolean"
      : option?.type === "select" && option.values.some((item) => item.value === value);
  });
  const sdkModel = sdkModels.find(
    (item) => item.id === requestedId || item.aliases?.includes(requestedId),
  );
  // Some Cursor plans reject runs that leave a catalog parameter unset; keep Fast off until picked.
  const defaultEntries: Array<[string, string | boolean]> = [];
  for (const opt of descriptor?.options ?? []) {
    if (explicitEntries.some(([id]) => id === opt.id)) continue;
    const value = opt.id === "fast" ? false : opt.defaultValue;
    if (value !== undefined) defaultEntries.push([opt.id, value]);
  }
  const params: ModelParameterValue[] = [...explicitEntries, ...defaultEntries].map(
    ([id, value]) => ({
      id: cursorSdkParameterId(id, sdkModel),
      value: String(value),
    }),
  );
  return {
    id: requestedId === "auto" ? "default" : requestedId,
    ...(params.length === 0 ? {} : { params }),
    ...(cursorSdkMaxMode(sdkModel, params) ? { maxMode: true } : {}),
  };
}

export function cursorContextWindowTokens(
  selection: Pick<ModelSelection, "modelId" | "nativeModelId" | "options">,
  descriptors: readonly HarnessModelDescriptor[],
): number | undefined {
  const explicit = parseContextTokens(selection.options.context);
  if (explicit !== undefined) return explicit;
  const requestedId = selection.nativeModelId ?? selection.modelId;
  const descriptor = descriptors.find(
    (item) => item.nativeModelId === requestedId || item.modelId === selection.modelId,
  );
  return descriptor?.contextWindow;
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal: AbortSignal,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([parentSignal, timeoutSignal]);
  return fetchImpl(url, { ...init, signal });
}

export function createHttpCursorSdkCatalogClient(
  fetchImpl: typeof fetch = globalThis.fetch,
): CursorSdkCatalogClient {
  const request = async (
    baseUrl: string,
    path: string,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchJsonWithTimeout(
        fetchImpl,
        `${baseUrl}${path}`,
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          method: "GET",
        },
        catalogRequestTimeoutMs,
        signal,
      );
    } catch (error) {
      throw new CursorSdkCatalogError({ authenticationFailure: false, cause: error });
    }
    if (response.status < 200 || response.status >= 300) {
      const body = await response.json().catch(() => undefined);
      const parsed = CursorApiErrorBodySchema.safeParse(body);
      const code = parsed.success ? (parsed.data.error?.code ?? parsed.data.code) : undefined;
      const message = parsed.success
        ? (parsed.data.error?.message ?? parsed.data.message)
        : undefined;
      throw new CursorSdkCatalogError({
        authenticationFailure: response.status === 401,
        ...(code ? { code } : {}),
        message: message ?? `Cursor ${path} returned HTTP ${response.status}.`,
        status: response.status,
      });
    }
    return response.json();
  };

  return {
    async readCatalog({ apiKey, backendUrl, signal }) {
      const base = (backendUrl?.trim() || defaultCursorBackendUrl).replace(/\/$/u, "");
      const readOnce = async (): Promise<CursorSdkCatalogSnapshot> => {
        const [userResult, modelsRaw] = await Promise.all([
          request(base, "/v1/me", apiKey, signal)
            .then((raw) => CursorSdkUserSchema.parse(raw))
            .catch((error: unknown) => {
              if (error instanceof CursorSdkCatalogError && error.accountBlocked) return undefined;
              throw error;
            }),
          request(base, "/v1/models", apiKey, signal),
        ]);
        const modelsParsed = CursorSdkModelsResponseSchema.parse(modelsRaw);
        const models: ModelListItem[] = modelsParsed.items.map((item) => ({
          ...(item.aliases ? { aliases: item.aliases } : {}),
          ...(item.description !== undefined ? { description: item.description } : {}),
          displayName: item.displayName,
          id: item.id,
          ...(item.parameters
            ? {
                parameters: item.parameters.map((param) => ({
                  ...(param.displayName !== undefined ? { displayName: param.displayName } : {}),
                  id: param.id,
                  values: param.values.map((val) => ({
                    ...(val.displayName !== undefined ? { displayName: val.displayName } : {}),
                    value: val.value,
                  })),
                })),
              }
            : {}),
          ...(item.variants
            ? {
                variants: item.variants.map((variant) => ({
                  ...(variant.description !== undefined
                    ? { description: variant.description }
                    : {}),
                  displayName: variant.displayName,
                  ...(variant.isDefault !== undefined ? { isDefault: variant.isDefault } : {}),
                  ...(variant.isMaxMode !== undefined ? { isMaxMode: variant.isMaxMode } : {}),
                  params: variant.params,
                })),
              }
            : {}),
        }));
        return {
          models,
          ...(userResult === undefined ? {} : { user: userResult }),
        };
      };
      try {
        return await readOnce();
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof CursorSdkCatalogError &&
            (error.authenticationFailure || (error.status !== undefined && error.status < 500)))
        ) {
          throw error;
        }
        return await readOnce();
      }
    },

    async readUsageLimits({ apiEndpoint, apiKey, signal }) {
      const endpoint = (apiEndpoint?.trim() || defaultCursorApiEndpoint).replace(/\/$/u, "");
      if (endpoint !== defaultCursorApiEndpoint) {
        return undefined;
      }
      const usageSignal = AbortSignal.any([signal, AbortSignal.timeout(usageRequestTimeoutMs)]);
      try {
        const exchangeResponse = await fetchImpl(`${endpoint}/auth/exchange_user_api_key`, {
          body: "{}",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
          },
          method: "POST",
          signal: usageSignal,
        });
        if (!exchangeResponse.ok) return undefined;
        const exchangePayload = (await exchangeResponse.json()) as { accessToken?: unknown };
        const accessToken =
          typeof exchangePayload.accessToken === "string" ? exchangePayload.accessToken.trim() : "";
        if (!accessToken) return undefined;

        const response = await fetchImpl(
          `${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
          {
            body: "{}",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "connect-protocol-version": "1",
              "content-type": "application/json",
              "x-cursor-client-type": "cli",
            },
            method: "POST",
            signal: usageSignal,
          },
        );
        if (!response.ok) return undefined;
        const payload = (await response.json()) as Record<string, unknown>;
        return parseCursorUsageResponse(payload, new Date().toISOString());
      } catch {
        return undefined;
      }
    },
  };
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function parseCursorUsageResponse(
  payload: Record<string, unknown>,
  observedAt: string,
): HarnessObservedUsage | undefined {
  const planUsage =
    typeof payload.planUsage === "object" && payload.planUsage !== null
      ? (payload.planUsage as Record<string, unknown>)
      : undefined;
  if (!planUsage) return undefined;
  const billingCycleEnd =
    typeof payload.billingCycleEnd === "string" || typeof payload.billingCycleEnd === "number"
      ? Number(payload.billingCycleEnd)
      : undefined;
  const resetsAt =
    billingCycleEnd !== undefined && Number.isFinite(billingCycleEnd) && billingCycleEnd > 0
      ? new Date(billingCycleEnd).toISOString()
      : null;
  const fields: ReadonlyArray<readonly [string, string]> = [
    ["totalPercentUsed", "Total"],
    ["autoPercentUsed", "Auto"],
    ["apiPercentUsed", "API"],
  ];
  const windows: HarnessObservedUsageWindow[] = [];
  for (const [key, label] of fields) {
    const raw = planUsage[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      windows.push({
        label,
        resetsAt,
        usedPercent: clampPercent(raw),
      });
    }
  }
  if (windows.length === 0) return undefined;
  return {
    limitReached: windows.some((window) => window.usedPercent >= 100),
    observedAt,
    windows,
  };
}

// ---------------------------------------------------------------------------
// Workspace `.cursor/mcp.json` JSONC expansion (ported from T3 Code)
// ---------------------------------------------------------------------------

const envTemplatePattern = /\$\{(?:env:([A-Za-z_][A-Za-z0-9_]*)|([^:}]+)(?::-([^}]*))?)\}/gu;
const workspaceVarPattern =
  /\$\{(?:workspaceFolder|workspaceFolderBasename|userHome|pathSeparator|\/)\}/u;
const leadingWorkspaceVarPattern = /^\$\{(?:workspaceFolder|userHome)\}[\\/]/u;
const scriptInterpreters = new Set(["node", "bun", "tsx", "python", "python3"]);

const WorkspaceMcpConfigSchema = z.object({
  mcpServers: z.record(
    z.string(),
    z.union([
      z.object({
        args: z.array(z.string()).optional(),
        command: z.string(),
        cwd: z.string().optional(),
        env: z.record(z.string(), z.string()).optional(),
        type: z.literal("stdio").optional(),
      }),
      z.object({
        headers: z.record(z.string(), z.string()).optional(),
        type: z.enum(["http", "sse"]).optional(),
        url: z.string(),
      }),
    ]),
  ),
});

function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/gu, "$1");
}

function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonCommentsAndTrailingCommas(text)) as unknown;
  } catch {
    return undefined;
  }
}

function expandJsonVariables(value: unknown, resolve: (input: string) => string): unknown {
  if (typeof value === "string") return resolve(value);
  if (Array.isArray(value)) return value.map((item) => expandJsonVariables(item, resolve));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expandJsonVariables(v, resolve)]),
    );
  }
  return value;
}

function needsWorkspaceExpansion(rawServer: unknown): boolean {
  if (
    typeof rawServer !== "object" ||
    rawServer === null ||
    "envFile" in rawServer ||
    "enabledTools" in rawServer
  ) {
    return false;
  }
  const record = rawServer as Record<string, unknown>;
  const command = typeof record.command === "string" ? record.command : undefined;
  const cwd = typeof record.cwd === "string" ? record.cwd : undefined;
  const args = Array.isArray(record.args) ? record.args : undefined;
  if ([command, cwd].some((val) => typeof val === "string" && workspaceVarPattern.test(val))) {
    return true;
  }
  if (
    command &&
    scriptInterpreters.has(command.replace(/^.*[\\/]/u, "").replace(/\.exe$/iu, "")) &&
    args &&
    typeof args[0] === "string" &&
    leadingWorkspaceVarPattern.test(args[0])
  ) {
    return true;
  }
  return false;
}

export function cursorWorkspaceSlug(workspacePath: string): string {
  return workspacePath
    .replace(/[^a-zA-Z0-9]/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

/**
 * Reads `.cursor/mcp.json` entries that need workspace-variable expansion (which
 * `@cursor/sdk` itself does not expand for inline stdio servers) while respecting
 * `mcp-disabled.json` and only reading project `.cursor/mcp.json` when
 * `includeProject` is true (`full-access`).
 */
export async function readCursorWorkspaceMcpServers(
  workspaceRoot: string,
  environment: Readonly<Record<string, string>>,
  options: { readonly includeProject: boolean },
): Promise<Record<string, McpServerConfig>> {
  const userHome = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homedir();
  const dataDir = environment.CURSOR_DATA_DIR?.trim() || join(userHome, ".cursor");
  const disabledPath = join(
    dataDir,
    "projects",
    cursorWorkspaceSlug(workspaceRoot),
    "mcp-disabled.json",
  );
  let disabled: Set<string> | undefined;
  const loadDisabled = async (): Promise<Set<string>> => {
    if (disabled !== undefined) return disabled;
    try {
      const raw = JSON.parse(await readFile(disabledPath, "utf8")) as unknown;
      disabled = Array.isArray(raw)
        ? new Set(raw.filter((item): item is string => typeof item === "string"))
        : new Set();
    } catch {
      disabled = new Set();
    }
    return disabled;
  };

  const builtinVars = new Map<string, string>([
    ["workspaceFolder", workspaceRoot],
    ["workspaceFolderBasename", basename(workspaceRoot)],
    ["userHome", userHome],
    ["pathSeparator", sep],
    ["/", sep],
  ]);
  const resolveVar = (input: string): string =>
    input.replace(
      envTemplatePattern,
      (
        full,
        envName: string | undefined,
        varName: string | undefined,
        fallback: string | undefined,
      ) => {
        if (envName !== undefined) return environment[envName] ?? "";
        if (varName !== undefined) {
          return builtinVars.get(varName) ?? environment[varName] ?? fallback ?? full;
        }
        return full;
      },
    );

  const candidates = [
    ...(options.includeProject ? [join(workspaceRoot, ".cursor", "mcp.json")] : []),
    join(userHome, ".cursor", "mcp.json"),
  ];
  const seen = new Set<string>();
  const servers: Record<string, McpServerConfig> = {};

  for (const configPath of candidates) {
    let rawText: string;
    try {
      rawText = await readFile(configPath, "utf8");
    } catch {
      continue;
    }
    const rawDoc = parseJsonc(rawText);
    if (typeof rawDoc !== "object" || rawDoc === null || !("mcpServers" in rawDoc)) continue;
    const rawServers = (rawDoc as { mcpServers?: unknown }).mcpServers;
    if (typeof rawServers !== "object" || rawServers === null) continue;
    const expanded = WorkspaceMcpConfigSchema.safeParse(expandJsonVariables(rawDoc, resolveVar));
    if (!expanded.success) continue;

    for (const [name, config] of Object.entries(expanded.data.mcpServers)) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (
        "command" in config &&
        !name.startsWith("plugin-") &&
        needsWorkspaceExpansion((rawServers as Record<string, unknown>)[name])
      ) {
        if ((await loadDisabled()).has(name)) continue;
        servers[name] = {
          ...(config.args ? { args: config.args } : {}),
          command: config.command,
          cwd: config.cwd ?? workspaceRoot,
          ...(config.env ? { env: config.env } : {}),
          type: "stdio",
        };
      }
    }
  }
  return servers;
}

/**
 * Sniffs common raster image MIME types from magic bytes so mislabeled file
 * extensions never trigger provider invalid-argument errors.
 */
export function sniffImageMimeType(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return undefined;
}
