import { createId, type RunnerId } from "@opensteer/core";
import { runnerAuxiliaryWelcome } from "../server/runner-auxiliary-welcome.js";
import type { RunnerAuxiliaryStream } from "@opensteer/orchestration";
import { createIntegrationId, type IntegrationServerId } from "@opensteer/integration-core";
import {
  agentSessionGuardsCapability,
  DisplayStreamIdSchema,
  iphoneIntegrationsProtocolVersion,
  macOwnerViewVersion,
  mintComputerUseSessionId,
  PhysicalInputSeatLeaseSchema,
  pluginServersCapability,
  pluginServersPhoneReason,
  pluginServersUpdateReason,
  runnerIntegrationsProtocolVersion,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  type ComputerAppErrorCode,
  type HostIntegrationsOperation,
  type IntegrationsModuleEvent,
  type MachineAppStatus,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryRequestId,
} from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ComputerAppHub,
  ComputerAppSubmissionNotStartedError,
  computerAppSubmitTimeoutMs,
  computerUseAnswerGraceMs,
  type ComputerAppControlPeer,
  type ComputerAppInvokeInput,
  type ComputerAppInvokeOutcome,
  type ComputerUseSendInput,
} from "./computer-app-hub.js";
import { releasedRunnerCapabilities } from "./released-runner.test-support.js";

const messages = "apple-messages";
const contract = "a".repeat(43);

