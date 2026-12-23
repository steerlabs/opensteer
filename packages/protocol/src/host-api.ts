import {
  BrowserExitViewSchema,
  BrowserExitSettingSchema,
  ExitRevision,
} from "@opensteer/control-plane-protocol/browser-exit";
import { TabLocalSyncResultSchema } from "./tabs.js";
import type { HostCapability } from "@opensteer/deployment-authority";
import { PersonalInputQueueViewSchema } from "./personal-input-queue.js";
import {
  PersonalDetailSnapshotSchema,
  PersonalRequestSummarySchema,
  PersonalNetworkShellSnapshotSchema,
  FollowingWorkSchema,
  MainComputerStatusSchema,
} from "./personal-sync.js";
import {
  PersonalResourceDetailSchema,
  PersonalResourceStateSchema,
  PersonalResourceKindSchema,
  PersonalRevisionSchema,
} from "./resources.js";
import {
  TranscriptItemIdSchema,
  TranscriptItemResultSchema,
  TranscriptItemSchema,
  TranscriptOrderCursorSchema,
  TranscriptPageResultSchema,
} from "./transcript.js";
import {
  pluginOAuthCommands,
  pluginOAuthOutputs,
  PluginOAuthMethodsSchema,
  PluginOAuthStatusSchema,
} from "./plugin-oauth.js";
import { ChannelConnectionInspectionViewSchema } from "@opensteer/channel-core";
import {
  AgentGrantSchema,
  ResetPluginAccountsSchema,
  AgentCommandActivitySchema,
  AgentConnectionIdSchema,
  AgentOperationViewSchema,
  DeviceIdSchema,
  DeviceDriverGenerationSchema,
  TabIdSchema,
} from "@opensteer/core";
import { MachineListSummarySchema } from "./machines.js";
import { ProblemViewSchema, problemsLimit } from "./problems.js";
import { OwnerWindowInfoSchema } from "./computer-use.js";
import {
  TabCommandSchema,
  TabCommandResultSchema,
  TabGetInputSchema,
  TabBootstrapSchema,
} from "./tabs.js";
import {} from "./apps.js";
import { MessageOriginSchema, TabViewSchema, ThreadFolderSchema } from "@opensteer/core";
import {
  FileSearchAnswerSchema,
  FileSearchInputSchema,
  TranscriptFileOpenInputSchema,
  TranscriptFileOpenSchema,
  TranscriptFileContentInputSchema,
  TranscriptFileContentSchema,
} from "./transcript-files.js";
import { NeedsYouPageSchema } from "./needs-you.js";
import {
  CompactionSendChoiceSchema,
  IdleCompactionPolicySchema,
  IdleCompactionPolicyViewSchema,
  UsageLimitRecoveryPolicySchema,
  UsageLimitRecoveryPolicyViewSchema,
} from "@opensteer/core";
import { AutomaticModelsViewSchema } from "./automatic-models.js";
import {
  AgentConnectionAttemptSchema,
  AgentConnectionListingSchema,
  AgentConnectionSchema,
  BridgeSendersSchema,
  AgentConnectionConsentSchema,
  AgentConnectionPendingSignInSchema,
  AgentConnectionSignInCodeSchema,
} from "./agent-connections.js";
import {
  PluginsOverviewViewSchema,
  DevicesOverviewViewSchema,
  SettingsPluginEnableCommandSchema,
  SettingsPluginEnableResultSchema,
} from "./settings.js";
import { PluginCommandResultSchema, PluginCommandSchema, pluginReads } from "./plugins.js";
import { CardApprovalSchema } from "./card-use.js";
import { PasswordSignInCardViewSchema, PasswordSignInApprovalSchema } from "./password-sign-in.js";
import { ComputerUseResolvedAppSchema } from "./computer-use.js";
import {
  ChannelAccountIdSchema,
  ChannelAccountViewSchema,
  ChannelDashboardViewSchema,
  IntegrationConnectionViewSchema,
} from "@opensteer/channel-core";
import {
  PersonalRemoteAdministrationIntentSchema,
  PersonalRemoteAdministrationOperationSchema,
  PersonalRemoteAdministrationStatusSchema,
  PersonalAccountLinkStatusSchema,
  ApprovePersonalHostAccountLinkRequestSchema,
  ApprovePersonalHostAccountLinkResponseSchema,
  ConsumePersonalHostAccountLinkRequestSchema,
  PersonalRemoteAccessStatusSchema,
} from "./personal-remote-access.js";
import {
  AgentDirectoryEntryIdSchema,
  ControlPlaneAccountIdSchema,
} from "@opensteer/control-plane-protocol";
import {
  AssignmentIdSchema,
  AssignmentSummarySchema,
  AssignmentViewSchema,
  AttachmentIdSchema,
  AttachmentMediaTypeSchema,
  AttachmentNameSchema,
  AttachmentSchema,
  AuthSessionIdSchema,
  AuthSessionSummarySchema,
  AuthenticatedSessionViewSchema,
  BrowserProfileIdSchema,
  BrowserSiteSchema,
  BrowserSourceIdSchema,
  BrowserSurfaceIdSchema,
  EnvironmentIdSchema,
  ExecutionNodeIdSchema,
  ExecutionNodeViewSchema,
  AllowedModelsSchema,
  ExecutionPreferencesViewSchema,
  ExecutionSelectionSchema,
  HarnessAccentColorSchema,
  HarnessIdSchema,
  HarnessInstanceIdSchema,
  HarnessInstanceStateKindSchema,
  IdentityPasswordSchema,
  LocalPasswordRecoveryTokenSchema,
  MessageContentSchema,
  TextMessageContentSchema,
  MessageEditViewSchema,
  MessageIdSchema,
  MessageRevisionViewSchema,
  MessageViewSchema,
  ModelDefaultSchema,
  ModelIdSchema,
  ModelPreferenceEntrySchema,
  ModelSelectionSchema,
  NotificationInstallationIdSchema,
  NotificationPreviewKeyIdSchema,
  NotificationPreviewKeySchema,
  OpensteerErrorCodeSchema,
  ProviderSessionIdSchema,
  RequestIdSchema,
  RequestResponseSchema,
  RequestViewSchema,
  commandRequestOutcomeSchema,
  RunAttemptViewSchema,
  RunIdSchema,
  RunViewSchema,
  RunnerIdSchema,
  SequenceSchema,
  TaskGroupIdSchema,
  TaskGroupListSchema,
  TaskGroupNameSchema,
  TaskGroupViewSchema,
  ThreadAccessModeSchema,
  ThreadIdSchema,
  ThreadInputEditLeaseViewSchema,
  MessageExecutionSchema,
  ThreadInputViewSchema,
  ThreadVisitSchema,
  IsoDateTimeSchema,
  ThreadTitleSchema,
  ThreadViewSchema,
  TimeZoneSchema,
  QuietTaskDaysSchema,
  PersonNameSchema,
  TriggerIdSchema,
  TriggerOccurrenceIdSchema,
  WaitingRequestViewSchema,
  IconNameSchema,
  attachmentMaxBytes,
  identityPasswordMaxLength,
  readableRequestList,
  type AuthenticatedSession,
} from "@opensteer/core";
import {
  ComputerAppSetupRequestViewSchema,
  ComputerAppSetupReviewRequestViewSchema,
  ComputerUseAppApprovalSchema,
  CreateIntegrationGrantSchema,
  IntegrationAuthorizationAttemptIdSchema,
  IntegrationConnectionIdSchema,
  IntegrationConnectionSummaryViewSchema,
  IntegrationDashboardViewSchema,
  IntegrationGrantIdSchema,
  IntegrationGrantViewSchema,
  IntegrationPlatformDashboardViewSchema,
  LocalMcpSecretNameSchema,
  LocalMcpSecretValuesSchema,
  localMcpMaxSecrets,
  RequestComputerAppSetupSchema,
  SetComputerAppConnectionSchema,
  DeviceSetComputerAppConnectionSchema,
  DeviceRequestComputerAppSetupSchema,
  DeviceComputerAppSetupRequestViewSchema,
  DeviceIntegrationConnectionSummaryViewSchema,
} from "@opensteer/integration-core";
import { MAX_AUTOMATION_SECRETS } from "@opensteer/triggers/bounds";
import {
  CreateTriggerHttpBodySchema,
  TriggerOccurrenceViewSchema,
  TriggerRevisionViewSchema,
  TriggerSummaryViewSchema,
  TriggerViewSchema,
  TriggerWatchActivationViewSchema,
  TriggerWebhookAddressViewSchema,
  UpdateTriggerHttpBodySchema,
} from "@opensteer/triggers/models";
import { AutomationSecretMapSchema, AutomationSecretNameSchema } from "@opensteer/triggers/script";
import { z } from "zod";
import { UiBuildIdSchema, UiBuildSchema, UiPlatformSchema, UiStateSchema } from "./ui-builds.js";
import { ReferenceResolveInputSchema, ReferenceResolveResultSchema } from "./references.js";
import { AgentPhoneHostTargetViewSchema } from "./android-phone.js";
import { AssetUrlsInputSchema, AssetUrlsSchema } from "./assets.js";
import { AttachmentContentSchema, AttachmentReferenceInputSchema } from "./attachments.js";
import { IdentityConfigViewSchema, OwnerProfileViewSchema } from "./bootstrap.js";
import {
  BrowserSignInDecisionSchema,
  BrowserSignInOutcomeSchema,
  BrowserSourceInspectionSchema,
  BrowserSourceNameSchema,
  BrowserSourcePairingSchema,
  BrowserSourcesStateSchema,
} from "./browser-sources.js";
import {
  BrowserContextCandidateInputSchema,
  BrowserContextCandidateSchema,
  BrowserHistoryIconsInputSchema,
  BrowserHistoryIconsSchema,
  HostedHintSchema,
  HostedOpenSchema,
  HostedOpenResultSchema,
  BrowserHistoryInputSchema,
  BrowserHistorySchema,
  BrowserHistoryUrlSchema,
  BrowserProfileDeletionSchema,
  BrowserProfileNameSchema,
  BrowserProfileSchema,
  BrowserTabIconInputSchema,
  BrowserTabIconResultSchema,
  BrowserTabStillInputSchema,
  BrowserTabStillResultSchema,
  CreateBrowserProfileBodySchema,
  CreateBrowserProfileResponseSchema,
  StartHostedBrowserBodySchema,
  StartHostedBrowserResponseSchema,
  ThreadBrowserUsageSchema,
  browserUsageRunBatchSize,
} from "./browser.js";
import {
  DurableWindowCursorSchema,
  DurableWindowSchema,
  TaskPageSchema,
  ThreadMessagePageSchema,
} from "./client.js";
import { PortableDesktopAppIdentityViewSchema } from "@opensteer/integration-core/computer-app";
import {
  ComputerAppIdentitySchema,
  ComputerAppIdentityViewSchema,
  ComputerUseInstalledAppSchema,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseSessionIdSchema,
  computerUseMaxInstalledApps,
  computerUseMaxWindows,
} from "./computer-use.js";
import {
  ApprovedComputerAppSchema,
  ComputerViewCloseCommandSchema,
  ComputerViewCloseResultSchema,
  ComputerViewRenewCommandSchema,
  ComputerViewRenewResultSchema,
} from "./computer-view.js";

import {
  DeviceInitialAccessSchema,
  DevicePreparedIdentitySchema,
  DeviceRefusalContextSchema,
  DeviceSessionBindingProofSchema,
} from "./devices.js";

import { defineRpc, type RpcClient, type RpcDeclaration, type RpcHandlers } from "./rpc.js";
import { RunnerModuleNameSchema } from "./runner-identity.js";
import {
  HarnessAuthenticationStateViewSchema,
  HarnessInstallStateSchema,
  HarnessInstallationSchema,
  HarnessModelSettingsMapViewSchema,
  HarnessModelSettingsSchema,
  HarnessSourceIdSchema,
  ModelServerViewSchema,
  maxModelServers,
} from "./runner.js";
import {
  MachineAccessPolicySchema,
  ShellHistoryCursorSchema,
  ShellSessionHistoryEntrySchema,
  ShellSessionIdSchema,
  machineAccessHistoryMaxSessions,
} from "./shell.js";
import { AccessSetCommandSchema, AccessSetResultSchema, AccessViewSchema } from "./access.js";
import {
  VoiceContextInputSchema,
  VoiceEmptyResultSchema,
  VoiceRenewInputSchema,
  VoiceSayInputSchema,
  VoiceOpenInputSchema,
  VoiceOpenResultSchema,
  VoiceStartInputSchema,
  VoiceStartResultSchema,
  VoiceStopInputSchema,
} from "./voice.js";

const emptyInputSchema = z.strictObject({});
const emptyOutputSchema = z.object({});
// Keep validation of the Account reply strict. An installed client accepts additive Home fields.
const HostedOpenViewSchema = z.union(
  HostedOpenResultSchema.options.map((result) => result.strip()),
);
/** Forward tolerant at every reachable object, as every Host response is. */
const ComputerUseInstalledAppViewSchema = z.object({
  ...ComputerUseInstalledAppSchema.shape,
  identity: ComputerAppIdentityViewSchema,
});
/** A Windows or Linux computer's app, listed beside the Mac-shaped `apps` older clients read. */
const DesktopInstalledAppViewSchema = z.object({
  ...ComputerUseInstalledAppSchema.shape,
  identity: PortableDesktopAppIdentityViewSchema,
});
const idempotencyKeySchema = z.string().trim().min(1).max(255);
/** Client-generated, so a retried take is the same lease. */
const threadInputEditLeaseIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
/**
 * Who this Home's report goes to, from its operator's configuration alone: `operator`, a Cloud
 * Computer, whose health report Opensteer, which runs it, receives; `own`, the collector a
 * self-hosted Home's operator set; `none`, nothing leaves this computer.
 */
export const ProblemReportingSchema = z.object({
  destination: z.enum(["operator", "own", "none"]),
  lastSentAt: z.iso.datetime().optional(),
  lastResult: z.enum(["sent", "refused", "unreachable"]).optional(),
});
export type ProblemReporting = z.infer<typeof ProblemReportingSchema>;

