import { OpensteerError } from "@opensteer/core";
import type { Kysely } from "kysely";
import type { Notification, PoolClient } from "pg";
import { checkoutSession } from "./connection.js";
import type { DatabaseSchema } from "./schema.js";

const channelNamePattern = /^[a-z_][a-z0-9_]*$/u;
const firstReconnectMs = 1_000;
const maxReconnectMs = 30_000;

interface AuthorityChannelHub {
  readonly session: PoolClient;
  readonly channels: Map<string, Set<() => void>>;
  readonly listening: Map<string, Promise<void>>;
  readonly onLost: Set<() => void>;
  closed: boolean;
  close(): void;
}

const authorityHubs = new WeakMap<object, AuthorityChannelHub>();

export interface DatabaseChannelSubscription {
  close(): void;
}

export interface DatabaseChannelCallbacks {
  readonly onNotification: () => void;
  readonly onListening?: () => void;
  readonly onDisconnected?: () => void;
}

export interface DeploymentAuthorityLease {
  /**
   * Settles if the lock's session ends before `close()`. The Host then no
   * longer fences its Deployment database and must stop.
   */
  readonly lost: Promise<Error>;
  close(): Promise<void>;
}

/**
 * Holds one PostgreSQL session lock for the lifetime of a running Host. This
 * fences two Host processes that point at the same live Deployment database
 * without keeping a transaction open.
 */
