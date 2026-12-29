import { AgentConnectionIdSchema, UserIdSchema, type AgentGrant } from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import { hostApi, type AgentConnection } from "@opensteer/protocol";
import { agentBrowserRoom } from "../test-support/agent-consent-cases.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { describe, expect, it } from "vitest";
import { accessModeOptions, connectionAccessModeOptions } from "./access-modes.js";
import { agentClaim } from "./agent-identity.js";
import { chatFacts, chatTasksNow, messagingAccountView } from "./chat-view.js";
import { isolatedPlainSentence, plainSentence, type SentencePart } from "./sentence-parts.js";
import { agentBrowserOptions, startingAgentDraft } from "./connected-agent-options.js";
import {
  connectedAgentDetail,
  connectedAgentPhase,
  connectedAgentRow,
  connectedAgentIdentity,
  connectedAgentsView,
  draftChoosesSomething,
  draftFromGrant,
  draftSharedProfiles,
  grantFromDraft,
  grantSummary,
  sameGrant,
  shownDraft,
  toggleDraftResource,
  taskOriginLabels,
  type AgentGrantDraft,
} from "./connected-agent-view.js";
import {
  agentWords,
  anyoneChatModeDescriptions,
  connectionModeDescriptions,
  ownerChatModeDescriptions,
} from "./connected-agents-copy.js";

it("distinguishes empty activity from an empty list of chat tasks", () => {
  expect(agentWords("agent.activity.empty")).toBe(
    "It hasn’t used any of your browsers, devices or plugins yet.",
  );
  expect(agentWords("chat.tasks.empty")).toBe("Nothing yet.");
});

const now = new Date("2026-11-19T12:00:00Z");
const profile = "bpr_00000000-0000-4000-8000-000000000003";
const names = { profiles: [{ id: profile, name: "Shopping" }] };
const device = "dev_00000000-0000-4000-8000-0000000000d1";

/** A connection as the Home lists it; `id` in the patch is the connection's own, as written. */
function connection(
  patch: Partial<Omit<AgentConnection, "id">> & { readonly id?: string } = {},
): AgentConnection {
  const { id = "mcn_00000000-0000-4000-8000-000000000001", ...rest } = patch;
  return {
    id: AgentConnectionIdSchema.parse(id),
    userId: UserIdSchema.parse("usr_0192f4a1-0000-4000-8000-000000000001"),
    label: "Grok",
    clientName: "Grok",
    accessMode: "approval-required",
    grant: {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "browser-profile", profileId: profile as never }],
    },
    grantRevision: 3,
    client: { fingerprint: null, redirectOrigin: "https://grok.com" },
    state: "active",
    lastActionUncertain: false,
    revokedAt: null,
    stoppedAt: null,
    createdAt: "2026-11-02T10:00:00Z",
    lastUsedAt: "2026-11-19T10:00:00Z",
    expiresAt: "2026-12-02T10:00:00Z",
    ...rest,
  };
}

it("names a task's held connected agent and leaves bridges, ended agents and unknown IDs unresolved", () => {
  const { connections } = mockConnectedAgents("seeded", now);
  const verified = connections.find(({ label }) => label === "ChatGPT")!;
  const declared = connection({ label: "Opensteer" });
  const blank = connection({
    id: "mcn_00000000-0000-4000-8000-0000000000ae",
    label: " \t ",
    clientName: "Research helper",
  });
  const bridge = mockConnectedAgents("chats", now).connections.find(({ bridge }) => bridge)!;
  const revoked = connection({
    id: "mcn_00000000-0000-4000-8000-0000000000af",
    state: "stopped",
  });
  const labels = taskOriginLabels([verified, declared, blank, bridge, revoked], new Set(), now);
  expect(isolatedPlainSentence(labels.get(verified.id)!)).toBe("started by ChatGPT");
  expect(isolatedPlainSentence(labels.get(declared.id)!)).toBe(
    "started by “\u2068Opensteer\u2069”",
  );
  expect(isolatedPlainSentence(labels.get(blank.id)!)).toBe(
    "started by “\u2068Research helper\u2069”",
  );
  expect(labels.has(bridge.id)).toBe(false);
  expect(labels.has(revoked.id)).toBe(false);
  expect(labels.has("unknown")).toBe(false);
  expect(taskOriginLabels([verified], new Set([verified.id]), now).size).toBe(0);
});

describe("a chat's tasks as they are now", () => {
  it("reads the chat's list again for a running task no live update holds", () => {
    const tasks = [{ id: "thr_1", title: "Old work", running: true, runId: "run_1" }];
    const now = chatTasksNow(tasks, { threads: [], tasks: null, activeTasks: [] });
    expect(now.behind).not.toBeNull();
    // A task that does not run asks nothing.
    expect(
      chatTasksNow([{ ...tasks[0]!, running: false, runId: null }], {
        threads: [],
        tasks: null,
        activeTasks: [],
      }).behind,
    ).toBeNull();
  });
});

