import type {
  AppId,
  AssignmentSummary,
  DelegationId,
  DeploymentId,
  ExecutionNodeId,
  HarnessInstanceId,
  IntegrationCallSubject,
  MessageId,
  MessageAuthor,
  MessageEdit,
  MessageKind,
  Request,
  RequestId,
  RunAttemptId,
  RunId,
  RunFailure,
  RunInterruptedCause,
  RunRetry,
  RunnerId,
  TabId,
  RunUsage,
  ThreadId,
  ToolIdentity,
  ToolOutput,
  ToolOutputImageMediaType,
} from "@opensteer/core";
import {
  durablePersonalResourceKinds,
  type DurablePersonalResourceRevisions,
} from "@opensteer/protocol/resources";
export type {
  DurablePersonalResourceKind,
  PersonalResourceKind,
} from "@opensteer/protocol/resources";
import type { PersonalChange } from "@opensteer/protocol/personal-sync";
import type { TranscriptMessageRefs } from "@opensteer/protocol/transcript";
import type { ToolStep } from "@opensteer/protocol";
import { sql, type Generated, type Kysely } from "kysely";
import type { DatabaseSchema, Timestamp } from "./schema.js";

/** Only expose the delegation ID, never the authority record or internal return text. */
export const transcriptReturnId = sql<DelegationId | null>`case
  when runs.authority_source->>'kind' = 'platform' and runs.authority_source->>'cause' = 'assignment-result'
  then runs.authority_source->>'referenceId' end`;

export type PersonalScopeKey = "shell" | `thread:${string}` | `node:${string}`;
/** `reset` rows are Host-only: a scope whose commit outgrew the feed is repaired by snapshot. */
export type ClientChangeOperation = "upsert" | "remove" | "reset";
export type ClientEntityKind = PersonalChange["entityKind"] | "scope";

export const emptyPersonalResourceRevisions = Object.fromEntries(
  durablePersonalResourceKinds.map((kind) => [kind, "0"]),
) as DurablePersonalResourceRevisions;

export interface PlaceView {
  readonly tabId: TabId;
  readonly title: string;
  readonly site: string | null;
}

export interface FinishIntent {
  readonly attemptId: RunAttemptId | null;
  readonly mode?: "host" | "runner" | "recovery" | "steer";
  readonly bindingGeneration: number | null;
  readonly outcome: "completed" | "failed" | "interrupted";
  readonly completedAt: string;
  readonly replyMessageId: MessageId | null;
  readonly requestCancellationReason?: import("@opensteer/core").RequestCancellationReason;
  readonly queuedInputCancellation?: "activation-input" | "authority-cohort" | "seed-input";
  readonly failure?: RunFailure;
  readonly rotateBrokenSession?: boolean;
  readonly currentAttemptUnsent?: boolean;
  readonly interruptedCause?: RunInterruptedCause;
  readonly statement?: {
    readonly ordinal: number;
    readonly runnerId: RunnerId;
    readonly runnerBootId: string;
    readonly digest: string;
  };
}

export interface ClientSyncStateTable {
  deploymentId: DeploymentId;
  sequence: Generated<string>;
  epoch: Generated<string>;
  ready: Generated<boolean>;
  prunedThroughSequence: Generated<string>;
  retainedChangeCount: Generated<number>;
  /** The sum of the retained changes' `byteCount`. */
  retainedChangeBytes: Generated<number>;
  lastCommitAt: Timestamp;
  resourceRevisions: Generated<DurablePersonalResourceRevisions>;
  pendingRequestCount: Generated<number>;
  unreadTaskCount: Generated<number>;
  /** The commit that last changed the pending Requests or what their list shows. */
  pendingRequestsRevision: Generated<string>;
}

export interface ClientChangesTable {
  deploymentId: DeploymentId;
  sequence: string;
  scopeKey: PersonalScopeKey;
  ordinal: number;
  entityKind: ClientEntityKind;
  entityId: string;
  operation: ClientChangeOperation;
  payload: Record<string, unknown>;
  createdAt: Timestamp;
  byteCount: Generated<number>;
}

export interface ToolCallTable {
  id: string;
  threadId: ThreadId;
  runId: RunId;
  attemptId: RunAttemptId | null;
  bindingGeneration: number | null;
  nodeId: ExecutionNodeId | null;
  callId: string;
  origin: "runner" | "host-harness" | "host-computer";
  tool: ToolIdentity | null;
  integration: IntegrationCallSubject | null;
  /** What the call was (`classifyToolCall`), settled (`settleToolStep`) when it returned. */
  step: ToolStep;
  arguments: unknown;
  argumentDigest: Buffer | null;
  provisional: Generated<boolean>;
  status: "open" | "completed" | "interrupted";
  output: ToolOutput | null;
  isError: boolean | null;
  startedAt: Date | null;
  completedAt: Date | null;
  completionOrder: string | null;
}

