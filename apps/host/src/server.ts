import {
  includedProfile,
  managesIncluded,
  type IncludedAccount,
  type Policy as IncludedPolicy,
} from "./agents/included-ai.js";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import { isDeepStrictEqual } from "node:util";
import {
  accessDeviceId,
  assertCommandAdmitted,
  assertHomeMayStartWork,
  assertPersonsOwnAccount,
  dismissSignInCopy,
  dismissAgentAccessNotice,
  setAccessRule,
  type DeviceAccessEffects,
} from "@opensteer/database";
import { accessView } from "./access/access-view.js";
import type { AccessCommand } from "./commands/registry.js";
import { commandAttempts } from "./commands/command-effect.js";
import { approvedTaskAuthority, assertCallerStanding } from "./commands/dispatch.js";
import { threadCommand } from "./commands/agent-door.js";
import { TabIdSchema } from "@opensteer/core";
import {
  browserExitCapability,
  isOwnerCoreCommand,
  offersBrowserExits,
  type OwnerCoreCommand,
} from "./commands/owner-commands.js";
import { commandActivity, reconcileCommandActivity } from "./commands/activity.js";
import type { CommandProposal } from "./commands/actor.js";
import { desktopBrowserParentHeader } from "@opensteer/protocol/desktop";
import { runnerRestartingCloseCode } from "@opensteer/protocol";
import { registerStandardCdpRoute } from "./browser/standard-cdp-route.js";
import { installSealedHomeGate } from "./main-computer/sealed-edge.js";
import { standardCdpConnectPrefix } from "./browser/standard-cdp-tickets.js";
import { standardCdpMessageMaxBytes } from "@opensteer/protocol/standard-cdp";
import { registerPluginWebhookRoutes } from "./plugins/plugin-webhook-routes.js";
import {
  ownerPluginOAuthCommand,
  registerPluginOAuthRoutes,
} from "./plugins/plugin-oauth-routes.js";
import { recordPluginApprovalDevice } from "./plugins/plugin-approval-device.js";
import { withClientSendKeys } from "./threads/client-send-keys.js";
import type { AuthSessionId, MessageId, UserId } from "@opensteer/core";
import { createPersonalReads } from "./server/personal-reads.js";
import { PersonalResources } from "./server/personal-resources.js";
import {
  allowedLevel,
  deviceRules,
  mainComputerStanding,
  OpensteerStore,
  type PluginSettingsStore,
  setDeviceKeepAwake,
  readDeviceRulebook,
  readMainComputer,
  ruledDevice,
} from "@opensteer/database";
import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import { type PersonalMutationTransaction } from "@opensteer/database/personal-mutation";
import {
  mainComputerDevices,
  personalClientFrameMaxBytes,
} from "@opensteer/protocol/personal-sync";
import { attachPersonalSocket, personalSocketCompression } from "./server/personal-socket.js";
import { changeTaskHistory, readThreadHistory } from "@opensteer/database";
import type { AuthenticatedHostSession } from "./identity/auth.js";
import { deviceReachRule, isLoopbackHostname } from "@opensteer/core";
import type { TabService } from "./tabs/tab-service.js";
import type { TabPreviewService } from "./tabs/tab-preview-service.js";
import { registerTabPreviewRoutes } from "./tabs/tab-preview-routes.js";
import type { AgentToolActivityStore } from "@opensteer/database";
import { registerAgentToolRoute } from "./mcp/agent-tool-route.js";
import {
  registerAgentPageBindingRoute,
  runBrowserCapability,
} from "./browser/trigger-cdp-bridge.js";
import { createAssetUrlHandlers } from "./assets/asset-service.js";
import {
  createReferenceHandlers,
  createRequestReadHandler,
  createThreadRequestHandler,
} from "./references/resolve.js";
import { resolvePersonalReferences } from "@opensteer/database";
import { createTranscriptFileHandlers, type TranscriptFiles } from "./threads/transcript-files.js";
import { describeSessionDevice } from "@opensteer/shared/sessionDevice";
import type { AssetService } from "./assets/asset-service.js";
import type { DeviceDriverManagementPort } from "./administration/device-driver-service.js";
import { consumeAnonymousRateLimit } from "./identity/anonymous-rate-limit.js";
import {
  anonymousClientAddress,
  fromThisComputer,
  installClientAddress,
  installTrustedProxy,
} from "./identity/anonymous-client-address.js";
import {
  registerManagedWorkspaceRoute,
  type managedWorkspaceComputer,
  type managedWorkspaceEnrollment,
} from "./identity/managed-workspace.js";
import { deviceAccess, deviceAllowed, type MachineAccessPolicy } from "@opensteer/protocol";
import {
  deviceMembershipTurn,
  removeSignedDevice,
  signOutDeviceSession,
} from "./administration/device-removal.js";
import { RunnerLeaveRequestSchema, RunnerLeaveResponseSchema } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import { registerArchiveDownload } from "./main-computer/archive-download-route.js";
import { registerMoveCopies, type MoveCopyOffer } from "./main-computer/move-copies.js";
import { registerTransferArchiveDownload } from "./main-computer/transfer-archive.js";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import {
  followingWork,
  leftCloudComputers,
  requirePersonalOwner,
  keptServices,
  runningOnComputer,
} from "@opensteer/database";

import { readAutomaticModelPreview } from "./agents/automatic-models.js";
import { registerDesktopUpdateMaintenance } from "./access/personal-desktop-update-routes.js";
import {
  ThreadService,
  assertAccessModeEnforceable,
  doorAuthority,
} from "./threads/thread-service.js";
import {
  AdministrationService,
  isAdministrationCommand,
} from "./administration/administration-service.js";
import { harnessView, requireMachineAccessManagement } from "./administration/authority.js";
import {
  connectionCredentialPrefix,
  mcpResourcePath,
  registerConnectionRoutes,
  createConnectionRpcHandlers,
  connectionCommand,
  handleConnectionCommand,
  isConnectionCommand,
  connectionRouteLimits,
  type ConnectionRouteLimit,
  type ConnectionCommandEffects,
  type ConnectionOAuth,
} from "./mcp/connections/index.js";
import { afterResponse } from "./server/after-response.js";
import { AppBridgeService, type AppBridgeServiceOptions } from "./plugins/plugin-bridge.js";
import {
  PluginPageGateway,
  hasAppAuthority,
  registerPluginPageRoutes,
  type PluginPages,
} from "./plugins/plugin-page-gateway.js";
import { registerAppCertificateRoute, type PluginTunnel } from "./plugins/plugin-tunnel.js";

import { AgentPhoneUpdateHub } from "./agent-phone/update-hub.js";
import type { AgentPhoneUpdateRelease } from "./agent-phone/update-release.js";
import { searchSuggestions } from "./browser/search-suggestions.js";
import { runnerAuxiliaryWelcome } from "./server/runner-auxiliary-welcome.js";
import { createVoiceHandlers } from "./voice/voice-handlers.js";
/**
 * The Host's composition root, and only that.
 *
 * Three things live here and nothing else belongs:
 *
 *  1. Dependency wiring — `HostServerDependencies` names every collaborator the
 *     Host needs, and `createHostServer` is the single place they are assembled
 *     into a Fastify instance. Subsystems are constructed by their own modules.
 *  2. Machine-protocol REST — enrollment, session exchange, personal remote
 *     access, local bootstrap, static distribution, and the `/internal/v1/*`
 *     surfaces the Runner and its module streams speak. These are wire
 *     protocols for other programs, not a second way to add web endpoints:
 *     everything the browser needs goes through the rpc group registered by
 *     `server/host-api-registration.ts`, whose one declaration in
 *     `packages/protocol/src/host-api.ts` derives the handlers, the typed
 *     client, and the mock together.
 *  3. Core command dispatch — the `commands.dispatch` union members that belong
 *     to no narrower subsystem; the rest are delegated to the per-subsystem
 *     `handle*Command` functions this file composes.
 *
 * A new browser-facing capability is a new rpc member, not a route added below.
 */
import type { ComputerViewService } from "./computer-use/computer-view-service.js";
import { deviceDriverRouting } from "./computer-use/device-drivers.js";
import { DeviceDriverService } from "./administration/device-driver-service.js";

