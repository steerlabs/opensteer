import {
  presentClientIssue,
  connectedLabel,
  presentConnectionStarting,
} from "../feedback/client-issue.js";
import { hostsDeployment } from "../computers/computers.js";
import type { ConnectionController } from "../connections/connection-controller.js";
import type { HostSnapshot } from "./client.js";

type ConnectionState = Pick<HostSnapshot, "connection" | "session" | "network">;
type ConnectionSnapshot = ConnectionState & Pick<HostSnapshot, "connectionInterrupted">;

export interface HostConnectionLine {
  readonly action: "none" | "retry" | "sign-in";
  readonly label: string;
  readonly tone: "green" | "amber" | "red" | "muted";
}

const connected: HostConnectionLine = { action: "none", label: connectedLabel, tone: "green" };

/**
 * Platform reachability is evidence of being offline; an RPC failure is not.
 * A signed-in client whose connection is down reads Connected until the
 * interruption has lasted, because decisions are what `canRespondToRequests` gates.
 */
export function describeHostConnection(snapshot: ConnectionSnapshot | null): HostConnectionLine {
  if (snapshot === null)
    return { action: "none", label: presentConnectionStarting(), tone: "muted" };
  if (snapshot.session === "authentication-required") {
    return {
      action: "sign-in",
      label: presentClientIssue({ code: "sign-in" }).title,
      tone: "amber",
    };
  }
  if (!snapshot.connectionInterrupted)
    return snapshot.session === "authenticated"
      ? connected
      : { action: "none", label: presentConnectionStarting(), tone: "muted" };
  if (snapshot.network === "offline") {
    return {
      action: "none",
      label: presentClientIssue({ code: "connection", reason: "offline" }).title,
      tone: "muted",
    };
  }
  if (snapshot.connection === "offline") {
    return {
      action: "retry",
      label: presentClientIssue({ code: "connection", reason: "unreachable" }).title,
      tone: "muted",
    };
  }
  if (snapshot.session === "checking") {
    return { action: "none", label: presentConnectionStarting(), tone: "muted" };
  }
  return snapshot.connection === "connected"
    ? connected
    : {
        action: "retry",
        label: presentClientIssue({ code: "connection", reason: "reconnecting" }).title,
        tone: "muted",
      };
}

/** What is drawn as live stays drawn through a drop nobody is being told about. */
export function showsHostLive(snapshot: ConnectionSnapshot | null): boolean {
  return describeHostConnection(snapshot).tone === "green";
}

/** Decisions require a synchronized Host, independently of Runner availability. */
export function canRespondToRequests(snapshot: ConnectionState | null): boolean {
  return (
    snapshot !== null &&
    snapshot.network !== "offline" &&
    snapshot.connection === "connected" &&
    snapshot.session === "authenticated"
  );
}

/** The connections whose Host said which computer the agents run on. Another one has its own. */
const namedByHost = new WeakSet<object>();

/**
 * The name for an open connection: the computer the agents run on, as its Host said, also once it
 * says nothing any more; until then as the account's list says now. An Opensteer's own name is no
 * substitute: it keeps the one of its first computer after a move.
 */
export function connectionName(
  connection: Pick<ConnectionController, "getSnapshot">,
  listed: string | null,
): string | null {
  const { name } = connection.getSnapshot();
  return namedByHost.has(connection) ? name : (listed ?? name);
}

/** Names the connection as its Host says, so the shell says "Can't reach Mac mini" like the sidebar. */
export function nameConnectionFromHost(
  connection: Pick<ConnectionController, "getSnapshot" | "setPresentation">,
  snapshot: Pick<HostSnapshot, "machines">,
): void {
  const name = snapshot.machines.find(hostsDeployment)?.name;
  const state = connection.getSnapshot();
  if (!name || state.target !== "computer") return;
  namedByHost.add(connection);
  if (state.name === name) return;
  connection.setPresentation({
    name,
    target: state.target,
    route: state.route,
    ...(state.asleep !== undefined ? { asleep: state.asleep } : {}),
    ...(state.signedOut !== undefined ? { signedOut: state.signedOut } : {}),
  });
}
