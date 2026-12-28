import type { ApplicationLinkOutcome } from "./links.js";
import type { InitialState } from "@react-navigation/native";

export interface ThreadDestination {
  readonly deploymentId: string;
  /** The exact update a notification or link is about, when it names one. */
  readonly messageId?: string;
  readonly requestId?: string;
  readonly threadId: string;
}

/**
 * Routes whose work may finish before a selection change moves the root.
 * `ThreadSettings` and `NewThread` are deliberately absent: each belongs to
 * work on one Deployment, so when the Deployment changes underneath it the
 * sheet has nothing left to change, and deferring would leave it standing over
 * another Host's Home.
 */
const modalWorkRoutes: ReadonlySet<string> = new Set(["NotificationsIntro", "SetupAi"]);

/**
 * What a newly published client selection means for the visible root.
 *
 * Modal work is allowed to finish or dismiss before it moves. A selection
 * change replaces a catalog root or another Deployment's root; a settled
 * matching root needs no navigation action.
 */
export function selectionRootTransition(input: {
  readonly activeRouteName: string | null;
  readonly baseDeploymentId: string | null;
  readonly baseRouteName: string | null;
  readonly deploymentId: string | null;
}): "defer" | InitialState | null {
  if (input.activeRouteName !== null && modalWorkRoutes.has(input.activeRouteName)) return "defer";
  if (input.deploymentId === null) {
    return input.baseRouteName === "Home" ? deploymentsRoot() : null;
  }
  if (
    input.baseRouteName === "Deployments" ||
    (input.baseRouteName === "Home" && input.baseDeploymentId !== input.deploymentId)
  ) {
    return deploymentRoot(input.deploymentId);
  }
  return null;
}

/**
 * The root stack is rebuilt whenever its Deployment changes. A route that
 * belongs to one Host must never sit behind a route for another Host: the
 * destination replaces the old stack as the client releases that attachment.
 *
 * Entering a Deployment lands on persistent Home, Tasks. A link or
 * notification builds `threadRoot` instead, so its explicit destination
 * remains on top.
 */
export function deploymentRoot(deploymentId: string): InitialState {
  return {
    index: 0,
    routes: [{ name: "Home", params: { deploymentId } }],
  };
}

/**
 * A deep link opens its task over Home, as a row of the sidebar would: a root
 * whose Menu, and swipe, open the sidebar with every other task.
 */
export function threadRoot(destination: ThreadDestination): InitialState {
  return {
    index: 1,
    routes: [
      { name: "Home", params: { deploymentId: destination.deploymentId } },
      { name: "Thread", params: destination },
    ],
  };
}

export function devicesRoot(deploymentId: string): InitialState {
  return {
    index: 1,
    routes: [
      { name: "Home", params: { deploymentId } },
      { name: "SettingsDevices", params: { deploymentId } },
    ],
  };
}

/** An agent's connection request, reviewed over Home so closing it lands somewhere useful. */
export function agentAuthorizationRoot(deploymentId: string, requestId: string): InitialState {
  return {
    index: 1,
    routes: [
      { name: "Home", params: { deploymentId } },
      { name: "AgentAuthorization", params: { deploymentId, requestId } },
    ],
  };
}

/**
 * A question that belongs to no task opens over Home and, once the Home is read, gives way to
 * where it is answered (`Ask`). A link that names none opens Home.
 */
export function askRoot(deploymentId: string, requestId: string | null): InitialState {
  const home = { name: "Home", params: { deploymentId } };
  return requestId === null
    ? { index: 0, routes: [home] }
    : { index: 1, routes: [home, { name: "Ask", params: { deploymentId, requestId } }] };
}

/** The catalog is the root only until this phone has a selected Deployment. */
export function deploymentsRoot(): InitialState {
  return { index: 0, routes: [{ name: "Deployments" }] };
}

/**
 * How a sheet over a Deployment's work reaches one of its Threads: back to it
 * when it is the Thread already beneath, and otherwise back to the screen
 * beneath the sheets and forward to it, so no Thread is ever pushed over a
 * sheet.
 */
export function threadReturn(
  routes: readonly { readonly name: string; readonly params?: object | undefined }[],
  destination: ThreadDestination,
): "pop-to" | "push-from-top" {
  const below = routes.findLast((route) => route.name === "Thread");
  const params = below?.params as Partial<ThreadDestination> | undefined;
  return params?.deploymentId === destination.deploymentId &&
    params.threadId === destination.threadId
    ? "pop-to"
    : "push-from-top";
}

/** Builds the stack before starting any personal Host connection. */
export function applicationLinkState(
  outcome: Exclude<ApplicationLinkOutcome, { kind: "ignore" | "unknown-deployment" }>,
  ports: {
    readonly selectedDeploymentId: string | null;
    readonly select: (deploymentId: string) => Promise<void>;
  },
): InitialState {
  const deploymentId = outcome.deploymentId;
  const state =
    outcome.kind === "authorize-agent"
      ? agentAuthorizationRoot(deploymentId, outcome.requestId)
      : outcome.kind === "agent-access"
        ? {
            index: 1,
            routes: [
              { name: "Home", params: { deploymentId } },
              {
                name: "ConnectedAgent",
                params: { deploymentId, connectionId: outcome.connectionId },
              },
            ],
          }
        : outcome.kind === "devices"
          ? devicesRoot(deploymentId)
          : outcome.kind === "ask"
            ? askRoot(deploymentId, outcome.requestId)
            : threadRoot({
                deploymentId,
                threadId: outcome.threadId,
                ...(outcome.messageId === undefined ? {} : { messageId: outcome.messageId }),
                ...(outcome.requestId === null ? {} : { requestId: outcome.requestId }),
              });
  // The destination's gate shows connection failures; a dead Host cannot delay navigation.
  void ports.select(deploymentId).catch(() => undefined);
  return state;
}
