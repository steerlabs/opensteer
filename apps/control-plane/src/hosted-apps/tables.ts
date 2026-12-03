import type { AppHostedState, AppId } from "@opensteer/core";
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

export interface HostedAppTable {
  id: HostedAppId;
  ownerAccountId: ControlPlaneAccountId;
  deploymentId: DeploymentId;
  appId: AppId;
  appKey: HostedAppKey;
  name: string;
  state: AppHostedState;
  sourceVersion: number;
  sourceSha256: string;
  startCommand: string;
  persistentData: boolean;
  envKeys: ColumnType<string[], string | string[] | undefined, string | string[]>;
  sealedEnv: string | null;
  sealedEdgeSecret: string;
  sealedShareSecret: string;
  imageRef: string | null;
  runtimeAppName: string | null;
  runtimeMachineId: string | null;
  runtimeVolumeId: string | null;
  runtimeUpstreamUrl: string | null;
  operationLeaseId: string | null;
  operationLeaseExpiresAt: NullableTimestamp;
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
