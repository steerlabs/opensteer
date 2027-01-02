import { existsSync } from "node:fs";
import { writeFile, rm } from "node:fs/promises";
import { idleCycle, idleStatus, recoverHome } from "./home-idle.js";
import { homeDeadline, homeRecovery } from "./home-demand.js";
import { visualTools } from "../visuals/tools.js";
import { classifyHomeAuthFailure, ToolBlockedError } from "@opensteer/core";
import { AccessAsk } from "../access/access-ask.js";
import {
  furtherBrowserMark,
  mainBrowserName,
} from "@opensteer/control-plane-protocol/browser-exit";
import { BrowserExits } from "../browser/browser-exit.js";
import {
  HostedAccount,
  HostedHome,
  PlacementQuestions,
  type HostedPlacement,
  type PlacedBrowser,
} from "../browser/hosted-home.js";
import { HostedCatalog, hostedProfileName } from "../browser/hosted-catalog.js";
import { offersBrowserExits, type OwnerCommandRun } from "../commands/owner-commands.js";
import { hostname, tmpdir } from "node:os";
import type { RunToolCapabilities } from "@opensteer/agent-tools";
import {
  deviceAccess,
  lendsOnlyItsBrowser,
  runnerSupportsComputerUse,
  sameRunnerAuxiliaryFence,
} from "@opensteer/protocol";
import { stopPluginServerAttempt } from "./plugin-server-stopper.js";
import { AgentPersonTools } from "../mcp/handlers/agent-person.js";
import {
  attemptStopStateCapability,
  CorrelationIdSchema,
  pluginSyncCapability,
  runnerUpdateStopCapability,
  triggerStopGenerationCapability,
} from "@opensteer/protocol";
import {
  closeLegacyCdpForConnection,
  drainLegacyRunCdp,
  withLegacyRunCdpDrain,
} from "../browser/trigger-cdp-bridge.js";
import { BrowserProfileSeeder } from "./browser-profile-seeder.js";
import { OwnBrowserDoor } from "./own-browser-door.js";
import { computerName } from "@opensteer/shared/computerName";
import { SystemFolder } from "@opensteer/shared/systemFolder";
import { includedDelivery, loadHomeAiPolicy } from "../agents/included-ai.js";
import { homeAiCatalogView } from "../agents/home-ai-catalogs.js";
import { CompanyAccounts } from "../company/company-accounts.js";
import { runnerRefused } from "../company/company-limits.js";
import { CompanyPlugins } from "../company/company-plugins.js";
import { CompanyService } from "../company/company-service.js";
import { CompanyWire } from "../company/company-wire.js";
import { CompanySkills } from "../company/company-skills.js";
import { ResourceRevisions, runnerResources } from "./personal-resource-revisions.js";
import { PersonalLiveText } from "./personal-live-text.js";
import {
  commitPersonalMutation,
  deliverPersonalCommits,
  installPersonalMutationHooks,
  type PersonalCommitReaction,
} from "@opensteer/database/personal-mutation";
import {
  shareHomeAddresses,
  wakeTaskReminders,
  createRunFinishDrain,
  shownDeviceThings,
  parseAgentWorkBinding,
  recoverCommandAttempts,
  republishThreads,
  withDatabaseOperationSignal,
  endLostBackgroundWork,
  forgetServices,
  keepServices,
  endUnfoundedBackgroundWork,
  followEngineModel,
  mainRunnerEnvironment,
  type PendingCommandRow,
} from "@opensteer/database";
import { shadowRunsTouched } from "../browser/shadow-host.js";
import { createReturnHintRefresh } from "./personal-return-hints.js";
import { withUpgradeHeartbeat } from "./upgrade-heartbeat.js";
import { homeMigrationNames, homeMigrations } from "./home-migrations.js";
import {
  keepBackgroundReport,
  keepBackgroundWork,
  sendBackgroundWorkStops,
} from "../agents/background-work.js";
import { sendServiceStops } from "../agents/kept-services.js";
import { RequestDeadlines, settleEach } from "../agents/request-deadlines.js";
import {
  harnessUsageLimitFailureCode,
  minThreadAccessMode,
  raisedBeforeEffect,
  TabIdSchema,
} from "@opensteer/core";
import { type PersonalResourceKind } from "@opensteer/protocol/resources";
import type { PluginChange } from "@opensteer/protocol";
import { resolvePublicAddress } from "@opensteer/access";
import { PluginPages } from "../plugins/plugin-page-gateway.js";
import { PluginCatalogue } from "../plugins/plugin-catalogue.js";
import { PluginHosting } from "../plugins/plugin-hosting.js";
import { PluginPublisher } from "../plugins/plugin-publisher.js";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import { CatalogFeed, officialCatalogUrl } from "@opensteer/plugin-engine-catalog/feed";
import { PluginCatalog } from "../plugins/plugin-catalog.js";
import { pluginComputers } from "../plugins/plugin-computers.js";
import { PluginListings, wantedListings } from "../plugins/plugin-listings.js";
import { PluginUpdater, type PluginUpdaterOptions } from "../plugins/plugin-updater.js";
import { companyInEngine } from "../plugins/company-release.js";
import { isThisComputer, leadsToThisComputer } from "../plugins/own-address.js";
import { defaultPluginsEpoch } from "@opensteer/plugin-engine-catalog/defaults";
import { PagesPart } from "../plugins/parts/pages-part.js";
import { SandboxPart } from "../plugins/parts/sandbox-part.js";
import { BuiltinMcp } from "../plugins/parts/builtin-mcp.js";
import { ServerPart } from "../plugins/parts/server-part.js";
import { ServerSources, collectAppSources } from "../plugins/parts/server-source.js";
import { PluginTunnel, appCertificateNames } from "../plugins/plugin-tunnel.js";
import { HostedAppsClient } from "../plugins/hosted-apps-client.js";
import { PluginOAuthService } from "../plugins/plugin-oauth-service.js";
import { PluginOAuthStore } from "../plugins/plugin-oauth-store.js";
import { PluginAuthority } from "../plugins/plugin-authority.js";
import { PluginExecutions } from "../plugins/plugin-executions.js";
import {
  PluginAgentStore,
  PluginHostingStore,
  PluginServerStore,
  PluginStore,
  requirePersonalOwner,
} from "@opensteer/database";
import { PluginToolHandlers } from "../mcp/handlers/plugins.js";
import { HostProviders } from "../plugins/host-providers.js";
import { deviceFeatureProviderId } from "../plugins/provider-names.js";
import { pluginAccessView } from "../access/plugin-access-view.js";
import { pluginSourceFiles, exportPluginSource } from "../plugins/plugin-source.js";
import { PluginService, PluginServiceError } from "../plugins/plugin-service.js";
import {
  hasUnfinishedPluginWorkflows,
  pluginAccountRecords,
  pluginRenewalsUnderWay,
  pluginWebhookChangesUnderWay,
  skipRestoredPluginSchedules,
} from "../plugins/engine-storage.js";
import { PluginStopCoordinator } from "../plugins/plugin-stop-coordinator.js";
import { PluginOwnerApi, pluginEngineStateView } from "../plugins/plugin-owner-api.js";
import { changeDeviceDrivers, removeDevice } from "../administration/device-removal.js";
import { TemporaryComputers } from "./temporary-computers.js";
import { DeviceDriverResolver, deviceDriverRouting } from "../computer-use/device-drivers.js";
import {
  AgentConnectionIdSchema,
  AppIdSchema,
  computerUseDefinitionId,
  DeviceIdSchema,
  iphoneScreenDefinitionId,
  notAllowedBy,
  type AppId,
  type DeviceId,
} from "@opensteer/core";
import { TaskPreviews } from "../plugins/task-previews.js";
import {
  agentsHeld,
  refreshAgentQueues,
  TabStore,
  AgentToolActivityStore,
  taskPreviewComputer,
} from "@opensteer/database";
import { TabService } from "../tabs/tab-service.js";
import { TabPreviewService } from "../tabs/tab-preview-service.js";
import { NativeTabTargets } from "../computer-use/native-tab-targets.js";
import {
  tabComputer,
  tabComputers,
  authorizeTabTarget,
  authorizeTabActor,
  deniedTabRows,
  readableTabWork,
  tabReadAuthority,
  tabWriteAuthority,
  canReadTab,
} from "../tabs/tab-authority.js";
import { ScreenTools } from "../mcp/handlers/screens.js";
import { TabToolHandlers } from "../mcp/handlers/tabs.js";
import { BrowserScriptConfinement, BrowserToolHandlers } from "../mcp/handlers/browser.js";
import { BrowserScriptService } from "../browser-use/browser-script-service.js";
import { AgentWorkService, connectionCleanupEnding } from "../agent-work/agent-work-service.js";
import { createTranscriptFileServices } from "../threads/transcript-files.js";
import {
  TranscriptFileAccess,
  taskFolderRoot,
  transcriptTaskRoot,
} from "../threads/transcript-file-access.js";
import {
  admitTranscriptFiles,
  resolveThreadOutputImages,
  readThreadOutputImage,
} from "@opensteer/database";
import { AuthSessionIdSchema } from "@opensteer/core";
import { IdleCompactionService } from "../agents/idle-compaction-service.js";
import { UsageLimitRecoveryService } from "../agents/usage-limit-recovery-service.js";
import { admitIdleCompaction, idleCompactionCandidates } from "@opensteer/database/idle-compaction";
import {
  admitUsageLimitResume,
  autoArmUsageLimitRecovery,
  autoDisarmUsageLimitRecovery,
  backfillUsageLimitResetAt,
  endUsageLimitsAtSignIn,
  listLimitRecoveryCandidates,
  repairUsageLimitReset,
} from "@opensteer/database/usage-limit-recovery";
import { requireDeviceAccess, requireRunnerDeviceAccess } from "../administration/device-access.js";
import { DeviceAskReconciler } from "../devices/device-ask-reconciler.js";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { DeadlineDrain } from "@opensteer/shared/deadlineDrain";
import { fetchUntil } from "./fetch-until.js";
import { assignmentReturnPass } from "./assignment-return-pass.js";
import { executionLeaseDrain } from "./execution-leases.js";
import { initializePersonalState } from "./personal-state.js";
import { OwnerProfileService } from "../administration/owner-profile.js";
import { AgentHomeFiles } from "../threads/agent-home-files.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { HostOutputImageStore } from "../threads/host-output-images.js";
import {
  admitPluginSchedule,
  recordWorkflowStart,
  findPersonalSettings,
  personalAgentHomeRebindPending,
  scheduleRequestsDecided,
  settlePluginSchedule,
  personalDeploymentOwner,
  personalOwnerId,
  personalSettings,
  reportAgentHomeSettings,
  reportAgentHomeInstructions,
  reportAgentHomeSkills,
  ensureDeployment,
  assertNoUnfinishedDeploymentAdoption,
  deploymentPredecessorPublicOrigins,
  deploymentPredecessorVerificationKeys,
  deploymentTokenDerivationSalt,
} from "@opensteer/database";
import { hostExposurePolicy, localMachineOwnerEmail } from "@opensteer/core";
import { RequestHold } from "../mcp/request-hold.js";
import { ThreadNaming } from "../agents/thread-naming.js";
import { QuietTasks } from "../threads/quiet-tasks.js";
import {
  AdministrationService,
  type AdministrationDependencies,
} from "../administration/administration-service.js";
import { AdministrationToolHandlers } from "../mcp/handlers/administration.js";
import { HarnessCatalogReconciliationOwner } from "../agents/harness-catalogs.js";
import { ThreadService, assertAccessModeEnforceable } from "../threads/thread-service.js";
import {
  ConnectionOAuth,
  connectionCommandEffects,
  refreshSuccessorKey,
} from "../mcp/connections/index.js";
import { AgentDirectoryCache } from "../mcp/connections/agent-directory.js";
import { AgentConnectionStore, recoverAssignmentResultWaits } from "@opensteer/database";
import { createHmac, randomUUID } from "node:crypto";
import { homeHealthKind, personalHomeKind, personalHomeKindOption } from "./home-kind.js";
import { HomeProblems, problemReportDestination } from "../problems/home-problems.js";
import { withFolderPluginPackage } from "../plugins/folder-plugin-package.js";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import {
  assertHostConfigInvariants,
  HostConfigurationIssue,
  hostTrustedProxy,
  type HostConfig,
} from "@opensteer/config";
import { createPluginChangeNotices, type PluginChangeNotices } from "./plugin-change-notices.js";
import { PluginHomeCalls } from "../plugins/plugin-home-calls.js";
import { PluginHomeTools } from "../plugins/plugin-home-tools.js";
import { TaskQuestionNotices } from "../threads/task-question-notices.js";

import {
  HarnessInstanceIdSchema,
  OpensteerError,
  sameStringSet,
  type AssignmentId,
  type Deployment,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  acquireDeploymentAuthorityLease,
  buildMessageSearchIndex,
  readHomeDatabaseBytes,
  moveStopKey,
  readHomeWorkInFlight,
  readMainComputer,
  resumeAfterRestore,
  readMainComputerName,
  mainComputerTargetGone,
  resolveMainComputerTarget,
  settleSealedHomeWork,
  AttachmentStore,
  AutomationFailureStore,
  BrowserSourceStore,
  ChannelStore,
  createDatabase,
  databaseShutdownDetails,
  hostedBrowserLogoutChannel,
  IntegrationAuthAttemptStore,
  ComputerOperationStore,
  readDeviceRulebook,
  PluginSettingsStore,
  isTransactionConflict,
  migrateToLatest,
  NotificationPreviewKeyStore,
  NotificationStore,
  OpensteerStore,
  personalRemoteAccessRefusedReason,
  personalRemoteAccessRequiredRefusal,
  runnerAdvertisesItsEnvironmentBinding,
  TriggerStore,
  type DeploymentAuthorityLease,
  type HarnessInstanceRecord,
} from "@opensteer/database";
import { hostKeyFingerprint as fingerprintForSpki } from "@opensteer/deployment-authority";
import { IdentityService } from "@opensteer/identity";
import { hostedOAuthDeploymentAuthorityDigest } from "@opensteer/control-plane-protocol/broker-sealing";
import { officialOpensteerAccountProviderId } from "@opensteer/control-plane-protocol";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import { computerAppIntegrations, deviceDefinitions } from "@opensteer/integration-catalog/devices";
import {
  macAppIdentityOf,
  type ComputerAppPlatform,
} from "@opensteer/integration-core/computer-app";
import {
  CommandService,
  ExecutionCoordinator,
  KeyedAdmissionQueue,
  RealtimeHub,
  runAuthorityScope,
  RunnerRegistry,
  type RunnerIdentity,
  type RunnerStreamLossReason,
} from "@opensteer/orchestration";
import {
  agentHomeCopyCapability,
  agentHomeFilesCapability,
  agentHomeTransferCapability,
  personalWebBuildId,
  reportsWithOthers,
  type HarnessInstanceCatalog,
  type RunnerAuxiliaryModule,
  type ShellSessionId,
} from "@opensteer/protocol";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import type { FastifyInstance } from "fastify";
import { sign, verify } from "node:crypto";
import { join, resolve } from "node:path";

