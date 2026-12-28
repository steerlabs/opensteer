import { setKeepAwake } from "../computers/device-setup.js";
import { deviceChoice, devicesView } from "../computers/devices.js";
import { mockRuleRequest } from "./mock-access.js";
import { mockMacBookDeviceId, mockMainDeviceId, mockComputerUseApps } from "./mock-device-ids.js";
import { expect, it } from "vitest";
import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  RunnerIdSchema,
  createId,
  deviceThingKey,
  type AgentGrantResource,
} from "@opensteer/core";
import { mockAgentPhoneAccessRequest, MockHostClient } from "./mock-host-client.js";

const machine = (client: MockHostClient, id: string) =>
  client.getSnapshot().machines.find((entry) => entry.id === id)!;
const screenRule = async (client: MockHostClient, id: string) =>
  (await client.getAccess()).devices
    .find(({ deviceId }) => deviceId === id)
    ?.features.find(({ kind }) => kind === "screen")?.decision;

async function connectAgent(client: MockHostClient, ...resources: AgentGrantResource[]) {
  const created = await client.dispatch({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "auto",
    grant: { scope: "selected", resources, tasks: false },
    idempotencyKey: "new-agent",
  });
  if (created.type !== "connection.token.create") throw new Error("Missing connection");
  return (expectedRevision: number, ...next: AgentGrantResource[]) =>
    client.dispatch({
      type: "connection.update",
      connectionId: created.connection.id,
      expectedRevision,
      grant: { scope: "selected", resources: next, tasks: false },
      idempotencyKey: `update-${expectedRevision}`,
    });
}

it("keeps the same notice when an update adds only a missing or already covered profile", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const runner = machine(client, mockMacBookDeviceId).selfRunnerId!;
    const profile = client.getSnapshot().browserProfiles[0]!;
    client.setBrowserProfileHomes([runner], { [profile.name]: runner });
    const device = { kind: "device", deviceId: mockMacBookDeviceId } as const;
    const update = await connectAgent(client, device);
    const first = client.getSnapshot().agentAccessNotices;
    expect(first).toHaveLength(1);
    await update(
      1,
      device,
      { kind: "browser-profile", profileId: BrowserProfileIdSchema.parse(profile.id) },
      { kind: "browser-profile", profileId: createId("browserProfile") },
    );
    expect(client.getSnapshot().agentAccessNotices).toEqual(first);
  } finally {
    client.dispose();
  }
});

it("for an app already held, gives a notice only when the agent can start acting", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const app = mockComputerUseApps.notes;
    const target = {
      kind: "device-thing",
      deviceId: mockMainDeviceId,
      app,
      thing: deviceThingKey(app),
    } as const;
    const update = await connectAgent(client, { ...target, access: "read", tools: ["observe"] });
    const first = client.getSnapshot().agentAccessNotices;
    await update(1, { ...target, access: "read-write", tools: ["observe"] });
    expect(client.getSnapshot().agentAccessNotices).toEqual(first);
    await update(2, { ...target, access: "read-write", tools: ["observe", "act"] });
    expect(client.getSnapshot().agentAccessNotices).toHaveLength(2);
  } finally {
    client.dispose();
  }
});

it("lists each seeded device once, and an older phone app's session under Also signed in", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const sessions = await client.rpc["sessions.list"]({});
    if (!sessions.ok) throw new Error(sessions.error.message);
    const view = devicesView({
      machines: client.getSnapshot().machines,
      sessions: sessions.data.sessions,
      hereId: null,
    });
    const ids = view.devices.map((row) => row.machine.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(view.devices.filter((row) => row.machine.kind === "home")).toHaveLength(1);
    expect(view.alsoSignedIn.map((row) => [row.label, row.status])).toContainEqual([
      "Opensteer for iPhone",
      "Update to finish setup",
    ]);
  } finally {
    client.dispose();
  }
});
it("binds a session idempotently and refuses a different device", async () => {
  const at = "2026-11-12T12:00:00Z";
  const client = new MockHostClient({
    latencyMs: 0,
    sessions: [
      {
        id: createId("authSession"),
        deviceId: null,
        current: true,
        deviceLabel: "Opensteer for Mac",
        form: "computer",
        absoluteExpiresAt: at,
        createdAt: at,
        expiresAt: at,
        lastSeenAt: at,
      },
    ],
  });
  try {
    const machines = client.getSnapshot().machines.filter((entry) => entry.revocable);
    const proof = { issuedAt: at, signature: "a".repeat(86) };
    await client.bindDeviceSession({ machineId: machines[0]!.id, proof });
    await client.bindDeviceSession({ machineId: machines[0]!.id, proof });
    const sessions = await client.rpc["sessions.list"]({});
    if (!sessions.ok) throw new Error(sessions.error.message);
    expect(sessions.data.sessions[0]?.deviceId).toBe(machines[0]!.id);
    await expect(client.bindDeviceSession({ machineId: machines[1]!.id, proof })).rejects.toThrow(
      "already bound",
    );
  } finally {
    client.dispose();
  }
});

