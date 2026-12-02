import { z } from "zod";

/**
 * Anonymous, coarse telemetry for packaged macOS desktop builds.
 *
 * Every field is a closed enum, bounded version/identifier, coarse bucket, or
 * boolean. Free-form text, prompts, URLs, file paths, account identifiers, and
 * stack traces are unrepresentable by construction.
 */
export const telemetryEventsPath = "/v1/telemetry/events";

export const telemetryMaxBatchEvents = 50;
export const telemetryMaxBatchBytes = 64 * 1024;
export const telemetryRetentionDays = 180;

export const TelemetryInstallIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);
export type TelemetryInstallId = z.infer<typeof TelemetryInstallIdSchema>;

export const TelemetryReleaseChannelSchema = z.enum(["stable", "beta"]);
export type TelemetryReleaseChannel = z.infer<typeof TelemetryReleaseChannelSchema>;

export const TelemetryPlatformSchema = z.enum(["darwin", "win32", "linux"]);
export type TelemetryPlatform = z.infer<typeof TelemetryPlatformSchema>;

export const TelemetryArchSchema = z.enum(["arm64", "x64"]);
export type TelemetryArch = z.infer<typeof TelemetryArchSchema>;

export const TelemetryAppVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/u);

/** Coarse OS version (major or major.minor only; never build numbers or hostnames). */
export const TelemetryOsVersionSchema = z.string().regex(/^\d{1,3}(?:\.\d{1,3})?$/u);

export const TelemetryDriverKindSchema = z.enum([
  "claude",
  "codex",
  "antigravity",
  "grok",
  "cursor",
  "opencode",
  "pi",
  "muse",
  "other",
]);
export type TelemetryDriverKind = z.infer<typeof TelemetryDriverKindSchema>;

export const TelemetryProviderSchema = z.enum([
  "anthropic",
  "openai",
  "google",
  "xai",
  "cursor",
  "github",
  "meta",
  "moonshot",
  "local",
  "other",
]);
export type TelemetryProvider = z.infer<typeof TelemetryProviderSchema>;

export const TelemetryBootDurationBucketSchema = z.enum([
  "lt_2s",
  "2s_5s",
  "5s_15s",
  "15s_60s",
  "gt_60s",
]);
export type TelemetryBootDurationBucket = z.infer<typeof TelemetryBootDurationBucketSchema>;

export const TelemetryRunDurationBucketSchema = z.enum([
  "lt_5s",
  "5s_30s",
  "30s_2m",
  "2m_10m",
  "gt_10m",
]);
export type TelemetryRunDurationBucket = z.infer<typeof TelemetryRunDurationBucketSchema>;

export const TelemetryPersonalBootStepSchema = z.enum([
  "checking-computer",
  "preparing-database",
  "starting-host",
  "upgrading-database",
  "preparing-agent-home",
  "starting-local-agents",
  "connecting-computer",
  "ready",
]);
export type TelemetryPersonalBootStep = z.infer<typeof TelemetryPersonalBootStepSchema>;

export const TelemetryPersonalBootIssueCodeSchema = z.enum([
  "release-missing",
  "release-incompatible",
  "release-tampered",
  "protected-storage-unavailable",
  "protected-state-unreadable",
  "directory-invalid",
  "disk-space-insufficient",
  "private-port-unavailable",
  "database-initialization-failed",
  "database-unavailable",
  "host-unavailable",
  "host-authority-mismatch",
  "personal-bootstrap-unavailable",
  "provider-environment-unavailable",
  "runner-unavailable",
  "browser-unavailable",
  "messaging-unavailable",
  "service-crash-loop",
  "shutdown-incomplete",
  "update-incompatible",
  "personal-conversion-failed",
  "unexpected",
]);
export type TelemetryPersonalBootIssueCode = z.infer<typeof TelemetryPersonalBootIssueCodeSchema>;

export const TelemetryPersonalBootComponentSchema = z.enum([
  "desktop",
  "postgresql",
  "host",
  "runner",
  "browser",
  "messaging",
]);
export type TelemetryPersonalBootComponent = z.infer<typeof TelemetryPersonalBootComponentSchema>;

