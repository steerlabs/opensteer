import { dropConnectionTokens } from "./agent-connection-tokens.js";
import { createHash, randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  OpensteerError,
  CommandIdSchema,
  ThreadAccessModeSchema,
  type AgentOperationId,
  type AgentConnectionId,
  type AgentOperationTarget,
  type BrowserSessionId,
  type CommandId,
  type EnvironmentId,
  type MessageId,
  type RequestId,
  type RunId,
  type RunnerId,
  type ThreadAccessMode,
  type ThreadId,
  type TriggerId,
  type TriggerOccurrenceId,
  type TriggerWatchActivationId,
  type UserId,
} from "@opensteer/core";
import type { StandardCdpAttemptReconciliation } from "@opensteer/protocol/standard-cdp";
import type { RunnerAuxiliaryFrameFence, ShellSessionId } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  agentLost,
  hasBackgroundWork,
  leftByAgent,
  stopBackgroundWorkOfAgent,
} from "./background-work-store.js";
import { serviceOfAgent, stopServicesOfAgent } from "./kept-service-store.js";
import { cancelPending } from "./request-cancellation.js";
import { senderUnlinkedFailure } from "./bridge-admission.js";
import { activePersonalMutation, commitPersonalMutation } from "./personal-mutation.js";
import { closeLostConnectionProposals } from "./command-proposal-reach.js";
import { publishThreadSummary } from "./thread-status.js";
import { sqlPayloadFlag } from "./steer-delivery.js";
import type { DatabaseSchema } from "./schema.js";
import {
  agentsHeld,
  chatEndReason,
  chatEndedUnrevoked,
  connectionActive,
  connectionState,
  connectionWaits,
  liveConnection,
  pluginEndedUnrevoked,
  startedByAgent,
} from "./connection-liveness.js";
import {
  ConnectionWaiting,
  executionGrantAccess,
  agentOperationGrantTarget,
  grantAsHeld,
  grantCoverage,
  intersectHeldGrants,
  lineageHoldsComputer,
} from "./resource-access.js";

export interface ConnectionCleanup {
  readonly connectionId: string;
  readonly userId: UserId;
  readonly pending: boolean;
  readonly minimumGrantRevision: number | undefined;
  readonly reason: "revoked" | "expired" | "narrowed";
}

/** A stop target, or a terminal attempt retained as evidence of contact loss. */
export interface ConnectionAttempt<Kind extends string = string, Id extends string = string> {
  readonly kind: Kind;
  readonly id: Id;
  readonly generation: number | null;
  readonly threadId: ThreadId | null;
  readonly environmentId: EnvironmentId | null;
  readonly runnerId: RunnerId | null;
  readonly runnerBootId: string | null;
  readonly handedOff: boolean;
  readonly terminalEvidenceAt: Date | null;
  readonly contactLostAt: Date | null;
}
/** A connected agent's work names the generation it closes. */
export type AgentWorkAttempt = ConnectionAttempt<"agent-work", AgentConnectionId> & {
  readonly generation: number;
};
export type LineageAttempt =
  | ConnectionAttempt<"run", RunId>
  | (ConnectionAttempt<"run-attempt"> & { readonly runId: RunId })
  | ConnectionAttempt<"occurrence", TriggerOccurrenceId>
  | ConnectionAttempt<"watch", TriggerWatchActivationId>
  | ConnectionAttempt<"input", MessageId>
  | ConnectionAttempt<"request", RequestId>
  | ConnectionAttempt<"steer", CommandId>
  | ConnectionAttempt<"trigger", TriggerId>
  /** The agent's own open work at its generation, or a device hold that outlived it. */
  | AgentWorkAttempt
  | ConnectionAttempt<"computer-use">
  | ConnectionAttempt<"operation", AgentOperationId>
  | (ConnectionAttempt<"standard-cdp"> & {
      readonly standardCdpRecovery?: StandardCdpAttemptReconciliation;
      /** Its computer had not answered when it was counted as ended. */
      readonly silent?: true;
    })
  | ConnectionAttempt<"plugin">
  | ConnectionAttempt<"plugin-server">
  | ConnectionAttempt<"plugin-connection">
  /** What still runs in a task it made or worked in, until that computer lists none of it. */
  | ConnectionAttempt<"left-work", ThreadId>
  /** A service such a task set up on a computer, until that computer lists it no more. */
  | ConnectionAttempt<"service">
  /** A message to a bridge's chat: written before it is sent, its status is its evidence. */
  | ConnectionAttempt<"chat">
  /** A command acting outside the database (G4): written before it acts, settled after. */
  | ConnectionAttempt<"command">
  /**
   * A phone alert for the connection's Request or its Run's reply or failure, recorded at its hand-off to the Opensteer
   * account (A5): acknowledged, definitely unsent, or unknown (it may have reached the phone).
   */
  | ConnectionAttempt<"notification">
  /**
   * A shell its Run opened on another computer (A4): ended by that computer's close receipt on
   * the exact stream the open was sent on (`targetFence`), or by losing that stream. Its
   * generation is the target Runner's connection generation, its boot the target's boot.
   */
  | (ConnectionAttempt<"shell", ShellSessionId> & {
      readonly targetFence: RunnerAuxiliaryFrameFence | null;
    });

export interface ConnectionAttemptStopper {
  stop(
    attempt: LineageAttempt,
    cleanup: ConnectionCleanup,
  ): Promise<void | "ended" | "contact-lost">;
  stopDirectOperation?(
    attempt: ConnectionAttempt<"operation", AgentOperationId>,
    cleanup: ConnectionCleanup,
  ): Promise<void>;
  stopAgentWork?(
    attempt: AgentWorkAttempt,
    cleanup: ConnectionCleanup,
    settle: () => Promise<void>,
  ): Promise<void>;
}

