import {
  DeviceIdSchema,
  isPhoneDisplayDefinitionId,
  PhoneDisplayDefinitionIdSchema,
} from "./devices.js";
import {
  DeviceCapabilitySwitchSchema,
  DeviceNeedSchema,
  osPermissionNeed,
} from "./device-facts.js";
import { z } from "zod";
import { AgentOperationTargetViewSchema } from "./agent-work.js";
import { BrowserSiteSchema } from "./browser-sources.js";
import {
  ComputerAppIdentitySchema,
  PortableDesktopAppIdentitySchema,
  PortableDesktopAppIdentityViewSchema,
  desktopAppKey,
  splitDesktopAppSlotValid,
} from "./computer-app.js";
import {
  AgentConnectionIdSchema,
  AgentOperationIdSchema,
  AssignmentIdSchema,
  BrowserProfileIdSchema,
  BrowserSurfaceIdSchema,
  ExecutionNodeIdSchema,
  RequestIdSchema,
  RunIdSchema,
  RunnerIdSchema,
  ThreadIdSchema,
  TriggerOccurrenceIdSchema,
  TriggerWatchActivationIdSchema,
  UserIdSchema,
  type UserId,
  type ExecutionNodeId,
} from "./ids.js";
import { attachmentMessageMaxCount } from "./attachments.js";
import {
  ArtifactContentPartSchema,
  causalChainMaxDelegations,
  IsoDateTimeSchema,
  type ArtifactContentPart,
} from "./models.js";

const RequestIdentifierSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !value.includes("\0"), "Request identifiers cannot contain a null byte");

export const RequestKindSchema = z.enum([
  "harness.approval",
  "harness.input",
  "browser.access",
  // Historical payloads/events only; the Host refuses new writes.
  "browser.sign-in",
  "browser.password-sign-in",
  "integration.access",
  // Only a released Home still sends it: `person.question` with `device-needs` took its place.
  "machine.full-disk-access",
  "device.access",
  "computer.app.access",
  "plugin.account",
  "plugin.approval",
  "plugin.input",
  "person.question",
]);
type RequestKind = z.infer<typeof RequestKindSchema>;

export const RequestModeSchema = z.enum(["live", "durable"]);

/** How long the Host keeps a tool call open for a person, on an engine qualified for it. */
export const requestHoldLimitMs = 10 * 60_000;
/** The hold on every other engine: inside Cursor's fixed 60 second MCP call limit. */
export const shortRequestHoldMs = 45_000;
/** A qualified engine's MCP tool timeout: the hold, plus the tool's own working time. */
export const heldToolCallTimeoutMs = requestHoldLimitMs + 120_000;

type RequestMode = z.infer<typeof RequestModeSchema>;

export const RequestStatusSchema = z.enum([
  "pending",
  "fulfilled",
  "declined",
  "withdrawn",
  "cancelled",
]);

export const RequestCancellationReasonSchema = z.enum([
  "run-ended",
  "process-lost",
  "source-closed",
  // Shared Done puts a task away using the reason released readers know.
  "thread-archived",
  "task-deleted",
  "resource-deleted",
  "authority-revoked",
  "plugin-interrupted",
  "plugin-expired",
]);
export type RequestCancellationReason = z.infer<typeof RequestCancellationReasonSchema>;

export const RequestRequiredActorSchema = z.enum(["requester", "owner"]);
export type RequestRequiredActor = z.infer<typeof RequestRequiredActorSchema>;

export const RequestOptionHintSchema = z.enum([
  "allow-once",
  "allow-for-run",
  "reject-once",
  "confirm",
  "cancel",
  "other",
]);

/** The longest a Request's title may be, in UTF-16 units. */
export const requestTitleMaxLength = 240;
/** The longest a Request's detail or a form field's prompt may be, in UTF-16 units. */
export const requestTextMaxLength = 20_000;
export const requestOperationContextMaxLength = 1_024;
export const requestOperationCallsHeading = "\n\nWhat it will run:\n";
export const requestOperationCallsMaxLength =
  requestTextMaxLength - requestOperationContextMaxLength - requestOperationCallsHeading.length;

export function formatRequestOperationDetail(input: {
  readonly summary: string;
  readonly titleLine: string;
  readonly calls: string;
  readonly reason: string;
}): string {
  const summary = input.summary.slice(0, requestOperationContextMaxLength - input.titleLine.length);
  const detail = `${summary}${input.titleLine}${requestOperationCallsHeading}${input.calls}`;
  return detail + input.reason.slice(0, Math.max(0, requestTextMaxLength - detail.length));
}

/** The longest an option's or a form field's label may be, in UTF-16 units. */
export const requestLabelMaxLength = 160;
/** The longest an option's description, or a form choice's text, may be, in UTF-16 units. */
export const requestChoiceTextMaxLength = 2_000;

const requestOptionShape = {
  description: z.string().trim().min(1).max(requestChoiceTextMaxLength).optional(),
  hint: RequestOptionHintSchema,
  id: RequestIdentifierSchema,
  label: z.string().trim().min(1).max(requestLabelMaxLength),
} as const;
export const RequestOptionSchema = z.strictObject(requestOptionShape);
const RequestOptionViewSchema = z.object(requestOptionShape);
export type RequestOption = z.infer<typeof RequestOptionSchema>;

/** Choosing an option that rejects or cancels declines its Request; any other fulfils it. */
export function requestOptionDeclines(option: Pick<RequestOption, "hint">): boolean {
  return option.hint === "reject-once" || option.hint === "cancel";
}

const requestFormChoiceShape = {
  description: z.string().max(requestChoiceTextMaxLength).optional(),
  label: z.string().min(1).max(requestChoiceTextMaxLength),
  value: z.string().min(1).max(requestChoiceTextMaxLength),
} as const;
export const RequestFormChoiceSchema = z.strictObject(requestFormChoiceShape);
const RequestFormChoiceViewSchema = z.object(requestFormChoiceShape);

const requestFormFieldShape = {
  choices: z.array(RequestFormChoiceSchema).max(100).optional(),
  /**
   * The person may type their own answer instead of choosing. A field without
   * choices is always typed, so this only changes one that offers them.
   */
  custom: z.boolean().default(false),
  id: RequestIdentifierSchema,
  label: z.string().trim().min(1).max(requestLabelMaxLength).optional(),
  multiSelect: z.boolean().default(false),
  prompt: z.string().max(requestTextMaxLength),
  /**
   * Whether the field needs a non-empty answer. Omitted means required so
   * existing callers and older clients stay unchanged; optional fields carry `false`.
   */
  required: z.boolean().optional(),
  secret: z.boolean().default(false),
  /**
   * The person may attach photos and files to their answer. Set only where the
   * asker receives the answer as task input, which carries files the way a
   * message does; an engine's own question answers with text alone.
   */
  attachments: z.literal(true).optional(),
} as const;
export const RequestFormFieldSchema = z.strictObject(requestFormFieldShape);
const RequestFormFieldViewSchema = z.object({
  ...requestFormFieldShape,
  choices: z.array(RequestFormChoiceViewSchema).max(100).optional(),
});
export type RequestFormField = z.infer<typeof RequestFormFieldSchema>;

