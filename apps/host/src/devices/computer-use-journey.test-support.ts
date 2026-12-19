import { AccessAsk } from "../access/access-ask.js";
import { CommandRequestService } from "../commands/requests.js";
import { CommandRequestStore, setAccessRule } from "@opensteer/database";
import { AccessChangeSchema, type AccessChange } from "@opensteer/protocol";
import {
  upsertSelfDeviceInTransaction,
  createDatabase,
  IntegrationPlatformStore,
  listIntegrationConnections,
  OpensteerStore,
  TabStore,
} from "@opensteer/database";
import { requireDeviceAccess } from "../administration/device-access.js";
import {
  DeviceIdSchema,
  type DeviceId,
  WindowIdSchema,
  type WindowId,
  createId,
  HarnessIdSchema,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
  type ComputerFolder,
  type DeploymentId,
  workOwnerKey,
} from "@opensteer/core";
import {
  createDeviceServices,
  type DeviceServicesTestHarness,
  type DeviceServicesTestOptions,
} from "../devices/device-services.test-support.js";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import {
  testReadyHarnessCatalog,
  testModelSelection,
} from "@opensteer/database/test-support/store";
import type {
  ComputerAppApprovalAnswer,
  ComputerAppApprovalOutcome,
} from "../computer-apps/computer-apps.test-support.js";
type ComputerAppApprovalList = {
  readonly approvals: readonly {
    readonly request: import("@opensteer/integration-core/computer-app-setup").ComputerAppSetupRequest;
  }[];
};
import { DeviceDriverResolver } from "../computer-use/device-drivers.js";
import { computerAppIntegrations } from "@opensteer/integration-catalog/devices";
import {
  computerAppIdentityKey,
  macAppIdentityOf,
  type ComputerAppIdentity,
  type DesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import { type IntegrationDefinition } from "@opensteer/integration-core/adapter";
import { RealtimeHub, type RunnerAuxiliaryStream } from "@opensteer/orchestration";
import {
  ComputerUseObservationSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  WindowInfoSchema,
  type ComputerUseErrorCode,
  type ComputerUseSessionId,
  type ComputerViewNativeResult,
  type HostIntegrationsComputerUse,
  type HostIntegrationsComputerView,
  type HostIntegrationsOperation,
  type PendingAgentEvent,
  type RunnerAuxiliaryFrameFence,
  agentSessionGuardsCapability,
  machineAccessPolicyDefault,
} from "@opensteer/protocol";
import { releasedRunnerCapabilities } from "../computer-apps/released-runner.test-support.js";
import { sql } from "kysely";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import { type IntegrationInventorySource } from "../agents/continuation-service.js";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import { ComputerAppHub, type ComputerAppControlPeer } from "../computer-apps/computer-app-hub.js";
import { ComputerUseService } from "../computer-use/computer-use-service.js";
import { NativeTabTargets } from "../computer-use/native-tab-targets.js";
import { ComputerViewService } from "../computer-use/computer-view-service.js";
import { TabService } from "../tabs/tab-service.js";
import { authorizeTabActor, canReadTab, tabComputer } from "../tabs/tab-authority.js";
import { notifyComputerPresence } from "../shell/machine-access-events.js";
import { mcp, type ToolResult } from "./computer-use-mcp.test-support.js";

export const definition = computerAppIntegrations.find(({ id }) => id === "macos-app")!;
export const phoneDefinition = computerAppIntegrations.find(({ id }) => id === "android-phone")!;
export const mac = "Alex's Mac";
export const phone = "Pixel 8";

export const apps = {
  notes: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
  calendar: { bundleId: "com.apple.iCal", displayName: "Calendar", teamId: null },
  textEdit: { bundleId: "com.apple.TextEdit", displayName: "TextEdit", teamId: null },
  onePassword: {
    bundleId: "com.1password.1password",
    displayName: "1Password",
    teamId: "2BUA8C4S2C",
  },
} satisfies Record<string, ComputerAppIdentity>;

/** The apps a Windows or Linux computer lists, by the identities its v12 driver names them with. */
export const desktopApps = {
  win32: [
    {
      platform: "windows",
      kind: "desktop",
      appUserModelId: null,
      packageFamily: null,
      executableIdentity: "c:\\program files\\notepad++\\notepad++.exe",
      publisherIdentity: "CN=Notepad++, O=Notepad++, C=FR",
      displayName: "Notepad++",
    },
    {
      platform: "windows",
      kind: "packaged",
      appUserModelId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      packageFamily: "Microsoft.WindowsCalculator_8wekyb3d8bbwe",
      executableIdentity: "CalculatorApp.exe",
      publisherIdentity: "CN=Microsoft Corporation, O=Microsoft Corporation, C=US",
      displayName: "Calculator",
    },
  ],
  linux: [
    {
      platform: "linux",
      desktopId: "org.gnome.TextEditor.desktop",
      packageIdentity: "flatpak:org.gnome.TextEditor",
      executableIdentity: "/app/bin/gnome-text-editor",
      displayName: "Text Editor",
    },
    {
      platform: "linux",
      desktopId: "org.gnome.Calculator.desktop",
      packageIdentity: "deb:gnome-calculator",
      executableIdentity: "/usr/bin/gnome-calculator",
      displayName: "Calculator",
    },
  ],
} as const satisfies Record<"win32" | "linux", readonly DesktopAppIdentity[]>;

export type JourneyPlatform = "darwin" | "win32" | "linux";

export const tree = '[0] window "Groceries" (0,0 1200×900)\n  [1] button "New Note" (20,10 80×40)';

/** What the continuation outbox reads, served by the platform under test. */
export function inventorySource(platform: DeviceServicesTestHarness): IntegrationInventorySource {
  return {
    computerAccess: (input, run) => platform.devices.computerAccess(input, run),
    computerUseMachines: (ownerUserId) =>
      platform.devices.computerAppApprovals.computerUseMachines(ownerUserId),
    computerUsePhones: (ownerUserId) =>
      platform.devices.computerAppApprovals.computerUsePhones(ownerUserId),
    listCallableTools: (input) => platform.listCallableTools(input),
    listDiscoveryInventory: (input) => platform.listDiscoveryInventory(input),
  };
}

export function toolRefusal(code: string, message: string, next: string | null = null) {
  const error = { code, message, next };
  return expect.objectContaining({
    content: [{ type: "text", text: JSON.stringify({ error }) }],
    structuredContent: { error },
    isError: true,
  });
}

export function refusal(message: string) {
  return expect.objectContaining({ content: [{ type: "text", text: message }], isError: true });
}

export interface CatalogRow {
  readonly computers: readonly {
    readonly blocked?: { readonly code: string };
    readonly apps: readonly {
      readonly name: string;
      readonly access?: string;
      readonly blocked?: { readonly code: string };
    }[];
  }[];
  readonly definitionId: string;
}

export function macRow(search: {
  readonly computers: readonly CatalogRow["computers"][number][];
}): Pick<CatalogRow, "computers"> {
  return search;
}

/** The JSON a model reads from a successful result's text block. */
export function json(result: ToolResult) {
  const value = JSON.parse(text(result));
  const targets = [
    ...(value.computer?.apps ?? []),
    ...(value.computers ?? []).flatMap((computer: { apps: unknown[] }) => computer.apps),
    ...(value.phones ?? []),
    ...(value.apps ?? []).filter((app: { bundleId?: string }) => app.bundleId),
    ...(value.catalog ?? []).flatMap(
      (row: {
        phones?: { access?: string; blocked?: { next: string } }[];
        computers?: { apps: { access?: string; blocked?: { next: string } }[] }[];
      }) => [...(row.phones ?? []), ...(row.computers ?? []).flatMap((computer) => computer.apps)],
    ),
  ];
  for (const target of targets) {
    expect(Boolean(target.access) !== Boolean(target.blocked)).toBe(true);
    if (target.blocked) expect(target.blocked.next.length).toBeGreaterThan(0);
  }
  return value;
}

export function text(result: ToolResult): string {
  if (result.isError) throw new Error(`Unexpected tool error: ${JSON.stringify(result)}`);
  const blocks = result.content.filter(
    (block): block is Extract<ToolResult["content"][number], { type: "text" }> =>
      block.type === "text",
  );
  if (!blocks.length) throw new Error(`Expected text: ${JSON.stringify(result)}`);
  return blocks.map((block) => block.text).join("\n");
}

export const windowIds = [
  WindowIdSchema.parse("win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
  WindowIdSchema.parse("win_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
] as const;

/** One Mac as the helper answers through the Runner, with just enough of its rules. */
export class FakeMac {
  respond: (
    setupRequestId: string,
    answer: ComputerAppApprovalAnswer,
  ) => Promise<ComputerAppApprovalOutcome> = async () => ({
    kind: "refused",
    message: "No owner session",
  });
  readonly #listWaiters: { readonly ids: string; readonly resolve: () => void }[] = [];
  readonly #arrivals = new Set<() => void>();
  /** Every approval list the Host sent this Mac, in order. */
  readonly lists: ComputerAppApprovalList[] = [];
  /** Each approval this Mac was ever told about, in the order it first appeared. */
  readonly reviews: string[] = [];
  readonly frames: HostIntegrationsComputerUse[] = [];
  readonly peer: ComputerAppControlPeer;
  readonly stream: RunnerAuxiliaryStream;
  readonly #hub: ComputerAppHub;
  /** A Mac's apps, or a Windows or Linux computer's, the first of which owns `windowIds`. */
  readonly #installed: readonly DesktopAppIdentity[];
  readonly #windows: Map<string, readonly [WindowId, WindowId]>;
  readonly #sessions = new Map<string, Map<string, string>>();
  readonly #owners = new Map<string, string>();
  #observations = 0;
  readonly ownerFrames: HostIntegrationsComputerView[] = [];
  readonly captureStarts: number[] = [];
  readonly ownerTargets = new Map<string, number>();
  captureReceivedCount = 0;
  captureCount = 0;
  ownerRenewGate: Promise<void> | null = null;
  captureGate: Promise<void> | null = null;
  actReceivedCount = 0;
  completedActions = 0;
  actGate: Promise<void> | null = null;
  windowAnswer: (() => Promise<void>) | null = null;
  partialActGate: Promise<void> | null = null;
  partialReceipt = "Clicked element 1";
  actFailure: { code: ComputerUseErrorCode; message: string; performed: string[] } | null = null;
  windowGroupsSupported = true;
  closeReceivedCount = 0;
  closeCompletedCount = 0;
  closeGate: Promise<void> | null = null;
  closeFailureCode: ComputerUseErrorCode | null = null;

  ownerNative: ((frame: HostIntegrationsComputerView) => Promise<ComputerViewNativeResult>) | null =
    null;
  ownerCaptureReason: "window-unreadable" | "accessibility-error" | "capture-failed" | null = null;
  ownerRenewFailure: "unavailable" | "ended" | "stale-generation" | null = null;
  constructor(
    hub: ComputerAppHub,
    runnerId: RunnerId,
    macWindowVideo = true,
    ownerViews = false,
    capabilities: readonly string[] = [agentSessionGuardsCapability],
    platform: JourneyPlatform = "darwin",
  ) {
    this.#hub = hub;
    this.#installed =
      platform === "darwin"
        ? [apps.notes, apps.calendar, apps.textEdit, apps.onePassword]
        : desktopApps[platform];
    this.#windows = new Map(
      this.#installed.map((app, index) => [
        computerAppIdentityKey(app),
        index === 0
          ? windowIds
          : ([
              WindowIdSchema.parse(`win_${randomUUID()}`),
              WindowIdSchema.parse(`win_${randomUUID()}`),
            ] as const),
      ]),
    );
    const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
    const fence: RunnerAuxiliaryFrameFence = {
      auxiliaryStreamId,
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      module: "integrations",
      runnerId,
    };
    this.stream = {
      auxiliaryStreamId,
      fence,
      // A desktop supervises this Runner, so it relays approvals.
      identity: {
        capabilities,
        connectionGeneration: 1,
        modules: {
          integrations:
            platform === "darwin"
              ? {
                  ...(macWindowVideo || ownerViews ? { ownerViewVersion: 3 } : {}),
                  computerUseVersion: 2,
                  ...(macWindowVideo ? { macWindowVideoVersion: 1 } : {}),
                  platform: "darwin",
                  protocolVersion: 6,
                }
              : {
                  // A Windows or Linux desktop's Runner, as `prepareIntegrationsModule` states it.
                  computerUseVersion: 2,
                  computerUseDriver: {
                    protocolVersion: 12,
                    backend: platform === "win32" ? "windows" : "linux-wayland",
                    inputScope: "shared-desktop",
                    backgroundControl: false,
                    sharedDesktopInput: true,
                  },
                  platform,
                  protocolVersion: 6,
                },
        },
        name: mac,
        runnerId,
      } as RunnerAuxiliaryStream["identity"],
      streamLeaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    this.peer = {
      close: () => undefined,
      id: `peer:${randomUUID()}`,
      send: async (message) => {
        setImmediate(() => void this.#answer(message));
      },
    };
  }

  async attach(): Promise<void> {
    this.#hub.attach(this.peer, this.stream);
    await this.reportStatus();
  }

  async reportStatus(): Promise<void> {
    await this.#hub.handleMessage(this.peer, this.stream, {
      ...this.stream.fence,
      apps: [
        {
          definitionId: "macos-app",
          operations: [
            { operation: "observe", state: "ready", detail: null, remedy: null },
            { operation: "act", state: "ready", detail: null, remedy: null },
          ],
        },
      ],
      captureSupported: true,
      ...(this.stream.identity.modules.integrations?.ownerViewVersion === 3
        ? { ownerViewVersion: 3 }
        : {}),
      module: "integrations",
      type: "runner.integrations.status",
    });
  }

  detach(): void {
    this.#hub.detach(this.peer, "transport-disconnected");
  }

  /** The approvals the Host last said wait on this Mac. */
  replaceApprovals(
    requests: readonly import("@opensteer/integration-core/computer-app-setup").ComputerAppSetupRequest[],
  ): void {
    this.lists.push({ approvals: requests.map((request) => ({ request })) });
    for (const request of requests)
      if (!this.reviews.includes(request.id)) this.reviews.push(request.id);
    this.#settleListWaiters();
  }

  waiting(): readonly string[] {
    return this.lists.at(-1)?.approvals.map(({ request }) => request.id) ?? [];
  }

  /** Resolves once the Host's latest list says exactly `ids` wait here; it pushes lists on its own turn. */
  untilWaiting(ids: readonly string[]): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#listWaiters.push({ ids: JSON.stringify(ids), resolve });
    this.#settleListWaiters();
    return promise;
  }

  #settleListWaiters(): void {
    const current = JSON.stringify(this.waiting());
    for (const waiter of this.#listWaiters.splice(0)) {
      if (waiter.ids === current) waiter.resolve();
      else this.#listWaiters.push(waiter);
    }
  }

  async reached(operation: "act" | "close", count = 1): Promise<void> {
    while ((operation === "act" ? this.actReceivedCount : this.closeReceivedCount) < count)
      await new Promise<void>((resolve) => this.#arrivals.add(resolve));
  }

  #signalArrival(): void {
    for (const resolve of this.#arrivals) resolve();
    this.#arrivals.clear();
  }

  /** The person's answer on this Mac, carried on its own stream; resolves with the Host's outcome. */
  async answer(
    setupRequestId: string,
    answer: ComputerAppApprovalAnswer,
  ): Promise<ComputerAppApprovalOutcome> {
    return this.respond(setupRequestId, answer);
  }

  invalidateSnapshots(): void {
    for (const session of this.#sessions.values())
      for (const [ref] of session)
        if (!ref.startsWith("current:")) session.set(ref, "external-change");
  }

  openSessions(): string[] {
    return [...this.#sessions.keys()];
  }

  /** The pill's Stop: every session closes and each is reported. */
  stopFromPill(): void {
    for (const sessionId of this.#sessions.keys()) {
      void this.#hub.handleMessage(this.peer, this.stream, {
        ...this.stream.fence,
        event: {
          event: "session.stopped",
          params: { reason: "user", sessionId: sessionId as never },
        },
        module: "integrations",
        type: "runner.integrations.computer-use-event",
      });
    }
    this.#sessions.clear();
    this.#owners.clear();
  }

  async #answer(message: HostIntegrationsOperation): Promise<void> {
    if (message.type === "host.integrations.window-resolve") {
      const target = message.target;
      const app =
        "app" in target
          ? target.app
          : this.#installed.find((app) =>
              this.#windows.get(computerAppIdentityKey(app))?.includes(target.windowId),
            );
      const ids = app ? this.#windows.get(computerAppIdentityKey(app)) : undefined;
      const windowId = "windowId" in target ? target.windowId : ids?.[0];
      await this.#hub.handleMessage(this.peer, this.stream, {
        ...this.stream.fence,
        type: "runner.integrations.window-resolved",
        module: "integrations",
        requestId: message.requestId,
        result: {
          kind: "ok",
          value: {
            windowId: windowId ?? null,
            // Window tabs name Mac windows only; this answer is never asked of another computer.
            app: app ? macAppIdentityOf(app) : null,
            title: windowId === ids?.[0] ? "Groceries" : "Work",
            unavailableReason: app ? null : "window-identity-lost",
          },
        },
      });
      return;
    }
    if (message.type === "host.integrations.computer-app-windows") {
      await this.#hub.handleMessage(this.peer, this.stream, {
        ...this.stream.fence,
        type: "runner.integrations.computer-app-windows-result",
        module: "integrations",
        requestId: message.requestId,
        result: {
          kind: "ok",
          value: {
            windows: [
              { windowId: windowIds[0], title: "Groceries", minimized: false, onScreen: true },
            ],
          },
        },
      });
      return;
    }
    if (message.type === "host.integrations.computer-view") {
      this.ownerFrames.push(message);
      if (this.ownerNative) {
        let result:
          | { kind: "ok"; value: ComputerViewNativeResult }
          | { kind: "error"; code: "unavailable"; message: string };
        try {
          result = { kind: "ok" as const, value: await this.ownerNative(message) };
        } catch (error) {
          result = { kind: "error" as const, code: "unavailable" as const, message: String(error) };
        }
        if (!this.#hub.attached(this.stream.identity.runnerId)) return;
        await this.#hub.handleMessage(this.peer, this.stream, {
          ...this.stream.fence,
          type: "runner.integrations.computer-view-result",
          module: "integrations",
          requestId: message.requestId,
          result,
        });
        return;
      }
      if (message.operation === "renew") await this.ownerRenewGate;
      if (message.operation === "renew" && this.ownerRenewFailure) {
        await this.#hub.handleMessage(this.peer, this.stream, {
          ...this.stream.fence,
          type: "runner.integrations.computer-view-result",
          module: "integrations",
          requestId: message.requestId,
          result: {
            kind: "error",
            code: this.ownerRenewFailure,
            message: "Injected native renewal failure",
          },
        });
        return;
      }

      if (message.operation === "open") this.ownerTargets.set(message.viewId, message.generation);
      if (
        message.operation === "close" &&
        this.ownerTargets.get(message.viewId) === message.generation
      )
        this.ownerTargets.delete(message.viewId);
      const ref = { viewId: message.viewId, generation: message.generation };
      const value = {
        ...ref,
        state: message.operation === "close" ? ("closed" as const) : ("ready" as const),
        captureTargetId:
          message.operation === "close" ? null : `window:${message.viewId}:${message.generation}`,
        ...(message.target.kind === "app" && message.operation !== "close"
          ? {
              window: {
                windowId: message.target.windowId,
                title: message.target.windowId === windowIds[0] ? "Groceries" : "Work",
              },
            }
          : {}),
      };
      if (!this.#hub.attached(this.stream.identity.runnerId)) return;
      await this.#hub.handleMessage(this.peer, this.stream, {
        ...this.stream.fence,
        type: "runner.integrations.computer-view-result",
        module: "integrations",
        requestId: message.requestId,
        result: { kind: "ok", value },
      });
      return;
    }
    if (message.type !== "host.integrations.computer-use") return;
    this.frames.push(message);
    let result:
      | { readonly kind: "ok"; readonly value: unknown }
      | { readonly kind: "error"; readonly code: ComputerUseErrorCode; readonly message: string };
    try {
      if (message.operation === "close") {
        this.closeReceivedCount += 1;
        this.#signalArrival();
        await this.closeGate;
        if (this.closeFailureCode)
          throw new MacError(this.closeFailureCode, "The Mac did not confirm Stop.");
      }
      if (message.operation === "act" && this.partialActGate) {
        this.actReceivedCount++;
        this.#signalArrival();
        this.completedActions++;
        await this.partialActGate;
        result = {
          kind: "ok",
          value: {
            performed: [this.partialReceipt],
            error: { code: "no-session", message: "The second action stopped." },
          },
        };
      } else {
        if (message.operation === "act") {
          this.actReceivedCount += 1;
          this.#signalArrival();
          await this.actGate;
          if (!this.#sessions.has(message.sessionId))
            throw new MacError("no-session", "The session ended before the batch ran.");
          this.completedActions += (message.params.actions as unknown[]).length;
        }
        result = { kind: "ok", value: this.#perform(message) };
        if (message.operation === "bind" || message.operation === "windows")
          await this.windowAnswer?.();
      }
    } catch (error) {
      if (!(error instanceof MacError)) throw error;
      result = { kind: "error", code: error.code, message: error.message };
    }
    if (!this.#hub.attached(this.stream.identity.runnerId)) return;
    await this.#hub.handleMessage(this.peer, this.stream, {
      ...this.stream.fence,
      module: "integrations",
      requestId: message.requestId,
      result: result as never,
      type: "runner.integrations.computer-use-result",
    });
    if (message.operation === "close") {
      this.closeCompletedCount += 1;
      this.#signalArrival();
    }
  }

  #perform(frame: HostIntegrationsComputerUse): unknown {
    const params = frame.params as Record<string, unknown>;
    switch (frame.operation) {
      case "installed_apps": {
        const query = String(params.query ?? "").toLowerCase();
        const matching = this.#installed.filter(
          (app) =>
            app.displayName.toLowerCase().includes(query) ||
            computerAppIdentityKey(app).toLowerCase().includes(query),
        );
        const offset = Number(params.offset ?? 0);
        const limit = Number(params.limit ?? 50);
        return {
          apps: matching
            .slice(offset, offset + limit)
            .map((identity) => ({ identity, running: false })),
          total: matching.length,
        };
      }
      case "resolve_app": {
        const wanted = String(params.app).toLowerCase();
        const identity = this.#installed.find(
          (app) =>
            app.displayName.toLowerCase() === wanted ||
            computerAppIdentityKey(app).toLowerCase() === wanted,
        );
        if (!identity)
          throw new MacError("app-not-found", `No app on this Mac is called "${params.app}".`);
        const denied = identity === apps.onePassword;
        return {
          app: {
            allowed: !denied,
            identity,
            path: `/Applications/${identity.displayName}.app`,
            reason: denied ? "Opensteer does not operate password managers." : null,
            risk: denied ? "elevated" : "standard",
            running: false,
          },
        };
      }
      case "close":
        this.#release(frame.sessionId);
        return {};
      case "windows":
      case "bind":
      case "observe":
      case "act": {
        if (!this.windowGroupsSupported)
          throw new MacError("unsupported", "This version of macOS cannot identify window groups.");
        const app = frame.app!;
        const key = computerAppIdentityKey(app);
        const owner = this.#owners.get(key);
        if (owner && owner !== frame.sessionId)
          throw new MacError("busy", "This app is already being used by another task.");
        const session = this.#sessions.get(frame.sessionId) ?? new Map<string, string>();
        this.#sessions.set(frame.sessionId, session);
        this.#owners.set(key, frame.sessionId);
        const ids = this.#windows.get(key)!;
        const current = session.get(`current:${key}`) ?? ids[0];
        // A Windows key is long and holds paths; a ref is at most 128 characters.
        const refKey =
          "platform" in app
            ? `app${this.#installed.findIndex((entry) => computerAppIdentityKey(entry) === key)}`
            : key;
        const windows = ids.map((windowId) => ({
          ref: `${frame.sessionId}:${refKey}:${windowId}`,
          windowId,
          title: windowId === ids[0] ? "Groceries" : "Work",
          focused: windowId === ids[0],
          main: windowId === ids[0],
          minimized: false,
          onScreen: true,
          modal: false,
          current: windowId === current,
          frame: { x: 0, y: 0, width: 800, height: 600 },
        }));
        if (frame.operation === "windows") return { windows };
        if (frame.operation === "bind") {
          const window = windows.find((window) => window.windowId === (params.windowId ?? current));
          if (!window) throw new MacError("stale-observation", "That window is closed.");
          session.set(`current:${key}`, window.windowId);
          return { window: { ...window, current: true } };
        }
        const window = windows.find((window) => window.ref === params.window);
        if (!window) throw new MacError("stale-observation", "That window is closed.");
        if (frame.operation === "act") {
          if (params.snapshot === null)
            throw new MacError("stale-observation", "Observe this window first.");
          if (params.snapshot !== session.get(window.ref))
            throw new MacError("stale-observation", "Observe this window again.");
          session.set(`current:${key}`, window.windowId);
          if (this.actFailure)
            return {
              performed: this.actFailure.performed,
              error: { code: this.actFailure.code, message: this.actFailure.message },
            };
          return { error: null, performed: (params.actions as unknown[]).map(describeFakeAction) };
        }
        if (typeof params.includeScreenshot !== "boolean")
          throw new MacError("failed", "The Host must choose whether to capture a screenshot.");
        this.#observations++;
        const snapshot = `obs-${this.#observations}`;
        session.set(window.ref, snapshot);
        return {
          observation: {
            app,
            capturedAt: new Date().toISOString(),
            elementCount: 2,
            focusChanged: false,
            geometry: { width: 1200, height: 900 },
            snapshot,
            windows,
            blockedBy: [],
            alone: false,
            screenshot: params.includeScreenshot
              ? {
                  base64: Buffer.from(`image-${this.#observations}`).toString("base64"),
                  height: 900,
                  mime: "image/jpeg",
                  width: 1200,
                }
              : null,
            tree,
            truncated: false,
            window: {
              ref: window.ref,
              windowId: window.windowId,
              frame: window.frame,
              scale: 2,
              title: window.title,
            },
          },
        };
      }
      case "permissions":
        return { accessibility: "granted", screenRecording: "granted" };
    }
  }

  #release(sessionId: string): void {
    this.#sessions.delete(sessionId);
    for (const [app, owner] of this.#owners) if (owner === sessionId) this.#owners.delete(app);
  }
}

