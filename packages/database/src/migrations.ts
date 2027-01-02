import {
  messageSearchIndexDefinition,
  messageSearchIndexName,
  wordSearchMigration,
  installMessageSearchWords,
} from "./message-search-index.js";
import { applyUiSelection, uiSelectionMigrationName } from "./ui-selection-migration.js";
export { uiSelectionMigrationName } from "./ui-selection-migration.js";
import {
  applyOnePluginSystem,
  onePluginMigrationName,
  type DefaultPluginDocuments,
} from "./one-plugin-migration.js";
import {
  applyDeviceAccessRules,
  deviceAccessRulesMigrationName,
} from "./device-access-rules-migration.js";
import { applyChatTasks, chatTasksMigrationName } from "./chat-tasks-migration.js";
import {
  applyMemoryPassesEnd,
  memoryPassesEndMigrationName,
} from "./memory-passes-end-migration.js";
import { migratePluginRules } from "./plugin-rules-migration.js";
import {
  applyHostedBrowserLogoutNotify,
  applyHostedBrowserTabs,
  hostedBrowserLogoutChannel,
  hostedBrowserLogoutNotifyMigrationName,
} from "./hosted-browser-migration.js";
export { hostedBrowserLogoutChannel, hostedBrowserLogoutNotifyMigrationName };
import { UI_BUILDS_SQL, uiBuildsMigrationName } from "./ui-builds-migration.js";
import {
  applyDeviceUseSwitch,
  deviceUseSwitchMigrationName,
} from "./device-use-switch-migration.js";
import { DEVICE_DRIVERS_SQL, deviceDriversMigrationName } from "./device-model-migration.js";
export { deviceDriversMigrationName } from "./device-model-migration.js";
import {
  applyRemoveChromeTabs,
  removeChromeTabsMigrationName,
} from "./remove-chrome-tabs-migration.js";
import {
  applyRemovePersonalPairingCodes,
  removePersonalPairingCodesMigrationName,
} from "./remove-personal-pairing-codes-migration.js";
export { removePersonalPairingCodesMigrationName } from "./remove-personal-pairing-codes-migration.js";
import {
  APP_HOSTED_DEPLOYMENTS_SQL,
  appHostedDeploymentsMigrationName,
} from "./app-hosted-migration.js";
export { appHostedDeploymentsMigrationName } from "./app-hosted-migration.js";
import {
  MULTI_MAC_SCREEN_DRIVERS_SQL,
  multiMacScreenDriversMigrationName,
} from "./multi-mac-screen-drivers-migration.js";
export { multiMacScreenDriversMigrationName } from "./multi-mac-screen-drivers-migration.js";
import {
  PROGRAMMABLE_APPS_SQL,
  programmableAppsMigrationName,
} from "./programmable-apps-migration.js";
export { programmableAppsMigrationName } from "./programmable-apps-migration.js";
import {
  THREAD_FOLDERS_AND_UI_THEMES_SQL,
  threadFoldersAndUiThemesMigrationName,
} from "./thread-folders-and-ui-themes-migration.js";
export { threadFoldersAndUiThemesMigrationName } from "./thread-folders-and-ui-themes-migration.js";
import {
  APP_HOSTED_OPERATIONS_SQL,
  appHostedOperationsMigrationName,
} from "./app-hosted-operations-migration.js";
export { appHostedOperationsMigrationName } from "./app-hosted-operations-migration.js";
import {
  TASKS_ON_EVERY_COMPUTER_SQL,
  tasksOnEveryComputerMigrationName,
} from "./tasks-on-every-computer-migration.js";
export { tasksOnEveryComputerMigrationName } from "./tasks-on-every-computer-migration.js";
import {
  RUNS_WITHOUT_A_COUNT_SQL,
  runsWithoutACountMigrationName,
} from "./runs-without-a-count-migration.js";
export { runsWithoutACountMigrationName } from "./runs-without-a-count-migration.js";
import {
  TEMPORARY_COMPUTERS_SQL,
  temporaryComputersMigrationName,
} from "./temporary-computers-migration.js";
export { temporaryComputersMigrationName } from "./temporary-computers-migration.js";
import { SIDEBAR_TASK_SQL, sidebarTaskMigrationName } from "./sidebar-task-migration.js";
export { sidebarTaskMigrationName } from "./sidebar-task-migration.js";
import {
  APP_UNIFIED_HOSTED_PUBLISHING_SQL,
  appUnifiedHostedPublishingMigrationName,
} from "./app-unified-hosted-migration.js";
export { appUnifiedHostedPublishingMigrationName } from "./app-unified-hosted-migration.js";
import { applyPluginRegistry, pluginRegistryMigrationName } from "./plugin-registry-migration.js";
import {
  applyPluginConnections,
  pluginConnectionsMigrationName,
} from "./plugin-connections-migration.js";
import {
  applyPluginServerCutover,
  pluginServerCutoverMigrationName,
} from "./plugin-server-cutover-migration.js";
import {
  applyPluginHostedVersions,
  pluginHostedVersionsMigrationName,
} from "./plugin-hosted-versions-migration.js";
import {
  applyPluginFinalCutover,
  pluginFinalCutoverMigrationName,
} from "./plugin-final-cutover-migration.js";
import {
  applyPluginAccessOffOrAll,
  pluginAccessOffOrAllMigrationName,
} from "./plugin-access-off-or-all-migration.js";
import {
  applyPluginPartsContract,
  pluginPartsContractMigrationName,
} from "./plugin-parts-contract-migration.js";
import {
  applyPluginWorkflowAuthority,
  pluginWorkflowAuthorityMigrationName,
} from "./plugin-workflow-authority-migration.js";
import {
  applyUiBuildConnections,
  uiBuildConnectionsMigrationName,
} from "./ui-build-connections-migration.js";
import {
  applyPluginServerAdmission,
  pluginServerAdmissionMigrationName,
} from "./plugin-server-admission-migration.js";
import { applyDefaultPlugins, defaultPluginsMigrationName } from "./default-plugins-migration.js";
import { applyUiUpdates, uiUpdatesMigrationName } from "./ui-updates-migration.js";
import {
  applyTaskArrangement,
  taskArrangementMigrationName,
} from "./task-arrangement-migration.js";
export { uiUpdatesMigrationName } from "./ui-updates-migration.js";
import { applyPhoneLayouts, phoneLayoutsMigrationName } from "./phone-layouts-migration.js";
export { phoneLayoutsMigrationName } from "./phone-layouts-migration.js";
import { applyDirectMessages, directMessagesMigrationName } from "./direct-messages-migration.js";
export { directMessagesMigrationName } from "./direct-messages-migration.js";
import {
  applyPlannedRunnerStops,
  plannedRunnerStopsMigrationName,
} from "./planned-runner-stops-migration.js";
export { plannedRunnerStopsMigrationName } from "./planned-runner-stops-migration.js";
import {
  answerAttachmentsMigrationName,
  applyAnswerAttachments,
} from "./answer-attachments-migration.js";
export { answerAttachmentsMigrationName } from "./answer-attachments-migration.js";
import { uiReviewMigrationName, applyUiReview } from "./ui-review-migration.js";
import {
  browserSourceReconnectMigrationName,
  applyBrowserSourceReconnect,
} from "./browser-source-reconnect-migration.js";
export { browserSourceReconnectMigrationName } from "./browser-source-reconnect-migration.js";
import { uiRestoreMigrationName, applyUiRestore } from "./ui-restore-migration.js";
export { uiRestoreMigrationName } from "./ui-restore-migration.js";
import {
  guestTabTombstonesMigrationName,
  applyGuestTabTombstones,
} from "./guest-tab-tombstones-migration.js";
import {
  applyRequestReceipts,
  requestReceiptsMigrationName,
} from "./request-receipts-migration.js";
export const hostedPreviewMigrationName = "0207_hosted_preview";
export const pluginAccountAccessMigrationName = "0208_plugin_account_access";
export const taskMessageModelMigrationName = "0210_task_message_model";
export const pluginRulesMigrationName = "0213_plugin_rules_contract";
export { deviceAccessRulesMigrationName };
export const scriptReviewMigrationName = "0214_script_review";
export const harnessAuthRefusalMigrationName = "0211_harness_auth_refusal";
export const taskStartsFreshMigrationName = "0215_task_starts_fresh";
export const heldRequestStopCauseMigrationName = "0216_held_request_stop_cause";
export const browserSessionAccountGrantMigrationName = "0218_browser_session_account_grant";
import { applyUnifiedPhones, unifiedPhonesMigrationName } from "./unified-phones-migration.js";
export { unifiedPhonesMigrationName } from "./unified-phones-migration.js";
import {
  applyBuiltinPluginTools,
  builtinPluginToolsMigrationName,
} from "./builtin-plugin-tools-migration.js";
export { builtinPluginToolsMigrationName };
import {
  applyPluginInstallations,
  pluginInstallationsMigrationName,
} from "./plugin-installations-migration.js";
export { pluginInstallationsMigrationName };
import {
  applyBuiltinToolsContract,
  builtinToolsContractMigrationName,
} from "./builtin-tools-contract-migration.js";
export { builtinToolsContractMigrationName };
import { applyTaskGroupOrder, taskGroupOrderMigrationName } from "./task-group-order-migration.js";
import { applyTaskGroupPins, taskGroupPinsMigrationName } from "./task-group-pins-migration.js";
import { applyTaskGroups, taskGroupsMigrationName } from "./task-groups-migration.js";
export { taskGroupOrderMigrationName } from "./task-group-order-migration.js";
export { taskGroupPinsMigrationName } from "./task-group-pins-migration.js";
export const usageLimitRecoveryMigrationName = "0221_usage_limit_recovery";
export const messagePhaseMigrationName = "0222_message_phase";
export const interruptedRunsNotNewsMigrationName = "0224_interrupted_runs_are_not_news";
export { taskGroupsMigrationName } from "./task-groups-migration.js";
export const hostedBrowserTabsMigrationName = "0229_hosted_browser_tabs";
export const attemptAgentHomeMigrationName = "0230_attempt_agent_home";
import {
  applyProviderCatalogV2,
  providerCatalogV2MigrationName,
} from "./provider-catalog-v2-migration.js";
export { providerCatalogV2MigrationName } from "./provider-catalog-v2-migration.js";
export { taskArrangementMigrationName } from "./task-arrangement-migration.js";
export { guestTabTombstonesMigrationName } from "./guest-tab-tombstones-migration.js";
export { requestReceiptsMigrationName } from "./request-receipts-migration.js";
import {
  applyDevicePermissionRequests,
  devicePermissionRequestsMigrationName,
} from "./device-permission-requests-migration.js";
export { devicePermissionRequestsMigrationName };
import {
  applyMainComputerStatusFeed,
  mainComputerStatusFeedMigrationName,
} from "./main-computer-status-feed-migration.js";
export { mainComputerStatusFeedMigrationName };
import { applyRestorePause, restorePauseMigrationName } from "./restore-pause-migration.js";
export { restorePauseMigrationName };
import { applyRunStartProof, runStartProofMigrationName } from "./run-start-proof-migration.js";
export { runStartProofMigrationName };
export const messageExecutionMigrationName = "0250_message_execution_contract";
export const backgroundWorkMigrationName = "0254_background_work";
export const taskListMigrationName = "0255_task_list";
import { applyExtraModels, extraModelsMigrationName } from "./extra-models-migration.js";
export { extraModelsMigrationName };
import { applyAiSetup, aiSetupMigrationName } from "./ai-setup-migration.js";
import { accountOriginMigrationName, applyAccountOrigin } from "./account-origin-migration.js";
import {
  applyHistoryIndexes,
  applyRetainedHistoryIndexes,
  historyIndexesMigrationName,
  retainedHistoryIndexesMigrationName,
} from "./history-indexes-migration.js";
export { aiSetupMigrationName };
import { applyHostedName, hostedNameMigrationName } from "./hosted-name-migration.js";
export { hostedNameMigrationName };
import {
  applyMainComputerStayed,
  mainComputerStayedMigrationName,
} from "./main-computer-stayed-migration.js";
export { mainComputerStayedMigrationName };
import {
  applyRetainedChangeBytes,
  retainedChangeBytesMigrationName,
} from "./retained-change-bytes-migration.js";
export { retainedChangeBytesMigrationName };
import {
  applyCausalChainsWithoutBudgets,
  causalChainsWithoutBudgetsMigrationName,
} from "./causal-chains-without-budgets-migration.js";
export { causalChainsWithoutBudgetsMigrationName };
import {
  applyWaitingCountContract,
  waitingCountContractMigrationName,
} from "./waiting-count-contract-migration.js";
export { waitingCountContractMigrationName };
import {
  applyWorkFollowsMainComputer,
  workFollowsMainComputerMigrationName,
} from "./work-follows-main-computer-migration.js";
export { workFollowsMainComputerMigrationName };
import {
  applyWaitingCloudComputer,
  waitingCloudComputerMigrationName,
} from "./waiting-cloud-computer-migration.js";
export { waitingCloudComputerMigrationName };
import {
  applyCompanyConnection,
  companyConnectionMigrationName,
} from "./company-connection-migration.js";
export { companyConnectionMigrationName };
export const agentAccessNoticesMigrationName = "0272_agent_access_notices";
import { applyWithdrawnFiles, withdrawnFilesMigrationName } from "./withdrawn-files-migration.js";
export { withdrawnFilesMigrationName };
import { applyKeptServices, keptServicesMigrationName } from "./kept-services-migration.js";
export { keptServicesMigrationName } from "./kept-services-migration.js";
export const agentBrowserMigrationName = "0276_agent_browser";
import { hostPluginsMigrationName, applyHostPlugins } from "./host-plugins-migration.js";
import { agentEntityMigrationName, applyAgentEntity } from "./agent-entity-migration.js";
export { uiReviewMigrationName } from "./ui-review-migration.js";
export { hostPluginsMigrationName } from "./host-plugins-migration.js";
export { agentEntityMigrationName } from "./agent-entity-migration.js";
export { pluginRegistryMigrationName } from "./plugin-registry-migration.js";
export { pluginConnectionsMigrationName } from "./plugin-connections-migration.js";
export { pluginServerCutoverMigrationName } from "./plugin-server-cutover-migration.js";
export { pluginHostedVersionsMigrationName } from "./plugin-hosted-versions-migration.js";
export { pluginFinalCutoverMigrationName } from "./plugin-final-cutover-migration.js";
export { pluginAccessOffOrAllMigrationName } from "./plugin-access-off-or-all-migration.js";
export { pluginPartsContractMigrationName } from "./plugin-parts-contract-migration.js";
export { pluginWorkflowAuthorityMigrationName } from "./plugin-workflow-authority-migration.js";
export { uiBuildConnectionsMigrationName } from "./ui-build-connections-migration.js";
import { TAB_PREVIEWS_SQL, tabPreviewsMigrationName } from "./tab-previews-migration.js";
export { tabPreviewsMigrationName } from "./tab-previews-migration.js";
import {
  RETIRED_HARNESS_CONFIG_SQL,
  retiredHarnessConfigMigrationName,
} from "./retired-harness-config-migration.js";
export { retiredHarnessConfigMigrationName } from "./retired-harness-config-migration.js";
import {
  agentHomeInstructionsMigrationName,
  applyAgentHomeInstructions,
} from "./agent-home-instructions-migration.js";
import { TASK_WORK_SQL, taskWorkMigrationName } from "./task-work-migration.js";
export const assignmentCancellationMigrationName = "0152_assignment_cancellation_scope";
import {
  applyDropAccountDirectory,
  dropAccountDirectoryMigrationName,
} from "./drop-account-directory-migration.js";
export { dropAccountDirectoryMigrationName } from "./drop-account-directory-migration.js";
import { applyMainComputer, mainComputerMigrationName } from "./main-computer-migration.js";
export { mainComputerMigrationName } from "./main-computer-migration.js";
import {
  applySessionSignedInAt,
  sessionSignedInAtMigrationName,
} from "./session-signed-in-at-migration.js";
export { sessionSignedInAtMigrationName } from "./session-signed-in-at-migration.js";
import {
  applyDeviceConnectedNotices,
  deviceConnectedNoticesMigrationName,
} from "./device-connected-notices-migration.js";
export { deviceConnectedNoticesMigrationName } from "./device-connected-notices-migration.js";
import {
  applyIphoneDeviceKind,
  iphoneDeviceKindMigrationName,
} from "./iphone-device-kind-migration.js";
export { iphoneDeviceKindMigrationName } from "./iphone-device-kind-migration.js";
import { applyRestoreSignIn, restoreSignInMigrationName } from "./restore-sign-in-migration.js";
export { restoreSignInMigrationName } from "./restore-sign-in-migration.js";
import {
  applyMainComputerAutoMove,
  mainComputerAutoMoveMigrationName,
} from "./main-computer-auto-move-migration.js";
export { mainComputerAutoMoveMigrationName } from "./main-computer-auto-move-migration.js";
import {
  applyPredecessorPublicOrigin,
  predecessorPublicOriginMigrationName,
} from "./predecessor-public-origin-migration.js";
export { predecessorPublicOriginMigrationName } from "./predecessor-public-origin-migration.js";
import {
  applyMainComputerLeaseFence,
  mainComputerLeaseFenceMigrationName,
} from "./main-computer-lease-fence-migration.js";
export { mainComputerLeaseFenceMigrationName } from "./main-computer-lease-fence-migration.js";
import {
  applyMainComputerPendingBackups,
  mainComputerPendingBackupsMigrationName,
} from "./main-computer-pending-backups-migration.js";
export { mainComputerPendingBackupsMigrationName } from "./main-computer-pending-backups-migration.js";
import {
  applyDeploymentTokenDerivationSalt,
  deploymentTokenDerivationSaltMigrationName,
} from "./deployment-token-derivation-salt-migration.js";
export { deploymentTokenDerivationSaltMigrationName } from "./deployment-token-derivation-salt-migration.js";
import {
  applyMainComputerLeaseTaken,
  mainComputerLeaseTakenMigrationName,
} from "./main-computer-lease-taken-migration.js";
export { mainComputerLeaseTakenMigrationName } from "./main-computer-lease-taken-migration.js";
export { taskWorkMigrationName } from "./task-work-migration.js";
export { pluginServerAdmissionMigrationName } from "./plugin-server-admission-migration.js";
export { defaultPluginsMigrationName } from "./default-plugins-migration.js";
import { TABS_AND_APPS_SQL, tabsAndAppsMigrationName } from "./tabs-apps-migration.js";
import {
  DEPLOYMENT_TRANSFER_SQL,
  deploymentTransferMigrationName,
} from "./deployment-transfer-migration.js";
export { deploymentTransferMigrationName } from "./deployment-transfer-migration.js";
export { tabsAndAppsMigrationName } from "./tabs-apps-migration.js";
import { createId, localMachineOwnerEmail } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { Migrator, type MigrationProvider, type MigrationResultSet } from "kysely/migration";
import { migrateTeamAgentAsks } from "./team-agent-asks-migration.js";
import { migrateTeamAgents } from "./team-agent-migration.js";
import { migrateTeamSharedAgents } from "./team-shared-agents-migration.js";
import { migrateTeamChannelShares } from "./team-shares-migration.js";
import { migrateTeamShareFiles } from "./team-share-files-migration.js";
import { migrateTeamShareFileCache } from "./team-share-file-cache-migration.js";
import { migrateTeamPartnerLinks } from "./team-partner-links-migration.js";
import { migrateTeamPrincipals } from "./team-principals-migration.js";
import { PERSONAL_TEAM_BASELINE_SQL } from "./baseline-schema.js";
import { TEAM_COPIES_SQL, teamCopiesMigrationName } from "./team-copies-migration.js";
import { TEAM_KNOWLEDGE_NOTES_SQL } from "./team-knowledge-schema.js";
import {
  answeredQuestionRecordsMigrationName,
  applyAnsweredQuestionRecords,
  applyBrowserSessionTabsIndex,
  applyInlineTranscriptMessages,
  applyStoppedRunsNotNews,
  applyTaskOpenIndexes,
  applyThreadDoneBy,
  applyRunAttemptWorking,
  applyRunProviderRetry,
  applyShellTaskMarks,
  applyPersonalStateSchema,
  browserSessionTabsIndexMigrationName,
  applyDropDeviceAccessCount,
  applyTaskApprovalReceipts,
  dropDeviceAccessCountMigrationName,
  inlineTranscriptMessagesMigrationName,
  stoppedRunsNotNewsMigrationName,
  taskOpenIndexesMigrationName,
  threadDoneByMigrationName,
  runAttemptWorkingMigrationName,
  runProviderRetryMigrationName,
  shellTaskMarksMigrationName,
  taskApprovalReceiptsMigrationName,
} from "./personal-state-schema.js";
import { agentGrantsMigrationName, applyAgentGrants } from "./agent-grants-migration.js";
import {
  agentConnectionTokensMigrationName,
  applyAgentConnectionTokens,
} from "./agent-connection-tokens-migration.js";
import {
  agentConnectionCredentialsMigrationName,
  applyAgentConnectionCredentials,
} from "./agent-connection-credentials-migration.js";
export { agentConnectionCredentialsMigrationName } from "./agent-connection-credentials-migration.js";
import {
  applyConnectedAgentModes,
  connectedAgentModesMigrationName,
} from "./connected-agent-modes-migration.js";
import {
  applyDeviceFactsAndSetup,
  deviceFactsAndSetupMigrationName,
} from "./device-facts-and-setup-migration.js";
import { applyToolSteps, toolStepsMigrationName } from "./tool-steps-migration.js";
import { agentSessionsMigrationName, applyAgentSessions } from "./agent-sessions-migration.js";
import {
  agentDirectoryMigrationName,
  applyAgentDirectoryVerification,
} from "./agent-directory-migration.js";
import { platformVerificationRemovalMigration } from "./platform-verification-removal-migration.js";
import {
  onePersonHomeContractMigration,
  onePersonHomeFirstMigration,
} from "./one-person-home-migration.js";
import {
  browserPoolMigrationName,
  applyBrowserPool,
  browserPoolSessionsMigrationName,
  applyBrowserPoolSessions,
} from "./browser-pool-migration.js";
import {
  applyBridgeConnections,
  bridgeConnectionsMigrationName,
} from "./bridge-connections-migration.js";
import { applyChatRoutesEnd, chatRoutesEndMigrationName } from "./chat-routes-end-migration.js";
import {
  applyAutomationsContract,
  automationsContractMigrationName,
} from "./automation-scripts-migration.js";
export { automationsContractMigrationName } from "./automation-scripts-migration.js";
import {
  completePersonalStateConversion,
  personalCurrentStateMigrationName,
  withPersonalStateStartupLock,
} from "./personal-state-upgrade.js";
import type { DatabaseSchema } from "./schema.js";
import { PLUGIN_HOST_SQL } from "./plugin-host-migration.js";

