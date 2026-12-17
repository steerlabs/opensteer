import { describe, expect, it } from "vitest";
import {
  cloudComputerReleaseFeedPath,
  CloudComputerReleaseFeedResponseSchema,
  CloudComputerBootResponseSchema,
  BrowserPoolNetworkCidrSchema,
  CloudComputerBrowserPoolNetworkSchema,
  CloudComputerLeaseSchema,
  CloudComputerBootRequestSchema,
  CloudComputerBootCompleteRequestSchema,
  CloudComputerDeleteRequestSchema,
  CloudComputerDesiredResponseSchema,
  CloudComputerIdSchema,
  CloudComputerEgressResponseSchema,
  CloudComputerReleaseManifestUrlSchema,
  cloudComputerEgressPath,
  CloudComputerViewSchema,
  cloudComputerDeleteConfirmation,
  CloudComputerDesiredSchema,
  CloudComputerReportResponseSchema,
  CloudComputerReportSchema,
  cloudComputerStatusPath,
  cloudComputersDesiredPath,
  LinuxWorkspaceChangeRequestSchema,
  LinuxWorkspaceSchema,
} from "./cloud-computers.js";

describe("Owner worker allowance", () => {
  const approve = { kind: "allow-workers", accessRevision: 4, limit: 2, durationHours: 8 };
  const accepts = (change: unknown) =>
    LinuxWorkspaceChangeRequestSchema.safeParse({ revision: 2, change }).success;
  it("requires an explicit lifetime and fences worker control independently of Linux power", () => {
    for (const durationHours of [1, 8, 24, null])
      expect(accepts({ ...approve, durationHours })).toBe(true);
    const stop = { kind: "stop-workers", accessRevision: 4 };
    expect(accepts(stop)).toBe(true);
    for (const invalid of [
      { durationHours: undefined },
      { durationHours: 2 },
      { durationHours: "always" },
      { limit: 0 },
      { limit: 65 },
      { limit: 1.5 },
      { limit: "2" },
      { accessRevision: -1 },
      { accessRevision: undefined },
      { expiresAt: "2028-01-01T00:00:00.000Z" },
    ])
      expect(accepts({ ...approve, ...invalid })).toBe(false);
    expect(accepts({ kind: "stop-workers" })).toBe(false);
    expect(accepts({ ...stop, limit: 1 })).toBe(false);
  });

  it("targets one worker by its entire ID and the current grant without accepting a machine ID", () => {
    const id = "19191a97-8059-43e1-a5e0-cba58faee949";
    const stop = { kind: "stop-worker", accessRevision: 3, workerId: id };
    expect(accepts(stop)).toBe(true);
    for (const invalid of [
      { accessRevision: undefined },
      { accessRevision: -1 },
      { workerId: undefined },
      { workerId: id.slice(0, 8) },
      { workerId: [id] },
      { machineId: id },
      { kind: "stop-workers" },
    ])
      expect(accepts({ ...stop, ...invalid })).toBe(false);
    const worker = { id, startedAt: "2029-02-04T08:21:00.000Z", state: "running" };
    const workspace = {
      state: "running",
      alwaysOn: false,
      revision: 2,
      keys: [],
      activeWorkers: 1,
      workerLimit: 4,
      workerAccess: { revision: 3, limit: 2 },
    };
    expect(
      LinuxWorkspaceSchema.parse({
        ...workspace,
        workers: [{ ...worker, command: "private", resource: "instance" }],
      }).workers,
    ).toEqual([worker]);
    for (const workers of [
      [worker, worker],
      Array.from({ length: 65 }, () => ({ ...worker, id: crypto.randomUUID() })),
      [{ ...worker, id: "unknown" }],
      [{ ...worker, startedAt: "yesterday" }],
      [{ ...worker, state: "ended" }],
    ]) {
      expect(LinuxWorkspaceSchema.safeParse({ ...workspace, workers }).success).toBe(false);
    }
  });

  it("accepts an optional UTC idle estimate and strips private activity details", () => {
    const workspace = {
      state: "running",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 0,
      workerLimit: 0,
      idleMinutes: 30,
    };
    expect(
      LinuxWorkspaceSchema.parse({
        ...workspace,
        idleBlocker: "program",
        command: "private",
        process: "private",
      }),
    ).toEqual({ ...workspace, idleBlocker: "program" });
    expect(
      LinuxWorkspaceSchema.safeParse({ ...workspace, idleBlocker: "private process name" }).success,
    ).toBe(false);
    const idleCheckAt = "2029-02-04T08:21:00.000Z";
    expect(LinuxWorkspaceSchema.parse({ ...workspace, idleCheckAt, process: "private" })).toEqual({
      ...workspace,
      idleCheckAt,
    });
    expect(LinuxWorkspaceSchema.safeParse({ ...workspace, idleCheckAt: "tomorrow" }).success).toBe(
      false,
    );
    expect(LinuxWorkspaceSchema.parse(workspace)).toEqual(workspace);
  });

  it("keeps the owner’s allowance independent of the provider limit", () => {
    const workspace = {
      state: "running",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 1,
      workerLimit: 0,
    };
    expect(LinuxWorkspaceSchema.parse(workspace)).toEqual(workspace);
    for (const patch of [
      { activeWorkers: undefined },
      { activeWorkers: -1 },
      { workerLimit: undefined },
      { workerLimit: 0.5 },
      { workerAccess: { revision: 1, limit: 65 } },
      { workerAccess: { revision: 1, limit: -1 } },
    ]) {
      expect(LinuxWorkspaceSchema.safeParse({ ...workspace, ...patch }).success).toBe(false);
    }
    const workerAccess = { revision: 12, limit: 2, expiresAt: "2028-01-01T00:00:00.000Z" };
    expect(LinuxWorkspaceSchema.parse({ ...workspace, workerAccess }).workerAccess).toEqual(
      workerAccess,
    );
    expect(
      LinuxWorkspaceSchema.safeParse({
        ...workspace,
        workerAccess: { ...workerAccess, expiresAt: "yesterday" },
      }).success,
    ).toBe(false);
  });
});

