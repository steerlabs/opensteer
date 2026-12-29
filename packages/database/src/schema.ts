import type {
  AgentGrant,
  AccessDecision,
  ToolScope,
  AgentOperationDecision,
  AgentOperationId,
  AgentOperationEnding,
  AgentOperationOutcome,
  AgentOperationState,
  AgentOperationTarget,
  AgentConnectionId,
  NotificationId,
  CommandRequestOutcome,
  DeviceFacts,
  DeviceId,
  DeviceKind,
  DevicePlatform,
  DeviceForm,
  DeviceDriverRole,
  TaskGroupId,
} from "@opensteer/core";
import type { MessageExecution, TaskPurpose } from "@opensteer/core";
import type { z } from "zod";
import type { ThreadCallerAuthority } from "./thread-caller.js";

import type {
  ChannelAccountId,
  ChannelConnectionIssueKind,
  ChannelConversationId,
  ChannelDeliveryId,
  ChannelIdentityId,
  ChannelIngressId,
  ChannelProvider,
  ChannelTransportKind,
  IntegrationConnectionId,
  PrincipalId,
} from "@opensteer/channel-core";
import type {
  AssignmentId,
  AssignmentOrigin,
  AssignmentReturnStatus,
  AssignmentStatus,
  AuthAccountId,
  AuthAdmissionId,
  AuthSessionId,
  AuthVerificationId,
  BrowserProfileId,
  BrowserSourceId,
  CausalChainId,
  CommandId,
  CredentialId,
  DelegationId,
  DeploymentId,
  DeploymentShape,
  EnvironmentId,
  ExecutionNodeId,
  ExecutionPreferences,
  GrantId,
  HarnessAccentColor,
  HarnessId,
  HarnessInstanceId,
  HarnessInstanceStateKind,
  HostInstanceId,
  MarkColor,
  MessageAuthor,
  MessageId,
  MessageKind,
  ModelSelection,
  PersonalRemoteSessionDelivery,
  ProviderContinuationIdentity,
  ProviderSessionId,
  ReplyTarget,
  Request,
  RequestId,
  RunAttemptId,
  RunFailure,
  RunId,
  RunInterruptedCause,
  RunStartHoldReason,
  RunnerId,
  SecurityAuditId,
  ThreadAccessMode,
  ThreadDoneBy,
  ThreadDoneReason,
  QuietTaskDays,
  ThreadIconSource,
  ThreadId,
  ThreadInputPolicy,
  ThreadInputState,
  ThreadTitleSource,
  TriggerId,
  TriggerOccurrenceId,
  TriggerRevisionId,
  TriggerWatchActivationId,
  UserId,
  IconName,
} from "@opensteer/core";
import type {
  CanonicalDesktopAppIdentity,
  ComputerAppIdentity,
  IntegrationAccess,
  IntegrationConnectionMethod,
  IntegrationGrantId,
  IntegrationInstallationId,
  IntegrationInstallManifest,
  IntegrationServerId,
  IntegrationToolId,
  LocalMcpServerSetup,
} from "@opensteer/integration-core";
import type {
  IntegrationAuthAttemptFailureReason,
  IntegrationAuthAttemptFlow,
  IntegrationAuthAttemptId,
} from "@opensteer/integration-core/ports";
import type {
  BrowserEngine,
  BrowserSessionId,
  BrowserSessionOpenerRecord,
  BrowserTabOpenBinding,
  HarnessInstanceCatalog,
  HarnessModelDescriptor,
  StoredDevicePolicy,
  RunnerAuxiliaryFrameFence,
  RunnerDevice,
  RunnerModuleName,
  RunnerModules,
  ShellAuditEvent,
  ShellCloseReason,
  ShellSessionId,
} from "@opensteer/protocol";
import type {
  AutomationPausedBy,
  AutomationScript,
  TriggerScriptEvent,
  TriggerSource,
} from "@opensteer/triggers";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { ColumnType, Generated, Selectable } from "kysely";
import type {
  ClientChangesTable,
  ClientSyncStateTable,
  FinishIntent,
  PersonalAttentionTable,
  PlaceView,
  RunnerEventReceiptTable,
  ToolCallTable,
  ToolOutputImageTable,
  TranscriptItemTable,
} from "./personal-state-schema.js";

export type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
export type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
export type JsonColumn<T> = ColumnType<T, T, T>;

export type MainComputerStayed = NonNullable<MainComputerStatus["stayed"]>;

export interface DeploymentTable {
  id: DeploymentId;
  singletonKey: "primary";
  activeHostInstanceId: HostInstanceId;
  canonicalOrigin: string;
  lifecycle: "active" | "transferring" | "sealed";
  createdAt: Timestamp;
  updatedAt: Timestamp;
  deploymentShape: JsonColumn<DeploymentShape>;
  /** Raised by each adoption on another computer; starts at 1. */
  epoch: Generated<number>;
  /** Replaced on Restore and carried on Change; mixed into deterministic MCP token derivation. */
  tokenDerivationSalt: Generated<string | null>;
}

/** A Host instance that ran this Deployment before an adoption moved it to another computer. */
export interface DeploymentPredecessorTable {
  hostInstanceId: HostInstanceId;
  epoch: number;
  /** Public keys only: what that Host signed long-lived credentials with. */
  verificationKeys: JsonColumn<readonly { readonly algorithm: "Ed25519"; readonly spki: string }[]>;
  supersededAt: Timestamp;
  /** The address that Host was reached at; null on rows recorded before it was kept. */
  publicOrigin: string | null;
}

/**
 * One row on a Home the Account manages. A standalone Home keeps it only during restore review.
 * Written only by the main computer's services (lease, seal, backups, moving Opensteer).
 */
export interface MainComputerTable {
  restoreId: Generated<string | null>;
  restoreStandalone: Generated<boolean>;
  singletonKey: "primary";
  /**
   * When this Host's lease runs out, as it counts it; null while it holds none. What
   * `homeWorkHeld` reads; the lease keeper clears it at every start and as soon as it runs out.
   */
  leaseUntil: NullableTimestamp;
  leaseRenewedAt: NullableTimestamp;
  /** Sealed for this transfer: it starts nothing more here until unsealed. */
  sealedTransferId: string | null;
  sealedAt: NullableTimestamp;
  /** The Account moved Opensteer to another computer at this epoch. Final. */
  supersededEpoch: number | null;
  supersededAt: NullableTimestamp;
  lastBackupAt: NullableTimestamp;
  /** A backup is being written now; cleared when it ends and at every Host start. */
  backupStartedAt: NullableTimestamp;
  /** The move this Home started, step by step (`MainComputerChangeRecord`). */
  change: JsonColumn<Record<string, unknown>> | null;
  /** Why the last move ended by itself; null after any other, and once a new one starts. */
  stayed: Generated<MainComputerStayed | null>;
  /** Durable pending completion written by `deployment-transfer adopt` until the Account confirms. */
  pendingCompletionTransferId: Generated<string | null>;
  pendingCompletionToken: Generated<string | null>;
  /** A Cloud Computer of the account is ready for this Opensteer to move to. */
  waitingCloudComputerId: Generated<string | null>;
  /** Cloud Computer ids the person answered "Not now" for, or stopped moving to. */
  declinedCloudComputerIds: Generated<readonly string[]>;
  /** The Account refused this computer's proof for its time: its date and time are wrong. */
  clockWrongAt: Generated<Date | null>;
  /**
   * The Account was asked for a lease and gave none: "Opensteer is paused". A lease that only ran
   * out, or that a start has yet to ask for, is no pause. Null again as soon as one is granted.
   */
  pausedAt: Generated<Date | null>;
  /** With `pausedAt`: a newer start of this same Opensteer holds the lease; this process waits. */
  leaseTakenAt: Generated<Date | null>;
  /** Backup state for this computer. Older releases wrote pending uploads by scope here.
   * A restored Cloud Computer keeps only `restoredFrom`, the reviewed snapshot time. */
  pendingBackups: Generated<Record<string, unknown>>;
  updatedAt: Generated<Date>;
}

/**
 * One row on a Home that works for a company: joined to its server (`server`), or given its rules
 * by IT in the System folder (`folder`); absent on every other Home. A computer locked to a server
 * this Home has not joined has the row too, with no key.
 * Written only by `apps/host/src/company`. What is in force is read from memory (`companyOf`),
 * never from here, except whether new work is held.
 */
export interface CompanyConnectionTable {
  singletonKey: "primary";
  source: Generated<"server" | "folder">;
  /** The company server's origin, which is the company's identity. */
  server: Generated<string | null>;
  /** What the company calls itself: as its rules say, else as it said when this Home joined. */
  name: Generated<string | null>;
  supportUrl: Generated<string | null>;
  /** Joined under a lock. Only the company ends it: moving the Home does not. */
  locked: Generated<boolean>;
  person: ColumnType<CompanyPerson | null, CompanyPerson | null | undefined, CompanyPerson | null>;
  /** The Host instance `keySealed` was made for: another one trades it for its own first. */
  instance: Generated<string | null>;
  /** The key this Home checks in with, sealed with its credential key; erased when it ends. */
  keySealed: Generated<Buffer | null>;
  /** A key to trade that one for, sent and not answered yet: either may be the live one. */
  nextKeySealed: Generated<Buffer | null>;
  /** The last good rules, as sent (`CompanyBundle`), in JSON. */
  rules: Generated<string | null>;
  /** Always those of `rules`, stored in the same step. */
  secretsVersion: Generated<string | null>;
  secretsSealed: Generated<Buffer | null>;
  /** Why new work waits, a finished sentence. */
  heldBecause: Generated<string | null>;
  /** New work waits from then on without a further good answer. Null: no such limit. */
  freshUntil: NullableTimestamp;
  /** What the server last said of this key. A failure to answer is not kept. */
  lastAnswer: Generated<"ok" | "no-rules" | "unknown" | "ended" | null>;
  /** When it last answered well. */
  lastAnswerAt: NullableTimestamp;
  /** Since when this Home belongs to it. Joining the same one again keeps it. */
  joinedAt: NullableTimestamp;
  /** The person left: the key goes back to the server and what the company gave is taken away. */
  leftAt: NullableTimestamp;
  /** The latest moment this Home's clock has shown here. */
  updatedAt: Generated<Date>;
}
interface CompanyPerson {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export interface UserTable {
  id: UserId;
  displayName: string;
  email: string;
  emailVerified: boolean;
  image: string | null;

