import { signInWarningBeforeAgreement } from "../access/agent-sign-in-warning.js";
import { accessAtConsent } from "../access/client.js";
import { createClientRead, type ClientRead } from "../reads/client-read.js";
import { createClientActionFamily, type ClientAction } from "../actions/client-action.js";
import { presentClientIssue, type ClientIssue } from "../feedback/client-issue.js";
import {
  agentGrantMaxResources,
  BrowserProfileIdSchema,
  hostExposurePolicy,
  RunnerIdSchema,
  type RunnerId,
  type AgentConnectionId,
  type AgentGrant,
  type IdentityConfig,
  type ThreadAccessMode,
} from "@opensteer/core";
import { classifyClientFailure } from "../connections/operation-error.js";
import {
  agentConnectionConsentRefusals,
  agentConnectionMcpPath,
  type AgentConnection,
  type AgentConnectionAttempt,
  type AgentConnectionListing,
  type AgentConnectionConsent,
  type PersonalRemoteAccessMode,
  type PersonalRemoteAdministrationStatus,
} from "@opensteer/protocol";
import { accessModeOptions } from "./access-modes.js";
import { isProfileRoomError } from "./browser-profile-settings.js";
import { agentActivityRevision } from "./agent-live.js";
import { agentServiceOrigins, connectAgent, type ConnectAgent } from "./agent-setup.js";
import {
  connectedAgentIdentity,
  connectionStateEnded,
  draftFromGrant,
  grantFromDraft,
  toggleDraftResource,
  type AgentGrantDraft,
} from "./connected-agent-view.js";
import type { HostClient } from "./client.js";
import type { ChatScreenHost } from "./chat-screen-host.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "./host-session-client.js";
import { formatRelativeTime } from "./thread-list-model.js";
import { remoteRoute, remoteRouteStallsAt } from "./remote-access.js";

export interface ConnectedAgentsSnapshot {
  readonly previouslyConnected?: boolean;
  /** As the Home lists them, each with its newest step (`latestOperation`). */
  readonly connections: readonly AgentConnectionListing[] | null;
  readonly error: string | null;
  readonly issue: ClientIssue | null;
  /**
   * The last read of the list failed, whether or not an earlier one gave the list shown: a page
   * drawn from it then changes nothing until it is read again (`ReadGate`, `readGateSections`).
   */
  readonly readFailed: boolean;
  /** The connection an action is running for. */
  readonly pending: string | null;
  readonly pendingAction: ConnectedAgentAction | null;
  /** Disconnects the Home confirmed that the list has not reported on yet. */
  readonly revoked: ReadonlySet<string>;
  /** The connection whose edit lost to a newer change; the list was read again. */
  readonly conflict: string | null;
}
export type ConnectedAgentAction = "revoke" | "update" | "remove" | "stop" | "resume";

/** What an edit sends: the revision it was made against, and only what changed. */
export interface ConnectedAgentUpdate {
  readonly newBrowser?: { homeRunnerId: RunnerId | null };
  readonly expectedRevision: number;
  readonly label?: string;
  readonly accessMode?: ThreadAccessMode;
  readonly grant?: AgentGrant;
}
export type ConnectedAgentUpdateResult =
  | { readonly kind: "saved"; readonly connection: AgentConnection }
  | { readonly kind: "conflict" }
  | { readonly kind: "gone" }
  | { readonly kind: "failed"; readonly noRoom?: true };

const noRevokes: ReadonlySet<string> = new Set();
const resources = new WeakMap<HostClient, ConnectedAgentsClient>();
export function connectedAgentsClient(client: HostClient): ConnectedAgentsClient {
  let resource = resources.get(client);
  if (!resource) {
    resource = new ConnectedAgentsClient(client);
    resources.set(client, resource);
  }
  return resource;
}
// What it sends and reads is what the chat and connected-agent screens may (`ChatScreenHost`).
type ConnectedAgentsHost = Pick<
  HostClient,
  | "connection"
  | "subscribe"
  | "getSnapshot"
  | "subscribeConnectionsChanged"
  | "agentStop"
  | "agentResume"
> &
  Pick<ChatScreenHost, "dispatch" | "rpc">;

