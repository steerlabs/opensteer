-- Opensteer Founder & Engineering Analytics Queries
-- Run against the control-plane PostgreSQL database (`accounts.opensteer.com`).
-- Combines anonymous packaged Mac desktop telemetry (`telemetry_events`) with
-- existing operational control-plane tables (`users`, `deployments`, etc.).

-- ============================================================================
-- 1. Daily Active Installs, New Installs, and Returning/Always-On Installs (Last 30 Days)
-- ============================================================================
select
  date_trunc('day', occurred_at)::date as day,
  count(distinct install_id) as dau_installs,
  count(distinct install_id) filter (
    where event_name = 'app_started' and (properties ->> 'firstLaunch')::boolean is true
  ) as new_installs,
  count(distinct install_id) filter (
    where
      (event_name = 'app_started' and (properties ->> 'firstLaunch')::boolean is false)
      or event_name = 'app_active'
  ) as returning_or_active_installs
from public.telemetry_events
where occurred_at >= now() - interval '30 days'
group by 1
order by 1 desc;

-- ============================================================================
-- 2. Rolling DAU / WAU / MAU & Version / Release Channel / macOS Adoption
-- ============================================================================
select
  count(distinct install_id) filter (where occurred_at >= now() - interval '1 day') as dau,
  count(distinct install_id) filter (where occurred_at >= now() - interval '7 days') as wau,
  count(distinct install_id) as mau
from public.telemetry_events
where occurred_at >= now() - interval '30 days';

select
  app_version,
  release_channel,
  os_version,
  count(distinct install_id) as active_installs_7d
from public.telemetry_events
where occurred_at >= now() - interval '7 days'
group by 1, 2, 3
order by active_installs_7d desc;

-- ============================================================================
-- 3. End-to-End Ordered Mac Onboarding Funnel (New Installs, Last 14 Days)
-- ============================================================================
with
  step_first_launch as (
    select
      install_id,
      min(occurred_at) as first_launch_at
    from public.telemetry_events
    where event_name = 'app_started'
      and (properties ->> 'firstLaunch')::boolean is true
      and occurred_at >= now() - interval '14 days'
    group by install_id
  ),
  step_boot_ready as (
    select
      c.install_id,
      min(e.occurred_at) as boot_ready_at
    from step_first_launch c
    join public.telemetry_events e
      on e.install_id = c.install_id
      and e.event_name = 'personal_boot'
      and e.properties ->> 'outcome' = 'ready'
      and e.occurred_at >= c.first_launch_at
    group by c.install_id
  ),
  step_ai_viewed as (
    select
      b.install_id,
      min(e.occurred_at) as ai_viewed_at
    from step_boot_ready b
    join public.telemetry_events e
      on e.install_id = b.install_id
      and e.event_name = 'onboarding_step'
      and e.properties ->> 'step' = 'ai'
      and e.properties ->> 'action' = 'viewed'
      and e.occurred_at >= b.boot_ready_at
    group by b.install_id
  ),
  step_ai_completed as (
    select
      v.install_id,
      min(e.occurred_at) as ai_completed_at
    from step_ai_viewed v
    join public.telemetry_events e
      on e.install_id = v.install_id
      and e.event_name = 'onboarding_step'
      and e.properties ->> 'step' = 'ai'
      and e.properties ->> 'action' = 'completed'
      and e.occurred_at >= v.ai_viewed_at
    group by v.install_id
  ),
  step_permissions_chosen as (
    select
      a.install_id,
      min(e.occurred_at) as permissions_chosen_at
    from step_ai_completed a
    join public.telemetry_events e
      on e.install_id = a.install_id
      and e.event_name = 'onboarding_step'
      and e.properties ->> 'step' = 'permissions_choose'
      and e.properties ->> 'action' = 'completed'
      and e.occurred_at >= a.ai_completed_at
    group by a.install_id
  ),
  step_onboarding_finished as (
    select
      b.install_id,
      min(e.occurred_at) as onboarding_finished_at,
      bool_or((e.properties ->> 'phonePaired')::boolean is true) as phone_paired
    from step_boot_ready b
    join public.telemetry_events e
      on e.install_id = b.install_id
      and e.event_name = 'onboarding_finished'
      and e.occurred_at >= b.boot_ready_at
    group by b.install_id
  ),
  step_first_completed_run as (
    select
      f.install_id,
      min(e.occurred_at) as first_run_at
    from step_onboarding_finished f
    join public.telemetry_events e
      on e.install_id = f.install_id
      and e.event_name = 'run_finished'
      and e.properties ->> 'outcome' = 'completed'
      and e.occurred_at >= f.onboarding_finished_at
    group by f.install_id
  )
select
  (select count(*) from step_first_launch) as first_launch,
  (select count(*) from step_boot_ready) as boot_ready,
  (select count(*) from step_ai_viewed) as ai_viewed,
  (select count(*) from step_ai_completed) as ai_completed,
  (select count(*) from step_permissions_chosen) as permissions_chosen,
  (select count(*) from step_onboarding_finished) as onboarding_finished,
  (select count(*) from step_onboarding_finished where phone_paired) as phone_paired,
  (select count(*) from step_first_completed_run) as first_completed_run;

