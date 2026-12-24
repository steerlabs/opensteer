import Fastify from "fastify";
import {
  apiVersionHeaders,
  hostApiVersion,
  minimumServedApiVersion,
} from "@opensteer/deployment-authority";
import {
  createId,
  everythingAgentGrant,
  OpensteerError,
  type AuthenticatedSession,
} from "@opensteer/core";
import { allowWith } from "../mcp/connections/connection-approval.test-support.js";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import {
  expectedMutationSessionHeader,
  rpcSuccess,
  type HostApiHandlers,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { HostAuthenticator } from "../identity/auth.js";
import { registerHostApi } from "./host-api-registration.js";
import { injectRpcRequest } from "./test-host-api-request.js";

const canonical = "http://127.0.0.1:4310";
const route = "https://home.connect.example";
const session: AuthenticatedSession = {
  id: createId("authSession"),
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  absoluteExpiresAt: new Date(Date.now() + 3600000).toISOString(),
  user: {
    id: createId("user"),
    displayName: "Owner",
    email: "owner@example.test",
    emailVerified: true,
    disabledAt: null,
    image: null,
  },
};
const commands = [
  { type: "tab.close", tabIds: ["tab-from-list"] },
  {
    type: "plugin.authorization.return",
    attemptId: createIntegrationId("oauthAttempt"),
    returnProof: "r".repeat(43),
  },
  { type: "connection.revoke", connectionId: `mcn_${crypto.randomUUID()}` },
  {
    type: "connection.authorize",
    requestId: "r".repeat(43),
    decision: allowWith(everythingAgentGrant),
  },
  { type: "session.revoke", sessionId: createId("authSession") },
  { type: "plugins.remove", pluginId: "plg_fixture" },
  {
    type: "plugins.connection.set",
    pluginId: "plg_fixture",
    connection: { grant: { scope: "everything" }, accessMode: "approval-required" },
  },
  {
    type: "channel.connection.status.set",
    connectionId: createIntegrationId("connection"),
    status: "revoked",
  },
];

describe("credential-aware command origin protection", () => {
  it.each(commands)("protects $type once using its authenticated credential", async (command) => {
    const dispatch = vi.fn(async () => rpcSuccess({}));
    const authenticator = new HostAuthenticator({
      identity: {
        requireSession: async () => session,
        userSessionProfile: async () => session.user,
        authenticateNativeAccessToken: async () => ({
          sessionId: session.id,
          subject: session.user.id,
          createdAt: new Date(session.createdAt),
          expiresAt: new Date(session.expiresAt),
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
        }),
      } as never,
      personalRemote: {
        authenticateRemoteCredential: async () => session,
        authenticateRemoteSession: async (headers, options) =>
          headers.cookie === "remote=x" && (!options?.mutation || headers.origin === route)
            ? session
            : null,
      },
      publicUrl: new URL(canonical),
    });
    const app = Fastify();
    registerHostApi(app, authenticator, {
      "commands.dispatch": dispatch,
    } as unknown as HostApiHandlers);
    try {
      const payload = { ...command, idempotencyKey: "credential-boundary" };
      for (const headers of [
        { authorization: "Bearer native" },
        { authorization: "Bearer native", cookie: "remote=x", origin: "https://hostile.example" },
        { authorization: "PersonalRemote remote" },
        { cookie: "canonical=x", origin: canonical },
        { cookie: "remote=x", origin: route },
      ]) {
        const response = await injectRpcRequest(app, "commands.dispatch", payload, headers);
        expect(response.statusCode, response.body).toBe(200);
      }
      expect(dispatch).toHaveBeenCalledTimes(5);
      for (const headers of [
        { cookie: "canonical=x", origin: "https://hostile.example" },
        { cookie: "remote=x", origin: "https://hostile.example" },
        { cookie: "canonical=x" },
        { cookie: "remote=x" },
      ]) {
        const response = await injectRpcRequest(app, "commands.dispatch", payload, headers);
        expect(response.statusCode, response.body).toBe(403);
      }
      expect(dispatch).toHaveBeenCalledTimes(5);
    } finally {
      await app.close();
    }
  });
});

it.each([
  ["browser cookie", { cookie: "canonical=x", origin: canonical }],
  ["PersonalRemote header", { authorization: "PersonalRemote remote" }],
  ["Bearer native OAuth", { authorization: "Bearer native" }],
] as const)(
  "checks the expected mutation session against the session authenticated by %s",
  async (_label, headers) => {
    const dispatch = vi.fn(async () => rpcSuccess({}));
    const old = { ...session, id: createId("authSession") };
    const authenticator = new HostAuthenticator({
      identity: {
        requireSession: async () => session,
        userSessionProfile: async () => session.user,
        authenticateNativeAccessToken: async () => ({
          sessionId: session.id,
          subject: session.user.id,
          createdAt: new Date(session.createdAt),
          expiresAt: new Date(session.expiresAt),
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
        }),
      } as never,
      personalRemote: {
        authenticateRemoteCredential: async () => session,
        authenticateRemoteSession: async () => null,
      },
      publicUrl: new URL(canonical),
    });
    const app = Fastify();
    registerHostApi(app, authenticator, {
      "commands.dispatch": dispatch,
    } as unknown as HostApiHandlers);
    try {
      const payload = { ...commands[0], idempotencyKey: "session-bound-test" };
      const refused = await injectRpcRequest(app, "commands.dispatch", payload, {
        ...headers,
        [expectedMutationSessionHeader]: old.id,
      });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json()).toMatchObject({ ok: false, error: { reason: "session-changed" } });
      expect(dispatch).not.toHaveBeenCalled();
      const accepted = await injectRpcRequest(app, "commands.dispatch", payload, {
        ...headers,
        [expectedMutationSessionHeader]: session.id,
      });
      expect(accepted.statusCode, accepted.body).toBe(200);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  },
);

it.each([undefined, "computer-app-installation-invalid"])(
  "logs a refused command at info with reason %s",
  async (reason) => {
    const authenticator = new HostAuthenticator({
      identity: { requireSession: async () => session } as never,
      publicUrl: new URL(canonical),
    });
    const logs: string[] = [];
    const app = Fastify({ logger: { stream: { write: (line: string) => logs.push(line) } } });
    registerHostApi(app, authenticator, {
      "commands.dispatch": async () => {
        throw new OpensteerError({
          code: "bad_request",
          message: "Private refusal detail",
          ...(reason ? { reason } : {}),
        });
      },
    });
    try {
      const response = await injectRpcRequest(
        app,
        "commands.dispatch",
        { type: "tab.close", tabIds: ["tab-from-list"], idempotencyKey: "refusal-log" },
        { cookie: "canonical=x", origin: canonical },
      );
      expect(response.statusCode, response.body).toBe(400);
      expect(logs.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          code: "bad_request",
          level: 30,
          msg: "rpc refused",
          reason: reason ?? null,
          rpc: "commands.dispatch",
        }),
      );
      expect(logs.join("")).not.toContain("Private refusal detail");
    } finally {
      await app.close();
    }
  },
);

