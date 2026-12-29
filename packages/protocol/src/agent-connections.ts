import { z } from "zod";
import { AgentConnectionIdentityAtConsentViewSchema } from "@opensteer/control-plane-protocol";
import {
  AgentConnectionIdSchema,
  AgentGrantViewSchema,
  AppIdSchema,
  AgentOperationEndingSchema,
  AgentOperationViewSchema,
  RunIdSchema,
  ThreadIdSchema,
  ThreadAccessModeSchema,
  UserIdSchema,
  DeploymentIdSchema,
} from "@opensteer/core";

/** The Host's public MCP resource path; an agent adds the Host's origin plus this path. */
export const agentConnectionMcpPath = "/mcp";
/** Runners' internal MCP path; still accepted as a legacy alias for connected agents. */
export const agentConnectionLegacyMcpPath = "/internal/v1/mcp";
export const AgentConnectionRouteSchema = z.enum(["local", "remote"]);
export type AgentConnectionRoute = z.infer<typeof AgentConnectionRouteSchema>;
/** Logical MCP resource identifiers bound by route kind, not a literal origin string. */
export const agentConnectionResource = {
  local: "opensteer:mcp/local",
  remote: "opensteer:mcp/remote",
  any: "opensteer:mcp/any",
} as const;
export type AgentConnectionResource =
  (typeof agentConnectionResource)[keyof typeof agentConnectionResource];
export const AgentConnectionCredentialSchema = z.enum(["oauth", "token"]);
export type AgentConnectionCredential = z.infer<typeof AgentConnectionCredentialSchema>;

/**
 * Where a connection stands. `revoked` holds from the moment authority ends;
 * `stopping` while handed-off work in its lineage has not yet confirmed it
 * ended; `stopped` once every one of them has. `paused` is a chat whose account
 * is paused: it holds what it receives and makes until it is back.
 */
export const AgentConnectionStateSchema = z.enum([
  "active",
  "paused",
  "expired",
  "revoked",
  "stopping",
  "stopped",
]);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

/**
 * How the Home words who asked, from what it could prove at consent: verified by the origin it is
 * reached at, or the name the client gave itself.
 */
export const AgentConnectionIdentityPresentationSchema = z.object({
  evidenceKind: z.enum(["verified", "unverified"]),
  verified: z.boolean(),
  selfAsserted: z.boolean(),
  heading: z.string().min(1).max(300),
  detail: z.string().max(500),
  origins: z
    .array(
      z.object({
        role: z.enum(["verified", "redirect"]),
        label: z.string().min(1).max(200),
        origin: z.string().max(2048),
      }),
    )
    .max(4),
  warning: z.string().max(200),
});
export type AgentConnectionIdentityPresentation = z.infer<
  typeof AgentConnectionIdentityPresentationSchema
>;

