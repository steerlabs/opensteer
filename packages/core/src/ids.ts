import { z } from "zod";
import type { DeviceId } from "./devices.js";

const idPrefixes = {
  agentConnection: "mcn",
  agentOperation: "aop",
  teamNotice: "tnt",
  teamBlob: "tbl",
  teamAgentRequest: "tar",
  teamLink: "tlk",
  teamInvite: "tiv",
  teamGroup: "tgr",
  teamChannel: "tch",
  attachment: "att",
  authAccount: "aat",
  authAdmission: "adm",
  authSession: "ses",
  authVerification: "vrf",
  browserProfile: "bpr",
  browserSource: "bsr",
  browserTabGroup: "btg",
  tab: "tab",
  tabGroup: "tgp",
  taskGroup: "tkg",
  window: "win",
  causalChain: "cch",
  command: "cmd",
  credential: "cred",
  deployment: "dep",
  device: "dev",
  delegation: "dlg",
  environment: "env",
  event: "evt",
  executionNode: "nod",
  grant: "grt",
  harnessInstance: "hin",
  hostInstance: "hst",
  knowledgeTopic: "ktp",
  knowledgeNote: "knt",
  message: "msg",
  notification: "ntf",
  ownerEnrollment: "oen",
  providerSession: "psn",
  run: "run",
  runAttempt: "rat",
  runner: "rnr",
  securityAudit: "sau",
  securityEffect: "sef",
  thread: "thr",
  request: "req",
  trigger: "trg",
  triggerWatchActivation: "twa",
  triggerOccurrence: "toc",
  triggerRevision: "trv",
  user: "usr",
} as const;

export type IdKind = keyof typeof idPrefixes;

type Brand<T, Name extends string> = T & { readonly __brand: Name };

export type BrowserProfileId = Brand<string, "BrowserProfileId">;
export type AttachmentId = Brand<string, "AttachmentId">;
export type BrowserTabGroupId = Brand<string, "BrowserTabGroupId">;
/** A named section of a person's task list (`task_groups`). */
export type TaskGroupId = Brand<string, "TaskGroupId">;
export type BrowserSourceId = Brand<string, "BrowserSourceId">;
export type CausalChainId = Brand<string, "CausalChainId">;
export type AuthAccountId = Brand<string, "AuthAccountId">;
export type AuthAdmissionId = Brand<string, "AuthAdmissionId">;
export type AuthSessionId = Brand<string, "AuthSessionId">;
/** Client-local login scope identity (never a Host AuthSessionId on the wire). */
export type ClientLoginId = Brand<string, "ClientLoginId">;
export type AuthVerificationId = Brand<string, "AuthVerificationId">;
export type CommandId = Brand<string, "CommandId">;
export type CredentialId = Brand<string, "CredentialId">;
export type DeploymentId = Brand<string, "DeploymentId">;
export type DelegationId = Brand<string, "DelegationId">;
export type GrantId = Brand<string, "GrantId">;
export type RunAttemptId = Brand<string, "RunAttemptId">;
export type ExecutionNodeId = Brand<string, "ExecutionNodeId">;

export type AssignmentId = DelegationId;
export type EnvironmentId = Brand<string, "EnvironmentId">;
export type EventId = Brand<string, "EventId">;
export type HarnessInstanceId = Brand<string, "HarnessInstanceId">;
export type HostInstanceId = Brand<string, "HostInstanceId">;
export type KnowledgeTopicId = Brand<string, "KnowledgeTopicId">;
export type KnowledgeNoteId = Brand<string, "KnowledgeNoteId">;
export type MessageId = Brand<string, "MessageId">;
export type NotificationId = Brand<string, "NotificationId">;
export type OwnerEnrollmentId = Brand<string, "OwnerEnrollmentId">;
export type ProviderSessionId = Brand<string, "ProviderSessionId">;
export type RunId = Brand<string, "RunId">;
export type RunnerId = Brand<string, "RunnerId">;
export type SecurityAuditId = Brand<string, "SecurityAuditId">;
export type SecurityEffectId = Brand<string, "SecurityEffectId">;
export type ThreadId = Brand<string, "ThreadId">;
export type RequestId = Brand<string, "RequestId">;
export type TriggerId = Brand<string, "TriggerId">;
export type TriggerWatchActivationId = Brand<string, "TriggerWatchActivationId">;
export type TriggerOccurrenceId = Brand<string, "TriggerOccurrenceId">;
export type TriggerRevisionId = Brand<string, "TriggerRevisionId">;
export type UserId = Brand<string, "UserId">;

