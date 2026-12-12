import { OpensteerError, type UserId } from "@opensteer/core";
import { CONTRACT_VERSION } from "@opensteer/plugin-framework/contract";
import type { Description } from "@opensteer/plugin-host/protocol";
import { describe, expect, test, vi } from "vitest";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import { PluginHostError } from "./host-error.js";
import { HostPart, hostPartError, type HostPartOptions } from "./host-part.js";

const owner = "owner-1" as UserId;
const build = "a".repeat(64);

const description = (accounts: Description["accounts"] = []): Description => ({
  contractVersion: CONTRACT_VERSION,
  appsVersion: "2.0.0",
  effectVersion: "4.1.4",
  mcp: null,
  accounts,
  settings: [],
  scheduledJobs: [],
  unknownReason: null,
  startFailure: null,
  publicPaths: [],
  http: { firstResponseMs: null },
});

const bank: Description["accounts"][number] = {
  name: "bank",
  owner: "user",
  provider: { name: "Bank", auth: {}, hosts: ["api.bank.example"] },
};

/** A host part over fakes: one plugin, `p`, active on `build` with the given description. */
function part(options: { accountsOnly: boolean; accounts?: Description["accounts"] }) {
  const calls: string[] = [];
  const installed = vi.fn(async () => [
    {
      plugin: { id: "p", requirements: { accounts: { bank: { scope: "user" } } } },
      links: [
        { requirement: "bank", scope: "user", account: "acct-1", current: true },
        { requirement: "dropped", scope: "user", account: "acct-2", current: true },
      ],
    },
  ]);
  const unlinkAccount = vi.fn(async () => ({}));
  const options_: HostPartOptions = {
    client: {
      compile: vi.fn(),
      prepare: vi.fn(),
      activate: vi.fn(async (plugin: string, built: string, invocation: string) => {
        calls.push(`activate ${plugin} ${built} ${invocation}`);
        return { ok: true };
      }) as never,
      accountEvent: vi.fn(),
      remove: vi.fn(async (plugin: string) => {
        calls.push(`remove ${plugin}`);
        return { ok: true };
      }) as never,
    },
    running: () => false,
    builds: { putBuild: vi.fn(), putSource: vi.fn(), readSource: vi.fn() },
    store: {
      recordBuild: vi.fn(),
      build: vi.fn(async () => description(options.accounts ?? []) as never),
    },
    plugins: {
      get: vi.fn(async () => ({
        version: {
          host: { build, sourceDigest: build },
          sandbox: options.accountsOnly ? { accountsOnly: true } : null,
        },
      })) as never,
      inventoryPage: vi.fn(async () => ({ items: [{ id: "p", host: true }] })) as never,
    },
    settings: { generate: vi.fn(async () => calls.push("settings")) as never },
    grants: {
      issue: vi.fn(),
      background: vi.fn((grant: Parameters<HostPartOptions["grants"]["background"]>[0]) => {
        calls.push(`background ${grant.links.map(({ account }) => account).join(",")}`);
        return { invocation: { id: "background:p" }, release: () => {} } as never;
      }),
      endBackground: vi.fn(() => calls.push("end background")),
    },
    engine: () => ({ installed, unlinkAccount, accountList: vi.fn() }) as never,
    listTools: vi.fn(async () => {
      calls.push("list tools");
    }),
    onError: vi.fn(),
  };
  return { part: new HostPart(options_), calls, installed, unlinkAccount, options: options_ };
}

describe("activate", () => {
  test("without accounts, the engine is never asked", async () => {
    const { part: host, calls, installed } = part({ accountsOnly: false });
    await host.activate(owner, "p");
    expect(installed).not.toHaveBeenCalled();
    expect(calls).toEqual([
      "settings",
      "background ",
      `activate p ${build} background:p`,
      "list tools",
    ]);
  });

  test("with an accounts-only declaration, links to dropped slots are unlinked first", async () => {
    const { part: host, calls, unlinkAccount } = part({ accountsOnly: true, accounts: [bank] });
    await host.activate(owner, "p");
    expect(unlinkAccount).toHaveBeenCalledExactlyOnceWith(
      { plugin: "p", requirement: "dropped", scope: "user", account: "acct-2" },
      expect.anything(),
    );
    expect(calls).toEqual([
      "settings",
      "background acct-1,acct-2",
      `activate p ${build} background:p`,
      "list tools",
    ]);
  });

  test("unlessCurrent skips a plugin this Home already brought to its active build", async () => {
    const { part: host, calls } = part({ accountsOnly: false });
    await host.activate(owner, "p");
    await host.reconcile(owner);
    expect(calls.filter((call) => call.startsWith("activate"))).toHaveLength(1);
  });
});

describe("remove", () => {
  test("a removal swept while the host is stopped waits for it", async () => {
    const { part: host, calls } = part({ accountsOnly: false });
    expect(await host.remove("p", { start: false })).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a removal that may start the host ends the background work and deletes the data", async () => {
    const { part: host, calls } = part({ accountsOnly: false });
    expect(await host.remove("p", { start: true })).toBe(true);
    expect(calls).toEqual(["end background", "remove p"]);
  });
});

describe("hostPartError", () => {
  const thrown = (error: unknown, refusal?: (message: string) => string) => {
    try {
      hostPartError(error, refusal);
    } catch (caught) {
      return caught;
    }
    throw new Error("hostPartError returned");
  };

  test("a host that cannot start is a conflict raised before any effect", () => {
    expect(thrown(new PluginHostError("not-started", "workerd is missing"))).toMatchObject({
      code: "conflict",
      reason: "plugin-host-unavailable",
      message: "The plugin host is unavailable: workerd is missing",
    });
  });

  test("an interrupted request has an unknown outcome", () => {
    expect(thrown(new PluginHostError("interrupted", "lost"))).toBeInstanceOf(
      OperationOutcomeUnknown,
    );
  });

  test("a refusal is the person's to fix when the caller words it", () => {
    const refused = thrown(
      new PluginHostError("plugin", "Cannot change applied migration 0001_init"),
      (message) => `This version cannot run on the plugin's data. ${message}`,
    );
    expect(refused).toBeInstanceOf(OpensteerError);
    expect(refused).toMatchObject({
      code: "bad_request",
      message:
        "This version cannot run on the plugin's data. Cannot change applied migration 0001_init",
    });
    expect(thrown(new PluginHostError("refused", "busy"))).toMatchObject({ code: "conflict" });
  });

  test("anything but a host error passes through", () => {
    const error = new Error("database");
    expect(thrown(error)).toBe(error);
  });
});