export const messageRevisionsPageSize = 20;
const emailSchema = z.email().max(320);
// An interrupted native OAuth authorization rides through sign-in as its opaque
// original query string. Bounding it keeps an unauthenticated caller from
// making the Host carry an arbitrarily large one.
const oauthQuerySchema = z.string().min(1).max(32_768);
// Sign-in compares against whatever was stored, so it takes any password the
// signup rules could have produced rather than today's minimum length.
const submittedPasswordSchema = z.string().min(1).max(identityPasswordMaxLength);
const oidcProviderIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/);
// Sign-in returns the browser to where it started. Only the two destinations
// the flow can legitimately resume are accepted, so a redirect cannot be aimed
// at an arbitrary path.
const oidcReturnPathSchema = z
  .string()
  .regex(/^\/(?:$|invite\/[A-Za-z0-9_-]{24,96}$)/)
  .default("/");

/**
 * The request headers every rpc caller states its versions in. Phones, Agent
 * Phones, Runners and open windows update apart from their Host, so it serves
 * every caller whose window overlaps its own.
 */
export {
  hostApiCurrentHeader,
  hostApiVersionHeader,
  hostApiVersions,
} from "@opensteer/deployment-authority";

export const HostApiErrorSchema = z.object({
  provenance: z.enum(["transport", "host", "proxy", "protocol", "local"]).optional(),
  machineId: DeviceRefusalContextSchema.shape.machineId.optional(),
  capability: DeviceRefusalContextSchema.shape.capability.optional(),
  code: OpensteerErrorCodeSchema,
  message: z.string().min(1),
  reason: z.string().min(1).optional(),
  retryable: z.boolean(),
});

/** A missing feature is local to this call. Keep the error code readable by older apps. */
export const unsupportedHostFeature = {
  code: "not_found",
  message: "This feature isn’t available on the computer your agents run on.",
  reason: "unsupported",
  retryable: false,
} as const satisfies z.infer<typeof HostApiErrorSchema>;

const durablePageInputSchema = z.strictObject({
  before: DurableWindowCursorSchema.optional(),
  limit: z.number().int().positive().max(100).optional(),
});

/**
 * Hosts list every Request kind and ignore this. Retained as an optional field for callers that
 * still include it on Request reads.
 */
export const includeDeviceAccessRequests = { deviceAccessRequests: "include" } as const;
const deviceAccessRequestsInput = { deviceAccessRequests: z.literal("include").optional() };

const AuthSessionSummaryViewSchema = z.object(AuthSessionSummarySchema.shape);

const harnessRecordSchema = z.object({
  accentColor: HarnessAccentColorSchema.nullable().optional(),
  extraModelIds: z.array(z.string()).optional(),
  modelSettings: HarnessModelSettingsMapViewSchema.optional(),
  config: z.unknown(),
  driverKind: z.string().min(1),
  enabled: z.boolean(),
  environmentId: EnvironmentIdSchema,
  id: HarnessInstanceIdSchema,
  isDefault: z.boolean(),
  name: z.string().trim().min(1).max(120),
  runtimeRevision: z.number().int().positive(),
  sourceId: z.string().min(1).max(100),
  stateKind: HarnessInstanceStateKindSchema,
});

const harnessAuthenticationEnvelopeSchema = z.object({
  authentication: HarnessAuthenticationStateViewSchema,
  environmentStatus: z.enum(["connected", "disconnected"]),
});

const deviceConnectionViewSchema = DeviceIntegrationConnectionSummaryViewSchema.extend({
  computer: DeviceIntegrationConnectionSummaryViewSchema.shape.computer
    .unwrap()
    .unwrap()
    .extend({ runnerId: RunnerIdSchema.optional() })
    .nullable()
    .default(null),
});

const deviceSetupRequestViewSchema = DeviceComputerAppSetupRequestViewSchema.extend({
  runnerId: RunnerIdSchema.optional(),
});

export const IntegrationDashboardResponseSchema = IntegrationDashboardViewSchema.extend({
  connections: z
    .array(z.union([IntegrationConnectionSummaryViewSchema, deviceConnectionViewSchema]))
    .max(500),
});
export const ComputerAppSetupListResponseSchema = z.object({
  requests: z
    .array(z.union([ComputerAppSetupRequestViewSchema, deviceSetupRequestViewSchema]))
    .max(1_000),
});

const ThreadStartSchema = z.strictObject({
  type: z.literal("thread.start"),
  idempotencyKey: idempotencyKeySchema,
  content: MessageContentSchema,
  execution: MessageExecutionSchema.optional(),
  environmentId: EnvironmentIdSchema.optional(),
  folder: ThreadFolderSchema.optional(),
  groupId: TaskGroupIdSchema.optional(),
  parentThreadId: ThreadIdSchema.optional(),
  title: ThreadTitleSchema.optional(),
  origin: MessageOriginSchema.optional(),
});
export const AgentThreadStartSchema = ThreadStartSchema.extend({
  content: TextMessageContentSchema,
});

const ThreadSendMessageSchema = z
  .strictObject({
    content: MessageContentSchema,
    /** `auto` joins the reply under way where it can. Released apps queue, also by leaving it out. */
    delivery: z.enum(["auto", "queue", "steer"]).default("queue"),
    execution: MessageExecutionSchema.optional(),
    compaction: CompactionSendChoiceSchema.optional(),
    freshContext: z.boolean().optional(),
    idempotencyKey: idempotencyKeySchema,
    /** Sent only to a Host advertising `message-origin-v1`. */
    origin: MessageOriginSchema.optional(),
    threadId: ThreadIdSchema,
    type: z.literal("thread.sendMessage"),
    quotedMessageId: MessageIdSchema.optional(),
  })
  .refine((command) => !command.freshContext || command.delivery !== "steer", {
    message: "freshContext cannot steer a reply",
    path: ["freshContext"],
  });

// A direct agent message is text. Only people upload attachments and agents
// pass places through task delegation, where reach is checked for both tasks.
export const AgentThreadSendMessageSchema = ThreadSendMessageSchema.safeExtend({
  content: TextMessageContentSchema,
  delivery: ThreadSendMessageSchema.shape.delivery.removeDefault().default("auto"),
});

// A review is bound both to the exact immutable build and to what it replaces.
export const InterfaceChoiceSchema = z.strictObject({
  type: z.literal("ui.activate"),
  expectedActiveBuildId: UiBuildIdSchema.nullable(),
  idempotencyKey: idempotencyKeySchema,
  platform: UiPlatformSchema,
  buildId: UiBuildIdSchema.nullable().describe("Use null for the standard interface"),
});

// The Mac app can split revocation from removal. Other callers ask to unlink.
export const AccountUnlinkSchema = z.strictObject({
  idempotencyKey: idempotencyKeySchema,
  type: z.literal("personal.accountLink.unlink"),
});

export const ChromePairingSchema = z.strictObject({
  type: z.literal("browser.source.pair"),
  idempotencyKey: idempotencyKeySchema,
  /** A repair replaces this source atomically and preserves its site grants. */
  replaceSourceId: BrowserSourceIdSchema.optional(),
});

export const ChannelOwnerLinkSchema = z.strictObject({
  type: z.literal("channel.me.link"),
  idempotencyKey: idempotencyKeySchema,
  accountId: ChannelAccountIdSchema,
});

// A request names an account. The person's client chooses a current sign-in
// method for this account and connection.
export const HarnessSignInProposalSchema = z.strictObject({
  connectionSlot: z.string().min(1).max(100).optional(),
  environmentId: EnvironmentIdSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
  idempotencyKey: idempotencyKeySchema,
  type: z.literal("harness.authentication.begin"),
});

// The goal the agent may ask for. The Mac observes identity and reads the current
// assignment generation when the person completes the full command below.
export const IphoneScreenAttachProposalSchema = z.strictObject({
  type: z.literal("iphone.screen.attach"),
  idempotencyKey: idempotencyKeySchema,
  driverRunnerId: RunnerIdSchema.describe("The Mac’s selfRunnerId from opensteer_state devices."),
  target: z.strictObject({
    kind: z.literal("existing"),
    deviceId: DeviceIdSchema.describe("The existing iPhone screen’s machine ID."),
  }),
});
/**
 * What agents may do with a phone's screen once it is set up: `read-write` (view and control),
 * `read` (view only), or null (set up but off). Setup turns it on in the same step that attaches it.
 */
export const PhoneScreenAccessSchema = z.enum(["read", "read-write"]).nullable();
export type PhoneScreenAccess = z.infer<typeof PhoneScreenAccessSchema>;

/** A phone's screen identity: sha256 hex of `${deploymentId}:${platform}:${serial}`. */
export const PhoneScreenIdentityHashSchema = z.string().regex(/^[0-9a-f]{64}$/u);

/**
 * The Opensteer app on the plugged-in Android phone saying which runner it is, read over ADB
 * (only the ADB shell may ask it). The signature is Ed25519 by that runner's key over the
 * canonical JSON `["opensteer-phone-screen-v1", deploymentId, runnerId, nonce, issuedAt]`.
 */
export const PhoneScreenProofSchema = z.strictObject({
  runnerId: RunnerIdSchema,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
  issuedAt: z.iso.datetime({ offset: true }),
  /** Ed25519, base64url without padding, over `phoneScreenProofTranscriptBytes`. */
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
export type PhoneScreenProof = z.infer<typeof PhoneScreenProofSchema>;

/** Which phone the screen belongs to: a new phone, or one this Home already has. */
export const PhoneScreenTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("new") }),
  z.strictObject({ kind: z.literal("phone"), deviceId: DeviceIdSchema }),
]);
export type PhoneScreenTarget = z.infer<typeof PhoneScreenTargetSchema>;

/**
 * Screen control set up with a phone enrollment (Android): the helper that redeems it becomes the
 * phone's screen driver, never a device of its own. The Host resolves the phone when minting, and
 * checks it is still there when the helper redeems: a proof names the app's phone (it must be
 * `target`'s when that names one); an identity hash a phone already holds names that phone; a
 * phone holding another is refused as a different phone. A proof that is stale, or whose app is no
 * longer one of the person's phones, names none; one its app did not sign is refused.
 */
export const PhoneScreenEnrollmentSchema = z.strictObject({
  target: PhoneScreenTargetSchema,
  access: PhoneScreenAccessSchema,
  identityHash: PhoneScreenIdentityHashSchema.optional(),
  proof: PhoneScreenProofSchema.optional(),
});
export type PhoneScreenEnrollment = z.infer<typeof PhoneScreenEnrollmentSchema>;

/**
 * An Android screen helper already enrolled in this Home (`runnerId`) becomes the screen of
 * `target`, with `access`: setup run again on a paired helper, or a helper first paired as its
 * own phone joining the phone its Opensteer app is. `access` turns on a phone whose screen this
 * sets up; a phone whose screen is set up already keeps its access as it is. A phone it leaves
 * with no other driver is folded into `target` (its agent grants and tabs move with it). Target
 * `new`, for a helper that is already a phone of its own, keeps that phone.
 */
export const PhoneScreenAttachCommandSchema = z.strictObject({
  type: z.literal("phone.screen.attach"),
  idempotencyKey: idempotencyKeySchema,
  runnerId: RunnerIdSchema,
  target: PhoneScreenTargetSchema,
  access: PhoneScreenAccessSchema,
  identityHash: PhoneScreenIdentityHashSchema.optional(),
  proof: PhoneScreenProofSchema.optional(),
});
export type PhoneScreenAttachCommand = z.infer<typeof PhoneScreenAttachCommandSchema>;
export const PhoneScreenAttachResultSchema = z.object({
  type: z.literal("phone.screen.attach"),
  deviceId: DeviceIdSchema,
});
export type PhoneScreenAttachResult = z.infer<typeof PhoneScreenAttachResultSchema>;

/**
 * "Turn off screen control" on a phone whose Opensteer app stays, Android or iPhone: what drives
 * its screen lets go of it (an Android phone's helper is signed out; each Mac lets go of an
 * iPhone's) and its screen approval is removed. A phone with only its screen is removed instead
 * (`machine.revoke`).
 */
export const PhoneScreenDetachCommandSchema = z.strictObject({
  type: z.literal("phone.screen.detach"),
  idempotencyKey: idempotencyKeySchema,
  deviceId: DeviceIdSchema,
});
export type PhoneScreenDetachCommand = z.infer<typeof PhoneScreenDetachCommandSchema>;
export const PhoneScreenDetachResultSchema = z.object({
  type: z.literal("phone.screen.detach"),
  deviceId: DeviceIdSchema,
});
export type PhoneScreenDetachResult = z.infer<typeof PhoneScreenDetachResultSchema>;

export const IphoneScreenAttachCommandSchema = z.strictObject({
  ...IphoneScreenAttachProposalSchema.shape,
  identityHash: PhoneScreenIdentityHashSchema.optional(),
  /**
   * Agents' access to the screen, set with the attach in one step. Omitted: the attach leaves access as it is.
   */
  screen: z.strictObject({ access: PhoneScreenAccessSchema }).optional(),
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("new"), name: z.string().trim().min(1).max(120) }),
    /** This iPhone's own device (the app signed in on it): the screen becomes one of its slots. */
    z.strictObject({ kind: z.literal("phone"), deviceId: DeviceIdSchema }),
    IphoneScreenAttachProposalSchema.shape.target.extend({
      expectedGeneration: DeviceDriverGenerationSchema,
    }),
  ]),
});
export type IphoneScreenAttachCommand = z.infer<typeof IphoneScreenAttachCommandSchema>;
export const IphoneScreenDetachCommandSchema = z.strictObject({
  type: z.literal("iphone.screen.detach"),
  idempotencyKey: idempotencyKeySchema,
  deviceId: DeviceIdSchema,
  expectedGeneration: DeviceDriverGenerationSchema,
  driverRunnerId: RunnerIdSchema.optional(),
});
export type IphoneScreenDetachCommand = z.infer<typeof IphoneScreenDetachCommandSchema>;
export const IphoneScreenAttachResultSchema = z.object({
  type: z.literal("iphone.screen.attach"),
  deviceId: DeviceIdSchema,
  generation: DeviceDriverGenerationSchema,
});
export type IphoneScreenAttachResult = z.infer<typeof IphoneScreenAttachResultSchema>;
export const IphoneScreenDetachResultSchema = z.object({
  type: z.literal("iphone.screen.detach"),
  deviceId: DeviceIdSchema,
  generation: DeviceDriverGenerationSchema,
  remainingDrivers: z.number().int().min(0).optional(),
});
export type IphoneScreenDetachResult = z.infer<typeof IphoneScreenDetachResultSchema>;
export const DeviceMachineRevokeCommandSchema = z.strictObject({
  idempotencyKey: idempotencyKeySchema,
  machineId: z.string().min(1).max(512).pipe(DeviceIdSchema),
  type: z.literal("machine.revoke"),
});
export type DeviceMachineRevokeCommand = z.infer<typeof DeviceMachineRevokeCommandSchema>;
export const DeviceMachineRenameCommandSchema = z.strictObject({
  idempotencyKey: idempotencyKeySchema,
  machineId: z.string().min(1).max(512).pipe(DeviceIdSchema),
  name: z.string().trim().min(1).max(120),
  type: z.literal("machine.rename"),
});
export type DeviceMachineRenameCommand = z.infer<typeof DeviceMachineRenameCommandSchema>;
export const DeviceMachineAccessUpdateCommandSchema = z.strictObject({
  type: z.literal("machine.access.update"),
  idempotencyKey: idempotencyKeySchema,
  deviceId: DeviceIdSchema,
  expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  policy: MachineAccessPolicySchema,
  requestReview: z
    .strictObject({ requestId: RequestIdSchema, revision: PersonalRevisionSchema })
    .optional(),
});
export type DeviceMachineAccessUpdateCommand = z.infer<
  typeof DeviceMachineAccessUpdateCommandSchema
