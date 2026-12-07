import type { ComputerFolder, RunnerId } from "@opensteer/core";
import type { AppRuntimeSpec } from "@opensteer/protocol";
import type { AgentHomeFiles } from "../../threads/agent-home-files.js";

export interface ServerSnapshotInput {
  readonly files: Pick<AgentHomeFiles, "list" | "download">;
  readonly agentHome: ComputerFolder;
  readonly folder: ComputerFolder;
  readonly signal?: AbortSignal;
}

export interface ServerSources {
  snapshot(input: ServerSnapshotInput): Promise<string>;
  packageSource(spec: AppRuntimeSpec): AppRuntimeSpec["packageSource"];
  computerSnapshot(token: string, digest: string): Promise<Buffer>;
  runnerSource(runnerId: RunnerId, digest: string): { url: string; token: string };
}