export const RequestFormAnswersSchema = z.record(
  RequestIdentifierSchema,
  z.array(z.string().max(100_000)).max(100),
);
export type RequestFormAnswers = z.infer<typeof RequestFormAnswersSchema>;

/**
 * The files attached to each answer, by field. Uploads the person made, bound to
 * the Request once it is answered and handed to the agent with the answer.
 */
export const RequestFormAttachmentsSchema = z.record(
  RequestIdentifierSchema,
  z.array(ArtifactContentPartSchema).min(1).max(attachmentMessageMaxCount),
);
export type RequestFormAttachments = z.infer<typeof RequestFormAttachmentsSchema>;

/** Every file a form answer carries, in its fields' order. */
export function requestFormAttachmentParts(
  fields: readonly Pick<RequestFormField, "id">[],
  attachments: RequestFormAttachments | undefined,
): ArtifactContentPart[] {
  if (attachments === undefined) return [];
  return fields.flatMap(({ id }) => (Object.hasOwn(attachments, id) ? attachments[id]! : []));
}

/**
 * Why one field's answer would be refused, or null when it fits. A typed
 * answer stands alone: it replaces the choices rather than joining them.
 * Files answer a field that takes them, with or without words.
 * An optional field (`required: false`) may be left empty or omitted.
 */
export function requestFieldAnswerProblem(
  field: Pick<RequestFormField, "attachments" | "choices" | "custom" | "multiSelect" | "required">,
  values: readonly string[],
  files = 0,
): string | null {
  if (files > 0 && field.attachments !== true) return "does not take files";
  if (values.length === 0) return files > 0 || field.required === false ? null : "is not answered";
  const offered = field.choices?.map((choice) => choice.value);
  const typed = offered === undefined || values.some((value) => !offered.includes(value));
  if (typed) {
    if (offered !== undefined && !field.custom) return "is not one of the offered choices";
    return values.length === 1 && values[0]!.trim() !== "" ? null : "needs one typed answer";
  }
  if (!field.multiSelect && values.length !== 1) return "takes exactly one choice";
  return new Set(values).size === values.length ? null : "repeats a choice";
}

/** Why answers don't fit a form's fields, or null when every field has exactly its answer. */
export function requestFormAnswersProblem(
  fields: readonly RequestFormField[],
  answers: RequestFormAnswers,
  attachments: RequestFormAttachments = {},
): string | null {
  const ids = new Set(fields.map(({ id }) => id));
  const extra = [...Object.keys(answers), ...Object.keys(attachments)].find((id) => !ids.has(id));
  if (extra !== undefined) return `${extra} is not one of its questions`;
  const files = requestFormAttachmentParts(fields, attachments);
  if (files.length > attachmentMessageMaxCount)
    return `An answer can carry at most ${attachmentMessageMaxCount} files`;
  if (new Set(files.map(({ artifactId }) => artifactId)).size !== files.length)
    return "An answer carries the same file twice";
  for (const field of fields) {
    const problem = requestFieldAnswerProblem(
      field,
      Object.hasOwn(answers, field.id) ? answers[field.id]! : [],
      Object.hasOwn(attachments, field.id) ? attachments[field.id]!.length : 0,
    );
    if (problem !== null) return `${field.label ?? field.prompt} ${problem}`;
  }
  return null;
}

/**
 * Set when the title names something an agent proposed, such as a plugin it
 * wrote, rather than something Opensteer vouches for. The title stays
 * the plain name and every surface shows the provenance beside it, so a name
 * like `Gmail — approved by your administrator` never reads as Opensteer's own
 * words.
 */
const RequestAgentProposedSchema = z.literal(true).optional();

export const PluginRequestContextSchema = z.strictObject({
  id: RequestIdentifierSchema,
  name: z.string().min(1).max(240),
  author: z.enum(["catalog", "agent"]),
});
export const PluginAccountConsentSchema = z.strictObject({
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  sites: z.array(z.string().max(2048)).max(100),
  credential: z.enum(["sealed", "value"]),
});
const pluginPresentation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("account"),
    requirement: RequestIdentifierSchema,
    scope: z.enum(["app", "user"]),
    consent: PluginAccountConsentSchema,
  }),
  z.strictObject({
    kind: z.literal("approval"),
    executionId: RequestIdentifierSchema,
    tool: RequestIdentifierSchema,
    arguments: z.json(),
  }),
  z.strictObject({
    kind: z.literal("input"),
    executionId: RequestIdentifierSchema,
    tool: RequestIdentifierSchema,
    schema: z.record(z.string(), z.json()),
    arguments: z.json().optional(),
  }),
]);
const pluginContext = z.strictObject({
  plugin: PluginRequestContextSchema,
  decision: pluginPresentation,
});
const PluginAccountConsentViewSchema = z.object(PluginAccountConsentSchema.shape);
const pluginContextView = z
  .object({
    plugin: z.object(PluginRequestContextSchema.shape),
    decision: z.discriminatedUnion("kind", [
      z.object({
        ...pluginPresentation.options[0].shape,
        consent: PluginAccountConsentViewSchema,
      }),
      z.object(pluginPresentation.options[1].shape),
      z.object(pluginPresentation.options[2].shape),
    ]),
  })
  .optional();

const requestPresentationVariants = [
  z.strictObject({
    agentProposed: RequestAgentProposedSchema,
    plugin: pluginContext.optional(),
    detail: z.string().max(requestTextMaxLength).optional(),
    kind: z.literal("choice"),
    options: z.array(RequestOptionSchema).min(1).max(32),
    risk: z.enum(["low", "medium", "high"]).optional(),
    title: z.string().trim().min(1).max(requestTitleMaxLength),
  }),
  z.strictObject({
    agentProposed: RequestAgentProposedSchema,
    plugin: pluginContext.optional(),
    detail: z.string().max(requestTextMaxLength).optional(),
    detailFormat: z.enum(["plain"]).optional(),
    fields: z.array(RequestFormFieldSchema).min(1).max(16),
    kind: z.literal("form"),
    title: z.string().trim().min(1).max(requestTitleMaxLength),
  }),
  z.strictObject({
    agentProposed: RequestAgentProposedSchema,
    plugin: pluginContext.optional(),
    detail: z.string().max(requestTextMaxLength).optional(),
    kind: z.literal("external"),
    subject: z.strictObject({
      id: RequestIdentifierSchema,
      kind: RequestIdentifierSchema,
    }),
    title: z.string().trim().min(1).max(requestTitleMaxLength),
  }),
] as const;
export const RequestPresentationSchema = z.discriminatedUnion("kind", requestPresentationVariants);
const RequestPresentationViewSchema = z.discriminatedUnion("kind", [
  z.object({
    ...requestPresentationVariants[0].shape,
    plugin: pluginContextView,
    options: z.array(RequestOptionViewSchema).min(1).max(32),
  }),
  z.object({
    ...requestPresentationVariants[1].shape,
    plugin: pluginContextView,
    fields: z.array(RequestFormFieldViewSchema).min(1).max(16),
  }),
  z.object({
    ...requestPresentationVariants[2].shape,
    plugin: pluginContextView,
    subject: z.object(requestPresentationVariants[2].shape.subject.shape),
  }),
]);
export type RequestPresentation = z.infer<typeof RequestPresentationSchema>;

