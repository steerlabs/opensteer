import { createId, DeviceIdSchema, RequestIdSchema } from "@opensteer/core";
import {
  admitCommand,
  agentAccessNotices,
  AgentConnectionStore,
  deviceConnectedNoticeLifetimeMs,
  NotificationStore,
  resumeAgent,
  stopAgent,
  type NotificationTransition,
} from "@opensteer/database";
import { cloneTestDatabase, type TestDatabase } from "@opensteer/database/test-support/database";
import { testRunnerDescriptor } from "@opensteer/database/test-support/store";
import { hashRunnerEnrollmentToken, runnerPublicKeyFingerprint } from "@opensteer/runner-auth";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandRefusedWords } from "../commands/requests.js";
import {
  startPrivateMachineHost,
  type MachineAccessHost,
} from "../runtime/private-machine-host.test-support.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import { openRealtime } from "../runtime/machine-access-protocol.test-support.js";
import { testRpcData } from "./test-host-api-request.js";

let clone: TestDatabase;
let host: MachineAccessHost;

beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  host = await startPrivateMachineHost(clone.url, { remoteAccess: true });
});

afterEach(async () => {
  try {
    await host?.close();
  } finally {
    await clone?.drop();
  }
});

async function enrollMac(name = "Signed in Mac") {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const enrollment = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createLocal",
      name,
      allowedModules: ["agents", "integrations"],
      idempotencyKey: runnerId,
      access: { browser: false, apps: false, files: false },
      preparedIdentity: { runnerId, publicKeyPem },
    },
    { headers: host.ownerHeaders },
  );
  if (enrollment.type !== "runner.enrollment.createLocal") throw new Error("Expected enrollment");
  await host.store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId,
        runnerKind: "local",
        name,
        environmentId,
      }),
      device: { app: "opensteer", form: "laptop", platform: "macos" },
    },
    enrollmentTokenHash: hashRunnerEnrollmentToken(enrollment.token),
    publicKeyPem,
    publicKeyFingerprint: runnerPublicKeyFingerprint(keys.publicKey),
  });
  return { ...keys, runnerId, environmentId };
}

it("tells both owner sessions and keeps the notice out of a full access agent’s reads and commands", async () => {
  const first = await openRealtime(host, host.ownerHeaders, ["machine"]);
  const second = await openRealtime(host, host.ownerHeaders, ["machine"]);
  const agent = await connectAgent(host, { scope: "everything" });
  try {
    const [notice] = await agentAccessNotices(
      host.store.database,
      host.ownerId,
      new Date(),
    ).execute();
    expect(notice).toMatchObject({
      agentConnectionId: agent.id,
      body: "“Data app agent” can now use everything you allow, except browsers made for other agents",
    });
    await host.runtime.notifications.drain();
    for (const session of [first, second]) {
      await vi.waitFor(() =>
        expect(session.messages.filter((row) => row.type === "host.notification")).toEqual([
          expect.objectContaining({
            notification: expect.objectContaining({
              id: notice!.id,
              kind: "agent-access",
              agentConnectionId: agent.id,
              body: notice!.body,
            }),
          }),
        ]),
      );
    }
    for (const area of ["settings", "devices", "connections", "requests", "view"]) {
      const state = await agent.call("opensteer_state", { area });
      expect(state.isError, area).not.toBe(true);
      expect(JSON.stringify(state)).not.toContain(notice!.id);
      expect(JSON.stringify(state)).not.toContain(notice!.body);
      expect(JSON.stringify(state)).not.toContain("agentAccessNotices");
    }
    const type = "connection.notice.dismiss";
    const offered = await agent.call("opensteer_commands", { family: "connections" });
    expect(offered.isError).not.toBe(true);
    expect(JSON.stringify(offered)).not.toContain(type);
    expect(
      (await agent.call("opensteer_command", { command: { type, noticeId: notice!.id } })).isError,
    ).toBe(true);
    expect((await agent.call("opensteer_state", { area: "notices" })).isError).toBe(true);
    // Even ending its own access must leave the person the notice.
    await agent.call("opensteer_command", {
      command: { type: "connection.revoke", connectionId: agent.id },
    });
    await vi.waitFor(async () => {
      const receipt = await host.store.database
        .selectFrom("commandAttempts")
        .select("settledAt")
        .where("type", "=", "connection.revoke")
        .executeTakeFirstOrThrow();
      expect(receipt.settledAt).not.toBeNull();
    });
    const ended = await host.store.database
      .selectFrom("agentConnections")
      .select("revokedAt")
      .where("id", "=", agent.id)
      .executeTakeFirstOrThrow();
    expect(ended.revokedAt).not.toBeNull();
    // An agent working for the person can take an ended connection off the list.
    await new AgentConnectionStore(host.store.database).remove(host.ownerId, agent.id);
    expect(
      await agentAccessNotices(host.store.database, host.ownerId, new Date()).execute(),
    ).toEqual([notice]);
  } finally {
    await agent.close();
    await first.close();
    await second.close();
  }
});