async function readConnectedAgents(client: Pick<ConnectedAgentsHost, "rpc">, signal?: AbortSignal) {
  const { connections, endedConnections, previouslyConnected } = unwrapRpcResult(
    await client.rpc["connections.list"]({}, signal ? { signal } : undefined),
  );
  return {
    previouslyConnected: previouslyConnected === true,
    connections: endedConnections.length
      ? [...connections, ...endedConnections].sort(
          (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
        )
      : connections,
  };
}

/** Each agent's live history revision (`agentActivityRevision`), for those the Home has told of. */
function activityRevisions(
  snapshot: ReturnType<ConnectedAgentsHost["getSnapshot"]>,
): ReadonlyMap<string, string> {
  const revisions = new Map<string, string>();
  for (const [id, live] of Object.entries(snapshot.agentLive ?? {})) {
    const revision = agentActivityRevision(live);
    if (revision !== null) revisions.set(id, revision);
  }
  // The list shows task membership and titles. Streaming reorders the same rows.
  revisions.set(
    "tasks",
    JSON.stringify(
      (snapshot.activeTasks ?? [])
        .map(({ thread }) => [thread.id, thread.originConnectionId, thread.title] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
  return revisions;
}

export class ConnectedAgentsClient {
  readonly read: ClientRead<Awaited<ReturnType<typeof readConnectedAgents>>>;
  /**
   * The history revisions the list was last read at (the read may still fly): its newest steps
   * are as new as these. A read that failed keeps what was shown; the agent's next move reads.
   */
  #readAt: ReadonlyMap<string, string> = new Map();
  readonly #listeners = new Set<() => void>();
  readonly #revokes: ReturnType<typeof createClientActionFamily<string, void>>;
  readonly #updates: ReturnType<
    typeof createClientActionFamily<
      { readonly connectionId: string; readonly update: ConnectedAgentUpdate },
      ConnectedAgentUpdateResult
    >
  >;
  readonly #removes: ReturnType<typeof createClientActionFamily<string, void>>;
  readonly #stops: ReturnType<typeof createClientActionFamily<AgentConnectionId, void>>;
  readonly #resumes: ReturnType<typeof createClientActionFamily<AgentConnectionId, void>>;
  #state: ConnectedAgentsSnapshot;
  #release: (() => void) | null = null;
  #starts = 0;
  #action: ClientAction<never, unknown> | null = null;
  // A confirmed press stands until a list read begun after it succeeds, even if a refresh fails.
  readonly #confirmed = new Map<string, { stoppedAt: string | null }>();
  #revoked = new Set<string>();
  constructor(client: ConnectedAgentsHost) {
    this.#state = {
      connections: null,
      error: null,
      readFailed: false,
      issue: null,
      pending: null,
      pendingAction: null,
      revoked: noRevokes,
      conflict: null,
    };
    this.read = createClientRead(client, {
      key: "connected-agents",
      label: "connected agents",
      read: async (signal) => {
        this.#readAt = activityRevisions(client.getSnapshot());
        const confirmed = [...this.#confirmed];
        const list = await readConnectedAgents(client, signal);
        if (!signal.aborted)
          for (const [id, press] of confirmed)
            if (this.#confirmed.get(id) === press) this.#confirmed.delete(id);
        return list;
      },
      // Read again when the Home says connections changed, and when an agent's history moved
      // past the revision the list was read at: each one's newest step comes with the list. A
      // revision the Home has not said again since it reattached reads nothing.
      subscribeInvalidation: (listener) => {
        const changed = client.subscribeConnectionsChanged(listener);
        const moved = client.subscribe(() => {
          for (const [id, revision] of activityRevisions(client.getSnapshot()))
            if (this.#readAt.get(id) !== revision) return listener();
        });
        return () => {
          changed();
          moved();
        };
      },
    });
    this.#revokes = createClientActionFamily(client, {
      label: "disconnect this agent",
      done: "disconnected",
      happened: "this agent was disconnected",
      execute: async (connectionId) => {
        await client.dispatch({
          type: "connection.revoke",
          connectionId,
          idempotencyKey: mutationIdempotencyKey("connection-revoke"),
        });
      },
      reconcile: async (connectionId) => {
        const { connections } = await readConnectedAgents(client);
        const row = connections.find((candidate) => candidate.id === connectionId);
        // Only an ended state proves it: a paused chat, or a state this app does not know, is
        // not a Disconnect.
        return !row || row.revokedAt || connectionStateEnded(row.state)
          ? { kind: "confirmed", value: undefined }
          : null;
      },
    });
    this.#updates = createClientActionFamily(client, {
      label: "save this change",
      done: "saved",
      happened: "this change was saved",
      execute: async ({ connectionId, update }): Promise<ConnectedAgentUpdateResult> => {
        try {
          const result = await client.dispatch({
            type: "connection.update",
            connectionId,
            idempotencyKey: mutationIdempotencyKey("connection-update"),
            ...update,
          });
          if (result.type !== "connection.update") return { kind: "failed" };
          return { kind: "saved", connection: result.connection };
        } catch (error) {
          if (update.newBrowser && isProfileRoomError(error))
            return { kind: "failed", noRoom: true };
          const code = classifyClientFailure(error).code;
          if (code === "conflict") return { kind: "conflict" };
          if (code === "not_found") return { kind: "gone" };
          throw error;
        }
      },
    });
    this.#removes = createClientActionFamily(client, {
      label: "remove this agent from the list",
      done: "removed",
      happened: "this agent was removed from the list",
      execute: async (connectionId) => {
        await client.dispatch({
          type: "connection.remove",
          connectionId,
          idempotencyKey: mutationIdempotencyKey("connection-remove"),
        });
      },
    });
    // Stop and Resume are level states on the connection: pressing either again changes nothing,
    // and the list says which holds, so a press whose answer was lost is confirmed by reading it.
    const stoppedNow = async (connectionId: string) =>
      (await readConnectedAgents(client)).connections.find(({ id }) => id === connectionId)
        ?.stoppedAt ?? null;
    this.#stops = createClientActionFamily(client, {
      label: "stop this agent",
      done: "stopped",
      happened: "this agent was stopped",
      execute: async (connectionId) => {
        await client.agentStop(connectionId);
      },
      reconcile: async (connectionId) =>
        (await stoppedNow(connectionId)) !== null ? { kind: "confirmed", value: undefined } : null,
    });
    this.#resumes = createClientActionFamily(client, {
      label: "resume this agent",
      done: "resumed",
      happened: "this agent was resumed",
      execute: async (connectionId) => {
        await client.agentResume(connectionId);
      },
      reconcile: async (connectionId) =>
        (await stoppedNow(connectionId)) === null ? { kind: "confirmed", value: undefined } : null,
    });
  }
  getSnapshot = (): ConnectedAgentsSnapshot => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  #publish(patch: Partial<ConnectedAgentsSnapshot>): void {
    this.#state = { ...this.#state, ...patch };
    this.#listeners.forEach((listener) => listener());
  }
  #changed = (): void => {
    const read = this.read.getSnapshot(),
      action = this.#action?.getSnapshot();
    const issue = action?.issue ?? read.issue;
    let connections = read.status === "ready" ? read.data.connections : null;
    if (!connections) this.#confirmed.clear();
    else if (this.#confirmed.size)
      connections = connections.map((row) => {
        const press = this.#confirmed.get(row.id);
        if (!press || connectionStateEnded(row.state)) return row;
        return { ...row, stoppedAt: press.stoppedAt, stopPending: press.stoppedAt !== null };
      });
    // A revoke stays this client's own fact only until the Home lists its outcome.
    if (connections && this.#revoked.size) {
      for (const id of this.#revoked) {
        const row = connections.find((candidate) => candidate.id === id);
        if (!row || connectionStateEnded(row.state) || row.revokedAt) this.#revoked.delete(id);
      }
    }
    this.#publish({
      connections,
      previouslyConnected: read.status === "ready" && read.data.previouslyConnected,
      issue,
      error: issue ? presentClientIssue(issue).title : null,
      readFailed: read.issue !== null,
      pending: action?.running ? this.#state.pending : null,
      pendingAction: action?.running ? this.#state.pendingAction : null,
      revoked: this.#revoked.size ? new Set(this.#revoked) : noRevokes,
    });
  };
  start(): () => void {
    if (this.#starts++ === 0) {
      this.#release = this.read.subscribe(this.#changed);
      this.#changed();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.#starts === 0) {
        this.#release?.();
        this.#release = null;
      }
    };
  }
  refresh = (): Promise<void> => (this.#release ? this.read.refresh() : Promise.resolve());
  async #run<I, O>(
    action: ClientAction<I, O>,
    kind: ConnectedAgentAction,
    connectionId: string,
    input: I,
  ) {
    this.#action = action as unknown as ClientAction<never, unknown>;
    this.#publish({ pending: connectionId, pendingAction: kind, conflict: null });
    const release = action.subscribe(this.#changed);
    try {
      return await action.run(input);
    } finally {
      release();
      this.#changed();
    }
  }
  /** Disconnect: authority ends when the Home confirms; the list then says how its work stopped. */
  revoke = async (connectionId: string): Promise<void> => {
    const outcome = await this.#run(
      this.#revokes.for(connectionId),
      "revoke",
      connectionId,
      connectionId,
    );
    if (outcome.kind === "confirmed") {
      this.#revoked.add(connectionId);
      this.#changed();
      this.read.invalidate();
    }
  };
  /** Saves an edit made against `expectedRevision`; a stale one reads the list again. */
  update = async (
    connectionId: string,
    update: ConnectedAgentUpdate,
  ): Promise<ConnectedAgentUpdateResult> => {
    const outcome = await this.#run(this.#updates.for(connectionId), "update", connectionId, {
      connectionId,
      update,
    });
    if (outcome.kind !== "confirmed") return { kind: "failed" };
    const result = outcome.value;
    if (result.kind === "saved") {
      // The saved connection, with the newest step the list last said for it.
      const connections = this.#state.connections?.map((row) =>
        row.id === connectionId
          ? {
              ...result.connection,
              latestOperation: row.latestOperation,
              ...(result.connection.stoppedAt && result.connection.stopPending === undefined
                ? {
                    stopPending:
                      row.stoppedAt === result.connection.stoppedAt ? row.stopPending : true,
                  }
                : {}),
            }
          : row,
      );
      if (connections) this.#publish({ connections });
    } else if (result.kind === "conflict") this.#publish({ conflict: connectionId });
    if (result.kind !== "failed") this.read.invalidate();
    return result;
  };
  /** Takes an ended connection off the list: true only once the Home confirms it is gone. */
  remove = async (connectionId: string): Promise<boolean> => {
    const outcome = await this.#run(
      this.#removes.for(connectionId),
      "remove",
      connectionId,
      connectionId,
    );
    if (outcome.kind !== "confirmed") return false;
    this.read.invalidate();
    return true;
  };
  /**
   * Stop: every call the agent makes is refused until Resume. Once the Home confirms, the list
   * offers Resume at once. The local mark never dates a completed Stop: only the Home can.
   */
  stop = (connectionId: AgentConnectionId): Promise<boolean> =>
    this.#setStopped(this.#stops.for(connectionId), "stop", connectionId, new Date().toISOString());
  /** Resume: the agent may work again from its next call. */
  resume = (connectionId: AgentConnectionId): Promise<boolean> =>
    this.#setStopped(this.#resumes.for(connectionId), "resume", connectionId, null);
  async #setStopped(
    action: ClientAction<AgentConnectionId, void>,
    kind: "stop" | "resume",
    connectionId: AgentConnectionId,
    stoppedAt: string | null,
  ): Promise<boolean> {
    const outcome = await this.#run(action, kind, connectionId, connectionId);
    if (outcome.kind !== "confirmed") return false;
    const row = this.#state.connections?.find(({ id }) => id === connectionId);
    if (row && (row.stoppedAt === null) !== (stoppedAt === null)) {
      this.#confirmed.set(connectionId, { stoppedAt });
      this.#changed();
    }
    this.read.invalidate();
    return true;
  }
  dismiss = (): void => {
    this.#action?.dismiss();
    this.#publish({ conflict: null });
    this.#changed();
  };
}

