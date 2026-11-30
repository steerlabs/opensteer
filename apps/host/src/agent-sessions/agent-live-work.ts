import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  agentActingWindowMs,
  type AgentLiveOperation,
  type AgentLiveWork as AgentLiveWorkNotice,
  type AgentOperationId,
  type AgentOperationTarget,
  type AgentSessionId,
  type DeviceId,
  type TabId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";

type Place =
  | { readonly tabId: TabId; readonly computerId?: never }
  | {
      readonly tabId: null;
      readonly computerId: DeviceId;
      readonly target?: AgentOperationTarget;
    };

interface SessionWork {
  readonly ownerUserId: UserId;
  readonly taskId: ThreadId;
  place: Place | null;
  readonly operations: Map<AgentOperationId, AgentLiveOperation>;
  /**
   * Each raw browser connection open now, as the work it is: the `browser_connect` operation
   * that issued its ticket, on the target that operation named (null when none is known).
   */
  readonly connections: Map<number, AgentLiveOperation | null>;
  /** The latest `browser_connect` operation for each browser it reached, by `browserGrantKey`. */
  readonly connects: Map<string, Pick<AgentLiveOperation, "id" | "target">>;
  acting: boolean;
  lastActivityAt: number;
  lastTarget: AgentOperationTarget | undefined;
  /** Ends `acting` once the window after the last work has passed with nothing new. */
  quiet: ReturnType<typeof setTimeout> | undefined;
  /** The last notice the owner was sent, so an unchanged state sends nothing. */
  told: string | undefined;
}

/** Where a session's latest command went. */
export type AgentPlace = Pick<
  AgentLiveWorkNotice,
  "threadId" | "sessionId" | "tabId" | "computerId" | "target"
>;

const sessionBinding = "session:";

/**
 * The browser a raw connection reaches, as both its ticket and the operation that issued it name
 * it: a browser profile, or a Chrome the person shares. Null for any other target.
 */
export function browserGrantKey(
  grant:
    | { readonly kind: "browser-profile"; readonly profileId: string }
    | { readonly kind: "chrome-tabs"; readonly sourceId: string }
    | { readonly kind: string },
): string | null {
  if (grant.kind === "browser-profile" && "profileId" in grant)
    return `browser-profile:${grant.profileId}`;
  if (grant.kind === "chrome-tabs" && "sourceId" in grant) return `chrome-tabs:${grant.sourceId}`;
  return null;
}

/**
 * What each connected agent's session is doing now, and where: one value per session, in this
 * process's memory only, because the work itself runs only here (a restart forgets it, and nothing
 * from before a restart can still act; `settleOrphanedAgentOperations` relies on the same fact).
 * If execution ever moves out of this process, whatever runs it must report here instead.
 *
 * It is fed only from where work actually starts and ends, so it cannot drift from it:
 * `AgentSessionService` brackets each handed-off operation, and the standard CDP route each raw
 * browser connection. Nothing here is guessed about the agent's own thinking between calls:
 * `acting` holds while an operation runs or a connection is open, and for `agentActingWindowMs`
 * after the last of them ends, so calls in quick succession read as one stretch of work.
 *
 * The place is where its latest command went (a tab, or an app or phone screen on a device),
 * kept between calls so Watch follows the agent. A change costs a map read and a comparison, no
 * statement. Only the person who owns the Home hears of it, by one notice (`host.agent-working-in`)
 * carrying the session's whole state when it changes, and each session's state as their socket
 * attaches; no read an agent can make carries it.
 */
export class AgentLiveWork {
  readonly #sessions = new Map<AgentSessionId, SessionWork>();
  readonly #publish: (ownerUserId: UserId, notice: AgentLiveWorkNotice) => void;
  readonly #now: () => number;
  readonly #actingWindowMs: number;
  /** Names each raw connection so its release removes exactly it. */
  #connections = 0;

  constructor(
    publish: (ownerUserId: UserId, notice: AgentLiveWorkNotice) => void,
    options: { readonly now?: () => number; readonly actingWindowMs?: number } = {},
  ) {
    this.#publish = publish;
    this.#now = options.now ?? Date.now;
    this.#actingWindowMs = options.actingWindowMs ?? agentActingWindowMs;
  }