it("answers a direct change with exactly its own notice and leaves an approved proposal visible", async () => {
  const dispatch = host.api["commands.dispatch"];
  const created = await dispatch({
    type: "connection.token.create",
    label: "Helper",
    accessMode: "approval-required",
    grant: { scope: "selected", tasks: false, resources: [] },
    idempotencyKey: randomUUID(),
  });
  expect(created.ok).toBe(true);
  if (!created.ok || created.data.type !== "connection.token.create")
    throw new Error("Missing connection");
  const connectionId = created.data.connection.id;
  const read = () =>
    agentAccessNotices(host.store.database, host.ownerId, new Date()).where(
      "agentConnectionId",
      "=",
      connectionId,
    );
  const first = await read().executeTakeFirstOrThrow();
  expect(created.data.accessNoticeId).toBe(first.id);
  const update = await dispatch({
    type: "connection.update",
    connectionId,
    expectedRevision: 1,
    grant: { scope: "selected", tasks: true, resources: [] },
    idempotencyKey: randomUUID(),
  });
  const second = await read()
    .where("agentAccessNotices.id", "!=", first.id)
    .executeTakeFirstOrThrow();
  expect(update).toMatchObject({ ok: true, data: { accessNoticeId: second.id } });
  const agent = await connectAgent(host, { scope: "selected", tasks: true, resources: [] });
  try {
    const forbidden = await agent.call("opensteer_command", {
      command: {
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "selected", tasks: true, resources: [] },
        newBrowser: { homeRunnerId: null },
      },
    });
    expect(forbidden.isError).toBe(true);
    const proposal = await agent.call("opensteer_command", {
      command: {
        type: "connection.update",
        connectionId: agent.id,
        expectedRevision: 1,
        grant: { scope: "everything" },
      },
    });
    expect(proposal.structuredContent).toMatchObject({ status: "pending" });
    const requestId = RequestIdSchema.parse(proposal.structuredContent?.requestId);
    const approved = await dispatch({
      type: "request.command.approve",
      requestId,
      expectedRevision: (await host.store.requests.revision(requestId))!,
      idempotencyKey: randomUUID(),
    });
    expect(approved.ok).toBe(true);
    const added = await agentAccessNotices(host.store.database, host.ownerId, new Date())
      .where("agentConnectionId", "=", agent.id)
      .where(
        "body",
        "=",
        "“Data app agent” can now use everything you allow, except browsers made for other agents",
      )
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(approved)).not.toContain(added.id);
    const outcome = await agent.call("opensteer_request_read", { requestId });
    expect(outcome.isError).not.toBe(true);
    expect(JSON.stringify(outcome)).not.toContain(added.id);
  } finally {
    await agent.close();
  }
});

