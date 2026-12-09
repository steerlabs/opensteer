import {
  CloudComputerDesiredSchema,
  CloudComputerIdentitySchema,
  CloudComputerReportSchema,
  type CloudComputerDesired,
  type CloudComputerId,
  type CloudComputerReport,
} from "@opensteer/control-plane-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  BootstrapScrubFailure,
  ProviderOutcomeUnknown,
  ProviderRateLimited,
  ProviderWriteRejected,
  provisionerFailure,
  RemoteRequestError,
} from "./http.js";
import type { AccountApi } from "./account.js";
import type { Addresses, CreateVm, DnsProvider, VmProvider, VmServer } from "./provider.js";
import { Reconciler } from "./reconcile.js";
import { CloudflareDns } from "./cloudflare.js";
import { ComputeFake, globalPath, regionPath, zonePath } from "./google-compute.test-support.js";

const home = CloudComputerDesiredSchema.parse({
  id: "cc_00000000-0000-4000-8000-000000000001",
  generation: 1,
  revision: 1,
  readinessStartedAt: new Date(10).toISOString(),
  hostname: "home-1.example.com",
  state: "active",
  region: null,
  serverType: null,
  release: {
    version: "1",
    installerUrl: "https://example.com/home.sh",
    installerSha256: "a".repeat(64),
  },
  bootstrapToken: "boot_token",
});
const second = CloudComputerDesiredSchema.parse({
  ...home,
  id: "cc_00000000-0000-4000-8000-000000000002",
  hostname: "home-2.example.com",
});
const identity = CloudComputerIdentitySchema.parse({
  deploymentId: "dep_00000000-0000-4000-8000-000000000001",
  hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
});
const changed = CloudComputerIdentitySchema.parse({
  ...identity,
  hostKeyFingerprint: `sha256:${"b".repeat(43)}`,
});

function harness({
  concurrency = 2,
  compute,
  adapter,
  zone,
}: { concurrency?: number; compute?: ComputeFake; adapter?: VmProvider; zone?: DnsProvider } = {}) {
  const reports: CloudComputerReport[] = [];
  const onError = vi.fn();
  const calls: string[] = [];
  const servers = new Map<number, VmServer & { home: CloudComputerId }>();
  const records = new Map<string, Addresses>();
  let nextId = 1;
  const put = (computer: CloudComputerDesired, status: VmServer["status"]) => {
    const id = nextId++;
    const server = {
      id,
      generation: computer.generation,
      status,
      home: computer.id,
      ipv4: `192.0.2.${id}`,
      ipv6: null,
      firewalls: [{ id: 100, status: "applied" as const }],
    };
    servers.set(id, server);
    return server;
  };
  const provider = {
    ensureFirewall: vi.fn(async () => {
      calls.push("firewall");
      return 100;
    }),
    ensureFirewallAttached: vi.fn(async () => true),
    listManaged: vi.fn(async () =>
      [...servers.values()].map((server) => ({ id: server.home, server })),
    ),
    find: vi.fn(async (id: CloudComputerId) =>
      [...servers.values()].filter((server) => server.home === id),
    ),
    create: vi.fn(async (input: CreateVm) => {
      calls.push(`create:${input.generation}`);
      return put({ ...home, id: input.id, generation: input.generation }, "off");
    }),
    describe: vi.fn(async (id: number) => servers.get(id)),
    powerOn: vi.fn(async (id: number) => {
      calls.push(`powerOn:${id}`);
      const server = servers.get(id)!;
      expect(
        [...servers.values()].filter(
          (other) => other.home === server.home && other.status === "running",
        ),
      ).toEqual([]);
      servers.set(id, { ...server, status: "running" });
    }),
    powerOff: vi.fn(async (id: number) => {
      calls.push(`powerOff:${id}`);
      servers.set(id, { ...servers.get(id)!, status: "off" });
    }),
    delete: vi.fn(async (id: number) => {
      calls.push(`delete:${id}`);
      servers.delete(id);
    }),
  } satisfies VmProvider;
  const vmProvider = adapter ?? compute?.adapter() ?? provider;
  const dns =
    zone ??
    ({
      listManaged: vi.fn(async () =>
        [...records.keys()].map((hostname) => ({ id: home.id, hostname })),
      ),
      ensureRecords: vi.fn(async (hostname: string, addresses: Addresses) => {
        calls.push("dns");
        records.set(hostname, addresses);
      }),
      removeRecords: vi.fn(async (hostname: string) => {
        calls.push("removeDns");
        records.delete(hostname);
      }),
    } satisfies DnsProvider);
  const status = {
    desired: [home],
    identity: identity as typeof identity | undefined,
    now: 10,
  };
  const account: AccountApi = {
    acquire: vi.fn(async () => {}),
    check: vi.fn<AccountApi["check"]>(async (id, check) => {
      const row = status.desired.find((computer) => computer.id === id);
      if (check.operation === "orphan") return !row;
      if (compute && row) {
        const writes = row.pendingProviderWrites ?? [];
        if ("revision" in check && check.revision !== row.revision) return false;
        if (check.operation === "begin-provider-write") {
          row.pendingProviderWrites = [
            ...writes,
            { ...check.write, recoverAfter: new Date(status.now + 1000).toISOString() },
          ];
        }
        if (check.operation === "send-provider-write") {
          row.pendingProviderWrites = writes.map((write) =>
            write.token === check.token ? { ...write, dispatched: true } : write,
          );
        }
        if (
          check.operation === "finish-provider-write" ||
          check.operation === "recover-provider-write"
        )
          row.pendingProviderWrites = writes.filter(({ token }) => token !== check.token);
      }
      if (check.operation === "finish-provider-write") return Boolean(row);
      return check.revision === row?.revision;
    }),
    desired: vi.fn(async () => status.desired),
    report: vi.fn<AccountApi["report"]>(async (report) => {
      reports.push(CloudComputerReportSchema.parse(report));
      if (report.providerServerId || report.providerServerRef) {
        status.desired = status.desired.map((row) =>
          row.id === report.id && row.revision === report.revision
            ? {
                ...row,
                ...(report.providerServerId ? { providerServerId: report.providerServerId } : {}),
                ...(report.providerServerRef
                  ? { providerServerRef: report.providerServerRef }
                  : {}),
              }
            : row,
        );
      }
      return true;
    }),
  };
  const setup = (client: AccountApi = account) =>
    new Reconciler({
      account: client,
      provider: vmProvider,
      dns,
      discover: async () => status.identity,
      accountOrigin: new URL("https://account.example.com"),
      image: "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64",
      defaultRegion: "us-central1",
      defaultServerType: "e2-medium",
      concurrency,
      readinessTimeoutMs: 1000,
      orphanGraceMs: 60_000,
      onError,
      now: () => status.now,
    });
  const reconciler = setup();
  const signal = new AbortController().signal;
  return {
    calls,
    put,
    provider,
    vmProvider,
    dns,
    records,
    servers,
    account,
    status,
    reports,
    onError,
    pass: () => reconciler.pass(signal),
    another: (client: AccountApi) => setup(client).pass(signal),
    pin: () => {
      status.desired = status.desired.map((row) => ({
        ...row,
        revision: row.revision + 1,
        bootCompleted: true,
        observedIdentity: identity,
      }));
    },
    restart: () => setup().pass(signal),
    last: () => reports.at(-1),
  };
}
type Harness = ReturnType<typeof harness>;

