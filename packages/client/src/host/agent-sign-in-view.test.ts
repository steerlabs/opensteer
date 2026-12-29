import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import {
  agentSignInFacts,
  agentSignInRow,
  arrivedExpectedSignIn,
  arrivedSignIn,
  signInAgentPart,
  signInCodeInput,
  signInCodeShown,
  signInIdentity,
} from "./agent-sign-in-view.js";
import { plainSentence } from "./sentence-parts.js";

const now = new Date("2026-11-30T12:00:00Z");
const claude = mockConnectedAgents("seeded", now).connections.find(
  ({ label }) => label === "Claude",
)!;
function signIn(
  requestId: string,
  overrides: Partial<AgentConnectionPendingSignIn> = {},
): AgentConnectionPendingSignIn {
  return {
    requestId: requestId.repeat(43),
    clientName: "Claude",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    resource: "https://home.example/internal/v1/mcp",
    expiresAt: "2026-11-30T12:10:00Z",
    identity: claude.identity!,
    identityAtConsent: claude.identityAtConsent!,
    createdAt: "2026-11-30T11:59:30Z",
    expected: false,
    ...overrides,
  };
}
const grok = signIn("g", {
  clientName: "Grok",
  redirectUri: "https://grok.com/oauth/callback",
  identity: undefined,
  identityAtConsent: undefined,
});

describe("a sign-in waiting to connect", () => {
  it("uses a service logo only for a verified, expected request on both waiting and Allow", () => {
    const claimed = signIn("a", {
      identity: undefined,
      identityAtConsent: {
        kind: "unverified",
        clientName: "Claude",
        isLoopback: false,
        redirectOrigin: "https://claude.ai",
        directoryRevision: null,
        recordedAt: now.toISOString(),
      },
    });
    for (const entry of [claimed, { ...claimed, expected: true }, signIn("b")]) {
      const waiting = agentSignInRow(entry, now).identity;
      const consent = signInIdentity(entry);
      for (const identity of [waiting, consent]) {
        expect(identity).toMatchObject({ initial: "Cl", providerId: null });
        expect(identity.who.providerId).toBeNull();
      }
    }
    // The consent can be ready before the pending list arrives.
    const verified = signIn("c", { expected: true });
    const { clientName, redirectUri, identity, identityAtConsent } = verified;
    expect(
      signInIdentity({ clientName, redirectUri, identity, identityAtConsent }).providerId,
    ).toBeNull();
    expect(agentSignInRow(verified, now).identity.providerId).toBe("anthropic");
    expect(signInIdentity(verified).who.providerId).toBe("anthropic");
    expect(
      signInIdentity({ ...verified, redirectUri: "https://claude.ai.example.org/cb" }).providerId,
    ).toBeNull();
  });

  it("reads as its verified name, or as the name it gave itself, with when it asked", () => {
    const row = agentSignInRow(signIn("c"), now);
    expect(plainSentence(row.nameParts)).toBe("Claude");
    expect(plainSentence(row.lineParts)).toBe("https://claude.ai · asked just now");
    const asked = agentSignInRow({ ...grok, createdAt: "2026-11-30T11:56:00Z" }, now);
    expect(asked.nameParts).toEqual([{ name: "Grok" }]);
    expect(plainSentence(asked.lineParts)).toBe("https://grok.com · asked 4m ago");
    const local = agentSignInRow(
      { ...grok, clientName: "Claude Code", redirectUri: "http://127.0.0.1:53682/callback" },
      now,
    );
    expect(plainSentence(local.lineParts)).toBe("An app on a computer · asked just now");
  });

  it("names the agent inside a sentence as Opensteer's words only when it is verified", () => {
    expect(signInAgentPart(signInIdentity(signIn("c")))).toBe("Claude");
    expect(signInAgentPart(signInIdentity(grok))).toEqual({ name: "Grok" });
  });

  it("says whether a consent was expected and how many sign-ins say they are that agent", () => {
    const list = [signIn("a", { expected: true }), grok, signIn("b")];
    expect(agentSignInFacts(list, "a".repeat(43))).toEqual({ expected: true, sameAgent: 2 });
    expect(agentSignInFacts(list, "g".repeat(43))).toEqual({ expected: false, sameAgent: 1 });
    expect(agentSignInFacts(list, "z".repeat(43))).toBeNull();
    expect(agentSignInFacts(null, "a".repeat(43))).toBeNull();
  });

  it("finds the sign-in that arrived since the page read the list", () => {
    const seen = new Set(["g".repeat(43)]);
    const list = [grok, signIn("b"), signIn("a", { expected: true })];
    expect(arrivedSignIn(list, seen)?.requestId).toBe("b".repeat(43));
    expect(arrivedExpectedSignIn(list, seen)?.requestId).toBe("a".repeat(43));
    // Before the list was first read, nothing has arrived: everything is the baseline.
    expect(arrivedExpectedSignIn(list, null)).toBeNull();
  });

  it("takes a code typed or pasted in any form, and shows one in two groups", () => {
    expect(signInCodeInput("482 913")).toBe("482913");
    expect(signInCodeInput(" 482-913\n")).toBe("482913");
    expect(signInCodeInput("4829131")).toBe("482913");
    expect(signInCodeInput("abc")).toBe("");
    expect(signInCodeShown("482913")).toBe("482 913");
  });
});
