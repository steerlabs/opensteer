import type { RunnerId } from "@opensteer/core";
import type {
  AppRuntimeSpec,
  HostAppRequest,
  HostAppsSync,
  RunnerAppResult,
  RunnerAppsSyncResult,
  RunnerConnectionId,
} from "@opensteer/protocol";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";

export interface PluginRunnerConnection {
  readonly connectionId: RunnerConnectionId;
  readonly bootId?: string;
  readonly signal: AbortSignal;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface PluginRunners {
  appConnection(runnerId: RunnerId): PluginRunnerConnection | undefined;
  requestApp(
    runnerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: DistributiveOmit<HostAppRequest, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppResult>;
  syncApps(
    runnerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: Omit<HostAppsSync, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppsSyncResult>;
}

export interface PluginTunnel {
  connection(runnerId: RunnerId): PluginRunnerConnection | undefined;
  connect(
    spec: AppRuntimeSpec,
    signal: AbortSignal,
    connectionId?: RunnerConnectionId,
  ): Promise<{ readonly stream: Duplex; readonly port: number }>;
  accept(ticket: string, socket: WebSocket): void;
}