function integrationsStream(input: {
  readonly runnerId: RunnerId;
  readonly streamId?: string;
}): RunnerAuxiliaryStream {
  const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(
    input.streamId ?? `rax_${globalThis.crypto.randomUUID()}`,
  );
  const fence: RunnerAuxiliaryFrameFence = {
    auxiliaryStreamId,
    bootId: RunnerBootIdSchema.parse(`rbt_${globalThis.crypto.randomUUID()}`),
    connectionGeneration: 1,
    connectionId: RunnerConnectionIdSchema.parse(`rcn_${globalThis.crypto.randomUUID()}`),
    connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${globalThis.crypto.randomUUID()}`),
    module: "integrations",
    runnerId: input.runnerId,
  };
  return {
    auxiliaryStreamId,
    fence,
    identity: {
      name: "example-mac",
      runnerId: input.runnerId,
    } as RunnerAuxiliaryStream["identity"],
    streamLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function controlPeer(
  options: {
    readonly fail?: boolean;
    readonly notSubmitted?: ConstructorParameters<typeof ComputerAppSubmissionNotStartedError>[1];
    readonly onClose?: () => void;
    readonly send?: () => Promise<void>;
  } = {},
): ComputerAppControlPeer & {
  readonly closes: { code: number; reason: string }[];
  readonly sent: HostIntegrationsOperation[];
} {
  const closes: { code: number; reason: string }[] = [];
  const sent: HostIntegrationsOperation[] = [];
  return {
    closes,
    close: (code, reason) => {
      closes.push({ code, reason });
      options.onClose?.();
    },
    id: `peer:${globalThis.crypto.randomUUID()}`,
    send: async (message) => {
      if (options.notSubmitted !== undefined) {
        throw new ComputerAppSubmissionNotStartedError(
          "WebSocket refused the frame",
          options.notSubmitted,
        );
      }
      sent.push(message);
      if (options.fail) throw new Error("WebSocket callback failed");
      await options.send?.();
    },
    sent,
  };
}

function statusFrame(
  stream: RunnerAuxiliaryStream,
  apps: readonly MachineAppStatus[],
): Extract<IntegrationsModuleEvent, { type: "runner.integrations.status" }> {
  return {
    ...stream.fence,
    apps: [...apps],
    module: "integrations",
    type: "runner.integrations.status",
  };
}

function computerUseResultFrame(
  stream: RunnerAuxiliaryStream,
  requestId: RunnerAuxiliaryRequestId,
  result: Extract<
    IntegrationsModuleEvent,
    { type: "runner.integrations.computer-use-result" }
  >["result"],
): IntegrationsModuleEvent {
  return {
    ...stream.fence,
    module: "integrations",
    requestId,
    result,
    type: "runner.integrations.computer-use-result",
  };
}

function resultFrame(
  stream: RunnerAuxiliaryStream,
  requestId: RunnerAuxiliaryRequestId,
  result: Extract<IntegrationsModuleEvent, { type: "runner.integrations.result" }>["result"],
): IntegrationsModuleEvent {
  return {
    ...stream.fence,
    module: "integrations",
    requestId,
    result,
    type: "runner.integrations.result",
  };
}

function ready(definitionId: string): MachineAppStatus {
  return {
    definitionId,
    operations: [
      {
        detail: null,
        operation: "query_messages",
        remedy: null,
        state: "ready",
      },
    ],
  };
}

/** The last invoke a peer was sent, which is what a result has to name. */
function lastRequestId(peer: ReturnType<typeof controlPeer>): RunnerAuxiliaryRequestId {
  const invokes = peer.sent.filter((message) => message.type === "host.integrations.invoke");
  const last = invokes.at(-1);
  if (!last) throw new Error("No invoke was sent.");
  return last.requestId;
}

describe("ComputerAppHub", () => {
  let hub: ComputerAppHub;
  let changed: number;
  let changedRunners: RunnerId[];
  let known: Set<string>;
  let runnerId: RunnerId;

  beforeEach(() => {
    vi.useFakeTimers();
    changed = 0;
    changedRunners = [];
    known = new Set([messages]);
    runnerId = createId("runner");
    hub = new ComputerAppHub({
      knownDefinitionIds: () => known,
      onChanged: (id) => {
        changedRunners.push(id);
        changed += 1;
      },
    });
  });

  afterEach(() => {
    hub.close();
    vi.useRealTimers();
  });

  it("refreshes device tools on attachment and build changes and accepts their readiness", async () => {
    const changed = vi.fn();
    hub = new ComputerAppHub({
      knownDefinitionIds: () => known,
      onChanged: () => {},
      onBuiltinPluginsChanged: changed,
    });
    const peer = controlPeer();
    const base = integrationsStream({ runnerId });
    const stream: RunnerAuxiliaryStream = {
      ...base,
      identity: {
        ...base.identity,
        runtimeVersion: "1",
        capabilities: ["builtin-plugins-v1"],
        modules: {
          integrations: { platform: "darwin", protocolVersion: runnerIntegrationsProtocolVersion },
        },
      },
    };
    hub.attach(peer, stream);
    hub.renew(peer, stream);
    expect(changed).toHaveBeenCalledTimes(1);
    hub.renew(peer, { ...stream, identity: { ...stream.identity, runtimeVersion: "2" } });
    expect(changed).toHaveBeenCalledTimes(2);
    const app = ready(messages);
    app.operations[0]!.operation = "from_newer_build";
    await hub.handleMessage(peer, stream, statusFrame(stream, [app]));
    expect(hub.appStatus(runnerId, messages)?.operations[0]?.operation).toBe("from_newer_build");
  });

  it("sends no MCP open when the peer withdraws its capability during admission", async () => {
    const peer = controlPeer();
    const base = integrationsStream({ runnerId });
    const stream: RunnerAuxiliaryStream = {
      ...base,
      identity: {
        ...base.identity,
        capabilities: ["builtin-plugins-v1"],
        modules: {
          integrations: { platform: "darwin", protocolVersion: runnerIntegrationsProtocolVersion },
        },
      },
    };
    hub.attach(peer, stream);
    await expect(
      hub.openMcpSession({
        launch: { type: "builtin", pluginId: "apple-calendar" },
        runnerId,
        serverId: createIntegrationId("server"),
        beforeHandoff: async () => {
          hub.renew(peer, { ...stream, identity: { ...stream.identity, capabilities: [] } });
        },
        onclose: () => {},
        onmessage: () => {},
        secrets: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "offline" });
    expect(peer.sent.some(({ type }) => type.includes(".mcp."))).toBe(false);
  });

  it.each([true, false])(
    "opens a built-in on an iPhone only with its capability (%s)",
    async (capable) => {
      const peer = controlPeer();
      const base = integrationsStream({ runnerId });
      const stream: RunnerAuxiliaryStream = {
        ...base,
        identity: {
          ...base.identity,
          capabilities: capable ? ["builtin-plugins-v1"] : [],
          modules: {
            integrations: { platform: "ios", protocolVersion: iphoneIntegrationsProtocolVersion },
          },
        },
      };
      hub.attach(peer, stream);
      const launch = { type: "builtin" as const, pluginId: "iphone-photos" };
      const opening = hub.openMcpSession({
        launch,
        runnerId,
        serverId: createIntegrationId("server"),
        onclose: () => {},
        onmessage: () => {},
        secrets: { UNUSED: "private" },
        signal: new AbortController().signal,
      });
      if (!capable) {
        await expect(opening).rejects.toMatchObject({ code: "failed" });
        expect(peer.sent.some(({ type }) => type.includes(".mcp."))).toBe(false);
        return;
      }
      const frame = peer.sent.find((msg) => msg.type === "host.integrations.mcp.open")!;
      expect(frame.launch).toEqual(launch);
      expect(frame).not.toHaveProperty("packageSource");
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.mcp.opened",
        sessionId: frame.sessionId,
      });
      const session = await opening;
      const close = session.close();
      expect(peer.sent.at(-1)?.type).toBe("host.integrations.mcp.close");
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.mcp.closed",
        sessionId: frame.sessionId,
        error: null,
        confirmed: true,
      });
      await close;
    },
  );

  it.each([
    [true, false],
    [false, false],
    [false, true],
  ])(
    "uses Runner exit evidence for an MCP close (confirmed=%s, raced=%s)",
    async (confirmed, raced) => {
      const peer = controlPeer();
      const base = integrationsStream({ runnerId });
      const stream = {
        ...base,
        identity: {
          ...base.identity,
          capabilities: [pluginServersCapability],
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
            },
          },
        },
      } as RunnerAuxiliaryStream;
      hub.attach(peer, stream);
      const serverId = createIntegrationId("server");
      const opening = hub.openMcpSession({
        launch: { type: "streamable-http", url: "http://127.0.0.1:9000/mcp", headers: {} },
        runnerId,
        serverId,
        onclose: () => undefined,
        onmessage: () => undefined,
        secrets: {},
        signal: new AbortController().signal,
      });
      const request = peer.sent.find(({ type }) => type === "host.integrations.mcp.open")!;
      if (request.type !== "host.integrations.mcp.open") throw new Error("Missing MCP open frame");
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.mcp.opened",
        sessionId: request.sessionId,
      });
      const session = await opening;
      const closing = raced ? undefined : session.close();
      const concurrentClose = raced ? undefined : session.close();
      const outcome = closing?.catch((error: unknown) => error);
      const concurrentOutcome = concurrentClose?.catch((error: unknown) => error);
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.mcp.closed",
        sessionId: request.sessionId,
        confirmed,
        error: { code: "failed", message: "Runner exit report" },
      });
      if (confirmed) {
        await expect(outcome).resolves.toBeUndefined();
        await expect(concurrentOutcome).resolves.toBeUndefined();
      } else {
        if (outcome) expect(await outcome).toMatchObject({ reason: "outcome_unknown" });
        if (concurrentOutcome)
          expect(await concurrentOutcome).toMatchObject({
            name: "OpensteerError",
            reason: "outcome_unknown",
          });
        await expect(hub.stopMcpServer(runnerId, serverId)).rejects.toMatchObject({
          code: "outcome-unknown",
        });
      }
    },
  );

  describe("a 0.1.808 Runner (kept for 0.1.808)", () => {
    const released = (capabilities: readonly string[]) => {
      const base = integrationsStream({ runnerId });
      return {
        ...base,
        identity: {
          ...base.identity,
          capabilities,
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
            },
          },
        },
      } as RunnerAuxiliaryStream;
    };
    const pluginId = "app_0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    const open = (serverId: string) =>
      hub.openMcpSession({
        launch: { type: "streamable-http", url: "http://127.0.0.1:9000/mcp", headers: {} },
        runnerId,
        serverId: serverId as IntegrationServerId,
        onclose: () => undefined,
        onmessage: () => undefined,
        secrets: {},
        signal: new AbortController().signal,
      });

    it("opens no MCP session on it, a migrated server's included, and says to update it", async () => {
      const peer = controlPeer();
      hub.attach(peer, released(releasedRunnerCapabilities));
      // It never confirms a session's close (0.1.808 `local-mcp-servers.ts` `close` emits nothing),
      // so a session opened there could only end unknown; and it ends its connection on a plugin's ID.
      for (const serverId of [pluginId, createIntegrationId("server")])
        await expect(open(serverId)).rejects.toMatchObject({
          code: "failed",
          message: pluginServersUpdateReason,
        });
      expect(peer.sent).toEqual([]);
    });

    it("settles a stale MCP stop as outcome-unknown immediately without sending close when plugin-servers-v1 is absent", async () => {
      const peer = controlPeer();
      const stream = released(releasedRunnerCapabilities);
      hub.attach(peer, stream);
      const fence = hub.mcpServerFence(runnerId);
      expect(fence).toMatchObject({
        runnerId,
        runnerBootId: stream.fence.bootId,
        runnerConnectionId: stream.fence.auxiliaryStreamId,
        withoutPluginServers: pluginServersUpdateReason,
      });
      const attemptId = globalThis.crypto.randomUUID();
      const serverId = createIntegrationId("server");
      const stopFence = {
        id: attemptId,
        runnerConnectionId: stream.fence.auxiliaryStreamId,
        runnerBootId: stream.fence.bootId,
      };
      await expect(hub.stopMcpServer(runnerId, serverId, stopFence)).rejects.toMatchObject({
        code: "outcome-unknown",
      });
      // A second call on the same stream also settles immediately with no frame sent.
      await expect(hub.stopMcpServer(runnerId, serverId, stopFence)).rejects.toMatchObject({
        code: "outcome-unknown",
      });
      expect(peer.sent).toEqual([]);
    });

    it("opens a plugin's server by its ID on a Runner of this tree", () => {
      const peer = controlPeer();
      hub.attach(peer, released([...releasedRunnerCapabilities, pluginServersCapability]));
      void open(pluginId).catch(() => undefined);
      expect(peer.sent.map(({ type }) => type)).toEqual(["host.integrations.mcp.open"]);
    });

    it.each(["android", "ios"] as const)(
      "opens nothing on a %s phone, which runs no plugin server",
      async (platform) => {
        const peer = controlPeer();
        const base = integrationsStream({ runnerId });
        hub.attach(peer, {
          ...base,
          identity: {
            ...base.identity,
            capabilities: [],
            modules: { integrations: { platform, protocolVersion: 4 } },
          },
        } as RunnerAuxiliaryStream);
        const fence = hub.mcpServerFence(runnerId);
        expect(fence).toMatchObject({ phone: true });
        expect(fence?.withoutPluginServers).toBeUndefined();
        await expect(open(pluginId)).rejects.toMatchObject({
          code: "failed",
          message: pluginServersPhoneReason,
        });
        expect(peer.sent).toEqual([]);
      },
    );

    it("reads a close without `confirmed` as unconfirmed, and a stray one as nothing", async () => {
      const peer = controlPeer();
      const stream = released([...releasedRunnerCapabilities, pluginServersCapability]);
      hub.attach(peer, stream);
      const serverId = createIntegrationId("server");
      const opening = open(serverId);
      const request = peer.sent.find(({ type }) => type === "host.integrations.mcp.open")!;
      if (request.type !== "host.integrations.mcp.open") throw new Error("Missing MCP open frame");
      // The shape 0.1.808's `module-handler.ts` `#refuseMcp` sends.
      const closed = {
        ...stream.fence,
        module: "integrations" as const,
        type: "runner.integrations.mcp.closed" as const,
        error: {
          code: "failed" as const,
          message: "The selected computer does not offer an MCP executor.",
        },
      };
      await hub.handleMessage(peer, stream, { ...closed, sessionId: request.sessionId });
      await expect(opening).rejects.toMatchObject({
        code: "outcome-unknown",
        message: "The computer did not confirm the MCP session ended.",
      });
      // From an old peer, for no session this Home opened: read, and nothing ends.
      const stray = released(releasedRunnerCapabilities);
      const strayPeer = controlPeer();
      hub.attach(strayPeer, stray);
      await expect(
        hub.handleMessage(strayPeer, stray, {
          ...closed,
          ...stray.fence,
          module: "integrations",
          sessionId: globalThis.crypto.randomUUID(),
        }),
      ).resolves.toBeUndefined();
      expect(strayPeer.closes).toEqual([]);
    });
  });

  function invokeInput(overrides: Partial<ComputerAppInvokeInput> = {}): ComputerAppInvokeInput {
    return {
      access: "read",
      arguments: { limit: 25 },
      contract,
      definitionId: messages,
      effect: "read",
      operation: "query_messages",
      runnerId,
      ...overrides,
    };
  }

  describe("a Windows or Linux computer's desktop entry", () => {
    const heldSeat = PhysicalInputSeatLeaseSchema.parse({
      leaseId: "00000000-0000-4000-8000-0000000000c1",
      graphicalSessionId: "windows:1",
      state: "held",
      holder: {
        sessionId: "cus_00000000-0000-4000-8000-0000000000c2",
        runId: "run_00000000-0000-4000-8000-0000000000c3",
      },
      consent: {
        scope: "app",
        appKey: "windows:desktop:c:\\windows\\system32\\notepad.exe",
        grantedAt: "2026-12-14T09:00:00.000Z",
        expiresAt: "2026-12-14T09:10:00.000Z",
      },
      since: "2026-12-14T09:00:00.000Z",
    });
    const desktop: MachineAppStatus = {
      definitionId: "macos-app",
      desktopSession: "interactive",
      inputSeat: heldSeat,
      desktopCapabilities: { tree: true, screenshots: true, video: false, ownerViews: false },
      operations: [
        { detail: null, operation: "observe", remedy: null, state: "ready" },
        {
          detail: "Allow remote control in the desktop's sharing prompt.",
          operation: "act",
          remedy: null,
          remedyCode: "linux-portal-remote-desktop",
          state: "permission-required",
        },
      ],
    };

    function attachDesktop() {
      known.add("macos-app");
      const peer = controlPeer();
      const base = integrationsStream({ runnerId });
      const stream = {
        ...base,
        identity: {
          ...base.identity,
          modules: {
            integrations: {
              platform: "win32",
              protocolVersion: runnerIntegrationsProtocolVersion,
              computerUseVersion: 2,
              computerUseDriver: {
                protocolVersion: 12,
                backend: "windows",
                inputScope: "shared-desktop",
                backgroundControl: false,
                sharedDesktopInput: true,
              },
            },
          },
        },
      } as RunnerAuxiliaryStream;
      hub.attach(peer, stream);
      return { peer, stream };
    }

    it.each([
      {
        name: "seat",
        change: (app: MachineAppStatus): MachineAppStatus => ({
          ...app,
          inputSeat: {
            leaseId: null,
            graphicalSessionId: "windows:1",
            state: "free",
            holder: null,
            consent: null,
            since: "2026-12-14T09:01:00.000Z",
            reason: "released",
          },
        }),
      },
      {
        name: "desktop session",
        change: (app: MachineAppStatus): MachineAppStatus => ({
          ...app,
          desktopSession: "secure-desktop",
        }),
      },
      {
        name: "capability",
        change: (app: MachineAppStatus): MachineAppStatus => ({
          ...app,
          desktopCapabilities: { tree: true, screenshots: true, video: true, ownerViews: false },
        }),
      },
      {
        name: "remedy code",
        change: (app: MachineAppStatus): MachineAppStatus => ({
          ...app,
          operations: app.operations.map((operation) =>
            operation.operation === "act"
              ? { ...operation, remedyCode: "linux-portal-unavailable" as const }
              : operation,
          ),
        }),
      },
    ])("announces a report that changes only its $name", async ({ change }) => {
      const { peer, stream } = attachDesktop();
      await hub.handleMessage(peer, stream, statusFrame(stream, [desktop]));
      const before = changed;
      // The very same report, its keys in another order, is not news.
      const reordered = Object.fromEntries(
        Object.entries(desktop).reverse(),
      ) as unknown as MachineAppStatus;
      await hub.handleMessage(peer, stream, statusFrame(stream, [reordered]));
      expect(changed).toBe(before);

      const next = change(desktop);
      await hub.handleMessage(peer, stream, statusFrame(stream, [next]));
      expect(changed).toBe(before + 1);
      expect(hub.appStatus(runnerId, "macos-app")).toEqual(next);
      expect(hub.reportedInputSeat(runnerId)).toEqual(next.inputSeat ?? null);
    });
  });

  it("negotiates live receiver and authority status and clears them on loss", async () => {
    const peer = controlPeer();
    const base = integrationsStream({ runnerId });
    const stream = {
      ...base,
      identity: {
        ...base.identity,
        modules: {
          integrations: { platform: "darwin", protocolVersion: 5, loginText: 1, passwordSignIn: 2 },
        },
      },
    } as RunnerAuxiliaryStream;
    hub.attach(peer, stream);
    expect(changedRunners).toEqual([runnerId]);
    expect(hub.loginReceiver(runnerId)).toBeNull();
    expect(hub.passwordSignInSupported(runnerId)).toBe(false);
    const key = {
      version: 1 as const,
      connectionId: "helper-1",
      connectionGeneration: 1,
      publicKey: "B" + "A".repeat(86),
    };
    await hub.handleMessage(peer, stream, {
      ...stream.fence,
      module: "integrations",
      type: "runner.integrations.status",
      apps: [],
      loginText: key,
      passwordSignIn: 2,
    });
    expect(hub.loginReceiver(runnerId)).toEqual(key);
    expect(hub.passwordSignInSupported(runnerId)).toBe(true);
    expect(await hub.sendPasswordSignIn(runnerId, { type: "card.probe" })).toEqual({
      type: "unavailable",
    });
    expect(peer.sent.some((frame) => frame.type === "host.integrations.password-sign-in")).toBe(
      false,
    );
    const probe = hub.sendPasswordSignIn(runnerId, {
      type: "signin.probe",
      site: "https://example.com",
    });
    await vi.advanceTimersByTimeAsync(1);
    const frame = peer.sent.find((frame) => frame.type === "host.integrations.password-sign-in");
    if (!frame || frame.type !== "host.integrations.password-sign-in")
      throw new Error("No probe frame");
    await hub.handleMessage(peer, stream, {
      ...stream.fence,
      module: "integrations",
      type: "runner.integrations.password-sign-in-result",
      requestId: frame.requestId,
      result: { type: "signin.probe.result", passwords: "has-login" },
    });
    expect(await probe).toEqual({ type: "signin.probe.result", passwords: "has-login" });
    hub.detach(peer, "transport-disconnected");
    expect(hub.loginReceiver(runnerId)).toBeNull();
    expect(hub.passwordSignInSupported(runnerId)).toBe(false);
  });

  describe("status", () => {
    it("distinguishes a new stream from an empty report and forgets that fact on reconnect", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      expect(hub.reportsApp(runnerId, messages)).toBe("offline");
      hub.attach(peer, stream);
      expect(hub.reportsApp(runnerId, messages)).toBe("connecting");
      await hub.handleMessage(peer, stream, statusFrame(stream, []));
      expect(hub.reportsApp(runnerId, messages)).toBe("absent");
      await hub.handleMessage(
        peer,
        stream,
        statusFrame(stream, [
          {
            definitionId: messages,
            operations: [
              {
                operation: "query_messages",
                state: "permission-required",
                remedy: null,
                detail: "Allow access on this device.",
              },
            ],
          },
        ]),
      );
      expect(hub.reportsApp(runnerId, messages)).toBe("reported");
      expect(hub.reportsApp(runnerId, "unknown-app")).toBe("absent");
      hub.detach(peer, "transport-disconnected");
      expect(hub.reportsApp(runnerId, messages)).toBe("offline");
      hub.attach(controlPeer(), integrationsStream({ runnerId }));
      expect(hub.reportsApp(runnerId, messages)).toBe("connecting");
    });

    it.each([true, false])(
      "scopes session reports to the negotiated Mac entry (%s)",
      async (negotiated) => {
        known = new Set(["macos-app", messages]);
        const peer = controlPeer();
        const initial = integrationsStream({ runnerId });
        const stream = {
          ...initial,
          identity: {
            ...initial.identity,
            modules: {
              integrations: {
                platform: "darwin" as const,
                protocolVersion: runnerIntegrationsProtocolVersion,
                ...(negotiated ? { macSessionVersion: 1 as const } : {}),
              },
            },
          },
        };
        hub.attach(peer, stream);
        expect(runnerAuxiliaryWelcome(stream).macSessionVersion).toBe(negotiated ? 1 : undefined);
        const mac = {
          definitionId: "macos-app",
          operations: [{ ...ready(messages).operations[0]!, operation: "observe" }],
        };
        const send = (macSession: "interactive" | "locked") =>
          hub.handleMessage(
            peer,
            stream,
            statusFrame(stream, [
              { ...mac, macSession },
              { ...ready(messages), macSession },
            ]),
          );
        await send("interactive");
        const before = changed;
        await send("locked");
        await send("locked");
        expect(changed).toBe(before + (negotiated ? 1 : 0));
        expect(hub.appStatus(runnerId, "macos-app")).toEqual(
          negotiated ? { ...mac, macSession: "locked" } : mac,
        );
        expect(hub.appStatus(runnerId, messages)).toEqual(ready(messages));
        hub.detach(peer, "transport-disconnected");
        expect(hub.status(runnerId)).toBeNull();
      },
    );

    it("keeps the last status, drops unknown definitions and stays quiet when it repeats", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const apps = [ready(messages), ready("apple-notes")];
      await hub.handleMessage(peer, stream, statusFrame(stream, apps));
      expect(hub.status(runnerId)).toEqual([ready(messages)]);
      expect(hub.appStatus(runnerId, messages)).toEqual(ready(messages));
      expect(hub.appStatus(runnerId, "apple-notes")).toBeNull();
      expect(changed).toBe(2);

      await hub.handleMessage(peer, stream, statusFrame(stream, apps));
      expect(changed).toBe(2);

      await hub.handleMessage(
        peer,
        stream,
        statusFrame(stream, [
          {
            definitionId: messages,
            operations: [
              {
                detail: "Messages needs Full access.",
                operation: "query_messages",
                remedy: "full-disk-access",
                state: "permission-required",
              },
            ],
          },
        ]),
      );
      expect(changed).toBe(3);
      expect(hub.appStatus(runnerId, messages)?.operations[0]?.state).toBe("permission-required");
    });

    it("forgets what a detached computer reported", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      await hub.handleMessage(peer, stream, statusFrame(stream, [ready(messages)]));
      hub.detach(peer, "transport-disconnected");
      expect(hub.status(runnerId)).toBeNull();
      expect(hub.appStatus(runnerId, messages)).toBeNull();
      expect(changed).toBe(3);
    });

    it("drops app readiness with duplicate or unknown catalog operations", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const operation = ready(messages).operations[0]!;

      await hub.handleMessage(
        peer,
        stream,
        statusFrame(stream, [{ definitionId: messages, operations: [operation, operation] }]),
      );
      expect(hub.appStatus(runnerId, messages)).toBeNull();

      await hub.handleMessage(
        peer,
        stream,
        statusFrame(stream, [
          {
            definitionId: messages,
            operations: [{ ...operation, operation: "delete_everything" }],
          },
        ]),
      );
      expect(hub.appStatus(runnerId, messages)).toBeNull();
    });

    it("refuses a frame from a stream it never admitted", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      await expect(hub.handleMessage(peer, stream, statusFrame(stream, []))).rejects.toThrow(
        "not attached",
      );
    });
  });

  it.each([false, true])(
    "projects phone shared input only when advertised: %s",
    async (sharedInput) => {
      const initial = integrationsStream({ runnerId });
      const stream = {
        ...initial,
        identity: {
          ...initial.identity,
          modules: {
            integrations: {
              platform: "android" as const,
              protocolVersion: 4,
              ...(sharedInput ? { sharedInput: 1 as const } : {}),
            },
          },
        },
      };
      const peer = controlPeer();
      hub.attach(peer, stream);
      await hub.handleMessage(peer, stream, { ...statusFrame(stream, []), displayAvailable: true });
      const live = hub.displayStream(runnerId);
      expect(live).toMatchObject(sharedInput ? { sharedInput: 1 } : {});
      expect(live && live !== "unsupported" ? live.sharedInput : undefined).toBe(
        sharedInput ? 1 : undefined,
      );
    },
  );

  describe("Mac window video", () => {
    // What a Mac's Runner advertises in production: the shared owner-view
    // version in its descriptor and, from its helper, in its status.
    async function attachMac(ownerViewVersion: number | undefined) {
      known = new Set(["macos-app"]);
      const initial = integrationsStream({ runnerId });
      const stream = {
        ...initial,
        identity: {
          ...initial.identity,
          modules: {
            integrations: {
              platform: "darwin" as const,
              protocolVersion: runnerIntegrationsProtocolVersion,
              computerUseVersion: 2 as const,
              macWindowVideoVersion: 1 as const,
              displayProfile: 1 as const,
              ...(ownerViewVersion === undefined ? {} : { ownerViewVersion }),
            },
          },
        },
      };
      const peer = controlPeer();
      hub.attach(peer, stream);
      await hub.handleMessage(peer, stream, {
        ...statusFrame(stream, [ready("macos-app")]),
        ...(ownerViewVersion === undefined ? {} : { ownerViewVersion }),
        displayAvailable: true,
      });
    }

    it("streams a Mac on the owner-view version Macs ship with", async () => {
      await attachMac(macOwnerViewVersion);
      expect(hub.displayStream(runnerId)).toMatchObject({ mac: true, displayProfile: 1 });
    });

    it("still streams a Mac on owner-view version 2", async () => {
      await attachMac(2);
      expect(hub.displayStream(runnerId)).toMatchObject({ mac: true, displayProfile: 1 });
    });

    it("reads a Mac whose helper has not answered as still connecting, then supported once it does", async () => {
      const initial = integrationsStream({ runnerId });
      const stream = {
        ...initial,
        identity: {
          ...initial.identity,
          modules: {
            integrations: {
              platform: "darwin" as const,
              protocolVersion: runnerIntegrationsProtocolVersion,
              computerUseVersion: 2 as const,
              macWindowVideoVersion: 1 as const,
              displayProfile: 1 as const,
              ownerViewVersion: macOwnerViewVersion,
            },
          },
        },
      };
      const peer = controlPeer();
      hub.attach(peer, stream);
      // The first status went out before the helper's handshake.
      await hub.handleMessage(peer, stream, {
        ...statusFrame(stream, [ready(messages)]),
        ownerViewPending: true,
        displayAvailable: false,
      });
      expect(hub.reportsApp(runnerId, messages)).toBe("reported");
      expect(hub.ownerViewSupported(runnerId)).toBe(false);
      expect(hub.ownerViewReported(runnerId)).toBe(false);
      // The helper answers: the same stream, no restart.
      await hub.handleMessage(peer, stream, {
        ...statusFrame(stream, [ready(messages)]),
        ownerViewVersion: macOwnerViewVersion,
        displayAvailable: true,
      });
      expect(hub.ownerViewSupported(runnerId)).toBe(true);
      expect(hub.ownerViewReported(runnerId)).toBe(true);
      expect(hub.displayStream(runnerId)).toMatchObject({ mac: true, displayProfile: 1 });
    });

    it("reads a Mac whose helper answered without the owner-view version as unsupported", async () => {
      await attachMac(undefined);
      expect(hub.ownerViewReported(runnerId)).toBe(true);
      expect(hub.ownerViewSupported(runnerId)).toBe(false);
    });

    it("leaves a stream whose socket is already closing to its own close and reason", async () => {
      const detached: string[] = [];
      const owned = new ComputerAppHub({
        knownDefinitionIds: () => known,
        onChanged: () => undefined,
        onRunnerDetached: (_id, reason) => detached.push(reason),
      });
      const closing = controlPeer({ notSubmitted: null });
      const stream = integrationsStream({ runnerId });
      owned.attach(closing, stream);
      const stop = {
        ...stream.fence,
        module: "integrations" as const,
        type: "host.integrations.media.stop" as const,
        streamId: DisplayStreamIdSchema.parse(`dsp_${globalThis.crypto.randomUUID()}`),
      };
      expect(await owned.sendIntegrationsMediaControl(stop)).toBe(false);
      // Its close names a Runner restarting, which every owner view is told.
      expect(detached).toEqual([]);
      expect(closing.closes).toEqual([]);
      owned.detach(closing, "device-restarting");
      expect(detached).toEqual(["device-restarting"]);

      // A socket the Home must close itself (a slow consumer) is retired at once.
      const slow = controlPeer({ notSubmitted: { code: 4009, reason: "slow module consumer" } });
      const next = integrationsStream({ runnerId });
      owned.attach(slow, next);
      expect(
        await owned.sendIntegrationsMediaControl({
          ...stop,
          ...next.fence,
          module: "integrations",
        }),
      ).toBe(false);
      expect(detached).toEqual(["device-restarting", "transport-disconnected"]);
      expect(slow.closes).toEqual([{ code: 4009, reason: "slow module consumer" }]);
    });

    it.each([undefined, 1, macOwnerViewVersion + 1])(
      "refuses a Mac whose owner-view version is %s",
      async (ownerViewVersion) => {
        await attachMac(ownerViewVersion);
        expect(hub.displayStream(runnerId)).toBe("unsupported");
      },
    );
  });

  describe("Windows and Linux window video", () => {
    // A Windows or Linux Runner promises window video when its desktop's v12 driver streams it,
    // and reports the display available from that driver; it has no owner views at all.
    async function attachPortable(input: {
      readonly platform: "win32" | "linux";
      readonly video: boolean;
      readonly displayAvailable: boolean;
    }) {
      known = new Set(["macos-app"]);
      const initial = integrationsStream({ runnerId });
      const stream = {
        ...initial,
        identity: {
          ...initial.identity,
          modules: {
            integrations: {
              platform: input.platform,
              protocolVersion: runnerIntegrationsProtocolVersion,
              computerUseVersion: 2 as const,
              computerUseDriver: {
                protocolVersion: 12,
                backend:
                  input.platform === "win32" ? ("windows" as const) : ("linux-wayland" as const),
                inputScope: "shared-desktop" as const,
                backgroundControl: false,
                sharedDesktopInput: true,
              },
              ...(input.video
                ? { macWindowVideoVersion: 1 as const, displayProfile: 1 as const }
                : {}),
            },
          },
        },
      };
      const peer = controlPeer();
      hub.attach(peer, stream);
      await hub.handleMessage(peer, stream, {
        ...statusFrame(stream, []),
        displayAvailable: input.displayAvailable,
      });
    }

    it.each(["win32", "linux"] as const)(
      "streams a %s computer whose driver streams video, without owner views",
      async (platform) => {
        await attachPortable({ platform, video: true, displayAvailable: true });
        const stream = hub.displayStream(runnerId);
        expect(stream).toMatchObject({ nativeWindow: true, displayProfile: 1 });
        // Never a Mac: no Mac owner input or helper path is offered.
        expect(stream).not.toHaveProperty("mac");
      },
    );

    it("refuses a computer whose driver streams no video, or has not said it can now", async () => {
      await attachPortable({ platform: "win32", video: false, displayAvailable: true });
      expect(hub.displayStream(runnerId)).toBe("unsupported");
      await attachPortable({ platform: "linux", video: true, displayAvailable: false });
      expect(hub.displayStream(runnerId)).toBe("unsupported");
    });
  });

  describe("invoking", () => {
    it("answers offline when no stream is attached, without sending anything", async () => {
      expect(await hub.invoke(invokeInput())).toEqual({
        code: "offline",
        kind: "error",
        message: "That computer is offline.",
        retryable: true,
      });
    });

    it("sends one fenced invoke and resolves with its value", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(invokeInput());
      await vi.advanceTimersByTimeAsync(0);
      const sent = peer.sent[0];
      expect(sent).toMatchObject({
        access: "read",
        arguments: { limit: 25 },
        auxiliaryStreamId: stream.fence.auxiliaryStreamId,
        contract,
        definitionId: messages,
        module: "integrations",
        operation: "query_messages",
        timeoutMs: 60_000,
        type: "host.integrations.invoke",
      });
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, lastRequestId(peer), { kind: "ok", value: { conversations: [] } }),
      );
      expect(await pending).toEqual({ kind: "ok", value: { conversations: [] } });
    });

    it.each([
      ["invalid-arguments", false],
      ["permission-required", false],
      ["unsupported", false],
      ["busy", true],
      ["failed", false],
      ["outcome-unknown", false],
    ] as const)("passes a %s result through as retryable=%s", async (code, retryable) => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(invokeInput());
      await vi.advanceTimersByTimeAsync(0);
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, lastRequestId(peer), {
          code: code satisfies ComputerAppErrorCode,
          kind: "error",
          message: "Messages said no.",
        }),
      );
      expect(await pending).toEqual({
        code,
        kind: "error",
        message: "Messages said no.",
        retryable,
      });
    });

    it("refuses a fifth concurrent call and frees the slot when one finishes", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const inFlight: Promise<ComputerAppInvokeOutcome>[] = [];
      for (let index = 0; index < 4; index += 1) inFlight.push(hub.invoke(invokeInput()));
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.sent).toHaveLength(4);

      expect(await hub.invoke(invokeInput())).toEqual({
        code: "busy",
        kind: "error",
        message: "That computer is already running as many requests as it accepts.",
        retryable: true,
      });
      expect(peer.sent).toHaveLength(4);

      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, lastRequestId(peer), { kind: "ok", value: null }),
      );
      expect(await inFlight[3]).toEqual({ kind: "ok", value: null });
      const admitted = hub.invoke(invokeInput());
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.sent).toHaveLength(5);
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, lastRequestId(peer), { kind: "ok", value: 1 }),
      );
      expect(await admitted).toEqual({ kind: "ok", value: 1 });
    });

    it("gives up on a read at its deadline and tells the computer to stop", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(invokeInput({ timeoutMs: 5_000 }));
      await vi.advanceTimersByTimeAsync(0);
      const requestId = lastRequestId(peer);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({
        code: "lost",
        kind: "error",
        message: "That computer did not answer in time.",
        retryable: true,
      });
      expect(peer.sent.at(-1)).toMatchObject({
        module: "integrations",
        requestId,
        type: "host.integrations.cancel",
      });
    });

    it("reports a write whose deadline passed as unknown rather than failed", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(
        invokeInput({ effect: "write", operation: "send_message", timeoutMs: 5_000 }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "That computer did not answer in time.",
        retryable: false,
      });
    });

    it("caps the deadline the computer is given at the protocol maximum", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(invokeInput({ timeoutMs: 600_000 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.sent[0]).toMatchObject({ timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await pending).kind).toBe("error");
    });

    it("answers an aborted read as lost and an aborted write as unknown", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const readAbort = new AbortController();
      const writeAbort = new AbortController();
      const read = hub.invoke(invokeInput({ signal: readAbort.signal }));
      const write = hub.invoke(
        invokeInput({ effect: "write", operation: "send_message", signal: writeAbort.signal }),
      );
      await vi.advanceTimersByTimeAsync(0);
      readAbort.abort();
      writeAbort.abort();
      expect(await read).toEqual({
        code: "lost",
        kind: "error",
        message: "The request was cancelled.",
        retryable: true,
      });
      expect(await write).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "The request was cancelled.",
        retryable: false,
      });
      expect(
        peer.sent.filter((message) => message.type === "host.integrations.cancel"),
      ).toHaveLength(2);
    });

    it("sends nothing for a call that was already cancelled", async () => {
      const peer = controlPeer();
      hub.attach(peer, integrationsStream({ runnerId }));
      const aborted = AbortSignal.abort();
      expect(await hub.invoke(invokeInput({ effect: "write", signal: aborted }))).toEqual({
        code: "lost",
        kind: "error",
        message: "The request was cancelled before it was sent.",
        retryable: true,
      });
      expect(peer.sent).toHaveLength(0);
    });

    it("reports a rejected write submission as unknown because delivery was attempted", async () => {
      const peer = controlPeer({ fail: true });
      hub.attach(peer, integrationsStream({ runnerId }));
      expect(await hub.invoke(invokeInput({ effect: "write", operation: "send_message" }))).toEqual(
        {
          code: "outcome-unknown",
          kind: "error",
          message: "That computer's connection ended while the request was being sent.",
          retryable: false,
        },
      );
    });

    it("keeps a write retryable when the socket refuses it before submission", async () => {
      let peer!: ReturnType<typeof controlPeer>;
      peer = controlPeer({
        notSubmitted: { code: 4009, reason: "slow module consumer" },
        // A transport may publish its close immediately. The invoke must be
        // settled as unsent before that detach applies the in-flight loss rule.
        onClose: () => hub.detach(peer, "transport-disconnected"),
      });
      hub.attach(peer, integrationsStream({ runnerId }));
      expect(await hub.invoke(invokeInput({ effect: "write", operation: "send_message" }))).toEqual(
        {
          code: "offline",
          kind: "error",
          message: "That computer's connection ended before the request was sent.",
          retryable: true,
        },
      );
      expect(peer.sent).toHaveLength(0);
      expect(peer.closes).toEqual([{ code: 4009, reason: "slow module consumer" }]);
    });

    it("keeps a rejected read submission retryable", async () => {
      const peer = controlPeer({ fail: true });
      hub.attach(peer, integrationsStream({ runnerId }));
      expect(await hub.invoke(invokeInput())).toEqual({
        code: "offline",
        kind: "error",
        message: "That computer's connection ended while the request was being sent.",
        retryable: true,
      });
    });

    it("ends a read as lost and a write as unknown when the stream goes", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const read = hub.invoke(invokeInput());
      const write = hub.invoke(invokeInput({ effect: "write", operation: "send_message" }));
      await vi.advanceTimersByTimeAsync(0);
      hub.detach(peer, "transport-disconnected");
      expect(await read).toEqual({
        code: "lost",
        kind: "error",
        message: "That computer went offline.",
        retryable: true,
      });
      expect(await write).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "That computer went offline.",
        retryable: false,
      });
    });

    it("says a revoked computer was removed rather than that it went offline", async () => {
      const peer = controlPeer();
      hub.attach(peer, integrationsStream({ runnerId }));
      const pending = hub.invoke(invokeInput());
      await vi.advanceTimersByTimeAsync(0);
      hub.detachRunner(runnerId, "revoked");
      expect(await pending).toEqual({
        code: "lost",
        kind: "error",
        message: "That computer was removed.",
        retryable: true,
      });
      expect(peer.closes).toEqual([{ code: 4003, reason: "integrations stream revoked" }]);
    });

    it("ends a superseded stream's calls and starts the new one empty", async () => {
      const first = controlPeer();
      const firstStream = integrationsStream({ runnerId });
      hub.attach(first, firstStream);
      await hub.handleMessage(first, firstStream, statusFrame(firstStream, [ready(messages)]));
      const pending = hub.invoke(invokeInput({ effect: "write", operation: "send_message" }));
      await vi.advanceTimersByTimeAsync(0);
      const stale = lastRequestId(first);

      // What the registry does on supersession: the old stream is reported lost
      // and the new one attaches.
      hub.detachRunner(runnerId, "superseded");
      const second = controlPeer();
      const secondStream = integrationsStream({ runnerId });
      hub.attach(second, secondStream);

      expect(await pending).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "That computer went offline.",
        retryable: false,
      });
      expect(hub.status(runnerId)).toEqual([]);
      // The old computer's answer arrives late; it belongs to nothing here.
      await expect(
        hub.handleMessage(
          first,
          firstStream,
          resultFrame(firstStream, stale, { kind: "ok", value: "sent" }),
        ),
      ).rejects.toThrow("not attached");
      expect(hub.status(runnerId)).toEqual([]);
    });

    it("ignores a result whose request this stream no longer holds", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const pending = hub.invoke(invokeInput());
      await vi.advanceTimersByTimeAsync(0);
      const requestId = lastRequestId(peer);
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, requestId, { kind: "ok", value: "first" }),
      );
      expect(await pending).toEqual({ kind: "ok", value: "first" });
      // A duplicate, and an id this Host never minted, are both simply dropped.
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, requestId, { kind: "ok", value: "second" }),
      );
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, "cai:unknown" as RunnerAuxiliaryRequestId, {
          kind: "ok",
          value: "third",
        }),
      );
    });
  });

  describe("admission", () => {
    it("serialises one computer's turns", async () => {
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = hub.withRunnerAdmission(runnerId, async () => {
        order.push("first-in");
        await gate;
        order.push("first-out");
      });
      const second = hub.withRunnerAdmission(runnerId, () => {
        order.push("second");
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["first-in"]);
      release();
      await Promise.all([first, second]);
      expect(order).toEqual(["first-in", "first-out", "second"]);
    });

    it("lets go of the turn once the frame is sent, before the answer arrives", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const order: string[] = [];
      const sent = await hub.withRunnerAdmission(runnerId, async () => {
        order.push("admitted");
        return hub.send(invokeInput());
      });
      await hub.withRunnerAdmission(runnerId, () => {
        order.push("disconnect");
      });
      expect(order).toEqual(["admitted", "disconnect"]);
      await hub.handleMessage(
        peer,
        stream,
        resultFrame(stream, lastRequestId(peer), { kind: "ok", value: "late" }),
      );
      expect(await sent.outcome).toEqual({ kind: "ok", value: "late" });
    });

    it("drops a peer whose invoke submission stalls and releases admission", async () => {
      let settleSend!: () => void;
      const stalled = new Promise<void>((resolve) => {
        settleSend = resolve;
      });
      const peer = controlPeer({ send: () => stalled });
      hub.attach(peer, integrationsStream({ runnerId }));
      const order: string[] = [];
      const first = hub.withRunnerAdmission(runnerId, async () => {
        order.push("invoke");
        return hub.send(
          invokeInput({ effect: "write", operation: "send_message", timeoutMs: 1_000 }),
        );
      });
      const second = hub.withRunnerAdmission(runnerId, () => {
        order.push("queued");
      });

      await vi.advanceTimersByTimeAsync(computerAppSubmitTimeoutMs);
      const sent = await first;
      await second;
      expect(await sent.outcome).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "That computer's connection stalled while the request was being sent.",
        retryable: false,
      });
      expect(order).toEqual(["invoke", "queued"]);
      expect(peer.closes).toEqual([
        { code: 1011, reason: "integrations stream submission timed out" },
      ]);
      expect(hub.status(runnerId)).toBeNull();

      settleSend();
      await vi.advanceTimersByTimeAsync(1);
      expect(await sent.outcome).toMatchObject({ code: "outcome-unknown" });
      expect(peer.closes).toHaveLength(1);
    });
  });

  describe("computer use", () => {
    function computerUseInput(overrides: Partial<ComputerUseSendInput> = {}): ComputerUseSendInput {
      return {
        access: "read",
        app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
        operation: "observe",
        params: {},
        runId: createId("run"),
        runnerId,
        sessionId: mintComputerUseSessionId(),
        threadTitle: null,
        ...overrides,
      };
    }

    it.each([true, false])(
      "limits Run eligibility to negotiated Mac peers (%s)",
      async (negotiated) => {
        const peer = controlPeer();
        const initial = integrationsStream({ runnerId });
        const stream = {
          ...initial,
          identity: {
            ...initial.identity,
            modules: {
              integrations: {
                platform: "darwin" as const,
                protocolVersion: runnerIntegrationsProtocolVersion,
                ...(negotiated ? { macSessionVersion: 1 as const } : {}),
              },
            },
          },
        };
        hub.attach(peer, stream);
        const sent = await hub.sendComputerUse(computerUseInput({ allowLockedUse: true }));
        const frame = peer.sent.find(
          (message) => message.type === "host.integrations.computer-use",
        );
        expect(frame).toBeDefined();
        expect(frame?.allowLockedUse).toBe(negotiated ? true : undefined);
        hub.detach(peer, "transport-disconnected");
        await sent.outcome;
      },
    );

    /** The last computer-use frame a peer was sent. */
    function lastComputerUseRequestId(
      peer: ReturnType<typeof controlPeer>,
    ): RunnerAuxiliaryRequestId {
      const frames = peer.sent.filter(
        (message) => message.type === "host.integrations.computer-use",
      );
      const last = frames.at(-1);
      if (!last) throw new Error("No computer-use frame was sent.");
      return last.requestId;
    }

    it("keeps a fenced audit result after cancellation and bounds its retention", async () => {
      vi.useFakeTimers();
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const abort = new AbortController();
      const sent = await hub.sendComputerUse(
        computerUseInput({
          operation: "act",
          access: "read-write",
          timeoutMs: 1000,
          signal: abort.signal,
        }),
      );
      const id = lastComputerUseRequestId(peer);
      abort.abort();
      expect(await sent.outcome).toMatchObject({ code: "outcome-unknown", abandoned: "cancelled" });
      await hub.handleMessage(
        peer,
        stream,
        computerUseResultFrame(stream, id, {
          kind: "error",
          code: "outcome-unknown",
          message: "The actions may already have taken effect.",
        }),
      );
      const result = {
        kind: "ok" as const,
        value: { performed: ["Clicked Save"], error: { code: "failed", message: "Cancelled" } },
      };
      await hub.handleMessage(peer, stream, computerUseResultFrame(stream, id, result));
      expect(await sent.audit).toEqual(result);
      const nextAbort = new AbortController();
      const pending = await hub.sendComputerUse(
        computerUseInput({
          operation: "act",
          access: "read-write",
          timeoutMs: 1000,
          signal: nextAbort.signal,
        }),
      );
      nextAbort.abort();
      await pending.outcome;
      await vi.advanceTimersByTimeAsync(1000 + computerUseAnswerGraceMs);
      expect(await pending.audit).toMatchObject({ kind: "error", abandoned: "deadline" });
    });
    it("keeps cancelled audit collectors within the existing Runner capacity", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      for (let i = 0; i < 4; i++) {
        const abort = new AbortController();
        const sent = await hub.sendComputerUse(
          computerUseInput({ operation: "act", access: "read-write", signal: abort.signal }),
        );
        abort.abort();
        await sent.outcome;
      }
      const fifth = await hub.sendComputerUse(computerUseInput());
      expect(await fifth.outcome).toMatchObject({ kind: "error", code: "busy" });
    });
    it("delivers a computer-use result to the call waiting on that request", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const sent = await hub.sendComputerUse(computerUseInput());
      const requestId = lastComputerUseRequestId(peer);
      await hub.handleMessage(
        peer,
        stream,
        computerUseResultFrame(stream, requestId, { kind: "ok", value: { observationId: "obs" } }),
      );

      expect(await sent.outcome).toEqual({ kind: "ok", value: { observationId: "obs" } });
    });

    it("refuses a result from a superseded stream and keeps the call waiting", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const sent = await hub.sendComputerUse(computerUseInput());
      const requestId = lastComputerUseRequestId(peer);
      const stale = integrationsStream({ runnerId });

      await expect(
        hub.handleMessage(
          peer,
          stale,
          computerUseResultFrame(stream, requestId, { kind: "ok", value: {} }),
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      let settled = false;
      void sent.outcome.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
    });

    it("keeps computer use's own error vocabulary and retries only busy", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const sent = await hub.sendComputerUse(computerUseInput());
      await hub.handleMessage(
        peer,
        stream,
        computerUseResultFrame(stream, lastComputerUseRequestId(peer), {
          code: "stale-observation",
          kind: "error",
          message: "Observe again before acting.",
        }),
      );

      expect(await sent.outcome).toEqual({
        code: "stale-observation",
        kind: "error",
        message: "Observe again before acting.",
        retryable: false,
      });
    });

    it("sends close even when ordinary requests occupy every slot", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      for (let index = 0; index < 4; index += 1) {
        await hub.sendComputerUse(computerUseInput());
      }

      const close = await hub.sendComputerUse(
        computerUseInput({ access: null, app: null, operation: "close", params: {} }),
      );

      expect(peer.sent).toHaveLength(5);
      expect(peer.sent.at(-1)).toMatchObject({ operation: "close" });
      await hub.handleMessage(
        peer,
        stream,
        computerUseResultFrame(stream, lastComputerUseRequestId(peer), {
          kind: "ok",
          value: {},
        }),
      );
      await expect(close.outcome).resolves.toEqual({ kind: "ok", value: {} });
    });

    it("forwards a helper event only from the current fenced stream", async () => {
      const events: unknown[] = [];
      const owned = new ComputerAppHub({
        knownDefinitionIds: () => known,
        onChanged: () => undefined,
        onComputerUseEvent: (eventRunnerId, event) => events.push({ event, eventRunnerId }),
      });
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      const sessionId = mintComputerUseSessionId();
      owned.attach(peer, stream);

      await owned.handleMessage(peer, stream, {
        ...stream.fence,
        event: { event: "session.stopped", params: { reason: "user", sessionId } },
        module: "integrations",
        type: "runner.integrations.computer-use-event",
      });

      expect(events).toEqual([
        {
          event: { event: "session.stopped", params: { reason: "user", sessionId } },
          eventRunnerId: runnerId,
        },
      ]);
      owned.close();
    });

    it("sends the call's deadline and waits a grace past it before giving the answer up", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const sent = await hub.sendComputerUse(computerUseInput({ timeoutMs: 1_000 }));
      expect(peer.sent.at(-1)).toMatchObject({ timeoutMs: 1_000 });
      let settled = false;
      void sent.outcome.then(() => {
        settled = true;
      });

      // The helper may stop at the deadline and still report what it did.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(computerUseAnswerGraceMs);

      expect(await sent.outcome).toEqual({
        abandoned: "deadline",
        code: "failed",
        kind: "error",
        message: "That computer did not answer in time.",
        retryable: true,
      });
      expect(peer.sent.at(-1)).toMatchObject({ type: "host.integrations.cancel" });
    });

    it("marks a cancelled act as abandoned with an unknown outcome", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const controller = new AbortController();
      const sent = await hub.sendComputerUse(
        computerUseInput({
          operation: "act",
          params: { actions: [{ ms: 10, type: "wait" }], observationId: "obs" },
          signal: controller.signal,
        }),
      );

      controller.abort();

      expect(await sent.outcome).toEqual({
        abandoned: "cancelled",
        code: "outcome-unknown",
        kind: "error",
        message: "The request was cancelled.",
        retryable: false,
      });
    });

    it("answers a dropped stream with outcome-unknown for act and failed for observe", async () => {
      const peer = controlPeer();
      const stream = integrationsStream({ runnerId });
      hub.attach(peer, stream);
      const observe = await hub.sendComputerUse(computerUseInput());
      const act = await hub.sendComputerUse(
        computerUseInput({
          operation: "act",
          params: { actions: [{ ms: 10, type: "wait" }], observationId: "obs" },
        }),
      );

      hub.detach(peer, "transport-disconnected");

      expect(await observe.outcome).toEqual({
        code: "failed",
        kind: "error",
        message: "That computer went offline.",
        retryable: true,
      });
      expect(await act.outcome).toEqual({
        code: "outcome-unknown",
        kind: "error",
        message: "That computer went offline.",
        retryable: false,
      });
    });
  });

  it("ends every waiting call and closes every stream when the Host stops", async () => {
    const peer = controlPeer();
    const stream = integrationsStream({ runnerId });
    hub.attach(peer, stream);
    const read = hub.invoke(invokeInput());
    const write = hub.invoke(invokeInput({ effect: "write", operation: "send_message" }));
    await vi.advanceTimersByTimeAsync(0);
    hub.close();
    expect(await read).toMatchObject({ code: "lost", message: "Opensteer is shutting down." });
    expect(await write).toMatchObject({ code: "outcome-unknown" });
    expect(peer.closes).toEqual([{ code: 1001, reason: "Host stopping" }]);
    expect(hub.status(runnerId)).toBeNull();
    expect(await hub.invoke(invokeInput())).toMatchObject({ code: "offline" });
  });
});