  /** A handed-off operation of the session starts to run in this process. */
  operationStarted(
    sessionId: AgentSessionId,
    taskId: ThreadId,
    ownerUserId: UserId,
    operation: {
      readonly id: AgentOperationId;
      readonly tool: string;
      readonly target: AgentOperationTarget;
    },
  ): void {
    let work = this.#sessions.get(sessionId);
    if (!work || work.taskId !== taskId || work.ownerUserId !== ownerUserId) {
      if (work) this.#stopQuiet(work);
      work = {
        ownerUserId,
        taskId,
        place: null,
        operations: new Map(),
        connections: new Map(),
        connects: new Map(),
        acting: false,
        lastActivityAt: this.#now(),
        lastTarget: undefined,
        quiet: undefined,
        told: undefined,
      };
      this.#sessions.set(sessionId, work);
    }
    const now = this.#now();
    work.operations.set(operation.id, {
      id: operation.id,
      tool: operation.tool,
      target: operation.target,
      since: new Date(now).toISOString(),
    });
    work.lastTarget = operation.target;
    if (operation.tool === "browser_connect") {
      const browser = browserGrantKey(operation.target.grant);
      if (browser) work.connects.set(browser, { id: operation.id, target: operation.target });
    }
    this.#active(sessionId, work, now);
  }

  /** The operation has returned, whatever its outcome. */
  operationEnded(sessionId: AgentSessionId, operationId: AgentOperationId): void {
    const work = this.#sessions.get(sessionId);
    if (!work?.operations.delete(operationId)) return;
    this.#settled(sessionId, work);
  }