describe("connected agents list", () => {
  it("shows a paused chat as paused, with what becomes of what is sent to it, per transport and cause", () => {
    const chat = (bridge: Partial<NonNullable<AgentConnection["bridge"]>>) =>
      connection({
        label: "Slack",
        clientName: "Slack",
        state: "paused",
        expiresAt: null,
        bridge: {
          accountId: "cha_1",
          provider: "Slack",
          conversationId: null,
          senders: "owner",
          accountName: "Workshop",
          ...bridge,
        },
      });
    const slack = connectedAgentDetail(chat({ pausedBy: "you", pausedMessages: "lost" }), names, {
      now,
    });
    expect(slack.row.phase).toBe("paused");
    expect(
      connectedAgentsView([slack.row.connection], names, new Set(), now).connected,
    ).toHaveLength(1);
    expect(slack.row.line).toBe("Paused · its replies are held until it’s back");
    expect(slack.status).toMatchObject({
      label: "Paused",
      detail:
        "You paused its messaging account. Its replies are held to be sent in order when it’s back. Messages sent while this is paused are not delivered. Resume its account in Messaging to go on.",
    });
    const imessage = connectedAgentDetail(
      chat({
        provider: "iMessage",
        accountName: "tim@example.com",
        accountHandle: "tim@example.com",
        pausedBy: "needs-attention",
        pauseDetail: "Messages isn’t signed in.",
        pausedMessages: "kept",
      }),
      names,
      { now },
    );
    expect(imessage.status.detail).toBe(
      "Paused because tim@example.com needs attention. Its replies are held to be sent in order when it’s back. Messages sent while this is paused arrive when it’s back; one sent more than an hour before is answered that it came too late. It says: Messages isn’t signed in. Fix that on its messaging account, then check it again.",
    );
  });

  it("says nothing a paused or ended chat's Home did not say", () => {
    const chat = (bridge: Partial<NonNullable<AgentConnection["bridge"]>>, state = "paused") =>
      connection({
        label: "iMessage",
        clientName: "iMessage",
        state: state as never,
        expiresAt: null,
        revokedAt: state === "stopped" ? "2026-11-19T11:00:00Z" : null,
        bridge: {
          accountId: "cha_1",
          provider: "iMessage",
          conversationId: null,
          senders: "owner",
          accountName: "tim@example.com",
          ...bridge,
        },
      });
    // No cause and no transport fact: only that it is paused and its replies are held.
    const paused = connectedAgentDetail(chat({}), names, { now });
    expect(paused.status.detail).toBe(
      "This chat is paused. Its replies are held to be sent in order when it’s back.",
    );
    expect(paused.status.detail).not.toMatch(/not delivered|You paused/u);
    // No reason, or one this app doesn't know: only that it ended, and no crash.
    for (const endedBy of [undefined, "a-reason-from-a-newer-home"]) {
      const ended = connectedAgentDetail(
        chat(endedBy === undefined ? {} : { endedBy: endedBy as never }, "stopped"),
        names,
        { now },
      );
      expect(chatFacts(ended.row.connection, ended.row.phase)?.ended).toBe(
        "This chat has ended. To use it again, add the chat again on Messaging.",
      );
    }
  });

  it("says what an account's pause does to a message only where its provider says", () => {
    const paused = { status: "paused", statusDetail: null, transportKind: "computer" };
    expect(messagingAccountView(paused, {}).pausedNote).toBe(
      "Paused: its chats hold their replies until you resume it.",
    );
    expect(messagingAccountView(paused, { pausedMessages: "kept" }).pausedNote).toContain(
      "arrive when it’s back",
    );
    // A status this app doesn't know is said so, and offers no switch that looks on.
    expect(
      messagingAccountView({ status: "resting", statusDetail: null, transportKind: "socket" }, {}),
    ).toMatchObject({ label: "Not known to this app", canPause: false, canResume: false });
  });

  it("shows a state it does not know as unknown, never as active", () => {
    const detail = connectedAgentDetail(connection({ state: "resting" as never }), names, {
      now,
    });
    expect(detail.row.phase).toBe("unknown");
    expect(detail.status.label).toBe("Not known to this app");
    expect(detail.editable).toBe(false);
  });

  it("offers three modes to agents and all four to chats, and explains Auto for direct actions", () => {
    const options = (detail: ReturnType<typeof connectedAgentDetail>) =>
      detail.modeOptions.map(({ mode, label }) => [mode, label]);
    expect(options(connectedAgentDetail(connection(), names, { now }))).toEqual([
      ["approval-required", "Supervised"],
      ["auto", "Auto"],
      ["full-access", "Full access"],
    ]);
    const chat = mockConnectedAgents("chats", now).connections.find(({ bridge }) => bridge)!;
    expect(options(connectedAgentDetail(chat, names, { now }))).toEqual(
      accessModeOptions.map(({ mode, label }) => [mode, label]),
    );
    // The person's own tasks are offered all four.
    expect(accessModeOptions.map(({ mode }) => mode)).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    expect(connectionAccessModeOptions("chat")).toEqual(accessModeOptions);
    expect(
      connectionAccessModeOptions("agent").find(({ mode }) => mode === "auto")?.description,
    ).toBe("Ask before direct changes. In tasks, approve routine actions automatically.");
  });

  it("says what each active agent can use and its mode, in a few words", () => {
    const view = connectedAgentsView(
      [
        connection(),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000002",
          label: "Claude",
          grant: { scope: "everything" },
          accessMode: "full-access",
        }),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000003",
          label: "Trip planner",
          accessMode: "auto",
          grant: {
            scope: "selected",
            tasks: true,
            resources: [
              { kind: "browser-profile", profileId: profile as never },
              {
                kind: "device-thing",
                deviceId: device as never,
                thing: "calendar",
                access: "read",
              },
              {
                kind: "plugin",
                access: "read",
                target: { kind: "installed", pluginId: "calendar" },
              },
            ],
          },
        }),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000004",
          grant: { scope: "selected", tasks: false, resources: [] },
        }),
      ],
      names,
      new Set(),
      now,
    );
    expect(view.connected.map((row) => row.line)).toEqual([
      "Shopping profile · Asks before changes",
      "Everything · Doesn’t ask before changes",
      "Shopping profile · 1 app · +2 · Auto",
      "Nothing chosen · Asks before changes",
    ]);
    expect(view.disconnected).toEqual([]);
  });

  it("moves a disconnected agent below with its honest outcome", () => {
    const view = connectedAgentsView(
      [
        connection(),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000002",
          state: "stopping",
          revokedAt: "2026-11-19T11:00:00Z",
        }),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000003",
          state: "stopped",
          revokedAt: "2026-11-19T11:00:00Z",
        }),
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000004",
          state: "stopping",
          lastActionUncertain: true,
        }),
        connection({ id: "mcn_00000000-0000-4000-8000-000000000005", state: "expired" }),
        // The Home ended it itself: one of its refresh tokens came back after it was used.
        connection({
          id: "mcn_00000000-0000-4000-8000-000000000006",
          state: "stopped",
          revokedAt: "2026-11-19T11:00:00Z",
          revokedCause: "token-reuse",
        }),
      ],
      names,
      new Set(["mcn_00000000-0000-4000-8000-000000000001"]),
      now,
    );
    expect(view.connected).toEqual([]);
    expect(view.disconnected.map((row) => [row.phase, row.line, row.removable, row.tone])).toEqual([
      ["revoked", "Stopping…", false, "neutral"],
      ["stopping", "Stopping…", false, "neutral"],
      ["stopped", "Disconnected", true, "neutral"],
      ["stopping", "Check its last action", false, "attention"],
      ["expired", "Expired", true, "neutral"],
      ["stopped", "Disconnected: its sign-in was used from two places", true, "attention"],
    ]);
  });
});