describe("screen driver assignment fencing", () => {
  it("routes independent Devices and rejects old generation replies, Stops and dispatch", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const mac = createId("runner");
    const first = DeviceIdSchema.parse(createId("device"));
    const second = DeviceIdSchema.parse(createId("device"));
    let generation = 1;
    let hub: ComputerAppHub;
    const drivers = new DeviceDriverResolver({
      invalidated: (binding) => hub.invalidateDevice(binding),
      store: {
        getDevice: async (id) => ({ id, removedAt: null, platform: "ios", kind: "phone" }),
        listDeviceDrivers: async () =>
          [first, second].map((deviceId) => ({
            deviceId,
            role: "screen" as const,
            runnerId: mac,
            generation: deviceId === first ? generation : 1,
            detachedAt: null,
          })),
      },
    });
    const events = vi.fn();
    hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen"]),
      onChanged: () => undefined,
      onComputerUseEvent: events,
    });
    const peer = controlPeer();
    const base = integrationsStream({ runnerId: mac });
    const stream = {
      ...base,
      identity: {
        ...base.identity,
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
    try {
      hub.attach(peer, stream);
      await hub.refreshDeviceDrivers();
      expect(
        peer.sent.find((frame) => frame.type === "host.integrations.device-drivers"),
      ).toMatchObject({
        drivers: [
          { deviceId: first, generation: 1 },
          { deviceId: second, generation: 1 },
        ],
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const admission = drivers.withAdmission(first, () => held);
      const frameHandled = hub.handleMessage(peer, stream, {
        ...stream.fence,
        type: "runner.integrations.device-status",
        module: "integrations",
        deviceId: first,
        driverGeneration: 1,
        definitionId: "iphone-screen",
        operations: [],
        availability: { state: "ready", reason: null },
        navigationButtons: [],
        actions: [],
        wake: false,
        lock: null,
        displayVersion: null,
        ownerViewVersion: null,
        inputVersion: null,
        powerVersion: null,
      });
      try {
        await vi.waitFor(
          () =>
            expect(
              hub.deviceStatus(first)?.driverGeneration,
              "status frame must bypass a held Device admission",
            ).toBe(1),
          { timeout: 500 },
        );
      } finally {
        release();
        await admission;
        await frameHandled;
      }
      const old = await hub.captureRoute(first, "iphone-screen");
      const beforeCrossDevice = peer.sent.length;
      const wrongTarget = await hub.sendComputerUse({
        access: "read",
        app: null,
        definitionId: "iphone-screen",
        operation: "observe",
        params: {},
        runId: createId("run"),
        runnerId: second,
        sessionId: mintComputerUseSessionId(),
        threadTitle: null,
        route: old,
      });
      await expect(wrongTarget.outcome).resolves.toMatchObject({ kind: "error" });
      expect(peer.sent).toHaveLength(beforeCrossDevice);

      const send = await hub.sendComputerUse({
        access: "read-write",
        app: null,
        definitionId: "iphone-screen",
        operation: "act",
        params: {},
        runId: createId("run"),
        runnerId: first,
        sessionId: mintComputerUseSessionId(),
        threadTitle: null,
        route: old,
      });
      const frame = peer.sent.find((message) => message.type === "host.integrations.computer-use");
      if (!frame || frame.type !== "host.integrations.computer-use")
        throw new Error("No routed frame");
      expect(frame).toMatchObject({ deviceId: first, driverGeneration: 1, runnerId: mac });
      generation = 2;
      if (!old) throw new Error("No captured screen route");
      await hub.refreshDeviceDrivers();
      expect(hub.attached(second)).toBe(true);
      // A retired captured route cannot dispatch, even while that Runner remains attached.
      const count = peer.sent.length;
      await expect(
        hub
          .sendComputerUse({
            access: "read",
            app: null,
            definitionId: "iphone-screen",
            operation: "observe",
            params: {},
            runId: frame.runId,
            runnerId: first,
            sessionId: frame.sessionId,
            threadTitle: null,
            route: old,
          })
          .then((result) => result.outcome),
      ).resolves.toMatchObject({ kind: "error" });
      expect(peer.sent).toHaveLength(count);
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.computer-use-event",
        deviceId: first,
        driverGeneration: 1,
        event: {
          event: "session.stopped",
          params: { sessionId: frame.sessionId, runId: frame.runId, reason: "user" },
        },
      });
      expect(events).not.toHaveBeenCalled();
      const fresh = await hub.captureRoute(first, "iphone-screen");
      const current = await hub.sendComputerUse({
        access: "read",
        app: null,
        definitionId: "iphone-screen",
        operation: "observe",
        params: {},
        runId: frame.runId,
        runnerId: first,
        sessionId: mintComputerUseSessionId(),
        threadTitle: null,
        route: fresh,
      });
      const currentFrame = peer.sent.findLast(
        (item) => item.type === "host.integrations.computer-use",
      );
      if (!currentFrame || currentFrame.type !== "host.integrations.computer-use")
        throw new Error("No current frame");
      let answered = false;
      void current.outcome.then(() => {
        answered = true;
      });
      const result = {
        ...stream.fence,
        module: "integrations" as const,
        type: "runner.integrations.computer-use-result" as const,
        requestId: currentFrame.requestId,
        result: { kind: "ok" as const, value: {} },
      };
      await hub.handleMessage(peer, stream, { ...result, deviceId: first, driverGeneration: 1 });
      await hub.handleMessage(peer, stream, result);
      await Promise.resolve();
      expect(answered).toBe(false);
      const { RunnerIntegrationsDeviceStatusSchema } = await import("@opensteer/protocol");
      const status = RunnerIntegrationsDeviceStatusSchema.parse({
        ...stream.fence,
        type: "runner.integrations.device-status",
        deviceId: first,
        driverGeneration: 2,
        definitionId: "iphone-screen",
        operations: [],
        availability: { state: "ready", reason: null },
        navigationButtons: [],
        actions: [],
        wake: false,
        lock: null,
        displayVersion: 1,
        ownerViewVersion: 1,
        inputVersion: null,
        powerVersion: null,
      });
      await hub.handleMessage(peer, stream, { ...status, driverGeneration: 1 });
      expect(hub.deviceStatus(first)).toBeNull();
      await hub.handleMessage(peer, stream, status);
      hub.invalidateDevice(old);
      expect(hub.deviceStatus(first)?.driverGeneration).toBe(2);
      await hub.handleMessage(peer, stream, { ...result, deviceId: first, driverGeneration: 2 });
      await expect(current.outcome).resolves.toMatchObject({ kind: "ok" });
      hub.close();
      await expect(send.outcome).resolves.toMatchObject({ kind: "error", code: "outcome-unknown" });
    } finally {
      hub.close();
      drivers.close();
    }
  });
});