type AgentHome = Pick<IdentityConfig, "exposure" | "homeKind" | "publicOrigin">;

/** A Cloud Computer is networked, but only its Connect route accepts agents. */
export function agentsUseRemoteAccess(identity: AgentHome | null): boolean {
  return (
    identity !== null &&
    hostExposurePolicy(identity.exposure, identity.homeKind === "cloud-computer")
      .personalRemoteAccess
  );
}

/**
 * Where an agent outside Opensteer adds this Host as an MCP server. `remote`
 * is the address agents elsewhere use: a self-hosted server's own origin, or a
 * main computer's Remote access route. `thisComputer` is a loopback Host's own
 * origin, reachable only by apps on the computer it runs on. The Host accepts
 * exactly these origins (`connectionRequestOrigin`).
 */
export interface ExternalAgentAddresses {
  readonly remote: {
    readonly url: string;
    /** Only Connect and self-hosted servers are reachable by agents in the cloud. */
    readonly reach: "internet" | "private-network";
  } | null;
  readonly thisComputer: string | null;
}

export function externalAgentAddresses(input: {
  readonly identity: AgentHome;
  readonly remoteAccess: {
    readonly mode: PersonalRemoteAccessMode;
    readonly origin: string | null;
  } | null;
}): ExternalAgentAddresses {
  const address = (origin: string) => new URL(agentConnectionMcpPath, origin).href;
  if (!agentsUseRemoteAccess(input.identity))
    return {
      remote: { url: address(input.identity.publicOrigin), reach: "internet" },
      thisComputer: null,
    };
  const route = input.remoteAccess;
  return {
    remote:
      route && route.mode !== "off" && route.origin
        ? {
            url: address(route.origin),
            reach: route.mode === "connect" ? "internet" : "private-network",
          }
        : null,
    thisComputer:
      input.identity.exposure === "loopback" ? address(input.identity.publicOrigin) : null,
  };
}

