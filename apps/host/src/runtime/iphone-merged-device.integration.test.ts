import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createId, DeviceIdSchema, type DeviceId } from "@opensteer/core";
import { IntegrationPlatformStore } from "@opensteer/database";
import {
  computerAppIntegrations,
  getDeviceDefinition,
} from "@opensteer/integration-catalog/devices";
import { createIntegrationId, integrationDefinitionSummary } from "@opensteer/integration-core";
import { isComputerAppDefinition } from "@opensteer/integration-core/computer-app";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import {
  MachineAccessPolicyViewSchema,
  HostIntegrationsInvokeSchema,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  machineAccessPolicyDefault,
  runnerIntegrationsProtocolVersion,
  type DeviceScreenDriverAssignment,
  type IphoneScreenObservation,
  type RunnerIntegrationsDeviceStatus,
} from "@opensteer/protocol";
import {
  ComputerAppModuleHandler,
  type PhoneScreenContext,
  type PhoneScreenDriver,
} from "@opensteer/runner";
import { localNamespace } from "../plugins/provider-names.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  openAuxiliaryStream,
  requestComputerAppSetup,
  waitForMessage,
} from "./computer-apps.test-support.js";
import { connectAgent } from "./connected-agent.test-support.js";
import {
  closed,
  connectCallerMachine,
  connectPrimary,
  createMachineAccessDatabase,
  enrollmentToken,
  resetMachineAccessDatabase,
  revokeMachine,
  startMachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";

const baseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseUrl ? describe : describe.skip;

function observation(): IphoneScreenObservation {
  return {
    capturedAt: "2026-11-16T12:00:00Z",
    elementCount: 0,
    foreground: null,
    geometry: { width: 360, height: 640 },
    locked: false,
    secureLock: null,
    observationId: "phone-observation",
    rotation: 0,
    screen: "on",
    screenshot: null,
    screenshotUnavailable: "not-requested",
    tree: "",
    truncated: false,
  };
}

function fakeScreenPort() {
  let sink: Parameters<PhoneScreenDriver["connect"]>[0] | undefined;
  const assignments = new Map<DeviceId, DeviceScreenDriverAssignment>();
  const observes: PhoneScreenContext[] = [];
  const status = async (
    deviceId: DeviceId,
    availability: RunnerIntegrationsDeviceStatus["availability"] = { state: "ready", reason: null },
  ) => {
    const assignment = assignments.get(deviceId);
    if (!sink || !assignment) throw new Error("Screen port has no assigned Device");
    await sink.emit({
      type: "runner.integrations.device-status",
      deviceId,
      driverGeneration: assignment.generation,
      definitionId: "iphone-screen",
      operations: ["observe", "act", "close", "installed_apps"].map((operation) => ({
        operation,
        detail: null,
        remedy: null,
        state: availability.state === "ready" ? "ready" : "unavailable",
      })),
      availability,
      navigationButtons: [{ id: "home", label: "Home" }],
      actions: ["tap", "navigate", "launch", "wait"],
      wake: false,
      lock: false,
      displayVersion: 1,
      ownerViewVersion: 1,
      inputVersion: 1,
      powerVersion: null,
    });
  };
  const driver: PhoneScreenDriver = {
    connect: (connectOptions) => {
      sink = connectOptions;
      return {
        replaceAssignments: (next) => {
          assignments.clear();
          for (const assignment of next) assignments.set(assignment.deviceId, assignment);
          for (const assignment of next) void status(assignment.deviceId).catch(() => undefined);
        },
        observe: async (context) => {
          observes.push(context);
          return { observation: observation() };
        },
        act: async () => ({
          observation: observation(),
          error: null,
          performed: ["Waited 10 ms"],
        }),
        close: async () => ({}),
        installedApps: async () => ({
          apps: [{ appId: "fixture.app", label: "Fixture" }],
          total: 1,
        }),
        ownerView: async (frame) => ({
          viewId: frame.viewId,
          generation: frame.generation,
          state: frame.operation === "close" ? "closed" : "ready",
          captureTargetId: null,
        }),
        display: () => undefined,
        probe: (frame) => {
          void sink?.emit({
            type: "runner.integrations.device-probe-result",
            deviceId: frame.deviceId,
            driverGeneration: frame.driverGeneration,
            requestId: frame.requestId,
            reachable: false,
            transport: null,
          });
        },
        cancel: () => undefined,
        stopRecorded: () => undefined,
        detach: () => {
          assignments.clear();
        },
      };
    },
    shutdown: () => undefined,
  };
  return { driver, observes };
}

integration("merged iPhone device (self app runner + Mac screen driver)", () => {
  let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;
  const closers: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseUrl!);
  }, 120_000);
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  }, 60_000);
  afterAll(async () => {
    await database?.drop();
  }, 120_000);

  it("serves apps and screen through one id, governed by one switch and one removal, with merged-away id as not_found", async () => {
    await resetMachineAccessDatabase(database.url);
    const host = await startMachineAccessWireHost(database.url, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    // Presence checks require a recent sign-in on sessions without a device key; test claim omits it.
    await host.store.database
      .updateTable("authSessions")
      .set({ signedInAt: new Date() })
      .where("userId", "=", host.ownerId)
      .execute();
    const caller = await connectCallerMachine(host, {
      name: "Caller",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => caller.close());

    // 1) Connect the Mac screen driver.
    const macId = createId("runner");
    const macPrimary = await connectPrimary(
      host.hostPort,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        device: { app: "opensteer", form: "laptop", platform: "macos" },
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
        name: "Driver Mac",
        runnerId: macId,
        runnerKind: "local",
        runtimeVersion: "test",
      }),
      {
        token: await enrollmentToken(host, {
          allowedModules: ["integrations"],
          idempotencyKey: randomUUID(),
          name: "Driver Mac",
        }),
      },
    );
    closers.unshift(async () => {
      macPrimary.socket.close();
      await closed(macPrimary.socket);
    });
    const macAux = await openAuxiliaryStream(host.hostPort, macPrimary, "integrations");
    const macPort = fakeScreenPort();
    const macHandler = new ComputerAppModuleHandler({
      phoneScreens: macPort.driver,
      providers: [],
      logger: { error() {}, info() {} },
      statusIntervalMs: 60_000,
    });
    macHandler.attach({
      fence: macAux.fence,
      screenDrivers: macAux.welcome.screenDrivers!,
      browserAttachPublicKeys: undefined,
      send: (frame, binary) =>
        new Promise<void>((resolve, reject) =>
          macAux.socket.send(frame, { binary }, (error) => (error ? reject(error) : resolve())),
        ),
    });
    macAux.socket.on("message", (bytes: WebSocket.RawData, binary: boolean) => {
      const frame = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes as ArrayBuffer);
      if (!binary && JSON.parse(frame.toString()).type.startsWith("host.auxiliary.")) return;
      void macHandler.handleFrame(frame, binary);
    });
    macAux.socket.once("close", () => macHandler.detach());
    closers.unshift(async () => {
      macAux.socket.close();
      await closed(macAux.socket);
    });

    // 2) Install the iphone-screen definition and attach a screen-only row BEFORE the iPhone app signs in.
    const platform = new IntegrationPlatformStore(host.store.database);
    const screenDef = getDeviceDefinition("iphone-screen")!;
    await platform.install({
      actorUserId: host.ownerId,
      requestId: randomUUID(),
      installation: {
        id: createIntegrationId("installation"),
        name: screenDef.id,
        title: screenDef.name,
        description: screenDef.description,
        manifest: { definition: integrationDefinitionSummary(screenDef) },
        provenance: {
          definitionId: screenDef.id,
          definitionDigest: integrationDefinitionDigest(screenDef),
          maintainedBy: "opensteer",
        },
        sourceKind: "built-in",
        trust: "built-in",
        status: "active",
        version: "integration",
      },
      servers: [
        {
          id: createIntegrationId("server"),
          name: "default",
          status: "active",
          statusDetail: null,
          connectionRequirement: { kind: "computer", definitionId: screenDef.id },
          transport: { type: "computer", definitionId: screenDef.id },
          catalog: { definitions: {}, tools: [] },
        },
      ],
    });
    const udidHash = "a".repeat(64);
    const screenOnly = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "iphone.screen.attach",
        idempotencyKey: randomUUID(),
        driverRunnerId: macId,
        identityHash: udidHash,
        target: { kind: "new", name: "Earlier Screen Row" },
      },
      { headers: host.ownerHeaders },
    );
    if (screenOnly.type !== "iphone.screen.attach") throw new Error("Expected attach");
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "machine.access.update",
        deviceId: screenOnly.deviceId,
        expectedRevision: 1,
        policy: { ...machineAccessPolicyDefault, use: true, browser: false, apps: true },
        idempotencyKey: randomUUID(),
      },
      { headers: host.ownerHeaders },
    );
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "integration.computer.setup.set",
        idempotencyKey: randomUUID(),
        input: {
          kind: "app",
          deviceId: screenOnly.deviceId,
          definitionId: "iphone-screen",
          access: "read-write",
          app: null,
        },
      },
      { headers: host.ownerHeaders },
    );

    // 3) Now enroll and connect the Opensteer iPhone app itself (reporting Calendar).
    const minted = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "runner.enrollment.createPhone",
        idempotencyKey: randomUUID(),
        name: "Tim's iPhone",
        profile: "iphone",
      },
      { headers: host.ownerHeaders },
    );
    if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected phone token");
    const phoneRunnerId = createId("runner");
    const phoneSocket = new WebSocket(`ws://127.0.0.1:${host.hostPort}/internal/v1/runners`);
    const welcomed = waitForMessage(phoneSocket, (frame) => frame.type === "host.welcome");
    const phonePrimary = await connectPrimary(
      host.hostPort,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        device: { form: "phone", platform: "ios" },
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
        name: "Tim's iPhone",
        runnerId: phoneRunnerId,
        runnerKind: "local",
        runtimeVersion: "scripted-iphone",
      }),
      { token: minted.token },
      phoneSocket,
    );
    await welcomed;
    closers.unshift(async () => {
      if (phonePrimary.socket.readyState !== WebSocket.CLOSED) {
        phonePrimary.socket.close();
        await closed(phonePrimary.socket);
      }
    });
    const calendarDef = computerAppIntegrations.find(({ id }) => id === "apple-calendar");
    if (!calendarDef || !isComputerAppDefinition(calendarDef))
      throw new Error("Missing apple-calendar definition");
    const phoneInvocations: Array<ReturnType<typeof HostIntegrationsInvokeSchema.parse>> = [];
    let phoneStream!: Awaited<ReturnType<typeof openAuxiliaryStream>>;
    const attachPhoneStream = async () => {
      phoneStream = await openAuxiliaryStream(host.hostPort, phonePrimary, "integrations");
      phoneStream.socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string };
        if (frame.type !== "host.integrations.invoke") return;
        const invoke = HostIntegrationsInvokeSchema.parse(frame);
        phoneInvocations.push(invoke);
        phoneStream.socket.send(
          JSON.stringify({
            ...phoneStream.fence,
            requestId: invoke.requestId,
            result: { kind: "ok", value: { calendars: [{ id: "cal-1", title: "Personal" }] } },
            type: "runner.integrations.result",
          }),
        );
      });
      phoneStream.socket.send(
        JSON.stringify({
          ...phoneStream.fence,
          type: "runner.integrations.status",
          apps: [
            {
              definitionId: "apple-calendar",
              operations: calendarDef.config.operations.map(({ name }) => ({
                operation: name,
                state: "ready",
                detail: null,
                remedy: null,
              })),
            },
          ],
        }),
      );
      const renewed = waitForMessage(
        phoneStream.socket,
        (frame) => frame.type === "host.auxiliary.lease-renewed",
      );
      phoneStream.socket.send(
        JSON.stringify({
          ...phoneStream.fence,
          sentAt: new Date().toISOString(),
          type: "runner.auxiliary.heartbeat",
        }),
      );
      await renewed;
    };
    await attachPhoneStream();
    closers.unshift(async () => {
      if (phoneStream.socket.readyState !== WebSocket.CLOSED) {
        phoneStream.socket.close();
        await closed(phoneStream.socket);
      }
    });
    const phoneId = DeviceIdSchema.parse(await host.store.requireSelfDeviceId(phoneRunnerId));
    expect(await host.store.getDevice(phoneId)).toMatchObject({ kind: "phone", platform: "ios" });

    // Enable the iPhone row and approve Calendar on it.
    const phoneBefore = (await host.store.getDevice(phoneId))!;
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "machine.access.update",
        deviceId: phoneId,
        expectedRevision: phoneBefore.accessPolicyRevision,
        policy: {
          ...MachineAccessPolicyViewSchema.parse(phoneBefore.accessPolicy),
          use: true,
          apps: true,
        },
        idempotencyKey: randomUUID(),
      },
      { headers: host.ownerHeaders },
    );
    const calSetup = await requestComputerAppSetup(
      host,
      phoneRunnerId,
      "read",
      randomUUID(),
      "apple-calendar",
    );
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "integration.computer.setup.respond",
        idempotencyKey: randomUUID(),
        setupRequestId: calSetup.id,
        decision: "allow",
      },
      { headers: host.ownerHeaders },
    );
    const calendarConn = await host.store.database
      .selectFrom("integrationConnections")
      .select("id")
      .where("deviceId", "=", phoneId)
      .where("integrationDefinitionId", "=", "apple-calendar")
      .where("status", "=", "connected")
      .executeTakeFirstOrThrow();

    // 4) Start screen setup from the iPhone's own page: merges the earlier screen-only row into phoneId.
    const merged = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "iphone.screen.attach",
        idempotencyKey: randomUUID(),
        driverRunnerId: macId,
        identityHash: udidHash,
        target: { kind: "phone", deviceId: phoneId },
      },
      { headers: host.ownerHeaders },
    );
    expect(merged).toEqual({
      type: "iphone.screen.attach",
      deviceId: phoneId,
      generation: 1,
    });
    expect((await host.store.getDevice(screenOnly.deviceId))?.removedAt).not.toBeNull();
    await vi.waitFor(
      () =>
        expect(host.runtime.computerApps.deviceStatus(phoneId)?.availability.state).toBe("ready"),
      { timeout: 5_000 },
    );

    const listed = await testRpcData(
      host.origin,
      "machines.list",
      {},
      { headers: host.ownerHeaders },
    );
    expect(listed.machines.find(({ id }) => id === screenOnly.deviceId)).toBeUndefined();
    const projectedPhone = listed.machines.find(({ id }) => id === phoneId)!;
    expect(projectedPhone).toMatchObject({ kind: "phone", selfRunnerId: phoneRunnerId });
    expect(projectedPhone.capabilities?.find(({ name }) => name === "Screen")).toMatchObject({
      id: "apps",
      detail: "Through Driver Mac, with a cable",
    });
    expect(projectedPhone.capabilities?.find(({ name }) => name === "Calendar")).toMatchObject({
      id: "apple-calendar",
      allowed: true,
    });

    // 5) Connected agent sees one phone with both Calendar and Screen, and merged-away id reads as not_found.
    const agent = await connectAgent(host, { scope: "everything" });
    closers.unshift(() => agent.close());

    const discoveredRoot = (await agent.call("discover", {})).structuredContent as {
      items: Array<{ id: string; kind: string; name: string; reachable?: boolean }>;
    };
    const discoveredPhones = discoveredRoot.items.filter((item) => item.kind === "phone");
    expect(discoveredPhones).toHaveLength(1);
    expect(discoveredPhones[0]).toMatchObject({ id: phoneId, kind: "phone", reachable: true });
    expect(discoveredRoot.items.some((item) => item.id === screenOnly.deviceId)).toBe(false);
    const discoveredCalendar = discoveredRoot.items.find(
      (item) => item.kind === "plugin" && item.name === "Calendar on Tim's iPhone",
    );
    expect(discoveredCalendar).toMatchObject({ reachable: true });

    // Merged-away screen row id answers not_found identically to an ungranted/unknown id.
    const unknownDeviceId = DeviceIdSchema.parse(createId("device"));
    const mergedDiscover = await agent.call("discover", { id: screenOnly.deviceId });
    const unknownDiscover = await agent.call("discover", { id: unknownDeviceId });
    expect(mergedDiscover).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found", message: "That item is unavailable." } },
    });
    expect(mergedDiscover.structuredContent).toEqual(unknownDiscover.structuredContent);

    const mergedUse = await agent.call("computer_use", {
      computerId: screenOnly.deviceId,
      code: "await (await target).observe()",
      readOnly: true,
    });
    const unknownUse = await agent.call("computer_use", {
      computerId: unknownDeviceId,
      code: "await (await target).observe()",
      readOnly: true,
    });
    expect(mergedUse).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found" } },
    });
    expect(mergedUse.structuredContent).toEqual(unknownUse.structuredContent);

    // 6) Calling Calendar routes to the iPhone app runner; calling computer_use routes to the Mac screen driver.
    const calendarPath = `tools[${JSON.stringify(localNamespace("calendar-tim-s-iphone", `app_device_${calendarConn.id}`))}].list_calendars`;
    const calCall = await agent.call("plugin_call", {
      calls: { path: calendarPath, input: {} },
    });
    expect(calCall.isError, JSON.stringify(calCall)).not.toBe(true);
    expect(phoneInvocations, JSON.stringify(calCall)).toHaveLength(1);
    expect(phoneInvocations[0]).toMatchObject({
      definitionId: "apple-calendar",
      operation: "list_calendars",
    });
    expect(macPort.observes).toHaveLength(0);

    const screenCall = await agent.call("computer_use", {
      computerId: phoneId,
      code: "print((await (await target).observe()).locked)",
      readOnly: true,
    });
    expect(screenCall.isError, JSON.stringify(screenCall)).not.toBe(true);
    expect(macPort.observes).toHaveLength(1);
    expect(macPort.observes[0]).toMatchObject({ deviceId: phoneId });
    expect(phoneInvocations).toHaveLength(1);

    // Screen still works through the Mac even while the iPhone app's own stream is disconnected.
    phoneStream.socket.close();
    await closed(phoneStream.socket);
    const screenWhileAppAway = await agent.call("computer_use", {
      computerId: phoneId,
      code: "print((await (await target).observe()).locked)",
      readOnly: true,
    });
    expect(screenWhileAppAway.isError, JSON.stringify(screenWhileAppAway)).not.toBe(true);
    expect(macPort.observes).toHaveLength(2);
    await attachPhoneStream();

    // 7) Turning off "Let agents use this iPhone" stops BOTH Calendar and Screen.
    const phoneEnabled = (await host.store.getDevice(phoneId))!;
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "machine.access.update",
        deviceId: phoneId,
        expectedRevision: phoneEnabled.accessPolicyRevision,
        policy: { ...MachineAccessPolicyViewSchema.parse(phoneEnabled.accessPolicy), use: false },
        idempotencyKey: randomUUID(),
      },
      { headers: host.ownerHeaders },
    );
    const calWhileOff = await agent.call("plugin_call", {
      calls: { path: calendarPath, input: {} },
    });
    // The agent holds it, so it learns that the person turned it off.
    expect(calWhileOff).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "access_denied" } },
    });
    expect(phoneInvocations).toHaveLength(1);

    const screenWhileOff = await agent.call("computer_use", {
      computerId: phoneId,
      code: "print((await (await target).observe()).locked)",
      readOnly: true,
    });
    expect(screenWhileOff.isError).toBe(true);
    expect(macPort.observes).toHaveLength(2);

    // 8) Removing the iPhone ends BOTH its app connection and its screen slot while keeping the Mac alive.
    await revokeMachine(host, { key: randomUUID(), runnerId: phoneRunnerId });
    expect(await host.store.listDeviceDrivers({ deviceId: phoneId })).toEqual([]);
    const connectionsAfter = await host.store.database
      .selectFrom("integrationConnections")
      .select(["integrationDefinitionId", "status"])
      .where("deviceId", "=", phoneId)
      .execute();
    expect(connectionsAfter.every(({ status }) => status === "revoked")).toBe(true);
    expect(await host.store.runnerForAuthentication(phoneRunnerId)).toMatchObject({
      revokedAt: expect.any(Date),
    });
    expect(await host.store.runnerForAuthentication(macId)).toMatchObject({ revokedAt: null });

    const discoverAfterRemoval = await agent.call("discover", { id: phoneId });
    expect(discoverAfterRemoval).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found", message: "That item is unavailable." } },
    });
    const useAfterRemoval = await agent.call("computer_use", {
      computerId: phoneId,
      code: "await (await target).observe()",
      readOnly: true,
    });
    expect(useAfterRemoval).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "not_found" } },
    });
  }, 90_000);
});