/**
 * What a surface shows beside the title of a Request whose subject an agent
 * proposed.
 */
export const requestAgentProposedLabel = "Proposed by an agent";

/**
 * What the label means, for its tooltip.
 */
export const requestAgentProposedDetail =
  "An agent proposed this integration; it isn’t part of Opensteer’s reviewed catalog.";

/**
 * A name an agent may have chosen, as one line of plain text, for a place with
 * no room for the label beside it: a native select option, a notification, a
 * tooltip, a status line, a screen reader.
 */
export function agentProposedText(name: string, agentProposed: boolean): string {
  return agentProposed ? `${name} · ${requestAgentProposedLabel}` : name;
}

/** A Request's title as one line of plain text. */
export function requestTitleText(presentation: {
  readonly agentProposed?: true | undefined;
  readonly title: string;
}): string {
  return agentProposedText(presentation.title, presentation.agentProposed === true);
}

export const requestJsonMaxSerializedBytes = 256 * 1_024;

export const RequestJsonObjectSchema = z.record(z.string(), z.json()).refine((value) => {
  try {
    return (
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= requestJsonMaxSerializedBytes
    );
  } catch {
    return false;
  }
}, `Request JSON must not exceed ${requestJsonMaxSerializedBytes} serialized bytes`);

const requestResponseVariants = [
  z.strictObject({
    kind: z.literal("choice"),
    optionId: RequestIdentifierSchema,
    text: z.string().max(20_000).optional(),
  }),
  z.strictObject({
    answers: RequestFormAnswersSchema,
    attachments: RequestFormAttachmentsSchema.optional(),
    kind: z.literal("form"),
  }),
  z.strictObject({
    kind: z.literal("external"),
    value: RequestJsonObjectSchema.optional(),
  }),
] as const;
export const RequestResponseSchema = z.discriminatedUnion("kind", requestResponseVariants);
const RequestResponseViewSchema = z.discriminatedUnion("kind", [
  z.object(requestResponseVariants[0].shape),
  z.object(requestResponseVariants[1].shape),
  z.object(requestResponseVariants[2].shape),
]);
export type RequestResponse = z.infer<typeof RequestResponseSchema>;

export const BrowserRequestOutcomeSchema = z.object({
  profile: z.strictObject({
    id: BrowserProfileIdSchema,
    name: z.string().min(1).max(120),
  }),
});

const browserAccessSuggestionVariants = [
  z.strictObject({ kind: z.literal("existing"), profileId: BrowserProfileIdSchema }),
  z.strictObject({
    kind: z.literal("new"),
    suggestedName: z.string().trim().min(1).max(120).optional(),
  }),
  z.strictObject({ kind: z.literal("user_choice") }),
] as const;
export const BrowserAccessSuggestionSchema = z.discriminatedUnion(
  "kind",
  browserAccessSuggestionVariants,
);
const BrowserAccessSuggestionViewSchema = z.discriminatedUnion("kind", [
  z.object(browserAccessSuggestionVariants[0].shape),
  z.object(browserAccessSuggestionVariants[1].shape),
  z.object(browserAccessSuggestionVariants[2].shape),
]);
export type BrowserAccessSuggestion = z.infer<typeof BrowserAccessSuggestionSchema>;

const IntegrationIdentifierSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("\0"), "Integration identifiers cannot contain a null byte");

const computerAppIdentityShape = {
  ...ComputerAppIdentitySchema.shape,
  displayName: z.string().trim().min(1).max(255),
} as const;

/**
 * The longest reason any Request carries. A computer-app request may become an
 * ordinary `integration.access` grant request, so every kind shares one bound.
 */
export const requestReasonMaxLength = 4_000;
const RequestReasonSchema = z.string().trim().min(1).max(requestReasonMaxLength);

const requestPayloadVariants = [
  z.strictObject({ kind: z.literal("harness.approval") }),
  z.strictObject({ kind: z.literal("harness.input") }),
  z.strictObject({
    kind: z.literal("browser.access"),
    reason: RequestReasonSchema,
    suggestion: BrowserAccessSuggestionSchema,
  }),
  z.strictObject({
    access: z.enum(["read", "read-write"]),
    installationId: IntegrationIdentifierSchema.nullable(),
    kind: z.literal("integration.access"),
    manifest: RequestJsonObjectSchema.nullable(),
    reason: RequestReasonSchema,
    requestedConnectionId: IntegrationIdentifierSchema.nullable(),
    requestedServerId: IntegrationIdentifierSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("machine.full-disk-access"),
    machineId: DeviceIdSchema,
    machineName: z.string().trim().min(1).max(160),
    reason: RequestReasonSchema,
  }),
  z.strictObject({
    kind: z.literal("browser.sign-in"),
    tabId: BrowserSurfaceIdSchema.optional(),
    reason: RequestReasonSchema,
    sessionId: z.string().min(1).max(128),
    site: BrowserSiteSchema,
  }),
  /**
   * An agent wants to see and operate one app on one Mac, or the whole screen
   * of one Android phone. A Mac app's identity is copied in at creation — the
   * bundle identifier, the signing team, and the display name the helper
   * resolved — so the card, the approval panel on that Mac and the
   * continuation all name the app the person was asked about, even after it is
   * renamed; a phone has no app, because its connection is the display. It
   * pairs with a `computer_app_setup_requests` row, named here so declining
   * either declines both, and it resolves only from that row being consumed on
   * the Mac itself for app access. Phone access may be approved by the owner
   * from any connected client.
   */

  z.strictObject({
    /** The approving Runner and its computer name when the Request was opened. */
    computerName: z.string().trim().min(1).max(160),
    expiresAt: IsoDateTimeSchema,
    kind: z.literal("browser.password-sign-in"),
    credential: z.literal("card").optional(),

    operationId: z.uuid(),
    reason: RequestReasonSchema,
    runnerId: RunnerIdSchema,
    scope: z.literal("personal"),
    permissionVersion: z.literal(6),
    site: BrowserSiteSchema,
  }),
  z
    .strictObject({
      access: z.enum(["read", "read-write"]),
      app: z.strictObject(computerAppIdentityShape).nullable(),
      /**
       * A Windows or Linux app, with `app: null`. `macos-app` is the stable id of desktop
       * computer use on every OS; a Mac app's request never carries this field.
       */
      desktopApp: PortableDesktopAppIdentitySchema.optional(),
      definitionId: z.union([z.literal("macos-app"), PhoneDisplayDefinitionIdSchema]),
      kind: z.literal("computer.app.access"),
      reason: RequestReasonSchema,
      deviceId: DeviceIdSchema,
      setupRequestId: z.uuid(),
    })
    .superRefine((payload, context) => {
      const namesApp = payload.app !== null || payload.desktopApp !== undefined;
      if (
        !splitDesktopAppSlotValid(payload) ||
        namesApp === isPhoneDisplayDefinitionId(payload.definitionId)
      ) {
        context.addIssue({
          code: "custom",
          message: "A desktop app access request names one app; a phone access request names none",
          path: ["app"],
        });
      }
    }),
  z.strictObject({
    kind: z.literal("device.access"),
    machineId: DeviceIdSchema,
    machineName: z.string().trim().min(1).max(160),
    /** The capability the device reports and the person may allow: browser, apps, files or commands. */
    access: DeviceCapabilitySwitchSchema,
    reason: RequestReasonSchema,
  }),
  /**
   * An agent asked the person something with `ask_person`. Its questions are
   * the form's fields; the answer wakes the task that asked, however late.
   */
  z.strictObject({ kind: z.literal("person.question") }),
  z.strictObject({
    kind: z.literal("plugin.account"),
    plugin: RequestIdentifierSchema,
    requirement: RequestIdentifierSchema,
    scope: z.enum(["app", "user"]),
    consent: PluginAccountConsentSchema,
  }),
  z.strictObject({
    kind: z.literal("plugin.approval"),
    executionId: RequestIdentifierSchema,
    interactionId: RequestIdentifierSchema,
  }),
  z.strictObject({
    kind: z.literal("plugin.input"),
    executionId: RequestIdentifierSchema,
    interactionId: RequestIdentifierSchema,
  }),
] as const;
const canonicalRequestPayloadSchema = z.discriminatedUnion("kind", requestPayloadVariants);
export const LegacyComputerAppAccessPayloadSchema = z
  .strictObject({ ...requestPayloadVariants[7].shape, runnerId: RunnerIdSchema })
  .omit({ deviceId: true });