it.each([
  ["with its own app", false],
  ["migrated from its helper, under the helper's id", true],
] as const)(
  "drives an Android phone %s through its screen helper, directly, as the phone",
  async (_layout, migrated) => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const appId = createId("runner");
    const helperId = createId("runner");
    const phoneId = DeviceIdSchema.parse(migrated ? helperId : createId("device"));
    const drivers = new DeviceDriverResolver({
      store: {
        getDevice: async () => ({
          id: phoneId,
          removedAt: null,
          platform: "android",
          kind: "phone",
          name: "Pixel",
        }),
        listDeviceDrivers: async () => [
          ...(migrated
            ? []
            : [
                {
                  deviceId: phoneId,
                  role: "self" as const,
                  runnerId: appId,
                  generation: 1,
                  detachedAt: null,
                },
              ]),
          {
            deviceId: phoneId,
            role: "screen",
            runnerId: helperId,
            generation: 4,
            detachedAt: null,
          },
        ],
      },
    });
    const events: unknown[][] = [];
    const displayEvents: unknown[][] = [];
    const hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["android-phone"]),
      onChanged: () => undefined,
      onComputerUseEvent: (...args) => events.push(args),
      onDisplayEvent: (...args) => displayEvents.push(args),
    });
    const peer = controlPeer();
    const base = integrationsStream({ runnerId: helperId });
    const stream = {
      ...base,
      identity: {
        ...base.identity,
        name: "Opensteer Screen Control",
        modules: {
          integrations: {
            platform: "android",
            protocolVersion: 4,
            sharedInput: 1,
            phoneOwnerControl: 1,
            editing: 1,
            displayCut: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
    const ready = {
      definitionId: "android-phone",
      operations: [{ operation: "observe", state: "ready" as const, detail: null, remedy: null }],
    };
    try {
      hub.attach(peer, stream);
      await hub.refreshDeviceDrivers();
      await hub.handleMessage(peer, stream, {
        ...statusFrame(stream, [ready]),
        displayAvailable: true,
      });
      // What the helper reports is the phone's, read by the phone's id.
      expect(hub.selfTarget(helperId)).toBe(phoneId);
      expect(hub.status(phoneId)).toEqual([ready]);
      expect(hub.appStatus(phoneId, "android-phone")).toEqual(ready);
      expect(hub.reportsApp(phoneId, "android-phone")).toBe("reported");
      expect(hub.attached(phoneId, "android-phone")).toBe(true);
      expect(hub.attached(phoneId)).toBe(true);
      expect(hub.attached(phoneId, "iphone-screen")).toBe(false);
      // One phone, however many of its Runners speak for it; no Mac relays it.
      expect(hub.machinesFor("android-phone")).toEqual([
        { name: "Pixel", runnerId: phoneId, status: ready },
      ]);
      expect(hub.machinesFor("iphone-screen")).toEqual([]);
      expect(hub.activeScreenRunnerId(phoneId)).toBeUndefined();

      const route = await hub.captureRoute(phoneId, "android-phone");
      expect(route).toMatchObject({
        deviceId: phoneId,
        role: "screen",
        runnerId: helperId,
        generation: 4,
        relayed: false,
      });
      // A phone's own display features, as its helper reports them.
      expect(hub.displayStream(phoneId)).toMatchObject({
        route,
        sharedInput: 1,
        phoneOwnerControl: 1,
        editingVersion: 1,
        displayCut: 1,
      });
      const sent = await hub.sendComputerUse({
        runnerId: phoneId,
        route,
        definitionId: "android-phone",
        access: "read",
        app: null,
        params: { includeScreenshot: false },
        operation: "observe",
        runId: createId("run"),
        sessionId: mintComputerUseSessionId(),
        threadTitle: null,
      });
      // The helper's wire is a phone's own: it names no device and no driver generation, and
      // it is never assigned a screen.
      const frame = peer.sent.find((frame) => frame.type === "host.integrations.computer-use");
      expect(frame).toBeDefined();
      expect(frame).not.toHaveProperty("deviceId");
      expect(frame).not.toHaveProperty("driverGeneration");
      expect(peer.sent.some((frame) => frame.type === "host.integrations.device-drivers")).toBe(
        false,
      );

      // What the helper says unasked is said of the phone.
      const event = {
        event: "session.stopped" as const,
        params: {
          sessionId: mintComputerUseSessionId(),
          runId: createId("run"),
          reason: "user" as const,
        },
      };
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.computer-use-event",
        event,
      });
      expect(events).toEqual([[phoneId, event, undefined]]);
      await hub.handleMessage(peer, stream, {
        ...stream.fence,
        module: "integrations",
        type: "runner.integrations.display.state",
        display: "main",
        streamId: DisplayStreamIdSchema.parse(`dsp_${globalThis.crypto.randomUUID()}`),
        state: "live",
        generation: 1,
        width: 390,
        height: 844,
        rotation: 0,
      });
      expect(displayEvents.map(([target]) => target)).toEqual([phoneId]);
      hub.close();
      await sent.outcome;
    } finally {
      hub.close();
      drivers.close();
    }
  },
);