export function connectionStopId(attempt: LineageAttempt): CommandId {
  const hash = createHash("sha256")
    .update(JSON.stringify([attempt.kind, attempt.id, attempt.generation]))
    .digest("hex");
  return CommandIdSchema.parse(
    `cmd_${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
  );
}

type StopEvidence = Pick<LineageAttempt, "terminalEvidenceAt">;
const runHandoff = sql`(a.admitted_grant_revision is not null or a.first_event_at is not null)`;

/** The same set drives the worker, the connection's state and Remove. */
export function connectionAttempts(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
): Promise<readonly LineageAttempt[]>;
/** A person's Stop reads only the evidence. These rows can never be handed to the worker. */
export function connectionAttempts(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
  stop: { readonly stoppedAt: Date },
): Promise<readonly StopEvidence[]>;
export async function connectionAttempts(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
  stop?: { readonly stoppedAt: Date },
): Promise<readonly StopEvidence[]> {
  if (stop) return stopEvidence(database, connectionId, stop.stoppedAt);
  const belowFloor = (
    revision: string | ReturnType<typeof sql>,
    mode: string | ReturnType<typeof sql>,
  ) => {
    const modes = sql`${ThreadAccessModeSchema.options}::text[]`;
    return sql`(f.disconnected or ${typeof revision === "string" ? sql.ref(revision) : revision} < f.cleanup_minimum_grant_revision
      or (${typeof revision === "string" ? sql.ref(revision) : revision} = f.cleanup_minimum_grant_revision
        and array_position(${modes}, ${typeof mode === "string" ? sql.ref(mode) : mode}) > array_position(${modes}, f.cleanup_maximum_mode)))`;
  };
  // While the company allows none, its grant holds nothing.
  const holdsNothing = agentsHeld(database) !== null;
  const { rows } = await sql<
    LineageAttempt & {
      readonly disconnected: boolean;
      readonly recovery: StandardCdpAttemptReconciliation | null;
      readonly goneSilent: boolean | null;
      readonly grant: unknown;
      readonly coverage: unknown;
      readonly parentGrant: unknown;
      readonly parentCoverage: unknown;
      readonly workTargets: readonly { target: AgentOperationTarget; effect: string }[] | null;
      readonly shellFence: RunnerAuxiliaryFrameFence | null;
    }
  >`
    with floor as (
      select agent_connections.*, parent.grant as parent_grant,
        agent_connections.revoked_at is not null
        or (agent_connections.principal_kind = 'mcp' and agent_connections.expires_at <= now())
        or ${pluginEndedUnrevoked()} as disconnected
      from agent_connections
      left join agent_connections parent on parent.id = agent_connections.parent_connection_id
      where agent_connections.id = ${connectionId}
    ),
    lineage_runs as (
      select r.* from runs r join floor f on f.id = r.connection_id
    ),
    lineage_occurrences as (
      select o.*, t.anchor_thread_id
      from trigger_occurrences o join triggers t on t.id = o.trigger_id
      join floor f on f.id = coalesce(o.connection_id, t.origin_connection_id)
    ),
    lineage_watches as (
      select w.* from trigger_watch_activations w join triggers t on t.id = w.trigger_id
      join floor f on f.id = coalesce(w.connection_id, t.origin_connection_id)
    ),
    held_attempts as (
      select a.*, r.thread_id, r.environment_id
      from run_attempts a join lineage_runs r on r.id = a.run_id cross join floor f
      where ${runHandoff}
        and ${belowFloor("a.admitted_grant_revision", "a.admitted_access_mode")}
        and (a.terminal_evidence_at is null or a.contact_lost_at is not null)
    ),
    eligible_threads as (
      -- The tasks its work may still run in: its own (or, for everything, the person's), on a
      -- computer its grant still holds (lineageHoldsComputer).
      select t.id from threads t cross join floor f
      where not f.disconnected and (
        (f.grant->>'scope' = 'everything'
          and (f.parent_grant is null or f.parent_grant->>'scope' = 'everything')
          and t.origin_connection_id is null) or
        t.origin_connection_id = f.id
      ) and ${lineageHoldsComputer(sql`f.grant`, sql`f.bridge_senders`, sql`t.environment_id`, sql`f.user_id`)}
        and (f.parent_grant is null or (
          (f.parent_grant->>'scope' = 'everything' or f.parent_grant->>'tasks' = 'true') and
          ${lineageHoldsComputer(sql`f.parent_grant`, sql`null`, sql`t.environment_id`, sql`f.user_id`)}))
    ),
    cdp_attempts as (
      select c.id, c.witness, b.runner_id
      from browser_sessions b
      cross join lateral jsonb_each(b.standard_cdp_attempts) c(id, witness)
      join floor f on f.id = c.witness->>'connectionId'
      where b.standard_cdp_attempts <> '{}'
        and (f.disconnected or (c.witness->>'grantRevision')::integer < f.cleanup_minimum_grant_revision)
    ),
    attempts as (
      select 'plugin-connection' as kind, child.id, null::double precision as generation,
        null::text as thread_id, null::text as environment_id, null::text as runner_id,
        null::text as runner_boot_id, true as handed_off,
        child.cleanup_completed_at as terminal_evidence_at,
        child.last_action_uncertain_at as contact_lost_at, null::text as run_id
      from agent_connections child join floor f on f.id = child.parent_connection_id
      where f.disconnected and (child.cleanup_completed_at is null or child.last_action_uncertain_at is not null)
      union all
      select 'run-attempt' as kind, a.id, a.binding_generation as generation,
        a.thread_id, a.environment_id, a.runner_id, a.runner_boot_id, true as handed_off,
        a.terminal_evidence_at, a.contact_lost_at, a.run_id
      from held_attempts a
      union all
      select 'run', r.id, r.binding_generation,
        r.thread_id, r.environment_id, null, null, r.status in ('running','waiting'),
        null, null, null
      from lineage_runs r cross join floor f
      where r.status in ('queued','starting','running','waiting')
        and not exists (select 1 from run_attempts a where a.run_id = r.id
          and a.binding_generation = r.binding_generation and ${runHandoff})
        and (f.disconnected or r.thread_id not in (select id from eligible_threads))
      union all
      select 'occurrence', o.id, o.execution_generation,
        o.anchor_thread_id, o.environment_id, o.runner_id, o.runner_boot_id, o.runner_id is not null,
        o.terminal_evidence_at, o.contact_lost_at, null
      from lineage_occurrences o cross join floor f
      where (o.status in ('pending','running') or
        (o.runner_id is not null and (o.terminal_evidence_at is null or o.contact_lost_at is not null)))
        and (${belowFloor("o.admitted_grant_revision", "o.admitted_access_mode")}
          or (o.status = 'pending' and o.anchor_thread_id not in (select id from eligible_threads)))
      union all
      select 'occurrence', a.occurrence_id, a.execution_generation,
        t.anchor_thread_id, o.environment_id, a.runner_id, a.runner_boot_id, true,
        a.terminal_evidence_at, a.contact_lost_at, null
      from trigger_occurrence_attempts a join floor f on f.id = a.connection_id
      join trigger_occurrences o on o.id = a.occurrence_id join triggers t on t.id = o.trigger_id
      where ${belowFloor("a.admitted_grant_revision", "a.admitted_access_mode")}
        and (a.terminal_evidence_at is null or a.contact_lost_at is not null)
      union all
      select 'watch', w.id, w.execution_generation::double precision,
        w.anchor_thread_id, w.environment_id, w.runner_id, w.runner_boot_id, w.runner_id is not null,
        w.terminal_evidence_at, w.contact_lost_at, null
      from lineage_watches w cross join floor f
      where (w.desired = 'active' or
        (w.runner_id is not null and (w.terminal_evidence_at is null or w.contact_lost_at is not null)))
        and (${belowFloor("w.admitted_grant_revision", "w.admitted_access_mode")}
          or w.anchor_thread_id not in (select id from eligible_threads))
      union all
      select 'input', i.message_id, null, i.thread_id, null, null, null, false, null, null, null
      from thread_inputs i
      join threads t on t.id = i.thread_id
      cross join floor f
      where i.state in ('pending', 'awaiting-approval') and i.run_id is null
        and (i.connection_id = f.id or (f.disconnected and t.origin_connection_id = f.id))
        and not exists (select 1 from runs r where r.seed_input_id = i.message_id and r.status = 'queued')
        and (f.disconnected or i.thread_id not in (select id from eligible_threads))
      union all
      select 'steer', c.id, r.binding_generation, r.thread_id, r.environment_id,
        null, null, c.status <> 'pending', null, null, null
      from commands c join lineage_runs r on r.id = c.run_id cross join floor f
      where c.type = 'run.steer'
        and ${sqlPayloadFlag("c", "batchedInExecute", false)}
        and (c.status = 'pending' or (c.status in ('dispatched','unknown')
          and exists (select 1 from held_attempts a where a.run_id = r.id
            and a.terminal_evidence_at is null)))
        and ${belowFloor("r.admitted_grant_revision", "r.admitted_access_mode")}
      union all
      select 'request', q.id, null, q.originating_thread_id, null, null, null, false, null, null, null
      from requests q left join threads t on t.id = q.originating_thread_id
      left join lineage_runs r on r.id = q.originating_run_id
      left join lineage_occurrences o on o.id = q.originating_occurrence_id
      left join lineage_watches w on w.id = q.originating_watch_activation_id
      left join agent_operations op on op.request_id = q.id
      cross join floor f
      -- A command ask is in the set when the connection is gone (it stands for none), never by a
      -- narrowing's revision floor: the one standing check decides that, in its own step of the
      -- cleanup (closeLostConnectionProposals, as the grant edit does).
      where q.status = 'pending' and (f.disconnected or q.command is null) and (
        r.id is not null or o.id is not null or w.id is not null
        or q.originating_connection_id = f.id
        or (f.disconnected and t.origin_connection_id = f.id)
        or (q.originating_home_key is not null and t.origin_connection_id = f.id)
      ) and (f.disconnected or
        coalesce(r.admitted_grant_revision, o.admitted_grant_revision, w.admitted_grant_revision,
          op.grant_revision, (q.command->'proposer'->>'grantRevision')::integer)
          < f.cleanup_minimum_grant_revision)
      union all
      select 'trigger', t.id, null, t.anchor_thread_id, null, null, null, false, null, null, null
      from triggers t join floor f on f.id = t.origin_connection_id
      where t.status = 'active' and f.disconnected
      union all
      select 'plugin', p.id, null, p.thread_id, null, null, null,
        p.connection_id is not null or p.handoff, p.terminal_evidence_at, p.contact_lost_at, null
      from plugin_executions p
      left join lineage_runs r on r.id = p.run_id
      left join lineage_occurrences o on o.id = p.occurrence_id
      left join lineage_watches w on w.id = p.watch_activation_id
      cross join floor f
      where (p.terminal_evidence_at is null or p.contact_lost_at is not null)
        and (p.connection_id = f.id or (p.connection_id is null
          and (r.id is not null or o.id is not null or w.id is not null
            or p.originating_connection_id = f.id)))
        and (${belowFloor("p.admitted_grant_revision", "p.admitted_access_mode")} or
          (p.admitted_grant_revision is null and f.cleanup_minimum_grant_revision is not null) or
          (p.connection_id is null and
            coalesce(r.admitted_grant_revision, o.admitted_grant_revision, w.admitted_grant_revision)
              < f.cleanup_minimum_grant_revision))
      union all
      select 'standard-cdp', c.id, null, (c.witness->>'threadId'), null, c.runner_id,
        null, true, (c.witness->>'terminalEvidenceAt')::timestamptz,
        (c.witness->>'contactLostAt')::timestamptz, null
      from cdp_attempts c
      union all
      -- A reply or notice to a disconnected bridge's chat: unsent ones are cancelled; one that
      -- may have left is unknown and counts as ended with contact lost, never sent again.
      select 'chat', d.id, null, c.thread_id, null, channel.runner_id, null,
        d.status = 'attempt-started',
        case when d.status in ('sent', 'dead', 'cancelled', 'unknown') then d.updated_at end,
        case when d.status = 'unknown' then d.updated_at end, null
      from bridge_deliveries d join floor f on f.id = d.bridge_id
      join bridge_conversations c on c.id = d.conversation_id
      join channel_accounts account on account.id = d.account_id
      join channel_connections channel on channel.id = account.connection_id
      where f.disconnected and (
        d.status in ('pending', 'leased', 'attempt-started', 'retryable-failed')
        or (d.status = 'unknown' and d.updated_at >= f.cleanup_requested_at))
      union all
      -- A command with an effect outside the database, acting now in this Home's process: its
      -- settled state is its evidence; one that may have acted is unknown, contact lost (G4). A
      -- narrowed grant waits on it as a Disconnect does, as it does on open work (K4).
      -- A phone alert of the connection's (A5, F1) is the same kind of row, told apart by its type.
      select case when a.type = 'notification.publish' then 'notification' else 'command' end,
        a.id, null, null, null, null, null, a.state = 'running',
        case when a.state <> 'running' then a.settled_at end,
        case when a.state = 'unknown' then a.settled_at end, null
      from command_attempts a join floor f on f.id = a.connection_id
      where (f.disconnected or f.cleanup_reason = 'narrowed') and (
        a.state = 'running' or (a.state = 'unknown' and a.settled_at >= f.cleanup_requested_at))
      union all
      -- A shell its Run opened: reserved under the live connection before the open frame was
      -- sent; its target's close receipt on that exact stream, or the stream's loss, ends it (A4).
      select 'shell', m.id, (m.target_fence->>'connectionGeneration')::integer, m.thread_id,
        null, m.runner_id, m.target_fence->>'bootId', true,
        m.terminal_evidence_at, m.contact_lost_at, null
      from machine_access_sessions m join floor f on f.id = m.connection_id
      where (m.terminal_evidence_at is null or m.contact_lost_at is not null)
        and ${belowFloor("m.admitted_grant_revision", "m.admitted_access_mode")}
      union all
      select 'left-work', t.id, null, t.id, t.environment_id, null, null, true, null, null, null
      from threads t cross join floor f
      where t.background_work->>'stopping' = ${agentLost} and ${leftByAgent}
      union all
      select 'service', s.environment_id || ' ' || s.name || ' ' || s.thread_id, null,
        s.thread_id, s.environment_id, null, null, true, null, null, null
      from kept_services s cross join floor f
      where s.stopping = ${agentLost} and ${serviceOfAgent}
      union all
      select 'plugin-server', a.id, a.generation, a.thread_id, null, a.runner_id,
        a.runner_boot_id, true, a.terminal_evidence_at, a.contact_lost_at, null
      from plugin_server_attempts a join floor f on f.id = a.connection_id
      where (a.terminal_evidence_at is null or a.contact_lost_at is not null)
        and ${belowFloor("a.admitted_grant_revision", "a.admitted_access_mode")}
      union all
      -- The agent's open work; a device hold can survive both its last operation and its close.
      select 'agent-work', w.connection_id, w.generation, null, null, null, null, exists (
        select 1 from agent_operations o
        where o.connection_id = w.connection_id and o.generation = w.generation
          and o.tool = 'computer_use' and o.handed_off_at is not null
      ), null, null, null
      from agent_work w join floor f on f.id = w.connection_id
      where (w.active_at is not null and (f.disconnected or f.cleanup_reason = 'narrowed'))
        or (f.disconnected and exists (
          select 1 from agent_device_holds h
          where h.connection_id = w.connection_id and h.unconfirmed_at is null
        ))
      union all
      select 'computer-use', h.id, null, null, null, null, null, true,
        h.unconfirmed_at, h.unconfirmed_at, null
      from agent_device_holds h join floor f on f.id = h.connection_id
      where f.disconnected and h.unconfirmed_at is not null
      union all
      select 'operation', o.id, o.grant_revision, null, null, null, null,
        o.handed_off_at is not null, o.terminal_evidence_at, o.contact_lost_at, null
      from agent_operations o join floor f on f.id = o.connection_id
      -- Its executor runs in this process: it ends when the executor returns or the process
      -- that handed it off is gone; a lost one stays only as evidence of contact loss.
      where (o.terminal_evidence_at is null or o.contact_lost_at is not null)
        and ${belowFloor("o.grant_revision", "o.mode")}
    )
    select attempts.*, floor.disconnected, cdp_attempts.witness->'recovery' as recovery,
      cdp_attempts.witness ? 'silent' as gone_silent,
      case when kind = 'agent-work' and not floor.disconnected then floor.grant end as grant,
      -- Coverage belongs to the one connection. Plan it once, independent of the number of attempts.
      case when kind = 'agent-work' and not floor.disconnected
        then (select ${grantCoverage(sql`floor."grant"`, sql`floor.user_id`, sql`coalesce(floor.parent_connection_id, floor.id)`)} from floor) end as coverage,
      case when kind = 'agent-work' and not floor.disconnected then floor.parent_grant end as parent_grant,
      case when kind = 'agent-work' and not floor.disconnected and floor.parent_grant is not null
        then (select ${grantCoverage(sql`floor.parent_grant`, sql`floor.user_id`, sql`floor.parent_connection_id`)} from floor) end as parent_coverage,
      -- What its open work did: its generation's operations (agent_operations_connection).
      case when kind = 'agent-work' and not floor.disconnected then (
        select jsonb_agg(distinct jsonb_build_object('target', o.target, 'effect', o.effect))
        from agent_operations o where o.connection_id = attempts.id
          and o.generation = attempts.generation and o.state <> 'refused'
      ) end as work_targets,
      case when kind = 'shell' then (
        select m.target_fence from machine_access_sessions m where m.id = attempts.id
      ) end as shell_fence
    from attempts cross join floor
    left join cdp_attempts on attempts.kind = 'standard-cdp' and cdp_attempts.id = attempts.id
    order by case when kind = 'agent-work' then 0 else 1 end, kind, attempts.id
  `.execute(database);
  return rows.flatMap(
    ({
      disconnected,
      grant,
      coverage,
      parentGrant,
      parentCoverage,
      workTargets,
      recovery,
      goneSilent,
      shellFence,
      ...attempt
    }): LineageAttempt[] => {
      if (attempt.kind === "standard-cdp")
        return [
          {
            ...attempt,
            ...(recovery ? { standardCdpRecovery: recovery } : {}),
            ...(goneSilent ? { silent: true as const } : {}),
          },
        ];
      if (attempt.kind === "shell") return [{ ...attempt, targetFence: shellFence ?? null }];
      if (attempt.kind !== "agent-work" || disconnected || holdsNothing) return [attempt];
      // As the Home holds it now: a profile a device still covers was not withdrawn.
      const held = grantAsHeld(AgentGrantSchema.parse(grant), coverage);
      const currentGrant = parentGrant
        ? intersectHeldGrants(
            held,
            grantAsHeld(AgentGrantSchema.parse(parentGrant), parentCoverage),
          )
        : held;
      const withdrawn = workTargets?.some(({ target: operationTarget, effect }) => {
        const target = agentOperationGrantTarget(operationTarget);
        if (target.kind === "device") return false;
        const access = executionGrantAccess(currentGrant, target);
        return !access || (effect === "write" && access !== "read-write");
      });
      return withdrawn ? [attempt] : [];
    },
  );
}

/**
 * A Stop keeps the grant. Read its attempts without a cleanup floor, over the family stopped
 * together. The connection lock fences handoff. Compare timestamps at the precision of stoppedAt
 * (a JS Date) where PostgreSQL recorded the start with finer precision. A lost reply by itself
 * is no evidence of an end. A command's settlement is, even when its outcome is unknown.
 */
async function stopEvidence(database: Kysely<DatabaseSchema>, id: string, stoppedAt: Date) {
  const { rows } = await sql<StopEvidence>`
    with family as (
      select id, stopped_at + interval '1 millisecond' as until
      from agent_connections
      where ${startedByAgent(sql`${id}::text`)} and stopped_at = ${stoppedAt} and revoked_at is null
    ), owned as (
      select t.id, t.background_work, t.unconfirmed_stop_run_id, f.until
      from threads t join family f on f.id = t.origin_connection_id
      where t.removed_at is null
    ), task_runs as (
      -- As in task-stop: every Run in its own task, only its turn in a personal task.
      select r.id, r.binding_generation, r.status, false as personal, false as unconfirmed
      from runs r join family f on f.id = r.connection_id
      join threads t on t.id = r.thread_id
      where t.origin_connection_id is null and t.removed_at is null and r.created_at < f.until
      union all
      select r.id, r.binding_generation, r.status, r.connection_id is null,
        t.unconfirmed_stop_run_id = r.id
      from runs r join owned t on t.id = r.thread_id
      where r.created_at < t.until
    ), firings as (
      select o.id, o.runner_id, o.terminal_evidence_at from trigger_occurrences o
      join triggers t on t.id = o.trigger_id join family f on f.id = t.origin_connection_id
      -- A Runner's reply can replace the Stop marker before a child plugin ends.
      where o.created_at < f.until and (o.error->>'agentStopped' = 'true'
        or (o.connection_id = f.id and o.terminal_evidence_at is not null))
    ), watches as (
      select w.id, w.runner_id, w.terminal_evidence_at from trigger_watch_activations w
      join triggers t on t.id = w.trigger_id join family f on f.id = t.origin_connection_id
      where w.created_at < f.until and w.desired = 'stopped'
    ), attempts as (
      select null::timestamptz as terminal_evidence_at
      from command_attempts a join family f on f.id = a.connection_id
      where a.started_at < f.until and a.state = 'running'
      union all
      select o.terminal_evidence_at from agent_operations o join family f on f.id = o.connection_id
      where o.handed_off_at < f.until and o.terminal_evidence_at is null
      union all
      -- Closing the work may still be waiting for a device's release.
      select h.unconfirmed_at from agent_device_holds h join family f on f.id = h.connection_id
      where h.unconfirmed_at is null
      union all
      -- The Run precedes Stop. A queued Run can hand off until the task sweep reaches it.
      -- Personal attempts normally record only ended_at. Loss or an unconfirmed Stop needs proof.
      select a.terminal_evidence_at from run_attempts a join task_runs r on r.id = a.run_id
      where (${runHandoff} or r.unconfirmed) and a.terminal_evidence_at is null
        and (not r.personal or a.connection_id is not null or a.ended_at is null
          or r.unconfirmed or a.contact_lost_at is not null)
      union all
      select null from task_runs r where r.status in ('queued','starting','running','waiting')
        and not exists (select 1 from run_attempts a where a.run_id = r.id
          and a.binding_generation = r.binding_generation and ${runHandoff})
      union all
      select null from owned t where ${hasBackgroundWork("t")}
        and coalesce((t.background_work->>'since')::timestamptz, '-infinity') < t.until
      union all
      -- A personal shell's ended_at says the Home closed it. Only a connection's shell
      -- keeps the target's receipt.
      select m.terminal_evidence_at from machine_access_sessions m join task_runs r on r.id = m.run_id
      where m.terminal_evidence_at is null and (m.connection_id is not null or m.ended_at is null)
      union all
      -- Stop retires running firings and their watches, leaving the schedules and unsent work.
      select terminal_evidence_at from firings
      where runner_id is not null and terminal_evidence_at is null
      union all
      select a.terminal_evidence_at from trigger_occurrence_attempts a
      join trigger_occurrences o on o.id = a.occurrence_id join family f on f.id = a.connection_id
      where o.created_at < f.until and a.terminal_evidence_at is null
      union all
      select terminal_evidence_at from watches
      where runner_id is not null and terminal_evidence_at is null
      union all
      -- A sent plugin can outlive the Run, firing or watch that started it. A schedule
      -- waiting for approval without sending anything has no work to wait for.
      select p.terminal_evidence_at from plugin_executions p
      where p.engine_unsent is distinct from true and p.terminal_evidence_at is null and (
        exists (select 1 from family f where f.id = coalesce(p.connection_id, p.originating_connection_id)
          and p.created_at < f.until)
        or p.run_id in (select id from task_runs)
        or p.occurrence_id in (select id from firings)
        or p.watch_activation_id in (select id from watches)
      )
      union all
      select (c.witness->>'terminalEvidenceAt')::timestamptz
      from browser_sessions b cross join lateral jsonb_each(b.standard_cdp_attempts) c(id, witness)
      join family f on f.id = c.witness->>'connectionId'
      where b.standard_cdp_attempts <> '{}' and c.witness->>'terminalEvidenceAt' is null
    )
    select terminal_evidence_at from attempts limit 1
  `.execute(database);
  return rows;
}

export function outstandingAttempts<T extends StopEvidence>(attempts: readonly T[]) {
  return attempts.filter((attempt) => attempt.terminalEvidenceAt === null);
}

/** Acquire the parent and its existing children before updating any of their work. */
export async function lockConnectionFamily(database: Transaction<DatabaseSchema>, id: string) {
  const connections = database
    .selectFrom("agentConnections")
    .select([
      "id",
      "userId",
      "revokedAt",
      "grantRevision",
      "accessMode",
      "stoppedAt",
      "consentVersion",
    ]);
  const root = await connections.where("id", "=", id).forNoKeyUpdate().executeTakeFirst();
  if (!root) return [];
  // A handover holding the parent can insert a child while the first statement waits.
  const children = await connections
    .where("parentConnectionId", "=", id)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  return [root, ...children];
}

/** Mark an internal binding permanently ended. The normal connection worker stops its work. */
export async function revokePluginChildren(
  database: Transaction<DatabaseSchema>,
  rows: readonly { id: string; userId: UserId; grantRevision: number; revokedAt: Date | null }[],
  now: Date,
) {
  const live = await markPluginChildrenRevoked(database, rows, now);
  await publishEndedConnections(database, live);
  await closeEndedConnectionProposals(database, live);
}

/** The live bindings among `rows`, marked revoked; the caller publishes what that ends. */
export async function markPluginChildrenRevoked<
  Row extends { id: string; userId: UserId; grantRevision: number; revokedAt: Date | null },
>(database: Transaction<DatabaseSchema>, rows: readonly Row[], now: Date): Promise<Row[]> {
  const live = rows.filter((row) => row.revokedAt === null);
  for (const row of live) {
    await database
      .updateTable("agentConnections")
      .set({
        revokedAt: now,
        grantRevision: row.grantRevision + 1,
        cleanupReason: "revoked",
        cleanupRequestedAt: now,
        cleanupCompletedAt: null,
      })
      .where("id", "=", row.id)
      .execute();
  }
  return live;
}

/**
 * What ended connections take with them before their asks close, in lock order: their tasks are
 * published again, and an interface they published or made active, or that an update carried
 * them to, goes back to the stock one.
 * An interface runs with the person's session, so it does not outlive the connection behind it.
 * The builds stay listed, for the person to choose again. It only narrows: no door is needed.
 *
 * A plugin's binding handed over to its `successor` (a new version, or a new grant or mode) is
 * not a Disconnect: its builds move to the successor and stay as they are.
 */
export async function publishEndedConnections(
  database: Transaction<DatabaseSchema>,
  ended: readonly { readonly id: string }[],
  successor?: string,
): Promise<void> {
  if (!ended.length) return;
  const ids = ended.map(({ id }) => id);
  // Held from here: their summaries are written last, after the interfaces below are locked.
  const threads = await database
    .selectFrom("threads")
    .select("id")
    .where("originConnectionId", "in", ids)
    .where("removedAt", "is", null)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  for (const thread of threads) await publishThreadSummary(database, thread.id);
  // An interface stands behind each connection that published or activated it, and each one an
  // update carried over to it.
  const behind = sql<boolean>`(publisher_connection_id in (${sql.join(ids)})
    or activator_connection_id in (${sql.join(ids)})
    or carried_connection_ids && ${sql.val(ids)}::text[])`;
  if (successor !== undefined) {
    const moved = (column: "publisher_connection_id" | "activator_connection_id") =>
      sql<string | null>`case when ${sql.ref(column)} in (${sql.join(ids)}) then ${successor}
        else ${sql.ref(column)} end`;
    const builds = await database
      .selectFrom("uiBuilds")
      .select("buildId")
      .where(behind)
      .orderBy("buildId")
      .forNoKeyUpdate()
      .execute();
    if (builds.length)
      await database
        .updateTable("uiBuilds")
        .set({
          publisherConnectionId: moved("publisher_connection_id"),
          activatorConnectionId: moved("activator_connection_id"),
          carriedConnectionIds: sql<string[]>`array(select distinct case when id in
            (${sql.join(ids)}) then ${successor} else id end from unnest(carried_connection_ids)
            as id order by 1)`,
        })
        .where(
          "buildId",
          "in",
          builds.map(({ buildId }) => buildId),
        )
        .execute();
    return;
  }
  const interfaces = await database
    .selectFrom("uiBuilds")
    .select("buildId")
    .where(behind)
    .orderBy("buildId")
    .forNoKeyUpdate()
    .execute();
  if (interfaces.length) {
    // The Home reads which interface (and which phone screens) to serve again only on the
    // settings notice this mutation publishes: a revert outside one would leave them served.
    const mutation = activePersonalMutation(database);
    if (!mutation) throw new Error("An interface is put back only inside a personal mutation");
    await database
      .updateTable("uiBuilds")
      .set({ active: false, revoked: true, previous: false })
      .where(
        "buildId",
        "in",
        interfaces.map(({ buildId }) => buildId),
      )
      .execute();
    // Open clients and the phone reread the Home's settings, as after any activation.
    mutation.bumpResource("settings");
  }
}

/** Every proposal an ended connection made closes with it (D5). */
export async function closeEndedConnectionProposals(
  database: Transaction<DatabaseSchema>,
  ended: readonly { readonly id: string; readonly userId: UserId }[],
): Promise<void> {
  for (const row of ended)
    await closeLostConnectionProposals(database, {
      ownerUserId: row.userId,
      connectionId: row.id,
      all: true,
    });
}

/** Expiry and pre-record revocations use the same sorted, per-connection claim. */
export async function requestExpiredCleanups(
  database: Kysely<DatabaseSchema>,
  now = new Date(),
): Promise<void> {
  const candidates = await database
    .selectFrom("agentConnections")
    .select(["id", "revokedAt"])
    .where((eb) =>
      eb.or([
        eb("revokedAt", "is not", null),
        eb.and([eb("bridgeAccountId", "is", null), eb("expiresAt", "<=", now)]),
        // A chat ends by what it is (its account, its computer, its grant), read by the one
        // state; no timer ends it.
        chatEndedUnrevoked(now),
        pluginEndedUnrevoked(now),
      ]),
    )
    .where((eb) => eb.or([eb("cleanupReason", "is", null), eb("cleanupReason", "=", "narrowed")]))
    .orderBy("id")
    .execute();
  for (const candidate of candidates)
    await commitPersonalMutation(database, async (tx) => {
      const family = await lockConnectionFamily(tx, candidate.id);
      const row = await tx
        .selectFrom("agentConnections")
        .select([
          "id",
          "revokedAt",
          "connectedAt",
          "expiresAt",
          "bridgeAccountId",
          "cleanupReason",
          "grantRevision",
          "userId",
          chatEndedUnrevoked(now).as("accountEnded"),
          pluginEndedUnrevoked(now).as("pluginEnded"),
        ])
        .where("id", "=", candidate.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row || (row.cleanupReason && row.cleanupReason !== "narrowed")) return;
      if (row.pluginEnded) {
        await revokePluginChildren(tx, [row], now);
        return;
      }
      if (row.accountEnded) {
        await tx
          .updateTable("agentConnections")
          .set({
            revokedAt: now,
            grantRevision: row.grantRevision + 1,
            cleanupReason: "revoked",
            cleanupRequestedAt: now,
            cleanupCompletedAt: null,
            // Why it ended, from the facts that ended it, read now.
            bridgeEndedBy: chatEndReason(),
          })
          .where("id", "=", row.id)
          .execute();
        await publishEndedConnections(tx, [row]);
        return;
      }
      if (connectionActive(row, now)) return;
      // An approval never finished in its window was never a connection: it leaves no entry.
      const neverConnected =
        row.bridgeAccountId === null && row.connectedAt === null && row.revokedAt === null;
      await tx
        .updateTable("agentConnections")
        .set({
          cleanupReason: row.revokedAt ? "revoked" : "expired",
          cleanupRequestedAt: row.revokedAt ?? now,
          cleanupCompletedAt: null,
          ...(neverConnected ? { removedAt: now } : {}),
        })
        .where("id", "=", row.id)
        .execute();
      await dropConnectionTokens(tx, row.id);
      const children = await markPluginChildrenRevoked(
        tx,
        family.filter((child) => child.id !== row.id),
        now,
      );
      await publishEndedConnections(tx, [row, ...children]);
      await closeEndedConnectionProposals(tx, children);
    });
}

/** The cleanups to drive, a plugin's before its agent's: every one, or one connection's own. */
export async function openCleanups(
  database: Kysely<DatabaseSchema>,
  connectionId?: string,
): Promise<string[]> {
  // Removing a connection hides it; it never stops or skips its Disconnect.
  const rows = await database
    .selectFrom("agentConnections")
    .select("id")
    .where("cleanupRequestedAt", "is not", null)
    .$if(connectionId !== undefined, (query) =>
      query.where((eb) =>
        eb.or([eb("id", "=", connectionId!), eb("parentConnectionId", "=", connectionId!)]),
      ),
    )
    .where((eb) => eb.or([eb("removedAt", "is", null), eb("cleanupCompletedAt", "is", null)]))
    .orderBy(sql`parent_connection_id is null`)
    .orderBy("cleanupRequestedAt")
    .orderBy("id")
    .execute();
  return rows.map(({ id }) => id);
}

/**
 * How long a direct browser connection's computer has for its answer. It ends the connection itself
 * after 30 seconds; one that is away or hangs says nothing, and nobody waits for it any longer.
 */
export const standardCdpSilentMs = 35_000;

export interface ConnectionCleanupClaim extends ConnectionCleanup {
  readonly requestedAt: Date;
  readonly token: string;
  readonly grantRevision: number;
}

const cleanupClaimDurationMs = 30_000;

export async function claimConnectionCleanup(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
): Promise<ConnectionCleanupClaim | null> {
  const token = randomUUID();
  const now = new Date();
  const result = await database
    .updateTable("agentConnections")
    .set({
      cleanupClaimToken: token,
      cleanupClaimExpiresAt: new Date(now.getTime() + cleanupClaimDurationMs),
    })
    .where("id", "=", connectionId)
    .where((eb) =>
      eb.or([eb("cleanupClaimExpiresAt", "is", null), eb("cleanupClaimExpiresAt", "<=", now)]),
    )
    .returning([
      "userId",
      "grantRevision",
      "cleanupReason",
      "cleanupMinimumGrantRevision",
      "cleanupRequestedAt",
      "cleanupCompletedAt",
    ])
    .executeTakeFirst();
  return result?.cleanupReason
    ? {
        token,
        requestedAt: result.cleanupRequestedAt ?? now,
        connectionId,
        userId: result.userId,
        reason: result.cleanupReason,
        minimumGrantRevision: result.cleanupMinimumGrantRevision ?? undefined,
        pending: result.cleanupCompletedAt === null,
        grantRevision: result.grantRevision,
      }
    : null;
}

export async function renewConnectionCleanupClaim(
  database: Kysely<DatabaseSchema>,
  claim: ConnectionCleanupClaim,
): Promise<boolean> {
  const now = new Date();
  const result = await database
    .updateTable("agentConnections")
    .set({ cleanupClaimExpiresAt: new Date(now.getTime() + cleanupClaimDurationMs) })
    .where("id", "=", claim.connectionId)
    .where("cleanupClaimToken", "=", claim.token)
    .where("cleanupClaimExpiresAt", ">", sql<Date>`clock_timestamp()`)
    .where("grantRevision", "=", claim.grantRevision)
    .where("cleanupReason", "=", claim.reason)
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

export async function recordConnectionStop(
  database: Kysely<DatabaseSchema>,
  claim: ConnectionCleanupClaim,
  attempt: LineageAttempt,
  /** `silent`: its computer has not answered, and what was open there can still go on. */
  result: "ended" | "contact-lost" | "silent",
): Promise<void> {
  await commitPersonalMutation(database, async (tx) => {
    if (!(await renewConnectionCleanupClaim(tx, claim))) return;
    const current = outstandingAttempts(await connectionAttempts(tx, claim.connectionId)).some(
      (row) =>
        row.kind === attempt.kind &&
        row.id === attempt.id &&
        row.generation === attempt.generation &&
        row.runnerId === attempt.runnerId &&
        row.runnerBootId === attempt.runnerBootId &&
        (attempt.kind !== "standard-cdp" ||
          (row.kind === "standard-cdp" &&
            row.standardCdpRecovery?.sessionId === attempt.standardCdpRecovery?.sessionId &&
            row.standardCdpRecovery?.runtimeBootId === attempt.standardCdpRecovery?.runtimeBootId)),
    );
    if (!current) return;
    const now = new Date();
    const evidence = {
      terminalEvidenceAt: now,
      contactLostAt: result === "ended" ? null : now,
    };
    if (attempt.kind === "standard-cdp") {
      await tx
        .updateTable("browserSessions")
        .set({
          standardCdpAttempts: sql`jsonb_set(standard_cdp_attempts, array[${attempt.id}],
            ((standard_cdp_attempts -> ${attempt.id}::text) - 'contactLostAt') ||
            jsonb_build_object('terminalEvidenceAt', ${now.toISOString()}::text) ||
            case when ${result !== "ended"} then
              jsonb_build_object('contactLostAt', ${now.toISOString()}::text)
            else '{}'::jsonb end ||
            case when ${result === "silent"} then '{"silent": true}'::jsonb else '{}'::jsonb end)`,
        })
        .where(
          sql<boolean>`standard_cdp_attempts <> '{}' and standard_cdp_attempts ? ${attempt.id} and
          not (standard_cdp_attempts -> ${attempt.id}::text ? 'terminalEvidenceAt')`,
        )
        .$if(attempt.standardCdpRecovery !== undefined, (query) =>
          query.where("id", "=", attempt.standardCdpRecovery!.sessionId).where(
            sql<boolean>`standard_cdp_attempts -> ${attempt.id}::text -> 'recovery' ->>
              'runtimeBootId' = ${attempt.standardCdpRecovery!.runtimeBootId}`,
          ),
        )
        .execute();
    } else if (attempt.kind === "plugin-server") {
      await tx
        .updateTable("pluginServerAttempts")
        .set(evidence)
        .where("id", "=", attempt.id)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    } else if (attempt.kind === "plugin") {
      await tx
        .updateTable("pluginExecutions")
        .set({
          ...evidence,
          state: sql`case when state in ('running','waiting','answered')
          then ${result === "contact-lost" ? "interrupted" : "cancelled"} else state end`,
        })
        .where("id", "=", attempt.id)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    } else if (attempt.kind === "run-attempt") {
      await tx
        .updateTable("runAttempts")
        .set(evidence)
        .where("id", "=", attempt.id as import("@opensteer/core").RunAttemptId)
        .where("bindingGeneration", "=", attempt.generation)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    } else if (attempt.kind === "occurrence") {
      const settled = await tx
        .updateTable("triggerOccurrences")
        .set(evidence)
        .where("id", "=", attempt.id)
        .where("executionGeneration", "=", attempt.generation)
        .where("runnerId", "=", attempt.runnerId)
        .where("runnerBootId", "=", attempt.runnerBootId)
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (settled.numUpdatedRows === 0n) {
        await tx
          .updateTable("triggerOccurrenceAttempts")
          .set(evidence)
          .where("occurrenceId", "=", attempt.id)
          .where("executionGeneration", "=", attempt.generation)
          .where("runnerId", "=", attempt.runnerId)
          .where("runnerBootId", "=", attempt.runnerBootId)
          .where("terminalEvidenceAt", "is", null)
          .execute();
      }
    } else if (attempt.kind === "shell") {
      await tx
        .updateTable("machineAccessSessions")
        .set(evidence)
        .where("id", "=", attempt.id)
        .where("runnerId", "=", attempt.runnerId!)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    } else if (attempt.kind === "watch") {
      await tx
        .updateTable("triggerWatchActivations")
        .set({ ...evidence, observed: "stopped", updatedAt: now })
        .where("id", "=", attempt.id)
        .where("executionGeneration", "=", String(attempt.generation))
        .where("terminalEvidenceAt", "is", null)
        .execute();
    }
  });
}

export async function releaseConnectionCleanupClaim(
  database: Kysely<DatabaseSchema>,
  connectionId: string,
  token: string,
): Promise<void> {
  await database
    .updateTable("agentConnections")
    .set({ cleanupClaimToken: null, cleanupClaimExpiresAt: null })
    .where("id", "=", connectionId)
    .where("cleanupClaimToken", "=", token)
    .execute();
}

export async function completeCleanupIfSettled(
  database: Kysely<DatabaseSchema>,
  claim: ConnectionCleanupClaim,
): Promise<boolean> {
  const { connectionId, token } = claim;
  return commitPersonalMutation(database, async (tx) => {
    const connection = await tx
      .selectFrom("agentConnections")
      .select([
        "cleanupRequestedAt",
        "cleanupCompletedAt",
        "lastActionUncertainAt",
        "acknowledgedUncertaintyAt",
      ])
      .where("id", "=", connectionId)
      .where("cleanupClaimToken", "=", token)
      .where("cleanupClaimExpiresAt", ">", sql<Date>`clock_timestamp()`)
      .where("cleanupReason", "=", claim.reason)
      .where("grantRevision", "=", claim.grantRevision)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!connection?.cleanupRequestedAt) return false;
    const attempts = await connectionAttempts(tx, connectionId);
    const uncertainty = await latestConnectionUncertainty(tx, connection, attempts);
    if (uncertainty) {
      await tx
        .updateTable("agentConnections")
        .set(uncertainty)
        .where("id", "=", connectionId)
        .execute();
    }
    const outstanding = outstandingAttempts(attempts);
    if (outstanding.length) {
      if (connection.cleanupCompletedAt)
        await tx
          .updateTable("agentConnections")
          .set({ cleanupCompletedAt: null })
          .where("id", "=", connectionId)
          .execute();
      return false;
    }
    if (connection.cleanupCompletedAt) return false;
    // All its Runs have ended by now, and what they left is in the lists of their tasks.
    const left = await stopBackgroundWorkOfAgent(tx, connectionId);
    if ((await stopServicesOfAgent(tx, connectionId)) || left) return false;
    const result = await tx
      .updateTable("agentConnections")
      .set({ cleanupCompletedAt: new Date() })
      .where("id", "=", connectionId)
      .where("cleanupCompletedAt", "is", null)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  });
}

export async function latestConnectionUncertainty(
  database: Kysely<DatabaseSchema>,
  connection: {
    readonly acknowledgedUncertaintyAt: Date | null;
    readonly lastActionUncertainAt: Date | null;
  },
  attempts: readonly LineageAttempt[],
) {
  const latest = attempts.reduce<LineageAttempt | undefined>((previous, attempt) => {
    if (
      attempt.kind === "standard-cdp" &&
      attempt.standardCdpRecovery &&
      !attempt.terminalEvidenceAt
    )
      return previous;
    return attempt.contactLostAt && (!previous || attempt.contactLostAt > previous.contactLostAt!)
      ? attempt
      : previous;
  }, undefined);
  const at = latest?.contactLostAt;
  if (
    !latest ||
    !at ||
    (connection.acknowledgedUncertaintyAt && at <= connection.acknowledgedUncertaintyAt) ||
    (connection.lastActionUncertainAt && at <= connection.lastActionUncertainAt)
  )
    return;
  // An operation keeps why it ended unconfirmed; only `contact-lost` is lost contact.
  const operation =
    latest.kind === "operation"
      ? await database
          .selectFrom("agentOperations")
          .select([
            "tool",
            "ending",
            sql<string>`target->>'name'`.as("target"),
            sql<string | null>`target->'device'->>'name'`.as("device"),
          ])
          .where("id", "=", latest.id as AgentOperationId)
          .executeTakeFirst()
      : undefined;
  const ending = operation?.ending ?? null;
  const deviceHold =
    latest.kind === "computer-use"
      ? await database
          .selectFrom("agentDeviceHolds")
          .select("deviceName")
          .where("id", "=", latest.id)
          .executeTakeFirst()
      : undefined;
  return {
    lastActionUncertainAt: at,
    lastActionUncertain: {
      attemptId: latest.id,
      generation: latest.generation,
      taskId: latest.threadId,
      reason:
        latest.kind === "shell"
          ? "Contact with this device was lost before it confirmed that the connected agent's shell there had closed."
          : latest.kind === "notification"
            ? "A phone alert about this connected agent's work may have been sent; your Opensteer account did not confirm it."
            : latest.kind === "standard-cdp" && latest.silent
              ? "Its computer didn’t answer in time. It may finish once that computer is back."
              : deviceHold
                ? "The device has not confirmed that its computer use ended."
                : ending && ending !== "contact-lost"
                  ? null
                  : "Contact was lost before this action confirmed it had ended.",
      ...(latest.runnerId
        ? {
            device:
              (
                await database
                  .selectFrom("runners")
                  .select("name")
                  .where("id", "=", latest.runnerId)
                  .executeTakeFirst()
              )?.name ?? null,
          }
        : {}),
      ...(operation
        ? {
            tool: operation.tool,
            target: operation.target,
            device: operation.device,
            ...(ending ? { ending } : {}),
          }
        : {}),
      ...(deviceHold ? { device: deviceHold.deviceName } : {}),
    },
  };
}

export async function settleLineageRequests(
  database: Kysely<DatabaseSchema>,
  requestIds: readonly RequestId[],
  claim?: ConnectionCleanupClaim,
): Promise<void> {
  if (!requestIds.length) return;
  await commitPersonalMutation(database, async (tx) => {
    if (claim && !(await renewConnectionCleanupClaim(tx, claim))) return;
    const now = new Date();
    const linked = await tx
      .selectFrom("agentOperations")
      .select("id")
      .where("requestId", "in", requestIds)
      .where("state", "=", "pending")
      .where("handedOffAt", "is", null)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (linked.length)
      await tx
        .updateTable("agentOperations")
        .set({
          state: "refused",
          outcome: "refused",
          completedAt: now,
          terminalEvidenceAt: now,
          updatedAt: now,
        })
        .where(
          "id",
          "in",
          linked.map(({ id }) => id),
        )
        .execute();
    // A command ask closed by its connection's lost reach says nothing to that lineage (rule 5).
    const commandAsks = new Set(
      (
        await tx
          .selectFrom("requests")
          .select("id")
          .where("id", "in", requestIds)
          .where("command", "is not", null)
          .execute()
      ).map(({ id }) => id),
    );
    const others = requestIds.filter((id) => !commandAsks.has(id));
    if (others.length)
      await cancelPending(tx, {
        reason: "authority-revoked",
        resolvedAt: new Date(),
        requestIds: others,
        cancelHandedOffPlugins: false,
      });
    if (commandAsks.size)
      await cancelPending(tx, {
        reason: "authority-revoked",
        resolvedAt: new Date(),
        requestIds: [...commandAsks],
        cancelHandedOffPlugins: false,
        withoutContinuation: true,
      });
  });
}

export async function recordConnectionRunHandoff(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runId: RunId;
    readonly bindingGeneration: number;
    readonly connectionId: string;
    readonly grantRevision: number;
    readonly mode: ThreadAccessMode;
  },
): Promise<void> {
  await commitPersonalMutation(database, async (tx) => {
    // The one liveness test: a bridge whose account was paused or removed hands nothing off. In
    // the same statement, the sender of a chat's message may still speak: a Run whose message
    // came from an identity no longer "me" is not sent (no other connection reads more).
    const connection = await tx
      .selectFrom("agentConnections")
      .select([
        "grantRevision",
        sql<boolean>`(agent_connections.bridge_senders is distinct from 'owner' or not exists (
          select 1 from runs speak_run
          join thread_inputs speak_input on speak_input.message_id = speak_run.seed_input_id
          where speak_run.id = ${input.runId}
            and speak_input.authority_source ? 'chat'
            and not exists (
              select 1 from channel_identities speak_me
              where speak_me.account_id = agent_connections.bridge_account_id
                and speak_me.external_user_id =
                  speak_input.authority_source->'chat'->>'externalUserId'
                and speak_me.status = 'linked'
                and speak_me.linked_user_id = agent_connections.user_id)))`.as("senderMaySpeak"),
      ])
      .select(connectionState(tx).as("state"))
      .select(connectionWaits(tx).as("waiting"))
      .where("id", "=", input.connectionId)
      .forShare()
      .executeTakeFirst();
    // A chat paused while its Run was prepared is held, from this same read.
    if (connection?.waiting) throw new ConnectionWaiting(agentsHeld(tx));
    if (
      !connection ||
      connection.state !== "live" ||
      connection.grantRevision !== input.grantRevision
    )
      throw new Error("The agent connection changed before this Run could be sent");
    if (!connection.senderMaySpeak)
      throw new OpensteerError({ code: "forbidden", message: senderUnlinkedFailure });
    const witness = {
      admittedGrantRevision: input.grantRevision,
      admittedAccessMode: input.mode,
    };
    const updated = await tx
      .updateTable("runs")
      .set(witness)
      .where("id", "=", input.runId)
      .where("connectionId", "=", input.connectionId)
      .where("bindingGeneration", "=", input.bindingGeneration)
      .where("status", "=", "starting")
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n)
      throw new Error("The Run binding changed before it could be sent");
    const attempt = await tx
      .updateTable("runAttempts")
      .set({ ...witness, connectionId: input.connectionId })
      .where("runId", "=", input.runId)
      .where("bindingGeneration", "=", input.bindingGeneration)
      .executeTakeFirst();
    if (attempt.numUpdatedRows !== 1n)
      throw new Error("The Run attempt disappeared before it could be sent");
  });
}

export async function recordRunNotAdmitted(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
  bindingGeneration: number,
): Promise<void> {
  await database
    .updateTable("runAttempts")
    .set({
      terminalEvidenceAt: new Date(),
      contactLostAt: null,
    })
    .where("runId", "=", runId)
    .where("bindingGeneration", "=", bindingGeneration)
    .where("connectionId", "is not", null)
    .where("terminalEvidenceAt", "is", null)
    .execute();
}

export async function markConnectionAttemptsContactLost(
  database: Kysely<DatabaseSchema>,
  input: { readonly runnerId: RunnerId; readonly runnerBootId: string },
): Promise<void> {
  await commitPersonalMutation(database, async (tx) => {
    const now = new Date();
    for (const table of ["triggerOccurrences", "triggerWatchActivations"] as const) {
      let query = tx
        .selectFrom(table)
        .select("id")
        .where("runnerId", "=", input.runnerId)
        .where("runnerBootId", "=", input.runnerBootId)
        .where("terminalEvidenceAt", "is", null)
        .where("contactLostAt", "is", null);
      query =
        table === "triggerOccurrences"
          ? query.where((eb) =>
              eb.or([eb("connectionId", "is not", null), eb("status", "=", "running")]),
            )
          : query.where((eb) =>
              eb.or([
                eb("connectionId", "is not", null),
                eb("observed", "in", ["starting", "running", "backoff"]),
              ]),
            );
      const affected = await query.orderBy("id").forNoKeyUpdate().execute();
      if (affected.length === 0) continue;
      await tx
        .updateTable(table)
        .set({ contactLostAt: now })
        .where(
          "id",
          "in",
          affected.map(({ id }) => id),
        )
        .execute();
    }
    const retired = await tx
      .selectFrom("triggerOccurrenceAttempts")
      .select(["occurrenceId", "executionGeneration"])
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where("terminalEvidenceAt", "is", null)
      .where("contactLostAt", "is", null)
      .orderBy("occurrenceId")
      .orderBy("executionGeneration")
      .forNoKeyUpdate()
      .execute();
    for (const { occurrenceId, executionGeneration } of retired) {
      await tx
        .updateTable("triggerOccurrenceAttempts")
        .set({ contactLostAt: now })
        .where("occurrenceId", "=", occurrenceId)
        .where("executionGeneration", "=", executionGeneration)
        .execute();
    }
    // A connection's shells on that boot: the streams they were opened on went with it, so no
    // close receipt for them can arrive. They end with contact lost (A4).
    const shells = await tx
      .selectFrom("machineAccessSessions")
      .select("id")
      .where("runnerId", "=", input.runnerId)
      .where("connectionId", "is not", null)
      .where("terminalEvidenceAt", "is", null)
      .where(sql<boolean>`target_fence->>'bootId' = ${input.runnerBootId}`)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (shells.length > 0)
      await tx
        .updateTable("machineAccessSessions")
        .set({ terminalEvidenceAt: now, contactLostAt: now })
        .where(
          "id",
          "in",
          shells.map(({ id }) => id),
        )
        .execute();
    // The attempts in id order first, as the tables above: two Runs a connection started on one
    // boot are two rows, and an unordered update of both can deadlock against another writer.
    const attempts = await tx
      .selectFrom("runAttempts")
      .select("id")
      .where("connectionId", "is not", null)
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where("terminalEvidenceAt", "is", null)
      .where("contactLostAt", "is", null)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (attempts.length > 0)
      await tx
        .updateTable("runAttempts")
        .set({ contactLostAt: now })
        .where(
          "id",
          "in",
          attempts.map(({ id }) => id),
        )
        .execute();
  });
}

export function connectionCdpAttempts(database: Kysely<DatabaseSchema>) {
  type Witness = {
    readonly connectionId: string;
    readonly grantRevision: number;
    readonly mode: ThreadAccessMode;
    readonly threadId: ThreadId | null;
    readonly recovery?: StandardCdpAttemptReconciliation;
  };
  return {
    async open(sessionId: BrowserSessionId, id: string, witness: Witness): Promise<void> {
      await commitPersonalMutation(database, async (tx) => {
        // Only a live connection opens one: a paused or ended chat opens nothing, by the one
        // state function.
        const connection = await tx
          .selectFrom("agentConnections")
          .select(["grantRevision", liveConnection(tx).as("live")])
          .where("id", "=", witness.connectionId)
          .forShare()
          .executeTakeFirst();
        if (!connection || !connection.live || connection.grantRevision !== witness.grantRevision)
          throw new Error("This browser authority has ended");
        const changed = await tx
          .updateTable("browserSessions")
          .set({
            standardCdpAttempts: sql`standard_cdp_attempts ||
            jsonb_build_object(${id}::text, ${JSON.stringify(witness)}::jsonb)`,
          })
          .where("id", "=", sessionId)
          .where("state", "=", "ready")
          .executeTakeFirst();
        if (changed.numUpdatedRows !== 1n) throw new Error("The Browser Session ended");
      });
    },
    async settled(sessionId: BrowserSessionId, id: string): Promise<void> {
      await database
        .updateTable("browserSessions")
        .set({
          standardCdpAttempts: sql`case when standard_cdp_attempts -> ${id}::text ? 'contactLostAt'
          and not (standard_cdp_attempts -> ${id}::text ? 'recovery')
          then jsonb_set(standard_cdp_attempts, array[${id}, 'terminalEvidenceAt'], to_jsonb(now()))
          else standard_cdp_attempts - ${id}::text end`,
        })
        .where("id", "=", sessionId)
        .where(
          sql<boolean>`standard_cdp_attempts ? ${id} and
          not (standard_cdp_attempts -> ${id}::text ? 'terminalEvidenceAt')`,
        )
        .execute();
    },
    /** It was ended by time: nobody can say what became of its last commands. */
    unknown: (sessionId: BrowserSessionId, id: string): Promise<void> =>
      recordReconciledConnectionCdpAttempt(database, sessionId, id, true),
    async lost(sessionId: BrowserSessionId, id: string): Promise<void> {
      await database
        .updateTable("browserSessions")
        .set({
          standardCdpAttempts: sql`jsonb_set(standard_cdp_attempts, array[${id}, 'contactLostAt'], to_jsonb(now()))`,
        })
        .where("id", "=", sessionId)
        .where(
          sql<boolean>`standard_cdp_attempts ? ${id} and
          not (standard_cdp_attempts -> ${id}::text ?| array['terminalEvidenceAt', 'contactLostAt'])`,
        )
        .execute();
    },
  };
}

export async function recordReconciledConnectionCdpAttempt(
  database: Kysely<DatabaseSchema>,
  sessionId: BrowserSessionId,
  id: string,
  contactLost: boolean,
): Promise<void> {
  await database
    .updateTable("browserSessions")
    .set({
      standardCdpAttempts: sql`jsonb_set(
        standard_cdp_attempts, array[${id}],
        (standard_cdp_attempts -> ${id}::text) - 'contactLostAt' ||
          jsonb_build_object('terminalEvidenceAt', now()) ||
          case when ${contactLost} then jsonb_build_object(
            'contactLostAt', coalesce(standard_cdp_attempts -> ${id}::text -> 'contactLostAt', to_jsonb(now()))
          ) else '{}'::jsonb end
      )`,
    })
    .where("id", "=", sessionId)
    .where(sql<boolean>`standard_cdp_attempts -> ${id}::text ? 'connectionId'`)
    .execute();
}

/** A removed computer says nothing more: what was open there has ended, with contact lost. */
export async function loseConnectionCdpAttempts(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<void> {
  await sql`update browser_sessions b
    set standard_cdp_attempts = coalesce((
      select jsonb_object_agg(id, case when witness ? 'terminalEvidenceAt' then witness
        else jsonb_build_object('contactLostAt', now()) || witness ||
          jsonb_build_object('terminalEvidenceAt', now()) end)
      from jsonb_each(b.standard_cdp_attempts) a(id, witness) where witness ? 'connectionId'
    ), '{}') where b.runner_id = ${runnerId} and b.standard_cdp_attempts <> '{}'`.execute(database);
}

export async function recoverConnectionCdpAttempts(
  database: Kysely<DatabaseSchema>,
): Promise<void> {
  // Startup only. The Host holds the deployment authority lease and has not started
  // serving browser work yet, so no other Host or live session writer competes here.
  await sql`update browser_sessions b
    set standard_cdp_attempts = (
      select jsonb_object_agg(id, case when not (witness ? 'connectionId') or witness ?| array['terminalEvidenceAt', 'contactLostAt']
        then witness else witness || jsonb_build_object('contactLostAt', now()) end)
      from jsonb_each(b.standard_cdp_attempts) a(id, witness)
    ) where b.standard_cdp_attempts <> '{}'`.execute(database);
}

/**
 * Stop one chat attempt of a disconnected bridge: what has not left the Home is cancelled, known
 * never sent; one whose send began and whose lease ran out may have left, so it is unknown,
 * which ends it with contact lost. One still in the runtime's hands is waited for.
 */
export async function stopChatAttempt(
  tx: Kysely<DatabaseSchema>,
  deliveryId: string,
): Promise<void> {
  await tx
    .updateTable("bridgeDeliveries")
    .set({
      status: "cancelled",
      lastError: "Disconnected before it was sent",
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
      updatedAt: new Date(),
    })
    .where("id", "=", deliveryId as never)
    .where("status", "in", ["pending", "leased", "retryable-failed"])
    .execute();
  await tx
    .updateTable("bridgeDeliveries")
    .set({
      status: "unknown",
      lastError: "Disconnected while it was being sent; it may have arrived",
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
      updatedAt: new Date(),
    })
    .where("id", "=", deliveryId as never)
    .where("status", "=", "attempt-started")
    .where("claimExpiresAt", "<", sql<Date>`now()`)
    .execute();
}