/**
 * One current reusable invite per team, with unlimited (`null`) or capped uses. Its verifier is
 * also sealed so managers can show the same link again; earlier single-use rows stay valid.
 */
const TEAM_REUSABLE_INVITES_SQL = `
alter table team_invites alter column max_uses drop not null;
alter table team_invites drop constraint team_invites_check;
alter table team_invites add constraint team_invites_uses check ((max_uses is null or max_uses between 1 and 1000) and used_count >= 0 and (max_uses is null or used_count <= max_uses));
alter table team_invites add column sealed_verifier bytea;
create unique index team_invites_current on team_invites((true)) where sealed_verifier is not null and revoked_at is null;
`;

/**
 * Waiting messages a person edits in place, under a device's edit lease, with
 * every version kept; teammates' asks admitted on arrival behind an approval
 * gate bound to the revision approved. Asks approved before this migration
 * were already running or done, so they count as released at their decision.
 */
const WAITING_INPUT_EDITS_SQL = `
alter table messages
  add column revision integer not null default 0 check (revision >= 0),
  add column edited_at timestamptz,
  add constraint messages_edit check ((revision = 0) = (edited_at is null));
create table message_revisions (
  message_id text not null references messages(id) on delete cascade,
  revision integer not null check (revision >= 0),
  content jsonb not null,
  author jsonb not null,
  device_label text,
  created_at timestamptz not null,
  primary key (message_id, revision)
);
alter table thread_inputs
  add column edit_lease_id text,
  add column edit_lease_session_id text,
  add column edit_lease_device_label text,
  add column edit_lease_expires_at timestamptz,
  add constraint thread_inputs_edit_lease check (
    (edit_lease_id is null) = (edit_lease_expires_at is null)
    and (edit_lease_id is null) = (edit_lease_device_label is null)
    and (edit_lease_id is null) = (edit_lease_session_id is null));
create index thread_inputs_edit_lease_expiry on thread_inputs(edit_lease_expires_at) where edit_lease_id is not null;
create index thread_inputs_awaiting_approval on thread_inputs(thread_id, created_at, message_id) where state = 'awaiting-approval';
create or replace view thread_work_inputs as select * from thread_inputs where policy in ('queue','steer');
alter table threads add column team_ask_origin boolean not null default false;
alter table personal_team_requests
  add column approved_revision integer check (approved_revision >= 0),
  add column released_at timestamptz,
  add constraint personal_team_requests_release check (
    (approved_revision is null or (kind = 'ask' and local_decision = 'approve'))
    and (released_at is null or approved_revision is not null));
update personal_team_requests set approved_revision = 0,
  released_at = case when local_task_id is not null then decision_at else null end
  where kind = 'ask' and local_decision = 'approve';
`;
export const waitingInputEditsMigrationName = "0024_waiting_input_edits";
export const browserSourceHealthMigrationName = "0129_browser_source_health";
const BROWSER_SOURCE_HEALTH_SQL = `
alter table browser_sources
  add column if not exists extension_version text,
  add column if not exists extension_install_type text,
  add column if not exists unsupported_version_at timestamptz,
  add column if not exists pairing_id text;
alter table browser_source_pairings
  add column if not exists replace_source_id text,
  add column if not exists pairing_id text;
`;
export const personalTeamBaselineName = "0002_personal_team_baseline";
export const threadVisitsMigrationName = "0004_thread_visits";
export const teamKnowledgeNotesMigrationName = "0006_team_knowledge_notes";
export const teamAgentMigrationName = "0011_team_agent_contracts";
export const teamAgentAsksMigrationName = "0012_team_agent_asks";
export const teamPrincipalsMigrationName = "0015_team_principals";
export const teamPartnerLinksMigrationName = "0016_team_partner_links";
export const agentHomeSettingsMigrationName = "0023_agent_home_settings";
const messageOriginMigrationName = "0027_message_origin";
export { personalCurrentStateMigrationName } from "./personal-state-upgrade.js";
const MESSAGE_ORIGIN_SQL = `
alter table messages add column origin jsonb;
`;
/** Databases created from the current baseline never had this storage. */
export const dropSpecialistsMigrationName = "0030_drop_specialists_contract";
const DROP_SPECIALISTS_SQL = `
drop table if exists specialists;
alter table threads drop column if exists specialist_id;
alter table plugin_versions drop column if exists specialist_manifest;
delete from plugin_owner_settings where target->>'kind' = 'specialist';
`;
/**
 * Service integrations are gone: provider applications, their OAuth sources and MCP OAuth
 * credentials, every installation that is not a device app or a local server, and the Requests
 * only they could answer. Computer, messaging and local-server rows stay. Databases created from
 * the current baseline never had the dropped storage.
 */