/** Who may message a bridge: the person's linked account only, or anyone in its one conversation. */
export const BridgeSendersSchema = z.enum(["owner", "anyone"]);
export type BridgeSenders = z.infer<typeof BridgeSendersSchema>;
/** Why a chat ended, in the person's terms. */
export const ChatEndedBySchema = z.enum(["you", "account", "computer"]);
export type ChatEndedBy = z.infer<typeof ChatEndedBySchema>;
export const AgentConnectionBridgeSchema = z.object({
  accountId: z.string().min(1).max(255),
  /** What the provider is called ("Slack", "iMessage"). */
  provider: z.string().min(1).max(100),
  conversationId: z.string().min(1).max(512).nullable(),
  senders: BridgeSendersSchema,
  /**
   * What its grant may contain (core's `chatGrantShape`): whether everything may be chosen,
   * which kinds of resource, and that Tasks is required. A screen offers only this.
   */
  grantShape: z
    .object({
      everything: z.boolean(),
      resources: z.array(z.string().min(1).max(64)).max(16),
      tasks: z.literal("required"),
    })
    .optional(),
  /** The chat account it speaks through, by its display name: the Slack workspace's name. */
  accountName: z.string().min(1).max(160).optional(),
  /** The account's handle, where it has one (the Mac's iMessage address): an address, not a name. */
  accountHandle: z.string().min(1).max(160).optional(),
  /** The channel's name, for a chat in one channel; null for direct messages. */
  conversationName: z.string().min(1).max(160).nullable().optional(),
  /** The chat account's channel connection, which pausing and resuming act on. */
  channelConnectionId: z.string().min(1).max(255).optional(),
  /** Who "me" is on the account: the one identity linked to the person, or null. */
  me: z
    .object({
      displayName: z.string().min(1).max(160),
      externalUserId: z.string().min(1).max(512),
    })
    .nullable()
    .optional(),
  /** Why a paused chat is paused: the person paused it, or its account needs attention. */
  // A value from a newer Home reads as not said, never as a list that can't be read.
  pausedBy: z.enum(["you", "needs-attention"]).optional().catch(undefined),
  /** What the account needs, when it needs attention, as the account reports it. */
  pauseDetail: z.string().max(500).nullable().optional(),
  /**
   * What happens to a message sent to a paused chat: `kept`, it arrives when the chat is back
   * (one more than an hour old is answered that it came too late); `lost`, it is not delivered.
   */
  pausedMessages: z.enum(["kept", "lost"]).optional().catch(undefined),
  /** Why an ended chat ended; a cause from a newer Home reads as not said. */
  endedBy: ChatEndedBySchema.optional().catch(undefined),
  /** Replies whose delivery is not known: they may have been sent, and are never sent again. */
  unknownReplies: z.number().int().nonnegative().optional(),
  /** Its most recent tasks, newest first: its recent work, and what Stop can stop. */
  tasks: z
    .array(
      z.object({
        id: z.string().min(1).max(255),
        title: z.string().max(500),
        running: z.boolean(),
        /** The Run it is doing, which Stop interrupts; null when it runs none. */
        runId: RunIdSchema.nullable(),
      }),
    )
    .max(5)
    .optional(),
});
export type AgentConnectionBridge = z.infer<typeof AgentConnectionBridgeSchema>;