it("projects lifecycle: temporary on ephemeral local enrollments before and after connect", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const temporary = await client.dispatch({
      type: "runner.enrollment.createLocal",
      name: "Cloud box",
      allowedModules: ["agents", "shell"],
      ephemeral: true,
      idempotencyKey: crypto.randomUUID(),
    });
    const permanent = await client.dispatch({
      type: "runner.enrollment.createLocal",
      name: "Permanent box",
      allowedModules: ["agents", "shell"],
      idempotencyKey: crypto.randomUUID(),
    });
    if (
      temporary.type !== "runner.enrollment.createLocal" ||
      permanent.type !== "runner.enrollment.createLocal"
    )
      throw new Error("Expected enrollments");

    expect(
      client.getSnapshot().machines.find(({ id }) => id === temporary.enrollmentId)?.lifecycle,
    ).toBe("temporary");
    expect(
      client.getSnapshot().machines.find(({ id }) => id === permanent.enrollmentId)?.lifecycle,
    ).toBeUndefined();

    const tempRunnerId = client.connectLocalRunner(temporary.token);
    const permRunnerId = client.connectLocalRunner(permanent.token);
    expect(client.getSnapshot().machines.find(({ id }) => id === tempRunnerId)?.lifecycle).toBe(
      "temporary",
    );
    expect(
      client.getSnapshot().machines.find(({ id }) => id === permRunnerId)?.lifecycle,
    ).toBeUndefined();
  } finally {
    client.dispose();
  }
});

it("keeps a screen Device independent from its Mac across CAS detach, reattach and removal", async () => {
  const client = new MockHostClient({ latencyMs: 0, iphoneScreen: "ready" });
  try {
    const phone = client
      .getSnapshot()
      .machines.find((machine) => machine.phoneDisplay?.definitionId === "iphone-screen")!;
    const driver = phone.phoneDisplay!.driver!;
    const before = phone.access;
    const detached = await client.detachIphoneScreen({
      deviceId: phone.id,
      expectedGeneration: driver.generation,
      idempotencyKey: "detach-once",
    });
    expect(detached.generation).toBe(driver.generation + 1);
    expect(
      await client.detachIphoneScreen({
        deviceId: phone.id,
        expectedGeneration: driver.generation,
        idempotencyKey: "detach-once",
      }),
    ).toEqual(detached);
    await expect(
      client.detachIphoneScreen({ deviceId: phone.id, expectedGeneration: driver.generation }),
    ).rejects.toThrow(/changed|generation/i);
    const held = client.getSnapshot().machines.find(({ id }) => id === phone.id)!;
    expect(held.access).toEqual(before);
    expect(held.phoneDisplay?.control.reason).toEqual({ kind: "not-connected" });
    const attached = await client.attachIphoneScreen({
      driverRunnerId: driver.runnerId,
      target: {
        kind: "existing",
        deviceId: DeviceIdSchema.parse(phone.id),
        expectedGeneration: detached.generation,
      },
    });
    expect(attached.generation).toBe(detached.generation + 1);
    await client.dispatch({
      type: "machine.revoke",
      machineId: phone.id,
      idempotencyKey: "remove-phone",
    });
    expect(client.getSnapshot().machines.some(({ id }) => id === driver.runnerId)).toBe(true);
    expect(client.getSnapshot().machines.some(({ id }) => id === phone.id)).toBe(false);
    await expect(
      client.attachIphoneScreen({
        driverRunnerId: driver.runnerId,
        target: {
          kind: "existing",
          deviceId: DeviceIdSchema.parse(phone.id),
          expectedGeneration: attached.generation,
        },
      }),
    ).rejects.toThrow();
  } finally {
    client.dispose();
  }
});

it("attaches without granting access and detaches the phone when its Mac is removed", async () => {
  const client = new MockHostClient({ latencyMs: 0, iphoneScreen: "ready" });
  try {
    const existing = client
      .getSnapshot()
      .machines.find((machine) => machine.phoneDisplay?.definitionId === "iphone-screen")!;
    const driver = existing.phoneDisplay!.driver!;
    const added = await client.attachIphoneScreen({
      driverRunnerId: driver.runnerId,
      target: { kind: "new", name: "Second iPhone" },
      idempotencyKey: "new-phone",
    });
    expect(
      await client.attachIphoneScreen({
        driverRunnerId: driver.runnerId,
        target: { kind: "new", name: "Second iPhone" },
        idempotencyKey: "new-phone",
      }),
    ).toEqual(added);
    expect(await screenRule(client, added.deviceId)).toBe("ask");
    await client.dispatch({
      type: "machine.revoke",
      machineId: driver.runnerId,
      idempotencyKey: "remove-mac",
    });
    const retained = client
      .getSnapshot()
      .machines.filter(({ id }) => id === existing.id || id === added.deviceId);
    expect(retained).toHaveLength(2);
    expect(
      retained.every((machine) => machine.phoneDisplay?.control.reason?.kind === "not-connected"),
    ).toBe(true);
  } finally {
    client.dispose();
  }
});

