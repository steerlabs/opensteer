import { CamelCasePlugin, Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import type {
  HostedAppDeployId,
  HostedAppId,
  HostedAppKey,
} from "@opensteer/control-plane-protocol";
import type { HostedAppsDatabaseSchema } from "./tables.js";

export const hostedAppsEventChannel = "hosted_app_events";

export type HostedAppsEvent =
  | { readonly type: "listener.lost" | "listener.ready" }
  | {
      readonly type: "deploy.queued";
      readonly deployId: HostedAppDeployId;
      readonly hostedAppId: HostedAppId;
    }
  | {
      readonly type: "deploy.cancelled";
      readonly deployId: HostedAppDeployId;
      readonly hostedAppId: HostedAppId;
    }
  | {
      readonly type: "app.deleting";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
    }
  | {
      readonly type: "app.updated";
      readonly hostedAppId: HostedAppId;
      readonly appKey: HostedAppKey;
    }
  | {
      readonly type: "access.revoked";
      readonly hostedAppId: HostedAppId;
      readonly appKey?: HostedAppKey;
      readonly accessId?: string;
    };

export interface HostedAppsEventBus {
  publish(event: HostedAppsEvent): Promise<void>;
  subscribe(listener: (event: HostedAppsEvent) => void): () => void;
  close(): Promise<void>;
}

export function createHostedAppsDatabase(options: {
  readonly connectionString: string;
  readonly maxConnections?: number;
}): {
  readonly database: Kysely<HostedAppsDatabaseSchema>;
  readonly pool: pg.Pool;
  close(): Promise<void>;
} {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.maxConnections ?? 10,
  });
  const database = new Kysely<HostedAppsDatabaseSchema>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  return {
    database,
    pool,
    async close() {
      await database.destroy();
    },
  };
}

/**
 * Postgres `LISTEN/NOTIFY` event bus for cross-replica revocation,
 * cache invalidation, deploy wakeup, and instant deploy cancellation.
 */
export class PostgresHostedAppsEventBus implements HostedAppsEventBus {
  readonly #database: Kysely<HostedAppsDatabaseSchema>;
  readonly #connectionString: string;
  readonly #listeners = new Set<(event: HostedAppsEvent) => void>();
  #client: pg.Client | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  constructor(database: Kysely<HostedAppsDatabaseSchema>, connectionString: string) {
    this.#database = database;
    this.#connectionString = connectionString;
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    await this.#connect();
  }

  async publish(event: HostedAppsEvent): Promise<void> {
    const payload = JSON.stringify(event);
    await sql`select pg_notify(${hostedAppsEventChannel}, ${payload})`.execute(this.#database);
  }

  subscribe(listener: (event: HostedAppsEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const client = this.#client;
    this.#client = null;
    if (client) {
      await client.end().catch(() => undefined);
    }
  }

  async #connect(): Promise<void> {
    if (this.#closed) return;
    const client = new pg.Client({ connectionString: this.#connectionString });
    this.#client = client;
    client.on("notification", (msg) => {
      if (msg.channel !== hostedAppsEventChannel || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload) as HostedAppsEvent;
        for (const listener of this.#listeners) {
          listener(parsed);
        }
      } catch {
        // Ignore malformed payloads.
      }
    });
    const scheduleReconnect = () => {
      if (this.#closed || this.#reconnectTimer) return;
      if (this.#client === client) this.#client = null;
      for (const listener of this.#listeners) listener({ type: "listener.lost" });
      void client.end().catch(() => undefined);
      this.#reconnectTimer = setTimeout(() => {
        this.#reconnectTimer = null;
        void this.#connect().catch(() => scheduleReconnect());
      }, 2_000);
      this.#reconnectTimer.unref();
    };
    client.on("error", () => scheduleReconnect());
    client.on("end", () => scheduleReconnect());
    await client.connect();
    await client.query(`LISTEN ${hostedAppsEventChannel}`);
    for (const listener of this.#listeners) listener({ type: "listener.ready" });
  }
}

/** Deterministic in-process event bus for unit tests without a second pg connection. */
export class MemoryHostedAppsEventBus implements HostedAppsEventBus {
  readonly #listeners = new Set<(event: HostedAppsEvent) => void>();

  async publish(event: HostedAppsEvent): Promise<void> {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  subscribe(listener: (event: HostedAppsEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.#listeners.clear();
  }
}
