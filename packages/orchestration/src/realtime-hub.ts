import type { AuthSessionId, ThreadId, UserId } from "@opensteer/core";
import type { HostToClientMessage, WorkspaceRequest, WorkspaceResult } from "@opensteer/protocol";
import type { PersonalScope } from "@opensteer/protocol/personal-sync";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import type {
  LiveDeliveryOptions,
  PersonalSyncSocket,
  PersonalLiveUpdate,
} from "./personal-sync.js";

export interface RealtimeSink {
  readonly id: string;
  send(message: HostToClientMessage, encoded?: () => string): Promise<void>;
  close(code: number, reason: string): void;
}

// One serialization per immutable notice, only if at least one socket needs it.
function encodeOnce(message: HostToClientMessage) {
  let data: string | undefined;
  return () => (data ??= JSON.stringify(message));
}

interface Connection {
  readonly userId: UserId;
  readonly sessionId: AuthSessionId;
  /** The website sign-in (Account grant) behind this socket's session, when it has one. */
  readonly accountGrantId?: string;
  readonly sink: RealtimeSink;
  readonly sync: PersonalSyncSocket;
  legacyVoiceRun?: string;
  workspace?: {
    sessionId: string;
    pending: Map<string, (result: WorkspaceResult) => void>;
  };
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
    return () => {
      this.#releaseWorkspace(connection);
      this.#connections.delete(connection);
    };
  }

  /** The website sign-ins behind the sockets attached now: each session once, with its grant. */
  accountGrants(): { readonly sessionId: AuthSessionId; readonly grantId: string }[] {
    const grants = new Map<AuthSessionId, string>();
    for (const { sessionId, accountGrantId } of this.#connections)
      if (accountGrantId) grants.set(sessionId, accountGrantId);
    return [...grants].map(([sessionId, grantId]) => ({ sessionId, grantId }));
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
    this.#releaseWorkspace(connection);
    this.#connections.delete(connection);
    connection.sink.close(4003, reason);
    connection.sync.close(reason);
  }

  closeAll(reason = "Personal Host closed"): void {
    for (const connection of this.#connections) {
      this.#releaseWorkspace(connection);
      connection.sync.close(reason);
    }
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
    const encoded = encodeOnce(message);
    for (const { sink, sync, userId } of this.#connections) {
      if (!sync.attached || (viewers && !viewers.has(userId))) continue;
      if (sync.notificationsOnly && message.type !== "host.notification") continue;
      void sink
        .send(message, encoded)
        .catch(() => sink.close(1011, "Personal notice delivery failed"));
    }
  }

  /** Old apps understand only host.show. Keep delivery within the call's sign-in. */
  legacyVoice(userId: UserId, sessionId: AuthSessionId, runId: string) {
    for (const connection of this.#connections)
      if (connection.userId === userId && connection.sessionId === sessionId)
        connection.legacyVoiceRun = runId;
  }

  #releaseWorkspace(connection: Connection) {
    const workspace = connection.workspace;
    delete connection.workspace;
    if (workspace)
      for (const finish of workspace.pending.values()) finish({ status: "sent-unconfirmed" });
  }

  /** A reconnect takes over only its own session. No request is replayed. */
  bindWorkspace(sink: RealtimeSink, sessionId: string | null) {
    const connection = [...this.#connections].find((item) => item.sink === sink);
    if (!connection || connection.sync.notificationsOnly) return;
    this.#releaseWorkspace(connection);
    if (!sessionId) return;
    for (const other of this.#connections)
      if (other.userId === connection.userId && other.workspace?.sessionId === sessionId)
        this.#releaseWorkspace(other);
    connection.workspace = { sessionId, pending: new Map() };
  }

  workspaceResult(sink: RealtimeSink, id: string, result: WorkspaceResult) {
    for (const connection of this.#connections)
      if (connection.sink === sink) connection.workspace?.pending.get(id)?.(result);
  }

  /** Only the socket bound to this Run's private session can receive or answer. */
  async workspace(
    userId: UserId,
    sessionId: string,
    input: Omit<WorkspaceRequest, "id" | "type">,
    signal?: AbortSignal,
  ): Promise<WorkspaceResult | undefined> {
    const connection = [...this.#connections].find(
      (item) =>
        item.userId === userId &&
        item.workspace?.sessionId === sessionId &&
        item.sync.attached &&
        !item.sync.notificationsOnly,
    );
    if (!connection?.workspace) {
      const { target, runId, threadId } = input;
      if (!target || !("tabId" in target || "taskId" in target)) return undefined;
      const clients = [...this.#connections].filter(
        (entry) =>
          entry.userId === userId &&
          entry.legacyVoiceRun === runId &&
          entry.sync.attached &&
          !entry.sync.notificationsOnly,
      );
      if (!clients.length) return undefined;
      const message = { type: "host.show" as const, runId, threadId, target };
      const encoded = encodeOnce(message);
      await Promise.allSettled(clients.map(({ sink }) => sink.send(message, encoded)));
      return { status: "sent-unconfirmed" };
    }
    const { pending } = connection.workspace;
    if (pending.size >= 8) return { status: "busy" };
    if (signal?.aborted) return { status: "unavailable" };
    const id = globalThis.crypto.randomUUID();
    return new Promise((resolve) => {
      const unknown = () => finish({ status: "sent-unconfirmed" });
      const timer = setTimeout(unknown, 4_000);
      const finish = (result: WorkspaceResult) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", unknown);
        resolve(result);
      };
      pending.set(id, finish);
      signal?.addEventListener("abort", unknown, { once: true });
      void connection.sink.send({ type: "host.workspace", id, ...input }).catch(unknown);
    });
  }

  async showToPerson(
    userId: UserId,
    message: Extract<HostToClientMessage, { type: "host.show" }>,
  ): Promise<number> {
    const encoded = encodeOnce(message);
    const deliveries = [...this.#connections]
      .filter(
        (entry) => entry.userId === userId && entry.sync.attached && !entry.sync.notificationsOnly,
      )
      .map(({ sink }) =>
        sink.send(message, encoded).then(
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
