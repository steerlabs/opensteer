import type {
  AppHostedDeploymentId,
  AppHostedKind,
  AppHostedStage,
  AppHostedStatus,
  UserId,
} from "@opensteer/core";
import type { Kysely, Selectable, Transaction } from "kysely";
import type { CommandIdentity } from "./administration-command.js";
import type { HostedAttemptOutcome } from "./plugin-hosted-attempts.js";
import type { DatabaseSchema } from "./schema.js";

export interface PluginHostedRecord {
  readonly deploymentId: AppHostedDeploymentId;
  readonly kind: AppHostedKind;
  readonly status: AppHostedStatus;
  readonly url: string;
  readonly live: {
    readonly sourceVersion: number;
    readonly deployedAt: Date;
    /** The archive links serve, when the service named it. */
    readonly sourceSha256?: string | null;
  } | null;
  readonly operation: {
    readonly stage: AppHostedStage;
    readonly sourceVersion: number;
    readonly startedAt: Date;
    readonly cancelling?: boolean;
    /** The Home attempt this is, by its operation ID. */
    readonly operationId?: string | null;
    readonly sourceSha256?: string | null;
  } | null;
  readonly failure: {
    readonly stage: AppHostedStage;
    readonly sourceVersion: number;
    readonly message: string;
    readonly at: Date;
    readonly sourceSha256?: string | null;
  } | null;
  readonly persistentData: boolean;
  readonly envKeys: readonly string[];
  readonly unsharedAt: Date | null;
  readonly cleanupAt: Date | null;
  readonly archivedAt: Date | null;
  readonly updatedAt: Date;
}

export type HostedDeploymentUpdateOutcome = "updated" | "unchanged" | "missing" | "stale";

export interface PluginAccessRecord {
  readonly id: string;
  readonly pluginId: string;
  readonly kind: "link";
  /** The command ledger's record of who granted it (`authority_source`). */
  readonly grantedBy: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly lastUsedAt: Date | null;
  readonly externalLink: string | null;
}
/** What a grant wrote, as the command ledger keeps it: never the link, which is derived. */
export interface PluginAccessGrant {
  readonly accessId: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

export interface PluginKvEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: Date;
}
/** A published, live app; reservations and apps being deleted never leave the store as this. */
export type PluginHostedSource = Selectable<DatabaseSchema["pluginHostedSources"]>;

export class PluginHostingStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async access(
    _ownerId: UserId,
    _pluginIds: readonly string[],
    _at?: Date,
  ): Promise<PluginAccessRecord[]> {
    throw new Error("Plugin hosting store contract");
  }

  async grantAccess(_input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly kind: "link";
    readonly expiresAt: Date | null;
    readonly identity: CommandIdentity;
    readonly accessId?: string;
    readonly externalLink?: string | null;
  }): Promise<PluginAccessGrant> {
    throw new Error("Plugin hosting store contract");
  }

  async revokeAccess(_input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly accessId?: string;
    readonly identity: CommandIdentity;
  }): Promise<{ readonly revoked: readonly string[] }> {
    throw new Error("Plugin hosting store contract");
  }

  async get(_ownerId: UserId, _pluginId: string): Promise<PluginHostedRecord | null> {
    throw new Error("Plugin hosting store contract");
  }

  async source(_pluginId: string, _version: number): Promise<PluginHostedSource | null> {
    throw new Error("Plugin hosting store contract");
  }

  async retainSource(
    _tx: Transaction<DatabaseSchema>,
    _source: Omit<PluginHostedSource, "createdAt">,
  ): Promise<void> {
    throw new Error("Plugin hosting store contract");
  }

  async upsertHostedDeployment(
    _ownerId: UserId,
    _pluginId: string,
    _hosted: PluginHostedRecord,
  ): Promise<boolean> {
    throw new Error("Plugin hosting store contract");
  }

  async updateHostedDeployment(
    _ownerId: UserId,
    _pluginId: string,
    _hosted: PluginHostedRecord,
  ): Promise<HostedDeploymentUpdateOutcome> {
    throw new Error("Plugin hosting store contract");
  }

  async deleteHostedDeployment(_ownerId: UserId, _pluginId: string): Promise<readonly string[]> {
    throw new Error("Plugin hosting store contract");
  }

  async markHostedCancelling(
    _ownerId: UserId,
    _pluginId: string,
    _attemptId: string,
  ): Promise<void> {
    throw new Error("Plugin hosting store contract");
  }

  async settleHostedAttempt(_input: {
    readonly pluginId: string;
    readonly attemptId: string;
    readonly outcome: HostedAttemptOutcome | "contact-lost";
    readonly hosted?: PluginHostedRecord | null;
    readonly failure?: PluginHostedRecord["failure"];
  }): Promise<boolean> {
    throw new Error("Plugin hosting store contract");
  }

  async listHostedOperations(): Promise<
    Array<{ readonly ownerId: UserId; readonly pluginId: string; readonly stage: AppHostedStage }>
  > {
    throw new Error("Plugin hosting store contract");
  }

  async queueHostedCleanup(_pluginId: string): Promise<void> {
    throw new Error("Plugin hosting store contract");
  }

  async listPendingHostedCleanups(): Promise<string[]> {
    throw new Error("Plugin hosting store contract");
  }

  async pendingHostedCleanup(_pluginId: string): Promise<Date | null> {
    throw new Error("Plugin hosting store contract");
  }

  async completePendingHostedCleanup(_pluginId: string, _mark: Date | null): Promise<void> {
    throw new Error("Plugin hosting store contract");
  }

  async kvGet(_ownerId: UserId, _pluginId: string, _key: string): Promise<PluginKvEntry | null> {
    throw new Error("Plugin hosting store contract");
  }

  async kvList(_ownerId: UserId, _pluginId: string, _prefix?: string): Promise<PluginKvEntry[]> {
    throw new Error("Plugin hosting store contract");
  }

  async kvSet(
    _ownerId: UserId,
    _pluginId: string,
    _key: string,
    _value: unknown,
  ): Promise<PluginKvEntry> {
    throw new Error("Plugin hosting store contract");
  }

  async kvDelete(_ownerId: UserId, _pluginId: string, _key: string): Promise<boolean> {
    throw new Error("Plugin hosting store contract");
  }
}