>;
export const DeviceMachineSessionBindCommandSchema = z.strictObject({
  type: z.literal("machine.session.bind"),
  idempotencyKey: idempotencyKeySchema,
  machineId: DeviceIdSchema,
  proof: DeviceSessionBindingProofSchema,
});
export type DeviceMachineSessionBindCommand = z.infer<typeof DeviceMachineSessionBindCommandSchema>;
export const DeviceMachineNoticeDismissCommandSchema = z.strictObject({
  type: z.literal("machine.notice.dismiss"),
  idempotencyKey: idempotencyKeySchema,
  machineId: DeviceIdSchema,
});
export type DeviceMachineNoticeDismissCommand = z.infer<
  typeof DeviceMachineNoticeDismissCommandSchema
>;

const AgentOperationPageSchema = z.object({
  operations: z.array(AgentOperationViewSchema).max(100),
  nextBefore: z.string().max(200).nullable(),
  /** The commands sent through the door in the same span as this page's operations, newest first. */
  commands: z.array(AgentCommandActivitySchema).max(100),
});

const otherCommandInputSchema = z.discriminatedUnion("type", [
  AccessSetCommandSchema,
  IphoneScreenAttachCommandSchema,
  IphoneScreenDetachCommandSchema,
  PhoneScreenAttachCommandSchema,
  PhoneScreenDetachCommandSchema,
  ComputerViewCloseCommandSchema,
  ComputerViewRenewCommandSchema,
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    mediaType: AttachmentMediaTypeSchema,
    name: AttachmentNameSchema,
    sizeBytes: z.number().int().nonnegative().max(attachmentMaxBytes),
    type: z.literal("attachment.upload.create"),
  }),
  z.strictObject({
    attachmentId: AttachmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("attachment.upload.discard"),
  }),

  /**
   * A person names a Thread. Nothing replaces the name afterwards, even when
   * it is the title the Thread already had. Sent only to a Host that
   * advertises `thread-titles-v1`.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    title: ThreadTitleSchema,
    type: z.literal("thread.rename"),
  }),
  /**
   * A task that stayed on another computer goes on at the main one, with its messages so far: in
   * Agent home if its folder was elsewhere, and though its last Run there was never confirmed as
   * stopped.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.continueOnMainComputer"),
  }),

  z.strictObject({
    icon: IconNameSchema.nullable(),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.icon.set"),
  }),
  ThreadSendMessageSchema.safeExtend({
    /** Retired: the model a 0.1.942 app chose at Send. Accepted and left out. */
    taskModel: z
      .strictObject({
        harnessInstanceId: HarnessInstanceIdSchema,
        modelSelection: ModelSelectionSchema.omit({ nativeModelId: true }),
      })
      .optional(),
  }),
  ThreadStartSchema,
  /** A task with no message yet, which released apps send their first message to. */
  z.strictObject({
    accessMode: ThreadAccessModeSchema.optional(),
    environmentId: EnvironmentIdSchema,
    folder: ThreadFolderSchema.optional(),
    groupId: TaskGroupIdSchema.optional(),
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    modelSelection: ModelSelectionSchema,
    parentThreadId: ThreadIdSchema.optional(),
    generateTitle: z.literal(true).optional(),
    title: ThreadTitleSchema,
    type: z.literal("thread.create"),
  }),
  z.strictObject({
    assignmentId: AssignmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("assignment.cancel"),
  }),
  z.strictObject({
    threadId: ThreadIdSchema,
    messageId: MessageIdSchema,
    expectedRunId: RunIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("thread.input.steer"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    messageId: MessageIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.cancel"),
  }),
  z.strictObject({
    /** The waiting message to stand in front of, or null for the back of the queue. */
    beforeMessageId: MessageIdSchema.nullable(),
    idempotencyKey: idempotencyKeySchema,
    messageId: MessageIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.move"),
  }),
  /**
   * Starts editing a waiting message on this device. The client names the
   * lease, so a retry is the same lease. Another device's live lease is a
   * conflict unless `takeOver`.
   */
  z.strictObject({
    leaseId: threadInputEditLeaseIdSchema,
    messageId: MessageIdSchema,
    takeOver: z.boolean(),
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.lease.take"),
  }),
  /** Extends this device's lease while the person types; a replaced lease stays replaced. */
  z.strictObject({
    leaseId: threadInputEditLeaseIdSchema,
    messageId: MessageIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.lease.renew"),
  }),
  /** Ends this device's lease, or with no `leaseId` releases whichever device holds it. */
  z.strictObject({
    leaseId: threadInputEditLeaseIdSchema.optional(),
    messageId: MessageIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.lease.release"),
  }),
  /**
   * Replaces a waiting message's content in place and ends the lease. Accepted
   * when `leaseId` is the live lease or no device holds one, and the message is
   * still at `expectedRevision` (0 when never edited). Files this person uploaded can be
   * added; places may only be kept or removed. The message keeps its own `execution`.
   */
  z.strictObject({
    content: MessageContentSchema,
    expectedRevision: z.number().int().nonnegative(),
    idempotencyKey: idempotencyKeySchema,
    leaseId: threadInputEditLeaseIdSchema.optional(),
    messageId: MessageIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.input.edit"),
  }),
  /**
   * Goes on after a stop. Without `runId`, releases a held queue. With it, continues that Run:
   * the task's latest one, stopped, failed or out of usage, with nothing waiting.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    runId: RunIdSchema.optional(),
    threadId: ThreadIdSchema,
    type: z.literal("thread.inputQueue.resume"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    runId: RunIdSchema,
    resetAt: IsoDateTimeSchema,
    autoResume: z.boolean(),
    type: z.literal("thread.limitRecovery.set"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.stop.recheck"),
  }),
  /** Ends what a task left running after its replies, and nothing else of the task. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.backgroundWork.stop"),
  }),
  z.strictObject({
    type: z.literal("thread.fork"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    messageId: MessageIdSchema,
  }),
  z.strictObject({
    type: z.literal("thread.rewind"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    messageId: MessageIdSchema,
    expectedRevision: SequenceSchema,
  }),
  z.strictObject({
    type: z.literal("thread.reminder"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    until: IsoDateTimeSchema.nullable(),
  }),
  z.strictObject({
    type: z.literal("thread.markUnread"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
  }),
  z.strictObject({
    type: z.literal("thread.visit"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    visitedAt: IsoDateTimeSchema,
  }),
  /**
   * A person puts one of their open tasks in their list: into Pinned or out of it, directly below
   * `after` in that section, or at its top when `after` is null. Nothing else ever moves a task,
   * except deleting its group (`task.group.delete`); a Done task leaves the list.
   * Sent only to a Home advertising `task-arrangement-v1`.
   */
  z.strictObject({
    type: z.literal("thread.place"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    pinned: z.boolean(),
    /**
     * A group, for a task going in none, only to a Home advertising `task-group-order-v1`; in
     * Pinned, only to one advertising `task-group-pins-v1`.
     */
    after: z.union([ThreadIdSchema, TaskGroupIdSchema, z.null()]),
    /**
     * The group it goes in, or null for none; absent keeps its group. With a group, `after` is a
     * task of that group outside Pinned. Sent only to a Home advertising `task-groups-v1`.
     */
    groupId: TaskGroupIdSchema.nullable().optional(),
  }),
  /**
   * Files a task in one of its person's groups, or in none (null); its place in the list and in
   * Pinned stay. Sent only to a Home advertising `task-groups-v1`.
   */
  z.strictObject({
    type: z.literal("thread.group.set"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    groupId: TaskGroupIdSchema.nullable(),
  }),
  /**
   * A new group at the top of its person's list; a name they already have (case and spacing
   * aside) answers with that group. Sent only to a Home advertising `task-groups-v1`.
   */
  z.strictObject({
    type: z.literal("task.group.create"),
    idempotencyKey: idempotencyKeySchema,
    name: TaskGroupNameSchema,
    /**
     * The open task the person makes it from: the group stands where that task stood, holding it.
     * A Home without `task-group-pins-v1` puts one made from a Pinned task at the list's top.
     * Sent only to a Home advertising `task-group-order-v1`.
     */
    threadId: ThreadIdSchema.optional(),
  }),
  /** Renames a group; another of its person's groups may not already have the name. */
  z.strictObject({
    type: z.literal("task.group.rename"),
    idempotencyKey: idempotencyKeySchema,
    groupId: TaskGroupIdSchema,
    name: TaskGroupNameSchema,
  }),
  /**
   * Puts a group, with its tasks, into Pinned or out of it, directly below `after` in that
   * section, or at its top when null. A Home with only `task-groups-v1` takes no task for `after`.
   */
  z.strictObject({
    type: z.literal("task.group.move"),
    idempotencyKey: idempotencyKeySchema,
    groupId: TaskGroupIdSchema,
    /**
     * Absent from an app that knows no pinned groups and shows every one in the rest of the list:
     * the group goes there. Sent only to a Home advertising `task-group-pins-v1`.
     */
    pinned: z.boolean().optional(),
    after: z.union([ThreadIdSchema, TaskGroupIdSchema, z.null()]),
  }),
  /**
   * Deletes a group. Its open tasks stay in the list where it stood, in no group; a pinned one's
   * go to the top of the rest, as they were not pinned themselves.
   */
  z.strictObject({
    type: z.literal("task.group.delete"),
    idempotencyKey: idempotencyKeySchema,
    groupId: TaskGroupIdSchema,
  }),
  // The epoch-48 personal-placement command is accepted only to return a typed
  // update-required refusal. It must never reach shared Done or receipt lookup.
  z.strictObject({
    type: z.literal("thread.done.set"),
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    done: z.boolean(),
  }),
  // Marks a task Done, which stops it and the work it handed out and refuses
  // new work until it is reopened, or reopens it. Every member sees the change.

  z.strictObject({
    type: z.literal("notification.preview.register"),
    installationId: NotificationInstallationIdSchema,
    accountId: ControlPlaneAccountIdSchema,
    keyId: NotificationPreviewKeyIdSchema,
    key: NotificationPreviewKeySchema,
  }),
  // Sent by apps from before `message-origin-v1`; accepted and ignored.
  z.strictObject({
    type: z.literal("viewer.timeZone.update"),
    idempotencyKey: idempotencyKeySchema,
    timeZone: TimeZoneSchema,
  }),
  z.strictObject({
    type: z.literal("settings.aiSetup.finish"),
    idempotencyKey: idempotencyKeySchema,
  }),
  z.strictObject({
    type: z.literal("settings.idleCompaction.set"),
    idempotencyKey: idempotencyKeySchema,
    policy: IdleCompactionPolicySchema,
  }),
  z.strictObject({
    type: z.literal("settings.usageLimitRecovery.set"),
    idempotencyKey: idempotencyKeySchema,
    policy: UsageLimitRecoveryPolicySchema,
  }),
  z.strictObject({
    type: z.literal("ui.publish"),
    fromBuildId: UiBuildIdSchema.optional(),
    idempotencyKey: idempotencyKeySchema,
    platform: UiPlatformSchema,
    path: z
      .string()
      .min(1)
      .max(4_096)
      .describe(
        "Web: build folder; mobile: a folder holding layout.json and its screens. Relative to Agent home",
      ),
    activate: z
      .boolean()
      .optional()
      .describe("Publish without switching by default. Only a direct owner action can activate."),
  }),
  InterfaceChoiceSchema.partial({ expectedActiveBuildId: true }),
  /** Starts a task that updates the custom interface: the button of an interface from before this. */
  z.strictObject({
    type: z.literal("ui.update"),
    request: z.string().trim().min(1).max(1600).optional(),
    expectedActiveBuildId: UiBuildIdSchema.optional(),
    idempotencyKey: idempotencyKeySchema,
    platform: z.literal("web"),
  }),
  // How many untouched days move the reader's tasks to Done. Needs `quiet-tasks-v1`.
  z.strictObject({
    type: z.literal("viewer.quietTasks.update"),
    idempotencyKey: idempotencyKeySchema,
    quietTaskDays: QuietTaskDaysSchema,
  }),
  // The personal owner's own name; null shows "You" and is refused while an Account owns it.
  // Sent only to Hosts whose bootstrap carries `ownerProfile`.
  z.strictObject({
    type: z.literal("viewer.name.update"),
    idempotencyKey: idempotencyKeySchema,
    name: PersonNameSchema.nullable(),
    /** `ownerProfile.version` when the person began editing. */
    expectedVersion: OwnerProfileViewSchema.shape.version,
  }),
  z.strictObject({
    /** The session a released app had the person agree to leave. Now the task goes on by itself. */
    continuation: z
      .strictObject({ expectedProviderSessionId: ProviderSessionIdSchema.nullable() })
      .optional(),
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    modelSelection: ModelSelectionSchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.execution.update"),
  }),
  z.strictObject({
    accessMode: ThreadAccessModeSchema,
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.access.update"),
  }),
  // A choice a person just made, to start their next Thread from or organize
  // their model picker. The Host folds it into the one record it keeps per
  // person, so a phone and a desktop never disagree about selections,
  // favorites, hidden models, or model limits.
  z
    .strictObject({
      accessMode: ThreadAccessModeSchema.optional(),
      idempotencyKey: idempotencyKeySchema,
      allowedModels: AllowedModelsSchema.nullable().optional(),
      defaultModel: ModelDefaultSchema.nullable().optional(),
      favorite: z
        .strictObject({
          entry: ModelPreferenceEntrySchema,
          pinned: z.boolean(),
        })
        .optional(),
      hiddenModel: z
        .strictObject({
          entry: ModelPreferenceEntrySchema,
          hidden: z.boolean(),
        })
        .optional(),
      selection: ExecutionSelectionSchema.optional(),
      type: z.literal("execution.preferences.remember"),
    })
    .refine(
      (value) =>
        value.allowedModels !== undefined ||
        value.defaultModel !== undefined ||
        value.accessMode !== undefined ||
        value.favorite !== undefined ||
        value.hiddenModel !== undefined ||
        value.selection !== undefined,
      "Choose an access mode, model limits, default model, favorite, hidden model, or execution selection",
    ),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    runId: RunIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal("run.interrupt"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    threadId: ThreadIdSchema,
    type: z.literal("thread.stop"),
  }),
  z.strictObject({
    type: z.literal("node.stop"),
    idempotencyKey: idempotencyKeySchema,
    nodeId: ExecutionNodeIdSchema,
    threadId: ThreadIdSchema,
    runId: RunIdSchema,
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    requestId: RequestIdSchema,
    response: RequestResponseSchema,
    expectedRevision: PersonalRevisionSchema.optional(),
    type: z.literal("request.respond"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    requestId: RequestIdSchema,
    /**
     * The revision of the Request the person reviewed. The Home runs the proposal it stored,
     * exactly; the approval carries no command of its own. A command that carries a value only
     * the person types is never approved this way.
     */
    expectedRevision: PersonalRevisionSchema,
    type: z.literal("request.command.approve"),
  }),
  z.strictObject({
    accentColor: HarnessAccentColorSchema.nullable().optional(),
    /** Source fields the person filled in (a base URL, a region); the driver validates them. */
    config: z.record(z.string().max(60), z.string().max(2_048)).optional(),
    driverKind: HarnessIdSchema,
    environmentId: EnvironmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(1).max(120),
    sourceId: HarnessSourceIdSchema,
    stateKind: HarnessInstanceStateKindSchema,
    type: z.literal("harness.create"),
  }),
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    nativeModelId: z.string().trim().min(1).max(255),
    settings: HarnessModelSettingsSchema.nullable(),
    type: z.literal("harness.model.configure"),
  }),
  // Models the account can run that its engine does not list, as the engine spells them.
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    modelIds: z.array(ModelIdSchema).max(64),
    type: z.literal("harness.extraModels.set"),
  }),
  z.strictObject({
    accentColor: HarnessAccentColorSchema.nullable().optional(),
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(1).max(120),
    type: z.literal("harness.rename"),
  }),
  z.strictObject({
    enabled: z.boolean(),
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.enabled.set"),
  }),
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.default.set"),
  }),
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.delete"),
  }),
  z.strictObject({
    /**
     * From an app before `automatic-engine-updates-v1`, for one engine's switch:
     * it changes the computer's automatic updates and updates nothing.
     */
    automaticUpdates: z.boolean().optional(),
    driverKind: HarnessIdSchema,
    environmentId: EnvironmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.update"),
  }),
  /**
   * One preference per computer, for every engine Opensteer can keep current by
   * itself. Only where the environment offers `can.automaticEngineUpdates`.
   */
  z.strictObject({
    enabled: z.boolean(),
    environmentId: EnvironmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.automaticUpdates.set"),
  }),
  z.strictObject({
    driverKind: HarnessIdSchema,
    environmentId: EnvironmentIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.install"),
  }),
  HarnessSignInProposalSchema.extend({ methodId: z.string().min(1).max(100) }),
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.authentication.submit"),
    value: z.string().min(1).max(16_384),
  }),
  z.strictObject({
    connectionSlot: z.string().min(1).max(100).optional(),
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.authentication.logout"),
  }),
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.authentication.cancel"),
  }),
  /**
   * Opens a pending browser sign-in that returns to the engine's own computer
   * in that computer's browser, as a tab the person finishes it in.
   */
  z.strictObject({
    environmentId: EnvironmentIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("harness.authentication.browse"),
  }),
  DeviceMachineRevokeCommandSchema,
  DeviceMachineRenameCommandSchema,
  DeviceMachineNoticeDismissCommandSchema,
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    machineId: RunnerIdSchema,
    proof: DeviceSessionBindingProofSchema,
    type: z.literal("machine.session.bind"),
  }),
  z.strictObject({
    /** The revision the editor last read; a stale one conflicts and ends nothing. */
    expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    idempotencyKey: idempotencyKeySchema,
    // Omitted fields keep the stored values.
    policy: MachineAccessPolicySchema,
    runnerId: RunnerIdSchema,
    type: z.literal("machine.access.update"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: ShellSessionIdSchema,
    type: z.literal("machine.access.session.stop"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    intent: PersonalRemoteAdministrationIntentSchema,
    type: z.literal("personal.remoteAccess.request"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    challenge: ApprovePersonalHostAccountLinkRequestSchema,
    type: z.literal("personal.accountLink.approve"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    completion: ConsumePersonalHostAccountLinkRequestSchema,
    type: z.literal("personal.accountLink.complete"),
  }),
  /** Finishes the link this computer already holds, without a fresh challenge. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("personal.accountLink.resume"),
  }),
  /**
   * Ends this Home's Account link here and at the Account, with no Remote access involved. The
   * Mac app sends it as two steps with its Account work between them: `revoke-sessions` ends the
   * Home's Remote access sessions, `remove-link` forgets the link. Without `step`, both.
   */
  AccountUnlinkSchema.extend({
    step: z.enum(["revoke-sessions", "remove-link"]).optional(),
  }),
  /**
   * Kept so older apps still parse: a Home refuses it with `conflict`, since Opensteer keeps no
   * copy in the account; Export is the person's copy. The person's own: agents never run it.
   */
  z.strictObject({ idempotencyKey: idempotencyKeySchema, type: z.literal("backup.run") }),
  /**
   * Starts moving Opensteer to another main computer: one of this Opensteer's Macs, or a Cloud
   * Computer the account bought. The person's own: agents never run it.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    target: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
      z.strictObject({
        kind: z.literal("cloud-computer"),
        computerId: z.string().min(1).max(255),
      }),
    ]),
    type: z.literal("mainComputer.change.start"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("mainComputer.restore.resume"),
    restoreId: z.string().uuid(),
  }),
  /** Stops moving Opensteer; this computer stays the main computer. Agents never run it. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("mainComputer.change.cancel"),
  }),
  /** "Not now" to moving to the Cloud Computer that is ready. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    computerId: z.string().min(1).max(200),
    type: z.literal("mainComputer.change.notNow"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    type: z.literal("connection.revoke"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    requestId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    decision: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("deny") }),
      z.strictObject({
        kind: z.literal("approve"),
        label: z.string().trim().min(1).max(120),
        accessMode: ThreadAccessModeSchema,
        verificationSnapshot: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        /** Sent by a client with the grant screen; without it the connection may do everything. */
        grant: AgentGrantSchema.optional(),
        /**
         * The code shown where the sign-in started. Required to approve: the page that started it
         * reads it itself; on any other device the person types it.
         */
        confirmationCode: AgentConnectionSignInCodeSchema.optional(),
      }),
    ]),
    type: z.literal("connection.authorize"),
  }),
  /**
   * The person chose to connect this agent (a directory id): for ten minutes, the one sign-in
   * verified as it is listed as expected. It approves nothing.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    agent: AgentDirectoryEntryIdSchema,
    type: z.literal("connection.intent.create"),
  }),
  /**
   * Creates a direct access token for a connected agent that cannot sign in with OAuth.
   * Shown once to the person who created it; never offered to any agent or Run.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    label: z.string().trim().min(1).max(120),
    accessMode: ThreadAccessModeSchema,
    grant: AgentGrantSchema,
    type: z.literal("connection.token.create"),
  }),
  /** Changes take effect on the agent's next call; a narrowing stops its live work. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    expectedRevision: z.number().int().min(1),
    label: z.string().trim().min(1).max(120).optional(),
    accessMode: ThreadAccessModeSchema.optional(),
    grant: AgentGrantSchema.optional(),
    // Older clients drop unknown per-account selections when editing another grant.
    // Only an explicit reset for a retained plugin restores all current and future accounts.
    resetPluginAccounts: ResetPluginAccountsSchema.optional(),
    type: z.literal("connection.update"),
  }),
  /** The person checked what the agent's last uncertain action did. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    type: z.literal("connection.uncertain.acknowledge"),
  }),
  /**
   * Stops a connected agent: its work now ends, its pending asks close, and every call it makes is
   * refused until the person resumes it. Stopping a stopped agent changes nothing.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    type: z.literal("agent.stop"),
  }),
  /** Lets a stopped agent work again from its next call. Resuming one not stopped changes nothing. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    type: z.literal("agent.resume"),
  }),
  /** Takes a revoked or expired connection off the list. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: AgentConnectionIdSchema,
    type: z.literal("connection.remove"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: AuthSessionIdSchema,
    type: z.literal("session.revoke"),
  }),
  z.strictObject({
    /** What the computer redeeming this token may ever advertise. */
    allowedModules: z.array(RunnerModuleNameSchema).min(1).max(5),
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(1).max(120),
    access: DeviceInitialAccessSchema.optional(),
    preparedIdentity: DevicePreparedIdentitySchema.optional(),
    /**
     * A temporary computer: it exists only while it is connected, and the Home removes it once
     * its Runner has been gone past a grace. Omitted: it stays until the person removes it.
     */
    ephemeral: z.boolean().optional(),
    type: z.literal("runner.enrollment.createLocal"),
  }),

  /**
   * A phone sharing Android's screen or iPhone data apps. The Host fixes the
   * integrations grant and pairing target; the optional iPhone profile pins
   * its phone native descriptor at redemption and authentication.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    name: z.string().trim().min(1).max(120),
    profile: z.literal("iphone").optional(),
    access: DeviceInitialAccessSchema.optional(),
    preparedIdentity: DevicePreparedIdentitySchema.optional(),
    /** Android screen control: the helper that redeems this becomes a phone's screen driver. */
    screen: PhoneScreenEnrollmentSchema.optional(),
    type: z.literal("runner.enrollment.createPhone"),
  }),
  /**
   * Makes an enrollment its owner minted unusable at once, so setup can
   * replace it without two that could both be redeemed.
   */
  z.strictObject({
    enrollmentId: z.string().min(1).max(256),
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("runner.enrollment.retire"),
  }),
  // Plugin account sign-in.
  ...pluginOAuthCommands(idempotencyKeySchema),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: z.union([SetComputerAppConnectionSchema, DeviceSetComputerAppConnectionSchema]),
    type: z.literal("integration.computer.setup.set"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: z.union([RequestComputerAppSetupSchema, DeviceRequestComputerAppSetupSchema]),
    type: z.literal("integration.computer.setup.request"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: z.strictObject({ runnerId: RunnerIdSchema, appApproval: z.literal("ask") }),
    type: z.literal("integration.computer.policy.set"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    connectionId: IntegrationConnectionIdSchema,
    type: z.literal("integration.computer.app.block"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    requestId: z.uuid(),
    type: z.literal("integration.computer.setup.cancel"),
  }),
  /** The person ends one computer-use session from its live view: it narrows, and runs now. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: ComputerUseSessionIdSchema,
    type: z.literal("integration.computer.session.stop"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    setupRequestId: z.uuid(),
    decision: z.enum(["allow", "deny"]),
    /** Allowing a server: what its owner entered for the secrets its launch declares. */
    secrets: LocalMcpSecretValuesSchema.optional(),
    type: z.literal("integration.computer.setup.respond"),
  }),
  z.strictObject({
    grantId: IntegrationGrantIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("integration.grant.revoke"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: CreateIntegrationGrantSchema,
    type: z.literal("integration.grant.create"),
  }),
  z.strictObject({
    connectionId: IntegrationConnectionIdSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("integration.disconnect"),
  }),
  z.strictObject({
    credentials: z.record(z.string(), z.string()),
    idempotencyKey: idempotencyKeySchema,
    provider: z.string().min(1),
    routingMode: z.enum(["dedicated", "shared"]),
    type: z.literal("channel.connection.create"),
  }),
  z.strictObject({
    connectionId: IntegrationConnectionIdSchema,
    credentials: z.record(z.string(), z.string()),
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("channel.connection.credentials.replace"),
  }),
  /**
   * A channel whose transport runs on one of the owner's computers — iMessage
   * through that Mac — pinned there, using its app connection. "Me" on it is
   * linked as on any account: by sending, from the owner's phone, a code
   * Opensteer shows.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    provider: z.string().min(1),
    runnerId: RunnerIdSchema,
    type: z.literal("channel.connection.computer.create"),
  }),
  /**
   * A chat: a connection reached through a chat account, for its direct messages or for one
   * named channel. Who may give it work is chosen here and never changes; "anyone" only for a
   * named channel, holding tasks and plugins only.
   */
  z.strictObject({
    accountId: ChannelAccountIdSchema,
    conversation: z
      .strictObject({
        id: z.string().trim().min(1).max(512),
        name: z.string().trim().min(1).max(160),
      })
      .nullable(),
    senders: BridgeSendersSchema,
    accessMode: ThreadAccessModeSchema,
    grant: AgentGrantSchema,
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("channel.chat.create"),
  }),
  /**
   * A code the person sends from their own account on the chat account, to link it as "me".
   * Linking another replaces the one linked before. Nothing is said in the chat.
   */
  ChannelOwnerLinkSchema,
  z.strictObject({
    connectionId: IntegrationConnectionIdSchema,
    idempotencyKey: idempotencyKeySchema,
    status: z.enum(["connected", "paused", "revoked"]),
    type: z.literal("channel.connection.status.set"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: StartHostedBrowserBodySchema,
    type: z.literal("browser.session.start"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: CreateBrowserProfileBodySchema,
    type: z.literal("browser.profile.create"),
  }),
  ChromePairingSchema,
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    name: BrowserSourceNameSchema,
    sourceId: BrowserSourceIdSchema,
    type: z.literal("browser.source.rename"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sourceId: BrowserSourceIdSchema,
    type: z.literal("browser.source.revoke"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    site: BrowserSiteSchema,
    type: z.literal("browser.site.remove"),
  }),

  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: z.string().min(1).max(128),
    sourceId: BrowserSourceIdSchema.nullable(),
    type: z.literal("browser.session.sign-in"),
    surfaceId: BrowserSurfaceIdSchema.optional(),
    url: z.string().min(1).max(2_048),
  }),
  z.strictObject({
    decision: BrowserSignInDecisionSchema,
    idempotencyKey: idempotencyKeySchema,
    requestId: RequestIdSchema,
    expectedRevision: PersonalRevisionSchema.optional(),
    type: z.literal("browser.sign-in.respond"),
  }),
  /**
   * Answers saved-login consent as its requester from any authenticated client.
   * The Host commits the broker only after the Request's durable settlement.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    requestId: RequestIdSchema,
    expectedRevision: PersonalRevisionSchema.optional(),
    type: z.literal("browser.password-sign-in.respond"),
    decision: z.union([
      z.strictObject({ kind: z.literal("decline") }),
      z.strictObject({ kind: z.literal("approve"), ...PasswordSignInApprovalSchema.shape }),
      z.strictObject({ kind: z.literal("approve-card"), ...CardApprovalSchema.shape }),
    ]),
  }),

  /** Requires the Host's `browser-profile-manage-v1` capability. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    name: BrowserProfileNameSchema,
    profileId: BrowserProfileIdSchema,
    type: z.literal("browser.profile.rename"),
  }),
  /**
   * Erases the profile's saved sign-ins and site data, revokes every grant of
   * it and closes its tabs. Requires `browser-profile-manage-v1`.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    profileId: BrowserProfileIdSchema,
    type: z.literal("browser.profile.delete"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: z.string().min(1),
    type: z.literal("browser.session.close"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("device.exit.enable"),
    browserId: z.string().min(1),
    deviceId: DeviceIdSchema,
    expectedRevision: ExitRevision,
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("device.exit.disable"),
    browserId: z.string().min(1),
    deviceId: DeviceIdSchema,
    expectedRevision: ExitRevision,
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    type: z.literal("browser.exit.set"),
    applyNow: z.literal(true).optional(),
    browserId: z.string().min(1),
    expectedVersion: ExitRevision,
    setting: BrowserExitSettingSchema,
  }),
  /**
   * The owner's Restart browser on a Cloud Computer's pooled browser: its pages and saved state
   * are discarded and it starts fresh. Sent only to a Home that reports that pooled browser;
   * every other Home refuses it.
   */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    runnerId: z.string().min(1).max(200),
    type: z.literal("browser.pool.restart"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    sessionId: z.string().min(1),
    type: z.literal("browser.session.dismiss"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    surfaceId: z.string().min(1).max(200),
    noticeId: z.string().min(1).max(200),
    type: z.literal("browser.pool.notice.seen"),
  }),
  /** Forgets one address from the person's own profile's history, and its site's icon when unused. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    profileId: BrowserProfileIdSchema,
    url: BrowserHistoryUrlSchema,
    type: z.literal("browser.history.remove"),
  }),
  /** Forgets the person's own profile's whole history and its retained icons. */
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    profileId: BrowserProfileIdSchema,
    type: z.literal("browser.history.clear"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: CreateTriggerHttpBodySchema,
    type: z.literal("trigger.create"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    input: UpdateTriggerHttpBodySchema,
    triggerId: TriggerIdSchema,
    type: z.literal("trigger.update"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    status: z.enum(["active", "paused", "archived"]),
    triggerId: TriggerIdSchema,
    type: z.literal("trigger.status.set"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    payload: z.unknown().optional(),
    triggerId: TriggerIdSchema,
    type: z.literal("trigger.run"),
  }),
  z.strictObject({
    idempotencyKey: idempotencyKeySchema,
    occurrenceId: TriggerOccurrenceIdSchema.optional(),
    triggerId: TriggerIdSchema,
    type: z.literal("trigger.cancel"),
  }),
  z
    .strictObject({
      clearAll: z.literal(true).optional(),
      idempotencyKey: idempotencyKeySchema,
      names: z.array(AutomationSecretNameSchema).min(1).max(MAX_AUTOMATION_SECRETS).optional(),
      remove: z.array(AutomationSecretNameSchema).max(MAX_AUTOMATION_SECRETS).optional(),
      set: AutomationSecretMapSchema.optional(),
      triggerId: TriggerIdSchema,
      type: z.literal("trigger.secrets.set"),
    })
    .superRefine((command, ctx) => {
      const hasNames = command.names !== undefined;
      const hasClearAll = command.clearAll === true;
      const hasPatch = command.set !== undefined || command.remove !== undefined;
      if (hasNames && (hasPatch || hasClearAll)) {
        ctx.addIssue({
          code: "custom",
          path: ["names"],
          message: "Pass either `names` (to ask the person) or a patch (`set`/`remove`), not both.",
        });
      }
      if (hasClearAll && hasPatch) {
        ctx.addIssue({
          code: "custom",
          path: ["clearAll"],
          message: "`clearAll` cannot be combined with `set` or `remove`.",
        });
      }
    }),
]);

const commandInputSchema = z.union([
  DeviceMachineAccessUpdateCommandSchema,
  ...TabCommandSchema.options,
  SettingsPluginEnableCommandSchema,
  ...PluginCommandSchema.options,
  ...otherCommandInputSchema.options,
]);

/** Every group of a person, in their order, as of the change that a command made to them. */
const taskGroupsChanged = { asOfSequence: SequenceSchema, taskGroups: TaskGroupListSchema };

const commandOutputSchema = z.discriminatedUnion("type", [
  IphoneScreenAttachResultSchema,
  IphoneScreenDetachResultSchema,
  PhoneScreenAttachResultSchema,
  PhoneScreenDetachResultSchema,
  ...TabCommandResultSchema.options,
  SettingsPluginEnableResultSchema,
  ...PluginCommandResultSchema.options,
  ComputerViewCloseResultSchema,
  ComputerViewRenewResultSchema,
  z.object({ type: z.literal("attachment.upload.create"), attachment: AttachmentSchema }),
  z.object({ type: z.literal("attachment.upload.discard") }),

  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.rename"),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.icon.set"),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.inputQueue.resume"),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.limitRecovery.set"),
  }),
  z.object({
    proven: z.boolean(),
    type: z.literal("thread.stop.recheck"),
  }),
  z.object({ type: z.literal("thread.backgroundWork.stop") }),
  z.object({ input: ThreadInputViewSchema, type: z.literal("thread.input.cancel") }),
  z.object({ type: z.literal("thread.input.move") }),
  z.object({
    lease: ThreadInputEditLeaseViewSchema,
    revision: z.number().int().nonnegative(),
    type: z.literal("thread.input.lease.take"),
  }),
  z.object({
    lease: ThreadInputEditLeaseViewSchema,
    type: z.literal("thread.input.lease.renew"),
  }),
  z.object({ type: z.literal("thread.input.lease.release") }),
  z.object({
    edit: MessageEditViewSchema,
    message: MessageViewSchema,
    type: z.literal("thread.input.edit"),
  }),
  z.object({ input: ThreadInputViewSchema, type: z.literal("thread.input.steer") }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.create"),
    wasDuplicate: z.boolean(),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    input: ThreadInputViewSchema,
    message: MessageViewSchema,
    run: RunViewSchema.nullable(),
    type: z.literal("thread.start"),
    wasDuplicate: z.boolean(),
  }),
  z.object({
    input: ThreadInputViewSchema,
    message: MessageViewSchema,
    run: RunViewSchema.nullable(),
    type: z.literal("thread.sendMessage"),
    wasDuplicate: z.boolean(),
  }),
  z.object({
    assignment: AssignmentSummarySchema,
    type: z.literal("assignment.cancel"),
    wasDuplicate: z.boolean(),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.execution.update"),
  }),
  z.object({ type: z.literal("thread.fork"), threadId: ThreadIdSchema }),
  z.object({ type: z.literal("thread.rewind"), content: MessageContentSchema }),
  z.object({ type: z.literal("thread.reminder"), threadId: ThreadIdSchema }),
  z.object({ type: z.literal("thread.markUnread"), threadId: ThreadIdSchema }),
  z.object({ type: z.literal("thread.visit"), ...ThreadVisitSchema.shape }),
  z.object({
    type: z.literal("thread.place"),
    thread: ThreadViewSchema,
    asOfSequence: SequenceSchema,
    wasDuplicate: z.boolean(),
  }),
  z.object({
    type: z.literal("thread.group.set"),
    thread: ThreadViewSchema,
    asOfSequence: SequenceSchema,
  }),
  z.object({
    type: z.literal("task.group.create"),
    group: TaskGroupViewSchema,
    ...taskGroupsChanged,
  }),
  z.object({ type: z.literal("task.group.rename"), ...taskGroupsChanged }),
  z.object({ type: z.literal("task.group.move"), ...taskGroupsChanged }),
  z.object({ type: z.literal("task.group.delete"), ...taskGroupsChanged }),
  z.object({
    type: z.literal("thread.done.set"),
    thread: ThreadViewSchema,
    asOfSequence: SequenceSchema,
    wasDuplicate: z.boolean(),
  }),

  z.object({
    type: z.literal("notification.preview.register"),
    installationId: NotificationInstallationIdSchema,
    keyId: NotificationPreviewKeyIdSchema,
    registered: z.literal(true),
  }),
  z.object({ timeZone: TimeZoneSchema, type: z.literal("viewer.timeZone.update") }),
  z.object({ type: z.literal("settings.aiSetup.finish") }),
  z.object({
    policy: IdleCompactionPolicyViewSchema,
    type: z.literal("settings.idleCompaction.set"),
  }),
  z.object({
    policy: UsageLimitRecoveryPolicyViewSchema,
    type: z.literal("settings.usageLimitRecovery.set"),
  }),
  z.object({ type: z.literal("ui.publish"), build: UiBuildSchema }),
  z.object({
    type: z.literal("ui.activate"),
    platform: UiPlatformSchema,
    active: UiBuildSchema.nullable(),
  }),
  z.object({ type: z.literal("ui.update"), platform: z.literal("web"), taskId: ThreadIdSchema }),
  z.object({ quietTaskDays: QuietTaskDaysSchema, type: z.literal("viewer.quietTasks.update") }),
  // `applied` is false when the Account already had a newer name, which `profile` then shows.
  z.object({
    applied: z.boolean(),
    profile: OwnerProfileViewSchema,
    type: z.literal("viewer.name.update"),
  }),
  z.object({
    asOfSequence: SequenceSchema,
    thread: ThreadViewSchema,
    type: z.literal("thread.access.update"),
  }),
  z.object({
    preferences: ExecutionPreferencesViewSchema,
    type: z.literal("execution.preferences.remember"),
  }),
  z.object({ type: z.literal("run.interrupt"), wasDuplicate: z.boolean() }),
  z.object({
    type: z.literal("thread.stop"),
    /** Runs whose interrupts were recorded, including those awaiting confirmation. */
    interruptedRunIds: z.array(RunIdSchema),
    /** Runs whose replacement was stopped while finalization was pending. */
    unconfirmedRunIds: z.array(RunIdSchema).optional(),
    /** At least one interrupt was pending when the receipt was recorded. */
    stopRequested: z.boolean(),
    wasDuplicate: z.boolean(),
  }),
  z.object({ type: z.literal("node.stop"), wasDuplicate: z.boolean() }),
  z.object({ type: z.literal("request.respond") }),
  z.object({
    type: z.literal("request.command.approve"),
    outcome: commandRequestOutcomeSchema,
  }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.create") }),
  z.object({ installation: HarnessInstallationSchema, type: z.literal("harness.update") }),
  z.object({ enabled: z.boolean(), type: z.literal("harness.automaticUpdates.set") }),
  z.object({ install: HarnessInstallStateSchema, type: z.literal("harness.install") }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.rename") }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.model.configure") }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.extraModels.set") }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.enabled.set") }),
  z.object({ harness: harnessRecordSchema, type: z.literal("harness.default.set") }),
  z.object({ type: z.literal("harness.delete") }),
  harnessAuthenticationEnvelopeSchema.extend({ type: z.literal("harness.authentication.begin") }),
  harnessAuthenticationEnvelopeSchema.extend({ type: z.literal("harness.authentication.submit") }),
  harnessAuthenticationEnvelopeSchema.extend({ type: z.literal("harness.authentication.logout") }),
  harnessAuthenticationEnvelopeSchema.extend({ type: z.literal("harness.authentication.cancel") }),
  z.object({ tabId: TabIdSchema, type: z.literal("harness.authentication.browse") }),
  AccessSetResultSchema,
  z.object({ type: z.literal("machine.revoke") }),
  z.object({ type: z.literal("machine.rename") }),
  z.object({ type: z.literal("machine.notice.dismiss") }),
  z.object({ type: z.literal("machine.session.bind") }),
  z.discriminatedUnion("outcome", [
    z.object({
      outcome: z.literal("updated"),
      revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      type: z.literal("machine.access.update"),
    }),
    z.object({ outcome: z.literal("conflict"), type: z.literal("machine.access.update") }),
  ]),
  z.object({ ended: z.boolean(), type: z.literal("machine.access.session.stop") }),
  z.object({
    type: z.literal("personal.remoteAccess.request"),
    operation: PersonalRemoteAdministrationOperationSchema,
  }),
  z.object({
    type: z.literal("personal.accountLink.approve"),
    proof: ApprovePersonalHostAccountLinkResponseSchema,
  }),
  z.object({
    type: z.literal("personal.accountLink.complete"),
    access: PersonalRemoteAccessStatusSchema,
  }),
  z.object({
    type: z.literal("personal.accountLink.resume"),
    access: PersonalRemoteAccessStatusSchema,
  }),
  z.object({ type: z.literal("personal.accountLink.unlink") }),
  z.object({ type: z.literal("backup.run") }),
  z.object({
    type: z.literal("mainComputer.change.start"),
    mainComputer: MainComputerStatusSchema,
  }),
  z.object({
    type: z.literal("mainComputer.change.cancel"),
    mainComputer: MainComputerStatusSchema,
  }),
  z.object({
    type: z.literal("mainComputer.change.notNow"),
    mainComputer: MainComputerStatusSchema,
  }),
  z.object({ type: z.literal("mainComputer.restore.resume") }),
  z.object({ type: z.literal("thread.continueOnMainComputer") }),
  z.object({ type: z.literal("connection.revoke") }),
  z.object({ type: z.literal("connection.update"), connection: AgentConnectionSchema }),
  z.object({ type: z.literal("connection.remove") }),
  z.object({ type: z.literal("connection.uncertain.acknowledge") }),
  /** `stopped`: this command stopped it; false when it was already stopped. */
  z.object({ stopped: z.boolean(), type: z.literal("agent.stop") }),
  /** `resumed`: this command resumed it; false when it was not stopped. */
  z.object({ resumed: z.boolean(), type: z.literal("agent.resume") }),
  z.object({
    type: z.literal("connection.authorize"),
    completionPath: z.string().startsWith("/oauth/mcp/complete?"),
  }),
  z.object({
    type: z.literal("connection.intent.create"),
    expiresAt: z.iso.datetime({ offset: true }),
  }),
  z.object({
    type: z.literal("connection.token.create"),
    connection: AgentConnectionSchema,
    token: z.string().regex(/^ost_mcp_[A-Za-z0-9_-]{43}$/),
  }),
  z.object({ type: z.literal("session.revoke") }),
  z.object({
    enrollmentId: z.string().min(1).max(256),
    expiresAt: z.iso.datetime({ offset: true }),
    token: z.string().min(32).max(4_096),
    type: z.literal("runner.enrollment.createLocal"),
  }),

  z.object({
    enrollmentId: z.string().min(1).max(256),
    expiresAt: z.iso.datetime({ offset: true }),
    pairing: AgentPhoneHostTargetViewSchema,
    token: z.string().min(32).max(4_096),
    type: z.literal("runner.enrollment.createPhone"),
  }),
  z.object({
    /**
     * Why no Runner can redeem it now: `retired` by this command, already
     * `consumed` by a Runner, or `expired` — run out, or retired before.
     */
    state: z.enum(["consumed", "expired", "retired"]),
    type: z.literal("runner.enrollment.retire"),
  }),
  z.object({
    connection: z
      .union([IntegrationConnectionSummaryViewSchema, deviceConnectionViewSchema])
      .nullable(),
    type: z.literal("integration.computer.setup.set"),
  }),
  z.object({
    request: ComputerAppSetupRequestViewSchema,
    type: z.literal("integration.computer.setup.request"),
  }),
  z.object({ type: z.literal("integration.computer.setup.cancel") }),
  z.object({ type: z.literal("integration.computer.session.stop") }),
  z.object({
    type: z.literal("integration.computer.setup.respond"),
  }),
  z.object({ type: z.literal("integration.computer.policy.set"), appApproval: z.literal("ask") }),
  z.object({ type: z.literal("integration.computer.app.block") }),
  // Plugin account sign-in.
  ...pluginOAuthOutputs,
  z.object({ type: z.literal("integration.grant.revoke") }),
  z.object({ grant: IntegrationGrantViewSchema, type: z.literal("integration.grant.create") }),
  /**
   * Revocation is best effort: the credential is always destroyed locally, and
   * `notice` says so honestly when the provider's copy outlived the disconnect.
   */
  z.object({
    notice: z.string().min(1).max(500).nullable(),
    revokedUpstream: z.boolean(),
    type: z.literal("integration.disconnect"),
  }),
  z.object({
    account: ChannelAccountViewSchema,
    connection: IntegrationConnectionViewSchema,
    type: z.literal("channel.connection.create"),
  }),
  z.object({ type: z.literal("channel.connection.credentials.replace") }),
  z.object({
    account: ChannelAccountViewSchema,
    connection: IntegrationConnectionViewSchema,
    type: z.literal("channel.connection.computer.create"),
  }),
  z.object({ connection: AgentConnectionSchema, type: z.literal("channel.chat.create") }),
  z.object({
    code: z.string().min(8).max(32),
    expiresAt: z.iso.datetime({ offset: true }),
    type: z.literal("channel.me.link"),
  }),
  z.object({ type: z.literal("channel.connection.status.set") }),
  StartHostedBrowserResponseSchema.extend({ type: z.literal("browser.session.start") }),
  CreateBrowserProfileResponseSchema.extend({ type: z.literal("browser.profile.create") }),
  z.object({ type: z.literal("browser.source.pair"), pairing: BrowserSourcePairingSchema }),
  z.object({ type: z.literal("browser.source.rename") }),
  z.object({ type: z.literal("browser.source.revoke") }),
  z.object({ type: z.literal("browser.site.remove") }),
  z.object({ type: z.literal("browser.session.sign-in"), outcome: BrowserSignInOutcomeSchema }),
  /** `outcome` is null after a decline. A pending Request stays pending on any problem. */
  z.object({
    type: z.literal("browser.sign-in.respond"),
    outcome: BrowserSignInOutcomeSchema.nullable(),
  }),
  z.object({
    type: z.literal("browser.password-sign-in.respond"),
    card: PasswordSignInCardViewSchema.optional(),
    message: z.string().max(200).optional(),
    /** How the Request ended. */
    status: z.enum(["declined", "fulfilled", "pending", "withdrawn", "cancelled"]),
  }),

  z.object({ profile: BrowserProfileSchema, type: z.literal("browser.profile.rename") }),
  z.object({
    type: z.literal("browser.profile.delete"),
    deletion: BrowserProfileDeletionSchema.optional().catch(undefined),
  }),
  z.object({ type: z.literal("browser.session.close") }),
  z.object({ type: z.literal("browser.session.dismiss") }),
  z.object({ type: z.literal("device.exit.enable") }),
  z.object({ type: z.literal("device.exit.disable") }),
  z.object({ type: z.literal("browser.exit.set") }),
  z.object({ type: z.literal("browser.pool.restart") }),
  z.object({ type: z.literal("browser.pool.notice.seen") }),
  z.object({ type: z.literal("browser.history.remove") }),
  z.object({ type: z.literal("browser.history.clear") }),
  z.object({
    revision: TriggerRevisionViewSchema,
    trigger: TriggerViewSchema,
    type: z.literal("trigger.create"),
    wasDuplicate: z.boolean(),
    webhook: z
      .object({
        scope: z.enum(["public", "local"]),
        url: z.url(),
      })
      .optional(),
  }),
  z.object({
    revision: TriggerRevisionViewSchema,
    trigger: TriggerViewSchema,
    type: z.literal("trigger.update"),
  }),
  z.object({ trigger: TriggerViewSchema, type: z.literal("trigger.status.set") }),
  z.object({ occurrence: TriggerOccurrenceViewSchema, type: z.literal("trigger.run") }),
  z.object({
    canceledOccurrenceIds: z.array(z.string().min(1)).max(100),
    type: z.literal("trigger.cancel"),
  }),
  z.object({
    secretNames: z.array(AutomationSecretNameSchema).max(MAX_AUTOMATION_SECRETS),
    type: z.literal("trigger.secrets.set"),
  }),
]);