import websocket from "@fastify/websocket";
import {
  HostToMessagingRelayMessageSchema,
  MessagingRelayToHostMessageSchema,
  RuntimeRequestBaseSchema,
  type HostToMessagingRelayMessage,
  type MessagingRelayToHostMessage,
  type RuntimeChannelRequest,
} from "@opensteer/channel-protocol";
import {
  ProvisionConnectRequestSchema,
  RotateConnectCredentialRequestSchema,
  RevokeConnectRequestSchema,
  RevokeConnectResponseSchema,
} from "@opensteer/control-plane-protocol";
import {
  AttachmentIdSchema,
  CommandIdSchema,
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  OpensteerError,
  opensteerMovedReason,
  threadAccessModeAtMost,
  TriggerRevisionIdSchema,
  type AuthenticatedSession,
  type EnvironmentId,
  type HarnessInstanceId,
  type HarnessInstanceStateKind,
  type RunnerId,
  planSignInIsOff,
  planSignInOff,
} from "@opensteer/core";
import {
  machineIsManagedBy,
  personalRemoteAccessRefusedReason,
  personalRemoteAccessRequiredRefusal,
  runnerIdentityRevokedReason,
  type MachineOwnershipRecord,
} from "@opensteer/database";
import {
  everyHomeHas,
  HostDescriptorSchema,
  HostIdentityProofSchema,
  hostIdentityProofBytes,
  hostApiVersion,
  minimumServedApiVersion,
  type HostBootstrapMethod,
  type HostCapability,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import {
  interactiveRunnerRequestTimeoutMs,
  runnerIdentityRevokedCloseCode,
  runnerIdentityRevokedMessage,
  runnerMaxAsleepDurationMs,
  type CommandService,
  type RealtimeHub,
  type RunnerIdentity,
  type RunnerPeer,
  type RunnerRegistry,
} from "@opensteer/orchestration";
import {
  AgentPhoneHostTargetSchema,
  ApprovePersonalHostAccountLinkRequestSchema,
  BrowserSessionIdSchema,
  ConfigurePersonalRemoteAccessRequestSchema,
  ConsumePersonalHostAccountLinkRequestSchema,
  CorrelationIdSchema,
  ResumePersonalHostAccountLinkRequestSchema,
  HostToIntegrationsModuleMessageSchema,
  HostToShellModuleMessageSchema,
  IntegrationsModuleEventSchema,
  PersonalHostAccountUnlinkStepRequestSchema,
  RequestPersonalHostReachRequestSchema,
  PublishPersonalConnectProjectionRequestSchema,
  RunnerAuxiliaryAuthenticateSchema,
  RunnerAuxiliaryHeartbeatSchema,
  RunnerAuxiliaryModuleSchema,
  RunnerModuleNameSchema,
  RunnerToHostMessageSchema,
  reportsWithOthers,
  RunnerWireProofSchema,
  ShellModuleToHostMessageSchema,
  agentPhoneOutdatedReason,
  agentToolPayloadMaxSerializedBytes,
  automaticEngineUpdatesCapability,
  keptServicesCapability,
  leftWorkCapability,
  browserViewerCloseCodes,
  clientMacOwnerViewVersion,
  computerAppMaxFrameBytes,
  hostApi,
  rpcSuccess,
  type AgentPhoneHostTarget,
  type ComputerUseSessionSummary,
  type HarnessSourceDescriptor,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiHandlers,
  type HostApiServerContext,
  type HostToIntegrationsModuleMessage,
  type HostToRunnerMessage,
  type HostToShellModuleMessage,
  type IntegrationsModuleEvent,
  type MachineAppStatus,
  type MachineModuleSummary,
  type PersonFillVersion,
  type RunnerAuxiliaryChallenge,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryModule,
  type RunnerModuleName,
  type ShellModuleEvent,
  runFileMaxBytes,
  runFileNameHeader,
  runFileProofHeader,
  runFileTransferContentType,
  AgentHomeSeedIdSchema,
  agentHomeHandoverRoute,
  agentHomeTreeContentType,
} from "@opensteer/protocol";
import { type HostToBrowserRelayMessage } from "@opensteer/protocol/browser-relay";
import {
  apiRead,
  browserAction,
  protocolRoute,
  withBrowserCookies,
} from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./server/browser-cookies.js";
import { BoundedAsyncInbox, BoundedInboxOverflowError } from "@opensteer/shared/boundedAsyncInbox";
import { HealthCheckLogController } from "@opensteer/shared/healthCheckLogs";
import { parseHttpEndpointBaseUrl } from "@opensteer/shared/httpEndpoint";
import { processStopTimeoutMs } from "@opensteer/shared/processControl";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";
import type { RawData } from "ws";
import { z } from "zod";
import type { OpensteerMcpService } from "./mcp/opensteer-mcp-service.js";
import {
  type BrowserConsumerAttachment,
  type BrowserConsumerPeer,
  type BrowserService,
} from "./browser/browser-service.js";
import { createChannelRpcHandlers } from "./channels/channel-handlers.js";
import type { ChannelService } from "./channels/channel-service.js";
import type { PlaceContextService } from "./computer-use/place-context-service.js";
import { HostAuthenticator } from "./identity/auth.js";
import { registerPersonalRemoteExecutor } from "./access/personal-remote-administration-routes.js";
import type { PersonalTelemetryRelay } from "./access/personal-telemetry.js";
import {
  normalizeTelemetryConnectedAgentKind,
  normalizeTelemetryDriverKind,
  normalizeTelemetryProvider,
} from "@opensteer/control-plane-protocol/telemetry";

import type {
  RunnerAuxiliaryPeer,
  RunnerAuxiliaryStream,
  RunnerStreamLossReason,
} from "@opensteer/orchestration";
import type { OwnerProfileService } from "./administration/owner-profile.js";
import type { WebsiteSignIns } from "./access/website-sign-ins.js";
import type { PersonalRemoteAccessService } from "./access/personal-remote-access-service.js";
import {
  availableSessionExchangeArms,
  registerSessionExchangeRoute,
} from "./access/session-exchange-routes.js";
import type { ContinuationService } from "./agents/continuation-service.js";
import {
  HarnessCatalogReconciliationOwner,
  ensureDefaultHarnesses,
  harnessCatalogAuthRetryMs,
  harnessCatalogRevalidateFloorMs,
  harnessInspectionDefinition,
  inspectAndRecordHarnessCatalogs,
  type HarnessCatalogInventoryStore,
  type HarnessInspectionDefinitions,
} from "./agents/harness-catalogs.js";
import type { RunnerAuthenticator } from "./agents/runner-authenticator.js";
import type { AttachmentService } from "./attachments/attachment-service.js";
import type { RunFileRelay } from "./agents/run-file-relay.js";
import { browserRuntimeCompatibilityReason } from "./browser/browser-runtime-compatibility.js";
import type { BrowserSourceService } from "./browser/browser-source-service.js";
import type { PasswordSignInService } from "./browser/password-sign-in-service.js";
import type {
  BrowserRelayEvent,
  RunnerBrowserHub,
  RunnerBrowserPeer,
} from "./browser/runner-browser-hub.js";
import {
  BrowserRuntimeRelayToHostMessageSchema,
  HostToBrowserRuntimeRelayMessageSchema,
} from "./browser/runner-browser-runtime.js";
import {
  registerAgentCdpBridge,
  registerTriggerCdpBridge,
  registerWatchCdpBridge,
} from "./browser/trigger-cdp-bridge.js";
import type { MessagingRelayHub, MessagingRelayPeer } from "./channels/messaging-relay-hub.js";
import { sendComputerAppFrame } from "./computer-apps/computer-app-frame-send.js";
import type { ComputerAppControlPeer, ComputerAppHub } from "./computer-apps/computer-app-hub.js";
import { registerComputerUseDisplayRoutes } from "./computer-use/computer-use-display-routes.js";
import type { ComputerUseService } from "./computer-use/computer-use-service.js";
import type { DisplayStreamHub } from "./computer-use/display-stream-hub.js";
import type { MediaHub } from "./media/media-hub.js";
import { registerMediaRoutes } from "./media/media-routes.js";
import type { CredentialService } from "./identity/credential-service.js";
import type { HarnessAuthenticationCoordinator } from "./identity/harness-authentication-coordinator.js";
import {
  HarnessSignInBrowser,
  harnessSignInProfileName,
} from "./identity/harness-sign-in-browser.js";
import { createIdentityRpcHandlers, registerIdentityRoutes } from "./identity/identity-routes.js";
import {
  sealRequestResponse,
  type RequestResponseVault,
} from "./identity/request-response-vault.js";
import type { IntegrationAuthAttemptLifecycle } from "./access/integration-auth-attempt-service.js";
import { registerIntegrationAuthorizationRoutes } from "./access/integration-authorization-routes.js";
import { installCompanyGate, installCompanyUpgradeGate } from "./company/company-gate.js";
import { registerCompanyRoutes } from "./company/company-routes.js";
import { companyCallbackPath, type CompanyService } from "./company/company-service.js";
import type { DeviceService } from "./devices/device-service.js";
import { createDeviceRpcHandlers } from "./devices/device-routes.js";
import type { LocalBootstrapService } from "./runtime/local-bootstrap.js";
import { runnerRefused } from "./company/company-limits.js";
import {
  deviceRefused,
  projectDeviceDrivers,
  projectMachines,
  type MachineAccessView,
  type MachineProjectionInput,
} from "./runtime/machines.js";
import {
  createBrowserSourceRpcHandlers,
  ownerBrowserSourceCommand,
  registerBrowserSourceWire,
  setBrowserSourceExtensionCors,
  type BrowserSourceRpcOptions,
} from "./server/browser-source-registration.js";
import { closeWebSocketsWithin, endFailedWebSocket } from "./server/connection-drain.js";
import {
  installRunnerIngressRule,
  installRunnerIngressUpgradeGuard,
} from "./server/runner-ingress.js";
import { createHostApiHandlers, type CoreCommand } from "./server/host-api-handlers.js";
import {
  createContext as createHostApiContext,
  installPersonalVersionGate,
  registerHostApi,
  asksForParts,
  socketSends,
} from "./server/host-api-registration.js";
import { unversionedRoute } from "./server/unversioned-route.js";
import { normalizeHostError } from "./server/http-errors.js";
import { installHostHttpBoundary } from "./server/host-http-boundary.js";
import { hostInternalRoutePaths } from "./server/internal-routes.js";
import { PendingConnections } from "./server/pending-connections.js";
import { installUpgradeGate, refuseRequest } from "./server/refusing-gate.js";
import { registerResponseCompression } from "./server/response-compression.js";
import {
  registerStaticDistribution,
  type HostStaticDistribution,
} from "./server/static-distribution.js";
import type { UiBuildService } from "./ui/ui-build-service.js";
import { PhoneScreensBridge } from "./ui/phone-screens-bridge.js";
import { registerUiBuildRoutes } from "./ui/ui-build-routes.js";
import {
  installWebSocketLiveness,
  scheduleWebSocketExpiration,
} from "./server/websocket-liveness.js";
import type { ShellControlPeer, ShellControlStreamHandler } from "./shell/shell-control-stream.js";
import { registerShellRoutes } from "./shell/shell-routes.js";
import type { TriggerControlTokenService } from "./triggers/trigger-control-service.js";
import { createTriggerRpcHandlers, registerTriggerRoutes } from "./triggers/trigger-routes.js";
import type { TriggerService } from "./triggers/trigger-service.js";
import type { WatchCapabilityTokenService } from "./triggers/watch-capability.js";
import type { WatchScriptService } from "./triggers/watch-script-service.js";

export { hostInternalRoutePatterns } from "./server/internal-routes.js";

const maxWebSocketFrameBytes = 1 * 1_024 * 1_024;
const maxWebSocketBufferedBytes = 8 * 1_024 * 1_024;
/**
 * The payload limit of WebSocket routes that state none of their own (app proxies, trigger CDP
 * bridges, tab sources); every Opensteer socket below checks its own, smaller one.
 */
const maxWebSocketPayloadBytes = 8 * 1_024 * 1_024 + 16 * 1_024 + 4;
/** How long a stopping Host lets each WebSocket finish closing before ending it. */
const webSocketShutdownGraceMs = 2_000;
/**
 * How long a stopping Host lets an HTTP request in flight finish before cutting
 * it off, leaving time for what closes after HTTP, the database last of all.
 */
const httpShutdownGraceMs = processStopTimeoutMs - 3_000;
function harnessUpdateCommandId(...parts: string[]) {
  const digest = createHash("sha256").update(parts.join("\0")).digest("hex");
  const variant = ["8", "9", "a", "b"][Number.parseInt(digest[16] ?? "0", 16) % 4] ?? "8";
  return CommandIdSchema.parse(
    `cmd_${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
  );
}

const HarnessAuthenticationParamsSchema = z.strictObject({
  environmentId: EnvironmentIdSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
});

/**
 * Machines is a whole-inventory view, not a feed: a Deployment with more
 * computers than one page holds is not a shape this surface serves, so it asks
 * each registry for its maximum in one go rather than inventing a cursor.
 */
/** Devices of a Home that starts are back within seconds: a switch of the main computer took them ten. */
const deviceReturnMs = 30_000;
const machinePageLimit = 100;

export type HomeReads = Omit<import("./mcp/handlers/commands.js").OwnerStateReads, "machines"> & {
  machines: (
    owner: UserId,
  ) => Promise<ReturnType<(typeof hostApi)["machines.list"]["success"]["parse"]>>;
};

export interface HostServerDependencies {
  readonly retryPortal?: string | undefined;
  readonly idleClient?: (passive: object | null) => void;
  /** Opensteer moved to another computer: this Host starts no more work (`/healthz`). */
  readonly superseded?: () => boolean;
  /** Writes this Opensteer's plain archive, live (`exportDeployment`), for the owner's download. */
  readonly exportArchive?: (output: import("node:stream").Writable) => Promise<unknown>;
  /**
   * A moved-in Agent home waiting for the main computer on its own machine (`AgentHomeHandover`):
   * the tree for the holder of the welcome's offer.
   */
  readonly agentHomeHandover?: {
    readonly open: (seedId: string, token: string) => Promise<AsyncIterable<Buffer>>;
  };
  /** The sealed archive of the move this Home is sealed for, once written. */
  /** A move's copies, and what of them is offered (`registerMoveCopies`). */
  readonly moveCopies?: {
    readonly copies: Parameters<typeof registerMoveCopies>[1];
    readonly offered: (transferId: string) => Promise<MoveCopyOffer | null>;
  };
  readonly transferArchive?: (
    transferId: string,
  ) => Promise<import("./main-computer/transfer-archive.js").ServedTransferArchive | null>;
  /** The one rule for changes while this Home is sealed for a move (`sealed-edge.ts`). */
  readonly sealedHome?: import("./main-computer/sealed-home.js").SealedHome;
  readonly resumeRestore?: (restoreId: string) => Promise<void>;
  /** A task that stayed on another computer goes on at the main one (`following-work.ts`). */
  readonly continueOnMainComputer?: (
    ownerId: UserId,
    threadId: import("@opensteer/core").ThreadId,
  ) => Promise<void>;
  /** What was the former main computer's when a person's message was written (`ThreadService`). */
  readonly followingWork?: Pick<
    import("./main-computer/following-work.js").FollowingWork,
    "inPlaceOf" | "leftInCloud"
  >;
  /** The main computer is about to take over what followed it (`FollowingWork.takingOver`). */
  readonly takingOver?: () => boolean;
  readonly includedPolicy?: (id: string) => IncludedPolicy;
  readonly includedAccount?: (id: string) => IncludedAccount;
  readonly aiCatalogPending?: (id?: string) => boolean;
  /** Makers whose plan nobody can newly sign in to on this Home's Cloud Computer now. */
  readonly aiPlansOff?: () => readonly string[];
  /**
   * Moving Opensteer to another computer: the person's alone. Absent on a Home without an
   * Opensteer account's main computer (development, `deploy/home`).
   */
  readonly mainComputer?: {
    readonly startChange: (
      target: Extract<Command, { type: "mainComputer.change.start" }>["target"],
      /** The command's idempotency key. */
      press: string,
    ) => Promise<MainComputerStatus>;
    readonly cancelChange: (startedAt?: string) => Promise<MainComputerStatus>;
    readonly notNow: (computerId: string) => Promise<MainComputerStatus>;
    readonly releaseLease?: () => Promise<void>;
    readonly renewLease?: () => Promise<void>;
  };
  /** This Home's problems and the report it sends; see problems/home-problems.ts. */
  readonly problems?: Pick<import("./problems/home-problems.js").HomeProblems, "view">;
  /** The person's Requests for Home commands agents propose. */
  readonly commandRequests?: import("./commands/requests.js").CommandRequestService;
  /** Scoped facts only. Agent callers never receive the personal RPC table. */
  readonly personReads?: (reads: HomeReads) => void;
  /** Hands the agents' command door the owner's commands it runs for an admitted agent. */
  readonly accessCommand?: (run: AccessCommand) => void;
  /** `ended`: the device was turned off, which already ended its work with its own answer. */
  readonly deviceRulesChanged?: (
    owner: UserId,
    narrowed: DeviceAccessEffects["narrowed"],
    ended: boolean,
  ) => Promise<void>;
  readonly ownerCommands?: (run: import("./commands/owner-commands.js").OwnerCommandRun) => void;
  /** The owner's plugin API; personal Hosts only. */
  readonly plugins?: import("./plugins/plugin-owner-api.js").PluginOwnerApi;
  readonly stopTaskPluginServers?: (
    threadId: import("@opensteer/core").ThreadId,
    mode: import("@opensteer/core").ThreadAccessMode,
  ) => Promise<void>;
  /** Coarse telemetry relay to an attached Desktop supervisor; personal Hosts only. */
  readonly personalTelemetry?: PersonalTelemetryRelay;
  readonly pluginAgentWorkStoppedSince?: (runnerId: RunnerId) => string | undefined;
  /** How each plugin from the catalog stands there, for the icons the access view shows. */
  readonly pluginStanding?: Pick<import("./plugins/plugin-updater.js").PluginUpdater, "standing">;
  readonly pluginOAuth?: import("./plugins/plugin-oauth-service.js").PluginOAuthService;
  readonly pluginRequests?: Pick<
    import("./plugins/plugin-executions.js").PluginExecutions,
    "respond"
  >;
  readonly deviceDrivers?: DeviceDriverManagementPort;
  readonly assets?: AssetService;
  readonly transcriptFiles?: TranscriptFiles;
  readonly execution: {
    /**
     * The Home has its owner, hosting computer and Personal settings in place, so it can
     * answer the owner's reads. False while it waits for the hosting Runner's agent home.
     */
    readonly initialized: () => boolean;
  };
  readonly connections?: ConnectionOAuth;
  readonly onAgentStop?: (userId: UserId, connectionId: string, stoppedAt: Date) => Promise<void>;
  readonly connectionEffects?: ConnectionCommandEffects;
  /**
   * Connected agents' direct work: the person's answers to its asks, their Stop and Resume, and
   * what each agent is doing now and where (in memory, for its owner only).
   */
  readonly agentOperations?: Pick<
    import("./agent-work/agent-work-service.js").AgentWorkService,
    "respond" | "stop" | "resume"
  > & {
    readonly liveWork?: Pick<
      import("./agent-work/agent-live-work.js").AgentLiveWork,
      "note" | "current"
    >;
    connectionOpened?: import("./agent-work/agent-work-service.js").AgentWorkService["connectionOpened"];
  };
  /** Where agents work now, as told to each owner over realtime. */
  readonly placePresence?: Pick<import("./runtime/place-presence.js").PlacePresence, "current">;
  readonly notificationPreviews?: import("./notifications/notification-preview-service.js").NotificationPreviewService;
  readonly passkeys?: boolean;
  readonly fetch?: typeof globalThis.fetch;
  readonly attachments: AttachmentService;
  readonly runFiles: RunFileRelay;
  /** Every plugin's page, whatever part serves it, and the tunnel a server's page comes through. */
  readonly pluginPages: Pick<PluginPages, "page" | "respond" | "connect" | "authorizeView">;
  readonly pluginTunnel: Pick<PluginTunnel, "accept">;
  readonly pluginBridge: Pick<AppBridgeServiceOptions, "kv" | "onRevoked">;
  readonly appOriginSigningKey: Uint8Array;
  readonly appRealOrigins: boolean;
  /** A networked Home's app host suffix; see `PluginPageGateway`. */
  readonly appHostSuffix?: string;
  /**
   * The ids of this Home's published apps and active plugin pages: what the Home's proxy asks
   * about before it obtains a certificate for an app's address (`appCertificateNames`).
   */
  readonly appCertificateNames?: () => Promise<ReadonlySet<string>>;
  /** This Home's own origins (canonical, current route): the only ones its web app runs at. */
  readonly homeOrigins?: () => readonly string[];
  /** Which forwarding headers to believe; absent keeps the loopback tunnel connector's. */
  readonly trustedProxy?: import("@opensteer/config").TrustedProxy;
  readonly requestResponseVault: RequestResponseVault;
  readonly runToolTokens: import("./agents/run-tool-tokens.js").RunToolTokenService;
  readonly agentTools: OpensteerMcpService;
  /** A plugin's own data notices, for its page's event stream. */
  readonly pluginData?: { observe(pluginId: string, listener: () => void): () => void };
  readonly authenticator: HostAuthenticator;
  readonly browser: BrowserService;
  readonly ownBrowserDoor?: { readonly starting: boolean };
  readonly tabs: TabService;
  readonly tabPreviews?: TabPreviewService;
  readonly toolActivity: AgentToolActivityStore;
  readonly secretDigestKey: Buffer;
  readonly browserSources: BrowserSourceService;
  readonly passwordSignIns: Pick<PasswordSignInService, "get" | "respond">;
  readonly signBrowserSourceInvitation: (bytes: Uint8Array) => string;
  /** Handed to a browser relay so it can verify the attach tickets it is sent. */
  readonly browserAttachPublicKeys: readonly {
    readonly keyId: string;
    readonly publicKeyPem: string;
  }[];
  readonly browserRelay: RunnerBrowserHub;
  readonly channels: {
    readonly relay: MessagingRelayHub;
    readonly service: ChannelService;
  };
  readonly commands: CommandService;
  /** The Host's end of every `integrations` module stream. */
  readonly computerApps: ComputerAppHub;
  /** Offers queued work to its computers again: a Run held by a switched-off computer may start. */
  readonly wakeDispatch?: () => void;
  readonly deviceAsks?: Pick<
    import("./devices/device-ask-reconciler.js").DeviceAskReconciler,
    "reconcileDevice"
  >;
  readonly computerViews?: ComputerViewService;
  readonly displayStreams?: DisplayStreamHub;
  /** The browser service's media hub: every picture of a tab reaches its viewers through it. */
  readonly mediaHub: MediaHub;
  /** The Host's computer-use sessions, for the rows that show one. */
  readonly computerUse?: Pick<ComputerUseService, "sessionsForRunner"> &
    Partial<Pick<ComputerUseService, "deviceForSession">>;
  readonly placeContext: Pick<PlaceContextService, "assertIncludable">;
  readonly credentials: CredentialService;
  readonly discovery: HostDiscoveryEnvelope;
  /** Signs with this Host's key, so a client can prove an address still answers as this Home. */
  readonly signHostProof?: (bytes: Uint8Array) => string;
  readonly integrations: {
    readonly authAttempts: IntegrationAuthAttemptLifecycle;
    readonly continuations: ContinuationService;
    readonly devices: DeviceService;
    readonly settings: Pick<PluginSettingsStore, "skills" | "setEnabled">;
    readonly skills: Pick<import("./plugins/parts/server-source.js").ServerSources, "stream">;
  };
  /** Shared with Runner registration so live sign-in attempts resume on reconnect. */
  readonly harnessAuthenticationCoordinator: HarnessAuthenticationCoordinator;
  /** Shared catalog recorder (including startup display-catalog retention) when hosted by HostRuntime. */
  readonly harnessCatalogs?: HarnessCatalogInventoryStore;
  /** Shared per-environment reconciliation owner across startup, admin edits, and recovery. */
  readonly harnessCatalogReconciliations?: HarnessCatalogReconciliationOwner;
  /** Present when reachability is loopback and no account is attached. */
  readonly localBootstrap?: { readonly service: LocalBootstrapService } | undefined;
  /** Present when reachability is routed personal. */
  readonly personalRemoteAccess?: { readonly service: PersonalRemoteAccessService } | undefined;
  readonly enrollManagedWorkspace?: ReturnType<typeof managedWorkspaceEnrollment>;
  readonly managedWorkspace?: Pick<
    ReturnType<typeof managedWorkspaceComputer>,
    "identify" | "request"
  > & { readonly workspaceFor?: import("./identity/managed-workspace.js").WorkspaceFor };
  /** Refuse any local Runner browser auxiliary stream for the main computer on a managed Home. */
  readonly refuseLocalMainBrowserRelay?: boolean;
  /** The Opensteer Account link, on every Personal Host whether or not it has Remote access. */
  readonly personalAccountLink?: { readonly service: PersonalRemoteAccessService } | undefined;
  /** The personal owner's name; absent before the Home has an owner. */
  readonly ownerProfile?: OwnerProfileService;
  /** Browsers signed in through the Opensteer website, whose open tabs close with that sign-in. */
  readonly websiteSignIns?: Pick<WebsiteSignIns, "tabGrant" | "attached">;
  /** What active Runs are streaming, for readers that open a Thread mid-turn. */
  readonly onPersonalScopeCut?: (
    scope: import("@opensteer/protocol/personal-sync").PersonalScope,
  ) => Promise<void>;
  readonly liveText?: import("./runtime/personal-live-text.js").PersonalLiveText;
  readonly realtime: RealtimeHub;
  readonly runnerAuthenticator: RunnerAuthenticator;
  readonly runners: RunnerRegistry;
  readonly resourceRevisions: import("./runtime/personal-resource-revisions.js").ResourceRevisions;
  /** The Host's end of every `shell` module control stream. */
  readonly shellControl: ShellControlStreamHandler;
  /** Present when web distribution is packaged. */
  readonly phoneUpdateRelease?: (() => AgentPhoneUpdateRelease | null) | undefined;
  readonly ui?: UiBuildService | undefined;
  /** The company this Home works for, if any. */
  readonly company?: Pick<
    CompanyService,
    "state" | "answer" | "command" | "returned" | "closed" | "refusal" | "onGateClosed"
  >;
  readonly staticDistribution?: { readonly service: HostStaticDistribution } | undefined;
  readonly store: OpensteerStore;
  readonly triggers: {
    readonly controlTokens: TriggerControlTokenService;
    readonly service: TriggerService;
    readonly watchScripts: WatchScriptService;
    readonly watchBrowserTokens: WatchCapabilityTokenService<"opensteer-watch-browser-cdp">;
  };
}

const hostRoutes = new WeakMap<
  FastifyInstance,
  { readonly method: string; readonly url: string }[]
>();

/** Every route a Host server registers, as it registers it: what the door's route test reads. */
function recordHostRoutes(app: FastifyInstance): void {
  const routes: { readonly method: string; readonly url: string }[] = [];
  hostRoutes.set(app, routes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method, url: route.url });
  });
}

/** What a superseded Host still answers: that Opensteer moved, and who it was. */
const supersededHostAnswers = new Set(["/healthz", "/ready", "/.well-known/opensteer"]);

/**
 * Once Opensteer moved to another computer, this Host is nobody's Opensteer: every request but
 * the moved descriptor (`/healthz` says `superseded`, the signed discovery names this Host) is
 * refused here, before any route runs. MCP, session exchange and checks, Runner sockets, apps
 * and the app API all go through this one hook, and the upgrades taken beside Fastify through
 * `installSupersededUpgradeGate`; a client that is refused reads its Opensteer's listing again and
 * finds the computer it moved to.
 */
const opensteerMovedError = {
  code: "conflict",
  message: "Opensteer moved to another computer.",
  reason: opensteerMovedReason,
  retryable: false,
} as const;

function installSupersededGate(app: FastifyInstance, superseded: (() => boolean) | undefined) {
  if (!superseded) return;
  app.addHook("onRequest", async (request, reply) => {
    if (!superseded()) return;
    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    if (supersededHostAnswers.has(path)) return;
    return refuseRequest(request, reply, opensteerMovedError);
  });
}

/**
 * The same refusal for every WebSocket upgrade. No new one is accepted on purpose. Sockets already
 * open when Opensteer moved (a Runner's stream among them, whose answers are the terminal evidence
 * of work it already holds) are not closed here; they end as they would.
 */
function installSupersededUpgradeGate(
  app: FastifyInstance,
  superseded: (() => boolean) | undefined,
) {
  if (superseded) installUpgradeGate(app.server, () => (superseded() ? opensteerMovedError : null));
}

/** The routes this Host server registered: none if it was not made by `createHostServer`. */
/**
 * A device's policy as the person's own client reads it: every switch as stored, an omitted one
 * as allowed. Not what agents may use now (`deviceAccess`): with "Let agents use" off, a switch
 * the person turned on still reads on, and the client applies the master switch itself.
 */
function personDevicePolicy(policy: MachineAccessPolicy): MachineAccessPolicy {
  const allowed = deviceAllowed(policy);
  return {
    ...policy,
    use: allowed.use,
    browser: allowed.browser,
    apps: allowed.apps,
    agents: allowed.agents,
  };
}

export function registeredHostRoutes(
  app: FastifyInstance,
): readonly { readonly method: string; readonly url: string }[] {
  return hostRoutes.get(app) ?? [];
}

export async function createHostServer(
  dependencies: HostServerDependencies,
  options: { readonly logger?: boolean | Record<string, unknown> } = {},
): Promise<FastifyInstance> {
  if (dependencies.secretDigestKey.byteLength === 0) {
    throw new Error("createHostServer requires a non-empty secretDigestKey.");
  }
  const threadService = new ThreadService(dependencies);
  const app = withBrowserCookies(
    Fastify({
      // Whoever stands in front must close a quiet connection first. If the Home does, a call that
      // sets off at that moment is lost, and the proxy answers it 502 because it may not repeat it.
      // cloudflared closes after 90 s, Caddy after 2 min, Google's load balancer after 10 min.
      keepAliveTimeout: 620_000,
      routerOptions: { maxParamLength: 8192 },
      bodyLimit: maxWebSocketFrameBytes,
      logger: options.logger ?? false,
      requestIdHeader: false,
      logController: new HealthCheckLogController(["/healthz", "/ready"], {
        disableRequestLogging: (request) => {
          const path = (request.url ?? "").split("?", 1)[0] ?? "";
          return (
            hasAppAuthority(request.headers, {
              realOrigins: dependencies.appRealOrigins,
              appHostSuffix: dependencies.appHostSuffix,
            }) ||
            path.startsWith("/media/") ||
            path.startsWith(standardCdpConnectPrefix) ||
            path.startsWith("/hooks/v1/") ||
            path.startsWith("/v1/plugin-pages/") ||
            path.startsWith("/v1/integration-authorizations/") ||
            path === "/v1/plugin-oauth/callback" ||
            path === companyCallbackPath
          );
        },
      }),
    }),
    homeCookiePolicy(dependencies),
  );
  installTrustedProxy(app, dependencies.trustedProxy ?? "loopback-cloudflared");
  installClientAddress(app);
  installSupersededGate(app, dependencies.superseded);
  const isPluginPage = ({ headers }: IncomingMessage) =>
    hasAppAuthority(headers, {
      realOrigins: dependencies.appRealOrigins,
      appHostSuffix: dependencies.appHostSuffix,
    });
  installCompanyGate(app, dependencies.company, isPluginPage);
  installSealedHomeGate(app, dependencies.sealedHome);
  /** A sign-out route, once it knows the caller. */
  const removingDevice = (apply: () => Promise<void>) =>
    dependencies.sealedHome ? dependencies.sealedHome.removingDevice(apply) : apply();
  recordHostRoutes(app);
  const noSendKeys: ReadonlyMap<string, string> = new Map();
  const readSendKeys =
    (session: AuthenticatedHostSession["session"]) => async (ids: readonly MessageId[]) => {
      if (ids.length === 0) return noSendKeys;
      try {
        return await dependencies.store.personalMessageSendKeys(session.user.id, session.id, ids);
      } catch {
        // Optional metadata must not turn an accepted send into a failed acknowledgement.
        app.log.warn("Personal message send keys could not be read");
        return noSendKeys;
      }
    };
  const appBridge = new AppBridgeService({
    ...dependencies.pluginBridge,
    store: dependencies.store,
    agentTools: dependencies.agentTools,
    realtime: dependencies.realtime,
    ownerTools: dependencies.plugins,
    ...(dependencies.pluginData ? { pluginData: dependencies.pluginData } : {}),
  });
  const appGateway = new PluginPageGateway({
    pages: dependencies.pluginPages,
    bridge: appBridge,
    ...(dependencies.ui && {
      screensBridge: new PhoneScreensBridge({
        screens: dependencies.ui,
        ownerTools: dependencies.plugins,
        onRevoked: dependencies.pluginBridge.onRevoked,
        realtime: dependencies.realtime,
        ...(dependencies.pluginData ? { pluginData: dependencies.pluginData } : {}),
      }),
    }),
    identity: dependencies.authenticator.identity,
    devicesAllowed: () => dependencies.authenticator.devicesAllowed,
    signingKey: dependencies.appOriginSigningKey,
    canonicalOrigin: dependencies.discovery.document.canonicalOrigin,
    deploymentId: dependencies.discovery.document.deploymentId,
    realOrigins: dependencies.appRealOrigins,
    ...(dependencies.appHostSuffix ? { appHostSuffix: dependencies.appHostSuffix } : {}),
  });
  appGateway.installHttp(app);
  dependencies.pluginBridge.onRevoked((pluginId) => appGateway.revoke(pluginId));
  const stopFollowingLogins = dependencies.realtime.onSessionClosed((sessionId) =>
    appGateway.recheck(sessionId),
  );
  app.addHook("onClose", async () => stopFollowingLogins());
  dependencies.plugins?.gateway(appGateway);
  dependencies.assets?.register(app);
  if (dependencies.tabPreviews) {
    registerTabPreviewRoutes(app, {
      authenticator: dependencies.authenticator,
      tabPreviews: dependencies.tabPreviews,
    });
  }
  installPersonalVersionGate(app);
  installHostHttpBoundary(app);
  installRunnerIngressRule(app);
  await registerResponseCompression(app);
  const harnessCatalogs: HarnessCatalogInventoryStore = dependencies.harnessCatalogs ?? {
    recordHarnessCatalogs: (...args: Parameters<OpensteerStore["recordHarnessCatalogs"]>) =>
      dependencies.store.recordHarnessCatalogs(...args),
    listHarnessInstances: (options?: Parameters<OpensteerStore["listHarnessInstances"]>[0]) =>
      dependencies.store.listHarnessInstances(options),
  };
  const ownsHarnessCatalogReconciliations = !dependencies.harnessCatalogReconciliations;
  const harnessCatalogReconciliations =
    dependencies.harnessCatalogReconciliations ??
    new HarnessCatalogReconciliationOwner({
      catalogs: harnessCatalogs,
      onError: (environmentId, error) =>
        app.log.warn({ environmentId, err: error }, "Harness catalog reconciliation failed"),
      runners: dependencies.runners,
    });
  if (ownsHarnessCatalogReconciliations) {
    app.addHook("onClose", async () => harnessCatalogReconciliations.close());
  }
  const administration = new AdministrationService(dependencies, (id) =>
    harnessCatalogReconciliations.schedule(id),
  );
  const harnessAuthenticationCoordinator = dependencies.harnessAuthenticationCoordinator;
  // Older Runners don't invalidate their catalog after sign-in. Refresh in place:
  // a newer Runner may have already published its fresh observation.
  const stopCatalogRefresh = harnessAuthenticationCoordinator.onAuthenticated(
    (environmentId, accountId) => {
      harnessCatalogs.clearPreservedReadyCatalog?.(accountId);
      harnessCatalogReconciliations.schedule(environmentId, [accountId]);
    },
  );
  app.addHook("onClose", async () => {
    stopCatalogRefresh();
    harnessAuthenticationCoordinator.close();
  });
  const harnessSignInBrowser = new HarnessSignInBrowser({
    browserAvailable: (runnerId) =>
      dependencies.browser.resourcePlacements([runnerId]).some((placement) => placement.available),
    closeTab: async (ownerId, tabId, idempotencyKey) => {
      await dependencies.tabs.close({ kind: "person", ownerId }, [tabId], idempotencyKey);
      await dependencies.browser.closeEngineSignInPage(ownerId, tabId, idempotencyKey);
    },
    ensureProfile: async (ownerId, runnerId) =>
      (
        await dependencies.browser.ensureEngineSignInProfile({
          ownerId,
          runnerId,
          name: harnessSignInProfileName,
        })
      ).id,
    hasTab: (ownerId, tabId) =>
      dependencies.tabs.get(ownerId, tabId).then(
        () => true,
        () => false,
      ),
    onError: (error) => app.log.warn({ err: error }, "An AI engine sign-in tab did not close"),
    openTab: async (ownerId, target, idempotencyKey) =>
      (
        await dependencies.tabs.open(
          { kind: "person", ownerId, engineSignIn: true },
          target,
          idempotencyKey,
        )
      ).tab.tabId,
  });
  const stopFollowingSignIns = harnessSignInBrowser.follow(harnessAuthenticationCoordinator);
  app.addHook("onClose", async () => stopFollowingSignIns());
  await app.register(websocket, {
    errorHandler: endFailedWebSocket,
    options: {
      maxPayload: maxWebSocketPayloadBytes,
      perMessageDeflate: false,
    },
    preClose: closeWebSocketsWithin(webSocketShutdownGraceMs, httpShutdownGraceMs, app.server),
  });
  app.addContentTypeParser(
    ["application/octet-stream", "application/x-www-form-urlencoded", "text/plain"],
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  // Left as a stream: a run file may be far larger than any body this app buffers.
  app.addContentTypeParser(runFileTransferContentType, (_request, payload, done) =>
    done(null, payload),
  );
  const runnerChallenges = new PendingConnections();
  const phoneUpdates = new AgentPhoneUpdateHub({
    authenticator: dependencies.runnerAuthenticator,
    store: dependencies.store,
    release:
      dependencies.phoneUpdateRelease ??
      (() => dependencies.staticDistribution?.service.agentPhoneRelease ?? null),
    changed: () => dependencies.resourceRevisions.bump("machine"),
  });
  app.addHook("onClose", async () => phoneUpdates.close());
  // Until each had time to connect again, a device that hasn't may be asleep or on its way.
  let devicesComeBack = true;
  const cameBack = setTimeout(() => {
    devicesComeBack = false;
    dependencies.resourceRevisions.bump("machine");
  }, deviceReturnMs);
  cameBack.unref();
  app.addHook("onClose", async () => clearTimeout(cameBack));
  const auxiliaryChallenges = new PendingConnections();
  const browserSocketSessions = new WeakMap<
    object,
    {
      readonly session: AuthenticatedSession;
      readonly mode: "control" | "watch";
      readonly editing: 1 | 2 | undefined;
      readonly basicInput: 1 | undefined;
      readonly surfaceState: 1 | undefined;
      readonly mobileViewport: 1 | undefined;
      readonly passkeys: "native" | "notice" | undefined;
      readonly popups: boolean;
      readonly autofill: PersonFillVersion | undefined;
    }
  >();
  const realtimeSocketSessions = new WeakMap<
    object,
    AuthenticatedHostSession & { readonly accountGrantId?: string }
  >();
  const socketServer = app.websocketServer;
  const upgradeSocket = socketServer.handleUpgrade.bind(socketServer);
  socketServer.handleUpgrade = (request, socket, head, callback) => {
    const standardCdp = request.url?.startsWith(standardCdpConnectPrefix);
    if (!standardCdp && !realtimeSocketSessions.has(request))
      return upgradeSocket(request, socket, head, callback);
    // This server has no asynchronous verifyClient hook. ws copies the limit
    // into the connection's receiver synchronously during handleUpgrade.
    const { maxPayload: limit, perMessageDeflate } = socketServer.options;
    socketServer.options.maxPayload = standardCdp
      ? standardCdpMessageMaxBytes
      : personalClientFrameMaxBytes;
    if (!standardCdp) socketServer.options.perMessageDeflate = personalSocketCompression;
    try {
      upgradeSocket(request, socket, head, callback);
    } finally {
      if (limit === undefined) delete socketServer.options.maxPayload;
      else socketServer.options.maxPayload = limit;
      socketServer.options.perMessageDeflate = perMessageDeflate;
    }
  };
  registerPluginPageRoutes(
    app,
    dependencies.pluginTunnel,
    dependencies.pluginPages,
    () => dependencies.homeOrigins?.() ?? [dependencies.discovery.document.canonicalOrigin],
  );
  if (dependencies.plugins?.webhooks)
    registerPluginWebhookRoutes(app, {
      ...dependencies.plugins.webhooks,
      admit: (address) =>
        consumeAnonymousRateLimit(
          dependencies.store.database,
          `plugin-webhook:${address}`,
          120,
          new Date(),
        ),
    });
  registerIdentityRoutes(app, dependencies.authenticator, {
    assertOwner: (userId) => requirePersonalOwner(dependencies.store.database, userId),
  });
  const connectionRoutes = dependencies.connections
    ? {
        oauth: dependencies.connections,
        canonicalOrigin: dependencies.discovery.document.canonicalOrigin,
        // A networked Home answers agents at its public origin alone.
        loopbackOriginAliases: isLoopbackHostname(
          new URL(dependencies.discovery.document.canonicalOrigin).hostname,
        ),
        remoteOrigins: async () =>
          (await dependencies.personalRemoteAccess?.service.remoteOrigins()) ?? [],
        // Per client address as this Host's proxy policy vetted it: behind Remote access through
        // the account, the address the tunnel's edge saw.
        admit: (kind: ConnectionRouteLimit, address: string) =>
          consumeAnonymousRateLimit(
            dependencies.store.database,
            `mcp-oauth-${kind}:${address}`,
            connectionRouteLimits[kind],
            new Date(),
          ),
      }
    : undefined;
  if (connectionRoutes) registerConnectionRoutes(app, connectionRoutes);
  if (dependencies.enrollManagedWorkspace)
    registerManagedWorkspaceRoute(app, dependencies.enrollManagedWorkspace, (address) =>
      consumeAnonymousRateLimit(
        dependencies.store.database,
        `managed-workspace:${address}`,
        30,
        new Date(),
      ),
    );
  registerSessionExchangeRoute(app, {
    retryPortal: dependencies.retryPortal,
    personalRemoteAccess: dependencies.personalRemoteAccess?.service,
  });
  registerAgentCdpBridge(app, dependencies.browser, dependencies.runToolTokens);
  const agentOperations = dependencies.agentOperations;
  const liveWork = agentOperations?.liveWork;
  registerStandardCdpRoute(
    app,
    dependencies.browser,
    liveWork
      ? {
          note: (bindingId, tabId) => liveWork.note(bindingId, tabId),
          connectionOpened: (...opened) => agentOperations.connectionOpened?.(...opened),
        }
      : undefined,
    dependencies.sealedHome,
  );
  registerAgentToolRoute(app, {
    callers: dependencies.agentTools.options.callers,
    service: dependencies.agentTools,
    activity: dependencies.toolActivity,
    realtime: dependencies.realtime,
    secretDigestKey: dependencies.secretDigestKey,
  });
  registerAgentPageBindingRoute(
    app,
    dependencies.runToolTokens,
    dependencies.tabs,
    dependencies.agentTools.options.callers,
    (claims) => runBrowserCapability(dependencies.store, claims),
  );
  registerBrowserSourceWire(
    app,
    dependencies.browserSources,
    dependencies.discovery.document.canonicalOrigin,
  );
  const revalidateSession = async (context: HostApiServerContext) => {
    const current = await dependencies.authenticator.authenticateSession(context.headers, {
      mutation: true,
    });
    if (current.id !== context.session?.id)
      throw new OpensteerError({
        code: "unauthorized",
        message: "The approving session changed.",
      });
  };
  const browserSourceRpcOptions: BrowserSourceRpcOptions = {
    revalidateSession,
    service: dependencies.browserSources,
    passwords: dependencies.passwordSignIns,
    database: dependencies.store.database,
    canonicalOrigin: dependencies.discovery.document.canonicalOrigin,
    authority: dependencies.discovery,
    personal: dependencies.personalRemoteAccess !== undefined,
    deploymentName: async () =>
      (await dependencies.authenticator.identity.configuration()).deployment.name ?? "Opensteer",
    signInvitation: dependencies.signBrowserSourceInvitation,
    currentRoute: async () =>
      (await dependencies.personalRemoteAccess?.service.status())?.route ?? null,
  };
  const { deploymentId } = dependencies.discovery.document;
  registerIntegrationAuthorizationRoutes(app, {
    ...(dependencies.pluginOAuth ? { plugins: dependencies.pluginOAuth } : {}),
    attempts: dependencies.integrations.authAttempts,
    authenticator: dependencies.authenticator,
    deploymentId,
  });
  if (dependencies.pluginOAuth)
    registerPluginOAuthRoutes(
      app,
      dependencies.pluginOAuth,
      dependencies.authenticator,
      deploymentId,
    );
  if (dependencies.company)
    registerCompanyRoutes(app, {
      company: dependencies.company,
      attempts: dependencies.integrations.authAttempts,
      authenticator: dependencies.authenticator,
      deploymentId,
    });
  registerTriggerRoutes(app, dependencies.authenticator, dependencies.triggers.service);
  registerTriggerCdpBridge(app, dependencies.browser, dependencies.triggers.controlTokens);
  registerWatchCdpBridge(app, dependencies.browser, dependencies.triggers.watchBrowserTokens);

  // `superseded`: Opensteer moved to another computer and this Host starts no more work; the
  // desktop app's supervisor reads it here, where it already polls.
  app.get("/healthz", apiRead(), async () => ({
    ok: true,
    ...(dependencies.superseded?.() ? { superseded: true } : {}),
  }));
  registerAppCertificateRoute(app, {
    ...(dependencies.appHostSuffix ? { suffix: dependencies.appHostSuffix } : {}),
    eligible: dependencies.appCertificateNames ?? (async () => new Set<string>()),
  });
  app.get("/ready", apiRead(), async (request, reply) => {
    const remote = request.socket.remoteAddress ?? "";
    const isDirectLoopback =
      (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") &&
      request.headers["x-forwarded-for"] === undefined &&
      request.headers["x-forwarded-host"] === undefined &&
      request.headers["x-forwarded-proto"] === undefined &&
      request.headers.forwarded === undefined;
    if (!isDirectLoopback) return reply.code(404).send({ error: "Not found" });
    return { ok: true };
  });
  app.get("/.well-known/opensteer", apiRead(), async (request, reply) => {
    setBrowserSourceExtensionCors(reply, request.headers.origin);
    void reply.header("cache-control", "no-store");
    const proof = HostIdentityProofSchema.shape.nonce.safeParse(
      (request.query as { readonly proof?: unknown }).proof,
    );
    return HostDescriptorSchema.parse({
      kind: "personal",
      apiVersion: minimumServedApiVersion,
      currentApiVersion: hostApiVersion,
      authority: dependencies.discovery,
      bootstrapMethods: await advertisedBootstrapMethods(dependencies),
      capabilities: advertisedCapabilities(dependencies),
      ...(dependencies.appHostSuffix ? { appHostSuffix: dependencies.appHostSuffix } : {}),
      ...(proof.success && dependencies.signHostProof
        ? {
            identityProof: {
              nonce: proof.data,
              signature: dependencies.signHostProof(
                hostIdentityProofBytes({
                  nonce: proof.data,
                  document: dependencies.discovery.document,
                }),
              ),
            },
          }
        : {}),
    });
  });
  registerDesktopUpdateMaintenance(
    app,
    dependencies.authenticator,
    // A desktop app reports to this Home only through the local supervisor's routes below. A
    // Home without one (a Cloud Computer's) has no app to update, and says so rather than
    // telling the person to open Opensteer on a computer that has no such app.
    dependencies.localBootstrap
      ? (dependencies.personalRemoteAccess?.service.desktopUpdates ?? null)
      : null,
    dependencies.store.database,
  );
  if (dependencies.exportArchive)
    registerArchiveDownload(
      app,
      dependencies.authenticator,
      (userId) => requirePersonalOwner(dependencies.store.database, userId),
      async () => {
        if (dependencies.superseded?.()) return false;
        const row = await readMainComputer(dependencies.store.database);
        const standing = mainComputerStanding(row, new Date());
        // Moved, or sealed with its move's archive written: the copy that counts is elsewhere.
        return (
          standing !== "moved" &&
          !(standing === "moving" && (row?.change as { step?: string } | null)?.step === "waiting")
        );
      },
      dependencies.exportArchive,
    );
  if (dependencies.transferArchive)
    registerTransferArchiveDownload(app, dependencies.transferArchive);
  if (dependencies.moveCopies)
    registerMoveCopies(app, dependencies.moveCopies.copies, dependencies.moveCopies.offered);
  /**
   * A route that sends one of the person's commands: signed in as for any change, then the one
   * door, `commands.dispatch`, with the same context a Host API call has (AD10).
   */
  const personCommand = async (
    request: FastifyRequest,
    reply: FastifyReply,
    command: HostApiCommand,
  ): Promise<HostApiCommandOutput> => {
    const authenticated = await dependencies.authenticator.authenticateSessionContext(
      request.headers,
      { mutation: true },
    );
    const answer = await hostApiHandlers["commands.dispatch"]!(
      command as never,
      createHostApiContext(authenticated, request, reply, false),
    );
    return (answer as { readonly data: HostApiCommandOutput }).data;
  };
  // The Account link is its own subsystem: a Home on its own server links to an
  // Opensteer Account with no Remote access at all.
  if (dependencies.personalAccountLink) {
    // The Mac app's account-link steps are the person's commands: through the one door (AD10),
    // as the same table types the person's other apps send, each answered as this route always was.
    app.post(
      "/v1/personal-remote-access/account-link/proof",
      browserAction(),
      async (request, reply) => {
        const output = (await personCommand(request, reply, {
          type: "personal.accountLink.approve",
          idempotencyKey: randomUUID(),
          challenge: ApprovePersonalHostAccountLinkRequestSchema.parse(request.body),
        })) as Extract<HostApiCommandOutput, { type: "personal.accountLink.approve" }>;
        return reply.header("cache-control", "no-store").send(output.proof);
      },
    );
    app.post(
      "/v1/personal-remote-access/account-link/consume",
      browserAction(),
      async (request, reply) => {
        const output = (await personCommand(request, reply, {
          type: "personal.accountLink.complete",
          idempotencyKey: randomUUID(),
          completion: ConsumePersonalHostAccountLinkRequestSchema.parse(request.body),
        })) as Extract<HostApiCommandOutput, { type: "personal.accountLink.complete" }>;
        return reply.header("cache-control", "no-store").send(output.access);
      },
    );
    app.post(
      "/v1/personal-remote-access/account-link/resume",
      browserAction(),
      async (request, reply) => {
        ResumePersonalHostAccountLinkRequestSchema.parse(request.body);
        const output = (await personCommand(request, reply, {
          type: "personal.accountLink.resume",
          idempotencyKey: randomUUID(),
        })) as Extract<HostApiCommandOutput, { type: "personal.accountLink.resume" }>;
        return reply.header("cache-control", "no-store").send(output.access);
      },
    );
    // The Mac app's two unlink steps: the table's `personal.accountLink.unlink`, one step each,
    // through the door (AD10).
    for (const step of ["revoke-sessions", "remove-link"] as const)
      app.post(
        `/v1/personal-remote-access/account-unlink/${step}`,
        browserAction(),
        async (request, reply) => {
          PersonalHostAccountUnlinkStepRequestSchema.parse(request.body);
          await personCommand(request, reply, {
            type: "personal.accountLink.unlink",
            idempotencyKey: randomUUID(),
            step,
          });
          return reply.code(204).send();
        },
      );
  }
  // One optional subsystem, one registration decision. A Deployment without
  // Personal reachability does not answer on these paths at all, so no handler
  // repeats an availability check the router already made.
  if (dependencies.personalRemoteAccess) {
    const personalRemoteAccess = dependencies.personalRemoteAccess.service;
    const supervisor = dependencies.localBootstrap?.service;
    if (supervisor)
      registerPersonalRemoteExecutor(
        app,
        supervisor,
        personalRemoteAccess.administration,
        personalRemoteAccess.desktopUpdates,
        dependencies.personalTelemetry,
      );
    const detachAdministration = personalRemoteAccess.administration.subscribe(() =>
      dependencies.realtime.broadcast({ type: "host.personal-remote-access-changed" }),
    );
    // The Mac app, once this computer is the account's main computer, asking to be reachable from
    // the person's other devices: the person signed in here, so it is their command, the same
    // `personal.remoteAccess.request` Settings sends, through the one door (AD10). Its desktop
    // supervisor then carries it out like any other.
    app.post(
      "/v1/personal-remote-access/reach-request",
      browserAction(),
      async (request, reply) => {
        const { idempotencyKey } = RequestPersonalHostReachRequestSchema.parse(request.body);
        const output = (await personCommand(request, reply, {
          type: "personal.remoteAccess.request",
          idempotencyKey,
          intent: { action: "configure", mode: "connect", privateOrigin: null },
        })) as Extract<HostApiCommandOutput, { type: "personal.remoteAccess.request" }>;
        return reply.header("cache-control", "no-store").send(output.operation);
      },
    );
    app.addHook("onClose", async () => detachAdministration());
    app.get("/.well-known/opensteer/personal-access-route", apiRead(), async (_request, reply) => {
      const route = await personalRemoteAccess.accessRoute();
      if (!route) {
        throw new OpensteerError({ code: "not_found", message: "Personal access is disabled" });
      }
      return reply.header("cache-control", "no-store").send(route);
    });
    app.get("/v1/personal-remote-access", apiRead(), async (request, reply) => {
      const authenticated = await dependencies.authenticator.authenticateSessionContext(
        request.headers,
      );
      await requirePersonalOwner(dependencies.store.database, authenticated.session.user.id);
      return reply.header("cache-control", "no-store").send(await personalRemoteAccess.status());
    });
    app.put("/v1/personal-remote-access", browserAction(), async (request, reply) => {
      const caller = await dependencies.authenticator.authenticateSessionContext(request.headers, {
        mutation: true,
      });
      return reply
        .header("cache-control", "no-store")
        .send(
          await personalRemoteAccess.configure(
            caller,
            ConfigurePersonalRemoteAccessRequestSchema.parse(request.body),
            (effect) => afterResponse(reply, effect),
          ),
        );
    });
    app.put(
      "/v1/personal-remote-access/connect-projection",
      browserAction(),
      async (request, reply) => {
        const caller = await dependencies.authenticator.authenticateSessionContext(
          request.headers,
          {
            mutation: true,
          },
        );
        await personalRemoteAccess.publishConnectProjection(
          caller,
          PublishPersonalConnectProjectionRequestSchema.parse(request.body),
        );
        return reply.status(204).send();
      },
    );
    if (supervisor) {
      for (const rotate of [false, true]) {
        app.post(
          `/v1/personal-remote-access/executor/connect-${rotate ? "rotate" : "provision"}`,
          browserAction(),
          async (request, reply) => {
            supervisor.requireSupervisor(request.headers.authorization);
            const input = rotate
              ? RotateConnectCredentialRequestSchema.parse(request.body)
              : ProvisionConnectRequestSchema.parse(request.body);
            return reply
              .header("cache-control", "no-store")
              .send(await personalRemoteAccess.connectCredentialForExecutor(input, rotate));
          },
        );
      }
      app.delete(
        "/v1/personal-remote-access/executor/main-computer-lease",
        browserAction(),
        async (request, reply) => {
          supervisor.requireSupervisor(request.headers.authorization);
          await dependencies.mainComputer?.releaseLease?.();
          return reply.status(204).send();
        },
      );
      app.post(
        "/v1/personal-remote-access/executor/main-computer-lease/renew",
        browserAction(),
        async (request, reply) => {
          supervisor.requireSupervisor(request.headers.authorization);
          await dependencies.mainComputer?.renewLease?.();
          return reply.status(204).send();
        },
      );
    }
    app.delete(
      "/v1/personal-remote-access/connect-resource",
      browserAction(),
      async (request, reply) => {
        const caller = await dependencies.authenticator.authenticateSessionContext(
          request.headers,
          {
            mutation: true,
          },
        );
        const response = await personalRemoteAccess.revokeConnectResource(
          caller,
          RevokeConnectRequestSchema.parse(request.body),
        );
        return reply
          .header("cache-control", "no-store")
          .send(RevokeConnectResponseSchema.parse(response));
      },
    );
  }

  /**
   * Refuses to pull an AI engine out from under work that is still running.
   *
   * Signing a profile out closes the shared adapter on the Runner, which ends
   * every session on that profile. Unlike disabling, sign-out writes nothing
   * durable to serialize on, so this read cannot be the authority: it is the
   * courtesy that gives the person a good error without a Runner round-trip,
   * and the Runner refuses the same request outright if a run is executing on
   * the profile when it arrives.
   */
  const assertHarnessIsIdle = async (
    environmentId: EnvironmentId,
    harnessInstanceId: HarnessInstanceId,
    action: string,
  ): Promise<void> => {
    if (!(await dependencies.store.hasActiveRunForHarness(environmentId, harnessInstanceId))) {
      return;
    }
    throw new OpensteerError({
      code: "conflict",
      message: `This AI engine is still running work (including any voice call); stop it or wait for it to finish before ${action}`,
      retryable: true,
    });
  };

  /**
   * The extra authority destructive actions need on an existing-CLI profile.
   *
   * An ambient profile is the machine's own provider installation. Signing it
   * out or retiring Opensteer's record of it reaches into a person's real CLI
   * on their own computer, which is not something the Deployment's
   * administrators get to do on their behalf. Creating, renaming, and disabling
   * touch only Opensteer's record and stay administrator-managed, and a
   * Deployment-owned Runner has no such person to defer to.
   */
  const admitAmbientDestructiveAction = async (
    userId: UserId,
    environmentId: EnvironmentId,
    stateKind: HarnessInstanceStateKind,
  ): Promise<void> => {
    if (stateKind !== "ambient") return;
    const runnerOwner = await dependencies.store.environmentRunnerOwner(environmentId);
    if (runnerOwner === null || runnerOwner === userId) return;
    throw new OpensteerError({
      code: "forbidden",
      message:
        "This existing CLI belongs to its owner's own computer; only they can sign it out or remove it",
    });
  };

  /** Resolves one work location and applies its profile-management authority. */
  const admitHarnessManagement = async (userId: UserId, environmentIdInput: string) => {
    return administration.admitHarnessManagement({ userId }, environmentIdInput);
  };

  /** Resolves the work location and settles, in one place for all three
   * methods, whether this person is entitled to sign an AI engine in on it. */
  const admitHarnessAuthentication = async (
    userId: UserId,
    params: { readonly environmentId: string; readonly harnessInstanceId: string },
    use?: "sign-in" | "refresh",
  ): Promise<Awaited<ReturnType<typeof managedHarnessAuthenticationTarget>>> => {
    const environment = await admitHarnessManagement(userId, params.environmentId);
    const target = await managedHarnessAuthenticationTarget(
      dependencies.store,
      params,
      environment,
      use,
    );
    if (includedProfile(target.harness.config))
      throw new OpensteerError({ code: "conflict", message: "Opensteer manages this AI." });
    return target;
  };

  /** Registered only for an exact-loopback Host. Source development may read
   * its own bootstrap document without a second credential; packaged Personal
   * mode additionally requires the app-held owner-claim capability. The
   * route does not exist on a Host reachable from another machine. */
  if (dependencies.localBootstrap) {
    const localBootstrap = dependencies.localBootstrap.service;
    // Same-machine supervisors, the development web server among them, read it before attaching.
    app.get(
      "/v1/local-bootstrap",
      { config: { ...unversionedRoute, browser: "api" } },
      async (request, reply) => {
        // A browser can be made to issue a cross-origin GET, so refuse any request
        // that announces an origin other than this Host's own. Same-machine
        // supervisors send this Host's exact Origin.
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== dependencies.authenticator.publicOrigin) {
          throw new OpensteerError({ code: "forbidden", message: "Request origin is not allowed" });
        }
        return reply
          .header("cache-control", "no-store")
          .send(await localBootstrap.describe(request.headers.authorization));
      },
    );
  }

  const requireRpcSession = (context: HostApiServerContext) => {
    if (!context.session) {
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    }
    return context.session;
  };
  const requireAgentWork = () => {
    if (!dependencies.agentOperations)
      throw new OpensteerError({
        code: "conflict",
        message: "Connected agents can’t work directly in this Opensteer.",
      });
    return dependencies.agentOperations;
  };

  const machineRegistryRows = async (
    ownerId: UserId,
    store: OpensteerStore,
    page?: {
      readonly runnerIds: readonly RunnerId[];
      readonly pendingIds: readonly string[];
      readonly asOf: Date;
    },
  ): Promise<Omit<MachineProjectionInput, "deploymentOwnsMainComputer">> => {
    await requirePersonalOwner(store.database, ownerId);
    const includeDeployment = true;
    const [left, runnerPage, pendingRunners] = await Promise.all([
      leftCloudComputers(store.database, ownerId),
      store.listRunners({
        includeDeployment,
        includeOtherOwners: includeDeployment,
        limit: machinePageLimit,
        ownerId,
        ...(page ? { ids: page.runnerIds } : {}),
      }),
      store.listPendingRunnerEnrollments({
        includeDeployment,
        limit: machinePageLimit,
        ownerId,
        ...(page ? { ids: page.pendingIds, asOf: page.asOf } : {}),
      }),
    ]);
    // A revoked computer has no row to report against, so its directories are
    // not this page's to compare either.
    const active = runnerPage.runners.filter((runner) => runner.revokedAt === null);
    const environmentIds = [
      ...new Set(active.flatMap((runner) => runner.moduleDescriptors.agents?.environmentIds ?? [])),
    ];
    // Counted only for `machines.list`, in the read that returns it; the resource leaves it out.
    const threadsByEnvironment = page
      ? new Map<EnvironmentId, number>()
      : await store.countLiveThreadsByEnvironment(environmentIds);
    // Access is read only for the machines this viewer manages and only for the
    // ones that can have any: reach is not disclosed to anyone else, and a
    // machine that does not advertise `shell` — an older Runner, a Windows one,
    // one whose helper is missing — has no access to report, so it gets none
    // rather than controls the write side would refuse.
    //
    // Management is the one rule `requireMachineAccessManagement` and the
    // authoritative write both use, read from the same effective ownership
    // rather than re-derived from `instanceRole` here.
    //
    // Apps belong to one person's account, so administrator management of a
    // Deployment-owned machine does not make that administrator its effective
    // owner. They are not a `shell` fact: a computer can lend one app without
    // accepting connections at all, so ownership is resolved for every machine
    // that advertises either module.
    const manageable = active;
    const ownership =
      manageable.length === 0
        ? new Map<RunnerId, MachineOwnershipRecord>()
        : await store.effectiveMachineOwners(manageable.map((runner) => runner.id));
    const managed = manageable.filter((runner) => {
      const owners = ownership.get(runner.id);
      return owners !== undefined && machineIsManagedBy(owners, ownerId);
    });
    const apps = new Map<string, readonly MachineAppStatus[]>();
    const computerViews = new Map<
      string,
      { ownerViews: Awaited<ReturnType<ComputerViewService["list"]>>; ownerViewVersion?: number }
    >();
    const computerUseSessions = new Map<string, readonly ComputerUseSessionSummary[]>();
    const computerUseDisplayStreamSupported = new Map<string, boolean>();
    const computerUsePolicies = new Map<string, { readonly appApproval: "ask" | "automatic" }>();
    for (const runner of manageable) {
      if (ownership.get(runner.id)?.effectiveOwner !== ownerId) continue;
      const reported = dependencies.computerApps.status(runner.id);
      if (reported !== null) apps.set(runner.id, reported);
      const display = dependencies.computerApps.displayStream(runner.id);
      computerUseDisplayStreamSupported.set(
        runner.id,
        display !== null && display !== "unsupported",
      );
      if (dependencies.computerViews)
        computerViews.set(runner.id, {
          ownerViews: await dependencies.computerViews.list(ownerId, runner.id),
          ...(dependencies.computerApps.ownerViewSupported(runner.id) &&
          runner.device?.form !== "phone"
            ? { ownerViewVersion: clientMacOwnerViewVersion }
            : {}),
        });
      const sessions = dependencies.computerUse?.sessionsForRunner(runner.id);
      if (sessions) computerUseSessions.set(runner.id, sessions);
      // Only Macs use automatic app approval policies.
      const integrationsPlatform = runner.moduleDescriptors.integrations?.platform;
      if (
        integrationsPlatform !== "darwin" &&
        runner.moduleDescriptors.shell?.platform !== "darwin"
      )
        continue;
      computerUsePolicies.set(runner.id, {
        appApproval:
          deviceReachRule(
            ruledDevice({ ...runner.accessPolicy, rules: runner.accessRules }),
            "apps",
          ) === "allow"
            ? "automatic"
            : "ask",
      });
    }
    const access = new Map<string, MachineAccessView>(
      await Promise.all(
        managed.map(async (runner): Promise<[string, MachineAccessView]> => {
          const stored = await store.listActiveShellSessions(runner.id);
          // The row's counters are zero until a session ends, so the live ones
          // are overlaid from the hub; a session the hub no longer holds is
          // one whose final counters are already written.
          const live = dependencies.shellControl.liveSessionBytes(runner.id);
          return [
            runner.id,
            {
              activeSessions: stored.map((summary) => ({ ...summary, ...live.get(summary.id) })),
              ownerReachAvailable: ownership.get(runner.id)?.effectiveOwner !== null,
              policy: personDevicePolicy(runner.accessPolicy),
              preset: runner.accessRules.preset,
              revision: runner.accessPolicyRevision,
            },
          ];
        }),
      ),
    );
    return {
      access,
      apps,
      computerUseSessions,
      computerViews,
      computerUseDisplayStreamSupported,
      computerUsePolicies,
      pendingRunners,
      runners: runnerPage.runners.map((runner) => {
        const live = dependencies.runners.identityForRunner(runner.id);
        return {
          updateRequired: runner.updateRequired,
          signInRequired: runner.signInRequiredAt !== null,
          unconfirmed: devicesComeBack,
          leftBehind: left.has(runner.id),
          phoneUpdate: phoneUpdates.projection(runner.id, runner.connectionGeneration, !!live),
          allowedModules: runner.allowedModules,
          capabilities: runner.capabilities,
          asleepSince: runner.revokedAt
            ? null
            : (dependencies.runners.asleepSince(runner.id, runner.connectionGeneration) ??
              (!live &&
              runner.asleepSince &&
              Date.now() - runner.asleepSince.getTime() < runnerMaxAsleepDurationMs
                ? runner.asleepSince
                : null)),
          agentsStoppedSince: runner.revokedAt
            ? null
            : dependencies.runners.agentsStoppedSince(runner.id, runner.connectionGeneration),
          connected: !!live,
          device: runner.device,
          facts: runner.facts ?? null,
          enrollmentId: runner.enrollmentId,
          ephemeral: runner.ephemeral,
          id: runner.id,
          kind: runner.kind,
          lastSeenAt: runner.lastSeenAt,
          modules: runner.moduleDescriptors,
          name: runner.name,
          ownerKind: runner.ownerKind,
          ownerName: runner.ownerName,
          deviceProfile: runner.deviceProfile,
          ownedByViewer: runner.ownerUserId === ownerId,
          readiness: live
            ? moduleReadiness(runner.id, runner.moduleDescriptors.browser?.wireVersion)
            : new Map(),
          revokedAt: runner.revokedAt,
          // Only a live connection says which build it runs.
          runtimeVersion: live?.runtimeVersion ?? null,
        };
      }),
      threadsByEnvironment,
    };
  };

  /**
   * What each of a Runner's modules last said about itself. Only a live
   * connection has an answer, so a disconnected computer reports nothing and
   * the projection shows its modules as unavailable rather than as ready.
   */
  const moduleReadiness = (runnerId: RunnerId, browserSnapshotVersion: number | undefined) => {
    const readiness = new Map<RunnerModuleName, MachineModuleSummary>();
    for (const module of RunnerModuleNameSchema.options) {
      const reported = dependencies.runners.moduleReadiness(runnerId, module);
      if (reported === undefined) continue;
      const browserIncompatibility =
        module === "browser" ? browserRuntimeCompatibilityReason(browserSnapshotVersion) : null;
      if (browserIncompatibility !== null) {
        readiness.set(module, {
          checkedAt: null,
          detail: browserIncompatibility,
          readiness: "unavailable",
        });
        continue;
      }
      readiness.set(module, { checkedAt: null, detail: null, readiness: reported });
    }
    return readiness;
  };

  const machineSummaries = async (
    ownerId: UserId,
    page?: {
      readonly tx: PersonalMutationTransaction;
      readonly deviceIds: readonly string[];
      readonly pendingIds: readonly string[];
      readonly asOf: Date;
    },
  ) => {
    const store = page ? new OpensteerStore(page.tx) : dependencies.store;
    const ids = page?.deviceIds.map((id) => DeviceIdSchema.parse(id));
    const [devices, drivers] = await Promise.all([
      store.listDevices({
        ownerId,
        includeDeployment: true,
        limit: machinePageLimit,
        ...(ids ? { ids } : {}),
      }),
      store.listDeviceDrivers({ includeDetached: true, ...(ids ? { deviceIds: ids } : {}) }),
    ]);
    const platforms = new Map(devices.devices.map((device) => [device.id, device.platform]));
    const registry = await machineRegistryRows(
      ownerId,
      store,
      page && {
        // The Runners that speak for a device directly: its own app, an Android phone's helper.
        runnerIds: [
          ...new Set(
            drivers
              .filter(
                ({ deviceId, role }) =>
                  deviceDriverRouting(role, platforms.get(deviceId)) === "direct",
              )
              .map(({ runnerId }) => runnerId),
          ),
        ],
        pendingIds: page.pendingIds,
        asOf: page.asOf,
      },
    );
    const rules = await readDeviceRulebook(store.database, ownerId);
    const access = new Map(registry.access);
    const computerViews = new Map(registry.computerViews);
    const computerUseSessions = new Map(registry.computerUseSessions);
    const visibleDeviceIds = new Set(devices.devices.map(({ id }) => id));
    const driverIds = [
      ...new Set(
        drivers
          .filter(({ deviceId }) => visibleDeviceIds.has(deviceId))
          .map(({ runnerId }) => runnerId),
      ),
    ];
    const named =
      driverIds.length > 0
        ? await store.database
            .selectFrom("runners")
            .select(["id", "name", "revokedAt", "connectionGeneration"])
            .where("id", "in", driverIds)
            .execute()
        : [];
    const byRunner = new Map(named.map((runner) => [runner.id, runner]));
    const { policy } = store.company;
    const refusedRunner = (kind: "main" | "local" | "managed") => runnerRefused(policy, kind);
    // Which computer is the main one matters only while the others may not come.
    const kinds =
      refusedRunner("local") && driverIds.length > 0
        ? await store.database
            .selectFrom("runners")
            .select(["id", "kind"])
            .where("id", "in", driverIds)
            .execute()
        : [];
    const runnerKinds = new Map(kinds.map((runner) => [runner.id, runner.kind]));
    const refused = {
      login: dependencies.authenticator.devicesRefused,
      runner: (id: RunnerId) => refusedRunner(runnerKinds.get(id) ?? "local"),
    };
    const inputs = await Promise.all(
      devices.devices.map(async (device) => {
        const bindings = drivers.filter((binding) => binding.deviceId === device.id);
        const view = projectDeviceDrivers(
          device,
          bindings,
          dependencies.computerApps,
          byRunner,
          dependencies.runners,
        );
        const { selfRunnerId } = view;
        // A phone migrated from its screen helper keeps the helper's id: the Runner's policy under
        // that id is not the device's.
        if (!selfRunnerId || !access.has(device.id))
          access.set(device.id, {
            activeSessions: [],
            ownerReachAvailable: true,
            policy: personDevicePolicy(device.accessPolicy),
            preset: deviceRules(device.accessPolicy).preset,
            revision: device.accessPolicyRevision,
          });
        if (dependencies.computerViews)
          computerViews.set(device.id, {
            ...computerViews.get(selfRunnerId ?? device.id),
            ownerViews: await dependencies.computerViews.list(ownerId, device.id),
          });
        computerUseSessions.set(
          device.id,
          dependencies.computerUse?.sessionsForRunner(device.id) ?? [],
        );
        return {
          device,
          ...view,
          phoneAccess: allowedLevel(rules.thing(device.id, "screen")),
          refused: deviceRefused(device.kind, view.drivers, refused),
        };
      }),
    );
    return projectMachines({
      ...registry,
      pendingRunners: registry.pendingRunners.map((pending) => ({
        ...pending,
        refused: refusedRunner("local"),
      })),
      access,
      computerViews,
      computerUseSessions,
      devices: inputs,
      deploymentOwnsMainComputer: true,
    });
  };

  const listMachines = async (owner: UserId) => {
    const summaries = await machineSummaries(owner);
    const workspace = await dependencies.managedWorkspace?.workspaceFor?.(owner);
    const exits = dependencies.browser.hosted?.exits;
    return hostApi["machines.list"].success.parse({
      ...(exits?.view ? { browserExit: exits.view } : {}),
      machines: summaries.map((summary) => {
        const machine = exits?.project(summary) ?? summary;
        const live = machine.selfRunnerId
          ? dependencies.runners.liveMachineFacts?.(machine.selfRunnerId)
          : undefined;
        if (
          workspace &&
          workspace.runnerId === machine.selfRunnerId &&
          machine.status === "offline"
        )
          return { ...machine, workspaceReturn: workspace.workspaceReturn };
        return live ? { ...machine, live } : machine;
      }),
    });
  };
  const personalResources = new PersonalResources(dependencies, machineSummaries);
  const personalReads = createPersonalReads(dependencies, personalResources, readSendKeys);
  const coreRpcHandlers = {
    ...createReferenceHandlers(dependencies.store, resolvePersonalReferences),
    ...createAssetUrlHandlers(dependencies.assets),
    ...createTranscriptFileHandlers(dependencies.transcriptFiles),
    ...createVoiceHandlers({ ...dependencies, threads: threadService }),
    "agentPhone.target.get": async (_input, context) => {
      requireRpcSession(context);
      return rpcSuccess(
        hostApi["agentPhone.target.get"].success.parse(await agentPhoneHostTarget(dependencies)),
      );
    },
    "tabs.get": async (input, context) =>
      rpcSuccess(await dependencies.tabs.get(requireRpcSession(context).user.id, input.tabId)),
    "tabs.state": async (_input, context) =>
      rpcSuccess(await dependencies.tabs.bootstrap(requireRpcSession(context).user.id, 240 * 1024)),
    "attachment.get": async (input, context) =>
      rpcSuccess(
        await dependencies.attachments.get(input.attachmentId, requireRpcSession(context).user.id),
      ),
    "attachment.upload": async (input, context) => {
      if (!context.binaryBody)
        throw new OpensteerError({ code: "bad_request", message: "Binary upload body required" });
      return rpcSuccess(
        await dependencies.attachments.upload({
          attachmentId: input.attachmentId,
          userId: requireRpcSession(context).user.id,
          body: context.binaryBody,
          signal: context.signal,
        }),
      );
    },
    "attachment.content": async (input, context) =>
      rpcSuccess(
        hostApi["attachment.content"].success.parse(
          await dependencies.attachments.contentForUser(
            input.attachmentId,
            requireRpcSession(context).user.id,
          ),
        ),
      ),
    "automaticModels.get": async (_input, context) =>
      rpcSuccess(await readAutomaticModelPreview(dependencies, requireRpcSession(context).user.id)),
    "harness.authentication.get": async (input, context) => {
      const target = await admitHarnessAuthentication(requireRpcSession(context).user.id, input);
      const envelope = await harnessAuthenticationCoordinator.read(
        target,
        AbortSignal.timeout(30_000),
      );
      return rpcSuccess(envelope);
    },
    "harness.catalog.refresh": async (input, context) => {
      const userId = requireRpcSession(context).user.id;
      // Single-account refreshes and explicit `force: true` always bypass the
      // 15s stale-while-revalidate floor; only environment-wide passive
      // revalidations (e.g. opening the model picker) coalesce inside it.
      const force = input.force === true || input.harnessInstanceId !== undefined;
      let environmentId: EnvironmentId;
      let targetHarnesses: HarnessInspectionDefinitions;
      if (input.harnessInstanceId !== undefined) {
        const target = await admitHarnessAuthentication(
          userId,
          {
            environmentId: input.environmentId,
            harnessInstanceId: input.harnessInstanceId,
          },
          "refresh",
        );
        environmentId = target.environment.id;
        targetHarnesses = [target.harness];
      } else {
        const environment = await admitHarnessManagement(userId, input.environmentId);
        environmentId = environment.id;
        const runnerIdentity = dependencies.runners.identityForEnvironment(environmentId);
        if (!runnerIdentity) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this computer before refreshing its models",
            retryable: true,
          });
        }
        if (force && runnerIdentity.modules.agents) {
          await ensureDefaultHarnesses(
            dependencies.store,
            environmentId,
            runnerIdentity.modules.agents,
          );
        }
        const instances = await dependencies.store.listHarnessInstances({
          environmentIds: [environment.id],
        });
        targetHarnesses = instances
          .filter((instance) => instance.enabled && instance.removedAt === null)
          .map(harnessInspectionDefinition);
      }
      if (!dependencies.runners.identityForEnvironment(environmentId)) {
        throw new OpensteerError({
          code: "conflict",
          message: "Reconnect this computer before refreshing its models",
          retryable: true,
        });
      }
      if (targetHarnesses.length === 0) return rpcSuccess({});
      const existing = await dependencies.store.listHarnessCatalogs(
        [environmentId],
        targetHarnesses.map((entry) => entry.id),
        // It drops a record that is not ready: one that only waits for its lease is kept.
        { recorded: true },
      );
      const existingById = new Map(existing.map((record) => [record.harnessInstanceId, record]));
      // Non-forced environment-wide revalidation (e.g. picker open) respects the
      // 15-second freshness floor and the auth-required backoff window so bursts
      // across tabs/devices share cached results without hammering signed-out CLIs.
      let toInspect = targetHarnesses;
      if (!force) {
        const nowMs = Date.now();
        toInspect = targetHarnesses.filter((entry) => {
          const record = existingById.get(entry.id);
          if (!record) return true;
          if (record.catalog.status === "authentication-required") {
            const retryAt =
              dependencies.runners.harnessCatalogRetryAt?.(environmentId, record.catalog) ??
              record.capturedAt.getTime() + harnessCatalogAuthRetryMs;
            return nowMs >= retryAt;
          }
          return nowMs - record.capturedAt.getTime() >= harnessCatalogRevalidateFloorMs;
        });
        if (toInspect.length === 0) return rpcSuccess({});
      }
      // Non-destructive for ready catalogs (keep models on screen while
      // refreshing and retain last-good models on a single transient probe error);
      // for non-ready catalogs on an explicit refresh, discard any superseded
      // prompt first so a failed replacement never leaves a stale sign-in/error lingering.
      const deadline = AbortSignal.timeout(interactiveRunnerRequestTimeoutMs);
      try {
        if (force) {
          for (const target of toInspect) {
            dependencies.runners.resetHarnessCatalogBackoff?.(environmentId, target.id);
            const record = existingById.get(target.id);
            if (record && record.catalog.status !== "ready") {
              harnessCatalogs.clearPreservedReadyCatalog?.(target.id);
              await dependencies.store.discardHarnessCatalog(environmentId, target.id);
            } else {
              harnessCatalogs.clearPreservedReadyCatalog?.(target.id, undefined, {
                clearRetained: false,
              });
            }
          }
        }
        await inspectAndRecordHarnessCatalogs({
          catalogs: harnessCatalogs,
          environmentId,
          fresh: true,
          harnesses: toInspect,
          ...(force ? {} : { priority: "background" as const }),
          runners: dependencies.runners,
          signal: AbortSignal.any([context.signal, deadline]),
        });
      } catch (error) {
        if (!deadline.aborted) throw error;
        throw new OpensteerError({
          code: "timeout",
          message: "This computer didn't answer in time. Try again.",
          retryable: true,
        });
      }
      return rpcSuccess({});
    },
    "harness.modelServers.discover": async (input, context) => {
      const environment = await admitHarnessManagement(
        requireRpcSession(context).user.id,
        input.environmentId,
      );
      if (input.address !== undefined && !parseHttpEndpointBaseUrl(input.address)) {
        throw new OpensteerError({
          code: "bad_request",
          message:
            "Enter an http:// or https:// address without a username, password, query or fragment",
        });
      }
      const servers = await dependencies.runners.discoverModelServers(
        environment.id,
        input.address,
        context.signal,
      );
      return rpcSuccess({ servers: [...servers] });
    },
    "harness.mcpServers.list": async (input, context) => {
      const target = await admitHarnessAuthentication(requireRpcSession(context).user.id, input);
      const servers = await dependencies.runners.mcpServers(
        target.environment.id,
        { harness: target.harness },
        context.signal,
      );
      return rpcSuccess({ servers: [...servers] });
    },
    "machine.access.history": async (input, context) => {
      const session = requireRpcSession(context);
      await requireMachineAccessManagement(
        dependencies.store,
        { userId: session.user.id },
        input.runnerId,
      );
      // The store bounds this page to both the item limit and 16 MiB serialized,
      // trimming trailing sessions and re-pointing the cursor when a flooded
      // audit would overrun it.
      const page = await dependencies.store.listShellHistory({
        ...(input.before ? { before: input.before } : {}),
        limit: input.limit,
        runnerId: input.runnerId,
      });
      return rpcSuccess(
        hostApi["machine.access.history"].success.parse({
          nextCursor: page.nextCursor,
          sessions: page.sessions.map((entry) => ({
            ...entry,
            endedAt: entry.endedAt?.toISOString() ?? null,
          })),
        }),
      );
    },
    "problems.get": async (_input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      if (!dependencies.problems)
        throw new OpensteerError({
          code: "not_found",
          message: "This Opensteer has no problem report",
        });
      // These folder names are only for the enrolled workspace's owner. They
      // never enter HomeProblems, which also supplies the operator and agents.
      const workspace = await dependencies.managedWorkspace?.identify(
        dependencies.store.database,
        ownerId,
      );
      const disk = workspace && dependencies.runners.workspaceDisk(workspace.environmentId);
      return rpcSuccess(
        hostApi["problems.get"].success.parse({
          ...(await dependencies.problems.view()),
          ...(disk ? { workspaceDisk: disk } : {}),
        }),
      );
    },
    "mainComputer.change.preview": async (_input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      await requirePersonalOwner(dependencies.store.database, ownerId);
      const [work, machines] = await Promise.all([
        followingWork(dependencies.store.database, ownerId),
        machineSummaries(ownerId),
      ]);
      return rpcSuccess({ ...work, devices: mainComputerDevices(machines) });
    },
    "machines.workspaceRunning": async (_input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      const { database } = dependencies.store;
      await requirePersonalOwner(database, ownerId);
      const workspace = await dependencies.managedWorkspace?.identify(database, ownerId);
      // The main computer can be another one. And of one that is away, or doesn't list what an agent
      // detached, nobody knows all that runs there.
      const runner =
        workspace && dependencies.runners.identityForEnvironment(workspace.environmentId);
      if (!workspace || !runner?.capabilities.includes(leftWorkCapability)) return rpcSuccess({});
      const [tasks, kept] = await Promise.all([
        runningOnComputer(database, ownerId, workspace.environmentId),
        // One that does not list its services may keep some, and the page says so.
        runner.capabilities.includes(keptServicesCapability)
          ? keptServices(database, ownerId, workspace.environmentId)
          : undefined,
      ]);
      const services = kept?.map(({ name, label }) => ({ name, label }));
      return rpcSuccess({ tasks, ...(services ? { services } : {}) });
    },
    "machines.services.list": async (_input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      const { database } = dependencies.store;
      await requirePersonalOwner(database, ownerId);
      const kept = await keptServices(database, ownerId);
      return rpcSuccess({
        services: kept.map(({ stopping, ...service }) => ({
          ...service,
          ...(stopping ? { stopping: true as const } : {}),
        })),
      });
    },
    "access.get": async (_input, context) =>
      rpcSuccess(
        await accessView(
          dependencies.store.database,
          requireRpcSession(context).user.id,
          null,
          dependencies.pluginStanding,
          { reach: true },
        ),
      ),
    "machines.wakeWorkspace": async ({ environmentId }, context) => {
      const ownerId = requireRpcSession(context).user.id;
      await requirePersonalOwner(dependencies.store.database, ownerId);
      if (!dependencies.managedWorkspace)
        throw new OpensteerError({
          code: "not_found",
          message: "This Home has no Linux workspace.",
        });
      await dependencies.managedWorkspace.request(ownerId, environmentId, context.signal);
      return rpcSuccess({});
    },
    "machines.list": async (_input, context) =>
      rpcSuccess(await listMachines(requireRpcSession(context).user.id)),
    "thread.messages.list": async (input, context) => {
      const page = await readThreadHistory(dependencies.store.database, {
        threadId: input.threadId,
        ownerId: requireRpcSession(context).user.id,
        ...(input.before ? { before: input.before } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.aroundMessageId ? { aroundMessageId: input.aroundMessageId } : {}),
        maxItems: input.limit ?? 100,
      });
      if (!page) throw new OpensteerError({ code: "not_found", message: "Task not found" });
      return rpcSuccess({
        ...page,
        messages: await withClientSendKeys(page.messages, readSendKeys(requireRpcSession(context))),
      });
    },
    "browser.searchSuggestions.get": async (input) =>
      rpcSuccess(await searchSuggestions(input.query, dependencies.fetch ?? globalThis.fetch)),
    "browser.contextCandidate.get": async (input, context) =>
      rpcSuccess(
        await dependencies.browser.readContextCandidate(requireRpcSession(context).user.id, input),
      ),
    "browser.hosted.open": async (input, context) => {
      const session = requireRpcSession(context);
      await requirePersonalOwner(dependencies.store.database, session.user.id);
      const hosted = dependencies.browser.hosted;
      if (!hosted) return rpcSuccess({ closed: true as const });
      if (input.watch) await dependencies.tabs.get(session.user.id, TabIdSchema.parse(input.tabId));
      const parent = context.headers[desktopBrowserParentHeader] ?? context.headers.origin;
      if (parent !== undefined && typeof parent !== "string")
        throw new OpensteerError({ code: "bad_request", message: "Invalid browser parent" });
      return rpcSuccess(
        await hosted.open(session.user.id, session.id, input, context.signal, parent),
      );
    },
    "browser.hosted.hint": async (input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      await requirePersonalOwner(dependencies.store.database, ownerId);
      const hosted = dependencies.browser.hosted;
      if (!hosted) throw new OpensteerError({ code: "not_found", message: "Browser unavailable." });
      const { catalog } = hosted.check(ownerId, input.browserId);
      const { tabIds, layout, closeTabIds } = await catalog.hint(input);
      const tabs = await Promise.all(tabIds.map((id) => dependencies.tabs.get(ownerId, id)));
      return rpcSuccess({ tabs, layout, closeTabIds });
    },
    "browser.history.get": async (input, context) =>
      rpcSuccess(await dependencies.browser.readHistory(requireRpcSession(context).user.id, input)),
    "browser.history.icons.get": async (input, context) =>
      rpcSuccess(
        await dependencies.browser.readHistoryIcons(requireRpcSession(context).user.id, input),
      ),
    "browser.tabIcon.get": async (input, context) =>
      rpcSuccess(await dependencies.browser.readTabIcon(requireRpcSession(context).user.id, input)),
    "browser.tabStill.get": async (input, context) =>
      rpcSuccess(
        await dependencies.browser.readTabStill(requireRpcSession(context).user.id, input),
      ),
    "thread.backgroundWork.get": async ({ threadId }, context) =>
      rpcSuccess({
        output: await threadService.readBackgroundWork(
          { kind: "person", userId: requireRpcSession(context).user.id },
          threadId,
          AbortSignal.timeout(35_000),
        ),
      }),
    "thread.browserUsage.get": async (input, context) => {
      const ownerId = requireRpcSession(context).user.id;
      const thread = await dependencies.store.getThreadForOwner(input.threadId, ownerId);
      if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
      return rpcSuccess(
        hostApi["thread.browserUsage.get"].success.parse({
          threadId: thread.id,
          uses: await dependencies.store.getThreadBrowserUsage({ ...input, ownerId }),
        }),
      );
    },
    "run.attempts.list": async (input, context) => {
      const listed = await dependencies.store.listRunAttemptsForOwner({
        ownerId: requireRpcSession(context).user.id,
        runId: input.runId,
      });
      if (!listed) throw new OpensteerError({ code: "not_found", message: "Run not found" });
      return rpcSuccess({
        attempts: [...listed.attempts],
        nodes: [...listed.nodes],
        runId: input.runId,
      });
    },
    "thread.message.revisions.list": async (input, context) =>
      rpcSuccess(
        await dependencies.store.listMessageRevisions({
          ...input,
          sessionId: requireRpcSession(context).id,
          requestedBy: requireRpcSession(context).user.id,
        }),
      ),
    "thread.inputQueue.get": async (input, context) => {
      const session = requireRpcSession(context);
      const requestedBy = session.user.id;
      const thread = await dependencies.store.getThreadForOwner(input.threadId, requestedBy);
      if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
      const queue = await dependencies.store.getThreadInputQueue({
        threadId: thread.id,
        requestedBy,
        sessionId: session.id,
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
      });
      const keys = await readSendKeys(session)(queue.items.map(({ message }) => message.id));
      const schema = hostApi["thread.inputQueue.get"].success;
      const keyed = schema.safeParse({
        ...queue,
        items: queue.items.map((item) => {
          const key = keys.get(item.message.id);
          return key ? { ...item, message: { ...item.message, clientSendKey: key } } : item;
        }),
      });
      return rpcSuccess(keyed.success ? keyed.data : schema.parse(queue));
    },
    "assignment.get": async (input, context) => {
      const assignment = await dependencies.store.getAssignmentForOwner({
        assignmentId: input.assignmentId,
        ownerId: requireRpcSession(context).user.id,
      });
      if (!assignment) throw new OpensteerError({ code: "not_found", message: "Task not found" });
      return rpcSuccess(assignment);
    },
    "thread.assignments.list": async (input, context) => {
      const page = await dependencies.store.listThreadAssignmentsForOwner({
        threadId: input.threadId,
        ownerId: requireRpcSession(context).user.id,
        maxItems: Math.min(input.limit ?? 25, 100),
        maxBytes: 512 * 1_024,
        ...(input.before ? { before: input.before } : {}),
        ...(input.open ? { open: true } : {}),
      });
      if (!page) throw new OpensteerError({ code: "not_found", message: "Task not found" });
      return rpcSuccess(
        hostApi["thread.assignments.list"].success.parse({ ...page, threadId: input.threadId }),
      );
    },
    "requests.list": async (input, context) =>
      rpcSuccess(
        hostApi["requests.list"].success.parse(
          await dependencies.store.requests.waitingOnUserPage({
            ...(input.before ? { before: input.before } : {}),
            limit: Math.min(input.limit ?? 100, 100),
            userId: requireRpcSession(context).user.id,
          }),
        ),
      ),
    "thread.requests.list": createThreadRequestHandler(dependencies.store),
    "requests.read": createRequestReadHandler(dependencies.store),
    "attention.get": async (_input, context) => {
      const userId = requireRpcSession(context).user.id;
      const [waiting, homeName] = await Promise.all([
        dependencies.store.notificationState.attention(userId),
        dependencies.store.homeComputerName(),
      ]);
      return rpcSuccess({ ...waiting, homeName });
    },
    // Released apps read only the number: what waits is listed by `requests.list`.
    "needsYou.get": async (_input, context) => {
      const { needsYou: count } = await dependencies.store.notificationState.attention(
        requireRpcSession(context).user.id,
      );
      const window = { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null };
      return rpcSuccess({ count, entries: [], window: { ...window, totalItems: count } });
    },
    "tasks.list": async ({ active: _active, ...input }, context) =>
      personalReads.handlers["tasks.page"](input, context),
    ...personalReads.handlers,
  } satisfies Pick<
    HostApiHandlers,
    | keyof typeof personalReads.handlers
    | "agentPhone.target.get"
    | "assignment.get"
    | "thread.assignments.list"
    | "browser.searchSuggestions.get"
    | "browser.contextCandidate.get"
    | "browser.tabIcon.get"
    | "browser.tabStill.get"
    | "browser.hosted.open"
    | "browser.hosted.hint"
    | "browser.history.get"
    | "browser.history.icons.get"
    | "thread.backgroundWork.get"
    | "thread.browserUsage.get"
    | "tabs.get"
    | "tabs.state"
    | "attachment.get"
    | "attachment.upload"
    | "attachment.content"
    | "attention.get"
    | "needsYou.get"
    | "harness.authentication.get"
    | "automaticModels.get"
    | "harness.catalog.refresh"
    | "harness.modelServers.discover"
    | "harness.mcpServers.list"
    | "voice.open"
    | "voice.start"
    | "voice.renew"
    | "voice.context"
    | "voice.say"
    | "voice.stop"
    | "machine.access.history"
    | "access.get"
    | "machines.list"
    | "machines.wakeWorkspace"
    | "problems.get"
    | "mainComputer.change.preview"
    | "machines.workspaceRunning"
    | "machines.services.list"
    | "requests.list"
    | "requests.read"
    | "run.attempts.list"
    | "tasks.list"
    | "asset.urls"
    | "thread.messages.list"
    | "thread.inputQueue.get"
    | "thread.message.revisions.list"
    | "thread.requests.list"
    | "references.resolve"
  >;

  /**
   * The core commands an agent the command door admitted may run, as the owner: the person's own
   * code for them, with the person's session where they have one (`sessionId` null for an agent).
   * The door records an agent's attempt under its last admission before this runs.
   */
  const ownerCoreCommand = async (
    owner: {
      readonly userId: UserId;
      readonly sessionId: AuthSessionId | null;
      readonly afterResponse?: ((effect: () => void) => void) | undefined;
      readonly task?: { readonly authority: ReturnType<typeof doorAuthority> };
      readonly opener?: CommandProposal["browserOpener"];
      /** What the person said yes to, where they allowed an agent's change. */
      readonly compared?: string | undefined;
    },
    command: OwnerCoreCommand,
  ): Promise<HostApiCommandOutput> => {
    const userId = owner.userId;
    switch (command.type) {
      case "skill.enabled.set":
        return dependencies.integrations.settings.setEnabled(userId, command);
      case "assignment.cancel": {
        const result = await dependencies.commands.cancelAssignment({
          assignmentId: command.assignmentId,
          requestedBy: userId,
          idempotencyKey: command.idempotencyKey,
        });
        return {
          assignment: result.assignment,
          type: command.type,
          wasDuplicate: result.wasDuplicate,
        };
      }
      case "thread.icon.set": {
        const thread = await dependencies.store.getThreadForOwner(command.threadId, userId);
        if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
        return {
          ...(await dependencies.commands.setThreadIcon({
            ...owner.task,
            idempotencyKey: command.idempotencyKey,
            requestedBy: userId,
            threadId: command.threadId,
            icon: command.icon,
          })),
          type: command.type,
        };
      }
      case "thread.chat.set": {
        const thread = await dependencies.store.getThreadForOwner(command.threadId, userId);
        if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
        return {
          ...(await dependencies.commands.setThreadChat({
            ...owner.task,
            idempotencyKey: command.idempotencyKey,
            requestedBy: userId,
            threadId: command.threadId,
            chat: command.chat,
          })),
          type: command.type,
        };
      }
      case "thread.group.set": {
        const thread = await dependencies.store.getThreadForOwner(command.threadId, userId);
        if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
        return {
          ...(await dependencies.commands.setThreadGroup({
            ...owner.task,
            idempotencyKey: command.idempotencyKey,
            requestedBy: userId,
            threadId: command.threadId,
            groupId: command.groupId,
          })),
          type: command.type,
        };
      }
      case "thread.access.update": {
        const thread = await dependencies.store.getThreadForOwner(command.threadId, userId);
        if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
        const harness = await dependencies.store.getHarnessInstance(thread.harnessInstanceId);
        if (harness) {
          assertAccessModeEnforceable(
            dependencies.runners,
            thread.environmentId,
            harness.driverKind,
            command.accessMode,
            dependencies.store.company.policy,
          );
        }
        const result = await dependencies.commands.updateThreadAccessMode({
          ...owner.task,
          ...(owner.sessionId ? { person: true } : {}),
          accessMode: command.accessMode,
          compared: owner.compared,
          requestedBy: userId,
          threadId: command.threadId,
        });
        if (!threadAccessModeAtMost(thread.accessMode, result.thread.accessMode)) {
          dependencies.browser.lowerStandardCdpTaskMode(command.threadId, result.thread.accessMode);
          await dependencies.stopTaskPluginServers?.(command.threadId, result.thread.accessMode);
        }
        return { ...result, type: command.type };
      }
      case "node.stop": {
        const result = await dependencies.commands.stopNode({ ...command, requestedBy: userId });
        return { type: command.type, wasDuplicate: result.wasDuplicate };
      }
      case "harness.create": {
        if (includedProfile(command.config))
          throw new OpensteerError({ code: "bad_request", message: "Opensteer manages this AI." });
        const environment = await admitHarnessManagement(userId, command.environmentId);
        const runner = dependencies.runners.identityForEnvironment(environment.id);
        if (!runner) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this work location before adding an AI engine",
            retryable: true,
          });
        }
        const agents = runner.modules.agents;
        if (!agents) {
          throw new OpensteerError({
            code: "conflict",
            message: "This work location does not run AI engines",
          });
        }
        const driver = agents.harnessDrivers.find(
          ({ driverKind }) => driverKind === command.driverKind,
        );
        if (!driver) {
          throw new OpensteerError({
            code: "conflict",
            message: "This AI engine is not installed on the selected work location",
          });
        }
        if (driver.readiness === "unavailable") {
          throw new OpensteerError({
            code: "conflict",
            message: `This AI engine cannot run on the selected work location: ${driver.reason}`,
          });
        }
        // The engine's declaration is the only authority on what an account of
        // it may be. The Host never carries a list of its own: it finds the
        // source the person chose in what the Runner advertised, and refuses
        // anything the declaration does not cover.
        const source = driver.sources.find(({ sourceId }) => sourceId === command.sourceId);
        if (!source) {
          throw new OpensteerError({
            code: "conflict",
            message: "This AI engine does not offer that source here",
          });
        }
        if (!source.stateKinds.includes(command.stateKind)) {
          throw new OpensteerError({
            code: "conflict",
            message: `${source.label} accounts only support ${source.stateKinds.join(" or ")} AI engine state`,
          });
        }
        const harness = await dependencies.store.createHarnessInstance({
          ...(command.accentColor === undefined ? {} : { accentColor: command.accentColor }),
          config: validatedHarnessSourceConfig(source, command.config),
          driverKind: command.driverKind,
          environmentId: environment.id,
          idempotency: { key: command.idempotencyKey, requestedBy: userId },
          name: command.name,
          sourceId: source.sourceId,
          stateKind: command.stateKind,
        });
        harnessCatalogReconciliations.schedule(environment.id, [harness.id]);
        const hasConfig =
          typeof harness.config === "object" &&
          harness.config !== null &&
          Object.keys(harness.config).length > 0;
        if (
          (harness.stateKind === "ambient" || hasConfig) &&
          dependencies.personalTelemetry?.markHarnessLinked(harness.id)
        ) {
          dependencies.personalTelemetry.emit({
            name: "ai_account_linked",
            properties: {
              driverKind: normalizeTelemetryDriverKind(harness.driverKind),
              provider: normalizeTelemetryProvider(harness.sourceId, harness.driverKind),
              stateKind: harness.stateKind,
            },
          });
        }
        return { harness: harnessView(harness), type: command.type };
      }
      case "harness.update": {
        const environment = await admitHarnessManagement(userId, command.environmentId);
        const runner = dependencies.runners.identityForEnvironment(environment.id);
        if (!runner) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this work location before updating its AI engine",
            retryable: true,
          });
        }
        const advertised = runner.modules.agents?.harnessDrivers.find(
          (driver) => driver.driverKind === command.driverKind,
        );
        const installation = advertised?.installation;
        if (!installation) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "Opensteer on that computer can’t update this AI engine yet. Update Opensteer there first",
          });
        }
        if (command.automaticUpdates !== undefined && installation.automaticUpdates === undefined) {
          throw new OpensteerError({
            code: "conflict",
            message: "This installation does not support automatic updates.",
          });
        }
        if (installation.update === "manual") {
          throw new OpensteerError({
            code: "conflict",
            message:
              installation.detail ?? "Update this AI engine with the tool that installed it.",
          });
        }
        if (command.automaticUpdates === undefined) {
          const harnesses = await dependencies.store.listHarnessInstances({
            environmentIds: [environment.id],
          });
          for (const harness of harnesses) {
            if (
              harness.driverKind !== command.driverKind ||
              (installation.scope === "ambient" && harness.stateKind !== "ambient")
            )
              continue;
            await assertHarnessIsIdle(environment.id, harness.id, "updating it");
          }
          if (
            harnessAuthenticationCoordinator.hasPendingAttemptForDriver(
              environment.id,
              command.driverKind,
            )
          ) {
            throw new OpensteerError({
              code: "conflict",
              message: "This AI engine is signing in. Finish or cancel sign-in before updating.",
              retryable: true,
            });
          }
        }
        const commandId = harnessUpdateCommandId(
          userId,
          environment.id,
          command.driverKind,
          command.automaticUpdates === undefined
            ? command.idempotencyKey
            : `automatic:${command.automaticUpdates}:${command.idempotencyKey}`,
        );
        await dependencies.runners.dispatch(
          {
            commandId: CommandIdSchema.parse(commandId),
            correlationId: CorrelationIdSchema.parse(commandId),
            driverKind: command.driverKind,
            environmentId: environment.id,
            ...(command.automaticUpdates === undefined
              ? {}
              : { automaticUpdates: command.automaticUpdates }),
            type: "harness.update",
          },
          AbortSignal.timeout(30_000),
        );
        const current = dependencies.runners
          .identityForEnvironment(environment.id)
          ?.modules.agents?.harnessDrivers.find(
            (driver) => driver.driverKind === command.driverKind,
          )?.installation;
        return {
          installation:
            command.automaticUpdates !== undefined
              ? { ...(current ?? installation), automaticUpdates: command.automaticUpdates }
              : current && current !== installation
                ? current
                : { ...installation, update: "updating" as const },
          type: command.type,
        };
      }
      case "harness.automaticUpdates.set": {
        const environment = await admitHarnessManagement(userId, command.environmentId);
        const runner = dependencies.runners.identityForEnvironment(environment.id);
        if (!runner) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this work location before changing its automatic updates",
            retryable: true,
          });
        }
        // An older Runner's strict commands would refuse this one.
        if (!runner.capabilities.includes(automaticEngineUpdatesCapability)) {
          throw new OpensteerError({
            code: "conflict",
            message: "Update Opensteer on that computer before changing its automatic updates",
          });
        }
        const commandId = harnessUpdateCommandId(
          userId,
          environment.id,
          "automatic-updates",
          String(command.enabled),
          command.idempotencyKey,
        );
        await dependencies.runners.dispatch(
          {
            commandId: CommandIdSchema.parse(commandId),
            correlationId: CorrelationIdSchema.parse(commandId),
            enabled: command.enabled,
            environmentId: environment.id,
            type: "harness.automatic-updates.set",
          },
          AbortSignal.timeout(30_000),
        );
        return { enabled: command.enabled, type: command.type };
      }
      case "harness.delete": {
        const environment = await admitHarnessManagement(userId, command.environmentId);
        const current = await dependencies.store.getHarnessInstance(command.harnessInstanceId);
        if (!current || current.environmentId !== environment.id) {
          throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
        }
        if (
          includedProfile(current.config) &&
          managesIncluded(dependencies.includedPolicy?.(environment.id))
        )
          throw new OpensteerError({ code: "conflict", message: "Opensteer manages this AI." });
        await admitAmbientDestructiveAction(userId, environment.id, current.stateKind);
        if (!dependencies.runners.identityForEnvironment(environment.id)) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this work location before removing an AI engine",
            retryable: true,
          });
        }
        await dependencies.store.removeHarnessInstance(environment.id, command.harnessInstanceId);
        await harnessAuthenticationCoordinator.remove(
          {
            environment: { id: environment.id, kind: environment.kind },
            harness: harnessInspectionDefinition(current),
          },
          AbortSignal.timeout(30_000),
        );
        harnessCatalogReconciliations.schedule(environment.id, []);
        return { type: command.type };
      }
      case "harness.authentication.cancel": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        return {
          ...(await harnessAuthenticationCoordinator.cancel(target, AbortSignal.timeout(30_000))),
          type: command.type,
        };
      }
      case "harness.authentication.logout": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        await admitAmbientDestructiveAction(
          userId,
          target.environment.id,
          target.harness.stateKind,
        );
        await assertLogoutAvailable(dependencies.store, target, command.connectionSlot);
        await assertHarnessIsIdle(target.environment.id, target.harness.id, "signing it out");
        const envelope = await harnessAuthenticationCoordinator.logout(
          target,
          AbortSignal.timeout(30_000),
          command.connectionSlot,
        );
        harnessCatalogs.clearPreservedReadyCatalog?.(target.harness.id);
        await dependencies.store.discardHarnessCatalog(target.environment.id, target.harness.id);
        harnessCatalogReconciliations.schedule(target.environment.id, [target.harness.id]);
        return { ...envelope, type: command.type };
      }
      case "machine.keepAwake.set":
        return setDeviceKeepAwake(dependencies.store.database, { ...command, ownerId: userId });
      case "computer.session.stop":
        await dependencies.integrations.devices.appResolver.stopComputerUseSession({
          actorUserId: userId,
          sessionId: command.sessionId,
        });
        return { type: command.type };
      case "personal.remoteAccess.request": {
        const administration = dependencies.personalRemoteAccess?.service.administration;
        if (!administration)
          throw new OpensteerError({
            code: "not_found",
            message: "This isn’t available on this Opensteer",
          });
        // Turning it off, and leaving the Account, are always taken.
        if (command.intent.action === "configure" && command.intent.mode !== "off")
          dependencies.authenticator.assertDevicesAllowed();
        const operation = await administration.request(
          { user: { id: userId }, ...(owner.sessionId ? { id: owner.sessionId } : {}) },
          command.intent,
          command.idempotencyKey,
        );
        owner.afterResponse?.(() => administration.release(operation.id));
        return { type: command.type, operation };
      }
      case "session.revoke":
        await signOutDeviceSession(dependencies, owner, command.sessionId, owner.afterResponse);
        return { type: command.type };
      case "runner.enrollment.retire": {
        // Only the enrollment's own owner reaches it; anyone else is told it
        // does not exist.
        const state = await dependencies.store.retireRunnerEnrollment({
          enrollmentId: command.enrollmentId,
          ownerId: userId,
        });
        return { state, type: command.type };
      }
      case "browser.session.start": {
        if (command.input.threadId) {
          const thread = await dependencies.store.getThreadForOwner(command.input.threadId, userId);
          if (!thread) {
            throw new OpensteerError({
              code: "not_found",
              message: "Browser conversation not found.",
            });
          }
        }
        const start = {
          ...(owner.opener
            ? {
                opener: owner.opener,
                origin:
                  owner.opener.kind === "automation" ? ("trigger" as const) : ("agent" as const),
              }
            : {}),
          ...(command.input.threadId ? { threadId: command.input.threadId } : {}),
          ...(command.input.initialUrl === undefined
            ? {}
            : { initialUrl: command.input.initialUrl }),
          ownerId: userId,
          ...(command.input.placement === undefined ? {} : { placement: command.input.placement }),
          reuseExisting: owner.opener ? false : command.input.reuseExisting,
          ...(command.input.viewport === undefined ? {} : { viewport: command.input.viewport }),
        };
        const result = await dependencies.browser.start(
          "profileId" in command.input
            ? { ...start, profileId: command.input.profileId }
            : { ...start, fresh: true },
          owner.opener ? undefined : { typed: false },
        );
        dependencies.personalTelemetry?.emitFeature("browser");
        return { ...result, type: command.type };
      }
      case "browser.session.close":
        await dependencies.browser.stop(userId, BrowserSessionIdSchema.parse(command.sessionId));
        return { type: command.type };
      case "browser.exit.set":
      case "device.exit.enable":
      case "device.exit.disable": {
        const hosted = dependencies.browser.hosted;
        if (!offersBrowserExits(hosted))
          throw new OpensteerError({
            code: "not_found",
            message: "Cloud Browser exit unavailable.",
          });
        hosted.check(userId, command.browserId);
        await hosted.exits.command(command);
        return { type: command.type };
      }
    }
  };

  const executeCoreCommand = async (
    command: CoreCommand,
    context: HostApiServerContext,
    proposal?: CommandProposal,
  ) => {
    const readmit = proposal?.readmit;
    if (isConnectionCommand(command)) {
      if (!dependencies.connections)
        throw new OpensteerError({
          code: "not_found",
          message: "Agent connections are unavailable.",
        });
      const result = await handleConnectionCommand(
        dependencies.connections,
        command,
        context,
        dependencies.connectionEffects,
        proposal?.compared,
      );
      if (command.type === "connection.authorize" && command.decision.kind !== "deny") {
        dependencies.personalTelemetry?.emit({
          name: "connected_agent_linked",
          properties: { kind: normalizeTelemetryConnectedAgentKind(command.decision.label) },
        });
      } else if (command.type === "connection.token.create") {
        dependencies.personalTelemetry?.emit({
          name: "connected_agent_linked",
          properties: { kind: normalizeTelemetryConnectedAgentKind(command.label) },
        });
      }
      // The person's other devices may be showing the list.
      if (context.session) dependencies.realtime.publishConnectionsChanged(context.session.user.id);
      return result;
    }
    const session = requireRpcSession(context);
    const userId = session.user.id;
    if (
      proposal?.proposedBy.connectionId !== undefined &&
      (command.type.startsWith("thread.") || command.type === "run.interrupt")
    ) {
      const door = await approvedTaskAuthority(
        dependencies.store.database,
        userId,
        command,
        proposal,
        dependencies.secretDigestKey,
      );
      if (isOwnerCoreCommand(command))
        return ownerCoreCommand(
          {
            userId,
            sessionId: null,
            compared: proposal.compared,
            task: { authority: doorAuthority(door.caller, door) },
          },
          command,
        );
      return threadCommand(threadService, door.caller, command, door);
    }
    if (isAdministrationCommand(command))
      return administration.execute(
        {
          kind: "person",
          userId,
          sessionId: session.id,
          ...(readmit ? { readmit } : {}),
        },
        command,
        context.afterResponse,
      );
    if (isOwnerCoreCommand(command))
      return ownerCoreCommand(
        {
          userId,
          sessionId: session.id,
          afterResponse: context.afterResponse,
          compared: proposal?.compared,
          opener: proposal?.browserOpener,
        },
        command,
      );
    switch (command.type) {
      case "thread.fork":
      case "thread.rewind":
      case "thread.markUnread":
      case "thread.reminder": {
        if (!dependencies.transcriptFiles || command.type !== "thread.fork" || !command.withFiles)
          return changeTaskHistory(dependencies.store.database, userId, command);
        const recheck = async () => {
          await revalidateSession(context);
          if (dependencies.company?.closed) throw dependencies.company.refusal();
        };
        return dependencies.transcriptFiles.withAwakeHome(async (home) => {
          // A wake retries the whole read. Even a failed wake can lead to a chat-only fork.
          await recheck();
          return changeTaskHistory(
            dependencies.store.database,
            userId,
            command,
            (source, folder) => home.openReply(source, folder, context.signal),
            recheck,
          );
        });
      }
      case "thread.visit": {
        const visit = await dependencies.store.notificationState.visit({
          threadId: command.threadId,
          visitedAt: command.visitedAt,
          userId,
        });
        return { type: command.type, ...visit };
      }
      case "thread.place": {
        const result = await dependencies.commands.placeThread({
          threadId: command.threadId,
          pinned: command.pinned,
          after: command.after,
          ...(command.groupId === undefined ? {} : { groupId: command.groupId }),
          requestedBy: userId,
          idempotencyKey: command.idempotencyKey,
        });
        return {
          type: command.type,
          thread: result.thread,
          asOfSequence: result.asOfSequence,
          wasDuplicate: result.wasDuplicate,
        };
      }
      case "thread.done.set": {
        const result = await dependencies.commands.setThreadDone({
          done: command.done,
          threadId: command.threadId,
          requestedBy: userId,
          idempotencyKey: command.idempotencyKey,
        });
        return {
          type: command.type,
          thread: result.thread,
          asOfSequence: result.asOfSequence,
          wasDuplicate: result.wasDuplicate,
        };
      }
      case "notification.preview.register": {
        const previews = dependencies.notificationPreviews;
        if (!previews)
          throw new OpensteerError({
            code: "bad_request",
            message: "Notification previews are unavailable",
          });
        const identity = { userId, authSessionId: session.id };
        await previews.register({ ...command, ...identity });
        return {
          type: command.type,
          installationId: command.installationId,
          keyId: command.keyId,
          registered: true,
        };
      }
      case "attachment.upload.create":
        if (command.mediaType === visualMediaType)
          throw new OpensteerError({ code: "bad_request", message: "Reserved attachment type" });
        return {
          attachment: await dependencies.attachments.reserve({
            uploaderId: userId,
            name: command.name,
            mediaType: command.mediaType,
            sizeBytes: command.sizeBytes,
            idempotencyKey: command.idempotencyKey,
          }),
          type: command.type,
        };
      case "attachment.upload.discard":
        await dependencies.attachments.discard(command.attachmentId, userId);
        return { type: command.type };

      case "thread.create":
        return threadService.create(userId, command);
      case "thread.start": {
        const started = await threadService.start({ kind: "person", userId }, command, session.id);
        const [message] = await withClientSendKeys([started.message], readSendKeys(session));
        return { ...started, message: message! };
      }
      case "thread.sendMessage": {
        const sent = await threadService.sendMessage(
          { kind: "person", userId },
          command,
          session.id,
        );
        const [message] = await withClientSendKeys([sent.message], readSendKeys(session));
        return { ...sent, message: message! };
      }

      case "thread.inputQueue.resume":
        return {
          ...(await threadService.resume({ kind: "person", userId }, command)),
          type: command.type,
        };

      case "thread.limitRecovery.set":
        return {
          ...(await threadService.setLimitRecovery({ kind: "person", userId }, command)),
          type: command.type,
        };

      case "thread.backgroundWork.stop":
        await threadService.stopBackgroundWork({ kind: "person", userId }, command);
        return { type: command.type };

      case "thread.stop.recheck":
        return {
          ...(await threadService.recheckThreadStop(
            { kind: "person", userId },
            command,
            AbortSignal.timeout(35_000),
          )),
          type: command.type,
        };

      case "thread.input.lease.take":
      case "thread.input.lease.renew":
      case "thread.input.lease.release":
        return threadService.lease({ kind: "person", userId }, command, {
          id: session.id,
          deviceLabel: describeSessionDevice(
            typeof context.headers["user-agent"] === "string"
              ? context.headers["user-agent"]
              : null,
          ).label,
        });
      case "thread.input.edit":
        return {
          type: command.type,
          ...(await threadService.edit({ kind: "person", userId }, command, {
            id: session.id,
            deviceLabel: describeSessionDevice(
              typeof context.headers["user-agent"] === "string"
                ? context.headers["user-agent"]
                : null,
            ).label,
          })),
        };
      case "thread.input.steer":
        return {
          ...(await threadService.steer({ kind: "person", userId }, command, session.id)),
          type: command.type,
        };

      case "thread.input.cancel":
        return {
          ...(await threadService.cancel({ kind: "person", userId }, command, session.id)),
          type: command.type,
        };

      case "thread.input.move":
        return {
          ...(await threadService.move({ kind: "person", userId }, command, session.id)),
          type: command.type,
        };

      case "thread.execution.update":
        return threadService.configure({ kind: "person", userId }, command);

      case "thread.rename": {
        const thread = await dependencies.store.getThreadForOwner(command.threadId, userId);
        if (!thread) throw new OpensteerError({ code: "not_found", message: "Task not found" });
        return {
          ...(await dependencies.commands.renameThread({
            idempotencyKey: command.idempotencyKey,
            requestedBy: userId,
            threadId: command.threadId,
            title: command.title,
          })),
          type: command.type,
        };
      }
      case "thread.continueOnMainComputer": {
        if (readmit || !dependencies.continueOnMainComputer)
          throw new OpensteerError({ code: "not_found", message: "Task not found" });
        await dependencies.continueOnMainComputer(userId, command.threadId);
        return { type: command.type };
      }
      case "thread.stop": {
        return {
          type: command.type,
          ...(await threadService.stopTask({ kind: "person", userId }, command)),
        };
      }
      case "run.interrupt":
        return {
          ...(await threadService.interrupt({ kind: "person", userId }, command)),
          type: command.type,
        };
      // The person's Stop on a connected agent: from its commit every call it makes is refused
      // until they resume it, and the tasks it started end.
      // Its roster changes on every device the person has open.
      case "agent.stop": {
        const result = await requireAgentWork().stop({
          ownerUserId: userId,
          connectionId: command.connectionId,
          sweep: async (stop) => {
            if (stop.stopped) {
              if (stop.stoppedAt)
                await dependencies.onAgentStop?.(userId, command.connectionId, stop.stoppedAt);
              dependencies.realtime.publishConnectionsChanged(userId);
              dependencies.realtime.publishTriggersChanged?.();
            }
            await threadService.stopTasksWith(userId, `agent-stop:${command.idempotencyKey}`, stop);
          },
        });
        return { stopped: result.stopped, type: command.type };
      }
      case "agent.resume": {
        const result = await requireAgentWork().resume({
          ownerUserId: userId,
          connectionId: command.connectionId,
        });
        if (result.resumed) {
          dependencies.realtime.publishConnectionsChanged(userId);
          dependencies.realtime.publishTriggersChanged?.();
        }
        return { resumed: result.resumed, type: command.type };
      }
      case "request.respond": {
        const expectedRevision = command.expectedRevision;
        if (expectedRevision === undefined)
          throw new OpensteerError({
            code: "bad_request",
            reason: "request-review-required",
            message: "Review the current Request before answering.",
          });
        const pending = await dependencies.store.requests.get(command.requestId);
        if (!pending || pending.status !== "pending") {
          throw new OpensteerError({ code: "conflict", message: "Request is no longer pending" });
        }
        // Files reach an agent only through the task input that continues it after its
        // own question; every other Request answers with words alone.
        if (
          command.response.kind === "form" &&
          command.response.attachments !== undefined &&
          (pending.kind !== "person.question" ||
            pending.mode !== "durable" ||
            pending.originatingConnectionId)
        )
          throw new OpensteerError({
            code: "bad_request",
            message: "This question does not take files.",
          });
        if (pending.mode === "durable") {
          const input = {
            requestId: command.requestId,
            expectedRevision,
            resolvedBy: userId,
            settlementSessionId: session.id,
            response: command.response,
          };
          await (async (): Promise<void> => {
            // A command an agent proposed: approving is `request.command.approve`, never a form
            // answer, so anything an app sends here declines it, its words handed to the agent.
            if (pending.command) {
              if (!dependencies.commandRequests)
                throw new OpensteerError({ code: "not_found", message: "Request not found" });
              await dependencies.commandRequests.decline(input);
              return;
            }
            // A connected agent's direct operation: the answer settles it, with no Runner.
            if (pending.originatingConnectionId && pending.kind === "person.question") {
              if (!dependencies.agentOperations)
                throw new OpensteerError({
                  code: "conflict",
                  message: "Connected agents can’t work directly in this Opensteer.",
                });
              await dependencies.agentOperations.respond(input);
              return;
            }
            switch (pending.kind) {
              case "plugin.account":
              case "plugin.approval":
              case "plugin.input":
                if (!dependencies.pluginRequests)
                  throw new OpensteerError({
                    code: "conflict",
                    message: "Plugin Requests are unavailable.",
                  });
                await recordPluginApprovalDevice(
                  dependencies.store.database,
                  session,
                  context.headers,
                );
                await dependencies.pluginRequests.respond(input);
                dependencies.personalTelemetry?.emitFeature("plugin");
                return;
              // A sign-in is answered by `browser.sign-in.respond`, which can
              // deliver it; a saved-password sign-in is approved only on its
              // Mac and declined with its own command; a copy Request can no
              // longer be answered at all.
              case "browser.sign-in":
              case "browser.password-sign-in":
              case "integration.access":
              case "computer.app.access":
              case "device.access":
                throw new OpensteerError({
                  code: "conflict",
                  message:
                    pending.kind === "browser.sign-in"
                      ? "Answer a sign-in Request with browser.sign-in.respond"
                      : pending.kind === "browser.password-sign-in"
                        ? "Answer a saved-password sign-in with browser.password-sign-in.respond"
                        : "This Request can no longer be answered",
                });
              case "browser.access": {
                const result = await dependencies.browser.resolveRequest(input);
                if (result.request.status === "fulfilled")
                  dependencies.integrations.continuations.notify();
                return;
              }
              case "person.question": {
                const answered = await dependencies.store.requests.answerPersonQuestion({
                  ...input,
                  validateAttachments: (content, selection) => {
                    const failure = dependencies.runners.attachmentInputFailure({
                      content,
                      ...selection,
                    });
                    if (failure) throw new OpensteerError({ code: "conflict", message: failure });
                  },
                });
                if (answered.request.status !== "pending") {
                  dependencies.integrations.continuations.notify();
                }
                return;
              }
              case "harness.approval":
              case "harness.input":
                throw new OpensteerError({
                  code: "internal",
                  message: "Harness Requests must be live",
                });
              case "machine.full-disk-access":
                throw new OpensteerError({
                  code: "internal",
                  message: "This Home keeps Full Disk Access Requests as device needs",
                });
            }

            const unreachable: never = pending.kind;
            throw new Error(`Unexpected Request kind: ${unreachable}`);
          })();
        } else {
          const runId = pending.originatingRunId;
          const threadId = pending.originatingThreadId;
          if (runId === null || threadId === null) {
            throw new OpensteerError({
              code: "conflict",
              message: "A live Request is answered into the Run that opened it",
            });
          }
          const sealedResponse = await sealRequestResponse(
            dependencies.requestResponseVault,
            command.response,
            { requestId: command.requestId, runId, threadId },
          );
          await dependencies.commands.sendControl({
            idempotencyKey: command.idempotencyKey,
            requestedBy: userId,
            requestId: command.requestId,
            expectedRevision,
            settlementSessionId: session.id,
            response: command.response,
            runId,
            sealedResponse,
            threadId,
            type: "request.respond",
          });
        }
        if (context.surface === "personal-remote") {
          dependencies.personalTelemetry?.emitFeature("remote_approval");
        }
        return { type: command.type };
      }
      case "harness.install": {
        const environment = await admitHarnessManagement(userId, command.environmentId);
        const runner = dependencies.runners.identityForEnvironment(environment.id);
        if (!runner) {
          throw new OpensteerError({
            code: "conflict",
            message: "Reconnect this work location before installing an AI engine",
            retryable: true,
          });
        }
        const advertised = runner.modules.agents?.harnessDrivers.find(
          (driver) => driver.driverKind === command.driverKind,
        );
        const install = advertised?.install;
        if (!install) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "Opensteer on that computer can’t install this AI engine itself yet. Update Opensteer there first",
          });
        }
        if (install.status === "manual") {
          throw new OpensteerError({
            code: "conflict",
            message: install.detail ?? "Install this AI engine from its website.",
          });
        }
        const commandId = harnessUpdateCommandId(
          userId,
          environment.id,
          command.driverKind,
          `install:${command.idempotencyKey}`,
        );
        await dependencies.runners.dispatch(
          {
            commandId: CommandIdSchema.parse(commandId),
            correlationId: CorrelationIdSchema.parse(commandId),
            driverKind: command.driverKind,
            environmentId: environment.id,
            type: "harness.install",
          },
          AbortSignal.timeout(30_000),
        );
        const current = dependencies.runners
          .identityForEnvironment(environment.id)
          ?.modules.agents?.harnessDrivers.find(
            (driver) => driver.driverKind === command.driverKind,
          )?.install;
        return {
          install:
            current?.status === "installing"
              ? current
              : { ...install, status: "installing" as const },
          type: command.type,
        };
      }
      case "harness.authentication.begin": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        const selection = {
          ...(command.connectionSlot ? { connectionSlot: command.connectionSlot } : {}),
          methodId: command.methodId,
        };
        const method = await assertSetupMethodAvailable(dependencies.store, target, selection);
        // The one place a person's AI sign-in starts, whichever app asked for it.
        if (
          method &&
          planSignInIsOff(dependencies.aiPlansOff?.() ?? [], target.harness, method) &&
          (await dependencies.managedWorkspace?.identify(dependencies.store.database, userId))
            ?.environmentId === target.environment.id
        )
          throw new OpensteerError({ code: "conflict", message: planSignInOff });
        const envelope = await harnessAuthenticationCoordinator.ensure(
          target,
          AbortSignal.timeout(30_000),
          selection,
        );
        if (
          envelope.authentication.status === "ready" &&
          dependencies.personalTelemetry?.markHarnessLinked(target.harness.id)
        ) {
          dependencies.personalTelemetry.emit({
            name: "ai_account_linked",
            properties: {
              driverKind: normalizeTelemetryDriverKind(target.harness.driverKind),
              provider: normalizeTelemetryProvider(
                target.harness.sourceId,
                target.harness.driverKind,
              ),
              stateKind: target.harness.stateKind,
            },
          });
        }
        return { ...envelope, type: command.type };
      }
      case "harness.mcpServer.signIn": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        const envelope = await harnessAuthenticationCoordinator.ensure(
          target,
          AbortSignal.timeout(30_000),
          { mcpServer: command.mcpServer },
        );
        return { ...envelope, type: command.type };
      }
      case "harness.mcpServer.set": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        await dependencies.runners.mcpServers(
          target.environment.id,
          {
            change: { enabled: command.enabled, name: command.mcpServer },
            harness: target.harness,
          },
          AbortSignal.timeout(45_000),
        );
        return { enabled: command.enabled, type: command.type };
      }
      case "harness.authentication.submit": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        const mcpServer = harnessAuthenticationCoordinator.signingInTo(
          target.environment.id,
          target.harness.id,
        );
        if (!mcpServer) await assertSetupMethodAvailable(dependencies.store, target, {});
        const envelope = await harnessAuthenticationCoordinator.submit(
          target,
          command.value,
          AbortSignal.timeout(30_000),
        );
        if (
          !mcpServer &&
          envelope.authentication.status === "ready" &&
          dependencies.personalTelemetry?.markHarnessLinked(target.harness.id)
        ) {
          dependencies.personalTelemetry.emit({
            name: "ai_account_linked",
            properties: {
              driverKind: normalizeTelemetryDriverKind(target.harness.driverKind),
              provider: normalizeTelemetryProvider(
                target.harness.sourceId,
                target.harness.driverKind,
              ),
              stateKind: target.harness.stateKind,
            },
          });
        }
        return { ...envelope, type: command.type };
      }
      case "harness.authentication.browse": {
        const target = await admitHarnessAuthentication(userId, {
          environmentId: command.environmentId,
          harnessInstanceId: command.harnessInstanceId,
        });
        return {
          tabId: await harnessSignInBrowser.browse({
            coordinator: harnessAuthenticationCoordinator,
            ownerId: userId,
            runnerId: dependencies.runners.identityForEnvironment(target.environment.id)?.runnerId,
            signal: AbortSignal.timeout(30_000),
            target,
          }),
          type: command.type,
        };
      }
      case "machine.session.bind":
        await deviceMembershipTurn(dependencies.store, () =>
          dependencies.store.bindDeviceSession({
            machineId: command.machineId,
            sessionId: session.id,
            userId,
            proof: command.proof,
          }),
        );
        return { type: command.type };
      case "browser.sign-in.copy.dismiss":
        await dismissSignInCopy(dependencies.store.database, userId, command.attemptId);
        return { type: command.type };
      case "connection.notice.dismiss":
        await dismissAgentAccessNotice(dependencies.store.database, userId, command.noticeId);
        return { type: command.type };
      case "machine.service.stop": {
        const { environmentId, threadId, name } = command;
        await dependencies.store.stopKeptService({
          requestedBy: userId,
          service: { environmentId, threadId, name },
        });
        return { type: command.type };
      }
      case "machine.notice.dismiss":
        await dependencies.store.dismissDeviceConnectedNotice({
          deviceId: command.machineId,
          ownerId: userId,
        });
        return { type: command.type };
      case "mainComputer.restore.resume": {
        if (readmit || !dependencies.resumeRestore)
          throw new OpensteerError({ code: "not_found", message: "No restored Home is waiting." });
        await dependencies.resumeRestore(command.restoreId);
        return { type: command.type };
      }
      case "mainComputer.change.start":
      case "mainComputer.change.notNow":
      case "mainComputer.change.cancel": {
        const mainComputer = dependencies.mainComputer;
        // The person's alone: never run for an agent's proposal, even one the person approved.
        if (!mainComputer || readmit)
          throw new OpensteerError({
            code: "not_found",
            message: "Opensteer can’t be moved from here.",
          });
        return {
          type: command.type,
          mainComputer:
            command.type === "mainComputer.change.start"
              ? await mainComputer.startChange(command.target, command.idempotencyKey)
              : command.type === "mainComputer.change.notNow"
                ? await mainComputer.notNow(command.computerId)
                : await mainComputer.cancelChange(command.startedAt),
        };
      }
      case "personal.accountLink.unlink": {
        const service = dependencies.personalAccountLink?.service;
        if (!service)
          throw new OpensteerError({
            code: "not_found",
            message: "Signing in to an Opensteer account isn’t available here",
          });
        // The Mac app's two steps, or both at once as the person's other apps send it.
        if (command.step === "revoke-sessions")
          await service.revokeAccountSessions({ session }, context.afterResponse);
        else if (command.step === "remove-link")
          await service.removeAccountLink({ session }, context.afterResponse);
        else await service.unlinkAccount({ session }, context.afterResponse);
        service.administration.changed();
        return { type: command.type };
      }
      case "personal.accountLink.approve":
      case "personal.accountLink.complete":
      case "personal.accountLink.resume": {
        const service = dependencies.personalAccountLink?.service;
        if (!service)
          throw new OpensteerError({
            code: "not_found",
            message: "Signing in to an Opensteer account isn’t available here",
          });
        const caller = { session };
        if (command.type === "personal.accountLink.approve")
          return {
            type: command.type,
            proof: await service.approveAccountLink(caller, command.challenge),
          };
        if (command.type === "personal.accountLink.resume") {
          const access = await service.resumeAccountLink(caller, { schemaVersion: 1 });
          service.administration.changed();
          return { type: command.type, access };
        }
        const access = await service.consumeAccountLink(caller, command.completion);
        service.administration.changed();
        return { type: command.type, access };
      }
      case "runner.enrollment.createLocal": {
        const enrollment = await dependencies.runnerAuthenticator.createEnrollment({
          ...(command.access ? { access: command.access } : {}),
          ...(command.preparedIdentity ? { preparedIdentity: command.preparedIdentity } : {}),
          ...(command.ephemeral ? { ephemeral: true } : {}),
          allowedModules: command.allowedModules,
          createdBy: userId,
          idempotencyKey: command.idempotencyKey,
          lifetimeSeconds: 600,
          name: command.name,
          runnerKind: "local",
        });
        return {
          enrollmentId: enrollment.enrollmentId,
          expiresAt: enrollment.expiresAt,
          token: enrollment.token,
          type: command.type,
        };
      }
      case "runner.enrollment.createPhone": {
        // Where the phone will reach this Host is settled before anything is
        // minted: a token for an address no phone can use is one nobody can
        // redeem, and a Personal Deployment with remote access off has none.
        const pairing = await agentPhoneHostTarget(dependencies);
        // Screen control names its phone now, and the helper redeeming it becomes its screen.
        const screen = command.screen && {
          request: command.screen,
          setup: await deviceDriverService(dependencies).screenEnrollment(
            userId,
            command.idempotencyKey,
            command.screen,
          ),
        };
        const enrollment = await dependencies.runnerAuthenticator.createPhoneEnrollment({
          ...(command.access ? { access: command.access } : {}),
          ...(command.preparedIdentity ? { preparedIdentity: command.preparedIdentity } : {}),
          createdBy: userId,
          idempotencyKey: command.idempotencyKey,
          lifetimeSeconds: 600,
          name: command.name,
          ...(command.profile ? { profile: command.profile } : {}),
          ...(screen ? { screen } : {}),
        });
        return {
          enrollmentId: enrollment.enrollmentId,
          expiresAt: enrollment.expiresAt,
          pairing,
          token: enrollment.token,
          type: command.type,
        };
      }
      case "tab.open":
      case "tab.reopen":
      case "tab.close":
      case "tab.activate":
      case "tab.organize":
      case "tab.group.update":
      case "tab.group.delete":
      case "tab.group.close":
      case "tab.registerLocal":
      case "tab.syncLocal":
        return dependencies.tabs.executeCommand(userId, command, readmit);
    }
    throw new OpensteerError({
      code: "not_found",
      message: "Command unavailable on a Personal Host",
    });
  };

  async function stopPlacedTasks(
    runnerId: import("@opensteer/core").RunnerId,
    userId: UserId,
    key: string,
  ) {
    const placed = await dependencies.store.threadsExecutingOnRunner(runnerId);
    await threadService.stopTasksWith(userId, `device-off:${key}`, {
      threadIds: placed.map(({ threadId }) => threadId),
    });
  }
  function tasksStopped(effects: DeviceAccessEffects | null | undefined) {
    return effects && deviceAccess(effects.before).agents && !deviceAccess(effects.after).agents;
  }
  async function applyDeviceAccessEffects(
    owner: UserId,
    deviceId: DeviceId,
    runner: RunnerId | null,
    { before, after, narrowed }: DeviceAccessEffects,
  ) {
    const a = deviceAccess(before),
      b = deviceAccess(after);
    if (
      runner &&
      (a.files !== b.files ||
        a.commands !== b.commands ||
        before.forwarding !== after.forwarding ||
        !isDeepStrictEqual(before.shares, after.shares))
    )
      await dependencies.shellControl.endMachineSessions(runner, "policy-changed");
    if (runner && a.browser && !b.browser) await dependencies.browser.disableAgentAccess(runner);
    if (a.use && !b.use) await dependencies.computerApps.disableAgentAccess(deviceId);
    else if (a.apps && !b.apps) await dependencies.computerApps.disableAgentAccess(deviceId, true);
    if (runner && a.agents && !b.agents) dependencies.computerApps.endServerSessions(runner);
    if (a.agents !== b.agents) dependencies.wakeDispatch?.();
    await dependencies.deviceRulesChanged?.(owner, narrowed, a.use && !b.use);
    await dependencies.deviceAsks?.reconcileDevice(deviceId);
  }
  const accessCommand: AccessCommand = async (command, writer) => {
    const deviceId = accessDeviceId(command.change);
    const save = () => setAccessRule(dependencies.store.database, command, writer);
    if (!deviceId) {
      const { result, plugin } = await save();
      if (plugin) await dependencies.plugins?.ruleChanged(writer.ownerUserId, plugin);
      return result;
    }
    const runner = await dependencies.store.getDeviceSelfRunnerId(deviceId);
    const apply = async () => {
      const { result, effects, plugin } = await save();
      if (effects) await applyDeviceAccessEffects(writer.ownerUserId, deviceId, runner, effects);
      if (plugin) await dependencies.plugins?.ruleChanged(writer.ownerUserId, plugin);
      return { result, effects };
    };
    const { result, effects } = await dependencies.computerApps.withDeviceAdmissions(
      [deviceId],
      () =>
        runner
          ? dependencies.shellControl.withMachineAdmission(runner, () =>
              dependencies.computerApps.withRunnerAdmission(runner, () =>
                dependencies.browser.withRunnerAdmission(runner, apply),
              ),
            )
          : apply(),
    );
    if (runner && tasksStopped(effects))
      await stopPlacedTasks(runner, writer.ownerUserId, command.idempotencyKey);
    return result;
  };
  dependencies.accessCommand?.(accessCommand);
  const handleCoreCommand = async (
    command: CoreCommand,
    context: HostApiServerContext,
    proposal?: CommandProposal,
  ) =>
    hostApi["commands.dispatch"].success.parse(
      await executeCoreCommand(command, context, proposal),
    );

  const identityRpcHandlers = createIdentityRpcHandlers(
    dependencies.authenticator,
    // Signing out the session that signed in (authenticated by its scope) only narrows.
    (session, sessionId, afterResponse) =>
      removingDevice(() =>
        signOutDeviceSession(
          dependencies,
          { userId: session.user.id, sessionId: session.id },
          sessionId,
          afterResponse,
        ),
      ),
  );

  const hostApiHandlers: Parameters<typeof registerHostApi>[2] = {
    ...createHostApiHandlers(
      identityRpcHandlers,
      createTriggerRpcHandlers(dependencies.triggers.service),
      dependencies.triggers.service,
      createDeviceRpcHandlers({
        devices: dependencies.integrations.devices,
        computerViews: dependencies.computerViews,
        settings: dependencies.integrations.settings,
      }),
      createChannelRpcHandlers(dependencies.channels.service),
      dependencies.channels.service,
      createBrowserSourceRpcHandlers(browserSourceRpcOptions),
      browserSourceRpcOptions,
      coreRpcHandlers,
      handleCoreCommand,
      dependencies.computerViews,
      dependencies.plugins,
      dependencies.pluginOAuth,
      dependencies.commandRequests,
      dependencies.secretDigestKey,
      dependencies.ui,
      dependencies.store.company,
      dependencies.sealedHome
        ? (command, apply) => dependencies.sealedHome!.run(command, apply)
        : undefined,
      accessCommand,
      dependencies.company,
      commandAttempts(dependencies.store.database),
    ),
    ...(dependencies.connections
      ? createConnectionRpcHandlers(
          dependencies.connections,
          dependencies.commandRequests
            ? async (input) => {
                const database = dependencies.store.database;
                const requests = dependencies.commandRequests!;
                return reconcileCommandActivity(
                  () => commandActivity(database, requests, input),
                  requests,
                );
              }
            : undefined,
        )
      : {
          "connections.list": async () => {
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          },
          "connections.authorization.get": async () => {
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          },
          "connections.authorizations.list": async () => {
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          },
          "connections.attempts.list": async () => {
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          },
          "connections.activity": async () => {
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          },
        }),
    "personal.accountLink.get": async (_input, context) => {
      const service = dependencies.personalAccountLink?.service;
      if (!service)
        throw new OpensteerError({
          code: "not_found",
          message: "Signing in to an Opensteer account isn’t available here",
        });
      return rpcSuccess(await service.accountLinkStatus(context.session!));
    },
    "personal.remoteAccess.get": async (_input, context) => {
      const service = dependencies.personalRemoteAccess?.service;
      if (!service)
        throw new OpensteerError({
          code: "not_found",
          message: "This isn’t available on this Opensteer",
        });
      return rpcSuccess(await service.administration.status(context.session!));
    },
  };
  // The same reads serve both callers. The command door supplies the admitted
  // owner's ID. Session-bound operations stay on the authenticated app surface.
  dependencies.personReads?.({
    machines: listMachines,
    harnesses: async (owner) => {
      const { data } = await personalResources.detail(owner, { kind: "harness" });
      if (data.kind !== "harness") throw new Error("Expected the harness resource");
      return data.harnesses;
    },
    requests: async (owner) =>
      (await dependencies.store.requests.waitingOnUserPage({ userId: owner, limit: 100 })).requests,
    chats: (owner) => dependencies.channels.service.dashboard(owner),
    chrome: (owner) => dependencies.browserSources.listState({ ownerId: owner }),
    ...(dependencies.ui ? { ui: (owner) => dependencies.ui!.get(owner) } : {}),
    ...(dependencies.problems
      ? { problems: async () => (await dependencies.problems!.view()).problems }
      : {}),
    ...(dependencies.personalRemoteAccess
      ? {
          remoteAccess: (owner) =>
            dependencies.personalRemoteAccess!.service.administration.status({
              user: { id: owner },
            }),
        }
      : {}),
  });
  // The agents' command door runs the person's own code for these, as the owner (no session).
  dependencies.ownerCommands?.(async (userId, command, _idempotencyKey, authority) => {
    const owner = { userId, sessionId: null };
    const output = await (async (): Promise<HostApiCommandOutput> => {
      switch (command.kind) {
        case "core": {
          const caller = authority?.caller;
          if (command.command.type !== "browser.session.start" || !caller?.agentConnection)
            return ownerCoreCommand(owner, command.command);
          const opener: CommandProposal["browserOpener"] =
            caller.kind === "connection"
              ? { kind: "agent", connectionId: caller.connectionId }
              : caller.kind === "run"
                ? { kind: "task", threadId: caller.claims.threadId, runId: caller.claims.runId }
                : { kind: "automation" };
          return ownerCoreCommand({ ...owner, opener }, command.command);
        }
        case "connection": {
          if (!dependencies.connections)
            throw new OpensteerError({
              code: "not_found",
              message: "Agent connections are unavailable.",
            });
          const result = await connectionCommand(
            dependencies.connections,
            command.command,
            owner,
            dependencies.connectionEffects,
          );
          dependencies.realtime.publishConnectionsChanged(userId);
          return result as HostApiCommandOutput;
        }
        case "browser-source":
          return ownerBrowserSourceCommand(
            browserSourceRpcOptions,
            userId,
            command.command,
            authority
              ? {
                  callerKey: authority.caller.key,
                  readmit: async () => {
                    await assertHomeMayStartWork(dependencies.store.database);
                    await assertCallerStanding(dependencies.store.database, authority.caller);
                    await assertCommandAdmitted(dependencies.store.database, {
                      ownerUserId: userId,
                      subject: authority.subject,
                      command: command.command,
                    });
                  },
                }
              : undefined,
          );
        case "plugin-oauth":
          return ownerPluginOAuthCommand(dependencies.pluginOAuth, userId, command.command);
      }
    })();
    return hostApi["commands.dispatch"].success.parse(output);
  });
  registerHostApi(app, dependencies.authenticator, hostApiHandlers, {
    guardResponse: (sessionId) => dependencies.realtime.guardRead(sessionId),
    revalidateResponse: (context, authenticated) =>
      dependencies.authenticator.revalidateSession(context.headers, authenticated),
  });

  app.post(
    "/v1/runner/leave",
    { config: { ...unversionedRoute, browser: "action" }, bodyLimit: 8 * 1024 },
    async (request, reply) => {
      if (
        !(await consumeAnonymousRateLimit(
          dependencies.store.database,
          `device-leave:${anonymousClientAddress(request)}`,
          30,
          new Date(),
        ))
      )
        throw new OpensteerError({
          code: "resource_exhausted",
          message: "Too many device leave requests",
        });
      const proof = RunnerLeaveRequestSchema.parse(request.body);
      // Only a device that proved it is itself may stop a move to sign itself out.
      await dependencies.store.verifyDeviceLeave(proof);
      await removingDevice(() => removeSignedDevice(dependencies, proof));
      return reply
        .header("cache-control", "no-store")
        .send(RunnerLeaveResponseSchema.parse({ outcome: "removed" }));
    },
  );
  // A Runner's own file routes: its run token authenticates them and its admission by
  // capabilities decides compatibility, so a Runner of another API epoch is served too.
  app.get(
    "/v1/runner/attachments",
    { config: { ...unversionedRoute, browser: "api" } },
    async (request, reply) => {
      const token = requireBearerToken(request);
      const query = z.strictObject({ after: AttachmentIdSchema.optional() }).parse(request.query);
      const page = await dependencies.attachments.listForRun(token, query.after ?? null);
      return reply.header("cache-control", "no-store").send(page);
    },
  );

  app.get(
    "/v1/runner/attachments/:attachmentId/content",
    { config: { ...unversionedRoute, browser: "api" } },
    async (request, reply) => {
      const token = requireBearerToken(request);
      const { attachmentId } = z
        .strictObject({ attachmentId: AttachmentIdSchema })
        .parse(request.params);
      const content = await dependencies.attachments.contentForRun(token, attachmentId);
      return reply
        .header("cache-control", "no-store")
        .header("content-disposition", "attachment")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("x-content-type-options", "nosniff")
        .header("etag", content.metadata.etag)
        .type(content.metadata.contentType)
        .send(Buffer.from(content.bytes));
    },
  );

  app.put(
    "/v1/runner/file-transfers/:id",
    { config: { ...unversionedRoute, browser: "action" }, bodyLimit: runFileMaxBytes },
    async (request, reply) => {
      const token = requireBearerToken(request);
      const { id } = z.strictObject({ id: z.uuid() }).parse(request.params);
      const sizeBytes = Number(request.headers["content-length"]);
      const name = request.headers[runFileNameHeader];
      if (!Number.isSafeInteger(sizeBytes) || typeof name !== "string")
        throw new OpensteerError({
          code: "bad_request",
          message: "This file has no size or name.",
        });
      const peer = new AbortController();
      reply.raw.once("close", () => peer.abort());
      if (reply.raw.destroyed) peer.abort();
      await dependencies.runFiles.uploadHttp(
        id,
        token,
        {
          name: decodeURIComponent(name),
          sizeBytes,
          stream: request.body as Readable,
        },
        peer.signal,
        request.headers[runFileProofHeader],
      );
      return reply.code(204).send();
    },
  );

  // Every Home answers here; only a Home whose Agent home lives on its personal Linux computer
  // ever offers a handover, and any other refuses it as it refuses a wrong token.
  const handover = dependencies.agentHomeHandover;
  app.get(
    agentHomeHandoverRoute,
    { config: { ...unversionedRoute, browser: "api" } },
    async (request, reply) => {
      const token = requireBearerToken(request);
      const { seedId } = z.strictObject({ seedId: AgentHomeSeedIdSchema }).parse(request.params);
      if (!handover)
        throw new OpensteerError({ code: "forbidden", message: "This handover is not available." });
      const tree = Readable.from(await handover.open(seedId, token), { objectMode: false });
      return reply.header("cache-control", "no-store").type(agentHomeTreeContentType).send(tree);
    },
  );

  app.get(
    "/v1/runner/file-transfers/:id",
    { config: { ...unversionedRoute, browser: "api" } },
    async (request, reply) => {
      const token = requireBearerToken(request);
      const { id } = z.strictObject({ id: z.uuid() }).parse(request.params);
      const peer = new AbortController();
      const stopped = new Error("The download stopped.");
      const onClose = () => {
        if (!reply.raw.writableFinished) peer.abort(stopped);
      };
      reply.raw.once("close", onClose);
      if (reply.raw.destroyed) onClose();
      const file = await dependencies.runFiles.downloadHttp(
        id,
        token,
        peer.signal,
        request.headers[runFileProofHeader],
      );
      if (peer.signal.aborted) {
        file.settled(stopped);
        peer.signal.throwIfAborted();
      }
      reply.raw.once("close", () => file.settled(peer.signal.aborted ? stopped : undefined));
      return reply
        .header("cache-control", "no-store")
        .header("content-length", file.sizeBytes)
        .header(runFileNameHeader, encodeURIComponent(file.name))
        .type(runFileTransferContentType)
        .send(file.stream);
    },
  );

  app.get(hostInternalRoutePaths.triggerRevisionScript, protocolRoute(), async (request, reply) => {
    const token = requireBearerToken(request);
    const params = z.strictObject({ revisionId: TriggerRevisionIdSchema }).parse(request.params);
    return reply
      .header("cache-control", "no-store")
      .send(await dependencies.triggers.watchScripts.get(token, params.revisionId));
  });

  const handleMcpRoute =
    (connectionsOnly: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
      const token = requireBearerToken(request);
      if (connectionsOnly && (!connectionRoutes || !token.startsWith(connectionCredentialPrefix)))
        throw new OpensteerError({ code: "unauthorized", message: "Authorization is required" });
      reply.hijack();
      await dependencies.agentTools.handle(request.raw, reply.raw, request.body, token);
    };

  app.route({
    config: { browser: "protocol" },
    bodyLimit: agentToolPayloadMaxSerializedBytes + 32 * 1_024,
    handler: handleMcpRoute(true),
    method: ["GET", "POST", "DELETE"],
    url: mcpResourcePath,
  });

  app.route({
    config: { browser: "protocol" },
    bodyLimit: agentToolPayloadMaxSerializedBytes + 32 * 1_024,
    handler: handleMcpRoute(false),
    method: ["GET", "POST", "DELETE"],
    url: hostInternalRoutePaths.mcp,
  });

  app.get(hostInternalRoutePaths.computerPluginPackages, protocolRoute(), async (request, reply) =>
    reply
      .header("cache-control", "no-store")
      .type("application/json")
      .send(
        await dependencies.integrations.skills.stream(
          requireBearerToken(request),
          (request.params as { digest: string }).digest,
          true,
        ),
      ),
  );

  app.get(hostInternalRoutePaths.plugins, protocolRoute(), async (request, reply) => {
    const token = requireBearerToken(request, 16_000);
    return reply
      .header("cache-control", "no-store")
      .type("application/json")
      .send(
        await dependencies.integrations.skills.stream(
          token,
          (request.params as { digest: string }).digest,
        ),
      );
  });

  app.get(
    hostInternalRoutePaths.phoneUpdate,
    { config: { browser: "protocol" }, websocket: true },
    (socket, request) => {
      const releaseChallenge = runnerChallenges.acquire(anonymousClientAddress(request));
      if (!releaseChallenge) return socket.close(1013, "Phone update capacity reached");
      phoneUpdates.attach(socket, releaseChallenge);
    },
  );

  app.get(
    hostInternalRoutePaths.runners,
    { config: { browser: "protocol" }, websocket: true },
    (socket, request) => {
      const releaseChallenge = runnerChallenges.acquire(anonymousClientAddress(request));
      if (!releaseChallenge) {
        socket.close(1013, "Runner authentication capacity reached");
        return;
      }
      attachRunnerSocket(
        socket,
        dependencies.runnerAuthenticator,
        dependencies.runners,
        releaseChallenge,
        app.log,
        async (identity) => {
          if (dependencies.runners.isRunnerConnected(identity.runnerId)) return;
          await dependencies.store.recordRunnerUpdateRequired(identity);
        },
        request.headers["user-agent"],
        !fromThisComputer(request),
      );
    },
  );

  /**
   * One route for every module that needs a stream beside the primary Runner
   * connection. The module is part of the path only so the Host knows which
   * challenge to issue; authority comes entirely from the ticket the primary
   * connection asked for and the Runner key proof presented with it.
   */
  app.get<{ readonly Params: { readonly module: string } }>(
    hostInternalRoutePaths.runnerAuxiliary,
    { config: { browser: "protocol" }, websocket: true },
    (socket, request) => {
      const module = RunnerAuxiliaryModuleSchema.safeParse(request.params.module);
      if (!module.success) {
        app.log.warn(
          { outcome: "refused", reason: "unknown-module" },
          "Runner auxiliary upgrade outcome",
        );
        socket.close(1008, "Unknown Runner module");
        return;
      }
      const releaseChallenge = auxiliaryChallenges.acquire(anonymousClientAddress(request));
      if (!releaseChallenge) {
        app.log.warn(
          { module: module.data, outcome: "refused", reason: "authentication-capacity" },
          "Runner auxiliary upgrade outcome",
        );
        socket.close(1013, "Runner authentication capacity reached");
        return;
      }
      attachRunnerAuxiliarySocket({
        passkeys: dependencies.passkeys,
        log: app.log,
        browserAttachPublicKeys: dependencies.browserAttachPublicKeys,
        browserRelay: dependencies.browserRelay,
        mediaHub: dependencies.mediaHub,
        ...(dependencies.refuseLocalMainBrowserRelay ? { refuseLocalMainBrowserRelay: true } : {}),
        channels: dependencies.channels.service,
        computerApps: dependencies.computerApps,
        module: module.data,
        authenticator: dependencies.runnerAuthenticator,
        messagingRelay: dependencies.channels.relay,
        releaseChallenge,
        remote: !fromThisComputer(request),
        runners: dependencies.runners,
        shellControl: dependencies.shellControl,
        socket,
      });
    },
  );

  registerShellRoutes(app, { shell: dependencies.shellControl });
  if (dependencies.displayStreams)
    registerComputerUseDisplayRoutes(app, {
      hub: dependencies.displayStreams,
      authenticator: dependencies.authenticator,
    });
  registerMediaRoutes(app, {
    hub: dependencies.mediaHub,
    authenticator: dependencies.authenticator,
  });

  app.get(
    "/v1/realtime",
    {
      config: { browser: "api" },
      preValidation: async (request) => {
        const authenticated = await dependencies.authenticator.authenticateSessionContext(
          request.headers,
          { mutation: true },
        );
        // A browser signed in through the website: the hub holds its tab with that sign-in, so
        // every check of the open tabs finds it.
        const accountGrantId =
          authenticated.credentialKind === "personal-remote-cookie"
            ? await dependencies.websiteSignIns?.tabGrant(authenticated.session.id)
            : null;
        realtimeSocketSessions.set(
          request.raw,
          accountGrantId ? { ...authenticated, accountGrantId } : authenticated,
        );
      },
      websocket: true,
    },
    (socket, request) => {
      const authenticated = realtimeSocketSessions.get(request.raw);
      if (!authenticated) return socket.close(1008, "Authentication required");
      // Ruled out since it was admitted: nothing that ends the others' would find this one.
      if (authenticated.surface === "personal-remote" && !dependencies.authenticator.devicesAllowed)
        return socket.close(4003, "Session ended");
      const { accountGrantId } = authenticated;
      try {
        attachPersonalSocket({
          onAttach: (passive) => {
            dependencies.idleClient?.(passive ? socket : null);
          },
          accountGrantId,
          socket,
          dispatchSend: socketSends(app, request),
          sendsParts: asksForParts(request),
          logFailure: (error) =>
            request.log.warn(
              {
                code: error instanceof OpensteerError ? error.code : "internal",
                issuePaths:
                  error instanceof z.ZodError
                    ? error.issues.slice(0, 12).map(({ path }) => path)
                    : undefined,
              },
              "Personal scope read failed",
            ),
          authenticated,
          realtime: dependencies.realtime,
          reads: personalReads,
          resources: personalResources,
          ...(dependencies.liveText ? { liveText: dependencies.liveText } : {}),
          refreshOwner: () => {
            dependencies.ownerProfile?.refreshSoon();
            // A browser made or named in another app of the person's is there when they look.
            dependencies.browser.hosted?.refreshSoon?.();
          },
          probeMachines: () => dependencies.runners.lookAtDevices(),
          // What each connected agent with open work is doing now and where, and where agents are
          // working, as this socket attaches.
          attachedNotices: (userId) => [
            ...(dependencies.agentOperations?.liveWork?.current(userId) ?? []).map((notice) => ({
              type: "host.agent-live" as const,
              ...notice,
            })),
            // Unexpired presence, with its own sequence and expiry: the client forgot it on disconnect.
            ...(dependencies.placePresence?.current(userId) ?? []),
          ],
          reauthenticate: async () =>
            (
              await dependencies.authenticator.authenticateSessionContext(request.headers, {
                mutation: true,
              })
            ).session,
        });
      } finally {
        // Registered now (or closing): its website sign-in is checked with the other open tabs
        // from here on, and one that ended while the tab opened closes it at once.
        if (accountGrantId)
          dependencies.websiteSignIns?.attached({
            sessionId: authenticated.session.id,
            grantId: accountGrantId,
          });
      }
    },
  );

  app.get<{
    Params: { sessionId: string };
    Querystring: {
      mode?: string;
      editing?: string;
      passkeys?: string;
      popups?: string;
      basicInput?: string;
      surfaceState?: string;
      mobileViewport?: string;
      autofill?: string;
    };
  }>(
    "/v1/browser-sessions/:sessionId/connect",
    {
      config: { browser: "api" },
      preValidation: async (request) => {
        const session = await dependencies.authenticator.authenticateSession(request.headers, {
          mutation: true,
        });
        const mode = request.query.mode ?? "control";
        if (mode !== "control" && mode !== "watch") {
          throw new OpensteerError({
            code: "bad_request",
            message: "Invalid browser attachment mode.",
          });
        }
        browserSocketSessions.set(request.raw, {
          mode,
          session,
          passkeys:
            dependencies.passkeys === true &&
            (request.query.passkeys === "native" || request.query.passkeys === "notice")
              ? request.query.passkeys
              : undefined,
          editing:
            request.query.editing === "2" ? 2 : request.query.editing === "1" ? 1 : undefined,
          popups: request.query.popups === "1",
          basicInput: request.query.basicInput === "1" ? 1 : undefined,
          surfaceState: request.query.surfaceState === "1" ? 1 : undefined,
          mobileViewport: request.query.mobileViewport === "1" ? 1 : undefined,
          autofill:
            mode !== "control"
              ? undefined
              : request.query.autofill === "2"
                ? 2
                : request.query.autofill === "1"
                  ? 1
                  : undefined,
        });
      },
      websocket: true,
    },
    (socket, request) => {
      const admitted = browserSocketSessions.get(request.raw);
      if (!admitted) return socket.close(1008, "Authentication required");
      attachBrowserSocket(
        socket,
        dependencies.browser,
        admitted.session,
        BrowserSessionIdSchema.parse(request.params.sessionId),
        admitted.mode,
        admitted.editing,
        admitted.passkeys,
        admitted.popups,
        {
          basicInput: admitted.basicInput,
          surfaceState: admitted.surfaceState,
          mobileViewport: admitted.mobileViewport,
          autofill: admitted.autofill,
        },
        async () => {
          try {
            const current = await dependencies.authenticator.authenticateSession(request.headers, {
              mutation: true,
            });
            return current.id === admitted.session.id;
          } catch (error) {
            if (error instanceof OpensteerError && error.code === "unauthorized") return false;
            throw error;
          }
        },
        request.log,
      );
    },
  );

  if (dependencies.ui) registerUiBuildRoutes(app, dependencies.authenticator, dependencies.ui);
  // Without a packaged web distribution (development, tests) the API keeps its own JSON 404.
  if (dependencies.staticDistribution)
    registerStaticDistribution(
      app,
      dependencies.staticDistribution.service,
      dependencies.ui && {
        service: dependencies.ui,
        auth: dependencies.authenticator,
        secureCookies: new URL(dependencies.authenticator.publicOrigin).protocol === "https:",
      },
      dependencies.retryPortal,
    );
  installRunnerIngressUpgradeGuard(app);
  appGateway.installUpgrades(app);
  // Last, so they are the outermost upgrade listeners.
  installCompanyUpgradeGate(app, dependencies.company, isPluginPage);
  installSupersededUpgradeGate(app, dependencies.superseded);
  return app;
}

/** An engine on a Runner that cannot run agents is offered with the reason, never as ready. */
export async function advertisedBootstrapMethods(
  dependencies: Pick<
    HostServerDependencies,
    "authenticator" | "localBootstrap" | "personalRemoteAccess"
  >,
): Promise<readonly HostBootstrapMethod[]> {
  const identity = await dependencies.authenticator.identity.configuration();
  const sessionMethods = [
    ...availableSessionExchangeArms({
      personalRemoteAccess: dependencies.personalRemoteAccess?.service,
    }).keys(),
  ].map((): HostBootstrapMethod => "connect-grant");
  return [
    ...sessionMethods,
    ...(identity.localPasswordEnabled ? (["password"] as const) : []),
    ...(identity.oidcProviders.length > 0 ? (["oidc"] as const) : []),
  ];
}

/**
 * The optional features this Deployment actually serves.
 *
 * Each one is read from the same fact that decided whether its routes were
 * registered at all, so the descriptor can never advertise a surface that
 * answers 404.
 *
 * Apps of this tree ask for none of `everyHomeHas`. Released ones do, so it stays advertised.
 */
export function advertisedCapabilities(
  dependencies: Pick<
    HostServerDependencies,
    | "assets"
    | "authenticator"
    | "personalRemoteAccess"
    | "passkeys"
    | "notificationPreviews"
    | "plugins"
    | "deviceDrivers"
  > &
    Partial<Pick<HostServerDependencies, "appRealOrigins">> & {
      browser?: Pick<BrowserService, "hosted">;
    },
): readonly HostCapability[] {
  return [
    ...everyHomeHas,
    // A preview opens at an address of its own, which a networked Home may not have.
    ...(dependencies.appRealOrigins && dependencies.plugins?.pages?.previews
      ? ["task-preview-v1" as const]
      : []),
    ...(dependencies.notificationPreviews ? ["notification-preview-v1" as const] : []),
    "screens-v1",
    "mcp-servers-v1",
    "task-id-v1",
    "automation-reschedule-v1",
    "file-pieces-v1",
    "reply-folders-v1",
    "workspace-running-v1",
    "kept-services-v1",
    "chat-tasks-v1",
    "agent-access-v1",
    "sign-in-consent-v1",
    "company-v1",
    ...(dependencies.passkeys === true ? ["browser-passkeys-v1" as const] : []),
    "browser-sign-in-copy-status-v1",
    "browser-sign-in-copy-v1",
    ...(offersBrowserExits(dependencies.browser?.hosted) ? [browserExitCapability] : []),
    ...(dependencies.browser?.hosted ? ["hosted-browser-v1" as const] : []),
    ...(dependencies.assets ? (["agent-images-v1", "transcript-media-v1"] as const) : []),
    ...(dependencies.authenticator.identity.nativeOpenIdConfiguration()
      ? (["native-oauth"] as const)
      : []),
    ...(availableSessionExchangeArms({
      personalRemoteAccess: dependencies.personalRemoteAccess?.service,
    }).size > 0
      ? (["personal-session-header"] as const)
      : []),
  ];
}

/**
 * A tab's control or Watch socket. Only a message the protocol does not allow ends it (4002); a
 * refusal of a viewer's input is answered on the socket (`browser.error`), which stays open.
 */
function attachBrowserSocket(
  socket: WebSocket,
  browser: BrowserService,
  session: AuthenticatedSession,
  sessionId: import("@opensteer/protocol").BrowserSessionId,
  mode: "control" | "watch",
  editing: 1 | 2 | undefined,
  passkeys: "native" | "notice" | undefined,
  popups: boolean,
  negotiation: {
    readonly basicInput: 1 | undefined;
    readonly surfaceState: 1 | undefined;
    readonly mobileViewport: 1 | undefined;
    readonly autofill: PersonFillVersion | undefined;
  },
  signedIn: () => Promise<boolean>,
  log: FastifyInstance["log"],
): void {
  // A half-open viewer is terminated by liveness, which closes it like any other end: the keys
  // and buttons it held in the page are released (`HostedBrowserBroker`, every end of a control
  // socket).
  installWebSocketLiveness(socket);
  // A credential that ran out ends this connection, and the client comes back with the next one.
  // The login's own last moment is its end, as a sign-out is: no credential renews it.
  const credentialEnds = Date.parse(session.expiresAt);
  const loginEnds = Date.parse(session.absoluteExpiresAt);
  const cancelExpiration = scheduleWebSocketExpiration(Math.min(credentialEnds, loginEnds), () => {
    if (loginEnds <= credentialEnds) browser.closeAuthSession(session.id);
    else if (socket.readyState === socket.OPEN) {
      socket.close(browserViewerCloseCodes.loginEnded, "Browser login expired");
    }
  });
  socket.once("close", cancelExpiration);
  // An end the Home decides (a sign-out, a closed tab) stops this viewer's input at once: what it
  // sent before it heard of the end is dropped, not handled while the socket finishes closing.
  const peer = browserConsumerPeer(socket, `browser-consumer:${randomUUID()}`, () =>
    disconnected(),
  );
  const inbox = new BoundedAsyncInbox<{ readonly frame: Buffer; readonly isBinary: boolean }>({
    flow: {
      highWaterBytes: maxWebSocketFrameBytes,
      highWaterItems: 16,
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    },
    maxBytes: 4 * maxWebSocketFrameBytes,
    maxItems: 64,
  });
  let attachment: BrowserConsumerAttachment | undefined;
  socket.on("message", (raw, isBinary) => {
    try {
      const frame = rawDataBuffer(raw);
      if (frame.byteLength > maxWebSocketFrameBytes) {
        throw badMessage("Browser command is too large");
      }
      inbox.push({ bytes: frame.byteLength, value: { frame, isBinary } });
    } catch (error) {
      inbox.close(error);
      if (socket.readyState === socket.OPEN) socket.close(1009, "browser input queue exceeded");
    }
  });
  const disconnected = () => {
    inbox.close();
    attachment?.close();
  };
  socket.once("close", disconnected);
  socket.once("error", (error) => {
    inbox.close(error);
    attachment?.close();
  });
  void (async () => {
    attachment = await browser.attach(session.user.id, sessionId, peer, {
      authSessionId: session.id,
      mode,
      editing,
      ...negotiation,
      passkeys,
      popups,
      signedIn,
    });
    if (socket.readyState !== socket.OPEN) {
      attachment.close();
      return;
    }
    try {
      for await (const item of inbox) await attachment.handle(item.frame, item.isBinary);
    } finally {
      attachment.close();
    }
  })().catch((error) => {
    if (!(error instanceof OpensteerError) && socket.readyState === socket.OPEN)
      log.warn({ err: error, sessionId }, "A browser viewer could not be served");
    closeBrowserViewerSocket(socket, error);
  });
}

export function attachRunnerSocket(
  socket: WebSocket,
  authenticator: RunnerAuthenticator,
  runners: RunnerRegistry,
  releaseChallenge: () => void,
  log: FastifyInstance["log"],
  recordUpdateRequired: (identity: {
    readonly runnerId: RunnerId;
    readonly connectionGeneration: number;
    readonly reason: "agent-phone-outdated" | "runner-outdated";
  }) => Promise<void>,
  userAgent?: string,
  /** See `RunnerAuthenticator.authenticate`. */
  remote = false,
): void {
  installWebSocketLiveness(socket);
  const peer = jsonPeer(socket, `runner-peer:${randomUUID()}`);
  // A Run can stream many small events at once, for example a command's output
  // delta by delta. The Runner awaits each frame's write, so pausing the socket
  // slows it at the source; the ceiling leaves room for the rest of one read.
  const inbox = new BoundedAsyncInbox<{ readonly frame: Buffer; readonly isBinary: boolean }>({
    flow: {
      highWaterBytes: maxWebSocketFrameBytes,
      highWaterItems: 256,
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    },
    maxBytes: 4 * maxWebSocketFrameBytes,
    maxItems: 4_096,
  });
  /** The proven identity behind this socket, once it has proven one. */
  let runner: RunnerIdentity | undefined;
  // On the shared route the Android app identifies itself only by its WebSocket client
  // before the challenge. This changes the advertised features alone, never admission.
  const challenge = authenticator.issueChallenge(
    userAgent?.startsWith("okhttp/") ? "phone" : "computer",
  );
  const challengeTimeout = setTimeout(
    () => {
      if (!runner && socket.readyState === socket.OPEN) {
        socket.close(1008, "Runner authentication timeout");
      }
    },
    Math.max(1, Date.parse(challenge.expiresAt) - Date.now()),
  );
  challengeTimeout.unref();
  socket.on("message", (frame, isBinary) => {
    try {
      const buffer = rawDataBuffer(frame);
      if (buffer.byteLength > maxWebSocketFrameBytes) {
        throw badMessage("Runner message is too large");
      }
      inbox.push({ bytes: buffer.byteLength, value: { frame: buffer, isBinary } });
    } catch (error) {
      inbox.close(error);
      if (socket.readyState === socket.OPEN) socket.close(1009, "runner input queue exceeded");
    }
  });
  type Message = Parameters<RunnerRegistry["handle"]>[1];
  let pendingSleep: Message | undefined;
  let closing = false;
  const disconnected = (restarting = false) => {
    if (closing) return;
    closing = true;
    releaseChallenge();
    clearTimeout(challengeTimeout);
    inbox.close();
    const finish = () => {
      // A heartbeat can still be writing. handle checks the fence and marks
      // sleep before its first await, so disconnect never waits on storage.
      if (pendingSleep) void runners.handle(peer, pendingSleep).catch(fail);
      runners.disconnect(peer, restarting);
    };
    // Once registered the reader only enqueues frames. Drain already received
    // frames, never authentication or work running in the lanes.
    if (runner) void reading.then(finish);
    else finish();
  };
  socket.once("close", (code) => disconnected(code === runnerRestartingCloseCode));
  socket.once("error", () => disconnected());
  let failed = false;
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    // The registry replaces this cause with a plain "Runner disconnected", so
    // without this line an operator never learns that, say, a durable write
    // refused the event the Runner had just sent.
    log.error(
      { bootId: runner?.bootId, err: error, runnerId: runner?.runnerId },
      "Runner connection failed while handling a Runner message",
    );
    releaseChallenge();
    inbox.close(error);
    // A socket already closing ends with its own close, whose code says whether the Runner is
    // restarting: a send that failed on it cannot know, and a restart taken for a loss ends the
    // person's tabs that were reattaching to it.
    if (socket.readyState !== socket.OPEN) return;
    runners.disconnect(peer);
    closeProtocolSocket(socket, error);
  };
  // Keep reading through a busy Run. Pausing here can strand the receipt its
  // transaction awaits behind its own work. Each class has independent space,
  // including the frame currently being handled. Overflow ends the connection.
  const lanes = new Map<string, Promise<void>>();
  const budget = (items: number, bytes: number) => ({ items, bytes });
  const runs = budget(4_096, 8 * maxWebSocketFrameBytes);
  const controls = budget(512, 2 * maxWebSocketFrameBytes);
  const receipts = budget(256, maxWebSocketFrameBytes);
  // A sign of life names every Run the Runner holds, so the newest says all of it: one that still
  // waits for its turn gives way. Each start sends one, and a lease must never outwait them.
  let heartbeat: { newest: Message } | undefined;
  // While one report of a Run is written, the next ones arrive. They wait as one and are written in
  // one commit. Any other message of that Run closes the group, so each keeps its place.
  const reports = new Map<string, ReportsTogether>();
  const enqueue = (key: string, bytes: number, work: () => Promise<void>) => {
    const capacity = key.startsWith("receipt:")
      ? receipts
      : key === "connection" || key === "liveness"
        ? controls
        : runs;
    if (capacity.items === 0 || bytes > capacity.bytes) {
      inbox.close();
      if (socket.readyState === socket.OPEN) socket.close(1009, "runner input queue exceeded");
      return false;
    }
    capacity.items--;
    capacity.bytes -= bytes;
    const next: Promise<void> = (lanes.get(key) ?? Promise.resolve())
      .then(work)
      .catch(fail)
      .finally(() => {
        capacity.items++;
        capacity.bytes += bytes;
        if (lanes.get(key) === next) lanes.delete(key);
      });
    lanes.set(key, next);
    return true;
  };
  const reading = (async () => {
    await peer.send(challenge);
    for await (const item of inbox) {
      if (item.isBinary) throw badMessage("Runner messages must be JSON text");
      const frame = parseFrame(item.frame);
      if (!runner) {
        const message = RunnerWireProofSchema.parse(frame);
        const refuse = async (error: unknown) => {
          const reason = error instanceof OpensteerError ? error.reason : undefined;
          if (
            message.type === "runner.authenticate" &&
            (reason === "agent-phone-outdated" ||
              reason === "runner-outdated" ||
              reason === "iphone-app-outdated" ||
              reason === "run-events-version-mismatch")
          ) {
            const identity = await authenticator
              .authenticateUpdateRefusal(challenge, message)
              .catch(() => null);
            if (identity)
              await recordUpdateRequired({
                ...identity,
                reason: reason === "agent-phone-outdated" ? reason : "runner-outdated",
              });
            log.warn(
              {
                reason,
                runnerId: identity?.runnerId,
                authenticated: identity !== null,
              },
              "Runner admission refused: update required",
            );
          }
          if (error instanceof OpensteerError)
            log.warn({ reason: error.reason ?? error.code }, "Runner admission refused");
          return refuseRunnerAdmission(socket, peer, error);
        };
        const identity = await authenticator
          .authenticate(challenge, message, remote)
          .catch(async (error: unknown) => {
            if (error instanceof z.ZodError && androidPhoneProofSchema.safeParse(frame).success)
              return refuse(
                new OpensteerError({
                  code: "forbidden",
                  reason: "agent-phone-outdated",
                  message: agentPhoneOutdatedReason,
                }),
              );
            return refuse(error);
          });
        if (!identity) return;
        // Registration rechecks the Personal route generation, so a computer
        // can still be refused here for remote access going off meanwhile.
        if ((await runners.register(identity, peer).catch(refuse)) === null) return;
        runner = identity;
        releaseChallenge();
        clearTimeout(challengeTimeout);
        continue;
      }
      const message = RunnerToHostMessageSchema.parse(frame);
      if (message.type === "runner.authenticate" || message.type === "runner.enroll") {
        throw badMessage("Runner repeated its identity proof");
      }
      if (message.type === "runner.heartbeat" && heartbeat) {
        heartbeat.newest = message;
        continue;
      }
      // A sleep notice ends the preceding batch. A wake heartbeat belongs after it.
      const batch = message.type === "runner.heartbeat" ? { newest: message } : undefined;
      if (batch || message.type === "runner.power.sleeping") heartbeat = batch;
      const lane = runnerMessageLane(message);
      const open = reports.get(lane);
      if (message.type === "runner.event" && reportsWithOthers(message.event.type)) {
        if (open && open.messages.length < maxReportsInOneCommit) {
          open.messages.push(message);
          open.followed.resolve();
          // Its place in the line goes with the group; only its size still counts until then.
          if (!enqueue(lane, item.frame.byteLength, async () => undefined)) return;
          continue;
        }
        open?.followed.resolve();
        const group: ReportsTogether = {
          messages: [message],
          followed: Promise.withResolvers<void>(),
        };
        reports.set(lane, group);
        if (
          !enqueue(lane, item.frame.byteLength, async () => {
            // A finished thought is mostly followed at once by the tool it was about.
            if (message.event.type === "reasoning.completed" && group.messages.length === 1)
              await Promise.race([group.followed.promise, delay(thoughtFollowedMs)]);
            if (reports.get(lane) === group) reports.delete(lane);
            await runners.handleReports(peer, group.messages);
          })
        )
          return;
        continue;
      }
      if (open) reports.delete(lane);
      open?.followed.resolve();
      // A Run's end counts once the lists of what it left running, sent before it, are kept.
      const lists = /^(run|receipt):/u.test(lane)
        ? [...lanes].flatMap(([key, kept]) => (/^(background|services):/u.test(key) ? [kept] : []))
        : [];
      if (
        !enqueue(lane, item.frame.byteLength, async () => {
          await Promise.all(lists);
          if (closing && (batch || message.type === "runner.power.sleeping")) return;
          if (batch && heartbeat === batch) heartbeat = undefined;
          if (message === pendingSleep) pendingSleep = undefined;
          await runners.handle(peer, batch?.newest ?? message);
        })
      )
        return;
      if (message.type === "runner.power.sleeping") pendingSleep = message;
    }
  })().catch(fail);
}

/** Bounds how long one commit holds back every other write. */
const maxReportsInOneCommit = 16;
/** How long a finished thought waits for a second report to share its commit. */
const thoughtFollowedMs = 25;
interface ReportsTogether {
  readonly messages: Extract<Parameters<RunnerRegistry["handle"]>[1], { type: "runner.event" }>[];
  /** Another message of the Run has come: into this group, or after it. */
  readonly followed: PromiseWithResolvers<void>;
}

// This only identifies a refused phone proof; it never admits a partial descriptor.
const androidPhoneProofSchema = z.object({
  type: z.enum(["runner.authenticate", "runner.enroll"]),
  descriptor: z.object({
    modules: z.object({ integrations: z.object({ platform: z.literal("android") }) }),
  }),
});

/** What sets up a phone's screen; refused where this Host has no device driver management. */
function deviceDriverService(
  dependencies: Pick<HostServerDependencies, "deviceDrivers" | "store">,
) {
  if (!dependencies.deviceDrivers)
    throw new OpensteerError({
      code: "conflict",
      message: "Device driver management is unavailable.",
    });
  return new DeviceDriverService(dependencies.store, dependencies.deviceDrivers);
}

/**
 * Where an Android phone reaches this Deployment, as the Host itself knows it,
 * and what the phone calls it.
 *
 * A server answers at its public canonical origin. A Personal Deployment's
 * canonical origin is the loopback address of the Mac it runs on, which no
 * phone can reach, so a phone pairs with the remote-access route that is live
 * right now — and with remote access off there is none, which refuses the
 * pairing with the same sentence and reason a computer arriving gets.
 *
 * The name is the Deployment's own, the one every client shows: a Personal
 * Deployment is named after the Mac it runs on. A server nobody named is
 * called by its address, as its Settings page calls it.
 */
async function agentPhoneHostTarget(
  dependencies: Pick<
    HostServerDependencies,
    "authenticator" | "discovery" | "personalRemoteAccess"
  >,
): Promise<AgentPhoneHostTarget> {
  const { canonicalOrigin, deploymentId, hostInstanceId } = dependencies.discovery.document;
  const deploymentName =
    (await dependencies.authenticator.identity.configuration()).deployment.name ??
    new URL(canonicalOrigin).hostname;
  let hostUrl = canonicalOrigin;
  if (dependencies.personalRemoteAccess) {
    const route = await dependencies.personalRemoteAccess.service.accessRoute();
    if (!route) {
      throw new OpensteerError({
        code: "forbidden",
        message: personalRemoteAccessRequiredRefusal,
        reason: personalRemoteAccessRefusedReason,
      });
    }
    hostUrl = route.document.route.origin;
  }
  const target = AgentPhoneHostTargetSchema.safeParse({
    deploymentId,
    deploymentName,
    hostInstanceId,
    hostUrl,
  });
  if (!target.success) {
    throw new OpensteerError({
      code: "conflict",
      message: `A phone reaches Opensteer only over HTTPS, and this Deployment is at ${hostUrl}.`,
    });
  }
  return target.data;
}

/**
 * Answers a Runner whose identity proof was refused, and closes it.
 *
 * Every refusal but one is a `host.error` frame and then the close, and the
 * frame carries the store's `reason` when it has one, so a computer that
 * cannot read English — a phone telling its person to mint a new enrollment,
 * or to turn remote access back on — decides on the discriminator rather than
 * the sentence. The exception is a retired identity: its close frame is the
 * whole message, and nothing may precede it, because a Runner that reads a
 * `host.error` throws on the frame and never reaches the close code it must
 * act on. Anything that is not a refusal is the connection failing.
 */
async function refuseRunnerAdmission(
  socket: WebSocket,
  peer: RunnerPeer,
  error: unknown,
): Promise<null> {
  if (error instanceof OpensteerError && error.reason === runnerIdentityRevokedReason) {
    if (socket.readyState === socket.OPEN) {
      socket.close(runnerIdentityRevokedCloseCode, runnerIdentityRevokedMessage);
    }
    return null;
  }
  if (!(error instanceof OpensteerError)) throw error;
  if (error.code !== "unauthorized" && error.code !== "forbidden") throw error;
  const remoteAccessOff = error.reason === personalRemoteAccessRefusedReason;
  // An unauthenticated peer is owed only "failed": the generic refusal never
  // says whether an identity exists or which proof was wrong.
  const message =
    error.code === "unauthorized" && error.reason === undefined
      ? "Runner authentication failed"
      : error.message;
  await peer.send({
    error: {
      code: "forbidden",
      message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      // A computer whose Deployment has no route right now did nothing wrong
      // and comes back once there is one; every other refusal needs something
      // to change on its side first.
      retryable: remoteAccessOff,
    },
    type: "host.error",
  });
  if (socket.readyState === socket.OPEN) {
    // Remote access going away sends a computer off with the "going away"
    // code the disconnect sweep uses, never as if it had misbehaved.
    socket.close(remoteAccessOff ? 1001 : 4003, message.slice(0, 123));
  }
  return null;
}

function runnerMessageLane(message: Parameters<RunnerRegistry["handle"]>[1]): string {
  switch (message.type) {
    // What a Runner says about itself never stands behind its work: the reports and events beside
    // it wait for the database, and a lease must not run out meanwhile.
    case "runner.heartbeat":
    case "runner.power.sleeping":
      return "liveness";
    case "runner.event":
      return `run:${message.event.runId}`;
    case "runner.live":
      return `run:${message.progress.runId}`;
    case "runner.session-bound":
      return `run:${message.runId}`;
    case "runner.run-working":
      return `run:${message.runId}`;
    case "runner.model-changed":
    case "runner.background-work":
    case "runner.background-report":
      return `background:${message.threadId}`;
    case "runner.services":
      return `services:${message.environmentId}`;
    case "runner.output-image.publish":
      return "output-images";
    case "runner.command-accepted":
    case "runner.command-rejected":
    case "runner.command-uncertain":
      return `receipt:${message.commandId}`;
    default:
      return "connection";
  }
}

/**
 * The Host's end of one auxiliary Runner stream.
 *
 * The socket proves itself twice before it carries anything: the ticket says
 * which primary connection asked for this stream, and the signature over the
 * Host's fresh challenge plus that ticket's digest says the Runner's own key is
 * behind it. Only then does the registry check the ticket against the primary
 * connection that is live right now, so a stream can never outlive — or run
 * beside — a boot the Host has already replaced.
 */
export function attachRunnerAuxiliarySocket(options: {
  readonly passkeys?: boolean | undefined;
  readonly log: FastifyInstance["log"];
  readonly authenticator: RunnerAuthenticator;
  readonly browserAttachPublicKeys: readonly {
    readonly keyId: string;
    readonly publicKeyPem: string;
  }[];
  readonly browserRelay: RunnerBrowserHub;
  readonly mediaHub: MediaHub;
  readonly refuseLocalMainBrowserRelay?: boolean;
  readonly channels: ChannelService;
  readonly computerApps: ComputerAppHub;
  readonly messagingRelay: MessagingRelayHub;
  readonly module: RunnerAuxiliaryModule;
  readonly releaseChallenge: () => void;
  /** As for the primary connection: whether it came from anywhere but this computer. */
  readonly remote: boolean;
  readonly runners: RunnerRegistry;
  readonly shellControl: ShellControlStreamHandler;
  readonly socket: WebSocket;
}): void {
  const { module, socket } = options;
  installWebSocketLiveness(socket);
  const dispatch = runnerAuxiliaryModuleDispatch(options)[module];
  const { peer } = dispatch;
  const inbox = new BoundedAsyncInbox<Buffer>({
    flow: {
      highWaterBytes: Math.max(1, Math.floor(dispatch.maxQueuedBytes / 4)),
      highWaterItems: 16,
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    },
    maxBytes: dispatch.maxQueuedBytes,
    // ws@8 emits all frames from one 64 KiB TCP read synchronously before microtasks run;
    // keep the item ceiling high enough for one read of small frames while maxBytes bounds memory.
    maxItems: 1_024,
  });
  let stream: RunnerAuxiliaryStream | undefined;
  let outcomeLogged = false;
  let disconnectLogged = false;
  let detached = false;
  const detachStream = (reason: "device-restarting" | "transport-disconnected") => {
    if (!stream || detached) return;
    detached = true;
    options.runners.detachAuxiliary(peer, reason);
    dispatch.onDetach(reason);
  };
  const outcome = (accepted: boolean, reason: string) => {
    if (outcomeLogged) return;
    outcomeLogged = true;
    const fields = {
      module,
      outcome: accepted ? "accepted" : "refused",
      reason,
      runnerId: stream?.fence.runnerId,
    };
    if (accepted) options.log.info(fields, "Runner auxiliary upgrade outcome");
    else options.log.warn(fields, "Runner auxiliary upgrade outcome");
  };
  const logDisconnect = (fields: {
    readonly reason: string;
    readonly code?: number;
    readonly closeReason?: string;
    readonly error?: string;
  }) => {
    if (!stream || disconnectLogged) return;
    disconnectLogged = true;
    const payload = {
      module,
      runnerId: stream.fence.runnerId,
      ...fields,
    };
    if (fields.reason === "device-restarting") {
      options.log.info(payload, "Runner auxiliary stream disconnected");
    } else {
      options.log.warn(payload, "Runner auxiliary stream disconnected");
    }
  };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    options.releaseChallenge();
  };
  const challenge: RunnerAuxiliaryChallenge = options.authenticator.issueAuxiliaryChallenge(module);
  const challengeTimeout = setTimeout(
    () => {
      if (!stream && socket.readyState === socket.OPEN) {
        outcome(false, "authentication-timeout");
        socket.close(1008, "Runner module authentication timeout");
      }
    },
    Math.max(1, Date.parse(challenge.expiresAt) - Date.now()),
  );
  challengeTimeout.unref();
  socket.on("message", (raw, isBinary) => {
    try {
      if (isBinary) throw badMessage("Runner module streams carry no binary frames");
      const frame = rawDataBuffer(raw);
      if (frame.byteLength > maxWebSocketFrameBytes) {
        throw badMessage("Runner module frame is too large");
      }
      inbox.push({ bytes: frame.byteLength, value: frame });
    } catch (error) {
      inbox.close(error);
      const overflow = error instanceof BoundedInboxOverflowError;
      const reason = overflow ? "input-queue-exceeded" : "invalid-frame";
      outcome(false, reason);
      logDisconnect({
        reason,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      });
      detachStream("transport-disconnected");
      if (socket.readyState === socket.OPEN) {
        if (overflow) socket.close(1009, "module input queue exceeded");
        else closeProtocolSocket(socket, error);
      }
    }
  });
  const disconnected = (
    restarting = false,
    code?: number,
    closeReason?: string,
    errorMessage?: string,
  ) => {
    outcome(false, "disconnected-before-authentication");
    release();
    clearTimeout(challengeTimeout);
    inbox.close();
    if (!stream) return;
    const reason = restarting ? "device-restarting" : "transport-disconnected";
    logDisconnect({
      reason: errorMessage !== undefined ? "transport-error" : reason,
      ...(code !== undefined ? { code } : {}),
      ...(closeReason ? { closeReason } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    });
    detachStream(reason);
  };
  socket.once("close", (code, rawReason) => {
    const closeReason = rawReason.toString("utf8").slice(0, 160);
    disconnected(code === runnerRestartingCloseCode, code, closeReason);
  });
  socket.once("error", (error) => {
    disconnected(false, undefined, undefined, error.message.slice(0, 160));
  });
  void (async () => {
    await dispatch.send(challenge);
    for await (const item of inbox) {
      const parsed = parseFrame(item);
      if (!stream) {
        const proof = RunnerAuxiliaryAuthenticateSchema.parse(parsed);
        const claims = await options.authenticator
          .verifyAuxiliary(challenge, proof, options.remote)
          .catch(async (error: unknown) => {
            if (!(error instanceof OpensteerError)) throw error;
            outcome(false, error.reason ?? "authentication-failed");
            await dispatch.send({
              error: {
                code: "forbidden",
                message: "Runner module authentication failed",
                retryable: false,
              },
              type: "host.auxiliary.rejected",
            });
            if (socket.readyState === socket.OPEN) {
              socket.close(4003, "Runner module authentication failed");
            }
            return null;
          });
        if (!claims) return;
        if (
          module === "browser" &&
          options.refuseLocalMainBrowserRelay &&
          options.runners.identityForRunner(claims.runnerId)?.runnerKind === "main"
        ) {
          outcome(false, "managed-home-refuses-local-browser");
          await dispatch.send({
            error: {
              code: "forbidden",
              message: "This Cloud Computer has its own browser.",
              retryable: false,
            },
            type: "host.auxiliary.rejected",
          });
          if (socket.readyState === socket.OPEN) {
            socket.close(4003, "Managed Home refuses local browser relay");
          }
          return;
        }
        stream = options.runners.admitAuxiliary({ claims, module, peer });
        dispatch.onAttach(stream);
        release();
        clearTimeout(challengeTimeout);
        await dispatch.send(
          runnerAuxiliaryWelcome(stream, dispatch.leaseFields?.(), options.passkeys),
        );
        outcome(true, "authenticated");
        dispatch.onWelcomed?.(stream);
        continue;
      }
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "type" in parsed &&
        parsed.type === "runner.auxiliary.heartbeat"
      ) {
        // Transport control frames belong to this shared boundary; a module's
        // domain parser must neither admit nor reject its stream keepalive.
        const heartbeat = RunnerAuxiliaryHeartbeatSchema.parse(parsed);
        options.runners.assertAuxiliaryFence(peer, heartbeat);
        const lease = options.runners.heartbeatAuxiliary(peer, heartbeat.sentAt);
        dispatch.onRenew(lease);
        await dispatch.send({
          ...lease.fence,
          ...dispatch.leaseFields?.(),
          streamLeaseExpiresAt: lease.streamLeaseExpiresAt,
          type: "host.auxiliary.lease-renewed",
        });
        continue;
      }
      const message = dispatch.parseMessage(parsed);
      const renewed = options.runners.assertAuxiliaryFence(peer, message);
      stream = renewed;
      await dispatch.onMessage(stream, message);
    }
  })().catch((error) => {
    const detail =
      error instanceof OpensteerError
        ? (error.reason ?? error.message).slice(0, 160)
        : "invalid-proof-or-frame";
    outcome(false, detail);
    release();
    inbox.close(error);
    // As for the Runner's own socket: one already closing ends with its close, whose code says
    // whether the Runner is restarting.
    if (socket.readyState !== socket.OPEN) return;
    if (stream) {
      logDisconnect({
        reason: "protocol-error",
        error: error instanceof Error ? error.message.slice(0, 160) : detail,
      });
      detachStream("transport-disconnected");
    }
    closeProtocolSocket(socket, error);
  });
}

/** A fenced frame from a Runner module, before the module's own union narrows it. */
interface RunnerAuxiliaryModuleFrame extends RunnerAuxiliaryFrameFence {
  readonly type: string;
}

/** The handshake frames every module stream exchanges, whatever it carries after. */
type RunnerAuxiliaryHandshakeMessage = Extract<
  HostToBrowserRelayMessage,
  { readonly type: `host.auxiliary.${string}` }
>;

/**
 * One module's half of an auxiliary stream.
 *
 * Authentication, fencing, heartbeats and lease renewal are identical for every
 * module and stay in the handler above; this says only what differs — how much
 * may wait in its queue, and who owns the stream once it is admitted.
 */
interface RunnerAuxiliaryModuleDispatch<Message extends RunnerAuxiliaryModuleFrame> {
  readonly maxQueuedBytes: number;
  readonly peer: RunnerAuxiliaryPeer;
  /** What this module adds to its welcome and to every lease renewal. */
  leaseFields?(): Readonly<Record<string, unknown>>;
  onAttach(stream: RunnerAuxiliaryStream): void;
  onDetach(reason: RunnerStreamLossReason): void;
  onMessage(stream: RunnerAuxiliaryStream, message: Message): Promise<void>;
  onRenew(lease: RunnerAuxiliaryStream): void;
  /** Runs after the welcome, for work the Runner must not see before it. */
  onWelcomed?(stream: RunnerAuxiliaryStream): void;
  parseMessage(frame: unknown): Message;
  send(message: RunnerAuxiliaryHandshakeMessage): Promise<void>;
}

function runnerAuxiliaryModuleDispatch(options: {
  readonly authenticator: RunnerAuthenticator;
  readonly browserAttachPublicKeys: readonly {
    readonly keyId: string;
    readonly publicKeyPem: string;
  }[];
  readonly browserRelay: RunnerBrowserHub;
  readonly mediaHub: MediaHub;
  readonly refuseLocalMainBrowserRelay?: boolean;
  readonly channels: ChannelService;
  readonly computerApps: ComputerAppHub;
  readonly messagingRelay: MessagingRelayHub;
  readonly shellControl: ShellControlStreamHandler;
  readonly socket: WebSocket;
}): {
  readonly [
    Module in RunnerAuxiliaryModule
  ]: RunnerAuxiliaryModuleDispatch<RunnerAuxiliaryModuleFrame>;
} {
  const { socket } = options;
  const browserPeer = browserRelayPeer(socket, `runner-browser-peer:${randomUUID()}`);
  const integrationsPeer = computerAppControlPeer(
    socket,
    `runner-integrations-peer:${randomUUID()}`,
  );
  const messagingPeer = messagingRelayPeer(socket, `runner-messaging-peer:${randomUUID()}`);
  const shellPeer = shellControlPeer(socket, `runner-shell-peer:${randomUUID()}`);
  let browserRunnerId: RunnerId | undefined;
  const issueBrowserMediaTicket = (stream: RunnerAuxiliaryStream) => {
    const { ticket } = options.authenticator.issueMediaUplinkTicket(stream.fence);
    void browserPeer
      .send({
        ...stream.fence,
        type: "browser.media.uplink",
        ticket,
      })
      .catch(() => undefined);
  };
  let browserAuxStreamId: string | undefined;
  return {
    browser: {
      leaseFields: () => ({ browserAttachPublicKeys: [...options.browserAttachPublicKeys] }),
      maxQueuedBytes: 4 * maxWebSocketFrameBytes,
      onAttach: (stream) => {
        browserRunnerId = stream.identity.runnerId;
        browserAuxStreamId = stream.fence.auxiliaryStreamId;
        options.mediaHub.notifyProducerAttached(`${browserRunnerId}:browser`, browserAuxStreamId);
        options.browserRelay.attach(browserPeer, stream);
      },
      onDetach: (reason) => {
        options.browserRelay.detach(browserPeer, reason);
        if (browserRunnerId) {
          options.mediaHub.notifyProducerLost(
            `${browserRunnerId}:browser`,
            reason,
            browserAuxStreamId,
          );
        }
      },
      onMessage: (stream, message: BrowserRelayEvent) => {
        if (message.type === "browser.media.uplink.request") {
          issueBrowserMediaTicket(stream);
          return Promise.resolve();
        }
        return options.browserRelay.handleMessage(browserPeer, message);
      },
      onRenew: (lease) => options.browserRelay.renew(browserPeer, lease),
      onWelcomed: (stream) => {
        issueBrowserMediaTicket(stream);
      },
      parseMessage: (frame) => BrowserRuntimeRelayToHostMessageSchema.parse(frame),
      peer: browserPeer,
      send: (message) => browserPeer.send(message),
    },
    integrations: {
      maxQueuedBytes: 4 * computerAppMaxFrameBytes,
      onAttach: (stream) => options.computerApps.attach(integrationsPeer, stream),
      onDetach: (reason) => options.computerApps.detach(integrationsPeer, reason),
      onMessage: (stream, message: IntegrationsModuleEvent) =>
        options.computerApps.handleMessage(integrationsPeer, stream, message),
      onRenew: (lease) => options.computerApps.renew(integrationsPeer, lease),
      parseMessage: (frame) => IntegrationsModuleEventSchema.parse(frame),
      peer: integrationsPeer,
      send: (message) => integrationsPeer.send(message),
    },
    messaging: {
      maxQueuedBytes: 4 * maxWebSocketFrameBytes,
      onAttach: (stream) => options.messagingRelay.attach(messagingPeer, stream),
      onDetach: (reason) => options.messagingRelay.detach(messagingPeer, reason),
      onMessage: async (
        stream,
        message: MessagingRelayToHostMessage | ReturnType<typeof refusedRuntimeRequest>,
      ) => {
        if (message.type === "runtime.response") {
          options.messagingRelay.handleResponse(stream.identity.runnerId, message);
          return;
        }
        await respondToRuntimeRequest(
          messagingPeer,
          stream,
          options.channels,
          message as RuntimeChannelRequest | ReturnType<typeof refusedRuntimeRequest>,
        );
      },
      onRenew: (lease) => options.messagingRelay.renew(messagingPeer, lease),
      onWelcomed: () => options.channels.syncRuntimes(),
      parseMessage: (frame) => {
        const message = MessagingRelayToHostMessageSchema.safeParse(frame);
        return message.success ? message.data : refusedRuntimeRequest(frame, message.error);
      },
      peer: messagingPeer,
      send: (message) => messagingPeer.send(message),
    },
    shell: {
      maxQueuedBytes: 4 * maxWebSocketFrameBytes,
      onAttach: (stream) => options.shellControl.attach(shellPeer, stream),
      onDetach: (reason) => options.shellControl.detach(shellPeer, reason),
      onMessage: (stream, message: ShellModuleEvent) =>
        options.shellControl.handleMessage(shellPeer, stream, message),
      onRenew: (lease) => options.shellControl.renew(shellPeer, lease),
      parseMessage: (frame) => ShellModuleToHostMessageSchema.parse(frame),
      peer: shellPeer,
      send: (message) => shellPeer.send(message),
    },
  };
}

/** One request this Home does not accept is refused alone; the stream and its channels go on. */
function refusedRuntimeRequest(frame: unknown, refusal: z.ZodError) {
  const request = RuntimeRequestBaseSchema.safeParse(frame);
  if (!request.success) throw refusal;
  return { ...request.data, refusal };
}

async function respondToRuntimeRequest(
  peer: MessagingRelayPeer,
  stream: RunnerAuxiliaryStream,
  channels: ChannelService,
  request: RuntimeChannelRequest | ReturnType<typeof refusedRuntimeRequest>,
): Promise<void> {
  try {
    if ("refusal" in request) throw request.refusal;
    const result = await channels.handleRuntimeRequest(stream.identity.runnerId, request);
    await peer.send({
      ...stream.fence,
      ok: true,
      requestId: request.requestId,
      result,
      type: "host.response",
    });
  } catch (error) {
    const normalized = normalizeHostError(error).error;
    await peer.send({
      ...stream.fence,
      error: {
        code: normalized.code,
        message: normalized.message.slice(0, 500),
        retryable: normalized.retryable,
      },
      ok: false,
      requestId: request.requestId,
      type: "host.response",
    });
  }
}

/** The personal version gate has already admitted every `/v1/` caller this serves. */
function jsonPeer(socket: WebSocket, id: string): RunnerPeer {
  const prepareSend = (message: HostToRunnerMessage) => {
    const frame = JSON.stringify(message);
    const bytes = Buffer.byteLength(frame, "utf8");
    return () =>
      new Promise<void>((resolve, reject) => {
        if (socket.readyState !== socket.OPEN) return reject(new Error("WebSocket is closed"));
        if (socket.bufferedAmount + bytes > maxWebSocketBufferedBytes) {
          socket.close(4009, "slow consumer");
          return reject(new Error("WebSocket slow consumer"));
        }
        socket.send(frame, (error) => (error ? reject(error) : resolve()));
      });
  };
  return {
    close: (code, reason) => socket.close(code, reason.slice(0, 123)),
    id,
    prepareSend,
    send: (message) => prepareSend(message)(),
  };
}

function browserRelayPeer(
  socket: WebSocket,
  id: string,
): RunnerBrowserPeer & {
  send(message: z.infer<typeof HostToBrowserRuntimeRelayMessageSchema>): Promise<void>;
} {
  return {
    close: (code, reason) => socket.close(code, reason.slice(0, 123)),
    id,
    send: (message: z.infer<typeof HostToBrowserRuntimeRelayMessageSchema>) =>
      sendJsonFrame(socket, HostToBrowserRuntimeRelayMessageSchema.parse(message)),
  };
}

function computerAppControlPeer(
  socket: WebSocket,
  id: string,
): ComputerAppControlPeer & {
  send(message: HostToIntegrationsModuleMessage): Promise<void>;
} {
  return {
    close: (code, reason) => socket.close(code, reason.slice(0, 123)),
    id,
    send: (message: HostToIntegrationsModuleMessage) =>
      sendComputerAppFrame(
        socket,
        HostToIntegrationsModuleMessageSchema.parse(message),
        maxWebSocketBufferedBytes,
      ),
  };
}

function messagingRelayPeer(
  socket: WebSocket,
  id: string,
): MessagingRelayPeer & {
  send(message: HostToMessagingRelayMessage): Promise<void>;
} {
  return {
    close: (code, reason) => socket.close(code, reason.slice(0, 123)),
    id,
    send: (message: HostToMessagingRelayMessage) =>
      sendJsonFrame(socket, HostToMessagingRelayMessageSchema.parse(message)),
  };
}

function shellControlPeer(
  socket: WebSocket,
  id: string,
): ShellControlPeer & {
  send(message: HostToShellModuleMessage): Promise<void>;
} {
  return {
    close: (code, reason) => socket.close(code, reason.slice(0, 123)),
    id,
    send: (message: HostToShellModuleMessage) =>
      sendJsonFrame(socket, HostToShellModuleMessageSchema.parse(message)),
  };
}

function sendJsonFrame(socket: WebSocket, message: unknown): Promise<void> {
  const frame = JSON.stringify(message);
  const bytes = Buffer.byteLength(frame, "utf8");
  return new Promise<void>((resolve, reject) => {
    if (socket.readyState !== socket.OPEN) return reject(new Error("WebSocket is closed"));
    if (socket.bufferedAmount + bytes > maxWebSocketBufferedBytes) {
      socket.close(4009, "slow module consumer");
      return reject(new Error("WebSocket slow consumer"));
    }
    socket.send(frame, (error) => (error ? reject(error) : resolve()));
  });
}

function browserConsumerPeer(
  socket: WebSocket,
  id: string,
  ended: () => void,
): BrowserConsumerPeer {
  return {
    close: (code, reason) => {
      socket.close(code, reason.slice(0, 123));
      ended();
    },
    id,
    isOpen: () => socket.readyState === socket.OPEN,
    send: (data, binary) =>
      new Promise<void>((resolve, reject) => {
        if (socket.readyState !== socket.OPEN) return reject(new Error("WebSocket is closed"));
        const bytes = typeof data === "string" ? Buffer.byteLength(data, "utf8") : data.byteLength;
        if (socket.bufferedAmount + bytes > maxWebSocketBufferedBytes) {
          socket.close(1013, "slow browser consumer");
          return reject(new Error("WebSocket slow consumer"));
        }
        socket.send(data, { binary }, (error) => (error ? reject(error) : resolve()));
      }),
  };
}

function parseFrame(frame: RawData): unknown {
  const buffer = rawDataBuffer(frame);
  if (buffer.byteLength > maxWebSocketFrameBytes) throw badMessage("WebSocket frame is too large");
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw badMessage("WebSocket frame is not valid JSON");
  }
}

function closeBrowserViewerSocket(socket: WebSocket, error: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  // Only what the viewer itself did ends its watch for good. A Host that could not serve it for
  // now (a browser computer restarting, a database that did not answer, a fault of its own) asks
  // it to try again.
  if (
    error instanceof OpensteerError &&
    !error.retryable &&
    !["internal", "runner_offline", "timeout"].includes(error.code)
  )
    socket.close(browserViewerCloseCodes.protocolViolation, error.message.slice(0, 123));
  else socket.close(browserViewerCloseCodes.tryAgain, "Browser could not be reached for now");
}

function closeProtocolSocket(socket: WebSocket, error: unknown): void {
  if (socket.readyState !== socket.OPEN) return;
  const message = error instanceof Error ? error.message : "Protocol error";
  // A computer refused because its Deployment's remote access went away did
  // nothing wrong and should come back, so it is sent away with the same
  // "going away" code the disconnect sweep uses rather than told its messages
  // were malformed.
  const code =
    error instanceof OpensteerError && error.reason === personalRemoteAccessRefusedReason
      ? 1001
      : 4002;
  socket.close(code, message.slice(0, 123));
}

/**
 * The source field values a person filled in, checked against what the engine
 * declared and nothing else. The Host does not know what a `baseUrl` means — it
 * only proves the record is exactly the declared set of fields, that each one
 * carries something, and that a url field is an address a driver could reach.
 * What survives is the row's driver config, because these values are the
 * driver's own settings for this source.
 */
function validatedHarnessSourceConfig(
  source: HarnessSourceDescriptor,
  config: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
  const declared = new Set(source.fields.map(({ id }) => id));
  for (const key of Object.keys(config ?? {})) {
    if (!declared.has(key)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `${source.label} has no ${key} setting`,
      });
    }
  }
  const validated: Record<string, string> = {};
  for (const field of source.fields) {
    const value = (config?.[field.id] ?? field.defaultValue)?.trim();
    if (!value) {
      if (field.required === false) continue;
      throw new OpensteerError({ code: "bad_request", message: `${field.label} is required` });
    }
    if (field.kind === "select" && !field.options?.some((option) => option.value === value)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `${field.label} is not one of the offered choices`,
      });
    }
    if (field.kind === "url") {
      const address = httpAddress(value);
      if (!address) {
        throw new OpensteerError({
          code: "bad_request",
          message: `${field.label} must be an http:// or https:// address`,
        });
      }
      if (!parseHttpEndpointBaseUrl(value)) {
        throw new OpensteerError({
          code: "bad_request",
          message: `${field.label} must not carry credentials, a query, or a fragment`,
        });
      }
    }
    validated[field.id] = value;
  }
  return validated;
}