describe("Cloud Computer reconciliation", () => {
  const cases: { name: string; run(h: Harness): Promise<void> }[] = [
    {
      name: "creates a fresh VM",
      async run(h) {
        await h.pass();
        expect(h.calls).toEqual(["firewall", "create:1", "powerOn:1", "dns"]);
        expect(h.last()).toMatchObject({
          phase: "booting",
          observedIdentity: null,
          providerServerId: 1,
        });
        h.pin();
        await h.pass();
        expect(h.last()).toMatchObject({
          phase: "ready",
          observedIdentity: identity,
          providerServerId: 1,
        });
        expect(h.provider.create.mock.calls[0]?.[0]).toMatchObject({
          region: "us-central1",
          serverType: "e2-medium",
        });
      },
    },
    {
      name: "finds the original VM after a lost create response",
      async run(h) {
        h.provider.create.mockImplementationOnce(async () => {
          h.put(home, "off");
          throw new Error("Lost response with boot_token");
        });
        await h.pass();
        // A lost answer says nothing of the computer: no failed report, the error is the
        // operator's, and the next pass finds the VM (P2).
        expect(h.reports.some(({ phase }) => phase === "failed")).toBe(false);
        expect(h.onError).toHaveBeenCalledWith(new Error("Lost response with boot_token"));
        await h.restart();
        expect(h.provider.create).toHaveBeenCalledTimes(1);
        expect(h.last()?.phase).toBe("booting");
      },
    },
    {
      name: "powers on an existing VM without a token",
      async run(h) {
        h.status.desired = [{ ...home, bootstrapToken: undefined }];
        h.put(home, "off");
        await h.pass();
        expect(h.calls).toEqual(["firewall", "powerOn:1", "dns"]);
        expect(h.last()?.phase).toBe("booting");
      },
    },
    {
      name: "repairs DNS drift",
      async run(h) {
        const server = h.put(home, "running");
        h.records.set(home.hostname, { ipv4: "192.0.2.100", ipv6: "2001:db8::1" });
        await h.pass();
        expect(h.records.get(home.hostname)).toEqual({ ipv4: server.ipv4, ipv6: null });
      },
    },
    {
      name: "keeps the VM on readiness timeout",
      async run(h) {
        h.status.identity = undefined;
        await h.pass();
        expect(h.last()?.phase).toBe("booting");
        h.status.now += 1000;
        await h.pass();
        await h.pass();
        expect(h.last()).toMatchObject({
          phase: "failed",
          lastError: "The Cloud Computer did not become ready before its deadline.",
        });
        expect(h.provider.create).toHaveBeenCalledTimes(1);
        expect(h.provider.delete).not.toHaveBeenCalled();
        expect(h.reports.map(({ phase }) => phase)).toEqual(["provisioning", "booting", "failed"]);
      },
    },
    {
      name: "keeps an expired initial deadline visible across restart",
      async run(h) {
        h.status.identity = undefined;
        h.status.desired = [{ ...home, readinessStartedAt: new Date(h.status.now).toISOString() }];
        await h.pass();
        h.status.now += 1000;
        await h.restart();
        expect(h.last()).toMatchObject({
          phase: "failed",
          lastError: "The Cloud Computer did not become ready before its deadline.",
        });
        expect(h.provider.create).toHaveBeenCalledTimes(1);
      },
    },
    {
      name: "reports changed identity and retains the first identity",
      async run(h) {
        await h.pass();
        h.pin();
        await h.pass();
        h.status.identity = changed;
        await h.pass();
        expect(h.last()).toMatchObject({
          phase: "failed",
          observedIdentity: identity,
          lastError: "The Cloud Computer reported a different Home identity for this generation.",
        });
        expect(h.records.has(home.hostname)).toBe(false);
        h.status.desired = [{ ...h.status.desired[0]!, observedIdentity: identity }];
        await h.restart();
        expect(h.last()).toMatchObject({ phase: "failed", observedIdentity: identity });
      },
    },
    {
      name: "replaces a generation without double-serving",
      async run(h) {
        h.put(home, "running");
        h.status.desired = [{ ...home, generation: 2 }];
        await h.pass();
        expect(h.calls).toEqual([
          "removeDns",
          "powerOff:1",
          "firewall",
          "create:2",
          "powerOn:2",
          "dns",
        ]);
        expect(h.servers.get(1)?.status).toBe("off");
        h.pin();
        await h.pass();
        expect(h.calls.at(-1)).toBe("delete:1");
        expect(h.last()).toMatchObject({ phase: "ready", generation: 2, providerServerId: 2 });
      },
    },
    {
      name: "keeps the old VM when a replacement has no token",
      async run(h) {
        h.put(home, "running");
        h.status.desired = [{ ...home, generation: 2, bootstrapToken: undefined }];
        await h.pass();
        expect(h.calls).toEqual([]);
        expect(h.last()).toMatchObject({
          phase: "failed",
          lastError: "A bootstrap token is required to create this Cloud Computer.",
        });
      },
    },
    {
      name: "blocks fresh creation with no bootstrap token",
      async run(h) {
        h.status.desired = [{ ...home, bootstrapToken: undefined }];
        await h.pass();
        expect(h.provider.create).not.toHaveBeenCalled();
        expect(h.last()?.phase).toBe("failed");
      },
    },
    {
      name: "suspends and resumes the same VM, DNS and identity",
      async run(h) {
        await h.pass();
        h.pin();
        const active = h.status.desired[0]!;
        h.status.desired = [
          {
            ...active,
            revision: active.revision + 1,
            state: "suspended",
            bootstrapToken: undefined,
          },
        ];
        await h.pass();
        expect(h.servers.get(1)?.status).toBe("off");
        expect(h.records.has(home.hostname)).toBe(false);
        expect(h.last()).toMatchObject({ phase: "suspended", observedIdentity: identity });
        h.status.desired = [
          { ...active, revision: active.revision + 2, bootstrapToken: undefined },
        ];
        await h.pass();
        expect(h.servers.get(1)?.status).toBe("running");
        expect(h.last()).toMatchObject({
          phase: "ready",
          providerServerId: 1,
          observedIdentity: identity,
        });
      },
    },
    {
      name: "reports a tombstone after delete is confirmed",
      async run(h) {
        const server = h.put(home, "running");
        h.status.desired = [{ ...home, state: "deleted", bootstrapToken: undefined }];
        h.provider.delete.mockImplementationOnce(async (id) => {
          h.calls.push(`delete:${id}`);
        });
        await h.pass();
        expect(h.last()?.phase).toBe("deleting");
        await h.restart();
        expect(h.calls.filter((call) => call === "removeDns")).toHaveLength(2);
        expect(h.calls.filter((call) => call === "delete:1")).toHaveLength(2);
        expect(h.provider.describe).toHaveBeenLastCalledWith(
          server.id,
          expect.any(AbortSignal),
          server.generation,
        );
        expect(h.last()).toMatchObject({
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        });
      },
    },
    {
      name: "removes DNS and tombstones an already absent VM",
      async run(h) {
        h.status.desired = [{ ...home, state: "deleted", bootstrapToken: undefined }];
        await h.pass();
        expect(h.calls).toEqual(["removeDns"]);
        expect(h.last()?.phase).toBe("deleted");
      },
    },
    {
      name: "isolates provider errors to one Cloud Computer",
      async run(h) {
        h.status.desired = [home, second];
        h.provider.find.mockRejectedValueOnce(new Error("provider secret"));
        await h.pass();
        // The failed read is unknown, not a failed computer: nothing is reported for it (P2).
        expect(h.reports.filter(({ id }) => id === home.id)).toEqual([]);
        expect(h.reports).toContainEqual(
          expect.objectContaining({ id: second.id, phase: "booting" }),
        );
        expect(h.onError).toHaveBeenCalledWith(new Error("provider secret"));
      },
    },
    {
      name: "leaves a provider generation newer than desired alone",
      async run(h) {
        h.put({ ...home, generation: 2 }, "running");
        h.status.desired = [{ ...home, state: "deleted", bootstrapToken: undefined }];
        await h.pass();
        expect(h.calls).toEqual([]);
        expect(h.last()?.phase).toBe("failed");
      },
    },
    {
      name: "deduplicates acknowledged reports",
      async run(h) {
        await h.pass();
        await h.pass();
        expect(h.reports.map(({ phase }) => phase)).toEqual(["provisioning", "booting"]);
      },
    },
  ];
  it.each(cases)("$name", ({ run }) => run(harness()));

  it.each(["the in-memory provider", "Google"])(
    "reconciles the VM, DNS and Home identity through its lifecycle on %s",
    async (provider) => {
      const compute = provider === "Google" ? new ComputeFake() : undefined;
      const h = harness(compute ? { compute } : {});
      h.status.desired = [{ ...home, region: null, serverType: null }];
      await h.pass();
      expect(h.last()?.phase).toBe("booting");
      const initial = (await h.vmProvider.find(home.id, new AbortController().signal))[0]!;
      expect(initial.ipv4).toBe(h.records.get(home.hostname)?.ipv4);
      h.pin();
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "ready", observedIdentity: identity });
      const active = h.status.desired[0]!;
      h.status.desired = [
        { ...active, revision: active.revision + 1, state: "suspended", bootstrapToken: undefined },
      ];
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "suspended", ipv4: initial.ipv4 });
      expect(h.records.has(home.hostname)).toBe(false);
      h.status.desired = [{ ...active, revision: active.revision + 2, bootstrapToken: undefined }];
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "ready", ipv4: initial.ipv4 });
      expect(h.last()?.providerServerRef ?? h.last()?.providerServerId).toBe(initial.id);
      h.status.desired = [
        { ...h.status.desired[0]!, revision: active.revision + 3, state: "deleted" },
      ];
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "deleted", providerServerId: null, ipv4: null });
      expect(h.records.size).toBe(0);
      expect(await h.vmProvider.listManaged(new AbortController().signal)).toEqual([]);
      if (compute) expect(compute.addresses.size).toBe(0);
    },
  );

  it("records the Google insert before dispatch and scrubs metadata after the Account receipt", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home, region: null, serverType: null }];
    await h.pass();
    const [instance] = compute.instances.values();
    const [insert] = compute.requests.filter(
      ({ method, path }) => method === "POST" && path === `${zonePath}/instances`,
    );
    const checks = vi.mocked(h.account.check).mock.calls.map(([, check]) => check);
    expect(checks).toContainEqual(
      expect.objectContaining({
        operation: "begin-provider-write",
        write: expect.objectContaining({ kind: "create", token: insert?.query.get("requestId") }),
      }),
    );
    expect(checks).toContainEqual(
      expect.objectContaining({
        operation: "send-provider-write",
        token: insert?.query.get("requestId"),
      }),
    );
    expect(h.reports.map(({ phase }) => phase)).toEqual(["provisioning", "booting"]);
    expect(instance?.metadata.items).toContainEqual({
      key: "opensteer-bootstrap-ready",
      value: "1",
    });
    expect(instance?.metadata.items.find(({ key }) => key === "user-data")?.value).toContain(
      "/instance/attributes/opensteer-bootstrap-ready",
    );
    h.pin();
    await h.pass();
    expect(instance?.metadata.items.some(({ key }) => key === "user-data")).toBe(true);
    h.status.desired = [{ ...h.status.desired[0]!, bootstrapReceiptRecorded: true }];
    await h.pass();
    expect(instance?.metadata.items.map(({ key }) => key)).toEqual([
      "enable-oslogin",
      "block-project-ssh-keys",
      "disable-legacy-endpoints",
      "serial-port-enable",
    ]);
  });

  it("gives two Google purchases in one pass distinct address and instance request IDs", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }, { ...second }];
    await h.pass();
    const addresses = compute.requests.filter(
      ({ method, path }) => method === "POST" && path === `${regionPath}/addresses`,
    );
    const instances = compute.requests.filter(
      ({ method, path }) => method === "POST" && path === `${zonePath}/instances`,
    );
    expect(addresses).toHaveLength(2);
    expect(instances).toHaveLength(2);
    expect(
      new Set([...addresses, ...instances].map(({ query }) => query.get("requestId"))).size,
    ).toBe(4);
    expect(compute.addresses.size).toBe(2);
    expect(compute.instances.size).toBe(2);

    const originalAddress = addresses.find(({ body }) => JSON.stringify(body).includes(home.id))!;
    const originalInsert = instances.find(({ body }) => JSON.stringify(body).includes(home.id))!;
    const [, journal] = vi
      .mocked(h.account.check)
      .mock.calls.find(
        ([id, check]) =>
          id === home.id &&
          check.operation === "begin-provider-write" &&
          check.write.kind === "create",
      )!;
    if (journal.operation !== "begin-provider-write") throw new Error("Missing the create journal");
    expect(originalInsert.query.get("requestId")).toBe(journal.write.token);
    // A fresh adapter derives the address request id from the same generation's address.
    const replay = new ComputeFake();
    await replay
      .adapter()
      .prepareCreate({ id: home.id, generation: home.generation }, new AbortController().signal);
    const replayedAddress = replay.requests.find(
      ({ method, path }) => method === "POST" && path === `${regionPath}/addresses`,
    );
    expect(replayedAddress?.query.get("requestId")).toBe(originalAddress.query.get("requestId"));
  });

  it.each(["conflict", "rejected"])(
    "keeps a verified Google replacement ready when the last metadata scrub is %s",
    async (failure) => {
      const compute = new ComputeFake();
      const adapter = compute.adapter();
      const h = harness({ compute, adapter });
      h.status.desired = [{ ...home }];
      await h.pass();
      const [old] = compute.instances.values();
      h.status.desired = [{ ...home, generation: 2, revision: 2 }];
      await h.pass();
      const replacement = [...compute.instances.values()].find(({ name }) => name !== old?.name)!;
      h.pin();
      h.status.desired = [{ ...h.status.desired[0]!, bootstrapReceiptRecorded: true }];
      h.status.now += 1000;
      h.records.clear();
      const scrub = vi.spyOn(adapter, "updateBootstrap").mockImplementationOnce(async () => {
        expect(h.records.get(home.hostname)?.ipv4).toBe(
          replacement.networkInterfaces[0]?.accessConfigs[0]?.natIP,
        );
        expect(compute.instances.has(old!.name)).toBe(false);
        if (failure === "rejected") throw new RemoteRequestError("Google Compute Engine", 403);
        return false;
      });
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "ready", generation: 2 });
      expect(h.onError).toHaveBeenCalledExactlyOnceWith(expect.any(BootstrapScrubFailure));
      expect(replacement.metadata.items.some(({ key }) => key === "user-data")).toBe(true);
      await h.pass();
      expect(scrub).toHaveBeenCalledTimes(2);
      expect(h.last()?.phase).toBe("ready");
      expect(replacement.metadata.items.some(({ key }) => key === "user-data")).toBe(false);
    },
  );

  it.each(["superseded", "refused"] as const)(
    "does not hide a %s Account check inside the metadata scrub",
    async (outcome) => {
      const compute = new ComputeFake();
      const adapter = compute.adapter();
      const h = harness({ compute, adapter });
      h.status.desired = [{ ...home }];
      await h.pass();
      h.pin();
      await h.pass();
      expect(h.last()?.phase).toBe("ready");
      h.status.desired = [{ ...h.status.desired[0]!, bootstrapReceiptRecorded: true }];
      const reports = h.reports.length;
      const answer = vi.mocked(h.account.check).getMockImplementation()!;
      let inScrub = false;
      vi.mocked(h.account.check).mockImplementation(async (id, check, signal) => {
        if (inScrub && check.operation === "mutate") {
          if (outcome === "refused") throw new RemoteRequestError("Account", 403);
          return false;
        }
        return answer(id, check, signal);
      });
      vi.spyOn(adapter, "updateBootstrap").mockImplementationOnce(async (_id, _r, _s, check) => {
        inScrub = true;
        await check?.();
        return true;
      });
      if (outcome === "refused")
        await expect(h.pass()).rejects.toMatchObject({ service: "Account", status: 403 });
      else await h.pass();
      expect(h.onError).not.toHaveBeenCalledWith(expect.any(BootstrapScrubFailure));
      expect(h.reports).toHaveLength(reports);
    },
  );

  it("reads one Compute inventory per pass for the whole Google fleet", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    const third = CloudComputerDesiredSchema.parse({
      ...home,
      id: "cc_00000000-0000-4000-8000-000000000003",
      hostname: "home-3.example.com",
    });
    h.status.desired = [{ ...home }, { ...second }, third];
    await h.pass();
    h.pin();
    await h.pass();
    expect(h.reports.slice(-3).map(({ phase }) => phase)).toEqual(["ready", "ready", "ready"]);
    const start = compute.requests.length;
    await h.pass();
    const reads = compute.requests.slice(start).filter(({ method }) => method === "GET");
    const lists = reads.filter(({ path }) => /\/(instances|addresses|operations)$/u.test(path));
    expect(lists.map(({ path }) => path).sort()).toEqual(
      [
        `${zonePath}/instances`,
        `${regionPath}/addresses`,
        "projects/test-project/aggregated/instances",
      ].sort(),
    );
    expect(
      lists
        .filter(({ path }) => !path.includes("/aggregated/"))
        .every(({ query }) => query.get("fields")?.startsWith("items(")),
    ).toBe(true);
    expect(reads.filter(({ path }) => path.startsWith(`${zonePath}/instances/`))).toEqual([]);
    expect(reads.filter(({ path }) => path.startsWith(`${regionPath}/addresses/`))).toEqual([]);
  });

  it.each([403, 429] as const)(
    "backs off a Compute rate limit (%i) without reporting any Home as failed",
    async (status) => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const compute = new ComputeFake();
      compute.rateLimitStatus = status;
      const h = harness({ compute });
      h.status.desired = [{ ...home }, { ...second }];
      await h.pass();
      h.pin();
      await h.pass();
      const reports = h.reports.length;
      compute.rateLimitRequests = 1;
      await expect(h.pass()).rejects.toBeInstanceOf(ProviderRateLimited);
      const sent = compute.requests.length;
      await expect(h.pass()).rejects.toBeInstanceOf(ProviderRateLimited);
      expect(compute.requests).toHaveLength(sent);
      expect(h.reports).toHaveLength(reports);
      now += 61_000;
      await h.pass();
      expect(h.reports.some(({ phase }) => phase === "failed")).toBe(false);
      expect(provisionerFailure(new ProviderRateLimited(now))).toMatchObject({
        event: "home-provisioner.provider.rate-limited",
      });
      vi.restoreAllMocks();
    },
  );

  it("finishes a rate-limited Google insert as not sent and creates the VM after the backoff", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const compute = new ComputeFake();
    compute.rateLimitMatch = (method, path) =>
      method === "POST" && path === `${zonePath}/instances`;
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await expect(h.pass()).rejects.toBeInstanceOf(ProviderRateLimited);
    expect(h.reports).toEqual([]);
    expect(h.status.desired[0]?.pendingProviderWrites ?? []).toEqual([]);
    expect(compute.instances.size).toBe(0);
    now += 61_000;
    await h.pass();
    expect(compute.instances.size).toBe(1);
    expect(h.reports.some(({ phase }) => phase === "failed")).toBe(false);
    vi.restoreAllMocks();
  });

  it("keeps a lost Google insert unknown and deletes its late VM and reservation", async () => {
    const compute = new ComputeFake();
    compute.nextInsert = "late";
    const h = harness({ compute });
    h.status.desired = [{ ...home, region: null, serverType: null }];
    await h.pass();
    expect(h.reports.map(({ phase }) => phase)).toEqual(["provisioning"]);
    expect([...compute.instances.values()][0]?.status).toBe("PROVISIONING");
    const write = h.status.desired[0]?.pendingProviderWrites?.[0];
    expect(write).toMatchObject({ kind: "create", dispatched: true });
    const [operationPath] = [...compute.operations.entries()].find(
      ([, { operation }]) => operation.clientOperationId === write?.token,
    )!;
    h.status.desired = [
      { ...h.status.desired[0]!, revision: 2, state: "deleted", bootstrapToken: undefined },
    ];
    h.status.now += 2000;
    await h.restart();
    expect(h.last()?.phase).toBe("deleting");
    expect(compute.addresses.size).toBe(1);
    expect(compute.requests.filter(({ method }) => method === "DELETE")).toEqual([]);
    compute.complete(operationPath);
    await h.pass();
    expect(h.last()?.phase).toBe("deleted");
    expect(compute.instances.size).toBe(0);
    expect(compute.addresses.size).toBe(0);
    expect(h.dns.ensureRecords).not.toHaveBeenCalled();
  });

  it("leaves a Cloud Computer with a managed VM in another zone to an operator and reconciles the rest", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }, { ...second }];
    await h.pass();
    const stray = [...compute.instances.values()].find(
      ({ labels }) => labels["opensteer-cloud-computer"] === home.id,
    )!;
    compute.instances.delete(stray.name);
    compute.otherZones.set("zones/us-east1-b", [stray]);
    compute.unreachable = ["zones/asia-east1-a"];
    compute.pageSize = 1;
    h.status.desired = h.status.desired.map((row) => ({
      ...row,
      revision: row.revision + 1,
      state: "suspended" as const,
      bootstrapToken: undefined,
    }));
    const start = compute.requests.length;
    await h.pass();
    const requests = compute.requests.slice(start);
    const aggregated = requests.filter(({ path }) => path.endsWith("/aggregated/instances"));
    expect(aggregated.length).toBeGreaterThan(1);
    expect(aggregated.every(({ query }) => query.get("returnPartialSuccess") === "true")).toBe(
      true,
    );
    expect(
      requests.filter(
        ({ method, path }) => method !== "GET" && path.includes(home.id.replace("_", "-")),
      ),
    ).toEqual([]);
    const other = [...compute.instances.values()].find(
      ({ labels }) => labels["opensteer-cloud-computer"] === second.id,
    )!;
    expect(other.status).toBe("TERMINATED");
    const byId = new Map(h.reports.slice(-2).map((report) => [report.id, report]));
    expect(byId.get(second.id)).toMatchObject({ phase: "suspended" });
    expect(byId.get(home.id)).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer provider operation failed.",
    });
    const placement = h.onError.mock.calls
      .map(([error]) => provisionerFailure(error))
      .find(({ event }) => event === "home-provisioner.provider.wrong-zone");
    expect(placement).toEqual({
      event: "home-provisioner.provider.wrong-zone",
      message:
        `Managed Compute instance ${stray.name} of ${home.id} is in zones/us-east1-b, outside ` +
        "the configured zone us-central1-a. Nothing is done to this Cloud Computer until an " +
        "operator deletes or relabels that instance or sets the zone back.",
    });
    expect(compute.logs).toContainEqual({
      event: "home-provisioner.provider.zones-unreachable",
      scopes: ["zones/asia-east1-a"],
    });
  });

  it("sweeps an address-only Google orphan after the grace period and a fresh Account check", async () => {
    const compute = new ComputeFake();
    compute.nextInsert = "quota";
    const h = harness({ compute });
    h.status.desired = [{ ...home, region: null, serverType: null }];
    await h.pass();
    expect(h.last()?.phase).toBe("failed");
    expect(compute.addresses.size).toBe(1);
    h.status.desired = [];
    h.status.now += 60_000;
    await h.pass();
    expect(compute.addresses.size).toBe(1);
    h.status.now += 60_000;
    await h.pass();
    expect(compute.addresses.size).toBe(0);
    expect(h.account.check).toHaveBeenCalledWith(
      home.id,
      { operation: "orphan" },
      expect.any(AbortSignal),
    );
  });

  it("reports a deleted Google computer deleted only once every snapshot of its disks is gone", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    const disk = `os-${home.id.replace("_", "-")}-1`;
    const own = [compute.addSnapshot(disk), compute.addSnapshot(`${disk}-r202612091530`)];
    const taking = compute.addSnapshot(disk, "CREATING");
    const others = compute.addSnapshot(`os-${second.id.replace("_", "-")}-1`);
    h.status.desired = [{ ...h.status.desired[0]!, revision: 9, state: "deleted" }];
    await h.pass();
    expect(compute.instances.size).toBe(0);
    expect(compute.addresses.size).toBe(0);
    expect(h.last()?.phase).toBe("deleting");
    expect([...compute.snapshots.keys()]).toEqual([taking, others]);
    compute.snapshots.get(taking)!.status = "READY";
    await h.pass();
    expect(h.last()?.phase).toBe("deleted");
    expect([...compute.snapshots.keys()]).toEqual([others]);
    expect(
      compute.requests
        .filter(({ method, path }) => method === "DELETE" && path.includes("/snapshots/"))
        .map(({ path }) => path.split("/").at(-1)),
    ).toEqual([...own, taking]);
  });

  it("sweeps an orphan's snapshots after the grace period, once no machine of it is left", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    const snapshot = compute.addSnapshot(`os-${home.id.replace("_", "-")}-1`);
    h.status.desired = [];
    h.status.now += 60_000;
    await h.pass();
    h.status.now += 60_000;
    await h.pass();
    // The machine went in this sweep; its snapshots wait for one that finds it gone.
    expect(compute.instances.size).toBe(0);
    expect(compute.snapshots.has(snapshot)).toBe(true);
    h.status.now += 60_000;
    await h.pass();
    expect(compute.snapshots.size).toBe(0);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("deletes a deleted Google computer's other disks before its snapshots, and only those no instance uses", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    const disk = `os-${home.id.replace("_", "-")}-1`;
    // The boot disk a restore swapped out, one made from a snapshot and attached to a machine
    // that is not a Home, and another computer's restored disk.
    const swappedOut = `${disk}-r202612091530`;
    const attached = `${disk}-r202612091600`;
    const othersDisk = `os-${second.id.replace("_", "-")}-1-r202612091530`;
    compute.addDisk(swappedOut);
    compute.addDisk(attached, { attachedTo: "debug-vm" });
    compute.addDisk(othersDisk);
    const snapshot = compute.addSnapshot(swappedOut);
    h.status.desired = [{ ...h.status.desired[0]!, revision: 9, state: "deleted" }];
    await h.pass();
    expect(h.last()?.phase).toBe("deleting");
    expect(compute.disks.has(swappedOut)).toBe(false);
    expect(compute.disks.has(attached)).toBe(true);
    expect(compute.disks.has(othersDisk)).toBe(true);
    expect(compute.instances.has("debug-vm")).toBe(true);
    // Its snapshots wait while a disk of it is left.
    expect(compute.snapshots.has(snapshot)).toBe(true);
    compute.instances.delete("debug-vm");
    await h.pass();
    expect(h.last()?.phase).toBe("deleted");
    expect(compute.disks.has(attached)).toBe(false);
    expect(compute.snapshots.size).toBe(0);
    expect(compute.disks.has(othersDisk)).toBe(true);
  });

  it("sweeps an orphan's detached disks after the grace period, and its snapshots after them", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    const disk = `os-${home.id.replace("_", "-")}-1-r202612091530`;
    compute.addDisk(disk);
    const snapshot = compute.addSnapshot(disk);
    h.status.desired = [];
    h.status.now += 60_000;
    await h.pass();
    h.status.now += 60_000;
    await h.pass();
    // The machine went in this sweep; its disk waits for one that finds it gone.
    expect(compute.instances.size).toBe(0);
    expect(compute.disks.has(disk)).toBe(true);
    h.status.now += 60_000;
    await h.pass();
    expect(compute.disks.has(disk)).toBe(false);
    expect(compute.snapshots.has(snapshot)).toBe(true);
    h.status.now += 60_000;
    await h.pass();
    expect(compute.snapshots.size).toBe(0);
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("keeps sweeping orphan machines when snapshots or disks cannot be listed", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    compute.refuseMatch = (method, path) =>
      method === "GET" && (path.endsWith("/global/snapshots") || path.endsWith("/disks"));
    h.status.desired = [];
    h.status.now += 60_000;
    await h.pass();
    h.status.now += 60_000;
    await h.pass();
    expect(compute.instances.size).toBe(0);
    expect(compute.addresses.size).toBe(0);
    expect(h.dns.removeRecords).toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(
      expect.objectContaining({ cause: expect.objectContaining({ status: 403 }) }),
    );
  });

  it("gives a Google Home made before the snapshot schedule the schedule once, without holding it back", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    const [instance] = compute.instances.values();
    const bootDisk = compute.disks.get(instance!.name)!;
    bootDisk.resourcePolicies = [];
    compute.refuseMatch = (method, path) =>
      method === "POST" && path.endsWith("/addResourcePolicies");
    h.pin();
    await h.pass();
    expect(h.last()?.phase).toBe("ready");
    expect(h.onError).toHaveBeenCalledWith(
      expect.objectContaining({ original: expect.objectContaining({ status: 403 }) }),
    );
    compute.refuseMatch = undefined;
    await h.pass();
    expect(h.last()?.phase).toBe("ready");
    expect(bootDisk.resourcePolicies).toHaveLength(1);
    const start = compute.requests.length;
    await h.pass();
    expect(compute.requests.slice(start).filter(({ path }) => path.includes("/disks/"))).toEqual(
      [],
    );
  });

  it("reserves a Google replacement's address before stopping the running Home", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    const old = [...compute.instances.values()][0]!;
    const oldAddress = old.networkInterfaces[0]?.accessConfigs[0]?.natIP;
    expect(h.records.get(home.hostname)?.ipv4).toBe(oldAddress);
    const replacement = { ...h.status.desired[0]!, generation: 2, revision: 9 };
    h.status.desired = [{ ...replacement, bootstrapToken: "boot_token" }];
    compute.nextAddressInsert = "quota";
    await h.pass();
    expect(old.status).toBe("RUNNING");
    expect(h.records.get(home.hostname)?.ipv4).toBe(oldAddress);
    expect(
      compute.requests.filter(({ method, path }) => method === "POST" && path.endsWith("/stop")),
    ).toEqual([]);
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer provider operation failed.",
    });
    expect(h.onError.mock.calls.map(([error]) => provisionerFailure(error))).toContainEqual(
      expect.objectContaining({
        service: "Google Compute Engine",
        status: 403,
        reasons: ["quotaExceeded"],
      }),
    );
    await h.pass();
    const writes = compute.requests
      .filter(({ method }) => method !== "GET")
      .map(({ method, path }) => `${method} ${path.split("/").slice(-2).join("/")}`);
    const reserved = writes.lastIndexOf("POST us-central1/addresses");
    const stopped = writes.findIndex((write) => write.endsWith("/stop"));
    expect(reserved).toBeGreaterThan(-1);
    expect(stopped).toBeGreaterThan(reserved);
    expect(old.status).toBe("TERMINATED");
  });

  it("keeps the old Google address during a refused replacement and releases it after verification", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    const old = [...compute.instances.values()][0]!;
    const oldAddress = old.networkInterfaces[0]?.accessConfigs[0]?.natIP;
    h.status.desired = [
      {
        ...home,
        generation: 2,
        revision: 2,
        restoreSnapshot: "deadbeef",
        replacementVerified: false,
      },
    ];
    compute.nextInsert = "quota";
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "failed", generation: 2 });
    expect(old.networkInterfaces[0]?.accessConfigs[0]?.natIP).toBe(oldAddress);
    expect(compute.addresses.size).toBe(2);
    await h.pass();
    h.pin();
    await h.pass();
    expect(compute.instances.has(old.name)).toBe(true);
    expect(compute.addresses.size).toBe(2);
    h.status.desired = [{ ...h.status.desired[0]!, replacementVerified: true }];
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "ready", generation: 2, ipv4: "192.0.2.22" });
    expect(h.records.get(home.hostname)?.ipv4).toBe("192.0.2.22");
    expect(compute.instances.has(old.name)).toBe(false);
    expect([...compute.addresses.values()].map(({ address }) => address)).toEqual(["192.0.2.22"]);
  });

  it("reports an unobserved write on a booted Google Home as booting, not as a missed deadline", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    expect(h.last()?.phase).toBe("ready");
    h.status.now += 10_000;
    const [instance] = compute.instances.values();
    instance!.tags.items = [];
    compute.holdMatch = (method, path) => method === "POST" && path.endsWith("/setTags");
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });
    expect(h.onError).toHaveBeenCalledWith(expect.any(ProviderOutcomeUnknown));
  });

  it("keeps a verified Google replacement ready while an old address release is unobserved", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    const [old] = compute.instances.values();
    h.status.desired = [{ ...home, generation: 2, revision: 2 }];
    await h.pass();
    h.pin();
    h.status.now += 10_000;
    compute.holdMatch = (method, path) => method === "DELETE" && path.endsWith(`${old!.name}-ip`);
    await h.pass();
    expect(compute.instances.has(old!.name)).toBe(false);
    expect(h.last()).toMatchObject({ phase: "ready", generation: 2, lastError: null });
    expect(h.onError).toHaveBeenCalledWith(expect.any(ProviderOutcomeUnknown));
    compute.holdMatch = undefined;
  });

  it.each(["create", "power-on"] as const)(
    "reports an unknown Google %s as provisioning and applies the readiness deadline",
    async (kind) => {
      const compute = new ComputeFake();
      const h = harness({ compute });
      h.status.desired = [{ ...home }];
      if (kind === "power-on") {
        await h.pass();
        [...compute.instances.values()][0]!.status = "TERMINATED";
        compute.keepOperationsRunning = true;
      } else {
        compute.nextInsert = "late";
      }
      await h.pass();
      expect(h.last()).toMatchObject({ phase: "provisioning", lastError: null });
      expect(h.status.desired[0]?.pendingProviderWrites).toEqual([
        expect.objectContaining({ kind, dispatched: true }),
      ]);
      const sent = compute.requests.filter(
        ({ method, path }) =>
          method === "POST" &&
          (kind === "create" ? path === `${zonePath}/instances` : path.endsWith("/start")),
      ).length;
      h.status.now += 1000;
      await h.restart();
      expect(h.last()).toMatchObject({
        phase: "failed",
        lastError: "The Cloud Computer did not become ready before its deadline.",
      });
      expect(h.status.desired[0]?.pendingProviderWrites).toEqual([
        expect.objectContaining({ kind, dispatched: true }),
      ]);
      expect(
        compute.requests.filter(
          ({ method, path }) =>
            method === "POST" &&
            (kind === "create" ? path === `${zonePath}/instances` : path.endsWith("/start")),
        ),
      ).toHaveLength(sent);
    },
  );

  it("refuses a second reconciler while a stale pass is blocked before creating a VM", async () => {
    const h = harness({ concurrency: 1 });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let owner: string | undefined;
    const client = (holder: string): AccountApi => ({
      ...h.account,
      async acquire() {
        if (owner && owner !== holder) throw new RemoteRequestError("Account", 409);
        owner = holder;
      },
    });
    h.provider.find.mockImplementationOnce(async () => {
      entered.resolve();
      await proceed.promise;
      return [];
    });
    const running = h.another(client("a"));
    await entered.promise;
    h.status.desired = [{ ...home, revision: 2, state: "deleted", bootstrapToken: undefined }];
    await expect(h.another(client("b"))).rejects.toMatchObject({ status: 409 });
    proceed.resolve();
    await running;
    expect(h.provider.create).not.toHaveBeenCalled();
    expect(h.dns.ensureRecords).not.toHaveBeenCalled();
    await h.another(client("a"));
    expect(h.last()?.phase).toBe("deleted");
  });

  it("sweeps orphaned VMs and DNS only after the grace period and a fresh check", async () => {
    const h = harness();
    h.put(home, "running");
    h.records.set(home.hostname, { ipv4: "192.0.2.1", ipv6: null });
    h.status.desired = [];
    await h.pass();
    expect(h.provider.delete).not.toHaveBeenCalled();
    h.status.now += 60_000;
    await h.pass();
    expect(h.provider.delete).toHaveBeenCalledOnce();
    expect(h.records.size).toBe(0);
  });

  it("follows a deleting VM to absence without reissuing deletion", async () => {
    const h = harness();
    h.put(home, "deleting");
    h.status.desired = [{ ...home, state: "deleted", bootstrapToken: undefined }];
    await h.pass();
    expect(h.last()?.phase).toBe("deleting");
    expect(h.provider.delete).not.toHaveBeenCalled();
    h.servers.clear();
    await h.pass();
    expect(h.last()?.phase).toBe("deleted");
  });

  it("publishes AAAA only after Account explicitly enables IPv6", async () => {
    const h = harness();
    const server = h.put(home, "running");
    h.servers.set(server.id, { ...server, ipv6: "2001:db8::1" });
    await h.pass();
    expect(h.records.get(home.hostname)?.ipv6).toBeNull();
    h.status.desired = [{ ...h.status.desired[0]!, revision: 2, ipv6Enabled: true }];
    await h.pass();
    expect(h.records.get(home.hostname)?.ipv6).toBe("2001:db8::1");
  });

  it("does not deduplicate a discarded report or one from an older desired revision", async () => {
    const h = harness();
    const server = h.put(home, "running");
    h.status.desired = [{ ...home, providerServerId: server.id }];
    vi.mocked(h.account.report).mockResolvedValueOnce(false);
    await h.pass();
    await h.pass();
    expect(h.account.report).toHaveBeenCalledTimes(2);
    h.status.desired = [{ ...h.status.desired[0]!, revision: 2 }];
    await h.pass();
    expect(h.last()?.revision).toBe(2);
    expect(h.account.report).toHaveBeenCalledTimes(3);
  });

  it.each([401, 403])(
    "aborts on Account HTTP %i before scheduling another home",
    async (status) => {
      const h = harness({ concurrency: 1 });
      h.status.desired = [home, second];
      const denied = new RemoteRequestError("Account", status);
      vi.mocked(h.account.report).mockRejectedValueOnce(denied);
      await expect(h.pass()).rejects.toBe(denied);
      expect(h.provider.find).toHaveBeenCalledTimes(1);
    },
  );
});