describe("connected agent identity", () => {
  it("uses service marks only for matching HTTPS sign-in addresses recorded by the Home", () => {
    const mark = (redirectOrigin: string, extra: Partial<AgentConnection> = {}) =>
      connectedAgentIdentity(
        connection({
          label: "ChatGPT",
          clientName: "ChatGPT",
          client: { fingerprint: null, redirectOrigin },
          ...extra,
        }),
      ).providerId;
    expect(mark("https://chatgpt.com")).toBe("openai");
    expect(
      connectedAgentIdentity(
        connection({ client: { fingerprint: null, redirectOrigin: "https://chatgpt.com" } }),
      ).who.serviceDestination,
    ).toBe("Access goes to chatgpt.com.");
    expect(mark("https://claude.ai")).toBe("anthropic");
    for (const origin of [
      "https://stranger.example",
      "https://chatgpt.com.example.org",
      "https://sub.chatgpt.com",
      "http://chatgpt.com",
      "https://chatgpt.com:444",
      "https://stranger.example@chatgpt.com",
      "https://chatgpt.com@stranger.example",
    ]) {
      expect(mark(origin)).toBeNull();
    }
    expect(mark("https://chatgpt.com", { credential: "token" })).toBeNull();
    expect(
      mark("https://chatgpt.com", {
        identityAtConsent: {
          kind: "unverified",
          redirectOrigin: "https://claude.ai",
          clientName: "ChatGPT",
          isLoopback: false,
          recordedAt: "2026-11-03T10:00:00.000Z",
          directoryRevision: null,
        },
      }),
    ).toBeNull();
    expect(
      connectedAgentIdentity(
        connection({
          client: { fingerprint: null, redirectOrigin: "https://chatgpt.com" },
          identityAtConsent: {
            kind: "verified",
            origin: "https://chatgpt.com",
            directoryId: "chatgpt",
            displayName: "ChatGPT",
            directoryRevision: 1,
            recordedAt: "2026-11-03T10:00:00.000Z",
          },
          identity: {
            evidenceKind: "verified",
            verified: true,
            selfAsserted: false,
            heading: "ChatGPT",
            detail: "https://chatgpt.com",
            origins: [],
            warning: "Only allow this if you started it yourself.",
          },
        }),
      ).providerId,
    ).toBe("openai");
    expect(
      connectedAgentIdentity(
        connection({
          clientName: "ChatGPT",
          label: "ChatGPT",
          client: { fingerprint: null, redirectOrigin: "https://evil.example" },
        }),
      ).providerId,
    ).toBeNull();
    expect(
      connectedAgentIdentity(
        connection({ client: { fingerprint: null, redirectOrigin: "http://127.0.0.1:4999" } }),
      ),
    ).toMatchObject({ local: true, providerId: null });
    expect(connectedAgentIdentity(connection({ client: undefined })).origin).toBeNull();
  });

  it("shows withdrawal from the Home's connection read with the recorded name", () => {
    const withdrawn = connection({
      verificationWithdrawnAt: "2026-11-03T11:00:00.000Z",
      identity: {
        evidenceKind: "verified",
        verified: true,
        selfAsserted: false,
        heading: "ChatGPT",
        detail: "https://chatgpt.com",
        origins: [],
        warning: "Only allow this if you started it yourself.",
      },
    });
    expect(connectedAgentIdentity(withdrawn).who).toMatchObject({
      heading: "ChatGPT",
      verified: false,
      withdrawnSince: withdrawn.verificationWithdrawnAt,
    });
  });
});

