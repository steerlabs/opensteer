import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RunnerServerAttempt } from "@opensteer/database";
import type { IntegrationToolMaterial } from "@opensteer/integration-core/models";
import type { ToolCaller } from "../../agents/tool-caller.js";
import type { ServerGeneration } from "./server-part.js";

export interface ServerToolCall {
  readonly server: ServerGeneration;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly caller?: ToolCaller;
  readonly signal?: AbortSignal;
  readonly authorize: () => Promise<void>;
  readonly handoff: (send: () => Promise<void>) => Promise<void>;
}

export type ServerToolResult = Awaited<ReturnType<Client["callTool"]>>;

export interface ServerMcp {
  catalogue(server: ServerGeneration, signal?: AbortSignal): Promise<readonly IntegrationToolMaterial[]>;
  call(input: ServerToolCall): Promise<ServerToolResult>;
  stop(server: ServerGeneration): Promise<boolean>;
  stopAttempt(attempt: RunnerServerAttempt): Promise<boolean>;
  close(): Promise<void>;
}