it("lets an older app change an agent, but not replace what it may use", async () => {
  const authenticator = new HostAuthenticator({
    identity: { requireSession: async () => session } as never,
    publicUrl: new URL(canonical),
  });
  const app = Fastify();
  const dispatch = vi.fn(async () => rpcSuccess({}));
  registerHostApi(app, authenticator, {
    "commands.dispatch": dispatch,
  } as unknown as HostApiHandlers);
  const send = async (version: number, command: Record<string, unknown>) =>
    (
      await app.inject({
        method: "POST",
        url: "/v1/rpc/commands.dispatch",
        headers: { cookie: "canonical=x", origin: canonical, ...apiVersionHeaders(version) },
        payload: { idempotencyKey: crypto.randomUUID(), ...command },
      })
    ).json<{ ok: boolean; error?: { reason?: string } }>();
  const rename = {
    type: "connection.update",
    connectionId: `mcn_${crypto.randomUUID()}`,
    expectedRevision: 1,
    label: "Research",
  };
  const grant = { scope: "everything" };
  const replaces = [
    { ...rename, grant },
    {
      type: "plugins.connection.set",
      pluginId: "plg_fixture",
      connection: { grant, accessMode: "approval-required" },
    },
  ];
  try {
    expect(await send(minimumServedApiVersion, rename)).toMatchObject({ ok: true });
    for (const command of replaces) {
      dispatch.mockClear();
      expect(await send(minimumServedApiVersion, command)).toMatchObject({
        ok: false,
        error: { reason: "unsupported" },
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(await send(hostApiVersion, command)).toMatchObject({ ok: true });
    }
  } finally {
    await app.close();
  }
});

it("accepts additive fields from a newer app without weakening credentials, approvals or known fields", async () => {
  const authenticator = new HostAuthenticator({
    identity: { requireSession: async () => session } as never,
    publicUrl: new URL(canonical),
  });
  const app = Fastify();
  const read = vi.fn(async () => rpcSuccess({}));
  const dispatch = vi.fn(async () => rpcSuccess({}));
  registerHostApi(app, authenticator, {
    "personal.shell.get": read,
    "personal.readiness.get": read,
    "attention.get": read,
    "commands.dispatch": dispatch,
  } as unknown as HostApiHandlers);
  const headers = {
    cookie: "canonical=x",
    origin: canonical,
    ...apiVersionHeaders({ minimum: hostApiVersion, current: hostApiVersion + 1 }),
  };
  const post = (name: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/v1/rpc/${name}`, headers, payload });
  try {
    const extra = { futureHint: "optional" };
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/rpc/personal.shell.get",
          query: { input: JSON.stringify(extra) },
          headers,
        })
      ).statusCode,
    ).toBe(200);
    expect((await post("attention.get", extra)).statusCode).toBe(200);
    expect(read.mock.calls).toEqual([
      [{}, expect.anything()],
      [{}, expect.anything()],
    ]);
    const selector = {
      kind: "runner",
      environmentId: createId("environment"),
      runnerId: createId("runner"),
    };
    const readiness = (fields: Record<string, unknown>) =>
      app.inject({
        method: "GET",
        url: "/v1/rpc/personal.readiness.get",
        headers,
        query: { input: JSON.stringify({ ...selector, ...fields }) },
      });
    expect((await readiness(extra)).statusCode).toBe(200);
    expect(read).toHaveBeenLastCalledWith(selector, expect.anything());
    expect((await readiness({ ...extra, runtimeId: "mixed" })).statusCode).toBe(400);
    expect((await post("auth.signOut", extra)).statusCode).toBe(400);
    const command = { ...commands[0], idempotencyKey: "newer-client" };
    expect((await post("commands.dispatch", { ...command, ...extra })).statusCode).toBe(200);
    expect(dispatch).toHaveBeenCalledWith(command, expect.anything());
    // Keep approval inputs strict so extra fields never change what the person approved.
    const attach = {
      type: "iphone.screen.attach",
      driverRunnerId: createId("runner"),
      identityHash: "a".repeat(64),
      target: { kind: "new", name: "Phone" },
      idempotencyKey: "newer-attach",
    };
    expect((await post("commands.dispatch", { ...attach, ...extra })).statusCode).toBe(400);
    const attached = await post("commands.dispatch", attach);
    expect(attached.statusCode, attached.body).toBe(200);
    expect(dispatch).toHaveBeenLastCalledWith(attach, expect.anything());
    expect(
      (await post("commands.dispatch", { ...commands[3], idempotencyKey: "approval", ...extra }))
        .statusCode,
    ).toBe(400);
    expect((await post("commands.dispatch", { type: "future.action" })).json()).toMatchObject({
      ok: false,
      error: { reason: "unsupported" },
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    for (const response of [
      await post("future.get", {}),
      await app.inject({ method: "GET", url: "/v1/rpc/future.get", headers }),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        ok: false,
        error: { code: "not_found", reason: "unsupported", retryable: false },
      });
    }
    expect((await app.inject({ method: "GET", url: "/v1/rpc/future.get" })).json()).toMatchObject({
      error: { reason: "unsupported-version" },
    });
  } finally {
    await app.close();
  }
});
