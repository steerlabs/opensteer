import type {
  AgentConnectionAttempt,
  AgentConnectionConsent,
  PersonalRemoteAdministrationStatus,
  PersonalRemoteReach,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  accessTokenIdempotencyKey,
  answerAgentConnection,
  connectAddress,
  connectBlocked,
  createAccessToken,
  externalAgentsReach,
  genericConnectAddress,
  quietAttempt,
  quietAttemptTwoStepMs,
  reachStallsAt,
  readConnectionAttempts,
  remoteRepairRunning,
  tokenConnectAddress,
} from "./connected-agents.js";
import { connectAgent, connectTiles } from "./agent-setup.js";
import { remoteAccessStallMs } from "./remote-access.js";

const personal = { exposure: "loopback", publicOrigin: "http://127.0.0.1:4310" } as const;
function remote(
  mode: "off" | "connect" | "private",
  origin: string | null,
  reach?: PersonalRemoteReach | null,
) {
  return {
    status: {
      access: { mode, route: origin === null ? null : { document: { route: { origin } } } },
      ...(reach === undefined ? {} : { reach }),
    } as unknown as PersonalRemoteAdministrationStatus,
    error: null,
  };
}
const now = new Date("2026-12-04T12:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

describe("where agents reach this Deployment", () => {
  it("waits for Remote access instead of telling the person to turn it on", () => {
    expect(
      externalAgentsReach({ identity: personal, remote: { status: null, error: null } }),
    ).toEqual({ kind: "loading" });
    expect(externalAgentsReach({ identity: personal, remote: remote("off", null) })).toEqual({
      kind: "off",
      thisComputer: null,
    });
    // Only an app on the Home's own computer is given the loopback address.
    expect(
      externalAgentsReach({ identity: personal, remote: remote("off", null), local: true }),
    ).toEqual({ kind: "off", thisComputer: "http://127.0.0.1:4310/mcp" });
  });

  it("never offers an address while Connect is not live, and offers Try again once it stalls", () => {
    const connecting = (reach: PersonalRemoteReach | null) =>
      externalAgentsReach({
        identity: personal,
        remote: remote("connect", "https://mac.connect.example", reach),
        now,
      });
    expect(connecting({ state: "connecting", since: ago(30_000) })).toEqual({
      kind: "connecting",
      since: ago(30_000),
      stalled: false,
      thisComputer: null,
    });
    expect(connecting({ state: "connecting", since: ago(3 * 60_000) })).toMatchObject({
      kind: "connecting",
      stalled: true,
    });
    expect(connecting({ state: "down", since: ago(1_000) })).toMatchObject({ stalled: true });
    // Only the Host's own "live" gives the address: no report yet is still connecting.
    expect(connecting(null)).toEqual({
      kind: "connecting",
      since: null,
      stalled: false,
      thisComputer: null,
    });
    expect(connecting({ state: "live", since: ago(1_000) })).toEqual({
      kind: "ready",
      personal: true,
      reach: "internet",
      url: "https://mac.connect.example/mcp",
      thisComputer: null,
    });
  });

  it("locks cloud agents on a private network, and still gives it to local ones", () => {
    const reach = externalAgentsReach({
      identity: personal,
      remote: remote("private", "https://mac.tailnet.example"),
    });
    if (reach.kind !== "ready") throw new Error("Expected an address");
    expect(reach.reach).toBe("private-network");
    for (const tile of connectTiles) {
      const internet = tile.reach === "internet";
      expect(connectBlocked(tile, reach), tile.id).toBe(internet ? "private-network" : null);
      expect(connectAddress(tile, reach), tile.id).toBe(
        internet ? null : "https://mac.tailnet.example/mcp",
      );
    }
    // With Remote access off, only an app on this computer has an address.
    const off = externalAgentsReach({
      identity: personal,
      remote: remote("off", null),
      local: true,
    });
    expect(connectAddress(connectAgent("claude-code")!, off)).toBe("http://127.0.0.1:4310/mcp");
    expect(connectAddress(connectAgent("claude")!, off)).toBeNull();
  });

  it("lets a person without Remote access connect apps on this computer, and locks cloud agents", () => {
    const loopback = "http://127.0.0.1:4310/mcp";
    const off = externalAgentsReach({
      identity: personal,
      remote: remote("off", null),
      local: true,
    });
    for (const tile of connectTiles) {
      const internet = tile.reach === "internet";
      expect(connectBlocked(tile, off), tile.id).toBe(internet ? "remote-off" : null);
      expect(connectAddress(tile, off), tile.id).toBe(internet ? null : loopback);
    }
    expect(genericConnectAddress(off)).toBe(loopback);
    expect(tokenConnectAddress(off)).toBe(loopback);
    // Away from that computer, nothing has an address.
    const away = externalAgentsReach({ identity: personal, remote: remote("off", null) });
    expect(genericConnectAddress(away)).toBeNull();
    expect(tokenConnectAddress(away)).toBeNull();
    expect(connectAddress(connectAgent("codex")!, away)).toBeNull();
  });

  it("while Connect reconnects, gives only apps on this computer and tokens the loopback address", () => {
    const connecting = externalAgentsReach({
      identity: personal,
      remote: remote("connect", "https://mac.connect.example", {
        state: "connecting",
        since: ago(1_000),
      }),
      local: true,
      now,
    });
    expect(connecting.kind).toBe("connecting");
    expect(connectAddress(connectAgent("claude-code")!, connecting)).toBe(
      "http://127.0.0.1:4310/mcp",
    );
    // Never the route that isn't live, and never loopback to an agent in the cloud.
    expect(connectAddress(connectAgent("claude")!, connecting)).toBeNull();
    expect(connectBlocked(connectAgent("claude")!, connecting)).toBeNull();
    expect(genericConnectAddress(connecting)).toBeNull();
    expect(tokenConnectAddress(connecting)).toBe("http://127.0.0.1:4310/mcp");
  });

  it("names the moment a reconnecting route has been down long enough to offer Try again", () => {
    const connecting = (since: string | null, state: "connecting" | "down" = "connecting") =>
      externalAgentsReach({
        identity: personal,
        remote: remote(
          "connect",
          "https://mac.connect.example",
          since === null ? undefined : { state, since },
        ),
        now,
      });
    expect(reachStallsAt(connecting(ago(30_000)))).toBe(
      Date.parse(ago(30_000)) + remoteAccessStallMs,
    );
    // Already stalled, refused, or with no moment to count from: nothing to wait for.
    expect(reachStallsAt(connecting(ago(3 * 60_000)))).toBeNull();
    expect(reachStallsAt(connecting(ago(1_000), "down"))).toBeNull();
    expect(
      reachStallsAt(
        externalAgentsReach({
          identity: personal,
          remote: remote("connect", null),
          now,
        }),
      ),
    ).toBeNull();
  });

  it("keeps Try again busy until the Home's repair settles", () => {
    const status = (action: "repair" | "rotate", state: string) =>
      ({
        operation: { intent: { action }, state },
      }) as unknown as PersonalRemoteAdministrationStatus;
    expect(remoteRepairRunning(status("repair", "pending"))).toBe(true);
    expect(remoteRepairRunning(status("repair", "running"))).toBe(true);
    expect(remoteRepairRunning(status("repair", "succeeded"))).toBe(false);
    expect(remoteRepairRunning(status("repair", "failed"))).toBe(false);
    expect(remoteRepairRunning(status("rotate", "running"))).toBe(false);
    expect(remoteRepairRunning(null)).toBe(false);
  });

  it("gives agents only a Cloud Computer’s live Connect address, even in the desktop app", () => {
    const identity = {
      exposure: "networked",
      homeKind: "cloud-computer",
      publicOrigin: "https://identity.example",
    } as const;
    const reach = (status: ReturnType<typeof remote>["status"] | null) =>
      externalAgentsReach({ identity, remote: { status, error: null }, local: true, now });
    expect(reach(null)).toEqual({ kind: "loading" });
    const route = "https://main.connect.example";
    for (const unavailable of [
      remote("off", null),
      remote("connect", route, null),
      remote("connect", route, { state: "down", since: ago(600_000) }),
    ]) {
      const waiting = reach(unavailable.status);
      expect(waiting).toMatchObject({ kind: "connecting", stalled: false, thisComputer: null });
      expect(reachStallsAt(waiting)).toBeNull();
    }
    expect(reach(remote("connect", route, { state: "live", since: ago(1_000) }).status)).toEqual({
      kind: "ready",
      personal: true,
      reach: "internet",
      url: route + "/mcp",
      thisComputer: null,
    });
  });

  it("gives a self-hosted server's own origin without reading Remote access", () => {
    expect(
      externalAgentsReach({
        identity: { exposure: "networked", publicOrigin: "https://steer.example" },
        remote: { status: null, error: null },
      }),
    ).toEqual({
      kind: "ready",
      personal: false,
      reach: "internet",
      url: "https://steer.example/mcp",
      thisComputer: null,
    });
  });
});

describe("an app that reached Opensteer but didn't sign in", () => {
  const openedAt = new Date(now.getTime() - 60_000);
  const attempt = (patch: Partial<AgentConnectionAttempt>): AgentConnectionAttempt => ({
    id: "a1",
    at: ago(20_000),
    route: "remote",
    reason: "no-credential",
    agent: "cursor",
    signInStartedAt: null,
    ...patch,
  });

  it("is said only after 15 seconds with no sign-in, and never once something arrived", () => {
    expect(quietAttempt({ attempts: [attempt({})], openedAt, arrived: false, now })).toMatchObject({
      id: "a1",
    });
    for (const quiet of [
      attempt({ at: ago(5_000) }),
      attempt({ signInStartedAt: ago(4_000) }),
      attempt({ reason: "rejected-credential" }),
      attempt({ at: ago(2 * 60_000) }),
    ])
      expect(quietAttempt({ attempts: [quiet], openedAt, arrived: false, now })).toBeNull();
    expect(quietAttempt({ attempts: [attempt({})], openedAt, arrived: true, now })).toBeNull();
    expect(quietAttempt({ attempts: null, openedAt, arrived: false, now })).toBeNull();
  });

  it("waits longer for a terminal agent that signs in as a second step", () => {
    const unknown = attempt({ agent: null });
    expect(quietAttempt({ attempts: [unknown], openedAt, arrived: false, now })).toMatchObject({
      id: "a1",
    });
    for (const agent of ["claude-code", "codex", "gemini-cli", "opencode", "devin-local"]) {
      expect(
        quietAttempt({ attempts: [attempt({ agent })], openedAt, arrived: false, now }),
        agent,
      ).toBeNull();
      expect(
        quietAttempt({
          attempts: [attempt({ agent, at: ago(quietAttemptTwoStepMs) })],
          openedAt,
          arrived: false,
          now,
        }),
        agent,
      ).toMatchObject({ id: "a1" });
    }
    // An app Opensteer can't name, while a two-step agent's card is open, is given as long.
    expect(
      quietAttempt({
        attempts: [unknown],
        openedAt,
        arrived: false,
        now,
        selectedAgent: "codex",
      }),
    ).toBeNull();
    expect(
      quietAttempt({
        attempts: [attempt({ agent: null })],
        openedAt,
        arrived: false,
        now,
        selectedAgent: "cursor",
      }),
    ).toMatchObject({ id: "a1" });
  });

  it("reads the Home's attempts and creates a token connection once per key", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    try {
      host.recordConnectionAttempt(attempt({ at: new Date().toISOString() }));
      await expect(readConnectionAttempts(host, openedAt)).resolves.toHaveLength(1);
      const idempotencyKey = accessTokenIdempotencyKey();
      const input = {
        idempotencyKey,
        label: "  CI script ",
        accessMode: "approval-required" as const,
        grant: { scope: "selected" as const, tasks: true, resources: [] },
      };
      const first = await createAccessToken(host, input);
      expect(first.token).toMatch(/^ost_mcp_[A-Za-z0-9_-]{43}$/u);
      expect(first.connection).toMatchObject({ label: "CI script", credential: "token" });
      await expect(createAccessToken(host, input)).resolves.toEqual(first);
      const listed = await host.rpc["connections.list"]({});
      expect(listed.ok && listed.data.connections.map(({ id }) => id)).toEqual([
        first.connection.id,
      ]);
    } finally {
      host.dispose();
    }
  });
});

