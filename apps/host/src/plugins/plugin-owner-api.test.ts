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
import { PluginCatalogue } from "./plugin-catalogue.js";
import { PluginOwnerApi, isPluginCommand } from "./plugin-owner-api.js";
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
    /** The engine has not started: no read starts it. */
    idle?: boolean;
    installedCatalogIds?: readonly string[];
  } = {},
) {
  const engineStatus: "idle" | "ready" = options.idle ? "idle" : "ready";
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
    installed: vi.fn(async (input?: { plugins?: readonly string[] }, _context?: unknown) => {
      if (options.engineDown) throw new PluginServiceError("unavailable", "Engine stopped");
      // The engine answers for the plugins asked about, or for all of them.
      const asked = input?.plugins?.map((id) => Number(id.slice(1)));
      return (asked ?? Array.from({ length: options.plugins ?? 3 }, (_, index) => index)).map(
        (index) => ({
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
        }),
      );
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
    prepareTools: vi.fn(async () => null),
    remove: vi.fn(async () => null),
    accounts: vi.fn(async () => [
      { id: "acc1", provider: "linear", label: "Work" },
      { id: "acc9", provider: "old_crm", label: "Orphan" },
    ]),
    createApiKeyAccount: vi.fn(async () => ({ id: "acc2", provider: "linear", label: "New" })),
    updateAccount: vi.fn(async () => ({ id: "acc2", provider: "linear", label: "Work" })),
    removeAccount: vi.fn(async () => null),
    reviewAccountLink: vi.fn(async () => consent),
    linkAccount: vi.fn(async () => consent),
    unlinkAccount: vi.fn(async () => null),
    keyRejected: vi.fn(async () => false),
    oauthApps: vi.fn(async (): Promise<{ id: string; issuer: string; clientId: string }[]> => []),
    manage: vi.fn(async (_input: unknown, _context: unknown): Promise<unknown> => {
      return {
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
        return { narrowed: access === "off", accessChanged: true };
      },
    ),
  };
  const cancelPlugin = vi.fn();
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
  // The plugin store's inventory, as the one catalogue every list and screen reads it.
  type Row = Awaited<
    ReturnType<import("@opensteer/database").PluginStore["inventoryPage"]>
  >["items"][number];
  const inventory = new Map<string, Row>(
    engineIds.map((id) => [
      id,
      {
        id,
        name: `Plugin ${id}`,
        threadId: null,
        namespace: null,
        description: null,
        version: 2,
        activationGeneration: 1,
        sandbox: true,
        pages: false,
        server: false,
        serverKind: null,
        transportId: null,
        pageSource: null,
        placement: null,
        installations: [],
        pageComputerId: null,
        hosted: null,
        shared: false,
        access: "all",
        author: "agent",
        createdAt: new Date(Date.UTC(2026, 9, 1)),
        updatedAt: new Date(Date.UTC(2026, 9, 1)),
      },
    ]),
  );
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const plugins = {
    inventoryPage: vi.fn(
      async (
        _owner: UserId,
        input: Parameters<import("@opensteer/database").PluginStore["inventoryPage"]>[1],
      ) => {
        const query = input.query?.toLocaleLowerCase();
        const { cursor } = input;
        const rows = [...inventory.values()]
          .filter((row) => !input.pluginIds || input.pluginIds.includes(row.id))
          .filter(
            (row) => input.hasPage === undefined || (row.pageSource !== null) === input.hasPage,
          )
          .filter((row) => !query || row.name.toLocaleLowerCase().includes(query))
          .sort((a, b) => order(a.name, b.name) || order(a.id, b.id))
          .filter(
            (row) => !cursor || (order(row.name, cursor.name) || order(row.id, cursor.id)) > 0,
          );
        const items = rows.slice(0, input.limit);
        const last = items.at(-1);
        return {
          items,
          nextCursor: rows.length > items.length && last ? { name: last.name, id: last.id } : null,
        };
      },
    ),
    get: vi.fn(async (_owner: UserId, pluginId: string, version?: number) => {
      const row = inventory.get(pluginId);
      if (!row) return null;
      return {
        id: pluginId,
        name: row.name,
        activeVersion: row.version,
        activationGeneration: row.activationGeneration,
        placement: row.placement,
        hosted: null,
        version: {
          version: version ?? row.version,
          pageSource: row.pageSource,
          sandbox: row.sandbox ? { deploymentId: `${pluginId}-v${version ?? row.version}` } : null,
          pages: null,
          server: null,
        },
      } as never;
    }),
    versions: vi.fn(async (_owner: UserId, pluginId: string) =>
      inventory.has(pluginId)
        ? (Array.from({ length: options.versions ?? 2 }, (_, index) => {
            const version = (options.versions ?? 2) - index;
            return {
              version,
              createdAt: new Date(Date.UTC(2026, 9, 1) + (version - 1) * 3_600_000),
              prunedAt: null,
              author: "agent",
              sandbox: { deploymentId: `${pluginId}-v${version}` },
            };
          }) as never)
        : [],
    ),
    rename: vi.fn(async () => undefined),
    installedCatalogIds: vi.fn(async (_owner: UserId, ids: readonly string[]) => {
      const present = new Set(options.installedCatalogIds ?? []);
      return new Set(ids.filter((id) => present.has(id)));
    }),
  };
  const hosting = {
    detail: vi.fn(async () => ({ share: null, hosted: null })),
    grantAccess: vi.fn(),
    revokeAccess: vi.fn(),
    deploy: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
    logs: vi.fn(),
  };
  const publisher = {
    publish: vi.fn(),
    install: vi.fn(async () => ({ status: "installed" as const, pluginId: "new" })),
    activate: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  };
  const server = {
    install: vi.fn(async () => ({ version: 2 })),
    uninstall: vi.fn(async () => undefined),
    selectInstallation: vi.fn(async (_owner: string, id: string) => id),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    secrets: { list: vi.fn(async () => []), set: vi.fn(async () => undefined) },
  };
  const api = new PluginOwnerApi({
    service: service as never,
    publisher: publisher as never,
    catalogue: new PluginCatalogue({
      plugins,
      server: { online: () => true, observed: () => undefined },
      hosting,
    }),
    plugins,
    hosting: hosting as never,
    server: server as never,
    settings: store as never,
    accountLinked,
    assertOwner: async (userId) => {
      if (userId !== ownerId)
        throw new OpensteerError({ code: "forbidden", message: "Owner only" });
    },
    localTools,
    changed,
    cancelPlugin,
  });
  return {
    api,
    service,
    store,
    settings,
    accountLinked,
    changed,
    cancelPlugin,
    localTools,
    inventory,
    plugins,
    hosting,
    publisher,
    server,
  };
}

type Unkeyed = PluginCommand extends infer C
  ? C extends PluginCommand
    ? Omit<C, "idempotencyKey">
    : never
  : never;
const run = (api: PluginOwnerApi, command: Unkeyed, key: string = crypto.randomUUID()) =>
  api.command({ ...command, idempotencyKey: key } as PluginCommand, context(ownerId));

it("hands every change to a plugin's parts to the publisher and the server part, as whoever asked", async () => {
  const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
  const deviceId = createId("device");
  const { api, publisher, server } = setup();
  publisher.publish.mockResolvedValue({ pluginId, version: 2 });
  const person = { owner: ownerId };
  // A server with a page and stored pages beside it are one publication, in one call.
  const parts = {
    pages: { path: "ui/index.html" },
    server: {
      kind: "start" as const,
      targetDeviceId: deviceId,
      source: "/srv/app",
      sourceOnTarget: true as const,
      start: "node server.js",
      page: true,
    },
  };
  await expect(
    run(api, { type: "plugins.publish", name: "Local app", parts }, "publish-local"),
  ).resolves.toEqual({ type: "plugins.publish", pluginId, version: 2 });
  expect(publisher.publish.mock.calls).toEqual([
    [
      person,
      { type: "plugins.publish", idempotencyKey: "publish-local", name: "Local app", parts },
    ],
  ]);
  await expect(
    run(api, { type: "plugins.server.install", pluginId, deviceId }, "install"),
  ).resolves.toEqual({ type: "plugins.server.install", version: 2 });
  expect(server.install).toHaveBeenCalledWith(
    expect.objectContaining({ ...person, pluginId, deviceId }),
  );
  await run(api, { type: "plugins.server.uninstall", pluginId, deviceId }, "uninstall");
  expect(server.uninstall).toHaveBeenCalledWith(
    expect.objectContaining({ ...person, pluginId, deviceId }),
  );
  await run(api, { type: "plugins.server.start", pluginId }, "start");
  await run(api, { type: "plugins.server.stop", pluginId }, "stop");
  await run(api, { type: "plugins.version.activate", pluginId, version: 1 }, "activate");
  await run(api, { type: "plugins.remove", pluginId }, "remove");
  expect(server.start).toHaveBeenCalledWith({
    ...person,
    command: { type: "plugins.server.start", idempotencyKey: "start", pluginId },
    installationId: pluginId,
    pluginId,
  });
  expect(server.stop).toHaveBeenCalledWith({
    ...person,
    command: { type: "plugins.server.stop", idempotencyKey: "stop", pluginId },
    installationId: pluginId,
    pluginId,
  });
  expect(publisher.activate).toHaveBeenCalledWith(person, {
    type: "plugins.version.activate",
    idempotencyKey: "activate",
    pluginId,
    version: 1,
  });
  expect(publisher.remove).toHaveBeenCalledWith(person, {
    type: "plugins.remove",
    idempotencyKey: "remove",
    pluginId,
  });
  // An agent's removal comes through the command door: the publisher admits that command again
  // where it deletes, and reads the agent's own standing there, never the person's authority.
  const authority = {
    caller: { kind: "run", key: "run:remover", userId: ownerId },
    subject: { kind: "mcp", callerKey: "run:remover" },
    identity: {},
  } as unknown as CommandAuthority;
  const remove = { type: "plugins.remove", idempotencyKey: "agent-remove", pluginId } as const;
  await expect(api.agentCommand(remove, authority)).resolves.toEqual({
    type: "plugins.remove",
    pluginId,
    next: expect.stringContaining("Offline computers"),
  });
  await expect(
    api.agentCommand(
      { type: "plugins.server.stop", deviceId, pluginId, idempotencyKey: "stop-device" },
      authority,
    ),
  ).resolves.toMatchObject({
    pluginId,
    deviceId,
    desiredState: "stopped",
    next: expect.stringContaining("installation"),
  });
  expect(publisher.remove).toHaveBeenLastCalledWith(
    { ...person, authority, readmit: expect.any(Function) },
    remove,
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
    const { api, service, publisher } = setup();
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
    expect(publisher.remove).not.toHaveBeenCalled();
  });

  it("answers no workflow runs for a plugin without a sandbox, without asking the engine", async () => {
    const { api, service, inventory } = setup();
    inventory.set("p0", {
      ...inventory.get("p0")!,
      name: "Static page",
      version: 1,
      sandbox: false,
      pages: true,
      pageSource: "pages",
    });
    expect(
      await api.reads()["plugins.workflow.runs"]({ pluginId: "p0" }, context(ownerId)),
    ).toEqual({ ok: true, data: { runs: [], cursor: null } });
    await expect(
      api.reads()["plugins.workflow.runs"]({ pluginId: "gone" }, context(ownerId)),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(service.manage).not.toHaveBeenCalledWith(
      expect.objectContaining({ operation: "workflowRuns.list" }),
      expect.anything(),
    );
  });

  it("refuses a caller context a client tries to supply", async () => {
    const { api, service, publisher } = setup();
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
      expect(publisher.remove).not.toHaveBeenCalled();
      const allowed = await injectRpcRequest(app, "plugins.get", { pluginId: "p0" }, headers);
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(service.detail).toHaveBeenCalledWith({ plugin: "p0" }, owner, undefined);
    } finally {
      await app.close();
    }
  });

  it("pages the installed list by name so every plugin is reachable, each with the engine's account status", async () => {
    const { api } = setup({ plugins: 130 });
    const reads = api.reads();
    const first = await reads["plugins.installed.list"]({}, context(ownerId));
    if (!first.ok) throw new Error("refused");
    const view = hostApi["plugins.installed.list"].success.parse(first.data);
    expect(view.engine).toEqual({ status: "ready" });
    expect(view.plugins).toHaveLength(50);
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
    // The list is the inventory's, by name: what needs the person is grouped by who shows it.
    const names = seen.map(({ name }) => name);
    expect(names).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    expect(seen.filter(({ status }) => status !== "ready")).toHaveLength(128);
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

  it("lists every plugin and local tools as counted summaries without starting the engine", async () => {
    const { api, service, changed } = setup({ idle: true, local: 120 });
    await run(api, { type: "plugins.access.set", pluginId: "app_device_con0", access: "off" });
    changed.mockClear();
    const result = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    if (!result.ok) throw new Error("refused");
    const view = hostApi["plugins.installed.list"].success.parse(result.data);
    expect(view).toMatchObject({ engine: { status: "idle" }, cursor: null });
    // The inventory answers without the engine: every plugin is listed, none read as needing
    // an account the engine has not been asked about.
    expect(view.plugins?.map(({ id, status }) => [id, status])).toEqual([
      ["p0", "ready"],
      ["p1", "ready"],
      ["p2", "ready"],
    ]);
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
    // A list never starts the engine, however often it is opened.
    await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(service.installed).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("reads account choices from an idle engine when the grant editor asks for them", async () => {
    const { api, service } = setup({ idle: true });
    await api.reads()["plugins.installed.list"]({ includeAccounts: true }, context(ownerId));
    expect(service.installed).toHaveBeenCalledOnce();
  });

  it("keeps plugins and local tools listed while the engine is down", async () => {
    const { api } = setup({ engineDown: true });
    const result = await api.reads()["plugins.installed.list"]({}, context(ownerId));
    expect(result.ok && result.data).toMatchObject({
      plugins: [{ id: "p0" }, { id: "p1" }, { id: "p2" }],
      local: [{ id: "app_device_con0" }],
    });
  });

  it("sends a detail's first tools, skills and versions and pages the rest to the end", async () => {
    const { api, inventory } = setup({ tools: 600, versions: 75 });
    inventory.set("p0", { ...inventory.get("p0")!, pageSource: "sandbox" });
    const reads = api.reads();
    const result = await reads["plugins.get"]({ pluginId: "p0" }, context(ownerId));
    if (!result.ok) throw new Error("refused");
    const view = hostApi["plugins.get"].success.parse(result.data);
    expect(view.checksAccountAccess).toBe(true);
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

  it("saves no account for a key the service refuses", async () => {
    const { api, service } = setup();
    service.keyRejected.mockResolvedValueOnce(true);
    await expect(
      api.command(
        {
          type: "plugins.account.create",
          idempotencyKey: "refused-key",
          provider: "linear",
          method: "key",
          fields: { token: "mistyped" },
          link: {
            pluginId: "p0",
            requirement: "linear",
            scope: "app",
            consent: { digest: "a".repeat(64), sites: [], credential: "sealed" },
          },
        } as never,
        context(ownerId),
      ),
    ).rejects.toMatchObject({ code: "bad_request", reason: "plugin-key-rejected" });
    expect(service.createApiKeyAccount).not.toHaveBeenCalled();
  });

  it("lists the person's own sign-in apps, and one row for a service many plugins sign in to", async () => {
    const { api, service } = setup();
    const google = { type: "oauth2", discover: "https://accounts.google.com" };
    const spotify = {
      type: "oauth2",
      authorizationUrl: "https://accounts.spotify.com/authorize",
      tokenUrl: "https://accounts.spotify.com/api/token",
    };
    const signsIn = (id: string, name: string, provider: string, auth: object) => ({
      plugin: plugin(id, {
        name,
        requirements: {
          accounts: {
            main: {
              scope: "user",
              provider: id,
              cardinality: "many",
              definition: { name: provider, auth },
            },
          },
        },
      }),
      links: [],
      readiness: {},
    });
    service.installed.mockResolvedValueOnce([
      signsIn("gmail", "Gmail", "Gmail", { oauth: google }),
      signsIn("sheets", "Sheets", "Google Sheets", { oauth: google }),
      signsIn("music", "My music", "Spotify", { oauth: spotify }),
      signsIn("mine", "In-house", "In-house CRM", {
        oauth: { type: "oauth2", discover: "https://crm.example/mcp" },
      }),
      // Neither of these takes an app of the person's own.
      signsIn("held", "Held", "Held", { oauth: { ...google, managedProvider: "google" } }),
      signsIn("machine", "Machine", "Machine", {
        machine: { ...spotify, grant: "client_credentials" },
      }),
    ] as never);
    service.oauthApps.mockResolvedValueOnce([
      {
        id: "oac_2",
        issuer: "https://accounts.spotify.com/api/token",
        clientId: "mine-at-spotify",
      },
      { id: "oac_1", issuer: "https://accounts.google.com", clientId: "mine-at-google" },
      { id: "oac_3", issuer: "https://gone.example/token", clientId: "no-plugin-left" },
    ]);
    const result = await api.reads()["plugins.accounts.list"]({}, context(ownerId));
    if (!result.ok) throw new Error("refused");
    const { ownApps, signIns } = hostApi["plugins.accounts.list"].success.parse(result.data);
    expect(
      signIns!.map(({ plugins, service: { name }, target }) => [
        name,
        plugins.map(({ pluginName }) => pluginName),
        target.pluginId,
      ]),
    ).toEqual([
      ["Google", ["Gmail", "Sheets"], "gmail"],
      ["In-house CRM", ["In-house"], "mine"],
      ["Spotify", ["My music"], "music"],
    ]);
    expect(signIns![0]!.service.appsUrl).toMatch(/^https:\/\/console\.cloud\.google\.com\//u);
    expect(signIns![1]!.service.appsUrl).toBeNull();
    expect(ownApps!.map(({ id, service: { name } }) => [id, name])).toEqual([
      ["oac_3", "gone.example"],
      ["oac_1", "Google"],
      ["oac_2", "Spotify"],
    ]);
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
          installed: false,
        },
      ],
      cursor: "next-page",
      catalog: "listed",
    });
  });

  it("marks catalog entries installed by exact catalog ID, not display name", async () => {
    const { api, service } = setup({ installedCatalogIds: ["google-calendar"] });
    service.catalogList.mockResolvedValueOnce({
      items: [
        {
          id: "google-calendar-mcp",
          package: "@opensteer-plugins/google-calendar-mcp",
          name: "Google Calendar",
          description: "Official Calendar MCP",
          icons: [],
          auth: [{ method: "oauth", kind: "oauth2" }],
        },
      ],
      cursor: null,
      feed: { status: "listed" },
    });
    const listNotInstalled = await api.reads()["plugins.catalog.list"]({}, context(ownerId));
    expect(listNotInstalled.ok && listNotInstalled.data.items[0]?.installed).toBe(false);

    service.catalogDetail.mockResolvedValueOnce({
      id: "google-calendar-mcp",
      package: "@opensteer-plugins/google-calendar-mcp",
      name: "Google Calendar",
      description: "Official Calendar MCP",
      icons: [],
      auth: [{ method: "oauth", kind: "oauth2" }],
    });
    const detailNotInstalled = await api
      .reads()
      ["plugins.catalog.get"]({ catalogId: "google-calendar-mcp" }, context(ownerId));
    expect(detailNotInstalled.ok && detailNotInstalled.data.installed).toBe(false);

    const installedApi = setup({ installedCatalogIds: ["google-calendar-mcp"] });
    installedApi.service.catalogList.mockResolvedValueOnce({
      items: [
        {
          id: "google-calendar-mcp",
          package: "@opensteer-plugins/google-calendar-mcp",
          name: "Google Calendar",
          description: "Official Calendar MCP",
          icons: [],
          auth: [{ method: "oauth", kind: "oauth2" }],
        },
      ],
      cursor: null,
      feed: { status: "listed" },
    });
    const listInstalled = await installedApi.api
      .reads()
      ["plugins.catalog.list"]({}, context(ownerId));
    expect(listInstalled.ok && listInstalled.data.items[0]?.installed).toBe(true);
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

  it("installs and activates through the publisher, which announces each change", async () => {
    const { api, publisher, changed } = setup();
    const person = { owner: ownerId };
    const catalog = { type: "plugins.install", source: { kind: "catalog", catalogId: "linear" } };
    const openapi = {
      type: "plugins.install",
      source: { kind: "openapi", url: "https://api.example.com/openapi.json", name: "Example" },
    };
    await expect(run(api, catalog as Unkeyed, "catalog-install")).resolves.toEqual({
      type: "plugins.install",
      result: { status: "installed", pluginId: "new" },
    });
    await run(api, openapi as Unkeyed, "url-install");
    expect(publisher.install.mock.calls).toEqual([
      [person, { ...catalog, idempotencyKey: "catalog-install" }],
      [person, { ...openapi, idempotencyKey: "url-install" }],
    ]);
    await run(api, { type: "plugins.version.activate", pluginId: "p0", version: 1 }, "back");
    expect(publisher.activate).toHaveBeenCalledWith(person, {
      type: "plugins.version.activate",
      idempotencyKey: "back",
      pluginId: "p0",
      version: 1,
    });
    // The publisher tells clients what changed, once, where the change commits.
    expect(changed).not.toHaveBeenCalled();
  });

  it("says plainly why a version change was refused, and keeps other engine failures generic", async () => {
    const { api, publisher } = setup();
    const { app, headers } = hostWire(api);
    // Each error arrives as the engine's IPC projection sends an SDK failure: its tag and a
    // generic message.
    const refusal = async (tag: string) => {
      publisher.activate.mockRejectedValueOnce(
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
    const { api, publisher } = setup();
    const command = {
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "linear" },
    } as const;
    const [first, second] = await Promise.all([
      run(api, command, "same"),
      run(api, command, "same"),
    ]);
    expect(second).toEqual(first);
    expect(publisher.install).toHaveBeenCalledTimes(1);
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

  it("keeps running calls and the open page when more accounts are allowed", async () => {
    const { api, store, changed, cancelPlugin } = setup();
    const command = { type: "plugins.access.set", pluginId: "p0", access: "all" } as const;
    store.setAccess.mockResolvedValueOnce({ narrowed: false, accessChanged: false });
    await run(api, { ...command, accountAccess: null });
    expect(cancelPlugin).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledWith(ownerId, { pluginIds: ["p0"] });
    store.setAccess.mockResolvedValueOnce({ narrowed: true, accessChanged: false });
    await run(api, { ...command, accountAccess: [] }, "narrow");
    expect(cancelPlugin).toHaveBeenCalledWith(ownerId, "p0", "account");
  });

  it("lists a plugin's tools again for the accounts its new rules allow", async () => {
    const { api, service, inventory } = setup();
    inventory.set("p1", { ...inventory.get("p1")!, sandbox: false });
    const rule = { accessChanged: false, narrowed: false, off: false };
    await api.ruleChanged(ownerId, { ...rule, pluginId: "p0" });
    await vi.waitFor(() =>
      expect(service.prepareTools).toHaveBeenCalledWith({ plugin: "p0" }, owner),
    );
    // One that is off, or that the engine does not run, has nothing to list.
    await api.ruleChanged(ownerId, { ...rule, pluginId: "p0", off: true });
    await api.ruleChanged(ownerId, { ...rule, pluginId: "p1" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.prepareTools).toHaveBeenCalledTimes(1);
    // What the person saved stands, whether or not the plugin answers.
    service.prepareTools.mockRejectedValueOnce(new Error("The plugin does not answer"));
    await api.ruleChanged(ownerId, { ...rule, pluginId: "p0" });
  });

  it("finishes stopping work when an Off switch is retried after the setting committed", async () => {
    const { api, store, cancelPlugin } = setup();
    store.setAccess.mockResolvedValueOnce({ narrowed: false, accessChanged: false });
    await run(api, { type: "plugins.access.set", pluginId: "p0", access: "off" });
    expect(cancelPlugin).toHaveBeenCalledWith(ownerId, "p0", "off");
  });

  it("keeps agent access in Host settings and drives engine controls as the owner", async () => {
    const { api, service, store } = setup();
    const result = await run(api, {
      type: "plugins.access.set",
      pluginId: "p0",
      access: "off",
    });
    expect(result).toEqual({ type: "plugins.access.set", access: "off" });
    expect(store.setAccess).toHaveBeenCalledWith(ownerId, "p0", "off", undefined, undefined);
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
      [
        {
          operation: "workflowRuns.start",
          input: {
            app: "p0",
            workflow: "w",
            input: { a: 1 },
            key: createHash("sha256")
              .update(JSON.stringify([ownerId, "plugins.workflow.start", "wk", { kind: "person" }]))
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
      version: 2,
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

  it("pages a plugin's numbered versions from the plugin store, newest first", async () => {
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

  it("renames any plugin on its own record and tells its page", async () => {
    const { api, plugins, changed } = setup();
    await expect(
      run(api, { type: "plugins.rename", pluginId: "p0", name: "Weekly Reports" }),
    ).resolves.toEqual({ type: "plugins.rename" });
    expect(plugins.rename).toHaveBeenCalledWith(ownerId, "p0", "Weekly Reports");
    expect(changed).toHaveBeenLastCalledWith(ownerId, {
      pluginIds: ["p0"],
      viewPluginIds: ["p0"],
    });
    // A plugin the store does not hold reads as not found, and nothing is announced.
    changed.mockClear();
    plugins.rename.mockRejectedValueOnce(
      new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
    );
    await expect(
      run(api, { type: "plugins.rename", pluginId: "gone", name: "Weekly Reports" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(changed).not.toHaveBeenCalled();
  });

  it("shares a page, reads its cloud logs and its server's secrets under the plugin's ID", async () => {
    const pluginId = AppIdSchema.parse(`app_${crypto.randomUUID()}`);
    const accessId = crypto.randomUUID();
    const { api, changed, hosting, server } = setup();
    hosting.grantAccess.mockResolvedValue({
      accessId,
      createdAt: "2026-11-01T00:00:00.000Z",
      expiresAt: null,
    });
    hosting.revokeAccess.mockResolvedValue({ revoked: 1 });
    hosting.logs.mockResolvedValue({ deploymentId: "dep", logs: "ready", truncated: false });
    const person = { kind: "person", ownerId };
    await expect(
      run(api, { type: "plugins.share.grant", pluginId, kind: "link" }, "grant"),
    ).resolves.toMatchObject({
      type: "plugins.share.grant",
      pluginId,
      shared: true,
      accessId,
    });
    expect(hosting.grantAccess).toHaveBeenCalledWith(person, {
      type: "plugins.share.grant",
      idempotencyKey: "grant",
      pluginId,
      kind: "link",
    });
    expect(changed).toHaveBeenLastCalledWith(ownerId, { pluginIds: [pluginId] });
    await expect(run(api, { type: "plugins.share.revoke", pluginId, accessId })).resolves.toEqual({
      type: "plugins.share.revoke",
      revoked: 1,
    });
    // A plugin with no page has nothing to share: hosting's refusal is the answer, unannounced.
    changed.mockClear();
    hosting.grantAccess.mockRejectedValueOnce(
      new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
    );
    await expect(
      run(api, { type: "plugins.share.grant", pluginId, kind: "link" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(changed).not.toHaveBeenCalled();
    const logs = await api.reads()["plugins.hosted.logs"]({ pluginId }, context(ownerId));
    expect(logs.ok && logs.data).toEqual({
      pluginId,
      deploymentId: "dep",
      logs: "ready",
      truncated: false,
    });
    expect(hosting.logs).toHaveBeenCalledWith(ownerId, pluginId);
    const deviceId = createId("device");
    const secrets = await api
      .reads()
      ["plugins.server.secrets.list"]({ pluginId, deviceId }, context(ownerId));
    expect(secrets.ok && secrets.data).toEqual({ secrets: [] });
    expect(server.secrets.list).toHaveBeenCalledWith(ownerId, pluginId, deviceId);
  });
});
