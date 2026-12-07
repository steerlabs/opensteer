import type { AppServerSpec, RunnerId, UserId } from "@opensteer/core";
import type { IntegrationToolCatalog, LocalMcpLaunch } from "@opensteer/integration-core";
import type { Kysely, Selectable, Transaction } from "kysely";
import type { PluginAdmission } from "./plugin-store.js";
import type { PluginServerHandoff } from "./plugin-server-attempts.js";
import type { DatabaseSchema } from "./schema.js";

export type PluginServerDescriptor = {
  readonly transportId?: string;
  readonly dataKey?: string | null;
} & (
  | { readonly kind: "start"; readonly spec: AppServerSpec }
  | {
      readonly kind: "launch";
      readonly launch: Extract<LocalMcpLaunch, { type: "stdio" }>;
      readonly snapshotDigest?: string | null;
    }
  | {
      readonly kind: "attach";
      readonly launch: Extract<LocalMcpLaunch, { type: "streamable-http" }>;
    }
);

export type PluginPlacement = Pick<
  Selectable<DatabaseSchema["pluginServers"]>,
  | "pluginId"
  | "computerId"
  | "version"
  | "port"
  | "generation"
  | "desiredState"
  | "lastError"
  | "retired"
  | "launchPending"
  | "launchDigest"
>;

export interface PluginPlacedServer extends PluginPlacement {
  readonly ownerId: UserId;
  readonly descriptor: PluginServerDescriptor | null;
}

export interface PluginStagedServer {
  readonly computerId: RunnerId;
  readonly generation: number;
  readonly catalog?: IntegrationToolCatalog;
  readonly desiredState?: "running" | "stopped";
}

export interface PluginPlacementInput {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly computerId: RunnerId;
  readonly descriptor: PluginServerDescriptor;
  readonly expectedGeneration?: number | null;
  readonly admit?: PluginAdmission;
  readonly handoff?: (tx: Transaction<DatabaseSchema>, placement: PluginPlacement) => Promise<void>;
}

export interface PluginServerTransition {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly expectedGeneration: number;
  readonly desiredState: PluginPlacement["desiredState"];
  readonly sourceDigest?: string | null;
  readonly admit?: PluginAdmission;
  readonly handoff?: (tx: Transaction<DatabaseSchema>, placement: PluginPlacement) => Promise<void>;
}

export type PluginServerAttempt = Selectable<DatabaseSchema["pluginServerAttempts"]>;

export class PluginServerStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async get(_ownerId: UserId, _pluginId: string): Promise<PluginPlacedServer | null> {
    throw new Error("Plugin server store contract");
  }

  async list(_computerId?: RunnerId): Promise<PluginPlacedServer[]> {
    throw new Error("Plugin server store contract");
  }

  async stage(_input: PluginPlacementInput): Promise<PluginPlacement> {
    throw new Error("Plugin server store contract");
  }

  async setDesiredState(_input: PluginServerTransition): Promise<PluginPlacement> {
    throw new Error("Plugin server store contract");
  }

  async finishStage(
    _pluginId: string,
    _generation: number,
    _result: { readonly confirmed: boolean; readonly error?: string },
  ): Promise<boolean> {
    throw new Error("Plugin server store contract");
  }

  async setLastError(
    _pluginId: string,
    _generation: number,
    _error: string | null,
  ): Promise<boolean> {
    throw new Error("Plugin server store contract");
  }

  async attempts(_filter: {
    readonly pluginId?: string;
    readonly computerId?: RunnerId;
    readonly generation?: number;
    readonly connectionId?: string;
  }): Promise<PluginServerAttempt[]> {
    throw new Error("Plugin server store contract");
  }

  async confirmStop(_handoff: PluginServerHandoff, _exact?: boolean): Promise<void> {
    throw new Error("Plugin server store contract");
  }

  async readSecrets(
    _ownerId: UserId,
    _pluginId: string,
    _computerId: RunnerId,
    _transportId: string,
  ): Promise<Buffer | null> {
    throw new Error("Plugin server store contract");
  }

  async writeSecrets(_input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly computerId: RunnerId;
    readonly transportId: string;
    readonly generation: number;
    readonly admit?: PluginAdmission;
    readonly update: (current: Buffer | null) => Promise<Buffer | null>;
  }): Promise<void> {
    throw new Error("Plugin server store contract");
  }

  async tools(_ownerId: UserId, _pluginId?: string): Promise<PluginServerTool[]> {
    throw new Error("Plugin server store contract");
  }

  async toolDefinitions(
    _ownerId: UserId,
    _pluginId: string,
    _version: number,
    _generation: number,
  ): Promise<Readonly<Record<string, Readonly<Record<string, unknown>>>> | null> {
    throw new Error("Plugin server store contract");
  }

  async replaceTools(
    _tx: Transaction<DatabaseSchema>,
    _placement: PluginPlacement,
    _transportId: string,
    _catalog: IntegrationToolCatalog,
  ): Promise<void> {
    throw new Error("Plugin server store contract");
  }
}

export type PluginServerTool = Selectable<DatabaseSchema["pluginServerTools"]>;