export interface TranscriptPreview {
  readonly title?: string | undefined;
  readonly preview?: string | undefined;
  readonly status?: string;
  readonly author?: string;
  readonly edited?: boolean;
  readonly published?: boolean;
  readonly truncated?: boolean;
  readonly version?: number;
  readonly assignment?: AssignmentSummary;
  readonly completedAt?: string;
  readonly tool?: ToolIdentity | null;
  /** A tool card's step and its call's integration subject, which ride beside the view. */
  readonly step?: ToolStep;
  readonly integration?: IntegrationCallSubject | null;
  readonly requestKind?: Request["kind"];
  readonly waitedSince?: string;
  readonly endedAt?: string;
  readonly replyMessageId?: MessageId;
  readonly returnForAssignmentId?: DelegationId | null;
  readonly failure?: RunFailure;
  readonly harnessInstanceId?: HarnessInstanceId;
  readonly executionChange?: import("@opensteer/protocol/transcript").RunExecutionChange;
  readonly interruptedCause?: RunInterruptedCause;
  readonly stopConfirmedAt?: string;
  readonly retry?: RunRetry;
  readonly usage?: RunUsage;
  readonly attempt?: number;
  readonly personWaited?: boolean;
  readonly messageKind?: Extract<MessageKind, "input" | "assistant" | "continuation">;
  readonly messageAuthor?: MessageAuthor;
  readonly direct?: true;
  readonly phase?: import("@opensteer/core").MessagePhase;
  readonly edit?: MessageEdit;
  readonly delivery?: { readonly status: "failed" | "unconfirmed"; readonly reason: string };
}

export type TranscriptItemKind =
  | "message"
  | "tool"
  | "run"
  | "request"
  | "node"
  | "assignment"
  | "delegation"
  | "plugin"
  | "reasoning"
  | "node-message"
  | "place";

export interface TranscriptItemTable {
  id: string;
  threadId: ThreadId;
  runId: RunId | null;
  attemptId: RunAttemptId | null;
  nodeId: ExecutionNodeId | null;
  kind: TranscriptItemKind;
  position: string | null;
  revision: Generated<string>;
  visible: boolean;
  isTurnStart: boolean;
  createdAt: Timestamp;
  messageId: Generated<MessageId | null>;
  toolCallId: Generated<string | null>;
  requestId: Generated<RequestId | null>;
  executionNodeId: Generated<ExecutionNodeId | null>;
  delegationId: Generated<DelegationId | null>;
  pluginId: Generated<AppId | null>;
  bindingGeneration: Generated<number | null>;
  blockId: Generated<string | null>;
  body: Generated<string | PlaceView | null>;
  view: TranscriptPreview;
  /** A message's bounded attachment, page and place references. */
  refs: Generated<TranscriptMessageRefs | null>;
}

export interface ToolOutputImageTable {
  id: string;
  toolCallId: string;
  imageIndex: number;
  threadId: ThreadId;
  nodeId: ExecutionNodeId | null;
  path: string;
  pathHash: Buffer;
  mediaType: ToolOutputImageMediaType;
  generated: boolean;
  completionOrder: string;
}

export interface RunnerEventReceiptTable {
  runId: RunId;
  ordinal: number;
  runnerId: RunnerId;
  runnerBootId: string;
  bindingGeneration: number;
  reportedDigest: Buffer;
  disposition: "applied" | "absorbed" | "terminal-noop";
  committedHead: string;
}

export interface PersonalAttentionTable {
  id: string;
  kind: "request";
  requestId: RequestId | null;
  threadId: ThreadId | null;
  sortAt: Timestamp;
  expiresAt: Date | null;
  revision: Generated<string>;
}

/** Read only by the index this conversion made; 0235 dropped both. */
const uncertainEarlierRun =
  "started_at is null and binding_generation is not null and not runner_safety_terminal and execute_claim_state <> 'unclaimed'";

/**
 * The default and CHECK of `client_sync_state.resource_revisions` for these kinds: every kind's
 * revision present as a string at most the head, and no other key.
 */
export function resourceRevisionsDdl(kinds: readonly string[]) {
  const keys = `array[${kinds.map((kind) => `'${kind}'`).join(",")}]`;
  const each = kinds
    .map(
      (kind) => `jsonb_typeof(resource_revisions->'${kind}') = 'string' and
    (resource_revisions->>'${kind}') ~ '^(0|[1-9][0-9]{0,18})$' and
    (resource_revisions->>'${kind}')::numeric <= sequence`,
    )
    .join(" and ");
  return {
    defaultValue: JSON.stringify(Object.fromEntries(kinds.map((kind) => [kind, "0"]))),
    check: `jsonb_typeof(resource_revisions) = 'object'
      and resource_revisions ?& ${keys}
      and resource_revisions - ${keys} = '{}'::jsonb and ${each}`,
  };
}

/**
 * The durable resource kinds 0038 was released with, frozen: a migration never reads a live list,
 * so a Home that ran it and a Home that runs it now hold the same default and CHECK. 0110 retires
 * `team-replies` from both.
 */
export const releasedResourceRevisionKinds = [
  "settings",
  "identity",
  "owner-profile",
  "environment",
  "machine",
  "harness",
  "harness-catalog",
  "tab",
  "tab-layout",
  "browser-profile",
  "browser-placement",
  "browser-home",
  "browser-availability",
  "plugin",
  "team-replies",
] as const;
const releasedResourceRevisions = resourceRevisionsDdl(releasedResourceRevisionKinds);