export const dropServiceIntegrationsMigrationName = "0033_drop_service_integrations_contract";
const DROP_SERVICE_INTEGRATIONS_SQL = `
create temporary table service_servers on commit drop as
  select id from integration_servers where transport->>'type' not in ('computer', 'runner');
create temporary table service_installations on commit drop as
  select id from integration_installations installation
    where source_kind in ('proposed', 'remote-mcp')
      or (plugin_id is null and not exists (
        select 1 from integration_servers server
          where server.installation_id = installation.id
            and server.id not in (select id from service_servers)));
create temporary table service_connections on commit drop as
  select id, credential_id from integration_connections
    where connection_kind in ('provider-account', 'mcp-oauth');
create temporary table service_requests on commit drop as
  select id from requests where kind in ('integration.install', 'integration.input')
  union select request_id from integration_request_details
    where installation_id in (select id from service_installations)
      or requested_server_id in (select id from service_servers)
      or requested_connection_id in (select id from service_connections)
      or (installation_id is null and manifest is not null
        and (manifest->>'kind' <> 'catalog' or manifest->'definition'->>'adapter' is distinct from 'computer'))
  union select id from requests where kind = 'integration.access' and (
    payload->>'installationId' in (select id from service_installations)
    or payload->>'requestedServerId' in (select id from service_servers)
    or payload->>'requestedConnectionId' in (select id from service_connections)
    or (payload->'manifest' is not null and payload->'manifest' <> 'null'::jsonb
      and payload->'manifest'->'definition'->>'adapter' is distinct from 'computer'))
  union select data->'request'->>'id' from deployment_events
    where type like 'request.%' and (
      data->'request'->>'kind' in ('integration.install', 'integration.input')
      or (data->'request'->>'kind' = 'integration.access' and (
        data->'request'->'payload'->>'installationId' in (select id from service_installations)
        or data->'request'->'payload'->>'requestedServerId' in (select id from service_servers)
        or data->'request'->'payload'->>'requestedConnectionId' in (select id from service_connections)
        or (data->'request'->'payload'->'manifest' is not null
          and data->'request'->'payload'->'manifest' <> 'null'::jsonb
          and data->'request'->'payload'->'manifest'->'definition'->>'adapter' is distinct from 'computer'))));
delete from deployment_events where type like 'request.%' and (
  data->>'requestId' in (select id from service_requests)
  or data->'request'->>'id' in (select id from service_requests)
  or data->'request'->>'kind' in ('integration.install', 'integration.input')
  or (data->'request'->>'kind' = 'integration.access' and
    data->'request'->'payload'->'manifest' is not null and
    data->'request'->'payload'->'manifest' <> 'null'::jsonb and
    data->'request'->'payload'->'manifest'->'definition'->>'adapter' is distinct from 'computer'));
update deployment_events set data = jsonb_set(data - 'integration', '{tool}',
  '{"name":"retired_service","namespace":"history"}'::jsonb)
  where type = 'tool.started' and data->'tool'->>'name' in
    ('integration_search', 'integration_describe', 'integration_call', 'integration_request',
      'integration_list', 'integration_remove', 'custom_integration_request');
delete from task_question_notices where request_id in (select id from service_requests);
delete from request_call_joins where request_id in (select id from service_requests);
delete from watch_control_requests where request_id in (select id from service_requests);
delete from trigger_control_requests where request_id in (select id from service_requests);
delete from agent_control_requests where request_id in (select id from service_requests);
delete from request_continuations where request_id in (select id from service_requests);
delete from requests where id in (select id from service_requests);

delete from integration_grants where connection_id in (select id from service_connections)
  or installation_id in (select id from service_installations);
delete from integration_tools where connection_id in (select id from service_connections)
  or server_id in (select id from service_servers)
  or server_id in (select id from integration_servers
    where installation_id in (select id from service_installations));
delete from integration_tool_definitions where connection_id in (select id from service_connections)
  or server_id in (select id from service_servers)
  or server_id in (select id from integration_servers
    where installation_id in (select id from service_installations));
delete from credential_access_audit where connection_id in (select id from service_connections)
  or credential_id in (select credential_id from service_connections);
delete from integration_connections where id in (select id from service_connections);
delete from credentials where id in (select credential_id from service_connections);
delete from integration_server_secrets where server_id in (select id from service_servers)
  or server_id in (select id from integration_servers
    where installation_id in (select id from service_installations));
delete from integration_servers where id in (select id from service_servers)
  or installation_id in (select id from service_installations);
delete from integration_installations where id in (select id from service_installations);
delete from plugin_owner_settings where target->>'kind' = 'service';

drop index if exists integration_connections_definition_identity_unique;
drop table if exists mcp_oauth_credentials;
drop table if exists integration_application_source_defaults;
alter table integration_connections
  drop column if exists provider_application_id,
  drop column if exists application_source,
  drop column if exists auth_method_id,
  drop column if exists authorization_digest,
  drop column if exists granted_scopes;
drop table if exists integration_provider_applications;
alter table integration_connections drop constraint if exists integration_connections_connection_kind_check;
alter table integration_connections add constraint integration_connections_connection_kind_check
  check (connection_kind in ('channel', 'computer'));
alter table integration_installations drop column if exists adapter_snapshot;
alter table integration_installations drop constraint if exists integration_installations_source_kind_check;
alter table integration_installations add constraint integration_installations_source_kind_check
  check (source_kind in ('plugin', 'built-in'));
alter table integration_auth_attempts drop column if exists result_connection_id;
`;
/**
 * Releases before the plugin overhaul stored a null \`apiKey\` on every device-app definition. The
 * field is gone from the definition, so a stored copy that still has it cannot be read.
 */
export const dropStoredDefinitionApiKeyMigrationName = "0035_drop_stored_definition_api_key";
export const DROP_STORED_DEFINITION_API_KEY_SQL = `
update integration_installations set manifest = manifest #- '{definition,apiKey}'
  where manifest->'definition' ? 'apiKey';
update integration_request_details set manifest = manifest #- '{definition,apiKey}'
  where manifest->'definition' ? 'apiKey';
update requests set payload = payload #- '{manifest,definition,apiKey}'
  where payload->'manifest'->'definition' ? 'apiKey';
`;
export const unifyLocalPluginAccessMigrationName = "0034_unify_local_plugin_access_contract";
const UNIFY_LOCAL_PLUGIN_ACCESS_SQL = `
insert into plugin_agent_settings (owner_user_id, plugin_id, access, author)
  select setting.owner_user_id, 'app_device_' || connection.id, 'off', 'agent'
  from plugin_owner_settings setting
  join integration_connections connection
    on connection.owner_user_id = setting.owner_user_id
    and connection.integration_definition_id = setting.target->>'definitionId'
  where setting.target->>'kind' = 'device-app' and not setting.enabled
    and connection.connection_kind = 'computer' and connection.status <> 'revoked'
    and connection.integration_definition_id not in ('macos-app', 'android-phone', 'iphone-screen')
  union
  select setting.owner_user_id, 'app_server_' || server.id, 'off', 'agent'
  from plugin_owner_settings setting
  join integration_installations installation on installation.plugin_id = setting.target->>'pluginId'
  join integration_servers server on server.installation_id = installation.id
  where setting.target->>'kind' = 'plugin' and not setting.enabled and server.transport->>'type' = 'runner'
  on conflict (owner_user_id, plugin_id) do update set access = excluded.access;

drop trigger if exists plugin_owner_settings_authority_generation on plugin_owner_settings;
delete from plugin_owner_settings setting
  where setting.target->>'kind' = 'device-app'
    or (setting.target->>'kind' = 'plugin' and exists (
      select 1 from integration_installations installation
      join integration_servers server on server.installation_id = installation.id
      where installation.plugin_id = setting.target->>'pluginId' and server.transport->>'type' = 'runner'
    ));

update trigger_revisions set program = jsonb_set(program, '{toolContractVersion}', '5')
  where program->'toolContractVersion' = '4'::jsonb
    and program->>'source' !~ 'integration_(call|describe|list|remove|request|search)';
`;
/**
 * One plugin per person and name. Two first registrations of one name at once could each create a
 * plugin; the later of any such pair keeps its rows under its name with the end of its id added,
 * and a number after that when the person already has that name. Every name it gives stays a
 * valid server name (at most 63 characters), so the person can remove it by name.
 */
export const onePluginPerOwnerNameMigrationName = "0036_one_plugin_per_owner_name";
const ONE_PLUGIN_PER_OWNER_NAME_SQL = `
do $$
declare
  duplicate record;
  candidate text;
  attempt integer;
begin
  for duplicate in
    select id, installed_by, name from (
      select id, installed_by, name, created_at,
        row_number() over (partition by installed_by, name order by created_at, id) as rank
      from plugins
    ) ranked
    where rank > 1
    order by created_at, id
  loop
    attempt := 1;
    loop
      candidate := rtrim(left(duplicate.name, 50), '-.') || '-' || right(duplicate.id, 8)
        || case when attempt = 1 then '' else '-' || attempt end;
      exit when not exists (
        select 1 from plugins
        where installed_by is not distinct from duplicate.installed_by and name = candidate
      );
      attempt := attempt + 1;
    end loop;
    update plugins set name = candidate where id = duplicate.id;
  end loop;
end $$;
create unique index plugins_owner_name on plugins(installed_by, name);
`;
/**
 * The definition each plugin version's package digest follows. Versions stored before it was
 * recorded are null: their digests follow the earlier definition, which no reader accepts now, so
 * the Host stores each such package again under its current digest at startup.
 */