function normalizeLegacyComputerAccess(value: unknown) {
  const legacy = LegacyComputerAppAccessPayloadSchema.safeParse(value);
  if (!legacy.success) return value;
  const { runnerId, ...payload } = legacy.data;
  return { ...payload, deviceId: DeviceIdSchema.parse(runnerId) };
}
export const RequestPayloadSchema = z.preprocess(
  normalizeLegacyComputerAccess,
  canonicalRequestPayloadSchema,
);
const canonicalRequestPayloadViewSchema = z.discriminatedUnion("kind", [
  z.object(requestPayloadVariants[0].shape),
  z.object(requestPayloadVariants[1].shape),
  z.object({
    ...requestPayloadVariants[2].shape,
    suggestion: BrowserAccessSuggestionViewSchema,
  }),
  z.object(requestPayloadVariants[3].shape),
  z.object(requestPayloadVariants[4].shape),
  z.object(requestPayloadVariants[5].shape),
  z.object(requestPayloadVariants[6].shape),
  z.object({
    ...requestPayloadVariants[7].shape,
    app: z.object(computerAppIdentityShape).nullable(),
    desktopApp: PortableDesktopAppIdentityViewSchema.optional(),
  }),
  z.object(requestPayloadVariants[8].shape),
  z.object(requestPayloadVariants[9].shape),
  z.object({
    ...requestPayloadVariants[10].shape,
    consent: PluginAccountConsentViewSchema,
  }),
  z.object(requestPayloadVariants[11].shape),
  z.object(requestPayloadVariants[12].shape),
]);
const RequestPayloadViewSchema = z.preprocess(
  normalizeLegacyComputerAccess,
  canonicalRequestPayloadViewSchema,
);
export type RequestPayload = z.infer<typeof RequestPayloadSchema>;

export const RequestSettlementModeSchema = z.enum([
  "owner-tap",
  "owner-on-device",
  "device-report",
  "account-link",
  "vault",
  "engine-live",
]);
export type RequestSettlementMode = z.infer<typeof RequestSettlementModeSchema>;

export const RequestExternalActionSchema = z.object({
  kind: z.enum([
    "open-url",
    // Only a released Home still sends these two, with `pane`: nothing offers them now.
    "open-system-settings",
    "restart-app",
    "sign-in-engine",
    "connect-plugin",
    "add-device",
  ]),
  label: z.string().min(1).max(160),
  url: z.string().max(2_048).optional(),
  pane: z.string().max(120).optional(),
  targetId: z.string().max(255).optional(),
});
export type RequestExternalAction = z.infer<typeof RequestExternalActionSchema>;

/**
 * Unified settlement descriptor governing how a Request settles and where it can be completed.
 * Clients branch on `(presentation, settlement)` rather than switching on per-kind UI screens.
 */
export const RequestSettlementSchema = z.object({
  mode: RequestSettlementModeSchema,
  subjectKind: z.enum(["device-needs", "home-auth", "sign-in"]).optional(),
  deviceId: DeviceIdSchema.nullable().optional(),
  deviceName: z.string().min(1).max(120).nullable().optional(),
  needs: z.array(DeviceNeedSchema).max(16).optional(),
  needsKey: z.string().min(1).max(512).optional(),
  harnessId: z.string().min(1).max(120).nullable().optional(),
  harnessInstanceId: z.string().min(1).max(120).nullable().optional(),
  authReason: z.enum(["signed-out", "usage-limit"]).optional(),
  sourceRunId: RunIdSchema.nullable().optional(),
  fallbackHarnesses: z
    .array(
      z.object({
        harnessId: z.string().min(1).max(120),
        harnessInstanceId: z.string().min(1).max(120),
        label: z.string().min(1).max(160),
      }),
    )
    .max(12)
    .optional(),
  stepUp: z.boolean().optional(),
  expiresAt: IsoDateTimeSchema.nullable().optional(),
  /**
   * When the Home continues a task its usage limit paused, by the account's reading of the reset.
   * Absent until a reading dates the reset; the time every client says is this one.
   */
  resumesAt: IsoDateTimeSchema.optional(),
  externalAction: RequestExternalActionSchema.optional(),
});
export type RequestSettlement = z.infer<typeof RequestSettlementSchema>;

export const RequestSettlementProvenanceSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  deviceLabel: z.string().min(1).max(200),
});
export type RequestSettlementProvenance = z.infer<typeof RequestSettlementProvenanceSchema>;

export const RequestAgentAnswererSchema = z.strictObject({
  kind: z.literal("agent"),
  runId: RunIdSchema,
  threadId: ThreadIdSchema,
  title: z.string().min(1).max(240),
});

export const RequestAnswererViewSchema = z.union([
  z.object({ deviceLabel: RequestSettlementProvenanceSchema.shape.deviceLabel }),
  z.object(RequestAgentAnswererSchema.shape),
]);

/**
 * A Home command an agent proposed, in its parts: what changes in the Home's own words, what it
 * gives to whom when it widens something, the command as proposed (never a value only the person
 * types), who proposed it, and the agent's own reason, kept apart. A client that knows it shows
 * the change and the screen that performs it; one that does not shows the Request's form.
 */
/**
 * The person's answers to a command Request on its form field (`decision`), besides Approve:
 * a no, or, for a command only the person can do (one that carries a value only they type),
 * that they did it themselves on its own screen. Either settles the Request as declined: the
 * proposal itself never runs.
 */
export const commandRequestAnswers = {
  field: "decision",
  decline: "decline",
  /** The person's statement that they did it: nothing claims it happened. */
  doneMyself: "done-myself",
  /** Written by the Home alone, when the person's own command did what was asked. */
  doneByPerson: "done-by-person",
} as const;