const retainedStateDdl = `
  alter table deployment_event_state rename to client_sync_state;
  alter table client_sync_state
    add foreign key (deployment_id) references deployments(id) on delete cascade,
    add column epoch uuid not null default gen_random_uuid(),
    add column ready boolean not null default false,
    add column pruned_through_sequence bigint not null default 0
      check (pruned_through_sequence between 0 and sequence),
    add column retained_change_count integer not null default 0 check (retained_change_count between 0 and 4096),
    add column last_commit_at timestamptz not null default clock_timestamp(),
    add column resource_revisions jsonb not null default '${releasedResourceRevisions.defaultValue}',
    add column pending_request_count integer not null default 0 check (pending_request_count >= 0),
    add column pending_device_access_request_count integer not null default 0
      check (pending_device_access_request_count between 0 and pending_request_count),
    add column needs_you_count integer not null default 0 check (needs_you_count >= pending_request_count),
    add column unread_task_count integer not null default 0 check (unread_task_count >= 0),
    add column pending_requests_revision bigint not null default 0
      check (pending_requests_revision between 0 and sequence),
    add column upgrade_cursor jsonb,
    add check (${releasedResourceRevisions.check});

  create table client_changes (
    deployment_id text not null references client_sync_state(deployment_id) on delete cascade,
    sequence bigint not null check (sequence > 0),
    scope_key text not null check (scope_key = 'shell' or scope_key ~ '^(thread|node):.+$'),
    ordinal smallint not null check (ordinal between 0 and 127),
    entity_kind text not null,
    entity_id text not null,
    operation text not null check (operation in ('upsert','remove','reset')),
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    created_at timestamptz not null,
    byte_count integer generated always as (octet_length(payload::text)) stored check (byte_count <= 8192),
    primary key (deployment_id, sequence, ordinal),
    check (
      (entity_kind = 'scope') = (operation = 'reset')
      and ((scope_key = 'shell' and entity_kind in ('task','visit','attention','scope'))
      or (scope_key <> 'shell' and entity_kind in
        ('thread','run-queue','queue-entry','assignment','request','item','node','scope')))
    )
  );
  create index client_changes_scope on client_changes(deployment_id,scope_key,sequence,ordinal);

  create function opensteer_valid_place(value jsonb) returns boolean
  language sql immutable strict parallel safe return
    jsonb_typeof(value) = 'object' and value ?& array['tabId','title','site']
    and value - array['tabId','title','site'] = '{}'::jsonb
    and jsonb_typeof(value->'tabId') = 'string' and length(value->>'tabId') between 1 and 255
    and jsonb_typeof(value->'title') = 'string' and octet_length(value->>'title') <= 1024
    and (value->'site' = 'null'::jsonb or (jsonb_typeof(value->'site') = 'string'
      and octet_length(value->>'site') <= 2048));

  alter table threads
    add column revision bigint not null default 0 check (revision >= 0),
    add column next_transcript_position bigint not null default 0 check (next_transcript_position >= 0),
    add column input_queue_revision bigint not null default 0 check (input_queue_revision >= 0),
    add column last_reply_message_id text references messages(id) on delete set null,
    add column last_reply_preview text check (octet_length(last_reply_preview) <= 1120),
    add column failure_preview text check (octet_length(failure_preview) <= 1120),
    add column latest_run_completed_at timestamptz,
    add column latest_place jsonb check (opensteer_valid_place(latest_place)),
    add column removed_at timestamptz;

  -- Existing messages are usually published. The converter corrects exceptions.
  alter table messages add column published boolean not null default true,
    add unique (id,run_id,thread_id);
  alter table messages alter column published set default false;
  alter table runs
    add column revision bigint not null default 0 check (revision >= 0),
    add column latest_place jsonb check (opensteer_valid_place(latest_place)),
    add column terminal_reply_message_id text,
    add column runner_safety_terminal boolean not null default false,
    add column execute_claim_state text not null default 'not-created'
      check (execute_claim_state in ('not-created','unclaimed','claimed')),
    add column last_runner_digest bytea check (octet_length(last_runner_digest) = 32),
    add column finish_intent jsonb check (jsonb_typeof(finish_intent) = 'object' and octet_length(finish_intent::text) <= 8192),
    add constraint runs_terminal_reply_fkey foreign key (terminal_reply_message_id,id,thread_id)
      references messages(id,run_id,thread_id) deferrable initially deferred,
    add check (terminal_reply_message_id is null or status = 'completed');
  alter table requests add column revision bigint not null default 0 check (revision >= 0);
  alter table run_attempts add unique (id,run_id);
  alter table execution_nodes add unique (id,run_id,attempt_id);
  alter table personal_team_links add column approval_attention_count integer not null default 0
    check (approval_attention_count >= 0);
  alter table thread_inputs add column approval_sort smallint generated always as
    (case when state = 'awaiting-approval' then 1 else 0 end) stored;

  create function opensteer_task_immutable() returns trigger language plpgsql as $$
  begin
    if TG_TABLE_NAME = 'requests' then
      if new.originating_thread_id is distinct from old.originating_thread_id then
        raise check_violation using message = 'Request task cannot change';
      end if;
    elsif new.thread_id is distinct from old.thread_id then
      raise check_violation using message = 'Input task cannot change';
    end if;
    return new;
  end;
  $$;
  create trigger request_task_immutable before update of originating_thread_id on requests
    for each row execute function opensteer_task_immutable();
  create trigger input_task_immutable before update of thread_id on thread_inputs
    for each row execute function opensteer_task_immutable();

  create table tool_calls (
    id text primary key,
    thread_id text not null references threads(id) on delete cascade,
    run_id text not null,
    attempt_id text,
    binding_generation integer check (binding_generation >= 0),
    node_id text,
    call_id text not null check (length(call_id) > 0),
    origin text not null check (origin in ('runner','host-harness','host-computer')),
    tool jsonb check (jsonb_typeof(tool) = 'object'),
    integration jsonb check (jsonb_typeof(integration) = 'object'),
    arguments jsonb,
    argument_digest bytea check (argument_digest is null or (octet_length(argument_digest) = 32 and origin <> 'runner')),
    provisional boolean not null default false check (not provisional or (origin = 'runner' and started_at is not null)),
    status text not null check (status in ('open','completed','interrupted')),
    output jsonb check (jsonb_typeof(output) = 'object' and octet_length(output::text) <= 360448),
    is_error boolean,
    started_at timestamptz,
    completed_at timestamptz,
    completion_order bigint check (completion_order > 0),
    unique nulls not distinct (run_id,attempt_id,binding_generation,node_id,call_id),
    foreign key (run_id,thread_id) references runs(id,thread_id) on delete cascade,
    foreign key (attempt_id,run_id) references run_attempts(id,run_id) on delete cascade,
    foreign key (node_id,run_id,attempt_id) references execution_nodes(id,run_id,attempt_id) on delete cascade,
    constraint tool_calls_node_attempt check (node_id is null or attempt_id is not null),
    constraint tool_calls_runner_binding check (origin <> 'runner' or (attempt_id is not null and binding_generation is not null)),
    constraint tool_calls_start check ((started_at is null) = (tool is null) and (started_at is null) = (arguments is null)),
    constraint tool_calls_outcome check (
      (status = 'open' and started_at is not null and num_nonnulls(output,is_error,completed_at,completion_order) = 0)
      or (status = 'completed' and num_nonnulls(output,is_error,completed_at,completion_order) = 4)
      or (status = 'interrupted' and started_at is not null and completed_at is not null
        and num_nonnulls(output,is_error,completion_order) = 0)
    )
  );
  create index tool_calls_open_origin on tool_calls(origin,run_id,id) where status = 'open';
  create index tool_calls_open_binding on tool_calls(run_id,binding_generation,id) where status = 'open';
  create index tool_calls_open_run on tool_calls(run_id,id) where status = 'open';
  create index tool_calls_open_scope on tool_calls(thread_id,node_id,id) where status = 'open';
  create index tool_calls_open on tool_calls(id) where status = 'open';
  create index tool_calls_attempt on tool_calls(attempt_id);
  create index tool_calls_node on tool_calls(node_id);
  create index tool_calls_thread on tool_calls(thread_id);

  create table transcript_items (
    id text primary key,
    thread_id text not null references threads(id) on delete cascade,
    run_id text,
    attempt_id text,
    node_id text,
    kind text not null,
    position bigint check (position > 0),
    revision bigint not null default 0 check (revision >= 0),
    visible boolean not null check (not visible or position is not null),
    is_turn_start boolean not null check (not is_turn_start or (visible and kind = 'message' and node_id is null)),
    created_at timestamptz not null,
    message_id text unique,
    tool_call_id text references tool_calls(id) on delete cascade,
    request_id text references requests(id) on delete cascade,
    execution_node_id text references execution_nodes(id) on delete cascade,
    delegation_id text references delegations(id) on delete cascade,
    app_id text references apps(id) on delete cascade,
    binding_generation integer check (binding_generation >= 0),
    block_id text,
    body jsonb,
    view jsonb not null check (jsonb_typeof(view) = 'object' and octet_length(view::text) <= 2048),
    refs jsonb check (refs is null or (kind = 'message' and jsonb_typeof(refs) = 'object'
      and octet_length(refs::text) <= 5120)),
    foreign key (message_id,thread_id) references messages(id,thread_id) on delete cascade,
    foreign key (run_id,thread_id) references runs(id,thread_id) on delete cascade,
    foreign key (attempt_id,run_id) references run_attempts(id,run_id) on delete cascade,
    foreign key (node_id,run_id,attempt_id) references execution_nodes(id,run_id,attempt_id) on delete cascade,
    check (attempt_id is null or run_id is not null),
    check (node_id is null or attempt_id is not null),
    check ((kind = 'reasoning') = (block_id is not null)),
    check (num_nonnulls(message_id,tool_call_id,request_id,execution_node_id,delegation_id,app_id,body)
      = case when kind = 'run' then 0 else 1 end),
    check (case kind
      when 'message' then id = message_id and message_id is not null and node_id is null
      when 'tool' then id = 'tool:'||tool_call_id and tool_call_id is not null and run_id is not null
      when 'run' then id = 'run:'||run_id and run_id is not null and node_id is null
      when 'request' then id = 'request:'||request_id and request_id is not null
      when 'node' then id = 'node:'||execution_node_id and execution_node_id is not null
        and execution_node_id is distinct from node_id and attempt_id is not null
      when 'assignment' then delegation_id is not null
      when 'delegation' then delegation_id is not null
      when 'app' then app_id is not null
      when 'reasoning' then run_id is not null and body is not null
        and jsonb_typeof(body) = 'string' and octet_length(body #>> '{}') <= 900000
      when 'node-message' then node_id is not null and body is not null
        and jsonb_typeof(body) = 'string' and octet_length(body #>> '{}') <= 491520
      when 'place' then run_id is not null and body is not null and opensteer_valid_place(body)
      else false end)
  );
  -- Most items are messages, so these sources are mostly NULL.
  create unique index transcript_tool_call on transcript_items(tool_call_id) where tool_call_id is not null;
  create unique index transcript_request on transcript_items(request_id) where request_id is not null;
  create unique index transcript_execution_node on transcript_items(execution_node_id)
    where execution_node_id is not null;
  create unique index transcript_run on transcript_items(run_id) where kind = 'run';
  create unique index transcript_delegation on transcript_items(thread_id,kind,delegation_id) where delegation_id is not null;
  create unique index transcript_app on transcript_items(thread_id,app_id) where app_id is not null;
  create unique index transcript_reasoning on transcript_items(run_id,attempt_id,binding_generation,node_id,block_id)
    nulls not distinct where kind = 'reasoning';
  create index transcript_thread on transcript_items(thread_id);
  create index transcript_run_sources on transcript_items(run_id);
  create index transcript_attempt on transcript_items(attempt_id);
  create index transcript_node_sources on transcript_items(node_id);
  create index transcript_app_source on transcript_items(app_id) where app_id is not null;
  create index transcript_delegation_source on transcript_items(delegation_id) where delegation_id is not null;

  create table tool_output_images (
    id text primary key,
    tool_call_id text not null references tool_calls(id) on delete cascade,
    image_index smallint not null check (image_index between 0 and 7),
    thread_id text not null references threads(id) on delete cascade,
    node_id text references execution_nodes(id) on delete cascade,
    path text not null check (length(path) between 1 and 1024),
    path_hash bytea not null check (octet_length(path_hash) = 32),
    media_type text not null check (media_type in
      ('image/png','image/jpeg','image/webp','image/gif','image/avif','image/svg+xml')),
    generated boolean not null,
    completion_order bigint not null check (completion_order > 0),
    unique (tool_call_id,image_index)
  );
  create index tool_output_images_path on tool_output_images(thread_id,path_hash,completion_order desc,image_index desc);
  create index tool_output_images_scope_path on tool_output_images(thread_id,node_id,path_hash,completion_order desc,image_index desc);
  create index tool_output_images_node on tool_output_images(node_id) where node_id is not null;

  create table runner_event_receipts (
    run_id text not null references runs(id) on delete cascade,
    ordinal bigint not null check (ordinal >= 0),
    runner_id text not null,
    runner_boot_id text not null,
    binding_generation integer not null check (binding_generation > 0),
    reported_digest bytea not null check (octet_length(reported_digest) = 32),
    disposition text not null check (disposition in ('applied','absorbed','terminal-noop')),
    committed_head bigint not null check (committed_head >= 0),
    primary key (run_id,ordinal)
  );

  create table personal_attention (
    id text primary key,
    kind text not null check (kind in ('request','team-ask','failed-ask')),
    request_id text unique references requests(id) on delete cascade,
    team_deployment_id text,
    team_request_id text,
    thread_id text references threads(id) on delete set null,
    sort_at timestamptz not null,
    expires_at timestamptz,
    revision bigint not null default 0 check (revision >= 0),
    unique (team_deployment_id,team_request_id),
    foreign key (team_deployment_id,team_request_id) references personal_team_requests(team_deployment_id,request_id)
      match full on delete cascade,
    check (case when kind = 'request' then request_id is not null and team_request_id is null
      else request_id is null and team_request_id is not null end),
    check ((kind = 'team-ask') = (expires_at is not null))
  );
  create index personal_attention_direct on personal_attention(sort_at desc,id desc) where kind in ('request','failed-ask');
  create index personal_attention_team on personal_attention(team_deployment_id,sort_at desc,id desc) where kind = 'team-ask';
  create index personal_attention_expiry on personal_attention(expires_at,id) where kind = 'team-ask';
  create index personal_attention_thread on personal_attention(thread_id) where thread_id is not null;
`;