/** A Cloudflare zone in memory: the dns_records list (by comment prefix or exact name) and delete. */
function sharedZone(records: { id: string; name: string; comment: string }[]) {
  const zone = records.map((record) => ({
    ...record,
    type: "A",
    content: "192.0.2.9",
    proxied: false,
  }));
  const deleted: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const id = /\/dns_records\/([a-f0-9]{32})$/u.exec(url.pathname)?.[1];
    if ((init?.method ?? "GET") === "DELETE" && id) {
      deleted.push(id);
      zone.splice(
        zone.findIndex((record) => record.id === id),
        1,
      );
      return Response.json({ success: true, result: { id } });
    }
    const prefix = url.searchParams.get("comment.startswith");
    const exact = url.searchParams.get("name.exact");
    const result = zone.filter(
      (record) =>
        (prefix === null || record.comment.startsWith(prefix)) &&
        (exact === null || record.name === exact),
    );
    return Response.json({ success: true, result, result_info: { total_pages: 1 } });
  };
  return { deleted, names: () => zone.map(({ name }) => name), fetch };
}

describe("a DNS zone another environment shares", () => {
  it("sweeps only records under its own Cloud Computer domain", async () => {
    const production = {
      id: "a".repeat(32),
      name: `cc-${"1".repeat(8)}-1111-4111-8111-${"1".repeat(12)}.computers.example.com`,
      comment: "Opensteer Cloud Computer",
    };
    const lookalike = {
      id: "b".repeat(32),
      name: `cc-${"2".repeat(8)}-2222-4222-8222-${"2".repeat(12)}.not-home-trial.example.com`,
      comment: "Opensteer Cloud Computer",
    };
    const test = {
      id: "c".repeat(32),
      name: `cc-${"3".repeat(8)}-3333-4333-8333-${"3".repeat(12)}.home-trial.example.com`,
      comment: "Opensteer Cloud Computer",
    };
    const zone = sharedZone([production, lookalike, test]);
    const dns = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: "0".repeat(32),
      domain: "home-trial.example.com",
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: zone.fetch,
    });
    const listed = await dns.listManaged(new AbortController().signal);
    expect(listed.map(({ hostname }) => hostname)).toEqual([test.name]);

    const h = harness({ zone: dns });
    h.status.desired = [];
    await h.pass();
    h.status.now += 120_000;
    await h.pass();
    expect(zone.deleted).toEqual([test.id]);
    expect(zone.names()).toEqual([production.name, lookalike.name]);
  });

  it("recognizes managed wildcard records after *. in the orphan sweep and sweeps retiring apps zones", async () => {
    const homeId = `cc-${"3".repeat(8)}-3333-4333-8333-${"3".repeat(12)}`;
    const prodId = `cc-${"1".repeat(8)}-1111-4111-8111-${"1".repeat(12)}`;
    const records = [
      {
        id: "a".repeat(32),
        name: `${prodId}.computers.example.com`,
        comment: "Opensteer Cloud Computer",
      },
      {
        id: "b".repeat(32),
        name: `*.${prodId}.computers.example.com`,
        comment: "Opensteer Cloud Computer",
      },
      {
        id: "c".repeat(32),
        name: `${homeId}.home-trial.example.com`,
        comment: "Opensteer Cloud Computer",
      },
      {
        id: "d".repeat(32),
        name: `*.${homeId}.home-trial.example.com`,
        comment: "Opensteer Cloud Computer",
      },
      { id: "e".repeat(32), name: "*.home-trial.example.com", comment: "Opensteer Cloud Computer" },
    ];
    const zone = sharedZone(records);
    const dns = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: "0".repeat(32),
      domain: "home-trial.example.com",
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: zone.fetch,
    });
    const listed = await dns.listManaged(new AbortController().signal);
    expect(listed.map(({ hostname }) => hostname)).toEqual([
      `${homeId}.home-trial.example.com`,
      `*.${homeId}.home-trial.example.com`,
    ]);

    const h = harness({ zone: dns });
    h.status.desired = [];
    await h.pass();
    h.status.now += 120_000;
    await h.pass();
    expect(zone.deleted.sort()).toEqual(["c".repeat(32), "d".repeat(32)]);
    expect(zone.names()).toEqual([
      `${prodId}.computers.example.com`,
      `*.${prodId}.computers.example.com`,
      "*.home-trial.example.com",
    ]);
  });
});