/**
 * One Android phone as the Agent Phone app answers on its `integrations`
 * stream, with the phone's own rules: one session holds the whole screen and
 * any other session is told it is busy, an act cites the latest observation
 * or is refused before anything runs, `close` lets go, and the owner can Stop.
 */
export class FakePhone {
  /** Every approval list the Host sent this phone, in order. */
  readonly lists: ComputerAppApprovalList[] = [];
  /** Every computer-use frame that reached the phone, in order. */
  readonly frames: HostIntegrationsComputerUse[] = [];
  /** Every Stop the Host said it recorded, in order. */
  readonly stopsRecorded: { readonly runId: string; readonly sessionId: string }[] = [];
  readonly peer: ComputerAppControlPeer;
  readonly stream: RunnerAuxiliaryStream;
  readonly #hub: ComputerAppHub;
  #attached = false;
  #latest: string | null = null;
  #observations = 0;
  #session: string | null = null;
  #sessionRunId: string | null = null;
  readonly #arrivals = new Set<() => void>();
  /** Holds every observe and act until it settles, so a call can be caught in flight. */
  gate: Promise<void> | null = null;
  completedActions = 0;
  hiddenScreen: "screen-off" | "opensteer-app" | null = null;
  state: "ready" | "unavailable" | "permission-required" = "ready";

