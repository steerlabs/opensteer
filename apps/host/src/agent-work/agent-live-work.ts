import { randomUUID } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  agentActingWindowMs,
  agentReasonLine,
  type AgentConnectionId,
  type AgentLive,
  type AgentLiveOperation,
  type AgentLivePlace,
  type AgentOperationId,
  type AgentOperationTarget,
  type DeviceId,
  type TabId,
  type UserId,
} from "@opensteer/core";
import { parseAgentWorkBinding } from "@opensteer/database";

/** One generation of a connected agent's open work: the binding it holds its resources by. */
export interface AgentWorkGeneration {
  readonly connectionId: AgentConnectionId;
  readonly generation: number;
}

interface LiveConnection {
  readonly operation: AgentLiveOperation | null;
  quiet?: NodeJS.Timeout;
}

interface LiveAgent {
  readonly ownerUserId: UserId;
  /** The generation of open work this process ran for it; null once that work closed. */
  generation: number | null;
  place: AgentLivePlace | null;
  readonly operations: Map<AgentOperationId, AgentLiveOperation>;
  /**
   * Each raw browser connection open now, as the work it is: the `browser_connect` operation
   * that issued its ticket, on the target that operation named (null when none is known).
   */
  readonly connections: Map<number, LiveConnection>;
  /** The latest `browser_connect` operation for each browser it reached, by `browserGrantKey`. */
  readonly connects: Map<string, Pick<AgentLiveOperation, "id" | "target">>;
  acting: boolean;
  lastActivityAt: number | undefined;
  lastTarget: AgentOperationTarget | undefined;
  /** Counts every change to its history or asks in this process: never reset while it runs. */
  activity: number;
  /** Ends `acting` once the window after the last work has passed with nothing new. */
  quiet: ReturnType<typeof setTimeout> | undefined;
  /** The last notice the owner was sent, so an unchanged state sends nothing. */
  told: string | undefined;
}

/**
 * The browser a raw connection reaches, as both its ticket and the operation that issued it name
 * it: the granted browser profile.
 */
export function browserGrantKey(
  grant:
    { readonly kind: "browser-profile"; readonly profileId: string } | { readonly kind: string },
): string | null {
  if (grant.kind === "browser-profile" && "profileId" in grant)
    return `browser-profile:${grant.profileId}`;
  return null;
}

/**
 * What each connected agent is doing now, and where: one value per agent, in this process's memory
 * only, because the work itself runs only here (a restart forgets it, and nothing from before a
 * restart can still act; `settleOrphanedAgentOperations` relies on the same fact). If execution
 * ever moves out of this process, whatever runs it must report here instead.
 *
 * It is fed only from where work actually starts and ends, so it cannot drift from it:
 * `AgentWorkService` brackets each handed-off operation, and the standard CDP route each raw
 * browser connection. Nothing here is guessed about the agent's own thinking between calls:
 * `acting` holds while an operation runs and for `agentActingWindowMs`
 * after it ends or a browser command arrives, so calls in quick succession read as one stretch of work.
 *
 * The place is where its latest command went (a tab, or an app or phone screen on a device),
 * kept between calls so Watch follows the agent, and only for the generation of open work that
 * sent it: a late command of closed work never moves it. A change costs a map read and a
 * comparison, no statement. Only the person who owns the Home hears of it, by one notice
 * (`host.agent-live`) carrying the agent's whole state when it changes, and each working agent's
 * state as their socket attaches; no read an agent can make carries it. `activity` moves whenever
 * the agent's history or asks changed (`changed`), and `epoch` names this process, so a reader
 * rereads exactly when either moved.
 */
export class AgentLiveWork {
  readonly #agents = new Map<AgentConnectionId, LiveAgent>();
  readonly #publish: (ownerUserId: UserId, notice: AgentLive) => void;
  readonly #now: () => number;
  readonly #actingWindowMs: number;
  /** This process: a reader that sees a new one rereads, whatever `activity` says. */
  readonly epoch = randomUUID();
  /** Names each raw connection so its release removes exactly it. */
  #connections = 0;

