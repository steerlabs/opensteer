import { computerAppApprovalChangedReason } from "@opensteer/integration-core/computer-app-setup";
import { describe, expect, it, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import type { IntegrationPlatformStore } from "@opensteer/database";
import { DeviceIdSchema, createId, type RunnerId, type UserId } from "@opensteer/core";
import { deviceDefinitions as integrationDefinitions } from "@opensteer/integration-catalog/devices";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import {
  createIntegrationId,
  type DeviceComputerAppSetupRequest as ComputerAppSetupRequest,
} from "@opensteer/integration-core";
import type { DeviceComputerOption } from "./device-computer-gateway.js";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import {
  ComputerAppApprovalService,
  type ComputerUseApprovalGateway,
} from "./computer-app-approval-service.js";

const ownerUserId = "usr_00000000-0000-4000-8000-000000000001" as UserId;
const runnerId = "rnr_00000000-0000-4000-8000-000000000002" as RunnerId;
const deviceId = DeviceIdSchema.parse(runnerId);
const app = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
const request: ComputerAppSetupRequest = {
  id: "00000000-0000-4000-8000-000000000003",
  deviceId,
  ownerUserId,
  deploymentId:
    "dep_00000000-0000-4000-8000-000000000004" as ComputerAppSetupRequest["deploymentId"],
  kind: "app",
  app,
  definitionId: "macos-app",
  definitionDigest: "definition",
  access: "read",
  policyAppApproval: null,
  server: null,
  reason: null,
  threadId: null,
  threadTitle: null,

  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const serverRequest: ComputerAppSetupRequest = {
  ...request,
  access: "read-write",
  app: null,
  kind: "server",
  server: {
    installationTitle: "Notes plugin",
    launch: { args: [], command: "node", cwd: "/plugin", env: {}, type: "stdio" },
    name: "notes",
    serverId: createIntegrationId("server"),
  },
};
function fixture(pending = request, compatibilityReason: string | null = null) {
  const store = {
    connections: { assertOwner: vi.fn(async () => undefined) },
    requireDeviceSelfRunnerId: vi.fn(async () => runnerId),
    getDeviceSelfRunnerId: vi.fn(async () => runnerId),
    requireSelfDeviceId: vi.fn(async () => deviceId),
    computerAppRunner: vi.fn(async () => null),
    requestDeviceComputerAppSetup: vi.fn(),
    requestDeviceComputerAppAccess: vi.fn(),
    getDeviceComputerUsePolicy: vi.fn(async () => ({ appApproval: "ask" })),
    getDeviceComputerAppSetupRequest: vi.fn(async () => pending),
    listInstallations: vi.fn(async () => []),
    setDeviceComputerConnection: vi.fn(),
    setDeviceComputerUsePolicy: vi.fn(),
    cancelDeviceComputerAppSetup: vi.fn(async () => ({ requestEvents: [] })),
    requests: { declineComputerAppAccessRequest: vi.fn(async () => ({ events: [], request: {} })) },
  };
  const computerUse = {
    eligibleInventory: vi.fn(
      async (): Promise<{
        machines: readonly DeviceComputerOption[];
        phones: readonly DeviceComputerOption[];
      }> => ({ machines: [], phones: [] }),
    ),
    eligibleMachines: vi.fn(async () => [{ deviceId, definitionId: "macos-app" }]),
    resolveApp: vi.fn(async () => ({
      identity: app,
      allowed: true,
      path: "/System/Applications/Notes.app",
      risk: "standard",
      reason: null as string | null,
      running: false,
    })),
  };
  const admission = vi.fn(async <T>(_runner: RunnerId, work: () => Promise<T>): Promise<T> =>
    work(),
  );
  const install = vi.fn(async () => undefined);
  const changed = vi.fn();
  const computerApps = {
    withAdmission: admission,
    compatibilityReason: () => compatibilityReason,
    attached: () => true,
    requireAgentAccess: vi.fn(async (..._args: unknown[]): Promise<void> => undefined),
  };
  const service = new ComputerAppApprovalService({
    computerApps: computerApps as never,
    computerUse: computerUse as unknown as ComputerUseApprovalGateway,
    definitions: integrationDefinitions,
    installCatalogDefinition: install,
    listCallableTools: vi.fn(async () => []),
    listConnections: vi.fn(async () => []),
    onConnectionsChanged: changed,
    store: store as unknown as IntegrationPlatformStore,
  });
  return { service, store, computerUse, computerApps, admission, install, changed };
}
const answer = {
  setupRequestId: request.id,
  actorUserId: ownerUserId,
  requestId: "answer",
  decision: "allow" as const,
  authorize: async () => undefined,
};

describe("owner-session computer app approvals", () => {
  it("finishes all policy transactions before returning a device inventory failure", async () => {
    const { service, store, computerUse } = fixture();
    const mac = {
      definitionId: "macos-app",
      name: "Studio Mac",
      state: "ready",
      ready: true,
    } as const;
    computerUse.eligibleInventory.mockResolvedValue({
      machines: [
        { ...mac, deviceId },
        { ...mac, deviceId: DeviceIdSchema.parse(createId("device")) },
      ],
      phones: [],
    });
    const refusal = new Error("Computer removed");
    const pending = Promise.withResolvers<void>();
    const order: string[] = [];
    const facts = vi
      .fn()
      .mockRejectedValueOnce(refusal)
      .mockImplementationOnce(async () => {
        await pending.promise;
        order.push("policy settled");
        return { appApproval: "ask", revision: 1, accessPolicy: {} };
      });
    Object.assign(store, { deviceComputerUseFacts: facts });
    const inventory = service.computerUseInventory(ownerUserId).catch((error: unknown) => {
      order.push("inventory returned");
      return error;
    });
    await setImmediate();
    pending.resolve();
    expect(await inventory).toBe(refusal);
    expect(facts).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["policy settled", "inventory returned"]);
  });

  it("asks a switched-off Mac nothing about an app a task names", async () => {
    const { service, computerUse, computerApps } = fixture();
    computerApps.requireAgentAccess.mockRejectedValue(
      new DeviceAccessRefusal("device-access-off", deviceId, "apps", "Work Mac", false),
    );
    await expect(
      service.requestComputerAppAccess({
        deviceId,
        access: "read",
        app: "Secret App",
        reason: "Look",
        ownerUserId,
        originatingRunId: createId("run"),
        threadId: createId("thread"),
      }),
    ).rejects.toMatchObject({ reason: "device-access-off" });
    // Whether that app is installed there never left the Mac.
    expect(computerUse.resolveApp).not.toHaveBeenCalled();
  });

  it("requests the iPhone Device's display definition and retains its name in the owner's decision", async () => {
    const { service, store, computerUse } = fixture();
    const phoneId = DeviceIdSchema.parse(createId("device"));
    computerUse.eligibleInventory.mockResolvedValue({
      machines: [],
      phones: [
        {
          deviceId: phoneId,
          definitionId: "iphone-screen",
          name: "Travel iPhone",
          ready: true,
          state: "ready",
        },
      ],
    });
    Object.assign(computerUse, { threadTitle: async () => "Travel" });
    store.requestDeviceComputerAppAccess.mockResolvedValue({
      kind: "computer",
      request: { id: "pending-phone" },
      replayed: false,
      requestEvents: [],
    });
    const result = await service.requestComputerAppAccess({
      deviceId: phoneId,
      access: "read",
      app: null,
      reason: "Read the map",
      ownerUserId,
      originatingRunId: createId("run"),
      threadId: createId("thread"),
    });
    expect(result).toEqual({
      status: "pending",
      request: { id: "pending-phone" },
      replayed: false,
    });
    expect(store.requestDeviceComputerAppAccess).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: phoneId, definitionId: "iphone-screen", app: null }),
    );
    expect(computerUse.resolveApp).not.toHaveBeenCalled();
  });
  it.each(["android-phone", "iphone-screen"] as const)(
    "requires owner-any-client approval for %s, without a Mac helper setup",
    async (definitionId) => {
      const { service, store } = fixture();
      await expect(
        service.requestComputerAppSetup({
          kind: "app",
          definitionId,
          app: null,
          access: "read",
          deviceId,
          actorUserId: ownerUserId,
        }),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: "Allow phone access from any Opensteer app.",
      });
      expect(store.requestDeviceComputerAppSetup).not.toHaveBeenCalled();
    },
  );
  it("refuses setup on an incompatible computer before creating an approval", async () => {
    const { service, store, admission } = fixture(request, "Update Opensteer on this computer.");
    await expect(
      service.requestComputerAppSetup({
        kind: "app",
        definitionId: "apple-calendar",
        app: null,
        access: "read",
        deviceId,
        actorUserId: ownerUserId,
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "Update Opensteer on this computer." });
    expect(admission).toHaveBeenCalledOnce();
    expect(store.requestDeviceComputerAppSetup).not.toHaveBeenCalled();
  });
  it("passes the authenticated session through owner denial and task decline", async () => {
    const { service, store } = fixture();
    await service.respondComputerAppSetup({
      ...answer,
      decision: "deny",
      settlementSessionId: "session",
    });
    expect(store.cancelDeviceComputerAppSetup).toHaveBeenCalledWith({
      requestId: request.id,
      ownerUserId,
      settlementSessionId: "session",
    });
    await service.declineComputerAppAccess({
      requestId: "req_task" as import("@opensteer/core").RequestId,
      expectedRevision: "7",
      resolvedBy: ownerUserId,
      settlementSessionId: "session",
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(store.requests.declineComputerAppAccessRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        settlementSessionId: "session",
        actorUserId: ownerUserId,
        expectedRevision: "7",
      }),
    );
  });
  it.each(["allow", "deny"] as const)(
    "refuses an old MCP launch review submitted with %s",
    async (decision) => {
      const { service, store } = fixture(serverRequest);
      await expect(service.respondComputerAppSetup({ ...answer, decision })).rejects.toMatchObject({
        code: "conflict",
        reason: computerAppApprovalChangedReason,
      });
      // Nothing is settled for it: the review is neither granted nor cancelled.
      expect(store.setDeviceComputerConnection).not.toHaveBeenCalled();
      expect(store.cancelDeviceComputerAppSetup).not.toHaveBeenCalled();
    },
  );
  it("never turns on automatic approval for a Windows or Linux computer", async () => {
    // There acting takes the person's own pointer, so "any app" would widen one approval
    // to the whole desktop without asking.
    for (const platform of ["win32", "linux"] as const) {
      const { service, store, computerUse } = fixture({
        ...request,
        kind: "policy",
        app: null,
        policyAppApproval: "automatic",
      });
      computerUse.eligibleMachines.mockResolvedValue([
        { deviceId, definitionId: "macos-app", platform } as never,
      ]);
      await expect(service.respondComputerAppSetup(answer)).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringContaining("Automatic approval is only for apps on a Mac."),
      });
      await expect(
        service.requestComputerAppSetup({
          deviceId,
          actorUserId: ownerUserId,
          kind: "policy",
          policyAppApproval: "automatic",
        } as never),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(store.setDeviceComputerUsePolicy).not.toHaveBeenCalled();
    }
  });
  it("passes the owner session into the automatic-policy transaction", async () => {
    const { service, store } = fixture({
      ...request,
      kind: "policy",
      app: null,
      policyAppApproval: "automatic",
    });
    store.listInstallations.mockResolvedValue([
      {
        status: "active",
        provenance: {
          definitionId: "macos-app",
          definitionDigest: integrationDefinitionDigest(
            integrationDefinitions.find(({ id }) => id === "macos-app")!,
          ),
        },
      },
    ] as never);
    await service.respondComputerAppSetup({ ...answer, settlementSessionId: "session" });
    expect(store.setDeviceComputerUsePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ settlementSessionId: "session", ownerUserId }),
    );
  });
  it("keeps the approving session on the first catalog installation", async () => {
    const { service, install } = fixture({
      ...request,
      kind: "policy",
      app: null,
      policyAppApproval: "automatic",
    });
    await service.respondComputerAppSetup({
      ...answer,
      settlementSessionId: "session",
    });
    expect(install).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: ownerUserId, settlementSessionId: "session" }),
    );
  });
  it("verifies the current owner's app through the target helper", async () => {
    const { service, computerUse } = fixture();
    const review = await service.reviewComputerAppSetup({
      setupRequestId: request.id,
      ownerUserId,
    });
    expect(review.app?.path).toBe("/System/Applications/Notes.app");
    expect(review.name).toBe(app.displayName);
    expect(computerUse.resolveApp).toHaveBeenCalledWith({ app: app.bundleId, deviceId });
  });
  it("lists a Mac's installed apps when the request names its Runner, as every client does", async () => {
    const { service, computerUse } = fixture();
    const listed = { apps: [], total: 0 };
    const installedApps = vi.fn(async () => listed);
    Object.assign(computerUse, { installedApps });
    // The route's input: the Runner, and the listing's own parameters.
    await expect(
      service.installedComputerApps({
        actorUserId: ownerUserId,
        icons: true,
        limit: 20,
        offset: 0,
        query: "Notes",
        runnerId,
      }),
    ).resolves.toEqual(listed);
    expect(installedApps).toHaveBeenCalledWith(
      deviceId,
      ownerUserId,
      { icons: true, limit: 20, offset: 0, query: "Notes" },
      undefined,
      undefined,
    );
  });

  it("allows the owner's installed app listing while UI control is locked", async () => {
    const { service, computerUse } = fixture();
    const installedApps = vi.fn(async () => ({ apps: [], total: 0 }));
    Object.assign(computerUse, { installedApps });
    const machine = {
      name: "Studio",
      deviceId,
      definitionId: "macos-app" as const,
      ready: false,
      state: "unavailable" as const,
    };
    const input = { actorUserId: ownerUserId, runnerId };
    await service.installedComputerApps(input, [machine]);
    expect(installedApps).not.toHaveBeenCalled();
    await service.installedComputerApps(input, [{ ...machine, macSession: "locked" }]);
    expect(installedApps).toHaveBeenCalledTimes(1);
  });

  it("names an app that has no Mac identity by its catalog title, not its id", async () => {
    const { service } = fixture({ ...request, app: null, definitionId: "iphone-location" });
    const review = await service.reviewComputerAppSetup({
      setupRequestId: request.id,
      ownerUserId,
    });
    expect(review.name).toBe(
      integrationDefinitions.find(({ id }) => id === "iphone-location")!.name,
    );
    expect(review.name).not.toBe("iphone-location");
  });
  it("never consults the helper for a non-owner", async () => {
    const { service, store, computerUse } = fixture();
    store.getDeviceComputerUsePolicy.mockRejectedValue(new Error("Only this computer’s owner"));
    await expect(
      service.reviewComputerAppSetup({ setupRequestId: request.id, ownerUserId }),
    ).rejects.toThrow("owner");
    expect(computerUse.resolveApp).not.toHaveBeenCalled();
  });
  it("leaves approval pending when the helper cannot verify it", async () => {
    const { service, computerUse, store } = fixture();
    computerUse.resolveApp.mockRejectedValue(new Error("offline"));
    await expect(service.respondComputerAppSetup(answer)).rejects.toThrow("verify");
    expect(store.setDeviceComputerConnection).not.toHaveBeenCalled();
  });
  it("refuses changed identities and denied apps before allowing", async () => {
    const { service, computerUse, store } = fixture();
    computerUse.resolveApp.mockResolvedValueOnce({
      identity: { ...app, teamId: "OTHERTEAM1" },
      allowed: true,
      path: "/tmp/Notes.app",
      risk: "standard",
      reason: null,
      running: false,
    });
    await expect(service.respondComputerAppSetup(answer)).rejects.toThrow("changed");
    computerUse.resolveApp.mockResolvedValueOnce({
      identity: app,
      allowed: false,
      path: "/System/Applications/Notes.app",
      risk: "standard",
      reason: "This app is denied",
      running: false,
    });
    await expect(service.respondComputerAppSetup(answer)).rejects.toThrow("denied");
    expect(store.setDeviceComputerConnection).not.toHaveBeenCalled();
  });
  it("refuses first installation from another personal owner", async () => {
    const { service, install, store } = fixture();
    store.connections.assertOwner.mockRejectedValueOnce(
      new (await import("@opensteer/core")).OpensteerError({
        code: "forbidden",
        message: "Personal owner required",
      }),
    );
    await expect(service.respondComputerAppSetup(answer)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(install).not.toHaveBeenCalled();
    expect(store.setDeviceComputerConnection).not.toHaveBeenCalled();
  });
  it("revalidates the approving session after waiting in admission and grants nothing when it was revoked", async () => {
    const { service, store, admission, changed } = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    admission.mockImplementationOnce(async (_runner, work) => {
      await held;
      return work();
    });
    let revoked = false;
    const authorize = vi.fn(async () => {
      if (revoked) throw new Error("Session revoked");
    });
    const responding = service.respondComputerAppSetup({ ...answer, authorize });
    await vi.waitFor(() => expect(admission).toHaveBeenCalledOnce());
    revoked = true;
    release();
    await expect(responding).rejects.toThrow("Session revoked");
    expect(store.setDeviceComputerConnection).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
});