  /**
   * A raw browser connection of `bindingId`, reaching `browser` (`browserGrantKey`), attached:
   * the browser admitted it. Returns its release, to call once as it ends, which returns the
   * session it belonged to while that session is still known. Any binding but a session's, or a
   * session this process has not run, is not counted.
   */
  connectionOpened(
    bindingId: string,
    browser: string | null,
  ): (() => AgentSessionId | null) | undefined {
    const sessionId = sessionOf(bindingId);
    const work = sessionId && this.#sessions.get(sessionId);
    if (!sessionId || !work) return undefined;
    const now = this.#now();
    const key = ++this.#connections;
    const issued = browser === null ? undefined : work.connects.get(browser);
    work.connections.set(
      key,
      issued
        ? {
            id: issued.id,
            tool: "browser_connect",
            target: issued.target,
            since: new Date(now).toISOString(),
          }
        : null,
    );
    this.#active(sessionId, work, now);
    let released = false;
    return () => {
      if (released) return null;
      released = true;
      if (this.#sessions.get(sessionId) !== work || !work.connections.delete(key)) return null;
      this.#settled(sessionId, work);
      return sessionId;
    };
  }

  /** The session holds a raw browser connection open: it is at work, however long since a call. */
  holdsConnection(sessionId: AgentSessionId): boolean {
    return (this.#sessions.get(sessionId)?.connections.size ?? 0) > 0;
  }

  /** When this process last saw the session work, or undefined if it has not. */
  lastActivity(sessionId: AgentSessionId): number | undefined {
    return this.#sessions.get(sessionId)?.lastActivityAt;
  }

  /**
   * A command of `bindingId` has passed its recheck and targets `tabId` (or a script took up a
   * page it holds). Any binding but a connected agent's session is ignored without a lookup.
   */
  note(bindingId: string, tabId: TabId): void {
    const sessionId = sessionOf(bindingId);
    const work = sessionId && this.#sessions.get(sessionId);
    if (!sessionId || !work || work.place?.tabId === tabId) return;
    work.place = { tabId };
    this.#tell(sessionId, work);
  }

  /** A submitted device command replaces the browser place, even while a client awaits its app or screen. */
  noteComputer(
    sessionId: AgentSessionId,
    computerId: DeviceId,
    target?: AgentOperationTarget,
  ): void {
    const work = this.#sessions.get(sessionId);
    if (!work) return;
    const before = work.place?.computerId === computerId ? work.place.target : undefined;
    const approval = (place: AgentOperationTarget | undefined) =>
      place?.grant.kind === "computer-app" ? place.grant.approvalId : undefined;
    if (
      work.place?.computerId === computerId &&
      approval(before) === approval(target) &&
      before?.name === target?.name
    )
      return;
    work.place = { tabId: null, computerId, ...(target ? { target } : {}) };
    this.#tell(sessionId, work);
  }

  tabOf(sessionId: AgentSessionId): TabId | null {
    return this.#sessions.get(sessionId)?.place?.tabId ?? null;
  }

  /** A closed tab clears every session there; a narrowing clears only the affected session. */
  forgetTab(ownerUserId: UserId, tabId: string, sessionId?: AgentSessionId): void {
    for (const [id, work] of this.#sessions)
      if (
        (!sessionId || id === sessionId) &&
        work.ownerUserId === ownerUserId &&
        work.place?.tabId === tabId
      ) {
        work.place = null;
        this.#tell(id, work);
      }
  }

  /** The session starts afresh (a narrowing left it running): it names no place until it works. */
  clearSession(sessionId: AgentSessionId): void {
    const work = this.#sessions.get(sessionId);
    if (!work?.place) return;
    work.place = null;
    this.#tell(sessionId, work);
  }

  /** The session has ended: nothing of it is kept, and the person hears that it is gone. */
  close(sessionId: AgentSessionId): void {
    const work = this.#sessions.get(sessionId);
    if (!work) return;
    this.#stopQuiet(work);
    this.#sessions.delete(sessionId);
    this.#publish(work.ownerUserId, {
      threadId: work.taskId,
      sessionId,
      tabId: null,
      acting: false,
      operations: [],
      connections: 0,
      lastActivityAt: new Date(work.lastActivityAt).toISOString(),
      ended: true,
    });
  }

  /** The Home stops: forget everything, telling no one (their sockets close with it). */
  clear(): void {
    for (const work of this.#sessions.values()) this.#stopQuiet(work);
    this.#sessions.clear();
  }

  /** What the person who owns the Home is told as their socket attaches: each session's state. */
  current(ownerUserId: UserId): readonly AgentLiveWorkNotice[] {
    const states: AgentLiveWorkNotice[] = [];
    for (const [id, work] of this.#sessions)
      if (work.ownerUserId === ownerUserId) states.push(this.#notice(id, work));
    return states;
  }

  /** Each session's place, for a check that cares only where the work is. */
  places(ownerUserId: UserId): readonly AgentPlace[] {
    const named: AgentPlace[] = [];
    for (const [id, work] of this.#sessions)
      if (work.ownerUserId === ownerUserId && work.place)
        named.push({ threadId: work.taskId, sessionId: id, ...work.place });
    return named;
  }

  #active(sessionId: AgentSessionId, work: SessionWork, now: number): void {
    this.#stopQuiet(work);
    work.acting = true;
    work.lastActivityAt = now;
    this.#tell(sessionId, work);
  }

  /** Work ended. With nothing else live, the session stays acting for the window, then not. */
  #settled(sessionId: AgentSessionId, work: SessionWork): void {
    work.lastActivityAt = this.#now();
    if (work.operations.size === 0 && work.connections.size === 0) {
      this.#stopQuiet(work);
      work.quiet = setTimeout(() => {
        work.quiet = undefined;
        if (this.#sessions.get(sessionId) !== work) return;
        work.acting = false;
        this.#tell(sessionId, work);
      }, this.#actingWindowMs);
      work.quiet.unref?.();
    }
    this.#tell(sessionId, work);
  }

  #stopQuiet(work: SessionWork): void {
    if (work.quiet === undefined) return;
    clearTimeout(work.quiet);
    work.quiet = undefined;
  }

  #tell(sessionId: AgentSessionId, work: SessionWork): void {
    const notice = this.#notice(sessionId, work);
    const told = canonicalJson(notice);
    if (told === work.told) return;
    work.told = told;
    this.#publish(work.ownerUserId, notice);
  }

  #notice(sessionId: AgentSessionId, work: SessionWork): AgentLiveWorkNotice {
    return {
      threadId: work.taskId,
      sessionId,
      ...(work.place ?? { tabId: null }),
      acting: work.acting,
      // Operations and held connections together, oldest first: the newest is what it does now.
      operations: [
        ...work.operations.values(),
        ...[...work.connections.values()].filter((held) => held !== null),
      ]
        .sort((left, right) => left.since.localeCompare(right.since))
        .slice(-64),
      connections: work.connections.size,
      lastActivityAt: new Date(work.lastActivityAt).toISOString(),
      ...(work.lastTarget ? { lastTarget: work.lastTarget } : {}),
    };
  }
}

function sessionOf(bindingId: string): AgentSessionId | null {
  return bindingId.startsWith(sessionBinding)
    ? (bindingId.slice(sessionBinding.length) as AgentSessionId)
    : null;
}