it("records one notice for a new agent and each grant of a new place, even on the approving device", async () => {
  const read = async () => {
    const page = await host.api["resources.detail.get"]({ kind: "machine" });
    if (!page.ok || page.data.data.kind !== "machine") throw new Error("Missing machines");
    return page.data.data.agentAccessNotices!;
  };
  const db = host.store.database;
  const connections = new AgentConnectionStore(db);
  const token = {
    userId: host.ownerId,
    connectionId: createId("agentConnection"),
    label: "Helper",
    accessMode: "full-access" as const,
    grant: { scope: "selected", tasks: false, resources: [] } as const,
    tokenHash: randomUUID(),
  };
  const { connection } = await connections.createToken(token);
  expect((await connections.createToken(token)).created).toBe(false);
  const first = await read();
  expect(first).toEqual([
    expect.objectContaining({ agentConnectionId: connection.id, body: "“Helper” connected" }),
  ]);
  const device = DeviceIdSchema.parse((await enrollMac("Laptop")).runnerId);
  const grant = {
    scope: "selected",
    tasks: true,
    resources: [{ kind: "device", deviceId: device }],
  } as const;
  const update = (expectedRevision: number, next: typeof connection.grant) =>
    connections.update(host.ownerId, {
      connectionId: connection.id,
      expectedRevision,
      grant: next,
    });
  await update(1, { ...token.grant, tasks: true });
  await update(2, grant);
  await update(3, {
    ...grant,
    resources: [...grant.resources, { kind: "guest-browser", deviceId: device }],
  });
  await update(4, { ...token.grant, tasks: true });
  await update(5, grant);
  await expect(update(5, { scope: "everything" })).rejects.toMatchObject({ code: "conflict" });
  const notices = await read();
  expect(notices.map((row) => row.body)).toEqual([
    "“Helper” can now use “Laptop”",
    "“Helper” can now use “Laptop”",
    expect.stringContaining("“Helper” can now run tasks with files and commands on "),
    "“Helper” connected",
  ]);
  expect(new Set(notices.map((row) => row.id)).size).toBe(4);
  const owner = { userId: host.ownerId, connectionId: connection.id };
  await connections.update(host.ownerId, {
    connectionId: connection.id,
    expectedRevision: 6,
    accessMode: "approval-required",
  });
  await stopAgent(db, owner);
  await resumeAgent(db, owner);
  expect(await read()).toEqual(notices);
  const notice = notices[0]!;
  const event = { type: "agentAccess", noticeId: notice.id, ownerUserId: host.ownerId } as const;
  const notifications = new NotificationStore(db);
  expect(await notifications.decide(event)).toEqual([
    expect.objectContaining({
      userId: host.ownerId,
      connectionId: null,
      view: expect.objectContaining({ ...notice, kind: "agent-access", threadId: null }),
    }),
  ]);
  expect(
    await agentAccessNotices(
      db,
      host.ownerId,
      new Date(Date.now() + deviceConnectedNoticeLifetimeMs),
    ).execute(),
  ).toEqual([]);
  const command = {
    type: "connection.notice.dismiss",
    noticeId: notice.id,
    idempotencyKey: randomUUID(),
  } as const;
  expect(
    (
      await admitCommand(db, {
        ownerUserId: host.ownerId,
        subject: { kind: "connection", agentConnectionId: connection.id },
        command,
      })
    ).answer,
  ).toBe("not_found");
  await testRpcData(host.origin, "commands.dispatch", command, { headers: host.ownerHeaders });
  expect(await read()).toEqual(notices.slice(1));
  expect(await notifications.decide(event)).toEqual([]);
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "connection.revoke",
      connectionId: connection.id,
      idempotencyKey: randomUUID(),
    },
    { headers: host.ownerHeaders },
  );
  expect(await read()).toEqual([]);
});