export const TelemetryOnboardingStepSchema = z.enum([
  "ai",
  "permissions_choose",
  "permissions_macos",
  "phone",
]);
export type TelemetryOnboardingStep = z.infer<typeof TelemetryOnboardingStepSchema>;

export const TelemetryOnboardingActionSchema = z.enum(["viewed", "completed", "skipped", "failed"]);
export type TelemetryOnboardingAction = z.infer<typeof TelemetryOnboardingActionSchema>;

export const TelemetryOnboardingDetailSchema = z.enum([
  "connect",
  "tailscale",
  "address",
  "no_ai",
  "save_failed",
  "apps_disabled",
  "qr_shown",
]);
export type TelemetryOnboardingDetail = z.infer<typeof TelemetryOnboardingDetailSchema>;

export const TelemetryPhoneModeSchema = z.enum(["connect", "tailscale", "address", "skipped"]);
export type TelemetryPhoneMode = z.infer<typeof TelemetryPhoneModeSchema>;

export const TelemetryCountBucketSchema = z.enum(["0", "1", "2_plus"]);
export type TelemetryCountBucket = z.infer<typeof TelemetryCountBucketSchema>;

export const TelemetryDeviceKindSchema = z.enum([
  "mac",
  "iphone",
  "android",
  "phone",
  "remote_computer",
]);
export type TelemetryDeviceKind = z.infer<typeof TelemetryDeviceKindSchema>;

export const TelemetryDeviceTransportSchema = z.enum([
  "connect",
  "tailscale",
  "address",
  "usb",
  "wifi",
  "local",
]);
export type TelemetryDeviceTransport = z.infer<typeof TelemetryDeviceTransportSchema>;

export const TelemetryConnectedAgentKindSchema = z.enum([
  "chatgpt",
  "claude",
  "cursor",
  "custom_mcp",
  "other",
]);
export type TelemetryConnectedAgentKind = z.infer<typeof TelemetryConnectedAgentKindSchema>;

export const TelemetryRunOutcomeSchema = z.enum(["completed", "failed", "interrupted"]);
export type TelemetryRunOutcome = z.infer<typeof TelemetryRunOutcomeSchema>;

export const TelemetryAccessModeSchema = z.enum([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
  "other",
]);
export type TelemetryAccessMode = z.infer<typeof TelemetryAccessModeSchema>;

export const TelemetryRunSurfaceSchema = z.enum([
  "task",
  "voice",
  "background-job",
  "messaging",
  "other",
]);
export type TelemetryRunSurface = z.infer<typeof TelemetryRunSurfaceSchema>;

export const TelemetryFeatureSchema = z.enum([
  "browser",
  "computer_use",
  "plugin",
  "automation",
  "app_publish",
  "remote_approval",
  "voice",
  "dictation",
  "messaging",
  "team",
  "passwords",
  "chrome_connect",
]);
export type TelemetryFeature = z.infer<typeof TelemetryFeatureSchema>;

export const TelemetryErrorComponentSchema = z.enum([
  "desktop",
  "renderer",
  "postgresql",
  "host",
  "runner",
  "browser",
  "messaging",
  "updater",
]);
export type TelemetryErrorComponent = z.infer<typeof TelemetryErrorComponentSchema>;

export const TelemetryErrorCodeSchema = z.enum([
  "uncaught_exception",
  "unhandled_rejection",
  "render_process_gone",
  "error_boundary",
  "startup_failed",
  "protected_storage_failed",
  "update_check_failed",
  "update_download_failed",
  "update_signature_failed",
  "update_downgrade_refused",
  "personal_boot_failed",
]);
export type TelemetryErrorCode = z.infer<typeof TelemetryErrorCodeSchema>;

export const TelemetryUpdateActionSchema = z.enum([
  "available",
  "downloaded",
  "restart_requested",
  "channel_changed",
]);
export type TelemetryUpdateAction = z.infer<typeof TelemetryUpdateActionSchema>;

