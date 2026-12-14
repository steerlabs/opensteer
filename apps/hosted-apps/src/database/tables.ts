import type {
  ControlPlaneAccountId,
  HostedAppDeployId,
  HostedAppId,
  HostedAppKey,
} from "@opensteer/control-plane-protocol";
import type { AppHostedKind, AppId, DeploymentId } from "@opensteer/core";
import type { ColumnType, Selectable } from "kysely";

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;

export type PublishedAppDbStatus = "draft" | "live" | "unshared" | "archived" | "deleting";

export type PublishedDeployStatus =
  | "preparing"
  | "queued"
  | "building"
  | "starting"
  | "checking"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface PublishedAppTable {
  id: HostedAppId;
  ownerAccountId: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  appId: AppId;
  appKey: HostedAppKey;
  name: string;
  kind: AppHostedKind;
  status: PublishedAppDbStatus;
  liveVersion: number | null;
  liveSha256: string | null;
  liveStaticPrefix: string | null;
  liveImageRef: string | null;
  liveStartCommand: string | null;
  liveRuntimeStartedAt: NullableTimestamp;
  /** The attempt whose release links serve; null while nothing is live. */
  liveDeployId: ColumnType<
    HostedAppDeployId | null,
    HostedAppDeployId | null | undefined,
    HostedAppDeployId | null
  >;
  /** Most recent different, successful release retained for code rollback. */
  previousDeployId: ColumnType<
    HostedAppDeployId | null,
    HostedAppDeployId | null | undefined,
    HostedAppDeployId | null
  >;
  sourceArchiveKey: string | null;
  uploadId: ColumnType<string | null, string | null | undefined, string | null>;
  /** The Home operation the open upload reservation was made for, when it named one. */
  uploadOperationId: ColumnType<string | null, string | null | undefined, string | null>;
  uploadExpiresAt: NullableTimestamp;
  persistentData: boolean;
  envKeys: ColumnType<string[], string | string[] | undefined, string | string[]>;
  sealedEnv: string | null;
  sealedEdgeSecret: string;
  sealedShareSecret: string;
  flyAppName: string | null;
  flyMachineId: string | null;
  flyVolumeId: string | null;
  flyUpstreamUrl: string | null;
  unsharedAt: NullableTimestamp;
  lastVisitedAt: NullableTimestamp;
  archivedAt: NullableTimestamp;
  deployedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface PublishedAppDeployTable {
  id: HostedAppDeployId;
  publishedAppId: HostedAppId;
  kind: AppHostedKind;
  sourceVersion: number;
  sourceSha256: string;
  /** The Home's ID for this attempt; null for attempts from a Home that names none. */
  operationId: ColumnType<string | null, string | null | undefined, string | null>;
  previewCommand: ColumnType<string | null, string | null | undefined, string | null>;
  previewBaseId: ColumnType<
    HostedAppDeployId | null,
    HostedAppDeployId | null | undefined,
    HostedAppDeployId | null
  >;
  /**
   * What the request asked for (contents, start command, data and env choices), so a replay of
   * the same operation is recognised only when it asks for exactly the same thing.
   */
  requestDigest: ColumnType<string | null, string | null | undefined, string | null>;
  imageRef: ColumnType<string | null, string | null | undefined, string | null>;
  archiveKey: string | null;
  staticPrefix: ColumnType<string | null, string | null | undefined, string | null>;
  startCommand: string | null;
  persistentData: boolean;
  sealedEnvSnapshot: string | null;
  status: PublishedDeployStatus;
  cancelRequestedAt: NullableTimestamp;
  removeIfNeverLive: boolean;
  workerId: string | null;
  leaseExpiresAt: NullableTimestamp;
  errorStage: "building" | "starting" | "checking" | null;
  errorMessage: string | null;
  buildLogs: string | null;
  cleanupFlyAppName: ColumnType<string | null, string | null | undefined, string | null>;
  cleanupFlyMachineId: ColumnType<string | null, string | null | undefined, string | null>;
  cleanupFlyVolumeId: ColumnType<string | null, string | null | undefined, string | null>;
  createdAt: Timestamp;
  startedAt: NullableTimestamp;
  finishedAt: NullableTimestamp;
}

export interface PublishedAppAccessTable {
  accessId: string;
  publishedAppId: HostedAppId;
  createdAt: Timestamp;
  expiresAt: NullableTimestamp;
  revokedAt: NullableTimestamp;
  lastUsedAt: NullableTimestamp;
}

/** An attempt cancelled before it reached the service: it can never start afterwards. */
export interface PublishedAppOperationFenceTable {
  ownerAccountId: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  appId: AppId;
  operationId: string;
  createdAt: Timestamp;
}

export interface HostedAppsDatabaseSchema {
  publishedAppExecutions: {
    publishedAppId: HostedAppId;
    operationId: string;
    releaseId: HostedAppDeployId;
    startedAt: Timestamp;
    finishedAt: NullableTimestamp;
    exitCode: ColumnType<number | null, undefined, number>;
  };
  publishedApps: PublishedAppTable;
  publishedAppOperationFences: PublishedAppOperationFenceTable;
  publishedAppAccountRevocations: { accountId: ControlPlaneAccountId; revokedBefore: Timestamp };
  publishedAppDeploys: PublishedAppDeployTable;
  publishedAppAccess: PublishedAppAccessTable;
}

export type PublishedAppRow = Selectable<PublishedAppTable>;
export type PublishedAppDeployRow = Selectable<PublishedAppDeployTable>;
export type PublishedAppAccessRow = Selectable<PublishedAppAccessTable>;