it("checks that the recipient still owns the Home before telling them", async () => {
  const db = host.store.database;
  const agent = await connectAgent(host, { scope: "everything" });
  try {
    const notice = await agentAccessNotices(db, host.ownerId, new Date()).executeTakeFirstOrThrow();
    const other = await host.store.createUser("Other");
    await db
      .updateTable("agentConnections")
      .set({ userId: other })
      .where("id", "=", agent.id)
      .execute();
    expect(
      await new NotificationStore(db).decide({
        type: "agentAccess",
        ownerUserId: other,
        noticeId: notice.id,
      }),
    ).toEqual([]);
  } finally {
    await agent.close();
  }
});

it("records one connected notice per joining Mac/phone, Android screen helper's phone included, excludes main/reconnect, and lets only the person dismiss it", async () => {
  const target = await enrollMac("Tim's iMac");

  // Main computer does not produce a notice; the newly joined Mac does.
  const firstRead = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!firstRead.ok || firstRead.data.data.kind !== "machine") throw new Error("Missing machines");
  expect(firstRead.data.data.notices).toEqual([
    expect.objectContaining({ deviceId: target.runnerId, name: "Tim's iMac" }),
  ]);

  // Reconnecting the same device does not create a second notice or refresh connectedAt.
  const connectedAt = firstRead.data.data.notices![0]!.connectedAt;
  await host.store.authenticateRunnerConnection({
    ...testRunnerDescriptor({
      runnerId: target.runnerId,
      runnerKind: "local",
      name: "Tim's iMac",
      environmentId: target.environmentId,
    }),
    device: { app: "opensteer", form: "laptop", platform: "macos" },
  });
  const afterReconnect = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterReconnect.ok || afterReconnect.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterReconnect.data.data.notices).toEqual([
    { deviceId: target.runnerId, name: "Tim's iMac", connectedAt },
  ]);

  // An Android phone set up by its screen helper alone is a phone joining like any other.
  const agentPhoneKeys = generateKeyPairSync("ed25519");
  const agentPhoneRunnerId = createId("runner");
  const agentPhonePub = agentPhoneKeys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const agentPhoneEnrollment = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createPhone",
      name: "Agent Android",
      idempotencyKey: agentPhoneRunnerId,
    },
    { headers: host.ownerHeaders },
  );
  if (agentPhoneEnrollment.type !== "runner.enrollment.createPhone")
    throw new Error("Expected phone enrollment");
  await host.store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId: agentPhoneRunnerId,
        runnerKind: "local",
        name: "Agent Android",
        environmentId: createId("environment"),
        modules: { integrations: { platform: "android", protocolVersion: 4 } },
      }),
      capabilities: [],
      device: { form: "phone", platform: "android" },
    },
    enrollmentTokenHash: hashRunnerEnrollmentToken(agentPhoneEnrollment.token),
    publicKeyPem: agentPhonePub,
    publicKeyFingerprint: runnerPublicKeyFingerprint(agentPhoneKeys.publicKey),
  });
  const afterAgentPhone = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterAgentPhone.ok || afterAgentPhone.data.data.kind !== "machine")
    throw new Error("Missing machines");
  const agentPhoneId = await host.store.getRunnerHomeDeviceId(agentPhoneRunnerId);
  expect(await host.store.getSelfDeviceId(agentPhoneRunnerId)).toBeNull();
  expect(afterAgentPhone.data.data.notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ deviceId: target.runnerId }),
      expect.objectContaining({ deviceId: agentPhoneId, name: "Agent Android" }),
    ]),
  );
  expect(afterAgentPhone.data.data.notices).toHaveLength(2);

  // Notice never appears among the asks.
  const asks = await testRpcData(host.origin, "requests.list", {}, { headers: host.ownerHeaders });
  expect(asks.requests).toEqual([]);

  // NotificationStore produces a device-connected notification for the joining device.
  const notificationStore = new NotificationStore(host.store.database);
  const transition: NotificationTransition = {
    type: "deviceConnected",
    deviceId: DeviceIdSchema.parse(target.runnerId),
    ownerUserId: host.ownerId,
  };
  const decided = await notificationStore.decide(transition);
  expect(decided).toHaveLength(1);
  expect(decided[0]?.view).toMatchObject({
    kind: "device-connected",
    deviceId: target.runnerId,
    threadId: null,
    body: `${afterReconnect.data.data.notices![0]!.name} was added`,
  });

  // Even a connected agent with scope:"everything" cannot dismiss the notice (`not_found`).
  const connections = new AgentConnectionStore(host.store.database);
  const connection = await connections.create({
    userId: host.ownerId,
    label: "Connected Agent",
    clientName: "Connected Agent",
    accessMode: "full-access",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 60_000),
    grant: { scope: "everything" },
  });
  await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
  const agentDecision = await admitCommand(host.store.database, {
    ownerUserId: host.ownerId,
    subject: { kind: "connection", agentConnectionId: connection.id },
    command: {
      type: "machine.notice.dismiss",
      idempotencyKey: "agent-dismiss",
      machineId: DeviceIdSchema.parse(target.runnerId),
    },
  });
  expect(agentDecision.answer).toBe("not_found");

  // Expired notices (>7 days) are excluded from reads, the phone's later one included.
  const lastConnectedAt = Math.max(
    ...(afterAgentPhone.data.data.notices ?? []).map((notice) => Date.parse(notice.connectedAt)),
  );
  const afterSevenDays = new Date(lastConnectedAt + deviceConnectedNoticeLifetimeMs + 1000);
  await expect(
    host.store.listDeviceConnectedNotices(host.ownerId, afterSevenDays),
  ).resolves.toEqual([]);

  // The person can dismiss it via dispatchCommand, ending it everywhere.
  const dismissed = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.notice.dismiss",
      idempotencyKey: "owner-dismiss",
      machineId: DeviceIdSchema.parse(target.runnerId),
    },
    { headers: host.ownerHeaders },
  );
  expect(dismissed).toEqual({ type: "machine.notice.dismiss" });
  const afterDismiss = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterDismiss.ok || afterDismiss.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterDismiss.data.data.notices?.map((notice) => notice.deviceId)).toEqual([agentPhoneId]);
});