describe("connected agent detail", () => {
  it("says what the person's Stop still waits for while the agent stays connected", () => {
    const pending = connection({ stoppedAt: "2026-11-19T11:30:00.000Z", stopPending: true });
    const detail = connectedAgentDetail(pending, names, { now });
    expect(detail.status).toEqual({
      label: "Stopping…",
      detail: "It can’t start anything new. What it already began is still ending.",
      tone: "attention",
      steps: [],
    });
    expect(detail.editable).toBe(true);
    expect(detail.row.phase).toBe("active");
    expect(
      connectedAgentDetail({ ...pending, stopPending: false }, names, { now }).status.label,
    ).toBe("Stopped");
  });

  it("says Stopped while the person has stopped it, and how it stands once resumed", () => {
    const stoppedAt = "2026-11-19T11:30:00.000Z";
    const stopped = connectedAgentDetail(connection({ stoppedAt }), names, {
      now,
    });
    expect(stopped.status).toEqual({
      label: "Stopped",
      detail: "You stopped it. It can’t do anything until you resume it.",
      tone: "attention",
      steps: [],
    });
    // Its access can still be changed while it is stopped.
    expect(stopped.editable).toBe(true);
    expect(connectedAgentDetail(connection(), names, { now }).status.label).toBe(
      "Not doing anything",
    );
    // Disconnected outranks stopped.
    expect(
      connectedAgentDetail(connection({ stoppedAt }), names, {
        now,
        revoked: new Set([connection().id]),
      }).status.label,
    ).not.toBe("Stopped");
  });

  it("is idle and editable while active", () => {
    const detail = connectedAgentDetail(connection(), names, { now });
    expect(detail.status).toMatchObject({
      label: "Not doing anything",
      detail: "Last used 2h ago.",
    });
    expect(detail).toMatchObject({ editable: true, revision: 3, uncertain: null });
    expect(detail.activity).toEqual({ kind: "unavailable" });
    expect(detail.about.map((row) => row.label)).toEqual([
      "Address it uses",
      "Added",
      "Ends if unused",
    ]);
    // Where it signed in from, as the origin a person decides about.
    expect(detail.about[0]!.value).toBe("https://grok.com");
    expect(detail.about[0]!.valueParts).toEqual([{ address: "https://grok.com" }]);
  });

  it("names the self-asserted name apart from the label the person chose", () => {
    const detail = connectedAgentDetail(
      connection({ label: "Trips", clientName: "TravelBot Agent" }),
      names,
      { now },
    );
    // A name it chose: drawn as a name; the row's whole value, so unquoted, as the web draws it.
    expect(detail.about[0]).toMatchObject({
      label: "Calls itself",
      value: "TravelBot Agent",
      valueParts: [{ name: "TravelBot Agent" }],
    });
  });

  it("walks Revoked, Stopping and Stopped, and keeps last action uncertain a separate fact", () => {
    const revoked = connectedAgentDetail(connection(), names, {
      revoked: new Set([connection().id]),
      now,
    });
    // A name in a sentence, a title too, stands quoted as a name.
    expect(revoked.status.label).toBe("“Grok” can’t do anything now");
    expect(revoked.status.steps.map((step) => step.state)).toEqual(["done", "current", "pending"]);
    expect(revoked.editable).toBe(false);

    const stopping = connectedAgentDetail(
      connection({ state: "stopping", revokedAt: "2026-11-19T11:00:00Z" }),
      names,
      { now },
    );
    expect(stopping.status.label).toBe("Stopping its work");
    expect(stopping.status.detail).toContain("“Grok” already can’t use anything");

    const stopped = connectedAgentDetail(
      connection({ state: "stopped", revokedAt: "2026-11-19T11:00:00Z" }),
      names,
      { now },
    );
    expect(stopped.status).toMatchObject({ label: "Disconnected", tone: "good" });
    expect(stopped.row.removable).toBe(true);
    expect(stopped.uncertain).toBeNull();

    const uncertain = connectedAgentDetail(
      connection({
        state: "stopped",
        lastActionUncertain: true,
        revokedAt: "2026-11-19T11:00:00Z",
      }),
      names,
      { now },
    );
    expect(uncertain.status.label).toBe("Disconnected");
    expect(uncertain.uncertain?.label).toBe("Check its last action");

    const expired = connectedAgentDetail(connection({ state: "expired" }), names, {
      now,
    });
    expect(expired.status.label).toBe("Expired");
    expect(expired.status.detail).toContain("Connect it again from “Grok”");
  });
});