/**
 * Where agents reach this Deployment, as Settings shows it. `loading` holds until a Personal
 * Host's Remote access is known, so the page never asks a person to turn on something that is
 * already on. `connecting` covers every moment Remote access is on but its route isn't live
 * (turning on, healing after sleep, a moved domain): no address is offered then, since a dead
 * one would only fail later. `thisComputer` is the loopback address, set only when this app
 * runs on the computer the Home does.
 */
export type ExternalAgentsReach =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "off"; readonly thisComputer: string | null }
  | {
      readonly kind: "connecting";
      readonly since: string | null;
      /** It has not come back for a while, or it was refused: offer Try again. */
      readonly stalled: boolean;
      readonly thisComputer: string | null;
    }
  | {
      readonly kind: "ready";
      readonly personal: boolean;
      readonly reach: "internet" | "private-network";
      readonly url: string;
      readonly thisComputer: string | null;
    };

export function externalAgentsReach(input: {
  readonly identity: AgentHome | null;
  readonly remote: {
    readonly status: PersonalRemoteAdministrationStatus | null;
    readonly error: string | null;
  };
  /** This app runs on the computer the Home does, so its loopback address works here. */
  readonly local?: boolean;
  readonly now?: Date;
}): ExternalAgentsReach {
  if (input.identity === null) return { kind: "loading" };
  const personal = agentsUseRemoteAccess(input.identity);
  const status = input.remote.status;
  if (personal && status === null)
    return input.remote.error === null
      ? { kind: "loading" }
      : { kind: "unavailable", detail: input.remote.error };
  const { remote, thisComputer: loopback } = externalAgentAddresses({
    identity: input.identity,
    remoteAccess:
      status === null
        ? null
        : { mode: status.access.mode, origin: status.access.route?.document.route.origin ?? null },
  });
  const thisComputer = personal && input.local === true ? loopback : null;
  if (!personal && remote) return { kind: "ready", personal, ...remote, thisComputer: null };
  // Whether it is reachable is the Host's live report, read the one way every screen reads it.
  const route =
    status === null
      ? ({ kind: "off" } as const)
      : remoteRoute(status, (input.now ?? new Date()).getTime());
  // The Cloud Computer brings up and repairs its own route. Only a desktop can
  // carry out a person's request to turn it on or try again.
  if (input.identity.homeKind === "cloud-computer" && route.kind !== "live")
    return { kind: "connecting", since: null, stalled: false, thisComputer: null };
  if (route.kind === "off") return { kind: "off", thisComputer };
  if (route.kind === "connecting" || remote === null)
    return {
      kind: "connecting",
      since: route.kind === "connecting" ? route.since : null,
      stalled: route.kind === "connecting" && route.stalled,
      thisComputer,
    };
  return { kind: "ready", personal, ...remote, thisComputer };
}

