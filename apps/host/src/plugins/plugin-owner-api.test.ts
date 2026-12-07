import { createHash } from "node:crypto";
import { z } from "zod";
import Fastify from "fastify";
import {
  AppIdSchema,
  createId,
  OpensteerError,
  type AuthenticatedSession,
  type UserId,
} from "@opensteer/core";
import {
  hostApi,
  rpcSuccess,
  type HostApiCommand,
  type HostApiServerContext,
  type PluginCommand,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { HostAuthenticator } from "../identity/auth.js";
import { registerHostApi } from "../server/host-api-registration.js";
import { injectRpcRequest } from "../server/test-host-api-request.js";
import { PluginOwnerApi, isPluginCommand, type PluginOwnerApiOptions } from "./plugin-owner-api.js";
import { PluginServiceError } from "./engine-protocol.js";
import type { CommandAuthority } from "../commands/dispatch.js";

const ownerId = createId("user");
const strangerId = createId("user");
const owner = { caller: "personal", mode: "automatic" };
const consent = {
  digest: "c".repeat(64),
  sites: ["https://api.linear.app"],
  credential: "sealed" as const,
};

function session(userId: UserId): AuthenticatedSession {
  return {
    id: createId("authSession"),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: {
      id: userId,
      displayName: "Person",
      email: "person@example.test",
      emailVerified: true,
      disabledAt: null,
      image: null,
    },
  };
}
const context = (userId: UserId) =>
  ({ session: session(userId) }) as unknown as HostApiServerContext;

function plugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Plugin ${id}`,
    slug: id,
    activeVersion: `${id}-v2`,
    requirements: {
      accounts: {
        linear: {
          scope: "app",
          provider: "linear",
          cardinality: "one",
          definition: {
            name: "Linear",
            auth: {
              key: {
                type: "secrets",
                label: "API key",
                fields: {
                  properties: {
                    token: { type: "string", title: "Token" },
                    region: { type: "string" },
                  },
                  required: ["token"],
                },
                plain: ["region"],
              },
              oauth: { type: "oauth2" },
            },
          },
        },
      },
    },
    ...overrides,
  };
}

function setup(
  options: {
    plugins?: number;
    tools?: number;
    versions?: number;
    local?: number;
    engineDown?: boolean;
    staleConsent?: boolean;
    published?: PluginOwnerApiOptions["published"];
    /** Not started yet: a read starts it and the list waits on this. */
    starting?: Promise<void>;
  } = {},
) {
  let engineStatus: "idle" | "ready" = options.starting ? "idle" : "ready";
  const settings = new Map<
    string,
    {
      pluginId: string;
      access: "all" | "read-only" | "off";
      author: "catalog" | "agent";
      versionAuthors: Record<string, "catalog" | "agent">;
    }
  >();
  const service = {
    state: vi.fn(() => ({ status: engineStatus, generation: 1 })),
    installedInventoryEmpty: vi.fn(async () => false),
    installed: vi.fn(async (_input?: unknown, _context?: unknown) => {
      if (options.starting) {
        await options.starting;
        engineStatus = "ready";
      }
      if (options.engineDown) throw new PluginServiceError("unavailable", "Engine stopped");
      return Array.from({ length: options.plugins ?? 3 }, (_, index) => ({
        plugin: plugin(
          `p${index}`,
          index === 1
            ? { activeVersion: null }
            : index === 2
              ? { requirements: { accounts: {} } }
              : {},
        ),
        links:
          index === 0
            ? [
                {
                  requirement: "linear",
                  scope: "app",
                  account: "acc1",
                  current: !options.staleConsent,
                },
              ]
            : [],
        readiness:
          index === 2
            ? {}
            : {
                linear: {
                  state:
                    index !== 0
                      ? "required-but-missing"
                      : options.staleConsent
                        ? "consent-needs-review"
                        : "usable",
                  consent,
                },
              },
      }));
    }),
    detail: vi.fn(async ({ plugin: id }: { plugin: string }) => ({
      plugin: plugin(id),
      links: [
        {
          requirement: "linear",
          scope: "app",
          account: "acc1",
          current: false,
        },
      ],
      readiness: { linear: { state: "consent-needs-review", consent } },
      tools: {
        version: "v",
        items: Array.from({ length: options.tools ?? 2 }, (_, index) => ({
          name: `tool_${index}`,
          readOnly: index % 2 === 0,
        })),
      },
      skills: {
        revision: "a".repeat(64),
        app: { id, name: `Plugin ${id}`, slug: id },
        version: `${id}-v2`,
        skills: [{ name: "triage", description: "How to triage" }],
      },
      versions: Array.from({ length: options.versions ?? 2 }, (_, index) => ({
        id: `${id}-v${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 9, 1) + index * 3_600_000).toISOString(),
      })),
      schedules: [],
      webhooks: [],
      workflows: [],
      hasPage: true,
      toolCount: options.tools ?? 2,
      skillCount: 1,
      versionCount: options.versions ?? 2,
    })),
    scheduleApprovals: vi.fn(async (_input: unknown) => ({
      runs: [] as unknown[],
      next: null as string | null,
    })),
    detailSection: vi.fn(
      async (input: {
        plugin: string;
        section: "tools" | "skills" | "versions";
        cursor?: string;
      }) => {
        const { detailSection } = await import("./engine-detail.js");
        return detailSection(
          await service.detail({ plugin: input.plugin }),
          input.section,
          input.cursor,
        );
      },
    ),
    catalogList: vi.fn(async () => ({
      items: [
        {
          id: "linear",
          package: "@x/linear",
          name: "Linear",
          description: "d",
          icons: [
            { src: "https://catalog.example/icons/dark.svg", theme: "dark" },
            { src: "https://catalog.example/icons/light.svg", theme: "light" },
          ],
          auth: [{ method: "key", kind: "secrets" }],
        },
      ],
      cursor: "next-page" as string | null,
      feed: { status: "listed" },
    })),
    catalogDetail: vi.fn(),
    icons: vi.fn(async ({ refs }: { refs: string[] }) => ({
      icons: refs.map((ref) => ({ ref, image: "data:image/webp;base64,UklGRg==" })),
    })),
    install: vi.fn(async (input: { kind: string }, _context: unknown) => ({
      status: "installed" as const,
      plugin: plugin("new"),
      version: { id: "new-v1" },
      origin: input.kind,
    })),
    activate: vi.fn(async () => null),
    remove: vi.fn(async () => null),
    accounts: vi.fn(async () => [
      { id: "acc1", provider: "linear", label: "Work" },
      { id: "acc9", provider: "old_crm", label: "Orphan" },
    ]),
    createApiKeyAccount: vi.fn(async () => ({ id: "acc2", provider: "linear", label: "New" })),
    removeAccount: vi.fn(async () => null),
    reviewAccountLink: vi.fn(async () => consent),
    linkAccount: vi.fn(async () => consent),
    unlinkAccount: vi.fn(async () => null),
    manage: vi.fn(async (input: unknown, _context: unknown): Promise<unknown> => {
      const { operation } = z.object({ operation: z.string() }).parse(input);
      return operation === "schedules.answer"
        ? {
            id: "r1",
            scheduleId: "schedule1",
            app: "p0",
            owner: "personal",
            name: "w",
            status: "denied",
            scheduledAt: "2026-11-01T00:00:00.000Z",
            startedAt: "2026-11-01T00:00:00.000Z",
            finishedAt: "2026-11-01T00:00:00.000Z",
            expiresAt: null,
            requestId: null,
            failure: null,
          }
        : {
            id: "run1",
            app: "p0",
            version: "p0-v2",
            workflow: "w",
            status: "queued",
            createdAt: "2026-11-01T00:00:00.000Z",
          };
    }),
  };
  const store = {
    settings: vi.fn(async () => [...settings.values()].map(({ versionAuthors: _, ...row }) => row)),
    versionAuthors: vi.fn(
      async (_owner: UserId, versions: readonly { pluginId: string; version: string }[]) =>
        new Map(
          versions.flatMap(({ pluginId, version }) => {
            const author = settings.get(pluginId)?.versionAuthors[version];
            return author ? [[`${pluginId}\u0000${version}`, author] as const] : [];
          }),
        ),
    ),
    setAccess: vi.fn(
      async (_owner: UserId, pluginId: string, access: "all" | "read-only" | "off") => {
        settings.set(pluginId, {
          pluginId,
          author: "agent",
          versionAuthors: {},
          ...settings.get(pluginId),
          access,
        });
      },
    ),
  };
  const accountLinked = vi.fn(async () => {});
  const changed = vi.fn();
  const localTools = vi.fn(async () =>
    Array.from({ length: options.local ?? 1 }, (_, index) => ({
      id: `app_device_con${index}`,
      kind: "device-app" as const,
      name: `calendar-mac-${String(index).padStart(3, "0")}`,
      title: "Calendar on Mac",
      computer: { id: "run_1", name: "Mac" },
      unavailable: index === 0 ? null : "Mac is offline.",
      tools: Array.from({ length: 600 }, (_, tool) => ({
        name: `tool_${tool}`,
        readOnly: tool % 2 === 0,
      })),
    })),
  );
  const engineIds = Array.from({ length: options.plugins ?? 3 }, (_, index) => `p${index}`);
  const registry = {
    enginePage: vi.fn(async () => undefined),
    engineVersion: vi.fn(
      async (_owner: UserId, pluginId: string, version: number) => `${pluginId}-v${version}`,
    ),
    inventory: vi.fn(async (_owner: UserId, pluginId?: string) =>
      engineIds
        .filter((id) => pluginId === undefined || id === pluginId)
        .map((id) => ({
          id,
          name: `Plugin ${id}`,
          namespace: null,
          threadId: null,
          updatedAt: new Date(Date.UTC(2026, 9, 1)),
          version: id === "p1" ? null : 2,
          sandbox: true,
          server: null,
          hasPage: false,
        })),
    ),
    versions: vi.fn(async (_owner: UserId, pluginId: string) =>
      Array.from({ length: options.versions ?? 2 }, (_, index) => ({
        version: (options.versions ?? 2) - index,
        createdAt: new Date(
          Date.UTC(2026, 9, 1) + ((options.versions ?? 2) - index - 1) * 3_600_000,
        ),
        createdByRun: null,
        deploymentId: `${pluginId}-v${(options.versions ?? 2) - index}`,
        active: (options.versions ?? 2) - index === 2,
      })),
    ),
  };
  const api = new PluginOwnerApi({
    service: service as never,
    registry: registry as never,
    ...(options.published ? { published: options.published } : {}),
    settings: store as never,
    accountLinked,
    assertOwner: async (userId) => {
      if (userId !== ownerId)
        throw new OpensteerError({ code: "forbidden", message: "Owner only" });
    },
    localTools,
    changed,
  });
  return { api, service, store, settings, accountLinked, changed, localTools, registry };
}