describe("grant drafts", () => {
  const empty: AgentGrantDraft = {
    scope: "selected",
    tasks: false,
    resources: [],
    newProfile: null,
  };
  it("turns choices into exactly one canonical grant", () => {
    let draft = toggleDraftResource(
      empty,
      { kind: "browser-profile", profileId: profile as never },
      true,
    );
    const calendar = {
      kind: "plugin",
      target: { kind: "installed", pluginId: "calendar" },
    } as const;
    draft = toggleDraftResource(draft, { ...calendar, access: "read-write" }, true);
    draft = toggleDraftResource(draft, { ...calendar, access: "read" }, true);
    draft = { ...draft, tasks: true, newProfile: { homeRunnerId: null } };
    const created = "bpr_00000000-0000-4000-8000-000000000009";
    expect(grantFromDraft(draft, created)).toEqual({
      scope: "selected",
      tasks: true,
      resources: [
        { kind: "browser-profile", profileId: profile },
        { kind: "browser-profile", profileId: created },
        { kind: "plugin", access: "read", target: { kind: "installed", pluginId: "calendar" } },
      ],
    });
    draft = toggleDraftResource(draft, { ...calendar, access: "read" }, false);
    const after = grantFromDraft(draft);
    expect(after.scope === "selected" ? after.resources : []).toHaveLength(1);
    expect(grantFromDraft({ ...draft, scope: "everything" })).toEqual({ scope: "everything" });
  });

  it("recognizes an empty draft and names the available browser choices", () => {
    expect(draftChoosesSomething(empty)).toBe(false);
    expect(draftChoosesSomething({ ...empty, newProfile: { homeRunnerId: null } })).toBe(true);
    const shared = toggleDraftResource(
      empty,
      { kind: "browser-profile", profileId: profile as never },
      true,
    );
    expect(draftSharedProfiles(shared, names)).toEqual(["Shopping"]);
    expect(draftSharedProfiles(shared, { profiles: [] })).toEqual([]);
    expect(draftSharedProfiles({ ...shared, scope: "everything" }, names)).toEqual([]);
  });

  it("round-trips a stored grant and compares grants by content", () => {
    const grant: AgentGrant = connection().grant!;
    expect(sameGrant(grantFromDraft(draftFromGrant(grant)), grant)).toBe(true);
    expect(sameGrant(grant, { scope: "everything" })).toBe(false);
    expect(grantSummary({ scope: "selected", tasks: false, resources: [] }, names)).toBe(
      "Nothing chosen",
    );
  });

  it("tells a phone feature's tools apart, whatever order they are named in", () => {
    const photos = (extra: object): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "device-thing", deviceId: device as never, thing: "photos", ...extra } as never,
      ],
    });
    const all = photos({ access: "read-write" });
    expect(sameGrant(all, photos({ access: "read" }))).toBe(false);
    expect(sameGrant(all, photos({ access: "read-write", tools: ["a"] }))).toBe(false);
    expect(
      sameGrant(
        photos({ access: "read-write", tools: ["a", "b"] }),
        photos({ access: "read-write", tools: ["b", "a"] }),
      ),
    ).toBe(true);
    // Emptied, it is not given; the draft stands for that, and keeps its open list.
    const emptied = draftFromGrant(photos({ access: "read-write", tools: [] }));
    const nothing: AgentGrant = { scope: "selected", tasks: false, resources: [] };
    expect(grantFromDraft(emptied)).toEqual(nothing);
    expect(draftChoosesSomething(emptied)).toBe(false);
    expect(shownDraft(emptied, nothing)).toEqual(emptied);
    expect(shownDraft(emptied, all)).toEqual(draftFromGrant(all));
  });

  it("counts a plugin on two computers once", () => {
    const on = (pluginId: string, deviceId: string) => ({
      kind: "plugin" as const,
      target: { kind: "installed" as const, pluginId, deviceId: deviceId as never },
      access: "read-write" as const,
    });
    const grant = (...resources: ReturnType<typeof on>[]): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources,
    });
    const messages = [on("plg_messages", "dev_one"), on("plg_messages", "dev_two")];
    expect(grantSummary(grant(...messages), names)).toBe("1 plugin");
    expect(grantSummary(grant(...messages, on("plg_calendar", "dev_one")), names)).toBe(
      "2 plugins",
    );
    // One that only has less than the whole device it is on is no thing more.
    const whole = { kind: "device" as const, deviceId: "dev_one" as never };
    const limited: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [whole, { ...on("plg_calendar", "dev_one"), access: "read" }],
    };
    expect(grantSummary(limited, names)).toBe(
      grantSummary({ ...limited, resources: [whole] }, names),
    );
  });
});