export async function acquireDeploymentAuthorityLease(
  database: Kysely<DatabaseSchema>,
): Promise<DeploymentAuthorityLease> {
  // One Host database contains exactly one Deployment. A database-scoped key
  // can therefore fence startup before the schema or Deployment row exists.
  const key = "opensteer-deployment-authority";
  // The process reserves one pool slot for its sole authority lease.
  const session = await checkoutSession(database);
  let state: "held" | "lost" | "closed" = "held";
  let resolveLost!: (error: Error) => void;
  const lost = new Promise<Error>((resolve) => {
    resolveLost = resolve;
  });
  let hub: AuthorityChannelHub | undefined;
  const end = (error?: unknown) => {
    if (state !== "held") return;
    state = "lost";
    resolveLost(
      error instanceof Error ? error : new Error("The Deployment authority session ended"),
    );
    hub?.close();
  };
  const ended = () => end();
  session.on("error", end);
  session.on("end", ended);
  const release = (error?: Error) => {
    hub?.close();
    session.off("error", end);
    session.off("end", ended);
    session.release(error);
  };

  let locked: boolean;
  try {
    const result = await session.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked",
      [key],
    );
    locked = result.rows[0]?.locked === true;
  } catch (error) {
    release(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  if (!locked) {
    release();
    throw new OpensteerError({
      code: "conflict",
      message: "Another Host process already owns this Deployment database",
    });
  }

  // Share this lifetime session for PostgreSQL LISTEN channels so the Host
  // does not check out an extra persistent connection per listener.
  const channels = new Map<string, Set<() => void>>();
  const listening = new Map<string, Promise<void>>();
  const onLost = new Set<() => void>();
  const onNotification = (message: Notification) => {
    const callbacks = channels.get(message.channel);
    if (!callbacks) return;
    for (const notify of callbacks) notify();
  };
  session.on("notification", onNotification);
  hub = {
    session,
    channels,
    listening,
    onLost,
    closed: false,
    close() {
      if (this.closed) return;
      this.closed = true;
      if (authorityHubs.get(database) === this) authorityHubs.delete(database);
      session.off("notification", onNotification);
      const lostListeners = [...onLost];
      channels.clear();
      listening.clear();
      onLost.clear();
      for (const listener of lostListeners) {
        try {
          listener();
        } catch {
          // One subscriber's failure must not hide lease loss or skip other listeners.
        }
      }
    },
  };
  authorityHubs.set(database, hub);

  let closing: Promise<void> | undefined;
  return {
    lost,
    close: () =>
      (closing ??= (async () => {
        if (state === "lost") {
          state = "closed";
          release(await lost);
          return;
        }
        state = "closed";
        hub?.close();
        try {
          await session.query("select pg_advisory_unlock(hashtextextended($1, 0))", [key]);
        } catch (error) {
          release(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
        release();
      })()),
  };
}

/**
 * Subscribes to a PostgreSQL LISTEN channel on the Deployment authority
 * session when one is active on `database`, avoiding an extra persistent
 * connection. Falls back to a managed session with reconnect otherwise.
 */
export function subscribeDatabaseChannel(
  database: Kysely<DatabaseSchema>,
  channel: string,
  callbacks: DatabaseChannelCallbacks,
): DatabaseChannelSubscription {
  if (!channelNamePattern.test(channel))
    throw new Error(`Invalid PostgreSQL channel name: ${channel}`);

  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = firstReconnectMs;
  let attachedHub: AuthorityChannelHub | undefined;
  let detachOwn: (() => void) | undefined;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const wait = backoffMs;
    backoffMs = Math.min(maxReconnectMs, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, wait);
    reconnectTimer.unref();
  };

  const handleHubLost = () => {
    attachedHub = undefined;
    if (closed) return;
    try {
      callbacks.onDisconnected?.();
    } finally {
      scheduleReconnect();
    }
  };

  const detachFromHub = () => {
    const hub = attachedHub;
    if (!hub) return;
    attachedHub = undefined;
    hub.onLost.delete(handleHubLost);
    const set = hub.channels.get(channel);
    if (!set) return;
    set.delete(callbacks.onNotification);
    if (set.size === 0) {
      hub.channels.delete(channel);
      hub.listening.delete(channel);
      if (!hub.closed) void hub.session.query(`unlisten ${channel}`).catch(() => undefined);
    }
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    const hub = authorityHubs.get(database);
    if (hub && !hub.closed) {
      let set = hub.channels.get(channel);
      if (!set) {
        set = new Set();
        hub.channels.set(channel, set);
      }
      set.add(callbacks.onNotification);
      hub.onLost.add(handleHubLost);
      attachedHub = hub;
      let ready = hub.listening.get(channel);
      if (!ready) {
        ready = hub.session.query(`listen ${channel}`).then(() => undefined);
        hub.listening.set(channel, ready);
      }
      try {
        await ready;
      } catch {
        if (hub.listening.get(channel) === ready) hub.listening.delete(channel);
        detachFromHub();
        if (!closed) {
          callbacks.onDisconnected?.();
          scheduleReconnect();
        }
        return;
      }
      if (closed || hub.closed) {
        detachFromHub();
        return;
      }
      backoffMs = firstReconnectMs;
      callbacks.onListening?.();
      return;
    }

    let client: PoolClient;
    try {
      client = await checkoutSession(database);
    } catch (error) {
      if (closed) return;
      callbacks.onDisconnected?.();
      if (
        error instanceof Error &&
        error.message === "This database was not created by createDatabase"
      )
        return;
      scheduleReconnect();
      return;
    }
    if (closed) {
      client.release();
      return;
    }
    let released = false;
    const onNotification = (message: Notification) => {
      if (!closed && message.channel === channel) callbacks.onNotification();
    };
    const cleanup = (destroy: boolean, error?: Error) => {
      if (released) return;
      released = true;
      detachOwn = undefined;
      client.off("notification", onNotification);
      client.off("error", onError);
      client.off("end", onEnd);
      client.release(error ?? destroy);
    };
    const onError = (error: Error) => {
      cleanup(true, error);
      if (closed) return;
      callbacks.onDisconnected?.();
      scheduleReconnect();
    };
    const onEnd = () => {
      cleanup(true);
      if (closed) return;
      callbacks.onDisconnected?.();
      scheduleReconnect();
    };
    client.on("notification", onNotification);
    client.on("error", onError);
    client.on("end", onEnd);
    detachOwn = () => cleanup(true);
    try {
      await client.query(`listen ${channel}`);
    } catch (error) {
      cleanup(true, error instanceof Error ? error : undefined);
      if (!closed) {
        callbacks.onDisconnected?.();
        scheduleReconnect();
      }
      return;
    }
    if (closed || released) {
      cleanup(true);
      return;
    }
    backoffMs = firstReconnectMs;
    callbacks.onListening?.();
  };

  void connect();

  return {
    close() {
      if (closed) return;
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      detachFromHub();
      detachOwn?.();
    },
  };
}