type Unkeyed = PluginCommand extends infer C
  ? C extends PluginCommand
    ? Omit<C, "idempotencyKey">
    : never
  : never;
const run = (api: PluginOwnerApi, command: Unkeyed, key: string = crypto.randomUUID()) =>
  api.command({ ...command, idempotencyKey: key } as PluginCommand, context(ownerId));

it("publishes and manages a server through its registry identity", async () => {
  const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
  const deviceId = createId("device");
  const runnerId = createId("runner");
  const publish = vi.fn(async () => ({ appId: pluginId, version: 2 }));
  const apps = {
    publish,
    preparePages: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    delete: vi.fn(),
    rollback: vi.fn(),
    place: vi.fn(),
    deployHosted: vi.fn(),
    cancelHosted: vi.fn(),
    removeHosted: vi.fn(),
    read: vi.fn(),
    list: vi.fn(async () => []),
    rename: vi.fn(),
    grantAccess: vi.fn(),
    revokeAccess: vi.fn(),
    hostedLogs: vi.fn(),
  };
  const { api } = setup({
    published: {
      apps,
      registry: {
        backend: async () => ({
          kind: "app",
          legacyId: pluginId,
          packageId: null,
          activeVersion: 2,
        }),
        engineVersion: vi.fn(),
        enginePublishedVersion: vi.fn(),
        admitPublication: vi.fn(),
        packageServer: vi.fn(),
        rename: vi.fn(),
      },
      servers: {
        requestState: vi.fn(),
        place: vi.fn(),
        activateVersion: vi.fn(),
        prepareVersionActivation: vi.fn(),
        setServerSecrets: vi.fn(),
        serverSecrets: vi.fn(),
      },
      packages: { add: vi.fn(), removePlugin: vi.fn(), removePublishedServer: vi.fn() },
      deviceRunner: async () => runnerId,
    },
  });
  await expect(
    run(
      api,
      {
        type: "plugins.publish",
        name: "Local app",
        parts: {
          server: {
            kind: "start",
            targetDeviceId: deviceId,
            source: "/srv/app",
            sourceOnTarget: true,
            start: "node server.js",
            page: true,
          },
        },
      },
      "publish-local",
    ),
  ).resolves.toEqual({ type: "plugins.publish", pluginId, version: 2 });
  const actor = { kind: "person", ownerId };
  expect(publish).toHaveBeenCalledWith(
    actor,
    "publish-local",
    {
      appId: undefined,
      name: "Local app",
      path: "/srv/app",
      start: "node server.js",
    },
    { targetRunnerId: runnerId, sourceOnTarget: true },
  );
  await run(api, { type: "plugins.server.start", pluginId });
  await run(api, { type: "plugins.server.stop", pluginId });
  await run(api, { type: "plugins.version.activate", pluginId, version: 1 });
  await run(api, { type: "plugins.remove", pluginId });
  expect(apps.start).toHaveBeenCalledWith(actor, pluginId);
  expect(apps.stop).toHaveBeenCalledWith(actor, pluginId);
  expect(apps.rollback).toHaveBeenCalledWith(ownerId, pluginId, 1);
  expect(apps.delete).toHaveBeenCalledWith(actor, pluginId);
  // An agent's removal comes through the command door: the app's store admits that command
  // again where it deletes, never the person's authority.
  const authority = {
    caller: { kind: "run", key: "run:remover", userId: ownerId },
    subject: { kind: "mcp", callerKey: "run:remover" },
    identity: {},
  } as unknown as CommandAuthority;
  const remove = { type: "plugins.remove", idempotencyKey: "agent-remove", pluginId } as const;
  await expect(api.serverCommand(remove, authority)).resolves.toEqual({ type: "plugins.remove" });
  expect(apps.delete).toHaveBeenLastCalledWith(
    { kind: "command", authority, command: remove },
    pluginId,
  );
});

