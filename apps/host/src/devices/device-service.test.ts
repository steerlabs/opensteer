import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  createId,
  createToolOutput,
  DeviceIdSchema,
  TabIdSchema,
  WindowIdSchema,
  type AccessDecision,
  type RunnerId,
} from "@opensteer/core";
import { readDeviceRulebook, readDeviceThing, resolveResourceAccess } from "@opensteer/database";
import { computerAppIntegrations } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition } from "@opensteer/integration-core/computer-app";
import {
  computerUseUpdateSentence,
  mintComputerUseSessionId,
  type MachineAppStatus,
} from "@opensteer/protocol";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunToolContext, ToolCaller } from "../agents/tool-caller.js";
import {
  ComputerUseError,
  ComputerUseService,
  type ComputerUseServiceOptions,
} from "../computer-use/computer-use-service.js";
import { rulebook, thingSubject } from "../mcp/device-things.test-support.js";
import { createIntegrationMcpFixture } from "../mcp/integration-fixture.test-support.js";
import type { ComputerUseGateway } from "./device-service.js";
import {
  createDeviceServices,
  type DeviceServicesTestHarness,
} from "./device-services.test-support.js";

// The rules are what the test says they are at each read; everything else of the store is real.
vi.mock("@opensteer/database", async (original) => ({
  ...(await original<typeof import("@opensteer/database")>()),
  readDeviceRulebook: vi.fn(),
  readDeviceThing: vi.fn(),
  resolveResourceAccess: vi.fn(),
  // Here a device keeps the ID of the Runner on it, as one enrolled before devices does.
  getDeviceSelfRunnerId: async (_database: unknown, id: string) => id,
  requireDeviceSelfRunnerId: async (_database: unknown, id: string) => id,
  requireSelfDeviceId: async (_database: unknown, id: string) => id,
}));

const now = "2026-08-13T12:00:00.000Z";
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const context = { runId: createId("run"), threadId: createId("thread") };
const runCaller = (run: RunToolContext): ToolCaller => ({
  agentBindingId: `run:${run.runId}`,
  run: {
    ...run,
    aud: "opensteer-run-tools",
    bindingGeneration: 1,
    environmentId: createId("environment"),
    exp: 2_000_000_000,
    iat: 1_900_000_000,
    iss: "opensteer-host",
    jti: "test",
    requestedBy: createId("user"),
    runnerBootId: "boot",
    runnerId: createId("runner"),
  },
});
const definitionOf = (id: string) => {
  const found = computerAppIntegrations.find((definition) => definition.id === id);
  if (!found || !isComputerAppDefinition(found)) throw new Error(`The catalog has no ${id}`);
  return found;
};
const services: DeviceServicesTestHarness[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
});