  constructor(
    publish: (ownerUserId: UserId, notice: AgentLive) => void,
    options: { readonly now?: () => number; readonly actingWindowMs?: number } = {},
  ) {
    this.#publish = publish;
    this.#now = options.now ?? Date.now;
    this.#actingWindowMs = options.actingWindowMs ?? agentActingWindowMs;
  }

  /** A handed-off operation of this generation of the agent's work starts to run in this process. */
  operationStarted(
    work: AgentWorkGeneration,
    ownerUserId: UserId,
    operation: {
      readonly id: AgentOperationId;
      readonly tool: string;
      readonly agentReason?: string | null | undefined;
      readonly target: AgentOperationTarget;
    },
  ): void {
    const agent = this.#agent(work.connectionId, ownerUserId);
    if (agent.generation !== work.generation) {
      // Work opened afresh: nothing of an earlier generation is where it works now.
      agent.generation = work.generation;
      agent.place = null;
      agent.connects.clear();
    }
    const now = this.#now();
    const agentReason = agentReasonLine(operation.agentReason ?? "");
    agent.operations.set(operation.id, {
      ...(agentReason ? { agentReason } : {}),
      id: operation.id,
      tool: operation.tool,
      target: operation.target,
      since: new Date(now).toISOString(),
    });
    agent.lastTarget = operation.target;
    if (operation.tool === "browser_connect") {
      const browser = browserGrantKey(operation.target.grant);
      if (browser) agent.connects.set(browser, { id: operation.id, target: operation.target });
    }
    this.#active(work.connectionId, agent, now);
  }

  /** The operation has returned, whatever its outcome. */
  operationEnded(connectionId: AgentConnectionId, operationId: AgentOperationId): void {
    const agent = this.#agents.get(connectionId);
    if (!agent?.operations.delete(operationId)) return;
    this.#settled(connectionId, agent);
  }