it("publishes an attached MCP server with static pages in the same registration", async () => {
  const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
  const deviceId = createId("device");
  const runnerId = createId("runner");
  const packageId = "package";
  const html = { sha256: "a".repeat(64), sizeBytes: 15 };
  const register = vi.fn(async () => ({
    server: {
      name: "Tool and page",
      pluginId: packageId,
      path: "tools.local",
      computer: "Computer",
      computerId: deviceId,
      kind: "loopback" as const,
      state: "approved" as const,
    },
    issues: [],
    next: "Ready",
  }));
  const preparePages = vi.fn(async () => ({ html }));
  const admitPublication = vi.fn();
  const { api } = setup({
    published: {
      apps: {
        preparePages,
        publish: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        delete: vi.fn(),
        rollback: vi.fn(),
        place: vi.fn(),
        deployHosted: vi.fn(),
        cancelHosted: vi.fn(),
        removeHosted: vi.fn(),
        read: vi.fn(),
        list: vi.fn(async () => []),
        rename: vi.fn(),
        grantAccess: vi.fn(),
        revokeAccess: vi.fn(),
        hostedLogs: vi.fn(),
      },
      registry: {
        backend: vi.fn(),
        engineVersion: vi.fn(),
        enginePublishedVersion: vi.fn(),
        admitPublication,
        packageServer: vi.fn(async () => ({ id: pluginId, activeVersion: 1 })),
        rename: vi.fn(),
      },
      servers: {
        requestState: vi.fn(),
        place: vi.fn(),
        activateVersion: vi.fn(),
        prepareVersionActivation: vi.fn(),
        setServerSecrets: vi.fn(),
        serverSecrets: vi.fn(),
      },
      packages: { add: register, removePlugin: vi.fn(), removePublishedServer: vi.fn() },
      deviceRunner: async () => runnerId,
    },
  });
  const pages = { path: "ui/index.html" };
  const server = {
    kind: "attach" as const,
    targetDeviceId: deviceId,
    url: "http://127.0.0.1:4100/mcp",
  };
  await expect(
    run(
      api,
      {
        type: "plugins.publish",
        name: "Tool and page",
        parts: { pages, server },
      },
      "composite",
    ),
  ).resolves.toEqual({ type: "plugins.publish", pluginId, version: 1 });
  expect(admitPublication).toHaveBeenCalledWith(ownerId, { kind: "person" }, expect.any(Object));
  expect(preparePages).toHaveBeenCalledWith(pages, {});
  expect(register).toHaveBeenCalledWith(
    { userId: ownerId },
    { name: "Tool and page", computerId: deviceId, url: server.url },
    "composite",
    undefined,
    expect.objectContaining({ pages: html }),
  );
});

/** The owner API behind the Host's RPC routes, as a signed-in owner's client reaches it. */
function hostWire(api: PluginOwnerApi) {
  const authenticator = new HostAuthenticator({
    identity: {
      requireSession: async () => session(ownerId),
      userSessionProfile: async () => session(ownerId).user,
      authenticateNativeAccessToken: async () => {
        const value = session(ownerId);
        return {
          sessionId: value.id,
          subject: value.user.id,
          createdAt: new Date(value.createdAt),
          expiresAt: new Date(value.expiresAt),
          absoluteExpiresAt: new Date(value.absoluteExpiresAt),
        };
      },
    } as never,
    publicUrl: new URL("http://127.0.0.1:4310"),
  });
  const app = Fastify();
  registerHostApi(app, authenticator, {
    ...api.reads(),
    "commands.dispatch": async (command: HostApiCommand, ctx: HostApiServerContext) =>
      rpcSuccess(isPluginCommand(command) ? await api.command(command, ctx) : { type: "x" }),
  } as never);
  return { app, headers: { authorization: "Bearer native" } };
}

