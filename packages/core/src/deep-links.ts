import { AccountSignInProviderSchema, type AccountSignInProvider } from "./identity.js";
import { TabIdSchema, type TabId } from "./ids.js";
import {
  AgentConnectionIdSchema,
  type AgentConnectionId,
  DeploymentIdSchema,
  MessageIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  type DeploymentId,
  type MessageId,
  type RequestId,
  type ThreadId,
} from "./ids.js";

/**
 * The private-use scheme the phone's bundle claims. It is the same reverse-DNS
 * scheme the mobile native OAuth registration owns, so the operating system
 * hands both the authorization callback and a notification tap to exactly one
 * installed application.
 */
export const mobileDeepLinkScheme = "com.opensteer.mobile";

/** iOS can deliver scheme:/path as scheme:///path. Match the raw route in
 * either spelling, leaving hosts, extra slashes and encoded tab IDs intact. */
function mobileRoute(value: string): string {
  const prefix = `${mobileDeepLinkScheme}:`;
  if (!value.startsWith(prefix)) return "";
  const route = value.slice(prefix.length);
  return route.startsWith("///") ? route.slice(2) : route;
}

/**
 * Everything a notification tap may say. Identifiers only: a link names a
 * Thread inside a Deployment the phone already has a catalog entry for, and
 * never a Host URL, a credential, or a decision. The Request id is a
 * destination, not an authority — the app still reads current state and
 * authenticates before it shows anything.
 */
export interface MobileThreadDeepLink {
  readonly deploymentId: DeploymentId;
  readonly messageId?: MessageId | null;
  readonly requestId: RequestId | null;
  readonly threadId: ThreadId;
}

export function buildMobileThreadDeepLink(link: MobileThreadDeepLink): string {
  const deploymentId = DeploymentIdSchema.parse(link.deploymentId);
  const threadId = ThreadIdSchema.parse(link.threadId);
  const path = `/deployments/${deploymentId}/threads/${threadId}`;
  if (link.messageId) {
    if (link.requestId !== null)
      throw new TypeError("A deep link cannot target a Message and Request together");
    return `${mobileDeepLinkScheme}:${path}?messageId=${MessageIdSchema.parse(link.messageId)}`;
  }
  if (link.requestId === null) return `${mobileDeepLinkScheme}:${path}`;
  const requestId = RequestIdSchema.parse(link.requestId);
  return `${mobileDeepLinkScheme}:${path}?requestId=${requestId}`;
}

/**
 * The one reader of an incoming link. It answers `null` rather than throwing,
 * because an unparseable link is an ordinary thing for an operating system to
 * hand an application — a stale build's URL, a hand-typed scheme, another
 * app's guess — and the only correct reaction is to ignore it.
 */
export function parseMobileThreadDeepLink(value: string): MobileThreadDeepLink | null {
  if (!mobileRoute(value).startsWith("/deployments/")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.host || url.username || url.password || url.port || url.hash) return null;
  const segments = url.pathname.split("/");
  if (segments.length !== 5 || segments[0] !== "" || segments[1] !== "deployments") return null;
  if (segments[3] !== "threads") return null;
  const deploymentId = DeploymentIdSchema.safeParse(segments[2]);
  const threadId = ThreadIdSchema.safeParse(segments[4]);
  if (!deploymentId.success || !threadId.success) return null;
  const parameters = [...url.searchParams.keys()];
  if (
    parameters.some((name) => name !== "requestId" && name !== "messageId") ||
    parameters.length > 1
  )
    return null;
  const rawMessageId = url.searchParams.get("messageId");
  if (rawMessageId !== null) {
    const messageId = MessageIdSchema.safeParse(rawMessageId);
    if (!messageId.success) return null;
    return {
      deploymentId: deploymentId.data,
      messageId: messageId.data,
      requestId: null,
      threadId: threadId.data,
    };
  }
  const rawRequestId = url.searchParams.get("requestId");
  if (rawRequestId === null) {
    return { deploymentId: deploymentId.data, requestId: null, threadId: threadId.data };
  }
  const requestId = RequestIdSchema.safeParse(rawRequestId);
  if (!requestId.success) return null;
  return { deploymentId: deploymentId.data, requestId: requestId.data, threadId: threadId.data };
}

/**
 * What a code shown by Opensteer on a computer says, read from a camera. The
 * Connect code is the portal's `/open` page with the computer in its fragment.
 * Anything else is not an Opensteer code, and only the portal this build trusts
 * can name a computer.
 */
export interface MobileSetupCode {
  readonly kind: "open";
  readonly deploymentId: DeploymentId;
  /** Optional sign-in provider hint carried by the QR link; advice only, never identity. */
  readonly signInProvider?: AccountSignInProvider;
}

export function parseMobileSetupCode(
  value: string,
  portalOrigin: string | null,
): MobileSetupCode | null {
  const text = value.trim();
  const opened = parseMobileOpenDeepLink(text);
  if (opened) return { kind: "open", ...opened };
  if (!portalOrigin) return null;
  try {
    const url = new URL(text);
    if (url.origin !== new URL(portalOrigin).origin || url.pathname !== "/open") return null;
    if (url.search || url.username || url.password) return null;
    const match = /^#d=([^&]+)(?:&p=([^&]*))?$/u.exec(url.hash);
    if (!match) return null;
    const id = DeploymentIdSchema.safeParse(decodeURIComponent(match[1]!));
    if (!id.success) return null;
    const rawProvider = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
    const provider = AccountSignInProviderSchema.safeParse(rawProvider);
    return {
      kind: "open",
      deploymentId: id.data,
      ...(provider.success ? { signInProvider: provider.data } : {}),
    };
  } catch {
    return null;
  }
}