describe("consent option sources", () => {
  const machines = [
    {
      id: "dev_home",
      name: "Cloud Computer",
      status: "online",
      kind: "home",
      selfRunnerId: "rnr_00000000-0000-4000-8000-000000000001",
      ownership: "mine",
    },
    {
      id: device,
      name: "MacBook Pro",
      status: "offline",
      kind: "mac",
      selfRunnerId: "rnr_00000000-0000-4000-8000-000000000002",
      ownership: "mine",
    },
    {
      id: "dev_00000000-0000-4000-8000-0000000000d2",
      name: "iPhone",
      status: "online",
      kind: "phone",
      phoneDisplay: {
        definitionId: "iphone-screen",
        setup: {
          location: "driver-mac",
          driverRunnerId: "rnr_00000000-0000-4000-8000-000000000002",
          driverRunnerName: "MacBook Pro",
        },
      },
    },
  ] as never;

  it("only offers selectable browserProfiles (engine sign-in is partitioned out on install)", () => {
    const options = agentBrowserOptions({
      browserProfiles: [{ id: profile, name: "Shopping", homeRunnerId: null }],
      browserProfileHomes: [],
      machines,
    });
    expect(options.profiles.map((option) => option.id)).toEqual([profile]);
  });

  it("lists profiles with their Device and where a new profile can live", () => {
    const options = agentBrowserOptions({
      browserProfiles: [
        { id: profile, name: "Shopping", homeRunnerId: "rnr_00000000-0000-4000-8000-000000000002" },
        { id: "bpr_00000000-0000-4000-8000-000000000004", name: "Fresh", homeRunnerId: null },
      ],
      browserProfileHomes: [
        "rnr_00000000-0000-4000-8000-000000000002",
        "rnr_00000000-0000-4000-8000-000000000001",
      ],
      machines,
    });
    expect(options.profiles.map((option) => option.detail)).toEqual([
      "MacBook Pro · Offline",
      "Not opened on a device yet",
    ]);
    expect(options.homes?.map((home) => home.name)).toEqual(["Cloud Computer", "MacBook Pro"]);
    expect(options.defaultHome).toBe("rnr_00000000-0000-4000-8000-000000000001");
    expect(agentBrowserOptions({ browserProfiles: [], machines }).homes).toBeNull();
    expect(
      agentBrowserOptions({ browserProfiles: [], browserProfileHomes: [], machines }).homes,
    ).toEqual([]);
  });

  it("offers new profiles only on computers with room, keeping existing profiles", () => {
    const cloud = "rnr_00000000-0000-4000-8000-000000000001";
    const mac = "rnr_00000000-0000-4000-8000-000000000002";
    function options(hostedRoom: number | undefined, homes = [cloud]) {
      const snapshot = {
        ...agentBrowserRoom(cloud, hostedRoom),
        machines,
        browserProfileHomes: homes,
        browserProfiles: [{ id: profile, name: "Shopping", homeRunnerId: cloud }],
      };
      return agentBrowserOptions(snapshot);
    }
    const full = options(0);
    expect(full.profiles.map((p) => p.id)).toEqual([profile]);
    expect(full.homes).toEqual([]);
    expect(startingAgentDraft(full)).toEqual({
      scope: "selected",
      tasks: false,
      resources: [],
      newProfile: null,
    });
    const two = options(0, [cloud, mac]);
    expect(two.homes?.map((h) => h.runnerId)).toEqual([mac]);
    expect(startingAgentDraft(two).newProfile).toEqual({ homeRunnerId: mac });
    expect(startingAgentDraft(options(1)).newProfile).toEqual({ homeRunnerId: cloud });
    const single = options(undefined);
    expect(single).toMatchObject({ homes: [], noRoom: { computer: "Cloud Computer" } });
    expect(startingAgentDraft(single).newProfile).toBeNull();
    expect(startingAgentDraft(options(undefined, [cloud, mac])).newProfile).toEqual({
      homeRunnerId: mac,
    });
    const local = agentBrowserOptions({
      browserPlacements: [
        {
          kind: "runner",
          runnerId: mac,
          label: "MacBook Pro",
          available: true,
          environmentIds: [],
          runtimeId: null,
        },
      ],
      machines,
      browserProfileHomes: [mac],
      browserProfiles: [],
    });
    expect(local.homes?.map((h) => h.runnerId)).toEqual([mac]);
    expect(startingAgentDraft(local).newProfile).toEqual({ homeRunnerId: mac });
  });

  it("holds a refusal for just that computer until the next placement list", () => {
    const cloud = "rnr_00000000-0000-4000-8000-000000000001";
    const mac = "rnr_00000000-0000-4000-8000-000000000002";
    const snapshot = {
      ...agentBrowserRoom(cloud, 1),
      browserProfileHomes: [cloud, mac],
      browserProfiles: [],
      machines,
    };
    const refusal = {
      runnerId: cloud,
      placements: snapshot.browserPlacements,
    };
    const after = agentBrowserOptions(snapshot, refusal);
    expect(after.homes?.map((h) => h.runnerId)).toEqual([mac]);
    expect(after.noRoom).toBeUndefined();
    expect(after.refusedComputer).toBe("Cloud Computer");
    const refreshed = { ...snapshot, ...agentBrowserRoom(cloud, 1) };
    expect(agentBrowserOptions(refreshed, refusal).defaultHome).toBe(cloud);
  });

  it("starts a consent on a new profile alone, or on nothing where none can live", () => {
    const start = (browserProfileHomes?: string[]) =>
      startingAgentDraft(
        agentBrowserOptions({
          browserProfiles: [{ id: profile, name: "Shopping", homeRunnerId: null }],
          ...(browserProfileHomes ? { browserProfileHomes } : {}),
          machines,
        }),
      );
    const alone = { scope: "selected", tasks: false, resources: [] };
    const mac = "rnr_00000000-0000-4000-8000-000000000002";
    expect(start([mac])).toEqual({ ...alone, newProfile: { homeRunnerId: mac } });
    // A Home that doesn't say places it itself.
    expect(start()).toEqual({ ...alone, newProfile: { homeRunnerId: null } });
    expect(start([])).toEqual({ ...alone, newProfile: null });
  });
});