  constructor(hub: ComputerAppHub, runnerId: RunnerId) {
    this.#hub = hub;
    const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
    const fence: RunnerAuxiliaryFrameFence = {
      auxiliaryStreamId,
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration: 1,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      module: "integrations",
      runnerId,
    };
    this.stream = {
      auxiliaryStreamId,
      fence,
      identity: {
        modules: {
          integrations: {
            platform: "android",
            protocolVersion: 4,
          },
        },
        name: phone,
        runnerId,
      } as RunnerAuxiliaryStream["identity"],
      streamLeaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    this.peer = {
      close: () => undefined,
      id: `peer:${randomUUID()}`,
      send: async (message) => {
        setImmediate(() => void this.#receive(message));
      },
    };
  }

  invalidateObservation(): void {
    this.#latest = "phone-external-change";
  }

  async attach(): Promise<void> {
    this.#hub.attach(this.peer, this.stream);
    this.#attached = true;
    await this.#hub.handleMessage(this.peer, this.stream, {
      ...this.stream.fence,
      apps: [
        {
          definitionId: "android-phone",
          operations: ["observe", "act", "release"].map((operation) => ({
            operation,
            remedy: null,
            state: this.state,
            detail: this.state === "unavailable" ? "Paused on the phone" : null,
          })),
        },
      ],
      captureSupported: false,
      displayAvailable: true,
      module: "integrations",
      type: "runner.integrations.status",
    });
  }