it("cleans up Chrome site grants, approvals, policies, notices on device removal, keeps removed name, and refuses removing the main computer", async () => {
  const target = await enrollMac("Tim's Studio");
  const deviceId = DeviceIdSchema.parse(target.runnerId);
  const envRow = await host.store.database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", target.runnerId)
    .executeTakeFirstOrThrow();

  const deployment = await host.store.database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();

  // Seed a Chrome browser source and an active per-site grant referencing it.
  const sourceId = createId("browserSource");
  await host.store.database
    .insertInto("browserSources")
    .values({
      id: sourceId,
      ownerId: host.ownerId,
      deviceId,
      name: "Chrome on Tim's Studio",
      tokenHash: "a".repeat(64),
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      revokedAt: null,
      pairedOrigin: null,
      pairedRouteGeneration: null,
      extensionVersion: null,
      extensionInstallType: null,
      unsupportedVersionAt: null,
      pairingId: null,
    })
    .execute();
  const grantId = `bsg_${randomUUID()}`;
  await host.store.database
    .insertInto("browserSiteGrants")
    .values({
      deploymentId: deployment.id,
      id: grantId,
      ownerId: host.ownerId,
      site: "github.com",
      preferredSourceId: sourceId,
      createdAt: new Date(),
      lastSignedInAt: null,
      revokedAt: null,
    })
    .execute();

  // Remove the device via machine.revoke.
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.revoke",
      idempotencyKey: `remove:${target.runnerId}`,
      machineId: deviceId,
    },
    { headers: host.ownerHeaders },
  );

  // Chrome browser source and its per-site grant are revoked.
  const revokedSource = await host.store.database
    .selectFrom("browserSources")
    .select("revokedAt")
    .where("id", "=", sourceId)
    .executeTakeFirstOrThrow();
  expect(revokedSource.revokedAt).not.toBeNull();
  const revokedGrant = await host.store.database
    .selectFrom("browserSiteGrants")
    .select("revokedAt")
    .where("id", "=", grantId)
    .executeTakeFirstOrThrow();
  expect(revokedGrant.revokedAt).not.toBeNull();

  const removedDeviceRow = await host.store.database
    .selectFrom("devices")
    .select(["accessPolicy", "removedAt"])
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  expect(removedDeviceRow.removedAt).not.toBeNull();
  expect(removedDeviceRow.accessPolicy).toMatchObject({
    use: false,
    browser: false,
    apps: false,
    reach: "nobody",
    commands: false,
    forwarding: false,
  });

  // Notice ended; device is gone from live machines but named in removedDevices.
  const afterRemove = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!afterRemove.ok || afterRemove.data.data.kind !== "machine")
    throw new Error("Missing machines");
  expect(afterRemove.data.data.notices).toEqual([]);
  expect(afterRemove.data.data.machines.some((m) => m.id === target.runnerId)).toBe(false);
  expect(afterRemove.data.data.removedDevices).toContainEqual(
    expect.objectContaining({
      id: deviceId,
      name: "Tim's Studio",
      runnerId: target.runnerId,
      environmentIds: [envRow.id],
    }),
  );

  // Removing the main computer is refused with the exact sentence.
  const mainDevice = afterRemove.data.data.machines.find((m) => m.kind === "home")!;
  const refuseMain = await host.api["commands.dispatch"]({
    type: "machine.revoke",
    idempotencyKey: `remove-main:${mainDevice.id}`,
    machineId: DeviceIdSchema.parse(mainDevice.id),
  });
  expect(refuseMain.ok).toBe(false);
  if (!refuseMain.ok) {
    expect(refuseMain.error.message).toBe(
      "Your agents run on this computer, so it can’t be removed.",
    );
  }
});