  disabledAt: NullableTimestamp;
  /** On a team, the Account revision of `displayName`; 0 until one is verified. */
  nameRevision: Generated<string>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AuthAccountTable {
  id: AuthAccountId;
  accountId: string;
  providerId: string;
  userId: UserId;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: NullableTimestamp;
  refreshTokenExpiresAt: NullableTimestamp;
  scope: string | null;
  password: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface NotificationPreviewKeyTable {
  userId: UserId;
  installationId: string;
  authSessionId: AuthSessionId;
  accountId: string;
  keyId: string;
  encryptedKey: Buffer;
  encryptionKeyVersion: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AuthSessionTable {
  deviceId: Generated<DeviceId | null>;
  memberGeneration: ColumnType<string | null, string | null | undefined, string | null>;
  id: AuthSessionId;
  userId: UserId;
  token: string;
  expiresAt: Timestamp;
  ipAddress: string | null;
  userAgent: string | null;
  absoluteExpiresAt: Timestamp;
  deviceLabel: string;
  lastSeenAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  createdVia: ColumnType<string | null, string | null | undefined, string | null>;
  accountIssuer: ColumnType<string | null, string | null | undefined, string | null>;
  accountSubject: ColumnType<string | null, string | null | undefined, string | null>;
  grantId: ColumnType<string | null, string | null | undefined, string | null>;
  /** When the person last signed in to their Opensteer account, as the Account's grant said. */
  signedInAt: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

/**
 * Generation fence for a Host-local session minted through a Personal remote
 * route. The Better Auth session remains the sole user session record; this
 * row makes remote reachability independently and immediately revocable.
 */
interface PersonalRemoteSessionTable {
  authSessionId: AuthSessionId;
  /**
   * The presentation family this session was minted for. Durable so a
   * credential cannot switch families: a header token offered as a cookie, or
   * a cookie offered in an Authorization header, is not this session.
   */
  delivery: PersonalRemoteSessionDelivery;
  routeGeneration: ColumnType<string, number | string, number | string>;
  routeKind: "connect" | "private";
  routeOrigin: string;
  createdAt: Timestamp;
  /**
   * The Account grant (its `jti`) a browser's session was exchanged from; null for an app's
   * session. The Home ends the session once the Account says that browser's sign-in ended.
   */
  accountGrantId: ColumnType<string | null, string | null | undefined, string | null>;
  /** When the Account last vouched for that grant; set exactly when the grant is. */
  accountGrantConfirmedAt: ColumnType<Date | null, Date | null | undefined, Date | null>;
}

interface PersonalRemoteAccessTable {
  singletonKey: "personal";
  generation: ColumnType<string, number | string, number | string>;
  mode: "off" | "connect" | "private";
  routeOrigin: string | null;
  legacyRouteOrigins: ColumnType<readonly string[], string | undefined, string>;
  legacyRouteOriginsExpiresAt: ColumnType<Date | null, Date | null | undefined, Date | null>;
  pendingRehomeOrigin: ColumnType<string | null, string | null | undefined, string | null>;
  updatedAt: Timestamp;
}

type PersonalRemoteAccountOperation = { readonly id: string } & (
  | { readonly kind: "activate" }
  | { readonly kind: "unlink" }
  | {
      readonly kind: "projection";
      readonly projection: {
        readonly accessRoute: import("@opensteer/protocol").PersonalHostAccessRouteEnvelope | null;
        readonly generation: number;
        readonly state: "disabled" | "offline" | "ready";
      };
    }
  | {
      readonly kind: "revoke";
      readonly request: { readonly hostInstanceId: HostInstanceId; readonly operationId: string };
    }
);

interface PersonalRemoteAccountLinkTable {
  accountOperation: Generated<PersonalRemoteAccountOperation | null>;
  singletonKey: "opensteer-account";
  challengeId: string;
  grantId: string;
  issuer: string;
  hostCredential: string;
  linkGeneration: string;
  state: "activating" | "active";
  subject: string;
  linkedAt: Timestamp;
  updatedAt: Timestamp;
}

interface PersonalRemoteSessionGrantUseTable {
  grantId: string;
  generation: ColumnType<string, number | string, number | string>;
  consumedAt: Timestamp;
}

export interface AuthVerificationTable {
  id: AuthVerificationId;
  identifier: string;
  value: string;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AuthRateLimitTable {
  id: string;
  key: string;
  count: number;
  lastRequest: ColumnType<string, number | string, number | string>;
}

interface AuthSsoProviderTable {
  id: string;
  issuer: string;
  oidcConfig: string | null;
  samlConfig: string | null;
  userId: UserId;
  providerId: string;
  organizationId: string | null;
  domain: string;
}

interface AuthAdmissionTable {
  id: AuthAdmissionId;
  purpose: "setup" | "recovery" | "invitation";
  subjectSelector: string;
  browserNonceHash: string;
  reservedEmail: string | null;
  reservedAt: NullableTimestamp;
  expiresAt: Timestamp;
  consumedAt: NullableTimestamp;
  consumedBy: UserId | null;
  createdAt: Timestamp;
}

export interface AuthJwkTable {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: Timestamp;
  expiresAt: NullableTimestamp;
  alg: Generated<string | null>;
  crv: Generated<string | null>;
}

interface HostOAuthClientTable {
  id: string;
  clientId: string;
  clientSecret: string | null;
  disabled: boolean;
  skipConsent: boolean | null;
  enableEndSession: boolean | null;
  subjectType: string | null;
  scopes: ColumnType<readonly string[] | null, readonly string[] | null, readonly string[] | null>;
  userId: UserId | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  name: string | null;
  uri: string | null;
  icon: string | null;
  contacts: ColumnType<
    readonly string[] | null,
    readonly string[] | null,
    readonly string[] | null
  >;
  tos: string | null;
  policy: string | null;
  softwareId: string | null;
  softwareVersion: string | null;
  softwareStatement: string | null;
  redirectUris: ColumnType<readonly string[], readonly string[], readonly string[]>;
  postLogoutRedirectUris: ColumnType<
    readonly string[] | null,
    readonly string[] | null,
    readonly string[] | null
  >;
  tokenEndpointAuthMethod: string | null;
  grantTypes: ColumnType<
    readonly string[] | null,
    readonly string[] | null,
    readonly string[] | null
  >;
  responseTypes: ColumnType<
    readonly string[] | null,
    readonly string[] | null,
    readonly string[] | null
  >;
  requirePkce: boolean | null;
  referenceId: string | null;
  metadata: JsonColumn<unknown> | null;
  clientDiscoveryId: Generated<string | null>;
  clientCredentialsScopes: Generated<readonly string[] | null>;
  backchannelLogoutUri: Generated<string | null>;
  backchannelLogoutSessionRequired: Generated<boolean | null>;
  applicationType: Generated<string | null>;
  jwks: Generated<string | null>;
  jwksUri: Generated<string | null>;
  dpopBoundAccessTokens: Generated<boolean | null>;
}

interface HostOAuthRefreshTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: AuthSessionId;
  userId: UserId;
  referenceId: string | null;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  revoked: NullableTimestamp;
  authTime: NullableTimestamp;
  scopes: ColumnType<readonly string[], readonly string[], readonly string[]>;
  authorizationCodeId: Generated<string | null>;
  resources: Generated<readonly string[] | null>;
  requestedUserInfoClaims: Generated<readonly string[] | null>;
  rotatedAt: NullableTimestamp;
  rotationReplayResponse: Generated<string | null>;
  rotationReplayExpiresAt: NullableTimestamp;
  confirmation: Generated<unknown | null>;
}

interface HostOAuthAccessTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: AuthSessionId;
  userId: UserId | null;
  referenceId: string | null;
  refreshId: string | null;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  scopes: ColumnType<readonly string[], readonly string[], readonly string[]>;
  authorizationCodeId: Generated<string | null>;
  resources: Generated<readonly string[] | null>;
  requestedUserInfoClaims: Generated<readonly string[] | null>;
  revoked: NullableTimestamp;
  confirmation: Generated<unknown | null>;
}

interface HostOAuthConsentTable {
  id: string;
  clientId: string;
  userId: UserId | null;
  referenceId: string | null;
  scopes: ColumnType<readonly string[], readonly string[], readonly string[]>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  resources: Generated<readonly string[] | null>;
  requestedUserInfoClaims: Generated<readonly string[] | null>;
}

interface HostOAuthResourceTable {
  id: string;
  identifier: string;
  name: string;
  accessTokenTtl: number | null;
  refreshTokenTtl: number | null;
  signingAlgorithm: string | null;
  signingKeyId: string | null;
  allowedScopes: ColumnType<
    readonly string[] | null,
    readonly string[] | null,
    readonly string[] | null
  >;
  customClaims: JsonColumn<unknown> | null;
  dpopBoundAccessTokensRequired: boolean | null;
  disabled: boolean | null;
  createdAt: NullableTimestamp;
  updatedAt: NullableTimestamp;
  policyVersion: number | null;
  metadata: JsonColumn<unknown> | null;
}

interface HostOAuthClientResourceTable {
  id: string;
  clientId: string;
  resourceId: string;
  metadata: JsonColumn<unknown> | null;
  createdAt: NullableTimestamp;
}

interface HostOAuthClientAssertionTable {
  id: string;
  expiresAt: Timestamp;
}

/**
 * Short-lived authorization from one fresh local administrator session to
 * attach this existing Deployment to one authenticated Opensteer Account.
 * The raw credential is returned once and only its digest is stored.
 */
interface HostAccountAdoptionProofTable {
  id: string;
  credentialHash: string;
  deploymentId: DeploymentId;
  hostInstanceId: HostInstanceId;
  hostKeyFingerprint: string;
  canonicalOrigin: string;
  authorizedByUserId: UserId;
  authorizedBySessionId: AuthSessionId;
  expectedIssuer: string | null;
  expectedSubject: string | null;
  expiresAt: Timestamp;
  consumedAt: NullableTimestamp;
  completedAt: NullableTimestamp;
  createdAt: Timestamp;
}

interface OwnerEnrollmentTable {
  id: string;
  tokenHash: string;
  kind: "initial" | "recovery";
  idempotencyKey: string;
  requestFingerprint: string;
  expiresAt: Timestamp;
  consumedAt: NullableTimestamp;
  consumedBy: UserId | null;
  createdAt: Timestamp;
}

interface RunnerTable {
  deviceProfile: Generated<"iphone" | "android-screen" | null>;
  id: RunnerId;
  ownerKind: "deployment" | "user";
  ownerUserId: UserId | null;
  name: string;
  updateRequired: Generated<"agent-phone-outdated" | "runner-outdated" | null>;
  kind: "main" | "local" | "managed";
  /** A temporary computer: removed once its Runner has been gone past a grace. From its enrollment. */
  ephemeral: Generated<boolean>;
  publicKeyPem: string;
  publicKeyFingerprint: string;
  enrollmentTokenHash: string;
  capabilities: JsonColumn<readonly string[]>;
  /** Immutable grant from the enrollment; an advertisement must be a subset. */
  allowedModules: JsonColumn<readonly RunnerModuleName[]>;
  /** The last advertisement, module by module, exactly as it was signed. */
  moduleDescriptors: JsonColumn<RunnerModules>;
  /** What the computer says it is, from its last signed hello; null until it says. */
  device: JsonColumn<RunnerDevice | null>;
  /** Stable OS boot identity from the Runner's last signed hello; null until reported. */
  machineBootId: Generated<string | null>;
  /** The last Runner boot that said it was asked to stop; its lost Runs are restarts, not crashes. */
  stoppingBootId: Generated<string | null>;
  connectionGeneration: ColumnType<string, number | string, number | string>;
  enrolledAt: Timestamp;
  lastSeenAt: NullableTimestamp;
  revokedAt: NullableTimestamp;
  /**
   * Set when Opensteer was restored from a backup: the Runner is refused until its owner, signed
   * in again, binds a new session to it with its own key. A device nobody signs in on is added
   * again instead.
   */
  signInRequiredAt: Generated<Date | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * One SSH connection from one Run to one computer.
 *
 * The row is written before the target is asked to serve it, so a Host that
 * dies mid-open still leaves a session it can end at startup. `caller_runner_id`
 * and `requested_by` are recorded rather than joined: history has to stay
 * readable after the calling machine is gone.
 */
interface MachineAccessSessionTable {
  id: ShellSessionId;
  runnerId: RunnerId;
  runId: RunId;
  threadId: ThreadId;
  requestedBy: UserId;
  callerRunnerId: RunnerId;
  /** The caller's machine name snapshotted at admission, never re-joined. */
  callerMachineName: string;
  threadTitle: string;
  policyRevision: number;
  state: "pending" | "active" | "ended";
  startedAt: Timestamp;
  endedAt: NullableTimestamp;
  endReason: ShellCloseReason | null;
  bytesIn: ColumnType<string, number | string | undefined, number | string>;
  bytesOut: ColumnType<string, number | string | undefined, number | string>;
  /**
   * The connection whose lineage the Run that opened it is in, with the grant it was admitted
   * under: the session is then an attempt in that connection's Disconnect set (rule 3).
   */
  connectionId: Generated<string | null>;
  admittedGrantRevision: Generated<number | null>;
  admittedAccessMode: Generated<ThreadAccessMode | null>;
  /** The exact `shell` stream of the target Runner that was asked to serve it. */
  targetFence: Generated<RunnerAuxiliaryFrameFence | null>;
  /** The target's own close receipt on that stream, or the moment contact with it was lost. */
  terminalEvidenceAt: Generated<Date | null>;
  contactLostAt: Generated<Date | null>;
}

/** One audited SSH request, exactly as the target's helper reported it. */
interface MachineAccessEventTable {
  id: Generated<string>;
  sessionId: ShellSessionId;
  at: Timestamp;
  event: JsonColumn<ShellAuditEvent>;
}

interface ExecutionEnvironmentTable {
  id: EnvironmentId;
  name: string;
  kind: "main" | "local" | "managed";
  runnerId: RunnerId | null;
  capabilities: JsonColumn<readonly string[]>;
  createdAt: Timestamp;
}

export interface RunnerEnrollmentScreenSetup {
  readonly deviceId: DeviceId | null;
  readonly access: "read" | "read-write" | null;
  readonly identityHash: string | null;
}

interface RunnerEnrollmentTable {
  initialAccess: Generated<import("@opensteer/protocol").DeviceInitialAccess | null>;
  preparedIdentity: Generated<{
    readonly runnerId: RunnerId;
    readonly publicKeyPem: string;
  } | null>;
  issuanceModules: Generated<readonly RunnerModuleName[] | null>;
  deviceProfile: Generated<"iphone" | "android-screen" | null>;
  /**
   * An Android screen enrollment (`android-screen`): the phone the helper that redeems it becomes
   * the screen of, as resolved when it was minted (null: a new phone), and what agents may do with
   * it. Null for every other enrollment, an older helper's included.
   */
  screenSetup: Generated<RunnerEnrollmentScreenSetup | null>;
  id: string;
  name: string;
  tokenHash: string;
  allowedModules: JsonColumn<readonly RunnerModuleName[]>;
  /** Null when the deployment authored the enrollment rather than a person. */
  createdBy: UserId | null;
  ownerKind: "deployment" | "user";
  ownerUserId: UserId | null;
  idempotencyKey: string;
  requestFingerprint: string;
  runnerKind: "main" | "local" | "managed";
  /** The computer redeeming it is temporary: it exists only while it is connected. */
  ephemeral: Generated<boolean>;
  expiresAt: Timestamp;
  consumedAt: NullableTimestamp;
  runnerId: RunnerId | null;
  createdAt: Timestamp;
}

/**
 * One configured AI engine profile on one execution environment. A profile is
 * never hard-deleted: archived Threads and their Runs point at it forever, so
 * removal is a `removedAt` tombstone that stops the profile feeding desired
 * state while its history stays readable.
 */
interface HarnessInstanceTable {
  id: HarnessInstanceId;
  /** A provider refusal the local catalog has not caught up with yet. */
  authRefusedAt: NullableTimestamp;
  authRefusedRunId: RunId | null;
  environmentId: EnvironmentId;
  accentColor: Generated<HarnessAccentColor | null>;
  driverKind: HarnessId;
  name: string;
  config: JsonColumn<unknown>;
  runtimeRevision: number;
  stateKind: HarnessInstanceStateKind;
  enabled: boolean;
  /** Which account of this driver a person means when they name none. */
  isDefault: boolean;
  /** Who this account talks to; one of the sources its engine declares. */
  sourceId: string;
  /** Models the person says this account runs that its engine does not list. */
  extraModels: Generated<readonly HarnessModelDescriptor[]>;
  /** The account of a former main computer it took the place of. */
  cameFrom: HarnessInstanceId | null;
  /** Who was signed in to that one, for the person alone. */
  wasSignedInAs: string | null;
  /** The company's key of an account it gave (`CompanyRules.accounts`); null for the person's own. */
  providedBy: Generated<string | null>;
  /** What of the company's entry and secret the account was last set up with. */
  providedDigest: Generated<string | null>;
  /** The company starts new tasks on it, and the Home took it as the person's last choice, once. */
  providedStart: Generated<boolean>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  removedAt: NullableTimestamp;
}

/**
 * What a Runner last reported an AI engine can do in one environment. Request
 * paths read this durable answer instead of requiring a live socket. Dispatch
 * re-asks the live Runner before a run starts, which keeps a stale row costing
 * at most a queued run that fails honestly — never a wrong placement.
 */
interface HarnessCatalogTable {
  environmentId: EnvironmentId;
  harnessInstanceId: HarnessInstanceId;
  catalog: JsonColumn<HarnessInstanceCatalog>;
  capturedAt: Timestamp;
  lastReadyAt: Generated<Date | null>;
  retained: Generated<boolean>;
}

/**
 * What one person chose last about how their work runs, kept by the Host so
 * every app they open starts a Thread from the same place. One row per person,
 * rewritten in full on each choice: the record is small, and the merge rule
 * that produces it lives in `@opensteer/core` where every caller shares it.
 *
 * Everything here is a hint about intent. A Thread re-validates the account,
 * model and access mode against live catalogs when it starts, so a stale row
 * costs a person one re-pick, never a wrong placement.
 */

interface SecurityAuditTable {
  id: SecurityAuditId;
  actorUserId: UserId | null;
  actorSessionId: AuthSessionId | null;

  action: string;
  targetType: string;
  targetId: string | null;
  requestId: string | null;
  metadata: JsonColumn<Readonly<Record<string, unknown>>>;
  createdAt: Timestamp;
}

export interface ThreadTable {
  rewindOrdinal: Generated<number>;
  forkAfterMessageId: Generated<MessageId | null>;
  markedUnreadAt: Generated<Date | null>;
  snoozedUntil: Generated<Date | null>;
  forkedFrom: Generated<{
    threadId: ThreadId;
    title: string;
    messageId?: MessageId;
    copyMessageId?: MessageId;
    original?: { threadId: ThreadId; messageId: MessageId };
    chatOnly?: string;
  } | null>;
  askedAt: Timestamp;
  doneAt: Generated<Date | null>;
  /** Set only while Done, when the Host moved the task there because nothing touched it. */
  doneReason: Generated<ThreadDoneReason | null>;
  /** Who marked the task Done: the person, an agent/automation, or quiet auto-close. */
  doneBy: Generated<ThreadDoneBy | null>;
  pendingRequestCount: Generated<number>;
  revision: Generated<string>;
  nextTranscriptPosition: Generated<string>;
  inputQueueRevision: Generated<string>;
  lastReplyMessageId: Generated<MessageId | null>;
  lastReplyPreview: Generated<string | null>;
  failureCode: Generated<string | null>;
  failureProviderCode: Generated<string | null>;
  failurePreview: Generated<string | null>;
  usageLimitResetAt: Generated<Date | null>;
  limitRecovery: Generated<import("@opensteer/core").ThreadLimitRecovery | null>;
  /** What it left running after its replies. */
  backgroundWork: Generated<import("./background-work-store.js").TaskBackgroundWork | null>;
  /** The to-do list its agent last wrote. */
  taskList: Generated<import("./task-list-store.js").HeldTaskList | null>;
  runStartHoldReason: Generated<RunStartHoldReason | null>;
  /** Unresolved unproven-stop Run whose boot containment has not yet been confirmed. */
  unconfirmedStopRunId: Generated<RunId | null>;
  latestRunCompletedAt: Generated<Date | null>;
  latestDirectMessageAt: Generated<Date | null>;
  latestPlace: Generated<PlaceView | null>;
  removedAt: Generated<Date | null>;
  inputQueuePaused: Generated<boolean>;
  inputQueuePausedBy: Generated<UserId | null>;
  accessMode: ThreadAccessMode;

  purpose: TaskPurpose;
  id: ThreadId;
  lineageRootThreadId: ThreadId;

  /**
   * Where the Thread is placed: null at the top (a sidebar task when its purpose is `task`, see
   * `isSidebarTask`), otherwise inside that task. Never where a result returns; that is its
   * delegation's. Only ever cleared, by a delegation that promotes it to the top.
   */
  parentThreadId: ThreadId | null;
  title: string;
  titleSource: Generated<ThreadTitleSource>;
  icon: IconName | null;
  iconSource: ThreadIconSource;
  color: MarkColor;
  /** In its person's Pinned list. Cleared when it is marked Done. */
  pinned: Generated<boolean>;
  /** Where it stands in its list (`TaskOrderKeySchema`, `collate "C"`); the top when written. */
  orderKey: Generated<string>;
  folder: Generated<string | null>;
  /**
   * It was on the main computer when that changed, and is still to be placed on the new one
   * (`following-work.ts`). Nothing of it starts until then.
   */
  followsMainComputer: Generated<boolean>;
  /** The person's group it is in (`task_groups`). Kept while it is Pinned or Done. */
  groupId: Generated<TaskGroupId | null>;
  /** The person talks with it as with someone they text; see `Thread.chat`. */
  chat: Generated<boolean>;
  environmentId: EnvironmentId;
  /**
   * The task's choice: the account, model and access mode its next Run starts on. Choosing
   * changes only these; the Run that starts next applies them to its provider session.
   */
  harnessInstanceId: HarnessInstanceId;
  modelSelection: JsonColumn<ModelSelection>;
  status: "idle" | "running" | "waiting" | "failed" | "archived";
  createdBy: UserId;
  createdByPrincipalId: PrincipalId;
  nextMessageSequence: Generated<string>;
  nextRunOrdinal: Generated<number>;
  /** The connected agent whose lineage this task is in; immutable, inherited by child tasks. */
  originConnectionId: Generated<string | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface MessageTable {
  published: Generated<boolean>;
  addressedToUserId: Generated<UserId | null>;
  phase: Generated<import("@opensteer/core").MessagePhase | null>;
  quote: Generated<import("@opensteer/core").MessageQuote | null>;
  author: JsonColumn<MessageAuthor>;
  id: MessageId;
  threadId: ThreadId;
  runId: RunId | null;
  sequence: ColumnType<string, number | string, number | string>;
  kind: MessageKind;
  actorPrincipalId: PrincipalId;
  content: JsonColumn<readonly unknown[]>;
  /** Where a person sent it from; null for every other author and older apps. */
  origin: Generated<import("@opensteer/core").MessageOrigin | null>;
  /** Edits a person made while it waited; `content` is always the latest. */
  revision: Generated<number>;
  editedAt: Generated<Date | null>;
  createdAt: Timestamp;
}

/** Every version of an edited message, revision 0 being the original. Append-only. */
export interface MessageRevisionTable {
  messageId: MessageId;
  revision: number;
  content: JsonColumn<readonly unknown[]>;
  author: JsonColumn<MessageAuthor>;
  deviceLabel: string | null;
  createdAt: Timestamp;
}

export interface AttachmentTable {
  id: string;

  uploaderId: UserId;
  name: string;
  mediaType: string;
  sizeBytes: number;
  kind: "image" | "file" | null;
  width: number | null;
  height: number | null;
  sha256: string | null;
  state: "uploading" | "ready" | "deleting";
  idempotencyKey: string;
  requestFingerprint: string;
  messageId: MessageId | null;
  threadId: ThreadId | null;
  /** The question this file answers, from the moment the person answered it. */
  requestId: Generated<RequestId | null>;
  /**
   * This Home saw every use of the file since its upload, and the only one is the message that owns
   * it. Once false it stays false (`withdrawn-files.ts`).
   */
  soleUse: Generated<boolean>;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

export interface ThreadInputTable {
  /** Applied only as the message starts a Run. */
  execution: Generated<MessageExecution | null>;
  approvalSort: Generated<number>;
  freshContext: Generated<boolean>;
  assignmentId: Generated<AssignmentId | null>;
  actorPrincipalId: PrincipalId;
  authoritySource: JsonColumn<Readonly<Record<string, unknown>>>;
  cancelReason: string | null;
  causalChainId: CausalChainId;
  deliveredAt: NullableTimestamp;
  idempotencyKey: string;

  messageId: MessageId;
  policy: ThreadInputPolicy;
  /** Where waiting work stands in line; admission takes the lowest first. */
  queueRank: ColumnType<string, number | string, number | string>;
  replyTarget: JsonColumn<ReplyTarget | null>;
  requestFingerprint: string;
  requestedBy: UserId;
  runId: RunId | null;
  state: ThreadInputState;
  steerCommandId: CommandId | null;
  threadId: ThreadId;
  /** A device's edit lease; all three are set together. Expired leases count as absent. */
  editLeaseId: Generated<string | null>;
  editLeaseSessionId: Generated<AuthSessionId | null>;
  editLeaseDeviceLabel: Generated<string | null>;
  editLeaseExpiresAt: Generated<Date | null>;
  /** The connected agent this input came from, directly or through its lineage. */
  connectionId: Generated<string | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface CausalChainTable {
  createdAt: Timestamp;
  id: CausalChainId;
  rootMessageId: MessageId | null;
  rootOccurrenceId: TriggerOccurrenceId | null;
  rootWatchActivationId: Generated<TriggerWatchActivationId | null>;
  rootWatchObservationId: Generated<string | null>;
}

/** Frozen when work is first claimed. Survives replacement attempts and history rebudgeting. */
export interface RunReportContext {
  readonly executionChange?: import("@opensteer/protocol/transcript").RunExecutionChange;
  readonly messageIds: readonly MessageId[];
  readonly omittedCount: number;
  readonly throughSequence: string | null;
}

export interface RunInitialContext {
  readonly forkAfterMessageId?: MessageId;
  /** Historical evidence is frozen here. It never enters the task as a new message. */
  readonly activity?: readonly import("@opensteer/core").Message[];
  readonly finalized?: true;
  readonly messageIds: readonly MessageId[];
  readonly omittedCount: number;
  readonly throughSequence: string | null;
}

export interface RunTable {
  nativeTurnId: Generated<string | null>;
  revision: Generated<string>;
  latestPlace: Generated<PlaceView | null>;
  terminalReplyMessageId: Generated<MessageId | null>;
  finishIntent: Generated<FinishIntent | null>;
  /** The digest of the last Runner statement this Run admitted; it outlives the Run's receipts. */
  lastRunnerDigest: Generated<Buffer | null>;
  maintenance: Generated<import("@opensteer/core").RunMaintenance | null>;
  personWaited: Generated<boolean>;
  doneWhenFinished: Generated<boolean>;
  assignmentId: Generated<AssignmentId | null>;
  initialContext: ColumnType<
    RunInitialContext | null,
    RunInitialContext | null | undefined,
    RunInitialContext | null
  >;

  providerSessionId: ProviderSessionId | null;
  reportContext: ColumnType<
    RunReportContext | null,
    RunReportContext | null | undefined,
    RunReportContext | null
  >;
  accessMode: ThreadAccessMode;
  activationInputId: MessageId;
  causalChainId: CausalChainId;
  id: RunId;
  threadId: ThreadId;
  environmentId: EnvironmentId;
  failure: ColumnType<RunFailure | null, RunFailure | null | undefined, RunFailure | null>;
  providerRetry: ColumnType<
    import("@opensteer/core").RunRetry | null,
    import("@opensteer/core").RunRetry | null | undefined,
    import("@opensteer/core").RunRetry | null
  >;
  harnessInstanceId: HarnessInstanceId;
  modelSelection: JsonColumn<ModelSelection>;
  replyTarget: JsonColumn<ReplyTarget | null>;
  requestedBy: UserId;

  actorPrincipalId: PrincipalId;
  authoritySource: JsonColumn<Readonly<Record<string, unknown>>>;
  runOrdinal: number;
  seedInputId: MessageId;
  /** The live voice call this Run carries; null for every other Run. */
  voiceSessionId: Generated<string | null>;
  /** The task's origin connection, otherwise its activating input's; null for owner work. */
  connectionId: Generated<string | null>;
  admittedGrantRevision: Generated<number | null>;
  admittedAccessMode: Generated<ThreadAccessMode | null>;
  nextRunnerOrdinal: Generated<number>;
  /** The binding generation this Run acquired; null until it has one. */
  bindingGeneration: Generated<number | null>;
  /** `background` once its engine finished a turn with background work still running. */
  phase: Generated<"turn" | "background">;
  /**
   * In the background phase: whether the work left running holds the task's completion, as its
   * engine says. False when only commands nobody awaits remain.
   */
  backgroundHoldsCompletion: Generated<boolean>;
  /** Background inactivity deadline (`runBackgroundMaxMs` since last durable progress while in `background`); null during foreground turns. */
  backgroundDeadlineAt: Generated<Date | null>;
  /** The reply its channel or its chat heard when a turn ended in the background. */
  turnReplyMessageId: Generated<MessageId | null>;
  status: "queued" | "starting" | "running" | "waiting" | "completed" | "failed" | "interrupted";
  interruptedCause: Generated<RunInterruptedCause | null>;
  startHoldReason: Generated<RunStartHoldReason | null>;
  stopConfirmedAt: Generated<Date | null>;
  createdAt: Timestamp;
  startedAt: NullableTimestamp;
  completedAt: NullableTimestamp;
  /**
   * What the engine reported this Run consumed. Null until a `run.usage` event
   * arrives, and null forever for an engine that reports nothing. `bigint` and
   * `numeric` both come back from `pg` as strings, which is why the select type
   * is a string.
   */
  inputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  outputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cachedInputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cacheWriteTokens: ColumnType<string | null, number | null | undefined, number | null>;
  reasoningTokens: ColumnType<string | null, number | null | undefined, number | null>;
  costUsd: ColumnType<string | null, number | null | undefined, number | null>;
}

/**
 * One execution of a Run by its engine. A Run normally has one; a restart in
 * the same Run supersedes the previous attempt rather than starting a new Run.
 * The current attempt's outcome is the Run's own status.
 */
export interface RunAttemptTable {
  connectionId: Generated<string | null>;
  admittedGrantRevision: Generated<number | null>;
  admittedAccessMode: Generated<ThreadAccessMode | null>;
  terminalEvidenceAt: Generated<Date | null>;
  contactLostAt: Generated<Date | null>;
  id: RunAttemptId;
  runId: RunId;
  ordinal: number;
  reason: "initial" | "steer_restart" | "recovery";
  status: "current" | "superseded";
  startedAt: Timestamp;
  supersededAt: NullableTimestamp;
  supersededBy: RunAttemptId | null;
  /** Absolute Agent home on the runner at dispatch. Null for an away workspace. */
  agentHomePath: Generated<string | null>;
  /** The binding this attempt last executed under, once dispatched. */
  bindingGeneration: number | null;
  runnerId: RunnerId | null;
  runnerBootId: string | null;
  machineBootId: Generated<string | null>;
  /** A recovery from a stop its Runner was asked for (an update, a quit), not from a crash. */
  afterPlannedStop: Generated<boolean>;
  /** The selection the attempt was dispatched with. */
  modelSelection: JsonColumn<ModelSelection | null>;
  dispatchedAt: NullableTimestamp;
  /** Whether the engine was already running for the Thread, as its Runner reported. */
  engineStart: "cold" | "warm" | null;
  /** When engine startup finished and the prompt was handed to the model/runtime. */
  workingAt: NullableTimestamp;
  /** When the engine accepted the work (`run.started`). */
  firstEventAt: NullableTimestamp;
  endedAt: NullableTimestamp;
  outcome: "completed" | "failed" | "interrupted" | "cancelled" | null;
  /** As on the Run: `bigint` and `numeric` come back from `pg` as strings. */
  inputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  outputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cachedInputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cacheWriteTokens: ColumnType<string | null, number | null | undefined, number | null>;
  reasoningTokens: ColumnType<string | null, number | null | undefined, number | null>;
  costUsd: ColumnType<string | null, number | null | undefined, number | null>;
}

/**
 * One subagent a Run's engine started, under one attempt. A resumed child
 * session is a new node that shares `sessionRef`. Its usage is its own share,
 * which the Run's usage already includes.
 */
export interface ExecutionNodeTable {
  stopSupported: Generated<boolean>;
  /** A background command the agent waits on; it alone among commands holds completion. */
  awaited: Generated<boolean>;
  stopping: Generated<boolean>;
  id: ExecutionNodeId;
  runId: RunId;
  attemptId: RunAttemptId;
  parentNodeId: ExecutionNodeId | null;
  kind: "subagent" | "task" | "workflow";
  effort: string | null;
  phaseIndex: number | null;
  phases: JsonColumn<string[]>;
  title: string;
  prompt: string | null;
  model: string | null;
  nativeRef: string;
  sessionRef: string | null;
  originCallId: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  result: string | null;
  startedAt: Timestamp;
  endedAt: NullableTimestamp;
  inputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  outputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cachedInputTokens: ColumnType<string | null, number | null | undefined, number | null>;
  cacheWriteTokens: ColumnType<string | null, number | null | undefined, number | null>;
  reasoningTokens: ColumnType<string | null, number | null | undefined, number | null>;
  costUsd: ColumnType<string | null, number | null | undefined, number | null>;
}

/**
 * The authority behind a Run's capability tokens: one per execution binding of
 * an attempt. Tool use needs an active grant; the Runner's own reporting needs
 * only its binding, so stopping a Run cuts its tools while it winds down.
 */
export interface GrantTable {
  id: GrantId;
  runId: RunId;
  attemptId: RunAttemptId;
  bindingGeneration: number;
  runnerId: RunnerId;
  runnerBootId: string;
  status: "active" | "revoked";
  /** Set only when authority ended while the Run lived on. */
  revokedReason: "stopped" | "assignment-cancelled" | "binding-replaced" | "superseded" | null;
  createdAt: Timestamp;
  revokedAt: NullableTimestamp;
}

export interface DelegationTable {
  cancellationRootId: Generated<AssignmentId | null>;
  initialInputMessageId: MessageId;
  objective: string;
  origin: AssignmentOrigin;
  parentAssignmentId: Generated<AssignmentId | null>;
  status: AssignmentStatus;
  resultText: Generated<string | null>;
  resultWaits: Generated<
    readonly {
      readonly id: string;
      readonly authority: ThreadCallerAuthority;
      readonly expiresAt: number;
    }[]
  >;
  resultRunId: Generated<RunId | null>;
  finishedAt: NullableTimestamp;
  revision: Generated<number>;
  childRunId: RunId;
  childThreadId: ThreadId;
  completedAt: NullableTimestamp;
  createdAt: Timestamp;
  id: DelegationId;
  parentOccurrenceId: TriggerOccurrenceId | null;
  parentWatchActivationId: Generated<TriggerWatchActivationId | null>;
  parentRunId: RunId | null;
  parentThreadId: ThreadId;
  replyTarget: JsonColumn<ReplyTarget | null>;
  resultAttemptedAt: NullableTimestamp;
  resultMessageId: MessageId | null;
  resultReason: string | null;
  resultStatus: AssignmentReturnStatus;
  updatedAt: Timestamp;
}

/** A command with an effect outside the database: recorded before it acts, settled after (G4). */
export interface CommandAttemptTable {
  id: string;
  requestedBy: UserId;
  callerKey: string;
  /** The connection whose Disconnect waits on it, when a connection (or its lineage) asked. */
  connectionId: string | null;
  type: string;
  idempotencyKey: string;
  state: Generated<"running" | "done" | "failed" | "unknown">;
  startedAt: Generated<Date>;
  settledAt: Date | null;
  outcome: Generated<CommandRequestOutcome | null>;
}
export interface RequestTable {
  revision: Generated<string>;
  id: RequestId;
  kind: Request["kind"];
  mode: Request["mode"];
  status: Request["status"];

  /**
   * The task it was asked in: always for a Run, an Occurrence or a Watch; never for a connected
   * agent's direct work; for the Home, only when it asks inside a task.
   */
  originatingThreadId: ThreadId | null;
  /** Exactly one origin is present; a Trigger Occurrence creates no Run row. */
  originatingRunId: RunId | null;
  originatingOccurrenceId: TriggerOccurrenceId | null;
  originatingWatchActivationId: Generated<
    import("@opensteer/core").TriggerWatchActivationId | null
  >;
  /** The connected agent that asked about its direct work, which has no task. */
  originatingConnectionId: Generated<AgentConnectionId | null>;
  /** Home-originated Request key (e.g. signed-out AI, usage limit, Mac Home permissions). */
  originatingHomeKey: Generated<string | null>;
  /** Unified settlement descriptor governing how this Request settles. */
  settlement: Generated<Readonly<Record<string, unknown>> | null>;
  /** Digest of an unspent task script review. Only the Home may claim it, once. */
  scriptReview: Generated<string | null>;
  /** The direct operation this Request decides, in its parts (`Request.agentOperation`). */
  agentOperation: Generated<Readonly<Record<string, unknown>> | null>;
  /** The Home command an agent proposed, in its parts (`Request.command`). */
  command: Generated<Readonly<Record<string, unknown>> | null>;
  /** The subagent of the originating Run that asked, if not its own agent. */
  originatingNodeId: Generated<ExecutionNodeId | null>;
  callId: string;

  requestedBy: UserId;
  requiredActor: Request["requiredActor"];
  presentation: JsonColumn<Request["presentation"]>;
  payload: JsonColumn<Request["payload"]>;
  response: JsonColumn<Request["response"]> | null;
  /** A response is reserved for exactly one durable delivery command until ACK. */
  responseCommandId: Generated<CommandId | null>;
  cancellationReason: Request["cancellationReason"];
  resolvedAt: NullableTimestamp;
  resolvedBy: UserId | null;
  settlementProvenance: Generated<NonNullable<Request["settlementProvenance"]> | null>;
  createdAt: Timestamp;
}

/** The single Request detail table: integration identifiers need relational FK integrity. */
interface IntegrationRequestDetailTable {
  access: IntegrationAccess | null;
  requestId: RequestId;
  installationId: IntegrationInstallationId | null;
  requestedConnectionId: IntegrationConnectionId | null;
  requestedServerId: IntegrationServerId | null;
  manifest: JsonColumn<IntegrationInstallManifest | null>;
}

/** A call that joined a Request its Run already had open; see `openPasswordSignIn`. */
interface RequestCallJoinTable {
  originatingRunId: RunId;
  callId: string;
  requestId: RequestId;
  createdAt: Timestamp;
}

interface RequestContinuationTable {
  requestId: RequestId;
  status: "waiting" | "queued" | "undeliverable" | "delivered";
  attemptedAt: NullableTimestamp;
  reason: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface TriggerTable {
  id: TriggerId;

  anchorThreadId: ThreadId;
  createdBy: UserId;
  createdByThreadId: ThreadId | null;
  idempotencyKey: string;
  requestFingerprint: string;
  name: string;
  kind: "schedule" | "webhook" | "watch";
  status: "active" | "paused" | "archived";
  currentRevisionId: TriggerRevisionId;
  nextFireAt: NullableTimestamp;
  pauseReason: string | null;
  pausedBy: Generated<AutomationPausedBy | null>;
  pausedByConnectionId: Generated<string | null>;
  pausedByThreadId: Generated<ThreadId | null>;
  pausedAt: Generated<Date | null>;
  failingSince: Generated<Date | null>;
  failureNotifiedAt: Generated<Date | null>;
  overrunNotifiedAt: Generated<Date | null>;
  watchCrashNotifiedAt: Generated<Date | null>;
  encryptedSecrets: Generated<Buffer | null>;
  secretNames: Generated<string[] | null>;
  secretsKeyVersion: Generated<number | null>;
  webhookRouteKey: string | null;
  /** The connected agent whose lineage created it; occurrences and Watches derive from it. */
  originConnectionId: Generated<string | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface TriggerRevisionTable {
  id: TriggerRevisionId;
  triggerId: TriggerId;
  ordinal: number;
  source: JsonColumn<TriggerSource>;
  script: JsonColumn<AutomationScript> | null;
  legacyLanguage: Generated<string | null>;
  legacySource: Generated<string | null>;
  legacyToolContractVersion: Generated<number | null>;
  createdBy: UserId;
  createdByThreadId: ThreadId | null;
  createdAt: Timestamp;
}

export interface TriggerWatchActivationTable {
  connectionId: Generated<string | null>;
  admittedGrantRevision: Generated<number | null>;
  admittedAccessMode: Generated<ThreadAccessMode | null>;
  terminalEvidenceAt: Generated<Date | null>;
  contactLostAt: Generated<Date | null>;
  id: TriggerWatchActivationId;
  triggerId: TriggerId;
  revisionId: TriggerRevisionId;
  environmentId: EnvironmentId;

  anchorThreadId: ThreadId;
  createdBy: UserId;
  desired: "active" | "stopped";
  observed: "starting" | "running" | "backoff" | "halted" | "expired" | "stopped";
  executionGeneration: ColumnType<string, number | string, number | string>;
  runnerId: RunnerId | null;
  runnerBootId: string | null;
  runnerConnectionGeneration: ColumnType<
    string | null,
    number | string | null,
    number | string | null
  >;
  restartCount: number;
  consecutiveFailures: number;
  healthySince: NullableTimestamp;
  lastExitCode: number | null;
  lastError: string | null;
  stdoutTail: string;
  stderrTail: string;
  leaseExpiresAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface TriggerOccurrenceTable {
  connectionId: Generated<string | null>;
  admittedGrantRevision: Generated<number | null>;
  admittedAccessMode: Generated<ThreadAccessMode | null>;
  terminalEvidenceAt: Generated<Date | null>;
  contactLostAt: Generated<Date | null>;
  causalChainId: Generated<CausalChainId | null>;
  id: TriggerOccurrenceId;
  triggerId: TriggerId;
  revisionId: TriggerRevisionId;
  commandId: CommandId;
  environmentId: EnvironmentId;
  sourceKey: string;
  event: JsonColumn<TriggerScriptEvent>;
  status: "pending" | "running" | "succeeded" | "failed" | "canceled" | "unknown";
  frameSentAt: Generated<Date | null>;
  runnerReportedAt: Generated<Date | null>;
  provenNotStartedAt: Generated<Date | null>;
  outputPrunedAt: Generated<Date | null>;
  /** A scheduled run that started more than a few minutes after it was due. */
  ranLate: Generated<boolean>;
  webhookBody: Generated<Buffer | null>;
  executionGeneration: Generated<number>;
  runnerId: RunnerId | null;
  runnerBootId: string | null;
  result: JsonColumn<unknown> | null;
  error: JsonColumn<unknown> | null;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  startedAt: NullableTimestamp;
  completedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface TriggerOccurrenceAttemptTable {
  occurrenceId: TriggerOccurrenceId;
  executionGeneration: number;
  connectionId: string;
  runnerId: RunnerId;
  runnerBootId: string;
  admittedGrantRevision: number | null;
  admittedAccessMode: ThreadAccessMode | null;
  terminalEvidenceAt: Date | null;
  contactLostAt: Date | null;
}

export interface ProviderSessionTable {
  /** `sequence`: the commit that stored it. */
  contextSnapshot: Generated<
    (import("@opensteer/core").ProviderContextSnapshot & { readonly sequence?: string }) | null
  >;
  personalContext: Generated<boolean>;
  personLineage: Generated<boolean>;
  active: boolean;
  stateLayout: "thread" | "session";
  id: ProviderSessionId;
  threadId: ThreadId;
  harnessInstanceId: HarnessInstanceId;
  continuationIdentity: JsonColumn<ProviderContinuationIdentity | null>;
  providerSessionReference: string | null;
  runnerId: RunnerId | null;
  runnerBootId: string | null;
  bindingGeneration: number;
  leaseTokenHash: string | null;
  leaseExpiresAt: NullableTimestamp;
  status: "starting" | "ready" | "running" | "stopped" | "broken";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

type CommandStatus = "pending" | "dispatched" | "succeeded" | "failed" | "unknown";

export interface CommandTable {
  id: CommandId;
  environmentId: EnvironmentId | null;
  threadId: ThreadId | null;
  runId: RunId | null;
  requestedBy: UserId;
  actorPrincipalId: PrincipalId;
  authoritySource: JsonColumn<Readonly<Record<string, unknown>>>;
  idempotencyKey: string;
  type: string;
  payload: JsonColumn<unknown>;
  encryptedRequestResponse: Generated<Buffer | null>;
  requestResponseKeyVersion: Generated<number | null>;
  status: CommandStatus;
  frameSentAt: Generated<Date | null>;
  attempts: Generated<number>;
  dispatcherId: string | null;
  lastError: JsonColumn<unknown> | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AgentControlRequestTable {
  resultMessageId: Generated<MessageId | null>;
  runId: RunId;
  requestId: string;
  sourceThreadId: ThreadId;
  action:
    | "assignment.cancel"
    | "device.access.request"
    | "browser.access.request"
    | "browser.profile.create"
    | "browser.profile.list"
    | "browser.sign-in"
    | "browser.session.close"
    | "browser.session.list"
    | "browser.session.open"
    | "browser.tab.read"
    | "browser.tab.write"
    | "request.list"
    | "request.withdraw"
    | "thread.delegate"
    | "thread.list"
    | "thread.message"
    | "person.message"
    | "person.show"
    | "thread.read"
    | "thread.write"
    | "trigger.read"
    | "trigger.write"
    | "environment.list";

  actionClass:
    | "person.show"
    | "assignment.cancel"
    | "device.access.request"
    | "browser.access.request"
    | "browser.profile.create"
    | "browser.profile.list"
    | "browser.sign-in"
    | "browser.session.close"
    | "browser.session.list"
    | "browser.session.open"
    | "browser.tab.read"
    | "browser.tab.write"
    | "request.list"
    | "request.withdraw"
    | "thread.delegate"
    | "thread.list"
    | "thread.message"
    | "thread.read"
    | "thread.write"
    | "trigger.read"
    | "trigger.write"
    | "environment.list";

  requestFingerprint: string;
  createdAt: Timestamp;
}

/**
 * Admission ledger for the Trigger control path. An Occurrence is the unit of
 * authority there — it owns the token the program speaks with — so the per-run
 * ledger above has no row to hang these requests on.
 */
interface TriggerControlRequestTable {
  occurrenceId: TriggerOccurrenceId;
  requestId: string;
  action: AgentControlRequestTable["action"];
  actionClass: AgentControlRequestTable["actionClass"];
  requestFingerprint: string;
  createdAt: Timestamp;
}

/**
 * An automation that stopped working, owed to the Thread it is anchored to.
 * Settled once its message is queued there, or once it cannot be.
 */
export interface AutomationFailureNoticeTable {
  id: string;
  triggerId: TriggerId;
  occurrenceId: TriggerOccurrenceId | null;
  activationId: TriggerWatchActivationId | null;
  reason:
    | "final-occurrence-failed"
    | "final-occurrence-interrupted"
    | "paused"
    | "started-failing"
    | "started-unknown"
    | "overran-schedule"
    | "watch-crash-loop"
    | "watch-halted"
    | "outcome-unknown"
    | "skipped-after-restore"
    | "skipped-overdue"
    | "skipped-after-move";
  detail: string;
  attempts: Generated<number>;
  nextAttemptAt: Generated<Date>;
  lastError: string | null;
  settledAt: NullableTimestamp;
  createdAt: Generated<Date>;
}

export interface ThreadVisitTable {
  threadId: ThreadId;
  userId: UserId;
  lastVisitedAt: Timestamp;
  updatedAt: Timestamp;
}

interface CredentialTable {
  id: CredentialId;
  ownerId: UserId;
  name: string;
  provider: string;
  encryptedPayload: Buffer;
  encryptionKeyVersion: number;
  metadata: JsonColumn<Readonly<Record<string, unknown>>>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface CredentialVaultCanaryTable {
  keyVersion: number;
  encryptedPayload: Buffer;
  createdAt: Timestamp;
}

export interface BrowserProfileTable {
  madeForConnectionId: Generated<string | null>;
  keptFromAgents: Generated<boolean>;
  hostedBrowserId: Generated<string | null>;
  hostedName: Generated<string | null>;
  homeRunnerId: Generated<RunnerId | null>;
  id: BrowserProfileId;
  ownerId: UserId;
  name: string;
  storageState: Generated<"unbound" | "local">;
  storageBindingVersion: Generated<1 | null>;
  storageDeploymentId: Generated<DeploymentId | null>;
  storageRunnerId: Generated<RunnerId | null>;
  storageInstanceId: Generated<string | null>;
  storageBindingId: Generated<string | null>;
  storageEngine: Generated<BrowserEngine | null>;
  initialized: Generated<boolean>;
  /** `engine-sign-in`: the profile an AI engine signs in through; no grant may name it. */
  purpose: Generated<"person" | "engine-sign-in">;
  archivedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface BrowserProfileDeletionTable {
  deletionId: string;
  profileId: BrowserProfileId;
  bindingVersion: 1;
  deploymentId: DeploymentId;
  runnerId: RunnerId;
  storageInstanceId: string;
  bindingId: string;
  engine: BrowserEngine;
  state: "pending-computer" | "pending-restart" | "deleted" | "unconfirmed";
  createdAt: Timestamp;
  updatedAt: Timestamp;
  deletedAt: NullableTimestamp;
}

interface BrowserHistoryEntryTable {
  profileId: BrowserProfileId;
  url: string;
  origin: string;
  title: string;
  typedCount: number;
  visitCount: number;
  lastVisitAt: Timestamp;
}

interface BrowserHistoryIconTable {
  profileId: BrowserProfileId;
  origin: string;
  iconRef: string;
  favicon: string;
}

interface BrowserSessionTable {
  standardCdpAttempts: Generated<Readonly<Record<string, unknown>>>;
  tabGroupId: BrowserSessionId;
  tabRevision: Generated<number>;
  opener: JsonColumn<BrowserSessionOpenerRecord | null>;
  id: BrowserSessionId;
  origin: "agent" | "trigger" | "person";
  /** Null for a fresh session: no identity, and therefore no state lease. */
  profileId: BrowserProfileId | null;

  placementKey: string;
  runnerId: RunnerId;
  runtimeId: string;
  state: "starting" | "ready" | "closing" | "closed" | "failed";
  createdAt: Timestamp;
  updatedAt: Timestamp;
  closedAt: NullableTimestamp;
}

interface BrowserSessionAttachmentTable {
  agentBindingId: string;
  ownerId: UserId;
  sessionId: BrowserSessionId;

  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Work that used a browser: a task's (with its Run, if any) or a connected agent's. */
interface BrowserSessionUseTable {
  id: string;
  sessionId: BrowserSessionId;
  threadId: ThreadId | null;
  connectionId: Generated<AgentConnectionId | null>;
  runId: RunId | null;
  tabId: string | null;
  pageTitle: ColumnType<string | null, string | null | undefined, string | null>;
  pageSite: ColumnType<string | null, string | null | undefined, string | null>;
  firstUsedAt: Timestamp;
  lastUsedAt: Timestamp;
}

interface BrowserSourceTable {
  reconnectAfterUpgrade: Generated<boolean>;
  deviceId: Generated<DeviceId | null>;
  id: BrowserSourceId;
  ownerId: UserId;
  name: string;
  tokenHash: string;
  generation: Generated<number>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  revokedAt: NullableTimestamp;
  lastSeenAt: NullableTimestamp;
  pairedOrigin: string | null;
  pairedRouteGeneration: number | null;
  extensionVersion: string | null;
  extensionInstallType:
    import("@opensteer/protocol/browser-sources").BrowserExtensionInstallType | null;
  unsupportedVersionAt: NullableTimestamp;
  pairingId: string | null;
}

interface BrowserSourcePairingTable {
  deviceId: Generated<DeviceId | null>;
  codeHash: string;
  ownerId: UserId;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  consumedAt: NullableTimestamp;
  canonicalOrigin: string;
  remoteOrigin: string | null;
  remoteGeneration: number | null;
  replaceSourceId: BrowserSourceId | null;
  pairingId: string | null;
}

interface BrowserSiteGrantTable {
  deploymentId: DeploymentId;
  id: string;
  ownerId: UserId;

  site: string;
  preferredSourceId: BrowserSourceId | null;
  createdAt: Timestamp;
  lastSignedInAt: NullableTimestamp;
  revokedAt: NullableTimestamp;
}

interface BrowserSignInTable {
  ownerId: UserId;
  id: string;

  site: string;
  sourceId: BrowserSourceId;
  sourceName: string;
  sessionId: string;
  profileName: string | null;
  requestId: RequestId | null;
  actor: "agent" | "owner" | "request";
  createdAt: Timestamp;
}

interface CredentialAccessAuditTable {
  actorId: string;
  id: string;
  credentialId: CredentialId;
  connectionId: IntegrationConnectionId;
  runnerId: RunnerId | null;
  purpose: "channel-delivery" | "channel-transport" | "channel-webhook";
  createdAt: Timestamp;
}

interface PrincipalTable {
  id: PrincipalId;
  kind: "user" | "channel-identity" | "system";
  userId: UserId | null;
  displayName: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface IntegrationConnectionTable {
  accountIdentifier: string | null;
  id: IntegrationConnectionId;
  ownerUserId: UserId;
  credentialId: CredentialId | null;
  credentialGeneration: Generated<number>;
  connectionKind: "channel" | "computer";
  computerAccess: IntegrationAccess | null;
  /**
   * Which app this computer connection names, for a definition whose
   * connections do — today `macos-app` alone. Null for every other computer
   * app, whose connection is the definition on the Runner and nothing finer.
   */
  computerApp: Generated<CanonicalDesktopAppIdentity | null>;
  /**
   * `computerAppIdentityKey(computerApp)` — the lowercased bundle identifier
   * for a Mac app, exactly as every existing row holds it, or the
   * `windows:` / `linux:` app key for a Windows or Linux app — written by the
   * store rather than generated by Postgres so the key stored in the unique
   * index is byte-for-byte the key the code queries with.
   */
  computerAppKey: Generated<string | null>;
  computerRule: Generated<import("@opensteer/core").AccessDecision | null>;
  computerTools: Generated<string[] | null>;
  builtinOperations: Generated<import("@opensteer/integration-core").ComputerAppOperation[] | null>;
  computerPolicyRevision: Generated<number | null>;
  provider: string;
  integrationServerId: IntegrationServerId | null;
  connectionMethod: IntegrationConnectionMethod;
  status: "pending" | "connected" | "needs-attention" | "paused" | "revoked";
  displayName: string;
  externalIdentityId: string | null;
  externalTenantId: string | null;
  capabilities: JsonColumn<readonly string[]>;
  integrationDefinitionId: string | null;
  /** Channel assignment, also retained for previous Hosts reading self-backed computer targets. */
  runnerId: RunnerId | null;
  deviceId: Generated<DeviceId | null>;
  /**
   * For a channel whose transport runs on a computer, the app connection it is
   * a use of — iMessage of that Mac's `apple-messages` — which it never
   * outlives (`channelSource`). Null for every other connection.
   */
  sourceConnectionId: Generated<IntegrationConnectionId | null>;
  statusDetail: string | null;
  statusReason: Generated<ChannelConnectionIssueKind | null>;
  transportKind: ChannelTransportKind | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface IntegrationAuthAttemptTable {
  id: IntegrationAuthAttemptId;
  flow: IntegrationAuthAttemptFlow;
  ownerUserId: UserId;
  stateHash: string;
  launchTicketHash: string;
  browserBindingHash: string | null;
  encryptedPayload: Buffer;
  encryptionKeyVersion: number;
  status: "pending" | "launched" | "claimed" | "completed" | "failed";
  surface: "desktop" | "native" | "web";
  failureReason: IntegrationAuthAttemptFailureReason | null;
  expiresAt: Timestamp;
  launchedAt: NullableTimestamp;
  claimedAt: NullableTimestamp;
  completedAt: NullableTimestamp;
  createdAt: Timestamp;
}

interface IntegrationAuthorityPendingTable {
  transactionId: string;
  ownerUserId: UserId;
}

interface IntegrationAuthorityGenerationTable {
  ownerUserId: UserId;
  generation: number;
  updatedAt: Timestamp;
}

export interface IntegrationInstallationTable {
  id: IntegrationInstallationId;
  name: string;
  title: string;
  description: string;
  version: string | null;
  pluginId: Generated<string | null>;
  sourceKind: "plugin" | "built-in";
  trust: "built-in" | "verified-publisher" | "administrator-approved";
  manifest: JsonColumn<Readonly<Record<string, unknown>>>;
  provenance: JsonColumn<Readonly<Record<string, unknown>>>;
  status: "active" | "disabled" | "needs-attention";
  revision: number;
  createdBy: UserId | null;
  updatedBy: UserId | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface IntegrationServerTable {
  connectionRequirement: JsonColumn<Readonly<Record<string, unknown>>>;
  id: IntegrationServerId;
  installationId: IntegrationInstallationId;
  name: string;
  transport: JsonColumn<Readonly<Record<string, unknown>>>;
  status: "active" | "disabled" | "needs-attention";
  statusDetail: string | null;
  toolGeneration: number;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** One server's secrets, sealed for the computer that holds the server. */
export interface IntegrationServerSecretTable {
  serverId: IntegrationServerId;
  /** The computer they were entered for. */
  runnerId: RunnerId;
  encryptedPayload: Buffer;
  updatedAt: Timestamp;
}

export interface IntegrationToolTable {
  id: IntegrationToolId;
  serverId: IntegrationServerId;
  connectionId: IntegrationConnectionId | null;
  name: string;
  title: string;
  description: string;
  inputSchema: JsonColumn<Readonly<Record<string, unknown>>>;
  outputSchema: JsonColumn<Readonly<Record<string, unknown>> | null>;
  annotations: JsonColumn<Readonly<Record<string, unknown>>>;
  schemaDigest: string;
  definitionNames: Generated<string[]>;
  /** What a call runs, for an adapter that plans its tools' names; null for every other tool. */
  target: Generated<Readonly<Record<string, unknown>> | null>;
  status: "active" | "disabled";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface IntegrationToolDefinitionsTable {
  serverId: IntegrationServerId;
  connectionId: IntegrationConnectionId | null;
  definitions: JsonColumn<Readonly<Record<string, Readonly<Record<string, unknown>>>>>;
  updatedAt: Timestamp;
}

export interface IntegrationGrantTable {
  access: IntegrationAccess;
  id: IntegrationGrantId;

  ownerUserId: UserId;
  installationId: IntegrationInstallationId;
  connectionId: IntegrationConnectionId | null;
  alias: string;
  isDefault: boolean;
  createdBy: UserId;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  revokedAt: NullableTimestamp;
  status: "active" | "paused" | "revoked";
}

export interface ChannelAccountTable {
  id: ChannelAccountId;
  connectionId: IntegrationConnectionId;
  provider: ChannelProvider;
  externalAccountId: string;
  displayName: string;
  handle: string | null;
  routingMode: "dedicated" | "shared";
  status: "connected" | "needs-attention" | "paused" | "revoked";
  metadata: JsonColumn<Readonly<Record<string, unknown>>>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface ChannelIdentityTable {
  id: ChannelIdentityId;
  accountId: ChannelAccountId;
  principalId: PrincipalId;
  externalUserId: string;
  displayName: string;
  linkedUserId: UserId | null;
  status: "unlinked" | "linked";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface ChannelIngressEventTable {
  id: ChannelIngressId;
  accountId: ChannelAccountId;
  providerEventId: string;
  laneKey: string;
  event: JsonColumn<Readonly<Record<string, unknown>>>;
  status: "pending" | "leased" | "adopted" | "ignored" | "dead";
  attempts: Generated<number>;
  claimTokenHash: string | null;
  claimOwner: string | null;
  claimExpiresAt: NullableTimestamp;
  nextAttemptAt: Timestamp;
  lastError: string | null;
  messageId: MessageId | null;
  runId: RunId | null;
  receivedAt: Timestamp;
  processedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** A person's Stop for one Run on one Device; it lasts as long as the Run. */
interface ComputerUseStopTable {
  runId: RunId;
  /** Legacy storage name retained while the previous Host runs. */
  runnerId: DeviceId;
  stoppedAt: Timestamp;
}

interface ComputerAppSetupRequestTable {
  withdrawnAt: Generated<Date | null>;
  withdrawalReason: Generated<string | null>;
  kind: "app" | "policy" | "server";
  policyAppApproval: "automatic" | null;
  threadId: ThreadId | null;

  reason: string | null;
  threadTitle: string | null;
  id: string;
  deploymentId: DeploymentId;
  ownerUserId: UserId;
  /** Legacy storage name retained while the previous Host runs. */
  runnerId: DeviceId;
  definitionId: string;
  definitionDigest: string;
  access: "read" | "read-write";
  /** The app this approval is for, paired with `appKey` exactly as a connection's pair is. */
  app: Generated<CanonicalDesktopAppIdentity | null>;
  appKey: Generated<string | null>;
  /** For `kind: "server"`, the MCP server and the exact launch the Mac is asked to run. */
  server: Generated<LocalMcpServerSetup | null>;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

export type ChannelConnectionTable = Pick<
  IntegrationConnectionTable,
  | "id"
  | "ownerUserId"
  | "credentialId"
  | "capabilities"
  | "connectionMethod"
  | "externalIdentityId"
  | "externalTenantId"
  | "credentialGeneration"
  | "provider"
  | "status"
  | "displayName"
  | "accountIdentifier"
  | "runnerId"
  | "statusDetail"
  | "statusReason"
  | "transportKind"
  | "createdAt"
  | "updatedAt"
> & { pluginInstallationId: Generated<string | null> };

export interface DeviceRuleTable {
  deviceId: DeviceId;
  thing: import("@opensteer/core").DeviceThing;
  app: JsonColumn<CanonicalDesktopAppIdentity | null>;
  rule: import("@opensteer/core").AccessDecision | null;
  access: "read" | "read-write";
  tools: string[] | null;
  updatedAt: Timestamp;
}

export interface PluginTable {
  id: string;
  ownerId: UserId;
  name: string;
  namespace: string | null;
  description: string | null;
  source: JsonColumn<Readonly<Record<string, unknown>>>;
  threadId: ThreadId | null;
  runId: RunId | null;
  creationKey: string | null;
  originConnectionId: string | null;
  latestVersion: Generated<number>;
  activeVersion: number | null;
  activeVersionBase: number | null;
  activationGeneration: Generated<number>;
  deleting: Generated<boolean>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface PluginStaticPages {
  readonly sha256?: string;
  readonly bundle?: import("@opensteer/core").AppBundleManifest;
  readonly sizeBytes: number;
}

export interface PluginVersionTable {
  pluginId: string;
  version: number;
  sandbox: JsonColumn<{
    readonly deploymentId: string;
    readonly buildId: string;
    readonly sourceRef: string;
    readonly sourceCommit: string | null;
    readonly hasPage: boolean | null;
  } | null>;
  pages: JsonColumn<PluginStaticPages | null>;
  server: JsonColumn<import("./plugin-server-store.js").PluginServerDescriptor | null>;
  pageSource: "sandbox" | "pages" | "server" | null;
  packageDigest: string | null;
  packageFormat: string | null;
  packageManifest: JsonColumn<Readonly<Record<string, unknown>> | null>;
  createdByRun: RunId | null;
  publishCallerKey: string | null;
  publishKey: string | null;
  publishReceipt: Generated<import("./plugin-store.js").PluginCommitReceipt | null>;
  prunedAt: NullableTimestamp;
  createdAt: Timestamp;
}

export interface AppVersionTable {
  appId: string;
  version: number;
  sha256: string | null;
  sizeBytes: number | null;
  bundle: JsonColumn<import("@opensteer/core").AppBundleManifest | null>;
  server: JsonColumn<import("@opensteer/core").AppServerSpec | null>;
  createdByRun: RunId | null;
  publishKey: string;
  prunedAt: NullableTimestamp;
  createdAt: Timestamp;
}

export interface AgentConnectionTable {
  /** Token replay only. This order receipt grants no authority over the browser. */
  hostedConsentProfileId: Generated<BrowserProfileId | null>;
  id: string;
  userId: UserId;
  label: string;
  clientName: string;
  accessMode: ThreadAccessMode;

  principalKind: ColumnType<"mcp" | "chat" | "plugin", never, never>;
  pluginId: Generated<string | null>;
  pluginVersion: Generated<number | null>;
  pluginActivationGeneration: Generated<number | null>;
  parentConnectionId: Generated<string | null>;
  /** How this connected agent authenticates over MCP; internal principals have no credential. */
  credential: Generated<"oauth" | "token" | null>;
  resource: string;
  createdAt: Timestamp;
  /** When its sign-in finished (the first token exchange); null for a bridge or an unfinished one. */
  connectedAt: Generated<Date | null>;
  lastUsedAt: NullableTimestamp;
  /** A connected agent's idle deadline (90 days after its last use); its sign-in window before. */
  expiresAt: Timestamp;
  revokedAt: NullableTimestamp;
  /** When the person pressed Stop: every call it makes is refused until they press Resume. */
  stoppedAt: Generated<Date | null>;
  /**
   * Who revoked it: the person, the Home on a reused refresh token, or a restore, which signs
   * every agent out. Null for a bridge.
   */
  revokedCause: Generated<"person" | "token-reuse" | "restored" | null>;
  grant: JsonColumn<AgentGrant>;
  grantRevision: Generated<number>;
  consentVersion: Generated<number>;
  /** SHA-256 of the signed client registration the person approved; null before 0044. */
  clientFingerprint: Generated<string | null>;
  /** The redirect destination the person consented to; null before 0044. */
  redirectUri: Generated<string | null>;
  /** Contact was lost with a handed-off execution in this lineage while it was being stopped. */
  lastActionUncertainAt: Generated<Date | null>;
  acknowledgedUncertaintyAt: Generated<Date | null>;
  /** What the person should check: the Device, tool, target and when. */
  lastActionUncertain: Generated<Readonly<Record<string, unknown>> | null>;
  /** Disconnect or expiry: one durable cleanup, driven to completion by the Home. */
  cleanupReason: Generated<"revoked" | "expired" | "narrowed" | null>;
  cleanupMinimumGrantRevision: Generated<number | null>;
  cleanupMaximumMode: Generated<ThreadAccessMode | null>;
  cleanupClaimToken: Generated<string | null>;
  cleanupClaimExpiresAt: Generated<Date | null>;
  cleanupRequestedAt: Generated<Date | null>;
  cleanupCompletedAt: Generated<Date | null>;
  /** The person removed this revoked connection from their list. */
  removedAt: Generated<Date | null>;
  /** Who the person was shown at consent (`AgentConnectionIdentityAtConsent`); null before 0045. */
  identityAtConsent: Generated<Readonly<Record<string, unknown>> | null>;
  verificationWithdrawnAt: Generated<Date | null>;
  /** A messaging bridge: the provider account it speaks through. Null for an MCP connection. */
  bridgeAccountId: Generated<ChannelAccountId | null>;
  /** The one channel or group it covers; null covers direct messages. */
  bridgeConversationId: Generated<string | null>;
  /** Who may speak: the linked owner only, or anyone in its one conversation. */
  bridgeSenders: Generated<BridgeSenders | null>;
  /** The channel's name, for a bridge that covers one channel. */
  bridgeConversationName: Generated<string | null>;
  /** Why the bridge ended, recorded when it was revoked. */
  bridgeEndedBy: Generated<BridgeEndedBy | null>;
}

/** A connected agent's access, refresh, and direct tokens, by hash. */
export interface AgentConnectionTokenTable {
  tokenHash: string;
  connectionId: string;
  kind: "access" | "refresh" | "direct";
  createdAt: Timestamp;
  /** An access token's end; null for refresh and direct tokens. */
  expiresAt: NullableTimestamp;
  /** A refresh token that was exchanged: kept so that its reuse is recognised. */
  retiredAt: NullableTimestamp;
}

export type BridgeSenders = "owner" | "anyone";
export type BridgeEndedBy = "you" | "account" | "computer";

export interface BridgeConversationTable {
  id: ChannelConversationId;
  bridgeId: string;
  accountId: ChannelAccountId;
  externalScopeId: string | null;
  externalConversationId: string;
  externalThreadId: string | null;
  conversationType: "dm" | "group" | "channel";
  displayName: string | null;
  threadId: ThreadId | null;
  createdAt: Generated<Date>;
  updatedAt: Generated<Date>;
}

export type BridgeDeliveryStatus =
  | "pending"
  | "leased"
  | "attempt-started"
  | "sent"
  | "retryable-failed"
  | "unknown"
  | "dead"
  | "cancelled";

/** One message to a chat: an attempt of its bridge, written before it is sent. */
export interface BridgeDeliveryTable {
  id: ChannelDeliveryId;
  bridgeId: string;
  accountId: ChannelAccountId;
  conversationId: ChannelConversationId;
  messageId: MessageId | null;
  kind: "reply" | "status";
  part: Generated<number>;
  partCount: Generated<number>;
  content: JsonColumn<readonly unknown[]>;
  status: BridgeDeliveryStatus;
  attempts: Generated<number>;
  claimTokenHash: Generated<string | null>;
  claimOwner: Generated<string | null>;
  claimExpiresAt: Generated<Date | null>;
  nextAttemptAt: Generated<Date>;
  lastError: Generated<string | null>;
  receipt: JsonColumn<Readonly<Record<string, unknown>>> | null;
  sentAt: Generated<Date | null>;
  createdAt: Generated<Date>;
  updatedAt: Generated<Date>;
}

/** Shown in Opensteer and sent by the person from their own account to link "me". */
export interface BridgeLinkCodeTable {
  id: string;
  accountId: ChannelAccountId;
  userId: UserId;
  codeHash: string;
  expiresAt: Date;
  consumedAt: Generated<Date | null>;
  identityId: Generated<ChannelIdentityId | null>;
  createdAt: Generated<Date>;
}

interface AgentDirectoryCacheTable {
  issuer: string;
  document: Readonly<Record<string, unknown>>;
  acceptedAt: Date;
}

/**
 * A connected agent's direct work, one row per connection that ever worked: the generation of
 * its open work, which names the binding its live resources hang off (`agent:<id>:<generation>`),
 * and when that work was last active. Null `activeAt`: closed, nothing held.
 */
export interface AgentWorkTable {
  connectionId: AgentConnectionId;
  userId: UserId;
  generation: Generated<number>;
  activeAt: Date | null;
}

export interface AgentOperationTable {
  id: AgentOperationId;
  connectionId: AgentConnectionId;
  /** The generation of the agent's work it ran in (`agent_work`). */
  generation: number;
  userId: UserId;
  operationKey: string;
  tool: string;
  argumentDigest: string;
  target: JsonColumn<AgentOperationTarget>;
  targetGeneration: string | null;
  grantRevision: number;
  mode: ThreadAccessMode;
  effect: "read" | "write";
  state: AgentOperationState;
  decision: JsonColumn<AgentOperationDecision> | null;
  requestId: RequestId | null;
  calls: string;
  agentReason: string | null;
  handedOffAt: Date | null;
  /** The executor returned, the operation never left the Home, or its process is gone. */
  terminalEvidenceAt: Generated<Date | null>;
  /** Handed off and lost without a confirmed outcome: what "last action uncertain" names. */
  contactLostAt: Generated<Date | null>;
  completedAt: Date | null;
  outcome: AgentOperationOutcome | null;
  /** Why an unknown outcome ended, where the Home knows it: what the person and the agent read. */
  ending: Generated<AgentOperationEnding | null>;
  resultSummary: JsonColumn<Readonly<Record<string, unknown>>> | null;
  createdAt: Generated<Date>;
  updatedAt: Generated<Date>;
}

/** A device a connected agent's open work holds, reserved before its first frame. */
export interface AgentDeviceHoldTable {
  id: string;
  connectionId: AgentConnectionId;
  generation: number;
  deviceName: string;
  homeProcessId: string;
  unconfirmedAt: Date | null;
}

export interface DatabaseSchema {
  agentWork: AgentWorkTable;
  agentDeviceHolds: AgentDeviceHoldTable;
  agentOperations: AgentOperationTable;
  pluginOauthRecords: {
    id: string;
    ownerUserId: UserId;
    expiresAt: NullableTimestamp;
    begunAt: NullableTimestamp;
    encryptedPayload: Buffer;
  };
  pluginAgentSettings: {
    decision: Generated<AccessDecision>;
    tools: Generated<ToolScope>;
    accountRules: Generated<
      { accountId: string; decision: AccessDecision | null; tools: ToolScope }[]
    >;
    askUnlisted: Generated<boolean>;
    revision: Generated<number>;
    ownerUserId: UserId;
    pluginId: string;
    author: "catalog" | "agent";
    versionAuthors: JsonColumn<Record<string, "catalog" | "agent">>;
  };
  pluginExecutions: {
    engineProcess: Generated<Readonly<{
      launchId: string;
      namespace: string;
      pid: number;
      machineId?: string;
      /** On Windows: the engine and its supervisor, each with when it started. */
      tree?: string;
    }> | null>;
    engineUnsent: Generated<boolean | null>;
    connectionId: Generated<string | null>;
    admittedGrantRevision: Generated<number | null>;
    admittedAccessMode: Generated<ThreadAccessMode | null>;
    terminalEvidenceAt: Generated<Date | null>;
    contactLostAt: Generated<Date | null>;
    id: string;
    ownerUserId: UserId;
    threadId: ThreadId | null;
    ownerCallDigest: Generated<string | null>;
    ownerCallVersion: Generated<number | null>;
    scheduledRunId: Generated<string | null>;
    scheduledVersion: Generated<number | null>;
    runId: RunId | null;
    occurrenceId: TriggerOccurrenceId | null;
    watchActivationId: import("@opensteer/core").TriggerWatchActivationId | null;
    /** The connected agent whose direct work it is: such a run has no task. */
    originatingConnectionId: Generated<AgentConnectionId | null>;
    caller: string;
    mode: "ask" | "automatic";
    state:
      | "running"
      | "waiting"
      | "answered"
      | "completed"
      | "cancelled"
      | "expired"
      | "interrupted"
      | "failed";
    requestId: RequestId | null;
    interactionId: string | null;
    handoff: boolean;
    result: JsonColumn<Record<string, z.infer<ReturnType<typeof z.json>>> | null>;
    reason: string | null;
    createdAt: Generated<Date>;
    updatedAt: Generated<Date>;
  };
  devices: DeviceTable;
  deviceDrivers: DeviceDriverTable;
  deviceConnectedNotices: DeviceConnectedNoticeTable;
  deviceSetupRetirements: { runnerId: RunnerId; publicKeyPem: string };
  agentHomeSkillInventory: {
    computerId: RunnerId;
    environmentId: EnvironmentId;
    bootId: string;
    connectionGeneration: number;
    connectionId: string;
    connectionLeaseId: string;
    bindingGeneration: number;
    scanSequence: number;
    scannedAt: Timestamp;
    scanStatus: "complete" | "failed";
    metadata: JsonColumn<readonly { fullName: string; description: string; digest: string }[]>;
  };
  uiReleaseJobs: {
    source: string;
    release: string;
    outcome: Generated<"pending" | "updated" | "failed" | "skipped" | "superseded">;
    result: string | null;
    merged: string | null;
    reason: string | null;
  };
  uiBuilds: {
    previous: Generated<boolean>;
    revoked: Generated<boolean>;
    replaces: string | null;
    customRevision: string | null;
    desktopBridgeVersion: number | null;
    active: Generated<boolean>;
    buildId: string;
    platform: import("@opensteer/protocol").UiPlatform;
    createdAt: Timestamp;
    /**
     * The Host API version of the source it was made from (its stamp; the Home's without one, and
     * for a layout).
     */
    hostApiVersion: number;
    /** A web build's files; a layout has none. */
    files: JsonColumn<import("@opensteer/protocol").UiBuildFile[]>;
    sizeBytes: number;
    author: JsonColumn<import("@opensteer/protocol").UiBuild["author"]>;
    /**
     * A mobile build: the phone layout, exactly as it was published, of whatever version: one this
     * Home no longer reads is kept and not served. Null for web.
     */
    layout: JsonColumn<import("@opensteer/protocol").PhoneLayoutEnvelope> | null;
    /**
     * A mobile build's own web screens: static files in the plugin pages' blob store, served at
     * the build's own page origin. Null when the layout has none, and for web.
     */
    screens: JsonColumn<PluginStaticPages> | null;
    /**
     * How many times it was made active. Its screens' sessions hold the count they were opened
     * under, so making it active again ends every earlier one.
     */
    activations: Generated<number>;
    /** The connection that published it; null for the person's own or a Run's of theirs. */
    publisherConnectionId: string | null;
    /** While active, the connection that made it active; null for the person or their Run. */
    activatorConnectionId: string | null;
    /**
     * The interface epoch of the source it was made from (its stamp; the first without one): a web
     * build is served only in that epoch. A layout records the Home's and is not held to it.
     */
    epoch: number;
    /** The upstream revision its source is based on (its stamp); null when unknown. */
    sourceRevision: string | null;
    /**
     * The other connections whose Disconnect reverts it: those behind the build an update
     * replaced.
     */
    carriedConnectionIds: Generated<string[]>;
  };
  agentHomeSettings: {
    computerId: RunnerId;
    environmentId: EnvironmentId;
    bootId: string;
    connectionGeneration: number;
    connectionId: string;
    connectionLeaseId: string;
    readSequence: number;
    readAt: Timestamp;
    fileStatus: "valid" | "missing" | "invalid";
    fileError: JsonColumn<import("@opensteer/protocol").AgentHomeSettingsError> | null;
    settings: JsonColumn<import("@opensteer/core").AgentHomeSettings>;
  };
  agentHomeInstructions: {
    computerId: RunnerId;
    environmentId: EnvironmentId;
    bootId: string;
    connectionGeneration: number;
    connectionId: string;
    connectionLeaseId: string;
    readSequence: number;
    readAt: Timestamp;
    fileStatus: "present" | "missing" | "unusable";
    fileText: Buffer | null;
    fileError: Buffer | null;
  };

  personalSettings: PersonalSettingsTable;
  taskGroups: TaskGroupTable;
  clientSyncState: ClientSyncStateTable;
  clientChanges: ClientChangesTable;
  toolCalls: ToolCallTable;
  transcriptItems: TranscriptItemTable;
  toolOutputImages: ToolOutputImageTable;
  runnerEventReceipts: RunnerEventReceiptTable;
  personalAttention: PersonalAttentionTable;

  agentConnections: AgentConnectionTable;
  agentAccessNotices: {
    id: NotificationId;
    agentConnectionId: AgentConnectionId;
    body: string;
    occurredAt: Timestamp;
  };
  /** Services tasks set up on their computers, as those last said. */
  keptServices: {
    environmentId: EnvironmentId;
    name: string;
    threadId: ThreadId;
    runId: RunId | null;
    /** When that Run began, as the computer says. */
    since: NullableTimestamp;
    label: string;
    stopping: Generated<"person" | "agent-lost" | null>;
  };
  agentConnectionTokens: AgentConnectionTokenTable;
  agentDirectoryCache: AgentDirectoryCacheTable;
  plugins: PluginTable;
  pluginVersions: PluginVersionTable;
  pluginServers: Omit<AppServerTable, "appId" | "port"> & {
    installationId: string;
    accessRule: Generated<import("@opensteer/core").AccessDecision | null>;
    accessLevel: Generated<import("@opensteer/core").ResourceAccessLevel | null>;
    accessTools: Generated<string[] | null>;
    pluginId: string;
    version: Generated<number | null>;
    port: number | null;
    retired: Generated<boolean>;
    /** Retired only until a version with a server returns. */
    suspended: Generated<boolean>;
    generationFloor: Generated<number>;
    staged: ColumnType<
      import("./plugin-server-store.js").PluginServerStage | null,
      import("./plugin-server-store.js").PluginServerStage | null | undefined,
      import("./plugin-server-store.js").PluginServerStage | null
    >;
    updatedAt: Generated<Date>;
  };
  pluginScheduleAuthority: {
    pluginId: string;
    scheduleName: string;
    enablerThreadId: ThreadId | null;
    enablerConnectionId: string | null;
    modeCeiling: ThreadAccessMode;
    admittedGrantRevision: number | null;
    updatedAt: Timestamp;
  };
  /** Who started an agent-started workflow run; each step is admitted under them as they stand. */
  pluginWorkflowAuthority: {
    id: string;
    pluginId: string;
    /** The start's key as the engine stores it on the run; null for a start plugin code made. */
    startKey: string | null;
    /** The engine's run, once its first check binds it. */
    runId: string | null;
    starterConnectionId: string | null;
    admittedGrantRevision: number | null;
    starterThreadId: ThreadId | null;
    modeCeiling: ThreadAccessMode;
    createdAt: Timestamp;
  };
  /**
   * A plugin server's or hosted publish's durable attempt. Runner attempts carry their exact
   * stream and the agent's admitted mode. Native Runs record their task and mode without a
   * connection. A hosted attempt (`backend: "hosted"`) is named by its operation ID, plugin and
   * version.
   */
  pluginServerAttempts: {
    id: string;
    connectionId: string | null;
    admittedGrantRevision: number | null;
    admittedAccessMode: ThreadAccessMode | null;
    threadId: ThreadId | null;
    backend: "http" | "mcp" | "http-mcp" | "hosted";
    resourceId: string;
    transportResourceId: Generated<string | null>;
    generation: number;
    runnerId: RunnerId | null;
    runnerBootId: string | null;
    runnerConnectionId: string | null;
    sourceDigest: ColumnType<string | null, string | null | undefined, string | null>;
    previewVerifiedAt: NullableTimestamp;
    outcome: ColumnType<
      "live" | "failed" | "cancelled" | null,
      "live" | "failed" | "cancelled" | null | undefined,
      "live" | "failed" | "cancelled" | null
    >;
    terminalEvidenceAt: NullableTimestamp;
    contactLostAt: NullableTimestamp;
    createdAt: Timestamp;
  };
  pluginServerSecrets: Omit<IntegrationServerSecretTable, "serverId" | "runnerId"> & {
    installationId: string;
    pluginId: string;
    computerId: RunnerId;
    sealedRecordId: string;
  };
  pluginServerTools: Omit<IntegrationToolTable, "serverId" | "connectionId" | "id"> & {
    id: string;
    installationId: string;
    pluginId: string;
    version: number;
    generation: number;
  };
  pluginServerToolDefinitions: Omit<
    IntegrationToolDefinitionsTable,
    "serverId" | "connectionId"
  > & {
    installationId: string;
    pluginId: string;
    version: number;
    generation: number;
  };
  pluginAccess: Omit<AppAccessTable, "appId"> & { pluginId: string };
  pluginKv: Omit<AppKvTable, "appId"> & { pluginId: string };
  pluginHostedDeployments: Omit<AppHostedDeploymentTable, "appId"> & {
    pluginId: string;
    liveSourceDigest: string | null;
    operationSourceDigest: string | null;
    operationId: string | null;
    failureSourceDigest: string | null;
  };
  /** The exact source each hosted version ships, taken once per version. */
  pluginHostedSources: {
    pluginId: string;
    version: number;
    kind: import("@opensteer/core").AppHostedKind;
    snapshotDigest: string;
    archiveSha256: string;
    createdAt: Generated<Timestamp>;
  };
  pluginHostedCleanupQueue: Omit<AppHostedCleanupQueueTable, "appId"> & {
    pluginId: string;
    deploymentId: string | null;
  };
  attachments: AttachmentTable;
  computerUseStops: ComputerUseStopTable;
  deployments: DeploymentTable;
  deploymentPredecessors: DeploymentPredecessorTable;
  mainComputer: MainComputerTable;
  companyConnection: CompanyConnectionTable;
  users: UserTable;
  authAccounts: AuthAccountTable;
  authSessions: AuthSessionTable;
  notificationPreviewKeys: NotificationPreviewKeyTable;
  personalRemoteAccess: PersonalRemoteAccessTable;
  personalRemoteAccountLink: PersonalRemoteAccountLinkTable;
  personalAccountLinkKeys: {
    challengeId: string;
    publicKey: string;
    privateKey: string;
    expiresAt: Timestamp;
  };
  personalDesktopUpdate: {
    position: Generated<string>;
    id: string;
    requestedBy: UserId;
    idempotencyKey: string;
    intent: JsonColumn<import("@opensteer/protocol/maintenance").DesktopUpdateIntent>;
    state: import("@opensteer/protocol/maintenance").DesktopUpdatePhase;
    fromVersion: string | null;
    targetVersion: string | null;
    incarnationId: string | null;
    detail: import("@opensteer/protocol/maintenance").DesktopUpdateOperation["detail"];
    createdAt: Timestamp;
    updatedAt: Timestamp;
  };
  personalRemoteAdministration: {
    position: Generated<string>;
    executionId: string;
    requestedIntent: JsonColumn<import("@opensteer/protocol").PersonalRemoteAdministrationIntent>;
    id: string;
    requestedBy: UserId;
    idempotencyKey: string;
    intent: JsonColumn<import("@opensteer/protocol").PersonalRemoteAdministrationIntent>;
    state: "pending" | "running" | "succeeded" | "failed";
    detail: string | null;
    createdAt: Timestamp;
    updatedAt: Timestamp;
  };
  personalRemoteSessions: PersonalRemoteSessionTable;
  personalRemoteSessionGrantUses: PersonalRemoteSessionGrantUseTable;
  authVerifications: AuthVerificationTable;
  authRateLimits: AuthRateLimitTable;
  authSsoProviders: AuthSsoProviderTable;
  authAdmissions: AuthAdmissionTable;
  authJwks: AuthJwkTable;
  hostOAuthResources: HostOAuthResourceTable;
  hostOAuthClientResources: HostOAuthClientResourceTable;
  hostOAuthClientAssertions: HostOAuthClientAssertionTable;
  hostOAuthClients: HostOAuthClientTable;
  hostOAuthRefreshTokens: HostOAuthRefreshTokenTable;
  hostOAuthAccessTokens: HostOAuthAccessTokenTable;
  hostOAuthConsents: HostOAuthConsentTable;
  hostAccountAdoptionProofs: HostAccountAdoptionProofTable;
  ownerEnrollments: OwnerEnrollmentTable;
  runners: RunnerTable;
  runnerEnrollments: RunnerEnrollmentTable;
  machineAccessSessions: MachineAccessSessionTable;
  machineAccessEvents: MachineAccessEventTable;
  executionEnvironments: ExecutionEnvironmentTable;
  harnessInstances: HarnessInstanceTable;
  harnessCatalogs: HarnessCatalogTable;

  securityAudit: SecurityAuditTable;

  threads: ThreadTable;
  messages: MessageTable;
  messageRevisions: MessageRevisionTable;
  threadInputs: ThreadInputTable;
  threadWorkInputs: ThreadInputTable;
  causalChains: CausalChainTable;
  runs: RunTable;
  runAttempts: RunAttemptTable;
  executionNodes: ExecutionNodeTable;
  grants: GrantTable;
  delegations: DelegationTable;
  requests: RequestTable;
  commandAttempts: CommandAttemptTable;
  taskQuestionNotices: {
    requestId: RequestId;
    messageId: MessageId | null;
  };
  requestCallJoins: RequestCallJoinTable;
  requestContinuations: RequestContinuationTable;
  triggers: TriggerTable;
  triggerRevisions: TriggerRevisionTable;
  triggerWatchActivations: TriggerWatchActivationTable;
  triggerOccurrences: TriggerOccurrenceTable;
  triggerOccurrenceAttempts: TriggerOccurrenceAttemptTable;
  providerSessions: ProviderSessionTable;
  commands: CommandTable;
  agentControlRequests: AgentControlRequestTable;
  triggerControlRequests: TriggerControlRequestTable;
  automationFailureNotices: AutomationFailureNoticeTable;
  threadVisits: ThreadVisitTable;

  credentials: CredentialTable;
  credentialVaultCanaries: CredentialVaultCanaryTable;
  browserProfiles: BrowserProfileTable;
  browserProfileDeletions: BrowserProfileDeletionTable;
  /** W8: a replaced target the Home goes on asking for the end of the Stops it held. */
  browserHistoryEntries: BrowserHistoryEntryTable;
  browserHistoryIcons: BrowserHistoryIconTable;
  browserSessions: BrowserSessionTable;
  hostedBrowserTabs: {
    browserId: string;
    guestId: string;
    ownerId: UserId;
    tabId: import("@opensteer/core").TabId;
    documentId: Generated<string | null>;
    closed: Generated<boolean>;
    revision: Generated<number>;
  };
  hostedBrowserVisits: { browserId: string; visitId: string };
  hostedBrowserSessions: {
    sessionId: AuthSessionId | "agent";
    expiresAt: Timestamp;
    ended: Generated<boolean>;
  };
  guestTabTombstones: { tabIdHash: string; expiresAt: Timestamp };
  personalTabs: PersonalTabTable;
  tabLayouts: TabLayoutTable;
  browserTabOpens: {
    ownerId: UserId;
    idempotencyKey: string;
    binding: JsonColumn<BrowserTabOpenBinding>;
    identityKey: string | null;
    runnerId: RunnerId;
    createdAt: Timestamp;
  };
  browserSessionAttachments: BrowserSessionAttachmentTable;
  browserSessionUses: BrowserSessionUseTable;

  browserSources: BrowserSourceTable;
  browserSourcePairings: BrowserSourcePairingTable;
  browserSiteGrants: BrowserSiteGrantTable;
  browserSignIns: BrowserSignInTable;
  credentialAccessAudit: CredentialAccessAuditTable;
  principals: PrincipalTable;
  integrationAuthAttempts: IntegrationAuthAttemptTable;
  channelConnections: ChannelConnectionTable;
  deviceRules: DeviceRuleTable;
  pluginOwnerSettings: {
    ownerUserId: UserId;
    targetKey: string;
    target: JsonColumn<{ readonly kind: "skill"; readonly fullName: string }>;
    enabled: boolean;

    revision: number;
  };
  runnerPluginDataRemovals: {
    runnerId: RunnerId;
    pluginId: string;
    createdAt: Timestamp;
  };

  channelAccounts: ChannelAccountTable;
  channelIdentities: ChannelIdentityTable;
  channelIngressEvents: ChannelIngressEventTable;
  bridgeConversations: BridgeConversationTable;
  bridgeDeliveries: BridgeDeliveryTable;
  bridgeLinkCodes: BridgeLinkCodeTable;
}

export type DeploymentRow = Selectable<DeploymentTable>;

export type ThreadRow = Selectable<ThreadTable>;
export type RunRow = Selectable<RunTable>;
export type RequestRow = Selectable<RequestTable>;
export type CommandRow = Omit<Selectable<CommandTable>, "frameSentAt">;
/** A command awaiting dispatch, with the AI account of the Run it names. */
export type PendingCommandRow = CommandRow & {
  readonly runHarnessInstanceId: HarnessInstanceId | null;
  /** A person sent the message its Run answers. */
  readonly runPersonWaited: boolean | null;
  /** Its Run fails at once where another waits for somebody to sign in to its AI account. */
  readonly runCannotWait?: boolean;
};

export interface PersonalSettingsTable {
  /** Each default plugin's ID in this Home, by its catalog ID; null once the person removed it. */
  defaultPlugins: Generated<Record<string, string | null>>;
  aiSetupDoneAt: Generated<Date | null>;
  idleCompactionPolicy: Generated<import("@opensteer/core").IdleCompactionPolicy>;
  usageLimitRecovery: Generated<import("@opensteer/core").UsageLimitRecoveryPolicy>;
  singletonKey: "personal";
  ownerId: UserId;
  agentHomeComputerId: RunnerId;
  agentHomePath: string;
  /** Set by adoption: the Agent home moves to the new main computer once it reports one. */
  agentHomeRebind: Generated<boolean>;
  voiceThreadId: ThreadId | null;
  quietTaskDays: QuietTaskDays;
  executionPreferences: JsonColumn<ExecutionPreferences>;
  /** The owner's own name, or null for "You"; see `owner-profile-store.ts`. */
  ownerName: Generated<string | null>;
  /** When anyone first chose or adopted a name; the computer's name seeds only before. */
  ownerNameSetAt: Generated<Date | null>;
  /** The Account revision and binding while the name is the linked Account's. */
  ownerNameRevision: Generated<string | null>;
  /** The linked Account's issuer and subject, and its email once the Account sent one. */
  ownerNameAccount: ColumnType<
    { readonly issuer: string; readonly subject: string; readonly email?: string } | null,
    | { readonly issuer: string; readonly subject: string; readonly email?: string }
    | null
    | undefined,
    { readonly issuer: string; readonly subject: string; readonly email?: string } | null
  >;
}
/** A person's named groups of tasks, each standing in their list at its key; see `task-groups.ts`. */
export interface TaskGroupTable {
  id: TaskGroupId;
  ownerId: UserId;
  name: string;
  /** It stands in Pinned, rather than in the rest of the list. */
  pinned: Generated<boolean>;
  /** Where it stands there among the person's open tasks (`TaskOrderKey`). */
  orderKey: string;
  createdAt: Generated<Date>;
  updatedAt: Generated<Date>;
}
export interface PersonalTabTable {
  id: import("@opensteer/core").TabId;
  ownerId: UserId;
  kind: import("@opensteer/core").TabKind;
  computerId: DeviceId;
  title: string;
  url: string | null;
  profileId: BrowserProfileId | null;
  profileName: string | null;
  pluginId: string | null;
  windowId: import("@opensteer/core").WindowId | null;
  windowApp: JsonColumn<ComputerAppIdentity | null>;
  pageBinding: JsonColumn<import("@opensteer/core").PageBinding | null>;
  favicon: string | null;
  iconRef: string | null;
  previewRef: string | null;
  previewWidth: number | null;
  previewHeight: number | null;
  openerTabId: import("@opensteer/core").TabId | null;
  openedBy: JsonColumn<import("@opensteer/core").TabOpenedBy>;
  generation: Generated<number>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  closedAt: NullableTimestamp;
  closedPosition: JsonColumn<import("@opensteer/core").ClosedPosition | null>;
}
export interface TabLayoutTable {
  ownerId: UserId;
  revision: Generated<number>;
  items: JsonColumn<import("@opensteer/core").TabLayout["items"]>;
}
export interface AppTable {
  id: import("@opensteer/core").AppId;
  ownerId: UserId;
  computerId: RunnerId;
  threadId: ThreadId | null;
  runId: RunId | null;
  originConnectionId: Generated<string | null>;
  name: string;
  creationKey: string | null;
  latestVersion: Generated<number>;
  activeVersion: Generated<number | null>;
  activeVersionBase: Generated<number | null>;
  deleting: Generated<boolean>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
/** One entry that lets someone other than the owner open one app (`kind` today: a link). */
export interface AppAccessTable {
  id: string;
  appId: import("@opensteer/core").AppId;
  kind: "link";
  /** Who granted it, as the command ledger records a command's sender (`authority_source`). */
  grantedBy: JsonColumn<Readonly<Record<string, unknown>>>;
  createdAt: Timestamp;
  expiresAt: NullableTimestamp;
  revokedAt: NullableTimestamp;
  lastUsedAt: NullableTimestamp;
  /** External cloud share URL when the entry belongs to a hosted server app. */
  externalLink: string | null;
}
export interface AppHostedDeploymentTable {
  appId: import("@opensteer/core").AppId;
  deploymentId: import("@opensteer/core").AppHostedDeploymentId;
  kind: import("@opensteer/core").AppHostedKind;
  status: import("@opensteer/core").AppHostedStatus;
  url: string;
  persistentData: boolean;
  envKeys: JsonColumn<readonly string[]>;
  /** What links serve, and since when; null while nothing is live. */
  liveVersion: number | null;
  deployedAt: NullableTimestamp;
  operationStage: import("@opensteer/core").AppHostedStage | null;
  operationVersion: number | null;
  operationStartedAt: NullableTimestamp;
  operationCancelling: boolean;
  failureStage: import("@opensteer/core").AppHostedStage | null;
  failureVersion: number | null;
  failureMessage: string | null;
  failedAt: NullableTimestamp;
  unsharedAt: NullableTimestamp;
  cleanupAt: NullableTimestamp;
  archivedAt: NullableTimestamp;
  updatedAt: Timestamp;
}
export interface AppHostedCleanupQueueTable {
  appId: import("@opensteer/core").AppId;
  createdAt: Timestamp;
}
export interface AppKvTable {
  appId: import("@opensteer/core").AppId;
  key: string;
  value: JsonColumn<unknown>;
  sizeBytes: number;
  updatedAt: Timestamp;
}
export interface AppServerTable {
  appId: import("@opensteer/core").AppId;
  computerId: RunnerId;
  port: number;
  desiredState: "running" | "stopped";
  generation: Generated<number>;
  launchPending: Generated<boolean>;
  launchDigest: Generated<string | null>;
  lastError: string | null;
}

export interface DeviceTable {
  id: DeviceId;
  deploymentId: DeploymentId;
  ownerKind: "deployment" | "user";
  ownerUserId: UserId | null;
  name: string;
  kind: DeviceKind;
  platform: DevicePlatform | null;
  form: DeviceForm | null;
  accessPolicy: JsonColumn<StoredDevicePolicy>;
  accessPolicyRevision: Generated<number>;
  screenIdentityHash: ColumnType<string | null, string | null | undefined, string | null>;
  facts: ColumnType<DeviceFacts, DeviceFacts | undefined, DeviceFacts>;
  factsReportedAt: NullableTimestamp;
  asleepSince: NullableTimestamp;
  removedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export interface DeviceDriverTable {
  deviceId: DeviceId;
  role: DeviceDriverRole;
  runnerId: RunnerId;
  generation: ColumnType<string, number | string, number | string>;
  detachedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
export interface DeviceConnectedNoticeTable {
  deviceId: DeviceId;
  ownerUserId: UserId;
  deviceName: string;
  connectedAt: Timestamp;
  dismissedAt: NullableTimestamp;
}

/** Tables read only while upgrading older Homes. */
export type PrePluginTables = {
  computerAppSetupRequests: ComputerAppSetupRequestTable;
  integrationRequestDetails: IntegrationRequestDetailTable;
  integrationAuthorityGenerations: IntegrationAuthorityGenerationTable;
  integrationAuthorityPending: IntegrationAuthorityPendingTable;
  integrationConnections: IntegrationConnectionTable;
  integrationInstallations: IntegrationInstallationTable;
  integrationServers: IntegrationServerTable;
  integrationTools: IntegrationToolTable;
  integrationToolDefinitions: IntegrationToolDefinitionsTable;
  integrationGrants: IntegrationGrantTable;
};