function httpAddress(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
}

/**
 * Resolves one profile inside a work location the caller has already been
 * admitted to. Admission is what proves the environment is visible and
 * manageable, so this only has to find the profile on it.
 */
async function managedHarnessAuthenticationTarget(
  store: OpensteerStore,
  input: { readonly environmentId: string; readonly harnessInstanceId: string },
  environment: NonNullable<Awaited<ReturnType<OpensteerStore["getEnvironment"]>>>,
  use: "sign-in" | "refresh" = "sign-in",
) {
  const parsed = HarnessAuthenticationParamsSchema.parse(input);
  const harness = await store.getHarnessInstance(parsed.harnessInstanceId);
  if (!harness?.enabled || harness.environmentId !== environment.id) {
    throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
  }
  // Its company signs it in and out; nobody else reads or changes that.
  if (use === "sign-in") assertPersonsOwnAccount(store.database, harness);
  return {
    environment,
    harness: {
      config: harness.config,
      driverKind: harness.driverKind,
      id: harness.id,
      name: harness.name,
      runtimeRevision: harness.runtimeRevision,
      sourceId: harness.sourceId,
      stateKind: harness.stateKind,
    },
  };
}

/**
 * Whether this profile really offers the sign-in the caller is about to
 * perform. The catalog is the Runner's own last answer, so a method absent from
 * it is one the Runner would refuse — a conflict here beats a provider flow
 * that opens and then dies.
 *
 * `methodId` names one advertised method when the caller chose one. A
 * submission carries a code rather than a choice, and still has to land on a
 * profile that advertises setup at all. Answers the method that was named.
 */
