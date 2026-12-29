import { controlledClientSession } from "../test-support/client-connection.js";
import {
  AgentConnectionIdSchema,
  AgentGrantSchema,
  createId,
  everythingAgentGrant,
  UserIdSchema,
  type AgentGrant,
} from "@opensteer/core";
import type { AgentConnection } from "@opensteer/protocol";
import { MockHostClient } from "../mock/mock-host-client.js";
import { describe, expect, it, vi } from "vitest";
import {
  answerAgentConnection,
  createAccessToken,
  ConnectedAgentsClient,
  createDedicatedProfile,
  externalAgentAddresses,
} from "./connected-agents.js";
import { unwrapRpcResult } from "./host-session-client.js";

function connectionFixture(): AgentConnection {
  return {
    id: AgentConnectionIdSchema.parse(`mcn_${crypto.randomUUID()}`),
    userId: UserIdSchema.parse("usr_0192f4a1-0000-4000-8000-000000000001"),
    label: "My agent",
    clientName: "Example",
    accessMode: "approval-required",
    grant: { scope: "selected", tasks: false, resources: [] },
    grantRevision: 1,
    state: "active",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    lastUsedAt: null,
    stoppedAt: null,
  };
}
/** A connection as the roster lists it: the preview names no operation on its line. */
const listed = (connection: AgentConnection) => ({ ...connection, latestOperation: null });
describe("Settings connected agents", () => {
  it("forgets the owner’s list synchronously on sign-out", async () => {
    const row = connectionFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([listed(row)]));
      await host.rpc["auth.signOut"]({});
      expect(resource.getSnapshot().connections).toBeNull();
    } finally {
      stop();
      host.dispose();
    }
  });
  it("mock consent creates one owned record per approval and supports list and revoke", async () => {
    const host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        clientName: "Example",
        redirectUri: "https://example.test/cb",
        resource: "https://host.test/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    try {
      const consent = unwrapRpcResult(
        await host.rpc["connections.authorization.get"]({ requestId: "r".repeat(43) }),
      );
      const command = {
        type: "connection.authorize" as const,
        requestId: consent.requestId,
        idempotencyKey: "approve",
        decision: {
          kind: "approve" as const,
          label: "My agent",
          accessMode: "auto" as const,
          grant: everythingAgentGrant,
        },
      };
      await host.dispatch(command);
      await host.dispatch({ ...command, idempotencyKey: "second" });
      const connections = unwrapRpcResult(await host.rpc["connections.list"]({})).connections;
      expect(connections).toHaveLength(1);
      expect(connections[0]).toMatchObject({
        userId: host.getSnapshot().user!.id,
        accessMode: "auto",
      });
      await host.dispatch({
        type: "connection.revoke",
        connectionId: connections[0]!.id,
        idempotencyKey: "revoke",
      });
      expect(unwrapRpcResult(await host.rpc["connections.list"]({})).connections).toEqual([]);
    } finally {
      host.dispose();
    }
  });
  it("mock consent and edit refuse Auto-accept edits for a connected agent, as the Home does", async () => {
    const requestId = "m".repeat(43);
    const host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId,
        clientName: "Example",
        redirectUri: "https://example.test/cb",
        resource: "https://host.test/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const refused = {
      code: "bad_request",
      reason: "connection-mode-unavailable",
      message: "A connected agent can be Supervised, Auto or Full access.",
    };
    try {
      const approve = (accessMode: "auto-accept-edits" | "approval-required", key: string) =>
        host.dispatch({
          type: "connection.authorize",
          requestId,
          idempotencyKey: key,
          decision: {
            kind: "approve",
            label: "My agent",
            accessMode,
            grant: everythingAgentGrant,
          },
        });
      await expect(approve("auto-accept-edits", "refused")).rejects.toMatchObject(refused);
      expect(unwrapRpcResult(await host.rpc["connections.list"]({})).connections).toEqual([]);
      // The person chooses again, and that answer stands.
      await approve("approval-required", "approved");
      const [connection] = unwrapRpcResult(await host.rpc["connections.list"]({})).connections;
      await expect(
        host.dispatch({
          type: "connection.update",
          connectionId: connection!.id,
          expectedRevision: connection!.grantRevision ?? 1,
          accessMode: "auto-accept-edits",
          idempotencyKey: "edit",
        }),
      ).rejects.toMatchObject(refused);
      expect(unwrapRpcResult(await host.rpc["connections.list"]({})).connections).toEqual([
        connection,
      ]);
    } finally {
      host.dispose();
    }
  });
  it("adds no construction or attach reads; lists only when observed and revokes through commands", async () => {
    const row = connectionFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const rpc = vi.fn(host.rpc["connections.list"]);
    Object.defineProperty(host.rpc, "connections.list", { value: rpc, configurable: true });
    const dispatch = vi.spyOn(host, "dispatch");
    const resource = new ConnectedAgentsClient(host);
    expect(rpc).not.toHaveBeenCalled();
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([listed(row)]));
      await resource.revoke(row.id);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "connection.revoke", connectionId: row.id }),
      );
      await vi.waitFor(() =>
        expect(resource.getSnapshot().connections).toMatchObject([
          { id: row.id, state: "stopped" },
        ]),
      );
      expect(unwrapRpcResult(await host.rpc["connections.list"]({})).connections).toEqual([]);
      await host.dispatch({
        type: "connection.revoke",
        connectionId: row.id,
        idempotencyKey: "repeat",
      });
      expect(unwrapRpcResult(await host.rpc["connections.list"]({})).connections).toEqual([]);
    } finally {
      stop();
      host.dispose();
    }
  });
  it("shows a connection approved and revoked on another device without reconnecting", async () => {
    const row = connectionFixture();
    let listed: AgentConnection[] = [];
    const listeners = new Set<() => void>();
    let changed: (() => void) | undefined;
    const list = vi.fn(async () => ({
      ok: true as const,
      data: { connections: listed, endedConnections: [] },
    }));
    const snapshot = {
      connection: "connected" as const,
      session: "authenticated" as const,
      user: { id: row.userId },
      activeTasks: [] as {
        thread: { id: string; originConnectionId: string; title?: string; revision?: number };
      }[],
    };
    const host = {
      connection: controlledClientSession().connection,
      rpc: { "connections.list": list },
      dispatch: vi.fn(),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => snapshot,
      subscribeConnectionsChanged: (listener: () => void) => {
        changed = listener;
        return () => {
          changed = undefined;
        };
      },
    } as unknown as ConstructorParameters<typeof ConnectedAgentsClient>[0];
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([]));
      listed = [row];
      changed?.();
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([row]));
      listed = [];
      changed?.();
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([]));
      expect(list).toHaveBeenCalledTimes(3);
      // A plugin can start and finish work without its parent making another call.
      snapshot.activeTasks = [{ thread: { id: "task", originConnectionId: "plugin" } }];
      for (const update of listeners) update();
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(4));
      const task = snapshot.activeTasks[0]!.thread;
      for (let revision = 1; revision <= 3; revision++) {
        snapshot.activeTasks = [{ thread: { ...task, revision } }];
        for (const update of listeners) update();
      }
      expect(list).toHaveBeenCalledTimes(4);
      snapshot.activeTasks = [{ thread: { ...task, revision: 3, title: "Revised notes" } }];
      for (const update of listeners) update();
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(5));
      snapshot.activeTasks = [];
      for (const update of listeners) update();
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(6));
    } finally {
      stop();
    }
    expect(changed).toBeUndefined();
  });
  it("keeps a confirmed Stop pending through a failed read, then takes the Home's answer", async () => {
    const row = connectionFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const list = vi.fn(host.rpc["connections.list"]);
    Object.defineProperty(host.rpc, "connections.list", { value: list, configurable: true });
    const resource = new ConnectedAgentsClient(host);
    const release = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([listed(row)]));
      vi.spyOn(host, "agentStop").mockResolvedValue(true);
      list.mockRejectedValue(new Error("unreachable"));
      await resource.stop(row.id);
      await resource.refresh();
      const current = () => resource.getSnapshot().connections?.[0];
      expect(current()?.stoppedAt).toBeTruthy();
      expect(current()?.stopPending).toBe(true);
      vi.spyOn(host, "agentResume").mockResolvedValue(true);
      await resource.resume(row.id);
      await resource.refresh();
      expect(current()).toMatchObject({ stoppedAt: null, stopPending: false });
      await resource.stop(row.id);
      expect(current()?.stopPending).toBe(true);
      const stoppedAt = "2026-12-08T08:01:00Z";
      list.mockResolvedValue({
        ok: true,
        data: { connections: [listed({ ...row, stoppedAt })], endedConnections: [] },
      });
      await resource.refresh();
      expect(current()?.stoppedAt).toBe(stoppedAt);
      expect(current()?.stopPending).toBeUndefined();
    } finally {
      release();
      host.dispose();
    }
  });

  it("shows a failed list read without claiming there are no connections", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi.fn().mockRejectedValue(new Error("unreachable")),
      configurable: true,
    });
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() =>
        expect(resource.getSnapshot().issue).toMatchObject({ code: "read-failed" }),
      );
      expect(resource.getSnapshot().connections).toBeNull();
    } finally {
      stop();
      host.dispose();
    }
  });
  it("fences an old list response after revocation and disposes pending reads", async () => {
    const row = connectionFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    let resolve:
      ((value: Awaited<ReturnType<(typeof host.rpc)["connections.list"]>>) => void) | undefined;
    Object.defineProperty(host.rpc, "connections.list", {
      value: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((done) => {
              resolve = done;
            }),
        )
        .mockImplementation(host.rpc["connections.list"]),
      configurable: true,
    });
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() =>
        expect(resolve, "the admitted list read never started").toBeTypeOf("function"),
      );
      await resource.revoke(row.id);
      resolve?.({ ok: true, data: { connections: [listed(row)], endedConnections: [] } });
      await resource.refresh();
      expect(resource.getSnapshot().connections).toMatchObject([{ id: row.id, state: "stopped" }]);
      stop();
      const snapshot = resource.getSnapshot();
      await resource.refresh();
      expect(resource.getSnapshot()).toBe(snapshot);
    } finally {
      stop();
      host.dispose();
    }
  });
});