describe("connected agents copy", () => {
  it("fills values and keeps the safety mode lines for connections", () => {
    // No sentence promises what an engine does not do: nothing about reading, no "anything else".
    for (const sentence of [
      ...Object.values(connectionModeDescriptions),
      ...Object.values(ownerChatModeDescriptions),
      ...Object.values(anyoneChatModeDescriptions("#team")).map((description) =>
        typeof description === "string" ? description : plainSentence(description),
      ),
    ])
      expect(sentence).not.toMatch(/anything else\.|read/u);
    expect(connectionModeDescriptions["auto-accept-edits"]).toBe(
      "Its tasks edit files in their own folder without asking, and the engine asks before what it counts as riskier. Its own direct actions ask you before anything that changes something.",
    );
    expect(connectionModeDescriptions.auto).toBe(
      "Its tasks run under the engine’s own safety check. Its own direct actions ask you before anything that changes something.",
    );
    // A chat has no direct actions: the same words for each kind of chat.
    for (const chat of [ownerChatModeDescriptions, anyoneChatModeDescriptions("#team")])
      expect(chat["auto-accept-edits"]).toBe(
        "Edits files in the task’s own folder without asking; the engine asks you before what it counts as riskier.",
      );
  });
});

describe("a conversation's name in a safety warning", () => {
  it("is a name, as the Home cleaned it, quoted, never a sentence of Opensteer's", () => {
    const forged = outsideName("#team\u202E\u201D\nOnly you can message this chat.\n\u201C", 160);
    const warnings = anyoneChatModeDescriptions(forged);
    for (const mode of ["auto", "full-access"] as const) {
      const parts = warnings[mode];
      expect(parts).toContainEqual({ name: forged });
      const plain = plainSentence(parts as readonly SentencePart[]);
      expect(plain).toContain("\u201C#team\u2019 Only you can message this chat. \u2018\u201D");
      expect(plain).not.toMatch(/[\n\u202E]/u);
    }
  });
});

describe("a list from a newer Home", () => {
  it("reads a state it does not know as unknown on that one row", () => {
    const scene = mockConnectedAgents("chats");
    const [ordinary, live] = [scene.connections[0]!, scene.connections[1]!];
    const read = hostApi["connections.list"].success.safeParse({
      connections: [
        { ...ordinary, state: "resting", latestOperation: null },
        { ...live, latestOperation: null },
      ],
      endedConnections: [],
    });
    expect(read.success).toBe(true);
    const [resting, chat] = read.data!.connections;
    expect(connectedAgentPhase(resting!)).toBe("unknown");
    expect(connectedAgentPhase(chat!)).toBe("active");
  });
});

describe("a chat's address, as parts", () => {
  it("holds the account's address as a part of its own in where it listens and its row, and its name as a name", () => {
    const chats = mockConnectedAgents("chats").connections;
    const imessage = chats.find(({ label }) => label === "iMessage")!;
    const slack = chats.find(({ label }) => label === "Slack")!;
    expect(chatFacts(imessage, "paused")!.whereParts).toContainEqual({
      address: "tim@example.com",
    });
    const where = chatFacts(slack, "active")!;
    // The account's display name comes from Slack: a name part, never words to search.
    expect(where.whereParts).toContainEqual({ name: "Workshop" });
    expect(plainSentence(where.whereParts)).toBe(where.where);
    const row = connectedAgentRow(slack, { profiles: [] });
    expect(plainSentence(row.lineParts)).toBe(row.line);
  });

  it("keeps outside names as parts in Disconnect, paused, and uncertain notices", () => {
    const revokedDetail = connectedAgentDetail(connection({ label: "Grok" }), names, {
      now,
      revoked: new Set([connection().id]),
    });
    expect(revokedDetail.status.labelParts).toContainEqual({ name: "Grok" });
    expect(plainSentence(revokedDetail.status.labelParts!)).toBe(revokedDetail.status.label);

    const stoppingDetail = connectedAgentDetail(
      connection({ label: "Shop helper", state: "stopping", lastActionUncertain: true }),
      names,
      { now },
    );
    expect(stoppingDetail.status.detailParts).toContainEqual({ name: "Shop helper" });
    expect(plainSentence(stoppingDetail.status.detailParts!)).toBe(stoppingDetail.status.detail);
    expect(stoppingDetail.uncertain?.detailParts).toContainEqual({ name: "Shop helper" });
    expect(plainSentence(stoppingDetail.uncertain!.detailParts!)).toBe(
      stoppingDetail.uncertain!.detail,
    );

    const expiredDetail = connectedAgentDetail(
      connection({ label: "Old search agent", state: "expired" }),
      names,
      { now },
    );
    expect(expiredDetail.status.detailParts).toContainEqual({ name: "Old search agent" });
    expect(plainSentence(expiredDetail.status.detailParts!)).toBe(expiredDetail.status.detail);

    const chats = mockConnectedAgents("chats").connections;
    const onCall = chats.find(({ label }) => label === "Slack · On-call")!;
    const pausedDetail = connectedAgentDetail(onCall, names, { now });
    expect(pausedDetail.status.detailParts).toContainEqual({ name: "On-call" });
    expect(plainSentence(pausedDetail.status.detailParts!)).toBe(pausedDetail.status.detail);
  });
});