import { HostAuthorityPublisher } from "../access/host-authority-publisher.js";
import { HostedOAuthBrokerClient } from "../access/hosted-oauth-broker-client.js";
import { RemotePersonalAccountGrantVerifier } from "../access/personal-account-grant-verifier.js";
import {
  managedWorkspaceComputer,
  managedWorkspaceEnrollment,
} from "../identity/managed-workspace.js";
import { ComputerWakes } from "../identity/computer-wakes.js";
import { ManagedHomeClaimer, ManagedHomeClaimService } from "../identity/managed-home-claim.js";
import { PersonalRemoteAccessService } from "../access/personal-remote-access-service.js";
import { WebsiteSignIns, databaseWebsiteSignIns } from "../access/website-sign-ins.js";
import { ManagedConnector } from "../access/managed-connector.js";
import type { AgentPhoneUpdateRelease } from "../agent-phone/update-release.js";
import { runToolCapabilitiesFor } from "../agents/browser-capability.js";
import { toolExposureForDriver } from "../mcp/tool-exposure.js";
import { RunToolTokenService } from "../agents/run-tool-tokens.js";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { AgentCallerResolver } from "../mcp/agent-caller.js";
import { PlacePresence } from "./place-presence.js";
import { ProductToolHandlers } from "../mcp/handlers/product.js";
import { TriggerToolHandlers } from "../mcp/handlers/triggers.js";
import { agentToolHandlers } from "../mcp/handlers/index.js";
import { ContinuationService } from "../agents/continuation-service.js";
import { HostCommandDispatcher } from "../agents/dispatcher.js";
import {
  RunnerStartupCatalogRetryScheduler,
  createStartupReadyCatalogStore,
  ensureDefaultHarnesses,
  harnessInspectionDefinition,
  recaptureInvalidatedHarnessCatalog,
  createHarnessCatalogConvergence,
  inspectHarnessCatalogsAfterUsageLimit,
} from "../agents/harness-catalogs.js";
import { runCapabilityLifetimeSeconds } from "../agents/run-capability.js";
import { RunnerAuthenticator } from "../agents/runner-authenticator.js";
import { AttachmentService } from "../attachments/attachment-service.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { BrowserLocalProfiles } from "../browser/browser-local-profiles.js";
import { announceBrowserUsage } from "../browser/browser-presence.js";
import { BrowserService } from "../browser/browser-service.js";
import { BrowserSourceService } from "../browser/browser-source-service.js";
import { BrowserAttachTicketSigner } from "../browser/browser-ticket.js";
import { HomeAddressBook } from "../browser/home-addresses.js";
import { PasswordSignInService } from "../browser/password-sign-in-service.js";
import { passwordsLoginSavedMessage } from "../browser/passwords-offers.js";
import { SavedLoginService } from "../browser/saved-logins.js";
import { RunnerBrowserHub } from "../browser/runner-browser-hub.js";
import { RunnerBrowserRuntimeRouter } from "../browser/runner-browser-runtime.js";
import { ChannelService } from "../channels/channel-service.js";
import { MessagingRelayHub } from "../channels/messaging-relay-hub.js";
import { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import { ComputerUseService } from "../computer-use/computer-use-service.js";
import { ComputerViewService } from "../computer-use/computer-view-service.js";
import { DisplayStreamHub } from "../computer-use/display-stream-hub.js";
import { MediaHub } from "../media/media-hub.js";
import { mediaRouter } from "../media/media-service.js";
import { NativeMediaProvider } from "../media/native-media-provider.js";
import { TabStills } from "../browser/tab-stills.js";
import { PlaceContextService } from "../computer-use/place-context-service.js";
import { HostAuthenticator } from "../identity/auth.js";
import { CredentialService, loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { HarnessAuthenticationCoordinator } from "../identity/harness-authentication-coordinator.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { copiedTrees, ensureArchivedHostTrees } from "../transfer/archived-trees.js";
import { verificationKeySet, verificationPublicKey } from "@opensteer/deployment-archive";
import {
  loadOrCreateHostKeys,
  SignedTokenService,
  signHostDiscovery,
  signMainComputerTransferProof,
} from "../identity/host-keys.js";
import { DefaultIntegrationAuthAttemptLifecycle } from "../access/integration-auth-attempt-service.js";
import { PersonalTelemetryRelay, emitRunFinishedTelemetry } from "../access/personal-telemetry.js";
import { DeviceService, endAgentWorkComputers } from "../devices/device-service.js";
import { DeviceToolHandlers } from "../mcp/handlers/devices.js";
import { NotificationDispatcher } from "../notifications/notification-dispatcher.js";
import { NotificationPreviewService } from "../notifications/notification-preview-service.js";
import {
  NotificationPublicationClient,
  type NotificationPublicationTarget,
} from "../notifications/notification-publication-client.js";
import { createHostServer, type HomeReads } from "../server.js";
import { FollowingWork } from "../main-computer/following-work.js";
import { MainComputerLeaseKeeper, type LeaseKeeperClock } from "../main-computer/lease-keeper.js";
import { MainComputerAccountClient } from "../main-computer/main-computer-account-client.js";
import { databaseMainComputerState } from "../main-computer/main-computer-state.js";
import { MainComputerSeal } from "../main-computer/seal.js";
import { SealedHome } from "../main-computer/sealed-home.js";
import {
  MainComputerChange,
  offeredMoveCopies,
  requireReadyMoveDevice,
} from "../main-computer/main-computer-change.js";
import { MoveCopies, localCopy } from "../main-computer/move-copies.js";
import { copyPauseMonitor } from "../main-computer/spare-network.js";
import { agentHomeCopy } from "../transfer/agent-home-copy.js";
import {
  removeTransferArchive,
  removeTransferArchivesExcept,
  servedTransferArchive,
  writeTransferArchive,
} from "../main-computer/transfer-archive.js";
import { exportDeployment } from "../transfer/deployment-transfer.js";
import { NotOnlyOursError } from "../transfer/archived-rows.js";
import { assertOnlyOwnTables } from "../transfer/own-tables.js";
import {
  AgentHomeHandover,
  arrivedAgentHome,
  prepareAgentHomeCopy,
  pullAgentHomeTree,
} from "../transfer/agent-home-handover.js";
import { CommandRequestService } from "../commands/requests.js";
import { agentCommandRegistry } from "../commands/agent-door.js";
import { deriveCommandSecretDigestKey } from "../commands/secret-digest.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import {
  assertPluginAllowed,
  refusedPlugins,
  CommandRequestStore,
  homeWorkWaiting,
  mainComputerStanding,
  refuseProvidedAccount,
} from "@opensteer/database";
import { UiBuildService } from "../ui/ui-build-service.js";
import { HostStaticDistribution } from "../server/static-distribution.js";
import { machineAccessNotifier, notifyComputerPresence } from "../shell/machine-access-events.js";
import { DeviceNeedAsk } from "../devices/device-need-ask.js";
import { ShellHub } from "../shell/shell-hub.js";
import { AutomationFailureService } from "../triggers/automation-failure-service.js";
import { FiringInterruptLoop } from "../triggers/firing-interrupt-loop.js";
import { TriggerControlTokenService } from "../triggers/trigger-control-service.js";
import { TriggerScheduleLoop, TriggerService } from "../triggers/trigger-service.js";
import {
  WatchCapabilityTokenService,
  WatchControlTokenService,
} from "../triggers/watch-capability.js";
import { AutomationSecrets } from "../triggers/automation-secrets.js";
import { WatchScriptService } from "../triggers/watch-script-service.js";
import { WatchService } from "../triggers/watch-service.js";
import { withDevelopmentDatabaseReset } from "./development-database.js";
import { LocalBootstrapService } from "./local-bootstrap.js";

/** How long a Runner's sleep or planned-stop record may hold its message lane. */
const sleepRecordBudgetMs = 5_000;
// Refreshed on every start while the Host is unclaimed, so the window only ever
// matters to a Host that has been left running and untouched for a year.
const localSetupEnrollmentLifetimeMilliseconds = 365 * 24 * 60 * 60 * 1_000;

// A steering answer that arrives late is worthless: the message simply becomes
// the next ordered turn instead.

// A Runner that just connected is the one moment this Host knows it can ask
// what its AI engines offer. Nothing waits on the answer, so the deadline only
// has to outlast a Runner that is still warming up.
const harnessCatalogCaptureTimeoutMs = 30_000;
/** A stop this long after the word of an update belongs to something else. */
const updateStopMs = 5 * 60_000;

/**
 * Registration work first, scheduling second.
 *
 * Reconciliation is what makes a Runner's profile set true, and dispatch
 * inspects profiles live before it starts a run. Waking the coordinator first
 * let those two race: a run could be admitted against a profile set the Runner
 * had not been given yet, and the reconciliation that followed could close the
 * adapter underneath it. Waking after costs a moment of scheduling latency on
 * connect and buys a defined order.
 */
/**
 * Whether this connection may become a registered computer.
 *
 * Two things can have moved since the admission transaction committed, because
 * registration is a separate step and both are written by somebody else:
 *
 * The durable identity — revoked, regenerated, regranted — which is why the row
 * is read again rather than trusted from the proof.
 *
 * And, on a Personal Deployment, the route the computer arrived over. Turning
 * remote access off bumps the generation and then drops every connected
 * computer; a connection admitted just before that bump is not yet in the
 * registry, so the sweep cannot see it. Comparing the generation it was
 * admitted under against the generation now closes exactly that window: the
 * same number means the sweep has not happened, a different one means this
 * connection missed it and must not survive it. The hosting Runner carries null
 * and is not fenced, matching the admission rule.
 */
export async function authorizeRunnerRegistration(
  store: Pick<OpensteerStore, "personalRemoteAccessGeneration" | "runnerForAuthentication">,
  identity: Pick<
    RunnerIdentity,
    | "allowedModules"
    | "connectionGeneration"
    | "environmentIds"
    | "personalRemoteAccessGeneration"
    | "runnerId"
    | "runnerKind"
  >,
): Promise<void> {
  const durable = await store.runnerForAuthentication(identity.runnerId);
  if (
    !durable ||
    durable.revokedAt ||
    durable.connectionGeneration !== identity.connectionGeneration ||
    durable.runnerKind !== identity.runnerKind ||
    // The binding is immutable, the advertisement is not: a computer running
    // reach-only names no environment and is still bound to the one it has.
    !runnerAdvertisesItsEnvironmentBinding(durable.environmentIds, identity.environmentIds) ||
    !sameStringSet(durable.allowedModules, identity.allowedModules)
  ) {
    throw new Error("Runner connection is no longer authorized");
  }
  if (identity.personalRemoteAccessGeneration === null) return;
  if ((await store.personalRemoteAccessGeneration()) !== identity.personalRemoteAccessGeneration) {
    throw new OpensteerError({
      code: "forbidden",
      message: personalRemoteAccessRequiredRefusal,
      reason: personalRemoteAccessRefusedReason,
    });
  }
}

/**
 * The second half of the remote-access fence, asked once the connection is in
 * the registry.
 *
 * `authorizeRunnerRegistration` reads the route generation before the registry
 * has inserted anything, which leaves its own window: remote access can change
 * between that read and the insertion, and the sweep that follows the change
 * finds nothing to sweep because this connection is not there yet. Reading the
 * generation a second time from the far side of the insertion closes it, and
 * the two reads together leave no interval at all — a change that commits
 * before this read is seen by this read, and one that commits after it finds
 * this connection already in the registry the sweep walks.
 *
 * Returns whether the connection survived, so a caller can stop rather than go
 * on reconciling a machine it has just sent away.
 */
export async function confirmRunnerRegistration(
  store: Pick<OpensteerStore, "personalRemoteAccessGeneration">,
  runners: Pick<RunnerRegistry, "disconnectConnection">,
  identity: Pick<RunnerIdentity, "connectionId" | "personalRemoteAccessGeneration" | "runnerId">,
): Promise<boolean> {
  if (identity.personalRemoteAccessGeneration === null) return true;
  const current = await store.personalRemoteAccessGeneration();
  if (current === identity.personalRemoteAccessGeneration) return true;
  // The same "going away" code the sweep uses: this computer is not in trouble,
  // its Deployment simply has no route for it right now.
  await runners.disconnectConnection(identity, {
    code: 1001,
    reason: personalRemoteAccessRequiredRefusal,
  });
  return false;
}

export function agentHomeReady(
  resourceRevisions: Pick<ResourceRevisions, "bump">,
  ui: Pick<UiBuildService, "wake">,
  followingWork: Pick<FollowingWork, "wake"> | undefined,
): void {
  // Registration may have reported the accounts before Agent home arrived.
  followingWork?.wake();
  resourceRevisions.bump("environment");
  void ui.wake();
}

export function runnerAttachedReaction<T = void>(
  wake: (identity: T) => void,
  reconcile: (identity: T) => Promise<void>,
): (identity: T) => Promise<void> {
  return async (identity) => {
    wake(identity);
    await reconcile(identity);
  };
}

export function runnerRegistrationHook<T>(
  wake: (identity: T) => void,
  afterRegistration: (identity: T) => Promise<void>,
): (identity: T) => Promise<void> {
  return async (identity) => {
    try {
      await afterRegistration(identity);
    } finally {
      // A Runner that failed its catalog capture is still reachable, so
      // scheduling must resume either way; the capture itself stays best
      // effort and the convergence pass retries it.
      wake(identity);
    }
  };
}

export interface PersonalHostRuntime {
  readonly kind: "personal";
  /** Device data apps on computers, with their approvals. */
  readonly devices: DeviceService;
  readonly plugins: PluginService;
  /** Agent home's files, read and written through the hosting computer. */
  readonly files: AgentHomeFiles;
  readonly pluginOAuth: PluginOAuthService;
  readonly pluginAgentSettings: PluginAgentStore;
  readonly pluginRequests: PluginExecutions;
  readonly pluginTools: PluginToolHandlers;
  readonly app: FastifyInstance;
  /** The one rule for changes while this Home is sealed for a move. */
  readonly sealedHome: SealedHome;
  readonly browser: BrowserService;
  readonly computerApps: ComputerAppHub;
  readonly computerUse: ComputerUseService;
  readonly computerViews: ComputerViewService;
  readonly displayStreams: DisplayStreamHub;
  readonly mediaHub: MediaHub;
  readonly tabs: TabService;
  readonly notifications: Pick<NotificationDispatcher, "drain">;
  readonly deployment: Deployment;
  readonly store: OpensteerStore;
  /** Settles if this Host loses its Deployment database lock; it must then stop. */
  readonly authorityLost: Promise<Error>;
  /** Observes the current execution lease pass without starting or draining work. */
  settleExecutionLeases(): Promise<number>;
  close(): Promise<void>;
  /** The machine is about to stop this Host for an update: `close()` then tells every app so. */
  leaveToUpdate(): void;
  /** The shutdown step `close()` is waiting on, until it finishes. */
  closingStep(): string | undefined;
  listen(): Promise<string>;
}

export type HostRuntime = PersonalHostRuntime;
export interface HostRuntimeOptions {
  readonly onPersonalUpgradeHeartbeat?: () => void;
  /** The Account told this Home that Opensteer runs on another computer now. */
  readonly onPersonalMovedAway?: () => void;
  /** As each pending database migration starts: the `step`th of `of`. */
  readonly onDatabaseMigration?: (step: number, of: number) => void;
  readonly onPersonalUpgradeBatch?: NonNullable<
    Parameters<typeof migrateToLatest>[2]
  >["afterBatch"];
  /** Where the plugin engine fetches packages; tests point it at a fixture. */
  readonly pluginEngine?: Pick<
    import("../plugins/plugin-service.js").PluginServiceOptions,
    | "npmRegistry"
    | "selfOrigin"
    | "limits"
    | "processEntry"
    | "processSupervisorPath"
    | "bridge"
    | "idleMs"
  >;
  readonly defaultBrowserProfileName?: string;
  /**
   * The plugins this Host installs in every Home, and the catalog to read instead of the official
   * one. Without `defaults`, as in most tests, the Home updates and installs nothing by itself.
   */
  readonly pluginCatalog?: {
    readonly url?: string;
    readonly defaults?: readonly DefaultPlugin[];
  };
  /** Override the REPL worker entry; test Hosts run the built JS worker instead of source under tsx. */
  readonly replWorkerEntry?: URL;
  readonly onPersonalScopeCut?: (
    scope: import("@opensteer/protocol/personal-sync").PersonalScope,
  ) => Promise<void>;
  readonly onPersonalReaction?: (reaction: PersonalCommitReaction) => void;
  readonly onPersonalCommit?: () => void;
  readonly executionClock?: import("@opensteer/shared/clock").Clock;
  /** The release interface builds are judged by; tests change it to start an update. */
  readonly uiRelease?: import("../ui/ui-updates.js").UiRelease;
  /** Controls notification grace/backoff independently of Account transport. */
  readonly notificationTiming?: Pick<
    import("../notifications/notification-dispatcher.js").NotificationDispatcherOptions,
    "now" | "wait"
  >;
  /** Domain activity expiry and native coalescing; transport and browser deadlines stay on real time. */
  readonly browserActivityClock?: import("@opensteer/shared/clock").Clock;
  /** When periodic Personal reconciliation passes run; each pass's own work stays real. */
  /** Observes a committed catalog capture; observer failures never affect Host work. */
  readonly onRunnerCatalogsCommitted?: (
    identity: RunnerIdentity,
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
    registrationMayResetCatalogs: boolean,
  ) => void;
  readonly phoneUpdateRelease?: () => AgentPhoneUpdateRelease | null;
  readonly accountControlFetch?: typeof globalThis.fetch;
  /** Tests: another place for the System folder, the company's server, and the clocks. */
  readonly company?: {
    readonly folder?: Pick<SystemFolder, "read">;
    readonly fetch?: typeof globalThis.fetch;
    readonly clock?: LeaseKeeperClock;
  };
  readonly accountDirectoryFetch?: typeof globalThis.fetch;
  /** The first wait before a Cloud Computer's Home asks for its claim again; tests shorten it. */
  readonly managedClaimRetryMs?: number;
  /** Where a Cloud Computer's Host finds `cloudflared`; tests point it at a stand-in. */
  readonly managedConnectorBinary?: string;
  /**
   * Where integrations reach providers and proposal sources; public HTTPS
   * only by default. A journey points it at an upstream of its own.
   */
  readonly integrationFetch?: typeof globalThis.fetch;
  readonly homeFilesTransport?: HomeFilesTransport;
  readonly logger?: boolean | Record<string, unknown>;
  readonly personalAccountGrantFetch?: typeof globalThis.fetch;
  /** Explicit mount-facing endpoint, primarily for split-ingress deployments and tests. */
  /** How long Run capability tokens live; journeys shorten it to exercise refresh. */
  readonly runCapabilityLifetimeSeconds?: number;
  /** How long a temporary computer may be gone before it is removed; tests shorten it. */
  readonly temporaryComputerGraceMs?: number;
  /**
   * How long the Account's word on a browser's website sign-in is taken, and how long it may go
   * unconfirmed; tests shorten them.
   */
  readonly websiteSignIns?: { readonly intervalMs?: number; readonly unconfirmedMs?: number };
  /** How long a connected agent's call waits on the person before it answers pending; tests shorten it. */
  readonly agentOperationHoldMs?: number;
  /** Issue and verify Run capabilities in domain time; transport/session tokens stay real. */
  readonly runCapabilityNow?: () => number;
}
export async function createHostRuntime(
  config: HostConfig,
  options: HostRuntimeOptions = {},
): Promise<HostRuntime> {
  const executionNow = options.executionClock?.now ?? (() => Date.now());
  assertHostConfigInvariants(config);
  const dataDirectory = resolve(config.dataDirectory);
  const keys = await loadOrCreateHostKeys({
    dataDirectory,
    ...(config.privateKeyPath ? { privateKeyPath: config.privateKeyPath } : {}),
    ...(config.publicKeyPath ? { publicKeyPath: config.publicKeyPath } : {}),
  });
  const hostKeyFingerprint = fingerprintForSpki(
    keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
  );
  if (
    config.deploymentIdentity?.hostKeyFingerprint !== undefined &&
    config.deploymentIdentity.hostKeyFingerprint !== hostKeyFingerprint
  ) {
    throw new Error("The Account adoption bundle does not match this Host signing key");
  }
  // HostInstanceId belongs to this installation, not to the portable database.
  // Materialize it before any database work so startup never creates a
  // Deployment row without first having a durable local identity.
  const hostInstance = await loadOrCreateHostInstance(
    dataDirectory,
    config.deploymentIdentity?.hostInstanceId,
  );
  await ensureArchivedHostTrees(dataDirectory);
  const database = createDatabase({
    applicationName: "opensteer-host",
    connectionString: config.databaseUrl,
    // Keep memory tight on 4 GiB Cloud Computers while giving local Personal Hosts enough
    // backends to serve the startup RPC burst without queueing behind the permanent authority
    // lease connection. Work that holds a connection must never check out a second one.
    maxConnections: config.managedHome ? 8 : 12,
    minConnections: 1,
    idleTimeoutMs: 60_000,
  });
  const backgroundStartupTasks: Promise<unknown>[] = [];
  const backgroundCatalogRevalidations = new Set<Promise<unknown>>();
  const startupSyncedConnections = new Set<string>();
  const startupCatalogRetries = new RunnerStartupCatalogRetryScheduler();
  let hostClosing = false;
  let leavingToUpdateAt = Number.NEGATIVE_INFINITY;
  const deferStartupTask = (label: string, run: () => Promise<unknown>): void => {
    const task = Promise.resolve()
      .then(() => (hostClosing ? undefined : run()))
      .catch((error: unknown) => {
        if (!hostClosing) console.warn(`${label} failed`, error);
      });
    backgroundStartupTasks.push(task);
  };
  let administrationCatalogs: HarnessCatalogReconciliationOwner | undefined;
  let authorityLease: DeploymentAuthorityLease | undefined;
  let notificationDispatcher: NotificationDispatcher | undefined;
  let removeMutationHooks: (() => void) | undefined;
  let deadlines: RequestDeadlines | undefined;
  // The agents' tools are built before the Home's command Requests; they read it when called.
  let commandRequestsForTools: CommandRequestService | undefined;
  // The person's read handlers, handed over when the server builds them; read by the state tool.
  let personReadHandlers: HomeReads | undefined;
  // The owner's own commands the agents' door runs for an admitted agent, once the server is up.
  let accessCommand: import("../commands/registry.js").AccessCommand | undefined;
  let ownerCommandRun: OwnerCommandRun | undefined;
  let executionLeaseLoop: DeadlineDrain | undefined;
  let finishLoop: DeadlineDrain | undefined;
  let connectionMaintenance: DeadlineDrain | undefined;
  let assignmentReturns: DeadlineDrain | undefined;
  let followingWork: FollowingWork | undefined;
  /** Starts an interface update's task, once tasks can be created. */
  let wakeTriggerSchedules: (() => void) | undefined;
  let catalogConvergence: ReturnType<typeof createHarnessCatalogConvergence> | undefined;
  let included: ReturnType<typeof includedDelivery> | undefined;
  let companyAccounts: CompanyAccounts | undefined;
  let taskQuestions: TaskQuestionNotices | undefined;
  let pluginService: PluginService | undefined;
  let browserProfileSeeder: BrowserProfileSeeder | undefined;
  /** Set once this Host may start work, in a Home that updates its plugins. */
  let pluginUpdates: PluginUpdater | undefined;
  let pluginListings: PluginListings | undefined;
  let stopFollowingCompany: (() => void) | undefined;
  const wakeDefaults = () => {
    pluginUpdates?.wake();
    browserProfileSeeder?.wake();
  };
  /** Lets the browser beside this Home in, once there is an owner for it to belong to. */
  let ownBrowserDoor: OwnBrowserDoor | undefined;
  let pluginOAuth: PluginOAuthService | undefined;
  let pluginExecutions: PluginExecutions | undefined;
  let localProviders: HostProviders | undefined;
  let pluginChangeNotices: PluginChangeNotices | undefined;
  let hostedHome: HostedHome | undefined;
  /** Ends the calls to other servers that something closing would wait for. */
  const stopping = new AbortController();
  let questions: PlacementQuestions | undefined;
  let deviceAskReconciler: DeviceAskReconciler | undefined;
  let closeTemporaryComputers: (() => Promise<void>) | undefined;
  let leaseKeeper: MainComputerLeaseKeeper | undefined;
  let managedConnector: ManagedConnector | undefined;
  let managedClaimer: ManagedHomeClaimer | undefined;
  let mainComputerChange: MainComputerChange | undefined;
  let exportCredentialKey: Buffer | undefined;
  try {
    // One Host process owns a Home's database.
    authorityLease = await acquireDeploymentAuthorityLease(database);
    // Never migrate or start a database a move to this computer left half done.
    await assertNoUnfinishedDeploymentAdoption(database);
    // Conversion must finish before startup reads or creates a Deployment.
    await withUpgradeHeartbeat(
      () =>
        migrateToLatest(database, homeMigrations, {
          afterBatch: options.onPersonalUpgradeBatch,
          beforeMigration: options.onDatabaseMigration,
        }),
      options.onPersonalUpgradeHeartbeat,
    ).catch((error: unknown) => {
      throw config.mode === "development" ? withDevelopmentDatabaseReset(error) : error;
    });
    const deployment = await ensureDeployment(database, {
      ...(config.deploymentIdentity
        ? { deploymentId: config.deploymentIdentity.deploymentId }
        : {}),
      canonicalOrigin: config.canonicalOrigin.origin,
      hostInstanceId: hostInstance.hostInstanceId,
      deploymentShape: config.deploymentShape,
    });
    // A Cloud Computer's Linux machine that came back keeps the place it had in this Opensteer, not
    // the one drawn for this new Home.
    const mainEnvironment = config.managedHome?.personalLinux
      ? await mainRunnerEnvironment(database)
      : undefined;
    const personalConfig = {
      ...config.personal!,
      ...(mainEnvironment ? { environmentId: mainEnvironment } : {}),
    };
    let initializedPersonal: Awaited<ReturnType<typeof initializePersonalState>> = null;
    let initializingPersonal:
      Promise<Awaited<ReturnType<typeof initializePersonalState>>> | undefined;
    let reportedAgentHome:
      | {
          readonly computerId: RunnerId;
          readonly path: string;
          readonly signal: AbortSignal;
        }
      | undefined;
    /** Agent home is on the Home's own personal Linux computer, never here. */
    const agentHomeApart = config.managedHome?.personalLinux === true;
    // A moved-in Agent home waits, here or already beside its place, until the main computer takes it
    // over, and is bound to it only then.
    const agentHomeHandover =
      agentHomeApart || (await arrivedAgentHome(dataDirectory)) !== null
        ? new AgentHomeHandover({ database, dataDirectory })
        : undefined;
    // A copy left after Agent home was bound to that computer is stale: it goes, and is never read.
    await agentHomeHandover?.discard().catch(() => undefined);
    const initializePersonal = async () => {
      if (initializedPersonal) return initializedPersonal;
      if (
        agentHomeHandover &&
        !reportedAgentHome &&
        (await agentHomeHandover.state()).kind !== "none"
      )
        return null;
      initializingPersonal ??= initializePersonalState(database, {
        ...personalConfig,
        temporaryComputers: (computers) => temporaryComputers.start(computers),
        ...(reportedAgentHome && !reportedAgentHome.signal.aborted
          ? { reportedAgentHome, signal: reportedAgentHome.signal }
          : {}),
      })
        .then(async (execution) => {
          // The owner's first name is in place before anyone reads it.
          if (execution) await ownerProfile.seed(config.ownerNameSeed ?? null);
          initializedPersonal = execution;
          if (execution) wakeDefaults();
          return execution;
        })
        .finally(() => {
          initializingPersonal = undefined;
        });
      return initializingPersonal;
    };
    const personalExecution = async () => {
      const execution = await initializePersonal();
      if (!execution)
        throw new OpensteerError({
          code: "folder_unavailable",
          message: "Opensteer is still starting",
        });
      return execution;
    };
    const execution = {
      initialized: () => initializedPersonal !== null,
      homeEnvironmentFor: async (ownerId: UserId) =>
        (await personalExecution()).homeEnvironmentFor(ownerId),
    };
    // Only the Host knows the origin its own web app answers on, so it is the
    // Host that teaches the store how to name a Thread in a channel message.
    let tabs: TabService | undefined;
    /** The plugin side of tabs: built after tabs, read only when a plugin tab is shown. */
    let pluginTabPages: Pick<PluginCatalogue, "pageState" | "pageStates"> | undefined;
    /** The connected agents' sessions, once made: the tab service, made first, tells them of closes. */
    let agentWorkLate: AgentWorkService | undefined;
    let agentToolsLate: OpensteerMcpService | undefined;
    /** Plugin servers on computers, once made: the hubs made first tell it of their streams. */
    let serverPart: ServerPart | undefined;
    const tabStore = new TabStore(database);
    const toolActivity = new AgentToolActivityStore(database);
    // The Home's address book, once made, names the address links carry (`linkOrigin`).
    let linkOrigin = () => config.canonicalOrigin.origin;
    const store = new OpensteerStore(database, {
      ...(options.executionClock ? { executionClock: options.executionClock } : {}),
      links: { threadUrl: (threadId) => `${linkOrigin()}/tasks/${threadId}` },
    });
    const realtime = new RealtimeHub();
    let queuePluginSync: (identity?: RunnerIdentity) => void = () => undefined;
    // A committed plugin change may leave a shared app's links behind its active version.
    let followSharedApps: () => void = () => undefined;
    const resourceRevisions = new ResourceRevisions((kinds) => realtime.resourcesChanged(kinds));
    const liveText = new PersonalLiveText(
      realtime,
      (runId) => runnerRegistry?.requestLiveProgress(runId),
      (threadId) =>
        database
          .selectFrom("threads")
          .select("nextTranscriptPosition")
          .where("id", "=", threadId)
          .executeTakeFirst()
          .then((row) => row?.nextTranscriptPosition),
      (error) => reportMutationFailure(error),
      (read) => runnerRegistry?.setLiveReaders(read) ?? new Set(),
    );
    const trackLiveRun = async (runId: RunId, bindingGeneration: number) => {
      if (liveText.knows(runId, bindingGeneration)) return;
      const current = await database
        .selectFrom("runAttempts")
        .innerJoin("runs", "runs.id", "runAttempts.runId")
        .select(["runAttempts.id as attemptId", "runs.threadId"])
        .where("runAttempts.runId", "=", runId)
        .where("runAttempts.bindingGeneration", "=", bindingGeneration)
        .where("runAttempts.status", "=", "current")
        .where("runs.finishIntent", "is", null)
        .limit(1)
        .executeTakeFirst();
      if (!current) return;
      liveText.track(runId, { ...current, bindingGeneration });
      const nodes = await database
        .selectFrom("executionNodes")
        .select(["id as nodeId", "parentNodeId"])
        .where("runId", "=", runId)
        .where("attemptId", "=", current.attemptId)
        .where("status", "=", "running")
        .orderBy("id")
        .limit(256)
        .execute();
      for (const node of nodes)
        liveText.placeNode(
          {
            ...node,
            type: "nodeProgressPlacement",
            runId,
            attemptId: current.attemptId,
            active: true,
          },
          syncHead,
        );
    };
    const links = {
      threadUrl: (threadId: import("@opensteer/core").ThreadId) =>
        `${linkOrigin()}/tasks/${threadId}`,
    };
    let react = (_reaction: PersonalCommitReaction): void => undefined;
    let browserTabsChanged = (_tabIds: ReadonlySet<string>): void => undefined;
    // Removing a computer app can revoke the channels that were a use of it.
    let channelService: ChannelService | undefined;
    let wakeExecutionCoordinator = (): void => undefined;
    let computerBack = (_runnerId: RunnerId): void => undefined;
    let syncHead = "0";
    // Assigned once the interface builds are read; a Disconnect can put the stock one back.
    let uiBuilds: UiBuildService | undefined;
    const reportMutationFailure = (error: unknown) =>
      console.warn("Personal mutation follow-up failed", {
        code: error instanceof OpensteerError ? error.code : "internal",
      });
    const refreshReturnHints = createReturnHintRefresh({
      watched: () => realtime.watchedScopes(),
      republish: (scopes) => republishThreads(database, scopes),
      onError: reportMutationFailure,
    });
    removeMutationHooks = installPersonalMutationHooks(database, {
      wake: (notice) => {
        if (BigInt(notice.head) > BigInt(syncHead)) syncHead = notice.head;
        // Invalidate the warm tab catalog before publishing durable `tab` / `tab-layout`
        // revisions so clients reacting immediately to the durable notice never read stale rows.
        if (notice.changedTabs.size > 0)
          tabs?.changed(undefined, [...notice.changedTabs] as import("@opensteer/core").TabId[]);
        else if (notice.resourceKinds.has("tab-layout")) tabs?.changed();
        // Before clients hear the settings moved, so the page they reload is the new one.
        if (notice.resourceKinds.has("settings")) {
          uiBuilds?.changed();
          void commandRequestsForTools?.actions.observeInterfaces().catch(reportMutationFailure);
        }
        if (notice.resourceKinds.has("harness")) {
          void commandRequestsForTools?.actions.observeAccounts().catch(reportMutationFailure);
          companyAccounts?.wake();
          // One the person had turned off never answers, and what waits for it goes on all the same.
          followingWork?.wake();
        }
        realtime.wake(notice.head, notice.changedScopes);
        refreshReturnHints(notice.resourceKinds);
        liveText.committed(notice.changedScopes);
        resourceRevisions.committed(notice.resourceKinds, notice.head);
        // Settings and other store writes can change the inventory without a named plugin notice.
        if (notice.resourceKinds.has("plugin")) {
          pluginListings?.wake();
          queuePluginSync();
          followSharedApps();
        }
        if (notice.resourceKinds.has("plugin") || notice.resourceKinds.has("machine"))
          channelService?.computersChanged();
        browserTabsChanged(notice.changedTabs);
        options.onPersonalCommit?.();
      },
      react: (reaction) => {
        react(reaction);
        options.onPersonalReaction?.(reaction);
      },
      onFailure: (error, operation) => {
        if (operation === "wake") {
          realtime.closeAll("Personal state delivery failed");
          // Sockets reconnect and resynchronize. A held call has none, so it reads again now.
          realtime.wake(syncHead, new Set(["deployment"]));
        }
        reportMutationFailure(error);
      },
    });
    // Only offline restore sets this marker. This Host owns the database
    // until shutdown and only the owner's committed Resume clears it.
    const {
      seed,
      restoreId: pendingRestore,
      company: hasCompany,
    } = await database
      .selectNoFrom((eb) => [
        eb
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .where("deploymentId", "=", deployment.id)
          .as("seed"),
        eb
          .selectFrom("mainComputer")
          .select("restoreId")
          .where("singletonKey", "=", "primary")
          .as("restoreId"),
        // A Home without a company learns so here, with no statement of its own.
        eb.exists(eb.selectFrom("companyConnection").select("singletonKey")).as("company"),
      ])
      .executeTakeFirstOrThrow();
    const isFreshDeploymentBoot =
      !seed || Object.values(seed).every((revision) => revision === "0");
    if (seed) resourceRevisions.seed(seed);
    let waitingForResume = pendingRestore != null;
    const restorePending = () => waitingForResume;
    const deferredStarts: Array<() => Promise<void>> = [];
    function afterRestore(start: () => Promise<void>) {
      if (!waitingForResume) return start();
      deferredStarts.push(start);
      return Promise.resolve();
    }
    // A fresh Home with zero committed mutations has no persisted asks or
    // provider refusals. Every subsequent boot seeds these indexes from storage.
    if (isFreshDeploymentBoot) store.requests.markNoPendingUnifiedAsks();
    else await store.requests.seedPendingUnifiedAsks();
    const announceResources = (...kinds: PersonalResourceKind[]) =>
      resourceRevisions.bump(...kinds);
    await recoverAssignmentResultWaits(database);
    // Centralizes startup display-catalog retention across ALL recording paths
    // (startup SWR, first-turn dispatch, convergence, admin refresh, invalidation)
    // while execution dispatch receives live errors and invalidation/discard drops retention.
    const aiPolicy = await loadHomeAiPolicy(
      personalConfig.environmentId,
      config.managedHome?.personalLinux
        ? {
            dataDirectory,
            deploymentId: deployment.id,
            computerId: config.managedHome.cloudComputerId,
          }
        : undefined,
    );
    const { policyFor } = aiPolicy;
    /** The Account's last word (`HostLeaseResponse.aiPlansOff`), for a Cloud Computer. */
    let aiPlansOff: readonly string[] = [];
    store.harnessCatalogView = homeAiCatalogView({
      store,
      main: personalConfig.environmentId,
      policyFor,
      pending: aiPolicy.pending,
      aiPlansOff: () => aiPlansOff,
    });
    const harnessCatalogs = createStartupReadyCatalogStore(store, {
      filter: aiPolicy.filter,
      onTransientErrorSuppressed: (harnessInstanceId) => {
        catalogConvergence?.owe(harnessInstanceId);
      },
    });
    const pluginSettings = new PluginSettingsStore(database);
    const notices = createPluginChangeNotices({
      send: (owner, message) => realtime.sendToUsers([owner], message),
      // A plugin's tab shows its page: a change to the plugin is a change to its tab.
      tabs: (pluginIds) => tabs?.pluginsChanged(pluginIds),
      announce: announceResources,
      viewers: (target) => pluginSettings.affectedViewers(target),
    });
    pluginChangeNotices = notices;
    const pluginsChanged = (owner?: UserId, change: PluginChange = {}) => {
      void commandRequestsForTools?.actions.observePlugins().catch(reportMutationFailure);
      // The Runner inventory follows committed plugin changes, independent of which client
      // resources or named plugins the notice refreshes.
      queuePluginSync();
      followSharedApps();
      if (owner) notices.pluginChanged(owner, change);
      else notices.notify({}, change);
    };
    const credentialKey = await loadOrCreateCredentialKey({
      dataDirectory,
      ...(config.credentialKeyPath ? { keyPath: config.credentialKeyPath } : {}),
      ...(config.credentialKey ? { key: config.credentialKey } : {}),
    });
    const connectionStore = new AgentConnectionStore(database);
    const directory = agentDirectoryFor(
      config.personalAccountIssuer ?? config.managedHome?.accountOrigin,
      connectionStore,
    );
    const connections = new ConnectionOAuth({
      company: store.company,
      deploymentId: deployment.id,
      store: connectionStore,
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
      refreshKey: refreshSuccessorKey(credentialKey, await deploymentTokenDerivationSalt(database)),
      predecessorVerificationKeys: verificationKeySet(
        await deploymentPredecessorVerificationKeys(database),
      ).map(verificationPublicKey),
      formerOrigins: [
        deployment.canonicalOrigin,
        ...(await deploymentPredecessorPublicOrigins(database)),
      ],
      refreshHostedProfiles: async () => browser.hosted?.refresh?.(),
      hostedProfileErased: (id) => browser.hosted?.ofBrowser(id)?.missing === "erased",
      makeHostedProfile: async (ownerId, runnerId, name, idempotencyKey) => {
        if (!config.managedHome) return null;
        const homes = await store.listEligibleBrowserRunners(ownerId);
        const home = homes.find((candidate) =>
          runnerId ? candidate.id === runnerId : candidate.kind === "main",
        );
        if (home && home.kind !== "main") return null;
        return browser.orderConsentBrowser(home?.id, idempotencyKey, name);
      },
      onMaintenanceChanged: () => connectionMaintenance?.wake(),
      // Coalesced by the OAuth server: a flood of sign-ins is one notice a second.
      onPendingChanged: () => realtime.broadcast({ type: "host.connections-changed" }),
      // A reused refresh token revoked a connection as Disconnect does: what follows a
      // Disconnect's commit follows it, the cleanup worker driven and woken.
      onRevoked: (userId) => {
        void driveConnectionCleanups();
        realtime.publishConnectionsChanged(userId);
      },
      onFirstUse: (userId) => realtime.publishConnectionsChanged(userId),
      ...(directory ? { directory } : {}),
    });
    const triggerStore = new TriggerStore(database);
    const exposurePolicy = hostExposurePolicy(config.exposure, config.managedHome !== undefined);
    // The desktop's own claim on a loopback Host; an operator's setup link on a networked Home.
    const localSetupToken = config.identity.localOwnerClaimToken;
    const operatorSetup = config.identity.initialOwnerEnrollment;
    const initialOwnerEnrollment = localSetupToken
      ? {
          expiresAt: new Date(Date.now() + localSetupEnrollmentLifetimeMilliseconds),
          renewable: true,
          tokenDigest: digestSecret(localSetupToken),
        }
      : operatorSetup
        ? {
            expiresAt: new Date(Date.now() + operatorSetup.lifetimeSeconds * 1_000),
            tokenDigest: operatorSetup.tokenDigest,
          }
        : undefined;
    const hostAuthority = {
      canonicalOrigin: deployment.canonicalOrigin,
      deploymentId: deployment.id,
      hostInstanceId: deployment.activeHostInstanceId,
      hostKey: { algorithm: "Ed25519" as const },
      deploymentShape: {
        kind: deployment.deploymentShape.kind,
      },
    };
    let closeBrowserSession: (sessionId: import("@opensteer/core").AuthSessionId) => void = () =>
      undefined;
    // A Cloud Computer's Home signs its one owner in with the Opensteer Account
    // that booted it, through the OIDC client that Account registered for it.
    const managedAccountProvider = config.managedHome
      ? {
          allowPrivateNetwork: false,
          clientId: config.managedHome.oidc.clientId,
          clientSecret: config.managedHome.oidc.clientSecret,
          issuer: config.managedHome.accountOrigin.origin,
          label: "Opensteer",
          providerId: officialOpensteerAccountProviderId,
          trustedOrigins: [],
        }
      : undefined;
    // A browser that came through the website stays signed in only while that sign-in does:
    // Identity asks on every request such a browser makes. Nothing asks before the Home serves.
    let reportWebsiteSignInError: (error: unknown) => void = () => {};
    const websiteSignIns = new WebsiteSignIns({
      store: databaseWebsiteSignIns(database),
      tabs: realtime,
      // A Home with no Account link can't ask: its browsers' sign-ins go unconfirmed, and end.
      ended: async (grantIds, timeoutMs) =>
        (await personalAccount?.endedBrowserGrants(grantIds, timeoutMs)) ?? null,
      announce: (sessionIds) => identity.announceSessionsEnded(sessionIds),
      report: (error) => reportWebsiteSignInError(error),
      ...options.websiteSignIns,
    });
    const identity = new IdentityService(database, {
      accountGrantHolds: (grant) => websiteSignIns.holds(grant),
      deployment: {
        kind: "personal",
        name: config.deploymentName ?? null,
      },
      ...(initialOwnerEnrollment ? { initialOwnerEnrollment } : {}),
      localPasswordEnabled: config.identity.localPasswordEnabled,
      onSessionEnded: (sessionId) => {
        realtime.closeSession(sessionId);
        closeBrowserSession(sessionId);
        hostedHome?.wake();
      },
      ...(localSetupToken
        ? {
            localMachineOwner: {
              displayName: "You",
              email: localMachineOwnerEmail,
            },
          }
        : {}),
      hostKeyFingerprint,
      ...(config.identity.nativeOAuth
        ? { nativeOAuth: { clients: config.identity.nativeOAuth.clients } }
        : {}),
      oidcProviders: managedAccountProvider ? [managedAccountProvider] : [],
      ...(managedAccountProvider
        ? { managedOwner: { providerId: managedAccountProvider.providerId } }
        : {}),
      exposure: config.exposure,
      ...personalHomeKindOption(config),
      ...(config.portalOrigin ? { portalOrigin: config.portalOrigin } : {}),
      publicOrigin: config.canonicalOrigin,
      secret: config.authSecret,
      signupPolicy: config.identity.signupPolicy,
    });
    await identity.initialize();
    if (
      exposurePolicy.operatorOwnerSetup &&
      !initialOwnerEnrollment &&
      (await identity.configuration()).setupState === "required"
    )
      throw new HostConfigurationIssue(
        "home-setup-code-required",
        "An unclaimed Home requires OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN or its digest.",
      );
    // The Runner registry is built further down, once the services its hooks
    // need exist. Everything above that reaches it only while a request is in
    // flight, so those callers address it through this indirection rather than
    // forcing the whole composition order to change.
    let runnerRegistry: RunnerRegistry | undefined;
    // A temporary computer is removed, as the person would remove it, once it has been gone past
    // its grace. Removal is set below, once the device removal it uses exists.
    let removeTemporaryComputer:
      ((runnerId: RunnerId, connectionGeneration: number) => Promise<void>) | undefined;
    const temporaryComputers = new TemporaryComputers({
      ...(options.temporaryComputerGraceMs === undefined
        ? {}
        : { graceMs: options.temporaryComputerGraceMs }),
      connected: (runnerId) => runnerRegistry?.isRunnerConnected(runnerId) ?? false,
      remove: async (runnerId, connectionGeneration) => {
        if (!removeTemporaryComputer) throw new Error("Device removal is not ready");
        await removeTemporaryComputer(runnerId, connectionGeneration);
      },
      onError: (runnerId, error) =>
        app.log.warn({ runnerId, err: error }, "Temporary computer removal failed"),
    });
    closeTemporaryComputers = () => temporaryComputers.close();
    const runFileRelay = new RunFileRelay(async (scope, payload, signature) => {
      const runner = await store.runnerForAuthentication(scope.runnerId);
      return (
        !!runner &&
        !runner.revokedAt &&
        runner.connectionGeneration === scope.connectionGeneration &&
        verify(null, Buffer.from(payload), runner.publicKeyPem, Buffer.from(signature, "base64url"))
      );
    });
    let disconnectBrowserSources = () => {};
    // Every Personal Host holds its Opensteer Account link here; only a Mac
    // Home also signs Remote access routes, because a networked Home's
    // canonical origin is already its route to everything else.
    const accountGrantVerifier = config.personalAccountIssuer
      ? new RemotePersonalAccountGrantVerifier({
          audience: config.canonicalOrigin.origin,
          signal: stopping.signal,
          ...(options.personalAccountGrantFetch
            ? { fetch: options.personalAccountGrantFetch }
            : {}),
          issuer: config.personalAccountIssuer,
        })
      : undefined;
    // This Home's addresses (rule 1's page rule): held in memory, read again when the route changes.
    const homeAddresses = new HomeAddressBook({
      personalRemoteAccess: exposurePolicy.personalRemoteAccess,
      canonicalOrigin: config.canonicalOrigin,
      listenPort: config.port,
      readRoute: async () => (await personalRemoteAccess?.routeOrigin()) ?? null,
      ...(config.appHostSuffix ? { appHostSuffix: config.appHostSuffix } : {}),
      // Its sign-in and its portal. A Home with no Account has nothing of one to keep.
      accountOrigins: config.personalAccountIssuer
        ? [config.personalAccountIssuer, ...(config.portalOrigin ? [config.portalOrigin] : [])]
        : [],
    });
    shareHomeAddresses(database, () => homeAddresses.current());
    linkOrigin = () => homeAddresses.linkOrigin();
    const personalAccount = config.personal
      ? new PersonalRemoteAccessService({
          authority: hostAuthority,
          database,
          // Every computer somebody lent this Deployment reached it over the
          // route that just changed, so none of their connections survives it.
          // Its hosting Runner and the messaging service beside it never
          // travelled that route.
          disconnectRunners: async () => {
            await runnerRegistry?.disconnectRouteAdmittedRunners("Opensteer’s address changed");
            disconnectBrowserSources();
          },
          ...(accountGrantVerifier ? { grantVerifier: accountGrantVerifier } : {}),
          fetch: fetchUntil(stopping.signal, options.accountDirectoryFetch),
          identity,
          keys,
          onAccountLinkChanged: () => {
            questions?.now();
            void ownerProfile.refresh().catch(reportOwnerProfileError);
            void leaseKeeper?.renewNow();
          },
          // A changed route reaches every browser the Home owns as its new state (G1).
          onRouteChanged: (routeOrigin) => {
            if (!homeAddresses.publish(routeOrigin)) return;
            browser.sendHomeAddresses(homeAddresses.current().toJSON());
            if (store.company.current) void pluginService?.companyChanged();
          },
          managed: config.managedHome !== undefined,
        })
      : undefined;
    const personalRemoteAccess = exposurePolicy.personalRemoteAccess ? personalAccount : undefined;
    const personalTelemetry = personalRemoteAccess ? new PersonalTelemetryRelay() : undefined;
    await homeAddresses.refresh();
    const managedHomeClaim =
      config.managedHome && accountGrantVerifier
        ? new ManagedHomeClaimService({
            authority: {
              canonicalOrigin: config.canonicalOrigin.origin,
              deploymentId: deployment.id,
              hostInstanceId: deployment.activeHostInstanceId,
              hostKeyFingerprint,
            },
            identity,
            keys,
            managed: {
              cloudComputerId: config.managedHome.cloudComputerId,
              generation: config.managedHome.generation,
            },
            verifier: accountGrantVerifier,
            onClaimed: () => {
              // The Runner beside this Home was usually here before its owner: nothing else sets the
              // Home up, and asks for its browser, until that Runner or a person comes back.
              void initializePersonal()
                .then(() => questions?.now())
                .catch(reportMutationFailure);
              ownBrowserDoor?.wake();
              void leaseKeeper?.renewNow();
              homeProblems.afterManagedClaim();
            },
          })
        : undefined;
    let reportOwnerProfileError: (error: unknown) => void = () => {};
    const ownerProfile = new OwnerProfileService({
      store: store.ownerProfile,
      account: personalAccount ?? null,
      changed: () => undefined,
      report: (error) => reportOwnerProfileError(error),
    });
    await personalAccount?.purgeExpiredAccountLinkKeys();
    const tokens = new SignedTokenService(keys, {
      deploymentId: deployment.id,
      hostInstanceId: deployment.activeHostInstanceId,
    });
    const browserAttachKeyId = config.browserRuntime?.attachKeyId ?? "host-v1";
    const browserAttachPublicKeys = [
      { keyId: browserAttachKeyId, publicKeyPem: keys.publicKeyPem },
    ];
    const browserRelay = new RunnerBrowserHub();
    // The catalog is the one description of an app, so a computer reporting a
    // definition this Host does not ship is reporting something nobody here
    // could name or call.
    const computerAppDefinitionIds = new Set(computerAppIntegrations.map(({ id }) => id));
    let reportComputerUseSweepError: (error: unknown) => void = (error) => {
      console.warn("Computer use sweep failed", error);
    };
    // The service is built from the hub and the hub tells it when a stream is
    // lost, so one of the two is bound after the other exists.
    let computerUse: ComputerUseService | undefined;
    // Presence each owner was told, told again as a socket attaches; on the clock it expires by.
    const placePresence = new PlacePresence(
      () => options.browserActivityClock?.now() ?? Date.now(),
    );
    let computerViews: ComputerViewService | undefined;
    let nativeTabs: NativeTabTargets | undefined;
    let displayStreams: DisplayStreamHub | undefined;
    let nativeMedia: NativeMediaProvider | undefined;
    let serverSources: ServerSources | undefined;
    const deviceDrivers = new DeviceDriverResolver({
      store,
      invalidated: (binding) => computerApps.invalidateDevice(binding),
    });
    await deviceDrivers.refresh();
    const identityBackfilled = new Set<DeviceId>();
    const computerApps = new ComputerAppHub({
      drivers: deviceDrivers,
      hasActiveDeviceWork: (deviceId, options) =>
        (computerUse?.hasActiveWorkForDevice(deviceId, options) ?? false) ||
        (displayStreams?.hasStreamForDevice(deviceId) ?? false),
      onDeviceIdentityHash: (route, identityHash) => {
        if (identityBackfilled.has(route.deviceId)) return;
        identityBackfilled.add(route.deviceId);
        void store
          .backfillDeviceScreenIdentityHash({
            deviceId: route.deviceId,
            runnerId: route.runnerId,
            generation: route.generation,
            identityHash,
          })
          .then((outcome) => {
            if (outcome === "skipped") identityBackfilled.delete(route.deviceId);
          })
          .catch((error) => {
            identityBackfilled.delete(route.deviceId);
            app.log.warn(
              { deviceId: route.deviceId, error },
              "Failed to backfill iPhone screen identity hash",
            );
          });
      },
      recordRunnerOutdated: async (runner) => {
        await store.recordRunnerUpdateRequired({ ...runner, reason: "runner-outdated" });
      },
      requireDeviceAgentAccess: async (deviceId, known, definitionId) => {
        // No driver loaded yet (an iPhone whose apps stream has not attached): the device's own
        // switch still holds; whether it can serve now is what its apps' state says, in the
        // listing and at the send, never a raw error here.
        let binding: ReturnType<typeof deviceDrivers.binding> | undefined;
        try {
          binding = deviceDrivers.binding(deviceId, definitionId);
        } catch {
          binding = undefined;
        }
        await requireDeviceAccess(
          database,
          deviceId,
          definitionId &&
            definitionId !== "macos-app" &&
            definitionId !== "iphone-screen" &&
            definitionId !== "android-phone"
            ? definitionId
            : "apps",
          !binding ||
            (deviceDrivers.relayed(binding)
              ? computerApps.attached(deviceId, iphoneScreenDefinitionId)
              : runners.isRunnerConnected(binding.runnerId)),
          binding
            ? {
                asleep: runners.isRunnerAsleep(binding.runnerId),
                stopped: runners.agentsStoppedSince(binding.runnerId) !== null,
              }
            : {},
          known,
        );
      },
      onDeviceInputWithdrawn: (deviceId) => displayStreams?.withdrawOwnerInput(deviceId),
      onDeviceRemoved: (deviceId, removed) => {
        identityBackfilled.delete(deviceId);
        computerUse?.forgetDevice(deviceId, removed);
        computerViews?.forgetDevice(deviceId);
        nativeTabs?.forgetComputer(deviceId);
        displayStreams?.forgetDevice(deviceId);
        nativeMedia?.sourcesChanged();
        tabs?.changed();
        announceResources("tab");
      },
      onDeviceInvalidated: (binding, options) => {
        if (options?.authorityRevoked !== false) identityBackfilled.delete(binding.deviceId);
        computerUse?.forgetDriver(binding, options?.authorityRevoked ?? true);
        computerViews?.forgetDriver(binding);
        nativeTabs?.forgetComputer(binding.deviceId);
        nativeTabs?.forgetComputer(binding.runnerId);
        displayStreams?.forgetDriver(binding);
        nativeMedia?.routeChanged(binding.runnerId);
        tabs?.changed();
        announceResources("tab");
      },
      requireAgentAccess: async (runnerId, program = false) =>
        requireRunnerDeviceAccess(
          database,
          runnerId,
          // A plugin's server is a program agents run there, as a task is.
          program ? "agents" : "plugins",
          runners.isRunnerConnected(runnerId),
          {
            asleep: runners.isRunnerAsleep(runnerId),
            stopped: runners.agentsStoppedSince(runnerId) !== null,
          },
        ),
      packageSource: (serverId, runnerId, launch) =>
        serverSources?.computerSource(serverId, runnerId, launch),
      knownDefinitionIds: () => computerAppDefinitionIds,
      onPhoneDisplayCapability: (status) =>
        app.log.info(status, "Phone display capability changed"),
      onChanged: (runnerId) => {
        displayStreams?.routeChanged(runnerId);
        nativeMedia?.routeChanged(runnerId);
        announceResources("machine");
        notices.notify({ runnerId });
      },
      onComputerUseEvent: (deviceId, event, route) =>
        computerUse?.handleHelperEvent(deviceId, event, route),
      onRunnerDetached: (runnerId, reason, fence) => {
        void serverPart
          ?.onRunnerDisconnected(runnerId, fence.auxiliaryStreamId)
          .catch((error: unknown) => app.log.warn({ err: error }, "Plugin server detach failed"));
        mediaHub.notifyProducerLost(`${runnerId}:integrations`, reason);
        nativeMedia?.routeChanged(runnerId);
        if (reason === "device-restarting") displayStreams?.forgetRunner(runnerId, reason);
        computerViews?.forgetRunner(runnerId, reason === "device-restarting" ? reason : undefined);
        // Its tabs are the device's it speaks for: an Android phone's, for its screen helper.
        nativeTabs?.forgetComputer(computerApps.selfTarget(runnerId));
        if (reason !== "device-restarting") displayStreams?.forgetRunner(runnerId, reason);
        computerUse?.forgetRunner(runnerId);
        tabs?.changed();
        announceResources("tab");
      },
      onNativeMediaEvent: (targetId, event) => {
        if (event.type !== "runner.integrations.media.uplink.request") {
          nativeMedia?.handleEvent(targetId, event);
          return;
        }
        const fence = computerApps.integrationsMediaFence(event.runnerId);
        if (!fence || !sameRunnerAuxiliaryFence(fence, event)) return;
        nativeMedia?.uplinkRequested(fence);
        const { ticket } = runnerAuthenticator.issueMediaUplinkTicket(fence);
        void computerApps
          .sendIntegrationsMediaControl({
            ...fence,
            type: "host.integrations.media.uplink",
            ticket,
          })
          .catch(() => undefined);
      },
      onDisplayEvent: (runnerId, event) => displayStreams?.handlePhoneEvent(runnerId, event),
      onPluginDataRemoved: (runnerId, dataKey) =>
        requiredService(serverPart, "Plugin servers").onDataRemoved(runnerId, dataKey),
      onRunnerAttached: (runnerId) => {
        nativeTabs?.forgetComputer(computerApps.selfTarget(runnerId));
        tabs?.changed();
        announceResources("tab");
        void serverPart?.connected(runnerId);
      },
    });
    const builtins = new BuiltinMcp(computerApps);
    computerUse = new ComputerUseService({
      deploymentId: deployment.id,
      agentWorkDatabase: store.database,
      onSessionEnded: (sessionId) => displayStreams?.endSession(sessionId),
      onAuthorityRevoked: ({ runId, bindingGeneration }) =>
        devices.resetComputerGeneration(runId, bindingGeneration),
      hub: computerApps,
      // A saved login types through the driver computer use reaches: a Mac's own app, or an
      // Android phone's screen helper.
      loginReceiver: (target) => {
        try {
          const binding = deviceDrivers.binding(
            DeviceIdSchema.parse(target),
            computerUseDefinitionId,
          );
          return deviceDrivers.direct(binding)
            ? computerApps.loginReceiver(binding.runnerId)
            : null;
        } catch {
          return null;
        }
      },
      loginVault: (target) => {
        try {
          const binding = deviceDrivers.binding(
            DeviceIdSchema.parse(target),
            computerUseDefinitionId,
          );
          return deviceDrivers.direct(binding) ? binding.runnerId : null;
        } catch {
          return null;
        }
      },
      passwords: {
        validateLease: (input) => passwordSignIns.validateLease(input),
        seal: (input) => passwordSignIns.seal(input),
      },
      // Every computer serving computer apps, Mac or phone; which definitions
      // each serves is the catalog's to say, by the platform it reports.
      listMachines: async (ownerId) => {
        const drivers = await store.listDeviceDrivers({ includeDetached: true });
        const runnerNames = new Map<RunnerId, string>();
        const activeGenerations = new Map<RunnerId, number>();
        const selfRunners = new Map<RunnerId, import("@opensteer/protocol").RunnerModules>();
        let runnerCursor: RunnerId | undefined;
        do {
          const page = await store.listRunners({
            ownerId,
            includeDeployment: true,
            limit: 100,
            ...(runnerCursor ? { after: runnerCursor } : {}),
          });
          for (const runner of page.runners) {
            selfRunners.set(runner.id, runner.moduleDescriptors);
            runnerNames.set(runner.id, runner.name);
            if (!runner.revokedAt) activeGenerations.set(runner.id, runner.connectionGeneration);
          }
          runnerCursor = page.nextCursor ?? undefined;
        } while (runnerCursor);
        const machines: {
          name: string;
          platform: ComputerAppPlatform;
          deviceId: DeviceId;
          definitionId?: "android-phone" | "iphone-screen";
          availability?: import("@opensteer/protocol").DeviceAvailability;
          setup?: import("@opensteer/protocol").PhoneDisplayView["setup"];
        }[] = [];
        let after: DeviceId | undefined;
        do {
          const page = await store.listDevices({
            ownerId,
            includeDeployment: true,
            limit: 100,
            ...(after ? { after } : {}),
          });
          for (const device of page.devices) {
            const bindings = drivers.filter((binding) => binding.deviceId === device.id);
            const activeScreenId = computerApps.activeScreenRunnerId(device.id);
            const relayed = (binding: (typeof bindings)[number]) =>
              deviceDriverRouting(binding.role, device.platform) === "relayed";
            const screenBindings = bindings.filter(relayed);
            const screen =
              screenBindings.find(
                (binding) => binding.runnerId === activeScreenId && !binding.detachedAt,
              ) ??
              screenBindings.find((binding) => !binding.detachedAt) ??
              screenBindings.sort((a, b) => b.generation - a.generation)[0];
            const screenGeneration = screen && activeGenerations.get(screen.runnerId);
            // What the device's own computer apps come from: an Android phone's screen helper,
            // else its own app.
            const direct =
              bindings.find(
                (binding) => binding.role === "screen" && !binding.detachedAt && !relayed(binding),
              ) ?? bindings.find((binding) => binding.role === "self" && !binding.detachedAt);
            const integrations = direct
              ? selfRunners.get(direct.runnerId)?.integrations
              : undefined;
            const platform = screen ? "ios" : integrations?.platform;
            // A Windows or Linux computer serves computer use only through its desktop's
            // driver: a server Runner on Linux is not a computer anyone sees apps on.
            const desktopWithoutDriver =
              !screen &&
              (platform === "win32" || platform === "linux") &&
              !runnerSupportsComputerUse(integrations);
            if (platform && !desktopWithoutDriver)
              machines.push({
                name: device.name,
                platform,
                deviceId: device.id,
                ...(screen
                  ? {
                      availability: screen.detachedAt
                        ? {
                            state: "unavailable" as const,
                            reason: { kind: "not-connected" as const },
                          }
                        : screenGeneration !== undefined &&
                            runnerRegistry?.agentsStoppedSince(screen.runnerId, screenGeneration)
                          ? {
                              state: "unavailable" as const,
                              reason: { kind: "driver-stopped" as const },
                            }
                          : screenGeneration === undefined ||
                              runnerRegistry?.identityForRunner(screen.runnerId)
                                ?.connectionGeneration !== screenGeneration
                            ? {
                                state: "unavailable" as const,
                                reason: {
                                  kind:
                                    screenGeneration !== undefined &&
                                    runnerRegistry?.asleepSince(screen.runnerId, screenGeneration)
                                      ? ("driver-asleep" as const)
                                      : ("driver-offline" as const),
                                },
                              }
                            : !deviceAccess(device.accessPolicy).apps
                              ? {
                                  state: "disabled" as const,
                                  reason: { kind: "access-off" as const },
                                }
                              : (computerApps.deviceStatus(device.id)?.availability ?? {
                                  state: "unavailable" as const,
                                  reason: { kind: "unreported" as const },
                                }),
                      setup: {
                        location: "driver-mac" as const,
                        driverRunnerId: screen.runnerId,
                        driverRunnerName: runnerNames.get(screen.runnerId) ?? "its connected Mac",
                      },
                    }
                  : platform === "android"
                    ? {
                        setup: { location: "android-usb" as const },
                        ...(!deviceAccess(device.accessPolicy).apps
                          ? {
                              availability: {
                                state: "disabled" as const,
                                reason: { kind: "access-off" as const },
                              },
                            }
                          : {}),
                      }
                    : {}),
                ...(screen
                  ? { definitionId: "iphone-screen" as const }
                  : platform === "android"
                    ? { definitionId: "android-phone" as const }
                    : {}),
              });
          }
          after = page.nextCursor ?? undefined;
        } while (after);
        return machines;
      },
      machineOwners: (ids) =>
        store.effectiveDeviceOwners(ids.map((id) => DeviceIdSchema.parse(id))),
      onError: (error) => reportComputerUseSweepError(error),
      // A live session is a row on the machines list and a card in its Thread, so opening,
      // closing, or changing what it holds is a change to publish, and so is a phone's count.
      onSessionsChanged: (options) => {
        nativeMedia?.sourcesChanged();
        if (options?.tabs !== false) tabs?.changed();
        announceResources("machine", ...(options?.tabs === false ? [] : (["tab"] as const)));
      },
      onPresenceChanged: (ownerUserId, sessions) =>
        notifyComputerPresence(realtime, resourceRevisions, ownerUserId, sessions),
      authorizer: store,
      stops: {
        clear: (runId) => store.clearComputerUseStops(runId),
        initial: await store.activeComputerUseStops(),
        record: (runId, deviceId) =>
          store.recordComputerUseStop({ runId, deviceId: DeviceIdSchema.parse(deviceId) }),
      },
      // Told by tab id once the tab row exists: no read per call.
      onPlaceActivity: (input) => {
        browser.noteTabActivity(input);
        if (input.ended) return;
        personalTelemetry?.emitFeature("computer_use");
        browser.beginRunTabPlace(
          input.runId,
          input.generation,
        )({ tabId: input.tabId, title: input.title, site: null });
      },
      // Read once as a session's target moves to a window (or phone screen) it has no tab for.
      findPlaceTab: async ({ ownerId, deviceId, windowId }) => {
        let query = database
          .selectFrom("personalTabs")
          .select(["id as tabId", "title"])
          .where("ownerId", "=", ownerId)
          .where("computerId", "=", DeviceIdSchema.parse(deviceId))
          .where("closedAt", "is", null);
        query =
          windowId === null
            ? query.where("kind", "=", "phone")
            : query.where("windowId", "=", windowId);
        return (await query.executeTakeFirst()) ?? null;
      },
      resolveActor: async (runId, ownerId) =>
        (await store.resolvePlaceActor({ agentBindingId: `run:${runId}`, ownerId }))?.owner ?? null,
      threadTitle: async (threadId, ownerUserId) =>
        (await store.getThreadForOwner(threadId, ownerUserId))?.title ?? null,
    });
    const messagingRelay = new MessagingRelayHub({
      // Whether a Mac can carry a chat now: who chooses one reads the plugins again.
      onChanged: (runnerId) => notices.notify({ runnerId }),
    });
    const localProfiles = new BrowserLocalProfiles({
      deploymentId: deployment.id,
      repository: store,
      baseUrl: config.canonicalOrigin,
      beforeProfileOpen: (runnerId: RunnerId) =>
        runnerBrowsers.requirePersonalProfileInventory(runnerId),
      onReconciled: async (profileId) => {
        await browser.fenceLocalProfile(profileId);
      },
      onProfileArchived: () => realtime.refreshObservedBrowserUsage(),
      onUnrecorded: (profileId, runnerId) => logUnrecordedBrowserProfile(profileId, runnerId),
    });
    const runnerBrowsers = new RunnerBrowserRuntimeRouter({
      registry: browserRelay,
      localProfiles,
      onDeletionsChanged: async () => announceResources("browser-profile", "browser-home"),
      onStandardCdpReconnect: (runnerId, relayId, reconcile) =>
        browser
          .reconcileStandardCdpLeases(runnerId, relayId, reconcile)
          .catch(reportBrowserUsageError),
      onPlacementChanged: (runnerId): void => {
        connectionMaintenance?.wake();
        if (ownBrowserDoor?.starting) {
          const stream = browserRelay.stream(runnerId);
          if (
            stream &&
            lendsOnlyItsBrowser(stream.identity.allowedModules) &&
            runnerBrowsers.placements([runnerId]).some((place) => place.available)
          )
            ownBrowserDoor.endStartup();
        }
        if (config.initialBrowserRunnerEnrollmentToken) browserProfileSeeder?.wake();
        announceResources("browser-placement", "browser-availability", "tab");
      },
    });
    let reportBrowserUsageError: (error: unknown) => void = (error) => {
      console.warn("Browser usage recording failed", error);
    };
    let logMissingBrowserActor: (sessionId: string, bindingId: string) => void = () => undefined;
    let logUnrecordedBrowserProfile: (profileId: string, runnerId: string) => void = () =>
      undefined;
    await store.recoverConnectionCdpAttempts();
    // Before the company is loaded, which `findPersonalSettings` asks.
    const readManagedMainRunner = async () =>
      (
        await database
          .selectFrom("personalSettings")
          .innerJoin("runners", "runners.id", "personalSettings.agentHomeComputerId")
          .select("runners.id")
          .where("personalSettings.singletonKey", "=", "personal")
          .where("runners.kind", "=", "main")
          .where("runners.ownerKind", "=", "deployment")
          .where("runners.revokedAt", "is", null)
          .executeTakeFirst()
      )?.id;
    const hostedAccount = config.managedHome
      ? new HostedAccount(store, config.managedHome.accountOrigin, options.accountControlFetch)
      : undefined;
    // Every sign-out ends its cloud browsers at once, whichever process made it.
    if (hostedAccount)
      await authorityLease.listen(hostedBrowserLogoutChannel, () => hostedHome?.wake());
    const initialMain = hostedAccount ? await readManagedMainRunner() : undefined;
    const initialPlacement = initialMain ? await hostedAccount?.placement(initialMain) : undefined;
    const runnerAuthenticator = new RunnerAuthenticator({
      issuancePrivateKey: keys.privateKey,
      store,
      temporaryRunnerAdmitted: (runnerId, connectionGeneration) =>
        temporaryComputers.admitted(runnerId, connectionGeneration),
    });
    const tabPreviews = new TabPreviewService({
      repository: tabStore,
      dataDirectory,
      isBoundDocumentCurrent: (sessionId, tabId, documentId) => {
        const record = browser.pageInventory(sessionId)?.records.get(tabId);
        return record !== undefined && record.documentId === documentId && !record.loading;
      },
    });
    // Sweep before accepting pictures so it cannot race freshly written preview files.
    const activePreviews = await tabStore.preparePreviewSweep();
    await tabPreviews.sweep(activePreviews).catch(reportMutationFailure);
    const tabStills: TabStills = new TabStills({
      onKeep: async (rawTabId, source, target, isCurrent) => {
        const parsed = TabIdSchema.safeParse(rawTabId);
        if (!parsed.success) return;
        // A capture can finish before the coalesced navigation has reached the tab row.
        if (target.page) await browser.flushPendingTabDescriptors(target.page.sessionId);
        if (!isCurrent()) return;
        await tabPreviews.put(target.ownerId, parsed.data, {
          bytes: source.kind === "poster" ? source.data : Buffer.from(source.base64, "base64"),
          generation: target.generation,
          page: target.page,
          // A checked one-shot capture can replace a recently saved document.
          ...(target.page ? { force: true, isCurrent } : {}),
        });
      },
      onClear: async (rawTabId, explicitOwnerId, clearOptions) => {
        const parsed = TabIdSchema.safeParse(rawTabId);
        if (!parsed.success) return;
        const tabId = parsed.data;
        const ownerId = explicitOwnerId ?? (await tabStore.ownerOf(tabId));
        if (!ownerId) return;
        if (clearOptions?.protect) await tabPreviews.suppress(ownerId, tabId);
        else await tabPreviews.clear(ownerId, tabId);
      },
      onUnsuppress: (rawTabId, explicitOwnerId) => {
        const parsed = TabIdSchema.safeParse(rawTabId);
        if (!parsed.success) return;
        const tabId = parsed.data;
        void (async () => {
          const ownerId = explicitOwnerId ?? (await tabStore.ownerOf(tabId));
          if (!ownerId) return;
          tabPreviews.unsuppress(ownerId, tabId);
        })().catch(() => undefined);
      },
    });
    const mediaHub: MediaHub = new MediaHub({
      ...mediaRouter(
        (): BrowserService => browser,
        () => nativeMedia,
      ),
      verifyUplinkTicket: (ticket) => runnerAuthenticator.verifyMediaUplinkTicket(ticket),
      isUplinkCurrent: (claims) => {
        if (claims.module === "integrations") {
          const fence = computerApps.integrationsMediaFence(claims.runnerId);
          return fence !== null && sameRunnerAuxiliaryFence(fence, claims);
        }
        if (claims.module !== "browser") return false;
        const live = browserRelay.stream(claims.runnerId);
        return (
          live !== null &&
          live.fence.auxiliaryStreamId === claims.auxiliaryStreamId &&
          live.fence.connectionId === claims.connectionId &&
          live.fence.bootId === claims.bootId &&
          live.fence.connectionGeneration === claims.connectionGeneration
        );
      },
      onLog: (event, fields) => app.log.info(fields ?? {}, event),
    });
    // Changes while sealed for a move: refused, or ending the move when they only take authority
    // away. The seal waits for the ones already admitted, an agent's and a viewer's included.
    const sealedHome = new SealedHome({
      read: () => readMainComputer(database),
      stopMove: async () => mainComputerChange?.stopForNarrowing(),
    });
    await sealedHome.load();
    const browser = new BrowserService({
      homeAddresses: () => homeAddresses.current().toJSON(),
      admitViewerSend: () => sealedHome.admit("a browser viewer's input"),
      requireAgentAccess: async (runnerId, db = database) =>
        requireRunnerDeviceAccess(
          db,
          runnerId,
          "browser",
          hostedHome?.runs(runnerId) || runners.isRunnerConnected(runnerId),
          {
            asleep: !hostedHome?.runs(runnerId) && runners.isRunnerAsleep(runnerId),
            stopped: runners.agentsStoppedSince(runnerId) !== null,
          },
        ),
      requireAgentVisibility: async (runnerId, db = database) =>
        requireRunnerDeviceAccess(db, runnerId, "browser", true),
      detachRunnerAgents: (runnerId) =>
        commitPersonalMutation(database, async (tx, mutation) => {
          const sessions = await tx
            .selectFrom("browserSessions")
            .select("id")
            .where("runnerId", "=", runnerId)
            .execute();
          if (sessions.length) {
            const sessionIds = sessions.map(({ id }) => id);
            await tx
              .selectFrom("browserSessionAttachments")
              .select("sessionId")
              .where("sessionId", "in", sessionIds)
              .orderBy("sessionId")
              .orderBy("agentBindingId")
              // FOR UPDATE: Deletes the attachments for this runner's sessions in key order.
              .forUpdate()
              .execute();
            const removed = await tx
              .deleteFrom("browserSessionAttachments")
              .where("sessionId", "in", sessionIds)
              .executeTakeFirst();
            if (removed.numDeletedRows > 0) mutation.bumpResource("browser-placement");
          }
          return sessions.map(({ id }) => id);
        }),
      deploymentId: deployment.id,
      onMissingActor: (sessionId, bindingId) => logMissingBrowserActor(sessionId, bindingId),
      onAttemptEvidence: () => connectionMaintenance?.wake(),
      // A closed tab or ended browser session has no remaining Watch place.
      onHoldsDropped: (ownerId, tabIds) => {
        for (const tabId of tabIds) agentWorkLate?.liveWork.forgetTab(ownerId, tabId);
      },
      hostOrigin: config.canonicalOrigin,
      personal: true,
      cloudComputer: !!config.managedHome,
      profileRequestRunner: async (runId) =>
        (
          await database
            .selectFrom("runAttempts")
            .select("runnerId")
            .where("runId", "=", runId)
            .where("status", "=", "current")
            .executeTakeFirst()
        )?.runnerId ?? null,
      localProfiles,
      eraseLocalProfiles: (runnerId) => runnerBrowsers.resumeDeletions(runnerId),
      passkeys: config.passkeys === true,
      passkeyOwnOrigins: () => [config.canonicalOrigin.origin],
      ...(options.browserActivityClock ? { activityClock: options.browserActivityClock } : {}),
      onHistoryChanged: (ownerId, profileId) =>
        realtime.sendToUsers([ownerId], { type: "host.browser-history-changed", profileId }),
      tabs: tabStore,
      isGuestTabTombstoned: (tabId) => tabs?.isGuestTabTombstoned(tabId) ?? false,
      recordClosedGuestTab: (tabId) => tabs?.recordClosedGuestTab(tabId),
      onTabsChanged: (owner, ids, stateChanged) => {
        tabs?.changed(owner, ids);
        if (stateChanged) announceResources("tab");
      },
      tabPlaces: {
        write: (input) => {
          personalTelemetry?.emitFeature("browser");
          return store.recordRunTabPlace(input);
        },
        notice: (owner, notice) => {
          placePresence.note(owner, notice);
          realtime.sendToUsers([owner], notice);
        },
      },
      onSessionsChanged: (_sessionIds, options) =>
        announceResources(
          ...(options?.placement === false
            ? []
            : (["browser-placement", "browser-availability"] as const)),
          ...(options?.tabs === false ? [] : (["tab"] as const)),
        ),
      onUsageChanged: (credits) => announceBrowserUsage(realtime, credits),
      onProfileArchived: (profileId) => {
        tabs?.removeProfileTabs(profileId);
        agentWorkLate?.profileDeleted(profileId);
        realtime.refreshObservedBrowserUsage();
      },
      onError: (error) => reportBrowserUsageError(error),

      repository: store,
      signer: new BrowserAttachTicketSigner({
        keyId: browserAttachKeyId,
        privateKey: keys.privateKey,
        homeAddresses: () => homeAddresses.current().toJSON(),
      }),
      targetResolver: runnerBrowsers,
      media: mediaHub,
      tabStills,
      readWindowStill: async (ownerId, tabId, have) =>
        nativeMedia?.readStill(ownerId, tabId, have) ?? null,
    });
    closeBrowserSession = (sessionId) => {
      browser.closeAuthSession(sessionId);
      mediaHub.closeAuthSession(sessionId);
    };
    let reportBrowserSignInError: (error: unknown) => void = () => undefined;
    let onAgentRequestClosed: AgentWorkService["requestClosed"] | undefined;
    let logBrowserSourceEvent: (event: string, fields: Record<string, unknown>) => void = () =>
      undefined;
    const passwordSignIns = new PasswordSignInService({
      authority: computerApps,
      resolveVault: async (ownerId, runnerId) => {
        const [runner] = (
          await store.listRunners({ ownerId, ids: [runnerId], includeDeployment: true, limit: 1 })
        ).runners;
        return runner?.id === runnerId &&
          runner.revokedAt === null &&
          computerApps.passwordSignInSupported(runner.id)
          ? { name: runner.name, runnerId: runner.id }
          : null;
      },
      describe: async ({ ownerId, owner }) => ({
        deploymentId: deployment.id,
        deploymentName: config.deploymentName ?? "Opensteer",
        threadTitle:
          (owner.kind === "task"
            ? (await store.getThreadForOwner(owner.threadId, ownerId))?.title
            : (
                await database
                  .selectFrom("agentConnections")
                  .select("label")
                  .where("id", "=", owner.connectionId)
                  .where("userId", "=", ownerId)
                  .executeTakeFirst()
              )?.label) ?? "An agent",
      }),
      onError: (error) => reportBrowserSignInError(error),
      onContinuationReady: () => {
        notifyIntegrationContinuations();
        // The Request settled in an earlier commit. A call held on it waits for this too.
        realtime.wake(syncHead, new Set(["requests"]));
      },
      onDeadlineChanged: () => deadlines?.wake(),
      onPendingBrowserPins: (key, pins) => browser.setRequestPins(key, pins),

      requests: store.requests,
    });
    browser.setLoginLeaseValidator((input) =>
      input.bindingId
        ? passwordSignIns.validateAgentLease({
            ...input,
            bindingId: input.bindingId,
            profileId: input.profileId ?? null,
          })
        : passwordSignIns.validateLease(input),
    );
    const browserSources = new BrowserSourceService({
      onSourcesChanged: () =>
        void commandRequestsForTools?.actions.observeChrome().catch(reportMutationFailure),
      deploymentId: deployment.id,
      browser,
      canonicalOrigin: config.canonicalOrigin.origin,
      appHostSuffix: config.appHostSuffix,
      accountOrigins: homeAddresses.current().accountOrigins,
      extensionDirectory: config.personal?.browserExtensionDirectory ?? null,
      currentRoute: async () => (await personalRemoteAccess?.status())?.route ?? null,
      sign: (bytes) => sign(null, bytes, keys.privateKey).toString("base64url"),
      store: new BrowserSourceStore(database),
      requests: store.requests,
      log: (event, fields) => {
        logBrowserSourceEvent(event, fields);
        if (event === "browser_source.paired" || event === "browser_source.connected") {
          personalTelemetry?.emitFeature("chrome_connect");
        }
      },
      onError: (error) => reportBrowserSignInError(error),
    });
    const savedLogins = new SavedLoginService({
      passwords: passwordSignIns,
      browser,
      // An app has no browser to name its Mac: the Home's own computer's vault serves it.
      appVault: async (ownerId) => {
        let after: RunnerId | undefined;
        do {
          const page = await store.listRunners({
            ownerId,
            includeDeployment: true,
            limit: 100,
            ...(after ? { after } : {}),
          });
          const runner = page.runners.find(
            (runner) =>
              runner.kind === "main" &&
              runner.ownerKind === "deployment" &&
              runner.revokedAt === null &&
              computerApps.passwordSignInSupported(runner.id),
          );
          if (runner) return runner.id;
          after = page.nextCursor ?? undefined;
        } while (after);
        return null;
      },
      lineageScope: async (ownerId, runId) => {
        const { agentConnection } = await store.admitExecution({
          ownerUserId: ownerId,
          subject: { kind: "binding", bindingId: `run:${runId}` },
        });
        return agentConnection
          ? `${agentConnection.agentConnectionId}:${agentConnection.grantRevision}:${runId}`
          : undefined;
      },
      requests: store.requests,
      canonicalOrigin: config.canonicalOrigin.origin,
      appHostSuffix: config.appHostSuffix,
      accountOrigins: homeAddresses.current().accountOrigins,
      currentRoute: async () => (await personalRemoteAccess?.status())?.route ?? null,
      onError: (error) => reportBrowserSignInError(error),
      onLoginSaved: async (offer) => {
        await commands.enqueueThreadInput({
          content: [{ text: passwordsLoginSavedMessage(offer), type: "text" }],
          idempotencyKey: `passwords-login-saved:${offer.id}`,
          policy: "queue",
          requestedBy: offer.ownerId,
          source: { cause: "passwords-login-saved", kind: "platform", sourceRunId: offer.runId },
          threadId: offer.threadId,
        });
      },
      stoppedByPerson: (threadId) => store.latestRunStoppedByPerson(threadId),
    });
    disconnectBrowserSources = () => browserSources.disconnectRouteAdmittedSources();
    // Kept in memory only for this runtime's in-process archive exports, then zeroed on close.
    exportCredentialKey = Buffer.from(credentialKey);
    const readExportCredentialKey = () => {
      if (!exportCredentialKey)
        throw new Error("This Host's credential key is no longer available for export");
      return Buffer.from(exportCredentialKey);
    };
    const commandSecretDigestKey = deriveCommandSecretDigestKey(credentialKey);
    const integrationVault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, credentialKey]]), 1),
    );
    const credentials = new CredentialService({ key: credentialKey, store });
    const pluginAgentStore = new PluginAgentStore(database);
    const pluginStopCoordinator = new PluginStopCoordinator({
      pluginService: () => pluginService,
      pluginExecutions: () => pluginExecutions,
      hasUnfinishedWorkflows: () => hasUnfinishedPluginWorkflows(database),
      isCurrent: (identity) => runnerRegistry?.isCurrentConnection(identity) === true,
      log: { warn: (details, message) => app.log.warn(details, message) },
    });
    const hostingComputerStopped = () => {
      const current = runnerRegistry?.identityForEnvironment(personalConfig.environmentId);
      const hosting =
        current?.runnerKind === "main" ? current.runnerId : pluginStopCoordinator.hostingRunner;
      return hosting !== undefined && !!runnerRegistry?.agentsStoppedSince(hosting);
    };
    const pluginWorkMode = (identity: RunnerIdentity) => {
      if (
        identity.runnerKind !== "main" ||
        !identity.environmentIds.includes(personalConfig.environmentId)
      )
        return;
      pluginStopCoordinator.onHostingRunnerRegistered(identity);
    };
    // A Home without a company asks nothing.
    const workHeld = async () =>
      store.company.current !== null && (await homeWorkWaiting(database)) !== undefined;
    const pluginAuthority = new PluginAuthority({
      access: () => accessAsk,
      named: async (caller, path) => localProviders?.named(caller, path),
      store,
      settings: pluginAgentStore,
      owner: () => personalOwnerId(database),
      beforeAuthorize: () => pluginExecutions?.settled() ?? Promise.resolve(),
      computerStopped: hostingComputerStopped,
      company: store.company,
      workHeld,
    });
    let lastEngineStatus: string | undefined;
    let pluginHomeCalls: PluginHomeCalls | undefined;
    pluginService = new PluginService({
      restorePending,
      databaseUrl: config.databaseUrl,
      releaseVersion: config.webDistribution?.expectedHostVersion,
      ...(config.pluginEngineOldSpaceMb ? { engineOldSpaceMb: config.pluginEngineOldSpaceMb } : {}),
      dataDirectory,
      owner: "personal",
      agentWorkStopped: hostingComputerStopped,
      company: () =>
        companyInEngine(new PluginStore(database), homeAddresses.current(), config.mode),
      refusedPlugins: async () => {
        const settings = store.company.current && (await findPersonalSettings(database));
        return settings ? [...(await refusedPlugins(database, settings.ownerId)).keys()] : [];
      },
      onDiagnostic: (phase, detail) => {
        if (detail) app.log.warn({ phase, detail }, "The plugin engine reported a failure");
      },
      authorize: (input, signal) => {
        // Before the write, so one that ends without its notice leaves nothing kept either.
        if (input.write && input.plugin) pluginExecutions?.dataMayChange(input.plugin);
        return pluginAuthority.authorize(input, signal);
      },
      schedules: {
        admit: async (input, process) => {
          const settings = await findPersonalSettings(database);
          if (!settings) return "decline";
          try {
            return await admitPluginSchedule(database, settings.ownerId, input, process);
          } catch (error) {
            app.log.error(
              { err: error, scheduleRunId: input.id },
              "Scheduled plugin admission failed",
            );
            throw error;
          }
        },
        decided: (runs) => scheduleRequestsDecided(database, runs),
        settled: ({ runId, outcome, answered, reason }) =>
          settlePluginSchedule(database, runId, outcome, answered, reason),
      },
      oauthConfiguration: (linked) =>
        pluginOAuth ? pluginOAuth.configuration(linked) : Promise.resolve({ clients: [] }),
      oauthBroker: (operation, input) => {
        if (!pluginOAuth) throw new Error("Plugin sign-in is unavailable");
        return pluginOAuth.broker(operation, input);
      },
      providers: async (caller) => (await localProviders?.providers(caller)) ?? [],
      homeCall: async (input, signal) => {
        if (!pluginHomeCalls)
          return { ok: false, code: "unavailable", message: "The Home is starting." };
        return pluginHomeCalls.call(await personalOwnerId(database), input, signal);
      },
      dataChanged: async (plugin) => {
        pluginExecutions?.dataMayChange(plugin);
        notices.dataChanged(await personalOwnerId(database), plugin);
      },
      toolsChanged: () => pluginListings?.wake(),
      toolsDropped: async (plugin, at) => pluginListings?.dropped(plugin, at),
      providerCall: async (input, signal, elicit) => {
        if (!localProviders)
          throw new PluginServiceError("unavailable", "Local tools are starting");
        return localProviders.providerCall(input, signal, elicit);
      },
      onResourcesChanged: (categories) => pluginsChanged(undefined, { categories }),
      // What the engine's transactions changed in the Home, published once they commit.
      onHomeCommitted: (commits) => deliverPersonalCommits(database, commits),
      onExecution: (execution) => pluginExecutions?.report(execution),
      purgeAccountData: async (plugins) => {
        await pluginExecutions?.purgeAccountData(await personalOwnerId(database), plugins);
      },
      scrubRemovedWorkspacePlugin: async (plugin) => {
        await pluginExecutions?.scrubRemovedWorkspacePlugin(plugin);
      },
      onState: (state) => {
        const engine = pluginEngineStateView(state);
        const status = JSON.stringify(engine);
        if (status !== lastEngineStatus) {
          lastEngineStatus = status;
          if (state.status === "ready")
            void commandRequestsForTools?.actions.observePlugins().catch(reportMutationFailure);
          announceResources("plugin-engine");
        }
        if (state.status === "restarting" || state.status === "unavailable")
          void pluginExecutions
            ?.recover()
            .catch((error) => app.log.error({ err: error }, "Plugin recovery failed"));
      },
      credentialKey,
      webhookOrigin: async () => {
        if (exposurePolicy.personalRemoteAccess) {
          const status = await personalRemoteAccess?.status();
          return status?.mode === "connect" ? status.route?.document.route.origin : undefined;
        }
        return resolvePublicAddress(config.canonicalOrigin.hostname).then(
          () => config.canonicalOrigin.origin,
          () => undefined,
        );
      },
      origin: config.canonicalOrigin.origin,
      ...options.pluginEngine,
    });
    credentialKey.fill(0);
    await credentials.initialize();
    const integrationAuthAttempts = new DefaultIntegrationAuthAttemptLifecycle({
      store: new IntegrationAuthAttemptStore(database),
      vault: integrationVault,
    });
    const speaksForComputer = async () => {
      const row = await readMainComputer(database);
      const standing = mainComputerStanding(row, new Date());
      if (standing === "ok") return "yes";
      return standing === "waiting-to-confirm" && !row?.pendingCompletionTransferId ? "held" : "no";
    };
    const company = new CompanyService({
      database,
      folder: options.company?.folder ?? new SystemFolder(),
      wire: new CompanyWire({ fetch: options.company?.fetch }),
      vault: integrationVault,
      attempts: integrationAuthAttempts,
      hostInstanceId: deployment.activeHostInstanceId,
      publicOrigin: config.canonicalOrigin.origin,
      version: config.webDistribution?.expectedHostVersion ?? "development",
      // A name nobody chose tells a company's IT nothing: then it is the one the system has, or the
      // address people know a server by, whose system may only be a container's.
      computerName: async () => {
        const given = await readMainComputerName(database);
        if (given) return given;
        return config.exposure === "networked" ? config.canonicalOrigin.host : computerName();
      },
      account: {
        email: (transaction) => store.ownerProfile.accountEmail(transaction),
        refresh: () => ownerProfile.refresh(),
      },
      mainComputer: speaksForComputer,
      admit: () => sealedHome.admit("the company's rules"),
      // The apps read `company` with the settings.
      changed: () => announceResources("settings"),
      workMayStart: () => wakeMainComputerWork(),
      onError: (error) => app.log.warn({ err: error }, "The company's rules could not be followed"),
      ...(options.company?.clock ? { clock: options.company.clock } : {}),
    });
    let wakeMainComputerWork = (): void => undefined;
    // What the company limits and holds is in force before anything below reads it.
    await company.load(Boolean(hasCompany));
    const hostedOAuthBrokerIssuer = config.personalAccountIssuer;
    const hostedOAuthBroker = hostedOAuthBrokerIssuer
      ? {
          broker: new HostedOAuthBrokerClient({
            readSignal: stopping.signal,
            ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
            hostCredential: async () => {
              return (
                (
                  await database
                    .selectFrom("personalRemoteAccountLink")
                    .select("hostCredential")
                    .where("singletonKey", "=", "opensteer-account")
                    .where("state", "=", "active")
                    .executeTakeFirst()
                )?.hostCredential ?? null
              );
            },
            issuer: hostedOAuthBrokerIssuer,
          }),
          deploymentAuthorityDigest: hostedOAuthDeploymentAuthorityDigest({
            activeHostInstanceId: deployment.activeHostInstanceId,
            canonicalOrigin: deployment.canonicalOrigin,
            hostKeyFingerprint,
            id: deployment.id,
          }),
        }
      : undefined;
    const computerOperations = new ComputerOperationStore(database);
    let logComputerLifecycle = (event: string, details: Readonly<Record<string, unknown>>) =>
      console.info(event, details);
    computerViews = new ComputerViewService({
      selfDeviceId: (runnerId) => store.requireSelfDeviceId(runnerId),
      onPhoneView: (status) => app.log.info(status, "Phone owner view command"),
      hub: computerApps,
      rules: (ownerId) => readDeviceRulebook(database, ownerId),
      namedApps: (deviceId) => devices.appResolver.namedApps(deviceId),
      owners: (ids) => store.effectiveDeviceOwners(ids.map((id) => DeviceIdSchema.parse(id))),
      changed: (ownerId, notice) => {
        if (notice.type === "host.computer-view.changed") {
          nativeTabs?.observeView(notice.view);
        } else if (notice.type === "host.computer-view.removed")
          app.log.info(
            {
              machineId: notice.machineId,
              viewId: notice.viewId,
              generation: notice.generation,
              reason: notice.reason,
            },
            "Computer owner view ended",
          );
        realtime.sendToUsers([ownerId], notice);
        tabs?.changed(ownerId);
        announceResources("machine", "tab");
      },
      log: (event, details) => logComputerLifecycle(event, details),
      unavailable: (viewId, generation, reason) =>
        displayStreams?.ownerViewUnavailable(viewId, generation, reason),
      ended: (viewId, generation, reason) => {
        displayStreams?.endOwnerView(viewId, generation, reason);
        nativeMedia?.endOwnerView({ kind: "owner-view", viewId, generation }, reason);
      },
    });
    nativeTabs = new NativeTabTargets({
      views: computerViews,
      rules: (ownerId, db = database) => readDeviceRulebook(db, ownerId),
      resolveApp: async (computer, bundleId) =>
        macAppIdentityOf(
          await devices.appResolver.resolveComputerApp({
            app: bundleId,
            deviceId: DeviceIdSchema.parse(computer),
          }),
        ),
      owns: async (owner, computer, db) =>
        (await store.effectiveDeviceOwners([DeviceIdSchema.parse(computer)], db)).get(
          DeviceIdSchema.parse(computer),
        )?.effectiveOwner === owner,
      connected: (computer) => computerApps.attached(computer),
      queryWindow: (computer, target) =>
        computerApps.resolveWindow(computer, target, { timeoutMs: 10_000 }),
      users: (owner, computer, window) => computerUse!.nativeTargetUsers(owner, computer, window),
      phoneUnavailable: (computer) => computerApps.displayUnavailableReason(computer),
      onWindowStateChanged: (ownerId, computerId, windowId) => {
        nativeMedia?.windowChanged(ownerId, computerId, windowId);
        tabs?.windowChanged(ownerId, windowId);
        announceResources("tab");
      },
    });
    nativeMedia = new NativeMediaProvider({
      media: mediaHub,
      computerApps,
      computerUse,
      computerViews,
      nativeTabs: {
        windowState: async (ownerId, computerId, windowId, windowApp) => {
          await requireDeviceAccess(
            database,
            DeviceIdSchema.parse(computerId),
            "apps",
            computerApps.attached(computerId),
          );
          return requiredService(nativeTabs, "Native tabs").windowState(
            ownerId,
            computerId,
            windowId,
            windowApp,
          );
        },
      },
      tabs: tabStore,
      stills: tabStills,
    });
    tabs = new TabService({
      store: tabStore,
      devices: store,
      pages: browser.pageTabs,
      nativeTargets: nativeTabs,
      deviceNativeTargets: nativeTabs,
      plugins: {
        page: (owner, id, db) =>
          requiredService(pluginTabPages, "Plugins").pageState(owner, id, db),
        pages: (owner, ids, db) =>
          requiredService(pluginTabPages, "Plugins").pageStates(owner, ids, db),
      },
      computer: async (owner, id, db) => {
        const computer = await tabComputer(owner, id, db);
        return {
          ...computer,
          connected:
            (computer.selfRunnerId ? runners.isRunnerConnected(computer.selfRunnerId) : false) ||
            computerApps.attached(id),
        };
      },
      canRead: canReadTab,
      readableWork: (actor, owners, db) => readableTabWork(actor, owners, db),
      readAuthority: tabReadAuthority,
      writeAuthority: tabWriteAuthority,
      computers: async (owner, ids, db, admittedOwner) =>
        new Map(
          [...(await tabComputers(owner, ids, db, admittedOwner))].map(([id, computer]) => {
            return [
              id,
              {
                ...computer,
                connected:
                  (computer.selfRunnerId
                    ? runners.isRunnerConnected(computer.selfRunnerId)
                    : false) || computerApps.attached(id),
              },
            ] as const;
          }),
        ),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      deniedRows: deniedTabRows,
      onError: (error) => reportBrowserUsageError(error),
      // A closed tab is no longer where any connected agent works (late: the sessions come later).
      closed: (ownerId, tabId) => {
        nativeMedia?.tabClosed(ownerId, tabId);
        agentWorkLate?.liveWork.forgetTab(ownerId, tabId);
        placePresence.forgetTab(ownerId, tabId);
      },
    });
    // A connection gaining authority settles Requests targeting the hosting
    // computer and resumes their agents. The reaction is bound once the platform
    // and the continuation outbox exist; both services signal into it from
    // every flow that completes a connection.
    let notifyIntegrationContinuations = (): void => undefined;
    const outputImageStore = new HostOutputImageStore(dataDirectory);
    const files = new AgentHomeFiles({
      agentHome: async () => (await personalExecution()).options.agentHome,
      transport: options.homeFilesTransport ?? {
        relay: runFileRelay,
        requestHomeFile: (runnerId, request, signal, onBound) =>
          requiredService(runnerRegistry, "Runner registry").requestHomeFile(
            runnerId,
            request,
            signal,
            (binding, connectionSignal) => {
              // Each of these carries bytes to or from that computer; `pack` binds its own.
              if (
                "transfer" in request &&
                request.transfer &&
                request.type !== "host.home-files.pack"
              )
                runFileRelay.bind(
                  request.transfer,
                  request.type === "host.home-files.download" ? "PUT" : "GET",
                  binding,
                  connectionSignal,
                );
              onBound?.(binding, connectionSignal);
            },
          ),
      },
    });
    // Plugin pages and a phone interface's screens are stored alike.
    const pagesPart = new PagesPart({ dataDirectory, files });
    const ui = new UiBuildService({
      database,
      dataDirectory,
      files,
      pages: pagesPart,
      // A layout's sidebar tool is read as it is published; plugin calls start later on.
      ownerTools: {
        callTool: (owner, input, signal) => {
          if (!pluginExecutions)
            throw new OpensteerError({ code: "conflict", message: "Plugins are not ready yet." });
          return pluginExecutions.callOwner(owner, input, signal);
        },
      },
      appAddresses: hostAppRealOrigins(config),
      rebuild: async (custom, release, signal) => {
        const { computerId } = await files.options.agentHome();
        if (!runnerRegistry?.isAgentHomeReady(computerId)) return null;
        const reply = await runnerRegistry
          .requestHomeFile(
            computerId,
            { type: "host.home-files.interface", custom, release },
            signal,
          )
          .catch((error: unknown) => {
            signal.throwIfAborted();
            if (
              error instanceof OpensteerError &&
              (error.code === "runner_offline" || error.code === "folder_unavailable")
            )
              return null;
            return { ok: false } as const;
          });
        if (
          !reply ||
          !runnerRegistry.isAgentHomeReady(computerId) ||
          (await files.options.agentHome()).computerId !== computerId
        )
          return null;
        if (reply.ok && reply.data?.kind === "interface") return reply.data;
        return { kind: "interface", reason: "The main computer couldn’t rebuild the interface." };
      },
      ...(options.uiRelease ? { release: options.uiRelease } : {}),
      restorePending,
    });
    uiBuilds = ui;
    deferStartupTask("Interface build cleanup", () => ui.cleanup());
    let harnessAuthenticationCoordinator: HarnessAuthenticationCoordinator | undefined;
    // A Runner can register before the Fastify instance that owns the log
    // exists, so the boot window gets a real sink rather than a discard. It is
    // replaced by the Host's own logger once there is one.
    let reportHarnessAuthenticationNudgeError: (
      environmentId: EnvironmentId,
      error: unknown,
    ) => void = (environmentId, error) => {
      console.warn(
        "Harness authentication could not be resumed after Runner registration",
        environmentId,
        error,
      );
    };
    let reportUsageLimitInspectionError: (environmentId: EnvironmentId, error: unknown) => void = (
      environmentId,
      error,
    ) => {
      console.warn(
        "Harness catalogs could not be re-read after a usage limit",
        environmentId,
        error,
      );
    };
    let reportDuplicateRunUsage: (runId: RunId) => void = (runId) => {
      console.warn("Run usage was already recorded; the later statement was dropped", runId);
    };
    let reportHarnessCatalogConvergenceError = (error: unknown): void => {
      console.warn("AI model catalogs could not be refreshed", error);
    };
    let reportHarnessCatalogInvalidationError: (
      harnessInstanceId: string,
      error: unknown,
    ) => void = (harnessInstanceId, error) => {
      console.warn(
        "Harness catalog could not be recaptured after preparation",
        harnessInstanceId,
        error,
      );
    };
    let reportWatchReconciliationError: (environmentId: EnvironmentId, error: unknown) => void = (
      environmentId,
      error,
    ) => {
      console.warn("Watch reconciliation failed", environmentId, error);
    };
    let reportAssignmentReturnError: (assignmentId: AssignmentId, error: unknown) => void = (
      assignmentId,
      error,
    ) => {
      console.warn("Task result could not be returned yet", assignmentId, error);
    };
    let reportShellError: (error: unknown) => void = (error) => {
      console.warn("Machine access notification failed", error);
    };
    let reportShellAuditError: (sessionId: ShellSessionId, error: unknown) => void = (
      sessionId,
      error,
    ) => {
      console.warn("Machine access audit could not be recorded", sessionId, error);
    };
    let reportShellControlError: (runnerId: RunnerId, error: unknown) => void = (
      runnerId,
      error,
    ) => {
      console.warn("Machine access control stream failed", runnerId, error);
    };
    let notifyAutomationFailures = (): void => undefined;
    let reportNotification: (level: "error" | "warn", failure: object) => void = (
      level,
      failure,
    ) => {
      console[level]("Notification publication dropped", failure);
    };
    let shellHub: ShellHub | undefined;
    // Every Host decides its notifications and sends them to its people's open
    // clients. Push to phones exists only where there is an Account to publish
    // through: a Home whose owner has linked one.
    const personalAccountIssuer = config.personalAccountIssuer;
    const notificationTarget: (() => Promise<NotificationPublicationTarget | null>) | undefined =
      personalAccount && personalAccountIssuer
        ? async () => {
            const link = await database
              .selectFrom("personalRemoteAccountLink")
              .select(["hostCredential", "issuer"])
              .where("singletonKey", "=", "opensteer-account")
              .where("state", "=", "active")
              .where("issuer", "=", personalAccountIssuer.origin)
              .executeTakeFirst();
            return link
              ? {
                  controlApiOrigin: new URL(link.issuer),
                  hostCredential: link.hostCredential,
                }
              : null;
          }
        : undefined;
    const notifications = new NotificationStore(
      database,
      options.notificationTiming?.now ? { now: options.notificationTiming.now } : {},
    );
    const notificationIssuer = personalAccountIssuer;
    const notificationPreviews =
      notificationTarget && notificationIssuer
        ? new NotificationPreviewService({
            issuer: notificationIssuer.origin,
            store: new NotificationPreviewKeyStore(database),
            vault: integrationVault,
            onError: (code) => console.warn(code),
          })
        : undefined;
    // Recovery below can publish before the authority publisher exists.
    let resolveNotificationAuthority!: () => void;
    const notificationAuthorityReady = new Promise<void>((resolve) => {
      resolveNotificationAuthority = resolve;
    });
    notificationDispatcher = new NotificationDispatcher({
      ...options.notificationTiming,
      ...(notificationTarget
        ? {
            client: new NotificationPublicationClient({
              deploymentId: deployment.id,
              ...(options.accountDirectoryFetch ? { fetch: options.accountDirectoryFetch } : {}),
              hostInstanceId: deployment.activeHostInstanceId,
              target: notificationTarget,
              ...(notificationPreviews ? { previews: notificationPreviews } : {}),
            }),
          }
        : {}),
      onLive: ({ userId, view }) =>
        realtime.sendToUsers([userId], { notification: view, type: "host.notification" }),
      onError: (failure) => reportNotification("error", failure),
      onWarning: (failure) => reportNotification("warn", failure),
      // A connected agent's alert reached an outcome: its Disconnect can settle (A5).
      onAttemptSettled: () => connectionMaintenance?.wake(),
      ready: notificationAuthorityReady,
      store: notifications,
    });
    let reportComputerUseTeardownError = (runId: RunId, error: unknown): void => {
      console.warn("Run computer-use teardown failed", { runId }, error);
    };
    let idleCompactionService: IdleCompactionService | undefined;
    let usageLimitRecoveryService: UsageLimitRecoveryService | undefined;
    const dispatchedRunCapabilities = new Map<
      RunId,
      { readonly bindingGeneration: number; readonly capabilities: RunToolCapabilities }
    >();
    const forgetDispatchedRunCapabilities = (runId: RunId, bindingGeneration: number) => {
      if (dispatchedRunCapabilities.get(runId)?.bindingGeneration === bindingGeneration)
        dispatchedRunCapabilities.delete(runId);
    };
    const endGrants: Parameters<OpensteerStore["onRunGrantsRevoked"]>[0] = (grants) => {
      browser.endRevokedRunActors(grants);
      computerUse?.endGrantSessions(grants);
      for (const grant of grants) {
        forgetDispatchedRunCapabilities(grant.runId, grant.bindingGeneration);
        devices.endComputerGeneration(grant.runId, grant.bindingGeneration);
        void drainLegacyRunCdp(browser, grant.runId, grant.bindingGeneration).catch(
          reportMutationFailure,
        );
      }
      void shellHub?.endGrantSessions(grants, "run-ended").catch(reportMutationFailure);
    };
    store.onRunGrantsRevoked(endGrants);
    // Delegation returns are a durable outbox: a commit wakes the drain, and a
    // return that failed or waits behind a full parent inbox is retried with
    // backoff rather than waiting for the next commit or a Host restart.
    assignmentReturns = new DeadlineDrain({
      ...(options.executionClock ? { clock: options.executionClock } : {}),
      onError: reportMutationFailure,
      drain: () =>
        assignmentReturnPass(
          (limit) => store.drainPendingAssignmentReturns(limit),
          (assignmentId, error) => reportAssignmentReturnError(assignmentId, error),
        ),
    });
    store.onAssignmentReturnReady(() => assignmentReturns?.wake());
    store.onPersonMessageReady((message) => notificationDispatcher?.dispatch(message));
    finishLoop = new DeadlineDrain({
      onError: reportMutationFailure,
      ...(options.executionClock ? { clock: options.executionClock } : {}),
      drain: createRunFinishDrain(database, links, {
        now: executionNow,
        onError: reportMutationFailure,
      }),
    });
    browserTabsChanged = (tabIds) => browser.shadowTabsChanged(tabIds);
    react = (reaction) => {
      followingWork?.observe(reaction);
      const runs = shadowRunsTouched(reaction);
      if (runs !== undefined) browser.shadowRunsChanged(runs);
      switch (reaction.type) {
        case "harnessCatalogRecorded": {
          const { environmentId, exhaustedUsage, harnessInstanceId, status, inspectedAt } =
            reaction;
          companyAccounts?.observe(harnessInstanceId, status);
          // Every accepted capture, including a manual refresh, has already
          // reconciled its evidence with any provider refusal in the store. The account's own
          // warning settles first, so an agent told its sign-in is done reads the account clear.
          void (async () => {
            if (status === "ready" && store.requests.mayNeedHomeAuth(harnessInstanceId))
              await settleAccountRequests(harnessInstanceId, {
                inspectedAt: new Date(inspectedAt),
              }).catch(reportMutationFailure);
            if (exhaustedUsage)
              await backfillUsageLimitResetAt(store.database, {
                environmentId,
                harnessInstanceId,
                usage: exhaustedUsage,
              }).catch((error: unknown) => reportUsageLimitInspectionError(environmentId, error));
            await commandRequestsForTools?.actions.observeAccounts(harnessInstanceId);
          })().catch(reportMutationFailure);
          // What waits for this sign-in asks for it once it is on record.
          if (status === "authentication-required") wakeExecutionCoordinator();
          break;
        }
        case "usageLimitRecoveryChanged":
          void usageLimitRecoveryService?.reconcile();
          break;
        case "idleCompactionChanged":
          void idleCompactionService?.reconcile().catch(reportMutationFailure);
          break;
        case "backgroundWorkStopped":
          if (runnerRegistry)
            void sendBackgroundWorkStops(database, runnerRegistry, undefined, reaction.left).catch(
              reportMutationFailure,
            );
          break;
        case "keptServicesStopped":
          if (runnerRegistry)
            void sendServiceStops(database, runnerRegistry, reaction.environmentId).catch(
              reportMutationFailure,
            );
          break;
        case "deadlinesChanged":
          deadlines?.wake();
          break;
        case "channelDeliveriesChanged":
          channelService?.wakeDeliveries();
          break;
        case "executionCommandsChanged":
          wakeExecutionCoordinator();
          break;
        case "executionDeadlinesChanged":
          executionLeaseLoop?.wake();
          break;
        case "continuationsChanged":
          notifyIntegrationContinuations();
          break;
        case "automationFailuresChanged":
          notifyAutomationFailures();
          break;
        case "triggerSchedulesChanged":
          wakeTriggerSchedules?.();
          break;
        case "triggerPaused":
          void firingInterrupts?.wake();
          break;
        case "watchesChanged":
          watchService?.changed(reaction.environmentId);
          break;
        case "pluginBindingChanged":
          // A replaced binding's cleanup is driven now, and the owner's connections are reread.
          realtime.publishConnectionsChanged(reaction.ownerUserId);
          connectionMaintenance?.wake();
          break;
        case "agentGrantChanged":
          browser.forgetCookieConsents();
          pluginListings?.wake();
          break;
        case "pluginPageChanged":
          pluginsChanged(reaction.ownerUserId, {
            pluginIds: [reaction.pluginId],
            viewPluginIds: [reaction.pluginId],
          });
          break;
        case "runnerRevoked":
          // Whoever removed it, and whether it was connected or not.
          temporaryComputers.forget(reaction.runnerId);
          savedLogins.forgetVault(reaction.runnerId);
          void runnerRegistry?.revoke(reaction.runnerId).catch(reportMutationFailure);
          void endLostBackgroundWork(database, reaction.runnerId, null).catch(
            reportMutationFailure,
          );
          void forgetServices(database, reaction.runnerId).catch(reportMutationFailure);
          break;
        case "agentAccess":
        case "deviceConnected":
          notificationDispatcher?.dispatch(reaction);
          break;
        case "grantsRevoked":
          endGrants(reaction.grants);
          realtime.wake(
            syncHead,
            new Set(["authority", ...reaction.grants.map(({ runId }) => runAuthorityScope(runId))]),
          );
          break;
        case "requestChanged":
          taskQuestions?.requestChanged(reaction);
          passwordSignIns.requestChanged(reaction);
          if (reaction.status !== "pending") onAgentRequestClosed?.(reaction.requestId);
          pluginExecutions?.observe(reaction);
          notificationDispatcher?.dispatch(reaction);
          notices.notify({ requestId: reaction.requestId });
          void store.requests
            .get(reaction.requestId)
            .then((request) => {
              if (!request) return;
              browser.observeRequest(request);
              // A connected agent's own ask: its readers reread its asks (`host.agent-live`).
              if (request.originatingConnectionId)
                agentWorkLate?.requestChanged(request.requestedBy, request.originatingConnectionId);
            })
            .catch(reportMutationFailure);
          if (reaction.status !== "pending") notifyIntegrationContinuations();
          break;
        case "runChanged":
          pluginExecutions?.observe(reaction);
          if (reaction.transition === "restarted") wakeExecutionCoordinator();
          if (reaction.transition === "background") notifyIntegrationContinuations();
          if (
            reaction.transition === "background" ||
            reaction.transition === "foreground" ||
            reaction.transition === "restarted"
          )
            executionLeaseLoop?.wake();
          if (reaction.transition === "finishing") {
            finishLoop?.wake();
            executionLeaseLoop?.wake();
          }
          if (reaction.transition === "usage-limit") {
            void usageLimitRecoveryService?.reconcile();
          }
          if (reaction.transition === "usage-limit" && runnerRegistry) {
            void inspectHarnessCatalogsAfterUsageLimit({
              catalogs: harnessCatalogs,
              environmentId: reaction.environmentId,
              failureCode: harnessUsageLimitFailureCode,
              harnessInstanceId: reaction.harnessInstanceId,
              runners: runnerRegistry,
              signal: AbortSignal.timeout(30_000),
            }).catch((error: unknown) =>
              reportUsageLimitInspectionError(reaction.environmentId, error),
            );
          }
          break;
        case "runFinished":
          pluginExecutions?.observe(reaction);
          companyAccounts?.workEnded();
          if (reaction.bindingGeneration !== null) {
            forgetDispatchedRunCapabilities(reaction.runId, reaction.bindingGeneration);
            runnerRegistry?.retireRunBinding(reaction.runId, reaction.bindingGeneration);
          }
          wakeExecutionCoordinator();
          executionLeaseLoop?.wake();
          liveText.finish(reaction, syncHead);
          realtime.wake(syncHead, new Set(["authority", runAuthorityScope(reaction.runId)]));
          if (reaction.attemptOnly) break;
          if (personalTelemetry?.hasListeners()) {
            void emitRunFinishedTelemetry(
              database,
              personalTelemetry,
              reaction.runId,
              reaction.outcome,
            ).catch(() => undefined);
          }
          notificationDispatcher?.dispatch(reaction);
          void toolActivity
            .finalize(reaction.runId)
            .catch((error) => reportComputerUseTeardownError(reaction.runId, error));
          computerUse?.closeForRun(reaction.runId);
          agentToolsLate?.endRun(reaction.runId);
          tabs?.changed();
          void devices
            .endComputerRun(reaction.runId)
            .catch((error) => reportComputerUseTeardownError(reaction.runId, error));
          void browser
            .detachAgentSessionsForBinding(`run:${reaction.runId}`)
            .catch(reportMutationFailure);
          void shellHub?.endRunSessions(reaction.runId, "run-ended").catch(reportMutationFailure);
          if (reaction.outcome === "completed")
            void idleCompactionService?.arm(reaction.threadId).catch(reportMutationFailure);
          void store.requests.withdrawEndedWaits().catch(reportMutationFailure);
          notifyIntegrationContinuations();
          break;
        case "nodeProgressPlacement":
          liveText.placeNode(reaction, syncHead);
          break;
        case "runLiveClosed":
          liveText.finish(reaction, syncHead);
          break;
        case "liveClosed":
          liveText.closeItem(reaction);
          break;
      }
    };
    const longRequestHold = async (runId: RunId): Promise<boolean> => {
      const run = await database
        .selectFrom("runs")
        .innerJoin("harnessInstances", "harnessInstances.id", "runs.harnessInstanceId")
        .select(["runs.environmentId", "harnessInstances.driverKind"])
        .where("runs.id", "=", runId)
        .executeTakeFirst();
      return (
        !!run &&
        requiredService(runnerRegistry, "Runner registry").supportsLongRequestHold(
          run.environmentId,
          run.driverKind,
        )
      );
    };
    const isRunnerConnected = (runnerId: RunnerId) =>
      requiredService(runnerRegistry, "Runner registry").isRunnerConnected(runnerId);
    const onConnectionsChanged = () => {
      void computerViews
        ?.revalidate()
        .catch((error: unknown) => reportComputerUseSweepError(error));
      void deviceAskReconciler?.reconcilePendingDevices().catch(reportMutationFailure);
      realtime.broadcast({ type: "host.connections-changed" });
      tabs?.changed();
      announceResources("machine", "tab");
      channelService?.syncRuntimes();
      // A bridge whose source is gone ends. A temporary loss of access pauses it.
      connectionMaintenance?.wake();
    };
    const runCapabilityTokens = options.runCapabilityNow
      ? new SignedTokenService(
          keys,
          {
            deploymentId: deployment.id,
            hostInstanceId: deployment.activeHostInstanceId,
          },
          options.runCapabilityNow,
        )
      : tokens;
    const runCapabilityLifetime = options.runCapabilityLifetimeSeconds
      ? { lifetimeSeconds: options.runCapabilityLifetimeSeconds }
      : {};
    const runnerActivity = (runnerId: RunnerId) => ({
      asleep: runnerRegistry?.isRunnerAsleep(runnerId) ?? false,
      stopped: !!runnerRegistry?.agentsStoppedSince(runnerId),
    });
    const computerWakes = new ComputerWakes({
      runners: { wakesForWork: (runnerId) => runnerRegistry?.wakesForWork(runnerId) === true },
      ask: async (runnerId, ownerId, until) =>
        (await managedWorkspace?.wakeUntil(runnerId, ownerId, until)) ?? "refused",
      name: async (runnerId) =>
        (await store.getMachineAccessTarget(runnerId))?.name ?? "The computer",
    });
    const agentHomeFolder = async () => (await personalExecution()).options.agentHome;
    const pluginStore = new PluginStore(database);
    const pluginServerStore = new PluginServerStore(database);
    const packageDirectory = resolve(dataDirectory, "plugins", "data", "packages");
    const companySkills = new CompanySkills({
      company: store.company,
      packageDirectory: resolve(dataDirectory, "plugins", "data", "company-packages"),
      onError: reportMutationFailure,
    });
    if (hasCompany || store.company.current)
      void companySkills.start().catch(reportMutationFailure);
    const sources = new ServerSources({
      snapshotDirectory: packageDirectory,
      companyPackage: (digest) => companySkills.directoryOf(digest),
      runner: { tokens },
      canFetchSnapshot: (claims) => servers.canFetchSnapshot(claims),
      sync: {
        isCurrent: ({ runnerId, bootId, connectionId }) => {
          const live = runnerRegistry?.pluginSyncIdentity(runnerId);
          return live?.bootId === bootId && live.connectionId === connectionId;
        },
        versions: async () => [...(await currentPluginVersions()), ...companySkills.recent],
      },
      packages: pluginStore,
    });
    serverSources = sources;
    // The Runner registry is made after the servers it serves; nothing asks before it exists.
    const pluginTunnel = new PluginTunnel(
      {
        appConnection: (computerId) => runnerRegistry?.appConnection(computerId),
        requestApp: (...input) =>
          requiredService(runnerRegistry, "Runner registry").requestApp(...input),
        syncApps: (...input) =>
          requiredService(runnerRegistry, "Runner registry").syncApps(...input),
      },
      (spec) => sources.packageSource(spec),
    );
    let pluginPublisher: PluginPublisher | undefined;
    const servers = new ServerPart({
      store: pluginServerStore,
      sources,
      tunnels: pluginTunnel,
      computer: computerApps,
      vault: integrationVault,
      notices,
      agentHome: agentHomeFolder,
      files: async () => files,
      runnerForDevice: (deviceId) => store.requireDeviceSelfRunnerId(deviceId),
      deviceId: (runnerId) => store.requireSelfDeviceId(runnerId),
      runnerActivity,
      look: (runnerId) => runnerRegistry?.lookAtDevices(runnerId, { force: true }),
      // The iMessage channel goes to the version its Mac is on.
      tookOver: () => channelService?.syncRuntimes(),
      outdated: () => pluginUpdates?.check(),
      reconciled: () =>
        void (async () => {
          if (restorePending()) return;
          const owner = await personalDeploymentOwner(database);
          if (owner) await pluginPublisher?.finishRemovals(owner);
        })().catch((error: unknown) => app.log.warn({ err: error }, "Plugin follow-up failed")),
      restorePending,
    });
    serverPart = servers;
    const devices = new DeviceService({
      database,
      operations: computerOperations,
      builtins,
      ...(options.replWorkerEntry
        ? { computerReplTime: { workerEntry: options.replWorkerEntry } }
        : {}),
      deviceLink: (id) => `${linkOrigin()}/settings/devices/${id}`,
      computerDriver: (id, definitionId) => deviceDrivers.resolve(id, definitionId),
      runnerSleeping: (id) => runnerRegistry?.isRunnerSleeping(id) ?? false,
      onDeviceTargetAcquired: (target) => tabs!.acquired(target),
      onDeviceInputAccessWithdrawn: (id) => displayStreams?.withdrawOwnerInput(id),
      computerApps,
      computerUse,
      nativeTabs,
      tabs,
      onTabUsed: (claims, tabId, title, target) => {
        browser.beginRunTabPlace(
          claims.runId,
          claims.bindingGeneration,
        )({ tabId, title, site: null });
        computerUse?.placeTabBound({
          runId: claims.runId,
          bindingGeneration: claims.bindingGeneration,
          deviceId: target.deviceId,
          windowId: target.windowId,
          tabId,
          title,
        });
      },
      nativeTabTarget: async (owner, id) => {
        const row = await tabStore.get(owner, id);
        if (!row || (row.kind !== "window" && row.kind !== "phone"))
          throw new OpensteerError({ code: "not_found", message: "Tab not found." });
        return row.kind === "window"
          ? {
              kind: "window",
              computerId: row.computerId,
              windowId: row.windowId!,
              app: row.windowApp!,
              tabGeneration: row.generation,
            }
          : {
              kind: "phone",
              computerId: row.computerId,
              driverGeneration: (await computerApps.captureRoute(row.computerId))?.generation,
              tabGeneration: row.generation,
            };
      },
      definitions: deviceDefinitions,
      isRunnerConnected,
      servers,
      // The engine a Thread runs on and the model it runs decide together
      // whether a tool result's picture is a block they render or a sentence
      // saying the picture is unavailable here. Both are read from the
      // Runner's own declarations: the driver's capability and the catalog
      // descriptor the Thread's selection names.
      computerToolEnabled: (context) => {
        const identity = runnerRegistry?.identityForRunner(context.runnerId);
        const agents = identity?.modules.agents;
        return (
          identity?.bootId === context.runnerBootId &&
          !!agents &&
          "computerTool" in agents &&
          agents.computerTool === 1
        );
      },
      computerUseVersion: (runnerId) => {
        const integrations = runnerRegistry?.identityForRunner(runnerId)?.modules.integrations;
        return integrations &&
          "computerUseVersion" in integrations &&
          integrations.computerUseVersion === 2
          ? 2
          : undefined;
      },
      mcpImageContent: async ({ ownerUserId, runId, threadId }) => {
        if (!(await store.getThreadForOwner(threadId, ownerUserId))) return false;
        // The Run's own engine and model read the image, whatever its task chose since.
        const run = await database
          .selectFrom("runs")
          .select(["environmentId", "harnessInstanceId", "modelSelection"])
          .where("id", "=", runId)
          .where("threadId", "=", threadId)
          .executeTakeFirst();
        if (!run) return false;
        const harness = await store.getHarnessInstance(run.harnessInstanceId);
        if (harness?.enabled !== true) return false;
        return requiredService(runnerRegistry, "Runner registry").rendersMcpImagesForModel({
          driverKind: harness.driverKind,
          environmentId: run.environmentId,
          harnessInstanceId: run.harnessInstanceId,
          modelSelection: run.modelSelection,
        });
      },
      onInputAccessWithdrawn: (runnerId) => displayStreams?.withdrawOwnerInput(runnerId),
      onConnectionsChanged,
      onPluginNarrowed: async (owner, id) => {
        await pluginExecutions?.cancelPlugin(owner, deviceFeatureProviderId(id), "off");
      },
    });
    await browser.initialize(!!initialPlacement);
    let runnersRegistry: RunnerRegistry | undefined;
    const enableBrowserExits = () => {
      if (hostedAccount?.deviceExit && hostedHome && !hostedHome.exits && runnersRegistry)
        hostedHome.exits = new BrowserExits(
          hostedAccount,
          hostedHome.main.catalog,
          runnersRegistry,
          () => resourceRevisions.bump("machine", "browser-placement"),
        );
    };
    /**
     * Makes the Home's cloud browsers those of this answer. None disappears by itself: one the
     * Account does not name stays with its tabs, marked, until the person deletes it, here or in
     * another app of theirs (`deleteErasedProfiles`). Only a profile nothing was ever in goes
     * silently. One the person deleted never comes back, whatever is named.
     * Answers whether anything changed.
     */
    const bindBrowsers = async (
      runnerId: RunnerId | undefined,
      placement: HostedPlacement | undefined,
    ) => {
      if (!hostedAccount || hostClosing || !placement || !runnerId) return false;
      const settings = await findPersonalSettings(database);
      if (!settings || settings.agentHome.computerId !== runnerId) return false;
      const { confirmed, earlier = false } = placement;
      // Without an answer, what is known holds. What was saved is for a Home that has just started.
      if (!confirmed && hostedHome?.runs(runnerId)) return false;
      const { ownerId } = settings;
      const saved = await database
        .selectFrom("browserProfiles")
        .select("hostedBrowserId")
        .where("ownerId", "=", ownerId)
        .where("homeRunnerId", "=", runnerId)
        .where("hostedBrowserId", "is not", null)
        .where("archivedAt", "is", null)
        .orderBy("createdAt")
        .orderBy("id")
        .execute();
      const known = new Set(saved.map((row) => row.hostedBrowserId!));
      const named = new Set(placement.browsers.map(({ browserId }) => browserId));
      const unnamed = confirmed ? [...known].filter((browserId) => !named.has(browserId)) : [];
      // Everything is made ready first and then told to the Home at once: no road into a browser
      // sees half an answer.
      const ready: {
        catalog: HostedCatalog;
        colour?: number | undefined;
        main?: boolean;
        missing?: "unlisted" | "erased";
      }[] = [];
      const make = async (
        { browserId, name, colour }: Pick<PlacedBrowser, "browserId" | "name" | "colour">,
        state: Omit<(typeof ready)[number], "catalog" | "colour">,
      ) => {
        const catalog =
          hostedHome?.ofBrowser(browserId)?.catalog ??
          (await HostedCatalog.create(
            store,
            browserId,
            ownerId,
            runnerId,
            [personalConfig.environmentId],
            (ids, closed, person) => {
              browser.hostedPagesClosed(browserId, closed, person);
              tabs?.changed(ownerId, ids);
            },
            name,
          ));
        if (catalog) ready.push({ catalog, colour, ...state });
        return catalog;
      };
      for (const { erased, main, ...placed } of placement.browsers)
        if (!erased || known.has(placed.browserId))
          await make(placed, { main, ...(erased ? { missing: "erased" as const } : {}) });
      const answered = ready.some(({ main }) => main);
      const empty: string[] = [];
      for (const browserId of unnamed) {
        // Every further browser was explicitly named, even when its name matches a default.
        if (
          answered &&
          !browserId.startsWith(furtherBrowserMark) &&
          (await store.putAwayEmptyHostedBrowserProfile({
            browserId,
            ownerId,
            givenNames: [hostedProfileName, mainBrowserName],
          }))
        ) {
          await store.failActiveBrowserSessions("hosted:" + browserId);
          empty.push(browserId);
        } else await make({ browserId }, { missing: "unlisted" });
      }
      // From here on nothing waits. The person may have deleted one until now; one they delete
      // later is let go of by the deletion.
      const browsers = ready.filter(
        ({ catalog }) => !browser.deletedProfiles.has(catalog.profileId),
      );
      const before = hostedHome && JSON.stringify(hostedHome.placement);
      const old = hostedHome?.runs(runnerId) ? hostedHome : undefined;
      // Without the Account's main one, because the person deleted it, what was here stays in front.
      const main =
        browsers.find((one) => one.main)?.catalog ?? old?.main.catalog ?? browsers[0]?.catalog;
      if (!main) return false;
      if (!old) {
        hostedHome?.close();
        hostedHome = new HostedHome(main, hostedAccount);
        hostedHome.onRefused = (person) => {
          if (person) questions?.now();
          questions?.want();
        };
        hostedHome.refresh = async () => questions?.fresh();
        hostedHome.refreshSoon = () => {
          if (hostedHome?.room !== undefined) questions?.want();
        };
      } else if (old.main.catalog !== main) {
        // The exit is a setting of the main browser.
        old.exits?.close();
        delete old.exits;
      }
      const home = hostedHome!;
      home.earlier = earlier;
      home.room = placement.room;
      home.keep(main, true);
      let profilesChanged = false;
      for (const { catalog, colour, missing } of browsers) {
        const one = home.keep(catalog);
        if (one.colour !== colour) {
          one.colour = colour;
          profilesChanged = true;
        }
        // What was erased stays so, also when the Account no longer speaks of it.
        const wasErased = one.missing === "erased";
        if (missing !== "unlisted" || !wasErased) one.missing = missing;
        if (wasErased !== (one.missing === "erased")) profilesChanged = true;
      }
      for (const browserId of empty) home.drop(browserId);
      browser.hosted = home;
      enableBrowserExits();
      const changed = JSON.stringify(home.placement) !== before;
      if (runnersRegistry && changed)
        announceResources("browser-home", "browser-placement", "browser-availability", "tab");
      if (profilesChanged) announceResources("browser-profile");
      return changed || profilesChanged;
    };
    /**
     * Tells the Account what the person did here since it last answered: the names they gave and the
     * browsers whose profiles they deleted. Either change can affect other names, so ask for
     * the new list after a confirmed write. Keep the usual delay when the answer was lost.
     */
    const tellAccount = async (home: HostedHome, { browsers }: HostedPlacement) => {
      const { ownerId } = home.main.catalog;
      let settled = true;
      for (const { browserId, erased, name: listed } of browsers) {
        if (erased) continue;
        const one = { browserId, ownerId, givenName: hostedProfileName };
        const joined = await store.joinHostedBrowserName({ ...one, listed });
        if (!joined) continue;
        const { name, tell } = joined;
        const browser = home.ofBrowser(browserId);
        if (browser) browser.catalog.profileName = name;
        if (!tell) continue;
        settled = false;
        if (await home.name(browserId, name).catch(() => false)) {
          await store.heardHostedBrowserName({ browserId, ownerId, name });
          questions?.now();
        }
      }
      for (const browserId of await store.listHostedBrowserErasures(ownerId)) {
        const state = await home.erase(browserId).catch(() => "erasing" as const);
        if (state === "erasing") {
          settled = false;
          continue;
        }
        await store.settleHostedBrowserErasure({
          browserId,
          // An Account that knows no such browser cannot say that it is erased.
          state: state === "erased" ? "deleted" : "unconfirmed",
        });
        if (state === "erased") {
          settled = false;
          questions?.now();
        }
      }
      return settled;
    };
    await bindBrowsers(initialMain, initialPlacement);
    if (hostedAccount) {
      questions = new PlacementQuestions(async () => {
        const runnerId = await readManagedMainRunner();
        if (!runnerId) return;
        const placement = await hostedAccount.placement(runnerId, stopping.signal);
        // The computer may have changed while the Account answered.
        if (hostClosing || (await readManagedMainRunner()) !== runnerId)
          return { changed: true, settled: false };
        const changed = await bindBrowsers(runnerId, placement);
        if (!placement?.confirmed || !hostedHome?.runs(runnerId))
          return { changed, settled: false };
        const gone = await browser.deleteErasedProfiles(placement.browsers);
        const told = placement.room === undefined || (await tellAccount(hostedHome, placement));
        return {
          changed,
          settled:
            gone && told && hostedHome.main.catalog.browserId === placement.browsers[0]?.browserId,
        };
      });
      if (initialMain) questions.asked();
      // One that makes and erases browsers may have something to hear from before this start.
      if (!initialPlacement?.confirmed || initialPlacement.room !== undefined) questions.want();
    }
    await passwordSignIns.sweepAfterRestart();
    await toolActivity.finalize();
    // A stage a dead Host left behind is cleared before anything publishes or starts.
    await servers.recover();
    localProviders = new HostProviders({
      runFiles: {
        relay: runFileRelay,
        request: (runnerId, request, signal) =>
          requiredService(runnerRegistry, "Runner registry").requestRunFile(
            runnerId,
            request,
            signal,
          ),
        runFiles: (runnerId) => {
          const agents = runnerRegistry?.identityForRunner(runnerId)?.modules.agents;
          return !!agents && "runFiles" in agents && agents.runFiles === 1;
        },
      },
      devices,
      servers,
      serverStore: pluginServerStore,
      plugins: pluginStore,
      authority: pluginAuthority,
      needAsk: () => deviceNeedAsk,
      wakes: computerWakes,
    });
    const providerNames = localProviders;
    pluginExecutions = new PluginExecutions({
      localServerTool: (...input) => providerNames.ownerServerTool(...input),
      localName: (context, plugin) => providerNames.name(context, plugin),
      service: pluginService,
      store,
      records: pluginAgentStore,
      authority: pluginAuthority,
      onError: (error) => app.log.error({ err: error }, "Plugin execution failed"),
    });
    await pluginExecutions.recover();
    await computerOperations.finalize();
    await sources.upgradePackages();
    await store.recoverThreadWorkQueues();
    await store.restartExecutionLeases(new Date(executionNow() + config.executionLeaseMs));
    finishLoop.start();
    await finishLoop.settled();
    // Runs outlive a Host restart on their leases and continue when their
    // Runners attach again; only the controls the last Host left in flight
    // need settling before this one dispatches anything.
    await store.recoverCommandsAfterHostRestart();
    // No shell session survives a Host epoch, and this runs long before the
    // routes exist: a row left open by the previous Host would otherwise hold
    // capacity for a session whose sockets went with that process.
    await store.endAllOpenShellSessions("host-shutdown");
    let dispatchingRunIds = (): readonly RunId[] => [];
    let watchService: WatchService | undefined;
    let firingInterrupts: FiringInterruptLoop | undefined;
    const registeringRunners = new Set<string>();
    const catalogResetCompleted = new Set<string>();
    displayStreams = new DisplayStreamHub({
      nativeCaptures: nativeMedia,
      onState: (runnerId, streamId, state) =>
        app.log.info({ runnerId, streamId, ...state }, "Phone display state changed"),
      log: (event, details) => logComputerLifecycle(event, details),
      authenticator: runnerAuthenticator,
      computerApps,
      computerUse,
      computerViews,
      admitInput: () => sealedHome.admit("a display viewer's input"),
    });
    // The browser and messaging computers a Deployment supervises are
    // enrolled the same way any other machine is; the operator
    // minted their one-use tokens ahead of starting them.
    // A networked Home has no desktop to read `/v1/local-bootstrap`, so its
    // operator hands the hosting Runner's token to both processes. Once that
    // Main has enrolled, a token left in place, or replaced, is simply spent.
    if (config.initialMainRunnerEnrollmentToken)
      await runnerAuthenticator
        .ensureConfiguredMainEnrollment(config.initialMainRunnerEnrollmentToken)
        .catch(async (error: unknown) => {
          if (
            error instanceof OpensteerError &&
            error.code === "conflict" &&
            (await store.deploymentMainRunnerState()) !== "absent"
          )
            return;
          throw error;
        });
    if (config.initialMessagingRunnerEnrollmentToken) {
      await runnerAuthenticator.ensureConfiguredDeploymentEnrollment({
        allowedModules: ["integrations", "messaging"],
        idempotencyKey: "deployment-managed-messaging-runner",
        lifetimeSeconds: 7 * 24 * 60 * 60,
        name: "Messaging service",
        token: config.initialMessagingRunnerEnrollmentToken,
      });
    }
    const browserToken = config.initialBrowserRunnerEnrollmentToken;
    if (browserToken) {
      // Whatever is wrong with it, the Home starts.
      ownBrowserDoor = new OwnBrowserDoor({
        onStartingChanged: () => announceResources("browser-availability"),
        owner: () => personalDeploymentOwner(database),
        open: (ownerId) =>
          runnerAuthenticator.ensureConfiguredBrowserEnrollment({ ownerId, token: browserToken }),
        onError: reportMutationFailure,
      });
      // Enrollment waits for Resume. Start the browser's wait then, too.
      void afterRestore(async () => {
        ownBrowserDoor?.wake();
      });
    }
    /** Who owns a module stream once the registry has stopped tracking it. */
    const auxiliaryModuleOwners: {
      readonly [Module in RunnerAuxiliaryModule]: (
        stream: import("@opensteer/orchestration").RunnerAuxiliaryStream,
        reason: RunnerStreamLossReason,
      ) => void;
    } = {
      browser: (stream, reason) =>
        browserRelay.detachStream(stream.identity.runnerId, stream.auxiliaryStreamId, reason),
      integrations: (stream, reason) => computerApps.detachRunner(stream.identity.runnerId, reason),
      messaging: (stream, reason) => messagingRelay.detachRunner(stream.identity.runnerId, reason),
      shell: (stream, reason) => shellHub?.detachRunner(stream.identity.runnerId, reason),
    };
    let naming: ThreadNaming | undefined;
    const reconcileNamingWhenReady = (identity: RunnerIdentity): void => {
      if (hostClosing || !runners.isCurrentConnection(identity)) return;
      if (!startupSyncedConnections.has(identity.connectionId)) return;
      if (!identity.environmentIds.some((environmentId) => runners.isAttached(environmentId))) {
        return;
      }
      startupSyncedConnections.delete(identity.connectionId);
      void naming?.reconcile().catch(reportThreadNamingError);
    };
    // What a Runner's connection, modules and readiness change, read live from the registry.
    const runnerChanged = (readinessOnly = false) =>
      resourceRevisions.bump(...runnerResources[readinessOnly ? "readiness" : "connection"]);
    let renewProxyToken:
      | NonNullable<ConstructorParameters<typeof RunnerRegistry>[0]["hooks"]["onRenewProxyToken"]>
      | undefined;
    let inFlightTriggerOccurrenceIds: (
      runnerId: RunnerIdentity["runnerId"],
      runnerBootId: string,
    ) => readonly import("@opensteer/core").TriggerOccurrenceId[] = () => [];
    // A Cloud Computer is this Home's main one, or one the company lets in or not.
    const mayWake = () =>
      runnerRefused(store.company.policy, config.managedHome?.personalLinux ? "main" : "local") ===
      null;
    const runners: RunnerRegistry = new RunnerRegistry({
      mayWake,
      ...(options.executionClock ? { now: executionNow } : {}),
      executionLeaseMs: config.executionLeaseMs,
      hooks: {
        // Only the Host holds the signing key, so the registry asks for the
        // credential rather than minting it.
        issueAuxiliaryTicket: async (identity, module) =>
          runnerAuthenticator.issueAuxiliaryTicket(identity, module),
        onPluginsSyncRequest: (identity) => queuePluginSync(identity),
        // A Run outliving its token gets a fresh one only from the boot that
        // holds it, and only while its grant stands.
        refreshRunCredentials: async (identity, runId) => {
          const refresh = await store.runToolRefreshScope(runId);
          if (
            !refresh ||
            refresh.scope.runnerId !== identity.runnerId ||
            refresh.scope.runnerBootId !== identity.bootId
          ) {
            return { status: "refused" };
          }
          const authority = await (async () => {
            const lineage = await store.assertActiveGrant(refresh.scope);
            if (
              lineage.taskOriginConnectionId !== null &&
              lineage.agentConnectionId !== lineage.taskOriginConnectionId
            ) {
              return null;
            }
            return lineage.agentConnectionId
              ? store.admitExecution({
                  ownerUserId: refresh.scope.requestedBy,
                  subject: { kind: "binding", bindingId: `run:${runId}` },
                })
              : { agentConnection: null, mode: refresh.accessMode };
          })().catch((error: unknown) => {
            // Only a refused authority is final; anything else is asked again.
            if (
              error instanceof OpensteerError &&
              (error.code === "forbidden" || error.code === "not_found")
            ) {
              return null;
            }
            throw error;
          });
          if (!authority) return { status: "refused" };
          const grant = authority.agentConnection?.grant;
          const toolExposure = refresh.driverKind
            ? toolExposureForDriver(refresh.driverKind)
            : undefined;
          const capabilities = runToolCapabilitiesFor({
            driverKind: refresh.driverKind,
            accessMode: minThreadAccessMode(refresh.accessMode, authority.mode),
            personalContext: refresh.personalContext,
            computerTool: identity.modules.agents?.computerTool === 1,
            ...(grant?.scope === "selected" ? { selectedGrant: grant } : {}),
          });
          // An edited grant can widen while the same execution binding stays live.
          // After a Host restart the dispatch claims are unavailable, so a connected
          // Run refreshes with its optional capabilities off.
          const issued = dispatchedRunCapabilities.get(runId);
          const ceiling =
            issued?.bindingGeneration === refresh.scope.bindingGeneration
              ? issued.capabilities
              : undefined;
          return {
            credentials: {
              run: runToolTokens.issue({
                ...refresh.scope,
                capabilities: authority.agentConnection
                  ? {
                      apps: capabilities.apps && ceiling?.apps === true,
                      computerUse: capabilities.computerUse && ceiling?.computerUse === true,
                      pages: capabilities.pages && ceiling?.pages === true,
                      tabs: capabilities.tabs && ceiling?.tabs === true,
                    }
                  : capabilities,
                personalContext: refresh.personalContext,
                ...(toolExposure ? { toolExposure } : {}),
              }),
            },
            status: "issued",
          };
        },
        onAuxiliaryLost: (stream, reason) => {
          // The registry dropped the stream — a lease expired, the machine was
          // revoked, or its primary connection went. The module owner has to
          // hear about it from here, because no socket event will arrive.
          auxiliaryModuleOwners[stream.fence.module](stream, reason);
        },
        onModuleReadiness: async () => runnerChanged(true),
        onSleepAnnounced: ({ runnerId }) => devices.runnerSleeping(runnerId),
        // The person stopped or resumed agents on that computer: its Device
        // and tasks say so at once, and on resume what it held starts now.
        onAgentWork: (identity, stoppedSince) => {
          void runnerChanged(true);
          for (const environmentId of identity.environmentIds) {
            if (identity.modules.agents) {
              administrationCatalogs?.clearEnvironment(
                environmentId,
                identity.connectionGeneration,
              );
              if (stoppedSince === null) administrationCatalogs?.schedule(environmentId);
            }
            watchService?.changed(environmentId);
          }
          catalogConvergence?.wake();
        },
        onDeviceFacts: async (identity, facts) => {
          const result = await store.recordDeviceFacts(
            identity.runnerId,
            facts,
            identity.connectionGeneration,
          );
          await deviceAskReconciler?.reconcileRunner(identity.runnerId);
          if (!result.changed) return;
          void runnerChanged(true);
          if (facts.plugins)
            void servers
              .permissionsChanged(identity.runnerId)
              .catch((error) => app.log.warn({ err: error }, "Plugin follow-up failed"));
        },
        ...(hostedAccount
          ? {
              onBrowserExit: (
                identity: RunnerIdentity,
                report: import("@opensteer/protocol").ExitReport,
              ) => {
                // A slow Account must not stall Runner heartbeats.
                void hostedHome?.exits?.report(identity, report).catch(() => undefined);
              },
            }
          : {}),
        onSleepRecorded: async (identity, asleepSince) => {
          void hostedHome?.exits?.refresh();
          // The Runner's message lane waits on this hook, so only the record itself is awaited,
          // and under a deadline: a lock held elsewhere cancels the write instead of holding
          // later heartbeats. The in-memory state stays the live answer either way.
          const changed = await withDatabaseOperationSignal(
            AbortSignal.timeout(sleepRecordBudgetMs),
            Date.now() + sleepRecordBudgetMs,
            () =>
              store.setDeviceAsleep(identity.runnerId, asleepSince, identity.connectionGeneration),
          );
          if (asleepSince === null) {
            void deviceAskReconciler
              ?.reconcileRunner(identity.runnerId)
              .catch(reportMutationFailure);
          }
          if (changed) void runnerChanged(true);
        },
        onPlannedStop: async (identity, updating) => {
          if (
            identity.runnerKind === (config.managedHome?.personalLinux ? "main" : "local") &&
            !runners.isRunnerSleeping(identity.runnerId)
          )
            managedWorkspace?.stopping(identity, updating);
          // Same deadline as the sleep record. The Runner stays connected until this
          // answers (for at most two seconds), so the Runs it stops resume as restarts.
          await withDatabaseOperationSignal(
            AbortSignal.timeout(sleepRecordBudgetMs),
            Date.now() + sleepRecordBudgetMs,
            () =>
              store.recordRunnerStopping({
                bootId: identity.bootId,
                connectionGeneration: identity.connectionGeneration,
                runnerId: identity.runnerId,
              }),
          );
        },
        authorize: async (identity) => authorizeRunnerRegistration(store, identity),
        onEvent: async (identity, event) => {
          const input = {
            environmentId: event.environmentId,
            event,
            verifiedContainment: identity.capabilities.includes(attemptStopStateCapability),
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          };
          // A report shares its commit with those of other Runs that wait beside it.
          const commit = async () =>
            reportsWithOthers(event.type)
              ? (await store.commitRunnerEvents([input]))[0]!
              : store.commitRunnerEvent(input);
          const committed =
            event.type === "run.completed" ||
            event.type === "run.failed" ||
            event.type === "run.interrupted"
              ? await withLegacyRunCdpDrain(
                  browser,
                  event.runId,
                  event.bindingGeneration,
                  async () => {
                    await browser.drainRunPlaces(event.runId);
                    return commit();
                  },
                )
              : await commit();
          if (committed.duplicateRunUsage) reportDuplicateRunUsage(event.runId);
          if (committed.revokedGrants.length) endGrants(committed.revokedGrants);
          if (event.type === "run.started")
            await trackLiveRun(event.runId, event.bindingGeneration).catch(reportMutationFailure);
          if (event.type === "run.completed" && store.requests.mayNeedHomeAuth()) {
            void settleHomeAuthForCompletedRun(event.runId).catch(reportMutationFailure);
          }
          if (event.type === "run.failed") {
            const { code, message } = event.data;
            const authReason =
              code === "invalid_api_key" ? "refused-key" : classifyHomeAuthFailure(code, message);
            if (authReason)
              void openHomeAuthAsk(event.runId, authReason, { detail: message }).catch(
                reportMutationFailure,
              );
          }
          return committed.throughOrdinal;
        },
        onEvents: async (identity, events) => {
          const committed = await store.commitRunnerEvents(
            events.map((event) => ({
              environmentId: event.environmentId,
              event,
              verifiedContainment: identity.capabilities.includes(attemptStopStateCapability),
              runnerBootId: identity.bootId,
              runnerId: identity.runnerId,
            })),
          );
          for (const [index, { duplicateRunUsage }] of committed.entries())
            if (duplicateRunUsage) reportDuplicateRunUsage(events[index]!.runId);
          return Math.max(...committed.map(({ throughOrdinal }) => throughOrdinal));
        },
        onEventRefused: async (identity, event, refusal) => {
          // This may end the Run, and a place left pending would then be refused.
          await browser.drainRunPlaces(event.runId);
          await store.failRunForRefusedRunnerEvent({
            bindingGeneration: event.bindingGeneration,
            message: refusal.message,
            runId: event.runId,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          });
        },
        onBackgroundWork: (identity, list) =>
          keepBackgroundWork(database, runnerRegistry, identity, list),
        onServices: (identity, list) => keepServices(database, identity.environmentIds, list),
        onModelChanged: (identity, change) =>
          followEngineModel(database, identity.environmentIds, change),
        onBackgroundReport: async (identity, report) => {
          const kept = await keepBackgroundReport(database, identity, report);
          if (report.wakes) wakeExecutionCoordinator();
          return kept;
        },
        onSkillReport: async (identity, report) => {
          if (!identity.environmentIds.includes(report.environmentId)) return;
          const changed = await reportAgentHomeSkills(
            database,
            {
              ...identity.fence,
              environmentId: report.environmentId,
              bindingGeneration: report.bindingGeneration,
            },
            report,
          );
          if (changed) notices.notify({ runnerId: identity.runnerId });
        },
        onSettingsReport: async (identity, report) => {
          if (!identity.environmentIds.includes(report.environmentId)) return;
          const owner = await reportAgentHomeSettings(
            database,
            { ...identity.fence, environmentId: report.environmentId },
            report,
          );
          if (owner) pluginsChanged(owner);
        },
        onAgentInstructionsReport: async (identity, report) => {
          await reportAgentHomeInstructions(
            database,
            { ...identity.fence, environmentId: report.environmentId },
            report,
          );
        },
        bindRunFileTransfer: (transfer, method, binding, signal) =>
          runFileRelay.bind(transfer, method, binding, signal, { allowHttpPeer: true }),
        onAgentHomeReady: () => agentHomeReady(resourceRevisions, ui, followingWork),
        onAgentHomeReport: async (identity, report, signal) => {
          if (report.environmentId !== personalConfig.environmentId) return false;
          const hosting = await database
            .selectFrom("runners")
            .select("id")
            .where("id", "=", identity.runnerId)
            .where("kind", "=", "main")
            .where("ownerKind", "=", "deployment")
            .where("revokedAt", "is", null)
            .executeTakeFirst();
          if (!hosting || signal.aborted) return false;
          const settings = await findPersonalSettings(database);
          if (signal.aborted) return false;
          // After a move, Agent home is bound to this computer only once it holds the copy.
          const handover = agentHomeHandover
            ? await agentHomeHandover.acknowledge(report.seedId)
            : "none";
          if (signal.aborted) return false;
          if (handover === "refused") {
            app.log.error(
              { runnerId: identity.runnerId },
              "The main computer has not taken over the Agent home Opensteer moved here",
            );
            return false;
          }
          if (
            handover === "none" &&
            settings &&
            (settings.agentHome.computerId !== identity.runnerId ||
              settings.agentHome.path !== report.path) &&
            (agentHomeHandover || !(await personalAgentHomeRebindPending(database)))
          ) {
            app.log.warn("The Home computer reported a different Agent home path");
            return false;
          }
          reportedAgentHome = { computerId: identity.runnerId, path: report.path, signal };
          try {
            await initializingPersonal;
            await initializePersonal();
            if (initializedPersonal) questions?.now();
            if (handover === "acknowledged" && initializedPersonal)
              void agentHomeHandover?.discard().catch((error: unknown) => {
                app.log.warn({ err: error }, "Removing the handed-over Agent home failed");
              });
            return !signal.aborted;
          } catch (error) {
            if (reportedAgentHome?.signal === signal) reportedAgentHome = undefined;
            app.log.warn({ err: error }, "Agent home canonicalization report refused");
            return false;
          }
        },
        onOutputImagePublish: async (_identity, request, connectionSignal) => {
          if (await outputImageStore.has(request.sha256, request.extension)) {
            return { status: "exists" as const };
          }
          const signal = AbortSignal.any([connectionSignal, AbortSignal.timeout(15_000)]);
          signal.throwIfAborted();
          const transfer = runFileRelay.open(request.sizeBytes);
          runFileRelay.bind(transfer.upload, "PUT", request, signal);
          const onAbort = () => transfer.close(new Error("Output image upload ended"));
          signal.addEventListener("abort", onAbort, { once: true });
          void (async () => {
            try {
              const incoming = await runFileRelay.download(
                transfer.download.id,
                transfer.download.token,
                signal,
              );
              try {
                await outputImageStore.store({
                  extension: request.extension,
                  mediaType: request.mediaType,
                  sha256: request.sha256,
                  signal,
                  sizeBytes: request.sizeBytes,
                  stream: incoming.stream,
                });
                incoming.settled();
              } catch (error) {
                incoming.settled(
                  error instanceof Error ? error : new Error("Output image store failed"),
                );
                incoming.stream.destroy();
              }
            } catch {
              // Timed out or cancelled transfer; runner sees the closed upload.
            } finally {
              transfer.close();
              signal.removeEventListener("abort", onAbort);
            }
          })();
          return { status: "upload" as const, transfer: transfer.upload };
        },
        agentHome: async (identity) => {
          const supportsSettings = identity.capabilities.includes("agent-home-settings-v1");
          const supportsFiles = identity.capabilities.includes(agentHomeFilesCapability);
          if (!supportsSettings && !supportsFiles) return null;
          const settings = await findPersonalSettings(database);
          if (agentHomeHandover && identity.runnerKind === "main") {
            const state = await agentHomeHandover.state();
            if (state.kind === "missing") {
              app.log.error(
                "Opensteer moved here without keeping its Agent home for the main computer",
              );
              return null;
            }
            if (state.kind === "pending") {
              // Only the deployment's own main Runner that can take it over is offered it.
              const hosting = await database
                .selectFrom("runners")
                .select("id")
                .where("id", "=", identity.runnerId)
                .where("kind", "=", "main")
                .where("ownerKind", "=", "deployment")
                .where("revokedAt", "is", null)
                .executeTakeFirst();
              if (
                !hosting ||
                !supportsFiles ||
                !identity.capabilities.includes(agentHomeTransferCapability)
              )
                return null;
              const offer = await agentHomeHandover.offer(identity.runnerId);
              if (!offer) return null;
              return {
                agentHome: { computerId: identity.runnerId, path: personalConfig.agentHome },
                agentHomeIsProvisional: true as const,
                agentHomeHandover: offer,
              };
            }
          }
          if (settings && !agentHomeHandover && (await personalAgentHomeRebindPending(database))) {
            // A local adoption unpacked the tree at the destination path. The archived
            // binding still names the previous main, which may reconnect as a device.
            // Only the new main can report and commit the destination's canonical path.
            if (identity.runnerKind !== "main" || !supportsFiles) return null;
            return {
              agentHome: { computerId: identity.runnerId, path: personalConfig.agentHome },
              agentHomeIsProvisional: true as const,
            };
          }
          if (settings) {
            return settings.agentHome.computerId === identity.runnerId
              ? { agentHome: settings.agentHome }
              : null;
          }
          if (identity.runnerKind === "main" && supportsFiles) {
            return {
              agentHome: { computerId: identity.runnerId, path: personalConfig.agentHome },
              agentHomeIsProvisional: true as const,
            };
          }
          return null;
        },
        onLive: (_identity, live) => {
          liveText.accept(live, syncHead);
        },
        onCommandAccepted: async (_identity, receipt) => {
          await store.succeedCommand(receipt.commandId);
        },
        onAppState: (identity, state) => {
          void servers
            .onAppState(identity.runnerId, identity.connectionId, state)
            .catch((error) => app.log.warn({ err: error }, "App state report failed"));
        },
        onDisconnect: async (identity, scope) => {
          void hostedHome?.exits?.refresh();
          temporaryComputers.disconnected(
            identity.runnerId,
            identity.connectionGeneration,
            scope.reason,
          );
          catalogResetCompleted.delete(identity.connectionId);
          if (scope.reason !== "superseded" && scope.reason !== "shutdown") {
            // A command may have arrived as an idle Runner stopped admitting work.
            if (
              managedHomeClaim &&
              (identity.runnerKind === "local" ||
                (config.managedHome?.personalLinux && identity.runnerKind === "main")) &&
              scope.reason !== "revoked"
            )
              wakeExecutionCoordinator();
            await store.markConnectionAttemptsContactLost({
              runnerId: identity.runnerId,
              runnerBootId: identity.bootId,
            });
            realtime.publishTriggersChanged();
          }
          void servers
            .onRunnerDisconnected(identity.runnerId, identity.connectionId)
            .catch((error) => app.log.warn({ err: error }, "App disconnect handling failed"));
          tabs?.changed();
          startupSyncedConnections.delete(identity.connectionId);
          startupCatalogRetries.clear(identity.runnerId, identity.connectionGeneration);
          for (const environmentId of identity.environmentIds) {
            administrationCatalogs?.clearEnvironment(environmentId, identity.connectionGeneration);
          }
          // "Last seen" is written when a connection ends, not on every heartbeat.
          await store.touchRunnerConnection({
            connectionGeneration: identity.connectionGeneration,
            runnerId: identity.runnerId,
          });
          // Before the recovery work, which is retried until it succeeds: the
          // row is already offline, and a repeated "reread the list" costs a
          // reader nothing.
          runnerChanged();
          notices.notify({ runnerId: identity.runnerId });
          // A lost connection costs a Run or firing nothing: both keep executing
          // and reattach. A revoked Runner can never come back, so its Runs fail
          // and its firings settle to unknown now; a replaced boot's are settled on attach.
          if (scope.reason === "revoked") {
            await store.failActiveRunsForRunnerDisconnect({
              activeRunIds: scope.runIds,
              runnerBootId: identity.bootId,
              runnerId: identity.runnerId,
            });
            const unknownCount = await triggerStore.markActiveUnknownForRevokedRunner({
              runnerBootId: identity.bootId,
              runnerId: identity.runnerId,
            });
            if (unknownCount > 0) realtime.publishTriggersChanged();
          }
        },
        onHeartbeat: async (identity, activeRunIds) => {
          // The registry delivers heartbeats only from the current connection
          // of a Runner it has not revoked, and every revocation reaches it at
          // commit (`runnerRevoked`), so an idle heartbeat touches no row.
          if (!runners.isCurrentConnection(identity)) {
            throw new Error("Runner connection fence is no longer current");
          }
          if (activeRunIds.length === 0) return [];
          // A lease change writes anyway; record that the Runner was seen and
          // recheck the durable fence in the same breath.
          const connectionIsCurrent = await store.touchRunnerConnection({
            connectionGeneration: identity.connectionGeneration,
            runnerId: identity.runnerId,
          });
          if (!connectionIsCurrent) {
            throw new Error("Runner connection fence is no longer current");
          }
          return store.renewActiveExecutionBindings({
            activeRunIds,
            leaseExpiresAt: new Date(executionNow() + config.executionLeaseMs),
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          });
        },
        onAttach: async (identity, executions) => {
          const touched = await store.touchRunnerConnectionForAttach({
            connectionGeneration: identity.connectionGeneration,
            runnerId: identity.runnerId,
          });
          if (!touched.current) {
            throw new Error("Runner connection fence is no longer current");
          }
          const attached = await store.attachRunnerExecutions({
            checkUnconfirmedStops: touched.hasUnconfirmedStop,
            dispatchingRunIds: dispatchingRunIds(),
            executions,
            ...(identity.agentsStoppedSince ? { stoppedComputerName: identity.name } : {}),
            leaseExpiresAt: new Date(executionNow() + config.executionLeaseMs),
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          });
          for (const result of attached.results) {
            if (result.status !== "attached") continue;
            const execution = executions.find(({ runId }) => runId === result.runId);
            if (execution) await trackLiveRun(execution.runId, execution.bindingGeneration);
          }
          return attached.results;
        },
        onAttachFirings: async (identity, firings) => {
          const attached = await triggerStore.attachRunnerFirings({
            dispatchingOccurrenceIds: inFlightTriggerOccurrenceIds(
              identity.runnerId,
              identity.bootId,
            ),
            firings,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          });
          if (attached.settledUnknownCount > 0) realtime.publishTriggersChanged();
          firingInterrupts?.runnerAttached(identity.runnerId, identity.bootId);
          return attached.results;
        },
        onRenewProxyToken: async (identity, request) =>
          renewProxyToken
            ? renewProxyToken(identity, request)
            : { browserCdp: null, mcp: null, reason: "Token renewal is unavailable." },
        onAttached: runnerAttachedReaction(
          (identity) => {
            managedWorkspace?.attached(identity);
            if (identity.environmentIds.includes(personalConfig.environmentId)) included?.wake();
            liveText.followReaders();
            void sendBackgroundWorkStops(database, runners).catch(reportMutationFailure);
            void sendServiceStops(database, runners).catch(reportMutationFailure);
            wakeExecutionCoordinator();
            companyAccounts?.wake();
            reconcileNamingWhenReady(identity);
          },
          () => idleCompactionService?.reconcile() ?? Promise.resolve(),
        ),
        onRunDispatchAvailable: () => wakeExecutionCoordinator(),
        onHarnessDriverChanged: async () => {
          runnerChanged();
          companyAccounts?.wake();
        },
        onHarnessCatalogInvalidated: async (identity, invalidation) => {
          if (
            await harnessAuthenticationCoordinator?.checkAfterInvalidation(
              identity.environmentIds,
              invalidation.harnessInstanceId,
            )
          )
            return;
          return recaptureInvalidatedHarnessCatalog({
            catalogs: harnessCatalogs,
            connectionGeneration: identity.connectionGeneration,
            environmentIds: identity.environmentIds,
            harnessInstanceId: invalidation.harnessInstanceId,
            runners,
            signal: AbortSignal.timeout(harnessCatalogCaptureTimeoutMs),
            store,
            onCaptured: (environmentId, captured) => {
              observeRunnerCatalogs(identity, environmentId, captured);
              // An unsettled answer (preparing, unavailable, error) is looked at again at its deadline.
              catalogConvergence?.wake();
            },
            onFailed: (error) => {
              reportHarnessCatalogInvalidationError(invalidation.harnessInstanceId, error);
              catalogConvergence?.owe(
                HarnessInstanceIdSchema.parse(invalidation.harnessInstanceId),
              );
            },
          });
        },
        onRegistered: runnerRegistrationHook(
          (identity: RunnerIdentity) => {
            registeringRunners.delete(identity.connectionId);
            computerBack(identity.runnerId);
          },
          async (identity) => {
            registeringRunners.add(identity.connectionId);
            // Before anything else, and outside the try: the far side of the
            // remote-access fence. A computer sent away here was never online,
            // so there is nothing to announce and nothing to reconcile.
            if (!(await confirmRunnerRegistration(store, runners, identity))) return;
            if (identity.modules.agents && identity.capabilities.includes(pluginSyncCapability)) {
              queuePluginSync(identity);
            }
            temporaryComputers.connected(identity.runnerId, identity.connectionGeneration);
            pluginWorkMode(identity);
            await initializePersonal();
            if (identity.runnerKind === "main") {
              questions?.now();
              included?.wake();
            }
            // A computer is online the moment it registers, whatever its
            // inventory reconciliation goes on to do.
            runnerChanged();
            void endLostBackgroundWork(database, identity.runnerId, identity.bootId).catch(
              reportMutationFailure,
            );
            tabs?.changed();
            void servers.connected(identity.runnerId);
            notices.notify({ runnerId: identity.runnerId });
            void deviceAskReconciler
              ?.reconcileRunner(identity.runnerId)
              .catch(reportMutationFailure);
            let backgroundRevalidationStarted = false;
            try {
              // A newer connection may have registered while this one awaited;
              // its follow-up work must not discard what that one recorded.
              const current = () => !hostClosing && runners.isCurrentConnection(identity);
              const advertisedDrivers = new Map(
                (identity.modules.agents?.harnessDrivers ?? []).map((driver) => [
                  driver.driverKind,
                  driver.readiness,
                ]),
              );
              const supportsSelectiveReconcile =
                identity.modules.agents?.reconcileHarnessInspection === 1;
              startupCatalogRetries.clear(identity.runnerId, identity.connectionGeneration);

              const runStartupCatalogSync = async (attempt: number): Promise<void> => {
                if (!current()) return;
                const revalidations: {
                  readonly environmentId: EnvironmentId;
                  readonly harnesses: readonly HarnessInstanceRecord[];
                }[] = [];
                try {
                  for (const environmentId of identity.environmentIds) {
                    if (!current()) return;
                    if (identity.modules.agents) {
                      await ensureDefaultHarnesses(store, environmentId, identity.modules.agents);
                    }
                    const [allHarnesses, storedCatalogs] = await Promise.all([
                      store.listHarnessInstances({ environmentIds: [environmentId] }),
                      store.listHarnessCatalogs([environmentId], undefined, { recorded: true }),
                    ]);
                    if (!current()) return;
                    // Stop applies to the computer. Keep the last provider
                    // catalog for queueing and report this boot's stopped
                    // state without overwriting it or probing a stopped service.
                    if (runners.areAgentsStopped(environmentId)) {
                      administrationCatalogs?.clearEnvironment(
                        environmentId,
                        identity.connectionGeneration,
                      );
                      const stopped = allHarnesses
                        .filter((harness) => harness.enabled)
                        .map(({ id, driverKind }): HarnessInstanceCatalog => ({
                          driverKind,
                          harnessInstanceId: id,
                          connections: [],
                          setupMethods: [],
                          models: [],
                          status: "unavailable",
                          subProviders: [],
                          detail:
                            "Agents are stopped on this computer. Resume them on this computer to continue.",
                        }));
                      observeRunnerCatalogs(identity, environmentId, stopped, true);
                      continue;
                    }
                    const storedById = new Map(
                      storedCatalogs.map((record) => [record.harnessInstanceId, record.catalog]),
                    );
                    const enabledHarnesses: HarnessInstanceRecord[] = [];

                    for (const harness of allHarnesses) {
                      if (!current()) return;
                      const driverReadiness = advertisedDrivers.get(harness.driverKind);
                      const driverAvailable =
                        driverReadiness !== undefined && driverReadiness !== "unavailable";
                      const stored = storedById.get(harness.id);
                      // Keep persisted ready catalogs in Postgres for immediate UI display while
                      // RunnerRegistry's live execution cache waits for a live per-engine
                      // confirmation from this Runner boot (preserving continuation identity and
                      // preparation invariants on first turn). Non-ready catalogs (including
                      // authentication-required, error, preparing, unavailable) are discarded
                      // immediately on reconnect so superseded prompts never linger if the
                      // replacement capture fails.
                      const canKeepPersisted =
                        supportsSelectiveReconcile &&
                        harness.enabled &&
                        driverAvailable &&
                        stored?.status === "ready";
                      if (canKeepPersisted) {
                        harnessCatalogs.preserveReadyCatalog(
                          harness.id,
                          identity.connectionGeneration,
                        );
                      } else {
                        harnessCatalogs.clearPreservedReadyCatalog(
                          harness.id,
                          identity.connectionGeneration,
                        );
                        // Legacy Runners, disabled profiles, missing/unavailable drivers, and
                        // previously unsettled (error/preparing/unavailable) catalogs discard stale
                        // observations immediately so the fresh boot starts clean.
                        await store.discardHarnessCatalog(
                          environmentId,
                          harness.id,
                          identity.connectionGeneration,
                        );
                      }
                      if (harness.enabled) enabledHarnesses.push(harness);
                    }
                    // Prioritize default/primary accounts first so background revalidation
                    // confirms the user's primary engine before secondary profiles.
                    enabledHarnesses.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
                    revalidations.push({
                      environmentId,
                      harnesses: enabledHarnesses,
                    });
                  }
                } catch (error) {
                  if (!current()) return;
                  startupCatalogRetries.schedule({
                    attempt,
                    connectionGeneration: identity.connectionGeneration,
                    isCurrent: current,
                    onError: reportHarnessCatalogConvergenceError,
                    run: (nextAttempt) => {
                      const retryTask = runStartupCatalogSync(nextAttempt).finally(() => {
                        backgroundCatalogRevalidations.delete(retryTask);
                      });
                      backgroundCatalogRevalidations.add(retryTask);
                      return retryTask;
                    },
                    runnerId: identity.runnerId,
                  });
                  if (attempt === 0) throw error;
                  reportHarnessCatalogConvergenceError(error);
                  return;
                }
                if (current()) {
                  catalogResetCompleted.add(identity.connectionId);
                  // Also after a first try that failed: nothing else says so where no AI is enabled.
                  followingWork?.wake();
                }
                // Rejoin a sign-in that could have finished during the outage.
                // Registration and catalog capture can continue in parallel.
                for (const environmentId of identity.environmentIds) {
                  void harnessAuthenticationCoordinator
                    ?.onRunnerConnected(environmentId, identity.runnerKind)
                    .catch((error: unknown) =>
                      reportHarnessAuthenticationNudgeError(environmentId, error),
                    );
                }
                if (supportsSelectiveReconcile) {
                  // Fast profile sync routed through the single per-environment
                  // reconciliation owner (`inspect: []`) with a bounded deadline so
                  // obsolete profiles retire immediately without stalling registration
                  // or racing admin edits.
                  await Promise.all(
                    revalidations.map(async ({ environmentId }) => {
                      if (!current()) return;
                      administrationCatalogs?.clearEnvironment(
                        environmentId,
                        identity.connectionGeneration,
                      );
                      await administrationCatalogs?.syncDefinitions(
                        environmentId,
                        AbortSignal.timeout(harnessCatalogCaptureTimeoutMs),
                      );
                    }),
                  );
                  if (!current()) return;
                  // Background SWR revalidation: confirm full-set reconciliation per
                  // environment through `administrationCatalogs.ensureReconciled()`
                  // (always reading live desired profiles from Postgres) before
                  // re-inspecting remaining profiles through RunnerRegistry's shared
                  // per-connection concurrency limit.
                  backgroundRevalidationStarted = true;
                  const revalidate = async (): Promise<void> => {
                    await Promise.allSettled(
                      revalidations.map(async ({ environmentId, harnesses: startupHarnesses }) => {
                        if (!current()) return;
                        const oweUnconfirmedStartup = () => {
                          for (const harness of startupHarnesses) {
                            catalogConvergence?.owe(harness.id);
                          }
                        };
                        const verified = administrationCatalogs
                          ? await administrationCatalogs
                              .ensureReconciled(
                                environmentId,
                                AbortSignal.timeout(harnessCatalogCaptureTimeoutMs),
                              )
                              .catch((error: unknown) => {
                                reportHarnessCatalogConvergenceError(error);
                                return {
                                  reconciled: false,
                                  inspectedIds: new Set<HarnessInstanceId>(),
                                  inspectedCatalogs: [] as readonly HarnessInstanceCatalog[],
                                };
                              })
                          : {
                              reconciled: true,
                              inspectedIds: new Set<HarnessInstanceId>(),
                              inspectedCatalogs: [] as readonly HarnessInstanceCatalog[],
                            };
                        if (!current()) return;
                        if (!verified.reconciled) {
                          oweUnconfirmedStartup();
                          return;
                        }
                        let latestEnabled: HarnessInstanceRecord[];
                        try {
                          latestEnabled = (
                            await store.listHarnessInstances({ environmentIds: [environmentId] })
                          )
                            .filter((candidate) => candidate.enabled)
                            .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
                        } catch (error) {
                          if (!current()) return;
                          reportHarnessCatalogConvergenceError(error);
                          oweUnconfirmedStartup();
                          return;
                        }
                        if (!current()) return;
                        if (latestEnabled.length === 0) {
                          observeRunnerCatalogs(identity, environmentId, [], true);
                          return;
                        }
                        const remaining = latestEnabled.filter(
                          (harness) => !verified.inspectedIds.has(harness.id),
                        );
                        await Promise.allSettled(
                          remaining.map(async (harness) => {
                            if (!current()) return;
                            const definition = harnessInspectionDefinition(harness);
                            const inspectedAt = Date.now();
                            try {
                              const connectionGeneration =
                                runners.connectionGenerationFor(environmentId);
                              if (connectionGeneration === undefined || !current()) return;
                              const catalogs = await runners.inspectHarnesses(
                                environmentId,
                                [definition],
                                AbortSignal.timeout(harnessCatalogCaptureTimeoutMs),
                                { fresh: true, priority: "background" },
                              );
                              if (!current()) return;
                              const catalog = catalogs[0];
                              if (!catalog) {
                                catalogConvergence?.owe(harness.id);
                                return;
                              }
                              const recorded = await harnessCatalogs.recordHarnessCatalogs({
                                inspectedAt,
                                catalogs: [catalog],
                                environmentId,
                                connectionGeneration,
                                expectedRevisions: new Map([
                                  [definition.id, definition.runtimeRevision],
                                ]),
                              });
                              observeRunnerCatalogs(identity, environmentId, recorded, true);
                            } catch (error) {
                              if (!current()) return;
                              reportHarnessCatalogConvergenceError(error);
                              catalogConvergence?.owe(harness.id);
                            }
                          }),
                        );
                      }),
                    );
                  };
                  const startRevalidation = () => {
                    const revalidationTask = revalidate().finally(() => {
                      backgroundCatalogRevalidations.delete(revalidationTask);
                      if (current()) catalogConvergence?.wake();
                    });
                    backgroundCatalogRevalidations.add(revalidationTask);
                    return revalidationTask;
                  };
                  // Asking every engine keeps a small computer's processors busy for seconds.
                  // After a sleep in memory the ready ones are known, and the task that woke
                  // the computer starts first.
                  const known = revalidations.some(({ environmentId, harnesses }) =>
                    harnesses.some((harness) =>
                      runners.cachedHarnessCatalog(
                        environmentId,
                        harnessInspectionDefinition(harness),
                      ),
                    ),
                  );
                  if (known && runners.sleptInMemory(identity.runnerId))
                    startupCatalogRetries.schedule({
                      afterMs: 10_000,
                      attempt: 0,
                      connectionGeneration: identity.connectionGeneration,
                      isCurrent: current,
                      onError: reportHarnessCatalogConvergenceError,
                      run: startRevalidation,
                      runnerId: identity.runnerId,
                    });
                  else void startRevalidation();
                } else {
                  // Legacy Runner without selective reconciliation: capture synchronously
                  // through the same per-environment reconciliation owner so startup always
                  // reads live desired profiles and never replays a stale snapshot over admin edits.
                  for (const { environmentId } of revalidations) {
                    if (!current()) return;
                    administrationCatalogs?.clearEnvironment(
                      environmentId,
                      identity.connectionGeneration,
                    );
                    await administrationCatalogs?.reconcileNow(
                      environmentId,
                      "all",
                      AbortSignal.timeout(harnessCatalogCaptureTimeoutMs),
                    );
                  }
                  if (attempt > 0 && current()) catalogConvergence?.wake();
                }
                if (current() && identity.environmentIds.length > 0) {
                  startupSyncedConnections.add(identity.connectionId);
                  reconcileNamingWhenReady(identity);
                }
              };
              await runStartupCatalogSync(0);
            } finally {
              watchService?.runnerRegistered(identity);
              if (!backgroundRevalidationStarted) {
                catalogConvergence?.wake();
              }
              followingWork?.wake();
              wakeDefaults();
            }
          },
        ),
        onSessionBound: async (identity, binding) => {
          await store.bindProviderSession({
            bindingGeneration: binding.bindingGeneration,
            ...(binding.engineStart ? { engineStart: binding.engineStart } : {}),
            harnessInstanceId: binding.harnessInstanceId,
            providerSessionId: binding.providerSessionId,
            providerSessionReference: binding.providerSessionReference,
            runId: binding.runId,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
            threadId: binding.threadId,
          });
        },
        onRunWorking: async (identity, working) => {
          await store.markRunWorking({
            bindingGeneration: working.bindingGeneration,
            runId: working.runId,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
            threadId: working.threadId,
          });
        },
        onTriggerResult: async (identity, result) => {
          const occurrence = await triggerStore.completeExecution({
            executionGeneration: result.executionGeneration,
            output: result.output,
            verifiedContainment: identity.capabilities.includes(attemptStopStateCapability),
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          });
          if (occurrence === null) return "retired";
          firingInterrupts?.settled(occurrence.id);
          realtime.publishTriggersChanged();
          return undefined;
        },
        onWatchStatus: async (identity, status) => {
          await watchService?.applyStatus(identity, status);
        },
      },
    });
    runnersRegistry = runners;
    enableBrowserExits();
    if (!isFreshDeploymentBoot) {
      const sleeping = await database
        .selectFrom("devices")
        .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
        .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
        .select([
          "runners.id as runnerId",
          "runners.connectionGeneration as generation",
          "devices.asleepSince as asleepSince",
          "devices.platform as platform",
          "runners.moduleDescriptors as modules",
        ])
        .where("devices.removedAt", "is", null)
        .where("devices.asleepSince", "is not", null)
        .where("deviceDrivers.role", "=", "self")
        .where("deviceDrivers.detachedAt", "is", null)
        .where("runners.revokedAt", "is", null)
        .execute();
      if (sleeping.length > 0) {
        runners.seedPersistedSleep(
          sleeping.flatMap((row) =>
            row.asleepSince
              ? [
                  {
                    runnerId: row.runnerId,
                    generation: Number(row.generation),
                    asleepSince: row.asleepSince,
                    platform: row.platform,
                    agents: row.modules.agents,
                  },
                ]
              : [],
          ),
        );
      }
    }
    deviceAskReconciler = new DeviceAskReconciler({
      database,
      store,
      runners,
      isUpdateRequired: (runnerId) => {
        const integrations = runners.identityForRunner(runnerId)?.modules.integrations;
        return !(
          integrations &&
          "computerUseVersion" in integrations &&
          integrations.computerUseVersion === 2
        );
      },
      onSettled: () => {
        notifyIntegrationContinuations();
        void runnerChanged(true);
      },
      onError: reportMutationFailure,
    });
    // Permissions asked for before this Home last stopped are still being waited for.
    deviceAskReconciler.watch();
    const openHomeAuthAsk = async (
      runId: RunId,
      authReason: "signed-out" | "refused-key",
      about: {
        /** What it waits for. Else the account the Run ran on, which its task may have moved off. */
        readonly account?: HarnessInstanceId;
        readonly detail?: string;
      },
    ): Promise<boolean> => {
      const run = await database
        .selectFrom("runs")
        .innerJoin("harnessInstances", (join) =>
          about.account
            ? join.on("harnessInstances.id", "=", about.account)
            : join.onRef("harnessInstances.id", "=", "runs.harnessInstanceId"),
        )
        .select([
          "runs.id",
          "runs.threadId",
          "runs.requestedBy",
          "runs.environmentId",
          "harnessInstances.id as harnessInstanceId",
          "harnessInstances.driverKind",
          "harnessInstances.name as harnessName",
          "harnessInstances.providedBy",
        ])
        .where("runs.id", "=", runId)
        .executeTakeFirst();
      if (!run) return false;
      // The company's key is not the person's to renew: the pass over its accounts tries again
      // and tells the company. A Run that only waits says nothing against the key.
      if (run.providedBy !== null) {
        if (!about.account) await refuseProvidedAccount(database, run.harnessInstanceId, run.id);
        return true;
      }
      // A personal key is replaced in settings. A sign-in cannot renew it.
      if (authReason === "refused-key") return false;
      const allHarnesses = await store.listAgentHarnessInstancesForUser(run.requestedBy, {
        environmentId: run.environmentId,
        limit: 1_000,
      });
      const fallbackHarnesses: {
        readonly harnessId: string;
        readonly harnessInstanceId: string;
        readonly label: string;
      }[] = [];
      for (const candidate of allHarnesses) {
        if (candidate.reportedSignedOut || candidate.id === run.harnessInstanceId) continue;
        const catalog = await store.getHarnessCatalog(run.environmentId, candidate.id);
        if (
          catalog?.status === "ready" &&
          catalog.models.some((model) => !model.unavailableReason)
        ) {
          fallbackHarnesses.push({
            harnessId: candidate.driverKind,
            harnessInstanceId: candidate.id,
            label: candidate.name || candidate.driverKind,
          });
        }
      }
      const asked = await store.requests.createHomeAuthRequest({
        callId: `home-auth:${runId}`,
        originatingThreadId: run.threadId,
        requestedBy: run.requestedBy,
        harnessId: run.driverKind,
        harnessInstanceId: run.harnessInstanceId,
        harnessLabel: run.harnessName || run.driverKind,
        authReason,
        sourceRunId: runId,
        ...(about.account ? { waits: true } : {}),
        ...(about.detail ? { detail: about.detail.slice(0, 600) } : {}),
        ...(fallbackHarnesses.length > 0 ? { fallbackHarnesses } : {}),
      });
      if (!about.account) {
        // Let local status catch up. A repeated ready cannot erase a refusal.
        catalogConvergence?.owe(run.harnessInstanceId);
      }
      return asked !== null;
    };
    async function settleAccountRequests(
      harnessInstanceId: import("@opensteer/core").HarnessInstanceId,
      evidence: Parameters<typeof store.requests.settleHomeAuthForHarness>[1],
    ) {
      const { requests } = await store.requests.settleHomeAuthForHarness(
        harnessInstanceId,
        evidence,
      );
      if (requests.length > 0) notifyIntegrationContinuations();
    }
    const settleHomeAuthForCompletedRun = async (runId: RunId): Promise<void> => {
      // The Home records dispatch. A Runner's run.started time may use a
      // different clock, and a task can switch accounts while this settles.
      const run = await database
        .selectFrom("runs")
        .innerJoin("runAttempts", "runAttempts.runId", "runs.id")
        .select([
          "runs.threadId",
          "runs.harnessInstanceId",
          "runs.runOrdinal",
          "runAttempts.dispatchedAt",
        ])
        .where("runs.id", "=", runId)
        .where("runs.status", "=", "completed")
        .where("runAttempts.status", "=", "current")
        .executeTakeFirst();
      if (!run?.dispatchedAt || !store.requests.mayNeedHomeAuth(run.harnessInstanceId)) return;
      await settleAccountRequests(run.harnessInstanceId, {
        completedRun: {
          threadId: run.threadId,
          runOrdinal: run.runOrdinal,
          dispatchedAt: run.dispatchedAt,
        },
      });
    };
    function observeRunnerCatalogs(
      identity: RunnerIdentity,
      environmentId: EnvironmentId,
      catalogs: readonly HarnessInstanceCatalog[],
      afterRegistrationReset = false,
    ): void {
      if (
        hostClosing ||
        !options.onRunnerCatalogsCommitted ||
        runners.identityForEnvironment(environmentId)?.connectionId !== identity.connectionId
      )
        return;
      try {
        void Promise.resolve(
          options.onRunnerCatalogsCommitted(
            identity,
            environmentId,
            catalogs,
            !afterRegistrationReset && !catalogResetCompleted.has(identity.connectionId),
          ),
        ).catch(() => undefined);
      } catch {
        // Observation cannot fail registration or convergence after its commit.
      }
    }
    // Only a Cloud Computer's Runner says it.
    const sleepsWhenIdle = (environmentId: EnvironmentId) =>
      runners
        .identityForEnvironment(environmentId)
        ?.capabilities.includes(runnerUpdateStopCapability) === true;
    // Read from what could start now, so whatever held a message needs to tell nobody that it ended.
    let startable: readonly PendingCommandRow[] = [];
    const awaited = () =>
      new Set(
        startable.flatMap(({ environmentId, runHarnessInstanceId: account }) =>
          environmentId &&
          account &&
          runners.harnessWait(environmentId, account)?.status === "authentication-required"
            ? [account]
            : [],
        ),
      );
    let lastAwaited: ReadonlySet<HarnessInstanceId> = new Set();
    const onStartable = (commands: readonly PendingCommandRow[]) => {
      startable = commands;
      const before = lastAwaited;
      lastAwaited = awaited();
      if ([...lastAwaited].some((id) => !before.has(id))) catalogConvergence?.wake();
    };
    // Single per-environment owner for desired-profile reconciliation across
    // startup (selective and legacy), administration mutations, and recovery.
    administrationCatalogs = new HarnessCatalogReconciliationOwner({
      sleepsWhenIdle,
      catalogs: harnessCatalogs,
      reconcileTimeoutMs: harnessCatalogCaptureTimeoutMs,
      runners,
      onCommitted: (environmentId, catalogs) => {
        const identity = runners.identityForEnvironment(environmentId);
        if (identity) observeRunnerCatalogs(identity, environmentId, catalogs);
      },
      onError: (environmentId, error) =>
        app.log.warn({ environmentId, err: error }, "Harness catalog reconciliation failed"),
    });
    // A capture that failed on connect, an answer still preparing and a ready
    // catalog older than thirty minutes are looked at again at a deadline.
    catalogConvergence = createHarnessCatalogConvergence({
      ...(options.executionClock ? { clock: options.executionClock } : {}),
      catalogs: harnessCatalogs,
      ensureReconciled: (environmentId, signal) =>
        administrationCatalogs!.ensureReconciled(environmentId, signal),
      runners,
      captureTimeoutMs: harnessCatalogCaptureTimeoutMs,
      sleepsWhenIdle,
      awaited,
      connectedEnvironmentIds: async () => {
        return (await store.listEnvironments())
          .map((environment) => environment.id)
          .filter(
            (environmentId) =>
              runners.isAvailable(environmentId) && !runners.areAgentsStopped(environmentId),
          );
      },
      onCommitted: (environmentId, catalogs) => {
        const identity = runners.identityForEnvironment(environmentId);
        if (identity) observeRunnerCatalogs(identity, environmentId, catalogs);
      },
      onError: (error) => reportHarnessCatalogConvergenceError(error),
    });
    runnerRegistry = runners;
    const runToolTokens = new RunToolTokenService({
      authorizer: store,
      tokens: runCapabilityTokens,
      ...runCapabilityLifetime,
    });
    shellHub = new ShellHub({
      authenticator: runnerAuthenticator,
      callerTokens: runToolTokens,
      askFiles: async (token, deviceId, signal) => {
        const caller = await agentCallers.authenticate(token);
        if (caller.kind !== "run") return "This task has ended.";
        try {
          const answer = await accessAsk.ask(
            caller,
            { kind: "files", deviceId },
            {
              callKey: caller.key,
              signal,
              hold: false,
              reason: "Use files and commands on this computer.",
            },
          );
          return answer
            ? answer.next + " Request " + answer.requestId + "."
            : "Access changed. Reconnect to this computer.";
        } catch (error) {
          if (error instanceof ToolBlockedError) return error.message;
          throw error;
        }
      },
      notifier: machineAccessNotifier({
        onError: (error) => reportShellError(error),
        realtime,
        store,
      }),
      onAuditError: (sessionId, error) => reportShellAuditError(sessionId, error),
      onControlError: (runnerId, error) => reportShellControlError(runnerId, error),
      onAttemptEvidence: () => connectionMaintenance?.wake(),
      runners,
      store,
      wakes: computerWakes,
    });
    const attachmentStore = new AttachmentStore(database);
    const attachments = new AttachmentService({
      dataDirectory,
      store: attachmentStore,
      runTokens: runToolTokens,
    });
    deferStartupTask("Attachment garbage collection", () => attachments.collectGarbage());
    const triggerControlTokens = new TriggerControlTokenService({
      store: triggerStore,
      tokens,
    });
    const watchControlTokens = new WatchControlTokenService({ store: triggerStore, tokens });
    const watchBrowserTokens = new WatchCapabilityTokenService({
      audience: "opensteer-watch-browser-cdp",
      store: triggerStore,
      tokens,
    });
    renewProxyToken = async (identity, request) => {
      if (request.target.kind === "firing") {
        const scope = await triggerStore.activeFiringCapabilityScope({
          executionGeneration: request.target.executionGeneration,
          occurrenceId: request.target.occurrenceId,
          runnerBootId: identity.bootId,
          runnerId: identity.runnerId,
        });
        if (!scope) {
          return {
            browserCdp: null,
            mcp: null,
            reason: "Automation firing is no longer active.",
          };
        }
        const token = triggerControlTokens.issue(scope);
        const expiresAt = new Date(Date.now() + runCapabilityLifetimeSeconds * 1_000).toISOString();
        const hasBrowser = await browser.hasBrowserProfiles(
          scope.requestedBy,
          `trigger:${scope.occurrenceId}`,
        );
        return {
          browserCdp: hasBrowser ? { expiresAt, token } : null,
          mcp: { expiresAt, token },
        };
      }
      const scope = await triggerStore.activeWatchCapabilityScope({
        activationId: request.target.activationId,
        executionGeneration: request.target.executionGeneration,
        runnerBootId: identity.bootId,
        runnerId: identity.runnerId,
      });
      if (!scope) {
        return {
          browserCdp: null,
          mcp: null,
          reason: "Watch activation is no longer active.",
        };
      }
      const mcp = watchControlTokens.issue(scope);
      const hasBrowser = await browser.hasBrowserProfiles(
        scope.createdBy,
        `watch:${scope.activationId}`,
      );
      const browserCdp = hasBrowser ? watchBrowserTokens.issue(scope) : null;
      return {
        browserCdp,
        mcp,
      };
    };
    const managedWorkspace =
      managedHomeClaim && config.managedHome
        ? managedWorkspaceComputer({
            ...config.managedHome,
            ...(config.managedHome.personalLinux
              ? { mainEnvironment: personalConfig.environmentId }
              : {}),
            authority: {
              canonicalOrigin: config.canonicalOrigin.origin,
              deploymentId: deployment.id,
              hostKeyFingerprint,
            },
            ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
            database,
            runners,
            reread: () => wakeExecutionCoordinator(),
            mayWake,
            changed: () => runnerChanged(),
            waking: (anew) => {
              for (const sleep of runners.sleepingWorkspaces())
                managedWorkspace?.waking(sleep, anew);
            },
            refused: () => {
              for (const { runnerId, generation } of runners.wakeRefused())
                void store
                  .setDeviceAsleep(runnerId, null, generation)
                  .then(() => runnerChanged(), reportMutationFailure);
            },
            startsAnew: () => {
              if (runners.wakeStartsAnew()) runnerChanged();
            },
          })
        : undefined;
    watchService = new WatchService({
      ...(managedWorkspace
        ? {
            wakeDisconnected: (environmentId, signal) =>
              managedWorkspace.wakeWatch(environmentId, signal, (id) =>
                triggerStore.watchOwnerForWake(id),
              ),
          }
        : {}),
      runnerStore: store,
      browser,
      controlTokens: watchControlTokens,
      onChanged: () => realtime.publishTriggersChanged(),
      onError: (error, environmentId) => reportWatchReconciliationError(environmentId, error),
      runners,
      store: triggerStore,
      watchBrowserTokens,
    });
    const reportThreadNamingError = (error: unknown) =>
      console.error("Thread naming failed", error);
    const pluginVersions = async (ownerUserId: UserId) => [
      ...(await pluginStore.packages(ownerUserId)).map(({ id, name, digest }) => ({
        pluginId: id,
        name,
        digest,
      })),
      ...(await pluginService!.skillCache.versions(await pluginAgentStore.settings(ownerUserId))),
      ...(await companySkills.current()),
    ];
    const automationSecrets = new AutomationSecrets(integrationVault);
    const dispatcher = new HostCommandDispatcher({
      includedPolicy: policyFor,
      companyAccountSettled: (id) => companyAccounts?.isSettled(id) === true,
      automationSecrets,
      catalogs: harnessCatalogs,
      runnerRegistrationPending: (environmentId) => {
        const identity = runners.identityForEnvironment(environmentId);
        return identity !== undefined && registeringRunners.has(identity.connectionId);
      },
      onRunBound: (runId, bindingGeneration) =>
        trackLiveRun(runId, bindingGeneration).catch(reportMutationFailure),
      onRunAdmitted: (threadId) => {
        void naming?.request(threadId);
      },
      askToSignIn: async (runId, account) => {
        // The message may wait for an answer that nobody has looked at for a long time.
        catalogConvergence?.wake();
        try {
          return await openHomeAuthAsk(runId, "signed-out", { account });
        } catch (error) {
          reportMutationFailure(error);
          throw error;
        }
      },
      onConnectedRunDispatch: (runId, bindingGeneration, capabilities) => {
        if (dispatchedRunCapabilities.get(runId)?.bindingGeneration !== bindingGeneration)
          dispatchedRunCapabilities.set(runId, { bindingGeneration, capabilities });
      },
      ...(options.executionClock ? { executionClock: options.executionClock } : {}),
      requestResponseVault: integrationVault,
      runToolTokens,
      browser,
      executionLeaseMs: config.executionLeaseMs,
      skillPolicy: (ownerUserId) => pluginSettings.skillPolicy(ownerUserId),
      pluginVersions,
      attachments: attachmentStore,

      onTriggerChanged: () => realtime.publishTriggersChanged(),
      runners,
      store,
      triggerControlTokens,
      triggers: triggerStore,
      readAgentInstructions: (agentHome, signal) =>
        files.instructions(agentHome.computerId, signal),
    });
    inFlightTriggerOccurrenceIds = (runnerId, runnerBootId) =>
      dispatcher.inFlightTriggerOccurrenceIds(runnerId, runnerBootId);
    let reportDispatchError: (error: unknown, commandId: string) => void = (error, commandId) =>
      console.error("Runner command dispatch failed", commandId, error);
    const coordinator = new ExecutionCoordinator({
      onPending: (commands, signal) => {
        onStartable(commands);
        managedWorkspace?.onPending(commands, signal);
      },
      dispatcher,
      dispatcherId: `host:${process.pid}`,
      maxConcurrentDispatches: config.maxConcurrentDispatches,
      maxConcurrentTriggerPrograms: config.maxConcurrentTriggerDispatches,
      maxQueuedBytes: 64 * 1_024 * 1_024,
      maxQueuedCommands: 10_000,
      onDispatchError: (error, command) => reportDispatchError(error, command.id),
      store,
    });
    // Registration is the earliest proof that queued execution can make
    // progress. The hook is profile-neutral and changes only dispatch latency.
    wakeExecutionCoordinator = () => coordinator.wake();
    computerBack = (runnerId) => coordinator.computerBack(runnerId);
    dispatchingRunIds = () => coordinator.dispatchingRunIds();
    // Commands run concurrently across Threads, and a few at a time so the
    // database pool keeps room for Runner events, dispatch and reads.
    const admission = new KeyedAdmissionQueue({
      isTransactionConflict,
      maxInFlight: 4,
      maxQueuedBytes: 32 * 1_024 * 1_024,
      maxQueuedCommands: 5_000,
    });
    firingInterrupts = new FiringInterruptLoop({
      onWarn: (error, firing) => {
        app.log.warn(
          { err: error, occurrenceId: firing.occurrenceId },
          "Failed to interrupt running automation firing on pause; will retry",
        );
      },
      runners,
      store: triggerStore,
    });
    const commands = new CommandService({
      admission,
      onExecutionQueued: () => {
        coordinator.wake();
      },
      onInterruptFiring: (firing) => {
        firingInterrupts?.interrupt(firing);
      },

      store,
    });
    let reportContinuationError: (error: unknown) => void = () => undefined;
    const continuations = new ContinuationService({
      passwordSignIn: (operationId) => passwordSignIns.continuationState(operationId),
      commands,
      onError: (error) => reportContinuationError(error),
      requests: store.requests,
    });
    notifyIntegrationContinuations = () => continuations.notify();
    let reportAutomationFailureError: (error: unknown) => void = () => undefined;
    const automationFailures = new AutomationFailureService({
      commands,
      onError: (error) => reportAutomationFailureError(error),
      store: new AutomationFailureStore(database),
    });
    notifyAutomationFailures = () => automationFailures.notify();
    const quietTasks = new QuietTasks({
      store,
      commands,
      onError: (error) => console.error("Moving quiet tasks to Done failed", error),
    });
    const triggers = new TriggerService({
      runnerStore: store,
      onChanged: (triggerId) => realtime.publishTriggersChanged(triggerId),
      onInterruptFiring: (firing) => {
        firingInterrupts?.interrupt(firing);
      },

      onOccurrenceQueued: () => {
        coordinator.wake();
      },
      onWatchChanged: (triggerId) => {
        void watchService?.triggerChanged(triggerId);
      },
      publicUrl: config.canonicalOrigin,
      remoteOrigin: async () =>
        (await personalRemoteAccess?.status())?.route?.document.route.origin ?? null,
      secrets: automationSecrets,
      store: triggerStore,
      threads: store,
    });
    const messagingDemand = config.messagingDemand;
    const channels = new ChannelService({
      onError: (error) => app.log.error({ err: error }, "Channel ingress failed"),
      onChanged: () => {
        realtime.broadcast({ type: "host.connections-changed" });
        void commandRequestsForTools?.actions.observeChats().catch(reportMutationFailure);
      },
      channels: new ChannelStore(database),
      credentials,
      relay: messagingRelay,
      // A bridge calls the same task tools a connected agent does; they exist once the MCP
      // service is built below, before messaging starts.
      bridgeTools: () => {
        if (!agentToolsLate) throw new Error("The task tools are not ready yet");
        return agentToolsLate;
      },
      onAccountEnded: () => void driveConnectionCleanups(),
      online: isRunnerConnected,
      restorePending,
      ...(messagingDemand
        ? {
            ensureRuntime: async () => {
              await fetchUntil(stopping.signal)(messagingDemand.url, {
                headers: {
                  authorization: `Bearer ${messagingDemand.token}`,
                },
                method: "POST",
                redirect: "error",
                signal: AbortSignal.timeout(30_000),
              });
            },
          }
        : {}),
      store,
    });
    channelService = channels;
    const requestHold = new RequestHold({
      store,
      continuations,
      realtime,
      onStopped: () => {
        wakeExecutionCoordinator();
      },
      onError: (error) => app.log.error({ err: error }, "A Request hold could not read"),
    });
    const deviceNeedAsk = new DeviceNeedAsk({
      database,
      requests: store.requests,
      hold: requestHold,
      longHold: (caller) => longRequestHold(caller.claims.runId),
      asked: (deviceId, options) =>
        deviceAskReconciler?.watch(options?.force ? deviceId : undefined),
      caughtUp: (deviceId, permissions, signal) =>
        devices.permissionsCaughtUp(deviceId, permissions, signal),
    });
    const placeContext = new PlaceContextService({
      browser,
      computerUse,
      devices,
      store,
    });

    const threadService = new ThreadService({
      ...(managedWorkspace ? { workspaceFor: managedWorkspace.workspaceFor } : {}),
      store,
      requestResponseVault: integrationVault,
      commands,
      runners,
      placeContext,
      browser,
      onIntegrationContinuation: notifyIntegrationContinuations,
    });
    const watchStop = (userId: UserId, id: string, stoppedAt: Date) =>
      connectionStore.watchStop(userId, id, stoppedAt).catch(reportMutationFailure);
    await threadService.recoverAgentStops(database, watchStop);
    const movedWork = new FollowingWork({
      store,
      connectedBoot: (environmentId) =>
        runners.identityForEnvironment(environmentId)?.bootId ?? null,
      companyAccounts: async () => companyAccounts?.settled(),
      accountsKnown: (environmentId) =>
        catalogResetCompleted.has(
          runners.identityForEnvironment(environmentId)?.connectionId ?? "",
        ),
      onAccountAdded: (environmentId) => administrationCatalogs?.schedule(environmentId),
      onTakenOver: () => resourceRevisions.bump("environment"),
      onError: (error) =>
        app.log.warn({ err: error }, "Placing work on the new main computer failed"),
    });
    const productHandlers = new ProductToolHandlers({
      deploymentId: deployment.id,
      execution,
      requestResponseVault: integrationVault,
      questionNotices: (taskQuestions = new TaskQuestionNotices({
        database,

        wake: () => coordinator.wake(),
        onError: (error) => app.log.warn({ err: error }, "Task question notice failed"),
      })),
      threads: threadService,
      realtime,
      computerUse,
      tabs,
      supportsLoginFill: (scope) => {
        const runner = runners.identityForEnvironment(scope.environmentId);
        return (
          runner?.runnerId === scope.runnerId &&
          runner.bootId === scope.runnerBootId &&
          runner.modules.agents?.loginFill === 1
        );
      },
      placeContext,
      onBrowserUsage: (credits) => browser.announceUsage(credits),
      browserSources,
      savedLogins,
      needAsk: deviceNeedAsk,
      browser,
      canRunHarness: (environmentId, driverKind) =>
        runners.canRunHarness(environmentId, driverKind),
      assertAccessMode: (environmentId, driverKind, accessMode) =>
        assertAccessModeEnforceable(
          runners,
          environmentId,
          driverKind,
          accessMode,
          store.company.policy,
        ),
      commands,
      isEnvironmentConnected: (environmentId) => runners.isAvailable(environmentId),
      takesWork: (environmentId) => runners.takesWork(environmentId),

      store,
    });
    // Signs the owner's private app cookies.
    const appOriginSigningKey = createHmac("sha256", config.authSecret)
      .update("opensteer-app-cookie-v1")
      .digest();
    // The Hosted Apps client is created before the Host's logger is available.
    let logHostedApps = (message: string, details: Record<string, unknown>) =>
      console.warn(message, details);
    const hostedAppsClient = new HostedAppsClient({
      releaseTrack: process.env.OPENSTEER_RELEASE_TRACK === "beta" ? "beta" : "stable",
      ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
      log: (message, details) => logHostedApps(message, details),
      accountLink: async () => {
        const row = await database
          .selectFrom("personalRemoteAccountLink")
          .select(["issuer", "hostCredential"])
          .where("singletonKey", "=", "opensteer-account")
          .where("state", "=", "active")
          .executeTakeFirst();
        if (!row?.hostCredential) return null;
        const issuer = config.personalAccountIssuer?.origin ?? row.issuer;
        if (!issuer) return null;
        return { issuer, hostCredential: row.hostCredential };
      },
    });
    const hosting = new PluginHosting({
      restorePending,
      dataDirectory,
      plugins: pluginStore,
      hosting: new PluginHostingStore(database),
      pages: pagesPart,
      collectSources: ({ agentHome, folder }) =>
        collectAppSources({ files, agentHome, folder, portable: true }),
      agentHome: agentHomeFolder,
      runnerActivity,
      changed: (owner, pluginId) => pluginsChanged(owner, { pluginIds: [pluginId] }),
      hostedApps: hostedAppsClient,
    });
    const currentPluginVersions = async () => {
      const owner = await personalDeploymentOwner(database);
      return owner ? pluginVersions(owner) : [];
    };
    // Serialize the inventory reads so an older snapshot cannot overwrite a newer one.
    let pluginSyncPending = Promise.resolve();
    queuePluginSync = (identity) => {
      pluginSyncPending = pluginSyncPending
        .then(async () => {
          const targets = identity ? [identity] : runners.pluginSyncRunners();
          if (!targets.some((runner) => runners.isCurrentConnection(runner))) return;
          const versions = await currentPluginVersions();
          const manifestId = randomUUID();
          for (const runner of targets) {
            if (!runners.isCurrentConnection(runner)) continue;
            // Enqueue in snapshot order without waiting for a slow peer to write.
            void runners
              .sendPluginsSync(runner.runnerId, {
                manifestId,
                versions,
                ...sources.issueRunnerSyncToken(runner),
              })
              .catch(reportMutationFailure);
          }
        })
        .catch(reportMutationFailure);
    };
    const staticDistribution = config.webDistribution
      ? await HostStaticDistribution.load({
          ...config.webDistribution,
          expectedBuildId: personalWebBuildId,
        })
      : undefined;
    const discoveryEnvelope = signHostDiscovery(keys, {
      canonicalOrigin: deployment.canonicalOrigin,
      deploymentId: deployment.id,
      hostInstanceId: deployment.activeHostInstanceId,
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: {
        kind: deployment.deploymentShape.kind,
      },
    });
    harnessAuthenticationCoordinator = new HarnessAuthenticationCoordinator({
      harnesses: store,
      runners,
    });
    harnessAuthenticationCoordinator.onAuthenticated((_environmentId, harnessInstanceId) => {
      void (async () => {
        // A task with an open question waits on that, so its question is settled first.
        if (store.requests.mayNeedHomeAuth(harnessInstanceId))
          await settleAccountRequests(harnessInstanceId, { includeUsageLimit: true }).catch(
            reportMutationFailure,
          );
        await endUsageLimitsAtSignIn(database, harnessInstanceId);
      })().catch(reportMutationFailure);
    });
    companyAccounts = new CompanyAccounts({
      store,
      catalogs: harnessCatalogs,
      definitions: administrationCatalogs,
      runners,
      authentication: harnessAuthenticationCoordinator,
      mainEnvironment: async () =>
        (await store.listEnvironments()).find(({ kind }) => kind === "main")?.id ?? null,
      digestKey: commandSecretDigestKey,
      // As for the company's plugins: in development its services stand on this computer.
      leadsHere: async (url) => config.mode !== "development" && (await leadsToThisComputer(url)),
      report: (applied, accounts) => company.reportAccounts(applied, accounts),
      mainComputer: speaksForComputer,
      admit: () => sealedHome.admit("the company's AI accounts"),
      wakeExecution: () => wakeExecutionCoordinator(),
      onError: reportMutationFailure,
      ...(options.executionClock ? { clock: options.executionClock } : {}),
    });
    if (managedWorkspace && config.managedHome?.personalLinux) {
      included = includedDelivery({
        store,
        runners,
        catalogs: harnessCatalogs,
        definitions: administrationCatalogs,
        authentication: harnessAuthenticationCoordinator,
        environmentId: personalConfig.environmentId,
        isComputer: async (owner) =>
          (await managedWorkspace.identify(database, owner))?.environmentId ===
          personalConfig.environmentId,
        current: aiPolicy.current,
        changed: () => {
          void runnerChanged();
          wakeExecutionCoordinator();
        },
      });
    }
    const setUpAccounts = companyAccounts;
    store.company.subscribe(() => {
      // Which accounts, models, modes and devices may be used is read with the limits.
      announceResources("harness", "harness-catalog", "environment", "machine");
      // Computers fetch the company's skills before a Run needs them.
      queuePluginSync();
      const { policy } = store.company;
      if (policy?.only.has("computers"))
        void runners.disconnectOtherComputers(notAllowedBy(policy)).catch(reportMutationFailure);
      if (!authenticator.devicesAllowed)
        void identity.disconnectRemoteSessions().catch(reportMutationFailure);
      // Whatever waited for a limit, or a suspension, to go.
      wakeMainComputerWork();
    });
    const localBootstrap = localSetupToken
      ? new LocalBootstrapService({
          publicUrl: config.canonicalOrigin,
          requireSetupCredential: exposurePolicy.localOwnerClaim,
          runners: runnerAuthenticator,
          setupToken: localSetupToken,
          store,
        })
      : undefined;
    const authenticator = new HostAuthenticator({
      identity,
      onAuthenticatedSession: async () => {
        await initializePersonal();
      },
      ...(personalRemoteAccess ? { personalRemote: personalRemoteAccess } : {}),
      publicUrl: config.canonicalOrigin,
      homeOrigins: () => homeAddresses.current().origins,
      company: store.company,
    });
    // This Home's own problems and the one report it sends, on its own timer (outside any
    // connection's Disconnect set: never sent for a connection or a Run).
    const homeProblems = new HomeProblems({
      database: store.database,
      dataDirectory: resolve(config.dataDirectory),
      home: homeHealthKind(config),
      readsMachineStatus: config.machineStatus === "root-maintenance",
      version: process.env.OPENSTEER_RELEASE_VERSION ?? "0.0.0",
      destination: problemReportDestination(config),
      fetch: fetchUntil(
        stopping.signal,
        config.managedHome ? options.accountControlFetch : undefined,
      ),
    });
    // The person's commands and the agents' run on these same services. All are required here, so
    // neither side can miss one.
    const administrationServices: Required<AdministrationDependencies> = {
      authenticator,
      includedAccount: aiPolicy.includedAccount,
      store,
      commands,
      browser,
      browserSources,
      shellControl: requiredService(shellHub, "Shell session hub"),
      computerApps,
      runners,
      channels: { service: channels, relay: messagingRelay },
      realtime,
      ownerProfile,
      deviceDrivers: {
        screenDriver: (id) => computerApps.screenDriverConnection(id),
        change: (input, commit) => changeDeviceDrivers({ store, computerApps }, input, commit),
      },
      integrations: { continuations, devices },
    };
    const administration = new AdministrationToolHandlers(
      new AdministrationService(administrationServices, (id) =>
        administrationCatalogs?.schedule(id),
      ),
      managedWorkspace?.workspaceFor,
    );
    // Only taking authority away, so the Home's own removal needs no command (AGENTS.md rule 2).
    removeTemporaryComputer = async (runnerId, connectionGeneration) =>
      removeDevice(
        administration.service.dependencies,
        runnerId,
        (await personalSettings(database)).ownerId,
        { temporaryExpiry: { connectionGeneration } },
      );
    const pluginCatalog = new PluginCatalog(
      new CatalogFeed({
        url: options.pluginCatalog?.url ?? officialCatalogUrl,
        signal: stopping.signal,
        directory: join(dataDirectory, "plugin-catalog"),
        minimumEpoch: defaultPluginsEpoch,
      }),
      options.pluginCatalog?.defaults ?? [],
      store.company,
    );
    const catalogue = new PluginCatalogue({
      plugins: pluginStore,
      server: servers,
      hosting,
      catalog: { standing: () => pluginUpdater.standing() },
      settings: pluginAgentStore,
      accounts: (ids) => pluginAccountRecords(database, ids),
    });
    pluginTabPages = catalogue;
    const previews = new TaskPreviews(
      (owner, task) => taskPreviewComputer(database, owner, task),
      pluginTunnel,
    );
    const pluginPages = new PluginPages({
      previews,
      catalogue,
      plugins: pluginStore,
      assertOwner: (userId) => requirePersonalOwner(database, userId),
      pages: pagesPart,
      server: servers,
      sandbox: pluginService,
      screens: ui,
    });
    // A plugin whose version changed or which was removed: its page tickets, open responses and
    // bridge streams end now, not at their next recheck.
    const pluginRevocations = new Set<(pluginId: AppId) => void>();
    const pluginRevoked = (pluginId: string) => {
      pluginPages.forget(pluginId);
      for (const listener of pluginRevocations) listener(AppIdSchema.parse(pluginId));
    };
    hosting.onRevoked((pluginId, accessIds) => {
      if (!accessIds) pluginRevoked(pluginId);
    });
    // A phone interface's screens end with their build: the same revocation as a plugin's page.
    ui.onScreensRevoked(pluginRevoked);
    const sandboxPart = new SandboxPart({
      service: pluginService,
      folder: (directory) =>
        withFolderPluginPackage({ directory, files, install: pluginSourceFiles }),
    });
    const publisher = new PluginPublisher({
      database,
      plugins: pluginStore,
      pages: pagesPart,
      sandbox: sandboxPart,
      server: servers,
      hosting,
      connections: connectionStore,
      catalog: pluginCatalog,
      computers: (owner, platforms) => pluginComputers(database, owner, platforms),
      agentHome: agentHomeFolder,
      deviceRunner: async (deviceId) => (await store.getDeviceSelfRunnerId(deviceId)) ?? undefined,
      restorePending,
      runnerActivity,
      revoked: pluginRevoked,
      cancelPlugin: (owner, plugin) =>
        pluginExecutions?.forgetPlugin(owner, plugin) ?? Promise.resolve(),
      changed: pluginsChanged,
      onError: (error) => app.log.warn({ err: error }, "Plugin follow-up failed"),
    });
    pluginPublisher = publisher;
    const pluginChanges = new KeyedMutationQueue();
    const pluginSteps = {
      catalog: pluginCatalog,
      plugins: pluginStore,
      publisher,
      server: servers,
      computers: (owner, platforms) => pluginComputers(database, owner, platforms),
      working: (pluginId) => pluginExecutions?.working(pluginId) ?? Promise.resolve(false),
      serialize: (pluginId, work) => pluginChanges.run(pluginId, work),
      onError: (error) => app.log.error({ err: error }, "Plugin update failed"),
    } satisfies Omit<PluginUpdaterOptions, "changed" | "directory" | "releaseVersion">;
    const pluginUpdater = new PluginUpdater({
      ...pluginSteps,
      stopping: stopping.signal,
      company: { begin: (context) => companyPlugins.begin(context) },
      changed: (owner, pluginId) => pluginsChanged(owner, { pluginIds: [pluginId] }),
      directory: join(dataDirectory, "plugin-catalog"),
      releaseVersion: config.webDistribution?.expectedHostVersion ?? "development",
    });
    const companyPlugins = new CompanyPlugins({
      ...pluginSteps,
      company: store.company,
      updater: pluginUpdater,
      changed: pluginsChanged,
      ended: async (owner, pluginId) => {
        pluginRevoked(pluginId);
        await pluginExecutions?.cancelPlugin(owner, pluginId, "account");
      },
      engineChanged: () => pluginService!.companyChanged(),
      leadsHere: (url) => config.mode !== "development" && isThisComputer(url),
      digest: (value) =>
        createHmac("sha256", commandSecretDigestKey).update(`company\0${value}`).digest("hex"),
      provideAccounts: async (plugin, accounts) => {
        const release = sealedHome.admit("the accounts of a company's plugin");
        if (!release) throw await sealedHome.refusal();
        try {
          return await pluginService!.provideAccounts(
            { plugin, accounts },
            { caller: "personal", mode: "automatic" },
          );
        } finally {
          release();
        }
      },
      report: (applied, plugins) => company.reportPlugins(applied, plugins),
    });
    const pluginTools = new PluginToolHandlers({
      access: () => accessAsk,
      service: pluginService,
      localProviders: providerNames,
      authority: pluginAuthority,
      executions: pluginExecutions,
      agentWork: () => agentWork,
      command: (call) => commandTools.opensteer_command(call),
      store,
      settings: pluginAgentStore,
      removed: pluginRevoked,
      changed: pluginsChanged,
      owner: () => pluginOwnerApi,
      catalog: pluginCatalog,
      exportFiles: async (caller, directory, source, authorize, signal) => {
        requirePluginRun(caller);
        await exportPluginSource(files, directory, source.files, authorize, signal);
      },
    });
    const pluginOwnerApi = new PluginOwnerApi({
      service: pluginService,
      publisher,
      catalogue,
      plugins: pluginStore,
      catalog: pluginCatalog,
      updater: pluginUpdater,
      company: companyPlugins,
      changes: pluginChanges,
      hosting,
      server: servers,
      connections: connectionStore,
      call: (owner, input, signal, generation) =>
        pluginExecutions!.callOwner(owner, input, signal, generation),
      pages: pluginPages,
      webhooks: { service: pluginService, origin: () => pluginService!.webhookOrigin() },
      settings: pluginAgentStore,
      accountLinked: (input) => pluginTools.accountLinked(input),
      assertOwner: (userId) => requirePersonalOwner(database, userId),
      access: async (owner, pluginId) =>
        (await pluginAccessView(database, owner, null, pluginUpdater, pluginId))[0],
      cancelPlugin: (owner, plugin, reason) =>
        pluginExecutions?.cancelPlugin(owner, plugin, reason) ?? Promise.resolve(),
      changed: pluginsChanged,
      pagePublished: () => personalTelemetry?.emitFeature("app_publish"),
      recordWorkflowStart: (owner, subject, pluginId, key) =>
        recordWorkflowStart(database, owner, subject, pluginId, key),
    });
    pluginOAuth = new PluginOAuthService({
      admit: () => sealedHome.admit("a plugin's sign-in"),
      plugins: pluginService,
      store: new PluginOAuthStore(database, integrationVault),
      attempts: integrationAuthAttempts,
      get origin() {
        return homeAddresses.connectionOrigin();
      },
      owner: () => personalOwnerId(database),
      admitAccount: (plugin, account) => assertPluginAllowed(database, plugin, { account }),
      ...(hostedOAuthBroker
        ? {
            broker: {
              client: hostedOAuthBroker.broker,
              deploymentAuthorityDigest: hostedOAuthBroker.deploymentAuthorityDigest,
            },
          }
        : {}),
      accountLinked: (input) => pluginTools.accountLinked(input),
      changed: (owner) => pluginsChanged(owner),
    });
    // An external agent's direct work: its open work, operations and the person's answers to them.
    let reportAgentWorkError: (error: unknown) => void = () => {};
    // The browser for connected agents: scripts kept to the reviewed profile, and raw CDP.
    const browserScriptConfinement = new BrowserScriptConfinement();
    const browserScripts = new BrowserScriptService({
      browser,
      store,
      tabs: browserScriptConfinement.tabs(tabs),
      ...(options.replWorkerEntry ? { workerEntry: options.replWorkerEntry } : {}),
      workingIn: (bindingId, tabId) => agentWork.liveWork.note(bindingId, tabId),
    });
    const agentWork = new AgentWorkService({
      store,
      ...(options.agentOperationHoldMs === undefined
        ? {}
        : { holdMs: options.agentOperationHoldMs }),
      // Everything one generation of an agent's work holds ends with it: raw CDP, browser
      // scripts and their attachments, plugin runs, and its computer work (the app, then the
      // script). Its place actors read their standing again and clear.
      closeBinding: (bindingId, reason) => {
        browser.closeStandardCdpForBinding(bindingId, reason);
        browser.invalidateAgentPlaceAuthority(parseAgentWorkBinding(bindingId)!.connectionId);
        void pluginExecutions?.stopForBinding(bindingId).catch(reportAgentWorkError);
        void browserScripts
          .closeBrowserScriptsForBinding(bindingId)
          .catch((error: unknown) => reportAgentWorkError(error));
        return endAgentWorkComputers(bindingId, {
          computerUse,
          devices,
        });
      },
      onError: (error) => reportAgentWorkError(error),
      // After a narrowing, reset old script contexts and release tabs the new grant cannot reach.
      resetBinding: (bindingId, revision) =>
        browserScripts.resetBrowserScriptsForBinding(bindingId, revision),
      releaseBindingPlaces: (bindingId) => browser.releaseHolds(bindingId),
      pruneBindingTabs: (...args) => browser.pruneBindingTabs(...args),
      // What an agent is doing now goes to the person who owns the Home, and to no one else.
      onLiveWork: (ownerUserId, notice) =>
        realtime.sendToUsers([ownerUserId], { type: "host.agent-live", ...notice }),
    });
    agentWorkLate = agentWork;
    onAgentRequestClosed = (requestId) => agentWork.requestClosed(requestId);
    const countedForSeal = <T>(apply: () => Promise<T>): Promise<T> =>
      sealedHome.count("an agent's command", apply);
    const triggerTools = new TriggerToolHandlers(triggers, store, {
      requests: () => commandRequestsForTools,
      secretDigestKey: commandSecretDigestKey,
      counted: countedForSeal,
    });
    const tabTools = new TabToolHandlers(tabs, agentWork, (owner, grant) =>
      shownDeviceThings(store.database, owner, grant),
    );
    const accessAsk = new AccessAsk(
      database,
      () => commandRequests,
      requestHold,
      (caller) => longRequestHold(caller.claims.runId),
      realtime,
    );
    const screens = new ScreenTools({ database, realtime, store, tabs, work: agentWork });
    const commandTools = new CommandTools({
      screens,
      database,
      reads: () => personReadHandlers,
      authentication: harnessAuthenticationCoordinator,
      registry: agentCommandRegistry({
        administration: administration.service,
        automations: triggerTools,
        ui,
        plugins: pluginOwnerApi,
        tabs: tabTools,
        threads: threadService,
        requests: productHandlers,
        access: () => accessCommand,
        owner: () => ownerCommandRun,
      }),
      requests: () => commandRequestsForTools,
      administration,
      secretDigestKey: commandSecretDigestKey,
      counted: countedForSeal,
      company: () => company.state(),
    });
    const agentCallers = new AgentCallerResolver({
      store,
      runs: runToolTokens,
      triggers: triggerControlTokens,
      watches: watchControlTokens,
      connections: connections.authenticator,
    });
    const scriptReview = {
      store,
      requestHold,
      longRequestHold: (caller: import("../mcp/agent-caller.js").RunCaller) =>
        longRequestHold(caller.claims.runId),
    };
    const transcriptFileServices = createTranscriptFileServices({
      homeReady: (runnerId) => {
        const runner = runners.identityForRunner(runnerId);
        if (
          runner?.runnerKind !== "main" ||
          !runner.capabilities.includes(agentHomeFilesCapability)
        )
          return undefined;
        return runners.isAgentHomeReady(runnerId);
      },
      wake: async (runnerId, signal, reply) => {
        const here = () =>
          reply ? runners.isAgentHomeReady(runnerId) : runners.isRunnerConnected(runnerId);
        if (!computerWakes.wakes(runnerId) || here()) return false;
        const failure = await computerWakes.wake({
          runnerId,
          ownerId: (await personalSettings(database)).ownerId,
          here,
          signal,
        });
        if (reply && failure)
          throw new OpensteerError({
            code: "runner_offline",
            reason: "device-asleep",
            message: failure,
          });
        return failure === null;
      },
      authSecret: config.authSecret,
      dataDirectory,
      deploymentId: deployment.id,
      access: new TranscriptFileAccess({
        home: files,
        attachments,
        outputImageStore,
        admit: ({ userId, threadId }) =>
          admitTranscriptFiles(database, { ownerId: userId, threadId }),
        taskRoot: (context, runId) => transcriptTaskRoot(database, context, runId),
        taskFolder: (userId, place) => taskFolderRoot(database, userId, place),
        outputImages: (input) => resolveThreadOutputImages(database, input),
        outputImage: (input) => readThreadOutputImage(database, input),
      }),
      guardRead: ({ sessionId }) => realtime.guardRead(AuthSessionIdSchema.parse(sessionId)),
      authorizeMedia: async ({ sessionId, userId }) =>
        Boolean(
          await database
            .selectFrom("authSessions")
            .innerJoin("users", "users.id", "authSessions.userId")
            .select("authSessions.id")
            .where("authSessions.id", "=", AuthSessionIdSchema.parse(sessionId))
            .where("authSessions.userId", "=", userId)
            .where("authSessions.expiresAt", ">", new Date())
            .where("authSessions.absoluteExpiresAt", ">", new Date())
            .where("users.disabledAt", "is", null)
            .executeTakeFirst(),
        ),
    });
    const agentTools = (agentToolsLate = new OpensteerMcpService({
      linkOrigin: () => homeAddresses.questionOrigin(),
      savedLogins,
      pluginExecutions,
      requestHold,
      longRequestHold: (caller) => longRequestHold(caller.claims.runId),
      realtime,
      onToolError: (error, tool) => app.log.error({ err: error, tool }, "Agent tool failed"),
      callers: agentCallers,
      store,
      handlers: agentToolHandlers({
        visuals: visualTools(transcriptFileServices.access, commands),
        administration,
        commands: commandTools,
        plugins: pluginTools,
        tabs: tabTools,
        screens,
        discoverSources: { tabs },
        browser: new BrowserToolHandlers({
          review: scriptReview,
          agentWork,
          tabs,
          scripts: browserScripts,
          confinement: browserScriptConfinement,
          profiles: (ownerId) => browser.listProfiles(ownerId),
          requireDevice: async (runnerId) => {
            const deviceId = await store.requireSelfDeviceId(runnerId);
            await requireDeviceAccess(
              database,
              deviceId,
              "browser",
              runners.isRunnerConnected(runnerId),
              {
                asleep: runners.isRunnerAsleep(runnerId),
                stopped: runners.agentsStoppedSince(runnerId) !== null,
              },
            );
            return deviceId;
          },
          issueTicket: (input) => browser.issueStandardCdpTicket(input),
          browserConnectionOrigin: (origin) => homeAddresses.browserConnectionOrigin(origin),
        }),
        agentPerson: new AgentPersonTools({
          agentWork,
          tabs,
          browser,
          logins: savedLogins,
          store,
        }),
        product: productHandlers,
        devices: new DeviceToolHandlers({
          scripts: scriptReview,
          devices,
          access: accessAsk,
          agentWork,
          needAsk: deviceNeedAsk,
        }),
        triggers: triggerTools,
      }),
    }));
    pluginHomeCalls = new PluginHomeCalls({
      database,
      homeTools: new PluginHomeTools(database, agentTools),
      authority: pluginAuthority,
      callOwner: (...input) => pluginExecutions!.callOwner(...input),
      engineProcess: () => pluginService?.currentEngine() ?? null,
    });
    // Disconnect and expiry share one durable cleanup; one pass at a time drives every open one.
    const connectionEffects = connectionCommandEffects({
      store,
      closeLineage: async (connectionId, minimumGrantRevision) => {
        if (minimumGrantRevision === undefined) {
          browser.closeStandardCdpForConnection(connectionId, "Agent connection authority ended.");
          await closeLegacyCdpForConnection(browser, connectionId, (bindingId) =>
            store.bindingAgentConnectionId(bindingId),
          );
        }
        await agentTools.closeLineage(connectionId, minimumGrantRevision);
      },
      stopper: {
        stopAgentWork: (attempt, cleanup, settle) =>
          agentWork.stopAgentWork(
            { connectionId: attempt.id, generation: attempt.generation },
            connectionCleanupEnding(cleanup.reason),
            settle,
          ),
        stopDirectOperation: (attempt, cleanup) =>
          agentWork.stopDirectOperation(attempt.id, connectionCleanupEnding(cleanup.reason)),
        async stop(attempt, cleanup) {
          if (attempt.kind === "standard-cdp") {
            browser.stopStandardCdpAttempt(attempt.id);
            if (attempt.runnerId && attempt.standardCdpRecovery)
              return browser.reconcileConfinedStandardCdpAttempt(
                attempt.runnerId,
                attempt.standardCdpRecovery,
              );
            return;
          }
          if (attempt.kind === "plugin") {
            return pluginExecutions?.stopConnectionExecution(attempt.id, cleanup.connectionId);
          }
          if (attempt.kind === "plugin-server")
            return stopPluginServerAttempt(store.database, attempt.id, hosting, servers);
          // A shell its Run opened on another computer: cut here, and ended by that computer's
          // close receipt on the stream it was opened on, or by losing that stream (A4).
          if (attempt.kind === "shell") return shellHub?.stopConnectionAttempt(attempt);
          if (
            attempt.kind !== "occurrence" &&
            attempt.kind !== "run-attempt" &&
            attempt.kind !== "watch"
          )
            return;
          if (!attempt.environmentId || attempt.generation === null) return;
          if (attempt.kind === "run-attempt")
            await drainLegacyRunCdp(browser, attempt.runId, attempt.generation);
          const identity = runners.identityForEnvironment(attempt.environmentId);
          if (!identity || identity.runnerId !== attempt.runnerId || !attempt.runnerBootId) return;
          if (identity.bootId !== attempt.runnerBootId) return "contact-lost";
          const supportsStop = identity.capabilities.includes(attemptStopStateCapability);
          if (attempt.kind === "watch" && !supportsStop) {
            watchService?.changed(attempt.environmentId);
            return;
          }
          if (
            attempt.kind === "occurrence" &&
            !identity.capabilities.includes(triggerStopGenerationCapability)
          )
            return;
          const stopId = store.connectionStopId(attempt);
          const stop = { id: stopId, bootId: attempt.runnerBootId };
          const base = {
            commandId: stopId,
            correlationId: CorrelationIdSchema.parse(stopId),
            environmentId: attempt.environmentId,
          };
          const receipt = await runners.dispatch(
            attempt.kind === "occurrence"
              ? {
                  ...base,
                  type: "trigger.interrupt",
                  occurrenceId: attempt.id,
                  executionGeneration: attempt.generation,
                  ...(supportsStop ? { stop } : {}),
                }
              : attempt.kind === "watch"
                ? {
                    ...base,
                    type: "watch.reconcile",
                    desired: [],
                    reconcileGeneration: 1,
                    stop: {
                      ...stop,
                      activationId: attempt.id,
                      executionGeneration: attempt.generation,
                    },
                  }
                : {
                    ...base,
                    type: "run.interrupt",
                    runId: attempt.runId,
                    threadId: attempt.threadId!,
                    bindingGeneration: attempt.generation,
                    ...(supportsStop ? { stop } : {}),
                  },
            AbortSignal.timeout(3_000),
            { connectionGeneration: identity.connectionGeneration },
          );
          if (supportsStop && (receipt.stopState === "ended" || receipt.stopState === "never-seen"))
            return "ended";
          return undefined;
        },
      },
      onFailure: (error, connectionId) =>
        app.log.warn({ err: error, connectionId }, "A connected agent's work did not stop"),
      afterStop: (connectionId, _reason, cause) =>
        agentWork.closeConnection(
          AgentConnectionIdSchema.parse(connectionId),
          false,
          connectionCleanupEnding(cause),
        ),
    });
    const driveConnectionCleanups = () =>
      connectionEffects.driveCleanups().finally(() => connectionMaintenance?.wake());
    // As the company allows no other agents, what they have under way ends by the same cleanup, and
    // what they queued waits (`connectionState`). The maintenance does it, as it starts and as the
    // company changes, and tries again what it left undone.
    let agentsWereHeld = false;
    const agentsMayChange = async () => {
      const held = agentsHeld(database) !== null;
      if (held === agentsWereHeld) return;
      agentsWereHeld = held;
      try {
        if (held) {
          await connectionStore.endAllWork();
          await driveConnectionCleanups();
        }
        await refreshAgentQueues(database);
      } catch (error) {
        agentsWereHeld = !held;
        throw error;
      }
      onConnectionsChanged();
    };
    store.company.subscribe(() => connectionMaintenance?.wake());
    const stopLineage: typeof connectionEffects.stopLineage = (...connection) =>
      connectionEffects.stopLineage(...connection).finally(() => connectionMaintenance?.wake());
    const commandRequestStore = new CommandRequestStore(store.database, store.requests);
    const commandRequests = (commandRequestsForTools = new CommandRequestService({
      offersBrowserExits: () => offersBrowserExits(browser.hosted),
      store: commandRequestStore,
      database: store.database,
      requests: store.requests,
      interfaces: (owner) => ui.get(owner),
      catalogs: store.harnessCatalogView,
      pluginLinks: (owner, pluginId) => pluginTools.accountLinks(owner, pluginId),
      pluginWebhooks: (owner, pluginId) => pluginTools.webhookStatuses(owner, pluginId),
      chromeConnected: (owner, id) => browserSources.connected(owner, id),
      signInSource: browserSources.proposedSignInSource.bind(browserSources),
      onObservationError: reportMutationFailure,
      // Where an automation's script would run on this Home's own computer (T4).
      homeKind: personalHomeKind(config),
    }));
    // An approval cut off by a restart may have taken effect: it is unknown, never run again.
    await commandRequestStore.recoverRunning();
    if (!isFreshDeploymentBoot)
      void commandRequests.actions.recoverActions().catch(reportMutationFailure);
    // A command that was acting outside the database when the Home stopped may have happened.
    await recoverCommandAttempts(store.database);
    // A copy of Agent home on the Home's own Linux computer is read there, never from this disk.
    const agentHomeAwake = (computerId: RunnerId, signal: AbortSignal) =>
      prepareAgentHomeCopy(
        requiredService(runnerRegistry, "Runner registry"),
        computerId,
        signal,
        async (wakeSignal) => {
          const owner = (await personalSettings(database)).ownerId;
          await requiredService(managedWorkspace, "Personal computer").request(
            owner,
            personalConfig.environmentId,
            wakeSignal,
          );
        },
      );
    const agentHomeTree = agentHomeApart
      ? async (agentHome: { readonly computerId: RunnerId }, signal: AbortSignal) => {
          const registry = requiredService(runnerRegistry, "Runner registry");
          await agentHomeAwake(agentHome.computerId, signal);
          return pullAgentHomeTree(
            {
              relay: runFileRelay,
              request: (runnerId, request, requestSignal, bindTransfer) =>
                registry.requestHomeFile(runnerId, request, requestSignal, bindTransfer),
            },
            agentHome.computerId,
            signal,
          );
        }
      : undefined;
    const homeWithAgents = async () => {
      const agentHome = (await findPersonalSettings(database))?.agentHome;
      if (!agentHome) throw new Error("This Home has no Agent home to copy");
      return agentHome;
    };
    const copying = (id: string) =>
      runnerRegistry
        ?.identityForRunner(id as RunnerId)
        ?.capabilities.includes(agentHomeCopyCapability) === true;
    const copyPause = copyPauseMonitor();
    const moveCopies = new MoveCopies({
      spareNetwork: async () => (await copyPause()) !== null,
      open: async (offer, name) =>
        name === "agent-home" && agentHomeApart
          ? agentHomeCopy({
              archiveId: offer.archiveId,
              deploymentId: deployment.id,
              dataKey: transferCopySecrets(offer, name).dataKey,
              relay: runFileRelay,
              request: (runnerId, request, signal, bind) =>
                requiredService(runnerRegistry, "Runner registry").requestHomeFile(
                  runnerId,
                  request,
                  signal,
                  bind,
                ),
              computer: async () => (await homeWithAgents()).computerId,
              awake: agentHomeAwake,
            })
          : localCopy({
              dataDirectory,
              deploymentId: deployment.id,
              offer,
              name,
              trees: copiedTrees(name, dataDirectory, (await homeWithAgents()).path),
              ...(name === "host" &&
              config.postgresBinDirectory &&
              moveCopies.takesDatabase(offer.transferId)
                ? {
                    database: {
                      databaseUrl: config.databaseUrl,
                      binDirectory: config.postgresBinDirectory,
                      onError: (error: unknown) =>
                        app.log.warn({ err: error }, "The database can't go ahead of this move"),
                    },
                  }
                : {}),
            }),
      // Not a computer from before copies, nor one that is not connected.
      reach: async (target, signal) => {
        if (target.kind === "device" && !copying(target.deviceId)) return false;
        if (!agentHomeApart) return true;
        const { computerId } = await homeWithAgents();
        await agentHomeAwake(computerId, signal).catch(() => undefined);
        return copying(computerId);
      },
      agentHome: async () => (await homeWithAgents()).path,
      migrations: await homeMigrationNames(),
    });
    const idleEnabled =
      config.managedHome?.personalLinux &&
      (process.env.OPENSTEER_IDLE_HOME === "all" ||
        process.env.OPENSTEER_IDLE_HOME === deployment.id);
    let lastUse = Date.now();
    const passiveSockets = new WeakSet<object>();
    const app = await createHostServer(
      {
        ...administrationServices,
        fetch: fetchUntil(stopping.signal),
        superseded: () => leaseKeeper?.superseded === true,
        sealedHome,
        ...(idleEnabled
          ? {
              retryPortal: config.portalOrigin?.origin,
              idleClient: (passive: object | null) => {
                // Older apps wake on directory refresh. Only open windows need to keep the Home up.
                if (passive) {
                  passiveSockets.add(passive);
                  return;
                }
                lastUse = Date.now();
                void rm(resolve(dataDirectory, "idle-update-until"), { force: true }).catch(
                  reportMutationFailure,
                );
              },
            }
          : {}),
        exportArchive: (output) =>
          exportDeployment(config, output, {
            quiesced: false,
            credentialKey: readExportCredentialKey,
            ...(agentHomeTree ? { agentHomeTree } : {}),
          }),
        ...(agentHomeHandover
          ? {
              agentHomeHandover: {
                open: (seedId: string, token: string) => agentHomeHandover.open(seedId, token),
              },
            }
          : {}),
        continueOnMainComputer: (...task) => movedWork.continueTask(...task),
        followingWork: movedWork,
        takingOver: () => movedWork.takingOver,
        aiPlansOff: () => aiPlansOff,
        includedPolicy: policyFor,
        aiCatalogPending: aiPolicy.pending,
        resumeRestore: async (restoreId) => {
          await resumeAfterRestore(database, restoreId, skipRestoredPluginSchedules);
          waitingForResume = false;
          // Resume has committed. Starting a worker must not delay lease renewal
          // or turn that committed decision into a failed command.
          for (const start of deferredStarts.splice(0))
            void start().catch((error: unknown) =>
              app.log.warn({ err: error }, "Could not start a service after Resume"),
            );
          if (leaseKeeper) await leaseKeeper.renewNow();
          else wakeMainComputerWork();
        },
        transferArchive: async (transferId) =>
          servedTransferArchive(await readMainComputer(database), dataDirectory, transferId),
        moveCopies: {
          copies: moveCopies,
          offered: async (transferId) =>
            offeredMoveCopies(await readMainComputer(database), transferId),
        },
        ...(config.mainComputer
          ? {
              mainComputer: {
                startChange: (target, press) =>
                  mainComputerReady(mainComputerChange).start(target, press),
                cancelChange: (startedAt) =>
                  mainComputerReady(mainComputerChange).cancel(startedAt),
                notNow: (computerId) => mainComputerReady(mainComputerChange).notNow(computerId),
                releaseLease: () => mainComputerReady(leaseKeeper).release(),
                renewLease: () => mainComputerReady(leaseKeeper).renewNow(),
              },
            }
          : {}),
        problems: homeProblems,
        commandRequests,
        accessCommand: (run) => {
          accessCommand = run;
        },
        deviceRulesChanged: async (owner, narrowed, ended) => {
          // Neither waits for the other: what is live now loses its access at once.
          const left = endUnfoundedBackgroundWork(database).catch(reportMutationFailure);
          await devices.appResolver.accessChanged(owner, narrowed, ended);
          await left;
          pluginsChanged(owner);
        },
        personReads: (handlers) => {
          personReadHandlers = handlers;
        },
        ownerCommands: (run) => {
          ownerCommandRun = run;
        },
        connections,
        onAgentStop: async (userId, id, stoppedAt) => {
          await watchStop(userId, id, stoppedAt);
          connectionMaintenance?.wake();
        },
        connectionEffects: { stopLineage },
        agentOperations: agentWork,
        stopTaskPluginServers: (taskId, mode) => servers.stopTaskServers(taskId, mode),
        placePresence,
        passkeys: config.passkeys === true,
        ...(notificationPreviews ? { notificationPreviews } : {}),
        attachments,
        assets: transcriptFileServices.assets,
        transcriptFiles: transcriptFileServices.files,
        runFiles: runFileRelay,
        pluginPages,
        pluginTunnel,
        pluginBridge: {
          kv: new PluginHostingStore(database),
          onRevoked: (listener) => {
            pluginRevocations.add(listener);
            return () => pluginRevocations.delete(listener);
          },
        },
        appOriginSigningKey,
        appRealOrigins: hostAppRealOrigins(config),
        ...(config.appHostSuffix ? { appHostSuffix: config.appHostSuffix } : {}),
        appCertificateNames: appCertificateNames(
          store.database,
          async (plugin, version) =>
            (await pluginService?.skillCache.current(plugin, version))?.hasPage === true,
          () => previews.ids(),
        ),
        homeOrigins: () => homeAddresses.current().origins,
        trustedProxy: hostTrustedProxy(config),
        liveText,
        resourceRevisions,
        company,
        ...(options.onPersonalScopeCut ? { onPersonalScopeCut: options.onPersonalScopeCut } : {}),
        requestResponseVault: integrationVault,
        runToolTokens,
        agentTools,
        pluginData: {
          observe: (pluginId, listener) =>
            pluginChangeNotices?.observeData(pluginId, listener) ?? (() => undefined),
        },
        toolActivity,
        secretDigestKey: commandSecretDigestKey,
        tabs,
        tabPreviews,
        passwordSignIns,
        signBrowserSourceInvitation: (bytes) =>
          sign(null, bytes, keys.privateKey).toString("base64url"),
        browserAttachPublicKeys,
        ...(ownBrowserDoor ? { ownBrowserDoor } : {}),
        browserRelay,
        wakeDispatch: () => wakeExecutionCoordinator(),
        deviceAsks: deviceAskReconciler,
        computerUse,
        computerViews,
        displayStreams,
        mediaHub,
        placeContext,
        credentials,
        discovery: discoveryEnvelope,
        signHostProof: (bytes) => sign(null, bytes, keys.privateKey).toString("base64url"),
        execution,
        harnessAuthenticationCoordinator,
        harnessCatalogs,
        ...(administrationCatalogs
          ? { harnessCatalogReconciliations: administrationCatalogs }
          : {}),
        pluginRequests: pluginExecutions,
        pluginAgentWorkStoppedSince: (runnerId) =>
          pluginStopCoordinator.proofFor(runnerId, hostingComputerStopped()),
        plugins: pluginOwnerApi,
        pluginStanding: pluginUpdater,
        pluginOAuth,
        integrations: {
          authAttempts: integrationAuthAttempts,
          continuations,
          devices,
          settings: pluginSettings,
          skills: sources,
        },
        ...(localBootstrap ? { localBootstrap: { service: localBootstrap } } : {}),
        ...(personalRemoteAccess
          ? { personalRemoteAccess: { service: personalRemoteAccess } }
          : {}),
        ...(personalTelemetry ? { personalTelemetry } : {}),
        ...(personalAccount ? { personalAccountLink: { service: personalAccount } } : {}),
        ...(managedWorkspace ? { managedWorkspace } : {}),
        ...(managedHomeClaim && config.managedHome
          ? {
              enrollManagedWorkspace: managedWorkspaceEnrollment({
                ...config.managedHome,
                ...(config.managedHome.personalLinux
                  ? { mainEnvironment: personalConfig.environmentId }
                  : {}),
                authority: {
                  canonicalOrigin: config.canonicalOrigin.origin,
                  deploymentId: deployment.id,
                  hostKeyFingerprint,
                },
                runners: runnerAuthenticator,
                owner: async (subject) => {
                  const link = await database
                    .selectFrom("personalRemoteAccountLink")
                    .select("subject")
                    .where("singletonKey", "=", "opensteer-account")
                    .where("state", "=", "active")
                    .where("issuer", "=", config.managedHome!.accountOrigin.origin)
                    .where("subject", "=", subject)
                    .executeTakeFirst();
                  return link ? personalDeploymentOwner(database) : null;
                },
                ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
              }),
            }
          : {}),
        ...(config.managedHome ? { refuseLocalMainBrowserRelay: true } : {}),
        websiteSignIns,
        runnerAuthenticator,
        ui,
        ...(staticDistribution ? { staticDistribution: { service: staticDistribution } } : {}),
        ...(options.phoneUpdateRelease ? { phoneUpdateRelease: options.phoneUpdateRelease } : {}),
        triggers: {
          controlTokens: triggerControlTokens,
          service: triggers,
          watchBrowserTokens,
          watchScripts: new WatchScriptService({
            secrets: automationSecrets,
            store: triggerStore,
            tokens: watchControlTokens,
          }),
        },
      },
      options,
    );
    // Drafts and removals a dead Host left behind, and the page files nothing names any more.
    // It finishes before the Home takes a command, so it never meets a publish in flight; it
    // asks only who owns the Home, never for its hosting computer, and no failure stops the boot.
    await personalDeploymentOwner(database)
      .then((owner) => publisher.collectGarbage(owner))
      .catch((error: unknown) => app.log.warn({ err: error }, "Plugin cleanup failed"));
    pluginListings = new PluginListings({
      service: pluginService,
      wanted: async () => {
        const owner = await personalDeploymentOwner(database);
        const release = config.webDistribution?.expectedHostVersion ?? "development";
        // Listing runs the plugin, and nobody waits for it.
        return owner && !(await workHeld()) ? wantedListings(database, owner, release) : [];
      },
      file: join(dataDirectory, "plugins", "listings.json"),
      onError: (error) => app.log.warn({ err: error }, "Preparing plugin tools failed"),
    });
    app.addHook("onClose", async () => pluginListings?.close());
    void afterRestore(async () => {
      await pluginService!.start().catch(() => undefined);
      pluginListings!.start();
    });
    if (restorePending())
      void afterRestore(async () => {
        channels.syncRuntimes();
        const owner = await personalDeploymentOwner(database);
        if (owner) await publisher.finishRemovals(owner);
        await servers.resume();
      });
    const attachmentGcTimer = setInterval(
      () => {
        void browser.pruneHistory();
        void hosting
          .drainCleanups()
          .catch((error: unknown) => app.log.warn({ err: error }, "Hosted app cleanup failed"));
        void attachments
          .collectGarbage()
          .catch((error: unknown) => app.log.warn({ err: error }, "Attachment cleanup failed"));
      },
      60 * 60 * 1_000,
    );
    attachmentGcTimer.unref();
    app.addHook("onClose", async () => clearInterval(attachmentGcTimer));
    const countWithdrawnFiles = async () =>
      app.log.info(await attachments.describeWithdrawnFiles());
    deferStartupTask("Withdrawn file count", countWithdrawnFiles);
    const withdrawnFilesTimer = setInterval(
      () =>
        void countWithdrawnFiles().catch((error: unknown) =>
          app.log.warn({ err: error }, "Withdrawn file count failed"),
        ),
      24 * 60 * 60 * 1_000,
    );
    withdrawnFilesTimer.unref();
    app.addHook("onClose", async () => clearInterval(withdrawnFilesTimer));
    app.addHook("onClose", async () => hosting.close());
    app.addHook("onClose", async () => pluginStopCoordinator.close());
    if (directory) {
      app.addHook("onClose", async () => directory.close());
      await directory.start();
    }
    reportWebsiteSignInError = (error) =>
      app.log.warn({ err: error }, "Checking website sign-ins failed");
    app.addHook("onClose", async () => websiteSignIns.close());
    if (directory) {
      const directoryRefreshTimer = setInterval(() => void directory.refresh(), 30_000);
      directoryRefreshTimer.unref();
      app.addHook("onClose", async () => clearInterval(directoryRefreshTimer));
    }
    let startedAgentWork = false;
    connectionMaintenance = new DeadlineDrain({
      onError: (error) => app.log.warn({ err: error }, "Connected agent cleanup failed"),
      drain: async () => {
        if (!startedAgentWork) {
          await agentWork.start();
          startedAgentWork = true;
        }
        await agentsMayChange();
        await connectionEffects.driveCleanups();
        await connectionStore.publishFinishedStops((userId) =>
          realtime.publishConnectionsChanged(userId),
        );
        return connectionStore.nextMaintenance(new Date(Date.now() + 30_000));
      },
    });
    app.addHook("onClose", async () => connectionMaintenance?.close());
    reportAgentWorkError = (error) =>
      app.log.warn({ err: error }, "A connected agent's direct work failed to settle");
    app.addHook("onClose", async () => {
      agentWork.shutdown();
      await agentWork.drain();
      await browserScripts.close();
    });
    // Work handed off before this process can no longer report: its outcome is unknown. Then a
    // cleanup interrupted by the last shutdown finishes, recording it as uncertain.
    connectionMaintenance.start();
    reportDispatchError = (error, commandId) =>
      app.log.warn({ err: error, commandId }, "Runner command dispatch failed");
    reportContinuationError = (error) => app.log.error({ err: error }, "Continuation failed");
    reportAutomationFailureError = (error) =>
      app.log.error({ err: error }, "Automation failure delivery failed");
    reportAssignmentReturnError = (assignmentId, error) =>
      app.log.error({ assignmentId, err: error }, "Task result could not be returned yet");
    reportShellError = (error) =>
      app.log.error({ err: error }, "Machine access notification failed");
    reportShellAuditError = (sessionId, error) =>
      app.log.warn({ err: error, sessionId }, "Machine access audit could not be recorded");
    reportShellControlError = (runnerId, error) =>
      app.log.warn({ err: error, runnerId }, "Machine access control stream failed");
    logMissingBrowserActor = (sessionId, bindingId) => {
      if (bindingId.startsWith("run:"))
        app.log.info({ sessionId, runId: bindingId.slice(4) }, "Browser Run has no actor");
    };
    logUnrecordedBrowserProfile = (profileId, runnerId) =>
      app.log.warn(
        { profileId, runnerId },
        "A computer holds a browser profile without a record here; it stays there, closed",
      );
    logComputerLifecycle = (event, details) => app.log.info(details, event);
    logHostedApps = (message, details) => app.log.warn(details, message);
    reportHarnessAuthenticationNudgeError = (environmentId, error) =>
      app.log.warn(
        { environmentId, err: error },
        "Harness authentication could not be resumed after Runner registration",
      );
    reportUsageLimitInspectionError = (environmentId, error) =>
      app.log.warn(
        { environmentId, err: error },
        "Harness catalogs could not be re-read after a usage limit",
      );
    reportDuplicateRunUsage = (runId) =>
      app.log.warn({ runId }, "Run usage was already recorded; the later statement was dropped");
    reportHarnessCatalogConvergenceError = (error) =>
      app.log.warn({ err: error }, "AI model catalogs could not be refreshed; retrying");
    reportHarnessCatalogInvalidationError = (harnessInstanceId, error) =>
      app.log.warn(
        { err: error, harnessInstanceId },
        "Harness catalog could not be recaptured after preparation",
      );
    reportWatchReconciliationError = (environmentId, error) =>
      app.log.warn({ environmentId, err: error }, "Watch reconciliation failed");
    reportNotification = (level, failure) =>
      app.log[level](failure, "Notification publication dropped");
    reportComputerUseSweepError = (error) =>
      app.log.warn({ err: error }, "Computer use sweep failed");
    reportComputerUseTeardownError = (runId, error) =>
      app.log.error({ runId, err: error }, "Run computer-use teardown failed");
    reportBrowserSignInError = (error) =>
      app.log.warn({ err: error }, "Chrome sign-in delivery failed");
    logBrowserSourceEvent = (event, fields) => app.log.info({ ...fields, event }, event);
    reportOwnerProfileError = (error) =>
      app.log.warn({ err: error }, "Owner name refresh from the Opensteer Account failed");
    reportBrowserUsageError = (error) =>
      app.log.warn({ err: error }, "Browser usage recording failed");
    // The Account's copy of this Host's signed discovery envelope is what every
    // client verifies before it will route here, and only the Host can refresh
    // it. Re-assert it on every start, whichever way this Host reaches its
    // Account.
    const publishHostAuthority = personalAccount
      ? async () => {
          await personalAccount.publishAccountAuthority();
        }
      : undefined;
    const hostAuthorityPublisher = publishHostAuthority
      ? new HostAuthorityPublisher({
          onError: (error) => app.log.error({ err: error }, "Host authority publication failed"),
          publish: publishHostAuthority,
        })
      : undefined;
    // Before the owner's Resume nothing may wake it: it starts what it places.
    void afterRestore(async () => {
      followingWork = movedWork;
      movedWork.wake();
      await ui.wake();
    });
    await taskQuestions.reconcile();
    // The main computer's lease: renewed before any loop below starts work. A Home on its own
    // server (neither the desktop app's nor a Cloud Computer's) has none and is never held by one.
    const mainComputerKind = config.mainComputer ?? null;
    const mainComputerState = databaseMainComputerState(database);
    const mainComputerAccountIssuer = async () => {
      if (config.personalAccountIssuer?.origin) return config.personalAccountIssuer.origin;
      const row = await database
        .selectFrom("personalRemoteAccountLink")
        .select("issuer")
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirst();
      return row?.issuer ?? null;
    };
    const mainComputerAccount = new MainComputerAccountClient({
      ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
      accountIssuer: mainComputerAccountIssuer,
      accountLink: async () => {
        const row = await database
          .selectFrom("personalRemoteAccountLink")
          .select(["issuer", "hostCredential"])
          .where("singletonKey", "=", "opensteer-account")
          .where("state", "=", "active")
          .executeTakeFirst();
        if (!row?.hostCredential) return null;
        const issuer = config.personalAccountIssuer?.origin ?? row.issuer;
        return issuer ? { issuer, hostCredential: row.hostCredential } : null;
      },
    });
    // Work that waited for the lease, a seal or the company goes on by itself.
    wakeMainComputerWork = () => {
      coordinator.wake();
      setUpAccounts.wake();
      followSharedApps();
      pluginUpdates?.check();
      browserProfileSeeder?.wake();
      wakeTriggerSchedules?.();
      channels.wake();
      void watchService?.deploymentChanged().catch((error: unknown) => {
        app.log.warn({ err: error }, "Watch reconciliation failed after main computer wake");
      });
      void naming?.reconcile().catch(reportThreadNamingError);
    };
    // The cooperative pause before a move (driven by changing the main computer).
    const mainComputerSeal = new MainComputerSeal({
      state: mainComputerState,
      inFlight: () => readHomeWorkInFlight(database),
      changesRunning: () => sealedHome.holders(),
      renewalsUnderWay: () => pluginRenewalsUnderWay(database),
      webhookChangesUnderWay: () => pluginWebhookChangesUnderWay(database),
      fence: (sealed) => sealedHome.fence(sealed),
      // The copy a move takes along then knows that no watch runs any more.
      stopWork: async () => {
        await watchService?.settle().catch((error: unknown) => {
          app.log.warn({ err: error }, "Watch reconciliation failed during seal");
        });
      },
      stopRun: async (run, transferId) => {
        try {
          await commands.sendControl({
            type: "run.interrupt",
            idempotencyKey: moveStopKey(transferId, run),
            keepQueueRunning: true,
            // An older Opensteer cannot go on with a Run that was cut off: there it ends here.
            ...(moveCopies.continuesRuns(transferId) ? { forMove: true as const } : {}),
            requestedBy: run.requestedBy,
            runId: run.runId,
            threadId: run.threadId,
          });
        } catch (error) {
          // A Run that finished or began finishing between `inFlight()` and Stop is already ending.
          if (
            error instanceof OpensteerError &&
            (error.code === "conflict" || error.code === "not_found")
          )
            return;
          throw error;
        }
      },
      settle: async () => {
        await settleSealedHomeWork(database, {
          links,
          liveOperationIds: agentWork.runningOperationIds(),
        });
      },
      endAppSessions: () => servers.mcp.restApps(),
      wakeWork: wakeMainComputerWork,
    });
    // Moving Opensteer to another computer.
    const reportMainComputerError = (message: string) => (error: unknown) =>
      app.log.warn({ err: error }, message);
    mainComputerChange = mainComputerKind
      ? new MainComputerChange({
          state: mainComputerState,
          account: mainComputerAccount,
          seal: mainComputerSeal,
          archive: {
            write: (input) =>
              writeTransferArchive({
                ...input,
                dataDirectory,
                deploymentId: deployment.id,
                exportArchive: (output, exportOptions) =>
                  exportDeployment(config, output, {
                    ...exportOptions,
                    credentialKey: readExportCredentialKey,
                    databaseLooks: async () => {
                      const seal = offeredMoveCopies(
                        await readMainComputer(database),
                        input.transferId,
                      )?.seal;
                      return seal ? moveCopies.databaseLooks(input.transferId, seal) : null;
                    },
                    ...(agentHomeTree ? { agentHomeTree } : {}),
                  }),
              }),
            remove: async (transferId) => {
              await moveCopies.close(transferId);
              await removeTransferArchive(dataDirectory, transferId);
            },
          },
          copies: moveCopies,
          copyPause,
          deploymentId: deployment.id,
          hostInstanceId: deployment.activeHostInstanceId,
          resolveTarget: async (target) => {
            const resolved = await resolveMainComputerTarget(database, target, {
              cloudComputerId: config.managedHome?.cloudComputerId,
            });
            if (resolved.kind === "device") {
              const { machines } = await mainComputerReady(personReadHandlers).machines(
                await personalOwnerId(database),
              );
              requireReadyMoveDevice(machines, resolved.deviceId, copying(resolved.deviceId));
            }
            // The other computer asks the same once everything here rests. Only a clear answer keeps
            // a move from beginning.
            const { databaseUrl, postgresBinDirectory: binDirectory } = config;
            if (binDirectory)
              await assertOnlyOwnTables({ binDirectory, databaseUrl }).catch((error: unknown) => {
                if (error instanceof NotOnlyOursError) throw raisedBeforeEffect(error);
                reportMainComputerError("The Home's tables couldn't be looked at")(error);
              });
            return resolved;
          },
          targetGone: (target) => mainComputerTargetGone(database, target),
          estimateBytes: () => readHomeDatabaseBytes(database),
          renewLease: async () => {
            await leaseKeeper?.renewNow();
          },
          onError: reportMainComputerError("Moving Opensteer to another computer hit a problem"),
        })
      : undefined;
    let stopWorkConnections: () => void = () => undefined;
    leaseKeeper = mainComputerKind
      ? new MainComputerLeaseKeeper({
          state: mainComputerState,
          account: mainComputerAccount,
          deploymentId: deployment.id,
          hostInstanceId: deployment.activeHostInstanceId,
          kind: mainComputerKind,
          bootTimeoutMs: 1_000,
          // A Cloud Computer's machine name says nothing to a person.
          fallbackName: () =>
            mainComputerKind === "mac" ? hostname().replace(/\.local$/u, "") : "",
          completionProof: (transfer) => ({
            authorityEnvelope: discoveryEnvelope,
            proof: signMainComputerTransferProof(keys, {
              ...transfer,
              deploymentId: deployment.id,
              hostInstanceId: deployment.activeHostInstanceId,
            }),
          }),
          completionIssuer: mainComputerAccountIssuer,
          onTransferCompleted: () => {
            questions?.now();
            // It has asked in vain meanwhile. The way to the former computer is gone by now.
            managedConnector?.linked();
            void ownerProfile.refresh().catch(reportOwnerProfileError);
          },
          linked: async () =>
            (await database
              .selectFrom("personalRemoteAccountLink")
              .select("singletonKey")
              .where("singletonKey", "=", "opensteer-account")
              .where("state", "=", "active")
              .executeTakeFirst()) !== undefined,
          onWorkMayStart: wakeMainComputerWork,
          onSuperseded: (epoch) => {
            app.log.warn(
              { epoch },
              "Opensteer moved to another computer; this Host starts no work",
            );
            // Before anything closes the way to them. They come back at the other computer.
            realtime.leave("switching");
            options.onPersonalMovedAway?.();
            // The move is done: nothing more for it to do, and its archive was adopted.
            mainComputerChange?.close();
            void moveCopies
              .close()
              .then(() => removeTransferArchivesExcept(dataDirectory, null))
              .catch(reportMainComputerError("Removing the move's archive failed"));
            // Nobody reaches this computer at Opensteer's address any more.
            void managedConnector?.close();
            managedClaimer?.close();
            stopWorkConnections();
          },
          onTransfer: (transfer, sentAt) => mainComputerChange?.onTransfer(transfer, sentAt),
          onWaitingCloudComputer: (computer) => {
            void mainComputerChange
              ?.offer(computer)
              .catch(reportMainComputerError("Recording the waiting Cloud Computer failed"));
          },
          ...(config.managedHome?.personalLinux ? { beforeAiLease: aiPolicy.beforeLease } : {}),
          onIncludedAi: (lease) => {
            const { changed, refresh } = aiPolicy.receive(lease);
            if (changed) announceResources("environment", "harness", "harness-catalog");
            if (refresh.length && catalogConvergence) {
              for (const id of refresh) catalogConvergence.owe(id);
              void catalogConvergence
                .settled()
                .then(() => naming?.reconcile())
                .catch(reportThreadNamingError);
            }
            included?.renewed();
          },
          onAiPlansOff: (plans) => {
            if (plans.join() === aiPlansOff.join()) return;
            aiPlansOff = plans;
            void runnerChanged();
          },
          onError: (error) => app.log.warn({ err: error }, "Main computer lease renewal failed"),
        })
      : undefined;
    await leaseKeeper?.start();
    // Even a Runner that connected during startup cannot name a task on a lease left on disk.
    naming = new ThreadNaming({
      store,
      catalogs: harnessCatalogs,
      runners,
      includedPolicy: policyFor,
      onError: reportThreadNamingError,
    });
    void naming.reconcile().catch(reportThreadNamingError);
    // A restored Home asks its company nothing before its owner resumes it. What the company said
    // last is in force all the time (`company.load`).
    if (!leaseKeeper?.superseded)
      await afterRestore(async () => {
        company.start();
        setUpAccounts.start();
      });
    // Resuming can start a new publish for a shared app. Discard any lease
    // restored from disk before letting the Host follow active versions.
    followSharedApps = () => hosting.followShared();
    await afterRestore(() => hosting.resume().catch(() => undefined));
    // Installing or updating a plugin starts work. A restored Home waits for its owner, and one on
    // another computer must first end the old lease and ask Account for its own. A later lease grant
    // or a new hosting Runner wakes what waited.
    await afterRestore(async () => {
      if (options.pluginCatalog?.defaults || store.company.current) pluginUpdates = pluginUpdater;
      // New rules stop what they do not allow at once, and bring what they give in its own time.
      stopFollowingCompany = store.company.subscribe(() => {
        pluginUpdates ??= pluginUpdater;
        companyPlugins.changed();
        pluginListings?.wake();
      });
      if (!leaseKeeper?.superseded) pluginUpdates?.check();
    });
    browserProfileSeeder = BrowserProfileSeeder.forHome(
      options.defaultBrowserProfileName,
      Boolean(config.managedHome && !config.initialBrowserRunnerEnrollmentToken),
      {
        seed: (name) => browser.seedPersonalBrowserProfile(name),
        onError: (error) =>
          app.log.error({ err: error }, "Default browser profile provisioning failed"),
      },
    );
    if (!leaseKeeper?.superseded) browserProfileSeeder?.wake();
    // A Cloud Computer is reached at its Opensteer's stable address the way a Mac is: through
    // the Connect route, whose connector runs here beside the Host instead of in the Mac app.
    const makeConnector = () =>
      config.managedHome && personalRemoteAccess
        ? new ManagedConnector({
            sleeping: !!idleEnabled,
            remoteAccess: personalRemoteAccess,
            // Never in the Home's data: the token is this computer's alone and must not travel
            // with a move.
            directory: resolve(tmpdir(), `opensteer-connect-${deployment.id}`),
            localOrigin: `http://127.0.0.1:${config.port}`,
            ...(options.managedConnectorBinary
              ? { binaryPath: options.managedConnectorBinary }
              : {}),
            onEnded: (ending) => app.log.warn(ending, "The Cloud Computer's connector ended"),
            onError: (error) =>
              app.log.warn({ err: error }, "The Cloud Computer's Connect route is not up yet"),
          })
        : undefined;
    managedConnector = makeConnector();
    managedClaimer =
      managedHomeClaim && config.managedHome
        ? new ManagedHomeClaimer({
            service: managedHomeClaim,
            authorityEnvelope: discoveryEnvelope,
            managed: config.managedHome,
            ...(options.accountControlFetch ? { fetch: options.accountControlFetch } : {}),
            ...(options.managedClaimRetryMs === undefined
              ? {}
              : { retryMs: options.managedClaimRetryMs }),
            onRecorded: () => managedConnector?.linked(),
            onError: (error) =>
              app.log.warn({ err: error }, "This Cloud Computer is not claimed for its owner yet"),
          })
        : undefined;
    // A move's archive stays only while that move is open here.
    await removeTransferArchivesExcept(
      dataDirectory,
      leaseKeeper?.superseded
        ? null
        : async () =>
            ((await mainComputerState.read())?.change as { transferId?: string | null } | null)
              ?.transferId ?? null,
    ).catch(reportMainComputerError("Removing an old move's archive failed"));
    if (!leaseKeeper?.superseded) {
      await mainComputerChange?.resume();
      managedConnector?.start();
      managedClaimer?.start();
    }
    coordinator.start();
    continuations.start();
    automationFailures.start();
    quietTasks.start();
    homeProblems.start();
    // A Home that moved here opened without it (`adoptDeployment`).
    const messageSearch = buildMessageSearchIndex(database);
    void messageSearch.done.catch((error: unknown) =>
      app.log.warn({ err: error }, "Building the index for searching messages failed"),
    );
    let closed = false;
    let closingStep: string | undefined;
    if (hostAuthorityPublisher && !leaseKeeper?.superseded) {
      hostAuthorityPublisher.start();
      void hostAuthorityPublisher.ready().then(resolveNotificationAuthority);
    } else {
      resolveNotificationAuthority();
    }
    idleCompactionService = new IdleCompactionService({
      list: (threadId) => idleCompactionCandidates(store.database, threadId),
      admit: async (candidate) => {
        const identity = runners.identityForEnvironment(candidate.environmentId);
        if (!identity?.capabilities.includes("claude-compaction-v1") || !candidate.contextSnapshot)
          return;
        const result = await admitIdleCompaction(store.database, {
          threadId: candidate.threadId,
          requestedBy: candidate.requestedBy,
          maintenance: {
            kind: "claude-compaction",
            reason: "idle",
            sourceRunId: candidate.contextSnapshot.sourceRunId,
            providerSessionId: candidate.providerSessionId,
          },
        });
        if (result) {
          coordinator.wake();
        }
      },
      onError: (error) => app.log.error({ err: error }, "Idle compaction failed"),
    });
    if (!leaseKeeper?.superseded) await idleCompactionService.start();
    await afterRestore(async () => {
      usageLimitRecoveryService = new UsageLimitRecoveryService({
        list: () => listLimitRecoveryCandidates(store.database),
        autoArm: (input) => autoArmUsageLimitRecovery(store.database, input),
        autoDisarm: (input) => autoDisarmUsageLimitRecovery(store.database, input),
        repairReset: (input) => repairUsageLimitReset(store.database, input),
        admit: async (input) => {
          const resumed = await admitUsageLimitResume(store.database, input);
          if (resumed) coordinator.wake();
          return resumed;
        },
        onError: (error) => app.log.error({ err: error }, "Usage-limit recovery failed"),
      });
      if (!leaseKeeper?.superseded) {
        await usageLimitRecoveryService.start({ skipInitialReconcile: isFreshDeploymentBoot });
      }
    });
    const triggerScheduleLoop = new TriggerScheduleLoop({
      onChanged: () => realtime.publishTriggersChanged(),
      onError: (error) => app.log.error({ err: error }, "Trigger scheduling failed"),
      onInterruptFiring: (firing) => firingInterrupts?.interrupt(firing),
      onOccurrenceQueued: () => {
        coordinator.wake();
        realtime.publishTriggersChanged();
      },
      store: triggerStore,
    });
    wakeTriggerSchedules = () => triggerScheduleLoop.wake();
    // Superseded: the Home's outward connections for work close for good. The server refuses
    // every new request but the moved descriptor (`installSupersededGate`); a Runner already
    // connected stays so what already ran can deliver its result and settle.
    stopWorkConnections = () => {
      agentWork.shutdown();
      void Promise.allSettled([
        triggerScheduleLoop.close(),
        watchService?.close(),
        channels.close(),
        idleCompactionService?.close(),
        usageLimitRecoveryService?.close(),
        hostAuthorityPublisher?.close(),
        company.close(),
        setUpAccounts.close(),
      ]);
    };
    if (leaseKeeper?.superseded) {
      agentWork.shutdown();
    } else {
      triggerScheduleLoop.start();
      watchService.start();
      channels.start();
    }
    const personal = await initializePersonal();
    // The timer will look up the owner after setup if Personal is still initializing.
    await pluginExecutions.startWorkspacePayloadRetention(
      config.workspacePayloadTtlDays,
      personal?.options.ownerId ?? null,
    );
    assignmentReturns.start();
    await assignmentReturns.settled();
    const executionLeases = executionLeaseDrain(
      store,
      wakeExecutionCoordinator,
      (error) => app.log.error({ err: error }, "Execution lease sweep failed"),
      options.executionClock,
    );
    executionLeaseLoop = executionLeases;
    executionLeases.start();
    deadlines = new RequestDeadlines({
      ...(options.executionClock ? { clock: options.executionClock } : {}),
      next: async () => {
        const [stored, local] = [
          await store.requests.nextDeadline(),
          passwordSignIns.nextDeadline(),
        ];
        return !local || (stored && stored <= local) ? stored : local;
      },
      // Progress is what these sweeps settled, never another writer's commit.
      settle: (now) =>
        settleEach([
          () => wakeTaskReminders(database, now),
          () => passwordSignIns.settleDeadlines(),
          () => store.requests.expirePasswordSignIns(now),
          async () => (await store.expireThreadInputLeases()).settled,
        ]),
      onError: reportMutationFailure,
    });
    deadlines.start();
    await commitPersonalMutation(database, async () => undefined);
    if (
      config.managedHome?.personalLinux &&
      managedConnector &&
      leaseKeeper &&
      (idleEnabled || (await homeRecovery(database)))
    ) {
      const keeper = leaseKeeper;
      const sleeping = resolve(dataDirectory, "idle-sleep");
      const permit = resolve(dataDirectory, "idle-update-until");
      const withdraw = () => rm(permit, { force: true }).catch(reportMutationFailure);
      const ask = async (kind: string, token: string, due?: number | null) => {
        const reply = await mainComputerAccount.idle(kind, token, due);
        if (kind === "arm" && reply.phase !== "armed")
          await status([reply.updateUntil ? "update" : "Account hold"]);
        if (
          reply.phase === "open" &&
          reply.updateUntil &&
          reply.updateUntil > Date.now() &&
          (kind === "arm" || kind === "update" || kind === "ready" || kind === "reopened")
        )
          await writeFile(permit, String(Math.floor(reply.updateUntil / 1000)) + "\n");
        return reply;
      };
      let inFlight = 0;
      app.server.on("request", (req, res) => {
        if (req.url === "/ready" || req.url === "/healthz") return;
        inFlight++;
        res.once("close", () => {
          inFlight--;
          if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
            lastUse = Date.now();
            if (existsSync(permit)) void withdraw();
          }
        });
      });
      const pause = () =>
        new Promise<void>((resolve, reject) => {
          if (hostClosing || keeper.superseded) return reject(new Error("Host closing"));
          setTimeout(resolve, 1000).unref();
        });
      const busy = () => [
        ...(hostClosing || keeper.superseded ? ["closing"] : []),
        ...(existsSync(resolve(dataDirectory, "idle-updating")) ? ["update"] : []),
        ...(inFlight ? ["request"] : []),
        ...([...app.websocketServer.clients].some((socket) => !passiveSockets.has(socket))
          ? ["window"]
          : []),
        ...(sealedHome.running() || sealedHome.sealed() ? ["transfer"] : []),
        ...(passwordSignIns.nextDeadline() ? ["sign in"] : []),
        ...(Date.now() - lastUse < 900000 ? ["recent use"] : []),
      ];
      let lastReasons: string | undefined;
      const status = async (reasons: string[]) => {
        const line = idleStatus(reasons);
        if (line === lastReasons) return;
        await writeFile(resolve(dataDirectory, "idle-reasons"), line);
        lastReasons = line;
      };
      const deadline = async (): Promise<number | null | false> => {
        const reasons = busy();
        if (!reasons.length) await notificationDispatcher?.drain();
        const due = await homeDeadline(database, config.databaseUrl, reasons, true, (id) =>
          runners.isAvailable(id),
        );
        if (due !== false && reasons.length && !busy().length)
          await ask("update", randomUUID(), due);
        else if (due === false && reasons.some((r) => r !== "recent use") && existsSync(permit))
          await withdraw();
        reasons.push(...busy());
        await status(reasons);
        return reasons.length || busy().length ? false : due;
      };
      let finish: (() => Promise<boolean>) | undefined;
      const reopen = () => {
        if (hostClosing || keeper.superseded) return;
        const previous = managedConnector;
        managedConnector = makeConnector();
        managedConnector?.start(previous);
        lastUse = Date.now();
      };
      let starting = true;
      const check = async () => {
        if (hostClosing || keeper.superseded) return;
        try {
          if (finish) {
            if (await finish()) finish = undefined;
            return;
          }
          // A new process cannot be the one that asked for a suspend.
          if (starting) {
            if (idleEnabled) await homeRecovery(database, true);
            await recoverHome({
              ask,
              pause,
              renew: () => keeper.renewAfterSleep(),
              ready: () => !!managedConnector?.ready,
              wake: () => deadlines?.wake(),
            });
            if (!idleEnabled) {
              await status([]);
              await homeRecovery(database, false);
            }
            starting = false;
          }
          if (idleEnabled && managedConnector?.ready) {
            finish = await idleCycle({
              mark: () => writeFile(sleeping, ""),
              deadline,
              close: async () => {
                await managedConnector!.close();
                if ("closeIdleConnections" in app.server) app.server.closeIdleConnections();
              },
              ask,
              reopen,
              ready: () => !!managedConnector?.ready,
              renew: () => keeper.renewAfterSleep(),
              resumeWork: async () => {
                wakeMainComputerWork();
                deadlines?.wake();
                await pluginService?.start().catch(() => undefined);
              },
              pause,
            });
          }
        } catch {
          if (!finish) starting = true;
          await status(["check unavailable"]).catch(reportMutationFailure);
        } finally {
          if (!finish) await rm(sleeping, { force: true }).catch(reportMutationFailure);
          if ((idleEnabled || starting) && !hostClosing && !keeper.superseded)
            setTimeout(() => void check(), finish ? 1000 : starting ? 3000 : 30000).unref();
        }
      };
      void check();
    }

    return {
      kind: "personal",
      devices,
      computerApps,
      computerUse,
      computerViews,
      displayStreams,
      mediaHub,
      app,
      sealedHome,
      tabs: requiredService(tabs, "Tabs"),
      browser,
      notifications: notificationDispatcher,
      deployment,
      store,
      plugins: pluginService,
      files,
      pluginAgentSettings: pluginAgentStore,
      pluginRequests: pluginExecutions,
      pluginTools,
      pluginOAuth,
      authorityLost: authorityLease.lost,
      settleExecutionLeases: () => executionLeases.settled(),
      async close() {
        if (closed) return;
        closed = true;
        hostClosing = true;
        stopping.abort();
        await questions?.close();
        // Each awaited step names itself, so a shutdown that hangs says where.
        const failures: unknown[] = [];
        const step = async (label: string, stop: () => unknown) => {
          closingStep = label;
          try {
            await stop();
          } catch (error) {
            failures.push(error);
          }
        };
        const notificationsClosed = notificationDispatcher?.close().catch((error) => {
          failures.push(error);
        });
        // Before the connector: past it no word reaches an app any more.
        if (performance.now() - leavingToUpdateAt < updateStopMs) realtime.leave("updating");
        // It takes its leave of Cloudflare beside the steps below, and is gone before the HTTP server.
        const connectorClosed = managedConnector?.close().catch((error) => {
          failures.push(error);
        });
        // First: a removal under way uses the hubs closed below.
        leaseKeeper?.close();
        included?.close();
        managedWorkspace?.close();
        deviceAskReconciler?.close();
        await step("company", () => company.close());
        managedClaimer?.close();
        mainComputerChange?.close();
        await step("move copies", () => moveCopies.close());
        await step("temporary computers", () => temporaryComputers.close());
        await step("execution lease loop", () => executionLeases.close());
        await step("problem reports", () => homeProblems.close());
        await step("message search", () => messageSearch.stop());
        await step("idle compaction", async () => {
          await idleCompactionService?.close();
        });
        await step("usage-limit recovery", async () => {
          await usageLimitRecoveryService?.close();
        });
        await step("trigger schedule loop", () => triggerScheduleLoop.close());
        firingInterrupts?.close();
        await step("watch service", () => watchService?.close());
        await step("continuations", () => continuations.close());
        await step("automation failures", () => automationFailures.close());
        await step("host authority publisher", () => hostAuthorityPublisher?.close());
        await step("notifications", () => notificationsClosed);
        // First the relay: what the channels still wait for from a computer ends with it.
        messagingRelay.close();
        await step("channels", () => channels.close());
        // Before the hub, so every live session is told to end rather than
        // finding its stream gone and being dropped in silence.
        computerViews?.shutdown();
        displayStreams?.close();
        mediaHub.close();
        nativeMedia?.close();
        await step("computer use", () => computerUse.shutdown());
        computerApps.close();
        deviceDrivers.close();
        tabs?.dispose();
        await step("agent tools", () => agentTools.close());
        await step("company AI accounts", () => companyAccounts?.close());
        await step("administration catalogs", () => administrationCatalogs?.close());
        await step("device services", async () => {
          await devices.close();
          await servers.close();
        });
        hostedHome?.close();
        await step("browser", () => browser.close());
        await step("tab previews", () => tabStills.flush());
        await step("password sign-ins", () => passwordSignIns.close());
        browserSources.close();
        savedLogins.close();
        runnerBrowsers.close();
        browserRelay.close();
        await step("shell hub", () => shellHub?.close());
        await step("AI model catalogs", () => catalogConvergence?.close());
        await step("runners", () => runners.close());
        await step("thread naming", () => naming!.stop());
        await step("quiet tasks", () => quietTasks.stop());
        await step("coordinator", () => coordinator.stop());
        await step("task questions", () => taskQuestions?.close());
        transcriptFileServices.close();
        liveText.close();
        refreshReturnHints.close();
        realtime.closeAll();
        await step("connector", () => connectorClosed);
        await step("HTTP server", () => app.close());
        await step("admission", () => admission.close());
        await step("Run finishes", () => finishLoop?.close());
        await step("task result returns", () => assignmentReturns?.close());
        await step("work following the main computer", () => movedWork.close());
        await step("interface updates", () => ui.close());
        await step("default browser profile", () => browserProfileSeeder?.close());
        await step("the browser beside the Home", () => ownBrowserDoor?.close());
        stopFollowingCompany?.();
        await step("plugin updates", () => pluginUpdates?.close());
        await step("Request deadlines", () => deadlines?.close());
        removeMutationHooks?.();
        await step("plugin change notices", () => notices.close());
        await step("plugin engine", () => pluginService?.close());
        await step("plugin executions", () => pluginExecutions?.close());
        startupCatalogRetries.close();
        await step("background startup tasks", () =>
          Promise.allSettled([...backgroundStartupTasks, ...backgroundCatalogRevalidations]),
        );
        await step("authority lease", () => authorityLease?.close());
        await step("database", () => database.destroy());
        exportCredentialKey?.fill(0);
        exportCredentialKey = undefined;
        closingStep = undefined;
        if (failures.length) throw new AggregateError(failures, "Personal Host shutdown failed");
      },
      leaveToUpdate: () => {
        leavingToUpdateAt = performance.now();
      },
      closingStep: () => {
        if (closingStep !== "database") return closingStep;
        const holders = databaseShutdownDetails(database);
        return holders ? `database (${holders})` : closingStep;
      },
      listen: () => app.listen({ host: config.bindAddress, port: config.port }),
    };
  } catch (error) {
    hostClosing = true;
    stopping.abort();
    await questions?.close();
    exportCredentialKey?.fill(0);
    exportCredentialKey = undefined;
    leaseKeeper?.close();
    deviceAskReconciler?.close();
    managedClaimer?.close();
    await managedConnector?.close();
    mainComputerChange?.close();
    await closeTemporaryComputers?.();
    hostedHome?.close();
    await browserProfileSeeder?.close();
    await ownBrowserDoor?.close();
    stopFollowingCompany?.();
    await pluginUpdates?.close();
    await pluginService?.close();
    await pluginExecutions?.close();
    await taskQuestions?.close();
    included?.close();
    await companyAccounts?.close();
    await administrationCatalogs?.close();
    await notificationDispatcher?.close();
    await executionLeaseLoop?.close();
    await finishLoop?.close();
    await assignmentReturns?.close();
    await connectionMaintenance?.close();
    await catalogConvergence?.close();
    await deadlines?.close();
    removeMutationHooks?.();
    await pluginChangeNotices?.close();
    startupCatalogRetries.close();
    await Promise.allSettled([...backgroundStartupTasks, ...backgroundCatalogRevalidations]);
    await authorityLease?.close();
    await database.destroy();
    throw error;
  }
}

