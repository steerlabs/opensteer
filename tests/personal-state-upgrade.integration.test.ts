import { ofNoCompany } from "../packages/database/src/company.test-support.js";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { createId, RequestSchema, TeamMessageIdSchema } from "../packages/core/src/index.js";
import { TranscriptItemBodySchema } from "../packages/protocol/src/transcript.js";
import {
  createDatabase,
  migrateToLatest,
  migrationProvider,
  pluginConnectionsMigrationName,
} from "../packages/database/src/index.js";
import {
  assignmentCancellationMigrationName,
  commandRequestsMigrationName,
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
  builtinPluginToolsMigrationName,
  pluginInstallationsMigrationName,
  builtinToolsContractMigrationName,
  taskGroupsMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  interruptedRunsNotNewsMigrationName,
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
  workFollowsMainComputerMigrationName,
  waitingCloudComputerMigrationName,
  aiSetupMigrationName,
  causalChainsWithoutBudgetsMigrationName,
  hostedNameMigrationName,
  onePluginMigrationName,
  mainComputerStayedMigrationName,
  retainedChangeBytesMigrationName,
  hostedBrowserLogoutNotifyMigrationName,
  companyConnectionMigrationName,
  agentAccessNoticesMigrationName,
  agentBrowserMigrationName,
} from "../packages/database/src/migrations.js";
import { deviceAccessRulesMigrationName } from "../packages/database/src/device-access-rules-migration.js";
import { seedPersonalFixture } from "../packages/database/src/personal-fixture.test-support.js";
import { findPersonalSettings } from "../packages/database/src/personal-settings-store.js";
import {
  liveRequest,
  testModelSelection,
} from "../packages/database/src/store.integration.test-support.js";
import { cloneTestDatabase } from "../packages/database/src/test-database.test-support.js";
import {
  readTranscriptItem,
  readTranscriptPage,
} from "../packages/database/src/personal-sync-store.js";
import { transcriptCard } from "../packages/client/src/host/transcript-item-view.js";
import { taskOpenIndexesMigrationName } from "../packages/database/src/personal-state-schema.js";
import { agentGrantsMigrationName } from "../packages/database/src/agent-grants-migration.js";
import { agentSessionsMigrationName } from "../packages/database/src/agent-sessions-migration.js";
import { agentDirectoryMigrationName } from "../packages/database/src/agent-directory-migration.js";
import { uiReviewMigrationName } from "../packages/database/src/ui-review-migration.js";
import { hostPluginsMigrationName } from "../packages/database/src/host-plugins-migration.js";
import { browserSourceReconnectMigrationName } from "../packages/database/src/browser-source-reconnect-migration.js";
import { uiRestoreMigrationName } from "../packages/database/src/ui-restore-migration.js";
import { guestTabTombstonesMigrationName } from "../packages/database/src/guest-tab-tombstones-migration.js";
import { agentEntityMigrationName } from "../packages/database/src/agent-entity-migration.js";
import {
  removeOrganizationsMigrationName,
  workHomeMigrationName,
} from "../packages/database/src/one-person-home-migration.js";
import { removePlatformVerificationMigrationName } from "../packages/database/src/platform-verification-removal-migration.js";
import {
  browserPoolMigrationName,
  browserPoolSessionsMigrationName,
} from "../packages/database/src/browser-pool-migration.js";
import { bridgeConnectionsMigrationName } from "../packages/database/src/bridge-connections-migration.js";
import { chatRoutesEndMigrationName } from "../packages/database/src/chat-routes-end-migration.js";
import { appUnifiedHostedPublishingMigrationName } from "../packages/database/src/app-unified-hosted-migration.js";
import { removeChromeTabsMigrationName } from "../packages/database/src/remove-chrome-tabs-migration.js";
import { taskWorkMigrationName } from "../packages/database/src/task-work-migration.js";
import { OpensteerStore } from "../packages/database/src/store.js";
import { AgentConnectionStore } from "../packages/database/src/agent-connection-store.js";
import { TabStore } from "../packages/database/src/tab-store.js";
import { runFromRow } from "../packages/database/src/thread-row-mappers.js";