async function enrollHomeBrowser() {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const deviceId = DeviceIdSchema.parse(runnerId);
  const tokenHash = hashRunnerEnrollmentToken(`own-browser-${runnerId}`);
  await host.store.createRunnerEnrollment({
    allowedModules: ["browser"],
    createdBy: host.ownerId,
    expiresAt: new Date(Date.now() + 60_000),
    homeBrowser: true,
    id: `ren_${randomUUID()}`,
    idempotencyKey: `own-browser:${runnerId}`,
    name: "Cloud Browser",
    requestFingerprint: tokenHash,
    runnerKind: "local",
    tokenHash,
  });
  await host.store.enrollRunnerConnection({
    descriptor: {
      ...testRunnerDescriptor({
        runnerId,
        runnerKind: "local",
        name: "Cloud Browser",
        environmentId: createId("environment"),
      }),
      modules: { browser: { runtimeId: "browser-main", wireVersion: 2 } },
    },
    enrollmentTokenHash: tokenHash,
    publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
    publicKeyFingerprint: runnerPublicKeyFingerprint(keys.publicKey),
  });
  const profile = await host.store.createBrowserProfile({
    ownerId: host.ownerId,
    name: "Cloud Profile",
    idempotencyKey: `own-browser-profile:${runnerId}`,
    homeRunnerId: runnerId,
  });
  return { runnerId, deviceId, profile };
}

