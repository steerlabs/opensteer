import { CloudComputerIdSchema, type LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  AccountCloudComputerClient,
  cloudComputerFailure,
} from "../connections/account-cloud-computers.js";
import { AccountRequestError } from "../connections/account-deployment-directory.js";
import {
  MockCloudComputerAccount,
  mockCloudComputerDeploymentId,
  mockCloudComputerId,
} from "../mock/mock-cloud-computers.js";
import {
  accountOpensteerElsewhere,
  CloudComputerClient,
  cloudComputerDetail,
  cloudCheckoutWatchMs,
  cloudComputerScreen,
  cloudComputerDeleteInput,
  cloudComputerHomeKind,
  cloudComputerPlanView,
  cloudComputerWebsite,
  cloudSuggestionAllowed,
  cloudSuggestionQuietMs,
  type CloudComputerSchedule,
} from "./cloud-computer.js";

function manualSchedule() {
  const pending: { run: () => void; ms: number }[] = [];
  const schedule: CloudComputerSchedule = (run, ms) => {
    const entry = { run, ms };
    pending.push(entry);
    return () => {
      const index = pending.indexOf(entry);
      if (index >= 0) pending.splice(index, 1);
    };
  };
  return {
    schedule,
    pending,
    async fire() {
      const next = pending.shift();
      if (!next) throw new Error("nothing scheduled");
      next.run();
      await vi.waitFor(() => undefined);
    },
  };
}

async function started(account: MockCloudComputerAccount, schedule = manualSchedule()) {
  const store = new CloudComputerClient({ account, schedule: schedule.schedule, locale: "en-US" });
  const stop = store.start();
  await vi.waitFor(() => expect(store.getSnapshot().screen.kind).not.toBe("loading"));
  return { store, stop, schedule };
}

describe("Cloud Computer plan", () => {
  it("prices from the Account's plan in its own currency, never a constant", () => {
    expect(
      cloudComputerPlanView(
        { name: "Cloud", currency: "usd", amountMinor: 2000, interval: "month" },
        "en-US",
      ),
    ).toMatchObject({ price: "$20.00", line: "$20.00 a month" });
    expect(
      cloudComputerPlanView(
        { name: "Cloud", currency: "jpy", amountMinor: 3000, interval: "year" },
        "en-US",
      ).line,
    ).toBe("¥3,000 a year");
    expect(
      cloudComputerPlanView({ name: "Cloud", currency: "eur", amountMinor: 1999 }, "en-US").line,
    ).toBe("€19.99");
  });
});

