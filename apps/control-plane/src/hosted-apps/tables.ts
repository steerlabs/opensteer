import type { AppId } from "@opensteer/core";
import type {
  ControlPlaneAccountId,
  HostedAppId,
  HostedAppKey,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type { ColumnType, Selectable } from "kysely";

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;

/** The stages a deploy spends in the cloud; the Host's own (packaging, uploading) never get here. */
export type HostedAppCloudStage = "building" | "starting" | "checking";

export type HostedAppLegacyState = "deploying" | "running" | "stopped" | "failed";

export interface HostedAppTable {
  id: HostedAppId;
  ownerAccountId: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  appId: AppId;
  appKey: HostedAppKey;
  name: string;
  /** Compatibility column kept populated during rolling deploys; read `live`/`operation`/`failure`. */
  state: ColumnType<HostedAppLegacyState, HostedAppLegacyState | undefined, HostedAppLegacyState>;
  /** The live copy's source; null until a deploy first goes live. */
  sourceVersion: number | null;
  sourceSha256: string | null;
  startCommand: string | null;
  persistentData: boolean;
  envKeys: ColumnType<string[], string | string[] | undefined, string | string[]>;
  sealedEnv: string | null;
  sealedEdgeSecret: string;
  sealedShareSecret: string;
  /** The live image. Set with the other live columns, only once a deploy answered. */
  imageRef: string | null;
  runtimeAppName: string | null;
  runtimeMachineId: string | null;
  runtimeVolumeId: string | null;
  runtimeUpstreamUrl: string | null;
  operationLeaseId: string | null;
  operationLeaseExpiresAt: NullableTimestamp;
  /** The deploy in progress, while its lease holds; null for other leased operations. */
  operationStage: HostedAppCloudStage | null;
  operationSourceVersion: number | null;
  operationStartedAt: NullableTimestamp;
  /** The last deploy that did not go live. */
  failureStage: HostedAppCloudStage | null;
  failureSourceVersion: number | null;
  failedAt: NullableTimestamp;
  lastError: string | null;
  deployedAt: NullableTimestamp;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface HostedAppAccessTable {
  accessId: string;
  hostedAppId: HostedAppId;
  createdAt: Timestamp;
  expiresAt: NullableTimestamp;
  revokedAt: NullableTimestamp;
  lastUsedAt: NullableTimestamp;
}

export type HostedAppRow = Selectable<HostedAppTable>;
export type HostedAppAccessRow = Selectable<HostedAppAccessTable>;