describe("the person's plugin API", () => {
  it("refuses anyone but the personal owner before reaching the engine", async () => {
    const { api, service } = setup();
    await expect(api.reads()["plugins.installed.list"]({}, context(strangerId))).rejects.toThrow(
      "Owner only",
    );
    await expect(
      api.command(
        { type: "plugins.remove", idempotencyKey: "k", pluginId: "p0" },
        context(strangerId),
      ),
    ).rejects.toThrow("Owner only");
    expect(service.installed).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
  });

  it("answers no workflow runs for a plugin without a sandbox, without asking the engine", async () => {
    const { api, service, registry } = setup();
    registry.inventory.mockResolvedValueOnce([
      {
        id: "p0",
        name: "Static page",
        namespace: null,
        threadId: null,
        updatedAt: new Date(Date.UTC(2026, 9, 1)),
        version: 1,
        pageSource: "pages",
        sandbox: false,
        server: null,
        hasPage: true,
      },
    ] as never);
    expect(
      await api.reads()["plugins.workflow.runs"]({ pluginId: "p0" }, context(ownerId)),
    ).toEqual({ ok: true, data: { runs: [], cursor: null } });
    registry.inventory.mockResolvedValueOnce([]);
    await expect(
      api.reads()["plugins.workflow.runs"]({ pluginId: "gone" }, context(ownerId)),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(service.manage).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "workflowRuns.list" }),
      expect.anything(),
    );
  });

  it("refuses a caller context a client tries to supply", async () => {
    const { api, service } = setup();
    const { app, headers } = hostWire(api);
    try {
      const smuggled = [
        injectRpcRequest(
          app,
          "plugins.get",
          { pluginId: "p0", caller: "agent:x", mode: "ask" },
          headers,
        ),
        injectRpcRequest(
          app,
          "commands.dispatch",
          { type: "plugins.remove", idempotencyKey: "k", pluginId: "p0", context: owner },
          headers,
        ),
      ];
      for (const response of await Promise.all(smuggled)) expect(response.statusCode).toBe(400);
      expect(service.detail).not.toHaveBeenCalled();
      expect(service.remove).not.toHaveBeenCalled();
      const allowed = await injectRpcRequest(app, "plugins.get", { pluginId: "p0" }, headers);
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(service.detail).toHaveBeenCalledWith({ plugin: "p0" }, owner, undefined);
    } finally {
      await app.close();
    }
  });

  it("pages the installed list so every plugin is reachable, those needing the person first", async () => {
    const { api } = setup({ plugins: 130 });
    const reads = api.reads();
    const first = await reads["plugins.installed.list"]({}, context(ownerId));
    if (!first.ok) throw new Error("refused");
    const view = hostApi["plugins.installed.list"].success.parse(first.data);
    expect(view.engine).toEqual({ status: "ready" });
    expect(view.plugins).toHaveLength(50);
    expect(view.plugins!.slice(0, 2).map(({ status }) => status)).not.toContain("ready");
    const seen = [...view.plugins!];
    let cursor = view.cursor;
    while (cursor) {
      const page = await reads["plugins.installed.page"]({ cursor }, context(ownerId));
      if (!page.ok) throw new Error("refused");
      seen.push(...hostApi["plugins.installed.page"].success.parse(page.data).plugins);
      cursor = page.data.cursor;
    }
    expect(new Set(seen.map(({ id }) => id)).size).toBe(130);
    expect(seen).toHaveLength(130);
    // Everything that needs the person comes before anything ready.
    expect(seen.findIndex(({ status }) => status === "ready")).toBe(128);
    const byId = new Map(seen.map((entry) => [entry.id, entry]));
    expect(byId.get("p0")).toMatchObject({
      status: "ready",
      accounts: { required: 1, linked: 1 },
    });
    expect(byId.get("p1")).toMatchObject({ status: "not-built" });
    await expect(
      reads["plugins.installed.page"]({ cursor: "bm90LWEtY3Vyc29y" }, context(ownerId)),
    ).rejects.toMatchObject({ code: "bad_request", reason: "plugin-cursor-stale" });
  });

  it("lists local tools as counted summaries without waiting for the engine to start", async () => {
    const started = Promise.withResolvers<void>();
    const { api, service, changed } = setup({ starting: started.promise, local: 120 });
    await run(api, { type: "plugins.access.set", pluginId: "app_device_con0", access: "off" });
    changed.mockClear();
    const result = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    if (!result.ok) throw new Error("refused");
    const view = hostApi["plugins.installed.list"].success.parse(result.data);
    expect(view).toMatchObject({ engine: { status: "starting" }, plugins: [], cursor: null });
    expect(view.local).toHaveLength(100);
    expect(view.local[0]).toEqual({
      id: "app_device_con0",
      kind: "device-app",
      name: "calendar-mac-000",
      title: "Calendar on Mac",
      computer: { id: "run_1", name: "Mac" },
      unavailable: null,
      toolCount: 600,
      readOnlyToolCount: 300,
      access: "off",
    });
    // A second open while it starts does not start it again.
    await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(service.installed).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    started.resolve();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(ownerId), { timeout: 1_000 });
    const ready = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(ready.ok && ready.data.plugins).toHaveLength(3);
  });

  it("keeps local tools listed while the engine is down", async () => {
    const { api } = setup({ engineDown: true });
    const result = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(result.ok && result.data).toMatchObject({
      plugins: [],
      local: [{ id: "app_device_con0" }],
    });
  });

  it("sends a detail's first tools, skills and versions and pages the rest to the end", async () => {
    const { api } = setup({ tools: 600, versions: 75 });
    const reads = api.reads();
    const result = await reads["plugins.get"]({ pluginId: "p0" }, context(ownerId));
    if (!result.ok) throw new Error("refused");
    const view = hostApi["plugins.get"].success.parse(result.data);
    expect(view.tools?.map(({ name }) => name)).toEqual(
      Array.from({ length: 600 }, (_, index) => `tool_${index}`)
        .sort()
        .slice(0, 8),
    );
    expect(view).toMatchObject({ toolCount: 600, skillCount: 1, versionCount: 75 });
    expect(view.versions.map(({ id, active }) => [id, active])).toEqual([
      ["p0-v75", false],
      ["p0-v74", false],
      ["p0-v73", false],
      ["p0-v72", false],
      ["p0-v71", false],
    ]);
    const all = async (
      read: (cursor: string | undefined) => Promise<{ ids: string[]; cursor: string | null }>,
    ) => {
      const items: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await read(cursor);
        items.push(...page.ids);
        cursor = page.cursor ?? undefined;
      } while (cursor);
      return items;
    };
    const target = (cursor: string | undefined) => ({
      pluginId: "p0",
      ...(cursor ? { cursor } : {}),
    });
    const tools = await all(async (cursor) => {
      const page = await reads["plugins.tools.list"](target(cursor), context(ownerId));
      if (!page.ok) throw new Error("refused");
      const data = hostApi["plugins.tools.list"].success.parse(page.data);
      return { ids: data.tools.map(({ name }) => name), cursor: data.cursor };
    });
    expect(tools).toHaveLength(600);
    expect(new Set(tools).size).toBe(600);
    const versions = await all(async (cursor) => {
      const page = await reads["plugins.versions.list"](target(cursor), context(ownerId));
      if (!page.ok) throw new Error("refused");
      const data = hostApi["plugins.versions.list"].success.parse(page.data);
      return { ids: data.versions.map(({ id }) => id), cursor: data.cursor };
    });
    expect(versions).toHaveLength(75);
    expect(versions[74]).toBe("p0-v1");
    // A cursor from one plugin's list never reads as another's.
    const page = await reads["plugins.tools.list"]({ pluginId: "p0" }, context(ownerId));
    await expect(
      reads["plugins.tools.list"](
        { pluginId: "p3", cursor: page.ok ? page.data.cursor! : "x" },
        context(ownerId),
      ),
    ).rejects.toMatchObject({ reason: "plugin-cursor-stale" });
    expect(view.requirements[0]).toMatchObject({
      providerName: "Linear",
      consent,
      links: [{ account: { id: "acc1", label: "Work" }, current: false }],
    });
    expect(view.page).toEqual({
      reference: { kind: "plugin", pluginId: "p0" },
      unavailable: expect.any(String),
    });
  });

  it("reads pending schedule approvals beside history when declarations are unavailable", async () => {
    const { api, service } = setup();
    const run = {
      id: "pending",
      scheduleId: "schedule1",
      app: "p0",
      owner: "personal",
      name: "reviewed",
      status: "awaiting-approval",
      scheduledAt: "2026-10-01T00:00:00.000Z",
      startedAt: "2026-10-01T00:00:00.000Z",
      finishedAt: null,
      expiresAt: "2026-12-01T00:00:00.000Z",
      requestId: "request1",
      failure: null,
    };
    service.detail.mockRejectedValue(new Error("Declarations unavailable"));
    service.scheduleApprovals.mockResolvedValue({ runs: [run], next: "more-pending" });
    service.manage.mockImplementation(async (input) => {
      const operation = z.object({ operation: z.string() }).parse(input).operation;
      if (operation === "schedules.approval")
        return {
          run,
          expiresAt: 1796083200000,
          invocation: { app: "p0", tool: "reviewed", input: { source: "saved" } },
        };
      return [
        { ...run, id: "pending-outside-page" },
        ...Array.from({ length: 49 }, (_, index) => ({
          ...run,
          id: `finished-${index}`,
          status: "succeeded",
          scheduledAt: "2026-11-01T00:00:00.000Z",
        })),
      ];
    });
    const result = await api.reads()["plugins.schedule.runs"]({ pluginId: "p0" }, context(ownerId));
    expect(result.ok && result.data).toMatchObject({
      cursor: "more-pending",
      pending: [{ id: "pending", approval: { tool: "reviewed", arguments: { source: "saved" } } }],
      runs: [
        { id: "pending-outside-page", status: "awaiting-approval", approval: null },
        ...Array.from({ length: 49 }, (_, index) => ({ id: `finished-${index}` })),
      ],
    });
    expect(service.manage.mock.calls).toEqual([
      [{ operation: "schedules.runs", input: { app: "p0", limit: 50 } }, owner],
      [{ operation: "schedules.approval", input: { run: "pending" } }, owner],
    ]);
    expect(service.detail).not.toHaveBeenCalled();
    service.manage.mockClear();
    service.scheduleApprovals.mockResolvedValue({ runs: [], next: null });
    const more = await api
      .reads()
      ["plugins.schedule.runs"]({ pluginId: "p0", cursor: "more-pending" }, context(ownerId));
    expect(more.ok && more.data).toEqual({ pending: [], runs: [], cursor: null });
    expect(service.scheduleApprovals).toHaveBeenLastCalledWith(
      { plugin: "p0", cursor: "more-pending" },
      owner,
    );
    expect(service.manage).not.toHaveBeenCalled();
  });

  it("uses readiness for the owner detail and the installed list", async () => {
    const { api, service } = setup({ staleConsent: true });
    const installed = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(installed.ok && installed.data.plugins?.find(({ id }) => id === "p0")).toMatchObject({
      status: "needs-account",
      accountReadiness: "consent-needs-review",
    });
    const detail = await api.detail(ownerId, "p0");
    expect(detail.plugin).toMatchObject({
      status: "needs-account",
      accountReadiness: "consent-needs-review",
    });
    expect(detail.requirements[0]?.links[0]?.current).toBe(false);
    expect(service.reviewAccountLink).not.toHaveBeenCalled();
  });

  it("lists saved accounts with their provider's name and the plugins they serve, in one read", async () => {
    const { api, service } = setup();
    const result = await api.reads()["plugins.accounts.list"]({}, context(ownerId));
    if (!result.ok) throw new Error("refused");
    expect(hostApi["plugins.accounts.list"].success.parse(result.data).accounts).toEqual([
      {
        id: "acc1",
        provider: "linear",
        providerName: "Linear",
        label: "Work",
        links: [{ pluginId: "p0", pluginName: "Plugin p0" }],
      },
      { id: "acc9", provider: "old_crm", providerName: "Old crm", label: "Orphan", links: [] },
    ]);
    expect(service.detail).not.toHaveBeenCalled();
  });

  it("pages the catalog through the engine with the Host's cursor", async () => {
    const { api, service } = setup();
    const result = await api
      .reads()
      ["plugins.catalog.list"]({ search: " lin ", cursor: "abc", limit: 20 }, context(ownerId));
    expect(service.catalogList).toHaveBeenCalledWith(
      { search: "lin", cursor: "abc", limit: 20 },
      owner,
    );
    expect(result.ok && result.data).toEqual({
      items: [
        {
          id: "linear",
          name: "Linear",
          description: "d",
          // The tile is light in both themes, so the light variant is the one drawn.
          icon: null,
          iconRef: createHash("sha256")
            .update("catalog\nhttps://catalog.example/icons/light.svg")
            .digest("base64url"),
          auth: [{ method: "key", kind: "secrets", label: "API key" }],
        },
      ],
      cursor: "next-page",
      catalog: "listed",
    });
  });

  it("reads icons from the engine for the person alone", async () => {
    const { api, service } = setup();
    const ref = "a".repeat(43);
    await expect(
      api.reads()["plugins.icons.get"]({ refs: [ref] }, context(strangerId)),
    ).rejects.toThrow("Owner only");
    expect(service.icons).not.toHaveBeenCalled();
    const result = await api.reads()["plugins.icons.get"]({ refs: [ref] }, context(ownerId));
    expect(service.icons).toHaveBeenCalledWith({ refs: [ref] }, owner);
    expect(result.ok && hostApi["plugins.icons.get"].success.parse(result.data)).toEqual({
      icons: [{ ref, image: "data:image/webp;base64,UklGRg==" }],
    });
  });

  it("says the catalog can't be reached when the engine could not read its feed", async () => {
    const { api, service } = setup();
    for (const status of ["unavailable", "off"] as const) {
      service.catalogList.mockResolvedValueOnce({ items: [], cursor: null, feed: { status } });
      const result = await api.reads()["plugins.catalog.list"]({}, context(ownerId));
      expect(result.ok && result.data).toEqual({ items: [], cursor: null, catalog: "unavailable" });
    }
  });

  it("offers the API-key methods it can draw, with their fields, and says a sign-in exists", async () => {
    const { api } = setup();
    const result = await api
      .reads()
      ["plugins.account.review"](
        { pluginId: "p0", requirement: "linear", scope: "app" },
        context(ownerId),
      );
    expect(result.ok && result.data.methods).toEqual([
      {
        method: "key",
        label: "API key",
        fields: [
          {
            name: "token",
            title: "Token",
            description: null,
            type: "string",
            choices: null,
            required: true,
            plain: false,
          },
          {
            name: "region",
            title: "region",
            description: null,
            type: "string",
            choices: null,
            required: false,
            plain: true,
          },
        ],
      },
    ]);
    expect(result.ok && result.data.signIn).toBe(true);
    expect(result.ok && result.data.accounts).toEqual([
      { id: "acc1", provider: "linear", label: "Work" },
    ]);
  });

  it("installs and activates through the engine, which records each version's author", async () => {
    const { api, service, changed } = setup();
    await run(
      api,
      { type: "plugins.install", source: { kind: "catalog", catalogId: "linear" } },
      "catalog-install",
    );
    await run(
      api,
      {
        type: "plugins.install",
        source: { kind: "openapi", url: "https://api.example.com/openapi.json", name: "Example" },
      },
      "url-install",
    );
    expect(service.install.mock.calls.map(([input, context]) => [input, context])).toEqual([
      [
        {
          kind: "catalog",
          id: "linear",
          key: JSON.stringify([ownerId, "plugins.install", "catalog-install"]),
        },
        owner,
      ],
      [
        {
          kind: "openapi",
          url: "https://api.example.com/openapi.json",
          name: "Example",
          key: JSON.stringify([ownerId, "plugins.install", "url-install"]),
        },
        owner,
      ],
    ]);
    await run(api, { type: "plugins.version.activate", pluginId: "p0", version: 1 });
    expect(service.activate).toHaveBeenCalledWith({ plugin: "p0", version: "p0-v1" }, owner);
    // The engine records the author of the version that became active, with its activation.
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("says plainly why a version change was refused, and keeps other engine failures generic", async () => {
    const { api, service } = setup();
    const { app, headers } = hostWire(api);
    // Each error arrives as the engine's IPC projection sends an SDK failure: its tag and a
    // generic message.
    const refusal = async (tag: string) => {
      service.activate.mockRejectedValueOnce(
        new PluginServiceError("engine", "Plugin engine operation failed", tag),
      );
      const response = await injectRpcRequest(
        app,
        "commands.dispatch",
        {
          type: "plugins.version.activate",
          idempotencyKey: crypto.randomUUID(),
          pluginId: "p0",
          version: 1,
        },
        headers,
      );
      return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
    };
    try {
      const incompatible = await refusal("VersionBuildFailed");
      expect(incompatible.status).toBe(409);
      expect(incompatible.body).toMatchObject({
        error: {
          code: "conflict",
          reason: "plugin-version-incompatible",
          message:
            "That older version isn't compatible with this plugin's data, so it can't be restored. The current version is still active.",
        },
      });
      const changed = await refusal("AppVersionChanged");
      expect(changed.status).toBe(409);
      expect(changed.body).toMatchObject({
        error: {
          code: "conflict",
          reason: "plugin-version-changed",
          message: "Another change to this plugin finished first. Try again.",
        },
      });
      for (const tag of ["StorageError", "RuntimeProtocolFailed"])
        expect(await refusal(tag)).toMatchObject({
          status: 409,
          body: {
            error: {
              code: "conflict",
              reason: "plugin-engine",
              message: "Plugin engine operation failed",
            },
          },
        });
    } finally {
      await app.close();
    }
  });

  it("answers a retried command with the first attempt instead of repeating it", async () => {
    const { api, service } = setup();
    const command = {
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "linear" },
    } as const;
    const [first, second] = await Promise.all([
      run(api, command, "same"),
      run(api, command, "same"),
    ]);
    expect(second).toEqual(first);
    expect(service.install).toHaveBeenCalledTimes(1);
  });

  it("fulfils waiting Requests only after a person-reviewed link commits", async () => {
    const { api, service, accountLinked } = setup();
    const target = { pluginId: "p0", requirement: "linear", scope: "app" as const };
    await run(api, { type: "plugins.account.link", ...target, accountId: "acc1", consent });
    expect(service.linkAccount).toHaveBeenCalledWith(
      { plugin: "p0", requirement: "linear", scope: "app", account: "acc1", consent },
      owner,
    );
    expect(accountLinked).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: ownerId,
        plugin: "p0",
        requirement: "linear",
        scope: "app",
        consent,
      }),
    );

    await run(
      api,
      {
        type: "plugins.account.create",
        provider: "linear",
        method: "key",
        fields: { token: "secret" },
        link: { ...target, consent },
      },
      "create-account",
    );
    expect(service.createApiKeyAccount).toHaveBeenCalledWith(
      {
        provider: "linear",
        method: "key",
        fields: { token: "secret" },
        key: JSON.stringify([ownerId, "plugins.account.create", "create-account"]),
      },
      owner,
    );
    expect(service.linkAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({ account: "acc2" }),
      owner,
    );
    expect(accountLinked).toHaveBeenCalledTimes(2);

    service.linkAccount.mockRejectedValueOnce(
      new (await import("./engine-protocol.js")).PluginServiceError("consent-changed", "changed"),
    );
    await expect(
      run(api, { type: "plugins.account.link", ...target, accountId: "acc1", consent }),
    ).rejects.toMatchObject({ code: "conflict", reason: "plugin-consent-changed" });
    expect(accountLinked).toHaveBeenCalledTimes(2);
  });

  it("keeps agent access in Host settings and drives engine controls as the owner", async () => {
    const { api, service, store } = setup();
    const result = await run(api, {
      type: "plugins.access.set",
      pluginId: "p0",
      access: "read-only",
    });
    expect(result).toEqual({ type: "plugins.access.set", access: "read-only" });
    expect(store.setAccess).toHaveBeenCalledWith(ownerId, "p0", "read-only");
    await run(api, {
      type: "plugins.schedule.answer",
      pluginId: "p0",
      runId: "r1",
      action: "decline",
    });
    await run(
      api,
      { type: "plugins.workflow.start", pluginId: "p0", workflow: "w", input: { a: 1 } },
      "wk",
    );
    await run(api, {
      type: "plugins.account.unlink",
      pluginId: "p0",
      requirement: "linear",
      scope: "app",
      accountId: "acc1",
    });
    expect(service.manage.mock.calls.map(([input, context]) => [input, context])).toEqual([
      [{ operation: "schedules.answer", input: { run: "r1", action: "decline" } }, owner],
      [
        {
          operation: "workflowRuns.start",
          input: {
            app: "p0",
            workflow: "w",
            input: { a: 1 },
            key: createHash("sha256")
              .update(JSON.stringify([ownerId, "plugins.workflow.start", "wk"]))
              .digest("hex"),
          },
        },
        owner,
      ],
    ]);
    expect(service.unlinkAccount).toHaveBeenCalledWith(
      { plugin: "p0", requirement: "linear", scope: "app", account: "acc1" },
      owner,
    );
  });
});