const transcriptOrderIndexes = {
  transcript_node:
    "on transcript_items(node_id,position desc,id desc) where visible and node_id is not null",
  transcript_run_place:
    "on transcript_items(run_id,position desc,id desc) where visible and kind = 'place'",
  transcript_root_activity: `on transcript_items(thread_id,position desc,id desc)
    where visible and node_id is null and kind in ('message','tool','place','plugin','request','node')`,
  transcript_node_activity: `on transcript_items(node_id,position desc,id desc)
    where visible and node_id is not null and kind in ('node-message','tool')`,
};

const transcriptOrderIndexEntries = Object.entries(transcriptOrderIndexes);

export async function createNextPersonalTranscriptOrderIndex(
  database: Kysely<DatabaseSchema>,
  previous: string,
): Promise<string | null> {
  // A conversion interrupted after the former first index resumes at transcript_node.
  if (previous === "transcript_root") previous = "";
  const index = previous
    ? transcriptOrderIndexEntries.findIndex(([name]) => name === previous)
    : -1;
  if (previous && index === -1) throw new Error("Unknown transcript order index");
  const entry = transcriptOrderIndexEntries[index + 1];
  if (!entry) return null;
  const [name, definition] = entry;
  await sql`create index if not exists ${sql.id(name)} ${sql.raw(definition)}`.execute(database);
  return name;
}

