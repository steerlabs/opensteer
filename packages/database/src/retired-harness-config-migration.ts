import { runBackgroundMaxMs } from "@opensteer/core";

export const retiredHarnessConfigMigrationName = "0149_strip_retired_harness_config_keys";

export const retiredHarnessConfigKeys = [
  "maxTurns",
  "maxTurnDurationMs",
  "maxBudgetUsd",
  "maxErrorMessageBytes",
  "maxEventBytes",
  "maxEventItems",
  "maxStderrBytes",
  "maxTurnInputBytes",
  "maxProtocolLineBytes",
  "maxStreamLineBytes",
  "maxWriteBufferBytes",
  "maxEventLineBytes",
  "maxResponseBytes",
  "startupTimeoutMs",
  "requestTimeoutMs",
  "shutdownGraceMs",
  "interruptTimeoutMs",
  "commandTimeoutMs",
  "initializeTimeoutMs",
  "hookTimeoutSeconds",
  "subcommandTimeoutMs",
] as const;

const retiredKeysArraySql = `ARRAY[${retiredHarnessConfigKeys.map((key) => `'${key}'`).join(", ")}]::text[]`;
const freshBackgroundDeadlineSql = `now() + (${runBackgroundMaxMs} * interval '1 millisecond')`;

/**
 * Strips retired non-account runtime/budget/timeout keys from `harness_instances.config`
 * while preserving real account configuration (`provider`, `baseUrl`, `gcpProject`,
 * `gcpLocation`, `systemPrompt`, `models`, etc.), and normalizes `runs.background_deadline_at`
 * on nonterminal Runs to match the inactivity-based deadline semantics (null on foreground
 * `turn` Runs; at least `runBackgroundMaxMs` from now on active `background` Runs).
 */
export const RETIRED_HARNESS_CONFIG_SQL = `
update harness_instances
set config = config - ${retiredKeysArraySql}
where jsonb_typeof(config) = 'object'
  and config ?| ${retiredKeysArraySql};

update runs
set background_deadline_at = null
where status in ('queued', 'starting', 'running', 'waiting')
  and phase = 'turn'
  and background_deadline_at is not null;

update runs
set background_deadline_at = greatest(
  coalesce(background_deadline_at, ${freshBackgroundDeadlineSql}),
  ${freshBackgroundDeadlineSql}
)
where status in ('queued', 'starting', 'running', 'waiting')
  and phase = 'background'
  and (
    background_deadline_at is null
    or background_deadline_at < ${freshBackgroundDeadlineSql}
  );
`;