export type TeamChannelId = Brand<string, "TeamChannelId">;

export type TeamGroupId = Brand<string, "TeamGroupId">;

export type TeamInviteId = Brand<string, "TeamInviteId">;

export type TeamLinkId = Brand<string, "TeamLinkId">;

export type TeamAgentRequestId = Brand<string, "TeamAgentRequestId">;

export type TeamBlobId = Brand<string, "TeamBlobId">;

export type TeamNoticeId = Brand<string, "TeamNoticeId">;

/** A connected agent: an MCP client the person approved, or a chat or plugin's own connection. */
export type AgentConnectionId = Brand<string, "AgentConnectionId">;

export type AgentOperationId = Brand<string, "AgentOperationId">;

export interface IdByKind {
  readonly agentConnection: AgentConnectionId;
  readonly agentOperation: AgentOperationId;
  readonly teamNotice: TeamNoticeId;
  readonly teamBlob: TeamBlobId;
  readonly teamAgentRequest: TeamAgentRequestId;
  readonly teamLink: TeamLinkId;
  readonly teamInvite: TeamInviteId;
  readonly teamGroup: TeamGroupId;
  readonly teamChannel: TeamChannelId;
  readonly attachment: AttachmentId;
  readonly authAccount: AuthAccountId;
  readonly authAdmission: AuthAdmissionId;
  readonly authSession: AuthSessionId;
  readonly authVerification: AuthVerificationId;
  readonly browserProfile: BrowserProfileId;
  readonly browserTabGroup: BrowserTabGroupId;
  readonly tab: TabId;
  readonly tabGroup: TabGroupId;
  readonly taskGroup: TaskGroupId;
  readonly window: WindowId;
  readonly browserSource: BrowserSourceId;
  readonly causalChain: CausalChainId;
  readonly command: CommandId;
  readonly credential: CredentialId;
  readonly deployment: DeploymentId;
  readonly device: DeviceId;
  readonly delegation: DelegationId;
  readonly environment: EnvironmentId;
  readonly event: EventId;
  readonly grant: GrantId;
  readonly harnessInstance: HarnessInstanceId;
  readonly hostInstance: HostInstanceId;
  readonly knowledgeTopic: KnowledgeTopicId;
  readonly knowledgeNote: KnowledgeNoteId;
  readonly message: MessageId;
  readonly notification: NotificationId;
  readonly ownerEnrollment: OwnerEnrollmentId;
  readonly providerSession: ProviderSessionId;
  readonly run: RunId;
  readonly runAttempt: RunAttemptId;
  readonly executionNode: ExecutionNodeId;
  readonly runner: RunnerId;
  readonly securityAudit: SecurityAuditId;
  readonly securityEffect: SecurityEffectId;
  readonly thread: ThreadId;
  readonly request: RequestId;
  readonly trigger: TriggerId;
  readonly triggerWatchActivation: TriggerWatchActivationId;
  readonly triggerOccurrence: TriggerOccurrenceId;
  readonly triggerRevision: TriggerRevisionId;
  readonly user: UserId;
}

const uuidPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export function idSchema<K extends IdKind>(kind: K): z.ZodType<IdByKind[K], string> {
  return z
    .string()
    .regex(new RegExp(`^${idPrefixes[kind]}_${uuidPattern}$`, "i"))
    .transform((value) => value as IdByKind[K]);
}

export function createId<K extends IdKind>(kind: K): IdByKind[K] {
  return `${idPrefixes[kind]}_${globalThis.crypto.randomUUID()}` as IdByKind[K];
}

export const AuthAdmissionIdSchema = idSchema("authAdmission");
export const AttachmentIdSchema = idSchema("attachment");
export const AuthSessionIdSchema = idSchema("authSession");
export const ClientLoginIdSchema: z.ZodType<ClientLoginId, string> = z
  .string()
  .min(1)
  .max(512)
  .transform((value) => value as ClientLoginId);