describe("wildcard app DNS lifecycle with Cloudflare", () => {
  interface StoredRecord {
    id: string;
    zoneId: string;
    name: string;
    type: string;
    content: string;
    proxied: boolean;
    comment: string | null;
  }

  function multiZoneCloudflare(options?: {
    initial?: StoredRecord[];
    failOnWrite?: (record: {
      name: string;
      type: string;
    }) => "drop-after-save" | "drop-before-save" | undefined;
  }) {
    const records: StoredRecord[] = [...(options?.initial ?? [])];
    let nextRecord = 10;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const method = init?.method ?? "GET";
      const zoneMatch = /\/zones\/([a-f0-9]{32})\/dns_records(?:\/([a-f0-9]{32}))?$/u.exec(
        url.pathname,
      );
      if (!zoneMatch) return Response.json({ success: false }, { status: 404 });
      const [, zoneId, recordId] = zoneMatch;
      if (method === "GET") {
        const exact = url.searchParams.get("name.exact");
        const prefix = url.searchParams.get("comment.startswith");
        const result = records.filter(
          (r) =>
            r.zoneId === zoneId &&
            (exact === null || r.name === exact) &&
            (prefix === null || (r.comment ?? "").startsWith(prefix)),
        );
        return Response.json({ success: true, result, result_info: { total_pages: 1 } });
      }
      if (method === "DELETE" && recordId) {
        const idx = records.findIndex((r) => r.zoneId === zoneId && r.id === recordId);
        if (idx === -1) return Response.json({ success: false }, { status: 404 });
        records.splice(idx, 1);
        return Response.json({ success: true, result: { id: recordId } });
      }
      const body = JSON.parse(String(init?.body)) as {
        name: string;
        type: string;
        content: string;
        proxied: boolean;
        comment: string;
      };
      const fault = options?.failOnWrite?.({ name: body.name, type: body.type });
      if (fault === "drop-before-save") throw new Error("simulated network drop before save");
      let saved: StoredRecord;
      if (method === "PATCH" && recordId) {
        const existing = records.find((r) => r.zoneId === zoneId && r.id === recordId)!;
        Object.assign(existing, body);
        saved = existing;
      } else {
        saved = {
          id: String(nextRecord++).padStart(32, "f"),
          zoneId: zoneId!,
          ...body,
        };
        records.push(saved);
      }
      if (fault === "drop-after-save") throw new Error("simulated network drop after save");
      return Response.json({ success: true, result: saved });
    };
    return { records, fetch };
  }

  const ccLabel = "cc-00000000-0000-4000-8000-000000000001";
  const appsZoneId = "1".repeat(32);
  const retiringZoneId = "2".repeat(32);
  const ccHome = CloudComputerDesiredSchema.parse({
    ...home,
    hostname: `${ccLabel}.home.example.com`,
    appHostSuffix: `${ccLabel}.apps.example.net`,
    ipv6Enabled: true,
  });

  it("publishes DNS-only IPv4 and IPv6 for both names, recovers an interrupted write between them, and withdraws on suspend, identity mismatch, and delete", async () => {
    let failWildcardOnce = true;
    const cf = multiZoneCloudflare({
      failOnWrite: ({ name, type }) => {
        if (failWildcardOnce && name === `*.${ccHome.appHostSuffix}` && type === "A") {
          failWildcardOnce = false;
          return "drop-after-save";
        }
        return undefined;
      },
    });
    const dns = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: "0".repeat(32),
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cf.fetch,
    });
    const h = harness({ zone: dns });
    // Enable pending write journaling on the harness account check even without ComputeFake.
    vi.mocked(h.account.check).mockImplementation(async (id, check) => {
      const row = h.status.desired.find((c) => c.id === id);
      if (check.operation === "orphan") return !row;
      if (!row) return false;
      const writes = row.pendingProviderWrites ?? [];
      if ("revision" in check && check.revision !== row.revision) return false;
      if (check.operation === "begin-provider-write") {
        if (writes.some((w) => w.kind === check.write.kind)) return false;
        row.pendingProviderWrites = [
          ...writes,
          { ...check.write, recoverAfter: new Date(h.status.now + 1000).toISOString() },
        ];
      }
      if (check.operation === "send-provider-write") {
        row.pendingProviderWrites = writes.map((w) =>
          w.token === check.token ? { ...w, dispatched: true } : w,
        );
      }
      if (
        check.operation === "finish-provider-write" ||
        check.operation === "recover-provider-write"
      ) {
        row.pendingProviderWrites = writes.filter(({ token }) => token !== check.token);
      }
      return true;
    });

    const server = h.put(ccHome, "running");
    h.servers.set(server.id, { ...server, ipv6: "2001:db8::1" });
    h.status.desired = [{ ...ccHome, bootCompleted: true, observedIdentity: identity }];

    // Pass 1: canonical A succeeds, wildcard A drops after Cloudflare saved it -> pending dns-a left open.
    await h.pass();
    expect(h.status.desired[0]?.pendingProviderWrites).toHaveLength(1);
    expect(h.status.desired[0]?.pendingProviderWrites?.[0]?.kind).toBe("dns-a");

    // Pass 2: observeWrites finds the pending token at the wildcard, finishes it, then writes AAAA for both names -> ready!
    await h.pass();
    expect(h.status.desired[0]?.pendingProviderWrites ?? []).toEqual([]);
    expect(h.last()?.phase).toBe("ready");
    expect(
      cf.records.map(({ name, type, content, proxied }) => ({ name, type, content, proxied })),
    ).toEqual([
      { name: ccHome.hostname, type: "A", content: server.ipv4, proxied: false },
      { name: `*.${ccHome.appHostSuffix}`, type: "A", content: server.ipv4, proxied: false },
      { name: ccHome.hostname, type: "AAAA", content: "2001:db8::1", proxied: false },
      { name: `*.${ccHome.appHostSuffix}`, type: "AAAA", content: "2001:db8::1", proxied: false },
    ]);

    // Suspend withdraws BOTH canonical and wildcard records.
    h.status.desired = [
      { ...h.status.desired[0]!, revision: 2, state: "suspended", bootstrapToken: undefined },
    ];
    await h.pass();
    expect(h.last()?.phase).toBe("suspended");
    expect(cf.records).toEqual([]);

    // Resume restores BOTH canonical and wildcard records.
    h.status.desired = [{ ...h.status.desired[0]!, revision: 3, state: "active" }];
    await h.pass();
    expect(h.last()?.phase).toBe("ready");
    expect(cf.records).toHaveLength(4);

    // Identity mismatch withdraws BOTH canonical and wildcard records.
    h.status.identity = changed;
    await h.pass();
    expect(h.last()?.phase).toBe("failed");
    expect(cf.records).toEqual([]);

    // Restore identity & records, then delete withdraws BOTH canonical and wildcard records.
    h.status.identity = identity;
    h.status.desired = [{ ...h.status.desired[0]!, revision: 4, state: "active" }];
    await h.pass();
    expect(cf.records).toHaveLength(4);
    h.status.desired = [
      { ...h.status.desired[0]!, revision: 5, state: "deleted", bootstrapToken: undefined },
    ];
    await h.pass();
    expect(h.last()?.phase).toBe("deleted");
    expect(cf.records).toEqual([]);
  });

  it("fails closed on a foreign record at the wildcard and sweeps stale old-domain wildcards during a separate-domain cutover", async () => {
    const foreign = multiZoneCloudflare({
      initial: [
        {
          id: "a".repeat(32),
          zoneId: appsZoneId,
          name: `*.${ccHome.appHostSuffix}`,
          type: "CNAME",
          content: "elsewhere.example.net",
          proxied: false,
          comment: null,
        },
      ],
    });
    const foreignDns = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: "0".repeat(32),
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: foreign.fetch,
    });
    const hForeign = harness({ zone: foreignDns });
    const foreignServer = hForeign.put(ccHome, "running");
    hForeign.status.desired = [
      {
        ...ccHome,
        providerServerId: foreignServer.id,
        bootCompleted: true,
        observedIdentity: identity,
      },
    ];
    await hForeign.pass();
    expect(hForeign.last()).toBeUndefined();
    expect(hForeign.onError).toHaveBeenCalledOnce();
    expect(foreign.records).toHaveLength(1);
    expect(foreign.records[0]?.type).toBe("CNAME");

    // Separate apps domain cutover: live Home moved from home.example.com wildcard to apps.example.net;
    // new wildcard is written in appsZoneId and stale old wildcard in home zone is swept after grace.
    const movedHome = CloudComputerDesiredSchema.parse({
      ...ccHome,
      appHostSuffix: `${ccLabel}.apps.example.net`,
      ipv6Enabled: false,
      bootCompleted: true,
      observedIdentity: identity,
    });
    const cutoverCf = multiZoneCloudflare({
      initial: [
        {
          id: "b".repeat(32),
          zoneId: "0".repeat(32),
          name: `*.${ccHome.hostname}`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
      ],
    });
    const cutoverDns = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: "0".repeat(32),
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cutoverCf.fetch,
    });
    const hCutover = harness({ zone: cutoverDns });
    hCutover.put(movedHome, "running");
    hCutover.status.desired = [movedHome];
    await hCutover.pass();
    expect(hCutover.last()?.phase).toBe("ready");
    // Both new canonical (home zone) and new wildcard (apps zone) exist; old wildcard still in grace.
    expect(cutoverCf.records.map((r) => `${r.zoneId}:${r.name}`)).toContain(
      `${"0".repeat(32)}:${movedHome.hostname}`,
    );
    expect(cutoverCf.records.map((r) => `${r.zoneId}:${r.name}`)).toContain(
      `${appsZoneId}:*.${movedHome.appHostSuffix}`,
    );
    expect(cutoverCf.records.map((r) => `${r.zoneId}:${r.name}`)).toContain(
      `${"0".repeat(32)}:*.${ccHome.hostname}`,
    );
    // After orphanGraceMs, the stale old-domain wildcard is removed while the live Home's current records stay.
    hCutover.status.now += 120_000;
    await hCutover.pass();
    expect(cutoverCf.records.map((r) => `${r.zoneId}:${r.name}`).sort()).toEqual([
      `${"0".repeat(32)}:${movedHome.hostname}`,
      `${appsZoneId}:*.${movedHome.appHostSuffix}`,
    ]);
  });

  it("M3: withdraws wildcards across every managed zone with no suffix or rolled-back cutover, sweeps stale wildcards in every state, and refuses address release while any wildcard remains", async () => {
    const homeZoneId = "0".repeat(32);
    // Probe 1: desired state has NO appHostSuffix (e.g. Account rolled back or apps domain turned off),
    // yet wildcards exist in the Home zone, apps zone, and retiring zone. Withdrawal must remove ALL of them.
    const cf1 = multiZoneCloudflare({
      initial: [
        {
          id: "1".repeat(32),
          zoneId: homeZoneId,
          name: ccHome.hostname,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
        {
          id: "2".repeat(32),
          zoneId: homeZoneId,
          name: `*.${ccHome.hostname}`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
        {
          id: "3".repeat(32),
          zoneId: appsZoneId,
          name: `*.${ccLabel}.apps.example.net`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
        {
          id: "4".repeat(32),
          zoneId: retiringZoneId,
          name: `*.${ccLabel}.old-apps.example.org`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
      ],
    });
    const dns1 = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      retiringZones: [{ zoneId: retiringZoneId, domain: "old-apps.example.org" }],
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cf1.fetch,
    });
    const h1 = harness({ zone: dns1 });
    h1.put(ccHome, "running");
    const { appHostSuffix: _omit, ...withoutSuffix } = ccHome;
    h1.status.desired = [
      { ...withoutSuffix, revision: 2, state: "suspended", bootstrapToken: undefined },
    ];
    await h1.pass();
    expect(h1.last()?.phase).toBe("suspended");
    expect(cf1.records).toEqual([]);

    // Probe 2: rolled-back cutover (desired reverted back to apps-a, while retiring apps-b and home still hold wildcards)
    // followed by delete removes wildcards in ALL zones.
    const cf2 = multiZoneCloudflare({
      initial: [
        {
          id: "5".repeat(32),
          zoneId: homeZoneId,
          name: ccHome.hostname,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
        {
          id: "6".repeat(32),
          zoneId: appsZoneId,
          name: `*.${ccLabel}.apps.example.net`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
        {
          id: "7".repeat(32),
          zoneId: retiringZoneId,
          name: `*.${ccLabel}.old-apps.example.org`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
      ],
    });
    const dns2 = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      retiringZones: [{ zoneId: retiringZoneId, domain: "old-apps.example.org" }],
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cf2.fetch,
    });
    const h2 = harness({ zone: dns2 });
    h2.put(ccHome, "running");
    h2.status.desired = [{ ...ccHome, revision: 3, state: "deleted", bootstrapToken: undefined }];
    await h2.pass();
    expect(h2.last()?.phase).toBe("deleted");
    expect(cf2.records).toEqual([]);

    // M3(b): stale-wildcard sweep runs for suspended (non-active) state too, not only active.
    const cfSweep = multiZoneCloudflare({
      initial: [
        {
          id: "8".repeat(32),
          zoneId: appsZoneId,
          name: `*.${ccLabel}.extra.apps.example.net`,
          type: "A",
          content: "192.0.2.1",
          proxied: false,
          comment: "Opensteer Cloud Computer",
        },
      ],
    });
    const dnsSweep = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cfSweep.fetch,
    });
    const hSweep = harness({ zone: dnsSweep });
    hSweep.put(ccHome, "off");
    hSweep.status.desired = [
      { ...withoutSuffix, revision: 2, state: "suspended", bootstrapToken: undefined },
    ];
    await hSweep.pass();
    expect(cfSweep.records).toHaveLength(1);
    hSweep.status.now += 120_000;
    await hSweep.pass();
    expect(cfSweep.records).toEqual([]);

    // Probe 3 — M3(c): address release is REFUSED while any managed wildcard remains for that Home's label.
    const releaseAddress = vi.fn(async () => true);
    const listManagedAddresses = vi.fn(async () => [{ id: ccHome.id, generation: 1 }]);
    let wildcardPresent = true;
    const lingeringDns: DnsProvider = {
      ensureRecords: vi.fn(async () => {}),
      removeRecords: vi.fn(async () => {}),
      listManaged: vi.fn(async () =>
        wildcardPresent ? [{ id: ccHome.id, hostname: `*.${ccLabel}.apps.example.net` }] : [],
      ),
    };
    const hRelease = harness({ zone: lingeringDns });
    Object.assign(hRelease.provider, { listManagedAddresses, releaseAddress });
    hRelease.status.desired = [
      { ...withoutSuffix, revision: 4, state: "deleted", bootstrapToken: undefined },
    ];
    await hRelease.pass();
    expect(releaseAddress).not.toHaveBeenCalled();
    expect(hRelease.last()?.phase).toBe("deleting");

    // Once the wildcard is confirmed absent across all managed zones, address release proceeds and settles.
    wildcardPresent = false;
    await hRelease.pass();
    expect(releaseAddress).toHaveBeenCalledOnce();
    expect(hRelease.last()?.phase).toBe("deleted");
  });

  it("MUST-FIX IPv6 order: refuses to delete, stop, or orphan-delete a machine until every managed DNS record is withdrawn and confirmed absent", async () => {
    const homeZoneId = "0".repeat(32);
    const makeRecords = () => [
      {
        id: "1".repeat(32),
        zoneId: homeZoneId,
        name: ccHome.hostname,
        type: "AAAA",
        content: "2001:db8::1",
        proxied: false,
        comment: "Opensteer Cloud Computer",
      },
      {
        id: "2".repeat(32),
        zoneId: appsZoneId,
        name: `*.${ccLabel}.apps.example.net`,
        type: "AAAA",
        content: "2001:db8::1",
        proxied: false,
        comment: "Opensteer Cloud Computer",
      },
    ];

    // Probe 1 — DELETE with wildcard DELETE returning 503: machine stays in place and failure is reported.
    let failWildcardDelete = true;
    const cfDelete = multiZoneCloudflare({ initial: makeRecords() });
    const dnsDelete = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (
          (init?.method ?? "GET") === "DELETE" &&
          failWildcardDelete &&
          url.pathname.includes(`/zones/${appsZoneId}/`)
        ) {
          return Response.json({ success: false }, { status: 503 });
        }
        return cfDelete.fetch(input, init);
      },
    });
    const hDelete = harness({ zone: dnsDelete });
    const serverDelete = hDelete.put(ccHome, "running");
    hDelete.servers.set(serverDelete.id, { ...serverDelete, ipv6: "2001:db8::1" });
    const releaseAddr1 = vi.fn(async () => true);
    Object.assign(hDelete.provider, {
      listManagedAddresses: vi.fn(async () => [{ id: ccHome.id, generation: 1 }]),
      releaseAddress: releaseAddr1,
    });
    hDelete.status.desired = [
      { ...ccHome, revision: 2, state: "deleted", ipv6Enabled: true, bootstrapToken: undefined },
    ];
    await hDelete.pass();
    expect(hDelete.provider.delete).not.toHaveBeenCalled();
    expect(releaseAddr1).not.toHaveBeenCalled();
    expect(hDelete.onError).toHaveBeenCalled();
    expect(hDelete.last()?.phase).not.toBe("deleted");
    // Once wildcard DELETE succeeds, records are confirmed absent first, then VM is deleted and address released.
    failWildcardDelete = false;
    await hDelete.pass();
    expect(cfDelete.records).toEqual([]);
    expect(hDelete.provider.delete).toHaveBeenCalledOnce();
    expect(releaseAddr1).toHaveBeenCalledOnce();
    expect(hDelete.last()?.phase).toBe("deleted");

    // Probe 2 — ORPHAN SWEEP with wildcard DELETE returning 503: orphan VM stays in place and failure is reported.
    let failOrphanWildcardDelete = true;
    const cfOrphan = multiZoneCloudflare({ initial: makeRecords() });
    const dnsOrphan = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (
          (init?.method ?? "GET") === "DELETE" &&
          failOrphanWildcardDelete &&
          url.pathname.includes(`/zones/${appsZoneId}/`)
        ) {
          return Response.json({ success: false }, { status: 503 });
        }
        return cfOrphan.fetch(input, init);
      },
    });
    const hOrphan = harness({ zone: dnsOrphan });
    const orphanServer = hOrphan.put(ccHome, "running");
    hOrphan.servers.set(orphanServer.id, { ...orphanServer, ipv6: "2001:db8::1" });
    const releaseAddr2 = vi.fn(async () => true);
    Object.assign(hOrphan.provider, {
      listManagedAddresses: vi.fn(async () => [{ id: ccHome.id, generation: 1 }]),
      releaseAddress: releaseAddr2,
    });
    hOrphan.status.desired = [];
    await hOrphan.pass();
    hOrphan.status.now += 120_000;
    await hOrphan.pass();
    expect(hOrphan.provider.delete).not.toHaveBeenCalled();
    expect(releaseAddr2).not.toHaveBeenCalled();
    expect(hOrphan.onError).toHaveBeenCalled();
    // Once wildcard DELETE succeeds, orphan VM delete and address release proceed.
    failOrphanWildcardDelete = false;
    hOrphan.status.now += 120_000;
    await hOrphan.pass();
    expect(cfOrphan.records).toEqual([]);
    expect(hOrphan.provider.delete).toHaveBeenCalledOnce();
    expect(releaseAddr2).toHaveBeenCalledOnce();

    // Probe 3 — SUSPEND with wildcard DELETE returning 503: machine is NOT powered off; when it succeeds, DNS goes before powerOff.
    let failSuspendWildcardDelete = true;
    const cfSuspend = multiZoneCloudflare({ initial: makeRecords() });
    const order: string[] = [];
    const dnsSuspend = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if ((init?.method ?? "GET") === "DELETE") {
          if (failSuspendWildcardDelete && url.pathname.includes(`/zones/${appsZoneId}/`)) {
            return Response.json({ success: false }, { status: 503 });
          }
          order.push(`dns-delete:${url.pathname.includes(appsZoneId) ? "wildcard" : "canonical"}`);
        } else if (url.searchParams.has("comment.startswith")) order.push("whole-listing");
        return cfSuspend.fetch(input, init);
      },
    });
    const hSuspend = harness({ zone: dnsSuspend });
    const suspendServer = hSuspend.put(ccHome, "running");
    hSuspend.servers.set(suspendServer.id, { ...suspendServer, ipv6: "2001:db8::1" });
    const origPowerOff = hSuspend.provider.powerOff;
    hSuspend.provider.powerOff = vi.fn(async (id: number) => {
      order.push("powerOff");
      await origPowerOff(id);
    });
    hSuspend.status.desired = [
      { ...ccHome, revision: 2, state: "suspended", ipv6Enabled: true, bootstrapToken: undefined },
    ];
    await hSuspend.pass();
    expect(hSuspend.provider.powerOff).not.toHaveBeenCalled();
    expect(hSuspend.onError).toHaveBeenCalled();
    expect(hSuspend.last()?.phase).not.toBe("suspended");
    failSuspendWildcardDelete = false;
    await hSuspend.pass();
    expect(cfSuspend.records).toEqual([]);
    expect(hSuspend.provider.powerOff).toHaveBeenCalledOnce();
    expect(order.indexOf("dns-delete:wildcard")).toBeLessThan(order.indexOf("powerOff"));
    expect(hSuspend.last()?.phase).toBe("suspended");
    // The listing of every Home's records was read before the machine was stopped...
    expect(order.lastIndexOf("whole-listing")).toBeLessThan(order.indexOf("powerOff"));
    expect(order.lastIndexOf("whole-listing")).toBeGreaterThan(-1);
    // ...and a Home that has settled never reads it again: its machine is off, so nothing is
    // given away, and each pass would otherwise cost one whole listing for every suspended Home.
    order.length = 0;
    await hSuspend.pass();
    await hSuspend.pass();
    expect(order).not.toContain("whole-listing");
    expect(hSuspend.provider.powerOff).toHaveBeenCalledOnce();
    expect(hSuspend.last()?.phase).toBe("suspended");

    // Probe 4 — REPLACEMENT with wildcard DELETE returning 503: gen-1 VM is NOT powered off until DNS is gone.
    let failReplaceWildcardDelete = true;
    const cfReplace = multiZoneCloudflare({ initial: makeRecords() });
    const replaceOrder: string[] = [];
    const dnsReplace = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if ((init?.method ?? "GET") === "DELETE") {
          if (failReplaceWildcardDelete && url.pathname.includes(`/zones/${appsZoneId}/`)) {
            return Response.json({ success: false }, { status: 503 });
          }
          replaceOrder.push(
            `dns-delete:${url.pathname.includes(appsZoneId) ? "wildcard" : "canonical"}`,
          );
        }
        return cfReplace.fetch(input, init);
      },
    });
    const hReplace = harness({ zone: dnsReplace });
    const gen1Server = hReplace.put(ccHome, "running");
    hReplace.servers.set(gen1Server.id, { ...gen1Server, ipv6: "2001:db8::1" });
    const origReplacePowerOff = hReplace.provider.powerOff;
    hReplace.provider.powerOff = vi.fn(async (id: number) => {
      replaceOrder.push("powerOff:1");
      await origReplacePowerOff(id);
    });
    hReplace.status.desired = [
      { ...ccHome, generation: 2, revision: 2, ipv6Enabled: true, bootstrapToken: "boot_gen2" },
    ];
    await hReplace.pass();
    expect(hReplace.provider.powerOff).not.toHaveBeenCalled();
    expect(hReplace.provider.create).not.toHaveBeenCalled();
    expect(hReplace.onError).toHaveBeenCalled();
    failReplaceWildcardDelete = false;
    await hReplace.pass();
    expect(hReplace.provider.powerOff).toHaveBeenCalledOnce();
    expect(replaceOrder.indexOf("dns-delete:wildcard")).toBeLessThan(
      replaceOrder.indexOf("powerOff:1"),
    );
  });

  it("degrades Account/provisioner appHostSuffix mismatch to apps-off while writing Home DNS and reporting once per Home", async () => {
    const homeZoneId = "0".repeat(32);
    // Case 1: provisioner has NO appsZone configured while Account sends appHostSuffix.
    const cfNoApps = multiZoneCloudflare();
    const dnsNoApps = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cfNoApps.fetch,
    });
    const hNoApps = harness({ zone: dnsNoApps });
    const srv1 = hNoApps.put(ccHome, "running");
    hNoApps.status.desired = [
      {
        ...ccHome,
        providerServerId: srv1.id,
        ipv6Enabled: false,
        bootCompleted: true,
        observedIdentity: identity,
      },
    ];
    await hNoApps.pass();
    expect(hNoApps.last()?.phase).toBe("ready");
    expect(cfNoApps.records.map((r) => r.name)).toEqual([ccHome.hostname]);
    expect(hNoApps.onError).toHaveBeenCalledTimes(1);
    expect(provisionerFailure(hNoApps.onError.mock.calls[0]?.[0])).toMatchObject({
      event: "home-provisioner.dns.app-host-suffix-mismatch",
      appHostSuffix: ccHome.appHostSuffix,
    });
    // Subsequent passes with the same mismatch do NOT spam onError again for the same Home.
    await hNoApps.pass();
    expect(hNoApps.onError).toHaveBeenCalledTimes(1);

    // Case 2: provisioner configured with a different apps domain than Account.
    const cfDiff = multiZoneCloudflare();
    const dnsDiff = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps-new.example.org" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cfDiff.fetch,
    });
    const hDiff = harness({ zone: dnsDiff });
    const srv2 = hDiff.put(ccHome, "running");
    hDiff.status.desired = [
      {
        ...ccHome,
        providerServerId: srv2.id,
        ipv6Enabled: false,
        bootCompleted: true,
        observedIdentity: identity,
      },
    ];
    await hDiff.pass();
    expect(hDiff.last()?.phase).toBe("ready");
    expect(cfDiff.records.map((r) => r.name)).toEqual([ccHome.hostname]);
    expect(hDiff.onError).toHaveBeenCalledTimes(1);
    expect(provisionerFailure(hDiff.onError.mock.calls[0]?.[0])).toMatchObject({
      event: "home-provisioner.dns.app-host-suffix-mismatch",
      appHostSuffix: ccHome.appHostSuffix,
      configuredAppsDomain: "apps-new.example.org",
    });

    // Case 3: older Account sends Home-domain suffix that provisioner refuses for wildcards.
    const cfOld = multiZoneCloudflare();
    const dnsOld = new CloudflareDns({
      token: "cloudflare-test-token",
      zoneId: homeZoneId,
      domain: "home.example.com",
      appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
      timeoutMs: 2000,
      baseUrl: new URL("https://cloudflare.test/client/v4/"),
      fetch: cfOld.fetch,
    });
    const hOld = harness({ zone: dnsOld });
    const srv3 = hOld.put(ccHome, "running");
    hOld.status.desired = [
      {
        ...ccHome,
        appHostSuffix: ccHome.hostname,
        providerServerId: srv3.id,
        ipv6Enabled: false,
        bootCompleted: true,
        observedIdentity: identity,
      },
    ];
    await hOld.pass();
    expect(hOld.last()?.phase).toBe("ready");
    expect(cfOld.records.map((r) => r.name)).toEqual([ccHome.hostname]);
    expect(hOld.onError).toHaveBeenCalledTimes(1);
    expect(provisionerFailure(hOld.onError.mock.calls[0]?.[0])).toMatchObject({
      event: "home-provisioner.dns.app-host-suffix-mismatch",
      appHostSuffix: ccHome.hostname,
      configuredAppsDomain: "apps.example.net",
    });
  });
});