export const commandRequestOutcomeSchema = z.discriminatedUnion("status", [
  /** The person approved it and it is running. */
  z.object({ status: z.literal("running") }),
  z.object({ status: z.literal("done"), result: z.json().optional() }),
  /** The Home has evidence the requested change did not happen. */
  z.object({
    status: z.literal("failed"),
    code: z.string().max(100),
    message: z.string().max(2_000),
    result: z.json().optional(),
  }),
  /** It may have happened; the Home does not know and never runs it again. */
  z.object({
    status: z.literal("unknown"),
    /** Evidence of incomplete work. The outer status keeps older clients from treating it as done. */
    progress: z
      .object({
        kind: z.enum(["partial", "pending", "unconfirmed"]),
        message: z.string().max(2_000),
      })
      .optional(),
  }),
]);
export const CommandRequestPartSchema = z.object({
  type: z.string().min(1).max(100),
  family: z.string().min(1).max(40),
  /** The class of the face the person is asked about (`widen-other`, `approve`, …). */
  face: z.string().min(1).max(40),
  /** The card's title: the Home's sentence first, whole; then who asked, cut to fit. */
  summary: z.string().min(1).max(requestTitleMaxLength),
  /** The change in the Home's own words alone, as every rewrite of the card begins. */
  sentence: z.string().min(1).max(requestTitleMaxLength).optional(),
  /** What it gives to whom, when it widens something; null when it does not. */
  gives: z.string().max(1_000).nullable(),
  /** Everyone else who can use the thing once it is allowed, as the person knows them. */
  alsoCovers: z.array(z.string().min(1).max(200)).max(201).optional(),
  /** The command as proposed, without its key and without anything only the person types. */
  command: RequestJsonObjectSchema,
  /**
   * Arguments the Home added to `command` so the card shows, and the approval acts on, exactly
   * what it will (a tab group's members): never read back to the agent as what it sent.
   */
  homeAdded: z.array(z.string().min(1).max(64)).max(8).optional(),
  /** Inputs supplied on the person’s own screen. Nonempty disables approval on every client. */
  secretPaths: z.array(z.string().min(1).max(200)).max(8),
  governs: z.object({
    kind: z.string().min(1).max(40),
    id: z.string().max(512).nullable(),
    ids: z.array(z.string().max(512)).max(100).optional(),
    task: z.string().max(512).optional(),
    mode: z.string().max(40).optional(),
  }),
  /** One open ask per proposer and thing: the proposer and what is governed, as a digest. */
  askKey: z.string().regex(/^[0-9a-f]{64}$/u),
  /** The arguments as proposed, as a digest: the same ask with other arguments is a conflict. */
  argumentsDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  proposer: z.object({
    kind: z.enum(["run", "program", "connection"]),
    /** The agent as the person knows it: an engine, an automation, a connected agent's label. */
    name: z.string().min(1).max(200),
    taskTitle: z.string().max(240).nullable(),
    /** The root of its lineage: the top task of a task tree, an automation, a connection. */
    key: z.string().min(1).max(300),
    /** The connection whose lineage it works in, re-admitted when the person approves. */
    connectionId: z.string().min(1).max(300).optional(),
    /** That connection as the person named it, for a Run or automation working under it. */
    connectionName: z.string().min(1).max(200).optional(),
    /** That connection's grant revision when it asked: a narrowing below it closes the ask. */
    grantRevision: z.number().int().nonnegative().optional(),
  }),
  /** The agent's own words, not checked. */
  agentReason: z.string().max(500).nullable(),
  /** Absent on released cards, which continue their task on settlement. */
  resumeTask: z.literal(false).optional(),
  /** For a new pairing or link, count evidence from before the initial read.
   * An existing link cannot by itself prove that the person reviewed this ask. */
  observeSince: z.number().nonnegative().optional(),
  /**
   * What the Home knows beside a proposed value (`command-review` in the protocol), by the value's
   * path: what an id names and what the value is now. Never a value itself: every value the
   * person approves is read from `command`, whole.
   */
  notes: z
    .array(
      z.object({
        path: z.string().min(1).max(400),
        name: z.string().min(1).max(240).optional(),
        current: z.string().min(1).max(16_000).optional(),
      }),
    )
    .max(200)
    .optional(),
  /** The screen that performs it, filled in; null where only this card can. */
  editor: z.object({ screen: z.string().min(1).max(60) }).nullable(),
  outcome: commandRequestOutcomeSchema.optional(),
  /** What the Home ran when the person approved: the stored proposal, exactly. */
  approved: z.object({ command: RequestJsonObjectSchema }).optional(),
  /** The approving call's own key: the same approval again answers with its outcome. */
  approvalKey: z.string().min(1).max(200).optional(),
});
export type CommandRequestPart = z.infer<typeof CommandRequestPartSchema>;

/**
 * What became of a command Request, as an agent may read it: a status and nothing the Home
 * looked up. `person-says-done` is the person's statement; `done-by-person` is the Home's own
 * record that the person's command did what was asked.
 */
/** Where a command Request stands, value-free: the one status every agent surface reads. */
export const CommandAgentStatusSchema = z.enum([
  "pending",
  "approved-running",
  "approved-done",
  "approved-failed",
  "approved-unknown",
  "declined",
  "person-says-done",
  "done-by-person",
  "closed",
]);
export type CommandAgentStatus = z.infer<typeof CommandAgentStatusSchema>;

export function commandAgentStatus(request: {
  readonly status: string;
  readonly response?: RequestResponse | null | undefined;
  readonly command?: { readonly outcome?: CommandRequestOutcome | undefined } | null | undefined;
}): CommandAgentStatus {
  const answers =
    request.response?.kind === "form" ? Object.values(request.response.answers).flat() : [];
  if (request.status === "pending") return "pending";
  if (answers.includes(commandRequestAnswers.doneByPerson)) return "done-by-person";
  if (request.status === "declined")
    return answers.includes(commandRequestAnswers.doneMyself) ? "person-says-done" : "declined";
  if (request.status !== "fulfilled") return "closed";
  switch (request.command?.outcome?.status) {
    case "done":
      return "approved-done";
    case "failed":
      return "approved-failed";
    case "unknown":
      return "approved-unknown";
    default:
      return "approved-running";
  }
}
export type CommandRequestOutcome = z.infer<typeof commandRequestOutcomeSchema>;

// The proposer needs the published build and the selection it replaces to ask for a switch.
const sharedBuild = z.object({
  buildId: z
    .string()
    .regex(/^uib_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
  platform: z.enum(["web", "mobile"]),
});

// Share only the facts the proposer needs, never instructions or diagnostics.
const sharedCommandResults = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ui.publish"),
    build: sharedBuild.extend({ replaces: sharedBuild.shape.buildId.nullable() }),
  }),
  z.object({
    type: z.literal("plugins.install"),
    result: z.object({ status: z.literal("installed"), pluginId: z.string().min(1).max(200) }),
  }),
  // The version an approved publish or server install made, so the proposer can verify it.
  z.object({
    type: z.literal("plugins.publish"),
    pluginId: z.string().min(1).max(200),
    version: z.number().int().positive(),
  }),
  z.object({ type: z.literal("plugins.server.install"), version: z.number().int().positive() }),
  z.object({ type: z.literal("plugins.share.revoke"), revoked: z.number().int().min(0) }),
  z.object({
    type: z.literal("harness.install"),
    install: z.object({ status: z.literal("installing") }),
  }),
  z.object({
    type: z.literal("harness.update"),
    installation: z.object({ update: z.literal("updating") }),
  }),
]);