it("pairs a second Mac onto an existing iPhone, enforces identityHash, and detaches each Mac independently", async () => {
  const client = new MockHostClient({ latencyMs: 0, iphoneScreen: "ready" });
  try {
    const phone = client
      .getSnapshot()
      .machines.find((machine) => machine.phoneDisplay?.definitionId === "iphone-screen")!;
    const macA = phone.phoneDisplay!.driver!.runnerId;
    const macB = client
      .getSnapshot()
      .machines.find(
        (machine) =>
          machine.id !== macA &&
          machine.device?.platform === "macos" &&
          machine.allowedModules.includes("integrations") &&
          machine.status === "online",
      )!;
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);

    // Attach Mac A again with identityHash (or record hashA), then attach Mac B with same hashA.
    const reattachedA = await client.attachIphoneScreen({
      driverRunnerId: macA,
      identityHash: hashA,
      target: {
        kind: "existing",
        deviceId: DeviceIdSchema.parse(phone.id),
        expectedGeneration: phone.phoneDisplay!.driver!.generation,
      },
    });
    expect(reattachedA.generation).toBe(2);

    // Plugging a different iPhone into Mac B is refused while Mac A is attached.
    await expect(
      client.attachIphoneScreen({
        driverRunnerId: RunnerIdSchema.parse(macB.id),
        identityHash: hashB,
        target: {
          kind: "existing",
          deviceId: DeviceIdSchema.parse(phone.id),
          expectedGeneration: 2,
        },
      }),
    ).rejects.toThrow(/different iPhone/i);

    // Plugging the same iPhone into Mac B succeeds and keeps Mac A attached.
    const attachedB = await client.attachIphoneScreen({
      driverRunnerId: RunnerIdSchema.parse(macB.id),
      identityHash: hashA,
      target: {
        kind: "existing",
        deviceId: DeviceIdSchema.parse(phone.id),
        expectedGeneration: 2,
      },
    });
    expect(attachedB.generation).toBe(3);

    const paired = client.getSnapshot().machines.find(({ id }) => id === phone.id)!;
    expect(paired.phoneDisplay?.drivers?.filter((d) => d.attached).map((d) => d.runnerId)).toEqual([
      macA,
      macB.id,
    ]);

    // Detaching Mac A promotes Mac B without disconnecting the iPhone.
    await client.detachIphoneScreen({
      deviceId: phone.id,
      driverRunnerId: macA,
      expectedGeneration: 2,
    });
    const afterDetachA = client.getSnapshot().machines.find(({ id }) => id === phone.id)!;
    expect(afterDetachA.phoneDisplay?.driver).toMatchObject({
      runnerId: macB.id,
      attached: true,
    });
    expect(afterDetachA.phoneDisplay?.drivers?.filter((d) => d.attached)).toHaveLength(1);
  } finally {
    client.dispose();
  }
});

it("opens a screen-only iPhone as its own tab, while refusing it as a browser location", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const phone = client
      .getSnapshot()
      .machines.find(({ phoneDisplay }) => phoneDisplay?.definitionId === "iphone-screen")!;
    const target = { kind: "phone" as const, computerId: DeviceIdSchema.parse(phone.id) };
    const tab = await client.openTab(target);
    const activated = await client.activateTab(tab.tabId);
    expect(activated).toMatchObject({
      kind: "phone",
      view: { machineId: phone.id, state: "ready" },
    });
    expect(client.tabViewer(tab.tabId)).toMatchObject({
      kind: "phone",
      view: { machineId: phone.id },
    });
    await expect(
      client.openTab({
        kind: "page",
        guest: true,
        computerId: target.computerId,
        url: "https://example.com",
      }),
    ).rejects.toThrow("cannot host browser pages");
  } finally {
    client.dispose();
  }
});