test("preserves message bodies and Request outcomes from a real 0029 database, and leaves its team delivery out", async () => {
  const fixture = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: fixture.url }));
  try {
    await sql`drop schema public cascade; create schema public`.execute(database);
    await migrateToLatest(database, {
      async getMigrations() {
        const migrations = await migrationProvider().getMigrations();
        return Object.fromEntries(Object.entries(migrations).filter(([name]) => name < "0030"));
      },
    });
    const migrations = await sql<{
      name: string;
    }>`select name from kysely_migration order by name desc limit 1`.execute(database);
    expect(migrations.rows).toEqual([{ name: "0029_changed_since_indexes" }]);

    const owner = await seedPersonalFixture(database, "/fixture/agent-home");
    const { id: principalId } = await database
      .selectFrom("principals")
      .select("id")
      .where("userId", "=", owner.userId)
      .executeTakeFirstOrThrow();
    const threadId = createId("thread");
    const runId = createId("run");
    const harnessId = createId("harnessInstance");
    const chainId = createId("causalChain");
    const seedId = createId("message");
    const answerId = createId("message");
    const mixedId = createId("message");
    const linesId = createId("message");
    const uncertainId = createId("message");
    const requestId = createId("request");
    const teamRequestId = createId("teamAgentRequest");
    // A team ask's source and delivery, as a Home that served teams stored them.
    const teamSource = {
      teamId: createId("deployment"),
      channelId: createId("teamChannel"),
      threadRootId: TeamMessageIdSchema.parse("42"),
      messageId: TeamMessageIdSchema.parse("43"),
      audience: {
        teamName: "Fixture Team",
        channelName: "General",
        channelKind: "public",
        memberCount: 3,
        peopleOnly: false,
      },
    };
    const replyTarget = {
      kind: "team-thread",
      teamId: teamSource.teamId,
      channelId: teamSource.channelId,
      threadRootId: teamSource.threadRootId,
      requestId: teamRequestId,
    };
    const model = JSON.stringify(testModelSelection);
    const authority = JSON.stringify({ kind: "user-session", userId: owner.userId });
    const human = JSON.stringify({
      kind: "human",
      displayName: "Alex",
      principalId,
      userId: owner.userId,
    });
    const request = RequestSchema.parse({
      ...liveRequest({
        harnessInstanceId: harnessId,
        id: requestId,
        requestedBy: owner.userId,
        runId,
        threadId,
        presentation: {
          kind: "choice",
          title: "Continue work?",
          options: [{ id: "allow", label: "Go ahead", hint: "allow-once" }],
        },
      }),
      status: "fulfilled",
      resolvedAt: "2026-11-17T19:00:02.000Z",
      createdAt: "2026-11-17T19:00:00.000Z",
      resolvedBy: owner.userId,
      response: { kind: "choice", optionId: "allow" },
    });
    const attachment = {
      type: "artifact",
      artifactId: "fixture-file",
      name: "Notes.txt",
      mediaType: "text/plain",
    };
    const long = "Follow-up from the team. ".repeat(85).trim();
    await database.transaction().execute(async (tx) => {
      await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
        values(${harnessId},${owner.environmentId},'native','Fixture','{}',1,'isolated',true,true,'fixture');
        `.execute(tx);
      await sql`insert into threads(id,lineage_root_thread_id,listed,title,icon_source,color,purpose,
        environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,next_message_sequence,next_run_ordinal)
        values(${threadId},${threadId},true,'Team task','provisional','slate','task',${owner.environmentId},
          ${harnessId},${model}::jsonb,${owner.userId},${principalId},6,2)`.execute(tx);
      await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
        values(${seedId},${threadId},1,'input',${principalId},${human}::jsonb,'[{"type":"text","text":"The ask"}]')`.execute(
        tx,
      );
      await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs,root_message_id)
        values(${chainId},4,4,0,0,${seedId})`.execute(tx);
      await sql`insert into runs(id,thread_id,environment_id,activation_input_id,causal_chain_id,
        access_mode,harness_instance_id,model_selection,reply_target,requested_by,actor_principal_id,
        authority_source,run_ordinal,seed_input_id,status,completed_at,input_tokens,output_tokens)
        values(${runId},${threadId},${owner.environmentId},${seedId},${chainId},'full-access',
          ${harnessId},${model}::jsonb,${JSON.stringify(replyTarget)}::jsonb,${owner.userId},${principalId},
          ${authority}::jsonb,1,${seedId},'completed',${request.resolvedAt},15,25)`.execute(tx);
      const agent = JSON.stringify({ kind: "agent", displayName: "Opensteer", runId, threadId });
      await sql`insert into messages(id,thread_id,run_id,sequence,kind,actor_principal_id,author,content) values
        (${answerId},${threadId},${runId},2,'assistant',${principalId},${agent}::jsonb,${JSON.stringify([attachment])}::jsonb),
        (${mixedId},${threadId},${runId},3,'input',${principalId},${human}::jsonb,${JSON.stringify([{ type: "text", text: "See this" }, attachment])}::jsonb),
        (${linesId},${threadId},${runId},4,'input',${principalId},${human}::jsonb,'[{"type":"text","text":"First"},{"type":"text","text":"Second"}]'),
        (${uncertainId},${threadId},${runId},5,'input',${principalId},${human}::jsonb,${JSON.stringify([{ type: "text", text: long }])}::jsonb)`.execute(
        tx,
      );
      await sql`insert into thread_inputs(message_id,thread_id,run_id,actor_principal_id,authority_source,
          causal_chain_id,idempotency_key,policy,queue_rank,request_fingerprint,requested_by,state,team_source)
        values(${seedId},${threadId},${runId},${principalId},${authority}::jsonb,${chainId},'fixture:ask',
            'queue',1,'fingerprint',${owner.userId},'delivered',null),
          (${uncertainId},${threadId},${runId},${principalId},${authority}::jsonb,${chainId},'fixture:steer',
            'steer',2,'fingerprint',${owner.userId},'unknown',${JSON.stringify(teamSource)}::jsonb)`.execute(
        tx,
      );
      await sql`insert into requests(id,kind,mode,status,originating_thread_id,originating_run_id,
        call_id,requested_by,required_actor,presentation,payload,response,resolved_at,resolved_by,created_at)
        values(${request.id},${request.kind},${request.mode},${request.status},${threadId},${runId},
          ${request.callId},${request.requestedBy},${request.requiredActor},${JSON.stringify(request.presentation)}::jsonb,
          ${JSON.stringify(request.payload)}::jsonb,${JSON.stringify(request.response)}::jsonb,
          ${request.resolvedAt},${request.resolvedBy},${request.createdAt})`.execute(tx);
      await sql`insert into personal_team_links(id,team_deployment_id,team_host_instance_id,host_key_fingerprint,
        approved_origin,authority_envelope,state)
        values(${createId("teamLink")},${teamSource.teamId},${createId("hostInstance")},'fixture',
          'https://team.example.invalid','{}','active')`.execute(tx);
      await sql`insert into personal_team_requests(team_deployment_id,request_id,trigger_message_id,local_task_id,
        local_input_id,run_id,publication_state,source,answer_message_id,delivery_via,blocked_reason)
        values(${teamSource.teamId},${teamRequestId},43,${threadId},${seedId},${runId},'blocked',
          ${JSON.stringify(teamSource)}::jsonb,${answerId},'final','Link revoked')`.execute(tx);
      await sql`insert into deployment_events(deployment_id,sequence,event_id,thread_id,run_id,environment_id,type,data)
        values(${owner.deploymentId},1,${createId("event")},${threadId},${runId},${owner.environmentId},
          'run.completed',jsonb_build_object('replyMessageId',${answerId}::text))`.execute(tx);
      await sql`update deployment_event_state set sequence=1 where deployment_id=${owner.deploymentId}`.execute(
        tx,
      );
    });

    await migrateToLatest(database);
    const relation = await sql`select to_regclass('deployment_events') as ledger`.execute(database);
    expect(relation.rows).toEqual([{ ledger: null }]);
    const scope = { kind: "thread" as const, threadId };
    const page = await readTranscriptPage(database, { scope, viewerId: owner.userId });
    if (page.kind !== "page") throw new Error("The migrated task has no transcript");
    const item = (id: string) => page.items.find((row) => row.id === id)!;
    const card = (id: string) => transcriptCard(item(id));
    const hydrate = async (id: string) => {
      const result = await readTranscriptItem(database, {
        scope,
        viewerId: owner.userId,
        itemId: id,
      });
      if (result.kind !== "item") throw new Error("Missing message body");
      return transcriptCard(item(id), TranscriptItemBodySchema.parse(result.body));
    };
    // The converter and the live path draw the same card: references ride on it, so an
    // attachment that fits does not mark the preview cut.
    expect(card(answerId)).toMatchObject({
      body: "",
      previewTruncated: false,
      attachments: [attachment],
    });
    expect(await hydrate(answerId)).toMatchObject({ attachments: [attachment], body: "" });
    expect(card(mixedId)).toMatchObject({
      body: "See this",
      previewTruncated: false,
      attachments: [attachment],
    });
    expect(await hydrate(mixedId)).toMatchObject({ attachments: [attachment], body: "See this" });
    expect(card(linesId)).toMatchObject({ body: "First\nSecond", previewTruncated: false });
    expect(card(uncertainId)).toMatchObject({
      messageKind: "input",
      body: long,
      previewTruncated: false,
      delivery: { status: "unconfirmed" },
    });
    expect(card(uncertainId)).not.toHaveProperty("teamSource");
    const hydrated = await hydrate(uncertainId);
    expect(hydrated).toMatchObject({
      body: long,
      delivery: { status: "unconfirmed" },
      runId,
    });
    expect(hydrated).not.toHaveProperty("teamSource");
    expect(card(`request:${requestId}`)).toMatchObject({
      requestKind: "harness.input",
      outcome: "Fulfilled · Go ahead",
      waitedSince: request.createdAt,
    });
    expect(card(`run:${runId}`)).toMatchObject({
      replyMessageId: answerId,
      endedAt: request.resolvedAt,
      usage: { inputTokens: 15, outputTokens: 25 },
    });
    expect(card(`run:${runId}`)).not.toHaveProperty("delivery");
  } finally {
    await database.destroy();
    await fixture.drop();
  }
});

test("carries a person's work from a database the released Home last migrated through this lineage's migrations", async () => {
  const fixture = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: fixture.url }));
  try {
    await sql`drop schema public cascade; create schema public`.execute(database);
    // The released lineage ends at main's newest migration; everything after it is this one's.
    const all = await migrationProvider().getMigrations();
    const names = Object.keys(all);
    const released = names.filter((name) => name <= taskOpenIndexesMigrationName);
    expect(names.filter((name) => name > taskOpenIndexesMigrationName)).toEqual([
      agentGrantsMigrationName,
      agentSessionsMigrationName,
      "0102_chrome_live_tabs_source",
      agentDirectoryMigrationName,
      "0104_shared_chrome_grants",
      workHomeMigrationName,
      browserPoolMigrationName,
      "0107_needs_you_counts_requests",
      bridgeConnectionsMigrationName,
      chatRoutesEndMigrationName,
      removeOrganizationsMigrationName,
      removePlatformVerificationMigrationName,
      commandRequestsMigrationName,
      "0113_automations_contract",
      "0114_thread_inputs_written_by_connection",
      "0115_provider_session_person_lineage",
      browserPoolSessionsMigrationName,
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
      "0129_browser_source_health",
      "0130_shell_task_marks",
      "0131_retire_pre_overhaul_stripped_personal_sessions",
      "0132_agent_connection_tokens_contract",
      "0133_connected_agent_modes",
      "0134_device_facts_and_setup_asks",
      "0135_run_attempt_working",
      "0136_tool_steps_contract",
      "0137_multi_mac_iphone_screen_drivers",
      "0138_app_hosted_deployments",
      "0139_programmable_apps",
      "0140_thread_folders_and_ui_themes",
      "0141_app_hosted_operations_contract",
      "0142_agent_connection_credentials_contract",
      "0143_tasks_on_every_computer",
      "0144_runs_without_a_count_contract",
      "0145_temporary_computers",
      "0146_sidebar_is_parentless_task_contract",
      appUnifiedHostedPublishingMigrationName,
      "0148_tab_previews",
      "0149_strip_retired_harness_config_keys",
      "0150_agent_home_instructions",
      taskWorkMigrationName,
      assignmentCancellationMigrationName,
      removeChromeTabsMigrationName,
      "0154_deployment_transfer",
      "0155_device_use_switch",
      "0156_remove_personal_pairing_codes_contract",
      "0157_drop_account_directory_contract",
      "0159_main_computer",
      "0160_auth_session_signed_in_at",
      "0161_device_connected_notices",
      "0162_iphone_device_kind",
      "0165_restore_signs_in_again",
      "0167_main_computer_auto_move_declined",
      "0169_predecessor_public_origin",
      "0171_main_computer_lease_fence",
      "0180_main_computer_pending_backups",
      "0182_deployment_token_derivation_salt",
      "0183_main_computer_lease_taken",
      "0184_ui_builds_contract",
      "0185_plugin_registry",
      "0186_plugin_server_cutover",
      pluginConnectionsMigrationName,
      "0188_hosted_plugin_versions_contract",
      "0189_plugin_final_cutover_contract",
      "0190_plugin_access_off_or_all",
      "0191_plugin_parts_contract",
      "0192_plugin_workflow_authority",
      "0193_ui_build_connections",
      "0194_plugin_server_admission",
      "0195_default_plugins",
      "0196_ui_updates",
      "0197_phone_layouts_contract",
      "0198_direct_messages",
      "0199_planned_runner_stops",
      "0200_answer_attachments",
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
      "0266_chat_tasks",
      "0267_memory_passes_end_contract",
      retainedChangeBytesMigrationName,
      hostedBrowserLogoutNotifyMigrationName,
      "0270_retained_history_indexes",
      companyConnectionMigrationName,
      agentAccessNoticesMigrationName,
      "0273_withdrawn_files",
      "0274_message_search_words",
      "0275_kept_services",
      agentBrowserMigrationName,
      "0277_home_recovery",
    ]);
    await migrateToLatest(database, {
      async getMigrations() {
        return Object.fromEntries(Object.entries(all).filter(([name]) => released.includes(name)));
      },
    });
    const applied = async () =>
      (
        await sql<{ name: string }>`select name from kysely_migration order by name`.execute(
          database,
        )
      ).rows.map(({ name }) => name);
    expect(await applied()).toEqual(released);

    // Rows as the released Home writes them, in the columns its schema has.
    const owner = await seedPersonalFixture(database, "/fixture/agent-home");
    const { id: principalId } = await database
      .selectFrom("principals")
      .select("id")
      .where("userId", "=", owner.userId)
      .executeTakeFirstOrThrow();
    const harnessId = createId("harnessInstance");
    const connectionId = `mcn_${crypto.randomUUID()}`;
    const ownThreadId = createId("thread");
    const sentThreadId = createId("thread");
    const seedId = createId("message");
    const answerId = createId("message");
    const sentId = createId("message");
    const chainId = createId("causalChain");
    const sentChainId = createId("causalChain");
    const runId = createId("run");
    const sentRunId = createId("run");
    const requestId = createId("request");
    const profileId = createId("browserProfile");
    const sessionId = `bsn_${crypto.randomUUID()}`;
    const openTabId = createId("tab");
    const closedTabId = createId("tab");
    const model = JSON.stringify(testModelSelection);
    const authority = JSON.stringify({ kind: "user-session", userId: owner.userId });
    const human = JSON.stringify({
      kind: "human",
      displayName: "Alex",
      principalId,
      userId: owner.userId,
    });
    const request = RequestSchema.parse({
      ...liveRequest({
        harnessInstanceId: harnessId,
        id: requestId,
        requestedBy: owner.userId,
        runId,
        threadId: ownThreadId,
        presentation: {
          kind: "choice",
          title: "Book the flight?",
          options: [{ id: "allow", label: "Book it", hint: "allow-once" }],
        },
      }),
      status: "fulfilled",
      resolvedAt: "2026-11-19T09:00:02.000Z",
      createdAt: "2026-11-19T09:00:00.000Z",
      resolvedBy: owner.userId,
      response: { kind: "choice", optionId: "allow" },
    });
    const page = (surface: string) =>
      JSON.stringify({ lineageId: sessionId, sessionId, surfaceId: `surface_${surface}` });
    await database.transaction().execute(async (tx) => {
      await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
        values(${harnessId},${owner.environmentId},'codex','Codex','{}',1,'ready',true,true,'native')`.execute(
        tx,
      );
      await sql`insert into agent_connections(id,user_id,label,client_name,access_mode,resource,token_hash,expires_at,last_used_at)
        values(${connectionId},${owner.userId},'Laptop agent','Agent','auto','https://h.example/internal/v1/mcp',
          'hash',now() + interval '30 days',now())`.execute(tx);
      await sql`insert into threads(id,lineage_root_thread_id,listed,title,icon_source,color,purpose,
        environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,next_message_sequence,next_run_ordinal)
        values(${ownThreadId},${ownThreadId},true,'Plan the trip','provisional','blue','task',${owner.environmentId},
          ${harnessId},${model}::jsonb,${owner.userId},${principalId},3,2),
        (${sentThreadId},${sentThreadId},true,'Sort the inbox','provisional','blue','task',${owner.environmentId},
          ${harnessId},${model}::jsonb,${owner.userId},${principalId},2,1)`.execute(tx);
      await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
        values(${seedId},${ownThreadId},1,'input',${principalId},${human}::jsonb,'[{"type":"text","text":"Find flights to Lisbon"}]'),
          (${sentId},${sentThreadId},1,'input',${principalId},${human}::jsonb,'[{"type":"text","text":"Sort my inbox"}]')`.execute(
        tx,
      );
      await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs,root_message_id)
        values(${chainId},4,4,0,0,${seedId}),(${sentChainId},4,4,0,0,${sentId})`.execute(tx);
      await sql`insert into runs(id,thread_id,environment_id,activation_input_id,causal_chain_id,
        access_mode,harness_instance_id,model_selection,requested_by,actor_principal_id,
        authority_source,run_ordinal,seed_input_id,status,completed_at,input_tokens,output_tokens)
        values(${runId},${ownThreadId},${owner.environmentId},${seedId},${chainId},'full-access',
          ${harnessId},${model}::jsonb,${owner.userId},${principalId},
          ${authority}::jsonb,1,${seedId},'completed',${request.resolvedAt},15,25)`.execute(tx);
      // A Run still queued from an input the connection sent: only the input names the connection.
      await sql`insert into runs(id,thread_id,environment_id,activation_input_id,causal_chain_id,
        access_mode,harness_instance_id,model_selection,requested_by,actor_principal_id,
        authority_source,run_ordinal,seed_input_id,status)
        values(${sentRunId},${sentThreadId},${owner.environmentId},${sentId},${sentChainId},'auto',
          ${harnessId},${model}::jsonb,${owner.userId},${principalId},'{}',0,${sentId},'queued')`.execute(
        tx,
      );
      const agent = JSON.stringify({
        kind: "agent",
        displayName: "Opensteer",
        runId,
        threadId: ownThreadId,
      });
      await sql`insert into messages(id,thread_id,run_id,sequence,kind,actor_principal_id,author,content)
        values(${answerId},${ownThreadId},${runId},2,'assistant',${principalId},${agent}::jsonb,
          '[{"type":"text","text":"Booked the 9:40 flight."}]')`.execute(tx);
      await sql`insert into thread_inputs(message_id,thread_id,run_id,actor_principal_id,authority_source,
          causal_chain_id,idempotency_key,policy,queue_rank,request_fingerprint,requested_by,state)
        values(${seedId},${ownThreadId},${runId},${principalId},${authority}::jsonb,${chainId},'fixture:ask',
            'queue',1,'fingerprint',${owner.userId},'delivered'),
          (${sentId},${sentThreadId},null,${principalId},
            ${JSON.stringify({ kind: "connection", connectionId, userId: owner.userId })}::jsonb,
            ${sentChainId},'fixture:sent','queue',1,'fingerprint',${owner.userId},'pending')`.execute(
        tx,
      );
      await sql`insert into requests(id,kind,mode,status,originating_thread_id,originating_run_id,
        call_id,requested_by,required_actor,presentation,payload,response,resolved_at,resolved_by,created_at)
        values(${request.id},${request.kind},${request.mode},${request.status},${ownThreadId},${runId},
          ${request.callId},${request.requestedBy},${request.requiredActor},${JSON.stringify(request.presentation)}::jsonb,
          ${JSON.stringify(request.payload)}::jsonb,${JSON.stringify(request.response)}::jsonb,
          ${request.resolvedAt},${request.resolvedBy},${request.createdAt})`.execute(tx);
      await sql`insert into plugin_executions(id,owner_user_id,thread_id,run_id,caller,mode,state)
        values('fixture-personal',${owner.userId},${ownThreadId},${runId},'personal','automatic','completed'),
          ('fixture-sent',${owner.userId},${sentThreadId},${sentRunId},'delegated','automatic','running')`.execute(
        tx,
      );
      await sql`insert into browser_profiles(id,owner_id,name,initialized) values(${profileId},${owner.userId},'Personal',true)`.execute(
        tx,
      );
      await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
        values(${sessionId},${sessionId},'person',${profileId},${`profile:${profileId}`},${owner.runnerId},'runtime','ready')`.execute(
        tx,
      );
      await sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,url,profile_id,profile_name,page_binding,opened_by,closed_at)
        values(${openTabId},${owner.userId},'page',${owner.runnerId},'Flights','https://flights.example/',
            ${profileId},'Personal',${page(crypto.randomUUID())}::jsonb,'"person"',null),
          (${closedTabId},${owner.userId},'page',${owner.runnerId},'Hotels','https://hotels.example/',
            ${profileId},'Personal',${page(crypto.randomUUID())}::jsonb,'"person"',now())`.execute(
        tx,
      );
    });

    const upgrade = await migrateToLatest(database);
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.map(({ migrationName, status }) => [migrationName, status])).toEqual(
      names.filter((name) => !released.includes(name)).map((name) => [name, "Success"]),
    );
    expect(await applied()).toEqual(names);
    // The released schema reaches this lineage's runner columns: temporary computers are named on
    // enrollments and runners, and no Runner advertises a Run count any more.
    expect(
      (
        await sql<{ column: string }>`select table_name || '.' || column_name as column
          from information_schema.columns
          where table_schema = 'public' and table_name in ('runners', 'runner_enrollments')
            and column_name in ('ephemeral', 'max_concurrent_runs')
          order by 1`.execute(database)
      ).rows.map(({ column }) => column),
    ).toEqual(["runner_enrollments.ephemeral", "runners.ephemeral"]);

    // An AI has worked here, so no app offers this person AI setup again.
    expect((await findPersonalSettings(database))?.aiSetup).toBe("done");

    // A person's own task, Run and Request load through the current stores.
    const store = new OpensteerStore(database);
    expect(
      await store.getThreadForOwner(ownThreadId as never, owner.userId as never),
    ).toMatchObject({
      id: ownThreadId,
      title: "Plan the trip",
    });
    expect(
      await store.getThreadForOwner(sentThreadId as never, owner.userId as never),
    ).toMatchObject({
      id: sentThreadId,
      title: "Sort the inbox",
    });
    const reference = await store.requests.referenceForOwner({
      ownerId: owner.userId as never,
      threadId: ownThreadId as never,
      requestId: requestId as never,
    });
    expect(reference?.request).toMatchObject({
      id: requestId,
      status: "fulfilled",
      originatingRunId: runId,
      response: { kind: "choice", optionId: "allow" },
    });
    expect(reference?.revision).toEqual(expect.any(String));
    expect(
      await store.listRunAttemptsForOwner({
        ownerId: owner.userId as never,
        runId: runId as never,
      }),
    ).not.toBeNull();
    // Every store parses a Run with the same mapper; both Runs still parse.
    const runs = await database.selectFrom("runs").selectAll().orderBy("runOrdinal").execute();
    expect(runs.map(runFromRow)).toMatchObject([
      { id: sentRunId, threadId: sentThreadId, status: "queued" },
      {
        id: runId,
        threadId: ownThreadId,
        status: "completed",
        usage: { inputTokens: 15, outputTokens: 25 },
      },
    ]);

    // Existing tasks stay the person's; only the queued work the connection sent is its lineage.
    expect(
      await database
        .selectFrom("threads")
        .select(["id", "originConnectionId"])
        .orderBy("title")
        .execute(),
    ).toEqual([
      { id: ownThreadId, originConnectionId: null },
      { id: sentThreadId, originConnectionId: null },
    ]);
    expect(
      await database
        .selectFrom("runs")
        .select(["id", "connectionId"])
        .orderBy("runOrdinal")
        .execute(),
    ).toEqual([
      { id: sentRunId, connectionId },
      { id: runId, connectionId: null },
    ]);
    expect(
      await database
        .selectFrom("pluginExecutions")
        .select(["id", "connectionId", "originatingConnectionId", "state"])
        .orderBy("id")
        .execute(),
    ).toEqual([
      {
        id: "fixture-personal",
        connectionId: null,
        originatingConnectionId: null,
        state: "completed",
      },
      { id: "fixture-sent", connectionId, originatingConnectionId: null, state: "running" },
    ]);
    expect(await new AgentConnectionStore(database).list(owner.userId as never)).toMatchObject([
      {
        id: connectionId,
        label: "Laptop agent",
        accessMode: "auto",
        grant: { scope: "everything" },
        grantRevision: 1,
        consentVersion: 1,
        state: "active",
      },
    ]);

    // The browser session and its tabs read as before, through main's open-tab index.
    expect(
      await store.readBrowserSessionCut(owner.userId as never, sessionId as never, [closedTabId]),
    ).toMatchObject({
      state: "ready",
      tabs: [{ tabId: openTabId }],
      closed: [closedTabId],
    });
    expect(
      await new TabStore(database).get(owner.userId as never, openTabId as never),
    ).toMatchObject({
      kind: "page",
      url: "https://flights.example/",
      pageBinding: { sessionId },
      openedBy: "person",
    });

    // The Home starts again with nothing left to apply.
    const again = await migrateToLatest(database);
    expect(again.error).toBeUndefined();
    expect(again.results).toEqual([]);
    expect(await applied()).toEqual(names);
  } finally {
    await database.destroy();
    await fixture.drop();
  }
});