const desired = {
  id: "cc_00000000-0000-4000-8000-000000000001",
  hostname: "home-1.example.com",
  generation: 1,
  revision: 1,
  state: "active",
  region: "us-central1-a",
  serverType: "e2-standard-4",
  release: {
    version: "1.0.0",
    installerUrl: "https://releases.example.com/install.sh",
    installerSha256: "a".repeat(64),
  },
  bootstrapToken: "short_lived",
};
const identity = {
  deploymentId: "dep_00000000-0000-4000-8000-000000000001",
  hostKeyFingerprint: `sha256:${"a".repeat(43)}`,
};
const report = {
  id: desired.id,
  generation: 1,
  revision: 1,
  phase: "ready",
  providerServerId: 27,
  ipv4: "192.0.2.42",
  ipv6: "2001:db8::1",
  observedIdentity: identity,
  lastError: null,
};

describe("Cloud Computer provisioner wire contract", () => {
  it("round trips desired state and a ready report", () => {
    const list = CloudComputerDesiredResponseSchema.parse({ computers: [desired] });
    expect(list.computers).toEqual([desired]);
    expect(CloudComputerReportSchema.parse(report)).toEqual(report);
    expect(cloudComputersDesiredPath).toBe("/v1/cloud-computers/desired");
    expect(cloudComputerStatusPath(list.computers[0]!.id)).toBe(
      `/v1/cloud-computers/${desired.id}/status`,
    );
    expect(CloudComputerReportResponseSchema.safeParse({ recorded: true }).success).toBe(true);
  });

  it("accepts a tokenless generation with defaults and a persisted identity", () => {
    const { bootstrapToken: _, ...tokenless } = desired;
    const computer = { ...tokenless, region: null, serverType: null, observedIdentity: identity };
    expect(CloudComputerDesiredSchema.parse(computer)).toEqual(computer);
  });

  it("round trips waitingToAdopt on desired state", () => {
    const { bootstrapToken: _, ...tokenless } = desired;
    const waiting = { ...tokenless, bootCompleted: false, waitingToAdopt: true };
    expect(CloudComputerDesiredSchema.parse(waiting)).toEqual(waiting);
  });

  it.each([
    { generation: 0 },
    { hostname: "home.example.com/surprise" },
    { state: "suspended" },
    { state: "deleted" },
    {
      release: {
        ...desired.release,
        installerUrl: "https://example.com/install?credential=secret",
      },
    },
    { release: { ...desired.release, installerSha256: "unverified" } },
  ])("rejects invalid desired state %o", (patch) => {
    expect(CloudComputerDesiredSchema.safeParse({ ...desired, ...patch }).success).toBe(false);
  });

  it("rejects ownership collisions in the list", () => {
    expect(
      CloudComputerDesiredResponseSchema.safeParse({ computers: [desired, desired] }).success,
    ).toBe(false);
    expect(
      CloudComputerDesiredResponseSchema.safeParse({
        computers: [
          desired,
          {
            ...desired,
            id: "cc_00000000-0000-4000-8000-000000000002",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates identity, error and tombstone invariants", () => {
    expect(CloudComputerReportSchema.safeParse({ ...report, observedIdentity: null }).success).toBe(
      false,
    );
    expect(CloudComputerReportSchema.safeParse({ ...report, ipv6: "2001:db8::/64" }).success).toBe(
      false,
    );
    expect(CloudComputerReportSchema.safeParse({ ...report, phase: "deleted" }).success).toBe(
      false,
    );
    expect(
      CloudComputerReportSchema.safeParse({
        ...report,
        phase: "failed",
        lastError: "arbitrary upstream message",
      }).success,
    ).toBe(false);
    expect(
      CloudComputerReportSchema.safeParse({
        ...report,
        phase: "deleted",
        providerServerId: null,
        ipv4: null,
        ipv6: null,
        observedIdentity: null,
      }).success,
    ).toBe(true);
  });
});

it("validates boot inputs and keeps installation secrets off Account views", () => {
  expect(
    CloudComputerBootRequestSchema.safeParse({ hostname: desired.hostname, bootstrapToken: "abc" })
      .success,
  ).toBe(true);
  expect(
    CloudComputerBootRequestSchema.safeParse({
      hostname: desired.hostname,
      bootstrapToken: "abc",
      setupCode: "leak",
    }).success,
  ).toBe(false);
  const id = CloudComputerIdSchema.parse(desired.id);
  expect(
    CloudComputerDeleteRequestSchema.parse({ confirmation: cloudComputerDeleteConfirmation(id) }),
  ).toEqual({ confirmation: `DELETE:${id}` });
  expect(
    CloudComputerViewSchema.safeParse({ id, status: "ready", egress: "assigned" }).success,
  ).toBe(false);
  expect(
    CloudComputerViewSchema.parse({
      id,
      status: "ready",
      egress: "assigned",
      address: "https://home.example.com",
      setupCode: "leak",
    }),
  ).not.toHaveProperty("setupCode");
});

it("requires a revision on reports and validates a boot-complete identity", () => {
  expect(CloudComputerReportSchema.safeParse({ ...report, revision: undefined }).success).toBe(
    false,
  );
  expect(CloudComputerReportResponseSchema.parse({ recorded: false })).toEqual({ recorded: false });
  const body = { hostname: desired.hostname, bootstrapToken: "issued_token", identity };
  expect(CloudComputerBootCompleteRequestSchema.parse(body)).toEqual(body);
  expect(
    CloudComputerBootCompleteRequestSchema.safeParse({ ...body, identity: undefined }).success,
  ).toBe(false);
});

describe("Cloud Computer view facts", () => {
  const preparing = { id: desired.id, status: "preparing", egress: "assigned" };

  it("accepts a deletion with facts a newer Account adds", () => {
    const deletion = {
      requestedAt: "2027-01-15T00:00:00.000Z",
      startedAt: null,
      computerDestroyedAt: null,
      backupsUnreadableAt: null,
      storedBackupDataRemovedAt: null,
    };
    expect(
      CloudComputerViewSchema.parse({ ...preparing, deletion: { ...deletion, newer: true } }),
    ).toMatchObject({ deletion });
  });

  it("preserves older responses and round trips known facts", () => {
    expect(CloudComputerViewSchema.parse(preparing)).toEqual(preparing);
    const current = {
      ...preparing,
      deploymentId: identity.deploymentId,
      region: { id: "us-central1-a", label: "Council Bluffs, IA" },
      egressAddress: "2001:db8::7",
      renewsAt: "2027-01-15T00:00:00.000Z",
      steps: [{ id: "claim", state: "current" }],
    };
    expect(CloudComputerViewSchema.parse(current)).toEqual(current);
    const suspended = {
      ...preparing,
      status: "suspended",
      reason: "Your subscription needs attention.",
      reasonCode: "cloud-computer-billing-problem",
      lapseDeletesAt: "2027-02-14T00:00:00.000Z",
    };
    expect(CloudComputerViewSchema.parse(suspended)).toEqual(suspended);
    const waiting = {
      ...preparing,
      status: "waiting-for-opensteer",
      adoptsDeploymentId: identity.deploymentId,
    };
    expect(CloudComputerViewSchema.parse(waiting)).toEqual(waiting);
  });

  it.each([
    { region: { id: "us-central1-a", label: "" } },
    { egressAddress: "gateway.example.test" },
    { renewsAt: null },
    { deploymentId: "unknown" },
    { steps: [{ id: "backup", state: "current" }] },
  ])("rejects placeholder or unsupported facts %o", (fields) => {
    expect(CloudComputerViewSchema.safeParse({ ...preparing, ...fields }).success).toBe(false);
  });
});

it("accepts only a credential-free HTTPS update feed and the egress-only refresh response", () => {
  expect(
    CloudComputerReleaseManifestUrlSchema.parse("https://releases.example.com/managed.json"),
  ).toBe("https://releases.example.com/managed.json");
  for (const url of [
    "http://releases.example.com/feed",
    "https://secret@releases.example.com/feed",
    "https://releases.example.com/feed?token=secret",
    "https://releases.example.com/feed#secret",
    "https://releases.example.com/feed\n",
  ])
    expect(CloudComputerReleaseManifestUrlSchema.safeParse(url).success).toBe(false);
  const id = CloudComputerIdSchema.parse(desired.id);
  expect(cloudComputerEgressPath(id)).toBe(`/v1/cloud-computers/${id}/egress`);
  expect(CloudComputerEgressResponseSchema.parse({})).toEqual({});
  expect(
    CloudComputerEgressResponseSchema.safeParse({ backup: { password: "secret" } }).success,
  ).toBe(false);
});

it("accepts only a private IPv4 network, at its own address, as the pool network a Home may reach", () => {
  for (const cidr of [
    "10.128.0.0/20",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "172.31.4.0/24",
    "192.168.1.0/24",
    "10.1.2.3/32",
  ])
    expect(BrowserPoolNetworkCidrSchema.safeParse(cidr).success, cidr).toBe(true);
  for (const cidr of [
    "0.0.0.0/0", // everything
    "10.0.0.0/7", // wider than a private range
    "172.0.0.0/8",
    "192.168.0.0/15",
    "8.8.8.0/24", // public
    "10.128.0.1/20", // not the network's own address
    "10.128.0.0/33",
    "10.128.0.0",
    "10.256.0.0/16",
    "010.1.0.0/16",
    " 10.1.0.0/16",
    "10.1.0.0/16\n",
  ])
    expect(BrowserPoolNetworkCidrSchema.safeParse(cidr).success, cidr).toBe(false);
  expect(
    CloudComputerBrowserPoolNetworkSchema.parse({
      cidr: "10.128.0.0/20",
      agentPort: 7310,
      relayPort: 7312,
    }),
  ).toEqual({ cidr: "10.128.0.0/20", agentPort: 7310, relayPort: 7312 });
  for (const ports of [
    { agentPort: 0, relayPort: 7312 },
    { agentPort: 7310, relayPort: 65_536 },
    { agentPort: 7310, relayPort: 7310 },
    { agentPort: 7310.5, relayPort: 7312 },
  ])
    expect(
      CloudComputerBrowserPoolNetworkSchema.safeParse({ cidr: "10.128.0.0/20", ...ports }).success,
    ).toBe(false);
  expect(
    CloudComputerLeaseSchema.safeParse({ holder: crypto.randomUUID(), poolNetwork: "8.8.8.0/24" })
      .success,
  ).toBe(false);
});

it("names a Home's release feed route and answers only an allowed feed address", () => {
  const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");
  expect(cloudComputerReleaseFeedPath(id)).toBe(`/v1/cloud-computers/${id}/release-feed`);
  expect(
    CloudComputerReleaseFeedResponseSchema.parse({
      releaseManifestUrl: "https://releases.example.test/managed/stable.json",
    }),
  ).toEqual({ releaseManifestUrl: "https://releases.example.test/managed/stable.json" });
  for (const releaseManifestUrl of ["http://releases.example.test/x", "https://a.test/x?y=1"])
    expect(CloudComputerReleaseFeedResponseSchema.safeParse({ releaseManifestUrl }).success).toBe(
      false,
    ); // The recipe for the account's release: its installer and SHA-256, from the account's config.
  const releaseManifestUrl = "https://releases.example.test/managed/stable.json";
  const recipe = { url: "https://releases.example.test/home.sh", sha256: "a".repeat(64) };
  expect(CloudComputerReleaseFeedResponseSchema.parse({ releaseManifestUrl, recipe })).toEqual({
    releaseManifestUrl,
    recipe,
  });
  for (const bad of [
    { ...recipe, sha256: "A".repeat(64) },
    { ...recipe, url: "http://releases.example.test/home.sh" },
    { url: recipe.url },
  ])
    expect(
      CloudComputerReleaseFeedResponseSchema.safeParse({ releaseManifestUrl, recipe: bad }).success,
    ).toBe(false);
});

it("carries optional appHostSuffix on desired state, boot response, and release feed", () => {
  const suffix = "cc-00000000-0000-4000-8000-000000000001.apps.example.net";
  expect(CloudComputerDesiredSchema.parse({ ...desired, appHostSuffix: suffix })).toEqual({
    ...desired,
    appHostSuffix: suffix,
  });
  expect(
    CloudComputerReleaseFeedResponseSchema.parse({
      releaseManifestUrl: "https://releases.example.test/managed/stable.json",
      appHostSuffix: suffix,
    }),
  ).toEqual({
    releaseManifestUrl: "https://releases.example.test/managed/stable.json",
    appHostSuffix: suffix,
  });
  const boot = {
    hostname: desired.hostname,
    appHostSuffix: suffix,
    accountOrigin: "https://account.example.com",
    setupCodeDigest: "a".repeat(64),
    release: {
      version: "1.2.3",
      images: Object.fromEntries(
        ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
          (service) => [service, `registry.example.com/${service}@sha256:${"b".repeat(64)}`],
        ),
      ),
    },
    ipv6Enabled: false,
    backup: {
      endpoint: "https://s3.example.com",
      bucket: "opensteer-backups",
      prefix: "slot-1",
      repository: "s3:https://s3.example.com/opensteer-backups/slot-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
      password: "password",
    },
  };
  expect(CloudComputerBootResponseSchema.parse(boot)).toEqual(boot);
  // S5: explicit null turns app addresses off on boot and release-feed.
  expect(CloudComputerBootResponseSchema.parse({ ...boot, appHostSuffix: null })).toEqual({
    ...boot,
    appHostSuffix: null,
  });
  expect(
    CloudComputerReleaseFeedResponseSchema.parse({
      releaseManifestUrl: "https://releases.example.test/managed/stable.json",
      appHostSuffix: null,
    }),
  ).toEqual({
    releaseManifestUrl: "https://releases.example.test/managed/stable.json",
    appHostSuffix: null,
  });

  // Duplicate appHostSuffix across two Cloud Computers is rejected.
  expect(
    CloudComputerDesiredResponseSchema.safeParse({
      computers: [
        { ...desired, appHostSuffix: suffix },
        {
          ...desired,
          id: "cc_00000000-0000-4000-8000-000000000002",
          hostname: "home-2.example.com",
          appHostSuffix: suffix,
        },
      ],
    }).success,
  ).toBe(false);

  for (const bad of [
    "",
    ".apps.example.net",
    "https://apps.example.net",
    "apps.example.net:443",
    "Apps.Example.Net",
    `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(45)}.com`,
  ]) {
    expect(CloudComputerDesiredSchema.safeParse({ ...desired, appHostSuffix: bad }).success).toBe(
      false,
    );
    expect(
      CloudComputerReleaseFeedResponseSchema.safeParse({
        releaseManifestUrl: "https://releases.example.test/managed/stable.json",
        appHostSuffix: bad,
      }).success,
    ).toBe(false);
    expect(CloudComputerBootResponseSchema.safeParse({ ...boot, appHostSuffix: bad }).success).toBe(
      false,
    );
  }
});
