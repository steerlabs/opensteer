import {
  accountCloudComputerWorkspacePath,
  accountCloudComputerPath,
  accountCloudComputersPath,
  cloudComputerDeleteConfirmation,
  cloudComputerReadinessDeadline,
  managedWorkspaceWakePath,
  managedWorkspaceStatusPath,
  workspacePowerHeader,
  workspaceStartsAnewHeader,
  CloudComputerIdSchema,
  type CloudComputerId,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { expect, it, vi } from "vitest";
import { ControlPlaneError } from "../server/errors.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
const authorize = { revision: 0, change: { kind: "authorize", publicKey } };

integration("Account without a workspace provider", () => {
  const f = cloudComputerFixture({ withoutProvider: true });
  it("leaves the wake and owner workspace routes unregistered", async () => {
    const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");
    expect(f.cloud.offer).toBeNull();
    for (const url of [
      managedWorkspaceWakePath(id),
      managedWorkspaceStatusPath(id),
      accountCloudComputerWorkspacePath(id),
    ]) {
      expect((await f.http({ method: "POST", url, payload: {} })).statusCode).toBe(404);
    }
  });
});

integration("optional Linux workspaces", () => {
  const state: LinuxWorkspace = {
    state: "available",
    revision: 0,
    alwaysOn: false,
    keys: [],
    activeWorkers: 0,
    workerLimit: 4,
  };
  const change = vi.fn<WorkspaceProvider["change"]>(async () => {});
  const views = vi.fn(
    async (ids: readonly CloudComputerId[]) => new Map(ids.map((id) => [id, state])),
  );
  const wake = vi.fn<NonNullable<WorkspaceProvider["wake"]>>(async () => {});
  const f = cloudComputerFixture({ workspaces: { change, views, wake } });
  const {
    buy,
    requestAs,
    cloud,
    report,
    bootable,
    complete,
    fakeHome,
    getDesired,
    createAccount,
    database,
  } = f;
  async function ready() {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const boot = await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = fakeHome({ hostname: computer.hostname, boot });
    expect(await home.claim()).toBe(true);
    return { account, id, boot, computer, path: accountCloudComputerWorkspacePath(id) };
  }
  it("publishes the capability only after a claim and refuses other owners and malformed keys", async () => {
    change.mockClear();
    const { account, id, path } = await ready();
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      status: "ready",
      workspace: state,
    });
    views.mockResolvedValueOnce(new Map([[id, { ...state, device: "available", autoWake: true }]]));
    expect(
      (await requestAs(account, "GET", accountCloudComputerPath(id))).json().workspace,
    ).toEqual(state);
    expect(
      (await requestAs(account, "POST", path, { revision: 0, change: { kind: "connect" } }))
        .statusCode,
    ).toBe(409);
    expect((await requestAs(await createAccount(), "POST", path, authorize)).statusCode).toBe(404);
    for (const bad of [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      publicKey + "\n" + publicKey,
      "command=x " + publicKey,
      "",
      publicKey.slice(0, -1),
    ]) {
      expect(
        (
          await requestAs(account, "POST", path, {
            ...authorize,
            change: { kind: "authorize", publicKey: bad },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(change).not.toHaveBeenCalled();
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(200);
    expect(change).toHaveBeenCalledExactlyOnceWith(expect.anything(), id, authorize);
    await cloud.mutate(id, "suspend");
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(409);
    expect(change).toHaveBeenCalledTimes(1);
  });
  it("lists the account's Cloud Computers in its directory without asking the workspace provider", async () => {
    const { account, id } = await ready();
    views.mockClear();
    const directory = await requestAs(account, "GET", "/v1/account/deployments");
    expect(directory.statusCode, directory.body).toBe(200);
    const [listed, ...rest] = (directory.json() as { cloudComputers: unknown[] }).cloudComputers;
    expect(rest).toEqual([]);
    expect(listed).toMatchObject({ id, status: "ready" });
    expect(listed).not.toHaveProperty("workspace");
    expect(views).not.toHaveBeenCalled();
    // Its own page still shows the workspace.
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      workspace: state,
    });
    await cloud.mutate(id, "suspend");
    const suspended = await requestAs(account, "GET", "/v1/account/deployments");
    expect((suspended.json() as { cloudComputers: unknown[] }).cloudComputers).toMatchObject([
      { id, status: "suspended" },
    ]);
  });

  it("asks a recovering Home to retry a wake without admitting it before readiness", async () => {
    const { id, account, path, boot, computer } = await ready();
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(200);
    const { clientId, clientSecret } = boot.managedHome!.oidc;
    const requestId = "5f486a40-b9c0-4423-a772-67b2573179c4";
    const request = (generation = computer.generation, url = managedWorkspaceWakePath(id)) =>
      f.http({
        method: "POST",
        url,
        headers: {
          authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        },
        payload: {
          authority: { ...f.identity, canonicalOrigin: "https://" + computer.hostname },
          generation,
          requestId,
        },
      });

    const current = (await getDesired(id))!;
    expect((await report(current, { phase: "booting" })).json()).toEqual({ recorded: true });
    expect((await request(computer.generation + 1)).statusCode).toBe(403);
    expect((await request()).statusCode).toBe(503);
    const attempt = (await getDesired(id))!;
    const deadline = await report(attempt, {
      phase: "failed",
      lastError: cloudComputerReadinessDeadline,
      judgedReadinessStartedAt: attempt.readinessStartedAt,
    });
    expect(deadline.json()).toEqual({ recorded: true });
    expect((await request()).statusCode).toBe(503);
    expect(wake).not.toHaveBeenCalled();
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const status = managedWorkspaceStatusPath(id);
    expect((await request(computer.generation + 1, status)).statusCode).toBe(403);
    for (const power of ["running", "starting", "stopped", "failed"] as const) {
      views.mockResolvedValueOnce(new Map([[id, { ...state, state: power }]]));
      const result = await request(computer.generation, status);
      expect(result.statusCode).toBe(204);
      expect(result.headers[workspacePowerHeader]).toBe(
        power === "running" || power === "starting" ? power : undefined,
      );
      expect(result.body).toBe("");
    }
    expect(wake).not.toHaveBeenCalled();
    const accepted = await request();
    expect(accepted.statusCode).toBe(204);
    expect(accepted.headers).not.toHaveProperty(workspaceStartsAnewHeader);
    expect(wake).toHaveBeenCalledExactlyOnceWith(expect.anything(), id, requestId);
    // Asked again: its memory could not be woken.
    views.mockResolvedValueOnce(
      new Map([[id, { ...state, state: "starting" as const, startsAnew: true as const }]]),
    );
    const anew = await request();
    expect(anew.statusCode).toBe(204);
    expect(anew.headers[workspaceStartsAnewHeader]).toBe("1");

    // Only a confirmed rest, never a warning or an unrelated refusal, is a deadline for Home.
    const header = "x-opensteer-workspace-traffic-rest-until";
    const until = new Date(f.now.getTime() + 60_000).toISOString();
    const warning = {
      ...state,
      trafficNotice: "This computer rests.",
      trafficToday: { gb: 30, limitGb: 30, until },
    };
    const resting = {
      ...warning,
      state: "stopped",
      trafficToday: { ...warning.trafficToday, rest: "project" },
    } as const;
    views
      .mockResolvedValueOnce(new Map([[id, warning]]))
      .mockResolvedValueOnce(new Map([[id, resting]]));
    expect((await request(computer.generation, status)).headers[header]).toBeUndefined();
    expect((await request(computer.generation, status)).headers[header]).toBe(until);
    wake.mockRejectedValueOnce(new ControlPlaneError("unavailable", "Please wait."));
    views.mockResolvedValueOnce(new Map([[id, resting]]));
    const refused = await request();
    expect(refused.statusCode).toBe(503);
    expect(refused.headers[header]).toBe(until);
    expect(refused.json().error).toMatchObject({ code: "unavailable", message: "Please wait." });
    expect((await request(computer.generation + 1, status)).headers[header]).toBeUndefined();
  });
  it("passes daily limits from the provider to the owner's workspace and explains a refused change", async () => {
    const { id, account, path } = await ready();
    const workspace: LinuxWorkspace = {
      ...state,
      state: "stopped",
      trafficNotice: "This computer rests until 2027-01-08 00:00 UTC.",
      trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
      workerDayMostUsd: 5,
    };
    views.mockResolvedValueOnce(new Map([[id, workspace]]));
    const detail = await requestAs(account, "GET", accountCloudComputerPath(id));
    const { workerDayMostUsd: _cost, ...included } = workspace;
    expect(detail.json().workspace).toEqual(included);
    await database
      .updateTable("cloudComputers")
      .set({ computerPlan: null })
      .where("id", "=", id)
      .execute();
    views.mockResolvedValueOnce(new Map([[id, workspace]]));
    expect(
      (await requestAs(account, "GET", accountCloudComputerPath(id))).json().workspace,
    ).toEqual(workspace);
    const message = "Extra computers can cost up to $5 a day here. Choose that or less.";
    change.mockRejectedValueOnce(new ControlPlaneError("conflict", message));
    const response = await requestAs(account, "POST", path, {
      revision: workspace.revision,
      change: { kind: "worker-day", usd: 10 },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toBe(message);
  });

  it("forwards worker changes only for the owner and exposes the provider’s worker list", async () => {
    const { id, account, path } = await ready();
    const workerId = crypto.randomUUID();
    const running: LinuxWorkspace = {
      ...state,
      state: "running",
      revision: 1,
      activeWorkers: 1,
      workerAccess: { revision: 2, limit: 1 },
      workers: [{ id: workerId, startedAt: f.now.toISOString(), state: "running" }],
    };
    views.mockResolvedValueOnce(new Map([[id, running]]));
    const detail = await requestAs(account, "GET", accountCloudComputerPath(id));
    expect(detail.json().workspace).toEqual(running);
    const stranger = await createAccount();
    for (const action of [
      { kind: "allow-workers", accessRevision: 2, limit: 1, durationHours: 8 },
      { kind: "stop-worker", accessRevision: 2, workerId },
      { kind: "stop-workers", accessRevision: 2 },
    ]) {
      change.mockClear();
      const request = { revision: 1, change: action };
      expect((await requestAs(stranger, "POST", path, request)).statusCode).toBe(404);
      expect((await requestAs(account, "POST", path, request)).statusCode).toBe(200);
      expect(change).toHaveBeenCalledExactlyOnceWith(expect.anything(), id, request);
    }
  });
  it("does not allocate for an unclaimed Home or after a rolled-back request", async () => {
    change.mockClear();
    const { id, account } = await buy();
    expect(
      (await requestAs(account, "POST", accountCloudComputerWorkspacePath(id), authorize))
        .statusCode,
    ).toBe(409);
    expect(change).not.toHaveBeenCalled();
    const row = await database
      .selectFrom("cloudComputers")
      .select("workspaceAllocated")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.workspaceAllocated).toBe(false);
  });
  it("keeps owner reads available and limits redacted warnings when workspace views fail", async () => {
    const { id, account } = await ready();
    const path = accountCloudComputerPath(id);
    views.mockClear();
    expect((await requestAs(await createAccount(), "GET", path)).statusCode).toBe(404);
    expect(views).not.toHaveBeenCalled();
    // The fixture shares a store across tests. Start in a fresh warning window.
    f.now = new Date(f.now.getTime() + 60_000);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // An absent capability is normal, including on an older provider.
      views.mockResolvedValueOnce(new Map());
      const base = (await requestAs(account, "GET", path)).json();
      expect(base).toMatchObject({ id, status: "ready" });
      expect(base).not.toHaveProperty("workspace");
      expect(warning).not.toHaveBeenCalled();

      views.mockRejectedValueOnce(new Error("private provider details"));
      const listed = await requestAs(account, "GET", accountCloudComputersPath);
      expect(listed.statusCode).toBe(200);
      expect(listed.json().computers).toEqual([base]);
      views.mockResolvedValueOnce(new Map([[id, { ...state, keys: ["private malformed key"] }]]));
      const detail = await requestAs(account, "GET", path);
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toEqual(base);
      const event = "account.cloud_computer.workspace_view_unavailable";
      expect(warning.mock.calls).toEqual([[event]]);

      // Warnings are throttled, but the next read can still recover immediately.
      expect((await requestAs(account, "GET", path)).json()).toEqual({ ...base, workspace: state });
      f.now = new Date(f.now.getTime() + 60_000);
      await f.heard(base.deploymentId);
      views.mockImplementationOnce(() => {
        throw new Error("private provider details");
      });
      expect((await requestAs(account, "GET", path)).json()).toEqual(base);
      expect(warning.mock.calls).toEqual([[event], [event]]);
    } finally {
      warning.mockRestore();
    }
  });
  it("never confirms a rejected change or a change whose result cannot be read", async () => {
    const { id, account, path } = await ready();
    async function allocated() {
      const row = await database
        .selectFrom("cloudComputers")
        .select("workspaceAllocated")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      return row.workspaceAllocated;
    }
    views.mockClear();
    change.mockRejectedValueOnce(new ControlPlaneError("forbidden", "Change denied"));
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(403);
    expect(views).not.toHaveBeenCalled();
    expect(await allocated()).toBe(false);

    views.mockRejectedValueOnce(new Error("private provider details"));
    const changed = await requestAs(account, "POST", path, authorize);
    expect(changed.statusCode).toBe(503);
    expect(changed.body).not.toContain("private provider details");
    // The write committed before the refresh. Erasure must still wait for the workspace.
    expect(await allocated()).toBe(true);
    views.mockResolvedValueOnce(new Map([[id, { ...state, workerLimit: -1 }]]));
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(503);
  });
  it("waits for erasure of the workspace before claiming deletion", async () => {
    const { account, id, path } = await ready();
    expect((await requestAs(account, "POST", path, authorize)).statusCode).toBe(200);
    expect(
      (
        await requestAs(account, "DELETE", accountCloudComputerPath(id), {
          confirmation: cloudComputerDeleteConfirmation(id),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await report((await getDesired(id))!, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    await cloud.reconcileBackupErasure(vi.fn());
    const status = () =>
      database
        .selectFrom("cloudComputers")
        .select(["tombstonedAt", "backupsUnreadableAt", "workspaceAllocated"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    expect(await status()).toEqual({
      workspaceAllocated: true,
      tombstonedAt: null,
      backupsUnreadableAt: null,
    });
    await database
      .updateTable("cloudComputers")
      .set({ workspaceAllocated: false })
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await cloud.reconcileBackupErasure(vi.fn());
    expect((await status()).backupsUnreadableAt).not.toBeNull();
  });
});