-- ============================================================================
-- 4. Local Mac Startup Failures & Boot Latency Distribution (Last 7 Days)
-- ============================================================================
select
  properties ->> 'outcome' as outcome,
  properties ->> 'step' as step,
  properties ->> 'issueComponent' as issue_component,
  properties ->> 'issueCode' as issue_code,
  properties ->> 'durationBucket' as duration_bucket,
  count(*) as attempts,
  count(distinct install_id) as affected_installs
from public.telemetry_events
where event_name = 'personal_boot'
  and occurred_at >= now() - interval '7 days'
group by 1, 2, 3, 4, 5
order by attempts desc;

-- ============================================================================
-- 5. Agent Run Volume, Completion & Reliability by Engine / Provider (Last 7 Days)
-- ============================================================================
select
  properties ->> 'driverKind' as driver_kind,
  properties ->> 'provider' as provider,
  properties ->> 'surface' as surface,
  count(*) as total_runs,
  count(distinct install_id) as active_installs,
  round(
    100.0 * count(*) filter (where properties ->> 'outcome' = 'completed') / nullif(count(*), 0),
    1
  ) as overall_completion_pct,
  round(
    100.0 * count(*) filter (where properties ->> 'outcome' = 'completed')
      / nullif(count(*) filter (where properties ->> 'outcome' in ('completed', 'failed')), 0),
    1
  ) as reliability_pct,
  count(*) filter (where properties ->> 'outcome' = 'failed') as failed_runs,
  count(*) filter (where properties ->> 'outcome' = 'interrupted') as interrupted_runs
from public.telemetry_events
where event_name = 'run_finished'
  and occurred_at >= now() - interval '7 days'
group by 1, 2, 3
order by total_runs desc;

-- ============================================================================
-- 6. Feature Adoption Matrix (Last 7 Days, Deduplicated Per UTC Day Per Session)
-- ============================================================================
select
  properties ->> 'feature' as feature,
  count(distinct install_id) as installs_7d,
  count(*) as session_days_7d
from public.telemetry_events
where event_name = 'feature_used'
  and occurred_at >= now() - interval '7 days'
group by 1
order by installs_7d desc;

-- ============================================================================
-- 7. Crash & Runtime Errors by App Version with Crash-Free Rate (Last 7 Days)
-- ============================================================================
with
  active_by_version as (
    select
      app_version,
      count(distinct install_id) as active_installs_7d
    from public.telemetry_events
    where occurred_at >= now() - interval '7 days'
    group by 1
  ),
  errors_by_version as (
    select
      app_version,
      properties ->> 'component' as component,
      properties ->> 'code' as error_code,
      count(*) as error_count,
      count(distinct install_id) as affected_installs
    from public.telemetry_events
    where event_name = 'runtime_error'
      and occurred_at >= now() - interval '7 days'
    group by 1, 2, 3
  )
select
  e.app_version,
  e.component,
  e.error_code,
  e.error_count,
  e.affected_installs,
  a.active_installs_7d,
  round(100.0 * (1.0 - e.affected_installs::numeric / nullif(a.active_installs_7d, 0)), 2)
    as error_free_install_pct
from errors_by_version e
join active_by_version a on a.app_version = e.app_version
order by e.affected_installs desc, e.error_count desc;

-- ============================================================================
-- 8. Signed-In Account Funnel & Operational Health (Existing Control-Plane Tables)
-- ============================================================================
-- Daily account signups & linked deployments
select
  date_trunc('day', u.created_at)::date as day,
  count(distinct u.id) as new_accounts,
  count(distinct d.owner_account_id) as accounts_with_deployment
from public.users u
left join public.deployments d on d.owner_account_id = u.id
where u.created_at >= now() - interval '30 days'
group by 1
order by 1 desc;

-- Mac-to-Account link challenge drop-off
select
  state,
  count(*) as challenges,
  count(distinct owner_account_id) as accounts
from public.personal_host_account_link_challenges
where created_at >= now() - interval '7 days'
group by 1
order by challenges desc;

-- Connect tunnel operations health
select
  operation_kind,
  state,
  count(*) as operations
from public.deployment_connect_operations
where created_at >= now() - interval '7 days'
group by 1, 2
order by operations desc;

-- Mobile devices paired & active by platform
select
  platform,
  count(*) filter (where disabled_at is null) as active_devices,
  count(*) filter (where disabled_at is null and last_seen_at >= now() - interval '7 days') as seen_7d
from public.notification_devices
group by 1;

-- Plugin OAuth provider adoption & broker failure codes
select
  provider,
  status,
  failure_code,
  count(*) as attempts
from public.hosted_oauth_broker_attempts
where created_at >= now() - interval '7 days'
group by 1, 2, 3
order by attempts desc;