describe("DeviceService computer operations", () => {
  function observation(overrides: Record<string, unknown> = {}) {
    return {
      app: notes,
      capturedAt: now,
      elementCount: 2,
      focusChanged: false,
      geometry: { width: 800, height: 600 },
      snapshot: "obs-1",
      windows: [],
      blockedBy: [],
      alone: false,
      screenshot: {
        base64: "AAAA",
        height: 300,
        mime: "image/jpeg" as const,
        width: 400,
      },
      tree: '[0] window "Notes" (0,0 800x600)',
      truncated: false,
      window: {
        ref: "window-1",
        windowId: WindowIdSchema.parse("win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        frame: { height: 600, width: 800, x: 0, y: 0 },
        scale: 2,
        title: "Shopping",
      },
      ...overrides,
    };
  }

  /** Notes on "Alex's Mac", or the whole Android phone "Pixel 7", with the rule each read finds. */
  function guiFixture(
    input: {
      readonly rule?: () => AccessDecision;
      readonly access?: "read" | "read-write";
      readonly beforeSend?: () => Promise<void>;
      readonly mcpImageContent?: boolean;
      readonly observation?: Record<string, unknown> | null;
      readonly operation?: "act" | "observe";
      readonly phone?: boolean;
      readonly passwords?: ComputerUseServiceOptions["passwords"];
      readonly resultError?: ComputerUseError;
      readonly performed?: readonly string[];
      readonly refusal?: ComputerUseError;
      readonly attached?: boolean;
      readonly settleRefusal?: ComputerUseError;
      /** What else the inventory says of the computer, such as its state. */
      readonly machine?: object;
      readonly macOperations?: MachineAppStatus["operations"];
    } = {},
  ) {
    const runnerId = createId("runner");
    const deviceId = DeviceIdSchema.parse(runnerId);
    const definition = definitionOf(input.phone ? "android-phone" : "macos-app");
    const operationName = input.operation ?? "observe";
    const subject = () =>
      thingSubject({
        deviceId,
        deviceName: input.phone ? "Pixel 7" : "Alex's Mac",
        platform: input.phone ? "android" : "macos",
        thing: input.phone ? "screen" : notes,
        rule: input.rule?.() ?? "allow",
        access: input.access ?? "read-write",
      });
    vi.mocked(readDeviceThing).mockImplementation(async () => subject());
    vi.mocked(readDeviceRulebook).mockImplementation(async () => rulebook([subject()]));
    vi.mocked(resolveResourceAccess).mockResolvedValue({ execution: {} } as never);
    const device = {
      name: input.phone ? "Pixel 7" : "Alex's Mac",
      deviceId,
      definitionId: definition.id,
      ready: true,
      state: "ready",
      ...input.machine,
    };
    let admitted = false;
    const prepared: boolean[] = [];
    const dispatch = async () => {
      // The frame has to leave inside the turn that re-read the authority.
      expect(admitted).toBe(true);
      if (input.refusal) throw input.refusal;
      return {
        sessionId: mintComputerUseSessionId(),
        settle: async () => {
          if (input.settleRefusal) throw input.settleRefusal;
          return {
            error: input.resultError ?? null,
            kind: input.phone ? ("display" as const) : ("app" as const),
            observation:
              operationName === "act" && !input.phone
                ? null
                : input.observation === null
                  ? null
                  : input.phone
                    ? {
                        capturedAt: now,
                        elementCount: 2,
                        foreground: null,
                        geometry: { width: 400, height: 300 },
                        locked: false,
                        observationId: "obs-1",
                        rotation: 0,
                        screen: "on" as const,
                        screenshot: null,
                        screenshotUnavailable: "failed" as const,
                        secureLock: false,
                        tree: "phone",
                        truncated: false,
                      }
                    : observation(input.observation ?? {}),
            performed: operationName === "act" ? (input.performed ?? []) : null,
          };
        },
      };
    };
    const lease = { sessionId: mintComputerUseSessionId() };
    const mockedComputerUse = {
      eligibleInventory: vi.fn(async () => ({
        machines: input.phone ? [] : [device],
        phones: input.phone ? [device] : [],
      })),
      holders: () => new Map(),
      closeForConnection: vi.fn(),
      eligibleMachines: vi.fn(async () => []),
      installedApps: vi.fn(async () => []),
      // The Thread's name and the Run's state are read here, so this has to
      // happen before the Mac's admission turn, never inside it.
      prepare: vi.fn(async () => {
        prepared.push(admitted);
        return lease;
      }),
      release: vi.fn(),
      resolveApp: vi.fn(),
      sendAct: vi.fn(async (...[, , , , , admit]: Parameters<ComputerUseGateway["sendAct"]>) =>
        admit ? admit(dispatch) : dispatch(),
      ),
      sendObserve: vi.fn(dispatch),
      sendWindowOperation: vi.fn(async (_lease, _target, operation) =>
        operation === "bind"
          ? {
              sessionId: lease.sessionId,
              settle: async () => ({
                kind: "app" as const,
                error: null,
                observation: null,
                performed: null,
                window: {
                  ref: "window-1",
                  windowId: WindowIdSchema.parse("win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
                  title: "Shopping",
                  focused: true,
                  main: true,
                  minimized: false,
                  onScreen: true,
                  modal: false,
                  current: true,
                  frame: { x: 0, y: 0, width: 800, height: 600 },
                },
              }),
            }
          : {
              sessionId: lease.sessionId,
              settle: async () => {
                if (input.settleRefusal) throw input.settleRefusal;
                return {
                  kind: "app" as const,
                  error: null,
                  observation: observation(input.observation ?? {}),
                  performed: null,
                };
              },
            },
      ),
      stop: vi.fn(),
    } as unknown as ComputerUseGateway;
    const queue = new MutationQueue();
    const sent: unknown[] = [];
    const computerApps = {
      appStatus: vi.fn(() =>
        input.macOperations ? { definitionId: "macos-app", operations: input.macOperations } : null,
      ),
      attached: vi.fn(() => input.attached ?? true),
      withRunnerAdmission: async <Result>(
        _runnerId: RunnerId,
        task: () => Promise<Result> | Result,
      ): Promise<Result> =>
        queue.run(async () => {
          admitted = true;
          try {
            await input.beforeSend?.();
            return await task();
          } finally {
            admitted = false;
          }
        }),
    };
    const liveComputerUse = input.passwords
      ? new ComputerUseService({
          deploymentId: createId("deployment"),
          passwords: input.passwords,
          loginReceiver: () => ({
            version: 1,
            connectionId: "receiver-1",
            connectionGeneration: 1,
            publicKey: "B" + "A".repeat(86),
          }),
          hub: {
            ...computerApps,
            acknowledgeComputerUseStop: async () => true,
            machinesFor: () => [],
            sendComputerUse: async (frame) => {
              expect(admitted).toBe(true);
              sent.push(frame);
              return {
                outcome: Promise.resolve({
                  kind: "ok",
                  value: {
                    error: null,
                    ...(input.phone
                      ? {
                          observation: {
                            capturedAt: now,
                            elementCount: 2,
                            foreground: null,
                            geometry: { width: 400, height: 300 },
                            locked: false,
                            observationId: "obs-1",
                            rotation: 0,
                            screen: "on",
                            screenshot: null,
                            screenshotUnavailable: "failed",
                            secureLock: false,
                            tree: "phone",
                            truncated: false,
                          },
                        }
                      : {}),
                    performed: [],
                  },
                }),
              };
            },
          },
          authorizer: { assertActiveGrant: async () => undefined },
          listMachines: async () => [],
          machineOwners: async () => new Map(),
          onSessionsChanged: () => undefined,
          stops: { initial: [], record: async () => undefined, clear: async () => undefined },
          threadTitle: async () => "Saved login",
        })
      : null;
    const computerUse = liveComputerUse ?? mockedComputerUse;
    const operations = {
      start: vi.fn(async () => ({ toolCallId: "computer:test" })),
      complete: vi.fn(async () => undefined),
      finalize: vi.fn(async () => undefined),
    };
    const service = createDeviceServices({
      database: {} as never,
      operations: operations as never,
      nativeTabs: {
        acquired: vi.fn(async () => TabIdSchema.parse("native-fixture")),
        captureMembership: vi.fn(async () => 0),
      },
      computerApps: {
        requireAgentAccess: async () => {},
        requireDeviceAgentAccess: async () => {},
        deviceStatus: () => null,
        withDeviceAdmission: (_id, task) => computerApps.withRunnerAdmission(runnerId, task),
        withDeviceAdmissions: (_ids, task) => computerApps.withRunnerAdmission(runnerId, task),
        reportsApp: () => "offline",
        compatibilityReason: () => null,
        machinesFor: () => [],
        agentSessionGuardsSupported: () => true,
        refuseOutdatedForAgentSession: async () => "",
        ...computerApps,
      },
      computerUse,
      computerToolEnabled: () => true,
      computerUseVersion: () => 2,
      definitions: [definition],
      isRunnerConnected: () => true,
      onConnectionsChanged: () => undefined,
      mcpImageContent: async () => input.mcpImageContent ?? true,
    });
    services.push(service);
    const inputSchema = definition.config.operations.find(
      ({ name }) => name === operationName,
    )!.inputSchema;
    return {
      deviceId,
      device,
      thing: subject().id,
      operation: operationName,
      phone: !!input.phone,
      computerUse,
      lease,
      prepared,
      service,
      sent,
      operations,
      liveComputerUse,
      inputSchema,
    };
  }

  function operate(
    fixture: Pick<ReturnType<typeof guiFixture>, "operation" | "phone" | "service" | "thing">,
    args: Readonly<Record<string, unknown>>,
    who: ToolCaller,
    signal?: AbortSignal,
  ) {
    const { observationId, ...rest } = args;
    const params =
      fixture.operation === "act"
        ? fixture.phone
          ? args
          : { window: "window-1", snapshot: observationId ?? "obs-1", ...rest }
        : fixture.phone
          ? {}
          : { window: "window-1", includeScreenshot: true };
    return fixture.service.devices.callComputerOperation(
      who,
      fixture.thing,
      fixture.operation,
      params,
      signal,
    );
  }

  it("preserves a stopped device refusal when its computer-use stream is unavailable", async () => {
    const f = guiFixture({ attached: false });
    const blocked = {
      code: "computer_stopped",
      message: "Agents are stopped on this device.",
      next: "Wait until the person resumes them there.",
    };
    vi.spyOn(f.service.devices, "localDeviceAccessBlocked").mockResolvedValue(blocked);
    await expect(operate(f, {}, runCaller(context))).rejects.toMatchObject({ blocked });
    expect(f.prepared).toEqual([]);
  });

  it.each([
    ["an app", false, "ask"],
    ["an app", false, "refuse"],
    ["a phone", true, "ask"],
    ["a phone", true, "refuse"],
  ] as const)(
    "says why %s (phone=%s) set to %s cannot be used, as its listing does",
    async (_name, phone, rule) => {
      const f = guiFixture({ phone, rule: () => rule });
      const who = runCaller(context);
      const access = await f.service.devices.computerAccess(
        { ownerUserId: who.run!.requestedBy, threadId: who.run!.threadId },
        who.run!,
      );
      const state = phone
        ? access.phone(access.phones[0]!)
        : access.appEntries(access.machines[0]!)[0]!;
      await expect(operate(f, {}, who)).rejects.toMatchObject({
        code: "forbidden",
        reason: state.blocked!.code,
        message: state.blocked!.message,
        next: state.blocked!.next,
      });
      expect(f.prepared).toEqual([]);
    },
  );

  it.each([false, true])(
    "uses the listing blocker when an allowed target goes offline (phone=%s)",
    async (phone) => {
      const f = guiFixture({
        phone,
        settleRefusal: new ComputerUseError("offline", "Disconnected"),
      });
      const who = runCaller(context);
      Object.assign(f.device, { state: "offline", ready: false });
      const access = await f.service.devices.computerAccess(
        { ownerUserId: who.run!.requestedBy, threadId: who.run!.threadId },
        who.run!,
      );
      const state = phone
        ? access.phone(access.phones[0]!)
        : access.appEntries(access.machines[0]!)[0]!;
      await expect(operate(f, {}, who)).rejects.toMatchObject({
        reason: state.blocked!.code,
        message: state.blocked!.message,
        next: state.blocked!.next,
      });
    },
  );

  it("authorizes an allowed operation without gathering discovery facts", async () => {
    const f = guiFixture();
    const access = vi
      .spyOn(f.service.devices, "computerAccess")
      .mockRejectedValue(new Error("Unexpected discovery"));
    await operate(f, {}, runCaller(context));
    expect(access).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "revokes during a slow saved-login seal without dispatch (phone=%s)",
    async (phone) => {
      let revoked = false;
      const held =
        Promise.withResolvers<
          Awaited<ReturnType<NonNullable<ComputerUseServiceOptions["passwords"]>["seal"]>>
        >();
      const passwords = {
        validateLease: () => true,
        seal: vi.fn<NonNullable<ComputerUseServiceOptions["passwords"]>["seal"]>(
          () => held.promise,
        ),
      };
      const f = guiFixture({
        operation: "act",
        phone,
        passwords,
        rule: () => (revoked ? "refuse" : "allow"),
      });
      const who = runCaller(context);
      let call: Promise<unknown> | undefined;
      try {
        call = operate(
          f,
          {
            observationId: "obs-1",
            actions: [
              { type: "type", text: { loginRef: `lgn_${"a".repeat(32)}`, field: "password" } },
            ],
          },
          who,
        );
        const settled = vi.fn();
        void call.then(settled, settled);
        await vi.waitFor(() => expect(passwords.seal).toHaveBeenCalledTimes(1));
        // As the runtime does with a saved change that narrows the thing.
        revoked = true;
        let revokedBeforeRelease = false;
        const revoke = f.service.devices.appResolver
          .accessChanged(who.run!.requestedBy, [
            {
              app: phone ? null : notes,
              appKey: phone ? null : "com.apple.notes",
              connectionId: f.thing,
              deviceId: f.deviceId,
              definitionId: phone ? "android-phone" : "macos-app",
            } as never,
          ])
          .then(() => {
            revokedBeforeRelease = true;
          });
        await vi.waitFor(() => expect(revokedBeforeRelease).toBe(true), { timeout: 500 });
        // Cancellation must settle the waiting call before the vault answers.
        await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1), { timeout: 500 });
        const sealing = passwords.seal.mock.calls[0]![0];
        held.resolve({
          type: "login.seal.result",
          status: "sealed",
          envelope: {
            binding: sealing.binding,
            senderPublicKey: sealing.receiver.publicKey,
            salt: "A".repeat(43),
            nonce: "A".repeat(16),
            ciphertext: "",
            tag: "A".repeat(22),
          },
        });
        await expect(call).rejects.toMatchObject({ code: "failed" });
        await revoke;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(f.sent).toEqual([]);
      } finally {
        held.resolve({ type: "login.seal.result", status: "expired" });
        await call?.catch(() => undefined);
        await f.liveComputerUse?.shutdown();
      }
    },
  );

  it.each([false, true])(
    "admits computer saved-login arguments from the published schema (phone=%s)",
    async (phone) => {
      const f = guiFixture({ operation: "act", phone });
      const subjects = f.operations.start;
      const args = {
        ...(phone ? { observationId: "obs-1" } : { window: "window-1", snapshot: "obs-1" }),
        actions: [{ type: "type", text: { loginRef: `lgn_${"a".repeat(32)}`, field: "password" } }],
      };
      expect(validateJsonSchema(f.inputSchema, args)).toEqual([]);
      const who = runCaller(context);
      let mcp: ReturnType<typeof createIntegrationMcpFixture> | undefined;
      const server = createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body: unknown = chunks.length
            ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
            : undefined;
          await mcp!.handle(request, response, body, "run-token");
        })().catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error("MCP test request failed")),
        );
      });
      const client = new Client({ name: "saved-login-contract", version: "1" });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("MCP test server did not bind");
        const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
        mcp = createIntegrationMcpFixture({
          runTokens: {
            authenticate: async () => who.run!,
          },
          triggerTokens: {
            authenticate: async () => {
              throw new Error("Not a trigger token");
            },
          },
          platform: f.service,
          publicUrl: url,
        });
        await client.connect(new StreamableHTTPClientTransport(url) as unknown as Transport);
        const result = await client.callTool({
          name: "computer_use",
          arguments: {
            code: phone
              ? `const p=await phone("Pixel 7");await p.observe();await p.type(${JSON.stringify(args.actions[0]!.text)})`
              : `const a=await app("Notes");const w=await a.window();await w.observe();await w.type(${JSON.stringify(args.actions[0]!.text)})`,
          },
        });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        if (phone)
          expect(subjects).toHaveBeenCalledWith(
            expect.objectContaining({
              subject: expect.objectContaining({
                computerApp: null,
                phone: { computer: "Pixel 7", runnerId: f.deviceId },
              }),
            }),
          );
      } finally {
        await client.close();
        await mcp?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      expect(f.computerUse.sendAct).toHaveBeenCalledWith(
        f.lease,
        expect.any(Object),
        args,
        phone,
        expect.any(AbortSignal),
        expect.any(Function),
        expect.any(Number),
      );
    },
  );

  it("keeps the live tree complete while the existing durable-output contract stays below 64 KiB", async () => {
    const tree = "界".repeat(50_000);
    const fixture = guiFixture({ observation: { tree }, mcpImageContent: false });
    const result = await operate(fixture, {}, runCaller(context));
    const text = `Looked at Notes\nObservation obs-1 of Notes (Shopping) — 2 elements. Screenshot 800×600 px; all coordinates are screenshot pixels.\n${tree}\nScreenshot unavailable in this engine.`;
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(64 * 1024);
    const stored = createToolOutput(text);
    expect(Buffer.byteLength(stored.text, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(stored.truncation?.originalBytes).toBe(Buffer.byteLength(text, "utf8"));
  });

  it("tells a failed capture apart from an engine that shows no images", async () => {
    const fixture = guiFixture({ observation: { screenshot: null } });

    const result = await operate(fixture, {}, runCaller(context));

    expect(result.content).toEqual([
      {
        text: 'Looked at Notes\nObservation obs-1 of Notes (Shopping) — 2 elements. Screenshot 800×600 px; all coordinates are screenshot pixels.\n[0] window "Notes" (0,0 800x600)\nNo screenshot could be captured this time; the tree and its coordinates still apply.',
        type: "text",
      },
    ]);
  });

  it("says so when the app brought itself to the front", async () => {
    const fixture = guiFixture({ observation: { focusChanged: true } });

    const result = await operate(fixture, {}, runCaller(context));

    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(
          "The app came to the front on its own; tell the person if they did not expect it.",
        ),
      }),
      expect.objectContaining({ type: "image" }),
    ]);
  });

  it("turns a refusal into a tool error with the Mac's own sentence", async () => {
    const fixture = guiFixture({
      settleRefusal: new ComputerUseError(
        "unsupported",
        "The Mac is locked; ask the person to unlock it.",
      ),
    });

    await expect(operate(fixture, {}, runCaller(context))).rejects.toMatchObject({
      code: "unsupported",
      message: "The Mac is locked; ask the person to unlock it.",
    });
  });

  it.each([
    ["a paused phone", "This phone is paused. Resume it in the Opensteer Agent Phone app."],
    ["a task that may only look", "This task may look at the phone but not operate it."],
  ])(
    "says a phone's own sentence for %s, with no permission to ask for",
    async (_name, sentence) => {
      const fixture = guiFixture({
        phone: true,
        settleRefusal: new ComputerUseError("permission-required", sentence),
      });

      await expect(operate(fixture, {}, runCaller(context))).rejects.toMatchObject({
        code: "forbidden",
        reason: "unavailable",
        message: sentence,
        details: { machineId: fixture.deviceId, capability: "apps" },
      });
    },
  );

  describe("a Mac that keeps Computer Use off", () => {
    const refused = new ComputerUseError("permission-required", "macOS did not allow it.");
    const act = { actions: [{ keys: "Escape", type: "key" }], observationId: "obs-1" };

    // Its own answer decides, whether or not its status had said so yet.
    it.each([
      ["act", "accessibility", "ready"],
      ["observe", "screen-recording", "ready"],
      ["act", "accessibility", "permission-required"],
      ["observe", "screen-recording", "permission-required"],
    ] as const)("names what %s lacks: %s (status %s)", async (operation, permission, state) => {
      const fixture = guiFixture({
        operation,
        machine: { state },
        settleRefusal: refused,
      });

      const call = operate(fixture, operation === "act" ? act : {}, runCaller(context));

      await expect(call).rejects.toMatchObject({
        code: "forbidden",
        reason: "permission_required",
        message: "Computer Use is off on Alex's Mac.",
        next: "Use computer_use. Opensteer asks the person to turn it on, then the call runs.",
        details: { machineId: fixture.deviceId, capability: "apps", permission },
      });
    });

    it("names the one permission its status says is missing", async () => {
      const fixture = guiFixture({
        operation: "act",
        settleRefusal: refused,
        macOperations: ["act", "observe"].map((operation) => ({
          detail: null,
          operation,
          remedy: "screen-recording" as const,
          state: "permission-required" as const,
        })),
      });

      await expect(operate(fixture, act, runCaller(context))).rejects.toMatchObject({
        details: { permission: "screen-recording" },
      });
    });
  });

  it.each(["linux", "win32"])(
    "says what a %s computer's driver said, with no permission to ask for",
    async (platform) => {
      const sentence = "The screen sharing portal was declined.";
      const fixture = guiFixture({
        machine: { platform },
        settleRefusal: new ComputerUseError("permission-required", sentence),
      });

      const call = operate(fixture, {}, runCaller(context));

      await expect(call).rejects.toMatchObject({
        code: "forbidden",
        reason: "unavailable",
        message: sentence,
      });
      await expect(call).rejects.toHaveProperty("details", {
        machineId: fixture.deviceId,
        capability: "apps",
      });
    },
  );

  it("names the Mac whose Opensteer is too old for window-addressed computer use", async () => {
    const fixture = guiFixture({
      settleRefusal: new ComputerUseError("incompatible-version", computerUseUpdateSentence),
    });

    await expect(operate(fixture, {}, runCaller(context))).rejects.toMatchObject({
      code: "forbidden",
      reason: "update_required",
      message: "Alex's Mac needs an Opensteer update.",
      next: expect.any(String),
    });
  });

  it("warns the model not to repeat an action whose answer was lost", async () => {
    const fixture = guiFixture({
      operation: "act",
      settleRefusal: new ComputerUseError(
        "outcome-unknown",
        "Computer use lost its connection to this Mac's helper.",
      ),
    });

    await expect(
      operate(
        fixture,
        { actions: [{ keys: "Escape", type: "key" }], observationId: "obs-1" },
        runCaller(context),
      ),
    ).rejects.toMatchObject({
      code: "outcome-unknown",
      message:
        "Computer use lost its connection to this Mac's helper. The actions may already have taken effect. Do not repeat them. Observe the app before deciding the next action.",
    });
  });

  it("sends a connected agent's copy, cut and paste chords in a Mac app like any other key", async () => {
    for (const keys of ["cmd+v", "cmd+c", "cmd+x", "cmd+shift+v", "cmd+alt+c"]) {
      const fixture = guiFixture({ operation: "act" });
      await operate(
        fixture,
        { actions: [{ keys, type: "key" }], observationId: "obs-1" },
        { ...runCaller(context), connectionWork: true },
      );
      expect(fixture.computerUse.sendAct, keys).toHaveBeenCalledOnce();
    }
  });

  it("unlocks a phone for the person's own agents, not for work a connected agent started", async () => {
    const unlock = { actions: [{ type: "unlock" }], observationId: null };
    const own = guiFixture({ phone: true, operation: "act" });
    await operate(own, unlock, runCaller(context));
    expect(own.computerUse.sendAct).toHaveBeenCalledOnce();

    const connected = guiFixture({ phone: true, operation: "act" });
    await expect(
      operate(connected, unlock, { ...runCaller(context), connectionWork: true }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "Only the person's own agents can unlock this iPhone. Ask the person to unlock it.",
    });
    expect(connected.computerUse.sendAct).not.toHaveBeenCalled();
  });

  it("refuses act where the person allows reading only", async () => {
    const fixture = guiFixture({ phone: true, access: "read", operation: "act" });
    await expect(
      operate(fixture, { actions: [{ type: "wake" }], observationId: "obs-1" }, runCaller(context)),
    ).rejects.toThrow("Pixel 7 allows seeing only. Continue without changing it.");
    expect(fixture.computerUse.sendAct).not.toHaveBeenCalled();
  });

  it("does not send when a refusal wins before the frame leaves its admission turn", async () => {
    let removed = false;
    const fixture = guiFixture({
      // The change commits inside the turn, before the authority is re-read,
      // which is the window a second turn for the send would have opened.
      beforeSend: async () => {
        removed = true;
      },
      rule: () => (removed ? "refuse" : "allow"),
    });
    await expect(operate(fixture, {}, runCaller(context))).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(fixture.computerUse.sendWindowOperation).not.toHaveBeenCalled();
    // The lease a refused call never spent goes back, so its session does
    // not linger as if a call were still coming.
    expect(fixture.computerUse.release).toHaveBeenCalledOnce();
  });

  it("answers a batch the protocol schema refuses as a tool error, not a throw", async () => {
    // The published JSON schema bounds less than the protocol one does — an
    // element index past the elements one observation may name gets through it
    // — so the refusal happens inside the admission turn, with the send.
    const fixture = guiFixture({
      operation: "act",
      refusal: new ComputerUseError("failed", "Those actions are not usable: index too large."),
    });

    await expect(
      operate(
        fixture,
        { actions: [{ target: { index: 5_000 }, type: "click" }], observationId: "obs-1" },
        runCaller(context),
      ),
    ).rejects.toMatchObject({
      code: "failed",
      message: "Those actions are not usable: index too large.",
    });
  });

  it("returns exact partial progress without observing a Mac after input stops", async () => {
    const fixture = guiFixture({
      performed: ["Pressed Escape"],
      operation: "act",
      resultError: new ComputerUseError("failed", "The second action could not be performed."),
    });
    await expect(
      operate(
        fixture,
        {
          actions: [
            { type: "key", keys: "Escape" },
            { type: "key", keys: "Escape" },
          ],
          observationId: "obs-1",
        },
        runCaller(context),
      ),
    ).rejects.toMatchObject({
      code: "failed",
      performed: ["Pressed Escape"],
      value: { observation: null, performed: ["Pressed Escape"] },
    });
  });
});
