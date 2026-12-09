import type { AuthSessionId, ThreadId, UserId } from "@opensteer/core";
import type { HostToClientMessage } from "@opensteer/protocol";
import type { PersonalScope } from "@opensteer/protocol/personal-sync";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import type {
  LiveDeliveryOptions,
  PersonalSyncSocket,
  PersonalLiveUpdate,
} from "./personal-sync.js";

export interface RealtimeSink {
  readonly id: string;
  send(message: HostToClientMessage): Promise<void>;
  close(code: number, reason: string): void;
}

interface Connection {
  readonly userId: UserId;
  readonly sessionId: AuthSessionId;
  readonly sink: RealtimeSink;
  readonly sync: PersonalSyncSocket;
}

export class RealtimeHub {
  readonly #connections = new Set<Connection>();
  readonly #observers = new Set<{
    listener: (notice: HostToClientMessage) => void;
    userId?: UserId;
  }>();
  readonly #scopeObservers = new Set<{
    scopes: readonly string[];
    wake: (scopes: ReadonlySet<string>) => void;
  }>();
  readonly #resourceObservers = new Set<(kinds: ReadonlySet<PersonalResourceKind>) => void>();
  readonly #sessionClosedObservers = new Set<(sessionId: AuthSessionId) => void>();
  readonly #reads = new Set<{ readonly scopes: readonly string[]; invalid: boolean }>();
  readonly #suspended = new Map<
    ReadonlySet<string>,
    ReturnType<PersonalSyncSocket["suspendAuthority"]>[]
  >();
  #head = "0";

  observe(listener: (notice: HostToClientMessage) => void, userId?: UserId): () => void {
    const observer = { listener, ...(userId ? { userId } : {}) };
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  observeScopes(scopes: readonly string[], wake: (scopes: ReadonlySet<string>) => void) {
    const listener = { scopes, wake };
    this.#scopeObservers.add(listener);
    return () => this.#scopeObservers.delete(listener);
  }

  observeResources(listener: (kinds: ReadonlySet<PersonalResourceKind>) => void): () => void {
    this.#resourceObservers.add(listener);
    return () => this.#resourceObservers.delete(listener);
  }

  onSessionClosed(listener: (sessionId: AuthSessionId) => void): () => void {
    this.#sessionClosedObservers.add(listener);
    return () => this.#sessionClosedObservers.delete(listener);
  }

  registerConnection(connection: Connection): () => void {
    this.#connections.add(connection);
    for (const [scope, pending] of this.#suspended)
      pending.push(connection.sync.suspendAuthority(scope));
    connection.sync.wake(this.#head);
    return () => this.#connections.delete(connection);
  }

  /** Every detail scope some socket subscribes to, once each. */
  watchedScopes() {
    const scopes = new Map<string, ReturnType<PersonalSyncSocket["watchedScopes"]>[number]>();
    for (const { sync } of this.#connections)
      for (const scope of sync.watchedScopes())
        scopes.set(
          scope.kind === "node" ? `node:${scope.nodeId}` : `thread:${scope.threadId}`,
          scope,
        );
    return [...scopes.values()];
  }

  wake(head: string, changedScopes: ReadonlySet<string> = new Set()): void {
    if (BigInt(head) > BigInt(this.#head)) this.#head = head;
    for (const { sync } of this.#connections) sync.wake(head, changedScopes);
    this.#wakeObservedScopes(changedScopes);
  }

  #wakeObservedScopes(changedScopes: ReadonlySet<string>): void {
    for (const observer of this.#scopeObservers)
      if (
        changedScopes.has("deployment") ||
        observer.scopes.some((scope) =>
          scope.endsWith("*")
            ? [...changedScopes].some((change) => change.startsWith(scope.slice(0, -1)))
            : changedScopes.has(scope),
        )
      )
        observer.wake(changedScopes);
  }

  resourcesChanged(kinds: ReadonlySet<PersonalResourceKind>): void {
    for (const { sync } of this.#connections) sync.resourcesChanged(kinds);
    for (const observer of this.#resourceObservers) observer(kinds);
  }

  guardRead(scopes: readonly string[]) {
    const read = { scopes, invalid: false };
    this.#reads.add(read);
    return {
      current: () =>
        !read.invalid &&
        ![...this.#suspended.keys()].some(
          (pending) => pending.has("deployment") || scopes.some((scope) => pending.has(scope)),
        ),
      release: () => this.#reads.delete(read),
    };
  }

  suspendAuthority(scopes: ReadonlySet<string>) {
    const paused = [...this.#connections].map(({ sync }) => sync.suspendAuthority(scopes));
    this.#suspended.set(scopes, paused);
    return {
      committed: () => {
        for (const read of this.#reads) {
          if (scopes.has("deployment") || read.scopes.some((scope) => scopes.has(scope)))
            read.invalid = true;
        }
        for (const suspension of paused) suspension.committed();
        this.#suspended.delete(scopes);
      },
      rolledBack: () => {
        this.#suspended.delete(scopes);
        for (const suspension of paused) suspension.rolledBack();
      },
    };
  }

  closeSession(sessionId: AuthSessionId): void {
    for (const read of this.#reads) {
      if (read.scopes.includes(`session:${sessionId}`)) read.invalid = true;
    }
    for (const connection of this.#connections) {
      if (connection.sessionId === sessionId) this.#closeConnection(connection, "Session ended");
    }
    for (const observer of this.#sessionClosedObservers) observer(sessionId);
  }

  closeUser(userId: UserId): void {
    for (const connection of this.#connections) {
      if (connection.userId === userId)
        this.#closeConnection(connection, "Deployment access revoked");
    }
  }

  #closeConnection(connection: Connection, reason: string) {
    this.#connections.delete(connection);
    connection.sink.close(4003, reason);
    connection.sync.close(reason);
  }

  closeAll(reason = "Personal Host closed"): void {
    for (const { sync } of this.#connections) sync.close(reason);
  }

  connectedUserIds(): readonly UserId[] {
    return [...new Set([...this.#connections].map(({ userId }) => userId))];
  }

  sendToUsers(userIds: Iterable<UserId>, message: HostToClientMessage): void {
    this.#deliver(new Set(userIds), message);
  }

  broadcast(message: HostToClientMessage): void {
    this.#deliver(null, message);
  }

  #deliver(viewers: ReadonlySet<UserId> | null, message: HostToClientMessage): void {
    for (const { listener, userId } of this.#observers)
      if (!userId || !viewers || viewers.has(userId)) listener(message);
    for (const { sink, sync, userId } of this.#connections) {
      if (!sync.attached || (viewers && !viewers.has(userId))) continue;
      if (sync.notificationsOnly && message.type !== "host.notification") continue;
      void sink.send(message).catch(() => sink.close(1011, "Personal notice delivery failed"));
    }
  }

  async showToPerson(
    userId: UserId,
    message: Extract<HostToClientMessage, { type: "host.show" }>,
  ): Promise<number> {
    const deliveries = [...this.#connections]
      .filter(
        (entry) => entry.userId === userId && entry.sync.attached && !entry.sync.notificationsOnly,
      )
      .map(({ sink }) =>
        sink.send(message).then(
          () => true,
          () => false,
        ),
      );
    return (await Promise.all(deliveries)).filter(Boolean).length;
  }

  publishLive(
    scope: Exclude<PersonalScope, { kind: "shell" }>,
    update: PersonalLiveUpdate,
    options?: LiveDeliveryOptions,
  ): void {
    for (const { sync } of this.#connections) sync.offerLive(scope, update, options);
  }

  publishConnectionsChanged(userId: UserId): void {
    this.sendToUsers([userId], { type: "host.connections-changed" });
  }

  publishTriggersChanged(triggerId?: string): void {
    if (triggerId) this.#wakeObservedScopes(new Set([`automation:${triggerId}`]));
    this.broadcast({ type: "host.triggers-changed" });
  }

  publishBrowserUsageChanged(threadIds: readonly ThreadId[]): void {
    const changed = new Set(threadIds);
    if (changed.size === 0) return;
    for (const connection of this.#connections)
      this.#sendBrowserUsageChanged(
        connection,
        connection.sync.observedThreadIds().filter((id) => changed.has(id)),
      );
  }

  /**
   * Every socket rereads the browser usage of each task it has open. Archiving a browser profile
   * drops its sessions from every task's usage; archives are rare, so no query looks for the tasks
   * one touched, and a hidden task rereads its usage when it is shown again.
   */
  refreshObservedBrowserUsage(): void {
    for (const connection of this.#connections)
      this.#sendBrowserUsageChanged(connection, connection.sync.observedThreadIds());
  }

  #sendBrowserUsageChanged({ sink }: Connection, threadIds: readonly ThreadId[]) {
    for (let start = 0; start < threadIds.length; start += 100)
      void sink
        .send({
          type: "host.browser-usage-changed",
          threadIds: threadIds.slice(start, start + 100),
        })
        .catch(() => sink.close(1011, "Browser usage notice failed"));
  }
}