  /** The stream drops, which takes the phone's session with it. */
  detach(): void {
    this.#attached = false;
    this.#session = null;
    this.#sessionRunId = null;
    this.#latest = null;
    this.#hub.detach(this.peer, "transport-disconnected");
  }

  /** What the phone does with the computer-use frames it was sent, by operation. */
  received(operation: HostIntegrationsComputerUse["operation"]): number {
    return this.frames.filter((frame) => frame.operation === operation).length;
  }

  /**
   * Waits until `count` frames of `operation` have reached the phone. The way
   * there crosses the REPL worker, the database and the hub, which took 2 s at
   * load 129, past `vi.waitFor`'s one second; the test timeout bounds a frame
   * that never comes.
   */
  async reached(operation: HostIntegrationsComputerUse["operation"], count = 1): Promise<void> {
    while (this.received(operation) < count)
      await new Promise<void>((resolve) => this.#arrivals.add(resolve));
  }

  /**
   * The person presses Stop on the phone's notification: the session ends and
   * is reported, naming its Run, as the phone does.
   */
  stopFromPhone(): { readonly runId: string; readonly sessionId: string } {
    const sessionId = this.#session;
    const runId = this.#sessionRunId;
    if (!sessionId || !runId) throw new Error("The phone holds no session to stop.");
    this.#session = null;
    this.#sessionRunId = null;
    this.#latest = null;
    this.reportStop({ runId, sessionId });
    return { runId, sessionId };
  }

  /** Reports a Stop again, as the phone does on every stream until the Host says it is recorded. */
  reportStop(stop: { readonly runId: string; readonly sessionId: string }): void {
    void this.#hub.handleMessage(this.peer, this.stream, {
      ...this.stream.fence,
      event: {
        event: "session.stopped",
        params: { reason: "user", runId: stop.runId as never, sessionId: stop.sessionId as never },
      },
      module: "integrations",
      type: "runner.integrations.computer-use-event",
    });
  }

  async #receive(message: HostIntegrationsOperation): Promise<void> {
    if (!this.#attached || !this.#hub.attached(this.stream.identity.runnerId)) return;

    if (message.type === "host.integrations.computer-use-stop-recorded") {
      this.stopsRecorded.push({ runId: message.runId, sessionId: message.sessionId });
      return;
    }
    if (message.type === "host.integrations.computer-view") {
      const ref = { viewId: message.viewId, generation: message.generation };
      const value = {
        ...ref,
        state: message.operation === "close" ? ("closed" as const) : ("ready" as const),
        captureTargetId: null,
      };
      if (!this.#hub.attached(this.stream.identity.runnerId)) return;
      await this.#hub.handleMessage(this.peer, this.stream, {
        ...this.stream.fence,
        type: "runner.integrations.computer-view-result",
        module: "integrations",
        requestId: message.requestId,
        result: { kind: "ok", value },
      });
      return;
    }
    if (message.type !== "host.integrations.computer-use") return;
    this.frames.push(message);
    for (const arrived of this.#arrivals) arrived();
    this.#arrivals.clear();
    let result:
      | { readonly kind: "ok"; readonly value: unknown }
      | { readonly kind: "error"; readonly code: ComputerUseErrorCode; readonly message: string };
    try {
      result = { kind: "ok", value: await this.#perform(message) };
    } catch (error) {
      if (!(error instanceof MacError)) throw error;
      result = { code: error.code, kind: "error", message: error.message };
    }
    // An answer to a stream that is gone, or a Host that stopped, has nowhere to go.
    if (!this.#attached || !this.#hub.attached(this.stream.identity.runnerId)) return;
    await this.#hub.handleMessage(this.peer, this.stream, {
      ...this.stream.fence,
      module: "integrations",
      requestId: message.requestId,
      result: result as never,
      type: "runner.integrations.computer-use-result",
    });
  }

  async #perform(frame: HostIntegrationsComputerUse): Promise<unknown> {
    // The Host addresses a phone by its definition and never names an app.
    if (frame.definitionId !== "android-phone" || frame.app !== null) {
      throw new MacError("failed", "That frame is not addressed to a phone.");
    }
    const params = frame.params as Record<string, unknown>;
    switch (frame.operation) {
      case "close":
        if (this.#session === frame.sessionId) {
          this.#session = null;
          this.#sessionRunId = null;
          this.#latest = null;
        }
        return {};
      case "observe":
      case "act": {
        if (typeof params.includeScreenshot !== "boolean") {
          throw new MacError("failed", "The Host must choose whether to capture a screenshot.");
        }
        if (this.#session !== null && this.#session !== frame.sessionId) {
          throw new MacError("busy", "This phone is already being used by another task.");
        }
        this.#session = frame.sessionId;
        this.#sessionRunId = frame.runId;
        if (frame.operation === "act" && params.observationId !== this.#latest) {
          throw new MacError(
            "stale-observation",
            "That observation is no longer the latest one on this phone; observe again.",
          );
        }
        await this.gate;
        if (this.#session !== frame.sessionId)
          throw new MacError("no-session", "The session ended before the batch ran.");
        this.completedActions +=
          frame.operation === "act" ? (params.actions as unknown[]).length : 0;
        this.#observations += 1;
        const observationId = `phone-obs-${this.#observations}`;
        this.#latest = observationId;
        const base = phoneScreen(observationId, params.includeScreenshot, this.#observations);
        const observation = this.hiddenScreen
          ? {
              ...base,
              screen: this.hiddenScreen === "screen-off" ? "off" : "on",
              tree: "",
              elementCount: 0,
              screenshot: null,
              screenshotUnavailable: this.hiddenScreen,
              foreground:
                this.hiddenScreen === "opensteer-app"
                  ? { label: "Opensteer Agent Phone", packageName: "com.opensteer.agentphone" }
                  : null,
            }
          : base;
        return frame.operation === "act"
          ? {
              error: null,
              observation,
              performed: (params.actions as unknown[]).map(describePhoneAction),
            }
          : { observation };
      }
      case "installed_apps": {
        const apps = [
          { label: "Messages", packageName: "com.google.android.apps.messaging" },
        ].filter((app) =>
          `${app.label} ${app.packageName}`
            .toLowerCase()
            .includes(String(params.query ?? "").toLowerCase()),
        );
        return {
          apps: apps.slice(
            Number(params.offset ?? 0),
            Number(params.offset ?? 0) + Number(params.limit ?? 50),
          ),
          total: apps.length,
        };
      }
      case "permissions":
      case "resolve_app":
        throw new MacError("unsupported", "A phone has no such operation.");
      default:
        throw new MacError("unsupported", "Phones use live display for viewing.");
    }
  }
}