export const pluginPackageFormatMigrationName = "0037_plugin_package_format";
export const commandRequestsMigrationName = "0112_command_requests";
const PLUGIN_PACKAGE_FORMAT_SQL = `
alter table plugin_versions add column package_format text;
`;
export function migrationProvider(options?: {
  readonly defaultPlugins?: DefaultPluginDocuments;
  readonly personalCurrentState?: boolean;
}): MigrationProvider {
  return {
    async getMigrations() {
      return {
        [personalTeamBaselineName]: {
          async up(database) {
            await sql.raw(PERSONAL_TEAM_BASELINE_SQL).execute(database);
          },
        },
        "0003_browser_source_binding": {
          /** The destination a source paired on; null until a source paired before this binds. */
          async up(database) {
            await sql`alter table browser_sources add column paired_origin text, add column paired_route_generation integer`.execute(
              database,
            );
          },
        },
        [threadVisitsMigrationName]: {
          async up(database) {
            await sql`update runs set completed_at = least(date_trunc('milliseconds', completed_at), date_trunc('milliseconds', now())) where completed_at is not null`.execute(
              database,
            );
            await sql`alter table messages alter column created_at set default date_trunc('milliseconds', clock_timestamp())`.execute(
              database,
            );
            await sql`create table thread_visits (
              thread_id text not null references threads(id) on delete cascade,
              user_id text not null references users(id) on delete cascade,
              last_visited_at timestamptz not null, updated_at timestamptz not null,
              primary key(thread_id, user_id))`.execute(database);
            await sql`insert into thread_visits(thread_id, user_id, last_visited_at, updated_at)
              select thread.id, settings.owner_id,
                case when latest.completed_at is not null and exists (
                  select 1 from messages message
                  left join thread_inputs inbox on inbox.message_id = message.id
                  where message.thread_id = thread.id and message.sequence > coalesce(marker.sequence, -1)
                    and date_trunc('milliseconds', message.created_at) <= latest.completed_at
                    and message.kind in ('input', 'assistant', 'run-result')
                    and (inbox.message_id is null or inbox.state = 'delivered' or (inbox.policy = 'report' and inbox.state <> 'cancelled'))
                    and (message.author->>'kind' <> 'human'
                      or coalesce(message.author->>'userId', inbox.requested_by) is distinct from settings.owner_id)
                    and (thread.purpose <> 'voice' or message.kind in ('assistant', 'run-result') or message.author->>'kind' = 'human')
                ) then latest.completed_at - interval '1 millisecond'
                  else coalesce(latest.completed_at, least(marker.updated_at, now()), now()) end,
                least(coalesce(marker.updated_at, thread.updated_at), now())
              from threads thread cross join personal_settings settings
              left join thread_read_markers marker on marker.thread_id = thread.id and marker.user_id = settings.owner_id
              left join lateral (select case when status in ('completed', 'failed', 'interrupted') then completed_at end as completed_at
                from runs where thread_id = thread.id order by run_ordinal desc limit 1) latest on true`.execute(
              database,
            );
            await sql`drop table thread_read_markers`.execute(database);
          },
        },
        "0005_thread_input_fresh_context": {
          async up(database) {
            await sql`alter table thread_inputs add column fresh_context boolean not null default false`.execute(
              database,
            );
            await sql`create or replace view thread_work_inputs as select * from thread_inputs where policy in ('queue','steer')`.execute(
              database,
            );
          },
        },
        [teamKnowledgeNotesMigrationName]: {
          /** Team knowledge becomes notes in topics, read and written through the Host's own connection. */
          async up(database) {
            await sql.raw(TEAM_KNOWLEDGE_NOTES_SQL).execute(database);
          },
        },
        "0007_team_reusable_invites": {
          async up(database) {
            await sql.raw(TEAM_REUSABLE_INVITES_SQL).execute(database);
          },
        },
        "0008_devices": {
          async up(database) {
            await sql`
              update runners set access_policy =
                jsonb_build_object('browser', true, 'apps', true) || access_policy;
              alter table auth_sessions add column device_id text null references runners(id);
              create index auth_sessions_device_id_idx on auth_sessions(device_id);
              alter table runner_enrollments add column initial_access jsonb null;
              alter table runner_enrollments add column prepared_identity jsonb null;
            `.execute(database);
          },
        },
        "0009_device_access_requests": {
          async up(database) {
            await sql`
              alter table agent_control_requests drop constraint agent_control_requests_action_check;
              alter table agent_control_requests add constraint agent_control_requests_action_check check (action in ('assignment.cancel', 'device.access.request', 'machine.full-disk-access.request', 'browser.access.request', 'browser.sign-in', 'browser.profile.create', 'browser.profile.list', 'browser.session.close', 'browser.session.list', 'browser.tab.read', 'browser.tab.write', 'browser.session.open', 'request.list', 'request.withdraw', 'thread.delegate', 'thread.list', 'thread.message', 'person.message', 'person.show', 'thread.read', 'thread.write', 'trigger.read', 'trigger.write', 'environment.list'));
              alter table agent_control_requests drop constraint agent_control_requests_action_class_check;
              alter table agent_control_requests add constraint agent_control_requests_action_class_check check (action_class in ('assignment.cancel', 'device.access.request', 'machine.full-disk-access.request', 'browser.access.request', 'browser.sign-in', 'browser.profile.create', 'browser.profile.list', 'browser.session.close', 'browser.session.list', 'browser.tab.read', 'browser.tab.write', 'browser.session.open', 'request.list', 'request.withdraw', 'thread.delegate', 'thread.list', 'thread.message', 'person.show', 'thread.read', 'thread.write', 'trigger.read', 'trigger.write', 'environment.list'));
            `.execute(database);
          },
        },
        "0010_device_setup_retirement": {
          async up(database) {
            await sql`create table device_setup_retirements (
              runner_id text not null,
              public_key_pem text not null,
              primary key (runner_id, public_key_pem)
            )`.execute(database);
          },
        },
        [teamAgentMigrationName]: { up: migrateTeamAgents },
        [teamAgentAsksMigrationName]: { up: migrateTeamAgentAsks },
        "0013_personal_team_posts": {
          async up(database) {
            await sql`create table personal_team_posts (
              team_deployment_id text not null references personal_team_links(team_deployment_id) on delete cascade,
              client_message_id uuid not null,
              local_link_id text not null,
              remote_link_id text not null,
              run_id text not null references runs(id) on delete cascade,
              message_id bigint,
              channel_id text not null,
              thread_root_id bigint,
              target_bindings jsonb not null,
              mentioned_agent_handles text[] not null,
              body_markdown text not null,
              attachment_ids jsonb not null,
              request_id text,
              created_at timestamptz not null default now(),
              primary key(team_deployment_id, client_message_id)
            );
            create index personal_team_posts_expiry on personal_team_posts(created_at);
            create unique index personal_team_returns_post_target on personal_team_requests (
              team_deployment_id, (return_payload->>'triggerClientMessageId'), (return_payload->'author'->>'handle')
            ) where return_admission = 'admitted' and return_payload->>'triggerClientMessageId' is not null`.execute(
              database,
            );
          },
        },
        "0014_claude_idle_compaction": {
          async up(database) {
            await sql`
              alter table personal_settings add column idle_compaction_policy jsonb not null default '{"mode":"onReturn"}'::jsonb;
              alter table provider_sessions add column context_snapshot jsonb null;
              alter table runs add column maintenance jsonb null;
              create unique index runs_compaction_source_idx on runs (
                thread_id, (maintenance->>'providerSessionId'), (maintenance->>'sourceRunId')
              ) where maintenance is not null;
            `.execute(database);
          },
        },
        [teamPrincipalsMigrationName]: { up: migrateTeamPrincipals },
        [teamPartnerLinksMigrationName]: { up: migrateTeamPartnerLinks },
        "0017_team_channel_shares": { up: migrateTeamChannelShares },
        "0018_team_share_files": { up: migrateTeamShareFiles },
        "0019_team_shared_agents": { up: migrateTeamSharedAgents },
        "0020_team_share_file_cache": { up: migrateTeamShareFileCache },
        "0021_team_share_relay_policy": {
          async up(database) {
            await sql`alter table team_shares add column policy_revision bigint not null default 0;
              alter table team_share_relays add column pending_bodies text[] not null default '{}'`.execute(
              database,
            );
          },
        },
        // A personal owner's name is theirs to set; a team keeps the newest Account revision of each
        // member's. The seeded placeholder owner keeps no name, so its computer's name can fill it.
        "0022_person_names": {
          async up(database) {
            await sql`alter table personal_settings
                add column owner_name text,
                add column owner_name_set_at timestamptz,
                add column owner_name_revision bigint check (owner_name_revision >= 1),
                add column owner_name_account jsonb,
                add constraint personal_settings_owner_name_source
                  check ((owner_name_revision is null) = (owner_name_account is null)),
                add constraint personal_settings_owner_name_account_named
                  check (owner_name_account is null or owner_name is not null);
              update personal_settings
                set owner_name = users.display_name, owner_name_set_at = now()
                from users
                where users.id = personal_settings.owner_id
                  and users.email <> ${sql.lit(localMachineOwnerEmail)};
              alter table users add column name_revision bigint not null default 0
                check (name_revision >= 0)`.execute(database);
          },
        },
        [agentHomeSettingsMigrationName]: {
          /**
           * Background model choices moved to settings.json in Agent home; nothing carries over.
           * Only databases created before this migration have the column: the baseline no longer does.
           */
          async up(database) {
            await sql`alter table personal_settings drop column if exists background_model_preferences;
              create table agent_home_settings (
                computer_id text not null primary key references runners(id) on delete cascade,
                environment_id text not null references execution_environments(id) on delete cascade,
                boot_id text not null,
                connection_generation bigint not null,
                connection_id text not null,
                connection_lease_id text not null,
                read_sequence bigint not null,
                read_at timestamptz not null,
                file_status text not null check(file_status in ('valid','missing','invalid')),
                file_error jsonb,
                settings jsonb not null
              )`.execute(database);
          },
        },
        [waitingInputEditsMigrationName]: {
          async up(database) {
            await sql.raw(WAITING_INPUT_EDITS_SQL).execute(database);
          },
        },
        [teamCopiesMigrationName]: {
          async up(database) {
            await sql.raw(TEAM_COPIES_SQL).execute(database);
          },
        },
        [tabsAndAppsMigrationName]: {
          async up(database) {
            await sql.raw(TABS_AND_APPS_SQL).execute(database);
          },
        },
        [messageOriginMigrationName]: {
          async up(database) {
            await sql.raw(MESSAGE_ORIGIN_SQL).execute(database);
          },
        },
        [deviceDriversMigrationName]: {
          async up(database) {
            await sql.raw(DEVICE_DRIVERS_SQL).execute(database);
          },
        },
        // opensteer_task_list's changedSince reads only messages written or delivered after it.
        "0029_changed_since_indexes": {
          async up(database) {
            await sql`create index messages_created_at on messages(created_at);
              create index thread_inputs_updated_at on thread_inputs(updated_at)`.execute(database);
          },
        },
        [dropSpecialistsMigrationName]: {
          async up(database) {
            await sql.raw(DROP_SPECIALISTS_SQL).execute(database);
          },
        },
        "0031_plugin_host": {
          async up(database) {
            await sql.raw(PLUGIN_HOST_SQL).execute(database);
          },
        },
        "0032_plugin_oauth": {
          async up(database) {
            await sql
              .raw(
                `CREATE TABLE plugin_oauth_records (
              id text PRIMARY KEY, owner_user_id text NOT NULL REFERENCES users(id),
              expires_at timestamptz, begun_at timestamptz, encrypted_payload bytea NOT NULL
            ); CREATE INDEX plugin_oauth_records_expiry ON plugin_oauth_records(expires_at) WHERE expires_at IS NOT NULL;`,
              )
              .execute(database);
          },
        },
        [dropServiceIntegrationsMigrationName]: {
          async up(database) {
            await sql.raw(DROP_SERVICE_INTEGRATIONS_SQL).execute(database);
          },
        },
        [unifyLocalPluginAccessMigrationName]: {
          async up(database) {
            await sql.raw(UNIFY_LOCAL_PLUGIN_ACCESS_SQL).execute(database);
          },
        },
        [dropStoredDefinitionApiKeyMigrationName]: {
          async up(database) {
            await sql.raw(DROP_STORED_DEFINITION_API_KEY_SQL).execute(database);
          },
        },
        [onePluginPerOwnerNameMigrationName]: {
          async up(database) {
            await sql.raw(ONE_PLUGIN_PER_OWNER_NAME_SQL).execute(database);
          },
        },
        [pluginPackageFormatMigrationName]: {
          async up(database) {
            await sql.raw(PLUGIN_PACKAGE_FORMAT_SQL).execute(database);
          },
        },
        ...(options?.personalCurrentState !== false
          ? {
              [personalCurrentStateMigrationName]: { up: applyPersonalStateSchema },
              [taskApprovalReceiptsMigrationName]: { up: applyTaskApprovalReceipts },
              [answeredQuestionRecordsMigrationName]: { up: applyAnsweredQuestionRecords },
              [dropDeviceAccessCountMigrationName]: { up: applyDropDeviceAccessCount },
              [browserSessionTabsIndexMigrationName]: { up: applyBrowserSessionTabsIndex },
              [inlineTranscriptMessagesMigrationName]: { up: applyInlineTranscriptMessages },
              [stoppedRunsNotNewsMigrationName]: { up: applyStoppedRunsNotNews },
              [threadDoneByMigrationName]: { up: applyThreadDoneBy },
              [runProviderRetryMigrationName]: { up: applyRunProviderRetry },
              [taskOpenIndexesMigrationName]: { up: applyTaskOpenIndexes },
              [agentGrantsMigrationName]: { up: applyAgentGrants },
              [agentSessionsMigrationName]: { up: applyAgentSessions },
              "0102_chrome_live_tabs_source": {
                async up(database: Kysely<unknown>) {
                  await sql`alter table browser_sources add column live_tabs_only boolean not null default false`.execute(
                    database,
                  );
                },
              },
              [agentDirectoryMigrationName]: { up: applyAgentDirectoryVerification },
              "0104_shared_chrome_grants": {
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table browser_source_pairings add column device_id text;
                    alter table browser_sources add column device_id text;
                    alter table agent_connections add column shared_chrome_attempts jsonb not null default '{}';
                  `.execute(database);
                },
              },
              ...onePersonHomeFirstMigration,
              [browserPoolMigrationName]: { up: applyBrowserPool },
              "0107_needs_you_counts_requests": {
                /**
                 * A Home that used teams counted its teammates' asks as waiting, and those
                 * rows no longer list: the count is what the list shows, Requests alone, and the
                 * pending count with it, so neither can sit below the other. A database still
                 * converting gets the same: one past its count stage keeps this, one before it
                 * counts again the same way.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`update client_sync_state set pending_request_count=listed.count,
                      needs_you_count=listed.count
                    from (select count(*)::integer as count from personal_attention where kind='request') listed
                    where pending_request_count is distinct from listed.count
                      or needs_you_count is distinct from listed.count`.execute(database);
                },
              },
              [bridgeConnectionsMigrationName]: { up: applyBridgeConnections },
              [chatRoutesEndMigrationName]: { up: applyChatRoutesEnd },
              // A Home is one person's, and a connected agent holds only what they granted.
              ...onePersonHomeContractMigration,
              // A connected agent is verified by the origin it is reached at, and nothing else.
              ...platformVerificationRemovalMigration,
              [commandRequestsMigrationName]: {
                /**
                 * An agent's proposed Home command rides an ordinary Request, with its parts in one
                 * column. One open ask per proposer and thing.
                 * An approval a restart cut off is found by its own small index, however many
                 * Requests the Home has. Activity finds an agent's asks and the commands it ran at
                 * once by who sent them (C5).
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table requests add column command jsonb;
                    create unique index requests_command_open on requests
                      (requested_by, (command->>'askKey'))
                      where command is not null and status = 'pending';
                    create index requests_command_running on requests (id)
                      where status = 'fulfilled' and (command->'outcome'->>'status') = 'running';
                    create index requests_command_proposer on requests
                      ((command->'proposer'->>'key'), created_at desc)
                      where command is not null;
                    create index requests_command_thread on requests
                      (originating_thread_id, created_at desc)
                      where command is not null;
                    create index commands_agent_caller on commands
                      ((authority_source->>'callerKey'), created_at desc)
                      where authority_source->>'kind' = 'mcp';
                    -- A command with an effect outside the database, recorded before it acts and
                    -- settled after: what a Disconnect waits on for a connection's (G4).
                    create table command_attempts (
                      id text primary key,
                      requested_by text not null references users(id) on delete cascade,
                      caller_key text not null,
                      connection_id text references agent_connections(id) on delete cascade,
                      type text not null,
                      idempotency_key text not null,
                      state text not null default 'running'
                        check (state in ('running', 'done', 'failed', 'unknown')),
                      started_at timestamptz not null default now(),
                      settled_at timestamptz,
                      check ((state = 'running') = (settled_at is null))
                    );
                    create index command_attempts_connection on command_attempts (connection_id)
                      where connection_id is not null;
                    create index command_attempts_running on command_attempts (id)
                      where state = 'running';
                    -- One key, one attempt (K1): an earlier one that did not fail answers instead.
                    create unique index command_attempts_one_key on command_attempts
                      (requested_by, caller_key, idempotency_key) where state <> 'failed';
                  `.execute(database);
                },
              },
              [automationsContractMigrationName]: { up: applyAutomationsContract },
              "0114_thread_inputs_written_by_connection": {
                /**
                 * Indexes connection-written inputs per task so `threadContextLineage` checks
                 * whether any ancestor task was written into by a connected agent without
                 * scanning `thread_inputs` per ancestor.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    create index thread_inputs_written_by_connection
                    on thread_inputs(thread_id)
                    where connection_id is not null
                      and (
                        state <> 'cancelled'
                        or run_id is not null
                        or steer_command_id is not null
                        or delivered_at is not null
                      )
                  `.execute(database);
                },
              },
              "0115_provider_session_person_lineage": {
                /**
                 * Tracks whether a native provider session was created under the person's own
                 * lineage so a narrowing (`true -> false`) rotates the session instead of
                 * resuming a conversation that already loaded the person's own configuration.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table provider_sessions
                    add column person_lineage boolean not null default true
                  `.execute(database);
                },
              },
              [browserPoolSessionsMigrationName]: { up: applyBrowserPoolSessions },
              "0117_stop_truth_and_recovery": {
                /**
                 * Records why an interrupted Run ended (e.g. a shared engine had to retire),
                 * why a queued Run is being held back from starting, when a late stop proof
                 * arrived, and the failure code of a failed task so lists do not collapse
                 * unconfirmed stops into generic failures. A shell a connected agent's Run opens
                 * carries its Disconnect attempt: the connection and grant it was admitted under,
                 * the target's stream, and that stream's end evidence.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table runs
                      add column if not exists interrupted_cause text check (interrupted_cause in ('lease-lost', 'engine-retired')),
                      add column if not exists start_hold_reason text check (start_hold_reason in ('previous-stop-unconfirmed')),
                      add column if not exists stop_confirmed_at timestamptz;
                    alter table threads
                      add column if not exists failure_code text,
                      add column if not exists run_start_hold_reason text check (run_start_hold_reason in ('previous-stop-unconfirmed')),
                      add column if not exists unconfirmed_stop_run_id text;
                    alter table runners
                      add column if not exists machine_boot_id text;
                    alter table run_attempts
                      add column if not exists machine_boot_id text;
                    -- A shell a connection's Run opens is an attempt in its Disconnect set:
                    -- admitted under the live connection, bound to the target's exact shell
                    -- stream, ended by that stream's close receipt or by contact loss (A4).
                    alter table machine_access_sessions
                      add column if not exists connection_id text
                        references agent_connections(id) on delete cascade,
                      add column if not exists admitted_grant_revision integer,
                      add column if not exists admitted_access_mode text,
                      add column if not exists target_fence jsonb,
                      add column if not exists terminal_evidence_at timestamptz,
                      add column if not exists contact_lost_at timestamptz;
                    create index if not exists machine_access_sessions_connection
                      on machine_access_sessions(connection_id)
                      where connection_id is not null;
                    create index if not exists machine_access_sessions_unsettled
                      on machine_access_sessions(runner_id)
                      where connection_id is not null and terminal_evidence_at is null;
                    create index if not exists threads_unconfirmed_stop_idx
                      on threads(environment_id)
                      where unconfirmed_stop_run_id is not null or run_start_hold_reason is not null;
                    update threads t
                      set failure_code = last_run.code,
                          unconfirmed_stop_run_id = case when last_run.code = 'execution_termination_unproven' then last_run.id else t.unconfirmed_stop_run_id end
                      from (
                        select distinct on (thread_id) thread_id, id, failure->>'code' as code
                        from runs
                        where maintenance is null
                        order by thread_id, run_ordinal desc
                      ) last_run
                      where t.id = last_run.thread_id
                        and t.status = 'failed'
                        and last_run.code is not null;
                    update client_sync_state set epoch = gen_random_uuid();
                  `.execute(database);
                },
              },
              "0118_problem_reports": {
                /**
                 * The partial indexes that let the Home count the outcomes it could not confirm
                 * (`HomeHealthReportSchema`) without reading every operation,
                 * firing or chat reply it ever recorded. Unconfirmed Stops use 0117's index.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    create index if not exists agent_operations_unknown
                      on agent_operations(completed_at) where outcome = 'unknown';
                    create index if not exists trigger_occurrences_unknown
                      on trigger_occurrences(updated_at) where status = 'unknown';
                    create index if not exists bridge_deliveries_unknown
                      on bridge_deliveries(updated_at) where status = 'unknown';
                  `.execute(database);
                },
              },
              "0119_automation_secret_names": {
                /**
                 * Stores each automation's sorted secret names unsealed beside `encrypted_secrets`
                 * so listing names never requires decrypting values and a key mismatch never blocks
                 * opening the automation or removing unreadable secrets (S6).
                 *
                 * Flushes deferred `triggers_current_revision_fk` events before `alter table` so an
                 * upgrade that runs `0113_automations_contract` and `0119_automation_secret_names`
                 * in one Migrator transaction does not fail PostgreSQL's `CheckTableNotInUse`.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    set constraints triggers_current_revision_fk immediate;
                    alter table triggers
                      add column if not exists secret_names jsonb
                        check (secret_names is null or jsonb_typeof(secret_names) = 'array');
                    set constraints triggers_current_revision_fk deferred;
                  `.execute(database);
                },
              },
              "0120_run_waiting_for_run": {
                /**
                 * A queued Run whose computer's Runner runs as many Runs as it may is held as
                 * `waiting-for-run` (offered again, unlike an unconfirmed stop), so the person
                 * sees that it waits for another Run to end rather than "Starting".
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table runs
                      drop constraint if exists runs_start_hold_reason_check,
                      add constraint runs_start_hold_reason_check
                        check (start_hold_reason in ('previous-stop-unconfirmed', 'waiting-for-run'));
                    alter table threads
                      drop constraint if exists threads_run_start_hold_reason_check,
                      add constraint threads_run_start_hold_reason_check
                        check (run_start_hold_reason in ('previous-stop-unconfirmed', 'waiting-for-run'));
                  `.execute(database);
                },
              },
              "0121_one_device_switch_record_contract": {
                /**
                 * A device's switches live on its Device (`devices.access_policy`), which every
                 * decision reads. The Runner's own copy was left by 0028 for a later contract
                 * step and never read since; it held all-off for every new computer, so it
                 * read as the opposite of the person's switches. Nothing of a person's is in it.
                 * A contract step: no Home since 0028 names the column, so one still running the
                 * previous release never reads or writes it.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table runners
                      drop column if exists access_policy,
                      drop column if exists access_policy_revision;
                  `.execute(database);
                },
              },
              "0122_command_attempt_outcomes": {
                async up(database: Kysely<unknown>) {
                  await sql`alter table command_attempts add column outcome jsonb`.execute(
                    database,
                  );
                },
              },
              "0123_agent_operation_endings": {
                /**
                 * Why a connected agent's operation ended without a confirmed outcome, where the
                 * Home knows it (the person's Stop or Disconnect, an expiry, a narrowed grant, a tab
                 * the person closed). Earlier rows have none and read as before.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`alter table agent_operations add column ending text
                    check (ending in ('stopped', 'disconnected', 'expired', 'narrowed',
                      'tab-closed', 'contact-lost'))`.execute(database);
                },
              },
              "0124_agent_session_device_holds": {
                async up(database: Kysely<unknown>) {
                  await sql`create table agent_session_device_holds (
                    id text primary key,
                    session_id text not null references agent_sessions(id) on delete cascade,
                    device_name text not null,
                    home_process_id uuid not null,
                    unconfirmed_at timestamptz
                  );
                  create index agent_session_device_holds_session
                    on agent_session_device_holds(session_id)`.execute(database);
                },
              },
              "0125_retire_archived_profile_tabs": {
                /**
                 * Retires open and closed tabs left behind by browser profiles with explicit
                 * deletion provenance (preserving tabs of profiles archived by device removal or
                 * without provable deletion provenance), strips their IDs from tab_layouts.items,
                 * drops only groups that this migration empties (preserving mixed and unrelated
                 * groups), advances tab_layouts.revision for affected owners, and advances durable
                 * client_sync_state sequence + tab/tab-layout resource revisions when rows retire.
                 */
                async up(database: Kysely<unknown>) {
                  await sql`
                    with retired as (
                      delete from personal_tabs t
                      using browser_profiles p
                      where t.profile_id = p.id
                        and t.owner_id = p.owner_id
                        and p.archived_at is not null
                        and (
                          exists (
                            select 1
                            from browser_profile_deletions d
                            where d.profile_id = p.id
                              and d.state in ('pending-computer', 'pending-restart', 'deleted')
                          )
                          or exists (
                            select 1
                            from commands c
                            where c.requested_by = p.owner_id
                              and c.type = 'browser.profile.delete'
                              and c.status = 'succeeded'
                              and c.payload->'request'->>'profileId' = p.id
                          )
                        )
                      returning t.owner_id, t.id
                    ),
                    retired_by_owner as (
                      select owner_id, array_agg(id) as ids
                      from retired
                      group by owner_id
                    ),
                    rebuilt as (
                      select
                        l.owner_id,
                        coalesce(
                          (
                            select jsonb_agg(mapped.next_item order by elem.ord)
                            from jsonb_array_elements(l.items) with ordinality as elem(item, ord)
                            cross join lateral (
                              select case
                                when elem.item->>'kind' = 'tab' then
                                  case when (elem.item->>'tabId') = any(r.ids) then null else elem.item end
                                when elem.item->>'kind' = 'group' then
                                  case
                                    when exists (
                                      select 1
                                      from jsonb_array_elements_text(coalesce(elem.item->'group'->'tabIds', '[]'::jsonb)) as m(tab_id)
                                      where m.tab_id = any(r.ids)
                                    ) then (
                                      select case
                                        when count(*) = 0 then null
                                        else jsonb_set(
                                          elem.item,
                                          '{group,tabIds}',
                                          jsonb_agg(m.tab_id order by m.ord)
                                        )
                                      end
                                      from jsonb_array_elements_text(coalesce(elem.item->'group'->'tabIds', '[]'::jsonb)) with ordinality as m(tab_id, ord)
                                      where not (m.tab_id = any(r.ids))
                                    )
                                    else elem.item
                                  end
                                else elem.item
                              end as next_item
                            ) mapped
                            where mapped.next_item is not null
                          ),
                          '[]'::jsonb
                        ) as next_items
                      from tab_layouts l
                      join retired_by_owner r on r.owner_id = l.owner_id
                    ),
                    updated_layouts as (
                      update tab_layouts l
                      set
                        items = rebuilt.next_items,
                        revision = l.revision + 1
                      from rebuilt
                      where l.owner_id = rebuilt.owner_id
                        and l.items is distinct from rebuilt.next_items
                      returning l.owner_id
                    )
                    update client_sync_state s
                    set
                      sequence = s.sequence + 1,
                      last_commit_at = greatest(s.last_commit_at, clock_timestamp()),
                      resource_revisions =
                        s.resource_revisions
                        || jsonb_build_object(
                          'tab', (s.sequence + 1)::text,
                          'tab-layout', (s.sequence + 1)::text
                        )
                    where exists (select 1 from retired)
                       or exists (select 1 from updated_layouts)
                  `.execute(database);
                },
              },
              "0126_agent_operation_profile_deleted": {
                async up(database: Kysely<unknown>) {
                  await sql`alter table agent_operations
                    drop constraint agent_operations_ending_check,
                    add constraint agent_operations_ending_check
                      check (ending in ('stopped', 'disconnected', 'expired', 'narrowed',
                        'tab-closed', 'profile-deleted', 'contact-lost'))`.execute(database);
                },
              },
              "0127_task_done_agent_session_endings": {
                async up(database: Kysely<unknown>) {
                  await sql`
                    alter table agent_sessions
                      drop constraint agent_sessions_end_reason_check,
                      add constraint agent_sessions_end_reason_check
                        check (end_reason in ('stopped', 'revoked', 'expired', 'narrowed', 'idle', 'done'));
                    alter table agent_operations
                      drop constraint agent_operations_ending_check,
                      add constraint agent_operations_ending_check
                        check (ending in ('stopped', 'disconnected', 'expired', 'narrowed',
                          'tab-closed', 'profile-deleted', 'contact-lost', 'task-done'));
                  `.execute(database);
                },
              },
              // Who other than the owner may open an app: one row per entry, today only a link.
              // A link is a signed reference to its row, so nothing secret is stored here; a
              // visitor's cookie names its row, which the one decision reads on every request.
              "0128_app_access": {
                async up(database: Kysely<unknown>) {
                  await sql`
                    create table app_access (
                      id uuid primary key,
                      app_id text not null references apps(id) on delete cascade,
                      kind text not null check (kind in ('link')),
                      granted_by jsonb not null,
                      created_at timestamptz not null,
                      expires_at timestamptz,
                      revoked_at timestamptz,
                      last_used_at timestamptz,
                      check (expires_at is null or expires_at > created_at)
                    );
                    create index app_access_live on app_access(app_id) where revoked_at is null;
                  `.execute(database);
                },
              },
              [browserSourceHealthMigrationName]: {
                async up(database) {
                  await sql.raw(BROWSER_SOURCE_HEALTH_SQL).execute(database);
                },
              },
              [shellTaskMarksMigrationName]: { up: applyShellTaskMarks },
              // Pre-overhaul active provider sessions with (personal_context = true,
              // person_lineage = false) were created in "stripped" engine homes (e.g.
              // codex-others-home, isolated pi-agent/GEMINI_HOME). Now that engineConfiguration
              // depends solely on personalContext ("own" when personalContext is true), rotate
              // those idle pre-overhaul sessions into fresh active sessions so their next turn
              // starts cleanly with portable context instead of failing resume across homes.
              "0131_retire_pre_overhaul_stripped_personal_sessions": {
                async up(database: Kysely<unknown>) {
                  const retired = await sql<{
                    thread_id?: string;
                    threadId?: string;
                    harness_instance_id?: string;
                    harnessInstanceId?: string;
                    continuation_identity?: unknown;
                    continuationIdentity?: unknown;
                  }>`
                    update provider_sessions
                    set active = false,
                        status = 'stopped',
                        lease_token_hash = null,
                        lease_expires_at = null,
                        runner_id = null,
                        runner_boot_id = null,
                        updated_at = now()
                    where active = true
                      and personal_context = true
                      and person_lineage = false
                      and provider_session_reference is not null
                      and not exists (
                        select 1
                        from runs
                        where runs.provider_session_id = provider_sessions.id
                          and runs.status in ('queued', 'starting', 'running', 'waiting')
                      )
                    returning
                      thread_id,
                      harness_instance_id,
                      continuation_identity
                  `.execute(database);
                  for (const row of retired.rows) {
                    const id = createId("providerSession");
                    const threadId = row.threadId ?? row.thread_id;
                    const harnessInstanceId = row.harnessInstanceId ?? row.harness_instance_id;
                    const continuationIdentity =
                      row.continuationIdentity !== undefined
                        ? row.continuationIdentity
                        : row.continuation_identity;
                    const continuation =
                      continuationIdentity == null ? null : JSON.stringify(continuationIdentity);
                    await sql`
                      insert into provider_sessions (
                        id,
                        thread_id,
                        harness_instance_id,
                        continuation_identity,
                        provider_session_reference,
                        runner_id,
                        runner_boot_id,
                        binding_generation,
                        lease_token_hash,
                        lease_expires_at,
                        status,
                        state_layout,
                        active,
                        personal_context,
                        person_lineage,
                        created_at,
                        updated_at
                      )
                      values (
                        ${id},
                        ${threadId},
                        ${harnessInstanceId},
                        ${continuation}::jsonb,
                        null,
                        null,
                        null,
                        0,
                        null,
                        null,
                        'starting',
                        'session',
                        true,
                        true,
                        false,
                        now(),
                        now()
                      )
                    `.execute(database);
                  }
                },
              },
              [agentConnectionTokensMigrationName]: { up: applyAgentConnectionTokens },
              [connectedAgentModesMigrationName]: { up: applyConnectedAgentModes },
              [deviceFactsAndSetupMigrationName]: { up: applyDeviceFactsAndSetup },
              [runAttemptWorkingMigrationName]: { up: applyRunAttemptWorking },
              [toolStepsMigrationName]: { up: applyToolSteps },
              [multiMacScreenDriversMigrationName]: {
                async up(database) {
                  await sql.raw(MULTI_MAC_SCREEN_DRIVERS_SQL).execute(database);
                },
              },
              [appHostedDeploymentsMigrationName]: {
                async up(database) {
                  await sql.raw(APP_HOSTED_DEPLOYMENTS_SQL).execute(database);
                },
              },
              [programmableAppsMigrationName]: {
                async up(database) {
                  await sql.raw(PROGRAMMABLE_APPS_SQL).execute(database);
                },
              },
              [threadFoldersAndUiThemesMigrationName]: {
                async up(database) {
                  await sql.raw(THREAD_FOLDERS_AND_UI_THEMES_SQL).execute(database);
                },
              },
              [appHostedOperationsMigrationName]: {
                async up(database) {
                  await sql.raw(APP_HOSTED_OPERATIONS_SQL).execute(database);
                },
              },
              [agentConnectionCredentialsMigrationName]: {
                up: applyAgentConnectionCredentials,
              },
              [tasksOnEveryComputerMigrationName]: {
                async up(database) {
                  await sql.raw(TASKS_ON_EVERY_COMPUTER_SQL).execute(database);
                },
              },
              [runsWithoutACountMigrationName]: {
                async up(database) {
                  await sql.raw(RUNS_WITHOUT_A_COUNT_SQL).execute(database);
                },
              },
              [temporaryComputersMigrationName]: {
                async up(database) {
                  await sql.raw(TEMPORARY_COMPUTERS_SQL).execute(database);
                },
              },
              [sidebarTaskMigrationName]: {
                async up(database) {
                  await sql.raw(SIDEBAR_TASK_SQL).execute(database);
                },
              },
              [appUnifiedHostedPublishingMigrationName]: {
                async up(database) {
                  await sql.raw(APP_UNIFIED_HOSTED_PUBLISHING_SQL).execute(database);
                },
              },
              [tabPreviewsMigrationName]: {
                async up(database) {
                  await sql.raw(TAB_PREVIEWS_SQL).execute(database);
                },
              },
              [retiredHarnessConfigMigrationName]: {
                async up(database) {
                  await sql.raw(RETIRED_HARNESS_CONFIG_SQL).execute(database);
                },
              },
              [agentHomeInstructionsMigrationName]: { up: applyAgentHomeInstructions },
              [taskWorkMigrationName]: {
                async up(database) {
                  await sql.raw(TASK_WORK_SQL).execute(database);
                },
              },
              [assignmentCancellationMigrationName]: {
                async up(database) {
                  await sql`
                    alter table delegations drop constraint delegations_check;
                    create index delegations_parent_assignment on delegations(parent_assignment_id)
                      where parent_assignment_id is not null;
                    with recursive tree(id, root) as (
                      select id, cancellation_root_id from delegations
                        where cancellation_root_id is not null
                      union
                      select child.id, tree.root from delegations child
                        join tree on child.parent_assignment_id = tree.id
                        where (child.status = 'open'
                          or (child.status in ('completed','failed') and child.result_status = 'pending')
                          or (child.status = 'completed' and exists (
                            select 1 from runs result_run where result_run.id = child.result_run_id
                              and result_run.assignment_id = child.id
                              and result_run.status in ('queued','starting','running','waiting'))))
                    )
                    update delegations d set cancellation_root_id = pending.root
                      from (select distinct on (id) id, root from tree order by id, root) pending
                      where d.id = pending.id and d.cancellation_root_id is null;
                  `.execute(database);
                },
              },
              [removeChromeTabsMigrationName]: { up: applyRemoveChromeTabs },
              [deploymentTransferMigrationName]: {
                async up(database) {
                  await sql.raw(DEPLOYMENT_TRANSFER_SQL).execute(database);
                },
              },
              [deviceUseSwitchMigrationName]: { up: applyDeviceUseSwitch },
              [removePersonalPairingCodesMigrationName]: { up: applyRemovePersonalPairingCodes },
              [dropAccountDirectoryMigrationName]: { up: applyDropAccountDirectory },
              [mainComputerMigrationName]: { up: applyMainComputer },
              [sessionSignedInAtMigrationName]: { up: applySessionSignedInAt },
              [deviceConnectedNoticesMigrationName]: { up: applyDeviceConnectedNotices },
              [iphoneDeviceKindMigrationName]: { up: applyIphoneDeviceKind },
              [restoreSignInMigrationName]: { up: applyRestoreSignIn },
              [mainComputerAutoMoveMigrationName]: { up: applyMainComputerAutoMove },
              [predecessorPublicOriginMigrationName]: { up: applyPredecessorPublicOrigin },
              [mainComputerLeaseFenceMigrationName]: { up: applyMainComputerLeaseFence },
              [mainComputerPendingBackupsMigrationName]: { up: applyMainComputerPendingBackups },
              [deploymentTokenDerivationSaltMigrationName]: {
                up: applyDeploymentTokenDerivationSalt,
              },
              [mainComputerLeaseTakenMigrationName]: { up: applyMainComputerLeaseTaken },
              [uiBuildsMigrationName]: {
                async up(database) {
                  await sql.raw(UI_BUILDS_SQL).execute(database);
                },
              },
              [pluginRegistryMigrationName]: { up: applyPluginRegistry },
              [pluginServerCutoverMigrationName]: { up: applyPluginServerCutover },
              [pluginConnectionsMigrationName]: { up: applyPluginConnections },
              [pluginHostedVersionsMigrationName]: { up: applyPluginHostedVersions },
              [pluginFinalCutoverMigrationName]: { up: applyPluginFinalCutover },
              [pluginAccessOffOrAllMigrationName]: { up: applyPluginAccessOffOrAll },
              [pluginPartsContractMigrationName]: { up: applyPluginPartsContract },
              [pluginWorkflowAuthorityMigrationName]: { up: applyPluginWorkflowAuthority },
              [uiBuildConnectionsMigrationName]: { up: applyUiBuildConnections },
              [pluginServerAdmissionMigrationName]: { up: applyPluginServerAdmission },
              [defaultPluginsMigrationName]: { up: applyDefaultPlugins },
              // Until the first release a migration may still change in place, as 0196 has; from
              // the first release on they are expand-only: a released one never changes, and a
              // new one adds tables and columns without altering or dropping any.
              [uiUpdatesMigrationName]: { up: applyUiUpdates },
              [phoneLayoutsMigrationName]: { up: applyPhoneLayouts },
              [directMessagesMigrationName]: { up: applyDirectMessages },
              [plannedRunnerStopsMigrationName]: { up: applyPlannedRunnerStops },
              [answerAttachmentsMigrationName]: { up: applyAnswerAttachments },
              [agentEntityMigrationName]: { up: applyAgentEntity },
              [uiReviewMigrationName]: { up: applyUiReview },
              [hostPluginsMigrationName]: { up: applyHostPlugins },
              [browserSourceReconnectMigrationName]: { up: applyBrowserSourceReconnect },
              [uiRestoreMigrationName]: { up: applyUiRestore },
              [guestTabTombstonesMigrationName]: { up: applyGuestTabTombstones },
              [hostedPreviewMigrationName]: {
                async up(database) {
                  await sql`alter table plugin_server_attempts add column preview_verified_at timestamptz`.execute(
                    database,
                  );
                },
              },
              [pluginAccountAccessMigrationName]: {
                async up(database) {
                  await sql`alter table plugin_agent_settings add column account_access jsonb`.execute(
                    database,
                  );
                },
              },
              [taskArrangementMigrationName]: { up: applyTaskArrangement },
              [taskMessageModelMigrationName]: {
                async up(database) {
                  await sql`
                    alter table thread_inputs add column task_model jsonb;
                    create or replace view thread_work_inputs as
                      select * from thread_inputs where policy in ('queue', 'steer');
                  `.execute(database);
                },
              },
              [harnessAuthRefusalMigrationName]: {
                async up(database) {
                  // Only outstanding refusals are known on upgrade. A closed
                  // card from an older release has no later sign-in history.
                  await sql`
                    alter table harness_instances
                      add column auth_refused_at timestamptz,
                      add column auth_refused_run_id text;
                    update harness_instances h
                    set auth_refused_at = latest.created_at, auth_refused_run_id = latest.run_id
                    from (
                      select distinct on (settlement->>'harnessInstanceId')
                        settlement->>'harnessInstanceId' as account,
                        settlement->>'sourceRunId' as run_id, created_at
                      from requests
                      where status = 'pending' and settlement->>'subjectKind' = 'home-auth'
                        and settlement->>'authReason' = 'signed-out'
                      order by settlement->>'harnessInstanceId', created_at desc, id desc
                    ) latest
                    where h.id = latest.account and h.removed_at is null
                      and not exists (
                        select 1 from harness_catalogs c where c.harness_instance_id = h.id
                          and c.catalog->>'status' = 'authentication-required'
                      )
                  `.execute(database);
                },
              },
              [deviceAccessRulesMigrationName]: { up: applyDeviceAccessRules },
              [pluginRulesMigrationName]: { up: migratePluginRules },
              [scriptReviewMigrationName]: {
                async up(database) {
                  await sql`alter table requests add column script_review text`.execute(database);
                },
              },
              [taskStartsFreshMigrationName]: {
                async up(database) {
                  await sql`alter table threads add column starts_fresh boolean not null default false`.execute(
                    database,
                  );
                },
              },
              [heldRequestStopCauseMigrationName]: {
                /** A Run that ended to wait on the person's answer records so, as a lost lease does. */
                async up(database) {
                  await sql`
                    alter table runs drop constraint runs_interrupted_cause_check;
                    alter table runs add constraint runs_interrupted_cause_check
                      check (interrupted_cause in ('lease-lost', 'engine-retired', 'request-hold'));
                  `.execute(database);
                },
              },
              [unifiedPhonesMigrationName]: { up: applyUnifiedPhones },
              [browserSessionAccountGrantMigrationName]: {
                /**
                 * The Account grant a browser's session came from, and when the Account last
                 * vouched for it: the Home asks the Account whether the sign-in behind it has
                 * ended, and ends the session with it.
                 *
                 * A browser's session from before this carries no grant, so nothing could ask
                 * about it: each ends here, and that browser signs in once more. Which client made a
                 * session isn't recorded (nor can its user agent tell: the desktop app's requests
                 * have looked like Chrome's since 2026-11), so every Connect cookie session not
                 * bound to a computer ends. What stays: a phone's (header delivery), and a computer
                 * app's bound to its computer, as one hosting agents binds each time its session
                 * opens or recovers. What else ends:
                 * - a computer app's that hosts no agents, which gets a new session from its
                 *   Opensteer account on its next request, unseen;
                 * - a computer app's hosting agents whose bind hadn't happened yet (the seconds
                 *   after its session opened) or had failed for good (shown as its bind failing):
                 *   that computer asks the person to sign in once.
                 */
                async up(database) {
                  await sql`
                    alter table personal_remote_sessions
                      add column account_grant_id text,
                      add column account_grant_confirmed_at timestamp with time zone,
                      add constraint personal_remote_sessions_account_grant_check
                        check ((account_grant_id is null) = (account_grant_confirmed_at is null));
                    delete from auth_sessions
                      using personal_remote_sessions
                      where personal_remote_sessions.auth_session_id = auth_sessions.id
                        and personal_remote_sessions.delivery = 'cookie'
                        and auth_sessions.device_id is null;
                  `.execute(database);
                },
              },
              [taskGroupsMigrationName]: { up: applyTaskGroups },
              [taskGroupOrderMigrationName]: { up: applyTaskGroupOrder },
              [usageLimitRecoveryMigrationName]: {
                async up(database) {
                  await sql`
                    alter table threads add column usage_limit_reset_at timestamptz;
                    alter table threads add column failure_provider_code text;
                    alter table threads add column limit_recovery jsonb;
                    create index if not exists threads_usage_limit_recovery_idx
                      on threads (environment_id, harness_instance_id, usage_limit_reset_at)
                      where removed_at is null and done_at is null and status = 'failed'
                        and failure_code = 'harness_usage_limit';
                    alter table personal_settings
                      add column usage_limit_recovery jsonb not null default '{"autoResume":false}'::jsonb;
                    with retired as (
                      update requests
                      set status = 'declined',
                          resolved_at = now(),
                          response = '{"kind":"external","value":{"decision":"declined"}}'::jsonb
                      where status = 'pending'
                        and settlement->>'subjectKind' = 'home-auth'
                        and settlement->>'authReason' = 'usage-limit'
                      returning id, originating_thread_id
                    ),
                    dropped_attention as (
                      delete from personal_attention
                      where kind = 'request'
                        and request_id in (select id from retired)
                      returning id
                    ),
                    updated_threads as (
                      update threads
                      set pending_request_count = (
                        select count(*)::int
                        from requests
                        where originating_thread_id = threads.id and status = 'pending'
                          -- This statement still reads the retired ones as pending.
                          and requests.id not in (select id from retired)
                      )
                      where id in (select originating_thread_id from retired)
                      returning id
                    )
                    update client_sync_state
                    set pending_request_count = listed.count,
                        needs_you_count = listed.count,
                        epoch = gen_random_uuid()
                    from (
                      select count(*)::int as count
                      from personal_attention
                      where kind = 'request'
                        and id not in (select id from dropped_attention)
                    ) listed
                    where exists (select 1 from retired);
                  `.execute(database);
                },
              },
              [messagePhaseMigrationName]: {
                async up(database) {
                  await sql`
                    alter table messages add column if not exists phase text
                      check (phase in ('commentary', 'partial_answer', 'final_answer'));
                  `.execute(database);
                },
              },
              [taskGroupPinsMigrationName]: { up: applyTaskGroupPins },
              [interruptedRunsNotNewsMigrationName]: {
                async up(database) {
                  // Frozen at 0224: only completed Runs and genuine failures (not interrupted
                  // Runs or unproven stop holds) produce unread completion news.
                  const updated = await sql<{ readonly id: string }>`
                    update threads
                    set latest_run_completed_at = news.at
                    from (
                      select
                        source.id,
                        (
                          select case
                            when runs.status = 'completed'
                              or (
                                runs.status = 'failed'
                                and runs.failure->>'code' is distinct from 'execution_termination_unproven'
                              )
                            then runs.completed_at
                          end
                          from runs
                          where runs.thread_id = source.id and runs.maintenance is null
                          order by runs.run_ordinal desc
                          limit 1
                        ) as at
                      from threads source
                      where source.latest_run_completed_at is not null
                    ) news
                    where threads.id = news.id
                      and threads.latest_run_completed_at is distinct from news.at
                    returning threads.id
                  `.execute(database);
                  if (updated.rows.length > 0) {
                    await sql`
                      update client_sync_state
                      set epoch = gen_random_uuid(),
                          unread_task_count = (
                            select count(*)::int
                            from threads
                            where (
                              select (t.purpose = 'task' and t.parent_thread_id is null)
                                and t.status <> 'archived'
                                and t.removed_at is null
                                and greatest(t.latest_run_completed_at, t.latest_direct_message_at) is not null
                                and (
                                  v.last_visited_at is null
                                  or greatest(t.latest_run_completed_at, t.latest_direct_message_at) > v.last_visited_at
                                )
                              from threads t
                              left join thread_visits v
                                on v.thread_id = t.id and v.user_id = t.created_by
                              where t.id = threads.id
                            )
                          )
                    `.execute(database);
                  }
                },
              },
              [builtinPluginToolsMigrationName]: { up: applyBuiltinPluginTools },
              [pluginInstallationsMigrationName]: { up: applyPluginInstallations },
              [builtinToolsContractMigrationName]: { up: applyBuiltinToolsContract },
              [requestReceiptsMigrationName]: { up: applyRequestReceipts },
              [hostedBrowserTabsMigrationName]: { up: applyHostedBrowserTabs },
              [attemptAgentHomeMigrationName]: {
                async up(database) {
                  // Older attempts only recorded their runner. Preserve the current Home
                  // before a transfer can change which runner owns it.
                  await sql`alter table run_attempts add column agent_home_path text`.execute(
                    database,
                  );
                  await sql`update run_attempts attempt set agent_home_path = settings.agent_home_path
                    from personal_settings settings
                    where attempt.runner_id = settings.agent_home_computer_id
                      and attempt.status = 'current'`.execute(database);
                },
              },
              [providerCatalogV2MigrationName]: { up: applyProviderCatalogV2 },
              [devicePermissionRequestsMigrationName]: { up: applyDevicePermissionRequests },
              [mainComputerStatusFeedMigrationName]: { up: applyMainComputerStatusFeed },
              [restorePauseMigrationName]: { up: applyRestorePause },
              [runStartProofMigrationName]: { up: applyRunStartProof },
              [messageExecutionMigrationName]: {
                async up(database) {
                  await sql`
                    alter table thread_inputs rename column task_model to execution;
                    drop index if exists delegations_outstanding_parent, delegations_outstanding_child;
                    create index delegations_outstanding_parent on delegations(parent_thread_id, child_thread_id)
                      where status = 'open' or ((status in ('completed','failed') or result_run_id is not null) and result_status = 'pending');
                    create index delegations_outstanding_child on delegations(child_thread_id, parent_thread_id)
                      where status = 'open' or ((status in ('completed','failed') or result_run_id is not null) and result_status = 'pending');
                    alter view thread_work_inputs rename column task_model to execution;
                    update provider_sessions s set active = false
                    from threads t where t.id = s.thread_id and t.starts_fresh and s.active
                    and not exists (select 1 from runs r where r.provider_session_id = s.id
                      and r.status in ('starting','running','waiting'));
                    alter table threads drop column starts_fresh;
                    update commands set payload = payload - 'continuation'
                    where type = 'thread.execution.update' and payload ? 'continuation';
                  `.execute(database);
                },
              },
              [extraModelsMigrationName]: { up: applyExtraModels },
              [waitingCountContractMigrationName]: { up: applyWaitingCountContract },
              [uiSelectionMigrationName]: { up: applyUiSelection },
              [backgroundWorkMigrationName]: {
                async up(database) {
                  await sql`alter table threads add column background_work jsonb`.execute(database);
                },
              },
              [taskListMigrationName]: {
                async up(database) {
                  await sql`alter table threads add column task_list jsonb`.execute(database);
                },
              },
              ["0256_task_history"]: {
                async up(database) {
                  await sql`
                    alter table runs add column native_turn_id text;
                    alter table threads add column forked_from jsonb, add column fork_after_message_id text,
                      add column rewind_ordinal integer not null default 0,
                      add column marked_unread_at timestamptz, add column snoozed_until timestamptz;
                    create index threads_due_reminders on threads(snoozed_until) where snoozed_until is not null;
                    create index ${sql.raw(messageSearchIndexName)} ${sql.raw(messageSearchIndexDefinition)}
                  `.execute(database);
                },
              },
              [workFollowsMainComputerMigrationName]: { up: applyWorkFollowsMainComputer },
              [waitingCloudComputerMigrationName]: { up: applyWaitingCloudComputer },
              [aiSetupMigrationName]: { up: applyAiSetup },
              [causalChainsWithoutBudgetsMigrationName]: { up: applyCausalChainsWithoutBudgets },
              [hostedNameMigrationName]: { up: applyHostedName },
              [onePluginMigrationName]: {
                up: (database) =>
                  applyOnePluginSystem(
                    database as Parameters<typeof applyOnePluginSystem>[0],
                    options?.defaultPlugins,
                  ),
              },
              [mainComputerStayedMigrationName]: { up: applyMainComputerStayed },
              [historyIndexesMigrationName]: { up: applyHistoryIndexes },
              [accountOriginMigrationName]: { up: applyAccountOrigin },
              [chatTasksMigrationName]: { up: applyChatTasks },
              [memoryPassesEndMigrationName]: { up: applyMemoryPassesEnd },
              [retainedChangeBytesMigrationName]: { up: applyRetainedChangeBytes },
              [hostedBrowserLogoutNotifyMigrationName]: { up: applyHostedBrowserLogoutNotify },
              [retainedHistoryIndexesMigrationName]: { up: applyRetainedHistoryIndexes },
              [companyConnectionMigrationName]: { up: applyCompanyConnection },
              [agentAccessNoticesMigrationName]: {
                async up(database) {
                  await sql`
                    create table agent_access_notices (
                      id text primary key,
                      agent_connection_id text not null references agent_connections(id) on delete cascade,
                      body text not null,
                      occurred_at timestamptz not null
                    );
                    create index agent_access_notices_recent on agent_access_notices (occurred_at desc);
                    create index agent_access_notices_connection on agent_access_notices (agent_connection_id);
                  `.execute(database);
                },
              },
              [withdrawnFilesMigrationName]: { up: applyWithdrawnFiles },
              [wordSearchMigration]: { up: installMessageSearchWords },
              [keptServicesMigrationName]: { up: applyKeptServices },
              [agentBrowserMigrationName]: {
                up: async (database) => {
                  await sql`
                    alter table browser_profiles
                      add column made_for_connection_id text references agent_connections(id) on delete set null,
                      add column kept_from_agents boolean not null default false,
                      add constraint browser_profiles_kept_from_agents_check
                        check (not (kept_from_agents and made_for_connection_id is not null));
                    alter table agent_connections add column hosted_consent_profile_id text;
                  `.execute(database);
                },
              },
              "0277_home_recovery": {
                async up(database) {
                  await sql`
                    alter table main_computer add column recover_home boolean not null default false;
                  `.execute(database);
                },
              },
            }
          : {}),
      };
    },
  };
}
/** A team server's database, which this release does not open. */
export class RetiredTeamServerDatabaseError extends Error {
  constructor() {
    super(
      "This database is a team server's. Team servers were removed in this release of Opensteer; the previous release still opens this database.",
    );
    this.name = "RetiredTeamServerDatabaseError";
  }
}
export class MigrationLineageError extends Error {
  readonly unknownMigrations: readonly string[];
  constructor(unknownMigrations: readonly string[], options?: ErrorOptions) {
    super(
      `This database belongs to an earlier or unknown Opensteer lineage (${unknownMigrations.join(", ")}). Start with a fresh database.`,
      options,
    );
    this.name = "MigrationLineageError";
    this.unknownMigrations = unknownMigrations;
  }
}
/** Every migration of this release ran here, and more: a newer release updated this database. */
export class NewerDatabaseError extends MigrationLineageError {
  constructor(unknownMigrations: readonly string[]) {
    super(unknownMigrations);
    this.message = `A newer Opensteer updated this database (${unknownMigrations.join(", ")}). Use that release or a later one to open it.`;
    this.name = "NewerDatabaseError";
  }
}
export async function migrateToLatest(
  database: Kysely<DatabaseSchema>,
  provider: MigrationProvider = migrationProvider(),
  conversion?: Parameters<typeof completePersonalStateConversion>[2] & {
    /** Called as each pending migration starts: the `step`th of `of`. */
    readonly beforeMigration?: ((step: number, of: number) => void) | undefined;
  },
): Promise<MigrationResultSet> {
  const migrations = await provider.getMigrations();
  const resolved: MigrationProvider = { getMigrations: async () => migrations };
  const before = conversion?.beforeMigration;
  if (!Object.hasOwn(migrations, personalCurrentStateMigrationName))
    return migrateRegisteredLineage(database, resolved, Object.keys(migrations), before);
  return withPersonalStateStartupLock(database, async (signal) => {
    const result = await migrateRegisteredLineage(
      database,
      resolved,
      Object.keys(migrations),
      before,
    );
    signal.throwIfAborted();
    await completePersonalStateConversion(database, signal, conversion);
    return result;
  });
}