export function approvedCommandResult(type: string, result: unknown) {
  const shared = sharedCommandResults.safeParse(result).data;
  return shared?.type === type ? shared : { type };
}

/** Keep the same result boundary on replay, held calls and explicit Request
 * reads, including receipts saved before a connection's grant changed. */
export function commandAgentReceipt(
  type: string,
  outcome: CommandRequestOutcome,
  grantBound: boolean,
): CommandRequestOutcome {
  return grantBound && outcome.status === "done" && outcome.result !== undefined
    ? { status: "done", result: approvedCommandResult(type, outcome.result) }
    : outcome;
}

/** These commands ask a Runner to start work. A successful dispatch proves
 * acceptance only. Read the driver for its current installation state. */
export function commandStartedWork(type: string): string | undefined {
  if (type === "harness.install") return "Installation started.";
  if (type === "harness.update") return "Update started.";
  return undefined;
}

/** The words for a failure the command itself confirmed, as shown on the approved Request. */
export function commandRequestReportedFailure(
  outcome: CommandRequestOutcome | undefined,
): string | undefined {
  if (outcome?.status !== "failed" || outcome.result === undefined) return undefined;
  return `You approved this, but ${outcome.message[0]?.toLowerCase() ?? ""}${outcome.message.slice(1)}`;
}

const requestBaseShape = {
  settlementProvenance: z
    .union([
      RequestSettlementProvenanceSchema.extend({
        sessionId: RequestSettlementProvenanceSchema.shape.sessionId.optional(),
      }),
      RequestAgentAnswererSchema,
    ])
    .nullable()
    .optional(),
  callId: RequestIdentifierSchema,
  createdAt: IsoDateTimeSchema,
  id: RequestIdSchema,
  kind: RequestKindSchema,
  mode: RequestModeSchema,
  /**
   * A Request originates from exactly one of: an agent Run, a Trigger Occurrence (which produces
   * no Run row at all), a Watch activation, a connected agent working directly, or the Home. Each
   * column is therefore nullable and `validateRequestInvariants` carries the invariant instead;
   * `requestOrigin` reads them.
   */
  originatingOccurrenceId: TriggerOccurrenceIdSchema.nullable(),
  originatingWatchActivationId: TriggerWatchActivationIdSchema.nullable().optional(),
  /** A connected agent, for a Request about its direct work: it has no task. */
  originatingConnectionId: AgentConnectionIdSchema.nullable().optional(),
  /** Home-originated Request key (e.g. signed-out AI, usage limit, Home Mac permission). */
  originatingHomeKey: z.string().min(1).max(255).nullable().optional(),
  /** Unified settlement descriptor governing how this Request settles. */
  settlement: RequestSettlementSchema.optional(),
  /**
   * A connected agent's direct operation this Request decides, in its parts: the Home's
   * summary, the exact calls and the agent's own reason, kept apart.
   */
  agentOperation: z
    .object({
      operationId: AgentOperationIdSchema,
      connectionId: z.string().min(1).max(255),
      summary: z.string().max(requestTextMaxLength),
      calls: z.string().max(requestTextMaxLength),
      agentReason: z.string().max(2_000).nullable(),
      target: AgentOperationTargetViewSchema,
      /** The form field the person answers it on: `allow` or `deny`. */
      decisionFieldId: RequestIdentifierSchema,
      /** It reached the end of its lifetime unanswered, rather than being no longer needed. */
      expired: z.boolean().optional(),
    })
    .optional(),
  /** A Home command an agent proposed, which the person approves on its screen or declines. */
  command: CommandRequestPartSchema.optional(),
  /** The subagent of the originating Run that asked; absent for the Run's own agent. */
  originatingNodeId: ExecutionNodeIdSchema.optional(),
  originatingRunId: RunIdSchema.nullable(),
  /**
   * The task it was asked in: always for a Run, an Occurrence or a Watch; never for a connected
   * agent; for the Home, when it asks inside a task (an engine's sign-in) and not otherwise (a
   * plugin schedule's approval).
   */
  originatingThreadId: ThreadIdSchema.nullable(),
  payload: RequestPayloadSchema,
  presentation: RequestPresentationSchema,
  requestedBy: UserIdSchema,
  requiredActor: RequestRequiredActorSchema,
} as const;
const requestViewBaseShape = {
  ...requestBaseShape,
  settlementProvenance: RequestAnswererViewSchema.nullable().optional(),
  payload: RequestPayloadViewSchema,
  presentation: RequestPresentationViewSchema,
} as const;

function validateRequestInvariants(
  request: {
    readonly kind: RequestKind;
    readonly mode: RequestMode;
    readonly originatingOccurrenceId: string | null;
    readonly originatingWatchActivationId?: string | null | undefined;
    readonly originatingConnectionId?: string | null | undefined;
    readonly originatingHomeKey?: string | null | undefined;
    readonly originatingRunId: string | null;
    readonly originatingThreadId: string | null;
    readonly payload: RequestPayload;
    readonly resolvedBy?: UserId | null;
    readonly status?: string;
    readonly settlementProvenance?: unknown;
    readonly originatingNodeId?: ExecutionNodeId | undefined;
    readonly presentation: RequestPresentation;
  },
  context: z.RefinementCtx,
): void {
  if (request.status === "fulfilled" || request.status === "declined") {
    const answerer = RequestAgentAnswererSchema.safeParse(request.settlementProvenance);
    const agent = answerer.success;
    if (
      (request.resolvedBy === null) !== agent ||
      (agent &&
        (!requestIsAgentAnswerable(request) || answerer.data.runId === request.originatingRunId))
    ) {
      context.addIssue({
        code: "custom",
        message: "An agent answer names its Run, never a person",
      });
    }
  }
  if (
    [
      request.originatingRunId,
      request.originatingOccurrenceId,
      request.originatingWatchActivationId,
      request.originatingConnectionId,
      request.originatingHomeKey,
    ].filter((id) => id != null).length !== 1
  ) {
    context.addIssue({
      code: "custom",
      message:
        "A Request originates from exactly one of a Run, a Trigger Occurrence, a Watch activation, a connected agent, or the Home",
      path: ["originatingRunId"],
    });
  }
  // A connected agent's direct work has no task; a Run's, an Occurrence's and a Watch's always
  // has one. Only the Home may ask with or without one.
  if (request.originatingConnectionId != null && request.originatingThreadId !== null) {
    context.addIssue({
      code: "custom",
      message: "A connected agent's Request has no task",
      path: ["originatingThreadId"],
    });
  }
  if (
    request.originatingThreadId === null &&
    request.originatingConnectionId == null &&
    request.originatingHomeKey == null
  ) {
    context.addIssue({
      code: "custom",
      message: "A Run's, a Trigger Occurrence's and a Watch's Request is asked in a task",
      path: ["originatingThreadId"],
    });
  }
  // A live Request is answered back into the process that opened it, and only a
  // Run has one; a Trigger Occurrence can only originate durable Requests.
  if (request.mode === "live" && request.originatingRunId === null) {
    context.addIssue({
      code: "custom",
      message: "A live Request must originate from a Run",
      path: ["originatingRunId"],
    });
  }
  if (request.payload.kind !== request.kind) {
    context.addIssue({
      code: "custom",
      message: "Request payload kind must match the Request kind",
      path: ["payload", "kind"],
    });
  }
  if (
    request.payload.kind === "integration.access" &&
    (request.payload.installationId === null) === (request.payload.manifest === null)
  ) {
    context.addIssue({
      code: "custom",
      message:
        "An access Request targets exactly one installed app or server, or one device app to install",
      path: ["payload", "installationId"],
    });
  }
  const expectedMode = request.kind.startsWith("harness.") ? "live" : "durable";
  if (request.mode !== expectedMode) {
    context.addIssue({
      code: "custom",
      message: `${request.kind} Requests must use ${expectedMode} mode`,
      path: ["mode"],
    });
  }
}

