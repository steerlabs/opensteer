/**
 * Declared acquisition order, including UPDATE, DELETE and conflict UPDATE.
 * Reusing a held row does not acquire a new lock; new rows in a transaction are private.
 * Acquire multiple existing rows in one ORDER BY primary-key query or ascending IDs.
 * Within agent_connections, acquire non-plugin rows before plugin rows, each in ID order.
 * Use NO KEY UPDATE for exclusive state fences, SHARE for live-parent checks.
 * FOR UPDATE needs an adjacent deletion/referenced-key reason (source guard enforced).
 * The integration pg-client checker observes actual row identities and this rank list.
 * It checks every transaction, and a lone statement of product code as one of its own.
 * Only a top-level ORDER BY on a locking read counts as ordered. Inside a transaction it
 * refuses MERGE and data-modifying WITH, whose locks it cannot see; a lone one goes unseen.
 */
export const databaseLockOrder = [
  "client_sync_state",
  // A work claim reads this Home's main-computer row shared before the work it claims.
  "main_computer",
  // The same claim reads its company's row shared next, and a company's new rules commit under it,
  // before the accounts, plugins and work they take away.
  "company_connection",
  "browser_tab_opens",
  // The 0029 fence occupies the same rank before the offline rename.
  "deployment_event_state",
  // BEGIN team authority and content lock order.
  "team_access_state",
  "team_channels",
  "team_members",
  "team_principals",
  "team_groups",
  "team_invites",
  "team_invite_uses",
  "team_group_people",
  "team_group_edges",
  "team_channel_members",
  "team_channel_member_state",
  "team_topics",
  "team_topic_grants",
  "team_notes",
  "team_note_versions",
  "team_sharing_settings",
  "team_partner_invites",
  "team_partner_links",
  // A link's forwarded calls are admitted under its row.
  "team_partner_calls",
  "team_shares",
  "team_share_participants",
  "team_share_relays",
  "team_links",
  "team_messages",
  "team_agent_recipients",
  // Serializes team file reservations against the storage limit.
  "advisory:team-storage",
  "team_blobs",
  "team_message_attachments",
  "team_mentions",
  "team_message_pins",
  "team_agent_requests",
  "team_share_asks",
  "team_audit",
  "team_notices",
  "team_outbox",
  // END team authority and content lock order.

  // Disjoint creation identities are reserved before any materialized authority.
  "advisory:identity",
  "advisory:adoption-proof",
  "advisory:connect",
  "advisory:runner-token",
  "advisory:runner-main",
  "advisory:runner-enrollment",
  "advisory:trigger-create",
  "advisory:attachment-upload",
  "advisory:channel-identity",
  "advisory:notification-devices",
  "advisory:notification",
  // Cloud session ownership precedes Account capacity, Deployment identity and origin.
  "advisory:cloud",
  "advisory:account-capacity",
  "advisory:hosted-apps-account",
  "advisory:cloud-computer-backup-pool",
  "advisory:cloud-computer-billing-reconcile",
  "advisory:deployment",
  "advisory:origin",
  "advisory:browser-source-pairing",
  "advisory:browser-profile-session",
  "advisory:channel-link-code",
  "advisory:account-host-session",
  // The OAuth broker reserves its attempt/refresh identity before its Account and Deployment quotas.
  "advisory:hosted-oauth-attempt-id",
  "advisory:hosted-oauth-attempt-account",
  "advisory:hosted-oauth-attempt-deployment",
  "advisory:hosted-oauth-refresh-id",
  "advisory:hosted-oauth-refresh-account",
  "advisory:hosted-oauth-refresh-deployment",
  "advisory:account-adoption-proof",
  "advisory:managed-owner-bootstrap",
  "advisory:native-oauth-client",
  "advisory:initial-owner-enrollment",
  "advisory:account-adoption-proof-issuance",
  "advisory:account-adoption-completion",
  "advisory:initial-owner-setup",
  "advisory:auth-admission-capacity",
  "advisory:opensteer:official-native-client",
  "advisory:opensteer:official-portal-client",
  "advisory:opensteer-deployment-identity",
  // Ingress claims its event and lane before reserving command idempotency.
  "channel_ingress_events",
  "advisory:lane",
  "advisory:command-idempotency",
  // Written only under the deployment fence, first by commands that already hold their idempotency key.
  "personal_settings",
  // Run admission and control precede Occurrences and browser execution state.
  "agent_directory_cache",
  "agent_connections",
  // A connection's tokens change only under its row.
  "agent_connection_tokens",
  // Disconnect and restore clear notices after tokens, before work or runner enrollment.
  "agent_access_notices",
  // An agent's direct work and its operations are admitted under their connection, before any Run.
  "agent_work",
  "agent_operations",
  "agent_device_holds",
  "runs",
  "agent_control_requests",
  "trigger_control_requests",
  "trigger_occurrences",
  "advisory:personal-tab-reopen",
  "browser_sessions",
  "tab_layouts",
  "personal_tabs",
  "hosted_browser_tabs",
  "hosted_browser_visits",
  "guest_tab_tombstones",
  // Personal reservations serialize browser and installation creation.
  "advisory:browser-sign-in",
  "advisory:browser-site-grants",
  "advisory:integration-catalog-definition",
  // Plugin updates reconcile their MCP installation while holding the package row.
  "legacy:plugins",
  "legacy:plugin_versions",
  "advisory:integration-installation",
  // Enrollment and Runner ownership precede integration and execution authority.
  "runner_enrollments",
  "runners",
  "devices",
  "device_drivers",
  "device_connected_notices",
  "computer_use_approval_keys",
  // Installation and sorted Servers establish the parents of Connections and Tools.
  "advisory:installation",
  "integration_installations",
  "integration_servers",
  // Environment and profile fences prevent rebinding or catalog adoption across Thread work.
  "execution_environments",
  "agent_home_skill_inventory",
  "agent_home_settings",
  "agent_home_instructions",
  "harness_instances",
  // Independent lifecycle rows retain their position when no observed edge constrains them.
  "request_continuations",
  "advisory:grant",
  "auth_admissions",
  "auth_jwks",
  "auth_rate_limits",
  "auth_sso_providers",
  "auth_verifications",
  // Browser identities and sources precede downstream grants.
  "browser_profiles",
  "browser_history_entries",
  "browser_history_icons",
  "browser_session_attachments",
  "browser_sign_ins",
  "browser_source_imports",
  "browser_source_pairings",
  "advisory:browser-sources-owner",
  "browser_sources",
  "computer_use_stops",
  "credential_access_audit",
  "credential_vault_canaries",
  // Host deployment identity precedes identity-provider and User reconciliation.
  "deployments",
  "deployment_predecessors",
  "host_oauth_access_tokens",
  "host_oauth_clients",
  "host_oauth_refresh_tokens",
  "host_oauth_consents",
  // Account authorization and Connection authority precede channel routing.
  "integration_auth_attempts",
  "device_rules",
  "channel_connections",
  "integration_connections",
  // Complete channel parents precede identity and conversation state.
  "channel_accounts",
  "channel_identities",
  // A sender's new display name reaches its Principal before adoption locks the conversation.
  "principals",
  "bridge_conversations",
  // Threads precede Trigger/watch selection and provider-session projection.
  "threads",
  // What tasks keep running on a computer. A disconnect orders its programs, on "threads", first.
  "kept_services",
  // A group is deleted after its tasks leave it.
  "task_groups",
  "triggers",
  "trigger_watch_activations",
  // Provider history precedes Request and Assignment settlement.
  "provider_sessions",
  "harness_catalogs",
  "causal_chains",
  "attachments",
  "apps",
  "app_versions",
  // Historical and current catalogue tables share the same place in the order.
  "plugin_registry_plugins",
  "plugin_registry_versions",
  "plugins",
  "plugin_versions",
  "ui_builds",
  "ui_release_jobs",
  "app_servers",
  "plugin_servers",
  "plugin_server_secrets",
  "plugin_schedule_authority",
  "plugin_workflow_authority",
  // Written under its app's row, which serializes grants and revokes.
  "app_access",
  "plugin_access",
  "app_kv",
  "plugin_kv",
  "plugin_hosted_deployments",
  "plugin_hosted_cleanup_queue",
  "plugin_hosted_sources",
  "bridge_deliveries",
  "bridge_link_codes",
  // Request authority settles before Assignments, Commands and input receipts.
  "requests",
  // A plugin interaction attaches its Request after creating it.
  "plugin_executions",
  "advisory:browser-profile",
  "advisory:browser-grants",
  // Assignment projections precede Commands, Inputs, Messages and their derived state.
  "delegations",
  "commands",
  // Written after the admission holds its connection, before the command acts (G4).
  "command_attempts",
  "trigger_occurrence_attempts",
  "thread_inputs",
  "messages",
  "message_revisions",
  "personal_team_requests",
  "integration_request_details",
  // Tool/skill projections follow complete authority and Request settlement.
  "integration_tools",
  "plugin_server_tools",
  "plugin_server_tool_definitions",
  "integration_tool_definitions",
  "integration_skills",
  // Erasure acknowledgements follow profile archival, history cleanup and grant revocation.
  "browser_profile_deletions",
  "browser_site_grants",
  // Independent credential and access lifecycles have no earlier observed dependencies.
  "credentials",
  "personal_team_links",
  "personal_team_posts",
  "machine_access_events",
  "machine_access_sessions",
  "advisory:personal-remote-access",
  "automation_failure_notices",
  "task_question_notices",
  "owner_enrollments",
  "personal_remote_access",
  "personal_account_link_keys",
  "personal_remote_account_link",
  "personal_remote_sessions",
  "security_audit",
  "thread_visits",
  "trigger_revisions",
  // Host User fences precede auth sessions, adoption proofs and account reconciliation.
  "users",
  "auth_sessions",
  "hosted_browser_sessions",
  "personal_remote_administration",
  "personal_desktop_update",
  "notification_preview_keys",
  "host_account_adoption_proofs",
  "auth_accounts",
  "personal_remote_session_grant_uses",
  // Only paths already holding the Run write its nodes, attempts and grants, last.
  "execution_nodes",
  "run_attempts",
  "grants",
  // A message's included pages are credited after everything that kept the message.
  "advisory:browser-session-use",
  "browser_session_uses",
  // Personal plugin policy changes follow their resource mutations.
  "plugin_owner_settings",
  "plugin_agent_settings",
  "plugin_oauth_records",
  // The Host settles saved engine work at restore and skips missed schedules at Resume.
  "plugin_engine.plugin_engine_workflow_runs",
  "plugin_engine.plugin_engine_scheduled_runs",
  "plugin_engine.plugin_engine_event_deliveries",
  "plugin_engine.plugin_engine_schedules",
  // Deferred invalidations and sorted generation updates follow all source mutations.
  "integration_authority_pending",
  "tool_calls",
  "transcript_items",
  "tool_output_images",
  "runner_event_receipts",
  "personal_attention",
  "client_changes",
  "plugin_server_attempts",
  // Queue cleanup after fencing the placement and confirming its last Runner attempt.
  "runner_plugin_data_removals",
  // The deferred integration trigger writes generations at COMMIT, after Personal projections.
  "integration_authority_generations",
  "plugin_registry_ids",
  "plugin_registry_version_ids",
  "plugin_server_components",
  // Account-service tables are separate physical resources from identically named Host tables.
  "control-plane:telemetry_events",
  "control-plane:cloud_computer_operator_actions",
  // A company sign-in holds its company's row before the Account it opens.
  "control-plane:companies",
  "control-plane:company_domains",
  "control-plane:auth_accounts",
  "control-plane:auth_jwks",
  "control-plane:auth_rate_limits",
  "control-plane:auth_verifications",
  "control-plane:deployment_adoption_operations",
  "control-plane:hosted_oauth_broker_attempts",
  "control-plane:hosted_oauth_broker_refreshes",
  "control-plane:cloud_computer_provisioner_lease",
  "control-plane:cloud_computer_stripe_events",
  // Serializes owner /stop rate-limit count and write before admission_settings.
  "advisory:browser-owner-stop",
  // Who gets in, one after the other: held before the Account it is about.
  "control-plane:admission_settings",
  "control-plane:browser_signup_settings",
  // Joining the browser's line, one after the other. No stop and nobody coming in takes it.
  "advisory:browser-waiting-list",
  // Account authority precedes session, notification and Personal-link mutations.
  "control-plane:users",
  // Shared by every new order, so that stopping sales waits for those under way.
  "control-plane:billing_settings",
  "advisory:cloud-browser",
  "control-plane:company_allowances",
  "control-plane:auth_sessions",
  // Ending a session cascades to the website sign-ins it proved and the Opensteer tabs it opened.
  "control-plane:portal_sessions",
  "control-plane:account_host_browser_grants",
  "control-plane:notification_devices",
  "control-plane:notification_deliveries",
  "control-plane:notification_publications",
  "control-plane:oauth_access_tokens",
  // Personal-link reservations precede Deployment unlink and Connect teardown.
  "control-plane:personal_host_account_link_challenges",
  // Deployment authority precedes Connect resources and credentials.
  "control-plane:deployments",
  "control-plane:deployment_address_owners",
  "control-plane:deployment_connect_resources",
  "control-plane:deployment_connect_orphans",
  "control-plane:deployment_connect_operations",
  "control-plane:deployment_credentials",
  "control-plane:deployment_connect",
  // Moving a Deployment between computers: taken under its row, before any Cloud Computer.
  "control-plane:deployment_transfers",
  "control-plane:deployment_backups",
  "control-plane:deployment_backup_purges",
  "control-plane:deployment_former_instances",
  // OAuth client identity precedes cloud operation projection and token cleanup.
  "control-plane:oauth_clients",
  "control-plane:cloud_computer_arrivals",
  "control-plane:cloud_computer_invitations",
  "control-plane:browser_signup_line",
  "control-plane:browser_stop_actors",
  "control-plane:admissions",
  "control-plane:stopped_people",
  "control-plane:cloud_computer_checkouts",
  "control-plane:billing_orders",
  "control-plane:cloud_computers",
  "control-plane:cloud_computer_egress_endpoints",
  "control-plane:cloud_browser_second_exits",
  // 0074 numbers a stop on the browser AFTER writing the sign-in.
  // Issuance and end acknowledgement must follow that same order.
  "control-plane:cloud_browser_sign_ins",
  "control-plane:cloud_computer_browsers",
  "control-plane:cloud_browser_exit_devices",
  // Signing out everywhere writes the moment once its browser sign-ins are held.
  "control-plane:account_sign_outs",
  "advisory:browser-exit-device",
  "control-plane:cloud_browser_grants",
  "control-plane:cloud_computer_backup_targets",
  "control-plane:cloud_computer_backup_namespaces",
  // The Account's customer at Stripe: after the order that needs it, whatever that reserved.
  "control-plane:billing_customers",
  "control-plane:billing_sales",
  // A health report is written under a share lock on its Cloud Computer.
  "control-plane:cloud_computer_health",
  // Read while a Cloud Computer's row is locked, written alone.
  "control-plane:home_releases",
  "control-plane:cloud_deployment_operations",
  "control-plane:oauth_refresh_token",
  "control-plane:oauth_consents",
  "control-plane:agent_directory_state",
  "control-plane:agent_directory_entries",
  "control-plane:hosted_apps",
  "control-plane:hosted_app_access",
  "published_app_account_revocations",
  "published_apps",
  "published_app_deploys",
  "published_app_operation_fences",
  "published_app_access",
] as const;