it("isolates a synchronous assignment send failure from other Runners", async () => {
  const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
  const drivers = new DeviceDriverResolver({
    store: { getDevice: async () => null, listDeviceDrivers: async () => [] },
  });
  const hub = new ComputerAppHub({
    drivers,
    knownDefinitionIds: () => new Set(),
    onChanged: () => undefined,
  });
  const bad = controlPeer();
  const good = controlPeer();
  const stream = (runnerId: RunnerId) => {
    const base = integrationsStream({ runnerId });
    return {
      ...base,
      identity: {
        ...base.identity,
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
  };
  const first = stream(createId("runner"));
  const second = stream(createId("runner"));
  try {
    hub.attach(bad, first);
    await hub.refreshDeviceDrivers();
    bad.send = () => {
      throw new Error("socket closed synchronously");
    };
    hub.attach(good, second);
    await hub.refreshDeviceDrivers();
    expect(hub.status(first.identity.runnerId)).toBeNull();
    expect(good.closes).toEqual([]);
    expect(good.sent.some((frame) => frame.type === "host.integrations.device-drivers")).toBe(true);
  } finally {
    hub.close();
    drivers.close();
  }
});

describe("multi-Mac iPhone screen roaming", () => {
  it("sends active/standby/legacy assignments, fails over on not-connected and disconnect, prefers USB when idle, and stays sticky while busy", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { RunnerIntegrationsDeviceStatusSchema } = await import("@opensteer/protocol");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const phoneId = DeviceIdSchema.parse(`dev_${globalThis.crypto.randomUUID()}`);
    const macA = createId("runner");
    const macB = createId("runner");
    const macLegacy = createId("runner");
    let busy = false;
    const invalidated: Array<{ runnerId: RunnerId; generation: number }> = [];

    const drivers = new DeviceDriverResolver({
      store: {
        getDevice: async (id) =>
          id === phoneId ? { id: phoneId, removedAt: null, platform: "ios", kind: "phone" } : null,
        listDeviceDrivers: async () => [
          { deviceId: phoneId, role: "screen", runnerId: macA, generation: 1, detachedAt: null },
          { deviceId: phoneId, role: "screen", runnerId: macB, generation: 2, detachedAt: null },
          {
            deviceId: phoneId,
            role: "screen",
            runnerId: macLegacy,
            generation: 3,
            detachedAt: null,
          },
        ],
      },
    });
    const hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen"]),
      onChanged: () => undefined,
      hasActiveDeviceWork: (id) => id === phoneId && busy,
      onDeviceInvalidated: (binding) =>
        invalidated.push({ runnerId: binding.runnerId, generation: binding.generation }),
    });
    const makeStream = (runnerId: RunnerId, standbyCap: boolean): RunnerAuxiliaryStream => {
      const base = integrationsStream({ runnerId });
      return {
        ...base,
        identity: {
          ...base.identity,
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
              screenDrivers: 1,
              ...(standbyCap ? { screenDriverStandby: 1 as const } : {}),
            },
          },
        },
      } as RunnerAuxiliaryStream;
    };
    const peerA = controlPeer();
    const peerB = controlPeer();
    const peerLegacy = controlPeer();
    const streamA = makeStream(macA, true);
    const streamB = makeStream(macB, true);
    const streamLegacy = makeStream(macLegacy, false);

    const lastDriversFrame = (peer: ReturnType<typeof controlPeer>) =>
      [...peer.sent].reverse().find((frame) => frame.type === "host.integrations.device-drivers");

    try {
      hub.attach(peerA, streamA);
      hub.attach(peerB, streamB);
      hub.attach(peerLegacy, streamLegacy);
      await hub.refreshDeviceDrivers();

      // Mac A is active, Mac B gets standby + retainedDeviceIds, legacy Mac gets retainedDeviceIds without standby.
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      expect(lastDriversFrame(peerA)).toMatchObject({
        drivers: [{ deviceId: phoneId, generation: 1 }],
        standby: [],
        retainedDeviceIds: [phoneId],
      });
      expect(lastDriversFrame(peerB)).toMatchObject({
        drivers: [],
        standby: [{ deviceId: phoneId, generation: 2 }],
        retainedDeviceIds: [phoneId],
      });
      const legacyFrame = lastDriversFrame(peerLegacy);
      expect(legacyFrame).toMatchObject({
        drivers: [],
        retainedDeviceIds: [phoneId],
      });
      expect(legacyFrame).not.toHaveProperty("standby");

      // Mac A becomes ready on Wi-Fi.
      const deviceStatusFrame = (
        stream: RunnerAuxiliaryStream,
        generation: number,
        availability: { state: "ready" | "unavailable"; reason: { kind: "not-connected" } | null },
        transport?: "usb" | "wifi" | null,
      ) =>
        RunnerIntegrationsDeviceStatusSchema.parse({
          ...stream.fence,
          type: "runner.integrations.device-status",
          deviceId: phoneId,
          driverGeneration: generation,
          definitionId: "iphone-screen",
          operations: [],
          availability,
          navigationButtons: [],
          actions: [],
          wake: false,
          lock: null,
          displayVersion: 1,
          ownerViewVersion: 1,
          inputVersion: 1,
          powerVersion: null,
          ...(transport !== undefined ? { transport } : {}),
        });
      await hub.handleMessage(
        peerA,
        streamA,
        deviceStatusFrame(streamA, 1, { state: "ready", reason: null }, "wifi"),
      );
      expect(hub.screenDriverLiveState(phoneId, macA, 1)).toMatchObject({
        active: true,
        online: true,
        transport: "wifi",
      });

      expect(hub.screenDriverLiveState(phoneId, macA, 2).availability).toBeUndefined();
      expect(hub.screenDriverLiveState(phoneId, macB, 2).standbyPresent).toBeUndefined();
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: false,
        transport: null,
      });
      expect(hub.screenDriverLiveState(phoneId, macB, 2).standbyPresent).toBe(false);
      expect(hub.screenDriverLiveState(phoneId, macB, 3).standbyPresent).toBeUndefined();
      // While busy, Mac B reporting passive USB presence must NOT preempt Mac A.
      busy = true;
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "usb",
      });
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);

      expect(hub.screenDriverLiveState(phoneId, macB, 2).standbyPresent).toBe(true);
      // Once idle, a fresh USB presence triggers promotion of Mac B over Wi-Fi Mac A.
      busy = false;
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: false,
        transport: null,
      });
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "usb",
      });
      await vi.waitFor(() => expect(hub.activeScreenRunnerId(phoneId)).toBe(macB));
      expect(invalidated).toContainEqual({ runnerId: macA, generation: 1 });
      expect(lastDriversFrame(peerB)).toMatchObject({
        drivers: [{ deviceId: phoneId, generation: 2 }],
        standby: [],
      });
      expect(lastDriversFrame(peerA)).toMatchObject({
        drivers: [],
        standby: [{ deviceId: phoneId, generation: 1 }],
      });

      // Mac B becomes ready on USB, then loses the phone (`not-connected`).
      // Host probes standby Mac A; Mac A answers reachable on Wi-Fi -> Mac A is promoted!
      await hub.handleMessage(
        peerB,
        streamB,
        deviceStatusFrame(streamB, 2, { state: "ready", reason: null }, "usb"),
      );
      await hub.handleMessage(
        peerB,
        streamB,
        deviceStatusFrame(
          streamB,
          2,
          { state: "unavailable", reason: { kind: "not-connected" } },
          null,
        ),
      );
      await vi.waitFor(() =>
        expect(peerA.sent.some((frame) => frame.type === "host.integrations.device-probe")).toBe(
          true,
        ),
      );
      const probe = [...peerA.sent]
        .reverse()
        .find((frame) => frame.type === "host.integrations.device-probe")!;
      if (probe.type !== "host.integrations.device-probe") throw new Error("Expected probe");
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-probe-result",
        deviceId: phoneId,
        driverGeneration: 1,
        requestId: probe.requestId,
        reachable: true,
        transport: "wifi",
      });
      await vi.waitFor(() => expect(hub.activeScreenRunnerId(phoneId)).toBe(macA));

      // Stale-socket failover: Mac A still reports ready, but caller excludes Mac A -> probes Mac B and promotes it!
      await hub.handleMessage(
        peerA,
        streamA,
        deviceStatusFrame(streamA, 1, { state: "ready", reason: null }, "wifi"),
      );
      const failoverPromise = hub.ensureScreenDriverReachable(phoneId, {
        excludeRunnerId: macA,
        probeTimeoutMs: 2_000,
      });
      await vi.waitFor(() =>
        expect(peerB.sent.some((frame) => frame.type === "host.integrations.device-probe")).toBe(
          true,
        ),
      );
      const probeB = [...peerB.sent]
        .reverse()
        .find((frame) => frame.type === "host.integrations.device-probe")!;
      if (probeB.type !== "host.integrations.device-probe") throw new Error("Expected probe");
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-probe-result",
        deviceId: phoneId,
        driverGeneration: 2,
        requestId: probeB.requestId,
        reachable: true,
        transport: "wifi",
      });
      await expect(failoverPromise).resolves.toBe(true);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);

      // Active Mac B disconnects -> immediately promotes standby Mac A when Mac A reports presence!
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 1,
        present: true,
        transport: "wifi",
      });
      hub.detach(peerB, "transport-disconnected");
      await vi.waitFor(() => expect(hub.activeScreenRunnerId(phoneId)).toBe(macA));
    } finally {
      hub.close();
      drivers.close();
    }
  });

  it("does not flap when a demoted Mac reports presence while the newly promoted Mac is still connecting", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { RunnerIntegrationsDeviceStatusSchema } = await import("@opensteer/protocol");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const phoneId = DeviceIdSchema.parse(`dev_${globalThis.crypto.randomUUID()}`);
    const macA = createId("runner");
    const macB = createId("runner");

    const drivers = new DeviceDriverResolver({
      store: {
        getDevice: async (id) =>
          id === phoneId ? { id: phoneId, removedAt: null, platform: "ios", kind: "phone" } : null,
        listDeviceDrivers: async () => [
          { deviceId: phoneId, role: "screen", runnerId: macA, generation: 1, detachedAt: null },
          { deviceId: phoneId, role: "screen", runnerId: macB, generation: 2, detachedAt: null },
        ],
      },
    });
    const hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen"]),
      onChanged: () => undefined,
      hasActiveDeviceWork: () => false,
    });
    const makeStream = (runnerId: RunnerId): RunnerAuxiliaryStream => {
      const base = integrationsStream({ runnerId });
      return {
        ...base,
        identity: {
          ...base.identity,
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
              screenDrivers: 1,
              screenDriverStandby: 1,
            },
          },
        },
      } as RunnerAuxiliaryStream;
    };
    const peerA = controlPeer();
    const peerB = controlPeer();
    const streamA = makeStream(macA);
    const streamB = makeStream(macB);
    const statusFrame = (
      stream: RunnerAuxiliaryStream,
      generation: number,
      availability:
        | { state: "ready"; reason: null }
        | {
            state: "unavailable";
            reason: {
              kind: "connecting" | "runtime-failed" | "not-connected" | "helper-unavailable";
            };
          },
      transport: "usb" | "wifi" | null,
    ) =>
      RunnerIntegrationsDeviceStatusSchema.parse({
        ...stream.fence,
        type: "runner.integrations.device-status",
        deviceId: phoneId,
        driverGeneration: generation,
        definitionId: "iphone-screen",
        operations: [],
        availability,
        navigationButtons: [],
        actions: [],
        wake: false,
        lock: null,
        displayVersion: 1,
        ownerViewVersion: 1,
        inputVersion: 1,
        powerVersion: null,
        transport,
      });

    try {
      hub.attach(peerA, streamA);
      hub.attach(peerB, streamB);
      await hub.refreshDeviceDrivers();
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);

      // Before Mac A settles, Mac A emits real Runner bring-up noise (`not-connected` then `helper-unavailable`)
      // while standby Mac B reports Wi-Fi presence: Mac A stays active with zero probes or swaps!
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "unavailable", reason: { kind: "not-connected" } }, null),
      );
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(
          streamA,
          1,
          { state: "unavailable", reason: { kind: "helper-unavailable" } },
          null,
        ),
      );
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "wifi",
      });
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      expect(peerB.sent.some((frame) => frame.type === "host.integrations.device-probe")).toBe(
        false,
      );

      // Mac A settles ready on Wi-Fi, then Mac B sees USB -> promotes Mac B once (NOT a failure).
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "ready", reason: null }, "wifi"),
      );
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "usb",
      });
      await vi.waitFor(() => expect(hub.activeScreenRunnerId(phoneId)).toBe(macB));

      // Newly promoted Mac B emits real Runner bring-up `not-connected` then `helper-unavailable`
      // while demoted Mac A (NOT in failure cooldown!) immediately reports Wi-Fi presence:
      // Mac B must stay active through bring-up with zero bounce-back and zero probes!
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(streamB, 2, { state: "unavailable", reason: { kind: "not-connected" } }, null),
      );
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 1,
        present: true,
        transport: "wifi",
      });
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(
          streamB,
          2,
          { state: "unavailable", reason: { kind: "helper-unavailable" } },
          null,
        ),
      );
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(streamB, 2, { state: "unavailable", reason: { kind: "connecting" } }, "usb"),
      );
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 1,
        present: false,
        transport: null,
      });
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 1,
        present: true,
        transport: "wifi",
      });
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);
      expect(peerA.sent.some((frame) => frame.type === "host.integrations.device-probe")).toBe(
        false,
      );
    } finally {
      hub.close();
      drivers.close();
    }
  });

  it("treats locked/paused/protected phones as reachable without probing, rate-limits probe misses, respects active work on exclude failover, and honors waitForReadyMs on coalesced calls", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { RunnerIntegrationsDeviceStatusSchema } = await import("@opensteer/protocol");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const phoneId = DeviceIdSchema.parse(`dev_${globalThis.crypto.randomUUID()}`);
    const macA = createId("runner");
    const macB = createId("runner");
    const run1 = createId("run");
    let otherActiveWork = false;

    const drivers = new DeviceDriverResolver({
      store: {
        getDevice: async (id) =>
          id === phoneId ? { id: phoneId, removedAt: null, platform: "ios", kind: "phone" } : null,
        listDeviceDrivers: async () => [
          { deviceId: phoneId, role: "screen", runnerId: macA, generation: 1, detachedAt: null },
          { deviceId: phoneId, role: "screen", runnerId: macB, generation: 2, detachedAt: null },
        ],
      },
    });
    const hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen"]),
      onChanged: () => undefined,
      hasActiveDeviceWork: (id) => id === phoneId && otherActiveWork,
    });
    const makeStream = (runnerId: RunnerId): RunnerAuxiliaryStream => {
      const base = integrationsStream({ runnerId });
      return {
        ...base,
        identity: {
          ...base.identity,
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
              screenDrivers: 1,
              screenDriverStandby: 1,
            },
          },
        },
      } as RunnerAuxiliaryStream;
    };
    const peerA = controlPeer();
    const peerB = controlPeer();
    const streamA = makeStream(macA);
    const streamB = makeStream(macB);
    const statusFrame = (
      stream: RunnerAuxiliaryStream,
      generation: number,
      availability:
        | { state: "ready"; reason: null }
        | {
            state: "unavailable";
            reason: {
              kind:
                | "locked"
                | "paused"
                | "protected"
                | "trust-required"
                | "setup-required"
                | "developer-mode-required"
                | "permission-required"
                | "unsupported"
                | "not-connected";
            };
          },
      transport: "usb" | "wifi" | null,
    ) =>
      RunnerIntegrationsDeviceStatusSchema.parse({
        ...stream.fence,
        type: "runner.integrations.device-status",
        deviceId: phoneId,
        driverGeneration: generation,
        definitionId: "iphone-screen",
        operations: [],
        availability,
        navigationButtons: [],
        actions: [],
        wake: false,
        lock: null,
        displayVersion: 1,
        ownerViewVersion: 1,
        inputVersion: 1,
        powerVersion: null,
        transport,
      });

    try {
      hub.attach(peerA, streamA);
      hub.attach(peerB, streamB);
      await hub.refreshDeviceDrivers();
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "wifi",
      });

      // Locked, paused, protected, and persistent setup states on active Mac A are reachable and
      // settle immediately without probing or stalling for waitForReadyMs.
      for (const kind of [
        "locked",
        "paused",
        "protected",
        "trust-required",
        "setup-required",
        "developer-mode-required",
        "permission-required",
        "unsupported",
      ] as const) {
        await hub.handleMessage(
          peerA,
          streamA,
          statusFrame(streamA, 1, { state: "unavailable", reason: { kind } }, "wifi"),
        );
        expect(await hub.ensureScreenDriverReachable(phoneId, { waitForReadyMs: 8_000 })).toBe(
          true,
        );
        expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
        expect(peerB.sent.some((frame) => frame.type === "host.integrations.device-probe")).toBe(
          false,
        );
      }

      // Exclude failover must NOT demote Mac A while a live view or another session holds the phone.
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "ready", reason: null }, "wifi"),
      );
      otherActiveWork = true;
      expect(
        await hub.ensureScreenDriverReachable(phoneId, {
          excludeRunnerId: macA,
          ignoreRunId: run1,
          probeTimeoutMs: 500,
        }),
      ).toBe(false);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      otherActiveWork = false;

      // Clear standby presence on Mac B, make Mac A `not-connected`, and answer probe miss -> negative cache blocks duplicate probes.
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: false,
        transport: null,
      });
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "unavailable", reason: { kind: "not-connected" } }, null),
      );
      await vi.waitFor(() =>
        expect(peerB.sent.filter((f) => f.type === "host.integrations.device-probe")).toHaveLength(
          1,
        ),
      );
      const firstProbe = peerB.sent.find((f) => f.type === "host.integrations.device-probe")!;
      if (firstProbe.type !== "host.integrations.device-probe") throw new Error("Expected probe");
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-probe-result",
        deviceId: phoneId,
        driverGeneration: 2,
        requestId: firstProbe.requestId,
        reachable: false,
        transport: null,
      });
      // Immediately re-calling hits the negative cache without sending a second probe.
      expect(await hub.ensureScreenDriverReachable(phoneId)).toBe(false);
      expect(peerB.sent.filter((f) => f.type === "host.integrations.device-probe")).toHaveLength(1);

      // Coalescing must still honor `waitForReadyMs`: start a no-wait exclude call + a waitForReadyMs call concurrently.
      const backgroundCall = hub.ensureScreenDriverReachable(phoneId, {
        excludeRunnerId: macA,
        probeTimeoutMs: 2_000,
      });
      const foregroundCall = hub.ensureScreenDriverReachable(phoneId, {
        excludeRunnerId: macA,
        waitForReadyMs: 2_000,
        probeTimeoutMs: 2_000,
      });
      await vi.waitFor(() =>
        expect(peerB.sent.filter((f) => f.type === "host.integrations.device-probe")).toHaveLength(
          2,
        ),
      );
      const secondProbe = peerB.sent
        .filter((f) => f.type === "host.integrations.device-probe")
        .at(-1)!;
      if (secondProbe.type !== "host.integrations.device-probe") throw new Error("Expected probe");
      let foregroundSettled = false;
      void foregroundCall.then(() => {
        foregroundSettled = true;
      });
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-probe-result",
        deviceId: phoneId,
        driverGeneration: 2,
        requestId: secondProbe.requestId,
        reachable: true,
        transport: "wifi",
      });
      await expect(backgroundCall).resolves.toBe(true);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);
      // Foreground caller asked for waitForReadyMs and must NOT have resolved before Mac B reports ready!
      await Promise.resolve();
      await Promise.resolve();
      expect(foregroundSettled).toBe(false);
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(streamB, 2, { state: "ready", reason: null }, "wifi"),
      );
      await expect(foregroundCall).resolves.toBe(true);
      expect(foregroundSettled).toBe(true);
    } finally {
      hub.close();
      drivers.close();
    }
  });

  it("promotes standby after the bring-up dwell timer elapses and recovers from double-failure once cooldown expires", async () => {
    vi.useFakeTimers();
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { RunnerIntegrationsDeviceStatusSchema } = await import("@opensteer/protocol");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const phoneId = DeviceIdSchema.parse(`dev_${globalThis.crypto.randomUUID()}`);
    const macA = createId("runner");
    const macB = createId("runner");

    const drivers = new DeviceDriverResolver({
      store: {
        getDevice: async (id) =>
          id === phoneId ? { id: phoneId, removedAt: null, platform: "ios", kind: "phone" } : null,
        listDeviceDrivers: async () => [
          { deviceId: phoneId, role: "screen", runnerId: macA, generation: 1, detachedAt: null },
          { deviceId: phoneId, role: "screen", runnerId: macB, generation: 2, detachedAt: null },
        ],
      },
    });
    const hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen"]),
      onChanged: () => undefined,
      hasActiveDeviceWork: () => false,
    });
    const makeStream = (runnerId: RunnerId): RunnerAuxiliaryStream => {
      const base = integrationsStream({ runnerId });
      return {
        ...base,
        identity: {
          ...base.identity,
          modules: {
            integrations: {
              platform: "darwin",
              protocolVersion: runnerIntegrationsProtocolVersion,
              screenDrivers: 1,
              screenDriverStandby: 1,
            },
          },
        },
      } as RunnerAuxiliaryStream;
    };
    const peerA = controlPeer();
    const peerB = controlPeer();
    const streamA = makeStream(macA);
    const streamB = makeStream(macB);
    const statusFrame = (
      stream: RunnerAuxiliaryStream,
      generation: number,
      availability:
        | { state: "ready"; reason: null }
        | { state: "unavailable"; reason: { kind: "not-connected" | "runtime-failed" } },
      transport: "usb" | "wifi" | null,
    ) =>
      RunnerIntegrationsDeviceStatusSchema.parse({
        ...stream.fence,
        type: "runner.integrations.device-status",
        deviceId: phoneId,
        driverGeneration: generation,
        definitionId: "iphone-screen",
        operations: [],
        availability,
        navigationButtons: [],
        actions: [],
        wake: false,
        lock: null,
        displayVersion: 1,
        ownerViewVersion: 1,
        inputVersion: 1,
        powerVersion: null,
        transport,
      });

    try {
      hub.attach(peerA, streamA);
      hub.attach(peerB, streamB);
      await hub.refreshDeviceDrivers();
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);

      // Cold start: Mac A is blind (`not-connected`), Mac B sees Wi-Fi presence.
      // During the 5s bring-up dwell Mac A stays active; when the timer fires Mac B is promoted!
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "unavailable", reason: { kind: "not-connected" } }, null),
      );
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "wifi",
      });
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);

      // Double-failure recovery: Mac B settles ready and runs past Mac A's initial cooldown, then
      // blips `runtime-failed` -> promotes Mac A (putting Mac B into 15s cooldown). Mac A cannot
      // connect (`not-connected`), while Mac B reports passive presence. At +5s Mac A's bring-up
      // ends (Mac B still in cooldown); once Mac B's 15s cooldown expires, the Host automatically
      // re-checks and recovers back onto Mac B!
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(streamB, 2, { state: "ready", reason: null }, "wifi"),
      );
      await vi.advanceTimersByTimeAsync(16_000);
      await hub.handleMessage(peerA, streamA, {
        ...streamA.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 1,
        present: true,
        transport: "wifi",
      });
      await hub.handleMessage(
        peerB,
        streamB,
        statusFrame(streamB, 2, { state: "unavailable", reason: { kind: "runtime-failed" } }, null),
      );
      await Promise.resolve();
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      await hub.handleMessage(peerB, streamB, {
        ...streamB.fence,
        module: "integrations",
        type: "runner.integrations.device-presence",
        definitionId: "iphone-screen",
        deviceId: phoneId,
        driverGeneration: 2,
        present: true,
        transport: "wifi",
      });
      await hub.handleMessage(
        peerA,
        streamA,
        statusFrame(streamA, 1, { state: "unavailable", reason: { kind: "not-connected" } }, null),
      );
      // At +5s Mac A's bring-up expires while Mac B is still in 15s cooldown -> stays on Mac A and arms cooldown re-check.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macA);
      // At +15s Mac B's cooldown expires -> automatic re-check promotes Mac B!
      await vi.advanceTimersByTimeAsync(10_500);
      expect(hub.activeScreenRunnerId(phoneId)).toBe(macB);
    } finally {
      hub.close();
      drivers.close();
      vi.useRealTimers();
    }
  });
});