export const PendingRequestSchema = z
  .strictObject({
    ...requestBaseShape,
    cancellationReason: z.null(),
    resolvedAt: z.null(),
    resolvedBy: z.null(),
    response: z.null(),
    status: z.literal("pending"),
  })
  .superRefine(validateRequestInvariants);
export const PendingRequestViewSchema = z
  .object({
    ...requestViewBaseShape,
    cancellationReason: z.null(),
    resolvedAt: z.null(),
    resolvedBy: z.null(),
    response: z.null(),
    status: z.literal("pending"),
  })
  .superRefine(validateRequestInvariants);
export type PendingRequest = z.infer<typeof PendingRequestSchema>;

export const FulfilledRequestSchema = z
  .strictObject({
    ...requestBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema.nullable(),
    response: RequestResponseSchema,
    status: z.literal("fulfilled"),
  })
  .superRefine(validateRequestInvariants);
const FulfilledRequestViewSchema = z
  .object({
    ...requestViewBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema.nullable(),
    response: RequestResponseViewSchema,
    status: z.literal("fulfilled"),
  })
  .superRefine(validateRequestInvariants);

export const DeclinedRequestSchema = z
  .strictObject({
    ...requestBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema.nullable(),
    response: RequestResponseSchema,
    status: z.literal("declined"),
  })
  .superRefine(validateRequestInvariants);
const DeclinedRequestViewSchema = z
  .object({
    ...requestViewBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema.nullable(),
    response: RequestResponseViewSchema,
    status: z.literal("declined"),
  })
  .superRefine(validateRequestInvariants);

export const WithdrawnRequestSchema = z
  .strictObject({
    ...requestBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema,
    response: z.null(),
    status: z.literal("withdrawn"),
  })
  .superRefine(validateRequestInvariants);
const WithdrawnRequestViewSchema = z
  .object({
    ...requestViewBaseShape,
    cancellationReason: z.null(),
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: UserIdSchema,
    response: z.null(),
    status: z.literal("withdrawn"),
  })
  .superRefine(validateRequestInvariants);

export const CancelledRequestSchema = z
  .strictObject({
    ...requestBaseShape,
    cancellationReason: RequestCancellationReasonSchema,
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: z.null(),
    response: z.null(),
    status: z.literal("cancelled"),
  })
  .superRefine(validateRequestInvariants);
const CancelledRequestViewSchema = z
  .object({
    ...requestViewBaseShape,
    cancellationReason: RequestCancellationReasonSchema,
    resolvedAt: IsoDateTimeSchema,
    resolvedBy: z.null(),
    response: z.null(),
    status: z.literal("cancelled"),
  })
  .superRefine(validateRequestInvariants);

export const ResolvedRequestSchema = z.union([
  FulfilledRequestSchema,
  DeclinedRequestSchema,
  WithdrawnRequestSchema,
]);

export const TerminalRequestSchema = z.union([ResolvedRequestSchema, CancelledRequestSchema]);

export const RequestSchema = z.union([PendingRequestSchema, TerminalRequestSchema]);
export const RequestViewSchema = z.union([
  PendingRequestViewSchema,
  FulfilledRequestViewSchema,
  DeclinedRequestViewSchema,
  WithdrawnRequestViewSchema,
  CancelledRequestViewSchema,
]);
export type Request = z.infer<typeof RequestSchema>;

/** One piece of handed-out work a pending Request is holding up. */
export const HeldAssignmentSchema = z.object({
  id: AssignmentIdSchema,
  parentThreadId: ThreadIdSchema,
  workerThread: z.object({
    id: ThreadIdSchema,
    title: z.string().trim().min(1).max(240),
  }),
});
export type HeldAssignment = z.infer<typeof HeldAssignmentSchema>;

const waitingRequestAssignments = z
  .array(HeldAssignmentSchema)
  // Every Assignment above a Run's own was handed out inside the same causal
  // chain, so the chain's delegation budget bounds how far this can reach.
  .max(causalChainMaxDelegations);

/**
 * A pending Request its reader is the one to answer, with the work it holds
 * up: the Assignment whose Run asked it, then each Assignment that handed that
 * work out, innermost first, as far as the reader may see. A Request no
 * Assignment's Run asked holds up nothing handed out.
 */
/** The subagent that asked a Request, as its Run named it. */
const subagentName = z.object({ id: ExecutionNodeIdSchema, title: z.string().min(1).max(240) });
const askingSubagent = subagentName.extend({
  /** The subagent it runs inside, when it is nested. */
  within: subagentName.nullable().optional(),
});

export const WaitingRequestPresentationSchema = z.object({
  threadId: ThreadIdSchema,
  workerThread: z.object({ id: ThreadIdSchema, title: z.string().min(1).max(240) }),
});

export const WaitingRequestSchema = z.object({
  presentation: WaitingRequestPresentationSchema.nullable().optional(),
  assignments: waitingRequestAssignments,
  /** The subagent of the Run that asked, when it was not the Run's own agent. */
  subagent: askingSubagent.nullable().default(null),
  request: PendingRequestSchema,
});
export const WaitingRequestViewSchema = z.object({
  presentation: WaitingRequestPresentationSchema.nullable().optional(),
  assignments: waitingRequestAssignments,
  subagent: askingSubagent.nullable().default(null),
  request: PendingRequestViewSchema,
});
export type WaitingRequest = z.infer<typeof WaitingRequestSchema>;

export function hasSecretRequestFields(request: Pick<Request, "presentation">): boolean {
  return (
    request.presentation.kind === "form" &&
    request.presentation.fields.some((field) => field.secret)
  );
}

export function requestIsAgentAnswerable(
  request: Pick<Request, "kind" | "presentation" | "originatingNodeId">,
): boolean {
  const ordinary: Record<RequestKind, boolean> = {
    "harness.input": true,
    "harness.approval": false,
    "browser.access": false,
    "browser.sign-in": false,
    "browser.password-sign-in": false,
    "integration.access": false,
    "machine.full-disk-access": false,
    "device.access": false,
    "computer.app.access": false,
    "plugin.account": false,
    "plugin.approval": false,
    "plugin.input": false,
    // It asks the person by name; another agent answering would be a guess.
    "person.question": false,
  };
  return ordinary[request.kind] && !request.originatingNodeId && !hasSecretRequestFields(request);
}