it("refuses removing the Home’s own browser via UI detail and RPC", async () => {
  const own = await enrollHomeBrowser();
  const otherMac = await enrollMac("Alex's MacBook");
  const otherMacDeviceId = DeviceIdSchema.parse(otherMac.runnerId);

  // UI detail marks the Home's own browser non-revocable and another Mac revocable.
  const detail = await host.api["resources.detail.get"]({ kind: "machine" });
  if (!detail.ok || detail.data.data.kind !== "machine") throw new Error("Missing machines");
  expect(detail.data.data.machines.find((m) => m.id === own.runnerId)?.revocable).toBe(false);
  expect(detail.data.data.machines.find((m) => m.id === otherMac.runnerId)?.revocable).toBe(true);

  const expectedMessage = "Your agents run on this computer, so it can’t be removed.";

  // Direct RPC commands.dispatch is refused with the same sentence as the main computer.
  const rpcRefusal = await host.api["commands.dispatch"]({
    type: "machine.revoke",
    idempotencyKey: `remove-own-rpc:${own.runnerId}`,
    machineId: own.deviceId,
  });
  expect(rpcRefusal.ok).toBe(false);
  if (!rpcRefusal.ok) {
    expect(rpcRefusal.error.code).toBe("forbidden");
    expect(rpcRefusal.error.message).toBe(expectedMessage);
  }

  // The Home's own browser, its device, and its browser profile remain intact.
  const runnerRow = await host.store.database
    .selectFrom("runners")
    .select("revokedAt")
    .where("id", "=", own.runnerId)
    .executeTakeFirstOrThrow();
  expect(runnerRow.revokedAt).toBeNull();
  const deviceRow = await host.store.database
    .selectFrom("devices")
    .select("removedAt")
    .where("id", "=", own.deviceId)
    .executeTakeFirstOrThrow();
  expect(deviceRow.removedAt).toBeNull();
  const profileRow = await host.store.database
    .selectFrom("browserProfiles")
    .select("archivedAt")
    .where("id", "=", own.profile.id)
    .executeTakeFirstOrThrow();
  expect(profileRow.archivedAt).toBeNull();

  // Another computer remains removable via machine.revoke.
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "machine.revoke",
      idempotencyKey: `remove-other-mac:${otherMac.runnerId}`,
      machineId: otherMacDeviceId,
    },
    { headers: host.ownerHeaders },
  );
  const removedMac = await host.store.database
    .selectFrom("runners")
    .select("revokedAt")
    .where("id", "=", otherMac.runnerId)
    .executeTakeFirstOrThrow();
  expect(removedMac.revokedAt).not.toBeNull();
});

it("refuses removing the Home’s own browser via approved opensteer_command", async () => {
  const own = await enrollHomeBrowser();
  const agent = await connectAgent(host, { scope: "everything" });
  try {
    const proposed = await agent.call("opensteer_command", {
      command: { type: "machine.revoke", machineId: own.deviceId },
      onPending: "return",
    });
    expect(proposed.isError).not.toBe(true);
    const requestId = RequestIdSchema.parse(proposed.structuredContent?.requestId);
    const expectedRevision = (await host.store.requests.revision(requestId))!;
    const approved = await host.api["commands.dispatch"]({
      type: "request.command.approve",
      idempotencyKey: `approve-remove-own:${requestId}`,
      requestId,
      expectedRevision,
    });
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      expect(approved.data).toMatchObject({
        type: "request.command.approve",
        outcome: {
          status: "failed",
          code: "forbidden",
          // The proposer reads the Home's words only.
          message: commandRefusedWords,
        },
      });
    }
  } finally {
    await agent.close();
  }

  const runnerRow = await host.store.database
    .selectFrom("runners")
    .select("revokedAt")
    .where("id", "=", own.runnerId)
    .executeTakeFirstOrThrow();
  expect(runnerRow.revokedAt).toBeNull();
  const deviceRow = await host.store.database
    .selectFrom("devices")
    .select("removedAt")
    .where("id", "=", own.deviceId)
    .executeTakeFirstOrThrow();
  expect(deviceRow.removedAt).toBeNull();
  const profileRow = await host.store.database
    .selectFrom("browserProfiles")
    .select("archivedAt")
    .where("id", "=", own.profile.id)
    .executeTakeFirstOrThrow();
  expect(profileRow.archivedAt).toBeNull();
});