export function clientLoginId(value: string): ClientLoginId {
  return ClientLoginIdSchema.parse(value);
}
export const BrowserProfileIdSchema = idSchema("browserProfile");
export const AgentConnectionIdSchema = idSchema("agentConnection");
export const AgentOperationIdSchema = idSchema("agentOperation");
export const BrowserTabGroupIdSchema = idSchema("browserTabGroup");
export const TaskGroupIdSchema = idSchema("taskGroup");
export const BrowserSourceIdSchema = idSchema("browserSource");
export const CausalChainIdSchema = idSchema("causalChain");
export const CommandIdSchema = idSchema("command");
export const DeploymentIdSchema = idSchema("deployment");
export const DelegationIdSchema = idSchema("delegation");
export const AssignmentIdSchema = DelegationIdSchema;
export const EnvironmentIdSchema = idSchema("environment");
export const EventIdSchema = idSchema("event");
export const GrantIdSchema = idSchema("grant");
export const HarnessInstanceIdSchema = idSchema("harnessInstance");
export const HostInstanceIdSchema = idSchema("hostInstance");
export const KnowledgeTopicIdSchema = idSchema("knowledgeTopic");
export const KnowledgeNoteIdSchema = idSchema("knowledgeNote");
export const MessageIdSchema = idSchema("message");
export const NotificationIdSchema = idSchema("notification");
export const ProviderSessionIdSchema = idSchema("providerSession");
export const RunIdSchema = idSchema("run");
export const RunAttemptIdSchema = idSchema("runAttempt");
export const ExecutionNodeIdSchema = idSchema("executionNode");
export const RunnerIdSchema = idSchema("runner");
export const ThreadIdSchema = idSchema("thread");
export const RequestIdSchema = idSchema("request");
export const TriggerIdSchema = idSchema("trigger");
export const TriggerWatchActivationIdSchema = idSchema("triggerWatchActivation");
export const TriggerOccurrenceIdSchema = idSchema("triggerOccurrence");
export const TriggerRevisionIdSchema = idSchema("triggerRevision");
export const UserIdSchema = idSchema("user");

export const BrowserSessionIdSchema = z
  .string()
  .regex(/^bsn_[0-9a-f-]{36}$/i)
  .brand<"BrowserSessionId">();
export type BrowserSessionId = z.infer<typeof BrowserSessionIdSchema>;

/**
 * Names no Browser Session. A page is included in a message by its tab; the session it was seen in
 * is only told where there is one, and a phone's own pages have none. API 80 apps read a session
 * on every page, so it is never left out.
 */
export const noBrowserSessionId = BrowserSessionIdSchema.parse(
  "bsn_00000000-0000-0000-0000-000000000000",
);

/** A page (tab) inside one Browser Session, as the Browser Runtime names it. */
export const BrowserSurfaceIdSchema = z.string().min(1).max(512).brand<"BrowserSurfaceId">();
export type BrowserSurfaceId = z.infer<typeof BrowserSurfaceIdSchema>;

export const SequenceSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .brand<"Sequence">();

export type Sequence = z.infer<typeof SequenceSchema>;

export const zeroSequence = "0" as Sequence;

export function compareSequence(left: Sequence, right: Sequence): number {
  const leftValue = BigInt(left);
  const rightValue = BigInt(right);
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

export const TeamChannelIdSchema = idSchema("teamChannel");

export const TeamGroupIdSchema = idSchema("teamGroup");

export const TeamInviteIdSchema = idSchema("teamInvite");

export const TeamLinkIdSchema = idSchema("teamLink");

export const TeamAgentRequestIdSchema = idSchema("teamAgentRequest");

export const TeamBlobIdSchema = idSchema("teamBlob");

export const TeamNoticeIdSchema = idSchema("teamNotice");

export const TeamMessageIdSchema = z
  .string()
  .max(19)
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807")
  .brand<"TeamMessageId">();
export type TeamMessageId = z.infer<typeof TeamMessageIdSchema>;

export const TabIdSchema = BrowserSurfaceIdSchema;
export type TabId = BrowserSurfaceId;
export const TabGroupIdSchema = z
  .string()
  .regex(/^tgp_[0-9a-f-]{36}$/u)
  .brand<"TabGroupId">();
export type TabGroupId = z.infer<typeof TabGroupIdSchema>;
export const WindowIdSchema = z
  .string()
  .regex(/^win_[0-9a-f-]{36}$/u)
  .brand<"WindowId">();
export type WindowId = z.infer<typeof WindowIdSchema>;