export const phoneTree =
  '[0] window "Messages" (0,0 540×1200)\n  [1] button "Send" (440,1100 80×60)';

/** The phone's screen, on and unlocked, with Messages in front. */
export function phoneScreen(observationId: string, includeScreenshot: boolean, frame: number) {
  return {
    capturedAt: new Date().toISOString(),
    elementCount: 2,
    foreground: { label: "Messages", packageName: "com.google.android.apps.messaging" },
    geometry: { height: 1200, width: 540 },
    locked: false,
    observationId,
    rotation: 0,
    screen: "on",
    screenshot: includeScreenshot
      ? { base64: `/9j/phone${frame}`, height: 1200, mime: "image/jpeg", width: 540 }
      : null,
    screenshotUnavailable: includeScreenshot ? null : "not-requested",
    secureLock: false,
    tree: phoneTree,
    truncated: false,
  };
}

/** What the fake phone says each action did, as the Agent Phone app words it. */
export function describePhoneAction(action: unknown): string {
  const { target, text, type } = action as {
    readonly target?: { readonly index?: number };
    readonly text?: string;
    readonly type: string;
  };
  if (type === "wake") return "Woke the screen";
  if (type === "tap") return `Tapped element ${target?.index ?? "?"}`;
  if (type === "type") return `Typed "${text ?? ""}"`;
  return `Performed ${type}`;
}