async function migrateRegisteredLineage(
  database: Kysely<DatabaseSchema>,
  provider: MigrationProvider,
  migrationNames: readonly string[],
  beforeMigration?: (step: number, of: number) => void,
): Promise<MigrationResultSet> {
  const ledger = await sql<{
    exists: boolean;
  }>`select to_regclass('public.kysely_migration') is not null as exists`.execute(database);
  let hasAppliedMigrations = false;
  const appliedNames = new Set<string>();
  if (ledger.rows[0]?.exists) {
    const known = new Set(migrationNames);
    const applied = await sql<{
      name: string;
    }>`select name from public.kysely_migration`.execute(database);
    hasAppliedMigrations = applied.rows.length > 0;
    for (const { name } of applied.rows) appliedNames.add(name);
    const unknown = applied.rows.map((row) => row.name).filter((name) => !known.has(name));
    if (unknown.length && migrationNames.every((name) => appliedNames.has(name)))
      throw new NewerDatabaseError(unknown);
    if (unknown.length) throw new MigrationLineageError(unknown);
    // Every migrated lineage has its Deployment row; a team server's is refused before any
    // migration, schema or data, or the personal conversion touches its database.
    if (hasAppliedMigrations) {
      const deployment = await sql<{
        kind: unknown;
      }>`select deployment_shape->>'kind' as kind from deployments where singleton_key='primary'`.execute(
        database,
      );
      const kind = deployment.rows[0]?.kind;
      if (kind !== undefined && kind !== "personal") throw new RetiredTeamServerDatabaseError();
    }
  }
  if (!hasAppliedMigrations) {
    const existing = await sql<{
      name: string;
    }>`select tablename as name from pg_tables where schemaname='public' and tablename not in ('kysely_migration','kysely_migration_lock') order by tablename`.execute(
      database,
    );
    if (existing.rows.length) throw new MigrationLineageError(["unversioned-database"]);
  }
  // Kysely has no hook as a migration starts: each pending one says so before its own body.
  const pending = migrationNames.filter((name) => !appliedNames.has(name)).sort();
  if (hasAppliedMigrations && pending.length === 0) {
    return { results: [] };
  }
  const migrations = await provider.getMigrations();
  const announced: MigrationProvider = beforeMigration
    ? {
        getMigrations: async () =>
          Object.fromEntries(
            Object.entries(migrations).map(([name, migration]) => {
              const step = pending.indexOf(name) + 1;
              if (!step) return [name, migration];
              const up = async (db: Kysely<unknown>) => {
                beforeMigration(step, pending.length);
                await migration.up(db);
              };
              return [name, { ...migration, up }];
            }),
          ),
      }
    : provider;
  const result = await new Migrator({
    db: database,
    provider: announced,
    // The parent upgrade tests prove these migrations converge in either order and on a fresh
    // database. A real build applies every migration it registers, so gaps in the combined
    // ledger only represent migrations that the earlier build did not know about.
    allowUnorderedMigrations: true,
  }).migrateToLatest();
  const failure = result.results?.find((entry) => entry.status === "Error");
  if (result.error || failure)
    throw new Error(`Database migration failed${failure ? ` at ${failure.migrationName}` : ""}`, {
      cause: result.error,
    });
  return result;
}

export { onePluginMigrationName };