// As released: 0146 (sidebar-task-migration.ts) moves the three task windows' indexes off `listed`.
const currentStateIndexes = `
  alter table delegations add column cancellation_root_id text
    check (cancellation_root_id is null or status = 'cancelled');
  create index delegations_pending_cancellation on delegations(cancellation_root_id,id)
    where cancellation_root_id is not null;
  create index delegations_open_child on delegations(parent_assignment_id,id) where status = 'open';
  create index thread_inputs_pending_assignment on thread_inputs(assignment_id,message_id) where state = 'pending';
  create index requests_pending_origin_thread on requests(originating_thread_id,id) where status = 'pending';
  create index thread_inputs_channel_authority on thread_inputs(thread_id)
    where state in ('pending','claimed','unknown') and authority_source->>'kind'='channel-ingress';
  create index thread_inputs_current_channel_binding on thread_inputs((authority_source->>'bindingId'),message_id)
    where state in ('pending','unknown') and authority_source->>'kind'='channel-ingress';
  create index threads_current_recent on threads(created_by,asked_at desc,id desc)
    where listed and removed_at is null and done_at is null
      and status not in ('archived','running','waiting');
  create index threads_current_active on threads(created_by,asked_at desc,id desc)
    where listed and removed_at is null and done_at is null and status in ('running','waiting');
  create index threads_current_done on threads(created_by,done_at desc,id desc)
    where listed and removed_at is null and done_at is not null and status <> 'archived';
  create index threads_removed on threads(id) where removed_at is not null;
  create index threads_environment_live on threads(environment_id) where status <> 'archived';
  create index threads_last_reply_source on threads(last_reply_message_id) where last_reply_message_id is not null;
  create index messages_current_published on messages(thread_id,sequence desc) where published;
  create index messages_run_sequence on messages(run_id,sequence desc);
  create index runs_current_queue on runs(thread_id,run_ordinal)
    where status in ('queued','starting','running','waiting');
  create index runs_current_latest on runs(thread_id,run_ordinal desc) where maintenance is null;
  create index runs_session_started on runs(provider_session_id,run_ordinal) where started_at is not null;
  create index runs_thread_started on runs(thread_id,run_ordinal) where started_at is not null;
  create index runs_session_uncertain on runs(provider_session_id,run_ordinal) where ${uncertainEarlierRun};
  create index runs_thread_uncertain on runs(thread_id,run_ordinal) where ${uncertainEarlierRun};
  create index runs_finishing on runs(id) where finish_intent is not null;
  create index runs_terminal_reply_source on runs(terminal_reply_message_id) where terminal_reply_message_id is not null;
  create index provider_sessions_prior_reference on provider_sessions(thread_id,id) where provider_session_reference is not null;
  create index commands_execution_proof on commands(run_id,type,id) where run_id is not null;
  create index commands_unclaimed_execute on commands(run_id,id) where type = 'run.execute' and attempts = 0;
  create index commands_current_run on commands(run_id,id) where run_id is not null and status in ('pending','dispatched','unknown');
  create index commands_task_adoption on commands(thread_id,id) where type in ('thread.rename','thread.done.set','thread.archive');
  create index requests_current_run on requests(originating_run_id,id) where status = 'pending';
  create index requests_current_run_end on requests(originating_run_id,id)
    where status = 'pending' and (mode = 'live' or kind in ('plugin.approval','plugin.input'));
  create index plugin_executions_request on plugin_executions(request_id) where request_id is not null;
  create index requests_current_thread on requests(originating_thread_id,id) where status = 'pending' and originating_node_id is null;
  create index requests_password_sign_in_deadline on requests((payload->>'expiresAt'),id)
    where kind='browser.password-sign-in' and status='pending';
  create index personal_team_requests_consent_deadline
    on personal_team_requests(consent_expires_at,team_deployment_id,request_id)
    where kind='ask' and terminal_state is null and local_decision is null and consent_expires_at is not null;
  create index computer_app_setup_requests_deadline on computer_app_setup_requests(expires_at,id);
  create index requests_current_node on requests(originating_node_id,id) where status = 'pending' and originating_node_id is not null;
  create index run_attempts_binding on run_attempts(run_id,binding_generation,id);
  create index run_attempts_open on run_attempts(run_id,id) where ended_at is null;
  create index run_attempts_recent_recovery on run_attempts(run_id,started_at desc) where reason = 'recovery';
  create index execution_nodes_current_run on execution_nodes(run_id,id) where status = 'running';
  create index execution_nodes_current_root on execution_nodes(run_id,id)
    where status = 'running' and parent_node_id is null;
  create index execution_nodes_current_parent on execution_nodes(parent_node_id,id) where status = 'running';
  create index grants_current_run on grants(run_id,id) where status = 'active';
  create index thread_inputs_current_steer on thread_inputs(run_id,message_id)
    where steer_command_id is not null and state = 'claimed';
  create index thread_inputs_current_queue on thread_inputs(thread_id,approval_sort,queue_rank,message_id)
    where policy = 'queue' and state in ('pending','awaiting-approval');
  create index runs_current_seed on runs(seed_input_id) where status in ('queued','starting','running','waiting');
  create index runs_seed_source on runs(seed_input_id,run_ordinal desc);
  create index runs_unsettled_upgrade on runs(id) where status in ('queued','starting','running','waiting');
  create index delegations_current_parent_run on delegations(parent_run_id,id)
    where status = 'open';
  create index personal_team_links_approval_buckets on personal_team_links(team_deployment_id)
    where approval_attention_count > 0 and state in ('active','unreachable','needs_update');

  create index personal_team_requests_local_task on personal_team_requests(local_task_id,request_id);
  create index personal_team_requests_local_input on personal_team_requests(local_input_id) where local_input_id is not null;
  create index personal_team_requests_local_run on personal_team_requests(run_id) where run_id is not null;
  create index commands_thread_fk on commands(thread_id);
  create index trigger_watch_activations_task on trigger_watch_activations(anchor_thread_id);
  create index triggers_creator_task on triggers(created_by_thread_id);
  create index trigger_revisions_creator_task on trigger_revisions(created_by_thread_id);
  create index channel_conversations_active_task on channel_conversations(active_thread_id);
  create index channel_ingress_events_message on channel_ingress_events(message_id);
  create index causal_chains_root_message on causal_chains(root_message_id);
  create index thread_inputs_chain on thread_inputs(causal_chain_id);
  create index runs_chain on runs(causal_chain_id);
  create index trigger_occurrences_chain on trigger_occurrences(causal_chain_id);
  create index apps_task on apps(thread_id);
  create index apps_run on apps(run_id);
`;

