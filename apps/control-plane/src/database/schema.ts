import type {
  AgentDirectoryEntryTable,
  AgentDirectoryStateTable,
} from "../agent-directory/tables.js";
import type {
  CloudComputerCheckoutTable,
  CloudComputerBackupTargetTable,
  CloudComputerBackupNamespaceTable,
  CloudComputerEgressEndpointTable,
  CloudComputerStripeEventTable,
  CloudComputerTable,
  CloudBrowserSignInTable,
  CloudBrowserTable,
  ExitDeviceTable,
} from "../cloud-computers/tables.js";
import type {
  CompanyAllowanceTable,
  CompanyDomainTable,
  CompanyTable,
} from "../companies/tables.js";
import type { NotificationPreviewEnvelope } from "@opensteer/core";
import type { DeploymentLifecycle } from "@opensteer/core";
import type {
  ControlPlaneAccountId,
  ConnectOperationId,
  ConnectState,
  PersonalHostAccountLinkChallengeId,
  HostedOAuthAttemptId,
  HostedOAuthRefreshTransactionId,
  NotificationDevicePlatform,
  ProjectionGeneration,
  AccountNotificationKind,
} from "@opensteer/control-plane-protocol";
import type {
  TelemetryArch,
  TelemetryEventName,
  TelemetryInstallId,
  TelemetryPlatform,
  TelemetryReleaseChannel,
} from "@opensteer/control-plane-protocol/telemetry";
import type {
  AccountSignInProvider,
  DeploymentId,
  HostInstanceId,
  HostKeyFingerprint,
  NotificationId,
  ThreadId,
} from "@opensteer/core";
import type { ColumnType, Generated, Selectable } from "kysely";

export type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
export type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
export type BigInteger<T extends number = number> = ColumnType<string, T | string, T | string>;
/**
 * Better Auth's Kysely adapter writes array fields as serialized JSON when
 * `supportsArrays` is false. Direct control-plane writes use the same storage
 * representation explicitly; PostgreSQL returns parsed arrays on reads.
 */
export type JsonStringArray = ColumnType<readonly string[], string, string>;
export type JsonValue = ColumnType<unknown, unknown, unknown>;

export interface UserTable {
  cloudStopped: Generated<boolean>;
  cloudStopOwned: Generated<boolean>;
  id: ControlPlaneAccountId;
  displayName: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** The deletion attempt holding this Account's fence; see `beginAccountDeletion`. */
  deletionAttemptId: string | null;
  /** Set only when the synthetic purchase's sign-in made this Account; see app-review-sign-in. */
  syntheticAt: Generated<Date | null>;
  /** The company whose sign-in opens this Account; see `company-sign-in.ts`. */
  companyId: Generated<string | null>;
  /** The email domain that a removed company of this Account had proven; see `CompanyStore.allow`. */
  formerCompanyDomain: Generated<string | null>;
  deletionFencedUntil: NullableTimestamp;
  /** Bumped by every name change; see `AccountProfiles`. */
  nameRevision: ColumnType<string, never, string>;
}

