import {
  AgentOperationViewSchema,
  type AgentConnectionId,
  type AgentOperationId,
  type UserId,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { agentOperationView, failureLine } from "./agent-operation-view.js";

const at = new Date("2026-12-09T10:00:00.000Z");

function row(overrides: Partial<Parameters<typeof agentOperationView>[0]> = {}) {
  return {
    id: "aop_00000000-0000-4000-8000-000000000001" as AgentOperationId,
    connectionId: "mcn_00000000-0000-4000-8000-000000000002" as AgentConnectionId,
    generation: 0,
    userId: "user_1" as UserId,
    operationKey: "key",
    tool: "browser_use",
    argumentDigest: "digest",
    target: {
      grant: { kind: "browser-profile" as const, profileId: "profile_1" },
      name: "Personal",
      device: null,
    },
    targetGeneration: null,
    grantRevision: 1,
    mode: "auto" as const,
    effect: "write" as const,
    state: "completed" as const,
    decision: null,
    requestId: null,
    calls: "await page.click('#send')",
    agentReason: "Send the reply",
    handedOffAt: at,
    terminalEvidenceAt: at,
    contactLostAt: null,
    completedAt: at,
    outcome: "completed" as const,
    ending: null,
    resultSummary: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

describe("agentOperationView", () => {
  it("keeps calls off the list and gives the reason and page only to the owner", () => {
    const view = agentOperationView(row({ resultSummary: { texts: 1, images: 0 } }), true);
    expect(view).not.toHaveProperty("calls");
    expect(view.agentReason).toBe("Send the reply");
    expect(view.canReadCalls).toBe(true);
    const page = { tabId: "tab_1", title: "Notes", site: "example.test" };
    const recorded = row({ resultSummary: { page }, agentReason: "Check\nnotes\u202e" });
    expect(agentOperationView(recorded, true)).toMatchObject({ page, agentReason: "Check notes" });
    const listed = agentOperationView(recorded, "roster");
    expect(listed.page).toEqual(page);
    expect(listed).not.toHaveProperty("agentReason");
    expect(listed).not.toHaveProperty("canReadCalls");
    const agent = agentOperationView(recorded);
    for (const field of ["agentReason", "calls", "canReadCalls", "page"])
      expect(agent).not.toHaveProperty(field);
    expect(view).not.toHaveProperty("resultSummary");
    expect(view).not.toHaveProperty("failure");
    expect(view).not.toHaveProperty("tabId");
    expect(AgentOperationViewSchema.parse(view)).toEqual(view);
  });

  it("says why a script failed in its first line, cleaned and bounded", () => {
    const view = agentOperationView(
      row({
        state: "failed",
        outcome: "failed",
        resultSummary: {
          scriptError: {
            code: "script-error",
            message: `Couldn't click “Export PDF”\u202E\n    at page.click (eval:3:9)`,
            performed: [],
          },
        },
      }),
    );
    expect(view.failure).toEqual({ from: "work", words: "Couldn't click “Export PDF”" });
    expect(failureLine("x".repeat(500))).toHaveLength(240);
    expect(failureLine("\u200B\n second line")).toBeNull();
  });

  it("keeps the Home's own words first: what an unknown outcome lost, a call that never left", () => {
    expect(
      agentOperationView(
        row({
          state: "unknown",
          outcome: "unknown",
          resultSummary: { unknown: "The second click may not have reached Helium." },
        }),
      ).failure,
    ).toEqual({ from: "home", words: "The second click may not have reached Helium." });
    expect(
      agentOperationView(
        row({
          tool: "plugin_call",
          state: "failed",
          outcome: "failed",
          resultSummary: { reason: "The plugin call never left the Home." },
        }),
      ).failure,
    ).toEqual({ from: "home", words: "The plugin call never left the Home." });
  });

  it("drops the work's error once an authority ending cut it, and says nothing for a success", () => {
    const scriptError = { code: "x", message: "page text", performed: [] };
    expect(
      agentOperationView(
        row({
          state: "unknown",
          outcome: "unknown",
          ending: "stopped",
          resultSummary: { scriptError },
        }),
      ).failure,
    ).toBeUndefined();
    expect(
      agentOperationView(row({ resultSummary: { scriptError, reason: "not a failure" } })).failure,
    ).toBeUndefined();
  });

  it("names the tab a raw connection worked in, and nothing that is not a tab", () => {
    expect(
      agentOperationView(row({ tool: "browser_connect", resultSummary: { tabId: "tab_1" } })).tabId,
    ).toBe("tab_1");
    expect(agentOperationView(row({ resultSummary: { tabId: 42 } })).tabId).toBeUndefined();
  });
});

describe("AgentOperationViewSchema", () => {
  it("reads a row from an older Home without the newer facts, and a newer fact it cannot read as absent", () => {
    const older = {
      id: "aop_00000000-0000-4000-8000-000000000001",
      tool: "computer_use",
      target: { grant: { kind: "device" }, name: "Studio Mac", device: null },
      mode: "auto",
      effect: "write",
      state: "failed",
      decision: null,
      outcome: "failed",
      requestId: null,
      createdAt: at.toISOString(),
      handedOffAt: null,
      completedAt: at.toISOString(),
    };
    expect(AgentOperationViewSchema.parse(older)).toEqual(older);
    const newer = AgentOperationViewSchema.parse({
      ...older,
      failure: { from: "a-new-source", words: "Something" },
      tabId: 42,
      page: { tabId: "tab_1", title: 42 },
      agentReason: 12,
    });
    expect(newer.failure).toBeUndefined();
    expect(newer.tabId).toBeUndefined();
    expect(newer.page).toBeUndefined();
    expect(newer.agentReason).toBeUndefined();
  });
});