export function databaseLockRank(resource: string): number {
  return (databaseLockOrder as readonly string[]).indexOf(resource);
}

/** Classify the actual hash preimage, never a callsite or a bound parameter alone.
 * Prefixes/JSON discriminants are disjoint. Unknown keys retain one conservative
 * shared identity domain until their production key format is declared here.
 */
export function advisoryLockResource(key: string, seed: number): string {
  if (seed === 0 && key === "cloud-computer-billing-reconcile")
    return "advisory:cloud-computer-billing-reconcile";
  if (seed === 0 && key === "cloud-computer-backup-pool")
    return "advisory:cloud-computer-backup-pool";
  if (seed === 0 && key === "browser-owner-stop") return "advisory:browser-owner-stop";
  if (seed === 2) return "advisory:adoption-proof";
  if (seed === 1) return "advisory:origin";
  if (seed !== 0) throw new Error(`Undeclared advisory hash seed: ${seed}`);
  if (key === "opensteer:access-writer") return "advisory:access-writer";
  if (key === "deployment-main-runner-enrollment") return "advisory:runner-main";
  if (key.startsWith("sha256:") || /^[a-f0-9]{64}$/u.test(key)) return "advisory:runner-token";
  if (key.startsWith("dep_")) return "advisory:deployment";
  const namespaced = {
    "cloud-browser:": "cloud-browser",
    "browser-exit-device:": "browser-exit-device",
    "opensteer:account-deployment-quota:": "account-capacity",
    "hosted-apps:": "hosted-apps-account",
    "opensteer-connect:": "connect",
    "opensteer-cloud:": "cloud",
    "opensteer:notification-devices:": "notification-devices",
    "opensteer:notification:": "notification",
  };
  for (const [prefix, domain] of Object.entries(namespaced))
    if (key.startsWith(prefix)) return `advisory:${domain}`;
  const prefixes = [
    "plugin-owner-consent",
    "personal-tab-reopen",
    "browser-source-pairing",
    "browser-sources-owner",
    "browser-profile-session",
    "browser-session-use",
    "browser-profile",
    "browser-sign-in",
    "browser-grants",
    "browser-site-grants",
    "integration-installation",
    "integration-catalog-definition",
    "channel-link-code",
    "account-host-session",
    "hosted-oauth-attempt-id",
    "hosted-oauth-attempt-account",
    "hosted-oauth-attempt-deployment",
    "hosted-oauth-refresh-id",
    "hosted-oauth-refresh-account",
    "hosted-oauth-refresh-deployment",
    "account-adoption-proof",
  ] as const;
  for (const prefix of prefixes) if (key.startsWith(prefix + ":")) return `advisory:${prefix}`;
  const identities = [
    "managed-owner-bootstrap",
    "native-oauth-client",
    "initial-owner-enrollment",
    "account-adoption-proof-issuance",
    "account-adoption-completion",
    "initial-owner-setup",
    "auth-admission-capacity",
    "browser-waiting-list",
    "opensteer:official-native-client",
    "opensteer:official-portal-client",
    "opensteer-deployment-identity",
    "personal-remote-access",
    "team-storage",
  ] as const;
  if ((identities as readonly string[]).includes(key)) return `advisory:${key}`;
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return "advisory:identity";
  }
  if (!Array.isArray(value)) return "advisory:identity";
  if (value[1] === "runner-enrollment-idempotency") return "advisory:runner-enrollment";
  for (const name of ["command-idempotency", "trigger-create", "attachment-upload"])
    if (value[0] === name) return `advisory:${name}`;
  if (value.length === 5) return "advisory:lane";
  if (value.length === 3) return "advisory:channel-identity";
  return "advisory:identity";
}