it("starts a new computer off, and carries what the person then chooses onto its row", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const enrollment = await client.dispatch({
      type: "runner.enrollment.createLocal",
      name: "Laptop",
      allowedModules: ["browser", "integrations", "messaging", "shell"],
      access: { browser: true, apps: true, files: false },
      idempotencyKey: crypto.randomUUID(),
    });
    if (enrollment.type !== "runner.enrollment.createLocal") throw new Error("Expected enrollment");
    const deviceId = DeviceIdSchema.parse(client.connectLocalRunner(enrollment.token));
    expect(deviceChoice(machine(client, deviceId))).toBe("none");
    await client.setAccess({ kind: "device", deviceId, access: "ask" });
    await client.setAccess({
      kind: "files",
      deviceId,
      rule: "selected",
      folders: [{ path: "/Users/alex/Projects", mode: "read" }],
    });
    expect(deviceChoice(machine(client, deviceId))).toBe("ask");
    expect(machine(client, deviceId).access!.policy).toMatchObject({
      reach: "owner",
      commands: false,
      shares: [{ path: "/Users/alex/Projects", mode: "read" }],
    });
    const { revision } = machine(client, deviceId).access!;
    await setKeepAwake(client, deviceId, true);
    expect(machine(client, deviceId).access).toMatchObject({
      revision,
      policy: { keepAwakeWhilePluggedIn: true },
    });
  } finally {
    client.dispose();
  }
});

it("answers a phone's screen for the phone alone, and settles the task that asked", async () => {
  const deviceId = DeviceIdSchema.parse("dev_eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  const request = mockRuleRequest({
    id: "req_00000000-0000-4000-8000-0000000000f1",
    at: "2026-10-11T09:30:00.000Z",
    target: { kind: "screen", deviceId },
    what: "Screen on Work iPhone",
    why: "Check the order status in the delivery app.",
    alsoCovers: [],
    requestedBy: mockAgentPhoneAccessRequest.requestedBy,
    from: {
      threadId: mockAgentPhoneAccessRequest.originatingThreadId!,
      runId: mockAgentPhoneAccessRequest.originatingRunId!,
      title: "Build the new architecture",
    },
  });
  const client = new MockHostClient({ latencyMs: 0, pendingRequests: [request] });
  try {
    const mac = machine(client, machine(client, deviceId).phoneDisplay!.driver!.runnerId);
    await client.setAccess({ kind: "screen", deviceId, rule: "refuse" });
    expect(machine(client, deviceId).phoneDisplay).toMatchObject({
      control: { state: "disabled", reason: { kind: "access-off" } },
      view: { state: "ready" },
    });
    await client.setAccess({ kind: "screen", deviceId, rule: "allow" });
    expect(machine(client, deviceId).phoneDisplay?.control.state).toBe("ready");
    expect(machine(client, mac.id)).toEqual(mac);
    expect(client.getSnapshot().requests[request.originatingThreadId!]).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: request.id })]),
    );
  } finally {
    client.dispose();
  }
});

it("runs tasks on a connected computer only while the person lets it", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const deviceId = mockMacBookDeviceId;
    const runs = () =>
      client.getSnapshot().environments.find(({ runnerId }) => runnerId === deviceId)!.can
        .executeTasks;
    expect(runs()).toBe(true);
    await client.setAccess({ kind: "files", deviceId, rule: "allow", runTasks: false });
    expect(runs()).toBe(false);
    await expect(
      client.setAccess({ kind: "device", deviceId: mockMainDeviceId, access: "none" }),
    ).rejects.toThrow("You can’t choose that on this device.");
  } finally {
    client.dispose();
  }
});

it("withdraws what a task asked for on a device that is removed", async () => {
  const request = mockRuleRequest({
    id: "req_00000000-0000-4000-8000-0000000000f2",
    at: "2026-10-11T09:30:00.000Z",
    target: { kind: "files", deviceId: mockMacBookDeviceId },
    what: "files and commands on Alex's MacBook Pro",
    why: "Check the new build.",
    alsoCovers: [],
    requestedBy: mockAgentPhoneAccessRequest.requestedBy,
    from: {
      threadId: mockAgentPhoneAccessRequest.originatingThreadId!,
      runId: mockAgentPhoneAccessRequest.originatingRunId!,
      title: "Build the new architecture",
    },
  });
  const asked = new MockHostClient({ latencyMs: 0, pendingRequests: [request] });
  try {
    await asked.dispatch({
      type: "machine.revoke",
      machineId: mockMacBookDeviceId,
      idempotencyKey: crypto.randomUUID(),
    });
    const { machines, transcripts, waitingRequests } = asked.getSnapshot();
    expect(machines.some(({ id }) => id === mockMacBookDeviceId)).toBe(false);
    expect(waitingRequests.some((entry) => entry.request.id === request.id)).toBe(false);
    expect(transcripts[request.originatingThreadId!]).toContainEqual(
      expect.objectContaining({
        requestId: request.id,
        outcome: "Cancelled · The resource was removed",
      }),
    );
  } finally {
    asked.dispose();
  }
});