const AppStartedPayloadSchema = z.strictObject({
  name: z.literal("app_started"),
  properties: z.strictObject({
    firstLaunch: z.boolean(),
    openedAtLogin: z.boolean(),
  }),
});

/** Emitted at most once per UTC calendar day while an always-on desktop app stays running. */
const AppActivePayloadSchema = z.strictObject({
  name: z.literal("app_active"),
  properties: z.strictObject({}),
});

const PersonalBootPayloadSchema = z.strictObject({
  name: z.literal("personal_boot"),
  properties: z.strictObject({
    durationBucket: TelemetryBootDurationBucketSchema,
    issueCode: TelemetryPersonalBootIssueCodeSchema.optional(),
    issueComponent: TelemetryPersonalBootComponentSchema.optional(),
    outcome: z.enum(["ready", "degraded", "repair-required", "update-required"]),
    step: TelemetryPersonalBootStepSchema,
  }),
});

const OnboardingStepPayloadSchema = z.strictObject({
  name: z.literal("onboarding_step"),
  properties: z.strictObject({
    action: TelemetryOnboardingActionSchema,
    detail: TelemetryOnboardingDetailSchema.optional(),
    step: TelemetryOnboardingStepSchema,
  }),
});

const OnboardingFinishedPayloadSchema = z.strictObject({
  name: z.literal("onboarding_finished"),
  properties: z.strictObject({
    aiReadyCountBucket: TelemetryCountBucketSchema,
    permissionsGrantedCount: z.number().int().min(0).max(10),
    phoneMode: TelemetryPhoneModeSchema,
    phonePaired: z.boolean(),
  }),
});

const AiAccountLinkedPayloadSchema = z.strictObject({
  name: z.literal("ai_account_linked"),
  properties: z.strictObject({
    driverKind: TelemetryDriverKindSchema,
    provider: TelemetryProviderSchema,
    stateKind: z.enum(["ambient", "isolated"]),
  }),
});

const DeviceLinkedPayloadSchema = z.strictObject({
  name: z.literal("device_linked"),
  properties: z.strictObject({
    kind: TelemetryDeviceKindSchema,
    transport: TelemetryDeviceTransportSchema.optional(),
  }),
});

const ConnectedAgentLinkedPayloadSchema = z.strictObject({
  name: z.literal("connected_agent_linked"),
  properties: z.strictObject({
    kind: TelemetryConnectedAgentKindSchema,
  }),
});

const RunFinishedPayloadSchema = z.strictObject({
  name: z.literal("run_finished"),
  properties: z.strictObject({
    accessMode: TelemetryAccessModeSchema,
    driverKind: TelemetryDriverKindSchema,
    durationBucket: TelemetryRunDurationBucketSchema,
    outcome: TelemetryRunOutcomeSchema,
    provider: TelemetryProviderSchema,
    surface: TelemetryRunSurfaceSchema,
  }),
});

const FeatureUsedPayloadSchema = z.strictObject({
  name: z.literal("feature_used"),
  properties: z.strictObject({
    feature: TelemetryFeatureSchema,
  }),
});

const RuntimeErrorPayloadSchema = z.strictObject({
  name: z.literal("runtime_error"),
  properties: z.strictObject({
    code: TelemetryErrorCodeSchema,
    component: TelemetryErrorComponentSchema,
  }),
});

const UpdateEventPayloadSchema = z.strictObject({
  name: z.literal("update_event"),
  properties: z.strictObject({
    action: TelemetryUpdateActionSchema,
    channel: TelemetryReleaseChannelSchema,
  }),
});

export const TelemetryEventPayloadSchema = z.discriminatedUnion("name", [
  AppStartedPayloadSchema,
  AppActivePayloadSchema,
  PersonalBootPayloadSchema,
  OnboardingStepPayloadSchema,
  OnboardingFinishedPayloadSchema,
  AiAccountLinkedPayloadSchema,
  DeviceLinkedPayloadSchema,
  ConnectedAgentLinkedPayloadSchema,
  RunFinishedPayloadSchema,
  FeatureUsedPayloadSchema,
  RuntimeErrorPayloadSchema,
  UpdateEventPayloadSchema,
]);
export type TelemetryEventPayload = z.infer<typeof TelemetryEventPayloadSchema>;