describe("external agent addresses", () => {
  // The Host accepts only these origins, so a wrong one fails sign-in.
  const personal = { exposure: "loopback", publicOrigin: "http://127.0.0.1:4310" } as const;
  it.each([
    [personal, null, null],
    [personal, { mode: "off", origin: null }, null],
    [
      personal,
      { mode: "connect", origin: "https://mac.connect.example" },
      { url: "https://mac.connect.example/mcp", reach: "internet" },
    ],
    [
      personal,
      { mode: "private", origin: "https://mac.tailnet.example" },
      { url: "https://mac.tailnet.example/mcp", reach: "private-network" },
    ],
  ] as const)("Personal %#", (identity, remoteAccess, remote) => {
    expect(externalAgentAddresses({ identity, remoteAccess })).toEqual({
      remote,
      thisComputer: "http://127.0.0.1:4310/mcp",
    });
  });
});

function grantedFixture(patch: Partial<AgentConnection> = {}): AgentConnection {
  return {
    ...connectionFixture(),
    consentVersion: 2,
    client: { fingerprint: null, redirectOrigin: "https://grok.com" },
    lastActionUncertain: false,
    revokedAt: null,
    ...patch,
  };
}

describe("Connected agents", () => {
  it("never takes a paused chat, or a state it does not know, as proof that a Disconnect happened", async () => {
    for (const state of ["paused"] as const) {
      const row = grantedFixture({ state: state as never });
      const host = new MockHostClient({ latencyMs: 0, connections: [row] });
      const resource = new ConnectedAgentsClient(host);
      const stop = resource.start();
      try {
        await vi.waitFor(() => expect(resource.getSnapshot().connections).toHaveLength(1));
        // The Disconnect may never have reached the Home: its answer was lost.
        const dispatch = host.dispatch.bind(host);
        vi.spyOn(host, "dispatch").mockImplementation(async (command) => {
          if (command.type === "connection.revoke") throw new Error("Lost acknowledgement");
          return dispatch(command);
        });
        await resource.revoke(row.id);
        expect(resource.getSnapshot().revoked.has(row.id), state).toBe(false);
      } finally {
        stop();
        host.dispose();
      }
    }
  });

  it("lists ended connections beside the others", async () => {
    const stopped = grantedFixture({ state: "stopped", revokedAt: new Date().toISOString() });
    const host = new MockHostClient({ latencyMs: 0, connections: [stopped] });
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([listed(stopped)]));
    } finally {
      stop();
      host.dispose();
    }
  });

  it("never acknowledges a warning on an immediate Access switch", async () => {
    const row = grantedFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const snapshot = { ...host.getSnapshot(), signInConsentAvailable: true };
    vi.spyOn(host, "getSnapshot").mockReturnValue(snapshot);
    const dispatch = vi.spyOn(host, "dispatch");
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toHaveLength(1));
      await resource.update(row.id, { expectedRevision: 1, label: "Other" });
      expect(dispatch.mock.lastCall![0]).not.toHaveProperty("sawSignInWarning");
      await resource.update(row.id, {
        expectedRevision: 1,
        grant: { scope: "selected", tasks: false, resources: [] },
        newBrowser: { homeRunnerId: null },
      });
      expect(dispatch.mock.lastCall![0]).toMatchObject({ newBrowser: { homeRunnerId: null } });
      expect(dispatch.mock.lastCall![0]).not.toHaveProperty("sawSignInWarning");
      await resource.update(row.id, { expectedRevision: 2, grant: { scope: "everything" } });
      expect(dispatch.mock.lastCall![0]).not.toHaveProperty("sawSignInWarning");
      await resource.update(row.id, {
        expectedRevision: 3,
        grant: {
          scope: "selected",
          tasks: false,
          resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }],
        },
      });
      expect(dispatch.mock.lastCall![0]).not.toHaveProperty("sawSignInWarning");
    } finally {
      stop();
      host.dispose();
    }
  });

  it("saves an edit against its revision, and reads again after a stale one", async () => {
    const row = grantedFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toHaveLength(1));
      const grant = { scope: "selected" as const, tasks: true, resources: [] };
      const saved = await resource.update(row.id, {
        expectedRevision: 1,
        grant,
        accessMode: "auto",
      });
      expect(saved).toMatchObject({
        kind: "saved",
        connection: { grantRevision: 2, accessMode: "auto", grant },
      });
      expect(resource.getSnapshot().connections?.[0]).toMatchObject({ grantRevision: 2 });
      const stale = await resource.update(row.id, {
        expectedRevision: 1,
        accessMode: "full-access",
      });
      expect(stale).toEqual({ kind: "conflict" });
      expect(resource.getSnapshot().conflict).toBe(row.id);
      expect(resource.getSnapshot().issue).toBeNull();
      await vi.waitFor(() =>
        expect(resource.getSnapshot().connections?.[0]).toMatchObject({ accessMode: "auto" }),
      );
      resource.dismiss();
      expect(resource.getSnapshot().conflict).toBeNull();
    } finally {
      stop();
      host.dispose();
    }
  });

  it("says Revoked the moment the Home confirms, then what the list reports, then removes it", async () => {
    const row = grantedFixture();
    const host = new MockHostClient({ latencyMs: 0, connections: [row] });
    const held: (() => void)[] = [];
    const list = host.rpc["connections.list"];
    const resource = new ConnectedAgentsClient(host);
    const stop = resource.start();
    try {
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toHaveLength(1));
      Object.defineProperty(host.rpc, "connections.list", {
        value: vi.fn(
          (...args: Parameters<typeof list>) =>
            new Promise((done) => {
              held.push(() => done(list(...args)));
            }),
        ),
        configurable: true,
      });
      await resource.revoke(row.id);
      expect(resource.getSnapshot().revoked.has(row.id)).toBe(true);
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
      Object.defineProperty(host.rpc, "connections.list", { value: list, configurable: true });
      for (const release of held) release();
      await vi.waitFor(() =>
        expect(resource.getSnapshot().connections?.[0]).toMatchObject({ state: "stopped" }),
      );
      expect(resource.getSnapshot().revoked.size).toBe(0);
      const dispatch = vi.spyOn(host, "dispatch");
      expect(await resource.remove(row.id)).toBe(true);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "connection.remove", connectionId: row.id }),
      );
      await vi.waitFor(() => expect(resource.getSnapshot().connections).toEqual([]));
    } finally {
      stop();
      host.dispose();
    }
  });

  it("approves with exactly the grant that was chosen", async () => {
    const host = new MockHostClient({
      latencyMs: 0,
      connectionConsent: {
        requestId: "r".repeat(43),
        clientName: "Grok",
        redirectUri: "https://grok.com/cb",
        resource: "https://host.test/internal/v1/mcp",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    try {
      const dispatch = vi.spyOn(host, "dispatch");
      const profileId = await createDedicatedProfile(host, { agent: "Grok", homeRunnerId: null });
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "browser.profile.create",
          input: { name: "Grok’s browser" },
        }),
      );
      const consent = unwrapRpcResult(
        await host.rpc["connections.authorization.get"]({ requestId: "r".repeat(43) }),
      );
      const grant = {
        scope: "selected" as const,
        tasks: false,
        resources: [{ kind: "browser-profile" as const, profileId: profileId as never }],
      };
      await answerAgentConnection(host, consent, {
        kind: "approve",
        label: "Grok",
        accessMode: "approval-required",
        grant,
      });
      expect(dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "connection.authorize",
          decision: {
            kind: "approve",
            label: "Grok",
            accessMode: "approval-required",
            grant,
          },
        }),
      );
      const [connection] = unwrapRpcResult(await host.rpc["connections.list"]({})).connections;
      expect(connection?.grant).toEqual(grant);
      // The word that the sentence stood there goes only to a Home that takes it, with a browser.
      const said = async (
        grant: AgentGrant,
        signInConsentAvailable: boolean,
        newBrowser: { homeRunnerId: null } | null = null,
      ) => {
        const sent = vi.fn(async () => Promise.reject(new Error("sent")));
        const client = {
          dispatch: sent,
          getAccess: async () => ({
            devices: [],
            plugins: [],
            reach: { devices: [], browsers: [], browserOnUpdate: true as const },
          }),
          getSnapshot: () => ({ ...host.getSnapshot(), signInConsentAvailable }),
        };
        const answer = {
          label: "Grok",
          accessMode: "approval-required" as const,
          grant,
          newBrowser,
        };
        await answerAgentConnection(client, consent, { kind: "approve", ...answer }).catch(
          () => {},
        );
        await createAccessToken(client, { idempotencyKey: "token", ...answer }).catch(() => {});
        return JSON.stringify(sent.mock.calls).split('"sawSignInWarning":true').length - 1;
      };
      const tasksOnly = { scope: "selected" as const, tasks: true, resources: [] };
      expect(await said(grant, true)).toBe(2);
      expect(await said({ scope: "everything" }, true)).toBe(2);
      expect(await said(grant, false)).toBe(0);
      expect(await said(tasksOnly, true)).toBe(0);
      const device = (kind: "home" | "agent-phone") =>
        AgentGrantSchema.parse({
          ...tasksOnly,
          tasks: false,
          resources: [
            {
              kind: "device",
              deviceId: host.getSnapshot().machines.find((m) => m.kind === kind)!.id,
            },
          ],
        });
      expect(await said(device("home"), true)).toBe(2);
      expect(await said(device("agent-phone"), true)).toBe(0);
      expect(await said(device("home"), false)).toBe(0);
      const own = { scope: "selected" as const, tasks: false, resources: [] };
      expect(await said(own, true, { homeRunnerId: null })).toBe(0);
      expect(await said(grant, true, { homeRunnerId: null })).toBe(2);
      expect(await said(own, false, { homeRunnerId: null })).toBe(0);
    } finally {
      host.dispose();
    }
  });
});