/**
 * A subagent's approval is asked of the person in its task, so its receipt is drawn there, once,
 * and not in the subagent's own history. The item keeps its asker in `node_id`; only the scope it
 * is drawn in follows this rule, which reads and the task's order index share.
 */
const taskApproval = `kind = 'request' and view->>'requestKind' = 'harness.approval'`;
export const taskItemsPredicate = `(node_id is null or (${taskApproval}))`;
export const nodeItemsPredicate = `(kind <> 'request' or view->>'requestKind' is distinct from 'harness.approval')`;

export const taskApprovalReceiptsMigrationName = "0039_task_approval_receipts";
/**
 * Orders the task's items under the rule above, and starts every client's sync over: a cursor
 * from before it would resume a scope cut under the old rule.
 */
export async function applyTaskApprovalReceipts(database: Kysely<DatabaseSchema>) {
  await sql`
    create index if not exists transcript_task on transcript_items(thread_id,position desc,id desc)
      where visible and ${sql.raw(taskItemsPredicate)};
    update client_sync_state set epoch = gen_random_uuid();
  `.execute(database);
}

export const answeredQuestionRecordsMigrationName = "0040_answered_question_records";
/**
 * An answered question's card now carries what was asked and the answer, read beside it, so
 * every client's sync starts over: a cursor from before it holds those cards without them.
 */