describe("an observation that failed (Q2)", () => {
  /** A Cloudflare zone that keeps the records written to it, and can refuse every read. */
  function zone() {
    const records: { id: string; name: string; type: string; content: string; comment: string }[] =
      [];
    const state = { refuseReads: false };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const method = init?.method ?? "GET";
      if (method === "GET") {
        // A token being rotated: Cloudflare answers 403 to the read of existing records.
        if (state.refuseReads) return Response.json({ success: false }, { status: 403 });
        const exact = url.searchParams.get("name.exact");
        return Response.json({
          success: true,
          result: records.filter((record) => exact === null || record.name === exact),
          result_info: { total_pages: 1 },
        });
      }
      const body = JSON.parse(String(init?.body)) as Omit<(typeof records)[number], "id">;
      const record = { ...body, id: String(records.length + 1).padStart(32, "a") };
      records.push(record);
      return Response.json({ success: true, result: { ...record, proxied: false } });
    };
    return { records, state, fetch };
  }

  it("reports nothing when the DNS record read is refused and the Home answers as itself", async () => {
    const cloudflare = zone();
    const h = harness({
      zone: new CloudflareDns({
        token: "cloudflare-test-token",
        zoneId: "0".repeat(32),
        domain: "example.com",
        timeoutMs: 2000,
        baseUrl: new URL("https://cloudflare.test/client/v4/"),
        fetch: cloudflare.fetch,
      }),
    });
    await h.pass();
    expect(cloudflare.records.map(({ name, type }) => `${type} ${name}`)).toEqual([
      `A ${home.hostname}`,
    ]);
    h.pin();
    await h.pass();
    expect(h.last()).toMatchObject({ id: home.id, phase: "ready" });
    const reported = h.reports.length;
    cloudflare.state.refuseReads = true;
    await h.pass();
    // Discovery answered with the pinned identity; the 403 on the read said nothing of the Home.
    expect(h.reports.slice(reported)).toEqual([]);
    expect(h.onError.mock.calls.map(([error]) => provisionerFailure(error))).toContainEqual(
      expect.objectContaining({
        event: "home-provisioner.pass.failed",
        service: "Cloudflare",
        status: 403,
      }),
    );
  });

  it("still fails a computer whose create the provider refused", async () => {
    const h = harness();
    h.provider.create.mockRejectedValueOnce(
      new ProviderWriteRejected(new RemoteRequestError("Google Compute Engine", 400)),
    );
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer provider operation failed.",
    });
  });
});

