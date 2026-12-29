import type { AgentConnectionId, AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import type { AgentConnectionListing } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import {
  connectedAgentDistinctions,
  connectedAgentRoster,
  connectedAgentRosterName,
  renameConnectedAgent,
} from "./connected-agent-roster.js";
import { namedAgent } from "./agent-work.js";
import type { ConnectedAgentNow } from "./connected-agents-now.js";
import { phoneSentence, plainSentence } from "./sentence-parts.js";

const now = new Date("2026-12-09T12:00:00.000Z");
const { connections } = mockConnectedAgents("seeded", now);
const chatgpt = connections.find(({ label }) => label === "ChatGPT")!;

let n = 100;
/**
 * A connected agent with no identity the Home vouches for, as the Home lists it: its name is its
 * label, and it has made no step unless given one.
 */
function connection(patch: Partial<AgentConnectionListing> = {}): AgentConnectionListing {
  n += 1;
  return {
    id: `mcn_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    userId: chatgpt.userId,
    label: "Codex",
    clientName: "Codex",
    accessMode: "auto",
    grant: { scope: "everything" },
    grantRevision: 3,
    state: "active",
    createdAt: "2026-12-03T09:00:00.000Z",
    lastUsedAt: null,
    expiresAt: null,
    latestOperation: null,
    ...patch,
  } as AgentConnectionListing;
}

describe("a name in the person's own list", () => {
  it("uses the verified name even without a logo", () => {
    const identity = chatgpt.identityAtConsent;
    if (identity?.kind !== "verified") throw new Error("No verified identity");
    const agent = namedAgent({
      label: "Claim",
      clientName: "Claim",
      identityAtConsent: { ...identity, displayName: "Directory name", directoryId: "other" },
    });
    expect(agent.providerId).toBeNull();
    expect(connectedAgentRosterName(agent).text).toBe("Directory name");
  });
  it("is plain, never in quotation marks, and still a name part", () => {
    const name = connectedAgentRosterName(namedAgent(chatgpt));
    expect(name).toEqual({ text: "ChatGPT", parts: [{ name: "ChatGPT" }] });
    expect(connectedAgentRosterName({ name: "Say “hi”" }).text).toBe("Say ‘hi’");
  });
});

describe("two agents with the same name", () => {
  it("says nothing for a name that is its own", () => {
    expect(
      connectedAgentDistinctions([
        connection(),
        connection({ label: "Cursor", clientName: "Cursor" }),
      ]).size,
    ).toBe(0);
  });

  it("tells them apart by the person's own name for one, where that is not already its name", () => {
    const personal = { ...chatgpt, id: "mcn_a" as AgentConnectionId, label: "Personal" };
    const work = { ...chatgpt, id: "mcn_b" as AgentConnectionId, label: "Work" };
    expect([...connectedAgentDistinctions([personal, work])]).toEqual([
      ["mcn_a", "Personal"],
      ["mcn_b", "Work"],
    ]);
  });

  it("says Token for the one connected with a token, and nothing for the other", () => {
    const oauth = connection();
    const token = connection({ credential: "token" });
    expect([...connectedAgentDistinctions([oauth, token])]).toEqual([[token.id, "Token"]]);
  });

  it("includes seconds for two connections added in the same minute", () => {
    const first = connection({ createdAt: "2026-12-03T09:00:01.000Z" });
    const second = connection({ createdAt: "2026-12-03T09:00:48.000Z" });
    const words = connectedAgentDistinctions([first, second], { locale: "en-US" });
    expect(words.get(first.id)).toContain(":00:01");
    expect(words.get(second.id)).toContain(":00:48");
  });

  it("keeps same-second additions distinct when the roster changes order", () => {
    const first = connection({ createdAt: "2026-12-03T09:00:01.694Z" });
    const second = connection({ createdAt: "2026-12-03T09:00:01.774Z" });
    const words = connectedAgentDistinctions([second, first], { locale: "en-US" });
    expect(words.get(first.id)).toMatch(/ \(1\)$/u);
    expect(words.get(second.id)).toMatch(/ \(2\)$/u);
    expect(connectedAgentDistinctions([first, second], { locale: "en-US" })).toEqual(words);
  });

  it("falls back to when each was added, with the time when both came the same day", () => {
    const first = connection({ createdAt: "2026-12-03T09:00:00.000Z" });
    const second = connection({ createdAt: "2026-12-05T09:00:00.000Z" });
    expect([...connectedAgentDistinctions([first, second], { locale: "en-US" })]).toEqual([
      [first.id, "Added Dec 3"],
      [second.id, "Added Dec 5"],
    ]);
    const morning = connection({ createdAt: "2026-12-03T09:00:00.000Z" });
    const words = connectedAgentDistinctions([morning, first], { locale: "en-US" });
    expect(words.get(morning.id)).toMatch(/^Added Dec 3, \d/u);
    // Two tokens are not told apart by "Token": each says when it was added.
    const tokens = connectedAgentDistinctions(
      [
        connection({ credential: "token", createdAt: "2026-12-01T09:00:00.000Z" }),
        connection({ credential: "token", createdAt: "2026-12-02T09:00:00.000Z" }),
      ],
      { locale: "en-US" },
    );
    expect([...tokens.values()]).toEqual(["Added Dec 1", "Added Dec 2"]);
  });
});

describe("renaming one", () => {
  it("sends the trimmed name against the revision the person saw", async () => {
    const update = vi.fn(async () => ({ kind: "saved" as const, connection: chatgpt }));
    const codex = connection();
    await expect(renameConnectedAgent({ update }, codex, "  Laptop  ")).resolves.toEqual({
      kind: "saved",
      connection: chatgpt,
    });
    expect(update).toHaveBeenCalledWith(codex.id, { expectedRevision: 3, label: "Laptop" });
  });

  it("sends nothing for a blank, overlong or unchanged name", async () => {
    const update = vi.fn();
    const codex = connection();
    await expect(renameConnectedAgent({ update }, codex, "   ")).resolves.toEqual({
      kind: "invalid",
    });
    await expect(renameConnectedAgent({ update }, codex, "x".repeat(121))).resolves.toEqual({
      kind: "invalid",
    });
    await expect(renameConnectedAgent({ update }, codex, " Codex ")).resolves.toEqual({
      kind: "unchanged",
    });
    expect(update).not.toHaveBeenCalled();
  });
});

describe("the roster", () => {
  const helium = {
    grant: {
      kind: "device-thing",
      thing: "app:macos:net.imput.helium",
      deviceId: "rnr_1",
    },
    name: "Helium",
    device: { id: "rnr_1", name: "Studio Mac" },
  } as unknown as AgentOperationTarget;
  const settled = (
    patch: Partial<AgentOperationView>,
    at = "2026-12-09T11:48:00.000Z",
  ): AgentOperationView =>
    ({
      id: "aop_1",
      tool: "computer_use",
      target: helium,
      mode: "auto",
      effect: "write",
      state: "completed",
      decision: null,
      outcome: "completed",
      requestId: null,
      createdAt: at,
      handedOffAt: at,
      completedAt: at,
      ...patch,
    }) as AgentOperationView;

  it("keeps Resume available while work is ending and uses the Home's report alone", () => {
    const stoppedAt = now.toISOString();
    const line = (patch: Partial<AgentConnectionListing>) =>
      connectedAgentRoster({
        connections: [connection(patch)],
        now: [],
        clock: new Date("2030-01-01T00:00:00.000Z"),
      })[0];
    expect(line({ stoppedAt, stopPending: true })).toMatchObject({
      state: "stopped",
      headline: "Stopping…",
      headlineParts: ["Stopping…"],
    });
    const onPhone = phoneSentence(line({ stoppedAt, stopPending: true })!.headlineParts, {
      quoteNames: false,
    });
    expect(onPhone).toBe("Stopping…");
    expect(onPhone).not.toContain("Stopped by you");
    expect(line({ stoppedAt, stopPending: false })?.headline).toBe("Stopped by you");
    expect(line({ stoppedAt })?.headline).toBe("Stopped by you");
    expect(line({ stoppedAt: null, stopPending: true })?.state).toBe("quiet");
  });

  it("keeps every agent in its place, the newest added first, and says what each does", () => {
    const added = (minute: number) => `2026-12-01T10:0${minute}:00.000Z`;
    const asking = connection({ label: "Asker", clientName: "Asker", createdAt: added(3) });
    const working = connection({ label: "Worker", clientName: "Worker", createdAt: added(5) });
    const failed = connection({
      label: "Claude Code",
      clientName: "Claude Code",
      createdAt: added(4),
      latestOperation: settled({
        state: "failed",
        outcome: "failed",
        failure: { from: "work", words: "Couldn’t click “Export PDF”" },
      }),
    });
    const quiet = connection({ createdAt: added(6), lastUsedAt: "2026-12-09T11:00:00.000Z" });
    const older = connection({
      label: "Cursor",
      clientName: "Cursor",
      createdAt: added(1),
      lastUsedAt: "2026-12-08T11:00:00.000Z",
    });
    const gone = connection({ label: "Gone", clientName: "Gone", state: "stopped" });
    // Stopped by the person: whatever it was doing, it says so, and Resume is on its view.
    const stopped = connection({
      label: "Errand",
      clientName: "Errand",
      createdAt: added(2),
      stoppedAt: "2026-12-09T11:40:00.000Z",
      // It asked what it may use after its last step: that is no work.
      lastUsedAt: "2026-12-09T11:39:00.000Z",
      latestOperation: settled({}, "2026-12-09T11:30:00.000Z"),
    });
    const chat = { ...connection({ label: "Slack", clientName: "Slack" }), bridge: {} } as never;
    const live = (connectionId: string, state: ConnectedAgentNow["state"]): ConnectedAgentNow =>
      ({
        connectionId,
        state,
        places: [helium],
        action: state === "asking" ? "Send the reply?" : "Using Helium",
        actionParts: [state === "asking" ? "Send the reply?" : "Using Helium"],
        waiting: null,
        lastActivityAt: "2026-12-09T11:59:30.000Z",
      }) as ConnectedAgentNow;
    const roster = connectedAgentRoster({
      connections: [older, quiet, failed, working, asking, gone, chat, stopped],
      now: [live(asking.id, "asking"), live(working.id, "working"), live(stopped.id, "working")],
      clock: now,
    });
    expect(roster.map(({ name, state }) => [name, state])).toEqual([
      ["Codex", "quiet"],
      ["Worker", "working"],
      ["Claude Code", "failed"],
      ["Asker", "asking"],
      ["Errand", "stopped"],
      ["Cursor", "quiet"],
    ]);
    const said = (id: string) => roster.find(({ connectionId }) => connectionId === id);
    expect(said(asking.id)).toMatchObject({
      connectionId: asking.id,
      headline: "Send the reply?",
      place: "Helium",
      distinction: null,
    });
    expect(said(working.id)).toMatchObject({
      headline: "Using Helium",
      lastUsedAt: "2026-12-09T11:59:30.000Z",
    });
    expect(said(stopped.id)).toMatchObject({
      headline: "Stopped by you",
      detailParts: null,
      place: "Helium",
      lastUsedAt: "2026-12-09T11:30:00.000Z",
    });
    expect(said(failed.id)).toMatchObject({
      headline: "Couldn’t use Helium",
      detailParts: [{ name: "Couldn’t click “Export PDF”" }],
      place: "Helium",
      lastUsedAt: "2026-12-09T11:48:00.000Z",
    });
    expect(plainSentence(said(failed.id)!.placeParts, { quoteNames: false })).toBe(
      "Helium · Studio Mac",
    );
    expect(said(quiet.id)).toMatchObject({ headline: null, place: null });
  });

  it("tells two same-named agents apart on their lines", () => {
    const listed = { ...chatgpt, latestOperation: null };
    const personal = { ...listed, id: "mcn_a" as AgentConnectionId, label: "Personal" };
    const work = { ...listed, id: "mcn_b" as AgentConnectionId, label: "Work" };
    const roster = connectedAgentRoster({
      connections: [personal, work],
      now: [],
      clock: now,
    });
    expect(roster.map(({ name, distinction }) => `${name} · ${distinction}`).sort()).toEqual([
      "ChatGPT · Personal",
      "ChatGPT · Work",
    ]);
  });
});