describe("Cloud Computer screen", () => {
  it("offers one with its price when there is none", async () => {
    const { store, stop } = await started(new MockCloudComputerAccount("none"));
    expect(store.getSnapshot().screen).toMatchObject({
      kind: "offer",
      waiting: false,
      plan: { line: "$20.00 a month" },
    });
    stop();
  });

  it("offers no price while checkout sells none, and none from an Account that doesn't say", async () => {
    const { store, stop } = await started(new MockCloudComputerAccount("not-for-sale"));
    expect(store.getSnapshot().screen).toMatchObject({ kind: "offer", plan: null });
    stop();
    expect(
      cloudComputerScreen({
        read: {
          kind: "ready",
          data: {
            computers: [],
            plan: { name: "Cloud", currency: "usd", amountMinor: 2000, interval: "month" },
          },
        },
        checkoutOpened: false,
        deleted: false,
      }),
    ).toMatchObject({ kind: "offer", plan: null });
  });

  it("stops following checkout when the person turns back: no waiting, no more reading", async () => {
    const { store, stop, schedule } = await started(new MockCloudComputerAccount("none"));
    store.checkoutOpened();
    await vi.waitFor(() => expect(schedule.pending).toHaveLength(1));
    expect(store.getSnapshot()).toMatchObject({
      checkoutFollowed: true,
      screen: { kind: "offer", waiting: true },
    });
    store.stopFollowingCheckout();
    expect(store.getSnapshot()).toMatchObject({
      checkoutFollowed: false,
      screen: { kind: "offer", waiting: false },
    });
    expect(schedule.pending).toHaveLength(0);
    stop();
  });

  it("stops waiting on checkout when its watch ends, and reads no more for it", async () => {
    let now = Date.parse("2026-11-21T12:00:00.000Z");
    const schedule = manualSchedule();
    const store = new CloudComputerClient({
      account: new MockCloudComputerAccount("none"),
      schedule: schedule.schedule,
      now: () => now,
      locale: "en-US",
    });
    const stop = store.start();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).not.toBe("loading"));
    store.checkoutOpened();
    await vi.waitFor(() => expect(schedule.pending).toHaveLength(1));
    now += cloudCheckoutWatchMs;
    await schedule.fire();
    await vi.waitFor(() =>
      expect(store.getSnapshot()).toMatchObject({
        checkoutFollowed: false,
        screen: { kind: "offer", waiting: false },
      }),
    );
    expect(schedule.pending).toHaveLength(0);
    stop();
  });

  it("watches after checkout until the computer it created is ready, then stops", async () => {
    const { store, stop, schedule } = await started(new MockCloudComputerAccount("checkout"));
    expect(schedule.pending).toHaveLength(0);
    store.checkoutOpened();
    await vi.waitFor(() =>
      expect(store.getSnapshot().screen).toMatchObject({ kind: "offer", waiting: true }),
    );
    await vi.waitFor(() => expect(schedule.pending).toHaveLength(1));
    await schedule.fire();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("preparing"));
    expect(store.getSnapshot().screen).toMatchObject({
      computer: { status: { label: "Setting up" }, browserIp: { label: "Not set up yet" } },
    });
    for (let i = 0; i < 3; i++) await schedule.fire();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("computer"));
    expect(store.getSnapshot().screen).toMatchObject({
      computer: {
        status: { label: "Running", tone: "good" },
        host: "k7q2.cloud.opensteer.example",
        canSuspend: true,
      },
    });
    expect(schedule.pending).toHaveLength(0);
    stop();
  });

  it("follows a move started elsewhere from waiting to preparing to ready", async () => {
    const account = new MockCloudComputerAccount("waiting");
    const { store, stop, schedule } = await started(account);
    expect(store.getSnapshot().screen).toMatchObject({
      kind: "computer",
      computer: {
        transferFrom: mockCloudComputerDeploymentId,
        deploymentId: null,
        status: { reason: expect.stringContaining("until you switch, in Devices") },
      },
    });
    expect(schedule.pending).toMatchObject([{ ms: 30_000 }]);
    vi.spyOn(account, "read")
      .mockResolvedValueOnce(await new MockCloudComputerAccount("preparing").read())
      .mockResolvedValueOnce(await new MockCloudComputerAccount("ready").read());
    await schedule.fire();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("preparing"));
    expect(schedule.pending).toMatchObject([{ ms: 5_000 }]);
    await schedule.fire();
    await vi.waitFor(() =>
      expect(store.getSnapshot().screen).toMatchObject({
        kind: "computer",
        computer: { deploymentId: mockCloudComputerDeploymentId, status: { label: "Running" } },
      }),
    );
    expect(store.getSnapshot().screen).not.toHaveProperty("computer.transferFrom");
    expect(schedule.pending).toHaveLength(0);
    stop();
  });

  it("bounds waiting for an owner to start a move and still accepts a manual check", async () => {
    let now = 0;
    const account = new MockCloudComputerAccount("waiting");
    const schedule = manualSchedule();
    const store = new CloudComputerClient({
      account,
      schedule: schedule.schedule,
      now: () => now,
    });
    const stop = store.start();
    await vi.waitFor(() => expect(schedule.pending).toHaveLength(1));
    now += 5 * 60_000;
    await schedule.fire();
    expect(schedule.pending).toHaveLength(0);
    await store.refresh();
    expect(schedule.pending).toHaveLength(0);
    vi.spyOn(account, "read").mockResolvedValue(
      await new MockCloudComputerAccount("preparing").read(),
    );
    await store.refresh();
    expect(schedule.pending).toHaveLength(1);
    stop();
    expect(schedule.pending).toHaveLength(0);
  });

  it("looks again while a Home isn’t responding, for when it comes back", async () => {
    const account = new MockCloudComputerAccount("ready");
    const answer = await account.read();
    if (!answer.ok) throw new Error("Missing account fixture");
    const { id } = answer.data.computers[0]!;
    vi.spyOn(account, "read").mockResolvedValueOnce({
      ok: true,
      data: {
        ...answer.data,
        computers: [
          {
            id,
            egress: "assigned",
            status: "ready",
            address: "https://home.example.test",
            silent: true,
          },
        ],
      },
    });
    const { schedule, stop } = await started(account);
    try {
      expect(schedule.pending).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it.each([
    [15.2, "put off large downloads and uploads"],
    [27.4, "save your work now"],
  ] as const)("shows the matching local reset at %s GB used", async (gb, advice) => {
    const answer = await new MockCloudComputerAccount("ready").read();
    const current = answer.ok && answer.data.computers[0];
    if (!current || current.status !== "ready") throw new Error("Missing running computer");
    const trafficNotice = `This computer has used ${gb} of today's 30 GB of traffic, up and down together. At 30 GB it stops and rests until 2027-01-08 00:00 UTC, so ${advice}.`;
    const warning = (until?: string) =>
      cloudComputerDetail({
        ...current,
        workspace: {
          state: "running",
          revision: 3,
          keys: [],
          alwaysOn: true,
          activeWorkers: 2,
          workerLimit: 4,
          trafficNotice,
          ...(until ? { trafficToday: { gb, limitGb: 30, until } } : {}),
        },
      }).workspace?.trafficNotice;
    expect(warning()).toBe(trafficNotice);
    expect(warning("bad date")).toBe(trafficNotice);
    expect(warning("2027-01-09T00:00:00Z")).toBe(trafficNotice);
    expect(warning("2027-01-08T00:00:00.000Z")).toContain(
      `your time (2027-01-08 00:00 UTC), so ${advice}.`,
    );
  });

  it("does not poll Linux from the desktop root or a cached search observer", async () => {
    const account = new MockCloudComputerAccount("ready");
    const answer = await account.read();
    if (!answer.ok) throw new Error("Missing account fixture");
    const current = answer.data.computers[0];
    if (current?.status !== "ready") throw new Error("Missing running computer");
    vi.spyOn(account, "read").mockResolvedValue({
      ok: true,
      data: {
        ...answer.data,
        computers: [
          {
            ...current,
            workspace: {
              state: "running",
              revision: 3,
              keys: [],
              alwaysOn: true,
              activeWorkers: 2,
              workerLimit: 4,
            },
          },
        ],
      },
    });
    const { schedule, stop } = await started(account);
    try {
      expect(schedule.pending).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("refreshes stale root state on opening settings, once per read", async () => {
    let now = 100;
    const account = new MockCloudComputerAccount("suspended");
    const read = vi.spyOn(account, "read");
    const store = new CloudComputerClient({ account, now: () => now });
    const stop = store.start();
    try {
      store.checkSettings();
      await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("computer"));
      store.checkSettings();
      expect(read).toHaveBeenCalledOnce();
      now += 10_000;
      read.mockResolvedValueOnce(await new MockCloudComputerAccount("ready").read());
      store.checkSettings();
      store.checkSettings();
      await vi.waitFor(() =>
        expect(store.getSnapshot().screen).toMatchObject({
          computer: { deploymentId: mockCloudComputerDeploymentId },
        }),
      );
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("releases the settings check and action when a native transport rejects", async () => {
    let now = 0;
    const account = new MockCloudComputerAccount("suspended");
    vi.spyOn(account, "read").mockRejectedValueOnce(new Error("IPC closed"));
    const action = vi.spyOn(account, "act").mockRejectedValueOnce(new Error("IPC closed"));
    const store = new CloudComputerClient({ account, now: () => now });
    await store.refresh();
    expect(store.getSnapshot().screen).toMatchObject({
      kind: "failed",
      failure: { kind: "unreachable" },
    });
    now += 10_000;
    store.checkSettings();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("computer"));
    const input = { action: "resume", id: mockCloudComputerId } as const;
    expect(await store.act(input)).toBe(false);
    expect(store.getSnapshot()).toMatchObject({
      pending: null,
      actionFailure: expect.stringContaining("couldn’t reach"),
    });
    expect(action).toHaveBeenCalledOnce();
    expect(await store.act(input)).toBe(true);
    expect(store.getSnapshot().actionFailure).toBeNull();
  });

  it("reads again on return without depending on a redirect", async () => {
    const account = new MockCloudComputerAccount("none");
    const read = vi.spyOn(account, "read");
    const { store, stop } = await started(account);
    await store.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stops re-reading when nobody is looking", async () => {
    const { stop, schedule } = await started(new MockCloudComputerAccount("preparing"));
    expect(schedule.pending).toHaveLength(1);
    stop();
    expect(schedule.pending).toHaveLength(0);
  });

  it("shows needs attention and suspended with the Account's own reason, and what can be done", async () => {
    const attention = await started(new MockCloudComputerAccount("attention"));
    expect(attention.store.getSnapshot().screen).toMatchObject({
      kind: "computer",
      computer: {
        status: {
          label: "Needs attention",
          tone: "attention",
          reason: "The computer didn’t start in time. Opensteer is trying again.",
        },
        browserIp: { label: "Browsing unavailable", tone: "bad" },
        address: null,
        canSuspend: true,
        canResume: false,
      },
    });
    attention.stop();
    const suspended = await started(new MockCloudComputerAccount("suspended"));
    expect(suspended.store.getSnapshot().screen).toMatchObject({
      computer: {
        status: { label: "Suspended", reason: "Suspended by you." },
        canSuspend: false,
        canResume: true,
      },
    });
    suspended.stop();
  });

  it("says signed out, unreachable and unavailable as failures, never as an empty offer", async () => {
    for (const scene of ["signed-out", "unreachable", "unavailable"] as const) {
      const { store, stop } = await started(new MockCloudComputerAccount(scene));
      expect(store.getSnapshot().screen).toMatchObject({
        kind: "failed",
        failure: { kind: scene },
      });
      stop();
    }
  });
});

describe("Cloud Computer actions", () => {
  it("ignores stale reads, actions and checkout callbacks after changing accounts", async () => {
    const account = new MockCloudComputerAccount("ready");
    let active = true;
    const finished = Promise.withResolvers<void>();
    const read = vi.spyOn(account, "read");
    const act = vi.spyOn(account, "act");
    const original = new CloudComputerClient({ account, current: () => active });
    await original.refresh();
    const result = await account.read();
    read.mockImplementationOnce(async () => {
      await finished.promise;
      return result;
    });
    act.mockImplementationOnce(async () => {
      await finished.promise;
      return { ok: false, failure: { kind: "refused", message: "previous user" } };
    });
    const input = { action: "suspend", id: mockCloudComputerId } as const;
    const pendingRead = original.refresh();
    const pendingAction = original.act(input);
    const before = original.getSnapshot();
    active = false;
    finished.resolve();
    await pendingRead;
    expect(await pendingAction).toBe(false);
    expect(original.getSnapshot()).toBe(before);
    read.mockClear();
    act.mockClear();
    const next = new CloudComputerClient({ account });
    original.checkoutOpened();
    await original.refresh();
    expect(await original.act(input)).toBe(false);
    expect(original.getSnapshot()).toBe(before);
    expect(next.getSnapshot()).toMatchObject({
      actionFailure: null,
      checkoutFollowed: false,
      pending: null,
      views: null,
    });
    expect(read).not.toHaveBeenCalled();
    expect(act).not.toHaveBeenCalled();
    await next.refresh();
    expect(read).toHaveBeenCalledOnce();
    expect(await next.act(input)).toBe(true);
  });

  it("suspends, resumes and deletes with the typed confirmation", async () => {
    const { store, stop } = await started(new MockCloudComputerAccount("ready"));
    expect(await store.act({ action: "suspend", id: mockCloudComputerId })).toBe(true);
    expect(store.getSnapshot().screen).toMatchObject({
      computer: { status: { label: "Suspended" } },
    });
    expect(await store.act({ action: "resume", id: mockCloudComputerId })).toBe(true);
    expect(cloudComputerDeleteInput(mockCloudComputerId, "nope")).toBeNull();
    const remove = cloudComputerDeleteInput(mockCloudComputerId, " Delete ");
    expect(remove).toEqual({
      action: "delete",
      id: mockCloudComputerId,
      confirmation: `DELETE:${mockCloudComputerId}`,
    });
    expect(await store.act(remove!)).toBe(true);
    await vi.waitFor(() =>
      expect(store.getSnapshot().screen).toMatchObject({ kind: "offer", deleted: true }),
    );
    stop();
  });

  it("shows the local reset alongside UTC on a refused start", async () => {
    const account = new MockCloudComputerAccount("ready");
    const { store, stop } = await started(account);
    try {
      const message =
        "All guests here together have used up today's traffic, so this computer rests until 2027-01-08 00:00 UTC.";
      vi.spyOn(account, "act").mockResolvedValue({
        ok: false,
        failure: { kind: "refused", message },
      });
      await store.act({
        action: "workspace",
        id: mockCloudComputerId,
        request: { revision: 1, change: { kind: "start" } },
      });
      expect(store.getSnapshot().actionFailure).toContain("your time (2027-01-08 00:00 UTC).");
    } finally {
      stop();
    }
  });

  it("shows the Account's refusal as it is", async () => {
    const { store, stop } = await started(new MockCloudComputerAccount("refused"));
    expect(await store.act({ action: "suspend", id: mockCloudComputerId })).toBe(false);
    expect(store.getSnapshot()).toMatchObject({
      pending: null,
      actionFailure: "Cloud Computers can’t be changed right now. Try again later.",
    });
    store.dismissFailure();
    expect(store.getSnapshot().actionFailure).toBeNull();
    stop();
  });
});

describe("Cloud Computer Account client", () => {
  const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000aa");
  it("calls the Account's paths over the app's one Account client", async () => {
    const accountRequest = vi.fn(async (path: string) =>
      path.endsWith("/cloud-computers")
        ? {
            computers: [],
            plan: { name: "Cloud", currency: "usd", amountMinor: 2000, interval: "month" },
          }
        : { id, egress: "assigned", status: "suspended", reason: "Suspended by you." },
    );
    const client = new AccountCloudComputerClient({ transport: { accountRequest } });
    expect((await client.read()).ok).toBe(true);
    await client.act({ action: "suspend", id });
    await client.act({ action: "delete", id, confirmation: `DELETE:${id}` });
    expect(accountRequest.mock.calls).toEqual([
      ["/v1/account/cloud-computers", { method: "GET" }],
      [`/v1/account/cloud-computers/${id}/suspend`, { method: "POST", body: "{}" }],
      [
        `/v1/account/cloud-computers/${id}`,
        { method: "DELETE", body: JSON.stringify({ confirmation: `DELETE:${id}` }) },
      ],
    ]);
  });

  it("sends worker settings to the owner route and reads the updated allowance", async () => {
    const workspace = {
      state: "running",
      revision: 3,
      alwaysOn: false,
      keys: [],
      activeWorkers: 0,
      workerLimit: 4,
      workerAccess: { revision: 2, limit: 2 },
      workers: [],
    };
    const accountRequest = vi.fn(async () => ({
      id,
      egress: "assigned",
      status: "ready",
      address: "https://home.example.com",
      workspace,
    }));
    const client = new AccountCloudComputerClient({ transport: { accountRequest } });
    const request = {
      revision: 3,
      change: { kind: "allow-workers", accessRevision: 1, limit: 2, durationHours: 8 },
    } as const;
    const result = await client.act({ action: "workspace", id, request });
    expect(result).toMatchObject({ ok: true, data: { workspace } });
    expect(accountRequest).toHaveBeenCalledExactlyOnceWith(
      `/v1/account/cloud-computers/${id}/workspace`,
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    );
  });

  it("keeps the Account's 409 sentence when a daily amount is refused", async () => {
    const message = "Extra computers can cost up to $5 a day here. Choose that or less.";
    const accountRequest = vi
      .fn()
      .mockRejectedValue(new AccountRequestError({ code: "conflict", status: 409, message }));
    const client = new AccountCloudComputerClient({ transport: { accountRequest } });
    await expect(
      client.act({
        action: "workspace",
        id,
        request: { revision: 1, change: { kind: "worker-day", usd: 10 } },
      }),
    ).resolves.toEqual({
      ok: false,
      failure: { kind: "refused", message },
    });
  });

  it("passes the one-Opensteer refusal on in its own plain sentence", () => {
    expect(
      cloudComputerFailure(
        new AccountRequestError({
          code: "conflict",
          status: 409,
          message:
            "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
          reason: "account-opensteer-exists",
        }),
      ),
    ).toEqual({
      kind: "refused",
      message:
        "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
    });
  });

  it("knows before checkout when the Account lists Opensteer on another computer", () => {
    const views = { computers: [{ deploymentId: "dep_cloud" }] } as unknown as Parameters<
      typeof accountOpensteerElsewhere
    >[1];
    expect(accountOpensteerElsewhere([], views)).toBe(false);
    // A Home this computer reaches that the Account does not list is no Opensteer of the Account.
    expect(accountOpensteerElsewhere([{ id: "dep_local", source: "manual" }], views)).toBe(false);
    // Its own Cloud Computer is not another computer.
    expect(accountOpensteerElsewhere([{ id: "dep_cloud", source: "account" }], views)).toBe(false);
    expect(accountOpensteerElsewhere([{ id: "dep_mac", source: "account" }], views)).toBe(true);
    expect(accountOpensteerElsewhere([{ id: "dep_mac", source: "account" }], null)).toBe(true);
  });

  it("reads a failure as signed out, unreachable or the Account's own refusal", () => {
    expect(
      cloudComputerFailure(
        new AccountRequestError({ code: "unauthorized", status: 401, message: "x" }),
      ).kind,
    ).toBe("signed-out");
    expect(
      cloudComputerFailure(new AccountRequestError({ code: null, status: 503, message: "x" })).kind,
    ).toBe("unreachable");
    expect(
      cloudComputerFailure(
        new AccountRequestError({
          code: "conflict",
          status: 409,
          message: "No Cloud Computers are available right now.",
        }),
      ),
    ).toEqual({
      kind: "refused",
      message: "No Cloud Computers are available right now.",
    });
    expect(cloudComputerFailure(new TypeError("fetch failed")).kind).toBe("unreachable");
    expect(cloudComputerFailure(new Error("Opensteer account isn't available yet.")).kind).toBe(
      "unavailable",
    );
  });

  it("has no Account to ask in a build without one", async () => {
    expect(await new AccountCloudComputerClient({ transport: null }).read()).toMatchObject({
      ok: false,
      failure: { kind: "unavailable" },
    });
  });
});

describe("where a Cloud Computer is offered", () => {
  it("tells a Mac Home from a server and from the person's Cloud Computer", () => {
    expect(
      cloudComputerHomeKind({
        exposure: "loopback",
        publicOrigin: "http://127.0.0.1:4310",
        cloudAddresses: [],
      }),
    ).toBe("mac");
    expect(
      cloudComputerHomeKind({
        exposure: "networked",
        publicOrigin: "https://home.example",
        cloudAddresses: [],
      }),
    ).toBe("server");
    expect(
      cloudComputerHomeKind({
        exposure: "networked",
        publicOrigin: "https://k7q2.cloud.opensteer.example/",
        cloudAddresses: ["https://k7q2.cloud.opensteer.example"],
      }),
    ).toBe("cloud");
  });

  it("sends checkout and billing to the Opensteer website", () => {
    expect(cloudComputerWebsite("https://app.opensteer.com", "checkout")).toBe(
      "https://app.opensteer.com/cloud-computer/checkout",
    );
    expect(cloudComputerWebsite("https://app.opensteer.com", "billing")).toBe(
      "https://app.opensteer.com/cloud-computer/billing",
    );
  });

  it("suggests again only two weeks after Not now", () => {
    expect(cloudSuggestionAllowed(null, 0)).toBe(true);
    expect(cloudSuggestionAllowed(1_000, 1_000 + cloudSuggestionQuietMs - 1)).toBe(false);
    expect(cloudSuggestionAllowed(1_000, 1_000 + cloudSuggestionQuietMs)).toBe(true);
  });
});

describe("what the Account reports about a Cloud Computer", () => {
  const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000bb");
  it("shows region, renewal and the Home only when the Account gives them", () => {
    const bare = cloudComputerDetail(
      { id, egress: "assigned", status: "ready", address: "https://a.example" },
      "en-US",
    );
    expect(bare).toMatchObject({
      deploymentId: null,
      region: null,
      renews: null,
      steps: null,
    });
    const full = cloudComputerDetail(
      {
        id,
        egress: "assigned",
        status: "ready",
        address: "https://a.example",
        deploymentId: "dep_00000000-0000-4000-8000-0000000000c1" as never,
        region: { id: "us-central1-a", label: "Council Bluffs, Iowa" } as never,
        renewsAt: "2026-12-20T12:00:00.000Z",
        lastBackupAt: "2026-12-19T12:00:00.000Z",
      },
      "en-US",
    );
    expect(full).toMatchObject({
      deploymentId: "dep_00000000-0000-4000-8000-0000000000c1",
      region: "Council Bluffs, Iowa",
      renews: "Renews Dec 20, 2026",
    });
    // An older Account still sends when it last backed up; nothing shows it.
    expect(full).not.toHaveProperty("lastBackup");
  });

  it("says the day a computer whose billing lapsed is deleted, only when the Account gives it", () => {
    const suspended = {
      id,
      egress: "assigned",
      status: "suspended",
      reason: "Your subscription needs attention.",
      reasonCode: "cloud-computer-billing-problem",
    } as const;
    expect(cloudComputerDetail(suspended, "en-US").lapse).toBeNull();
    expect(
      cloudComputerDetail({ ...suspended, lapseDeletesAt: "2027-01-08T12:00:00.000Z" }, "en-US")
        .lapse,
    ).toBe(
      "Unless the payment is fixed, we can delete the computer, its disks and their copies from Jan 8, 2027. This takes a while. You can’t count on getting anything back. If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.",
    );
  });

  it("says why a computer Opensteer left is off, and until when it waits", () => {
    const left = cloudComputerDetail(
      {
        id,
        egress: "assigned",
        status: "suspended",
        reason: "Opensteer moved to another computer.",
        reasonCode: "cloud-computer-billing-problem",
        canResubscribe: true,
        left: true,
        lapseDeletesAt: "2027-01-08T12:00:00.000Z",
      },
      "en-US",
    );
    expect(left).toMatchObject({ left: true, canResubscribe: true, canResume: false });
    expect(left.status.reason).toBe("Opensteer moved to another computer.");
    expect(left.lapse).toBe(
      "It’s kept until Jan 8, 2027. Restart the subscription before then and Opensteer moves back to it, with whatever browser and files are still on it. After that, we can delete the computer, its disks and their copies. This takes a while. You can’t count on getting anything back. If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.",
    );
  });

  it("shows nothing about a browser for a computer that gets none, and a row for any other", () => {
    const ready = {
      id,
      egress: "pending",
      status: "ready",
      address: "https://k7q2.cloud.opensteer.example",
    } as const;
    expect(cloudComputerDetail({ ...ready, noBrowser: true }).browserIp).toBeNull();
    // An earlier Account says nothing of it.
    expect(cloudComputerDetail(ready).browserIp).toMatchObject({ label: "Not set up yet" });
  });

  it("names extra computers on Suspend unless it is known that there are none", () => {
    const given = { id, egress: "pending", given: true, personalLinux: true } as const;
    const ready = {
      ...given,
      status: "ready",
      address: "https://k7q2.cloud.opensteer.example",
    } as const;
    const workspace = (workerLimit: number, activeWorkers = 0): LinuxWorkspace => ({
      revision: 1,
      state: "running",
      alwaysOn: false,
      keys: [],
      activeWorkers,
      workerLimit,
    });
    const said = (view: Parameters<typeof cloudComputerDetail>[0]) =>
      cloudComputerDetail(view).suspendWarning;
    expect(said({ ...ready, workspace: workspace(0) })).toBe(
      "This stops running work and closes sessions. You can lose unsaved work. Connected agents lose access until you resume.",
    );
    const closed = { ...given, status: "needs_attention", reason: "Agree first." } as const;
    expect(said(closed)).not.toContain("extra computers");
    const { given: _given, ...paid } = closed;
    for (const view of [
      { ...ready, workspace: workspace(2) },
      { ...ready, workspace: workspace(0, 1) },
      ready,
      paid,
      // It ran before and only needs attention now, so nobody knows what it has.
      { ...closed, deploymentId: mockCloudComputerDeploymentId },
      // Its Opensteer was given up for a new one, which takes the id away.
      { ...closed, ranBefore: true as const },
    ])
      expect(said(view)).toContain("erases any extra computers");
  });

  it.each([
    ["had its own browser, which ended with the switch", { ownBrowser: true }],
    ["never had a browser", { noBrowser: true }],
  ] as const)("promises only the files of one that %s", (_, browser) => {
    const left = {
      id,
      egress: "assigned",
      status: "suspended",
      reason: "Opensteer moved to another computer.",
      reasonCode: "cloud-computer-billing-problem",
      left: true,
      ...browser,
      lapseDeletesAt: "2027-01-08T12:00:00.000Z",
    } as const;
    for (const fields of [{ canResubscribe: true }, { given: true, canReturn: true }] as const) {
      const { lapse, browserIp } = cloudComputerDetail({ ...left, ...fields }, "en-US");
      expect(browserIp).toBeNull();
      expect(lapse).toContain("back to it, with whatever files are still on it.");
      expect(lapse).not.toContain("browser");
    }
  });

  it.each([
    ["2027-04-04T00:00:00.000Z", "April 4, 2027 at 00:00 UTC"],
    ["2027-04-04T22:30:00.000Z", "April 4, 2027 at 22:30 UTC"],
    ["2027-04-04T12:59:58.000Z", "April 4, 2027 at 12:59:58 UTC"],
    ["2027-04-04T12:59:58.999Z", "April 4, 2027 at 12:59:58.999 UTC"],
  ])("keeps the Account's UTC deadline for a gift ending at %s", (lapseDeletesAt, until) => {
    const detail = cloudComputerDetail(
      {
        id,
        egress: "assigned",
        status: "suspended",
        reason: "Opensteer ended this Cloud Computer.",
        given: true,
        lapseDeletesAt,
      },
      "en-US",
    );
    expect(detail.lapse).toContain(until);
    expect(detail.lapseDeletesOn).toBe(until);
  });

  it("lets its person resume a given one that Opensteer left, but not one that was taken back", () => {
    const given = {
      id,
      egress: "assigned",
      status: "suspended",
      reason: "Opensteer moved to another computer.",
      reasonCode: "cloud-computer-billing-problem",
      given: true,
      left: true,
      lapseDeletesAt: "2027-01-08T12:00:00.000Z",
    } as const;
    const left = cloudComputerDetail({ ...given, canReturn: true }, "en-US");
    expect(left.canResume).toBe(true);
    expect(left.lapse).toBe(
      "Resume is only available during free use. If you resume, Opensteer can move back to it, with whatever browser and files are still on it. You can ask for your files until January 8, 2027 at 12:00 UTC. After that, we can delete the computer, its disks and their copies. This takes a while.",
    );
    // An operator holds it, or an earlier Account doesn't know how.
    const held = cloudComputerDetail(given, "en-US");
    expect(held.canResume).toBe(false);
    expect(held.lapse).not.toContain("Resume");
    const { left: _, ...ended } = given;
    expect(cloudComputerDetail(ended, "en-US").canResume).toBe(false);
    expect(cloudComputerDetail(ended, "en-US").lapse).toBe(
      "It’s kept until January 8, 2027 at 12:00 UTC. After that, we can delete the computer, its disks and their copies. This takes a while.",
    );
  });

  it("shows the real setup steps, or nothing more than the honest one when there are none", () => {
    expect(cloudComputerDetail({ id, egress: "pending", status: "preparing" }).steps).toBeNull();
    expect(
      cloudComputerDetail({ id, egress: "pending", status: "preparing", steps: [] }).steps,
    ).toBeNull();
    expect(
      cloudComputerDetail({
        id,
        egress: "pending",
        status: "preparing",
        steps: [
          { id: "payment", state: "done" },
          { id: "machine", state: "failed" },
          { id: "opensteer", state: "pending" },
          { id: "claim", state: "pending" },
        ],
      }).steps,
    ).toEqual([
      { id: "payment", label: "Payment confirmed", state: "done" },
      { id: "machine", label: "Setting up your computer", state: "failed" },
      { id: "opensteer", label: "Starting Opensteer", state: "pending" },
      { id: "claim", label: "Adding it to your account", state: "pending" },
    ]);
  });

  it("words a status by its reason code, falling back to the Account's sentence", () => {
    expect(
      cloudComputerDetail({
        id,
        egress: "assigned",
        status: "suspended",
        reason: "You suspended this Cloud Computer.",
        reasonCode: "cloud-computer-owner-suspended",
      }).status.reason,
    ).toBe("You suspended this Cloud Computer.");
    expect(
      cloudComputerDetail({
        id,
        egress: "assigned",
        status: "suspended",
        reason: "Paused by Opensteer for a disk check.",
        reasonCode: "cloud-computer-operator-suspended",
      }).status.reason,
    ).toBe("Paused by Opensteer for a disk check.");
    expect(
      cloudComputerDetail({ id, egress: "assigned", status: "suspended", reason: "Older Account." })
        .status.reason,
    ).toBe("Older Account.");
  });

  it("says a Home that went silent isn’t responding, not that something is wrong with it", () => {
    const silent = {
      id,
      egress: "assigned",
      status: "ready",
      address: "https://home.example.test",
      silent: true,
    } as const;
    expect(cloudComputerDetail(silent)).toMatchObject({
      canSuspend: true,
      canDelete: true,
      status: {
        label: "Not responding",
        reason:
          "Your computer isn’t answering. If it isn’t back in a few minutes, write to us at tim@opensteer.com. We answer as soon as we can; at night that can be the next morning.",
      },
      steps: null,
    });
  });

  it("shows the Account's reason while the whole Cloud Computer rests", () => {
    const reason =
      "This Cloud Computer has used more than twice today's 30 GB of traffic, so all of it rests until 2027-01-08 00:00 UTC.";
    expect(
      cloudComputerDetail({ id, status: "suspended", egress: "pending", reason }).status.reason,
    ).toContain("your time (2027-01-08 00:00 UTC).");
  });

  it.each([
    ["Asia/Kolkata", "en-GB", "2027-01-08", "8 Jan 2027, 05:30"],
    ["America/New_York", "en-US-u-hc-h23", "2027-01-08", "Jan 7, 2027, 19:00"],
    ["America/New_York", "en-US", "2027-03-14", "Mar 13, 2027, 7:00 PM"],
    ["America/New_York", "en-US", "2027-03-15", "Mar 14, 2027, 8:00 PM"],
    ["Europe/Berlin", "en-GB", "2027-03-28", "28 Mar 2027, 01:00"],
    ["Europe/Berlin", "en-GB", "2027-03-29", "29 Mar 2027, 02:00"],
    ["America/New_York", "en-US", "2027-11-07", "Nov 6, 2027, 8:00 PM"],
    ["America/New_York", "en-US", "2027-11-08", "Nov 7, 2027, 7:00 PM"],
  ])("shows the local day of the reset in %s (%s, %s)", (timeZone, locale, day, local) => {
    const Formatter = Intl.DateTimeFormat;
    const zone = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locales, options) {
      return new Formatter(locales, { ...options, timeZone });
    });
    try {
      const reason = `This computer rests until ${day} 00:00 UTC. What was running has stopped.`;
      const detail = cloudComputerDetail(
        { id, status: "suspended", egress: "pending", reason },
        locale,
      );
      expect(detail.status.reason).toBe(
        `This computer rests until ${local} your time (${day} 00:00 UTC). What was running has stopped.`,
      );
    } finally {
      zone.mockRestore();
    }
  });

  it.each([
    "This computer rests until midnight UTC.",
    "This computer rests until 2027-02-30 00:00 UTC.",
    "This computer rests until 2027-01-08 00:00:00 UTC.",
    "This computer rests until 2027-01-08 00:00 UTC+1.",
    "We last measured traffic on 2027-01-08 00:00 UTC.",
  ])("keeps other Account wording intact (%s)", (reason) => {
    expect(
      cloudComputerDetail({ id, status: "suspended", egress: "pending", reason }).status.reason,
    ).toBe(reason);
  });

  it("offers neither suspend nor delete while a deletion waits on the payment provider", () => {
    const pending = cloudComputerDetail({
      id,
      egress: "assigned",
      status: "needs_attention",
      reason: "Deletion is waiting for Stripe cancellation.",
      reasonCode: "cloud-computer-deletion-pending",
    });
    expect(pending).toMatchObject({ canSuspend: false, canResume: false, canDelete: false });
    expect(pending.status.reason).toBe(
      "Deleting. Your computer and its disks go first. Some copies are removed by hand within a few days.",
    );
  });

  it("words a refusal by its reason code, with the one thing to do next", () => {
    expect(
      cloudComputerFailure(
        new AccountRequestError({
          code: "conflict",
          status: 409,
          message: "This Account already has a checkout in progress",
          reason: "cloud-computer-checkout-in-progress",
        }),
      ).message,
    ).toMatch(/^You already started a checkout\. Finish the checkout/u);
    expect(
      cloudComputerFailure(
        new AccountRequestError({
          code: "unavailable",
          status: 409,
          message: "Your subscription ended.",
          reason: "cloud-computer-billing-problem",
        }),
      ).message,
    ).toBe(
      "Your subscription ended. Fix the payment in Manage billing. After 30 days unpaid, we can delete the computer, its disks and their copies. This takes a while. You can’t count on getting anything back. If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.",
    );
  });
});

describe("checkout connection loss", () => {
  it("keeps watching checkout through a lost connection and stops on turning back", async () => {
    const account = new MockCloudComputerAccount("none");
    const { store, stop, schedule } = await started(account);
    const read = vi.spyOn(account, "read");
    read.mockRejectedValueOnce(new TypeError("offline"));
    store.checkoutOpened();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("failed"));
    expect(schedule.pending).toHaveLength(1);
    await schedule.fire();
    await vi.waitFor(() =>
      expect(store.getSnapshot().screen).toMatchObject({ kind: "offer", waiting: true }),
    );
    read.mockRejectedValueOnce(new TypeError("offline"));
    await schedule.fire();
    await vi.waitFor(() => expect(store.getSnapshot().screen.kind).toBe("failed"));
    store.stopFollowingCheckout();
    expect(schedule.pending).toHaveLength(0);
    stop();
  });
});