/**
 * Why an agent can't use the address Remote access gives, or null when it can. An agent that
 * connects from its maker's servers can't reach a private network address, nor anything at all
 * while Remote access is off.
 */
export function connectBlocked(
  agent: Pick<ConnectAgent, "reach">,
  reach: ExternalAgentsReach,
): "private-network" | "remote-off" | null {
  if (agent.reach !== "internet") return null;
  if (reach.kind === "off") return "remote-off";
  return reach.kind === "ready" && reach.reach === "private-network" ? "private-network" : null;
}

/**
 * The address a setup card gives: Remote access's, else on this computer its loopback one for
 * an agent that runs here (while Remote access is off or reconnecting). Null while there is none
 * to give: an agent in the cloud is never handed an address it can't reach.
 */
export function connectAddress(
  agent: Pick<ConnectAgent, "reach">,
  reach: ExternalAgentsReach,
): string | null {
  if (reach.kind === "ready") return connectBlocked(agent, reach) ? null : reach.url;
  if ((reach.kind === "off" || reach.kind === "connecting") && agent.reach === "any")
    return reach.thisComputer;
  return null;
}

/**
 * The address Prompt, Command and URL give a client Opensteer can't name: Remote access's, else
 * on this computer the loopback one while Remote access is off. Never one while it reconnects,
 * since a generic client may be anywhere and the route it would be given is not live.
 */
export function genericConnectAddress(reach: ExternalAgentsReach): string | null {
  if (reach.kind === "ready") return reach.url;
  return reach.kind === "off" ? reach.thisComputer : null;
}

/**
 * The address an access token is shown with: Remote access's, else on this computer the
 * loopback one while Remote access is off or reconnecting.
 */
export function tokenConnectAddress(reach: ExternalAgentsReach): string | null {
  if (reach.kind === "ready") return reach.url;
  return reach.kind === "off" || reach.kind === "connecting" ? reach.thisComputer : null;
}

/** When a reconnecting Remote access will have been unreachable long enough to offer Try again. */
export function reachStallsAt(reach: ExternalAgentsReach): number | null {
  return reach.kind === "connecting" ? remoteRouteStallsAt({ ...reach, kind: "connecting" }) : null;
}

