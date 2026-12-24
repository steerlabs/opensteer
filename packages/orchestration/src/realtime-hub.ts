import type { AuthSessionId, ThreadId, UserId } from "@opensteer/core";
import type {
  HostToClientMessage,
  Screen,
  WorkspaceRequest,
  WorkspaceResult,
} from "@opensteer/protocol";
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
  /** What this socket's app answers for (`client.workspace`); none until it says, and once it can't. */
  answers?: {
    /** The live call it holds, if any. */
    readonly callId: string | null;
    /** Its window. Null for an app from before screens, which answers only for its call. */
    readonly screen: Screen | null;
    /** When the window last came to the front, counted across the Home's sockets. */
    readonly front: number;
  };
  readonly asked: Map<string, (result: WorkspaceResult) => void>;
}

/** One open app window an agent can read and show things on, by the socket it answers on. */
export interface OpenScreen extends Partial<Omit<Screen, "focused">> {
  readonly screenId: string;
  /** The person is in a call with Opensteer there. */
  readonly call: boolean;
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
  #fronts = 0;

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

  registerConnection(input: Omit<Connection, "answers" | "asked">): () => void {
    const connection: Connection = { ...input, asked: new Map() };
    this.#connections.add(connection);
    for (const [scope, pending] of this.#suspended)
      pending.push(connection.sync.suspendAuthority(scope));
    connection.sync.wake(this.#head);
    return () => {
      this.#release(connection);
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
    this.#release(connection);
    connection.sink.close(4003, reason);
    connection.sync.close(reason);
  }

  closeAll(reason = "Personal Host closed"): void {
    for (const connection of this.#connections) {
      this.#release(connection);
      connection.sync.close(reason);
    }
  }

  #release(connection: Connection) {
    this.#connections.delete(connection);
    for (const finish of connection.asked.values()) finish({ status: "sent-unconfirmed" });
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

  /** What this socket answers for from now on, whole. A reconnect takes its own call over. */
  setAnswers(sink: RealtimeSink, callId: string | null, screen: Screen | null) {
    const connection = [...this.#connections].find((item) => item.sink === sink);
    if (!connection || connection.sync.notificationsOnly) return;
    if (callId)
      for (const other of this.#connections)
        if (
          other !== connection &&
          other.userId === connection.userId &&
          other.answers?.callId === callId
        )
          other.answers = { ...other.answers, callId: null };
    const before = connection.answers;
    connection.answers = {
      callId,
      screen,
      front: screen?.focused && !before?.screen?.focused ? ++this.#fronts : (before?.front ?? 0),
    };
  }

  answered(sink: RealtimeSink, id: string, result: WorkspaceResult) {
    for (const connection of this.#connections)
      if (connection.sink === sink) connection.asked.get(id)?.(result);
  }

  /**
   * The person's open screens, the one they are most likely on first: in view before hidden, then
   * the one they are in a call on, then the one they came to last. `callId` narrows to the app
   * holding that call, which may be one from before screens.
   */
  screens(userId: UserId, callId?: string): OpenScreen[] {
    return [...this.#connections]
      .flatMap(({ answers, sink, sync, userId: owner }) =>
        answers &&
        owner === userId &&
        sync.attached &&
        (callId === undefined ? answers.screen : answers.callId === callId)
          ? [{ ...answers, screenId: sink.id }]
          : [],
      )
      .sort(
        (a, b) =>
          Number(b.screen?.foreground ?? false) - Number(a.screen?.foreground ?? false) ||
          Number(b.callId !== null) - Number(a.callId !== null) ||
          b.front - a.front,
      )
      .map(({ screen, screenId, callId }) => {
        const { focused: _said, ...shown } = screen ?? {};
        return { screenId, ...shown, call: callId !== null };
      });
  }

  /** Tells the apps from before screens, which say nothing back. How many were told. */
  async tellOldApps(
    userId: UserId,
    message: Extract<HostToClientMessage, { type: "host.show" }>,
  ): Promise<number> {
    const encoded = encodeOnce(message);
    const told = [...this.#connections]
      .filter(
        ({ answers, sync, userId: owner }) =>
          owner === userId && sync.attached && !sync.notificationsOnly && !answers?.screen,
      )
      .map(({ sink }) => sink.send(message, encoded));
    return (await Promise.allSettled(told)).filter(({ status }) => status === "fulfilled").length;
  }

  /** Reads one screen, or takes it to a target, and answers with what the app says is there now. */
  async askScreen(
    userId: UserId,
    screenId: string,
    input: Omit<WorkspaceRequest, "id" | "type">,
    signal?: AbortSignal,
  ): Promise<WorkspaceResult> {
    const connection = [...this.#connections].find(
      (item) =>
        item.sink.id === screenId && item.userId === userId && item.sync.attached && item.answers,
    );
    if (!connection || signal?.aborted) return { status: "unavailable" };
    const { asked, sink } = connection;
    if (asked.size >= 8) return { status: "busy" };
    const id = globalThis.crypto.randomUUID();
    return new Promise((resolve) => {
      const unknown = () => finish({ status: "sent-unconfirmed" });
      const timer = setTimeout(unknown, 4_000);
      const finish = (result: WorkspaceResult) => {
        if (!asked.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", unknown);
        resolve(result);
      };
      asked.set(id, finish);
      signal?.addEventListener("abort", unknown, { once: true });
      void sink.send({ type: "host.workspace", id, ...input }).catch(unknown);
    });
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