export const AgentConnectionSchema = z.object({
  id: AgentConnectionIdSchema,
  userId: UserIdSchema,
  label: z.string().min(1).max(120),
  /** Self-asserted by the client; shown as what it says it is. */
  clientName: z.string().min(1).max(100),
  accessMode: ThreadAccessModeSchema,
  grant: AgentGrantViewSchema,
  grantRevision: z.number().int().min(1),
  consentVersion: z.number().int().min(1).optional(),
  /** What the Home can prove about the client: its registration and the consented redirect. */
  client: z
    .object({
      fingerprint: z.string().max(128).nullable(),
      redirectOrigin: z.string().max(2048).nullable(),
    })
    .optional(),
  /**
   * Where it stands. A state from a newer Home is kept as it was said, so the row reads as
   * unknown (`connectedAgentPhase`), never as active or ended, and the rest of the list still
   * reads.
   */
  state: z.union([AgentConnectionStateSchema, z.string().min(1).max(64)]),
  /** Contact was lost with work in its lineage mid-effect while it was being stopped. */
  lastActionUncertain: z.boolean().optional(),
  /** What to check: the Device, the task or tool, and when contact was lost. */
  lastActionUncertainDetail: z
    .object({
      at: z.iso.datetime({ offset: true }),
      device: z.string().max(255).nullable(),
      task: z.string().max(500).nullable(),
      taskId: z.string().max(255).nullable(),
      tool: z.string().max(100).nullable(),
      reason: z.string().max(255).nullable(),
      /**
       * Why that action ended without a confirmed outcome, where the Home knows it (the person's
       * Stop or Disconnect, an expiry, a changed access, a closed tab); lost contact only when
       * it is `contact-lost`, or absent for work that keeps no such cause.
       */
      ending: AgentOperationEndingSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  revokedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /**
   * When the person pressed Stop: every call it makes is refused until they press Resume. Null
   * while it may work. Not a `state`: a stopped agent is still connected, with its grant.
   */
  stoppedAt: z.iso.datetime({ offset: true }).nullable(),
  /** Work covered by this Stop still lacks evidence that it ended. Absent on older Homes. */
  stopPending: z.boolean().optional(),
  /**
   * Who ended a connected agent: the person, or the Home when one of its refresh tokens was used
   * twice (someone else held a copy). A cause from a newer Home reads as not said.
   */
  revokedCause: z.enum(["person", "token-reuse"]).optional().catch(undefined),
  /** What the Home could prove about who asked, recorded at consent; null before it was kept. */
  identityAtConsent: AgentConnectionIdentityAtConsentViewSchema.nullable().optional(),
  verificationWithdrawnAt: z.iso.datetime({ offset: true }).optional(),
  identity: AgentConnectionIdentityPresentationSchema.optional(),

  /** How this connected agent authenticates over MCP. */
  credential: AgentConnectionCredentialSchema.optional(),
  plugin: z
    .object({
      pluginId: AppIdSchema,
      version: z.number().int().positive(),
      parentConnectionId: AgentConnectionIdSchema.nullable(),
    })
    .optional(),
  /**
   * Present when this connection is a messaging bridge: reached through a chat, not over MCP.
   * A bridge covers direct messages (`conversationId` null) or one named channel or group.
   */
  bridge: AgentConnectionBridgeSchema.optional(),

  createdAt: z.iso.datetime({ offset: true }),
  /** When the agent finished signing in; absent for a chat. */
  connectedAt: z.iso.datetime({ offset: true }).optional(),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  /**
   * Null when it does not expire: a bridge ends only when it is disconnected. A connected agent's
   * is its idle deadline, 90 days after it was last used, moved forward as it keeps working.
   */
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AgentConnection = z.infer<typeof AgentConnectionSchema>;
/** A connection as the person's roster lists it (`connections.list`). */
export const AgentConnectionListingSchema = AgentConnectionSchema.extend({
  /**
   * Its newest direct operation, for the roster's line about it (`connections.activity` holds the
   * rest); null when it has made none.
   */
  latestOperation: AgentOperationViewSchema.nullable(),
  stoppedWork: z
    .object({ tasks: z.number().int().nonnegative(), automations: z.boolean() })
    .optional()
    .catch(undefined),
  /** Work covered by this agent's Stop, including tasks its plugins started. */
  tasks: z.array(z.object({ id: ThreadIdSchema, title: z.string() })).optional(),
});
export type AgentConnectionListing = z.infer<typeof AgentConnectionListingSchema>;
export const AgentConnectionConsentSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  clientName: z.string().min(1).max(100),
  redirectUri: z.url(),
  resource: z.url(),
  expiresAt: z.iso.datetime({ offset: true }),
  identityAtConsent: AgentConnectionIdentityAtConsentViewSchema.optional(),
  verificationSnapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  identity: AgentConnectionIdentityPresentationSchema.optional(),
});
export type AgentConnectionConsent = z.infer<typeof AgentConnectionConsentSchema>;
/**
 * A sign-in waiting for the person, as every one of their apps lists it: what its consent carries,
 * when it arrived, and whether it is the one they just chose to connect. Never its code.
 */
export const AgentConnectionPendingSignInSchema = AgentConnectionConsentSchema.pick({
  requestId: true,
  clientName: true,
  redirectUri: true,
  resource: true,
  expiresAt: true,
  identityAtConsent: true,
  verificationSnapshot: true,
  identity: true,
}).extend({
  createdAt: z.iso.datetime({ offset: true }),
  /**
   * The person chose to connect this agent (`connection.intent.create`), its identity is verified
   * by the agent directory as that agent, and it is the only sign-in for that agent since. Computed
   * when read; it never approves anything and never replaces the code.
   */
  expected: z.boolean(),
});
export type AgentConnectionPendingSignIn = z.infer<typeof AgentConnectionPendingSignInSchema>;

/** Why a consent read or answer is refused (`OpensteerError.reason`). */
export const agentConnectionConsentRefusals = {
  answered: "consent-answered",
  expired: "consent-expired",
  verificationChanged: "consent-verification-changed",
  /** An approval needs the code shown where the sign-in started. */
  codeRequired: "consent-code-required",
  /** The code did not match; five wrong codes end the sign-in. */
  codeMismatch: "consent-code-mismatch",
} as const;

/** A sign-in's code: six digits, shown only on the page that started it. */
export const AgentConnectionSignInCodeSchema = z.string().regex(/^\d{6}$/u);

/**
 * Where the page that started a sign-in reads it, on the Host's OAuth path, with the cookie that
 * page was given; without it every request reads like an expired one. `wait=1` holds the request
 * until the person answers or a short while passes.
 */
export const agentConnectionSignInStatusPath = "/oauth/mcp/status";
export const AgentConnectionSignInStatusSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("waiting"),
    code: AgentConnectionSignInCodeSchema,
    expiresAt: z.iso.datetime({ offset: true }),
  }),
  /** Answered on any device: the page finishes the sign-in at `completionPath`. */
  z.object({ status: z.literal("decided"), completionPath: z.string().startsWith("/oauth/mcp/") }),
  /** Unknown, expired, ended by wrong codes, finished, or not this browser's. */
  z.object({ status: z.literal("expired") }),
]);
export type AgentConnectionSignInStatus = z.infer<typeof AgentConnectionSignInStatusSchema>;