/**
 * The person's Try again is still being carried out: the Home admitted a repair and the desktop
 * has not finished it. Another press would only be refused as a change already in progress.
 */
export function remoteRepairRunning(
  status: Pick<PersonalRemoteAdministrationStatus, "operation"> | null,
): boolean {
  const operation = status?.operation;
  return (
    operation?.intent.action === "repair" &&
    (operation.state === "pending" || operation.state === "running")
  );
}

/** How long an app may sit without signing in before it is said to have stopped there. */
export const quietAttemptMs = 15_000;
/**
 * The same, for an agent whose sign-in is a second step the person takes after adding it (a
 * terminal agent probes Opensteer on `mcp add`, then signs in on its own login command).
 */
export const quietAttemptTwoStepMs = 45_000;
const twoStepAgents: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "gemini-cli",
  "opencode",
  "devin-local",
]);
const twoStep = (agent: string | null | undefined) => agent != null && twoStepAgents.has(agent);

/**
 * An app that reached Opensteer while Connect was open but didn't sign in: the newest attempt
 * since `openedAt` with no credential, no sign-in started after it, and old enough
 * (`quietAttemptMs`, or `quietAttemptTwoStepMs` for an agent that signs in as a second step),
 * while nothing has arrived. Null otherwise: nothing is said at all.
 */
export function quietAttempt(input: {
  readonly attempts: readonly AgentConnectionAttempt[] | null;
  readonly openedAt: Date;
  /** A sign-in or a connection arrived since Connect opened. */
  readonly arrived: boolean;
  readonly now: Date;
  /** The agent whose setup card Connect shows, when one is chosen. */
  readonly selectedAgent?: string | null;
}): AgentConnectionAttempt | null {
  if (input.arrived || !input.attempts) return null;
  const opened = input.openedAt.getTime(),
    now = input.now.getTime();
  let found: AgentConnectionAttempt | null = null;
  for (const attempt of input.attempts) {
    const at = Date.parse(attempt.at);
    const wait =
      twoStep(attempt.agent) || twoStep(input.selectedAgent)
        ? quietAttemptTwoStepMs
        : quietAttemptMs;
    if (
      attempt.reason === "no-credential" &&
      attempt.signInStartedAt === null &&
      at > opened &&
      now - at >= wait &&
      (found === null || at > Date.parse(found.at))
    )
      found = attempt;
  }
  return found;
}

/** The name an attempt's agent goes by, when Opensteer recognised it; null for "An app". */
export function attemptAgentName(attempt: Pick<AgentConnectionAttempt, "agent">): string | null {
  return attempt.agent === null ? null : (connectAgent(attempt.agent)?.name ?? null);
}

type ConsentClient = Pick<HostClient, "dispatch" | "getSnapshot" | "getAccess">;
type BrowserChoice = {
  readonly label: string;
  readonly grant: AgentGrant;
  readonly newBrowser?: AgentGrantDraft["newProfile"];
};
type ConsentGrant = {
  grant: AgentGrant;
  newBrowser?: { homeRunnerId: RunnerId | null };
  sawSignInWarning?: true;
};

// Both token replay and an already answered sign-in require the exact same profile ID.
const lastConsentBrowser = new WeakMap<
  ConsentClient,
  { key: string; profileId: string; sessionId: string | undefined; keep: boolean }
>();

/** Only the final Allow or Create sends this. Earlier Homes need a named profile in the grant. */
async function giveBrowser<Result>(
  client: ConsentClient,
  action: "connection.token.create" | "connection.authorize",
  key: string,
  { label, grant, newBrowser }: BrowserChoice,
  send: (choice: ConsentGrant) => Promise<Result>,
): Promise<Result> {
  // The person saw the proposal, before an older Home turned a new browser into a named one.
  const snapshot = client.getSnapshot();
  const receipt =
    snapshot.signInConsentAvailable &&
    signInWarningBeforeAgreement(grant, action, snapshot.machines)
      ? { sawSignInWarning: true as const }
      : {};
  if (!newBrowser || grant.scope !== "selected") return send({ grant, ...receipt });
  if (grant.resources.length >= agentGrantMaxResources)
    throw new Error("No room for another browser in this grant.");
  const { reach } = await accessAtConsent(client);
  // A company can require review even when this Home supports creation during consent.
  if (reach?.localBrowserConsent || reach?.browserOnUpdate) {
    return send({
      grant,
      newBrowser: {
        homeRunnerId: newBrowser.homeRunnerId
          ? RunnerIdSchema.parse(newBrowser.homeRunnerId)
          : null,
      },
      ...receipt,
    });
  }

  const earlier = lastConsentBrowser.get(client);
  const { sessionId } = client.getSnapshot();
  const browser =
    earlier?.key === key && earlier.sessionId === sessionId
      ? earlier
      : {
          key,
          sessionId,
          profileId: await createDedicatedProfile(client, { agent: label, ...newBrowser }),
          keep: false,
        };
  lastConsentBrowser.set(client, browser);
  try {
    const chosen = grantFromDraft(draftFromGrant(grant), browser.profileId);
    const result = await send({ grant: chosen, ...receipt });
    browser.keep = true;
    return result;
  } catch (error) {
    // The Home may have granted the browser before its reply was lost, even if a retry is refused.
    if (classifyClientFailure(error).outcomeUnknown) browser.keep = true;
    if (!browser.keep) {
      try {
        await client.dispatch({
          type: "browser.profile.delete",
          profileId: BrowserProfileIdSchema.parse(browser.profileId),
          idempotencyKey: mutationIdempotencyKey("agent-profile-delete"),
        });
        if (lastConsentBrowser.get(client) === browser) lastConsentBrowser.delete(client);
      } catch {
        // Remember the browser for another try. The screen needs the original refusal.
      }
    }
    throw error;
  }
}