export class MacError extends Error {
  readonly code: ComputerUseErrorCode;
  constructor(code: ComputerUseErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export async function observeMacWindow(
  world: Awaited<ReturnType<typeof createWorld>>,
  claims: RunCapabilityClaims<string>,
  app = apps.notes,
  access: "read" | "read-write" = "read",
) {
  const computer = { ownerUserId: world.owner.userId, runnerId: world.macId, runnerName: mac };
  const target = { kind: "app" as const, app, access };
  const bindLease = await world.computerUse.prepare(computer, claims);
  const bind = await world.hub.withRunnerAdmission(world.macId, () =>
    world.computerUse.sendWindowOperation(bindLease, target, "bind", { windowId: null }),
  );
  const bound = WindowInfoSchema.parse((await bind.settle()).window);
  const observeLease = await world.computerUse.prepare(computer, claims);
  const observe = await world.hub.withRunnerAdmission(world.macId, () =>
    world.computerUse.sendWindowOperation(observeLease, target, "observe", {
      window: bound.ref,
      includeScreenshot: false,
    }),
  );
  return {
    sessionId: observe.sessionId,
    observation: ComputerUseObservationSchema.parse((await observe.settle()).observation),
  };
}

export async function createWorld(
  database: ReturnType<typeof createDatabase>,
  options: {
    readonly ownerUserId?: UserId;
    readonly onPlaceActivity?: ConstructorParameters<
      typeof ComputerUseService
    >[0]["onPlaceActivity"];
    readonly actingWindowMs?: number;
    readonly now?: () => number;
    /** Where acting apps are announced, exactly as the runtime wires it. */
    readonly realtime?: Pick<RealtimeHub, "sendToUsers">;
    /**
     * Adds the owner's Android phone, attached, and the phone definition to
     * the catalog. Phone access is allowed by the owner from any client.
     */
    readonly phone?: boolean;
    readonly withoutComputerUse?: boolean;
    readonly releasedMacRunner?: boolean;
    /** The Mac's Runner advertises what the Runner of `v0.1.716-insider` does. */
    readonly releasedMacCapabilities?: boolean;
    readonly ownerViews?: boolean;
    readonly passwords?: ConstructorParameters<typeof ComputerUseService>[0]["passwords"];
    readonly onTabUsed?: DeviceServicesTestOptions["onTabUsed"];
    readonly computerReplTime?: DeviceServicesTestOptions["computerReplTime"];
    readonly stoppedDevices?: ReadonlySet<DeviceId>;
    readonly sleepingRunners?: ReadonlySet<RunnerId>;
    readonly connectedWork?: boolean;
    readonly onSessionEnded?: ConstructorParameters<typeof ComputerUseService>[0]["onSessionEnded"];
    /**
     * The desktop computer is a Windows or Linux one whose Runner states a v12 driver, instead
     * of a Mac: the same journey through `macos-app`, with that platform's app identities.
     */
    readonly desktopPlatform?: "win32" | "linux";
  } = {},
) {
  const desktopPlatform: JourneyPlatform = options.desktopPlatform ?? "darwin";
  const dataDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-computer-use-journey-"));
  const store = new OpensteerStore(database);
  const persistence = new IntegrationPlatformStore(database);
  const connections = {
    listConnections: (owner: Parameters<typeof listIntegrationConnections>[1]) =>
      listIntegrationConnections(database, owner),
  };
  const owner = await createOwner(store, randomUUID(), dataDirectory, options.ownerUserId);
  // The Runner authenticates its transport; the Host authorizes owner decisions.
  const keys = generateKeyPairSync("ed25519");

  const insertComputer = async (
    name: string,
    computer: "mac" | "phone",
    ownerUserId: UserId = owner.userId,
  ) => {
    const runnerId = createId("runner");
    await database
      .insertInto("runners")
      .values({
        allowedModules: sql`'["integrations"]'::jsonb`,
        capabilities: sql`'[]'::jsonb`,
        connectionGeneration: 0,
        enrolledAt: new Date(),
        enrollmentTokenHash: `sha256:${runnerId}`,
        id: runnerId,
        kind: "local",
        lastSeenAt: null,
        moduleDescriptors:
          computer === "mac"
            ? sql`${JSON.stringify({ integrations: { platform: desktopPlatform } })}::jsonb`
            : sql`'{"integrations":{"platform":"android","protocolVersion":4}}'::jsonb`,
        ...(computer === "phone"
          ? {
              device: sql`'{"form":"phone","platform":"android"}'::jsonb`,
              deviceProfile: "android-screen" as const,
            }
          : {}),
        name,
        ownerKind: "user",
        ownerUserId,
        publicKeyFingerprint: `sha256:${runnerId}`,
        publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
        revokedAt: null,
      })
      .execute();
    // Set up for agents, as the person's setup leaves a device: "Let agents use" on, with Browser,
    // Apps and tasks allowed. A device the Home merely meets starts off.
    if (computer === "mac")
      await upsertSelfDeviceInTransaction(database, runnerId, {
        ...machineAccessPolicyDefault,
        use: true,
        browser: true,
        apps: true,
        agents: true,
      });
    // The phone's screen helper is its screen, never a device of its own: here a phone that kept
    // the helper's id, as one migrated from it does, with nothing but its apps to allow.
    else {
      const deviceId = DeviceIdSchema.parse(runnerId);
      const deployment = await database
        .selectFrom("deployments")
        .select("id")
        .where("singletonKey", "=", "primary")
        .executeTakeFirstOrThrow();
      await database
        .insertInto("devices")
        .values({
          id: deviceId,
          deploymentId: deployment.id,
          ownerKind: "user",
          ownerUserId,
          name,
          kind: "phone",
          platform: "android",
          form: "phone",
          accessPolicy: sql`${JSON.stringify({
            ...machineAccessPolicyDefault,
            use: true,
            browser: false,
            apps: true,
            agents: false,
          })}::jsonb`,
          removedAt: null,
        })
        .execute();
      await database
        .insertInto("deviceDrivers")
        .values({ deviceId, role: "screen", runnerId, generation: 1, detachedAt: null })
        .execute();
    }
    if (options.ownerUserId)
      await database
        .insertInto("runnerEnrollments")
        .values({
          id: `ren_${randomUUID()}`,
          name,
          tokenHash: `enrollment:${runnerId}`,
          allowedModules: sql`'["integrations"]'::jsonb`,
          createdBy: ownerUserId,
          ownerKind: "user",
          ownerUserId,
          idempotencyKey: `enrollment:${runnerId}`,
          requestFingerprint: "native-journey",
          runnerKind: "local",
          expiresAt: new Date(Date.now() + 60_000),
          consumedAt: new Date(),
          runnerId,
          createdAt: new Date(),
        })
        .execute();
    return runnerId;
  };
  const insertMac = (name: string) => insertComputer(name, "mac");
  const macId = await insertMac(mac);
  const phoneId = options.phone ? await insertComputer(phone, "phone") : null;
  // The Mac's owner also administers this Deployment, so their first Allow
  // adds Computer use to it; an answer on the Mac's stream carries no session
  // to say so, and the Host reads the role.

  // The owner opened this Mac's page on the Mac, which registered its key.

  const definitions = options.phone ? [definition, phoneDefinition] : [definition];
  let computerUse!: ComputerUseService;
  const drivers = options.connectedWork ? new DeviceDriverResolver({ store }) : undefined;
  await drivers?.refresh();
  const outdatedRunners: { runnerId: RunnerId; connectionGeneration: number }[] = [];
  const hub = new ComputerAppHub({
    ...(drivers ? { drivers } : {}),
    recordRunnerOutdated: async (runner) => {
      outdatedRunners.push({ ...runner });
    },
    // As the runtime wires it, with every device here connected: Stop, then the apps switch.
    requireDeviceAgentAccess: async (deviceId) =>
      await requireDeviceAccess(database, deviceId, "apps", true, {
        stopped: options.stoppedDevices?.has(deviceId) ?? false,
      }),
    knownDefinitionIds: () => new Set(computerAppIntegrations.map(({ id }) => id)),
    onChanged: () => undefined,
    onComputerUseEvent: (runnerId, event) => computerUse.handleHelperEvent(runnerId, event),
    onRunnerDetached: (runnerId) => computerUse.forgetRunner(runnerId),
  });
  computerUse = new ComputerUseService({
    deploymentId: owner.deploymentId,
    agentWorkDatabase: database,
    hub,
    ...(options.passwords
      ? {
          passwords: options.passwords,
          loginReceiver: () => ({
            version: 1 as const,
            connectionId: "receiver-1",
            connectionGeneration: 1,
            publicKey: "B" + "A".repeat(86),
          }),
        }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    // The runtime pages the Runner inventory; the computer rows here have no
    // enrollment record, so the computers lending apps or their screen are
    // read straight from the table, with the platform each reports.
    listMachines: async (ownerId) =>
      (
        await database
          .selectFrom("runners")
          .select(["id", "moduleDescriptors", "name"])
          .where("ownerUserId", "=", ownerId)
          .where("revokedAt", "is", null)
          .orderBy("name")
          .execute()
      ).flatMap(({ id, moduleDescriptors, name }) => {
        const platform = moduleDescriptors.integrations?.platform;
        return platform ? [{ name, platform, runnerId: id }] : [];
      }),
    machineOwners: (runnerIds) =>
      store.effectiveDeviceOwners(runnerIds.map((id) => DeviceIdSchema.parse(id))),
    onSessionsChanged: () => undefined,
    ...(options.onSessionEnded ? { onSessionEnded: options.onSessionEnded } : {}),
    onAuthorityRevoked: ({ runId, bindingGeneration }) =>
      platform.devices.resetComputerGeneration(runId, bindingGeneration),
    ...(options.onPlaceActivity
      ? {
          onPlaceActivity: options.onPlaceActivity,
          resolveActor: async (runId: RunId, ownerId: UserId) =>
            (await store.resolvePlaceActor({ agentBindingId: `run:${runId}`, ownerId }))?.owner ??
            null,
        }
      : {}),
    ...(options.actingWindowMs ? { actingWindowMs: options.actingWindowMs } : {}),
    ...(options.realtime
      ? {
          onPresenceChanged: (
            ownerUserId: UserId,
            sessions: readonly {
              readonly actingAppKeys: readonly string[];
              readonly sessionId: ComputerUseSessionId;
            }[],
          ) => notifyComputerPresence(options.realtime!, ownerUserId, sessions),
        }
      : {}),
    authorizer: store,
    stops: {
      clear: (runId) => store.clearComputerUseStops(runId),
      initial: await store.activeComputerUseStops(),
      record: (runId, runnerId) =>
        store.recordComputerUseStop({ runId, deviceId: DeviceIdSchema.parse(runnerId) }),
    },
    sweepIntervalMs: 3_600_000,
    threadTitle: async (threadId, ownerUserId) =>
      (await store.getThreadForOwner(threadId, ownerUserId))?.title ?? null,
  });
  store.onRunGrantsRevoked((grants) => computerUse.endGrantSessions(grants));
  const fakeMac = new FakeMac(
    hub,
    macId,
    !options.releasedMacRunner && desktopPlatform === "darwin",
    options.ownerViews,
    options.releasedMacCapabilities ? releasedRunnerCapabilities : undefined,
    desktopPlatform,
  );
  const fakePhone = phoneId ? new FakePhone(hub, phoneId) : null;
  /** Whether the Thread's engine and model both show MCP images. */
  const imageGate = { on: false };
  const executionCapability = { on: true };
  const macVersion = { value: 2 };
  const tabStore = new TabStore(database);
  const computerViews = new ComputerViewService({
    hub,
    connections: (ownerId) => connections.listConnections(ownerId),
    owners: (ids) => store.effectiveDeviceOwners(ids.map((id) => DeviceIdSchema.parse(id))),
    changed: () => undefined,
  });
  const nativeTabs = new NativeTabTargets({
    views: computerViews,
    connections: (ownerId) => connections.listConnections(ownerId),
    owns: async (ownerId, computerId) =>
      (await store.effectiveDeviceOwners([DeviceIdSchema.parse(computerId)])).get(
        DeviceIdSchema.parse(computerId),
      )?.effectiveOwner === ownerId,
    connected: (computerId) => hub.attached(computerId),
    queryWindow: (computerId, target) =>
      hub.resolveWindow(computerId, target, { timeoutMs: 1_000 }),
    users: (ownerId, computerId, windowId) =>
      computerUse.nativeTargetUsers(ownerId, computerId, windowId),
    phoneUnavailable: (computerId) => hub.displayUnavailableReason(computerId),
  });
  const tabs = new TabService({
    store: tabStore,
    devices: store,
    nativeTargets: nativeTabs,
    deviceNativeTargets: nativeTabs,
    pages: {
      open: vi.fn(),
      state: vi.fn(),
      activate: vi.fn(),
      bind: vi.fn(),
      closeViewers: vi.fn(),
    },
    plugins: { page: vi.fn() },
    computer: async (ownerId, computerId, db) => ({
      ...(await tabComputer(ownerId, computerId, db)),
      // As the runtime reads it: by the device, whichever of its Runners serves it.
      connected: hub.attached(computerId),
    }),
    canRead: canReadTab,
    readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
    authorize: (actor, _target, db) => authorizeTabActor(actor, db),
    authorizeMembership: authorizeTabActor,
    onError: (error) => {
      throw error;
    },
  });
  const platform = createDeviceServices({
    ...(drivers ? { computerDriver: (id, definition) => drivers.resolve(id, definition) } : {}),
    deviceLink: (id) => `https://home.test/settings/devices/${id}`,
    ...(options.sleepingRunners
      ? { runnerSleeping: (id) => options.sleepingRunners!.has(id) }
      : {}),
    nativeTabs,
    tabs,
    onDeviceTargetAcquired: (target) => tabs.acquired(target),
    ...(options.onTabUsed ? { onTabUsed: options.onTabUsed } : {}),
    nativeTabTarget: async (ownerId, tabId) => {
      const row = await tabStore.get(ownerId, tabId);
      if (!row || (row.kind !== "window" && row.kind !== "phone"))
        throw new Error("Native tab missing");
      return row.kind === "window"
        ? {
            kind: "window",
            computerId: await store.requireDeviceSelfRunnerId(row.computerId),
            windowId: row.windowId!,
            app: row.windowApp!,
            tabGeneration: row.generation,
          }
        : {
            kind: "phone",
            computerId: row.computerId,
            driverGeneration: (await hub.captureRoute(row.computerId))?.generation,
            tabGeneration: row.generation,
          };
    },
    listConnections: (ownerUserId) => connections.listConnections(ownerUserId),
    computerApps: hub,
    computerUse: options.withoutComputerUse ? null : computerUse,
    definitions,
    // Only the Mac and the phone here have streams; the agents' own Runner
    // is connected throughout.
    isRunnerConnected: (runnerId) =>
      (runnerId !== macId && runnerId !== phoneId) || hub.attached(runnerId),
    computerToolEnabled: async () => executionCapability.on,
    computerUseVersion: (runnerId) => (hub.attached(runnerId) ? macVersion.value : undefined),
    ...(options.computerReplTime ? { computerReplTime: options.computerReplTime } : {}),
    mcpImageContent: async () => imageGate.on,

    onConnectionsChanged: () => {
      void persistence
        .listComputerAppSetupRequests(owner.userId)
        .then((requests) => fakeMac.replaceApprovals(requests));
    },

    store: persistence,
  });
  fakeMac.respond = async (setupRequestId, answer) => {
    if (setupRequestId !== answer.setupRequestId)
      return { kind: "refused", message: "This answer names another request." };
    try {
      await platform.devices.computerAppApprovals.respondComputerAppSetup({
        setupRequestId,
        decision: answer.kind,
        actorUserId: owner.userId,

        requestId: randomUUID(),
        authorize: async () => undefined,
      });
      return { kind: answer.kind === "allow" ? "allowed" : "declined" };
    } catch (error) {
      return { kind: "refused", message: error instanceof Error ? error.message : "Refused" };
    }
  };
  await fakeMac.attach();
  await fakePhone?.attach();
  /** The person on the Mac allows one approval; throws with the Host's refusal. */
  const allowOnMac = async (
    setup: Pick<import("@opensteer/integration-core").ComputerAppSetupRequest, "id">,
  ) => {
    const outcome = await fakeMac.answer(setup.id, {
      setupRequestId: setup.id,
      kind: "allow",
    });
    if (outcome.kind !== "allowed") {
      throw new Error(outcome.kind === "refused" ? outcome.message : outcome.kind);
    }
  };
  const commands = new CommandRequestService({
    database,
    requests: store.requests,
    store: new CommandRequestStore(database, store.requests),
  });
  const setRule = async (change: AccessChange) => {
    const key = randomUUID();
    await setAccessRule(
      database,
      { type: "access.set", idempotencyKey: key, change },
      {
        ownerUserId: owner.userId,
        identity: {
          type: "access.set",
          idempotencyKey: key,
          request: { change },
          requestedBy: owner.userId,
          authoritySource: { kind: "person" },
        },
      },
    );
  };
  const world = {
    setRule,
    commands,
    access: new AccessAsk(database, () => commands),
    async allowRequest(id: string) {
      const request = await store.requests.get(id as never);
      expect(request?.command).toMatchObject({
        type: "access.set",
        command: { change: { rule: "allow" } },
      });
      const change = AccessChangeSchema.parse(request?.command?.command.change);
      await setRule(change);
      expect((await store.requests.get(id as never))?.status).toBe("fulfilled");
    },
    async allowMac(name: string, access: "read" | "read-write") {
      const app = Object.values(apps).find((a) => a.displayName === name);
      if (!app) throw new Error("Unknown test app " + name);
      await allowOnMac(
        await platform.devices.computerAppApprovals.requestComputerAppSetup({
          kind: "app",
          app,
          access,
          definitionId: "macos-app",
          actorUserId: owner.userId,
          runnerId: macId,
        }),
      );
    },
    // A phone's screen approval is the phone's: it names the device, not the helper driving it.
    async allowPhone(access: "read" | "read-write") {
      if (!phoneId) throw new Error("Missing phone");
      return platform.devices.computerAppApprovals.setComputerConnection({
        access,
        actorUserId: owner.userId,
        app: null,
        definitionId: "android-phone",
        kind: "app",
        requestId: randomUUID(),
        deviceId: DeviceIdSchema.parse(phoneId),
      });
    },
    database,
    store,
    imageGate,
    executionCapability,
    macVersion,
    macId,
    phoneId,
    fakePhone,
    /** Another person's phone on this Deployment, which nobody else may use. */
    async addStrangersPhone(name: string) {
      const stranger = await store.createUser(`Stranger ${randomUUID()}`);
      return insertComputer(name, "phone", stranger);
    },
    owner,
    persistence,
    connections,
    computerUse,
    hub,
    fakeMac,
    outdatedRunners,
    platform,
    tabs,
    tabStore,
    computerViews,
    async startRun(title: string) {
      return startRun(store, owner, title);
    },
    /** Another Mac of the same owner, enrolled but not connected. */
    addMac: insertMac,
    /** The owner answers from an Opensteer client. */
    async allowPhoneFromClient(
      setup: import("@opensteer/integration-core/computer-app-setup").ComputerAppSetupRequest,
    ) {
      if (!fakePhone || !phoneId || setup.kind !== "app")
        throw new Error("Expected phone access Request.");
      await platform.devices.computerAppApprovals.setComputerConnection({
        access: setup.access,
        actorUserId: owner.userId,
        app: null,
        definitionId: "android-phone",

        kind: "app",
        requestId: `owner-allow:${setup.id}`,
        deviceId: DeviceIdSchema.parse(phoneId),
      });
    },
    /** The phone's connection, once its owner allowed it. */
    async phoneConnection() {
      const found = (await connections.listConnections(owner.userId)).find(
        ({ definitionId, status }) => definitionId === "android-phone" && status !== "revoked",
      );
      if (!found) throw new Error("The phone has no connection");
      return found;
    },
    async connectionFor(app: string) {
      const found = (await connections.listConnections(owner.userId)).find(
        ({ displayName }) => displayName === `${app} on ${mac}`,
      );
      if (!found) throw new Error(`${app} has no connection`);
      return found;
    },
    /** Each app's approved access, and whether it is blocked. */
    async appAccess() {
      return Object.fromEntries(
        (await connections.listConnections(owner.userId)).map((connection) => [
          connection.computer?.app?.displayName,
          connection.computer?.blockedAt ? "blocked" : connection.computer?.access,
        ]),
      );
    },
    async requestById(id: string) {
      const request = await persistence.requests.get(id as never);
      if (!request) throw new Error(`Request ${id} is missing`);
      return request;
    },
    approveOnMac: allowOnMac,
    denyOnMac: async (
      setup: import("@opensteer/integration-core/computer-app-setup").ComputerAppSetupRequest,
    ) =>
      fakeMac.answer(setup.id, {
        setupRequestId: setup.id,
        kind: "deny",
      }),
    async automaticOnMac() {
      const request = await platform.devices.computerAppApprovals.requestComputerAppSetup({
        kind: "policy",
        appApproval: "automatic",
        actorUserId: owner.userId,
        runnerId: macId,
      });
      await vi.waitFor(() => expect(fakeMac.waiting()).toContain(request.id));
      await allowOnMac(request);
    },
    async gateway(run: Awaited<ReturnType<typeof startRun>>, trigger = false) {
      return openGateway(
        platform,
        owner.userId,
        run,
        trigger,
        definitions,
        trigger ? undefined : store,
      );
    },
    async close() {
      tabs.dispose();
      computerViews.shutdown();
      await platform.close();
      await computerUse.shutdown();
      hub.close();
      drivers?.close();
      await rm(dataDirectory, { recursive: true, force: true });
    },
  };
  return world;
}

let mcpRequestId = 0;

export async function openGateway(
  platform: DeviceServicesTestHarness,
  userId: UserId,
  run: Awaited<ReturnType<typeof startRun>>,
  trigger: boolean,
  _definitions: readonly IntegrationDefinition[],
  store?: OpensteerStore,
) {
  const runScope = run.claims;
  const triggerScope = {
    aud: "opensteer-trigger-integration-tools" as const,
    environmentId: run.environmentId,
    executionGeneration: 1,
    exp: 2_000_000_000,
    iat: 1_900_000_000,
    iss: "opensteer-host" as const,
    jti: randomUUID(),
    occurrenceId: createId("triggerOccurrence"),
    requestedBy: userId,
    runnerBootId: "boot",
    runnerId: run.agentRunnerId,
    threadId: run.threadId,
  };
  const { createIntegrationMcpFixture } =
    await import("../mcp/integration-fixture.test-support.js");
  const service = createIntegrationMcpFixture({
    platform,
    ...(store ? { store } : {}),
    publicUrl: new URL("https://opensteer.example.test"),
    runTokens: {
      authenticate: async () => {
        if (trigger) throw new Error("not a Run token");
        return runScope;
      },
    },
    triggerTokens: { authenticate: async () => triggerScope },
  });
  await service.handle(
    {
      headers: { host: "opensteer.example.test" },
      method: "POST",
    } as never,
    {
      end: () => undefined,
      headersSent: false,
      once: () => undefined,
      setHeader: () => undefined,
    } as never,
    {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
        protocolVersion: "2025-06-18",
      },
    },
    "token",
  );
  const listHandler = mcp.listHandler;
  const handler = mcp.callHandler;
  if (!handler) throw new Error("MCP handlers were not registered");
  return {
    list() {
      if (!listHandler) throw new Error("Missing tools/list");
      return listHandler(
        {},
        {
          authInfo: {
            clientId: "journey",
            extra: { scope: trigger ? triggerScope : runScope },
            scopes: [],
            token: "token",
          },
          requestId: ++mcpRequestId,
          signal: new AbortController().signal,
        },
      );
    },
    call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      mcpRequestId += 1;
      return handler(
        { params: { arguments: args, name } },
        {
          // The transport hands each call the scope its request's token proved.
          authInfo: {
            clientId: "journey",
            extra: { scope: trigger ? triggerScope : runScope },
            scopes: [],
            token: "token",
          },
          requestId: mcpRequestId,
          sessionId: "journey",
          signal: signal ?? new AbortController().signal,
        },
      );
    },
  };
}

export interface Owner {
  readonly agentHome: ComputerFolder;
  readonly deploymentId: DeploymentId;
  readonly agentRunnerId: RunnerId;
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly userId: UserId;
}

/** The person, and the Runner their agents run on (not the Mac lending apps). */
export async function createOwner(
  store: OpensteerStore,
  suffix: string,
  directory: string,
  existingUserId?: UserId,
): Promise<Owner> {
  const settings = await store.database
    .selectFrom("personalSettings")
    .selectAll()
    .executeTakeFirst();
  let personal;
  if (settings) {
    const environment = await store.database
      .selectFrom("executionEnvironments")
      .select("id")
      .where("runnerId", "=", settings.agentHomeComputerId)
      .executeTakeFirstOrThrow();
    personal = {
      userId: settings.ownerId,
      runnerId: settings.agentHomeComputerId,
      environmentId: environment.id,
      agentHome: { computerId: settings.agentHomeComputerId, path: settings.agentHomePath },
      deploymentId: (await store.getDeployment())!.id,
    };
  } else personal = await seedPersonalFixture(store.database, directory);
  if (existingUserId && existingUserId !== personal.userId)
    throw new Error("Computer-use fixture must use the real personal owner");
  await sql`insert into principals(id,kind,user_id,display_name) values ('pri_00000000-0000-4000-8000-000000000001','system',null,'Opensteer'),(${"pri_" + randomUUID()},'user',${personal.userId},'Alex') on conflict do nothing`.execute(
    store.database,
  );
  const harnessInstance = await store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("native"),
    environmentId: personal.environmentId,
    name: suffix,
    stateKind: "isolated",
  });
  await store.recordHarnessCatalogs({
    environmentId: personal.environmentId,
    catalogs: [testReadyHarnessCatalog(harnessInstance.id)],
    expectedRevisions: new Map([[harnessInstance.id, harnessInstance.runtimeRevision]]),
  });
  return {
    agentRunnerId: personal.runnerId,
    environmentId: personal.environmentId,
    harnessInstanceId: harnessInstance.id,
    userId: personal.userId,
    agentHome: personal.agentHome,
    deploymentId: personal.deploymentId,
  };
}