function requiredService<Value>(value: Value | undefined, label: string): Value {
  if (value === undefined) throw new Error(`${label} is not configured`);
  return value;
}

export { ensureDefaultHarnesses };

/**
 * Apps open on an origin of their own: `*.localhost` beside a loopback Host, or the app hosts of
 * the Connect route that reaches a Mac's Home and a Cloud Computer's alike; on a self-hosted
 * networked Home, `<appkey>.<suffix>` when it is told an app host suffix. Without one it has no
 * app address, so its apps report themselves unavailable rather than open on its origin.
 */
export function hostAppRealOrigins(
  config: Pick<HostConfig, "exposure" | "appHostSuffix" | "managedHome">,
): boolean {
  return (
    config.exposure === "loopback" ||
    config.managedHome !== undefined ||
    config.appHostSuffix !== undefined
  );
}

/**
 * The verified agent directory, read only from the Home's own Account origin. A Home with no
 * Account, or one that is not a public HTTPS origin, shows every agent as unverified.
 */
function agentDirectoryFor(issuer: URL | undefined, store: AgentConnectionStore) {
  if (!issuer || issuer.protocol !== "https:") return undefined;
  return new AgentDirectoryCache({
    issuer: new URL(issuer.origin),
    storage: {
      load: (origin) => store.loadDirectory(origin),
      accept: (origin, document) => store.acceptDirectory(origin, document),
    },
  });
}

function requirePluginRun(caller: import("../mcp/agent-caller.js").AgentCaller) {
  if (caller.kind !== "run")
    throw new OpensteerError({ code: "forbidden", message: "Plugin source requires a task Run." });
}

/** The main computer's services exist once the Home has started; before that, it is starting. */
function mainComputerReady<T>(service: T | undefined): T {
  if (!service)
    throw new OpensteerError({
      code: "conflict",
      message: "Opensteer is still starting. Try again in a moment.",
      retryable: true,
    });
  return service;
}