  /**
   * A raw browser connection of `bindingId`, reaching `browser` (`browserGrantKey`), attached:
   * the browser admitted it. Its release, called once as it ends, returns the work
   * it belonged to while that generation is still the agent's open work. Any binding but an
   * agent's open work this process has run is not counted.
   */
  connectionOpened(bindingId: string, browser: string | null) {
    const work = parseAgentWorkBinding(bindingId);
    const agent = work && this.#agents.get(work.connectionId);
    if (!work || !agent || agent.generation !== work.generation) return undefined;
    const key = ++this.#connections;
    const issued = browser === null ? undefined : agent.connects.get(browser);
    const connection: LiveConnection = {
      operation: issued
        ? {
            id: issued.id,
            tool: "browser_connect",
            target: issued.target,
            since: new Date(this.#now()).toISOString(),
          }
        : null,
    };
    agent.connections.set(key, connection);
    // Holding work open and showing recent activity have different lifetimes. Only commands
    // refresh this window, never page events, authority checks or WebSocket pongs.
    const activity = () => {
      if (!agent.connections.has(key)) return;
      if (connection.quiet) {
        agent.lastActivityAt = this.#now();
        connection.quiet.refresh();
        return;
      }
      connection.quiet = setTimeout(() => {
        delete connection.quiet;
        if (!agent.operations.size && !agent.quiet && !this.#busy(agent)) agent.acting = false;
        this.#tell(work.connectionId, agent);
      }, this.#actingWindowMs);
      connection.quiet.unref();
      this.#active(work.connectionId, agent, this.#now());
    };
    activity();
    const release = () => {
      if (this.#agents.get(work.connectionId) !== agent || !agent.connections.delete(key))
        return null;
      clearTimeout(connection.quiet);
      this.#settled(work.connectionId, agent);
      return agent.generation === work.generation ? work : null;
    };
    return { release, activity, work, ownerUserId: agent.ownerUserId, target: issued?.target };
  }

  #busy(agent: LiveAgent) {
    return [...agent.connections.values()].some((connection) => connection.quiet);
  }

  /** Idle connections still hold their generation of work open. */
  holdsConnection(connectionId: AgentConnectionId): boolean {
    return (this.#agents.get(connectionId)?.connections.size ?? 0) > 0;
  }

  /** When this process last saw the agent work, or undefined if it has not. */
  lastActivity(connectionId: AgentConnectionId): number | undefined {
    return this.#agents.get(connectionId)?.lastActivityAt;
  }

  /**
   * A command of `bindingId` has passed its recheck and targets `tabId` (or a script took up a
   * page it holds). Any binding but the open generation of an agent's work is ignored.
   */
  note(bindingId: string, tabId: TabId): void {
    const work = parseAgentWorkBinding(bindingId);
    const agent = work && this.#agents.get(work.connectionId);
    if (!work || !agent || agent.generation !== work.generation) return;
    if (agent.place?.kind === "tab" && agent.place.tabId === tabId) return;
    agent.place = { kind: "tab", tabId };
    this.#tell(work.connectionId, agent);
  }

  /**
   * A submitted device command of this generation replaces the browser place, even while a client
   * awaits its app or screen.
   */
  noteComputer(
    work: AgentWorkGeneration,
    computerId: DeviceId,
    target: AgentOperationTarget,
  ): void {
    const agent = this.#agents.get(work.connectionId);
    if (!agent || agent.generation !== work.generation) return;
    const before = agent.place?.kind === "computer" ? agent.place : undefined;
    const approval = (place: AgentOperationTarget | undefined) =>
      place?.grant.kind === "device-thing" ? JSON.stringify(place.grant) : undefined;
    if (
      before?.computerId === computerId &&
      approval(before.target) === approval(target) &&
      before.target.name === target.name
    )
      return;
    agent.place = { kind: "computer", computerId, target };
    this.#tell(work.connectionId, agent);
  }

  /** The tab the agent's open work last used, if it is in one. */
  tabOf(connectionId: AgentConnectionId): TabId | null {
    const place = this.#agents.get(connectionId)?.place;
    return place?.kind === "tab" ? place.tabId : null;
  }

  /** A closed tab clears every agent there; a narrowing clears only the affected agent. */
  forgetTab(ownerUserId: UserId, tabId: string, connectionId?: AgentConnectionId): void {
    for (const [id, agent] of this.#agents)
      if (
        (!connectionId || id === connectionId) &&
        agent.ownerUserId === ownerUserId &&
        agent.place?.kind === "tab" &&
        agent.place.tabId === tabId
      ) {
        agent.place = null;
        this.#tell(id, agent);
      }
  }

  /** The agent's work goes on afresh (a narrowing left it open): no place until it works. */
  clearPlace(connectionId: AgentConnectionId): void {
    const agent = this.#agents.get(connectionId);
    if (!agent?.place) return;
    agent.place = null;
    this.#tell(connectionId, agent);
  }

  /**
   * This generation of the agent's work closed (Stop, quiet, a narrowing, Disconnect): nothing it
   * ran or held is its work any more, and the person hears that it has no place. A close of an
   * earlier generation leaves later work as it is.
   */
  close(work: AgentWorkGeneration): void {
    const agent = this.#agents.get(work.connectionId);
    if (!agent || agent.generation !== work.generation) return;
    this.#stopQuiet(agent);
    agent.generation = null;
    agent.place = null;
    agent.operations.clear();
    for (const connection of agent.connections.values()) clearTimeout(connection.quiet);
    agent.connections.clear();
    agent.connects.clear();
    agent.acting = false;
    this.#tell(work.connectionId, agent);
  }

  /**
   * The agent's history or asks changed (an operation decided, asked, settled, a Request of its
   * opened or closed, its work closed): its readers reread.
   */
  changed(ownerUserId: UserId, connectionId: AgentConnectionId): void {
    const agent = this.#agent(connectionId, ownerUserId);
    agent.activity++;
    this.#tell(connectionId, agent);
  }

  /** The Home stops: forget everything, telling no one (their sockets close with it). */
  clear(): void {
    for (const agent of this.#agents.values()) {
      this.#stopQuiet(agent);
      for (const connection of agent.connections.values()) clearTimeout(connection.quiet);
    }
    this.#agents.clear();
  }

  /** What the person who owns the Home is told as their socket attaches: each working agent's state. */
  current(ownerUserId: UserId): readonly AgentLive[] {
    const states: AgentLive[] = [];
    for (const [id, agent] of this.#agents)
      if (agent.ownerUserId === ownerUserId && agent.generation !== null)
        states.push(this.#notice(id, agent));
    return states;
  }

  /** Each agent's place, for a check that cares only where the work is. */
  places(
    ownerUserId: UserId,
  ): readonly { readonly connectionId: AgentConnectionId; readonly place: AgentLivePlace }[] {
    const named: { connectionId: AgentConnectionId; place: AgentLivePlace }[] = [];
    for (const [connectionId, agent] of this.#agents)
      if (agent.ownerUserId === ownerUserId && agent.place)
        named.push({ connectionId, place: agent.place });
    return named;
  }

  /** The agent as this process knows it: a connection is one person's, for its whole life. */
  #agent(connectionId: AgentConnectionId, ownerUserId: UserId): LiveAgent {
    const known = this.#agents.get(connectionId);
    if (known) return known;
    const agent: LiveAgent = {
      ownerUserId,
      generation: null,
      place: null,
      operations: new Map(),
      connections: new Map(),
      connects: new Map(),
      acting: false,
      lastActivityAt: undefined,
      lastTarget: undefined,
      activity: 0,
      quiet: undefined,
      told: undefined,
    };
    this.#agents.set(connectionId, agent);
    return agent;
  }

  #active(connectionId: AgentConnectionId, agent: LiveAgent, now: number): void {
    this.#stopQuiet(agent);
    agent.acting = true;
    agent.lastActivityAt = now;
    this.#tell(connectionId, agent);
  }

  /** Work ended. With nothing else live, the agent stays acting for the window, then not. */
  #settled(connectionId: AgentConnectionId, agent: LiveAgent): void {
    agent.lastActivityAt = this.#now();
    if (agent.operations.size === 0 && agent.acting) {
      this.#stopQuiet(agent);
      agent.quiet = setTimeout(() => {
        agent.quiet = undefined;
        if (this.#agents.get(connectionId) !== agent || this.#busy(agent)) return;
        agent.acting = false;
        this.#tell(connectionId, agent);
      }, this.#actingWindowMs);
      agent.quiet.unref?.();
    }
    this.#tell(connectionId, agent);
  }

  #stopQuiet(agent: LiveAgent): void {
    if (agent.quiet === undefined) return;
    clearTimeout(agent.quiet);
    agent.quiet = undefined;
  }

  #tell(connectionId: AgentConnectionId, agent: LiveAgent): void {
    const notice = this.#notice(connectionId, agent);
    const told = canonicalJson(notice);
    if (told === agent.told) return;
    agent.told = told;
    this.#publish(agent.ownerUserId, notice);
  }

  #notice(connectionId: AgentConnectionId, agent: LiveAgent): AgentLive {
    return {
      connectionId,
      activity: agent.activity,
      epoch: this.epoch,
      acting: agent.acting,
      // Operations and held connections together, oldest first: the newest is what it does now.
      operations: [
        ...agent.operations.values(),
        ...[...agent.connections.values()].flatMap(({ quiet, operation }) =>
          quiet && operation ? [operation] : [],
        ),
      ]
        .sort((left, right) => left.since.localeCompare(right.since))
        .slice(-64)
        .map(({ agentReason, ...operation }, index, all) =>
          agentReason && index === all.length - 1 ? { ...operation, agentReason } : operation,
        ),
      connections: agent.connections.size,
      ...(agent.lastActivityAt === undefined
        ? {}
        : { lastActivityAt: new Date(agent.lastActivityAt).toISOString() }),
      place: agent.place,
      ...(agent.lastTarget ? { lastTarget: agent.lastTarget } : {}),
    };
  }
}
