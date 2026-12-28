import {
  opensteerMobileClient,
  parseMobileDevicesDeepLink,
  parseMobileAgentDeepLink,
  parseMobileOpenDeepLink,
  parseMobileAskDeepLink,
  parseMobileThreadDeepLink,
  type AccountSignInProvider,
} from "@opensteer/core";
import { parseAgentConnectionDeepLink } from "@opensteer/protocol";

/**
 * What a link the operating system handed this app asks for.
 *
 * The link format itself — and the only parser for it — lives in
 * `@opensteer/core`, because the Account mints these links for notifications
 * and the phone reads them; one spelling, one reader. What is decided here is
 * narrower and belongs to the app: whether this phone can act on the link at
 * all, given the deployments it knows about.
 *
 * `ignore` covers every URL this app is not the destination for, including the
 * two OAuth callbacks the authorization broker takes. An unreadable link is an
 * ordinary thing for an operating system to deliver and is never an error.
 *
 * `authorize-agent` opens an agent's connection request for review. The link
 * carries no authority: the Host decides whether this phone's session may
 * answer it, and the person still chooses Allow or Deny.
 *
 * `ask` names a question that belongs to no task: it opens over that Deployment's Home and, once
 * the Home is read, goes where it is answered (a connected agent's in its view, the Home's own in
 * its sheet).
 */
export type ApplicationLinkOutcome =
  | { readonly kind: "agent-access"; readonly deploymentId: string; readonly connectionId: string }
  | { readonly kind: "devices"; readonly deploymentId: string }
  | { readonly kind: "ask"; readonly deploymentId: string; readonly requestId: string | null }
  | { readonly kind: "ignore" }
  | {
      readonly deploymentId: string;
      readonly kind: "authorize-agent";
      readonly requestId: string;
    }
  | {
      readonly deploymentId: string;
      readonly kind: "open";
      readonly requestId: string | null;
      readonly messageId?: string;
      readonly threadId: string;
    }
  | { readonly detail: string; readonly kind: "unknown-deployment" };

export function resolveApplicationLink(
  url: string,
  knownDeploymentIds: readonly string[],
): ApplicationLinkOutcome {
  const agent = parseAgentConnectionDeepLink(url, opensteerMobileClient.applicationId);
  if (agent !== null)
    return knownDeploymentIds.includes(agent.deploymentId)
      ? { deploymentId: agent.deploymentId, kind: "authorize-agent", requestId: agent.requestId }
      : {
          detail:
            "That agent wants to connect to a computer this phone isn’t signed in to. Sign in, then start again from the agent.",
          kind: "unknown-deployment",
        };
  const access = parseMobileAgentDeepLink(url);
  if (access)
    return knownDeploymentIds.includes(access.deploymentId)
      ? { kind: "agent-access", ...access }
      : {
          kind: "unknown-deployment",
          detail: "That agent is on a computer this phone isn’t signed in to.",
        };
  const devices = parseMobileDevicesDeepLink(url);
  if (devices)
    return knownDeploymentIds.includes(devices.deploymentId)
      ? { kind: "devices", deploymentId: devices.deploymentId }
      : {
          kind: "unknown-deployment",
          detail:
            "Those devices belong to an account this phone isn’t signed in to. Sign in with it, then try again.",
        };
  const ask = parseMobileAskDeepLink(url);
  if (ask)
    return knownDeploymentIds.includes(ask.deploymentId)
      ? {
          kind: "ask",
          deploymentId: ask.deploymentId,
          requestId: ask.requestId ?? null,
        }
      : {
          kind: "unknown-deployment",
          detail:
            "Those requests are on a computer this phone isn’t signed in to. Sign in, then try again.",
        };
  const link = parseMobileThreadDeepLink(url);
  if (link === null) return { kind: "ignore" };
  if (!knownDeploymentIds.includes(link.deploymentId)) {
    return {
      detail: "That task is on a computer this phone isn’t signed in to. Sign in, then try again.",
      kind: "unknown-deployment",
    };
  }
  return {
    deploymentId: link.deploymentId,
    kind: "open",
    requestId: link.requestId,
    ...(link.messageId ? { messageId: link.messageId } : {}),
    threadId: link.threadId,
  };
}

/** Called before any catalog or Thread read, including before cold initialization. */
export function routeComputerLink(
  url: string,
  open: (deploymentId: string, signInProvider?: AccountSignInProvider) => void,
): boolean {
  const destination = parseMobileOpenDeepLink(url);
  if (destination === null) return false;
  open(destination.deploymentId, destination.signInProvider);
  return true;
}

export async function resolveRefreshedApplicationLink(
  url: string,
  ports: {
    readonly knownDeployments: () => Promise<readonly string[]>;
    readonly refreshDirectory: () => Promise<void>;
  },
): Promise<ApplicationLinkOutcome> {
  const outcome = resolveApplicationLink(url, await ports.knownDeployments());
  if (outcome.kind !== "unknown-deployment") return outcome;
  await ports.refreshDirectory();
  return resolveApplicationLink(url, await ports.knownDeployments());
}
