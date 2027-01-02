import { chatTasksMigrationName } from "./chat-tasks-migration.js";
import { memoryPassesEndMigrationName } from "./memory-passes-end-migration.js";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import { iphoneDeviceKindMigrationName } from "./iphone-device-kind-migration.js";
import { deviceUseSwitchMigrationName } from "./device-use-switch-migration.js";
import { removePersonalPairingCodesMigrationName } from "./remove-personal-pairing-codes-migration.js";
import { removeChromeTabsMigrationName } from "./remove-chrome-tabs-migration.js";
import { deploymentTransferMigrationName } from "./deployment-transfer-migration.js";
import { dropAccountDirectoryMigrationName } from "./drop-account-directory-migration.js";
import { mainComputerMigrationName } from "./main-computer-migration.js";
import { sessionSignedInAtMigrationName } from "./session-signed-in-at-migration.js";
import { deviceConnectedNoticesMigrationName } from "./device-connected-notices-migration.js";
import { restoreSignInMigrationName } from "./restore-sign-in-migration.js";
import { mainComputerAutoMoveMigrationName } from "./main-computer-auto-move-migration.js";
import { predecessorPublicOriginMigrationName } from "./predecessor-public-origin-migration.js";
import { mainComputerLeaseFenceMigrationName } from "./main-computer-lease-fence-migration.js";
import { mainComputerPendingBackupsMigrationName } from "./main-computer-pending-backups-migration.js";
import { deploymentTokenDerivationSaltMigrationName } from "./deployment-token-derivation-salt-migration.js";
import { mainComputerLeaseTakenMigrationName } from "./main-computer-lease-taken-migration.js";
import { expect, it } from "vitest";
import {
  browserSourceHealthMigrationName,
  migrationProvider,
  multiMacScreenDriversMigrationName,
  appHostedDeploymentsMigrationName,
  personalCurrentStateMigrationName,
  pluginConnectionsMigrationName,
  pluginRegistryMigrationName,
  pluginServerCutoverMigrationName,
  pluginHostedVersionsMigrationName,
  pluginFinalCutoverMigrationName,
  pluginAccessOffOrAllMigrationName,
  pluginPartsContractMigrationName,
  pluginWorkflowAuthorityMigrationName,
  uiBuildConnectionsMigrationName,
  pluginServerAdmissionMigrationName,
  defaultPluginsMigrationName,
  uiUpdatesMigrationName,
  phoneLayoutsMigrationName,
  directMessagesMigrationName,
  plannedRunnerStopsMigrationName,
  answerAttachmentsMigrationName,
  agentEntityMigrationName,
  uiReviewMigrationName,
  hostPluginsMigrationName,
  browserSourceReconnectMigrationName,
  uiRestoreMigrationName,
  guestTabTombstonesMigrationName,
  hostedPreviewMigrationName,
  pluginAccountAccessMigrationName,
  taskArrangementMigrationName,
  taskMessageModelMigrationName,
  harnessAuthRefusalMigrationName,
  pluginRulesMigrationName,
  scriptReviewMigrationName,
  taskStartsFreshMigrationName,
  heldRequestStopCauseMigrationName,
  unifiedPhonesMigrationName,
  browserSessionAccountGrantMigrationName,
  taskGroupOrderMigrationName,
  taskGroupPinsMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  interruptedRunsNotNewsMigrationName,
  builtinPluginToolsMigrationName,
  pluginInstallationsMigrationName,
  builtinToolsContractMigrationName,
  requestReceiptsMigrationName,
  taskGroupsMigrationName,
  hostedBrowserTabsMigrationName,
  hostedBrowserLogoutNotifyMigrationName,
  attemptAgentHomeMigrationName,
  providerCatalogV2MigrationName,
  devicePermissionRequestsMigrationName,
  mainComputerStatusFeedMigrationName,
  restorePauseMigrationName,
  runStartProofMigrationName,
  waitingCountContractMigrationName,
  backgroundWorkMigrationName,
  taskListMigrationName,
  companyConnectionMigrationName,
  agentAccessNoticesMigrationName,
  withdrawnFilesMigrationName,
  keptServicesMigrationName,
  agentBrowserMigrationName,
  messageExecutionMigrationName,
  uiSelectionMigrationName,
  aiSetupMigrationName,
  causalChainsWithoutBudgetsMigrationName,
  hostedNameMigrationName,
  extraModelsMigrationName,
  workFollowsMainComputerMigrationName,
  waitingCloudComputerMigrationName,
  onePluginMigrationName,
  mainComputerStayedMigrationName,
  retainedChangeBytesMigrationName,
  runsWithoutACountMigrationName,
  tasksOnEveryComputerMigrationName,
  temporaryComputersMigrationName,
  sidebarTaskMigrationName,
  appUnifiedHostedPublishingMigrationName,
  tabPreviewsMigrationName,
  retiredHarnessConfigMigrationName,
  assignmentCancellationMigrationName,
  taskWorkMigrationName,
  tabsAndAppsMigrationName,
  personalTeamBaselineName,
  teamKnowledgeNotesMigrationName,
  threadVisitsMigrationName,
} from "./migrations.js";
import {
  answeredQuestionRecordsMigrationName,
  browserSessionTabsIndexMigrationName,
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
import { restoreReadThrough } from "./deployment-adoption.js";
import { agentGrantsMigrationName } from "./agent-grants-migration.js";
import { agentConnectionTokensMigrationName } from "./agent-connection-tokens-migration.js";
import { agentConnectionCredentialsMigrationName } from "./agent-connection-credentials-migration.js";
import { connectedAgentModesMigrationName } from "./connected-agent-modes-migration.js";
import { deviceFactsAndSetupMigrationName } from "./device-facts-and-setup-migration.js";
import { toolStepsMigrationName } from "./tool-steps-migration.js";
import { agentSessionsMigrationName } from "./agent-sessions-migration.js";
import { agentDirectoryMigrationName } from "./agent-directory-migration.js";
import { automationsContractMigrationName } from "./automation-scripts-migration.js";
import { programmableAppsMigrationName } from "./programmable-apps-migration.js";
import { uiBuildsMigrationName } from "./ui-builds-migration.js";
import { threadFoldersAndUiThemesMigrationName } from "./thread-folders-and-ui-themes-migration.js";
import { agentHomeInstructionsMigrationName } from "./agent-home-instructions-migration.js";
import { appHostedOperationsMigrationName } from "./app-hosted-operations-migration.js";
it("exposes the fresh, uniquely named Host baseline and the migrations after it", async () => {
  const names = Object.keys(await migrationProvider().getMigrations());
  expect(names).toEqual([
    personalTeamBaselineName,
    "0003_browser_source_binding",
    threadVisitsMigrationName,
    "0005_thread_input_fresh_context",
    teamKnowledgeNotesMigrationName,
    "0007_team_reusable_invites",
    "0008_devices",
    "0009_device_access_requests",
    "0010_device_setup_retirement",
    "0011_team_agent_contracts",
    "0012_team_agent_asks",
    "0013_personal_team_posts",
    "0014_claude_idle_compaction",
    "0015_team_principals",
    "0016_team_partner_links",
    "0017_team_channel_shares",
    "0018_team_share_files",
    "0019_team_shared_agents",
    "0020_team_share_file_cache",
    "0021_team_share_relay_policy",
    "0022_person_names",
    "0023_agent_home_settings",
    "0024_waiting_input_edits",
    "0025_team_copies",
    "0026_tabs_and_apps",
    "0027_message_origin",
    "0028_device_drivers",
    "0029_changed_since_indexes",
    "0030_drop_specialists_contract",
    "0031_plugin_host",
    "0032_plugin_oauth",
    "0033_drop_service_integrations_contract",
    "0034_unify_local_plugin_access_contract",
    "0035_drop_stored_definition_api_key",
    "0036_one_plugin_per_owner_name",
    "0037_plugin_package_format",
    personalCurrentStateMigrationName,
    taskApprovalReceiptsMigrationName,
    answeredQuestionRecordsMigrationName,
    dropDeviceAccessCountMigrationName,
    browserSessionTabsIndexMigrationName,
    inlineTranscriptMessagesMigrationName,
    stoppedRunsNotNewsMigrationName,
    threadDoneByMigrationName,
    runProviderRetryMigrationName,
    taskOpenIndexesMigrationName,
    agentGrantsMigrationName,
    agentSessionsMigrationName,
    "0102_chrome_live_tabs_source",
    agentDirectoryMigrationName,
    "0104_shared_chrome_grants",
    "0105_work_home",
    "0106_browser_pool",
    "0107_needs_you_counts_requests",
    "0108_bridge_connections",
    "0109_chat_routes_end_contract",
    "0110_remove_organizations_contract",
    "0111_remove_platform_verification_contract",
    "0112_command_requests",
    automationsContractMigrationName,
    "0114_thread_inputs_written_by_connection",
    "0115_provider_session_person_lineage",
    "0116_browser_pool_sessions",
    "0117_stop_truth_and_recovery",
    "0118_problem_reports",
    "0119_automation_secret_names",
    "0120_run_waiting_for_run",
    "0121_one_device_switch_record_contract",
    "0122_command_attempt_outcomes",
    "0123_agent_operation_endings",
    "0124_agent_session_device_holds",
    "0125_retire_archived_profile_tabs",
    "0126_agent_operation_profile_deleted",
    "0127_task_done_agent_session_endings",
    "0128_app_access",
    browserSourceHealthMigrationName,
    shellTaskMarksMigrationName,
    "0131_retire_pre_overhaul_stripped_personal_sessions",
    agentConnectionTokensMigrationName,
    connectedAgentModesMigrationName,
    deviceFactsAndSetupMigrationName,
    runAttemptWorkingMigrationName,
    toolStepsMigrationName,
    multiMacScreenDriversMigrationName,
    appHostedDeploymentsMigrationName,
    programmableAppsMigrationName,
    threadFoldersAndUiThemesMigrationName,
    appHostedOperationsMigrationName,
    agentConnectionCredentialsMigrationName,
    tasksOnEveryComputerMigrationName,
    runsWithoutACountMigrationName,
    temporaryComputersMigrationName,
    sidebarTaskMigrationName,
    appUnifiedHostedPublishingMigrationName,
    tabPreviewsMigrationName,
    retiredHarnessConfigMigrationName,
    agentHomeInstructionsMigrationName,
    taskWorkMigrationName,
    assignmentCancellationMigrationName,
    removeChromeTabsMigrationName,
    deploymentTransferMigrationName,
    deviceUseSwitchMigrationName,
    removePersonalPairingCodesMigrationName,
    dropAccountDirectoryMigrationName,
    mainComputerMigrationName,
    sessionSignedInAtMigrationName,
    deviceConnectedNoticesMigrationName,
    iphoneDeviceKindMigrationName,
    restoreSignInMigrationName,
    mainComputerAutoMoveMigrationName,
    predecessorPublicOriginMigrationName,
    mainComputerLeaseFenceMigrationName,
    mainComputerPendingBackupsMigrationName,
    deploymentTokenDerivationSaltMigrationName,
    mainComputerLeaseTakenMigrationName,
    uiBuildsMigrationName,
    pluginRegistryMigrationName,
    pluginServerCutoverMigrationName,
    pluginConnectionsMigrationName,
    pluginHostedVersionsMigrationName,
    pluginFinalCutoverMigrationName,
    pluginAccessOffOrAllMigrationName,
    pluginPartsContractMigrationName,
    pluginWorkflowAuthorityMigrationName,
    uiBuildConnectionsMigrationName,
    pluginServerAdmissionMigrationName,
    defaultPluginsMigrationName,
    uiUpdatesMigrationName,
    phoneLayoutsMigrationName,
    directMessagesMigrationName,
    plannedRunnerStopsMigrationName,
    answerAttachmentsMigrationName,
    agentEntityMigrationName,
    uiReviewMigrationName,
    hostPluginsMigrationName,
    browserSourceReconnectMigrationName,
    uiRestoreMigrationName,
    guestTabTombstonesMigrationName,
    hostedPreviewMigrationName,
    pluginAccountAccessMigrationName,
    taskArrangementMigrationName,
    taskMessageModelMigrationName,
    harnessAuthRefusalMigrationName,
    deviceAccessRulesMigrationName,
    pluginRulesMigrationName,
    scriptReviewMigrationName,
    taskStartsFreshMigrationName,
    heldRequestStopCauseMigrationName,
    unifiedPhonesMigrationName,
    browserSessionAccountGrantMigrationName,
    taskGroupsMigrationName,
    taskGroupOrderMigrationName,
    usageLimitRecoveryMigrationName,
    messagePhaseMigrationName,
    taskGroupPinsMigrationName,
    interruptedRunsNotNewsMigrationName,
    builtinPluginToolsMigrationName,
    pluginInstallationsMigrationName,
    builtinToolsContractMigrationName,
    requestReceiptsMigrationName,
    hostedBrowserTabsMigrationName,
    attemptAgentHomeMigrationName,
    providerCatalogV2MigrationName,
    devicePermissionRequestsMigrationName,
    mainComputerStatusFeedMigrationName,
    restorePauseMigrationName,
    runStartProofMigrationName,
    messageExecutionMigrationName,
    extraModelsMigrationName,
    waitingCountContractMigrationName,
    uiSelectionMigrationName,
    backgroundWorkMigrationName,
    taskListMigrationName,
    "0256_task_history",
    workFollowsMainComputerMigrationName,
    waitingCloudComputerMigrationName,
    aiSetupMigrationName,
    causalChainsWithoutBudgetsMigrationName,
    hostedNameMigrationName,
    onePluginMigrationName,
    mainComputerStayedMigrationName,
    "0264_history_indexes",
    "0265_account_origin",
    chatTasksMigrationName,
    memoryPassesEndMigrationName,
    retainedChangeBytesMigrationName,
    hostedBrowserLogoutNotifyMigrationName,
    "0270_retained_history_indexes",
    companyConnectionMigrationName,
    agentAccessNoticesMigrationName,
    withdrawnFilesMigrationName,
    "0274_message_search_words",
    keptServicesMigrationName,
    agentBrowserMigrationName,
    "0277_home_recovery",
  ]);
  // Kysely runs migrations in name order, so names must be unique and ascending (gaps are allowed).
  expect(new Set(names).size).toBe(names.length);
  expect(names).toEqual(names.toSorted());
  expect(personalTeamBaselineName).toBe("0002_personal_team_baseline");
});

it("has no migration that the settling of a restored Home was not read against", async () => {
  const names = Object.keys(await migrationProvider().getMigrations()).toSorted();
  expect(names.at(-1), "Read restoreReadThrough in deployment-adoption.ts, then raise it").toBe(
    restoreReadThrough,
  );
});

it("only adds a column for the files of withdrawn messages, and guesses nothing about older ones", async () => {
  const { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import("kysely");
  const statements: string[] = [];
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [
      {
        transformQuery({ node, queryId }) {
          statements.push(new PostgresQueryCompiler().compileQuery(node, queryId).sql);
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      },
    ],
  });
  const migrations = await migrationProvider().getMigrations();
  await migrations[withdrawnFilesMigrationName]!.up(db);
  expect(statements).toEqual([
    "alter table attachments add column sole_use boolean not null default false",
  ]);
});

it("keeps post-0025 migrations compatible with a running previous Host unless marked contract", async () => {
  const { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import("kysely");
  const statements: string[] = [];
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    plugins: [
      {
        transformQuery({ node, queryId }) {
          statements.push(new PostgresQueryCompiler().compileQuery(node, queryId).sql);
          return node;
        },
        async transformResult({ result }) {
          return result;
        },
      },
    ],
  });
  try {
    for (const [name, migration] of Object.entries(await migrationProvider().getMigrations())) {
      if (name === pluginFinalCutoverMigrationName) {
        statements.length = 0;
        await migration.up(db);
        expect(statements.join("\n")).toMatch(
          /drop table [^;]+, plugin_versions, plugins;\s*alter table plugin_registry_plugins rename to plugins;\s*alter table plugin_registry_versions rename to plugin_versions;/iu,
        );
        continue;
      }
      if (
        // Tabs/apps have an explicitly approved breaking storage migration.
        name === tabsAndAppsMigrationName ||
        name === personalCurrentStateMigrationName ||
        Number(name.slice(0, 4)) <= 25 ||
        /(?:^|_)contract(?:_|$)/u.test(name)
      )
        continue;
      statements.length = 0;
      await migration.up(db);
      const sql = statements.join("\n").replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, " ");
      expect(sql, name).not.toMatch(
        /\bdrop\s+(?:table|column)\b|\brename\s+(?:to|column)\b|\balter\s+column\s+[^;]*?\b(?:type|set\s+not\s+null)\b/iu,
      );
    }
  } finally {
    await db.destroy();
  }
});