describe("answering an agent's connection request", () => {
  const consent: AgentConnectionConsent = {
    requestId: "r".repeat(43),
    clientName: "ChatGPT",
    redirectUri: "https://chatgpt.com/connector/oauth/callback",
    // The origin the agent signed in through, not the phone's route to the Host.
    resource: "https://mac.connect.example/internal/v1/mcp",
    expiresAt: "2099-01-01T00:00:00.000Z",
  };

  it("approves with the chosen ceiling, then finishes sign-in on the agent's origin", async () => {
    const host = new MockHostClient({ latencyMs: 0, connectionConsent: consent });
    await host.load();
    try {
      const completion = await answerAgentConnection(host, consent, {
        kind: "approve",
        label: "  My ChatGPT  ",
        accessMode: "auto",
        grant: { scope: "everything" },
      });
      expect(completion).toBe(
        `https://mac.connect.example/oauth/mcp/complete?request=${consent.requestId}`,
      );
      const listed = await host.rpc["connections.list"]({});
      expect(listed.ok && listed.data.connections).toEqual([
        expect.objectContaining({
          label: "My ChatGPT",
          accessMode: "auto",
        }),
      ]);
    } finally {
      host.dispose();
    }
  });

  it("denies without creating a connection, and still hands the agent back its answer", async () => {
    const host = new MockHostClient({ latencyMs: 0, connectionConsent: consent });
    await host.load();
    try {
      await expect(answerAgentConnection(host, consent, { kind: "deny" })).resolves.toContain(
        "/oauth/mcp/complete",
      );
      const listed = await host.rpc["connections.list"]({});
      expect(listed.ok && listed.data.connections).toEqual([]);
    } finally {
      host.dispose();
    }
  });
});