export interface AuthAccountTable {
  id: string;
  accountId: string;
  providerId: string;
  userId: ControlPlaneAccountId;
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

export interface AuthSessionTable {
  id: string;
  userId: ControlPlaneAccountId;
  token: string;
  expiresAt: Timestamp;
  ipAddress: string | null;
  userAgent: string | null;
  /** Provider this session signed in with (`apple` or `google`), when known. */
  signInProvider: Generated<AccountSignInProvider | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface AuthVerificationTable {
  id: string;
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
  lastRequest: BigInteger;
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

export interface OAuthClientTable {
  id: string;
  clientId: string;
  clientSecret: string | null;
  clientDiscoveryId: Generated<string | null>;
  clientCredentialsScopes: Generated<JsonStringArray | null>;
  backchannelLogoutUri: Generated<string | null>;
  backchannelLogoutSessionRequired: Generated<boolean | null>;
  applicationType: Generated<string | null>;
  jwks: Generated<string | null>;
  jwksUri: Generated<string | null>;
  dpopBoundAccessTokens: Generated<boolean | null>;
  disabled: boolean;
  skipConsent: boolean | null;
  enableEndSession: boolean | null;
  subjectType: string | null;
  scopes: JsonStringArray | null;
  userId: ControlPlaneAccountId | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  name: string | null;
  uri: string | null;
  icon: string | null;
  contacts: JsonStringArray | null;
  tos: string | null;
  policy: string | null;
  softwareId: string | null;
  softwareVersion: string | null;
  softwareStatement: string | null;
  redirectUris: JsonStringArray;
  postLogoutRedirectUris: JsonStringArray | null;
  tokenEndpointAuthMethod: string | null;
  grantTypes: JsonStringArray | null;
  responseTypes: JsonStringArray | null;
  requirePkce: boolean | null;
  referenceId: string | null;
  metadata: JsonValue | null;
}

interface OAuthResourceTable {
  id: string;
  identifier: string;
  name: string;
  accessTokenTtl: number | null;
  refreshTokenTtl: number | null;
  signingAlgorithm: string | null;
  signingKeyId: string | null;
  allowedScopes: JsonStringArray | null;
  customClaims: JsonValue | null;
  dpopBoundAccessTokensRequired: boolean | null;
  disabled: boolean | null;
  createdAt: NullableTimestamp;
  updatedAt: NullableTimestamp;
  policyVersion: number | null;
  metadata: JsonValue | null;
}

interface OAuthClientResourceTable {
  id: string;
  clientId: string;
  resourceId: string;
  metadata: JsonValue | null;
  createdAt: NullableTimestamp;
}

interface OAuthClientAssertionTable {
  id: string;
  expiresAt: Timestamp;
}

interface OAuthRefreshTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: string | null;
  userId: ControlPlaneAccountId;
  referenceId: string | null;
  authorizationCodeId: Generated<string | null>;
  resources: Generated<JsonStringArray | null>;
  requestedUserInfoClaims: Generated<JsonStringArray | null>;
  rotatedAt: NullableTimestamp;
  rotationReplayFor: Generated<string | null>;
  rotationReplayResponse: Generated<string | null>;
  rotationReplayExpiresAt: NullableTimestamp;
  confirmation: Generated<JsonValue | null>;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  revoked: NullableTimestamp;
  authTime: NullableTimestamp;
  scopes: JsonStringArray;
}

interface OAuthAccessTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: string | null;
  userId: ControlPlaneAccountId | null;
  referenceId: string | null;
  refreshId: string | null;
  authorizationCodeId: Generated<string | null>;
  resources: Generated<JsonStringArray | null>;
  requestedUserInfoClaims: Generated<JsonStringArray | null>;
  revoked: NullableTimestamp;
  confirmation: Generated<JsonValue | null>;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  scopes: JsonStringArray;
}

interface OAuthConsentTable {
  resources: Generated<JsonStringArray | null>;
  requestedUserInfoClaims: Generated<JsonStringArray | null>;
  id: string;
  clientId: string;
  userId: ControlPlaneAccountId | null;
  referenceId: string | null;
  scopes: JsonStringArray;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * Browser session for the apex web portal. The portal proves identity once
 * through the Account authorization server and then reads the control-plane
 * database directly, so no OAuth token outlives the callback. The row is bound
 * to the Account session that proved it: revoking that session anywhere —
 * sign-out, `DELETE /v1/account/sessions`, Account deletion — removes this row
 * with it.
 */
export interface PortalSessionTable {
  id: string;
  tokenHash: string;
  accountId: ControlPlaneAccountId;
  accountSessionId: string;
  expiresAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * The browser session behind each browser grant: an Opensteer's workspace opened from it ends
 * when that browser signs out. The row goes with the Account session, so a Host asking about
 * its grant learns the browser signed out when the row is gone.
 */
export interface AccountHostBrowserGrantTable {
  grantId: string;
  deploymentId: DeploymentId;
  accountSessionId: string;
  createdAt: Timestamp;
}

export interface DeploymentTable {
  id: DeploymentId;
  ownerAccountId: ControlPlaneAccountId;
  name: string;
  reachability: "canonical" | "routed";
  activeHostInstanceId: HostInstanceId;
  hostKeyFingerprint: HostKeyFingerprint;
  canonicalOrigin: string;
  lifecycle: DeploymentLifecycle;
  oidcClientId: string | null;
  authorityEnvelope: JsonValue | null;
  directoryGeneration: ColumnType<
    string,
    ProjectionGeneration | string | undefined,
    ProjectionGeneration | string
  >;
  accountLink: JsonValue | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** Rises by one each time the Account moves this Deployment to another computer. */
  epoch: Generated<number>;
  /** When the main computer's lease runs out, the Account's clock margin included. */
  leaseExpiresAt: ColumnType<Date, Date | string | undefined, Date | string>;
  mainComputerSeenAt: Generated<Date | null>;
  mainComputerName: Generated<string | null>;
  mainComputerKind: Generated<"mac" | "cloud-computer" | null>;
  /** Set when the main computer deliberately released its lease at Sign out; cleared on next lease. */
  mainComputerSignedOutAt: Generated<Date | null>;
  /** The newest lease generation its Host renewed or released with; null after an epoch flip. */
  mainComputerLeaseGeneration: Generated<number | null>;
  /** The Host start that took that generation, so the same start asking twice is given it once. */
  mainComputerLeaseStart: Generated<string | null>;
  /** Earlier starts the current one replaced, oldest first; none of them takes a lease again. */
  mainComputerLeaseStartsEnded: Generated<string[]>;
  /** The epoch at which the main computer's last renewal said that only its lease holds its work. */
  mainComputerWorkReadyEpoch: Generated<number | null>;
}

export interface DeploymentTransferTable {
  id: string;
  deploymentId: DeploymentId;
  kind: "change" | "restore";
  fromEpoch: number;
  state: "preparing" | "ready" | "completed" | "cancelled";
  target: JsonValue | null;
  claimantHash: string | null;
  claimerKind: "mac" | "cloud-computer" | null;
  claimerComputerId: string | null;
  claimExpiresAt: NullableTimestamp;
  completionTokenHash: string | null;
  replacedCompletionTokenHashes: Generated<readonly string[]>;
  completedHostInstanceId: string | null;
  sealedResult: string | null;
  /** The key and download token the source sealed its archive with, held only while open. */
  sealedArchive: Generated<string | null>;
  archiveSizeBytes: ColumnType<string | null, number | null | undefined, number | null>;
  archiveManifest: JsonValue;
  createdAt: ColumnType<Date, Date | string, Date | string>;
  readyAt: NullableTimestamp;
  completedAt: NullableTimestamp;
  cancelledAt: NullableTimestamp;
}

/** A Host instance this Deployment moved away from, kept only to answer it `superseded`. */
export interface DeploymentFormerInstanceTable {
  deploymentId: DeploymentId;
  epoch: number;
  hostInstanceId: HostInstanceId;
  credentialHash: string;
  supersededAt: Timestamp;
}

interface DeploymentCredentialTable {
  deploymentId: DeploymentId;
  tokenHash: string;
  createdAt: Timestamp;
  rotatedAt: Timestamp;
}

interface HostedOAuthBrokerAttemptTable {
  attemptId: HostedOAuthAttemptId;
  accountSubject: ControlPlaneAccountId;
  contextKeyVersion: number | null;
  deploymentId: DeploymentId;
  encryptedContext: Buffer | null;
  provider: string;
  requestedScopeDigest: string;
  launchTicketHash: string | null;
  browserBindingHash: Generated<string | null>;
  returnProofHash: Generated<string | null>;
  stateHash: string | null;
  expiresAt: Timestamp;
  status:
    | "pending"
    | "launched"
    | "exchanging"
    | "held"
    | "sealed"
    | "acknowledged"
    | "denied"
    | "failed"
    | "expired";
  retryGeneration: Generated<number>;
  failureCode: string | null;
  registryRevision: number;
  hostPublicKey: string;
  sealedCiphertext: JsonValue | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

interface HostedOAuthBrokerRefreshTable {
  requestBindingDigest: string;
  transactionId: HostedOAuthRefreshTransactionId;
  accountSubject: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  provider: string;
  expiresAt: Timestamp;
  status: "pending" | "sealed" | "acknowledged" | "failed" | "expired";
  failureCode: string | null;
  providerError: string | null;
  registryRevision: number;
  hostPublicKey: string;
  sealedCiphertext: JsonValue | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface DeploymentConnectTable {
  deploymentId: DeploymentId;
  state: ConnectState;
  origin: string | null;
  generation: BigInteger<ProjectionGeneration>;
  accessRoute: ColumnType<unknown | null, unknown | null | undefined, unknown | null>;
  observedAt: NullableTimestamp;
  updatedAt: Timestamp;
}

export interface PersonalHostAccountLinkChallengeTable {
  challengeId: PersonalHostAccountLinkChallengeId;
  ownerAccountId: ControlPlaneAccountId;
  operationId: string;
  credentialHash: string;
  name: string;
  authority: JsonValue;
  reservedDeploymentId: DeploymentId;
  reservedHostInstanceId: HostInstanceId;
  reservedHostKeyFingerprint: HostKeyFingerprint;
  proofFingerprint: string | null;
  hostCredentialHash: string | null;
  linkGeneration: string | null;
  state: "pending" | "reserved" | "activated" | "cancelled" | "expired" | "unlinked";
  sealedResult: string | null;
  sealedIssue: string | null;
  challengeExpiresAt: Timestamp;
  resultExpiresAt: NullableTimestamp;
  activatedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export type ConnectResourceState =
  "provisioning" | "ready" | "rotating" | "deleting" | "error" | "revoked";
export type ConnectResourceOperationKind = "provision" | "rotate" | "revoke";

export interface DeploymentConnectResourceTable {
  deploymentId: DeploymentId;
  provider: "cloudflare";
  state: ConnectResourceState;
  hostname: string;
  tunnelName: string;
  tunnelId: string | null;
  dnsRecordId: string | null;
  legacyHostname: Generated<string | null>;
  legacyUntil: Generated<Date | null>;
  localOrigin: string;
  credentialGeneration: BigInteger;
  operationId: ConnectOperationId | null;
  operationKind: ConnectResourceOperationKind | null;
  operationExpiresAt: NullableTimestamp;
  lastCompletedOperationId: ConnectOperationId | null;
  lastCompletedOperationKind: ConnectResourceOperationKind | null;
  /** A revoke the Account owes after the Deployment moved to another computer. */
  handoffOperationId: Generated<ConnectOperationId | null>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * Connect resources at the provider whose Deployment is gone (the one-Opensteer
 * migration unlinked it). The Connect sweep removes them there, then the row.
 */
export interface DeploymentConnectOrphanTable {
  deploymentId: DeploymentId;
  hostname: string;
  legacyHostname: string | null;
  tunnelName: string;
  tunnelId: string | null;
  dnsRecordId: string | null;
  createdAt: Generated<Date>;
}

export interface DeploymentConnectOperationTable {
  deploymentId: DeploymentId;
  operationId: ConnectOperationId;
  operationKind: ConnectResourceOperationKind;
  requestFingerprint: string;
  state: "running" | "failed" | "completed";
  resultGeneration: BigInteger | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface DeploymentAdoptionOperationTable {
  proofId: string;
  ownerAccountId: ControlPlaneAccountId;
  requestFingerprint: string;
  state: "completed" | "acknowledged" | "expired";
  receipt: JsonValue;
  sealedProvisioningBundle: string | null;
  resultExpiresAt: Timestamp;
  acknowledgedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface CloudDeploymentOperationTable {
  operationId: string;
  ownerAccountId: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  name: string;
  canonicalOrigin: string;
  status: "creating" | "ready" | "failed" | "deleting" | "deleted";
  desiredState: "present" | "deleted";
  error: string | null;
  /** What the operation is waiting on right now; never a failure, which belongs in `error`. */
  progress: string | null;
  /** The release the deployment last converged to; null until one is applied. */
  appliedRelease: string | null;
  sealedMaterial: string | null;
  lastReconciledAt: Timestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * One phone install's push registration. The provider token is held as
 * ciphertext because it is a capability to interrupt somebody: anyone holding
 * it and the platform credentials can put words on their lock screen. The hash
 * beside it is what makes "this token already belongs to another install"
 * answerable without ever decrypting anything.
 */
export interface NotificationDeviceTable {
  apsEnvironment: "development" | "production" | null;
  id: string;
  accountId: ControlPlaneAccountId;
  installationId: string;
  application: "mobile";
  platform: NotificationDevicePlatform;
  tokenCiphertext: string;
  tokenHash: string;
  approvalsEnabled: boolean;
  runOutcomesEnabled: boolean;
  registeredAt: Timestamp;
  updatedAt: Timestamp;
  lastSeenAt: Timestamp;
  disabledAt: NullableTimestamp;
}

/**
 * What the Account did with one Host publication, kept whatever that was.
 *
 * Delivery rows cannot answer "have I seen this publication before": a
 * publication that reached nobody writes none, and the ones it does write
 * vanish with the device they were addressed to. The receipt is the durable
 * answer instead — one row per (Deployment, notification), written even for a
 * zero-delivery outcome and never cascaded by a device — so a Host retrying a
 * publication is told what it already became rather than fanning it out again.
 */
export interface NotificationPublicationTable {
  deploymentId: DeploymentId;
  notificationId: NotificationId;
  threadId: ThreadId | null;
  kind: AccountNotificationKind;
  deliveries: Generated<number>;
  receivedAt: Timestamp;
}

/** One attempt-tracked delivery of one publication to one device. */
export interface NotificationDeliveryTable {
  agentConnectionId: Generated<string | null>;
  preview: ColumnType<
    NotificationPreviewEnvelope | null,
    NotificationPreviewEnvelope | null | undefined,
    NotificationPreviewEnvelope | null
  >;
  notificationId: NotificationId;
  deviceId: string;
  deploymentId: DeploymentId;
  threadId: ThreadId | null;
  requestId: string | null;
  messageId: string | null;
  kind: AccountNotificationKind;
  expiresAt: Timestamp;
  status: "pending" | "delivered" | "failed" | "dropped";
  attempts: Generated<number>;
  nextAttemptAt: Timestamp;
  leaseToken: string | null;
  leaseExpiresAt: NullableTimestamp;
  providerOutcome: string | null;
  createdAt: Timestamp;
  completedAt: NullableTimestamp;
}

/**
 * Coarse, anonymous desktop telemetry events. No account ID, IP address,
 * prompt, URL, or file path is ever stored here; rows expire after 180 days.
 */
export interface TelemetryEventTable {
  eventId: string;
  installId: TelemetryInstallId;
  eventName: TelemetryEventName;
  appVersion: string;
  releaseChannel: TelemetryReleaseChannel;
  platform: TelemetryPlatform;
  arch: TelemetryArch;
  osVersion: string;
  properties: JsonValue;
  occurredAt: Timestamp;
  receivedAt: Timestamp;
}

export interface ControlPlaneDatabaseSchema {
  telemetryEvents: TelemetryEventTable;
  agentDirectoryState: AgentDirectoryStateTable;
  agentDirectoryEntries: AgentDirectoryEntryTable;
  cloudBrowserExitDevices: ExitDeviceTable;
  cloudComputerBrowsers: CloudBrowserTable;
  cloudBrowserSignIns: CloudBrowserSignInTable;
  cloudBrowserGrants: {
    grantId: string;
    deploymentId: string;
    sessionId: string | null;
    nativeClientId: Generated<string | null>;
    authorizationCodeId: string | null;
  };
  companies: CompanyTable;
  companyDomains: CompanyDomainTable;
  companyAllowances: CompanyAllowanceTable;
  cloudComputerArrivals: { accountId: ControlPlaneAccountId };
  cloudComputers: CloudComputerTable;
  cloudComputerOperatorActions: {
    actor: string;
    action: string;
    actedAt: Generated<Date>;
    reason: string;
  };
  cloudComputerBackupTargets: CloudComputerBackupTargetTable;
  cloudComputerBackupNamespaces: CloudComputerBackupNamespaceTable;
  cloudComputerCheckouts: CloudComputerCheckoutTable;
  billingCustomers: import("../billing/tables.js").BillingCustomerTable;
  billingSettings: import("../billing/tables.js").BillingSettingsTable;
  billingSales: import("../billing/tables.js").BillingSaleTable;
  billingOrders: import("../billing/tables.js").BillingOrderTable;
  accountSignOuts: import("../cloud-computers/tables.js").AccountSignOutTable;
  cloudComputerInvitations: import("../cloud-computers/invitations.js").CloudComputerInvitationTable;
  browserSignupSettings: {
    what: "browser";
    publicOpen: boolean | null;
    places: Generated<number>;
    perHour: Generated<number>;
    terms: string | null;
  };
  browserSignupLine: {
    ticket: Generated<string>;
    accountId: ControlPlaneAccountId;
    identityId: string;
    terms: string;
    joinedAt: Generated<Date>;
  };
  browserStopActors: {
    accountId: ControlPlaneAccountId;
    provider: "apple" | "google";
    identityId: string;
  };
  admissions: import("../cloud-computers/browser-only.js").AdmissionTable;
  admissionSettings: import("../cloud-computers/browser-only.js").AdmissionSettingsTable;
  stoppedPeople: import("../cloud-computers/browser-only.js").StoppedPersonTable;
  cloudComputerHealth: import("../cloud-computers/tables.js").CloudComputerHealthTable;
  homeReleases: import("../cloud-computers/tables.js").HomeReleaseTable;
  cloudComputerEgressEndpoints: CloudComputerEgressEndpointTable;
  /** Those that the second browser service knows; see browser-fleet-migration.ts. */
  cloudBrowserSecondExits: CloudComputerEgressEndpointTable;
  cloudComputerStripeEvents: CloudComputerStripeEventTable;
  cloudDeploymentOperations: CloudDeploymentOperationTable;
  users: UserTable;
  authAccounts: AuthAccountTable;
  authSessions: AuthSessionTable;
  authVerifications: AuthVerificationTable;
  authRateLimits: AuthRateLimitTable;
  authJwks: AuthJwkTable;
  oauthClients: OAuthClientTable;
  oauthResource: OAuthResourceTable;
  oauthClientResource: OAuthClientResourceTable;
  oauthClientAssertion: OAuthClientAssertionTable;
  oauthRefreshToken: OAuthRefreshTokenTable;
  oauthAccessTokens: OAuthAccessTokenTable;
  oauthConsents: OAuthConsentTable;
  portalSessions: PortalSessionTable;
  accountHostBrowserGrants: AccountHostBrowserGrantTable;
  deployments: DeploymentTable;
  deploymentCredentials: DeploymentCredentialTable;
  deploymentFormerInstances: DeploymentFormerInstanceTable;
  deploymentTransfers: DeploymentTransferTable;
  hostedOAuthBrokerAttempts: HostedOAuthBrokerAttemptTable;
  hostedOAuthBrokerRefreshes: HostedOAuthBrokerRefreshTable;
  deploymentConnect: DeploymentConnectTable;
  personalHostAccountLinkChallenges: PersonalHostAccountLinkChallengeTable;
  deploymentConnectResources: DeploymentConnectResourceTable;
  deploymentAddressOwners: {
    deploymentId: string;
    ownerAccountId: string | null;
    hostKeyFingerprint: string | null;
  };
  deploymentConnectOrphans: DeploymentConnectOrphanTable;
  deploymentConnectOperations: DeploymentConnectOperationTable;
  deploymentAdoptionOperations: DeploymentAdoptionOperationTable;
  notificationDevices: NotificationDeviceTable;
  notificationDeliveries: NotificationDeliveryTable;
  notificationPublications: NotificationPublicationTable;
}

export type DeploymentRow = Selectable<DeploymentTable>;
export type DeploymentConnectRow = Selectable<DeploymentConnectTable>;
export type PersonalHostAccountLinkChallengeRow = Selectable<PersonalHostAccountLinkChallengeTable>;
export type DeploymentConnectResourceRow = Selectable<DeploymentConnectResourceTable>;
export type DeploymentConnectOperationRow = Selectable<DeploymentConnectOperationTable>;
export type DeploymentAdoptionOperationRow = Selectable<DeploymentAdoptionOperationTable>;
export type NotificationDeviceRow = Selectable<NotificationDeviceTable>;

// Retain this alias for tables whose IDs Better Auth generates internally.