// Keep schema implementation types out of the shared RPC registry.
const declaration = <Payload extends z.ZodType, Success extends z.ZodType>(
  method: "GET" | "POST",
  payload: Payload,
  success: Success,
  stream?: true,
): RpcDeclaration<
  z.ZodType<Payload["_zod"]["output"], Payload["_zod"]["input"]>,
  z.ZodType<Success["_zod"]["output"], Success["_zod"]["input"]>,
  typeof HostApiErrorSchema
> => ({ error: HostApiErrorSchema, method, payload, success, ...(stream ? { stream } : {}) });

// Named groups keep TypeScript declaration serialization below its size limit.
const hostApiGroup1 = defineRpc({
  /** What a Home says of itself to an app that shows another one: its name, and what waits there. */
  "attention.get": declaration(
    "POST",
    z.strictObject(deviceAccessRequestsInput),
    z.object({
      /** The Mac a personal Opensteer lives on, for a chooser naming it; older Hosts omit it. */
      homeName: z.string().trim().min(1).max(120).nullable().optional(),
      needsYou: z.number().int().nonnegative(),
      unread: z.boolean(),
    }),
  ),
  "needsYou.get": declaration(
    "POST",
    z.strictObject({
      ...deviceAccessRequestsInput,
      before: z.string().min(1).max(4096).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    NeedsYouPageSchema,
  ),
} as const);

const hostApiGroup2 = defineRpc({
  "browser.searchSuggestions.get": declaration(
    "GET",
    z.strictObject({ query: z.string().trim().min(1).max(200) }),
    z.array(z.string().min(1).max(200)).max(8),
  ),
  "browser.contextCandidate.get": declaration(
    "GET",
    BrowserContextCandidateInputSchema,
    BrowserContextCandidateSchema,
  ),
  "browser.tabIcon.get": declaration("GET", BrowserTabIconInputSchema, BrowserTabIconResultSchema),
  "browser.tabStill.get": declaration(
    "GET",
    BrowserTabStillInputSchema,
    BrowserTabStillResultSchema,
  ),
  "browser.hosted.open": declaration("POST", HostedOpenSchema, HostedOpenViewSchema),
  "browser.hosted.hint": declaration("POST", HostedHintSchema, TabLocalSyncResultSchema),
  "browser.history.get": declaration("GET", BrowserHistoryInputSchema, BrowserHistorySchema),
  "browser.history.icons.get": declaration(
    "GET",
    BrowserHistoryIconsInputSchema,
    BrowserHistoryIconsSchema,
  ),
  /**
   * Where an Android phone reaches this Deployment now, as the Host itself
   * knows it — the target `runner.enrollment.createPhone` pairs with, read
   * without minting anything. Setup compares it with the address an enrolled
   * phone holds and moves the phone when the route changed. A Personal
   * Deployment with remote access off refuses with reason
   * `personal-remote-access-off`.
   */
  "agentPhone.target.get": declaration("GET", emptyInputSchema, AgentPhoneHostTargetViewSchema),
  "attachment.get": declaration("GET", AttachmentReferenceInputSchema, AttachmentSchema),
  "attachment.upload": {
    ...declaration("POST", AttachmentReferenceInputSchema, AttachmentSchema),
    binaryRequest: true,
  },
  "attachment.content": declaration(
    "GET",
    AttachmentReferenceInputSchema,
    AttachmentContentSchema,
    true,
  ),
  "browser.password-sign-in.get": declaration(
    "POST",
    z.strictObject({ requestId: RequestIdSchema }),
    PasswordSignInCardViewSchema,
  ),
  "browser.sources.get": declaration("GET", emptyInputSchema, BrowserSourcesStateSchema),
  "browser.sources.inspect": declaration(
    "POST",
    z.strictObject({ url: z.string().min(1).max(2_048) }),
    BrowserSourceInspectionSchema,
  ),
  "auth.config": declaration("GET", emptyInputSchema, IdentityConfigViewSchema),
  "auth.native.complete": declaration(
    "POST",
    z.strictObject({ accept: z.boolean(), oauthQuery: oauthQuerySchema }),
    z.object({ url: z.url() }),
  ),
  "auth.oidc.begin": declaration(
    "POST",
    z.strictObject({
      /** Ask the provider who is signing in, even when it holds a session. */
      chooseAccount: z.literal(true).optional(),
      oauthQuery: oauthQuerySchema.optional(),
      providerId: oidcProviderIdSchema,
      returnPath: oidcReturnPathSchema,
    }),
    z.object({ redirectUrl: z.url() }),
  ),
  "auth.password.recover": declaration(
    "POST",
    z.strictObject({
      newPassword: IdentityPasswordSchema,
      token: LocalPasswordRecoveryTokenSchema,
    }),
    emptyOutputSchema,
  ),
  "auth.password.signIn": declaration(
    "POST",
    z.strictObject({
      email: emailSchema,
      oauthQuery: oauthQuerySchema.optional(),
      password: submittedPasswordSchema,
    }),
    z.object({ redirectUrl: z.url().nullable(), session: AuthenticatedSessionViewSchema }),
  ),
  "auth.password.signUp": declaration(
    "POST",
    z.strictObject({ email: emailSchema, password: IdentityPasswordSchema }),
    z.object({ session: AuthenticatedSessionViewSchema }),
  ),
  "auth.setup.claim": declaration(
    "POST",
    z.discriminatedUnion("kind", [
      z.strictObject({
        email: emailSchema,
        kind: z.literal("password"),
        password: submittedPasswordSchema,
      }),
      z.strictObject({
        kind: z.literal("local-machine-owner"),
        token: z.string().trim().min(16).max(4_096),
        /** Accepted for compatibility with older Mac clients. The Host ignores it. */
        present: z.literal(true).optional(),
      }),
    ]),
    z.object({ session: AuthenticatedSessionViewSchema }),
  ),
} as const);

const hostApiGroup3 = defineRpc({
  "auth.setup.exchange": declaration(
    "POST",
    z.strictObject({ token: z.string().trim().min(16).max(4_096) }),
    emptyOutputSchema,
  ),
  "auth.signOut": declaration("POST", emptyInputSchema, emptyOutputSchema),
  "channel.connection.check": declaration(
    "POST",
    z.strictObject({ connectionId: IntegrationConnectionIdSchema }),
    ChannelConnectionInspectionViewSchema,
  ),
  "channels.get": declaration("GET", emptyInputSchema, ChannelDashboardViewSchema),
  "connections.list": declaration(
    "GET",
    z.strictObject({ includeRevoked: z.boolean().optional() }),
    z.object({
      connections: z.array(AgentConnectionListingSchema),
      /** Present on Homes with grants. Legacy readers still see only active connections. */
      endedConnections: z.array(AgentConnectionListingSchema).optional(),
    }),
  ),
  /** A connected agent's direct operations, newest first, paged: its whole history. */
  "connections.activity": declaration(
    "GET",
    z.strictObject({
      connectionId: AgentConnectionIdSchema,
      before: z.string().min(1).max(200).optional(),
    }),
    AgentOperationPageSchema,
  ),
  "connections.authorization.get": declaration(
    "GET",
    z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
    AgentConnectionConsentSchema,
  ),
  /** Sign-ins waiting for the person, oldest first, without their codes. */
  "connections.authorizations.list": declaration(
    "GET",
    emptyInputSchema,
    z.object({ authorizations: z.array(AgentConnectionPendingSignInSchema).max(100) }),
  ),
  /** Recent failed MCP connection attempts kept in Host memory for Connect diagnostics. */
  "connections.attempts.list": declaration(
    "GET",
    z.strictObject({ since: z.iso.datetime({ offset: true }).optional() }),
    z.object({ attempts: z.array(AgentConnectionAttemptSchema).max(64) }),
  ),
  "personal.remoteAccess.get": declaration(
    "GET",
    emptyInputSchema,
    PersonalRemoteAdministrationStatusSchema,
  ),
  "personal.accountLink.get": declaration("GET", emptyInputSchema, PersonalAccountLinkStatusSchema),
  "plugins.overview.get": declaration("GET", z.strictObject({}), PluginsOverviewViewSchema),
  "access.get": declaration("GET", z.strictObject({}), AccessViewSchema),
  "devices.overview.get": declaration("GET", z.strictObject({}), DevicesOverviewViewSchema),
  "plugins.installed.list": declaration(
    "GET",
    pluginReads["plugins.installed.list"].input,
    pluginReads["plugins.installed.list"].output,
  ),
  "plugins.installed.page": declaration(
    "GET",
    pluginReads["plugins.installed.page"].input,
    pluginReads["plugins.installed.page"].output,
  ),
  "plugins.page.view": declaration(
    "GET",
    pluginReads["plugins.page.view"].input,
    pluginReads["plugins.page.view"].output,
  ),
  "plugins.call": declaration(
    "POST",
    pluginReads["plugins.call"].input,
    pluginReads["plugins.call"].output,
  ),
  "plugins.get": declaration(
    "GET",
    pluginReads["plugins.get"].input,
    pluginReads["plugins.get"].output,
  ),
  "devices.data-tools.get": declaration(
    "GET",
    pluginReads["devices.data-tools.get"].input,
    pluginReads["devices.data-tools.get"].output,
  ),
  "plugins.hosted.logs": declaration(
    "GET",
    pluginReads["plugins.hosted.logs"].input,
    pluginReads["plugins.hosted.logs"].output,
  ),
  "plugins.server.secrets.list": declaration(
    "GET",
    pluginReads["plugins.server.secrets.list"].input,
    pluginReads["plugins.server.secrets.list"].output,
  ),
  "plugins.tools.list": declaration(
    "GET",
    pluginReads["plugins.tools.list"].input,
    pluginReads["plugins.tools.list"].output,
  ),
  "plugins.skills.list": declaration(
    "GET",
    pluginReads["plugins.skills.list"].input,
    pluginReads["plugins.skills.list"].output,
  ),
  "plugins.versions.list": declaration(
    "GET",
    pluginReads["plugins.versions.list"].input,
    pluginReads["plugins.versions.list"].output,
  ),
  "plugins.catalog.list": declaration(
    "GET",
    pluginReads["plugins.catalog.list"].input,
    pluginReads["plugins.catalog.list"].output,
  ),
  "plugins.catalog.get": declaration(
    "GET",
    pluginReads["plugins.catalog.get"].input,
    pluginReads["plugins.catalog.get"].output,
  ),
  "plugins.icons.get": declaration(
    "GET",
    pluginReads["plugins.icons.get"].input,
    pluginReads["plugins.icons.get"].output,
  ),
  "plugins.accounts.list": declaration(
    "GET",
    pluginReads["plugins.accounts.list"].input,
    pluginReads["plugins.accounts.list"].output,
  ),
  "plugins.account.review": declaration(
    "GET",
    pluginReads["plugins.account.review"].input,
    pluginReads["plugins.account.review"].output,
  ),
  "plugins.schedule.runs": declaration(
    "GET",
    pluginReads["plugins.schedule.runs"].input,
    pluginReads["plugins.schedule.runs"].output,
  ),
  "plugins.workflow.runs": declaration(
    "GET",
    pluginReads["plugins.workflow.runs"].input,
    pluginReads["plugins.workflow.runs"].output,
  ),
  "plugins.webhook.setup.get": declaration(
    "GET",
    pluginReads["plugins.webhook.setup.get"].input,
    pluginReads["plugins.webhook.setup.get"].output,
  ),
  "commands.dispatch": declaration("POST", commandInputSchema, commandOutputSchema),
  "assignment.get": declaration(
    "GET",
    z.strictObject({ assignmentId: AssignmentIdSchema }),
    AssignmentViewSchema,
  ),
  "harness.authentication.get": declaration(
    "GET",
    z.strictObject({
      environmentId: EnvironmentIdSchema,
      harnessInstanceId: HarnessInstanceIdSchema,
    }),
    harnessAuthenticationEnvelopeSchema,
  ),
  /** Requires automatic-models-v1. The choices come from settings.json in Agent home. */
  "automaticModels.get": declaration("GET", z.strictObject({}), AutomaticModelsViewSchema),
  "harness.catalog.refresh": declaration(
    "POST",
    z.strictObject({
      environmentId: EnvironmentIdSchema,
      force: z.boolean().optional(),
      harnessInstanceId: HarnessInstanceIdSchema.optional(),
    }),
    emptyOutputSchema,
  ),
  /**
   * The model servers on a work location's computer, found from each server
   * app's own settings; with `address`, what the server there is.
   */
  "harness.modelServers.discover": declaration(
    "POST",
    z.strictObject({
      address: z.string().trim().min(1).max(2_048).optional(),
      environmentId: EnvironmentIdSchema,
    }),
    z.object({ servers: z.array(ModelServerViewSchema).max(maxModelServers) }),
  ),
  /**
   * A voice call on one of the person's ChatGPT accounts on that computer,
   * as one Run on the person's Voice Thread. The client's offer
   * goes to the Runner, which creates the call; audio then flows between the
   * client and the vendor only. Starting again with the same session id
   * returns the same call; a new session ends the person's other call.
   * Requires `voice-run-v1`; errors carry a `VoiceRefusalReason`.
   */
  "voice.start": declaration("POST", VoiceStartInputSchema, VoiceStartResultSchema),
  /** Creates the person's Voice Thread if needed, so it can be opened and set up before a call. */
  "voice.open": declaration("POST", VoiceOpenInputSchema, VoiceOpenResultSchema),
  /** Keeps a call alive for another lease, rechecking the person may still use it. */
  "voice.renew": declaration("POST", VoiceRenewInputSchema, VoiceEmptyResultSchema),
  /** Has the voice tell the person something once, such as a task needing them. */
  "voice.say": declaration("POST", VoiceSayInputSchema, VoiceEmptyResultSchema),
  /** Ends a call by stopping its Run. Ending one that is already over succeeds. */
  "voice.stop": declaration("POST", VoiceStopInputSchema, VoiceEmptyResultSchema),
  /** Replaces what the call's agent knows the person is looking at. */
  "voice.context": declaration("POST", VoiceContextInputSchema, VoiceEmptyResultSchema),
  // Plugin account sign-in.
  "plugin.authorization.get": declaration(
    "GET",
    z.strictObject({ attemptId: IntegrationAuthorizationAttemptIdSchema }),
    PluginOAuthStatusSchema,
  ),
  "plugin.authorization.methods": declaration(
    "GET",
    z.strictObject({ connection: z.string().min(1) }),
    PluginOAuthMethodsSchema,
  ),
  "integration.grants.list": declaration(
    "GET",
    z.strictObject({}),
    z.object({ grants: z.array(IntegrationGrantViewSchema).max(1_000) }),
  ),
  "integration.computer.policy.get": declaration(
    "GET",
    z.strictObject({ runnerId: RunnerIdSchema }),
    z.object({ appApproval: ComputerUseAppApprovalSchema }),
  ),
  "integration.computer.setup.review": declaration(
    "POST",
    z.strictObject({ setupRequestId: z.uuid() }),
    z.object({
      request: ComputerAppSetupReviewRequestViewSchema,
      app: z
        .object({ ...ComputerUseResolvedAppSchema.shape, identity: ComputerAppIdentityViewSchema })
        .nullable(),
      /** A Windows or Linux app under review, beside `app: null`; an older Host sends none. */
      desktopApp: z
        .object({
          ...ComputerUseResolvedAppSchema.shape,
          identity: PortableDesktopAppIdentityViewSchema,
        })
        .optional()
        .catch(undefined),
      /** What is being approved, as a person knows it; an older Host sends none. */
      name: z.string().min(1).max(255).optional(),
      /** Which of a server's secrets already have a value, which allowing can keep. */
      savedSecrets: z.array(LocalMcpSecretNameSchema).max(localMcpMaxSecrets).optional(),
    }),
  ),
  "integration.computer.setup.list": declaration(
    "GET",
    emptyInputSchema,
    ComputerAppSetupListResponseSchema,
  ),
  /**
   * The picker's list, asked of the Mac itself.
   *
   * It is a read of a live computer rather than of this Host's tables: only
   * that Mac knows what is installed on it, and only its owner may ask. A Mac
   * that is asleep answers the standard offline sentence as an rpc error.
   */
  /**
   * Stop a live session from any client, which is the person saying so from
   * somewhere other than the Mac's own pill. Only that Mac's owner may.
   */
} as const);

const hostApiGroup4 = defineRpc({
  "integration.computer.apps.approved": declaration(
    "GET",
    emptyInputSchema,
    z.object({ apps: z.array(ApprovedComputerAppSchema).max(500) }),
  ),
  "integration.computer.apps.installed": declaration(
    "POST",
    ComputerUseInstalledAppsParamsSchema.extend({ runnerId: RunnerIdSchema }),
    z.object({
      apps: z.array(ComputerUseInstalledAppViewSchema).max(computerUseMaxInstalledApps),
      /** A Windows or Linux computer's apps; `apps` then lists none. An older Host sends none. */
      desktopApps: z
        .array(DesktopInstalledAppViewSchema)
        .max(computerUseMaxInstalledApps)
        .optional()
        .catch(undefined),
      total: z.number().int().nonnegative(),
      unavailableReason: z.enum(["offline", "not-ready"]).optional(),
    }),
  ),
  "integration.platform.get": declaration(
    "GET",
    emptyInputSchema,
    IntegrationPlatformDashboardViewSchema,
  ),
  "integrations.get": declaration("GET", emptyInputSchema, IntegrationDashboardResponseSchema),
  "machine.access.history": declaration(
    "GET",
    z.strictObject({
      before: ShellHistoryCursorSchema.optional(),
      limit: z.number().int().min(1).max(machineAccessHistoryMaxSessions),
      runnerId: RunnerIdSchema,
    }),
    z.object({
      nextCursor: ShellHistoryCursorSchema.nullable(),
      sessions: z.array(ShellSessionHistoryEntrySchema).max(machineAccessHistoryMaxSessions),
    }),
  ),
  "requests.list": declaration(
    "GET",
    durablePageInputSchema.extend(deviceAccessRequestsInput),
    z.object({
      requests: readableRequestList(WaitingRequestViewSchema, 100),
      window: DurableWindowSchema,
      reviewedRevisions: z.record(RequestIdSchema, PersonalRevisionSchema).optional(),
      /** The shell's `counts.pendingRequestsRevision` in the cut this page was read from. */
      pendingRequestsRevision: PersonalRevisionSchema,
    }),
  ),
  /**
   * One ask of the person's, by id, whatever its status: the way to an ask with no task (a
   * connected agent's own, or the Home's), which no task's list reads.
   */
  "requests.read": declaration(
    "GET",
    z.strictObject({ requestId: RequestIdSchema }),
    z.object({
      request: RequestViewSchema,
      /** The revision an answer names (`request.respond`'s `expectedRevision`), while it waits. */
      revision: PersonalRevisionSchema.nullable(),
    }),
  ),
  "tasks.list": declaration(
    "GET",
    z
      .strictObject({
        active: z.boolean().optional(),
        done: z.boolean().optional(),
        ...deviceAccessRequestsInput,
      })
      .extend(durablePageInputSchema.shape)
      .refine((input) => !(input.active && input.done), "Active work is never Done"),
    TaskPageSchema,
  ),
  "tasks.search": declaration(
    "GET",
    z.strictObject({ query: z.string().trim().min(1).max(256) }),
    z.object({
      matches: z
        .array(
          z.object({
            threadId: ThreadIdSchema,
            messageId: MessageIdSchema,
            title: z.string(),
            excerpt: z.string(),
          }),
        )
        .max(40),
    }),
  ),
  "tasks.page": declaration(
    "GET",
    z
      .strictObject({
        done: z.boolean().optional(),
        /** Running and waiting tasks past the shell's active window. */
        active: z.literal(true).optional(),
        before: z.string().max(4096).optional(),
        limit: z.int().min(1).max(50).optional(),
      })
      .refine((input) => !(input.done && input.active)),
    TaskPageSchema,
  ),
  /**
   * The Run's executions and the subagents they started, oldest first: the
   * newest hundred attempts and two hundred subagents of a Run with more.
   */
  "run.attempts.list": declaration(
    "GET",
    z.strictObject({ runId: RunIdSchema }),
    z.object({
      attempts: z.array(RunAttemptViewSchema).max(100),
      nodes: z.array(ExecutionNodeViewSchema).max(200),
      runId: RunIdSchema,
    }),
  ),
  "sessions.list": declaration(
    "GET",
    emptyInputSchema,
    z.object({ sessions: z.array(AuthSessionSummaryViewSchema).max(100) }),
  ),
  /** Personal only: signed addresses for image files on the hosting computer. */
  "asset.urls": declaration("POST", AssetUrlsInputSchema, AssetUrlsSchema),
  "file.open": declaration("POST", TranscriptFileOpenInputSchema, TranscriptFileOpenSchema),
  "file.search": declaration("POST", FileSearchInputSchema, FileSearchAnswerSchema),
  "file.content": declaration(
    "GET",
    TranscriptFileContentInputSchema,
    TranscriptFileContentSchema,
    true,
  ),
  "thread.assignments.list": declaration(
    "GET",
    z
      .strictObject({
        /** Only work still under way, however far back it was handed out. Needs `task-family-v1`. */
        open: z.boolean().optional(),
        ...deviceAccessRequestsInput,
        threadId: ThreadIdSchema,
      })
      .extend(durablePageInputSchema.shape),
    z.object({
      assignments: z.array(AssignmentSummarySchema).max(100),
      threadId: ThreadIdSchema,
      window: DurableWindowSchema,
    }),
  ),
  /** The latest output of what a task left running, from its computer. */
  "thread.backgroundWork.get": declaration(
    "GET",
    z.strictObject({ threadId: ThreadIdSchema }),
    z.object({ output: z.array(z.object({ id: z.string(), text: z.string() })) }),
  ),
  "thread.browserUsage.get": declaration(
    "POST",
    z.strictObject({
      threadId: ThreadIdSchema,
      runIds: z.array(RunIdSchema).max(browserUsageRunBatchSize),
    }),
    ThreadBrowserUsageSchema,
  ),
  "thread.inputQueue.get": declaration(
    "GET",
    z.strictObject({
      threadId: ThreadIdSchema,
      expectedRevision: PersonalRevisionSchema.optional(),
    }),
    PersonalInputQueueViewSchema,
  ),
  /** A waiting message's versions, newest first, a bounded page at a time. */
  "thread.message.revisions.list": declaration(
    "GET",
    z.strictObject({
      threadId: ThreadIdSchema,
      messageId: MessageIdSchema,
      before: z.number().int().positive().optional(),
      expectedRevision: z.int().nonnegative().optional(),
      leaseId: z.string().min(1).max(64).optional(),
    }),
    z.object({
      revisions: z.array(MessageRevisionViewSchema).max(messageRevisionsPageSize),
      hasMore: z.boolean(),
    }),
  ),
  /**
   * What each of the Thread's active Runs is streaming right now, as `replace`
   * items. A reader that opened the Thread mid-turn, or saw a gap in a stream,
   * reads this to draw the whole stream instead of the part it happened to see.
   */
  "thread.messages.list": declaration(
    "POST",
    z
      .strictObject({
        threadId: ThreadIdSchema,
        before: z.string().min(1).max(2048).optional(),
        query: z.string().trim().min(1).max(256).optional(),
        aroundMessageId: MessageIdSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .refine(
        (input) => !input.aroundMessageId || (!input.before && !input.query),
        "An anchored read cannot also search or page",
      ),
    ThreadMessagePageSchema,
  ),
  "references.resolve": declaration(
    "POST",
    ReferenceResolveInputSchema,
    ReferenceResolveResultSchema,
  ),
  "thread.requests.list": declaration(
    "GET",
    z
      .strictObject({
        threadId: ThreadIdSchema,
        requestId: RequestIdSchema.optional(),
        review: z
          .array(z.strictObject({ id: RequestIdSchema, revision: PersonalRevisionSchema }))
          .min(1)
          .max(20)
          .refine((requests) => new Set(requests.map(({ id }) => id)).size === requests.length)
          .optional(),
        ...deviceAccessRequestsInput,
      })
      .extend(durablePageInputSchema.shape)
      .refine(
        (input) =>
          !(input.requestId && input.review) &&
          (!(input.requestId || input.review) ||
            (input.before === undefined && input.limit === undefined)),
        "A targeted Request read cannot page",
      ),
    z.object({
      requests: readableRequestList(RequestViewSchema, 100),
      threadId: ThreadIdSchema,
      window: DurableWindowSchema,
      reviewedRevisions: z.record(RequestIdSchema, PersonalRevisionSchema).optional(),
    }),
  ),
  "triggers.get": declaration(
    "GET",
    z.strictObject({ triggerId: TriggerIdSchema }),
    z.object({
      downstreamRuns: z
        .array(
          z.object({
            occurrenceId: TriggerOccurrenceIdSchema,
            run: RunViewSchema,
            threadTitle: ThreadViewSchema.shape.title,
          }),
        )
        .max(100),
      downstreamRunsTruncated: z.boolean(),
      activation: TriggerWatchActivationViewSchema.nullable(),
      anchorThread: ThreadViewSchema.nullable().optional(),
      anchorThreadTitle: ThreadViewSchema.shape.title,
      createdByThreadTitle: ThreadViewSchema.shape.title.nullable().default(null),
      occurrences: z.array(TriggerOccurrenceViewSchema).max(100),
      revision: TriggerRevisionViewSchema,
      secretNames: z.array(AutomationSecretNameSchema).max(MAX_AUTOMATION_SECRETS).default([]),
      secretsUnreadable: z.boolean().default(false),
      trigger: TriggerViewSchema,
      webhook: TriggerWebhookAddressViewSchema.nullable().optional(),
    }),
  ),
  "triggers.list": declaration(
    "GET",
    z.strictObject({
      systemRole: z.enum(["memory-light", "memory-nightly"]).optional(),

      /**
       * This conversation's family: what runs in it, then what runs in tasks
       * linked under it, ended ones included and listed last. Needs `task-family-v1`.
       */
      anchorThreadId: ThreadIdSchema.optional(),
    }),
    z.object({ triggers: z.array(TriggerSummaryViewSchema).max(100) }),
  ),
} as const);

const transcriptScopeInput = { threadId: ThreadIdSchema, nodeId: ExecutionNodeIdSchema.optional() };
const transcriptPageInput = {
  after: TranscriptOrderCursorSchema.optional(),
  before: TranscriptOrderCursorSchema.optional(),
  anchorItemId: TranscriptItemIdSchema.optional(),
  aroundMessageId: MessageIdSchema.optional(),
  throughItemId: TranscriptItemIdSchema.optional(),
  view: z.enum(["work"]).optional(),
  workAnchorId: TranscriptItemIdSchema.optional(),
  acceptDeferredWork: z.boolean().optional(),
  limit: z.int().min(1).max(100).optional(),
};

const workspaceHostApi = defineRpc({
  "personal.shell.get": declaration(
    "GET",
    z.strictObject({ selectedThreadId: ThreadIdSchema.optional() }),
    PersonalNetworkShellSnapshotSchema,
  ),
  "personal.readiness.get": declaration(
    "GET",
    z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("runner"),
        environmentId: EnvironmentIdSchema,
        runnerId: RunnerIdSchema,
      }),
      z.strictObject({
        kind: z.literal("browser-placement"),
        environmentId: EnvironmentIdSchema,
        runtimeId: z.string().trim().min(1).max(255),
      }),
    ]),
    z.object({
      ready: z.boolean(),
      pluginAgentWorkStoppedSince: IsoDateTimeSchema.optional(),
      /** Not ready because the connected hosting computer has not reported Agent home yet. */
      pending: z.literal("agent-home").optional(),
    }),
  ),
  "thread.snapshot.get": declaration(
    "GET",
    z.strictObject({ ...transcriptScopeInput, acceptDeferredWork: z.boolean().optional() }),
    PersonalDetailSnapshotSchema,
  ),
  "thread.items.page": declaration(
    "GET",
    z.strictObject({ threadId: ThreadIdSchema, ...transcriptPageInput }),
    TranscriptPageResultSchema,
  ),
  "node.items.page": declaration(
    "GET",
    z.strictObject({
      threadId: ThreadIdSchema,
      nodeId: ExecutionNodeIdSchema,
      ...transcriptPageInput,
    }),
    TranscriptPageResultSchema,
  ),
  "transcript.item.get": declaration(
    "GET",
    z.strictObject({
      ...transcriptScopeInput,
      itemId: TranscriptItemIdSchema,
      expectedRevision: PersonalRevisionSchema.optional(),
    }),
    TranscriptItemResultSchema,
  ),
  "thread.overlays.page": declaration(
    "GET",
    z.strictObject({
      ...transcriptScopeInput,
      kind: z.enum(["requests", "tools", "nodes"]),
      expectedRevision: PersonalRevisionSchema.optional(),
      cursor: z.string().max(4096).optional(),
    }),
    z.object({
      threadId: ThreadIdSchema,
      nodeId: ExecutionNodeIdSchema.nullable(),
      kind: z.enum(["requests", "tools", "nodes"]),
      revision: PersonalRevisionSchema,
      entries: z.array(z.union([PersonalRequestSummarySchema, TranscriptItemSchema])).max(20),
      next: z.string().max(4096).nullable(),
    }),
  ),
  "resources.detail.get": declaration(
    "GET",
    z.strictObject({
      kind: PersonalResourceKindSchema,
      id: z.string().max(255).optional(),
      cursor: z.string().max(4096).optional(),
      /** The `state` of the inventory held: the answer may then be only what changed since. */
      since: PersonalResourceStateSchema.optional(),
    }),
    PersonalResourceDetailSchema,
  ),
  // This Home's problems now, and the one report it sends or would send, exactly.
  "problems.get": declaration(
    "GET",
    emptyInputSchema,
    z.object({
      problems: z.array(ProblemViewSchema).max(problemsLimit),
      reporting: ProblemReportingSchema,
      /** Exactly the bytes this Home sends, or would send; null where there is nowhere to send. */
      body: z.string().max(65_536).nullable(),
    }),
  ),
  /** What moves along when the main computer changes, and what stays on it. */
  "mainComputer.change.preview": declaration("GET", emptyInputSchema, FollowingWorkSchema),
  "machines.list": declaration(
    "GET",
    emptyInputSchema,
    z.object({
      machines: z.array(MachineListSummarySchema).max(400),
      browserExit: BrowserExitViewSchema.optional(),
    }),
  ),
  /** Only when the environment offers can.wakeWorkspace. The Runner reports readiness separately. */
  "machines.wakeWorkspace": declaration(
    "POST",
    z.strictObject({ environmentId: EnvironmentIdSchema }),
    emptyOutputSchema,
  ),
  "computer.app.windows": declaration(
    "POST",
    z.strictObject({ machineId: RunnerIdSchema, app: ComputerAppIdentitySchema }),
    z.object({
      windows: z.array(z.object(OwnerWindowInfoSchema.shape)).max(computerUseMaxWindows),
    }),
  ),
  "tabs.get": declaration("GET", TabGetInputSchema, TabViewSchema),
  "tabs.state": declaration("GET", z.strictObject({}), TabBootstrapSchema),
  "ui.get": declaration(
    "GET",
    /** Retired: the build whose picture a review showed. */
    z.strictObject({ previewBuildId: UiBuildIdSchema.optional() }),
    UiStateSchema,
  ),
});
export const hostApi: typeof hostApiGroup1 &
  typeof hostApiGroup2 &
  typeof hostApiGroup3 &
  typeof hostApiGroup4 &
  typeof workspaceHostApi = {
  ...hostApiGroup1,
  ...hostApiGroup2,
  ...hostApiGroup3,
  ...hostApiGroup4,
  ...workspaceHostApi,
};