/**
 * Creates an access token for an agent that can't sign in. Only the person can: the door shows
 * it to no agent. `idempotencyKey` is kept by the caller, so a retry returns the same token
 * rather than a second connection.
 */
export async function createAccessToken(
  client: ConsentClient,
  input: BrowserChoice & {
    readonly idempotencyKey: string;
    readonly accessMode: ThreadAccessMode;
  },
): Promise<{ readonly connection: AgentConnection; readonly token: string }> {
  return giveBrowser(
    client,
    "connection.token.create",
    input.idempotencyKey,
    input,
    async (choice) => {
      const result = await client.dispatch({
        type: "connection.token.create",
        idempotencyKey: input.idempotencyKey,
        label: input.label.trim().slice(0, 120),
        accessMode: input.accessMode,
        ...choice,
      });
      if (result.type !== "connection.token.create") throw new Error("Unexpected token result.");
      return { connection: result.connection, token: result.token };
    },
  );
}

/** A fresh key for one token the person is creating; reused by every retry of it. */
export function accessTokenIdempotencyKey(): string {
  return mutationIdempotencyKey("connection-token");
}

/**
 * Failed MCP attempts since `since`, as the Home kept them for Connect: an empty list where it
 * keeps none.
 */
export async function readConnectionAttempts(
  client: Pick<HostClient, "rpc">,
  since: Date,
  signal?: AbortSignal,
): Promise<readonly AgentConnectionAttempt[]> {
  const { attempts } = unwrapRpcResult(
    await client.rpc["connections.attempts.list"](
      { since: since.toISOString() },
      signal ? { signal } : undefined,
    ),
  );
  return attempts;
}

/** How a connection reads in a list: its ceiling, its reach, and when it last acted. */
export function connectionDetail(connection: AgentConnection, now = new Date()): string {
  const when = connection.lastUsedAt ? formatRelativeTime(connection.lastUsedAt, now) : null;
  const used =
    when === null
      ? "Not used yet."
      : when === "now"
        ? "Used just now."
        : `Used ${/^\d+[mhd]$/u.test(when) ? `${when} ago` : when}.`;
  return `${connectionAccessLabel(connection.accessMode)}. ${used}`;
}

/**
 * The connection a setup sheet is waiting for: the first one not listed when
 * the sheet opened. Null until the list has loaded once, so a list that
 * arrives after the sheet opened is the baseline, not a new agent.
 */
export function arrivedConnection(
  connections: readonly AgentConnection[] | null,
  baseline: ReadonlySet<string> | null,
  selected?: string | null,
): AgentConnection | null {
  if (connections === null || baseline === null) return null;
  // A different service can connect in another window during the handoff.
  // This only decides which receipt to show. Consent still checks the applicant.
  return (
    connections.find((row) => {
      if (baseline.has(row.id)) return false;
      if (selected !== "chatgpt" && selected !== "claude" && selected !== "grok") return true;
      const origin = selected === "grok" ? "https://grok.com" : agentServiceOrigins[selected];
      if (row.client?.redirectOrigin === origin) return true;
      const provider = connectedAgentIdentity(row).providerId;
      return selected === "chatgpt"
        ? provider === "openai"
        : selected === "claude" && provider === "anthropic";
    }) ?? null
  );
}

/**
 * Answers a consent and returns the page that finishes the agent's sign-in.
 * Completion is bound to the origin the agent signed in through, so it is
 * opened there rather than at whatever route this client reaches the Host by.
 */