async function assertSetupMethodAvailable(
  store: OpensteerStore,
  target: Awaited<ReturnType<typeof managedHarnessAuthenticationTarget>>,
  selection: { readonly connectionSlot?: string; readonly methodId?: string } = {},
) {
  const catalog = await store.getHarnessCatalog(target.environment.id, target.harness.id, {
    // A plan's sign-in that is off is still found here, for its refusal to say so.
    recorded: true,
  });
  const slotMethods =
    catalog?.setupMethods.filter(
      (method) =>
        selection.connectionSlot === undefined ||
        method.connectionSlot === selection.connectionSlot,
    ) ?? [];
  const available =
    (catalog?.status === "authentication-required" || catalog?.status === "ready") &&
    catalog.driverKind === target.harness.driverKind &&
    (selection.methodId === undefined
      ? slotMethods.length > 0
      : slotMethods.some((method) => method.methodId === selection.methodId));
  if (!available) {
    throw new OpensteerError({
      code: "conflict",
      message: "This AI engine did not report an available remote authentication action",
    });
  }
  return slotMethods.find((method) => method.methodId === selection.methodId);
}

/**
 * Whether this profile has a connection the driver is willing to sign out. Only
 * a ready catalog can: an engine that is not signed in has nothing to sign out
 * of, and a driver that reports no `logoutSupported` connection would refuse.
 */