export type HostApiCommand = z.output<typeof commandInputSchema>;
export type HostApiCommandInput = z.input<typeof commandInputSchema>;
export type HostApiCommandOutput = z.output<typeof commandOutputSchema>;
export type HostApiClient = RpcClient<typeof hostApi>;

/** New methods and commands inside the current window need a descriptor capability.
 * The wire test checks additions and the app checks this table before sending them. */
export const hostFeatureCapabilities: Readonly<
  Partial<
    Record<`rpc ${keyof typeof hostApi}` | `command ${HostApiCommand["type"]}`, HostCapability>
  >
> = {
  "rpc automaticModels.get": "automatic-models-v1",
  // A device operation offered only by an environment with can.wakeWorkspace. Homes
  // without this method never set that flag, including those already serving devices-v1.
  "rpc machines.wakeWorkspace": "devices-v1",
  "rpc browser.searchSuggestions.get": "browser-search-suggestions-v1",
  "command device.exit.enable": "hosted-browser-exit-v1",
  "command device.exit.disable": "hosted-browser-exit-v1",
  "command browser.exit.set": "hosted-browser-exit-v1",
  "rpc browser.hosted.open": "hosted-browser-v1",
  "rpc browser.hosted.hint": "hosted-browser-v1",
  "rpc voice.open": "voice-run-v1",
  "rpc voice.start": "voice-run-v1",
  "rpc voice.renew": "voice-run-v1",
  "rpc voice.say": "voice-run-v1",
  "rpc voice.stop": "voice-run-v1",
  "rpc voice.context": "voice-run-v1",
  "command thread.rename": "thread-titles-v1",
  "command thread.icon.set": "task-marks-v1",
  "command tab.reopen": "tab-reopen-v1",
  // These shipped together. Every Home advertising plugin-account-access-v1
  // (0.1.913 and later) serves all of them.
  "command tab.registerLocal": "plugin-account-access-v1",
  "command tab.syncLocal": "plugin-account-access-v1",
  "command plugins.hosted.exec": "plugin-account-access-v1",
  "command plugins.hosted.inspect": "plugin-account-access-v1",
  "command plugins.account.update": "plugin-account-access-v1",
  "command thread.place": "task-arrangement-v1",
  "command thread.group.set": "task-groups-v1",
  "command task.group.create": "task-groups-v1",
  "command task.group.rename": "task-groups-v1",
  "command task.group.move": "task-groups-v1",
  "command task.group.delete": "task-groups-v1",
  "command plugins.server.install": "plugin-installations-v1",
  "command plugins.server.uninstall": "plugin-installations-v1",
  "rpc access.get": "access-rules-v1",
  "command access.set": "access-rules-v1",
  "command harness.automaticUpdates.set": "automatic-engine-updates-v1",
  "command phone.screen.attach": "unified-phones-v1",
  "command phone.screen.detach": "unified-phones-v1",
  "command mainComputer.restore.resume": "restore-resume-v1",
  "rpc mainComputer.change.preview": "work-follows-main-computer-v1",
  "command mainComputer.change.notNow": "work-follows-main-computer-v1",
  "command thread.continueOnMainComputer": "work-follows-main-computer-v1",
  "command thread.limitRecovery.set": "usage-limit-recovery-v1",
  "command settings.aiSetup.finish": "ai-setup-v1",
  "command settings.usageLimitRecovery.set": "usage-limit-recovery-v1",
  // These shipped together. An older Home starts a task with `thread.create`.
  "command thread.start": "message-execution-v1",
  "command thread.fork": "message-execution-v1",
  "command thread.rewind": "message-execution-v1",
  "command thread.reminder": "message-execution-v1",
  "command thread.markUnread": "message-execution-v1",
  "command thread.backgroundWork.stop": "message-execution-v1",
  "rpc thread.backgroundWork.get": "message-execution-v1",
  "rpc tasks.search": "message-execution-v1",
  "rpc file.search": "message-execution-v1",
  "command harness.extraModels.set": "message-execution-v1",
};

export interface HostApiServerContext {
  readonly binaryBody?: AsyncIterable<Uint8Array>;
  readonly afterResponse?: (effect: () => void) => void;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly requestId: string;
  readonly requestUrl: string;
  readonly session: AuthenticatedSession | null;
  readonly setHeader: (name: string, value: string | readonly string[]) => void;
  readonly signal: AbortSignal;
  readonly surface: "canonical" | "personal-remote" | null;
}

export type HostApiHandlers = RpcHandlers<typeof hostApi, HostApiServerContext>;

export type HostApiScope = "exact-origin" | "mutation" | "public" | "session";