describe("a read inside a write, and a step shared by every computer (Q3)", () => {
  const failures = (h: Harness) => h.onError.mock.calls.map(([error]) => provisionerFailure(error));
  const refusedByCompute = expect.objectContaining({
    event: "home-provisioner.pass.failed",
    service: "Google Compute Engine",
    status: 403,
  });
  /** Two Google computers, both ready. */
  async function twoReady() {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }, { ...second }];
    await h.pass();
    h.pin();
    await h.pass();
    expect(h.reports.slice(-2).map(({ phase }) => phase)).toEqual(["ready", "ready"]);
    return { compute, h, reported: h.reports.length };
  }

  const refusedOnce = (h: Harness) =>
    expect(failures(h).filter((failure) => "status" in failure && failure.status === 403)).toEqual([
      refusedByCompute,
    ]);
  const refuseFirewallReads = (compute: ComputeFake) => {
    compute.refuseMatch = (method, path) =>
      method === "GET" && path.startsWith(`${globalPath}/firewalls`);
  };

  it("keeps two ready computers ready when the firewall's GET is refused (an IAM change)", async () => {
    const { compute, h, reported } = await twoReady();
    refuseFirewallReads(compute);
    await h.pass();
    // Both ready, as they were: nothing new to send. The refusal is logged once a pass (Q4).
    expect(h.reports.slice(reported)).toEqual([]);
    refusedOnce(h);
  });

  it("still reports a stopped machine while the firewall's GET is refused, so its outage begins (Q4)", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    h.pin();
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "ready" });
    const reported = h.reports.length;
    for (const instance of compute.instances.values()) instance.status = "TERMINATED";
    h.status.identity = undefined;
    refuseFirewallReads(compute);
    await h.pass();
    expect(h.reports.slice(reported)).toEqual([
      expect.objectContaining({ id: home.id, phase: "booting" }),
    ]);
    refusedOnce(h);
  });

  it("reports a purchase it cannot create provisioning, and fails it at its deadline (Q4)", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    refuseFirewallReads(compute);
    await h.pass();
    expect(h.reports).toEqual([expect.objectContaining({ phase: "provisioning" })]);
    // Its own address may be reserved; no machine is inserted without the firewall.
    expect(
      compute.requests.some(
        ({ method, path }) => method === "POST" && path === `${zonePath}/instances`,
      ),
    ).toBe(false);
    h.status.now += 1000;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
      judgedReadinessStartedAt: home.readinessStartedAt,
    });
  });

  it("reports neither when the shared firewall's insert is refused", async () => {
    const { compute, h, reported } = await twoReady();
    compute.firewalls.clear();
    compute.refuseMatch = (method, path) =>
      method === "POST" && path.startsWith(`${globalPath}/firewalls`);
    await h.pass();
    expect(
      compute.requests.some(
        ({ method, path }) => method === "POST" && path === `${globalPath}/firewalls`,
      ),
    ).toBe(true);
    expect(h.reports.slice(reported)).toEqual([]);
    refusedOnce(h);
  });

  it("reports nothing for a computer whose own instance GET is refused inside a write", async () => {
    const compute = new ComputeFake();
    const h = harness({ compute });
    h.status.desired = [{ ...home }];
    await h.pass();
    expect(h.last()?.phase).toBe("booting");
    const requested = compute.requests.length;
    // Its instance, read by name inside a write: attaching the firewall it lost reads it fresh.
    for (const instance of compute.instances.values()) instance.tags.items = [];
    compute.refuseMatch = (method, path) =>
      method === "GET" && path.startsWith(`${zonePath}/instances/`);
    h.status.now += 1;
    await h.pass();
    expect(
      compute.requests
        .slice(requested)
        .some(({ method, path }) => method === "GET" && path.startsWith(`${zonePath}/instances/`)),
    ).toBe(true);
    expect(h.reports.filter(({ phase }) => phase === "failed")).toEqual([]);
    expect(failures(h)).toContainEqual(refusedByCompute);
  });
});

