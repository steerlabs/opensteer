import { describe, expect, it } from "vitest";
import {
  cloudComputerReleaseFeedPath,
  CloudComputerReleaseFeedResponseSchema,
  CloudComputerBootResponseSchema,
  CloudComputerBootRequestSchema,
  CloudComputerBootCompleteRequestSchema,
  CloudComputerDeleteRequestSchema,
  CloudComputerDesiredResponseSchema,
  CloudComputerIdSchema,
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

  it("hides the keep-running switch only on an explicit restriction", () => {
    const workspace = {
      state: "running",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 0,
      workerLimit: 0,
    };
    const restricted = { ...workspace, keepRunningOff: true };
    expect(LinuxWorkspaceSchema.parse(restricted)).toEqual(restricted);
    expect(LinuxWorkspaceSchema.parse(workspace)).toEqual(workspace);
    for (const keepRunningOff of [false, "true", null])
      expect(LinuxWorkspaceSchema.parse({ ...workspace, keepRunningOff })).toEqual(workspace);
  });

  it("reads a restart notice only from a positive update report", () => {
    const workspace = {
      state: "running",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 0,
      workerLimit: 4,
    };
    const pending = { ...workspace, restartNeeded: true };
    expect(LinuxWorkspaceSchema.parse(pending)).toEqual(pending);
    expect(LinuxWorkspaceSchema.parse(workspace)).toEqual(workspace);
    for (const restartNeeded of [false, "1", {}, null])
      expect(LinuxWorkspaceSchema.parse({ ...workspace, restartNeeded })).toEqual(workspace);
  });

  it("only reads an explicit wait for Google capacity", () => {
    const failed = {
      state: "failed",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 0,
      workerLimit: 0,
    };
    expect(LinuxWorkspaceSchema.parse({ ...failed, noMachine: true }).noMachine).toBe(true);
    for (const noMachine of [undefined, false, 1, "yes"])
      expect(LinuxWorkspaceSchema.parse({ ...failed, noMachine }).noMachine).toBeUndefined();
  });

  it("reads each daily limit independently of the other workspace details", () => {
    const workspace = {
      state: "stopped",
      alwaysOn: false,
      keys: [],
      revision: 1,
      activeWorkers: 0,
      workerLimit: 4,
    };
    const trafficToday = { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00.000Z" };
    const notice = { trafficNotice: "This computer rests until 2027-01-08 00:00 UTC." };
    for (const rest of [undefined, "person", "home", "project"]) {
      const view = {
        ...workspace,
        ...notice,
        trafficToday: { ...trafficToday, rest },
        workerDayMostUsd: 5,
      };
      expect(LinuxWorkspaceSchema.parse(view)).toEqual(view);
    }
    expect(LinuxWorkspaceSchema.parse(workspace)).toEqual(workspace);
    expect(
      LinuxWorkspaceSchema.parse({
        ...workspace,
        ...notice,
        trafficToday: { ...trafficToday, until: "tomorrow" },
        workerDayMostUsd: 1.5,
      }),
    ).toEqual({ ...workspace, ...notice });
    expect(
      LinuxWorkspaceSchema.parse({
        ...workspace,
        trafficToday,
        trafficNotice: 7,
        workerDayMostUsd: 5,
      }),
    ).toEqual({ ...workspace, trafficToday, workerDayMostUsd: 5 });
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
    // A program's plain name may stand beside it. Anything more is dropped, and the rest still reads.
    for (const [idleProgram, kept] of [
      ["T3 Code's terminal", true],
      ["node", true],
      ["node --token=secret", false],
      ["/home/opensteer/run", false],
      ["n".repeat(33), false],
    ] as const)
      expect(
        LinuxWorkspaceSchema.parse({ ...workspace, idleBlocker: "program", idleProgram }),
      ).toEqual({ ...workspace, idleBlocker: "program", ...(kept ? { idleProgram } : {}) });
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

/** The release an account names for a Home: its images by digest, and its installer. */
const named = {
  release: {
    version: "1.2.3",
    images: Object.fromEntries(
      ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
        (service) => [service, `registry.example.com/${service}@sha256:${"b".repeat(64)}`],
      ),
    ),
  },
  recipe: { url: "https://releases.example.test/home.sh", sha256: "a".repeat(64) },
};

it("names a Home's whole release: version, every image by digest, and its installer", () => {
  const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");
  expect(cloudComputerReleaseFeedPath(id)).toBe(`/v1/cloud-computers/${id}/release-feed`);
  expect(CloudComputerReleaseFeedResponseSchema.parse(named)).toEqual(named);
  const { release, recipe } = named;
  const { gateway: _gateway, ...five } = release.images;
  for (const bad of [
    { recipe },
    { release },
    { recipe, release: { ...release, images: five } },
    { recipe, release: { ...release, images: { ...release.images, host: "example.com/host:1" } } },
    { release, recipe: { ...recipe, sha256: "A".repeat(64) } },
    { release, recipe: { ...recipe, url: "http://releases.example.test/home.sh" } },
    { release, recipe: { url: recipe.url } },
  ])
    expect(CloudComputerReleaseFeedResponseSchema.safeParse(bad).success).toBe(false);
});

it("carries optional appHostSuffix on boot response and release feed", () => {
  const suffix = "cc-00000000-0000-4000-8000-000000000001.apps.example.net";
  expect(CloudComputerReleaseFeedResponseSchema.parse({ ...named, appHostSuffix: suffix })).toEqual(
    { ...named, appHostSuffix: suffix },
  );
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
  const managedHome = {
    cloudComputerId: "cc_00000000-0000-4000-8000-000000000001",
    generation: 1,
    oidc: {
      clientId: "occ_00000000-0000-4000-8000-000000000001",
      clientSecret: `ocs_${"s".repeat(43)}`,
    },
  };
  const own = { ...boot, managedHome: { ...managedHome, personalLinux: true, ownBrowser: true } };
  expect(CloudComputerBootResponseSchema.parse(own)).toEqual(own);
  // Absent or true, never another word for no.
  expect(
    CloudComputerBootResponseSchema.safeParse({
      ...boot,
      managedHome: { ...managedHome, ownBrowser: false },
    }).success,
  ).toBe(false);
  // S5: explicit null turns app addresses off on boot and release-feed.
  expect(CloudComputerBootResponseSchema.parse({ ...boot, appHostSuffix: null })).toEqual({
    ...boot,
    appHostSuffix: null,
  });
  expect(CloudComputerReleaseFeedResponseSchema.parse({ ...named, appHostSuffix: null })).toEqual({
    ...named,
    appHostSuffix: null,
  });

  for (const bad of [
    "",
    ".apps.example.net",
    "https://apps.example.net",
    "apps.example.net:443",
    "Apps.Example.Net",
    `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(45)}.com`,
  ]) {
    expect(
      CloudComputerReleaseFeedResponseSchema.safeParse({
        ...named,
        appHostSuffix: bad,
      }).success,
    ).toBe(false);
    expect(CloudComputerBootResponseSchema.safeParse({ ...boot, appHostSuffix: bad }).success).toBe(
      false,
    );
  }
});