describe("a connected agent's guarded operations", () => {
  afterEach(() => vi.useRealTimers());

  function attached(capabilities: readonly string[]) {
    const runnerId = createId("runner");
    const recorded: { runnerId: RunnerId; connectionGeneration: number }[] = [];
    const hub = new ComputerAppHub({
      knownDefinitionIds: () => new Set([messages]),
      onChanged: () => undefined,
      recordRunnerOutdated: async (runner) => {
        recorded.push({ ...runner });
      },
    });
    const peer = controlPeer();
    const base = integrationsStream({ runnerId });
    const stream = {
      ...base,
      identity: {
        ...base.identity,
        capabilities,
        connectionGeneration: 3,
        modules: { integrations: { platform: "darwin", protocolVersion: 5, passwordSignIn: 2 } },
      },
    } as RunnerAuxiliaryStream;
    hub.attach(peer, stream);
    return { hub, peer, recorded, runnerId, stream };
  }

  it("refuses them on a released Runner before any frame, records it, and keeps its stream", async () => {
    vi.useFakeTimers();
    const { hub, peer, recorded, runnerId, stream } = attached(releasedRunnerCapabilities);
    await hub.handleMessage(peer, stream, {
      ...stream.fence,
      module: "integrations",
      type: "runner.integrations.status",
      apps: [],
      passwordSignIn: 2,
    });
    expect(hub.agentSessionGuardsSupported(runnerId)).toBe(false);
    await expect(
      hub.refuseOutdatedForAgentSession(runnerId, "fill a saved login for a connected agent"),
    ).resolves.toBe("Update Opensteer on example-mac to fill a saved login for a connected agent.");
    expect(recorded).toEqual([{ runnerId, connectionGeneration: 3 }]);
    expect(peer.sent).toEqual([]);
    expect(peer.closes).toEqual([]);
    expect(hub.attached(runnerId)).toBe(true);
    // Everything else the computer does keeps going over the same stream.
    const probe = hub.sendPasswordSignIn(runnerId, {
      type: "signin.probe",
      site: "https://example.com",
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.sent.map((frame) => frame.type)).toEqual(["host.integrations.password-sign-in"]);
    hub.detach(peer, "transport-disconnected");
    await probe.catch(() => undefined);
    hub.close();
  });

  it("lets them reach a Runner of this release", () => {
    const { hub, recorded, runnerId } = attached([
      ...releasedRunnerCapabilities,
      agentSessionGuardsCapability,
    ]);
    expect(hub.agentSessionGuardsSupported(runnerId)).toBe(true);
    expect(recorded).toEqual([]);
    hub.close();
  });
});

describe("one iPhone: its app's own apps and the screen a Mac drives", () => {
  it("serves the phone's data apps from its app and its screen from the Mac", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const mac = createId("runner");
    const app = createId("runner");
    const phone = DeviceIdSchema.parse(app);
    let hub: ComputerAppHub;
    const drivers = new DeviceDriverResolver({
      invalidated: (binding) => hub.invalidateDevice(binding),
      store: {
        getDevice: async (id) => ({ id, removedAt: null, platform: "ios", kind: "phone" }),
        listDeviceDrivers: async () => [
          {
            deviceId: phone,
            role: "self" as const,
            runnerId: app,
            generation: 1,
            detachedAt: null,
          },
          {
            deviceId: phone,
            role: "screen" as const,
            runnerId: mac,
            generation: 1,
            detachedAt: null,
          },
        ],
      },
    });
    hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen", "example-data-app"]),
      onChanged: () => undefined,
    });
    const macPeer = controlPeer();
    const macBase = integrationsStream({ runnerId: mac });
    const macStream = {
      ...macBase,
      identity: {
        ...macBase.identity,
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
    const appPeer = controlPeer();
    const appBase = integrationsStream({ runnerId: app });
    const appStream = {
      ...appBase,
      identity: {
        ...appBase.identity,
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      },
    } as RunnerAuxiliaryStream;
    hub.attach(macPeer, macStream);
    hub.attach(appPeer, appStream);
    await hub.refreshDeviceDrivers();
    const calendar = {
      definitionId: "example-data-app",
      operations: [{ operation: "read", state: "ready" as const, detail: null, remedy: null }],
    };
    await hub.handleMessage(appPeer, appStream, statusFrame(appStream, [calendar]));
    await hub.handleMessage(macPeer, macStream, {
      ...macStream.fence,
      type: "runner.integrations.device-status",
      module: "integrations",
      deviceId: phone,
      driverGeneration: 1,
      definitionId: "iphone-screen",
      operations: [],
      availability: { state: "ready", reason: null },
      navigationButtons: [],
      actions: [],
      wake: false,
      lock: null,
      displayVersion: 1,
      ownerViewVersion: 1,
      inputVersion: 1,
      powerVersion: null,
    });
    expect(hub.status(phone)?.map(({ definitionId }) => definitionId)).toEqual([
      "example-data-app",
      "iphone-screen",
    ]);
    expect(hub.appStatus(phone, "example-data-app")).toEqual(calendar);
    expect(hub.reportsApp(phone, "example-data-app")).toBe("reported");
    expect(hub.reportsApp(phone, "iphone-screen")).toBe("reported");
    expect(hub.reportsApp(phone, "android-phone")).toBe("absent");
    expect(hub.appStatus(phone, "iphone-screen")?.definitionId).toBe("iphone-screen");
    expect(await hub.captureRoute(phone, "iphone-screen")).toMatchObject({
      role: "screen",
      runnerId: mac,
    });
    expect(await hub.captureRoute(phone, "example-data-app")).toMatchObject({
      role: "self",
      runnerId: app,
    });
    expect(hub.attached(phone, "example-data-app")).toBe(true);
    expect(hub.attached(phone, "iphone-screen")).toBe(true);
    // When the Mac detaches, the iPhone's own data apps stay attached while its screen goes offline.
    hub.detachRunner(mac, "transport-disconnected");
    expect(hub.attached(phone, "example-data-app")).toBe(true);
    expect(hub.attached(phone, "iphone-screen")).toBe(false);
    expect(hub.reportsApp(phone, "example-data-app")).toBe("reported");
    expect(hub.reportsApp(phone, "iphone-screen")).toBe("offline");
    // Re-attach the Mac and detach the iPhone app: the screen stays attached while data apps go offline.
    hub.attach(macPeer, macStream);
    await hub.refreshDeviceDrivers();
    hub.detachRunner(app, "transport-disconnected");
    expect(hub.attached(phone, "example-data-app")).toBe(false);
    expect(hub.attached(phone, "iphone-screen")).toBe(true);
    hub.close();
  });

  it("stops both an in-flight data app invoke and an in-flight screen call when agent access turns off, and passes definitionId to requireDeviceAgentAccess", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const mac = createId("runner");
    const app = createId("runner");
    const phone = DeviceIdSchema.parse(app);
    const macDevice = DeviceIdSchema.parse(mac);
    const accessChecks: Array<{ deviceId: string; definitionId: string | undefined }> = [];
    let hub: ComputerAppHub;
    const drivers = new DeviceDriverResolver({
      invalidated: (binding) => hub.invalidateDevice(binding),
      store: {
        getDevice: async (id) =>
          id === phone
            ? { id, removedAt: null, platform: "ios", kind: "phone" }
            : { id, removedAt: null, platform: "macos", kind: "computer" },
        listDeviceDrivers: async () => [
          {
            deviceId: macDevice,
            role: "self" as const,
            runnerId: mac,
            generation: 1,
            detachedAt: null,
          },
          {
            deviceId: phone,
            role: "self" as const,
            runnerId: app,
            generation: 1,
            detachedAt: null,
          },
          {
            deviceId: phone,
            role: "screen" as const,
            runnerId: mac,
            generation: 1,
            detachedAt: null,
          },
        ],
      },
    });
    hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen", "example-data-app", "macos-app"]),
      onChanged: () => undefined,
      requireDeviceAgentAccess: async (deviceId, _known, definitionId) => {
        accessChecks.push({ deviceId, definitionId });
      },
    });
    const macPeer = controlPeer();
    const macBase = integrationsStream({ runnerId: mac });
    const macStream = {
      ...macBase,
      identity: {
        ...macBase.identity,
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
    const appPeer = controlPeer();
    const appBase = integrationsStream({ runnerId: app });
    const appStream = {
      ...appBase,
      identity: {
        ...appBase.identity,
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      },
    } as RunnerAuxiliaryStream;
    hub.attach(macPeer, macStream);
    hub.attach(appPeer, appStream);
    await hub.refreshDeviceDrivers();
    const appCall = await hub.send({
      access: "read",
      arguments: {},
      contract: "example-data-app:read",
      definitionId: "example-data-app",
      effect: "read",
      operation: "read",
      runnerId: app,
    });
    const screenCall = await hub.sendComputerUse({
      access: "read",
      app: null,
      definitionId: "iphone-screen",
      operation: "observe",
      params: {},
      runId: createId("run"),
      runnerId: phone,
      sessionId: mintComputerUseSessionId(),
      threadTitle: "Test",
    });
    const macOwnCall = await hub.sendComputerUse({
      access: "read",
      app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
      operation: "observe",
      params: {},
      runId: createId("run"),
      runnerId: macDevice,
      sessionId: mintComputerUseSessionId(),
      threadTitle: "Test",
    });
    expect(accessChecks).toContainEqual({ deviceId: phone, definitionId: "iphone-screen" });
    await hub.disableAgentAccess(phone);
    expect(await appCall.outcome).toMatchObject({ kind: "error", message: /turned off/ });
    expect(await screenCall.outcome).toMatchObject({ kind: "error", message: /turned off/ });
    // Unrelated Mac call on the same Mac runner is untouched.
    let macSettled = false;
    void macOwnCall.outcome.then(() => {
      macSettled = true;
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(macSettled).toBe(false);
    hub.close();
  });

  it("serializes withDeviceAdmission against both self and screen runners", async () => {
    const { DeviceIdSchema } = await import("@opensteer/core");
    const { DeviceDriverResolver } = await import("../computer-use/device-drivers.js");
    const mac = createId("runner");
    const app = createId("runner");
    const phone = DeviceIdSchema.parse(app);
    let hub: ComputerAppHub;
    const drivers = new DeviceDriverResolver({
      invalidated: (binding) => hub.invalidateDevice(binding),
      store: {
        getDevice: async (id) => ({ id, removedAt: null, platform: "ios", kind: "phone" }),
        listDeviceDrivers: async () => [
          {
            deviceId: phone,
            role: "self" as const,
            runnerId: app,
            generation: 1,
            detachedAt: null,
          },
          {
            deviceId: phone,
            role: "screen" as const,
            runnerId: mac,
            generation: 1,
            detachedAt: null,
          },
        ],
      },
    });
    hub = new ComputerAppHub({
      drivers,
      knownDefinitionIds: () => new Set(["iphone-screen", "example-data-app"]),
      onChanged: () => undefined,
    });
    const macPeer = controlPeer();
    const macBase = integrationsStream({ runnerId: mac });
    const macStream = {
      ...macBase,
      identity: {
        ...macBase.identity,
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
      },
    } as RunnerAuxiliaryStream;
    const appPeer = controlPeer();
    const appBase = integrationsStream({ runnerId: app });
    const appStream = {
      ...appBase,
      identity: {
        ...appBase.identity,
        modules: { integrations: { platform: "ios", protocolVersion: 2 } },
      },
    } as RunnerAuxiliaryStream;
    hub.attach(macPeer, macStream);
    hub.attach(appPeer, appStream);
    await hub.refreshDeviceDrivers();
    const order: string[] = [];
    let releaseApp!: () => void;
    const appHold = hub.withRunnerAdmission(app, async () => {
      order.push("app-start");
      await new Promise<void>((resolve) => {
        releaseApp = resolve;
      });
      order.push("app-end");
    });
    await Promise.resolve();
    const deviceTurn = hub.withDeviceAdmission(phone, async () => {
      order.push("device");
    });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(order).toEqual(["app-start"]);
    releaseApp();
    await Promise.all([appHold, deviceTurn]);
    expect(order).toEqual(["app-start", "app-end", "device"]);
    hub.close();
  });
});