export async function answerAgentConnection(
  client: ConsentClient,
  consent: AgentConnectionConsent,
  decision:
    | { readonly kind: "deny" }
    | (BrowserChoice & {
        readonly kind: "approve";
        readonly accessMode: ThreadAccessMode;
        /** The code from the starting page, entered by the person on another device. */
        readonly confirmationCode?: string;
      }),
): Promise<string> {
  const command = {
    type: "connection.authorize" as const,
    requestId: consent.requestId,
    idempotencyKey: mutationIdempotencyKey("connection-consent"),
  };
  const result =
    decision.kind === "deny"
      ? await client.dispatch({ ...command, decision: { kind: "deny" } })
      : await giveBrowser(client, command.type, consent.requestId, decision, (choice) =>
          client.dispatch({
            ...command,
            decision: {
              kind: "approve",
              label: decision.label.trim(),
              accessMode: decision.accessMode,
              ...(consent.verificationSnapshot
                ? { verificationSnapshot: consent.verificationSnapshot }
                : {}),
              ...choice,
              ...(decision.confirmationCode !== undefined
                ? { confirmationCode: decision.confirmationCode }
                : {}),
            },
          }),
        );
  if (result.type !== "connection.authorize") throw new Error("Unexpected consent result.");
  return new URL(result.completionPath, consent.resource).href;
}

/** The Home has not answered the sign-in. Keep everything except the refused new browser. */
export function consentBrowserRefusal(error: unknown, draft: AgentGrantDraft) {
  if (draft.scope !== "selected" || !draft.newProfile) return null;
  if (!isProfileRoomError(error)) return null;
  return { runnerId: draft.newProfile.homeRunnerId, draft: { ...draft, newProfile: null } };
}

/**
 * The Home refused an approval because who the agent is changed after the consent was read.
 * Only this refusal means "read it again"; every other one keeps its own meaning.
 */
export function consentVerificationChanged(error: unknown): boolean {
  return classifyClientFailure(error).reason === agentConnectionConsentRefusals.verificationChanged;
}

/** The same words every Thread uses for these modes. */
export function connectionAccessLabel(mode: AgentConnection["accessMode"]): string {
  return accessModeOptions.find((option) => option.mode === mode)?.label ?? mode;
}

/** What a profile made for an agent is called: never its bare name, which is the agent. */
export const dedicatedProfileName = (agent: string) => `${agent.trim().slice(0, 110)}’s browser`;

export function browserOnUpdate(draft: AgentGrantDraft) {
  const profile = draft.scope === "selected" && draft.newProfile;
  if (!profile || !profile.onUpdate) return null;
  return {
    homeRunnerId: profile.homeRunnerId === null ? null : RunnerIdSchema.parse(profile.homeRunnerId),
  };
}

/** Older Homes need the browser made separately, before editing the grant. */
export async function makeDraftProfile(
  client: Pick<ChatScreenHost, "dispatch">,
  agent: string,
  draft: AgentGrantDraft,
): Promise<AgentGrantDraft> {
  if (draft.scope !== "selected" || !draft.newProfile || draft.newProfile.onUpdate) return draft;
  const { homeRunnerId } = draft.newProfile;
  const profileId = await createDedicatedProfile(client, { agent, homeRunnerId });
  return toggleDraftResource(
    { ...draft, newProfile: null },
    { kind: "browser-profile", profileId: BrowserProfileIdSchema.parse(profileId) },
    true,
  );
}

/**
 * Creates the dedicated profile a consent chose, through the same command Browser
 * profiles uses, and returns its id. The caller keeps the id so a retried approval
 * reuses it rather than creating a second profile.
 */
export function createDedicatedProfile(
  client: Pick<ChatScreenHost, "dispatch">,
  { agent, homeRunnerId }: { readonly agent: string; readonly homeRunnerId: string | null },
): Promise<string> {
  return createNamedProfile(client, { name: dedicatedProfileName(agent), homeRunnerId });
}

/** Creates a browser profile by the name it is given, and returns its id. */
export async function createNamedProfile(
  client: Pick<ChatScreenHost, "dispatch">,
  input: {
    readonly name: string;
    readonly homeRunnerId: string | null;
    readonly idempotencyKey?: string;
  },
): Promise<string> {
  const result = await client.dispatch({
    type: "browser.profile.create",
    idempotencyKey: input.idempotencyKey ?? mutationIdempotencyKey("agent-profile"),
    input: {
      name: input.name.trim().slice(0, 120),
      ...(input.homeRunnerId ? { homeRunnerId: RunnerIdSchema.parse(input.homeRunnerId) } : {}),
    },
  });
  if (result.type !== "browser.profile.create") throw new Error("Unexpected profile result.");
  return result.profile.id;
}