describe("adopting Cloud Computers", () => {
  it("keeps an adopting computer that booted and is waiting healthy past the readiness deadline, even across VM reboots", async () => {
    const h = harness();
    h.status.identity = undefined;
    const { bootstrapToken: _, ...tokenless } = home;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null, providerServerId: 1 });

    // The VM called /boot and is now waiting for the owner's Opensteer to move onto it.
    h.status.desired = [
      {
        ...tokenless,
        providerServerId: 1,
        bootCompleted: false,
        waitingToAdopt: true,
      },
    ];
    // Way past the 1000ms readiness deadline (hours/days later).
    h.status.now += 24 * 60 * 60_000;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null, providerServerId: 1 });
    expect(h.records.get(home.hostname)).toEqual({ ipv4: "192.0.2.1", ipv6: null });

    // Survives a VM stop/reboot past the deadline (briefly off -> transitioning -> running).
    const server = h.servers.get(1)!;
    h.servers.set(1, { ...server, status: "off" });
    h.provider.describe.mockImplementationOnce(async () => ({
      ...server,
      status: "transitioning",
    }));
    h.status.now += 60_000;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "provisioning",
      lastError: null,
      providerServerId: 1,
    });
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null, providerServerId: 1 });

    // An unobserved DNS write while waiting to adopt never fails by the deadline either.
    vi.mocked(h.dns.ensureRecords).mockRejectedValueOnce(new ProviderOutcomeUnknown("dns timeout"));
    await h.pass();
    expect(h.reports.filter(({ phase }) => phase === "failed")).toEqual([]);
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });

    // Real failures (e.g. provider/DNS 4xx refusal or missing VM with no bootstrap token) still fail.
    vi.mocked(h.dns.ensureRecords).mockRejectedValueOnce(
      new ProviderWriteRejected(new RemoteRequestError("Cloudflare", 400)),
    );
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer DNS operation failed.",
    });

    // Once the DNS issue clears, a later reconcile heals back to booting.
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });

    // If the VM disappears after bootstrap expired, that is a real failure.
    h.servers.delete(1);
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "A bootstrap token is required to create this Cloud Computer.",
    });
  });

  it("still fails an adopting computer by the readiness deadline if it never booted", async () => {
    const h = harness();
    h.status.identity = undefined;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });
    // Still not waitingToAdopt (never called /boot) and not bootCompleted.
    h.status.now += 1000;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
      judgedReadinessStartedAt: home.readinessStartedAt,
    });
  });

  it("becomes ready once adoption completes and enforces the readiness deadline again afterwards", async () => {
    const h = harness();
    h.status.identity = undefined;
    const { bootstrapToken: _, ...tokenless } = home;
    await h.pass();
    h.status.desired = [
      {
        ...tokenless,
        providerServerId: 1,
        bootCompleted: false,
        waitingToAdopt: true,
      },
    ];
    h.status.now += 10_000;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });

    // Adoption completes at Account: waitingToAdopt clears, bootCompleted and observedIdentity are set,
    // and readinessStartedAt resets to flip time.
    const flippedAt = new Date(h.status.now).toISOString();
    h.status.desired = [
      {
        ...tokenless,
        revision: 2,
        providerServerId: 1,
        bootCompleted: true,
        observedIdentity: identity,
        readinessStartedAt: flippedAt,
      },
    ];
    h.status.identity = identity;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "ready",
      observedIdentity: identity,
      lastError: null,
      providerServerId: 1,
    });

    // After adoption, if the Host stops answering discovery past the deadline, normal rules apply.
    h.status.identity = undefined;
    h.status.now += 1000;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
      judgedReadinessStartedAt: flippedAt,
    });
  });

  it("keeps normal fresh computer readiness deadline behaviour unchanged", async () => {
    const h = harness();
    h.status.identity = undefined;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });
    h.status.now += 999;
    await h.pass();
    expect(h.last()).toMatchObject({ phase: "booting", lastError: null });
    h.status.now += 1;
    await h.pass();
    expect(h.last()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
      judgedReadinessStartedAt: home.readinessStartedAt,
    });
  });
});