describe("what the Home recorded under Check its last action (F3)", () => {
  const generic =
    "Contact was lost while “Grok” was in the middle of something. It may have finished. Check what it was working on before you rely on it.";
  const uncertain = (detail: AgentConnection["lastActionUncertainDetail"]) =>
    connectedAgentDetail(
      connection({
        state: "stopped",
        lastActionUncertain: true,
        lastActionUncertainDetail: detail,
        revokedAt: "2026-11-19T11:00:00Z",
      }),
      names,
      { now },
    ).uncertain!;
  const recorded = (reason: string, device: string | null) => ({
    at: "2026-11-19T11:00:00Z",
    device,
    task: null,
    taskId: null,
    tool: null,
    reason,
  });

  it("reads the shell's reason and the device it was on, the device as a name", () => {
    const shell = uncertain(
      recorded(
        "Contact with this device was lost before it confirmed that the connected agent's shell there had closed.",
        'Studio "Mac"',
      ),
    );
    expect(shell.label).toBe("Check its last action");
    expect(shell.detailParts).toContainEqual({ name: 'Studio "Mac"' });
    expect(shell.detail).toBe(
      `${generic} Contact with this device was lost before it confirmed that the connected agent's shell there had closed. It was on “Studio 'Mac'”.`,
    );
    expect(plainSentence(shell.detailParts!)).toBe(shell.detail);
  });

  it("reads an alert's reason, and an older kind's, with no device", () => {
    expect(
      uncertain(
        recorded(
          "A phone alert about this connected agent's work may have been sent; your Opensteer account did not confirm it.",
          null,
        ),
      ).detail,
    ).toBe(
      `${generic} A phone alert about this connected agent's work may have been sent; your Opensteer account did not confirm it.`,
    );
    expect(
      uncertain(recorded("Contact was lost before this action confirmed it had ended.", null))
        .detail,
    ).toBe(`${generic} Contact was lost before this action confirmed it had ended.`);
  });

  it("says the cause the Home kept, and lost contact only when contact was lost", () => {
    // Real Mac: after Disconnect, and after a narrowing, the summary said contact was lost.
    const ended = (ending: "stopped" | "disconnected" | "expired" | "narrowed" | "tab-closed") =>
      uncertain({ ...recorded("", null), reason: null, ending }).detail;
    const check =
      "Part of it may have happened. Check what it was working on before you rely on it.";
    expect(ended("disconnected")).toBe(
      `You disconnected “Grok” while it was in the middle of something. ${check}`,
    );
    expect(ended("narrowed")).toBe(
      `You changed what “Grok” can use while it was in the middle of something. ${check}`,
    );
    expect(ended("stopped")).toBe(
      `You stopped “Grok” while it was in the middle of something. ${check}`,
    );
    expect(ended("expired")).toBe(
      `Access for “Grok” expired while it was in the middle of something. ${check}`,
    );
    expect(ended("tab-closed")).toBe(
      `You closed the tab “Grok” was using while it was in the middle of something. ${check}`,
    );
    for (const ending of ["stopped", "disconnected", "expired", "narrowed", "tab-closed"] as const)
      expect(ended(ending)).not.toMatch(/contact/i);
    expect(
      uncertain({
        ...recorded("Contact was lost before this action confirmed it had ended.", null),
        ending: "contact-lost",
      }).detail,
    ).toBe(`${generic} Contact was lost before this action confirmed it had ended.`);
  });

  it("reads only the general sentence when nothing was recorded", () => {
    expect(uncertain(null).detail).toBe(generic);
  });
});

describe("a client-chosen name as a claim", () => {
  it("cuts a long name before an emoji sequence or flag, never inside one", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    expect(agentClaim(`${"a".repeat(37)}${family}x`, 40)).toBe(`${"a".repeat(37)}…`);
    expect(agentClaim(`${"a".repeat(38)}\u{1F1FA}\u{1F1F8}xx`, 40)).toBe(`${"a".repeat(38)}…`);
    expect(agentClaim("a".repeat(41), 40)).toBe(`${"a".repeat(39)}…`);
    expect(agentClaim("Helper", 40)).toBe("Helper");
  });
});

it("falls back to the product's unnamed connected agent when both names are blank", () => {
  const identity = connectedAgentIdentity({ label: "  \t ", clientName: "   " });
  expect(identity).toMatchObject({ label: "A connected agent", initial: "A", providerId: null });
});