export async function applyAnsweredQuestionRecords(database: Kysely<DatabaseSchema>) {
  await sql`update client_sync_state set epoch = gen_random_uuid()`.execute(database);
}

export const dropDeviceAccessCountMigrationName = "0041_drop_device_access_count_contract";
/**
 * Every Request kind is listed on every read, so nothing subtracts `device.access` Requests. Only a
 * personal Host writes this column, and it stops before its successor migrates.
 */
export async function applyDropDeviceAccessCount(database: Kysely<DatabaseSchema>) {
  await sql`alter table client_sync_state drop column pending_device_access_request_count`.execute(
    database,
  );
}

export const browserSessionTabsIndexMigrationName = "0042_browser_session_open_tabs";
/**
 * A browser session's open page tabs by owner and session, for the Host's shadow comparison of
 * its catalog with what the runtime reports. Additive: a Host from before it ignores the index.
 */
export async function applyBrowserSessionTabsIndex(database: Kysely<DatabaseSchema>) {
  await sql`
    create index if not exists personal_tabs_open_page_session
      on personal_tabs(owner_id, (page_binding->>'sessionId'))
      where kind = 'page' and closed_at is null
  `.execute(database);
}

export const inlineTranscriptMessagesMigrationName = "0043_inline_transcript_messages";
/**
 * Transcript message and subagent-message items now carry full prose inline (up to 480 KiB), so
 * `client_changes` allows up to 512 KiB per row and every client's sync starts over to pick up
 * full message bodies on its next snapshot.
 */
export async function applyInlineTranscriptMessages(database: Kysely<DatabaseSchema>) {
  await sql`
    update client_sync_state set epoch = gen_random_uuid();
    do $$
    declare
      constraint_name text;
    begin
      for constraint_name in
        select conname
        from pg_constraint
        where conrelid = 'client_changes'::regclass
          and contype = 'c'
          and pg_get_constraintdef(oid) like '%byte_count%'
      loop
        execute format('alter table client_changes drop constraint %I', constraint_name);
      end loop;
    end $$;
    alter table client_changes add constraint client_changes_byte_count_check
      check (byte_count <= 524288);
  `.execute(database);
}

export const stoppedRunsNotNewsMigrationName = "0044_stopped_runs_are_not_news";

// 0044's two fragments, frozen as main released them: the live `runNewsAt` and `unreadTaskSql`
// (personal-attention-store.ts) may change, and a Home that ran 0044 before must not differ
// from one that runs it now.
const releasedUnreadTask = sql<boolean>`(select listed and purpose='task' and status<>'archived'
    and removed_at is null and latest_run_completed_at is not null
    and (last_visited_at is null or latest_run_completed_at>last_visited_at)
  from threads t left join thread_visits v on v.thread_id=t.id and v.user_id=t.created_by
  where t.id=threads.id)`;
function releasedRunNewsAt(run: string) {
  const status = sql.ref(`${run}.status`);
  return sql<Date | null>`case when ${status} in ('completed','failed') or (${status}='interrupted'
    and ${sql.ref(`${run}.started_at`)} is not null
    and not exists (select from commands where commands.run_id=${sql.ref(`${run}.id`)}
      and commands.type='run.interrupt' and commands.authority_source->>'kind'='user-session'))
    then ${sql.ref(`${run}.completed_at`)} end`;
}
/**
 * A Run its owner stopped, or one that ended before it started, no longer makes its task unread.
 * Earlier Hosts labelled every Stop the person's own (`user-session`), so first restore who really
 * asked, from the idempotency key each writer gave it: a teammate's withdrawal
 * (`team-cancel:<team>:<request>`) or an agent, automation, watch or connection, directly or by
 * marking the task Done (`[task-done:]<caller kind>:<caller id>:…`). A person's own Stop keeps its
 * label. Then recompute each task's latest news where it changes, the unread count from it, and
 * start every client's sync over. `commands_execution_proof` already finds a Run's Stops.
 */
