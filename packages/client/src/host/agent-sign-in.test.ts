import type { AgentConnectionConsent } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  agentSignInStatus,
  expectAgentConnection,
  sameAgentSignIns,
  signInCodeRefusal,
  waitForAgentSignIn,
} from "./agent-sign-in.js";
import { answerAgentConnection } from "./connected-agents.js";
import { unwrapRpcResult } from "./host-session-client.js";

const origin = "https://home.example";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function consent(requestId: string, verifiedAs: string | null): AgentConnectionConsent {
  const recordedAt = new Date().toISOString();
  return {
    requestId,
    clientName: verifiedAs ?? "Some agent",
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    resource: `${origin}/internal/v1/mcp`,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    identityAtConsent:
      verifiedAs === null
        ? {
            kind: "unverified",
            redirectOrigin: "https://agent.example",
            isLoopback: false,
            clientName: "Some agent",
            directoryRevision: 1,
            recordedAt,
          }
        : {
            kind: "verified",
            origin: "https://claude.ai",
            directoryId: verifiedAs,
            displayName: "Claude",
            directoryRevision: 1,
            recordedAt,
          },
  };
}

describe("an agent's sign-in, as the page that started it and the person's apps see it", () => {
  it("reads its status with its own browser's cookie, and waits for the answer one held request at a time", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        json({ status: "waiting", code: "482913", expiresAt: new Date().toISOString() }),
      )
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        json({
          status: "decided",
          completionPath: `/oauth/mcp/complete?request=${"r".repeat(43)}`,
        }),
      );
    const delay = vi.fn(async () => {});
    const codes: string[] = [];
    const outcome = await waitForAgentSignIn({
      origin,
      requestId: "r".repeat(43),
      signal: new AbortController().signal,
      fetch,
      delay,
      onWaiting: (waiting) => codes.push(waiting.code),
    });
    expect(outcome).toEqual({
      kind: "decided",
      completion: `${origin}/oauth/mcp/complete?request=${"r".repeat(43)}`,
    });
    expect(codes).toEqual(["482913"]);
    expect(delay).toHaveBeenCalledOnce();
    const [first, held] = fetch.mock.calls;
    expect(String(first![0])).toBe(`${origin}/oauth/mcp/status?request=${"r".repeat(43)}`);
    expect(String(held![0])).toContain("&wait=1");
    expect(first![1]).toMatchObject({ credentials: "same-origin", cache: "no-store" });
    await expect(
      agentSignInStatus({
        origin,
        requestId: "r".repeat(43),
        fetch: async () => json({ status: "expired" }),
      }),
    ).resolves.toEqual({ status: "expired" });
  });

  it("counts the sign-ins that say they are the same agent, so the person goes by the code", () => {
    const at = new Date().toISOString();
    const pending = (id: string, verifiedAs: string | null) => ({
      ...consent(id, verifiedAs),
      createdAt: at,
      expected: false,
    });
    const list = [
      pending("a".repeat(43), "claude"),
      pending("b".repeat(43), "claude"),
      pending("c".repeat(43), null),
    ];
    expect(sameAgentSignIns(list, list[0]!)).toBe(2);
    expect(sameAgentSignIns(list, list[2]!)).toBe(1);
  });

  it("lets the preview build every screen: waiting sign-ins, the code, intents and a token reuse", async () => {
    const one = consent("a".repeat(43), "claude");
    const host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: one,
      connectionConsentCode: "123456",
    });
    try {
      const list = async () =>
        unwrapRpcResult(await host.rpc["connections.authorizations.list"]({})).authorizations;
      expect(await list()).toMatchObject([{ requestId: one.requestId, expected: false }]);
      expect(JSON.stringify(await list())).not.toContain("123456");
      await expectAgentConnection(host, "claude");
      // Arrived before the intent: never expected.
      expect((await list())[0]!.expected).toBe(false);
      host.arriveSignIn({ consent: consent("b".repeat(43), "claude"), code: "654321" });
      expect((await list()).find((entry) => entry.requestId === "b".repeat(43))?.expected).toBe(
        true,
      );
      host.arriveSignIn({ consent: consent("c".repeat(43), "claude"), code: "111111" });
      expect((await list()).every((entry) => !entry.expected)).toBe(true);
      expect(host.signInStatus(one.requestId)).toMatchObject({ status: "waiting", code: "123456" });
      // Approving needs the code, as the Home's does.
      const approve = (confirmationCode?: string) =>
        answerAgentConnection(host, one, {
          kind: "approve",
          label: "Claude",
          accessMode: "approval-required",
          grant: { scope: "everything" },
          ...(confirmationCode ? { confirmationCode } : {}),
        });
      expect(signInCodeRefusal(await approve().catch((error: unknown) => error))).toBe("required");
      expect(signInCodeRefusal(await approve("000000").catch((error: unknown) => error))).toBe(
        "mismatch",
      );
      await approve("123456");
      expect(host.signInStatus(one.requestId)).toMatchObject({ status: "decided" });
      const [connection] = unwrapRpcResult(await host.rpc["connections.list"]({})).connections;
      expect(connection).toMatchObject({ state: "active", connectedAt: expect.any(String) });
      host.revokeConnectionForTokenReuse(connection!.id);
      expect(
        unwrapRpcResult(await host.rpc["connections.list"]({ includeRevoked: true })).connections,
      ).toMatchObject([{ id: connection!.id, revokedCause: "token-reuse" }]);
    } finally {
      host.dispose();
    }
  });
});
