import type { AppServerSpec, ComputerFolder, RunnerId, UserId } from "@opensteer/core";
import type { RunnerServerAttempt } from "@opensteer/database";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";
import type { IntegrationToolMaterial } from "@opensteer/integration-core/models";
import type { RunnerAppState, RunnerConnectionId } from "@opensteer/protocol";
import type { Command } from "@opensteer/protocol/command-table";
import type { PluginCommand } from "@opensteer/protocol/plugins";
import type { CommandAuthority } from "../../commands/dispatch.js";
import type { ServerMcp } from "./server-mcp.js";
import type { ServerSecrets } from "./server-secrets.js";

export type ServerPublishInput = NonNullable<
  Extract<PluginCommand, { type: "plugins.publish" }>["parts"]["server"]
>;

export type ServerDescriptor = {
  readonly transportId?: string;
  readonly dataKey?: string;
} & (
  | { readonly kind: "start"; readonly spec: AppServerSpec }
  | { readonly kind: "launch"; readonly launch: Extract<LocalMcpLaunch, { type: "stdio" }> }
  | { readonly kind: "attach"; readonly launch: Extract<LocalMcpLaunch, { type: "streamable-http" }> }
);

export interface ServerGeneration {
  readonly pluginId: string;
  readonly runnerId: RunnerId;
  readonly version: number;
  readonly generation: number;
  readonly port: number | null;
  readonly descriptor: ServerDescriptor;
}

export interface StagedServer extends ServerGeneration {
  readonly tools: readonly IntegrationToolMaterial[];
}

export interface ServerCommandContext {
  readonly owner: UserId;
  readonly command: Command;
  readonly authority?: CommandAuthority;
  readonly signal?: AbortSignal;
}

export type ServerObservation = "starting" | "running" | "stopped" | "failed";

export interface ServerPart {
  readonly mcp: ServerMcp;
  readonly secrets: ServerSecrets;
  stage(input: ServerCommandContext & {
    readonly pluginId: string;
    readonly version: number;
    readonly server: ServerPublishInput;
    readonly sourceRoot?: ComputerFolder;
  }): Promise<StagedServer>;
  place(input: ServerCommandContext & {
    readonly pluginId: string;
    readonly version: number;
    readonly runnerId: RunnerId;
  }): Promise<void>;
  start(input: ServerCommandContext & { readonly pluginId: string }): Promise<void>;
  stop(input: ServerCommandContext & { readonly pluginId: string }): Promise<void>;
  halt(server: ServerGeneration): Promise<void>;
  reconcile(runnerId: RunnerId): Promise<boolean>;
  onRunnerDisconnected(runnerId: RunnerId, connectionId: RunnerConnectionId): Promise<void>;
  onAppState(runnerId: RunnerId, connectionId: RunnerConnectionId, report: RunnerAppState): Promise<void>;
  observed(pluginId: string, generation: number): ServerObservation | undefined;
  stopConnectionServer(attempt: RunnerServerAttempt): Promise<"ended" | "contact-lost" | undefined>;
  close(): Promise<void>;
}