/** One Thread with a running Run, which is what a Request and a session belong to. */
export async function startRun(
  store: OpensteerStore,
  owner: Owner,
  title: string,
  existingThreadId?: ThreadId,
) {
  const suffix = randomUUID();
  const { thread } = existingThreadId
    ? { thread: { id: existingThreadId } }
    : await store.createThread({
        createdBy: owner.userId,
        environmentId: owner.environmentId,
        harnessInstanceId: owner.harnessInstanceId,
        idempotencyKey: `thread-${suffix}`,
        modelSelection: testModelSelection,
        title,
      });
  const admitted = await store.enqueueThreadInput({
    content: [{ text: "Start the work", type: "text" }],
    idempotencyKey: `${suffix}-initial-turn`,
    policy: "queue",
    requestedBy: owner.userId,
    source: { kind: "human" },
    threadId: thread.id,
  });
  if (!admitted.command || !admitted.run) throw new Error("Expected the input to queue a Run");
  await store.claimCommand(admitted.command.id, `${suffix}-dispatcher`);
  const runnerBootId = `boot-${suffix}`;
  const binding = await store.acquireExecutionBinding({
    bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: HarnessIdSchema.parse("native"),
    },
    harnessInstanceId: owner.harnessInstanceId,
    leaseTokenHash: `${suffix}-lease`,

    runnerBootId,
    runnerId: owner.agentRunnerId,
    runId: admitted.run.id,
    threadId: thread.id,
  });
  const started: PendingAgentEvent = {
    bindingGeneration: binding.bindingGeneration,
    data: { status: "running" },
    emittedAt: new Date().toISOString(),
    environmentId: owner.environmentId,
    ordinal: 0,
    runId: admitted.run.id,
    threadId: thread.id,
    type: "run.started",
  };
  await store.commitRunnerEvent({
    environmentId: owner.environmentId,
    event: started,
    runnerBootId,
    runnerId: owner.agentRunnerId,
  });
  const scope = await store.runCapabilityScope(admitted.run.id);
  if (!scope) throw new Error("The Run has no live grant");
  const claims: RunCapabilityClaims<"opensteer-run-tools"> = {
    ...scope,
    aud: "opensteer-run-tools",
    exp: 2_000_000_000,
    iat: 1_900_000_000,
    iss: "opensteer-host",
    jti: randomUUID(),
  };
  return {
    claims,
    runnerBootId,
    agentRunnerId: owner.agentRunnerId,
    environmentId: owner.environmentId,
    runId: admitted.run.id,
    threadId: thread.id,
  };
}

/** What the fake Mac says each action did, as the helper words it. */
export function describeFakeAction(action: unknown): string {
  const { target, text, type } = action as {
    readonly target?: { readonly index?: number };
    readonly text?: string;
    readonly type: string;
  };
  if (type === "type") return `Typed "${text ?? ""}"`;
  if (type === "click") return `Clicked element ${target?.index ?? "?"}`;
  return `Performed ${type}`;
}