describe("one catalogue for every plugin", () => {
  it("lists installed plugins filtered by name and by whether they have a page", async () => {
    const { api } = setup();
    const reads = api.reads();
    const named = await reads["plugins.installed.list"]({ query: "plugin p1" }, context(ownerId));
    if (!named.ok) throw new Error("refused");
    expect(named.data.plugins?.map(({ id }) => id)).toEqual(["p1"]);
    expect(named.data.plugins?.[0]).toMatchObject({
      version: null,
      hasPage: false,
      taskId: null,
      server: null,
    });
    const paged = await reads["plugins.installed.list"]({ hasPage: true }, context(ownerId));
    if (!paged.ok) throw new Error("refused");
    expect(paged.data.plugins).toEqual([]);
    const all = await reads["plugins.installed.list"]({ hasPage: false }, context(ownerId));
    if (!all.ok) throw new Error("refused");
    expect(all.data.plugins?.map(({ id }) => id).sort()).toEqual(["p0", "p1", "p2"]);
  });

  it("reads a device's data tools under Devices, and nothing that is not one", async () => {
    const { api, localTools } = setup({ local: 2 });
    const reads = api.reads();
    const result = await reads["devices.data-tools.get"](
      { id: "app_device_con1" },
      context(ownerId),
    );
    if (!result.ok) throw new Error("refused");
    expect(hostApi["devices.data-tools.get"].success.parse(result.data)).toMatchObject({
      id: "app_device_con1",
      unavailable: "Mac is offline.",
      toolCount: 600,
      access: "all",
    });
    localTools.mockClear();
    await expect(
      reads["devices.data-tools.get"]({ id: "p0" }, context(ownerId)),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(localTools).not.toHaveBeenCalled();
    await expect(
      reads["devices.data-tools.get"]({ id: "app_device_con1" }, context(strangerId)),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("pages a plugin's numbered versions from the registry, newest first", async () => {
    const { api } = setup({ versions: 75 });
    const reads = api.reads();
    const first = await reads["plugins.versions.list"]({ pluginId: "p0" }, context(ownerId));
    if (!first.ok) throw new Error("refused");
    const view = hostApi["plugins.versions.list"].success.parse(first.data);
    expect(view.versions).toHaveLength(50);
    expect(view.versions[0]).toMatchObject({ version: 75, id: "p0-v75", active: false });
    expect(view.versions.find(({ version }) => version === 2)).toBeUndefined();
    const rest = await reads["plugins.versions.list"](
      { pluginId: "p0", cursor: view.cursor! },
      context(ownerId),
    );
    if (!rest.ok) throw new Error("refused");
    expect(rest.data.versions.map(({ version }) => version)).toEqual(
      Array.from({ length: 25 }, (_, index) => 25 - index),
    );
    expect(rest.data.versions.find(({ version }) => version === 2)?.active).toBe(true);
    expect(rest.data.cursor).toBeNull();
    await expect(
      reads["plugins.versions.list"]({ pluginId: "gone" }, context(ownerId)),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("renames a server-only or sandbox plugin by its canonical record", async () => {
    const backend = vi.fn();
    const rename = vi.fn(async () => undefined);
    const apps = { rename: vi.fn() };
    const { api, changed } = setup({
      published: {
        apps: apps as never,
        registry: {
          backend,
          engineVersion: vi.fn(),
          enginePublishedVersion: vi.fn(),
          admitPublication: vi.fn(),
          packageServer: vi.fn(),
          rename,
        },
        servers: {} as never,
        packages: { add: vi.fn(), removePlugin: vi.fn(), removePublishedServer: vi.fn() },
        deviceRunner: async () => createId("runner"),
      },
    });
    for (const kind of ["local-server", "engine"] as const) {
      backend.mockResolvedValueOnce({ kind, legacyId: "srv", packageId: "pkg", activeVersion: 1 });
      await expect(
        run(api, { type: "plugins.rename", pluginId: "p0", name: "Weekly Reports" }),
      ).resolves.toEqual({ type: "plugins.rename" });
      expect(rename).toHaveBeenLastCalledWith(ownerId, "p0", "Weekly Reports");
      expect(changed).toHaveBeenLastCalledWith(ownerId, { pluginIds: ["p0"] });
    }
    expect(apps.rename).not.toHaveBeenCalled();
    backend.mockResolvedValueOnce(undefined);
    await expect(
      run(api, { type: "plugins.rename", pluginId: "gone", name: "Weekly Reports" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it("shares, renames and reads the cloud logs of an app-backed plugin under its plugin ID", async () => {
    const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
    const legacyId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
    const accessId = crypto.randomUUID();
    const apps = {
      publish: vi.fn(),
      preparePages: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      delete: vi.fn(),
      rollback: vi.fn(),
      place: vi.fn(),
      deployHosted: vi.fn(),
      cancelHosted: vi.fn(),
      removeHosted: vi.fn(),
      read: vi.fn(),
      list: vi.fn(async () => []),
      rename: vi.fn(async () => undefined),
      grantAccess: vi.fn(async () => ({
        appId: legacyId,
        accessId,
        createdAt: "2026-11-01T00:00:00.000Z",
        expiresAt: null,
      })),
      revokeAccess: vi.fn(async () => ({ appId: legacyId, revoked: 1 })),
      hostedLogs: vi.fn(async () => ({
        appId: legacyId,
        deploymentId: "dep",
        logs: "ready",
        truncated: false,
      })),
    };
    const { api, changed, registry } = setup({
      published: {
        apps: apps as never,
        registry: {
          backend: async () => ({ kind: "app", legacyId, packageId: null, activeVersion: 1 }),
          engineVersion: vi.fn(),
          enginePublishedVersion: vi.fn(),
          admitPublication: vi.fn(),
          packageServer: vi.fn(),
          rename: vi.fn(),
        },
        servers: {
          requestState: vi.fn(),
          place: vi.fn(),
          activateVersion: vi.fn(),
          prepareVersionActivation: vi.fn(),
          setServerSecrets: vi.fn(),
          serverSecrets: vi.fn(),
        },
        packages: { add: vi.fn(), removePlugin: vi.fn(), removePublishedServer: vi.fn() },
        deviceRunner: async () => createId("runner"),
      },
    });
    const person = { kind: "person", ownerId };
    // A link opens a page: a plugin with none has nothing to share, and reads as not there.
    const row = { id: pluginId, name: "Board", namespace: null, threadId: null, version: 1 };
    const listed = (hasPage: boolean) => [
      { ...row, updatedAt: new Date(), sandbox: false, server: "http", hasPage },
    ];
    registry.inventory.mockResolvedValueOnce(listed(false) as never);
    await expect(
      run(api, { type: "plugins.share.grant", pluginId, kind: "link" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(apps.grantAccess).not.toHaveBeenCalled();
    registry.inventory.mockResolvedValue(listed(true) as never);
    await expect(
      run(api, { type: "plugins.share.grant", pluginId, kind: "link" }),
    ).resolves.toMatchObject({
      type: "plugins.share.grant",
      pluginId,
      shared: true,
      accessId,
    });
    expect(apps.grantAccess).toHaveBeenCalledWith(
      person,
      expect.objectContaining({ type: "plugins.share.grant", pluginId: legacyId }),
    );
    await expect(run(api, { type: "plugins.share.revoke", pluginId, accessId })).resolves.toEqual({
      type: "plugins.share.revoke",
      revoked: 1,
    });
    await expect(run(api, { type: "plugins.rename", pluginId, name: "Budget" })).resolves.toEqual({
      type: "plugins.rename",
    });
    expect(apps.rename).toHaveBeenCalledWith(ownerId, legacyId, "Budget");
    expect(changed).toHaveBeenCalledWith(ownerId, { pluginIds: [pluginId] });
    const logs = await api.reads()["plugins.hosted.logs"]({ pluginId }, context(ownerId));
    expect(logs.ok && logs.data).toEqual({
      pluginId,
      deploymentId: "dep",
      logs: "ready",
      truncated: false,
    });
    const secrets = await api
      .reads()
      ["plugins.server.secrets.list"]({ pluginId }, context(ownerId));
    expect(secrets.ok && secrets.data).toEqual({ secrets: [] });
  });
});
