import { beforeEach, describe, expect, it, vi } from "vitest";
import { opensteerAccountNativeOAuthClients } from "@opensteer/core";
import Fastify, { type FastifyInstance } from "fastify";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import type {
  WorkspaceExtensionV1,
  WorkspaceProvider,
} from "../cloud-computers/workspace-provider.js";
import type { ControlPlaneConfig } from "../config.js";
import type { createControlPlaneDatabase } from "../database/database.js";
import { ControlPlaneError } from "./errors.js";
import { hasBrowserController, startControlPlane } from "./runtime.js";
import { workspaceDependencies, WorkspaceExtensionError } from "./workspace-extension.js";

// Stop once the real startup sequence hands the provider to the store. No
// server, database connection or background services are started in this test.
const startup = vi.hoisted(() => ({
  database: { destroy: vi.fn(async () => {}) },
  second: { destroy: vi.fn(async () => {}) },
  migrate: vi.fn(async () => {}),
  auth: vi.fn(),
  store: vi.fn<
    (
      database: unknown,
      options: {
        workspaces?: WorkspaceProvider;
        secondDatabase?: unknown;
        publicDatabase?: unknown;
      },
    ) => void
  >(),
  reachedStore: new Error("Reached the Cloud Computer store"),
}));
vi.mock("../database/database.js", () => ({
  createControlPlaneDatabase: ({ maxConnections }: { maxConnections?: number }) =>
    maxConnections === 1 ? startup.second : startup.database,
}));
vi.mock("../database/migrations.js", () => ({ migrateControlPlaneToLatest: startup.migrate }));
vi.mock("../auth/auth.js", () => ({ createControlPlaneAuth: startup.auth }));
vi.mock("../cloud-computers/store.js", () => ({
  CloudComputerStore: class {
    constructor(database: unknown, options: { workspaces?: WorkspaceProvider }) {
      startup.store(database, options);
      throw startup.reachedStore;
    }
  },
}));

const database = startup.database as unknown as ReturnType<typeof createControlPlaneDatabase>;
const billing: NonNullable<ControlPlaneConfig["cloudComputers"]>["billing"] = {
  tax: false,
  plans: [],
};
const config = {
  publicOrigin: new URL("https://account.example.test:8443/"),
  portalOrigin: new URL("https://portal.example.test"),
  connectDomain: "connect.example.test",
  nativeOAuthClients: opensteerAccountNativeOAuthClients,
  adoptionOperationKey: "A".repeat(43),
  cloudComputers: { stripeKey: "sk_test_example", billing },
} as ControlPlaneConfig;

const provider: WorkspaceProvider = {
  views: async () => new Map(),
  change: async () => {},
};