async function assertLogoutAvailable(
  store: OpensteerStore,
  target: Awaited<ReturnType<typeof managedHarnessAuthenticationTarget>>,
  connectionSlot?: string,
): Promise<void> {
  const catalog = await store.getHarnessCatalog(target.environment.id, target.harness.id);
  const available =
    catalog?.status === "ready" &&
    catalog.driverKind === target.harness.driverKind &&
    catalog.connections.some(
      (connection) =>
        connection.status === "connected" &&
        connection.logoutSupported &&
        (connectionSlot === undefined || connection.connectionSlot === connectionSlot),
    );
  if (!available) {
    throw new OpensteerError({
      code: "conflict",
      message: "This AI engine did not report an available remote authentication action",
    });
  }
}

function requireBearerToken(request: FastifyRequest, maximumTokenLength = 4_096): string {
  const value = request.headers.authorization;
  if (!value?.startsWith("Bearer ") || value.length > maximumTokenLength + 7) {
    throw new OpensteerError({ code: "unauthorized", message: "Bearer token is required" });
  }
  const token = value.slice("Bearer ".length);
  if (!token || /\s/u.test(token)) {
    throw new OpensteerError({ code: "unauthorized", message: "Bearer token is invalid" });
  }
  return token;
}

function badMessage(message: string): OpensteerError {
  return new OpensteerError({ code: "bad_request", message });
}
