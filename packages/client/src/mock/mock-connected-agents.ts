import {
  AgentConnectionIdSchema,
  chatGrantShape,
  BrowserProfileIdSchema,
  DeviceIdSchema,
  RunIdSchema,
  UserIdSchema,
  type AgentGrant,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { AgentConnectionIdentityAtConsent } from "@opensteer/control-plane-protocol";
import type {
  ApprovedComputerApp,
  AgentConnection,
  AgentConnectionConsent,
  AgentConnectionSignInStatus,
  AgentConnectionIdentityPresentation,
} from "@opensteer/protocol";
import { channelProviderCatalog, type ChannelDashboard } from "@opensteer/channel-core";

/**
 * Connected agents a preview opens on (`?mock-agents`): one per state the list and an
 * agent's page show, and a consent waiting at `/mcp-authorization?request=` the scene's
 * `requestId`. `?mock-agents=expired` holds no consent, so its page says it expired.
 * Other scenes change who asks: `verified` (a verified platform), `pair` (a verified pairing),
 * `local` (an app on this computer), `long` (long names) and
 * `changed` (verified when read, no longer by the time the person allows it). `chats` adds
 * chats in each state a person can see (live, paused by the person on Slack and on iMessage,
 * paused because its account needs attention, ended), with the Messaging accounts they speak
 * through; `chats-empty` has those accounts and no chat yet; `chats-unreadable` is `chats` on a
 * Home whose Messaging accounts and connected agents can't be read, as when it is unreachable.
 * `covering` adds agents whose grants cover whole devices of the mock Home
 * (`mockCoveringDevices`): everything on the Mac mini beside a profile it also names, all apps on
 * the MacBook Pro and its Guest browser, and everything on a device since removed.
 */
export const mockConnectedAgentScenes = [
  "seeded",
  "expired",
  "verified",
  "pair",
  "local",
  "long",
  "changed",
  "chats",
  "chats-empty",
  "chats-unreadable",
  "covering",
] as const;
export type MockConnectedAgentScene = (typeof mockConnectedAgentScenes)[number];

export const mockConsentRequestId = "mockconsentrequest0000000000000000000000000";
const mockUserId = UserIdSchema.parse("usr_0192f4a1-0000-4000-8000-000000000001");
const shoppingProfile = BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000003");

/** The mock Home's devices a `covering` scene's grants name (`mock-host-client`'s machines). */
export const mockCoveringDevices = {
  macMini: DeviceIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
  macBook: DeviceIdSchema.parse("rnr_33333333-3333-4333-8333-333333333333"),
  removed: DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000de"),
} as const;
const day = 24 * 60 * 60_000;

const warning = "Only allow this if you started it yourself.";
const recordedAt = "2026-11-03T10:00:00.000Z";

/** What a Home records and says about who asked, as its consent read and list carry it. */
type MockIdentity = {
  readonly identityAtConsent: AgentConnectionIdentityAtConsent;
  readonly identity: AgentConnectionIdentityPresentation;
};
function verifiedOrigin(id: string, name: string, origin: string): MockIdentity {
  return {
    identityAtConsent: {
      kind: "verified",
      origin,
      directoryId: id,
      displayName: name,
      directoryRevision: 3,
      recordedAt,
    },
    identity: {
      evidenceKind: "verified",
      verified: true,
      selfAsserted: false,
      heading: name,
      detail: origin,
      origins: [{ role: "verified", label: name, origin }],
      warning,
    },
  };
}
function selfNamed(
  clientName: string,
  redirectOrigin: string | null,
  isLoopback: boolean,
): MockIdentity {
  return {
    identityAtConsent: {
      kind: "unverified",
      redirectOrigin,
      isLoopback,
      clientName,
      directoryRevision: 3,
      recordedAt,
    },
    identity: {
      evidenceKind: "unverified",
      verified: false,
      selfAsserted: true,
      heading: clientName,
      detail: isLoopback || !redirectOrigin ? "an app on this computer" : redirectOrigin,
      origins:
        isLoopback || !redirectOrigin
          ? []
          : [{ role: "redirect", label: clientName, origin: redirectOrigin }],
      warning,
    },
  };
}
const verifiedAgentPay: MockIdentity = verifiedOrigin(
  "agentpay",
  "AgentPay",
  "https://agentpay.example",
);

/** The id of the preview's nth connected agent, as `mockConnectedAgents` names it. */
export function mockConnectionId(n: number) {
  return AgentConnectionIdSchema.parse(
    `mcn_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  );
}

function agent(input: {
  readonly n: number;
  /** What the Home said about who asked; none for an older Home. */
  readonly who?: MockIdentity;
  readonly label: string;
  readonly clientName?: string;
  readonly origin: string;
  readonly accessMode: ThreadAccessMode;
  readonly grant: AgentGrant;
  readonly state?: AgentConnection["state"];
  readonly uncertain?: boolean;
  readonly lastUsedMinutes?: number;
  readonly now: Date;
}): AgentConnection {
  const now = input.now.getTime();
  return {
    id: mockConnectionId(input.n),
    userId: mockUserId,
    label: input.label,
    clientName: input.clientName ?? input.label,
    accessMode: input.accessMode,
    grant: input.grant,
    grantRevision: 1,
    consentVersion: 2,
    client: { fingerprint: null, redirectOrigin: input.origin },
    ...input.who,
    state: input.state ?? "active",
    lastActionUncertain: input.uncertain ?? false,
    revokedAt:
      input.state === "stopping" || input.state === "stopped"
        ? new Date(now - 40 * 60_000).toISOString()
        : null,
    stoppedAt: null,
    createdAt: new Date(now - 17 * day).toISOString(),
    lastUsedAt:
      input.lastUsedMinutes === undefined
        ? null
        : new Date(now - input.lastUsedMinutes * 60_000).toISOString(),
    expiresAt: new Date(now + (input.state === "expired" ? -2 : 13) * day).toISOString(),
  };
}

export function mockAccessConnections(now: Date, calendarId: string) {
  const deviceId = mockCoveringDevices.macMini;
  return [
    agent({
      n: 91,
      label: "Claude Code",
      origin: "https://claude.example",
      now,
      accessMode: "approval-required",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "device-apps", deviceId },
          { kind: "guest-browser", deviceId },
          {
            kind: "plugin",
            target: { kind: "device-account", integrationConnectionId: calendarId },
            access: "read-write",
          },
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: "plg_github" },
            accounts: [{ accountId: "acc_tim", access: "read" }],
            access: "read",
          },
        ],
      },
    }),
    agent({
      n: 92,
      label: "Codex",
      origin: "https://codex.example",
      now,
      accessMode: "full-access",
      grant: { scope: "everything" },
    }),
  ];
}

/** Who a mock agent is, as a Home records and presents it, for fixtures elsewhere. */
export const mockAgentIdentity = { verifiedOrigin, selfNamed } as const;

const slackAccount = "cha_00000000-0000-4000-8000-0000000000c1";
const slackChannel = "con_00000000-0000-4000-8000-0000000000c1";
const messagesAccount = "cha_00000000-0000-4000-8000-0000000000c2";
const messagesChannel = "con_00000000-0000-4000-8000-0000000000c2";
const pagerAccount = "cha_00000000-0000-4000-8000-0000000000c3";
const pagerChannel = "con_00000000-0000-4000-8000-0000000000c3";

/** The Messaging accounts the mock chats speak through, as `channels.get` lists them. */
function mockChannels(now: Date): ChannelDashboard {
  const at = new Date(now.getTime() - 20 * day).toISOString();
  const channel = (
    id: string,
    provider: "slack" | "imessage",
    displayName: string,
    status: "connected" | "paused" | "needs-attention",
    statusDetail: string | null = null,
  ) => ({
    capabilities: [],
    connectionMethod: provider === "imessage" ? ("computer" as const) : ("api-key" as const),
    createdAt: at,
    displayName,
    externalIdentityId: null,
    externalTenantId: null,
    id: id as never,
    ownerUserId: mockUserId,
    provider,
    status,
    statusDetail,
    statusReason: status === "needs-attention" ? ("credentials" as const) : null,
    transportKind: provider === "imessage" ? ("computer" as const) : ("socket" as const),
    updatedAt: at,
  });
  const account = (
    id: string,
    connectionId: string,
    provider: "slack" | "imessage",
    displayName: string,
    status: "connected" | "paused" | "needs-attention",
  ) => ({
    connectionId: connectionId as never,
    createdAt: at,
    displayName,
    externalAccountId: `T-${id.slice(-2)}`,
    handle: null,
    id: id as never,
    metadata: {},
    provider,
    routingMode: "dedicated" as const,
    status,
    updatedAt: at,
  });
  return {
    accounts: [
      account(slackAccount, slackChannel, "slack", "Workshop", "connected"),
      account(messagesAccount, messagesChannel, "imessage", "tim@example.com", "paused"),
      account(pagerAccount, pagerChannel, "slack", "On-call", "needs-attention"),
    ],
    connections: [
      // Each account is its connection's, as on a Home: the provider names the same tenant.
      {
        ...channel(slackChannel, "slack", "Workshop", "connected"),
        externalTenantId: `T-${slackAccount.slice(-2)}`,
      },
      channel(messagesChannel, "imessage", "Messages on Studio Mac", "paused"),
      {
        ...channel(
          pagerChannel,
          "slack",
          "On-call",
          "needs-attention",
          "Slack says the token was revoked.",
        ),
        externalTenantId: `T-${pagerAccount.slice(-2)}`,
      },
    ],
    deliveriesNeedingAttention: 0,
    me: [
      { accountId: slackAccount as never, displayName: "Tim", externalUserId: "U-TIM" },
      {
        accountId: messagesAccount as never,
        displayName: "+1 415 555 0100",
        externalUserId: "+14155550100",
      },
    ],
    providers: [...channelProviderCatalog],
  };
}

/** A chat's grant shape as the Home sends it (core's one rule). */
export function wireGrantShape(senders: "owner" | "anyone") {
  const shape = chatGrantShape(senders);
  return { ...shape, resources: [...shape.resources] };
}

/** Chats in each state a person can see, each a connection with a grant like any agent. */
function mockChats(now: Date): readonly AgentConnection[] {
  const tasksOnly: AgentGrant = { scope: "selected", tasks: true, resources: [] };
  const chat = (input: {
    readonly n: number;
    readonly label: string;
    readonly provider: string;
    readonly accountId: string;
    readonly accountName: string;
    readonly accountHandle?: string;
    readonly channelConnectionId: string;
    readonly conversation?: { readonly id: string; readonly name: string };
    readonly senders: "owner" | "anyone";
    readonly me?: { readonly displayName: string; readonly externalUserId: string } | null;
    readonly state: NonNullable<AgentConnection["state"]>;
    readonly bridge?: Partial<NonNullable<AgentConnection["bridge"]>>;
  }): AgentConnection => ({
    ...agent({
      n: input.n,
      label: input.label,
      origin: "",
      accessMode: "approval-required",
      grant: tasksOnly,
      state: input.state,
      lastUsedMinutes: 25,
      now,
    }),
    id: AgentConnectionIdSchema.parse(`mcn_00000000-0000-4000-8000-0000000000c${input.n}`),
    clientName: input.provider,
    client: { fingerprint: null, redirectOrigin: null },
    expiresAt: null,
    bridge: {
      accountId: input.accountId,
      provider: input.provider,
      conversationId: input.conversation?.id ?? null,
      senders: input.senders,
      grantShape: wireGrantShape(input.senders),
      accountName: input.accountName,
      ...(input.accountHandle ? { accountHandle: input.accountHandle } : {}),
      conversationName: input.conversation?.name ?? null,
      channelConnectionId: input.channelConnectionId,
      me: input.me ?? null,
      unknownReplies: 0,
      tasks: [],
      ...input.bridge,
    },
  });
  const tim = { displayName: "Tim", externalUserId: "U-TIM" };
  return [
    chat({
      n: 1,
      label: "Slack",
      provider: "Slack",
      accountId: slackAccount,
      accountName: "Workshop",
      channelConnectionId: slackChannel,
      senders: "owner",
      me: tim,
      state: "active",
      bridge: {
        tasks: [
          {
            id: "thr_00000000-0000-4000-8000-0000000000c1",
            title: "Summarize my week",
            running: true,
            runId: RunIdSchema.parse("run_00000000-0000-4000-8000-0000000000c1"),
          },
          {
            id: "thr_00000000-0000-4000-8000-0000000000c2",
            title: "Book the dentist",
            running: false,
            runId: null,
          },
        ],
      },
    }),
    chat({
      n: 2,
      label: "Slack · #team",
      provider: "Slack",
      accountId: slackAccount,
      accountName: "Workshop",
      channelConnectionId: slackChannel,
      conversation: { id: "C-TEAM", name: "#team" },
      senders: "anyone",
      // The Home sends who is you on the account, whoever may speak in the chat.
      me: tim,
      // Its account, Workshop, is connected: so is the chat.
      state: "active",
    }),
    chat({
      n: 3,
      label: "iMessage",
      provider: "iMessage",
      accountId: messagesAccount,
      accountName: "tim@example.com",
      accountHandle: "tim@example.com",
      channelConnectionId: messagesChannel,
      senders: "owner",
      me: { displayName: "+1 415 555 0100", externalUserId: "+14155550100" },
      state: "paused",
      bridge: { pausedBy: "you", pauseDetail: null, pausedMessages: "kept" },
    }),
    chat({
      n: 4,
      label: "Slack · On-call",
      provider: "Slack",
      accountId: pagerAccount,
      accountName: "On-call",
      channelConnectionId: pagerChannel,
      senders: "owner",
      // Nobody is linked as you on On-call yet, as its Messaging account says.
      me: null,
      state: "paused",
      bridge: {
        pausedBy: "needs-attention",
        pauseDetail: "Slack says the token was revoked.",
        pausedMessages: "lost",
        unknownReplies: 1,
      },
    }),
    chat({
      n: 5,
      label: "Slack · #standup",
      provider: "Slack",
      accountId: slackAccount,
      accountName: "Workshop",
      channelConnectionId: slackChannel,
      conversation: { id: "C-STANDUP", name: "#standup" },
      senders: "anyone",
      state: "stopped",
      bridge: { endedBy: "you" },
    }),
  ];
}

/** On-call's token was revoked: its provider no longer accepts what it holds. */
const mockChannelTokens = { [pagerChannel]: { botToken: "", appToken: "" } };

export function mockConnectedAgents(
  scene: MockConnectedAgentScene,
  now = new Date(),
): {
  readonly connections: readonly AgentConnection[];
  /** The Messaging accounts behind the scene's chats. */
  readonly channels?: ChannelDashboard;
  /** The tokens the scene's messaging connections hold, as their provider reads them. */
  readonly channelTokens?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly connectionConsent?: AgentConnectionConsent;
  /** Apps approved for agents beyond the mock computers' own. */
  readonly approvedComputerApps?: readonly ApprovedComputerApp[];
  readonly connectionConsentChange?: AgentConnectionConsent;
  /** The scene's Messaging accounts and connected agents can't be read. */
  readonly unreadable?: boolean;
} {
  const connections = [
    agent({
      n: 1,
      label: "Grok",
      origin: "https://grok.com",
      who: selfNamed("Grok", "https://grok.com", false),
      accessMode: "approval-required",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: shoppingProfile }],
      },
      lastUsedMinutes: 120,
      now,
    }),
    agent({
      n: 2,
      label: "Claude",
      origin: "https://claude.ai",
      who: verifiedOrigin("claude", "Claude", "https://claude.ai"),
      accessMode: "full-access",
      grant: { scope: "everything" },
      lastUsedMinutes: 3 * 24 * 60,
      now,
    }),
    agent({
      n: 3,
      label: "Trip planner",
      clientName: "TravelBot Agent",
      origin: "https://trips.example",
      who: selfNamed("TravelBot Agent", "https://trips.example", false),
      accessMode: "auto",
      grant: { scope: "selected", tasks: true, resources: [] },
      now,
    }),
    agent({
      n: 4,
      label: "Shop helper",
      origin: "https://shophelper.example",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      state: "stopping",
      uncertain: true,
      now,
    }),
    agent({
      n: 5,
      label: "Old notes agent",
      origin: "https://notes.example",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      state: "stopped",
      now,
    }),
    agent({
      n: 6,
      label: "Errand",
      origin: "https://agentpay.example",
      who: verifiedAgentPay,
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      lastUsedMinutes: 90,
      now,
    }),
    agent({
      n: 7,
      label: "Claude Code",
      origin: "http://127.0.0.1:53682",
      who: selfNamed("Claude Code", "http://127.0.0.1:53682", true),
      accessMode: "auto",
      grant: { scope: "selected", tasks: true, resources: [] },
      lastUsedMinutes: 30,
      now,
    }),
    agent({
      n: 8,
      label: "ChatGPT",
      origin: "https://chatgpt.com",
      who: verifiedOrigin("chatgpt", "ChatGPT", "https://chatgpt.com"),
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      lastUsedMinutes: 5 * 24 * 60,
      now,
    }),
    agent({
      n: 9,
      label: "Old search agent",
      origin: "https://search.example",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      state: "expired",
      now,
    }),
  ];
  if (scene === "expired") return { connections };
  // Agents whose grants cover whole devices, in several modes.
  const covering =
    scene !== "covering"
      ? null
      : [
          ...connections,
          agent({
            n: 10,
            label: "Home helper",
            origin: "https://helper.example",
            accessMode: "approval-required",
            grant: {
              scope: "selected",
              tasks: true,
              resources: [
                { kind: "browser-profile", profileId: shoppingProfile },
                { kind: "device", deviceId: mockCoveringDevices.macMini },
              ],
            },
            lastUsedMinutes: 15,
            now,
          }),
          agent({
            n: 11,
            label: "Design agent",
            origin: "https://design.example",
            accessMode: "auto",
            grant: {
              scope: "selected",
              tasks: false,
              resources: [
                { kind: "device-apps", deviceId: mockCoveringDevices.macBook },
                { kind: "guest-browser", deviceId: mockCoveringDevices.macBook },
              ],
            },
            lastUsedMinutes: 45,
            now,
          }),
          agent({
            n: 12,
            label: "Old desk agent",
            origin: "https://desk.example",
            accessMode: "full-access",
            grant: {
              scope: "selected",
              tasks: false,
              resources: [{ kind: "device", deviceId: mockCoveringDevices.removed }],
            },
            lastUsedMinutes: 6 * 24 * 60,
            now,
          }),
        ];
  // Chats are listed beside an ordinary connected agent, as on a real Home.
  if (scene === "chats")
    return {
      connections: [connections[1]!, ...mockChats(now)],
      channels: mockChannels(now),
      channelTokens: mockChannelTokens,
    };
  if (scene === "chats-empty") return { connections: [], channels: mockChannels(now) };
  if (scene === "chats-unreadable")
    return {
      connections: [connections[1]!, ...mockChats(now)],
      channels: mockChannels(now),
      channelTokens: mockChannelTokens,
      unreadable: true,
    };
  const longName = "Personal Shopping Concierge for Weekly Groceries and Household Errands";
  const who =
    scene === "verified" || scene === "changed"
      ? {
          clientName: "Claude",
          redirect: "https://claude.ai/api/mcp/auth_callback",
          ...verifiedOrigin("claude", "Claude", "https://claude.ai"),
        }
      : scene === "pair"
        ? {
            clientName: "Errand",
            redirect: "https://agentpay.example/oauth/callback",
            ...verifiedAgentPay,
          }
        : scene === "local"
          ? {
              clientName: "Claude Code",
              redirect: "http://127.0.0.1:53682/callback",
              ...selfNamed("Claude Code", "http://127.0.0.1:53682", true),
            }
          : scene === "long"
            ? {
                clientName: longName,
                redirect: "https://concierge-shopping-assistant.example/oauth/callback",
                ...selfNamed(longName, "https://concierge-shopping-assistant.example", false),
              }
            : {
                clientName: "Grok",
                redirect: "https://grok.com/oauth/callback",
                ...selfNamed("Grok", "https://grok.com", false),
              };
  const consent: AgentConnectionConsent = {
    requestId: mockConsentRequestId,
    clientName: who.clientName,
    redirectUri: who.redirect,
    identityAtConsent: who.identityAtConsent,
    identity: who.identity,
    resource: "http://127.0.0.1:4315/internal/v1/mcp",
    expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
  };
  if (scene === "changed") {
    const after = selfNamed("Claude", "https://claude.ai", false);
    return {
      connections,
      connectionConsent: { ...consent, verificationSnapshot: "a".repeat(64) },
      connectionConsentChange: {
        ...consent,
        ...after,
        verificationSnapshot: "b".repeat(64),
      },
    };
  }
  if (covering)
    return {
      connections: covering,
      connectionConsent: consent,
      approvedComputerApps: mockCoveringApps,
    };
  return { connections, connectionConsent: consent };
}

/**
 * The apps a `covering` scene's MacBook Pro has approved for agents: more than its list shows at
 * once, so it offers a search.
 */
const mockCoveringApps: readonly ApprovedComputerApp[] = [
  ["Xcode", "com.apple.dt.Xcode", "59GAB85EFG"],
  ["Notes", "com.apple.Notes", null],
  ["Mail", "com.apple.mail", null],
  ["Messages", "com.apple.MobileSMS", null],
  ["Calendar", "com.apple.iCal", null],
  ["Slack", "com.tinyspeck.slackmacgap", "BQR82RBBHL"],
  ["Figma", "com.figma.Desktop", "T8RA8NE3B7"],
  ["Linear", "com.linear", "7VZ7TZSY96"],
  ["Notion", "notion.id", "LBQJ96FQ8D"],
  ["Preview", "com.apple.Preview", null],
  ["Finder", "com.apple.finder", null],
].map(([name, bundleId, teamId], index): ApprovedComputerApp => ({
  connectionId: `con_00000000-0000-4000-8000-0000000a${String(index).padStart(4, "0")}`,
  machineId: mockCoveringDevices.macBook,
  target: { kind: "app", app: { bundleId: bundleId!, displayName: name!, teamId: teamId ?? null } },
  name: name!,
  iconPng: null,
}));

/**
 * The page that started a sign-in, reading `/oauth/mcp/status` from the preview as from a Home:
 * its code while it waits, where to finish once answered; a held read (`wait=1`) returns when the
 * person answers on any device, or the read is aborted.
 */
export function mockSignInStatusFetch(client: {
  signInStatus(requestId: string): AgentConnectionSignInStatus;
  subscribeConnectionsChanged(listener: () => void): () => void;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const requestId = url.searchParams.get("request") ?? "";
    if (url.searchParams.get("wait") === "1" && client.signInStatus(requestId).status === "waiting")
      await new Promise<void>((resolve, reject) => {
        const signal = init?.signal;
        const done = () => {
          stop();
          signal?.removeEventListener("abort", aborted);
          resolve();
        };
        const aborted = () => {
          stop();
          reject(signal?.reason);
        };
        const stop = client.subscribeConnectionsChanged(done);
        signal?.addEventListener("abort", aborted, { once: true });
      });
    return new Response(JSON.stringify(client.signInStatus(requestId)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}