function start(load: () => Promise<unknown>) {
  return startControlPlane(config, {
    connectProvider: new MemoryConnectProvider(),
    ...workspaceDependencies(config, "1", load),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Account workspace extension", () => {
  describe("personal Linux in preview", () => {
    const preview = {
      from: "2026-01-01",
      freeUntil: "2026-02-01",
      extraUsdADay: 1,
      contact: "preview@example.test",
    };
    const linux = { personalLinux: true as const };
    function launch(
      settings: Partial<NonNullable<ControlPlaneConfig["cloudComputers"]>>,
      workspace?: WorkspaceProvider,
    ) {
      const account = { ...config, cloudComputers: { ...config.cloudComputers!, ...settings } };
      return startControlPlane(account, {
        connectProvider: new MemoryConnectProvider(),
        ...workspaceDependencies(account, workspace ? "1" : undefined, async () => ({
          apiVersion: 1,
          open: async () => workspace,
        })),
      });
    }

    it.each([
      ["no extension", undefined],
      ["a provider without account stops", provider],
    ] as const)("refuses startup with %s before authentication", async (_, workspace) => {
      const result = launch({ ...linux, preview }, workspace);
      await expect(result).rejects.toBeInstanceOf(WorkspaceExtensionError);
      await expect(result).rejects.toThrow(
        "Personal Linux in preview requires setAccountStopped in the Account workspace extension. Install a version that provides it.",
      );
      expect(startup.auth).not.toHaveBeenCalled();
      expect(startup.store).not.toHaveBeenCalled();
      expect(startup.database.destroy).toHaveBeenCalledOnce();
    });

    it("accepts the stop capability without requesting a stop", async () => {
      const setAccountStopped = vi.fn(async () => {});
      await expect(
        launch({ ...linux, preview }, { ...provider, register() {}, setAccountStopped }),
      ).rejects.toBe(startup.reachedStore);
      expect(startup.store.mock.calls[0]![1].workspaces?.setAccountStopped).toBeTypeOf("function");
      expect(setAccountStopped).not.toHaveBeenCalled();
    });

    it("keeps the capability optional without preview or without personal Linux", async () => {
      await expect(launch(linux, provider)).rejects.toBe(startup.reachedStore);
      await expect(launch({ preview }, provider)).rejects.toBe(startup.reachedStore);
    });
  });

  it("leaves an unconfigured Account alone, with or without Cloud Computers", async () => {
    const load = vi.fn(async () => {
      throw new Error("No extension is installed");
    });
    expect(workspaceDependencies({ publicOrigin: config.publicOrigin }, undefined, load)).toEqual(
      {},
    );
    const dependencies = workspaceDependencies(config, undefined, load);
    await expect(
      startControlPlane(config, {
        connectProvider: new MemoryConnectProvider(),
        ...dependencies,
      }),
    ).rejects.toBe(startup.reachedStore);
    expect(startup.store.mock.calls[0]?.[1]).not.toHaveProperty("workspaces");
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["", "0", "01", "1 ", " 1", "2", "true", "file:///tmp/other.mjs"])(
    "rejects API setting %j before resolving any module",
    (version) => {
      const load = vi.fn();
      expect(() => workspaceDependencies(config, version, load)).toThrow(
        /^Unsupported OPENSTEER_ACCOUNT_WORKSPACE_API\.$/u,
      );
      expect(load).not.toHaveBeenCalled();
    },
  );

  it("never silently ignores an enabled extension when Cloud Computers are disabled", () => {
    const load = vi.fn();
    expect(() => workspaceDependencies({ publicOrigin: config.publicOrigin }, "1", load)).toThrow(
      "require Cloud Computers",
    );
    expect(load).not.toHaveBeenCalled();
  });

  it("requires named exports with a numeric API version and an async factory", async () => {
    const open = vi.fn(async () => provider);
    for (const module of [
      null,
      {},
      { default: { apiVersion: 1, open } },
      { apiVersion: "1", open },
      { apiVersion: 2, open },
      { apiVersion: 1, open: true },
      { open },
    ]) {
      const dependencies = workspaceDependencies(config, "1", async () => module);
      await expect(dependencies.workspaces!(database)).rejects.toThrow("does not implement API 1");
    }
    expect(open).not.toHaveBeenCalled();
    const sync = workspaceDependencies(config, "1", async () => ({
      apiVersion: 1,
      open: () => provider,
    }));
    await expect(sync.workspaces!(database)).rejects.toThrow("invalid provider");
  });

  it("checks required methods and any optional capabilities that are advertised", async () => {
    for (const result of [
      undefined,
      null,
      {},
      { views: provider.views },
      { change: provider.change },
      { ...provider, views: false },
      { ...provider, change: [] },
      { ...provider, setupPersonalLinux: true },
      { ...provider, checkPersonalLinuxCapacity: 1 },
      { ...provider, sshWake: 1 },
      { ...provider, wake: 1 },
      { ...provider, register: "yes" },
      { ...provider, verifyPermit: null },
      { ...provider, machine: {} },
      { ...provider, computerUsage: 1 },
      { ...provider, setComputerPlan: false },
      { ...provider, arrivePersonalLinux: "yes" },
    ]) {
      const deps = workspaceDependencies(config, "1", async () => ({
        apiVersion: 1,
        open: async () => result,
      }));
      await expect(deps.workspaces!(database)).rejects.toThrow("invalid provider");
    }
  });

  it("passes on every method of a provider, each still its own", async () => {
    // A method that joins the provider has to join this list, too.
    const names = Object.keys({
      arrivePersonalLinux: true,
      browserController: true,
      browserSourceOwner: true,
      change: true,
      checkPersonalLinuxCapacity: true,
      computerUsage: true,
      machine: true,
      secondBrowserController: true,
      publicBrowserController: true,
      setAccountStopped: true,
      setComputerPlan: true,
      setupPersonalLinux: true,
      sshWake: true,
      verifyPermit: true,
      views: true,
      wake: true,
    } satisfies Record<Exclude<keyof WorkspaceProvider, "deviceExit" | "register">, true>);
    const full: Record<string, unknown> = { register: () => {} };
    for (const name of names)
      full[name] = function (this: unknown) {
        return [name, this === full];
      };
    const deps = workspaceDependencies(config, "1", async () => ({
      apiVersion: 1,
      open: async () => full,
    }));
    const passed = (await deps.workspaces!(database)) as unknown as Record<string, () => unknown>;
    expect(passed).not.toBe(full);
    for (const name of names) expect(passed[name]?.()).toEqual([name, true]);
    // What is no second browser service is left out alone, and is never a reason not to start.
    for (const none of [undefined, null, "not one"]) {
      full.secondBrowserController = none;
      const { secondBrowserController: _, ...rest } = passed;
      const without = await deps.workspaces!(database);
      expect(without).not.toHaveProperty("secondBrowserController");
      expect(Object.keys(without).sort()).toEqual(Object.keys(rest).sort());
    }
  });

  it("imports only the pinned entrypoint after public migration and waits for the extension", async () => {
    const migration = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<WorkspaceProvider>();
    const entered = Promise.withResolvers<void>();
    startup.migrate.mockImplementationOnce(() => migration.promise);
    const open = vi.fn<WorkspaceExtensionV1["open"]>(async () => {
      entered.resolve();
      return opening.promise;
    });
    const load = vi.fn(async () => ({ apiVersion: 1, open }));
    const result = start(load);
    expect(startup.migrate).toHaveBeenCalledExactlyOnceWith(database);
    expect(load).not.toHaveBeenCalled();
    migration.resolve();
    await entered.promise;
    expect(load).toHaveBeenCalledExactlyOnceWith(
      "file:///var/run/opensteer-account-extension/workspace-v1.mjs",
    );
    expect(open).toHaveBeenCalledExactlyOnceWith({
      database,
      origin: "https://account.example.test:8443",
      ControlPlaneError,
      releasedRunner: expect.any(Function),
      arrivingAgentHome: expect.any(Function),
    });
    const context = open.mock.calls[0]![0];
    expect(context.database).toBe(database);
    expect(new context.ControlPlaneError("conflict", "Busy")).toBeInstanceOf(ControlPlaneError);
    expect(startup.auth).not.toHaveBeenCalled();
    expect(startup.store).not.toHaveBeenCalled();
    class Extension implements WorkspaceProvider {
      #ready = false;
      async views() {
        return new Map();
      }
      async change() {}
      async wake() {}
      async sshWake() {
        return { state: "ready" as const };
      }
      async setupPersonalLinux() {
        return this.#ready;
      }
      async checkPersonalLinuxCapacity() {
        return this.#ready;
      }
      async verifyPermit() {
        return this.#ready;
      }
      register(app: FastifyInstance) {
        this.#ready = true;
        app.get("/workspace-test", async () => ({ ready: this.#ready }));
      }
    }
    const full = new Extension();
    opening.resolve(full);
    await expect(result).rejects.toBe(startup.reachedStore);
    const workspace = startup.store.mock.calls[0]![1].workspaces!;
    expect(workspace.sshWake).toBeTypeOf("function");
    expect(workspace.setupPersonalLinux).toBeTypeOf("function");
    expect(await workspace.checkPersonalLinuxCapacity!(1)).toBe(false);
    expect(workspace.wake).toBeTypeOf("function");
    expect(workspace.verifyPermit).toBeTypeOf("function");
    const app = Fastify();
    try {
      workspace.register!(app);
      expect(await workspace.checkPersonalLinuxCapacity!(1)).toBe(true);
      expect((await app.inject("/workspace-test")).json()).toEqual({ ready: true });
      expect(await full.verifyPermit()).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("enables browser polling and app routes for each controller on its own", () => {
    expect(hasBrowserController(provider)).toBe(false);
    const controller = async () => ({});
    expect(hasBrowserController({ ...provider, browserController: controller })).toBe(true);
    expect(hasBrowserController({ ...provider, secondBrowserController: controller })).toBe(true);
    expect(hasBrowserController({ ...provider, publicBrowserController: controller })).toBe(true);
  });

  it("gives a second browser service one connection of its own, and starts without one that is none", async () => {
    const mounted = async (secondBrowserController: unknown) => {
      const extension = {
        apiVersion: 1,
        open: async () => ({ ...provider, register() {}, secondBrowserController }),
      };
      startup.store.mockClear();
      startup.second.destroy.mockClear();
      await expect(start(async () => extension)).rejects.toBe(startup.reachedStore);
      return startup.store.mock.calls[0]!;
    };
    const [database, { workspaces, secondDatabase }] = await mounted(async () => "answer");
    expect(await workspaces!.secondBrowserController!({} as never)).toBe("answer");
    expect([database, secondDatabase]).toEqual([startup.database, startup.second]);
    expect(database).not.toBe(secondDatabase);
    expect(startup.second.destroy).toHaveBeenCalledTimes(1);
    for (const none of [undefined, "not one"]) {
      const [, options] = await mounted(none);
      expect(options.workspaces).not.toHaveProperty("secondBrowserController");
      expect(options.secondDatabase).toBeUndefined();
    }
  });

  it("uses the optional signup service only when the extension provides it", async () => {
    for (const value of [null, "unknown", undefined, async () => "answer"]) {
      startup.store.mockClear();
      await expect(
        start(async () => ({
          apiVersion: 1,
          open: async () => ({ ...provider, register() {}, publicBrowserController: value }),
        })),
      ).rejects.toBe(startup.reachedStore);
      const [, options] = startup.store.mock.calls[0]!;
      expect(options.secondDatabase).toBeUndefined();
      if (typeof value === "function") {
        expect(await options.workspaces!.publicBrowserController!({} as never)).toBe("answer");
        expect(options.publicDatabase).toBe(startup.second);
      } else {
        expect(options.workspaces).not.toHaveProperty("publicBrowserController");
        expect(options.publicDatabase).toBeUndefined();
      }
    }
  });

  it("refuses asynchronous or failed route registration without exposing the cause", async () => {
    const app = Fastify();
    try {
      const fail = () => {
        throw new Error("Sensitive detail");
      };
      for (const register of [fail, async () => fail(), async () => {}]) {
        const dependencies = workspaceDependencies(config, "1", async () => ({
          apiVersion: 1,
          open: async () => ({ ...provider, register }),
        }));
        const workspace = await dependencies.workspaces!(database);
        expect(() => workspace.register!(app)).toThrow(WorkspaceExtensionError);
      }
    } finally {
      await app.close();
    }
  });

  it("preserves the two-method v1 provider and legacy synchronous injection", async () => {
    await expect(start(async () => ({ apiVersion: 1, open: async () => provider }))).rejects.toBe(
      startup.reachedStore,
    );
    expect(startup.store.mock.calls[0]?.[1].workspaces).toBe(provider);
    await expect(
      startControlPlane(config, {
        connectProvider: new MemoryConnectProvider(),
        workspaces: () => provider,
      }),
    ).rejects.toBe(startup.reachedStore);
    expect(startup.store.mock.calls[1]?.[1].workspaces).toBe(provider);
  });

  it("does not load an extension after a failed public migration", async () => {
    const failure = new Error("Public migration failed");
    startup.migrate.mockRejectedValueOnce(failure);
    const load = vi.fn();
    await expect(start(load)).rejects.toBe(failure);
    expect(load).not.toHaveBeenCalled();
    expect(startup.database.destroy).toHaveBeenCalledOnce();
  });

  it.each(["load", "open", "validate"])("fails closed and redacts %s failures", async (stage) => {
    const fail = () => {
      throw new Error("Sensitive internal detail", { cause: "Sensitive field" });
    };
    const result = start(async () => {
      if (stage === "load") fail();
      return {
        apiVersion: 1,
        open: async () => {
          if (stage === "open") fail();
          return {
            ...provider,
            get register() {
              return fail();
            },
          };
        },
      };
    });
    await expect(result).rejects.toBeInstanceOf(WorkspaceExtensionError);
    await expect(result).rejects.not.toHaveProperty("cause");
    await expect(result).rejects.not.toThrow("Sensitive");
    expect(startup.auth).not.toHaveBeenCalled();
    expect(startup.store).not.toHaveBeenCalled();
    expect(startup.database.destroy).toHaveBeenCalledOnce();
  });
});