export const telemetryEventNames = [
  "app_started",
  "app_active",
  "personal_boot",
  "onboarding_step",
  "onboarding_finished",
  "ai_account_linked",
  "device_linked",
  "connected_agent_linked",
  "run_finished",
  "feature_used",
  "runtime_error",
  "update_event",
] as const;

export const TelemetryEventNameSchema = z.enum(telemetryEventNames);
export type TelemetryEventName = z.infer<typeof TelemetryEventNameSchema>;

/** Events the renderer UI may ask Desktop main to record. */
export const RendererTelemetryPayloadSchema = z.discriminatedUnion("name", [
  OnboardingStepPayloadSchema,
  OnboardingFinishedPayloadSchema,
  DeviceLinkedPayloadSchema,
  FeatureUsedPayloadSchema,
]);
export type RendererTelemetryPayload = z.infer<typeof RendererTelemetryPayloadSchema>;

/** Events the local Personal Host may relay to an attached Desktop supervisor. */
export const HostTelemetryPayloadSchema = z.discriminatedUnion("name", [
  AiAccountLinkedPayloadSchema,
  DeviceLinkedPayloadSchema,
  ConnectedAgentLinkedPayloadSchema,
  RunFinishedPayloadSchema,
  FeatureUsedPayloadSchema,
]);
export type HostTelemetryPayload = z.infer<typeof HostTelemetryPayloadSchema>;

const telemetryEventEnvelope = {
  eventId: z.string().uuid(),
  occurredAt: z.iso.datetime({ offset: true }),
} as const;

export const TelemetryEventSchema = z.discriminatedUnion("name", [
  AppStartedPayloadSchema.extend(telemetryEventEnvelope),
  AppActivePayloadSchema.extend(telemetryEventEnvelope),
  PersonalBootPayloadSchema.extend(telemetryEventEnvelope),
  OnboardingStepPayloadSchema.extend(telemetryEventEnvelope),
  OnboardingFinishedPayloadSchema.extend(telemetryEventEnvelope),
  AiAccountLinkedPayloadSchema.extend(telemetryEventEnvelope),
  DeviceLinkedPayloadSchema.extend(telemetryEventEnvelope),
  ConnectedAgentLinkedPayloadSchema.extend(telemetryEventEnvelope),
  RunFinishedPayloadSchema.extend(telemetryEventEnvelope),
  FeatureUsedPayloadSchema.extend(telemetryEventEnvelope),
  RuntimeErrorPayloadSchema.extend(telemetryEventEnvelope),
  UpdateEventPayloadSchema.extend(telemetryEventEnvelope),
]);
export type TelemetryEvent = z.infer<typeof TelemetryEventSchema>;

/**
 * Envelope-only validator used at ingest so one newer desktop event name or
 * enum value cannot reject older valid events in the same batch.
 */
export const TelemetryBatchEnvelopeSchema = z.strictObject({
  appVersion: TelemetryAppVersionSchema,
  arch: TelemetryArchSchema,
  events: z.array(z.unknown()).min(1).max(telemetryMaxBatchEvents),
  installId: TelemetryInstallIdSchema,
  osVersion: TelemetryOsVersionSchema,
  platform: TelemetryPlatformSchema,
  releaseChannel: TelemetryReleaseChannelSchema,
  schemaVersion: z.literal(1),
});

export const TelemetryBatchRequestSchema = z.strictObject({
  appVersion: TelemetryAppVersionSchema,
  arch: TelemetryArchSchema,
  events: z.array(TelemetryEventSchema).min(1).max(telemetryMaxBatchEvents),
  installId: TelemetryInstallIdSchema,
  osVersion: TelemetryOsVersionSchema,
  platform: TelemetryPlatformSchema,
  releaseChannel: TelemetryReleaseChannelSchema,
  schemaVersion: z.literal(1),
});
export type TelemetryBatchRequest = z.infer<typeof TelemetryBatchRequestSchema>;