/** Durable events may acknowledge a secret field, but never contain its value. */
function validateResolvedRequestEvent(request: Request, context: z.RefinementCtx): void {
  if (request.presentation.kind !== "form" || request.response?.kind !== "form") return;
  const secretFieldIds = new Set(
    request.presentation.fields.filter((field) => field.secret).map((field) => field.id),
  );
  for (const fieldId of secretFieldIds) {
    if ((request.response.answers[fieldId]?.length ?? 0) > 0) {
      context.addIssue({
        code: "custom",
        message: "Request events cannot contain secret answers",
        path: ["response", "answers", fieldId],
      });
    }
  }
}

export const ResolvedRequestEventSchema = ResolvedRequestSchema.superRefine(
  validateResolvedRequestEvent,
);
export const ResolvedRequestEventViewSchema = z
  .union([FulfilledRequestViewSchema, DeclinedRequestViewSchema, WithdrawnRequestViewSchema])
  .superRefine(validateResolvedRequestEvent);

/** One unreadable Request must not hide the rest of a Host response or snapshot. */
export function readableRequestList<T>(schema: z.ZodType<T>, max: number) {
  return z
    .array(z.unknown())
    .max(max)
    .transform((items) =>
      items.flatMap((item) => {
        const result = schema.safeParse(item);
        return result.success ? [result.data] : [];
      }),
    );
}

/** The winning answerer, shared by Request cards and transcript receipts. */
export function requestSettlementLabel(
  request: Pick<Request, "status" | "settlementProvenance">,
): string | null {
  if (!request.settlementProvenance) return null;
  if ("kind" in request.settlementProvenance) {
    return request.status === "fulfilled" || request.status === "declined"
      ? `Answered by ${request.settlementProvenance.title}`
      : null;
  }
  const decision =
    request.status === "fulfilled" ? "Allowed" : request.status === "declined" ? "Declined" : null;
  return decision ? `${decision} on ${request.settlementProvenance.deviceLabel}` : null;
}

export function requestOutcomeText(request: Request): string {
  if (request.status === "pending") return "Pending";
  if (request.status === "cancelled") {
    if (request.cancellationReason === "plugin-interrupted")
      return "Cancelled · Plugin execution was interrupted";
    if (request.cancellationReason === "plugin-expired")
      return "Cancelled · Plugin request expired";
    return `Cancelled · ${request.cancellationReason}`;
  }
  if (request.status === "withdrawn") return "Withdrawn";
  if (request.command) {
    switch (commandAgentStatus(request)) {
      case "declined":
        return "You declined this. Opensteer did not run it.";
      case "approved-running":
        return "You approved this. Opensteer is still running it.";
      case "approved-done": {
        const started = commandStartedWork(request.command.type);
        if (started) return started;
        break;
      }
      case "approved-failed":
        return (
          commandRequestReportedFailure(request.command.outcome) ??
          "You approved this, but the change did not happen."
        );
      case "approved-unknown": {
        const outcome = request.command.outcome;
        return outcome?.status === "unknown" && outcome.progress
          ? outcome.progress.message
          : "You approved this. Opensteer could not confirm what happened.";
      }
    }
  }
  const settlement = requestSettlementLabel(request);
  if (settlement) return settlement;
  const prefix = request.status === "declined" ? "Declined" : "Fulfilled";
  if (request.response.kind === "choice" && request.presentation.kind === "choice") {
    const { options } = request.presentation;
    const optionId = request.response.optionId;
    const chosen = options.find((option) => option.id === optionId);
    // The one way a Request offered to decline it says nothing "Declined" does not.
    if (
      !chosen ||
      (request.status === "declined" && options.filter(requestOptionDeclines).length === 1)
    ) {
      return prefix;
    }
    return `${prefix} · ${chosen.label}`;
  }
  if (request.response.kind === "form") return `${prefix} · Answered`;
  if (request.response.kind === "external") {
    return externalDecisionLabel(request.response.value?.["decision"]) ?? prefix;
  }
  return prefix;
}

/**
 * The receipt of an externally resolved Request. Its response value carries the
 * decision, which is all the receipt says: a status beside it would repeat it.
 */
function externalDecisionLabel(decision: unknown): string | null {
  if (decision === "fulfilled") return "Allowed";
  return decision === "declined" ? "Declined" : null;
}

/**
 * Authoritative settlement descriptor for any Request (explicit `request.settlement` if
 * recorded, otherwise cleanly derived from legacy kinds so Web and Mobile use one renderer).
 */
export function deriveRequestSettlement(
  request: Pick<Request, "kind" | "mode" | "payload" | "presentation" | "settlement">,
): RequestSettlement {
  if (request.settlement) return request.settlement;
  if (request.mode === "live") return { mode: "engine-live" };
  switch (request.payload.kind) {
    case "machine.full-disk-access": {
      const { machineId: deviceId, machineName: deviceName } = request.payload;
      return {
        mode: "device-report",
        subjectKind: "device-needs",
        deviceId,
        deviceName,
        needs: [osPermissionNeed({ deviceId, deviceName }, "full-disk-access", "denied")],
      };
    }
    case "device.access": {
      const deviceId = request.payload.machineId;
      const deviceName = request.payload.machineName;
      return {
        mode: "owner-tap",
        subjectKind: "device-needs",
        deviceId,
        deviceName,
        needs: [
          {
            kind: "switch",
            deviceId,
            deviceName,
            capability: request.payload.access,
            settledOn: "any-client",
          },
        ],
      };
    }
    case "computer.app.access": {
      const deviceId = request.payload.deviceId;
      const isPhone = isPhoneDisplayDefinitionId(request.payload.definitionId);
      const desktopApp = request.payload.desktopApp;
      const deviceName = isPhone ? "Phone" : desktopApp ? "Computer" : "Mac";
      return {
        mode: isPhone ? "owner-tap" : "owner-on-device",
        subjectKind: "device-needs",
        deviceId,
        deviceName,
        needs: [
          {
            kind: "app-approval",
            deviceId,
            deviceName,
            appName:
              request.payload.app?.displayName ??
              desktopApp?.displayName ??
              request.payload.definitionId,
            bundleId: request.payload.app?.bundleId ?? null,
            ...(desktopApp ? { appKey: desktopAppKey(desktopApp) } : {}),
            definitionId: request.payload.definitionId,
            offerAlwaysAllow: !isPhone,
            settledOn: "device",
          },
        ],
      };
    }
    case "browser.password-sign-in":
      return {
        mode: "vault",
        stepUp: true,
        expiresAt: request.payload.expiresAt,
      };
    case "plugin.account": {
      const pluginName = request.presentation.plugin?.plugin.name ?? request.payload.plugin;
      return {
        mode: "account-link",
        externalAction: {
          kind: "connect-plugin",
          label: `Connect ${pluginName}`,
          targetId: request.payload.plugin,
        },
      };
    }
    default:
      return { mode: "owner-tap" };
  }
}