export async function applyStoppedRunsNotNews(database: Kysely<DatabaseSchema>) {
  await sql`
    update commands set authority_source=case
        when legacy.team is not null then jsonb_build_object('kind','team-cancel',
          'teamId',legacy.team[1],'requestId',legacy.team[2])
        else jsonb_build_object('kind',case legacy.caller[1] when 'run' then 'thread-agent'
            else legacy.caller[1] end,
          case legacy.caller[1] when 'run' then 'runId' when 'trigger' then 'occurrenceId'
            when 'watch' then 'activationId' else 'connectionId' end,legacy.caller[2],
          'userId',commands.requested_by)
      end
    from (select id,regexp_match(idempotency_key,'^team-cancel:([^:]+):(.+)$') as team,
        regexp_match(idempotency_key,'^(?:task-done:)?(run|trigger|watch|connection):([^:]+):') as caller
      from commands where type='run.interrupt' and authority_source->>'kind'='user-session') legacy
    where commands.id=legacy.id and (legacy.team is not null or legacy.caller is not null);
    update threads set latest_run_completed_at=news.at
    from (select source.id,(select ${releasedRunNewsAt("runs")} from runs
        where runs.thread_id=source.id and runs.maintenance is null
        order by runs.run_ordinal desc limit 1) as at
      from threads source where source.latest_run_completed_at is not null) news
    where threads.id=news.id and threads.latest_run_completed_at is distinct from news.at;
    update client_sync_state set epoch=gen_random_uuid(),
      unread_task_count=(select count(*) from threads where ${releasedUnreadTask});
  `.execute(database);
}

export const threadDoneByMigrationName = "0045_thread_done_by";
/**
 * Records who marked a task Done (`person`, `agent`, or `quiet`) so agent reads and memory wakes
 * can tell a person closing a task apart from an agent finishing its own turn.
 */
export async function applyThreadDoneBy(database: Kysely<DatabaseSchema>) {
  await sql`
    alter table threads add column if not exists done_by text;
    update threads set done_by = 'quiet'
    where done_at is not null and done_reason = 'quiet' and done_by is null;
  `.execute(database);
}

export const runProviderRetryMigrationName = "0046_run_provider_retry";
/**
 * Tracks a Run's live provider retry notice (`runs.provider_retry`) so tasks
 * and transcripts show active retry status across reloads instead of silently
 * staying on "Working".
 */
export async function applyRunProviderRetry(database: Kysely<DatabaseSchema>) {
  await sql`alter table runs add column if not exists provider_retry jsonb`.execute(database);
}

export const taskOpenIndexesMigrationName = "0047_task_open_indexes";
/**
 * Indexes the task-open reads on `browser_session_uses`, `delegations`, and `runs`:
 * - `browser_session_uses_thread_session_run` serves `getThreadBrowserUsage`'s per-(session, run)
 *   top-N page lookups in recency order without scanning or sorting partitions.
 * - `browser_session_uses_thread_session_page` serves `getThreadBrowserUsage`'s latest non-null
 *   page lookup per top session via an index-ordered LIMIT 1 probe.
 * - `delegations_parent_thread_created` and `delegations_child_thread_created` serve
 *   `listThreadAssignmentsForOwner` in newest-first order without scanning `delegations`.
 * - `runs_assignment_latest` serves `assignmentSummariesInTransaction`'s `DISTINCT ON
 *   (assignment_id) ... ORDER BY assignment_id, run_ordinal DESC` lookup without scanning
 *   non-assigned runs.
 * Runs in the stopped-Host startup migration window: a personal Host acquires
 * `opensteer-deployment-authority` before `migrateToLatest` (so the previous Host is stopped and
 * no HTTP/Runner writers are online), and a team Host has no rows in these personal tables.
 * Additive: a Host from before it ignores the indexes.
 */
export async function applyTaskOpenIndexes(database: Kysely<DatabaseSchema>) {
  await sql`
    create index if not exists browser_session_uses_thread_session_run
      on browser_session_uses(thread_id, session_id, coalesce(run_id, ''), (tab_id is not null) desc, last_used_at desc, id desc);
    create index if not exists browser_session_uses_thread_session_page
      on browser_session_uses(thread_id, session_id, last_used_at desc, id desc)
      where page_site is not null;
    create index if not exists delegations_parent_thread_created
      on delegations(parent_thread_id, created_at desc, id desc);
    create index if not exists delegations_child_thread_created
      on delegations(child_thread_id, created_at desc, id desc);
    create index if not exists runs_assignment_latest
      on runs(assignment_id, run_ordinal desc)
      where assignment_id is not null;
  `.execute(database);
}

export const shellTaskMarksMigrationName = "0130_shell_task_marks";
/**
 * Shell task rows now carry `icon` and `color`, so every client's sync starts over: a cursor
 * from before it holds open tasks without their marks and could replay pre-mark task changes.
 */
export async function applyShellTaskMarks(database: Kysely<DatabaseSchema>) {
  await sql`update client_sync_state set epoch = gen_random_uuid()`.execute(database);
}

export const runAttemptWorkingMigrationName = "0135_run_attempt_working";
/**
 * Records when an attempt finished engine startup and dispatched its prompt to the model/runtime
 * (`run_attempts.working_at`), so the transcript shows "Working" during model TTFT without
 * claiming `run.started` durable delivery proof.
 */
export async function applyRunAttemptWorking(database: Kysely<DatabaseSchema>) {
  await sql`alter table run_attempts add column if not exists working_at timestamptz`.execute(
    database,
  );
}

export async function applyPersonalStateSchema(transaction: Kysely<DatabaseSchema>) {
  await sql.raw(retainedStateDdl).execute(transaction);
  await sql.raw(currentStateIndexes).execute(transaction);
}