/** Shown beside the browser choice on settings and approval cards. */
export const browserProfileAccessWarning = "It can use and copy every sign-in in this browser.";
export const selectedBrowsersAccessWarning = "It can use and copy every sign-in in these browsers.";
export const computerBrowsersAccessWarning =
  "It can use and copy every sign-in in browsers you share on this computer, now and later.";
export const allBrowsersAccessWarning =
  "It can use and copy every sign-in in browsers you share, now and later.";

export const agentConnectionVerificationChangedMessage =
  "This agent’s verification changed. Review it again.";

export const AgentConnectionAuthorizationTargetSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type AgentConnectionAuthorizationTarget = z.infer<
  typeof AgentConnectionAuthorizationTargetSchema
>;
export function agentConnectionDeepLink(
  applicationId: string,
  target: AgentConnectionAuthorizationTarget,
): string {
  const parsed = AgentConnectionAuthorizationTargetSchema.parse(target);
  return `${applicationId}:/mcp-authorization?${new URLSearchParams(parsed)}`;
}
export function parseAgentConnectionDeepLink(
  value: string,
  applicationId: string,
): AgentConnectionAuthorizationTarget | null {
  try {
    if (value.includes("#")) return null;
    const url = new URL(value);
    if (
      url.protocol !== `${applicationId}:` ||
      url.host ||
      url.hash ||
      url.pathname !== "/mcp-authorization" ||
      url.searchParams.size !== 2
    )
      return null;
    const target = AgentConnectionAuthorizationTargetSchema.safeParse(
      Object.fromEntries(url.searchParams),
    );
    return target.success ? target.data : null;
  } catch {
    return null;
  }
}

export const AgentConnectionAttemptReasonSchema = z.enum([
  "no-credential",
  "rejected-credential",
  "other-credential",
]);
export type AgentConnectionAttemptReason = z.infer<typeof AgentConnectionAttemptReasonSchema>;

/** A recent failed MCP attempt recorded in Host memory for Connect setup diagnostics. */
export const AgentConnectionAttemptSchema = z.object({
  id: z.string().min(1).max(64),
  at: z.iso.datetime({ offset: true }),
  route: AgentConnectionRouteSchema,
  reason: AgentConnectionAttemptReasonSchema,
  /** Allowlisted guide id guessed from User-Agent, or null; never raw outside text. */
  agent: z.string().min(1).max(64).nullable(),
  signInStartedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AgentConnectionAttempt = z.infer<typeof AgentConnectionAttemptSchema>;

/** The name in the person's list and in a notice about this connection. */
export function connectedAgentDisplayName(
  connection: Pick<AgentConnection, "label" | "clientName">,
  verifiedHeading: string | null,
): string {
  return verifiedHeading ?? (connection.label.trim() || connection.clientName.trim());
}