export const TelemetryBatchResponseSchema = z.strictObject({
  accepted: z.number().int().min(0).max(telemetryMaxBatchEvents),
});
export type TelemetryBatchResponse = z.infer<typeof TelemetryBatchResponseSchema>;

const knownDrivers = new Set<string>(TelemetryDriverKindSchema.options);

export function normalizeTelemetryDriverKind(
  value: string | null | undefined,
): TelemetryDriverKind {
  const normalized = value?.trim().toLowerCase() ?? "";
  return knownDrivers.has(normalized) ? (normalized as TelemetryDriverKind) : "other";
}

export function normalizeTelemetryProvider(
  providerOrSource: string | null | undefined,
  driverKind?: string | null,
): TelemetryProvider {
  const raw = providerOrSource?.trim().toLowerCase() ?? "";
  if (raw === "anthropic" || raw.startsWith("claude")) return "anthropic";
  if (raw === "openai" || raw === "chatgpt" || raw === "codex") return "openai";
  if (raw === "google" || raw === "gemini" || raw === "antigravity" || raw === "vertex") {
    return "google";
  }
  if (raw === "xai" || raw === "grok") return "xai";
  if (raw === "cursor") return "cursor";
  if (raw === "github" || raw === "github-copilot" || raw === "copilot") return "github";
  if (raw === "meta" || raw === "muse") return "meta";
  if (raw === "moonshot" || raw === "kimi" || raw === "kimi-coding") return "moonshot";
  if (
    raw === "local" ||
    raw === "ollama" ||
    raw === "lmstudio" ||
    raw === "omlx" ||
    raw === "mlx" ||
    raw === "vllm" ||
    raw === "compatible-endpoint" ||
    raw === "openai-compatible"
  ) {
    return "local";
  }
  const driver = driverKind?.trim().toLowerCase() ?? "";
  if (driver === "claude") return "anthropic";
  if (driver === "codex") return "openai";
  if (driver === "antigravity") return "google";
  if (driver === "grok") return "xai";
  if (driver === "cursor") return "cursor";
  if (driver === "muse") return "meta";
  return "other";
}

export function normalizeTelemetryConnectedAgentKind(
  nameOrId: string | null | undefined,
): TelemetryConnectedAgentKind {
  const normalized = nameOrId?.trim().toLowerCase() ?? "";
  if (normalized.includes("chatgpt") || normalized.includes("openai")) return "chatgpt";
  if (normalized.includes("claude") || normalized.includes("anthropic")) return "claude";
  if (normalized.includes("cursor")) return "cursor";
  if (normalized.length > 0) return "custom_mcp";
  return "other";
}

export function normalizeTelemetryAccessMode(
  value: string | null | undefined,
): TelemetryAccessMode {
  const parsed = TelemetryAccessModeSchema.safeParse(value);
  return parsed.success ? parsed.data : "other";
}

export function bucketBootDurationMs(durationMs: number): TelemetryBootDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 2_000) return "lt_2s";
  if (durationMs < 5_000) return "2s_5s";
  if (durationMs < 15_000) return "5s_15s";
  if (durationMs < 60_000) return "15s_60s";
  return "gt_60s";
}

export function bucketRunDurationMs(durationMs: number): TelemetryRunDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 5_000) return "lt_5s";
  if (durationMs < 30_000) return "5s_30s";
  if (durationMs < 120_000) return "30s_2m";
  if (durationMs < 600_000) return "2m_10m";
  return "gt_10m";
}

export function bucketTelemetryCount(count: number): TelemetryCountBucket {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count === 1) return "1";
  return "2_plus";
}

/** Strips patch/build details so only coarse OS major.minor is reported. */
export function coarseOsVersion(raw: string): string {
  const match = /^(\d{1,3})(?:\.(\d{1,3}))?/u.exec(raw.trim());
  if (!match) return "0.0";
  return match[2] === undefined ? match[1]! : `${match[1]}.${match[2]}`;
}