/** A first-run destination supplies no route or authority. */
export function parseMobileOpenDeepLink(value: string): {
  readonly deploymentId: DeploymentId;
  readonly signInProvider?: AccountSignInProvider;
} | null {
  if (!mobileRoute(value).startsWith("/open?") || value.includes("#")) return null;
  try {
    const url = new URL(value);
    if (url.host || url.username || url.password || url.pathname !== "/open") return null;
    const keys = [...url.searchParams.keys()];
    if (
      keys.length === 0 ||
      keys.length > 2 ||
      keys.some((key) => key !== "d" && key !== "p") ||
      url.searchParams.getAll("d").length !== 1 ||
      url.searchParams.getAll("p").length > 1
    ) {
      return null;
    }
    const id = DeploymentIdSchema.safeParse(url.searchParams.get("d"));
    if (!id.success) return null;
    const provider = AccountSignInProviderSchema.safeParse(url.searchParams.get("p"));
    return {
      deploymentId: id.data,
      ...(provider.success ? { signInProvider: provider.data } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * An ask outside any task, such as a connected agent's. The path keeps the name apps on API 80
 * read; one that names no ask opens the Home.
 */
export function buildMobileAskDeepLink(
  deploymentId: DeploymentId,
  requestId: RequestId | null = null,
): string {
  const link = `${mobileDeepLinkScheme}:/deployments/${DeploymentIdSchema.parse(deploymentId)}/needs-you`;
  return requestId === null ? link : `${link}?requestId=${RequestIdSchema.parse(requestId)}`;
}

export function parseMobileAskDeepLink(
  value: string,
): { readonly deploymentId: DeploymentId; readonly requestId?: RequestId } | null {
  if (!mobileRoute(value).startsWith("/deployments/")) return null;
  try {
    const url = new URL(value);
    const segments = url.pathname.split("/");
    const parameters = [...url.searchParams.keys()];
    if (
      url.host ||
      url.username ||
      url.password ||
      url.hash ||
      segments.length !== 4 ||
      segments[3] !== "needs-you" ||
      parameters.some((name) => name !== "requestId") ||
      parameters.length > 1
    )
      return null;
    const id = DeploymentIdSchema.safeParse(segments[2]);
    if (!id.success) return null;
    const asked = url.searchParams.get("requestId");
    if (asked === null) return { deploymentId: id.data };
    const requestId = RequestIdSchema.safeParse(asked);
    return requestId.success ? { deploymentId: id.data, requestId: requestId.data } : null;
  } catch {
    return null;
  }
}

export function buildMobileAgentDeepLink(
  deploymentId: DeploymentId,
  connectionId: AgentConnectionId,
): string {
  return `${mobileDeepLinkScheme}:/deployments/${DeploymentIdSchema.parse(deploymentId)}/agents/${AgentConnectionIdSchema.parse(connectionId)}`;
}

export function parseMobileAgentDeepLink(value: string) {
  const route = mobileRoute(value).split("/");
  if (route.length !== 5 || route[0] || route[1] !== "deployments" || route[3] !== "agents")
    return null;
  const deploymentId = DeploymentIdSchema.safeParse(route[2]);
  const connectionId = AgentConnectionIdSchema.safeParse(route[4]);
  return deploymentId.success && connectionId.success
    ? { deploymentId: deploymentId.data, connectionId: connectionId.data }
    : null;
}

export function buildMobileDevicesDeepLink(deploymentId: DeploymentId): string {
  return `${mobileDeepLinkScheme}:/deployments/${DeploymentIdSchema.parse(deploymentId)}/devices`;
}

export function parseMobileDevicesDeepLink(
  value: string,
): { readonly deploymentId: DeploymentId } | null {
  if (!mobileRoute(value).startsWith("/deployments/")) return null;
  try {
    const url = new URL(value);
    const segments = url.pathname.split("/");
    if (
      url.host ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      segments.length !== 4 ||
      segments[3] !== "devices"
    )
      return null;
    const id = DeploymentIdSchema.safeParse(segments[2]);
    return id.success ? { deploymentId: id.data } : null;
  } catch {
    return null;
  }
}

export interface MobileTabDeepLink {
  readonly deploymentId: DeploymentId;
  readonly tabId: TabId;
}
export function buildMobileTabDeepLink(link: MobileTabDeepLink): string {
  return `${mobileDeepLinkScheme}:/deployments/${DeploymentIdSchema.parse(link.deploymentId)}/tabs/${encodeURIComponent(TabIdSchema.parse(link.tabId))}`;
}
export function parseMobileTabDeepLink(value: string): MobileTabDeepLink | null {
  const match = /^\/deployments\/([^/?#]+)\/tabs\/([^/?#]+)$/u.exec(mobileRoute(value));
  if (!match) return null;
  try {
    const deploymentId = DeploymentIdSchema.safeParse(match[1]);
    const decoded = decodeURIComponent(match[2]!);
    const tabId = TabIdSchema.safeParse(decoded);
    return deploymentId.success && tabId.success && encodeURIComponent(decoded) === match[2]
      ? { deploymentId: deploymentId.data, tabId: tabId.data }
      : null;
  } catch {
    return null;
  }
}
