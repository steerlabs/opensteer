import type { DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";
import type { KnownDevice } from "../administration/device-access.js";
import type { DeviceDriverResolver, DeviceDriverRoute } from "../computer-use/device-drivers.js";
import {
  HostIntegrationsWindowResolveSchema,
  ComputerUseWindowResolveResultSchema,
  type RunnerIntegrationsWindowResolved,
} from "@opensteer/protocol";
import {
  agentSessionGuardsCapability,
  runnerOffersProtectedInputFeature,
  runnerComputerUseNeedsInputSeat,
  runnerSupportsComputerUse,
  pluginServersCapability,
  pluginServersPhoneReason,
  pluginServersUpdateReason,
  type DisplayProducerSource,
  type NativeWindowTarget,
  type DisplayStreamReason,
  type HostIntegrationsMediaStop,
  type HostIntegrationsMediaUplink,
  type PhysicalInputSeatLease,
} from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  DeviceIdSchema,
  iphoneScreenDefinitionId,
  isPhoneDisplayDefinitionId,
  OpensteerError,
  type DeviceId,
  type DeviceDriverIdentity,
  type RunId,
  type RunnerId,
  type WindowId,
} from "@opensteer/core";
import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import {
  localMcpLaunchWithSecrets,
  type LocalMcpLaunch,
} from "@opensteer/integration-core/local-mcp";
import { type ComputerAppIdentity } from "@opensteer/integration-core/computer-app";
import { type IntegrationServerId } from "@opensteer/integration-core/ids";
import { type IntegrationToolEffect } from "@opensteer/integration-core/effect";
import {
  computerAppServesPlatform,
  isComputerAppDefinition,
} from "@opensteer/integration-core/computer-app";
import type { RunnerAuxiliaryStream, RunnerStreamLossReason } from "@opensteer/orchestration";
import {
  computerUseRequestMayHaveEffect,
  computerOwnerViewSupported,
  macOwnerViewVersion,
  macWindowVideoOwnerViewVersions,
  HostIntegrationsComputerAppWindowsSchema,
  ComputerUseViewWindowsResultSchema,
  type OwnerWindowInfo,
  type RunnerIntegrationsComputerAppWindowsResult,
  PasswordSignInAuthorityCommandSchema,
  type PasswordSignInAuthorityCommand,
  type PasswordSignInAuthorityResult,
  type PasswordSignInAuthorityEvent,
  type LoginReceiverKey,
  type HostIntegrationsComputerView,
  type RunnerIntegrationsComputerViewResult,
  type ComputerUseSessionId,
  computerAppMaxConcurrentInvokes,
  computerAppMaxTimeoutMs,
  runnerIntegrationsCompatibilityReason,
  RunnerAuxiliaryRequestIdSchema,
  type ComputerAppErrorCode,
  type ComputerUseErrorCode,
  type ComputerUseHelperEvent,
  type HostIntegrationsComputerUse,
  type HostIntegrationsInvoke,
  type HostIntegrationsMcpMessage,
  type HostIntegrationsOperation,
  type IntegrationsModuleEvent,
  type MachineAppStatus,
  type RunnerIntegrationsDeviceStatus,
  type DeviceDriverTarget,
  type McpSessionCloseCode,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryRequestId,
  sameRunnerAuxiliaryFence,
  type RunnerIntegrationsComputerUseResult,
  type RunnerIntegrationsResult,
} from "@opensteer/protocol";
import { MutationQueue } from "@opensteer/shared/mutationQueue";

export const computerAppSubmitTimeoutMs = 10_000;
/** How long a computer has to start an MCP server it was asked to run. */
export const computerMcpOpenTimeoutMs = 30_000;
const screenBringUpGraceMs = 5_000;
const screenFailureCooldownMs = 15_000;
const screenProbeMissCooldownMs = 10_000;

function isScreenUnreachableStatus(status: RunnerIntegrationsDeviceStatus | undefined): boolean {
  if (!status || status.availability.state === "ready") return false;
  const kind = status.availability.reason?.kind;
  return (
    kind === "not-connected" ||
    kind === "helper-unavailable" ||
    kind === "runtime-failed" ||
    kind === "driver-offline"
  );
}

function isScreenSettledReachableStatus(
  status: RunnerIntegrationsDeviceStatus | null | undefined,
): boolean {
  if (!status) return false;
  if (status.availability.state === "ready") return true;
  const kind = status.availability.reason?.kind;
  return !isScreenUnreachableStatus(status) && kind !== "connecting" && kind !== "unreported";
}

/** Why a session with a computer's MCP server could not open, or ended. */
export class ComputerMcpSessionError extends Error {
  readonly code: McpSessionCloseCode | "offline" | "outcome-unknown";

  constructor(code: McpSessionCloseCode | "offline" | "outcome-unknown", message: string) {
    super(message);
    this.code = code;
    this.name = "ComputerMcpSessionError";
  }
}

/** Refusals from the owner-only picker transport, without a task session. */
export class ComputerAppWindowsError extends Error {
  readonly code: ComputerUseErrorCode | "offline";
  constructor(code: ComputerUseErrorCode | "offline", message: string) {
    super(message);
    this.name = "ComputerAppWindowsError";
    this.code = code;
  }
}

function abandonedMcpSession(): ComputerMcpSessionError {
  return new ComputerMcpSessionError("offline", "That MCP session was closed as it opened.");
}

/** One open session with an MCP server a computer runs. */
export interface ComputerMcpSession {
  close(): Promise<void>;
  send(message: HostIntegrationsMcpMessage["message"]): Promise<void>;
}

interface McpSessionEntry {
  readonly builtin?: boolean;
  exitUnconfirmed?: true;
  readonly serverId: IntegrationServerId;
  readonly onclose: (error: ComputerMcpSessionError | null) => void;
  readonly onmessage: (message: unknown) => void;
  /** Settles the open while the computer has not answered it. */
  opening: { resolve(): void; reject(error: ComputerMcpSessionError): void } | null;
  closing?: PromiseWithResolvers<void>;
}

/** The value a computer app returns, as the result frame carries it. */
export type ComputerAppValue = Extract<
  RunnerIntegrationsResult["result"],
  { readonly kind: "ok" }
>["value"];

/**
 * What the `integrations` module's stream can do, as whatever routes invokes
 * over it sees. The fence, the lease and the Runner's identity all come from
 * the registry that admitted the socket.
 */
export interface ComputerAppControlPeer {
  readonly id: string;
  close(code: number, reason: string): void;
  send(message: HostIntegrationsOperation): Promise<void>;
}

/** A transport refusal made before the invoke frame was handed to its socket. */
export class ComputerAppSubmissionNotStartedError extends Error {
  readonly close: { readonly code: number; readonly reason: string } | null;

  constructor(
    message: string,
    close: { readonly code: number; readonly reason: string } | null = null,
  ) {
    super(message);
    this.name = "ComputerAppSubmissionNotStartedError";
    this.close = close;
  }
}

/**
 * How one invoke ended.
 *
 * Every expected condition is a value rather than a thrown error, because each
 * one becomes a sentence in a tool result: a computer that is asleep, an app
 * that needs a grant and an operation the computer's build does not know are
 * all ordinary answers, not faults of the Host.
 */
export type ComputerAppInvokeOutcome =
  | { readonly kind: "ok"; readonly value: ComputerAppValue }
  | {
      readonly code: ComputerAppErrorCode | "lost" | "offline";
      readonly kind: "error";
      readonly message: string;
      /** Whether trying again could plausibly give a different answer. */
      readonly retryable: boolean;
    };

export interface ComputerAppInvokeInput {
  readonly authorize?: () => Promise<void>;
  /** The lesser of the connection's ceiling and the calling grant's access. */
  readonly access: HostIntegrationsInvoke["access"];
  readonly arguments: HostIntegrationsInvoke["arguments"];
  /** The Host's `computerAppOperationContract`, which the Runner must match. */
  readonly contract: HostIntegrationsInvoke["contract"];
  readonly definitionId: HostIntegrationsInvoke["definitionId"];
  readonly files?: HostIntegrationsInvoke["files"];
  /** What the operation does, which decides what losing the answer means. */
  readonly effect: IntegrationToolEffect;
  readonly operation: HostIntegrationsInvoke["operation"];
  readonly runnerId: RunnerId;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** One invoke whose frame has left the Host, or failed to. */
export interface ComputerAppInvokeSend {
  readonly outcome: Promise<ComputerAppInvokeOutcome>;
}

/** The value one computer-use operation answers with, as the frame carries it. */
export type ComputerUseValue = Extract<
  RunnerIntegrationsComputerUseResult["result"],
  { readonly kind: "ok" }
>["value"];

/**
 * How one computer-use operation ended.
 *
 * The codes are computer use's own vocabulary rather than the invoke codes,
 * plus `offline` for a Mac this Host cannot reach at all — which the helper
 * cannot say about itself, and which reads as a different sentence than any
 * refusal the helper makes.
 */
export type ComputerUseOutcome =
  | { readonly kind: "ok"; readonly value: ComputerUseValue }
  | {
      /**
       * Set when this Host stopped waiting for an answer the Mac may still
       * give — the caller cancelled, or the deadline and its grace passed —
       * rather than the Mac or the stream saying anything.
       */
      readonly abandoned?: "cancelled" | "deadline";
      readonly code: ComputerUseErrorCode | "offline";
      readonly kind: "error";
      readonly message: string;
      readonly retryable: boolean;
    };

/**
 * How much longer than a computer-use deadline this Host waits.
 *
 * The frame carries the deadline to every hop and each hop counts it from
 * when it received the frame, so the helper can stop between actions at the
 * deadline and still report what it completed. Every hop waits the deadline
 * plus a grace longer than the grace of the hop inside it, and the Host is
 * the outermost, so an inner hop's answer — its report, or its own
 * outcome-unknown after it closed that one session — always arrives first.
 * Giving up at the deadline itself would turn an answer on its way into an
 * unknown outcome.
 */
export const computerUseAnswerGraceMs = 6_000;
/**
 * What a view request comes to: the computer's answer, or no answer before its
 * time and grace ran out, which is the Home's own finding and never a frame.
 */
export type ComputerViewOutcome =
  | RunnerIntegrationsComputerViewResult["result"]
  | { readonly kind: "error"; readonly code: "no-answer"; readonly message: string };

export type ComputerTargetId = DeviceId | RunnerId;

export type NativeMediaEvent = Extract<
  IntegrationsModuleEvent,
  {
    type:
      | "runner.integrations.media.stopped"
      | "runner.integrations.media.uplink.request"
      | "runner.integrations.display.source-changed"
      | "runner.integrations.display.source-ended";
  }
>;

type DisplayResolutionReply = {
  readonly target: NativeWindowTarget | null;
  readonly windowId?: WindowId | undefined;
  readonly reason?: DisplayStreamReason | undefined;
};

export type DisplayResolution =
  | { readonly target: NativeWindowTarget; readonly windowId: WindowId }
  | { readonly target: null; readonly reason: DisplayStreamReason };

export interface ComputerUseSendInput {
  readonly route?: DeviceDriverRoute | undefined;
  readonly requestId?: RunnerAuxiliaryRequestId;
  /** The lesser of the connection's ceiling and the calling grant's access. */
  readonly access: HostIntegrationsComputerUse["access"];
  /** What the Host resolved from the connection; never a caller's argument. */
  readonly app: HostIntegrationsComputerUse["app"];
  readonly allowLockedUse?: true;
  /** Phone displays name their codec; Mac self frames retain their original shape. */
  readonly definitionId?: NonNullable<HostIntegrationsComputerUse["definitionId"]>;
  readonly operation: HostIntegrationsComputerUse["operation"];
  readonly params: HostIntegrationsComputerUse["params"];
  readonly runId: HostIntegrationsComputerUse["runId"];
  readonly runnerId: ComputerTargetId;
  readonly sessionId: HostIntegrationsComputerUse["sessionId"];
  readonly threadTitle: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly submitted?: () => void;
  readonly trackClose?: true;
  readonly phoneHold?: true;
}

export interface ComputerUseSend {
  readonly outcome: Promise<ComputerUseOutcome>;
  /** Fenced native settlement, retained after the caller abandons its answer. */
  readonly audit?: Promise<ComputerUseOutcome>;
}

export interface PhoneDisplayCapabilityDiagnostic {
  readonly deviceId?: DeviceId;
  readonly role?: "self" | "screen";
  readonly driverGeneration?: number;
  readonly availabilityReason?: import("@opensteer/protocol").DeviceCapabilityReason | null;
  readonly runnerId: RunnerId;
  readonly connectionGeneration: number;
  readonly protocolVersion: number | null;
  readonly runtimeVersion: string | null;
  readonly state: "attached" | "reported" | "detached";
  readonly displayAvailable: boolean | null;
  readonly reason: RunnerStreamLossReason | null;
}

export interface ComputerAppHubOptions {
  readonly drivers?: DeviceDriverResolver;
  /** True when a Device currently holds an active computer-use session or live display stream. */
  readonly hasActiveDeviceWork?: (
    deviceId: DeviceId,
    options?: {
      readonly ignoreRunId?: RunId | undefined;
      readonly inFlightOnly?: boolean | undefined;
    },
  ) => boolean;
  readonly onDeviceIdentityHash?: (route: DeviceDriverRoute, identityHash: string) => void;
  /** Records a computer whose Runner is too old for an operation, as a refused admission does. */
  readonly recordRunnerOutdated?: (runner: {
    readonly runnerId: RunnerId;
    readonly connectionGeneration: number;
  }) => Promise<void>;
  readonly requireDeviceAgentAccess?: (
    deviceId: DeviceId,
    /** What a listing already read of the device. */
    known?: KnownDevice,
    definitionId?: string,
  ) => Promise<void>;
  readonly onDeviceInvalidated?: (
    binding: DeviceDriverIdentity,
    options?: { readonly authorityRevoked?: boolean },
  ) => void;
  readonly onDeviceInputWithdrawn?: (deviceId: DeviceId) => void;
  readonly onDeviceRemoved?: (deviceId: DeviceId, removed: boolean) => void;
  /**
   * Device plugins follow the device switch. A plugin's server (`server`) is a program agents run
   * there, so it needs Run tasks instead.
   */
  readonly requireAgentAccess?: (
    runnerId: RunnerId,
    database?: Kysely<DatabaseSchema>,
    server?: boolean,
    definitionId?: string,
  ) => Promise<void>;
  readonly packageSource?: (
    serverId: IntegrationServerId,
    runnerId: RunnerId,
    launch: LocalMcpLaunch,
  ) => { token: string } | undefined;
  readonly onPhoneDisplayCapability?: (status: PhoneDisplayCapabilityDiagnostic) => void;
  readonly onNativeMediaEvent?: (runnerId: ComputerTargetId, event: NativeMediaEvent) => void;
  readonly onDisplayEvent?: (
    runnerId: ComputerTargetId,
    event: Extract<
      IntegrationsModuleEvent,
      {
        type:
          | "runner.integrations.display.power-result"
          | "runner.integrations.display.input-result"
          | "runner.integrations.display.editing"
          | "runner.integrations.display.clipboard"
          | "runner.integrations.mac-owner.event"
          | "runner.integrations.display.state"
          | "runner.integrations.display.source-ended"
          | "runner.integrations.display.source-changed";
      }
    >,
  ) => void;
  /**
   * The definitions this Host's catalog describes. The catalog is the one
   * description of an app, so a computer reporting one this Host does not know
   * is reporting something nobody here could name or call.
   */
  readonly knownDefinitionIds: () => ReadonlySet<string>;
  /** What every attach, detach and changed status makes stale. */
  readonly onChanged: (runnerId: RunnerId) => void;
  /**
   * That computer's `integrations` stream is gone.
   *
   * The desktop closes the helper session bound to a bridge connection the
   * moment that Runner's socket drops, so the Host's own record of it is over
   * too and holding it would make the Mac look busy to the next Run.
   */
  readonly onRunnerDetached?: (
    runnerId: RunnerId,
    reason: RunnerStreamLossReason,
    fence: RunnerAuxiliaryFrameFence,
  ) => void;
  /** An unsolicited helper event from the current fenced stream. */
  readonly onComputerUseEvent?: (
    deviceId: ComputerTargetId,
    event: ComputerUseHelperEvent,
    route?: DeviceDriverRoute,
  ) => void;
  /**
   * That computer's `integrations` stream is now the current one. Its Mac is
   * owed the whole approval list, which is how an approval made while it was
   * away reaches it.
   */
  readonly onPluginDataRemoved?: (runnerId: RunnerId, pluginId: string) => Promise<void>;
  readonly onBuiltinPluginsChanged?: (runnerId: RunnerId) => void;
  readonly onRunnerAttached?: (runnerId: RunnerId) => void;
  /** The person's answer to one approval, from the Mac it waits on. */

  /** That Mac asked for its whole approval list again. */
}

interface PendingInvoke {
  readonly effect: IntegrationToolEffect;
  readonly kind: "invoke";
  /** Idempotent: the first answer to arrive is the one the caller gets. */
  readonly settle: (outcome: ComputerAppInvokeOutcome) => void;
}

interface PendingComputerUse {
  readonly route?: DeviceDriverRoute | undefined;
  readonly effect: IntegrationToolEffect;
  readonly kind: "computer-use";
  readonly settle: (outcome: ComputerUseOutcome, terminal?: boolean) => void;
}

type PendingCall = PendingInvoke | PendingComputerUse;

export type PasswordSignInHubEvent =
  PasswordSignInAuthorityEvent | { readonly type: "authority-lost" };

interface StandbyPresence {
  readonly driverGeneration: number;
  readonly present: boolean;
  readonly transport: "usb" | "wifi" | null;
  readonly updatedAt: number;
}

interface AttachedIntegrations {
  readonly assignments: Map<DeviceId, number>;
  readonly standbyAssignments: Map<DeviceId, number>;
  readonly deviceStatuses: Map<DeviceId, RunnerIntegrationsDeviceStatus>;
  readonly standbyPresences: Map<DeviceId, StandbyPresence>;
  readonly pendingProbes: Map<
    RunnerAuxiliaryRequestId,
    (result: { readonly reachable: boolean; readonly transport: "usb" | "wifi" | null }) => void
  >;
  loginText: LoginReceiverKey | null;
  passwordSignIn: boolean;
  readonly pendingPasswords: Map<
    RunnerAuxiliaryRequestId,
    (result: PasswordSignInAuthorityResult) => void
  >;
  apps: readonly MachineAppStatus[];
  statusReceived: boolean;
  ownerViewVersion: number | undefined;
  /** The Mac's helper had not answered when it reported: owner view is not known yet. */
  ownerViewPending: boolean;
  displayAvailable: boolean;
  readonly displayResolutions: Map<
    RunnerAuxiliaryRequestId,
    (result: DisplayResolutionReply | null) => void
  >;
  readonly pendingWindowQueries: Map<
    RunnerAuxiliaryRequestId,
    (result: RunnerIntegrationsWindowResolved["result"]) => void
  >;
  readonly pendingOwnerWindows: Map<
    RunnerAuxiliaryRequestId,
    (result: RunnerIntegrationsComputerAppWindowsResult["result"]) => void
  >;
  readonly pendingViews: Map<
    RunnerAuxiliaryRequestId,
    {
      readonly route?: DeviceDriverRoute | undefined;
      settle(result: ComputerViewOutcome): void;
    }
  >;
  readonly mcpSessions: Map<string, McpSessionEntry>;
  readonly peer: ComputerAppControlPeer;
  readonly pending: Map<RunnerAuxiliaryRequestId, PendingCall>;

  stream: RunnerAuxiliaryStream;
}

/** One attached computer as the computer-app surfaces name it, from its live stream. */
export interface ComputerAppMachine {
  readonly name: string;
  readonly runnerId: ComputerTargetId;
  readonly status: MachineAppStatus | null;
}

/**
 * The Host's end of every `integrations` stream: the last status each computer
 * reported, and the invokes in flight on it.
 *
 * Admission and the wait for an answer are deliberately separate calls. An
 * invoke is decided under `withRunnerAdmission` — is the connection still
 * there, does its access still cover this operation — and `send` returns as
 * soon as the frame has left, so the turn a disconnect or an access change
 * needs is not held for the seconds an app takes to answer. `invoke` is the
 * whole thing for a caller with nothing to serialise against.
 *
 * Losing the answer to a `write` is not the same as the write not happening.
 * A deadline, an abort and a dropped stream all end a call without knowing
 * what the computer did, so a write reports `outcome-unknown` and nothing is
 * ever retried here; a read changed nothing and is a plain retryable failure.
 * Only `ComputerAppSubmissionNotStartedError` proves the frame never left. A
 * generic send rejection remains uncertain because the socket may already
 * have accepted the complete frame.
 */
export class ComputerAppHub {
  readonly #byPeer = new Map<string, AttachedIntegrations>();
  readonly #byRunner = new Map<RunnerId, AttachedIntegrations>();
  readonly #options: ComputerAppHubOptions;
  readonly #passwordListeners = new Set<
    (runnerId: RunnerId, event: PasswordSignInHubEvent) => void
  >();
  readonly #turns = new Map<RunnerId, { readonly queue: MutationQueue; waiting: number }>();
  readonly #failoverWork = new Map<string, Promise<boolean>>();
  readonly #readyWaiters = new Map<DeviceId, Set<() => void>>();
  readonly #screenActiveSince = new Map<
    DeviceId,
    {
      readonly runnerId: RunnerId;
      readonly since: number;
      settled: boolean;
      bringUpElapsed: boolean;
    }
  >();
  readonly #bringUpTimers = new Map<DeviceId, ReturnType<typeof setTimeout>>();
  readonly #cooldownTimers = new Map<DeviceId, ReturnType<typeof setTimeout>>();
  readonly #screenFailureCooldown = new Map<string, number>();
  readonly #lastProbeMiss = new Map<DeviceId, number>();
  #closed = false;

  constructor(options: ComputerAppHubOptions) {
    this.#options = options;
  }

  /**
   * The device a frame that names none speaks for: the one its Runner drives directly (its own,
   * or the Android phone whose screen helper it is).
   */
  selfTarget(runnerId: RunnerId): ComputerTargetId {
    return this.#options.drivers?.directDevice(runnerId) ?? runnerId;
  }

  #cachedRoute(target: ComputerTargetId, definitionId?: string): DeviceDriverRoute | undefined {
    const drivers = this.#options.drivers;
    if (!drivers) return undefined;
    try {
      const deviceId = DeviceIdSchema.parse(target);
      const binding = drivers.binding(
        deviceId,
        definitionId ?? drivers.defaultDefinitionId(deviceId),
      );
      const stream = this.#byRunner.get(binding.runnerId)?.stream;
      if (!stream || Date.parse(stream.streamLeaseExpiresAt) <= Date.now()) return undefined;
      const relayed = drivers.relayed(binding);
      if (
        relayed &&
        (stream.identity.modules.integrations?.screenDrivers !== 1 ||
          this.#byRunner.get(binding.runnerId)?.assignments.get(binding.deviceId) !==
            binding.generation)
      )
        return undefined;
      return { ...binding, relayed, auxiliaryFence: { ...stream.fence } };
    } catch {
      return undefined;
    }
  }

  #targetEntry(target: ComputerTargetId): AttachedIntegrations | undefined {
    if (!this.#options.drivers) return this.#byRunner.get(target as RunnerId);
    const route = this.#cachedRoute(target);
    return route ? this.#byRunner.get(route.runnerId) : undefined;
  }

  /**
   * The device's own Runner when a Mac relays its screen: an iPhone whose app is signed in. Its
   * data apps are its own; its display is the screen's.
   */
  #selfEntry(target: ComputerTargetId): AttachedIntegrations | undefined {
    const self = this.#options.drivers
      ?.bindings()
      .find((binding) => binding.deviceId === target && binding.role === "self");
    const entry = self ? this.#byRunner.get(self.runnerId) : undefined;
    return entry && !this.#closed && Date.parse(entry.stream.streamLeaseExpiresAt) > Date.now()
      ? entry
      : undefined;
  }

  #entryFor(target: ComputerTargetId, definitionId?: string): AttachedIntegrations | undefined {
    if (!this.#options.drivers) return this.#byRunner.get(target as RunnerId);
    if (
      definitionId !== undefined &&
      !isPhoneDisplayDefinitionId(definitionId) &&
      this.#relayedWithSelf(target)
    )
      return this.#selfEntry(target);
    if (definitionId === iphoneScreenDefinitionId) {
      const route = this.#cachedRoute(target, iphoneScreenDefinitionId);
      return route?.relayed ? this.#byRunner.get(route.runnerId) : undefined;
    }
    return this.#targetEntry(target);
  }

  /** An iPhone with its own app whose screen a Mac relays: two Runners serve one device. */
  #relayedWithSelf(target: ComputerTargetId): boolean {
    return (
      this.#isRelayed(target) &&
      (this.#options.drivers
        ?.bindings()
        .some((binding) => binding.deviceId === target && binding.role === "self") ??
        false)
    );
  }

  /** A Mac relays this device's screen (never an Android phone, whose helper is direct). */
  #isRelayed(target: ComputerTargetId): boolean {
    const drivers = this.#options.drivers;
    return (
      drivers
        ?.bindings()
        .some((binding) => binding.deviceId === target && drivers.relayed(binding)) ?? false
    );
  }

  screenDriverConnection(
    runnerId: RunnerId,
  ): { readonly connectionGeneration: number; readonly screenDrivers: 1 } | null {
    const entry = this.#byRunner.get(runnerId);
    const module = entry?.stream.identity.modules.integrations;
    return entry &&
      !this.#closed &&
      Date.parse(entry.stream.streamLeaseExpiresAt) > Date.now() &&
      module?.platform === "darwin" &&
      module.screenDrivers === 1 &&
      runnerIntegrationsCompatibilityReason(module) === null
      ? { connectionGeneration: entry.stream.fence.connectionGeneration, screenDrivers: 1 }
      : null;
  }

  async captureRoute(
    target: ComputerTargetId,
    definitionId?: string,
  ): Promise<DeviceDriverRoute | undefined> {
    if (!this.#options.drivers) {
      if (definitionId === iphoneScreenDefinitionId)
        throw new OpensteerError({ code: "forbidden", message: "No screen driver is assigned." });
      return undefined;
    }
    await this.#options.drivers.resolve(DeviceIdSchema.parse(target), definitionId);
    const route = this.#cachedRoute(target, definitionId);
    if (!route)
      throw new OpensteerError({
        code: "runner_offline",
        message: "The Device driver is offline.",
      });
    return route;
  }

  routeCurrent(route: DeviceDriverRoute): boolean {
    const entry = this.#byRunner.get(route.runnerId);
    return (
      !this.#closed &&
      !!this.#options.drivers?.current(route) &&
      !!entry &&
      sameRunnerAuxiliaryFence(entry.stream.fence, route.auxiliaryFence) &&
      Date.parse(entry.stream.streamLeaseExpiresAt) > Date.now()
    );
  }

  withDeviceAdmission<T>(target: ComputerTargetId, action: () => Promise<T>): Promise<T> {
    if (!this.#options.drivers) return this.withRunnerAdmission(target as RunnerId, action);
    return this.#options.drivers.withAdmission(DeviceIdSchema.parse(target), async () => {
      const deviceId = DeviceIdSchema.parse(target);
      await this.#options.drivers!.refreshDevice(deviceId);
      const runnerIds = [
        ...new Set([
          ...this.#options
            .drivers!.bindings()
            .filter((binding) => binding.deviceId === deviceId)
            .map((binding) => binding.runnerId),
          ...(this.#cachedRoute(target) ? [this.#cachedRoute(target)!.runnerId] : []),
        ]),
      ].sort();
      const enter = (index: number): Promise<T> =>
        index < runnerIds.length
          ? this.withRunnerAdmission(runnerIds[index]!, () => enter(index + 1))
          : action();
      return enter(0);
    });
  }

  withDeviceAdmissions<T>(ids: readonly ComputerTargetId[], action: () => Promise<T>): Promise<T> {
    return this.#options.drivers
      ? this.#options.drivers.withAdmissions(
          ids.map((id) => DeviceIdSchema.parse(id)),
          action,
        )
      : action();
  }

  devicesForRunner(runnerId: RunnerId): readonly DeviceId[] {
    return (
      this.#options.drivers
        ?.bindings()
        .filter((binding) => binding.runnerId === runnerId)
        .map((binding) => binding.deviceId) ?? []
    );
  }

  forgetDevice(deviceId: DeviceId, removed = false): void {
    this.#clearBringUpTimer(deviceId);
    this.#clearCooldownTimer(deviceId);
    this.#screenActiveSince.delete(deviceId);
    this.#lastProbeMiss.delete(deviceId);
    this.#clearFailoverWork(deviceId);
    for (const key of this.#screenFailureCooldown.keys()) {
      if (key.startsWith(`${deviceId}|`)) this.#screenFailureCooldown.delete(key);
    }
    for (const binding of this.#options.drivers?.bindings() ?? [])
      if (binding.deviceId === deviceId) this.invalidateDevice(binding);
    this.#options.onDeviceRemoved?.(deviceId, removed);
  }

  deviceStatus(target: ComputerTargetId): RunnerIntegrationsDeviceStatus | null {
    if (!this.#isRelayed(target)) return null;
    const route = this.#cachedRoute(target, iphoneScreenDefinitionId);
    return route?.relayed
      ? (this.#byRunner.get(route.runnerId)?.deviceStatuses.get(route.deviceId) ?? null)
      : null;
  }

  activeScreenRunnerId(deviceId: DeviceId): RunnerId | undefined {
    return this.#options.drivers?.activeScreenRunner(deviceId);
  }

  screenDriverLiveState(
    deviceId: DeviceId,
    runnerId: RunnerId,
    generation: number,
  ): {
    readonly active: boolean;
    readonly online: boolean;
    readonly transport: "usb" | "wifi" | null;
    readonly standbyPresent?: boolean;
    readonly availability: RunnerIntegrationsDeviceStatus["availability"] | undefined;
  } {
    const active = this.#options.drivers?.activeScreenRunner(deviceId) === runnerId;
    const entry = this.#screenEntry(runnerId);
    const online = entry !== undefined;
    if (active) {
      const reported = entry?.deviceStatuses.get(deviceId);
      const status = reported?.driverGeneration === generation ? reported : undefined;
      return {
        active: true,
        online,
        transport: status?.transport ?? null,
        availability: status?.availability,
      };
    }
    const reported = entry?.standbyPresences.get(deviceId);
    const presence = reported?.driverGeneration === generation ? reported : undefined;
    return {
      active: false,
      ...(presence ? { standbyPresent: presence.present } : {}),
      online,
      transport: presence?.present ? presence.transport : null,
      availability: undefined,
    };
  }

  #screenEntry(runnerId: RunnerId): AttachedIntegrations | undefined {
    const entry = this.#byRunner.get(runnerId);
    if (
      !entry ||
      this.#closed ||
      Date.parse(entry.stream.streamLeaseExpiresAt) <= Date.now() ||
      entry.stream.identity.modules.integrations?.screenDrivers !== 1
    )
      return undefined;
    return entry;
  }

  #notifyReadyWaiters(deviceId: DeviceId): void {
    const waiters = this.#readyWaiters.get(deviceId);
    if (!waiters) return;
    for (const wake of waiters) wake();
  }

  #presenceRank(entry: AttachedIntegrations | undefined, deviceId: DeviceId): number {
    if (!entry) return -1;
    const activeStatus = entry.deviceStatuses.get(deviceId);
    if (activeStatus?.availability.state === "ready") {
      return activeStatus.transport === "usb" ? 4 : 3;
    }
    const presence = entry.standbyPresences.get(deviceId);
    if (presence?.present) return presence.transport === "usb" ? 2 : 1;
    return 0;
  }

  #clearFailoverWork(deviceId: DeviceId): void {
    for (const key of this.#failoverWork.keys()) {
      if (key === deviceId || key.startsWith(`${deviceId}|`)) this.#failoverWork.delete(key);
    }
  }

  #clearBringUpTimer(deviceId: DeviceId): void {
    const timer = this.#bringUpTimers.get(deviceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#bringUpTimers.delete(deviceId);
    }
  }

  #clearCooldownTimer(deviceId: DeviceId): void {
    const timer = this.#cooldownTimers.get(deviceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#cooldownTimers.delete(deviceId);
    }
  }

  #scheduleBringUpCheck(deviceId: DeviceId, runnerId: RunnerId): void {
    this.#clearBringUpTimer(deviceId);
    const drivers = this.#options.drivers;
    if (!drivers || this.#closed || drivers.screenBindings(deviceId).length <= 1) return;
    const timer = setTimeout(() => {
      this.#bringUpTimers.delete(deviceId);
      if (this.#closed) return;
      if (this.#options.drivers?.activeScreenRunner(deviceId) !== runnerId) return;
      const activeSince = this.#screenActiveSince.get(deviceId);
      if (!activeSince || activeSince.runnerId !== runnerId || activeSince.settled) return;
      // Mark dwell elapsed explicitly rather than re-comparing wall-clock `Date.now()` —
      // Node timers can fire 1–2 ms before `since + screenBringUpGraceMs`.
      activeSince.bringUpElapsed = true;
      const entry = this.#screenEntry(runnerId);
      const status = entry?.deviceStatuses.get(deviceId);
      if (!entry || status === undefined || isScreenUnreachableStatus(status)) {
        this.#clearProbeMiss(deviceId);
        void this.ensureScreenDriverReachable(deviceId).catch(() => undefined);
      }
    }, screenBringUpGraceMs);
    timer.unref();
    this.#bringUpTimers.set(deviceId, timer);
  }

  #scheduleCooldownRecheck(
    deviceId: DeviceId,
    cooledRunnerId: RunnerId,
    expectedUntil: number,
    delayMs: number,
  ): void {
    this.#clearCooldownTimer(deviceId);
    if (this.#closed) return;
    const timer = setTimeout(
      () => {
        this.#cooldownTimers.delete(deviceId);
        if (this.#closed) return;
        // Expire only this exact cooldown entry so a newer cooldown recorded later is never shortened.
        const key = `${deviceId}|${cooledRunnerId}`;
        if (this.#screenFailureCooldown.get(key) === expectedUntil) {
          this.#screenFailureCooldown.delete(key);
        }
        const drivers = this.#options.drivers;
        if (!drivers || drivers.screenBindings(deviceId).length <= 1) return;
        const activeRunner = drivers.activeScreenRunner(deviceId);
        const activeEntry = activeRunner ? this.#screenEntry(activeRunner) : undefined;
        const activeStatus = activeEntry?.deviceStatuses.get(deviceId);
        if (
          !activeEntry ||
          ((activeStatus === undefined || isScreenUnreachableStatus(activeStatus)) &&
            !this.#isScreenInBringUp(deviceId, activeRunner!, activeStatus))
        ) {
          this.#clearProbeMiss(deviceId);
          void this.ensureScreenDriverReachable(deviceId).catch(() => undefined);
        }
      },
      Math.max(0, delayMs),
    );
    timer.unref();
    this.#cooldownTimers.set(deviceId, timer);
  }

  #armSoonestCooldownRecheck(
    deviceId: DeviceId,
    onlineStandbys: readonly DeviceDriverIdentity[],
  ): void {
    let soonest: { readonly runnerId: RunnerId; readonly until: number } | undefined;
    for (const binding of onlineStandbys) {
      const until = this.#screenFailureCooldown.get(`${deviceId}|${binding.runnerId}`);
      if (until !== undefined && (!soonest || until < soonest.until)) {
        soonest = { runnerId: binding.runnerId, until };
      }
    }
    if (soonest) {
      this.#scheduleCooldownRecheck(
        deviceId,
        soonest.runnerId,
        soonest.until,
        Math.max(0, soonest.until - Date.now()),
      );
    }
  }

  #noteActiveScreen(deviceId: DeviceId, runnerId: RunnerId): void {
    if (this.#screenActiveSince.get(deviceId)?.runnerId !== runnerId) {
      this.#screenActiveSince.set(deviceId, {
        runnerId,
        since: Date.now(),
        settled: false,
        bringUpElapsed: false,
      });
      this.#scheduleBringUpCheck(deviceId, runnerId);
    }
  }

  #markActiveScreenSettled(deviceId: DeviceId, runnerId: RunnerId): void {
    const activeSince = this.#screenActiveSince.get(deviceId);
    if (!activeSince || activeSince.runnerId !== runnerId) {
      this.#screenActiveSince.set(deviceId, {
        runnerId,
        since: Date.now(),
        settled: true,
        bringUpElapsed: true,
      });
    } else {
      activeSince.settled = true;
      activeSince.bringUpElapsed = true;
    }
    this.#clearBringUpTimer(deviceId);
    this.#clearCooldownTimer(deviceId);
  }

  #recordScreenFailure(deviceId: DeviceId, runnerId: RunnerId): void {
    this.#screenFailureCooldown.set(
      `${deviceId}|${runnerId}`,
      Date.now() + screenFailureCooldownMs,
    );
  }

  #clearScreenFailure(deviceId: DeviceId, runnerId: RunnerId): void {
    this.#screenFailureCooldown.delete(`${deviceId}|${runnerId}`);
  }

  #isScreenInFailureCooldown(deviceId: DeviceId, runnerId: RunnerId): boolean {
    const key = `${deviceId}|${runnerId}`;
    const until = this.#screenFailureCooldown.get(key);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.#screenFailureCooldown.delete(key);
      return false;
    }
    return true;
  }

  #isScreenInBringUp(
    deviceId: DeviceId,
    runnerId: RunnerId,
    status: RunnerIntegrationsDeviceStatus | undefined,
  ): boolean {
    if (status?.availability.reason?.kind === "connecting") return true;
    const activeSince = this.#screenActiveSince.get(deviceId);
    if (!activeSince || activeSince.runnerId !== runnerId) {
      this.#noteActiveScreen(deviceId, runnerId);
      return true;
    }
    if (activeSince.settled || activeSince.bringUpElapsed) return false;
    return Date.now() - activeSince.since < screenBringUpGraceMs;
  }

  #clearProbeMiss(deviceId: DeviceId): void {
    this.#lastProbeMiss.delete(deviceId);
  }

  #electActiveScreenDrivers(): DeviceDriverIdentity[] {
    const drivers = this.#options.drivers;
    if (!drivers) return [];
    const deviceIds = [...new Set(drivers.allScreenBindings().map((b) => b.deviceId))];
    const invalidated: DeviceDriverIdentity[] = [];
    for (const deviceId of deviceIds) {
      const screens = drivers.screenBindings(deviceId);
      if (screens.length <= 1) continue;
      const currentRunner = drivers.activeScreenRunner(deviceId);
      const current = screens.find((b) => b.runnerId === currentRunner) ?? screens[0]!;
      const currentEntry = this.#screenEntry(current.runnerId);
      const currentStatus = currentEntry?.deviceStatuses.get(deviceId);
      const currentReady =
        currentEntry !== undefined && currentStatus?.availability.state === "ready";
      const busy = this.#options.hasActiveDeviceWork?.(deviceId) === true;
      if (currentEntry) {
        this.#noteActiveScreen(deviceId, current.runnerId);
        if (isScreenSettledReachableStatus(currentStatus)) {
          this.#markActiveScreenSettled(deviceId, current.runnerId);
        }
      }

      let chosen: DeviceDriverIdentity | undefined;
      let demotedUnreachable = false;
      if (!currentEntry) {
        // Active Mac is offline: immediately promote only an online Mac that already sees the phone;
        // otherwise `#rebalanceAfterRunnerLoss` / `ensureScreenDriverReachable` probes first so a
        // brief network blip on the Mac holding the phone does not swap onto a blind standby.
        chosen = screens
          .filter((b) => {
            const entry = this.#screenEntry(b.runnerId);
            return entry?.standbyPresences.get(deviceId)?.present === true;
          })
          .sort(
            (a, b) =>
              this.#presenceRank(this.#screenEntry(b.runnerId), deviceId) -
                this.#presenceRank(this.#screenEntry(a.runnerId), deviceId) ||
              a.generation - b.generation,
          )[0];
      } else if (currentReady) {
        // Sticky when ready, except promote an idle Wi-Fi phone when a standby Mac sees USB.
        if (!busy && currentStatus?.transport !== "usb") {
          const usbCandidate = screens.find((b) => {
            if (b.runnerId === current.runnerId) return false;
            if (this.#isScreenInFailureCooldown(deviceId, b.runnerId)) return false;
            const presence = this.#screenEntry(b.runnerId)?.standbyPresences.get(deviceId);
            return presence?.present && presence.transport === "usb";
          });
          if (usbCandidate) chosen = usbCandidate;
        }
      } else if (
        !this.#options.hasActiveDeviceWork?.(deviceId, {
          inFlightOnly: isScreenUnreachableStatus(currentStatus),
        }) &&
        !this.#isScreenInBringUp(deviceId, current.runnerId, currentStatus) &&
        (currentStatus === undefined || isScreenUnreachableStatus(currentStatus))
      ) {
        // Active Mac is past bring-up (either already settled then lost the phone, or bring-up
        // grace elapsed without reaching the phone): promote a standby Mac that sees the phone.
        // Never preempt a Mac during its bring-up dwell (real Runner emits not-connected /
        // helper-unavailable while binding) or a Mac holding a locked/paused/protected/setup phone.
        const presentCandidate = screens
          .filter((b) => {
            if (b.runnerId === current.runnerId) return false;
            if (this.#isScreenInFailureCooldown(deviceId, b.runnerId)) return false;
            const presence = this.#screenEntry(b.runnerId)?.standbyPresences.get(deviceId);
            return presence?.present === true;
          })
          .sort(
            (a, b) =>
              this.#presenceRank(this.#screenEntry(b.runnerId), deviceId) -
                this.#presenceRank(this.#screenEntry(a.runnerId), deviceId) ||
              a.generation - b.generation,
          )[0];
        if (presentCandidate) {
          chosen = presentCandidate;
          demotedUnreachable = true;
        }
      }

      if (chosen && chosen.runnerId !== current.runnerId) {
        const result = drivers.setActiveScreenRunner(deviceId, chosen.runnerId);
        if (result.changed) {
          if (demotedUnreachable && result.previous) {
            this.#recordScreenFailure(deviceId, result.previous.runnerId);
          }
          this.#clearCooldownTimer(deviceId);
          this.#noteActiveScreen(deviceId, chosen.runnerId);
          this.#clearFailoverWork(deviceId);
          this.#clearProbeMiss(deviceId);
          if (result.previous) invalidated.push(result.previous);
        }
      }
    }
    return invalidated;
  }

  async #pushScreenAssignments(runnerIds?: ReadonlySet<RunnerId>): Promise<void> {
    const drivers = this.#options.drivers;
    if (!drivers) return;
    const allScreen = drivers.allScreenBindings();
    const activeByDevice = new Map<DeviceId, DeviceDriverIdentity>();
    for (const binding of drivers.bindings())
      if (drivers.relayed(binding)) activeByDevice.set(binding.deviceId, binding);

    await Promise.all(
      [...this.#byRunner.values()].map(async (entry) => {
        const runnerId = entry.stream.identity.runnerId;
        if (runnerIds && !runnerIds.has(runnerId)) return;
        const module = entry.stream.identity.modules.integrations;
        if (module?.screenDrivers !== 1) return;
        const assignments = [...activeByDevice.values()].filter(
          (binding) => binding.runnerId === runnerId,
        );
        const standby = allScreen.filter(
          (binding) =>
            binding.runnerId === runnerId &&
            activeByDevice.get(binding.deviceId)?.runnerId !== runnerId,
        );
        entry.assignments.clear();
        for (const binding of assignments) {
          entry.assignments.set(binding.deviceId, binding.generation);
          this.#noteActiveScreen(binding.deviceId, binding.runnerId);
        }
        entry.standbyAssignments.clear();
        for (const binding of standby)
          entry.standbyAssignments.set(binding.deviceId, binding.generation);
        for (const [id, status] of entry.deviceStatuses)
          if (entry.assignments.get(id) !== status.driverGeneration)
            entry.deviceStatuses.delete(id);
        for (const [id, presence] of entry.standbyPresences)
          if (entry.standbyAssignments.get(id) !== presence.driverGeneration)
            entry.standbyPresences.delete(id);
        const preserveWifiDeviceIds =
          module.screenDriverStandby === 1 ? drivers.preserveWifiScreenDeviceIds(runnerId) : [];
        await this.#sendControl(entry, {
          ...entry.stream.fence,
          module: "integrations",
          type: "host.integrations.device-drivers",
          retainedDeviceIds: drivers.retainedScreenDeviceIds(runnerId),
          ...(preserveWifiDeviceIds.length > 0 ? { preserveWifiDeviceIds } : {}),
          drivers: assignments.map((binding) => ({
            deviceId: binding.deviceId,
            role: "screen",
            definitionId: iphoneScreenDefinitionId,
            generation: binding.generation,
          })),
          ...(module.screenDriverStandby === 1
            ? {
                standby: standby.map((binding) => ({
                  deviceId: binding.deviceId,
                  role: "screen",
                  definitionId: iphoneScreenDefinitionId,
                  generation: binding.generation,
                })),
              }
            : {}),
        });
      }),
    );
  }

  async #promoteScreenDriver(
    deviceId: DeviceId,
    runnerId: RunnerId,
    options?: { readonly demotedUnreachable?: boolean },
  ): Promise<boolean> {
    const drivers = this.#options.drivers;
    if (!drivers) return false;
    const { previous, next, changed } = drivers.setActiveScreenRunner(deviceId, runnerId);
    if (!changed || !next) return false;
    if (options?.demotedUnreachable && previous) {
      this.#recordScreenFailure(deviceId, previous.runnerId);
    }
    this.#clearCooldownTimer(deviceId);
    this.#noteActiveScreen(deviceId, next.runnerId);
    this.#clearFailoverWork(deviceId);
    this.#clearProbeMiss(deviceId);
    if (previous) this.invalidateDevice(previous, { authorityRevoked: false });
    const affected = new Set<RunnerId>([next.runnerId, ...(previous ? [previous.runnerId] : [])]);
    await this.#pushScreenAssignments(affected);
    this.#options.onChanged(next.runnerId);
    return true;
  }

  async #probeStandbyRunner(
    entry: AttachedIntegrations,
    binding: DeviceDriverIdentity,
    timeoutMs: number,
  ): Promise<{ readonly reachable: boolean; readonly transport: "usb" | "wifi" | null }> {
    if (entry.stream.identity.modules.integrations?.screenDriverStandby !== 1)
      return { reachable: false, transport: null };
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`probe_${randomUUID()}`);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: {
        readonly reachable: boolean;
        readonly transport: "usb" | "wifi" | null;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        entry.pendingProbes.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ reachable: false, transport: null }), timeoutMs);
      timer.unref();
      entry.pendingProbes.set(requestId, finish);
      void this.#sendControl(entry, {
        ...entry.stream.fence,
        module: "integrations",
        type: "host.integrations.device-probe",
        deviceId: binding.deviceId,
        driverGeneration: binding.generation,
        requestId,
        timeoutMs,
      }).then((sent) => {
        if (!sent) finish({ reachable: false, transport: null });
      });
    });
  }

  async waitForScreenReady(deviceId: DeviceId, timeoutMs = 8_000): Promise<boolean> {
    // Terminal phone-present states (ready, locked, paused, protected, trust/setup/permission
    // required, unsupported, etc.) prove the active Mac reached the phone or needs user action,
    // so callers settle immediately instead of stalling for the full timeout.
    const isSettled = () => isScreenSettledReachableStatus(this.deviceStatus(deviceId));
    if (isSettled()) return true;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ready: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const set = this.#readyWaiters.get(deviceId);
        set?.delete(onUpdate);
        if (set?.size === 0) this.#readyWaiters.delete(deviceId);
        resolve(ready);
      };
      const onUpdate = () => {
        if (isSettled()) finish(true);
      };
      let set = this.#readyWaiters.get(deviceId);
      if (!set) {
        set = new Set();
        this.#readyWaiters.set(deviceId, set);
      }
      set.add(onUpdate);
      const timer = setTimeout(() => finish(isSettled()), timeoutMs);
      timer.unref();
    });
  }

  /**
   * Finds another authorized Mac that can reach `deviceId` when the active Mac is
   * offline or cannot reach the phone, and promotes it to active.
   */
  async ensureScreenDriverReachable(
    deviceId: DeviceId,
    options?: {
      readonly excludeRunnerId?: RunnerId | undefined;
      readonly ignoreRunId?: RunId | undefined;
      readonly waitForReadyMs?: number | undefined;
      readonly probeTimeoutMs?: number | undefined;
    },
  ): Promise<boolean> {
    const drivers = this.#options.drivers;
    if (!drivers || this.#closed) return false;
    const key = options?.excludeRunnerId
      ? `${deviceId}|exclude:${options.excludeRunnerId}`
      : deviceId;
    let work = this.#failoverWork.get(key);
    if (!work) {
      work = this.#runScreenFailover(deviceId, options);
      this.#failoverWork.set(key, work);
      void work
        .finally(() => {
          if (this.#failoverWork.get(key) === work) this.#failoverWork.delete(key);
        })
        .catch(() => undefined);
    }
    const ok = await work;
    // Coalesce only probe+promote work; every caller that asked to wait awaits readiness itself.
    if (ok && options?.waitForReadyMs) {
      await this.waitForScreenReady(deviceId, options.waitForReadyMs);
    }
    return ok;
  }

  async #runScreenFailover(
    deviceId: DeviceId,
    options?: {
      readonly excludeRunnerId?: RunnerId | undefined;
      readonly ignoreRunId?: RunId | undefined;
      readonly probeTimeoutMs?: number | undefined;
    },
  ): Promise<boolean> {
    const drivers = this.#options.drivers;
    if (!drivers || this.#closed) return false;
    if (options?.excludeRunnerId) {
      this.#recordScreenFailure(deviceId, options.excludeRunnerId);
      this.#clearProbeMiss(deviceId);
      const ongoing = this.#failoverWork.get(deviceId);
      if (ongoing) await ongoing.catch(() => undefined);
    }
    const screens = drivers.screenBindings(deviceId);
    if (screens.length <= 1) return false;
    const activeRunner = drivers.activeScreenRunner(deviceId);
    const activeEntry = activeRunner ? this.#screenEntry(activeRunner) : undefined;
    if (
      options?.excludeRunnerId &&
      activeRunner &&
      activeRunner !== options.excludeRunnerId &&
      activeEntry
    ) {
      return true;
    }
    const activeStatus = activeEntry?.deviceStatuses.get(deviceId);
    if (!options?.excludeRunnerId && activeEntry) {
      // A ready, phone-present-but-locked/paused/protected/setup-required Mac is already
      // reachable, and a newly assigned Mac still in its bring-up dwell must be allowed to
      // finish binding before we probe or steal the phone from it.
      if (isScreenSettledReachableStatus(activeStatus)) {
        this.#markActiveScreenSettled(deviceId, activeRunner!);
        return true;
      }
      if (this.#isScreenInBringUp(deviceId, activeRunner!, activeStatus)) {
        return true;
      }
      const lastMiss = this.#lastProbeMiss.get(deviceId);
      if (lastMiss !== undefined && Date.now() - lastMiss < screenProbeMissCooldownMs) {
        return false;
      }
    }
    // Never preempt an online active Mac while another Run or Live View holds the phone.
    // Once the active Mac itself is known unreachable (not-connected / excluded after device-offline),
    // an idle computer-use session on that dead Mac must not block automatic roaming — only an
    // in-flight operation or an active Live View stream defers the switch.
    const activeUnreachable =
      (options?.excludeRunnerId !== undefined && options.excludeRunnerId === activeRunner) ||
      isScreenUnreachableStatus(activeStatus);
    if (
      activeEntry &&
      this.#options.hasActiveDeviceWork?.(deviceId, {
        ignoreRunId: options?.ignoreRunId,
        inFlightOnly: activeUnreachable,
      })
    ) {
      return false;
    }

    const onlineStandbys = screens.filter(
      (binding) =>
        binding.runnerId !== options?.excludeRunnerId &&
        binding.runnerId !== activeRunner &&
        this.#screenEntry(binding.runnerId) !== undefined,
    );
    const candidates = onlineStandbys.filter(
      (binding) =>
        options?.excludeRunnerId !== undefined ||
        !this.#isScreenInFailureCooldown(deviceId, binding.runnerId),
    );
    if (candidates.length === 0) {
      if (!options?.excludeRunnerId && onlineStandbys.length > 0) {
        this.#armSoonestCooldownRecheck(deviceId, onlineStandbys);
      }
      return false;
    }

    // Fast path: a standby Mac already passively saw the phone via usbmuxd.
    const passiveWinner = candidates
      .filter(
        (binding) =>
          this.#screenEntry(binding.runnerId)?.standbyPresences.get(deviceId)?.present === true,
      )
      .sort(
        (a, b) =>
          this.#presenceRank(this.#screenEntry(b.runnerId), deviceId) -
            this.#presenceRank(this.#screenEntry(a.runnerId), deviceId) ||
          a.generation - b.generation,
      )[0];

    let winner = passiveWinner;
    if (!winner) {
      const probeable = candidates.filter(
        (binding) =>
          this.#screenEntry(binding.runnerId)?.stream.identity.modules.integrations
            ?.screenDriverStandby === 1,
      );
      if (probeable.length > 0) {
        const probeTimeoutMs = options?.probeTimeoutMs ?? 5_000;
        const probes = probeable.map(async (binding) => {
          const entry = this.#screenEntry(binding.runnerId);
          if (!entry) return null;
          const result = await this.#probeStandbyRunner(entry, binding, probeTimeoutMs);
          if (!result.reachable) return null;
          if (entry.standbyAssignments.get(deviceId) === binding.generation) {
            entry.standbyPresences.set(deviceId, {
              driverGeneration: binding.generation,
              present: true,
              transport: result.transport,
              updatedAt: Date.now(),
            });
          }
          return { binding, transport: result.transport };
        });
        // Pick the first reachable standby Mac without blocking on slower offline/absent ones.
        const firstHit = await new Promise<{
          readonly binding: DeviceDriverIdentity;
          readonly transport: "usb" | "wifi" | null;
        } | null>((resolve) => {
          let remaining = probes.length;
          let resolved = false;
          for (const probe of probes) {
            void probe
              .then((hit) => {
                if (hit && !resolved) {
                  resolved = true;
                  resolve(hit);
                  return;
                }
                remaining -= 1;
                if (remaining === 0 && !resolved) {
                  resolved = true;
                  resolve(null);
                }
              })
              .catch(() => {
                remaining -= 1;
                if (remaining === 0 && !resolved) {
                  resolved = true;
                  resolve(null);
                }
              });
          }
        });
        winner = firstHit?.binding;
      }
      if (!winner && !activeEntry) {
        // Legacy Runners cannot report passive presence or answer probes; fall back to one
        // only when the active Mac is still offline after modern standbys were checked.
        const currentRunnerAfterProbe = drivers.activeScreenRunner(deviceId);
        if (!currentRunnerAfterProbe || !this.#screenEntry(currentRunnerAfterProbe)) {
          winner = candidates.find(
            (binding) =>
              this.#screenEntry(binding.runnerId)?.stream.identity.modules.integrations
                ?.screenDriverStandby !== 1,
          );
        }
      }
    }

    if (!winner) {
      if (!options?.excludeRunnerId) {
        this.#lastProbeMiss.set(deviceId, Date.now());
        if (onlineStandbys.length > candidates.length) {
          this.#armSoonestCooldownRecheck(deviceId, onlineStandbys);
        }
      }
      return false;
    }
    // Re-verify active Mac did not recover or acquire active work during up-to-5s probing.
    const currentRunner = drivers.activeScreenRunner(deviceId);
    const currentEntry = currentRunner ? this.#screenEntry(currentRunner) : undefined;
    const currentStatus = currentEntry?.deviceStatuses.get(deviceId);
    if (!options?.excludeRunnerId && currentEntry) {
      if (
        isScreenSettledReachableStatus(currentStatus) ||
        this.#isScreenInBringUp(deviceId, currentRunner!, currentStatus)
      ) {
        return true;
      }
    }
    const currentUnreachable =
      (options?.excludeRunnerId !== undefined && options.excludeRunnerId === currentRunner) ||
      isScreenUnreachableStatus(currentStatus);
    if (
      currentEntry &&
      this.#options.hasActiveDeviceWork?.(deviceId, {
        ignoreRunId: options?.ignoreRunId,
        inFlightOnly: currentUnreachable,
      })
    ) {
      return false;
    }
    if (!this.#screenEntry(winner.runnerId)) return false;
    return this.#promoteScreenDriver(deviceId, winner.runnerId, { demotedUnreachable: true });
  }

  async #rebalanceAfterRunnerLoss(runnerId: RunnerId): Promise<void> {
    const drivers = this.#options.drivers;
    if (!drivers || this.#closed) return;
    const affected = drivers
      .allScreenBindings()
      .filter((binding) => binding.runnerId === runnerId)
      .map((binding) => binding.deviceId);
    if (affected.length === 0) return;
    for (const deviceId of affected) this.#clearProbeMiss(deviceId);
    const invalidated = this.#electActiveScreenDrivers();
    for (const binding of invalidated) this.invalidateDevice(binding, { authorityRevoked: false });
    await this.#pushScreenAssignments();
    for (const deviceId of affected) {
      const active = drivers.activeScreenRunner(deviceId);
      if (active && active !== runnerId) this.#options.onChanged(active);
      void this.ensureScreenDriverReachable(deviceId).catch(() => undefined);
    }
  }

  async refreshDeviceDrivers(): Promise<void> {
    const drivers = this.#options.drivers;
    if (!drivers) return;
    await drivers.refresh();
    const invalidated = this.#electActiveScreenDrivers();
    for (const binding of invalidated) this.invalidateDevice(binding, { authorityRevoked: false });
    await this.#pushScreenAssignments();
  }

  invalidateDevice(
    binding: DeviceDriverIdentity,
    options:
      boolean | { readonly preserveStatus?: boolean; readonly authorityRevoked?: boolean } = false,
  ): void {
    const preserveStatus =
      typeof options === "boolean" ? options : (options.preserveStatus ?? false);
    const authorityRevoked =
      typeof options === "boolean" ? true : (options.authorityRevoked ?? true);
    for (const entry of this.#byRunner.values()) {
      if (
        !preserveStatus &&
        entry.deviceStatuses.get(binding.deviceId)?.driverGeneration === binding.generation
      )
        entry.deviceStatuses.delete(binding.deviceId);
      for (const [requestId, pending] of entry.pending)
        if (
          pending.kind === "computer-use" &&
          pending.route?.deviceId === binding.deviceId &&
          pending.route.generation === binding.generation
        ) {
          pending.settle(computerUseLoss(pending.effect, "The Device driver changed."), true);
          void this.#cancel(entry, requestId, pending.route);
        }
      for (const pending of entry.pendingViews.values())
        if (
          pending.route?.deviceId === binding.deviceId &&
          pending.route.generation === binding.generation
        )
          pending.settle({ kind: "error", code: "ended", message: "The Device driver changed." });
    }
    this.#options.onDeviceInvalidated?.(binding, { authorityRevoked });
  }

  // ---- stream ----------------------------------------------------------

  attach(peer: ComputerAppControlPeer, stream: RunnerAuxiliaryStream): void {
    if (this.#closed) throw new Error("The computer app hub is closed.");
    const runnerId = stream.identity.runnerId;
    const previous = this.#byRunner.get(runnerId);
    // The registry closes a superseded stream and reports it lost, but that is
    // its own event; this keeps the maps truthful if the order ever differs.
    if (previous && previous.peer !== peer) this.#drop(previous, "superseded");
    const entry: AttachedIntegrations = {
      assignments: new Map(),
      standbyAssignments: new Map(),
      deviceStatuses: new Map(),
      standbyPresences: new Map(),
      pendingProbes: new Map(),
      apps: [],
      statusReceived: false,
      loginText: null,
      passwordSignIn: false,
      pendingPasswords: new Map(),
      ownerViewVersion: undefined,
      ownerViewPending: false,
      displayAvailable: false,
      pendingViews: new Map(),
      pendingOwnerWindows: new Map(),
      pendingWindowQueries: new Map(),
      displayResolutions: new Map(),
      mcpSessions: new Map(),
      peer,
      pending: new Map(),

      stream,
    };
    this.#byPeer.set(peer.id, entry);
    this.#byRunner.set(runnerId, entry);
    this.#reportPhoneDisplayCapability(entry, "attached");
    this.#options.onChanged(runnerId);
    void this.refreshDeviceDrivers()
      .then(() => {
        if (this.#closed || this.#byRunner.get(runnerId) !== entry) return;
        // A Mac waking up on standby for an offline or settled-unreachable phone probes right away.
        for (const deviceId of entry.standbyAssignments.keys()) {
          this.#clearProbeMiss(deviceId);
          const activeRunner = this.#options.drivers?.activeScreenRunner(deviceId);
          const activeEntry = activeRunner ? this.#screenEntry(activeRunner) : undefined;
          const activeStatus = activeEntry?.deviceStatuses.get(deviceId);
          if (
            !activeEntry ||
            (isScreenUnreachableStatus(activeStatus) &&
              !this.#isScreenInBringUp(deviceId, activeRunner!, activeStatus))
          )
            void this.ensureScreenDriverReachable(deviceId).catch(() => undefined);
        }
      })
      .catch(() => undefined);
    this.#options.onRunnerAttached?.(runnerId);
    this.#options.onBuiltinPluginsChanged?.(runnerId);
  }

  renew(peer: ComputerAppControlPeer, stream: RunnerAuxiliaryStream): void {
    const entry = this.#byPeer.get(peer.id);
    if (!entry || entry.peer !== peer) return;
    const previous = entry.stream.identity;
    entry.stream = stream;
    if (
      previous.runtimeVersion !== stream.identity.runtimeVersion ||
      previous.capabilities?.includes("builtin-plugins-v1") !==
        stream.identity.capabilities?.includes("builtin-plugins-v1")
    )
      this.#options.onBuiltinPluginsChanged?.(stream.identity.runnerId);
  }

  detach(peer: ComputerAppControlPeer, reason: RunnerStreamLossReason): void {
    const entry = this.#byPeer.get(peer.id);
    if (!entry || entry.peer !== peer) return;
    this.#drop(entry, reason);
  }

  /** The registry dropped the stream, so no socket event will arrive. */
  detachRunner(runnerId: RunnerId, reason: RunnerStreamLossReason): void {
    const entry = this.#byRunner.get(runnerId);
    if (!entry) return;
    this.#drop(entry, reason);
    entry.peer.close(reason === "revoked" ? 4003 : 4001, `integrations stream ${reason}`);
  }

  /**
   * Reads one module frame and returns.
   *
   * The auxiliary dispatcher is serial, so nothing here waits on a send or a
   * database call: a status is applied and a result is handed to whoever is
   * waiting for it, both synchronously.
   */
  async handleMessage(
    peer: ComputerAppControlPeer,
    stream: RunnerAuxiliaryStream,
    message: IntegrationsModuleEvent,
  ): Promise<void> {
    const entry = this.#byPeer.get(peer.id);
    if (entry === undefined || entry.peer !== peer) {
      throw new OpensteerError({
        code: "forbidden",
        message: "The integrations stream is not attached.",
      });
    }
    if (!sameRunnerAuxiliaryFence(entry.stream.fence, stream.fence)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "That frame belongs to a superseded integrations stream.",
      });
    }
    if (message.type === "runner.integrations.device-probe-result") {
      const assigned =
        entry.standbyAssignments.get(message.deviceId) === message.driverGeneration ||
        entry.assignments.get(message.deviceId) === message.driverGeneration;
      if (!assigned) return;
      entry.pendingProbes.get(message.requestId)?.({
        reachable: message.reachable,
        transport: message.transport,
      });
      return;
    }
    if (message.type === "runner.integrations.device-presence") {
      if (entry.standbyAssignments.get(message.deviceId) !== message.driverGeneration) return;
      const previous = entry.standbyPresences.get(message.deviceId);
      const next: StandbyPresence = {
        driverGeneration: message.driverGeneration,
        present: message.present,
        transport: message.transport,
        updatedAt: Date.now(),
      };
      entry.standbyPresences.set(message.deviceId, next);
      if (previous?.present !== next.present || previous?.transport !== next.transport) {
        this.#options.onChanged(stream.identity.runnerId);
        if (next.present) {
          this.#clearProbeMiss(message.deviceId);
          const invalidated = this.#electActiveScreenDrivers();
          if (invalidated.length > 0) {
            for (const binding of invalidated)
              this.invalidateDevice(binding, { authorityRevoked: false });
            void this.#pushScreenAssignments().catch(() => undefined);
          }
        }
      }
      return;
    }
    const target = "deviceId" in message ? message.deviceId : undefined;
    const generation = "driverGeneration" in message ? message.driverGeneration : undefined;
    let route: DeviceDriverRoute | undefined;
    if (target !== undefined || generation !== undefined) {
      if (
        target === undefined ||
        generation === undefined ||
        entry.assignments.get(target) !== generation
      )
        return;
      route = this.#cachedRoute(target, iphoneScreenDefinitionId);
      if (
        !route ||
        route.runnerId !== stream.identity.runnerId ||
        route.generation !== generation ||
        !this.routeCurrent(route)
      )
        return;
    }
    if (message.type === "runner.integrations.device-status") {
      if (!route) return;
      const previous = entry.deviceStatuses.get(message.deviceId);
      entry.deviceStatuses.set(message.deviceId, message);
      if (previous?.inputVersion === 1 && message.inputVersion !== 1)
        this.#options.onDeviceInputWithdrawn?.(message.deviceId);
      if (JSON.stringify(previous) !== JSON.stringify(message)) {
        this.#options.onChanged(route.runnerId);
        this.#options.onPhoneDisplayCapability?.({
          deviceId: route.deviceId,
          role: "screen",
          driverGeneration: route.generation,
          runnerId: route.runnerId,
          connectionGeneration: stream.fence.connectionGeneration,
          protocolVersion: stream.identity.modules.integrations?.protocolVersion ?? null,
          runtimeVersion: stream.identity.runtimeVersion ?? null,
          state: "reported",
          displayAvailable: message.displayVersion === 1,
          reason: null,
          availabilityReason: message.availability.reason,
        });
      }
      if (message.identityHash) {
        this.#options.onDeviceIdentityHash?.(route, message.identityHash);
      }
      this.#notifyReadyWaiters(message.deviceId);
      if (isScreenSettledReachableStatus(message)) {
        this.#markActiveScreenSettled(message.deviceId, route.runnerId);
        if (message.availability.state === "ready") {
          this.#clearScreenFailure(message.deviceId, route.runnerId);
          this.#clearProbeMiss(message.deviceId);
          if (message.transport !== "usb") {
            const invalidated = this.#electActiveScreenDrivers();
            if (invalidated.length > 0) {
              for (const binding of invalidated)
                this.invalidateDevice(binding, { authorityRevoked: false });
              void this.#pushScreenAssignments().catch(() => undefined);
            }
          }
        }
      } else if (isScreenUnreachableStatus(message)) {
        if (message.availability.reason?.kind === "runtime-failed") {
          this.#recordScreenFailure(message.deviceId, route.runnerId);
        }
        // Real iPhone Runners emit `not-connected` at +0ms and `helper-unavailable` while binding;
        // do not fail over during the newly promoted Mac's bring-up dwell (the bring-up timer
        // triggers failover if it still has not settled once the dwell elapses).
        if (!this.#isScreenInBringUp(message.deviceId, route.runnerId, message)) {
          if (!isScreenUnreachableStatus(previous)) {
            this.#clearProbeMiss(message.deviceId);
          }
          void this.ensureScreenDriverReachable(message.deviceId).catch(() => undefined);
        }
      }
      return;
    }
    if (message.type === "runner.integrations.password-sign-in-result") {
      entry.pendingPasswords.get(message.requestId)?.(message.result);
      return;
    }
    if (message.type === "runner.integrations.password-sign-in-event") {
      if (this.passwordSignInSupported(stream.identity.runnerId))
        this.#emitPasswordSignIn(stream.identity.runnerId, message.event);
      return;
    }
    if (message.type === "runner.integrations.status") {
      const module = entry.stream.identity.modules?.integrations;
      entry.loginText =
        runnerOffersProtectedInputFeature(module, "loginText") &&
        module?.loginText === 1 &&
        message.loginText &&
        (module.platform !== "android" ||
          (message.loginText.connectionId === stream.auxiliaryStreamId &&
            message.loginText.connectionGeneration === stream.fence.connectionGeneration))
          ? message.loginText
          : null;
      const supported =
        module?.platform === "darwin" &&
        module.passwordSignIn === 2 &&
        message.passwordSignIn === 2;
      if (entry.passwordSignIn && !supported) {
        for (const settle of entry.pendingPasswords.values()) settle({ type: "unavailable" });
        this.#emitPasswordSignIn(stream.identity.runnerId, { type: "authority-lost" });
      }
      entry.passwordSignIn = supported;
      this.#applyStatus(
        entry,
        message.apps,
        message.ownerViewVersion,
        message.ownerViewPending === true,
        message.displayAvailable,
      );
      return;
    }
    if (message.type === "runner.integrations.computer-use-event") {
      if (
        !route &&
        this.#options.drivers &&
        !this.#options.drivers.directDevice(stream.identity.runnerId)
      )
        return;
      if (!route && stream.identity.modules?.integrations?.platform === "ios") return;
      this.#options.onComputerUseEvent?.(
        route?.deviceId ?? this.selfTarget(stream.identity.runnerId),
        message.event,
        route,
      );
      return;
    }
    if (
      message.type === "runner.integrations.mcp.opened" ||
      message.type === "runner.integrations.mcp.message" ||
      message.type === "runner.integrations.mcp.closed"
    ) {
      this.#mcpFrame(entry, message);
      return;
    }
    if (message.type === "runner.integrations.plugin-data.removed") {
      await this.#options.onPluginDataRemoved?.(stream.identity.runnerId, message.pluginId);
      return;
    }
    if (message.type === "runner.integrations.display.resolved") {
      entry.displayResolutions.get(message.requestId)?.(message);
      return;
    }
    if (message.type === "runner.integrations.window-resolved") {
      entry.pendingWindowQueries.get(message.requestId)?.(message.result);
      return;
    }
    if (message.type === "runner.integrations.computer-app-windows-result") {
      entry.pendingOwnerWindows.get(message.requestId)?.(message.result);
      return;
    }
    if (message.type === "runner.integrations.computer-view-result") {
      const pending = entry.pendingViews.get(message.requestId);
      if (pending && sameRoute(pending.route, route)) pending.settle(message.result);
      return;
    }
    if (
      message.type === "runner.integrations.display.power-result" ||
      message.type === "runner.integrations.display.input-result" ||
      message.type === "runner.integrations.display.editing" ||
      message.type === "runner.integrations.display.clipboard" ||
      message.type === "runner.integrations.mac-owner.event" ||
      message.type === "runner.integrations.display.state" ||
      message.type === "runner.integrations.display.source-ended" ||
      message.type === "runner.integrations.display.source-changed"
    ) {
      const targetId = route?.deviceId ?? this.selfTarget(stream.identity.runnerId);
      if (
        message.type === "runner.integrations.display.source-changed" ||
        message.type === "runner.integrations.display.source-ended"
      ) {
        this.#options.onNativeMediaEvent?.(targetId, message);
      }
      this.#options.onDisplayEvent?.(targetId, message);
      return;
    }
    if (
      message.type === "runner.integrations.media.stopped" ||
      message.type === "runner.integrations.media.uplink.request"
    ) {
      this.#options.onNativeMediaEvent?.(
        route?.deviceId ?? this.selfTarget(stream.identity.runnerId),
        message,
      );
      return;
    }
    const pending = entry.pending.get(message.requestId);
    // A result races the cancel a deadline or an abort already sent, so a
    // request this stream no longer holds is the answer to a call that is
    // over. Refusing the frame would close a healthy stream over a lost race.
    if (!pending) return;
    // Computer use rides the same stream but answers in its own vocabulary, so
    // a frame whose kind does not match the call waiting on that request id is
    // not an answer to it and settles nothing.
    if (message.type === "runner.integrations.computer-use-result") {
      if (pending.kind !== "computer-use" || !sameRoute(pending.route, route)) return;
      pending.settle(computerUseOutcomeForResult(message.result));
      return;
    }
    if (pending.kind !== "invoke") return;
    pending.settle(outcomeForResult(message.result));
  }

  // ---- MCP servers a computer runs ----------------------------------------

  async removePluginData(runnerId: RunnerId, pluginId: string): Promise<void> {
    const entry = this.#byRunner.get(runnerId);
    if (entry?.stream.identity.modules.integrations?.pluginDataRemoval !== 1) return;
    await entry.peer.send({
      ...entry.stream.fence,
      type: "host.integrations.plugin-data.remove",
      module: "integrations",
      pluginId,
    });
  }

  /**
   * Opens the admitted launch on its fenced Runner and waits for the opened frame.
   * Messages go through unread both ways. Aborting while it opens closes the session.
   */
  mcpServerFence(runnerId: RunnerId) {
    const stream = this.#byRunner.get(runnerId)?.stream;
    if (!stream) return undefined;
    const platform = stream.identity.modules?.integrations?.platform;
    const phone = platform === "android" || platform === "ios";
    return {
      runnerId,
      runnerBootId: stream.fence.bootId,
      runnerConnectionId: stream.fence.auxiliaryStreamId,
      ...(phone ? { phone: true as const } : {}),
      // Kept for 0.1.808: a Runner without `plugin-servers-v1` runs no plugin server and never
      // confirms an MCP session's close.
      ...(!phone && !stream.identity.capabilities.includes(pluginServersCapability)
        ? { withoutPluginServers: pluginServersUpdateReason }
        : {}),
    };
  }

  builtinPeer(runnerId: RunnerId) {
    const stream = this.#byRunner.get(runnerId)?.stream;
    if (!stream) return;
    return {
      capable: stream.identity.capabilities?.includes("builtin-plugins-v1") === true,
      connection: stream.fence.auxiliaryStreamId,
      build: stream.identity.runtimeVersion,
    };
  }

  async openMcpSession(input: {
    /** The installed launch, which its package is fetched for. */
    readonly launch: LocalMcpLaunch;
    readonly beforeHandoff?: (() => Promise<void>) | undefined;
    readonly owner?: { readonly id: string; readonly runnerConnectionId: string } | undefined;
    readonly onclose: (error: ComputerMcpSessionError | null) => void;
    readonly onmessage: (message: unknown) => void;
    readonly runnerId: RunnerId;
    /** Values for the secrets the launch declares, which reach the computer in its environment. */
    readonly secrets: Readonly<Record<string, string>>;
    readonly serverId: IntegrationServerId;
    readonly signal: AbortSignal;
  }): Promise<ComputerMcpSession> {
    const entry = this.#byRunner.get(input.runnerId);
    if (this.#closed || !entry) {
      throw new ComputerMcpSessionError("offline", "That computer is offline.");
    }
    if (input.owner && entry.stream.fence.auxiliaryStreamId !== input.owner.runnerConnectionId)
      throw new ComputerMcpSessionError("offline", "That computer's connection changed.");
    const platform = entry.stream.identity.modules?.integrations?.platform;
    const builtin = input.launch.type === "builtin";
    if (!builtin && (platform === "ios" || platform === "android"))
      throw new ComputerMcpSessionError("failed", pluginServersPhoneReason);
    const incompatibility = runnerIntegrationsCompatibilityReason(
      entry.stream.identity.modules.integrations,
    );
    if (incompatibility) throw new ComputerMcpSessionError("failed", incompatibility);
    // Kept for 0.1.808: a Runner without `plugin-servers-v1` never confirms a session's close (its
    // `close` emits nothing), so a session opened there could only ever end unknown. Nothing is
    // opened there, a server migrated from it included, until it updates.
    const capability = builtin ? "builtin-plugins-v1" : pluginServersCapability;
    if (!entry.stream.identity.capabilities.includes(capability))
      throw new ComputerMcpSessionError("failed", pluginServersUpdateReason);
    if (input.signal.aborted) throw abandonedMcpSession();
    if (input.beforeHandoff) {
      await input.beforeHandoff();
      if (input.signal.aborted) throw abandonedMcpSession();
      if (
        this.#byRunner.get(input.runnerId) !== entry ||
        !entry.stream.identity.capabilities.includes(capability)
      )
        throw new ComputerMcpSessionError("offline", "That computer's connection changed.");
    }
    const sessionId = input.owner?.id ?? randomUUID();
    const session: McpSessionEntry = {
      builtin,
      serverId: input.serverId,
      onclose: input.onclose,
      onmessage: input.onmessage,
      opening: null,
    };
    const opened = new Promise<void>((resolve, reject) => {
      session.opening = { reject, resolve };
    });
    // The stream can end, or the opener give up, rejecting this before
    // anything awaits it below.
    opened.catch(() => undefined);
    const abandon = () => session.opening?.reject(abandonedMcpSession());
    input.signal.addEventListener("abort", abandon, { once: true });
    entry.mcpSessions.set(sessionId, session);
    const fence = { ...entry.stream.fence, module: "integrations" as const };
    let timer: NodeJS.Timeout | undefined;
    try {
      const submission = await this.#submit(entry, {
        ...fence,
        ...(builtin
          ? { launch: input.launch }
          : {
              packageSource: this.#options.packageSource?.(
                input.serverId,
                input.runnerId,
                input.launch,
              ),
              launch: localMcpLaunchWithSecrets(input.launch, input.secrets),
            }),
        serverId: input.serverId,
        sessionId,
        type: "host.integrations.mcp.open",
      });
      if (submission !== "sent") {
        entry.mcpSessions.delete(sessionId);
        if (submission === "timed-out") this.#dropForSubmissionTimeout(entry, null);
        throw new ComputerMcpSessionError(
          "outcome-unknown",
          "The computer did not confirm the server start.",
        );
      }
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ComputerMcpSessionError(
                "outcome-unknown",
                "That computer did not start the MCP server in time.",
              ),
            ),
          computerMcpOpenTimeoutMs,
        );
        timer.unref();
      });
      try {
        await Promise.race([opened, late]);
      } catch (error) {
        if (entry.mcpSessions.has(sessionId)) {
          void this.#closeMcpSession(entry, sessionId, session).catch(() => undefined);
        }
        if (error instanceof ComputerMcpSessionError && error.code === "offline")
          throw new ComputerMcpSessionError(
            "outcome-unknown",
            "The computer did not confirm the server start.",
          );
        throw error;
      }
    } finally {
      input.signal.removeEventListener("abort", abandon);
      if (timer) clearTimeout(timer);
    }
    return {
      close: () => this.#closeMcpSession(entry, sessionId, session),
      send: async (message) => {
        if (
          session.closing ||
          !entry.mcpSessions.has(sessionId) ||
          (builtin && !this.builtinPeer(input.runnerId)?.capable)
        ) {
          throw new ComputerMcpSessionError("offline", "That MCP session has ended.");
        }
        const sent = await this.#submit(entry, {
          ...fence,
          message,
          sessionId,
          type: "host.integrations.mcp.message",
        });
        if (sent !== "sent") {
          if (sent === "timed-out") this.#dropForSubmissionTimeout(entry, null);
          throw new ComputerMcpSessionError("offline", "That computer's connection dropped.");
        }
      },
    };
  }

  async stopMcpServer(
    runnerId: RunnerId,
    serverId: IntegrationServerId,
    fence?: {
      readonly id?: string;
      readonly runnerConnectionId: string;
      readonly runnerBootId: string;
    },
  ): Promise<void> {
    const entry = this.#byRunner.get(runnerId);
    if (
      fence &&
      (entry?.stream.fence.auxiliaryStreamId !== fence.runnerConnectionId ||
        entry.stream.fence.bootId !== fence.runnerBootId)
    )
      throw new ComputerMcpSessionError("offline", "That computer's connection changed.");
    if (!entry) return;
    if (fence?.id) {
      // A replacement stream can ask about the exact old session using its durable attempt ID.
      const session = entry.mcpSessions.get(fence.id) ?? {
        serverId,
        onclose: () => {},
        onmessage: () => {},
        opening: null,
      };
      entry.mcpSessions.set(fence.id, session);
      await this.#closeMcpSession(entry, fence.id, session).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.reason === "outcome_unknown")
          throw new ComputerMcpSessionError("outcome-unknown", error.message);
        throw error;
      });
      return;
    }
    await Promise.all(
      [...entry.mcpSessions].flatMap(([sessionId, session]) =>
        session.serverId === serverId ? [this.#closeMcpSession(entry, sessionId, session)] : [],
      ),
    ).catch((error: unknown) => {
      if (error instanceof OpensteerError && error.reason === "outcome_unknown")
        throw new ComputerMcpSessionError("outcome-unknown", error.message);
      throw error;
    });
  }

  async #closeMcpSession(entry: AttachedIntegrations, sessionId: string, session: McpSessionEntry) {
    const unknown = () =>
      new OpensteerError({
        code: "conflict",
        reason: "outcome_unknown",
        message: "The computer did not confirm the plugin server stopped.",
      });
    if (session.closing)
      return session.closing.promise.catch(() => {
        throw unknown();
      });
    if (entry.mcpSessions.get(sessionId) !== session) return;
    // Kept for 0.1.808: a Runner without `plugin-servers-v1` never confirms a session's close, so
    // sending `host.integrations.mcp.close` would wait for a frame that never comes. Settle at
    // once as unconfirmed without sending anything.
    if (
      !entry.stream.identity.capabilities.includes(
        session.builtin ? "builtin-plugins-v1" : pluginServersCapability,
      )
    ) {
      session.exitUnconfirmed = true;
      const error = new ComputerMcpSessionError(
        "outcome-unknown",
        "The computer did not confirm the plugin server stopped.",
      );
      session.closing = Promise.withResolvers<void>();
      void session.closing.promise.catch(() => undefined);
      session.closing.reject(error);
      throw unknown();
    }
    const closing = Promise.withResolvers<void>();
    session.closing = closing;
    void closing.promise.catch(() => undefined);
    try {
      const sent = await this.#submit(entry, {
        ...entry.stream.fence,
        module: "integrations",
        sessionId,
        type: "host.integrations.mcp.close",
      });
      if (sent !== "sent") throw new Error("The computer's connection dropped.");
      await withTimeout(closing.promise, computerMcpOpenTimeoutMs, {
        timeoutError: () => new Error("The computer did not acknowledge closing the session."),
      });
    } catch (error) {
      closing.reject(error);
      throw unknown();
    }
  }

  #mcpFrame(
    entry: AttachedIntegrations,
    message: Extract<
      IntegrationsModuleEvent,
      {
        readonly type:
          | "runner.integrations.mcp.closed"
          | "runner.integrations.mcp.message"
          | "runner.integrations.mcp.opened";
      }
    >,
  ): void {
    const session = entry.mcpSessions.get(message.sessionId);
    // A frame for a session the Host already closed races that close.
    if (!session) return;
    if (session.exitUnconfirmed) return;
    if (session.closing && message.type !== "runner.integrations.mcp.closed") return;
    if (message.type === "runner.integrations.mcp.opened") {
      session.opening?.resolve();
      session.opening = null;
      return;
    }
    if (message.type === "runner.integrations.mcp.message") {
      if (!session.opening) session.onmessage(message.message);
      return;
    }
    if (message.confirmed !== true) {
      session.exitUnconfirmed = true;
      const error = new ComputerMcpSessionError(
        "outcome-unknown",
        "The computer did not confirm the MCP session ended.",
      );
      session.closing ??= Promise.withResolvers<void>();
      void session.closing.promise.catch(() => undefined);
      session.closing.reject(error);
      if (session.opening) {
        session.opening.reject(error);
        session.opening = null;
      } else session.onclose(error);
      return;
    }
    entry.mcpSessions.delete(message.sessionId);
    const error = message.error
      ? new ComputerMcpSessionError(message.error.code, message.error.message)
      : null;
    // The fenced closed frame confirms the session ended. Its error explains the exit.
    session.closing?.resolve();
    if (session.opening) {
      session.opening.reject(
        error ?? new ComputerMcpSessionError("failed", "The MCP server did not start."),
      );
      return;
    }
    session.onclose(error);
  }

  // ---- status ----------------------------------------------------------

  /** What one computer reports, or null when it is not attached at all. */
  status(runnerId: ComputerTargetId): readonly MachineAppStatus[] | null {
    const status = this.deviceStatus(runnerId);
    const screen = status
      ? [{ definitionId: status.definitionId, operations: status.operations }]
      : [];
    if (this.#relayedWithSelf(runnerId)) {
      const apps = this.#selfEntry(runnerId)?.apps;
      return apps || status ? [...(apps ?? []), ...screen] : null;
    }
    if (this.#isRelayed(runnerId)) return status ? screen : null;
    return this.#targetEntry(runnerId)?.apps ?? null;
  }

  loginReceiver(runnerId: RunnerId): LoginReceiverKey | null {
    return this.#byRunner.get(runnerId)?.loginText ?? null;
  }

  cardUseSupported(runnerId: RunnerId): boolean {
    const entry = this.#byRunner.get(runnerId);
    return (
      this.passwordSignInSupported(runnerId) &&
      entry?.stream.identity.modules.integrations?.cardUse === 1 &&
      runnerOffersProtectedInputFeature(entry.stream.identity.modules.integrations, "cardUse") &&
      entry.stream.identity.modules.browser?.cardFill === 1
    );
  }

  /**
   * Whether acting on this computer takes its one Physical Input Seat: its driver can act only
   * through the person's shared pointer and keyboard (a Windows or Linux desktop). A Mac's
   * helper acts in the background and never needs one.
   */
  inputSeatRequired(target: ComputerTargetId): boolean {
    return runnerComputerUseNeedsInputSeat(
      this.#targetEntry(target)?.stream.identity.modules.integrations,
    );
  }

  /**
   * The Physical Input Seat this computer's driver last reported (on its `macos-app` status
   * entry), or null when it reports none: the driver's own lease id, holder and consent expiry,
   * which the Host's seat bookkeeping reconciles to rather than inventing its own.
   */
  reportedInputSeat(target: ComputerTargetId): PhysicalInputSeatLease | null {
    return this.appStatus(target, "macos-app")?.inputSeat ?? null;
  }

  /**
   * Whether this computer's Runner parses what a connected agent's session adds to a frame
   * (`alwaysAsk`, `noLaunch`). One that does not is refused such an operation before any frame,
   * named, and recorded as needing an update; the rest of what it does keeps working.
   */
  agentSessionGuardsSupported(target: ComputerTargetId): boolean {
    return (
      this.#targetEntry(target)?.stream.identity.capabilities?.includes(
        agentSessionGuardsCapability,
      ) === true
    );
  }

  /** The refusal for an operation `agentSessionGuardsSupported` turns away, once recorded. */
  async refuseOutdatedForAgentSession(target: ComputerTargetId, doing: string): Promise<string> {
    const identity = this.#targetEntry(target)?.stream.identity;
    if (identity)
      await this.#options.recordRunnerOutdated?.({
        runnerId: identity.runnerId,
        connectionGeneration: identity.connectionGeneration,
      });
    return `Update Opensteer on ${identity?.name ?? "this computer"} to ${doing}.`;
  }

  passwordSignInSupported(runnerId: RunnerId): boolean {
    return !this.#closed && this.#byRunner.get(runnerId)?.passwordSignIn === true;
  }

  onPasswordSignIn(
    listener: (runnerId: RunnerId, event: PasswordSignInHubEvent) => void,
  ): () => void {
    this.#passwordListeners.add(listener);
    return () => this.#passwordListeners.delete(listener);
  }

  #emitPasswordSignIn(runnerId: RunnerId, event: PasswordSignInHubEvent): void {
    for (const listener of this.#passwordListeners) listener(runnerId, event);
  }

  async sendPasswordSignIn(
    runnerId: RunnerId,
    command: PasswordSignInAuthorityCommand,
  ): Promise<PasswordSignInAuthorityResult> {
    const entry = this.#byRunner.get(runnerId);
    if (!entry || !this.passwordSignInSupported(runnerId) || entry.pendingPasswords.size >= 128)
      return { type: "unavailable" };
    if (
      (command.type === "card.probe" ||
        ("credential" in command && command.credential === "card")) &&
      !this.cardUseSupported(runnerId)
    )
      return { type: "unavailable" };
    const parsed = PasswordSignInAuthorityCommandSchema.parse(command);
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const timeoutMs = command.type === "signin.probe" ? 5_000 : 60_000;
    return new Promise((resolve) => {
      const finish = (result: PasswordSignInAuthorityResult) => {
        if (!entry.pendingPasswords.delete(requestId)) return;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ type: "unavailable" }), timeoutMs);
      timer.unref();
      entry.pendingPasswords.set(requestId, finish);
      void this.#submit(entry, {
        ...entry.stream.fence,
        module: "integrations",
        type: "host.integrations.password-sign-in",
        requestId,
        timeoutMs,
        command: parsed,
      })
        .then((submitted) => {
          if (submitted !== "sent") finish({ type: "unavailable" });
          if (submitted === "timed-out") this.#dropForSubmissionTimeout(entry, null);
        })
        .catch(() => finish({ type: "unavailable" }));
    });
  }

  /**
   * Whether this computer has said what it supports since it connected. Until a
   * Mac's first status arrives, or while its status says its helper has not
   * answered, its versions are unknown, which is not "unsupported".
   */
  ownerViewReported(runnerId: ComputerTargetId): boolean {
    if (this.#isRelayed(runnerId)) return true;
    const entry = this.#targetEntry(runnerId);
    return entry?.statusReceived === true && !entry.ownerViewPending;
  }

  ownerViewSupported(runnerId: ComputerTargetId): boolean {
    const entry = this.#targetEntry(runnerId);
    if (this.#isRelayed(runnerId)) {
      const status = this.deviceStatus(runnerId);
      return status?.ownerViewVersion === 1;
    }
    if (entry?.stream.identity.modules.integrations?.platform === "ios") return false;
    if (entry?.stream.identity.modules.integrations?.platform === "android")
      return (
        this.displayStream(runnerId) !== null && this.displayStream(runnerId) !== "unsupported"
      );
    return computerOwnerViewSupported(
      "app",
      entry?.stream.identity.modules.integrations?.ownerViewVersion,
      entry?.ownerViewVersion,
    );
  }

  displayUnavailableReason(target: ComputerTargetId): "unsupported" | null {
    if (this.#isRelayed(target)) {
      const status = this.deviceStatus(target);
      if (status?.displayVersion !== 1) return "unsupported";
      return null;
    }
    return this.#targetEntry(target)?.displayAvailable === false ? "unsupported" : null;
  }
  async ownerWindows(
    runnerId: ComputerTargetId,
    app: ComputerAppIdentity,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<OwnerWindowInfo[]> {
    if (this.#isRelayed(runnerId))
      throw new ComputerAppWindowsError("unsupported", "This Device does not serve Mac windows.");
    const entry = this.#targetEntry(runnerId);
    if (this.#closed || !entry || Date.parse(entry.stream.streamLeaseExpiresAt) <= Date.now())
      throw new ComputerAppWindowsError("offline", "That computer is offline.");
    if (
      !this.ownerViewSupported(runnerId) ||
      entry.stream.identity.modules.integrations?.platform !== "darwin"
    )
      throw new ComputerAppWindowsError(
        "incompatible-version",
        "Update Opensteer on that Mac to list its windows.",
      );
    if (options.signal?.aborted)
      throw new ComputerAppWindowsError("failed", "The window listing was cancelled.");
    if (entry.pendingOwnerWindows.size >= 128)
      throw new ComputerAppWindowsError("busy", "That computer is busy.");
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const frame = HostIntegrationsComputerAppWindowsSchema.parse({
      ...entry.stream.fence,
      type: "host.integrations.computer-app-windows",
      module: "integrations",
      app,
      requestId,
      timeoutMs: options.timeoutMs,
    });
    return new Promise((resolve, reject) => {
      const finish = (result: RunnerIntegrationsComputerAppWindowsResult["result"]) => {
        if (!entry.pendingOwnerWindows.delete(requestId)) return;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        if (result.kind === "error") {
          reject(new ComputerAppWindowsError(result.code, result.message));
          return;
        }
        const parsed = ComputerUseViewWindowsResultSchema.safeParse(result.value);
        if (!parsed.success) {
          reject(
            new ComputerAppWindowsError(
              "failed",
              "The computer returned an unreadable window list.",
            ),
          );
          return;
        }
        resolve(parsed.data.windows);
      };
      const abort = () => {
        finish({ kind: "error", code: "failed", message: "The window listing was cancelled." });
        void this.#cancel(entry, requestId);
      };
      const timer = setTimeout(() => {
        finish({
          kind: "error",
          code: "failed",
          message: "The computer did not list its windows in time.",
        });
        void this.#cancel(entry, requestId);
      }, options.timeoutMs + computerUseAnswerGraceMs);
      timer.unref();
      entry.pendingOwnerWindows.set(requestId, finish);
      options.signal?.addEventListener("abort", abort, { once: true });
      void this.#submit(entry, frame).then(
        (submitted) => {
          if (submitted === "sent") return;
          finish({
            kind: "error",
            code: "failed",
            message: "The window listing could not be sent.",
          });
          if (submitted === "timed-out") this.#dropForSubmissionTimeout(entry, null);
        },
        () => finish({ kind: "error", code: "failed", message: "The computer disconnected." }),
      );
      if (options.signal?.aborted) abort();
    });
  }

  async resolveWindow(
    runnerId: ComputerTargetId,
    target: { windowId: import("@opensteer/core").WindowId } | { app: ComputerAppIdentity },
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<import("./../computer-use/native-tab-targets.js").NativeWindowQueryResult> {
    if (this.#isRelayed(runnerId))
      throw new ComputerAppWindowsError("unsupported", "This Device does not serve Mac windows.");
    const entry = this.#targetEntry(runnerId);
    if (this.#closed || !entry || Date.parse(entry.stream.streamLeaseExpiresAt) <= Date.now())
      throw new ComputerAppWindowsError("offline", "That computer is offline.");
    if (
      !this.ownerViewSupported(runnerId) ||
      entry.stream.identity.modules.integrations?.platform !== "darwin"
    )
      throw new ComputerAppWindowsError(
        "incompatible-version",
        "Update Opensteer on that Mac to list its windows.",
      );
    if (options.signal?.aborted)
      throw new ComputerAppWindowsError("failed", "The window listing was cancelled.");
    if (entry.pendingWindowQueries.size >= 128)
      throw new ComputerAppWindowsError("busy", "That computer is busy.");
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const frame = HostIntegrationsWindowResolveSchema.parse({
      ...entry.stream.fence,
      type: "host.integrations.window-resolve",
      module: "integrations",
      target,
      requestId,
      timeoutMs: options.timeoutMs,
    });
    return new Promise((resolve, reject) => {
      const finish = (result: RunnerIntegrationsWindowResolved["result"]) => {
        if (!entry.pendingWindowQueries.delete(requestId)) return;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        if (result.kind === "error") {
          reject(new ComputerAppWindowsError(result.code, result.message));
          return;
        }
        const parsed = ComputerUseWindowResolveResultSchema.safeParse(result.value);
        if (!parsed.success) {
          reject(
            new ComputerAppWindowsError(
              "failed",
              "The computer returned an unreadable window list.",
            ),
          );
          return;
        }
        resolve(parsed.data);
      };
      const abort = () => {
        finish({ kind: "error", code: "failed", message: "The window listing was cancelled." });
        void this.#cancel(entry, requestId);
      };
      const timer = setTimeout(() => {
        finish({
          kind: "error",
          code: "failed",
          message: "The computer did not list its windows in time.",
        });
        void this.#cancel(entry, requestId);
      }, options.timeoutMs + computerUseAnswerGraceMs);
      timer.unref();
      entry.pendingWindowQueries.set(requestId, finish);
      options.signal?.addEventListener("abort", abort, { once: true });
      void this.#submit(entry, frame).then(
        (submitted) => {
          if (submitted === "sent") return;
          finish({
            kind: "error",
            code: "failed",
            message: "The window listing could not be sent.",
          });
          if (submitted === "timed-out") this.#dropForSubmissionTimeout(entry, null);
        },
        () => finish({ kind: "error", code: "failed", message: "The computer disconnected." }),
      );
      if (options.signal?.aborted) abort();
    });
  }

  async sendComputerView(input: {
    readonly route?: DeviceDriverRoute | undefined;
    readonly runnerId: ComputerTargetId;
    readonly request: Pick<
      HostIntegrationsComputerView,
      "viewId" | "generation" | "leaseDurationMs" | "target" | "operation" | "timeoutMs"
    >;
    readonly signal?: AbortSignal;
  }): Promise<ComputerViewOutcome> {
    const route = input.route ?? (await this.captureRoute(input.runnerId, undefined));
    const entry = this.#targetEntry(input.runnerId);
    if (
      !entry ||
      (route &&
        (route.deviceId !== input.runnerId ||
          !this.routeCurrent(route) ||
          (route.relayed && input.request.target.kind !== "phone"))) ||
      !this.ownerViewSupported(input.runnerId)
    )
      return {
        kind: "error",
        code: "unsupported",
        message: "This computer does not support owner views.",
      };
    if (input.signal?.aborted)
      return { kind: "error", code: "ended", message: "The view read was cancelled." };
    if (entry.pendingViews.size >= 128)
      return { kind: "error", code: "unavailable", message: "That computer is busy." };
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (result: ComputerViewOutcome) => {
        if (answered) return;
        answered = true;
        input.signal?.removeEventListener("abort", abort);
        resolve(result);
      };
      const finish = (result: ComputerViewOutcome) => {
        clearTimeout(timer);
        entry.pendingViews.delete(requestId);
        answer(result);
      };
      const abort = () => {
        answer({ kind: "error", code: "ended", message: "The view read was cancelled." });
        void this.#cancel(entry, requestId, route);
      };
      const timer = setTimeout(
        () =>
          finish({
            kind: "error",
            code: "no-answer",
            message: "That computer did not answer in time.",
          }),
        input.request.timeoutMs + computerUseAnswerGraceMs,
      );
      timer.unref();
      entry.pendingViews.set(requestId, { route, settle: finish });
      input.signal?.addEventListener("abort", abort, { once: true });
      void this.#submit(entry, {
        ...entry.stream.fence,
        ...input.request,
        ...routeTarget(route),
        type: "host.integrations.computer-view",
        version: input.request.target.kind === "app" ? macOwnerViewVersion : 1,
        module: "integrations",
        requestId,
      }).then(
        (submitted) => {
          if (submitted === "sent") return;
          const result = {
            kind: "error",
            code: "unavailable",
            message: "The owner-view request could not be sent.",
          } as const;
          finish(result);
          if (submitted instanceof ComputerAppSubmissionNotStartedError && submitted.close)
            entry.peer.close(submitted.close.code, submitted.close.reason);
        },
        () =>
          finish({ kind: "error", code: "unavailable", message: "That computer disconnected." }),
      );
      if (input.signal?.aborted) abort();
    });
  }

  /** Distinguish a missing/expired stream from a live peer without this capability. */
  displayStream(runnerId: ComputerTargetId):
    | {
        readonly fence: RunnerAuxiliaryFrameFence & { readonly module: "integrations" };
        readonly route?: DeviceDriverRoute | undefined;
        readonly mac?: true;
        /**
         * Its windows stream through the native window relay: a Mac's helper, or a Windows or
         * Linux computer's v12 driver. `mac` stays only a Mac's (its owner-input and helper paths).
         */
        readonly nativeWindow?: true;
        readonly editingVersion?: 1;
        readonly displayCut?: 1;
        readonly sharedInput?: 1;
        readonly phoneOwnerControl?: 1;
        readonly phonePower?: 1;
        readonly displayProfile?: 1;
      }
    | "unsupported"
    | null {
    const route = this.#cachedRoute(runnerId);
    const stream = this.#targetEntry(runnerId)?.stream;
    if (this.#closed || !stream || Date.parse(stream.streamLeaseExpiresAt) <= Date.now())
      return null;
    const module = stream.identity.modules.integrations;
    if (route?.relayed) {
      const status = this.deviceStatus(runnerId);
      return status?.displayVersion === 1
        ? {
            fence: { ...stream.fence, module: "integrations" },
            route,
            ...(status.inputVersion === 1 ? { sharedInput: 1 as const } : {}),
            ...(status.inputVersion === 1 ? { phoneOwnerControl: 1 as const } : {}),
            ...(status.powerVersion === 1 ? { phonePower: 1 as const } : {}),
          }
        : "unsupported";
    }
    if (module?.platform === "ios") return null;
    const nativeWindow =
      module?.platform === "darwin" ||
      ((module?.platform === "win32" || module?.platform === "linux") &&
        runnerSupportsComputerUse(module));
    if (
      stream.fence.module !== "integrations" ||
      (module?.platform !== "android" &&
        (!nativeWindow ||
          module?.macWindowVideoVersion !== 1 ||
          // Owner views are a Mac's; a Windows or Linux driver streams a task's window when its
          // Runner reports the display available, which its media pipe decides.
          (module.platform === "darwin" &&
            !macWindowVideoOwnerViewVersions.includes(
              this.#targetEntry(runnerId)?.ownerViewVersion ?? 0,
            )))) ||
      !this.#targetEntry(runnerId)?.displayAvailable ||
      runnerIntegrationsCompatibilityReason(module) !== null
    )
      return "unsupported";
    return {
      ...(route ? { route } : {}),
      fence: { ...stream.fence, module: stream.fence.module },
      ...(module.platform === "android" && module.sharedInput === 1
        ? { sharedInput: 1 as const }
        : {}),
      ...((module.platform === "android" || nativeWindow) && module.displayProfile === 1
        ? { displayProfile: 1 as const }
        : {}),
      ...(module.platform === "android" && module.phoneOwnerControl === 1
        ? { phoneOwnerControl: 1 as const }
        : {}),
      ...(module.platform === "darwin" ? { mac: true as const } : {}),
      ...(nativeWindow ? { nativeWindow: true as const } : {}),
      ...(module.platform === "android" && module.editing === 1 && module.displayCut === 1
        ? { displayCut: 1 as const }
        : {}),
      ...(module.platform === "android" && module.editing === 1
        ? { editingVersion: 1 as const }
        : {}),
    };
  }

  async resolveDisplay(
    runnerId: ComputerTargetId,
    source: DisplayProducerSource,
    timeoutMs: number,
    expectedWindowId?: WindowId,
  ): Promise<DisplayResolution> {
    const result = await this.#resolveDisplay(runnerId, source, timeoutMs, expectedWindowId);
    return result?.target && result.windowId
      ? { target: result.target, windowId: result.windowId }
      : { target: null, reason: result?.reason ?? "target-unavailable" };
  }

  async #resolveDisplay(
    runnerId: ComputerTargetId,
    source: DisplayProducerSource,
    timeoutMs: number,
    expectedWindowId?: WindowId,
  ): Promise<DisplayResolutionReply | null> {
    const entry = this.#targetEntry(runnerId);
    const live = this.displayStream(runnerId);
    if (
      !entry ||
      !live ||
      live === "unsupported" ||
      !(live.mac || live.nativeWindow) ||
      entry.displayResolutions.size >= 8
    ) {
      return null;
    }
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    return await new Promise<DisplayResolutionReply | null>((resolve) => {
      const timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
      const finish = (value: DisplayResolutionReply | null) => {
        if (!entry.displayResolutions.delete(requestId)) return;
        clearTimeout(timer);
        const current = this.displayStream(runnerId);
        resolve(
          this.#targetEntry(runnerId) === entry &&
            current &&
            current !== "unsupported" &&
            sameRunnerAuxiliaryFence(current.fence, live.fence) &&
            current.route?.generation === live.route?.generation
            ? value
            : null,
        );
      };
      entry.displayResolutions.set(requestId, finish);
      void this.#sendControl(entry, {
        ...live.fence,
        type: "host.integrations.display.resolve",
        ...(entry.stream.identity.modules.integrations?.macOwnerInputVersion === 2
          ? { ownerInputVersion: 2 as const }
          : {}),
        ...(expectedWindowId ? { expectedWindowId } : {}),
        requestId,
        source,
        timeoutMs: Math.max(1, Math.min(30_000, timeoutMs)),
      }).then(
        (sent) => {
          if (!sent) finish(null);
        },
        () => finish(null),
      );
    });
  }

  integrationsMediaFence(
    runnerId: RunnerId,
  ): (RunnerAuxiliaryFrameFence & { readonly module: "integrations" }) | null {
    const stream = this.#byRunner.get(runnerId)?.stream;
    if (
      !stream ||
      stream.fence.module !== "integrations" ||
      Date.parse(stream.streamLeaseExpiresAt) <= Date.now()
    )
      return null;
    return { ...stream.fence, module: "integrations" };
  }

  async sendIntegrationsMediaControl(
    message: HostIntegrationsMediaStop | HostIntegrationsMediaUplink,
  ): Promise<boolean> {
    const entry = this.#byRunner.get(message.runnerId);
    const fence = this.integrationsMediaFence(message.runnerId);
    return Boolean(
      entry &&
      fence &&
      sameRunnerAuxiliaryFence(fence, message) &&
      (await this.#sendControl(entry, message)),
    );
  }

  async sendDisplay(
    fence: RunnerAuxiliaryFrameFence,
    message: HostIntegrationsOperation,
  ): Promise<boolean> {
    const entry = this.#byRunner.get(fence.runnerId);
    const target = "deviceId" in message ? message.deviceId : undefined;
    const live = this.displayStream(target ?? this.selfTarget(fence.runnerId));
    if (
      !entry ||
      !live ||
      live === "unsupported" ||
      !sameRunnerAuxiliaryFence(live.fence, fence) ||
      !sameRunnerAuxiliaryFence(live.fence, message) ||
      (live.route?.relayed &&
        (!("driverGeneration" in message) || message.driverGeneration !== live.route.generation))
    )
      return false;
    if (live.route?.relayed) {
      const status = this.deviceStatus(live.route.deviceId);
      if (message.type === "host.integrations.display.input" && status?.inputVersion !== 1)
        return false;
      if (message.type === "host.integrations.display.power" && status?.powerVersion !== 1)
        return false;
    }
    return this.#sendControl(entry, message);
  }

  appStatus(runnerId: ComputerTargetId, definitionId: string): MachineAppStatus | null {
    const device = this.deviceStatus(runnerId);
    if (device && definitionId === device.definitionId)
      return { definitionId, operations: device.operations };
    const self = this.#relayedWithSelf(runnerId);
    if (this.#isRelayed(runnerId) && !self) return null;
    const apps = (self ? this.#selfEntry(runnerId) : this.#targetEntry(runnerId))?.apps;
    return apps?.find((app) => app.definitionId === definitionId) ?? null;
  }

  /** An empty first report means unsupported; a new stream has not told us yet. */
  reportsApp(
    runnerId: ComputerTargetId,
    definitionId: string,
  ): "offline" | "connecting" | "absent" | "reported" {
    const ownApp = this.#relayedWithSelf(runnerId) && !isPhoneDisplayDefinitionId(definitionId);
    const entry = this.#entryFor(runnerId, definitionId);
    if (!entry) return "offline";
    if (this.#isRelayed(runnerId) && !ownApp) {
      if (!isPhoneDisplayDefinitionId(definitionId)) return "absent";
      const device = this.deviceStatus(runnerId);
      return device ? (device.definitionId === definitionId ? "reported" : "absent") : "connecting";
    }
    if (!entry.statusReceived) return "connecting";
    return entry.apps.some((app) => app.definitionId === definitionId) ? "reported" : "absent";
  }

  attached(runnerId: ComputerTargetId, definitionId?: string): boolean {
    return !!this.#entryFor(runnerId, definitionId);
  }

  /** Offline computers retain pending approvals until they reconnect. */
  compatibilityReason(runnerId: ComputerTargetId, definitionId?: string): string | null {
    const entry = this.#entryFor(runnerId, definitionId);
    return entry
      ? runnerIntegrationsCompatibilityReason(entry.stream.identity.modules.integrations)
      : null;
  }

  /**
   * Tells a phone that its owner's Stop is durably recorded, so it may stop
   * reporting it. Best effort: a phone that does not hear it reports the Stop
   * again on its next stream, and recording it again changes nothing.
   */
  async acknowledgeComputerUseStop(
    runnerId: ComputerTargetId,
    stop: {
      readonly runId: RunId;
      readonly sessionId: ComputerUseSessionId;
      readonly route?: DeviceDriverRoute | undefined;
    },
  ): Promise<boolean> {
    const entry = this.#targetEntry(runnerId);
    if (
      !entry ||
      (stop.route && !this.routeCurrent(stop.route)) ||
      (this.#isRelayed(runnerId) && !stop.route)
    )
      return false;
    return this.#sendControl(entry, {
      ...routeTarget(stop.route),
      ...entry.stream.fence,
      module: "integrations",
      runId: stop.runId,
      sessionId: stop.sessionId,
      type: "host.integrations.computer-use-stop-recorded",
    });
  }

  /**
   * Every attached computer and what it says about one definition, by the name
   * its own stream carries. It is the only place the Host can name a computer
   * that is lending apps or its screen without reading the registry again.
   */
  machinesFor(definitionId: string): readonly ComputerAppMachine[] {
    const drivers = this.#options.drivers;
    if (drivers)
      // An Android phone has two direct Runners (its app, its screen helper) and is one device.
      return [
        ...new Set(
          drivers
            .bindings()
            .filter(
              (binding) => (definitionId === iphoneScreenDefinitionId) === drivers.relayed(binding),
            )
            .map((binding) => binding.deviceId),
        ),
      ].map((deviceId) => ({
        name: drivers.name(deviceId),
        runnerId: deviceId,
        status: this.appStatus(deviceId, definitionId),
      }));
    return [...this.#byRunner.entries()].map(([runnerId, entry]) => ({
      name: entry.stream.identity.name,
      runnerId,
      status: entry.apps.find((app) => app.definitionId === definitionId) ?? null,
    }));
  }

  // ---- invoking --------------------------------------------------------

  /**
   * Sends one invoke, returning once the frame has left the Host or failed to.
   *
   * Call this inside `withRunnerAdmission` and await the returned `outcome`
   * outside it, so slow computers do not queue behind each other.
   */
  async send(input: ComputerAppInvokeInput): Promise<ComputerAppInvokeSend> {
    if (this.#closed) return settled(offline("Opensteer is shutting down."));
    await this.#options.requireAgentAccess?.(input.runnerId, undefined, false, input.definitionId);
    const entry = this.#byRunner.get(input.runnerId);
    if (!entry) return settled(offline("That computer is offline."));
    // No queue: a caller waiting behind three other calls would spend its whole
    // deadline waiting, and report a timeout the computer never caused.
    if (agentPendingCount(entry) >= computerAppMaxConcurrentInvokes) {
      return settled({
        code: "busy",
        kind: "error",
        message: "That computer is already running as many requests as it accepts.",
        retryable: true,
      });
    }
    // Nothing has been sent, so even a write is simply undone rather than
    // unknown.
    const isAborted = () => input.signal?.aborted === true;
    if (isAborted()) {
      return settled({
        code: "lost",
        kind: "error",
        message: "The request was cancelled before it was sent.",
        retryable: true,
      });
    }
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const timeoutMs = Math.min(input.timeoutMs ?? computerAppMaxTimeoutMs, computerAppMaxTimeoutMs);
    let resolve!: (outcome: ComputerAppInvokeOutcome) => void;
    const outcome = new Promise<ComputerAppInvokeOutcome>((settle) => {
      resolve = settle;
    });
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    // The listener is attached only after the invoke has been handed to the
    // socket, so an abort here always means a frame the computer may already
    // be acting on: it is told to stop, and the caller is told nothing is known.
    const onAbort = () => {
      finish(lossOutcome(input.effect, "The request was cancelled."));
      void this.#cancel(entry, requestId);
    };
    const finish = (result: ComputerAppInvokeOutcome) => {
      if (done) return;
      done = true;
      entry.pending.delete(requestId);
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    // In memory before anything is awaited: the slot this call holds has to be
    // visible to the next caller, and a result that arrives while the send is
    // still completing has to find its request.
    entry.pending.set(requestId, { effect: input.effect, kind: "invoke", settle: finish });
    try {
      await input.authorize?.();
      input.signal?.throwIfAborted();
    } catch (error) {
      entry.pending.delete(requestId);
      throw error;
    }
    const submission = await this.#submit(entry, {
      // The fence names the exact stream; the module is restated because
      // only an `integrations` stream ever reaches this hub.
      ...entry.stream.fence,
      module: "integrations",
      access: input.access,
      arguments: input.arguments,
      contract: input.contract,
      definitionId: input.definitionId,
      ...(input.files ? { files: input.files } : {}),
      operation: input.operation,
      requestId,
      timeoutMs,
      type: "host.integrations.invoke",
    });
    if (submission === "failed") {
      // `peer.send` has already handed the frame to the WebSocket when its
      // completion callback rejects. That callback cannot prove whether the
      // Runner received and acted on a complete frame, so a write has the same
      // uncertainty as any other lost answer. Reads remain safely retryable.
      finish(
        submissionLoss(
          input.effect,
          "That computer's connection ended while the request was being sent.",
        ),
      );
      return { outcome };
    }
    if (submission instanceof ComputerAppSubmissionNotStartedError) {
      finish(offline("That computer's connection ended before the request was sent."));
      if (submission.close) entry.peer.close(submission.close.code, submission.close.reason);
      return { outcome };
    }
    if (submission === "timed-out") {
      this.#dropForSubmissionTimeout(entry, requestId);
      return { outcome };
    }
    if (done) return { outcome };
    // Submission has its own shorter bound. The operation deadline starts only
    // after the socket confirms that it accepted the frame for delivery.
    timer = setTimeout(() => {
      finish(lossOutcome(input.effect, "That computer did not answer in time."));
      void this.#cancel(entry, requestId);
    }, timeoutMs);
    timer.unref();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (isAborted()) onAbort();
    return { outcome };
  }

  /** The whole call, for a caller that holds no admission turn of its own. */
  async invoke(input: ComputerAppInvokeInput): Promise<ComputerAppInvokeOutcome> {
    const sent = await this.withRunnerAdmission(input.runnerId, () => this.send(input));
    return sent.outcome;
  }

  /**
   * Sends one computer-use operation, returning once the frame has left.
   *
   * It is `send` with the other frame of the pair: the same stream, the same
   * fence, the same concurrency cap, the same cancellation, and the same rule
   * about a lost answer — an `act` may already have happened in the app, so it
   * is `outcome-unknown` and nothing retries it, while an `observe` changed
   * nothing and is an ordinary `failed` the caller may try again.
   */
  async sendComputerUse(input: ComputerUseSendInput): Promise<ComputerUseSend> {
    const route = input.route ?? (await this.captureRoute(input.runnerId, input.definitionId));
    if (
      route &&
      (route.deviceId !== input.runnerId ||
        route.relayed !== (input.definitionId === iphoneScreenDefinitionId) ||
        !this.routeCurrent(route))
    )
      return settledComputerUse(computerUseOffline("The Device driver changed."));
    if (!["installed_apps", "resolve_app", "close"].includes(input.operation)) {
      if (route)
        await this.#options.requireDeviceAgentAccess?.(
          route.deviceId,
          undefined,
          input.definitionId,
        );
      else if (!this.#options.drivers)
        await this.#options.requireAgentAccess?.(input.runnerId as RunnerId);
    }
    const effect: IntegrationToolEffect =
      computerUseRequestMayHaveEffect(input.operation, input.params, input.phoneHold) ||
      input.trackClose
        ? "write"
        : "read";
    if (this.#closed) return settledComputerUse(computerUseOffline("Opensteer is shutting down."));
    const entry = this.#byRunner.get(route?.runnerId ?? (input.runnerId as RunnerId));
    if (!entry) return settledComputerUse(computerUseOffline("That computer is offline."));
    if (entry.stream.identity.modules?.integrations?.platform === "ios")
      return settledComputerUse({
        kind: "error",
        code: "unsupported",
        message: "Computer use isn't available on an iPhone.",
        retryable: false,
      });
    if (
      input.operation !== "close" &&
      agentPendingCount(entry) >= computerAppMaxConcurrentInvokes
    ) {
      return settledComputerUse({
        code: "busy",
        kind: "error",
        message: "That computer is already running as many requests as it accepts.",
        retryable: true,
      });
    }
    const isAborted = () => input.signal?.aborted === true;
    if (isAborted()) {
      return settledComputerUse({
        code: "failed",
        kind: "error",
        message: "The request was cancelled before it was sent.",
        retryable: true,
      });
    }
    const requestId =
      input.requestId ?? RunnerAuxiliaryRequestIdSchema.parse(`cai:${randomUUID()}`);
    const timeoutMs = Math.min(input.timeoutMs ?? computerAppMaxTimeoutMs, computerAppMaxTimeoutMs);
    let resolve!: (outcome: ComputerUseOutcome) => void;
    const outcome = new Promise<ComputerUseOutcome>((settle) => {
      resolve = settle;
    });
    let resolveAudit!: (outcome: ComputerUseOutcome) => void;
    const audit = new Promise<ComputerUseOutcome>((resolve) => {
      resolveAudit = resolve;
    });
    let abandoned = false;
    let done = false;
    let answered = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      const response = {
        ...computerUseLoss(effect, "The request was cancelled."),
        abandoned: "cancelled" as const,
      };
      if (abandoned || done) return;
      abandoned = true;
      answer(response);
      void this.#cancel(entry, requestId, route);
    };
    const answer = (result: ComputerUseOutcome) => {
      if (answered) return;
      answered = true;
      input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const finish = (result: ComputerUseOutcome, terminal = false) => {
      if (done) return;
      // Cancellation acknowledgement is not the native batch's final report.
      // A previous Runner may never send another result; the original bounded
      // deadline below still closes this collector in that case.
      if (
        abandoned &&
        !terminal &&
        input.operation === "act" &&
        result.kind === "error" &&
        result.code === "outcome-unknown" &&
        !result.abandoned
      )
        return;
      done = true;
      entry.pending.delete(requestId);
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolveAudit(result);
      answer(result);
    };
    entry.pending.set(requestId, {
      effect,
      kind: "computer-use",
      route,
      settle: finish,
    });
    // From this point a frame may reach the device, even if submission loses its reply.
    input.submitted?.();
    const submission = await this.#submit(entry, {
      ...entry.stream.fence,
      module: "integrations",
      access: input.access,
      app: input.app,
      ...(input.allowLockedUse &&
      input.app &&
      entry.stream.identity.modules?.integrations?.platform === "darwin" &&
      entry.stream.identity.modules.integrations.macSessionVersion === 1
        ? { allowLockedUse: true as const }
        : {}),
      ...routeTarget(route),
      ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
      operation: input.operation,
      params: input.params,
      requestId,
      runId: input.runId,
      sessionId: input.sessionId,
      threadTitle: input.threadTitle,
      timeoutMs,
      type: "host.integrations.computer-use",
    });
    if (submission === "failed") {
      finish(
        computerUseSubmissionLoss(
          effect,
          "That computer's connection ended while the request was being sent.",
        ),
      );
      return { outcome, audit };
    }
    if (submission instanceof ComputerAppSubmissionNotStartedError) {
      finish(computerUseOffline("That computer's connection ended before the request was sent."));
      if (submission.close) entry.peer.close(submission.close.code, submission.close.reason);
      return { outcome, audit };
    }
    if (submission === "timed-out") {
      this.#dropForSubmissionTimeout(entry, requestId);
      return { outcome, audit };
    }
    if (done) return { outcome, audit };
    timer = setTimeout(() => {
      const response = {
        ...computerUseLoss(effect, "That computer did not answer in time."),
        abandoned: "deadline" as const,
      };
      finish(response);
      void this.#cancel(entry, requestId, route);
    }, timeoutMs + computerUseAnswerGraceMs);
    timer.unref();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (isAborted()) onAbort();
    return { outcome, audit };
  }

  /**
   * Runs one thing in a computer's admission turn.
   *
   * An access change, a disconnect and a machine revocation decide whether the
   * call being admitted right now is still authorized, so they belong in the
   * same queue as admission rather than beside it. Only admission belongs in
   * the turn: a call already sent must finish outside it, or four slow apps
   * would hold up the disconnect that is trying to stop them. Do not call
   * anything that takes this turn again from inside the task.
   */
  async withRunnerAdmission<Result>(
    runnerId: RunnerId,
    task: () => Promise<Result> | Result,
  ): Promise<Result> {
    const turn = this.#turns.get(runnerId) ?? { queue: new MutationQueue(), waiting: 0 };
    this.#turns.set(runnerId, turn);
    turn.waiting += 1;
    try {
      return await turn.queue.run(async () => task());
    } finally {
      turn.waiting -= 1;
      if (turn.waiting === 0 && this.#turns.get(runnerId) === turn) this.#turns.delete(runnerId);
    }
  }

  async requireDeviceAgentAccess(
    deviceId: DeviceId,
    known?: KnownDevice,
    definitionId?: string,
  ): Promise<void> {
    await this.#options.requireDeviceAgentAccess?.(deviceId, known, definitionId);
  }

  /** A plugin's server on this computer may be used: see the option of the same name. */
  async requireAgentAccess(runnerId: RunnerId, database?: Kysely<DatabaseSchema>): Promise<void> {
    await this.#options.requireAgentAccess?.(runnerId, database, true);
  }
  async disableAgentAccess(target: ComputerTargetId, computerUseOnly = false): Promise<void> {
    const screen = this.#isRelayed(target);
    if (!computerUseOnly && this.#relayedWithSelf(target)) {
      const self = this.#selfEntry(target);
      if (self) await this.#disableAgentAccess(target, self, false);
    }
    const entry = this.#targetEntry(target);
    if (entry) await this.#disableAgentAccess(target, entry, screen, computerUseOnly);
  }
  async #disableAgentAccess(
    target: ComputerTargetId,
    entry: AttachedIntegrations,
    screen: boolean,
    computerUseOnly = false,
  ): Promise<void> {
    const message = "Agent access to apps was turned off.";
    for (const [requestId, pending] of entry.pending) {
      if (pending.kind === "computer-use") {
        if (screen ? pending.route?.deviceId !== target : pending.route?.relayed) continue;
        pending.settle(computerUseLoss(pending.effect, message), true);
        void this.#cancel(entry, requestId, pending.route);
      } else if (!screen && !computerUseOnly) {
        pending.settle(lossOutcome(pending.effect, message));
        void this.#cancel(entry, requestId);
      }
    }
    if (!screen && !computerUseOnly) this.#endServerSessions(entry, message);
  }

  /** Run tasks was turned off: a plugin's server is a program there, and ends with the tasks. */
  endServerSessions(runnerId: RunnerId): void {
    const entry = this.#byRunner.get(runnerId);
    if (entry)
      this.#endServerSessions(entry, "Tasks and plugin servers were turned off there.", true);
  }
  #endServerSessions(entry: AttachedIntegrations, message: string, packagedOnly = false): void {
    for (const [sessionId, session] of entry.mcpSessions) {
      if (packagedOnly && session.builtin) continue;
      entry.mcpSessions.delete(sessionId);
      const error = new ComputerMcpSessionError("offline", message);
      session.closing?.reject(error);
      if (session.opening) session.opening.reject(error);
      else session.onclose(error);
      if (session.builtin && !entry.stream.identity.capabilities.includes("builtin-plugins-v1"))
        continue;
      void this.#sendControl(entry, {
        ...entry.stream.fence,
        module: "integrations",
        type: "host.integrations.mcp.close",
        sessionId,
      });
    }
  }

  /** Host shutdown: no call outlives the Host that was waiting for it. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const attached = [...this.#byPeer.values()];
    this.#byPeer.clear();
    this.#byRunner.clear();
    this.#failoverWork.clear();
    this.#readyWaiters.clear();
    for (const timer of this.#bringUpTimers.values()) clearTimeout(timer);
    this.#bringUpTimers.clear();
    for (const timer of this.#cooldownTimers.values()) clearTimeout(timer);
    this.#cooldownTimers.clear();
    this.#screenActiveSince.clear();
    this.#screenFailureCooldown.clear();
    this.#lastProbeMiss.clear();
    for (const entry of attached) {
      this.#settleAll(entry, "Opensteer is shutting down.");
      entry.peer.close(1001, "Host stopping");
    }
    for (const entry of attached) this.#options.onChanged(entry.stream.identity.runnerId);
  }

  #applyStatus(
    entry: AttachedIntegrations,
    apps: readonly MachineAppStatus[],
    ownerViewVersion: number | undefined,
    ownerViewPending: boolean,
    displayAvailable: boolean | undefined,
  ): void {
    if (ownerViewPending) ownerViewVersion = undefined;
    if (entry.stream.identity.modules?.integrations?.platform === "ios") {
      ownerViewPending = false;
      ownerViewVersion = undefined;
      displayAvailable = false;
    }
    const known = this.#options.knownDefinitionIds();
    const integrations = entry.stream.identity.modules?.integrations;
    const next = apps.flatMap((reportedApp): readonly MachineAppStatus[] => {
      if (!known.has(reportedApp.definitionId)) return [];
      const { macSession, ...base } = reportedApp;
      const app =
        macSession &&
        base.definitionId === "macos-app" &&
        integrations?.platform === "darwin" &&
        integrations.macSessionVersion === 1
          ? reportedApp
          : base;
      const definition = getDeviceDefinition(app.definitionId);
      if (!definition || !isComputerAppDefinition(definition)) return [app];
      const platform = integrations?.platform;
      // Digest-excluded platforms count: `macos-app` serves Windows and Linux computers too.
      if (
        platform &&
        !computerAppServesPlatform(
          { id: definition.id, platforms: definition.config.platforms },
          platform,
        )
      )
        return [];
      const declared = new Set(definition.config.operations.map(({ name }) => name));
      const reported = new Set<string>();
      for (const operation of app.operations) {
        if (reported.has(operation.operation)) return [];
        if (
          !declared.has(operation.operation) &&
          (definition.config.kind ||
            !entry.stream.identity.capabilities?.includes("builtin-plugins-v1"))
        )
          return [];
        reported.add(operation.operation);
      }
      return [app];
    });
    if (
      entry.statusReceived &&
      sameAppStatus(entry.apps, next) &&
      entry.ownerViewVersion === ownerViewVersion &&
      entry.ownerViewPending === ownerViewPending &&
      entry.displayAvailable === (displayAvailable === true)
    )
      return;
    entry.statusReceived = true;
    entry.apps = next;
    entry.ownerViewVersion = ownerViewVersion;
    entry.ownerViewPending = ownerViewPending;
    entry.displayAvailable = displayAvailable === true;
    this.#reportPhoneDisplayCapability(entry, "reported");
    this.#options.onChanged(entry.stream.identity.runnerId);
  }

  #reportPhoneDisplayCapability(
    entry: AttachedIntegrations,
    state: PhoneDisplayCapabilityDiagnostic["state"],
    reason: RunnerStreamLossReason | null = null,
  ): void {
    if (!this.#options.onPhoneDisplayCapability) return;
    const identity = entry.stream.identity;
    const module = identity.modules.integrations;
    if (module?.platform !== "android") return;
    const drivers = this.#options.drivers;
    const binding = drivers
      ?.bindings()
      .find((binding) => binding.runnerId === identity.runnerId && drivers.direct(binding));
    this.#options.onPhoneDisplayCapability?.({
      ...(binding
        ? { deviceId: binding.deviceId, role: binding.role, driverGeneration: binding.generation }
        : {}),
      runnerId: identity.runnerId,
      connectionGeneration: entry.stream.fence.connectionGeneration,
      protocolVersion: module.protocolVersion ?? null,
      runtimeVersion: identity.runtimeVersion ?? null,
      state,
      displayAvailable: state === "reported" ? entry.displayAvailable : null,
      reason,
    });
  }

  #drop(entry: AttachedIntegrations, reason: RunnerStreamLossReason): void {
    this.#reportPhoneDisplayCapability(entry, "detached", reason);
    this.#byPeer.delete(entry.peer.id);
    const runnerId = entry.stream.identity.runnerId;
    if (this.#byRunner.get(runnerId) === entry) this.#byRunner.delete(runnerId);
    this.#settleAll(
      entry,
      reason === "revoked" ? "That computer was removed." : "That computer went offline.",
    );
    this.#options.onRunnerDetached?.(runnerId, reason, entry.stream.fence);
    this.#options.onChanged(runnerId);
    if (reason !== "superseded")
      void this.#rebalanceAfterRunnerLoss(runnerId).catch(() => undefined);
  }

  #settleAll(entry: AttachedIntegrations, message: string): void {
    entry.loginText = null;
    if (entry.passwordSignIn) {
      entry.passwordSignIn = false;
      this.#emitPasswordSignIn(entry.stream.identity.runnerId, { type: "authority-lost" });
    }
    for (const settle of entry.pendingPasswords.values()) settle({ type: "unavailable" });
    for (const settle of entry.pendingProbes.values())
      settle({ reachable: false, transport: null });
    entry.pendingProbes.clear();
    for (const settle of entry.displayResolutions.values()) settle(null);
    entry.displayResolutions.clear();
    for (const finish of entry.pendingWindowQueries.values())
      finish({ kind: "error", code: "failed", message: "The computer disconnected." });
    for (const finish of entry.pendingOwnerWindows.values())
      finish({ kind: "error", code: "failed", message });
    for (const pending of entry.pendingViews.values())
      pending.settle({ kind: "error", code: "unavailable", message });
    const sessions = [...entry.mcpSessions.values()];
    entry.mcpSessions.clear();
    for (const session of sessions) {
      const lost = new ComputerMcpSessionError("offline", message);
      session.closing?.reject(lost);
      if (session.opening) session.opening.reject(lost);
      else session.onclose(lost);
    }
    for (const pending of entry.pending.values()) {
      if (pending.kind === "computer-use") {
        pending.settle(computerUseLoss(pending.effect, message), true);
        continue;
      }
      pending.settle(lossOutcome(pending.effect, message));
    }
  }

  /**
   * Tells a computer to stop. It is best-effort by nature: the caller has
   * already been answered, and a cancel that cannot be delivered says nothing
   * about what the computer did with the call.
   */
  async #cancel(
    entry: AttachedIntegrations,
    requestId: RunnerAuxiliaryRequestId,
    route?: DeviceDriverRoute,
  ): Promise<void> {
    if (this.#byPeer.get(entry.peer.id) !== entry) return;
    const submission = await this.#submit(entry, {
      ...(route?.auxiliaryFence ?? entry.stream.fence),
      module: "integrations",
      requestId,
      ...routeTarget(route),
      type: "host.integrations.cancel",
    });
    if (submission === "timed-out") this.#dropForSubmissionTimeout(entry, null);
    if (submission instanceof ComputerAppSubmissionNotStartedError && submission.close) {
      entry.peer.close(submission.close.code, submission.close.reason);
    }
  }

  /** A frame nobody waits on an answer to; the stream's fate is its only result. */
  async #sendControl(
    entry: AttachedIntegrations,
    message: HostIntegrationsOperation,
  ): Promise<boolean> {
    if (this.#closed || this.#byPeer.get(entry.peer.id) !== entry) return false;
    const submission = await this.#submit(entry, message);
    if (submission === "timed-out") this.#dropForSubmissionTimeout(entry, null);
    // A socket that was already closing retires its stream itself, with the
    // reason its close carries (a restarting Runner says so): never a guess.
    const closing = submission instanceof ComputerAppSubmissionNotStartedError && !submission.close;
    if (
      !closing &&
      (submission === "failed" || submission instanceof ComputerAppSubmissionNotStartedError)
    ) {
      // A control frame that did not arrive might have been the only push of
      // a new approval. Retire the broken stream so its reconnect replays the
      // complete list; no approval-specific retry queue can repair a socket.
      if (this.#byPeer.get(entry.peer.id) === entry) {
        this.#drop(entry, "transport-disconnected");
        entry.peer.close(
          submission instanceof ComputerAppSubmissionNotStartedError && submission.close
            ? submission.close.code
            : 1011,
          submission instanceof ComputerAppSubmissionNotStartedError && submission.close
            ? submission.close.reason
            : "integrations control frame could not be sent",
        );
      }
    }
    return submission === "sent";
  }

  async #submit(
    entry: AttachedIntegrations,
    message: HostIntegrationsOperation,
  ): Promise<"failed" | "sent" | "timed-out" | ComputerAppSubmissionNotStartedError> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timed-out">((resolve) => {
      timer = setTimeout(() => resolve("timed-out"), computerAppSubmitTimeoutMs);
      timer.unref();
    });
    let sending: Promise<void>;
    try {
      sending = entry.peer.send(message);
    } catch (error) {
      sending = Promise.reject(error);
    }
    const sent = sending.then(
      () => "sent" as const,
      (error: unknown) =>
        error instanceof ComputerAppSubmissionNotStartedError ? error : ("failed" as const),
    );
    const result = await Promise.race([sent, timedOut]);
    if (timer) clearTimeout(timer);
    return result;
  }

  #dropForSubmissionTimeout(
    entry: AttachedIntegrations,
    requestId: RunnerAuxiliaryRequestId | null,
  ): void {
    if (this.#byPeer.get(entry.peer.id) !== entry) return;
    this.#byPeer.delete(entry.peer.id);
    const runnerId = entry.stream.identity.runnerId;
    if (this.#byRunner.get(runnerId) === entry) this.#byRunner.delete(runnerId);
    entry.peer.close(1011, "integrations stream submission timed out");
    if (requestId !== null) {
      // An unresolved WebSocket callback says only that submission was not
      // confirmed. Bytes already handed to the socket may still have reached
      // the Runner, and a graceful close does not retract them.
      const stalled = "That computer's connection stalled while the request was being sent.";
      const pending = entry.pending.get(requestId);
      if (pending?.kind === "computer-use") {
        pending.settle(computerUseSubmissionLoss(pending.effect, stalled), true);
      } else if (pending) {
        pending.settle(submissionLoss(pending.effect, stalled));
      }
    }
    this.#settleAll(entry, "That computer went offline.");
    this.#options.onRunnerDetached?.(runnerId, "transport-disconnected", entry.stream.fence);
    void this.#rebalanceAfterRunnerLoss(runnerId).catch(() => undefined);
    this.#options.onChanged(runnerId);
  }
}

function offline(message: string): ComputerAppInvokeOutcome {
  return { code: "offline", kind: "error", message, retryable: true };
}

/**
 * What ending a call without an answer means.
 *
 * Cancelling a write is not undoing it: the message may already have been
 * sent, so the only truthful answer is that nobody knows, and nothing may
 * retry on the agent's behalf. A read changed nothing on that computer, so it
 * is an ordinary failure the caller may try again.
 */
export function lossOutcome(
  effect: IntegrationToolEffect,
  message: string,
): ComputerAppInvokeOutcome {
  return effect === "write"
    ? { code: "outcome-unknown", kind: "error", message, retryable: false }
    : { code: "lost", kind: "error", message, retryable: true };
}

/** A socket submission was attempted but never confirmed. */
function submissionLoss(effect: IntegrationToolEffect, message: string): ComputerAppInvokeOutcome {
  return effect === "write" ? lossOutcome(effect, message) : offline(message);
}

export function outcomeForResult(
  result: RunnerIntegrationsResult["result"],
): ComputerAppInvokeOutcome {
  if (result.kind === "ok") return { kind: "ok", value: result.value };
  return {
    code: result.code,
    kind: "error",
    message: result.message,
    // Only a computer that was too busy to start says the same call could
    // succeed unchanged; every other refusal needs something to change first.
    retryable: result.code === "busy",
  };
}

function settled(outcome: ComputerAppInvokeOutcome): ComputerAppInvokeSend {
  return { outcome: Promise.resolve(outcome) };
}

function computerUseOffline(message: string): ComputerUseOutcome {
  return { code: "offline", kind: "error", message, retryable: true };
}

/**
 * Losing the answer to an `act` is not the act not happening: the batch may
 * already have run in the app, so nobody retries it on the agent's behalf. An
 * `observe` changed nothing there, so it is an ordinary retryable failure.
 */
function computerUseLoss(
  effect: IntegrationToolEffect,
  message: string,
): Extract<ComputerUseOutcome, { readonly kind: "error" }> {
  return effect === "write"
    ? { code: "outcome-unknown", kind: "error", message, retryable: false }
    : { code: "failed", kind: "error", message, retryable: true };
}

function computerUseSubmissionLoss(
  effect: IntegrationToolEffect,
  message: string,
): ComputerUseOutcome {
  return effect === "write" ? computerUseLoss(effect, message) : computerUseOffline(message);
}

function computerUseOutcomeForResult(
  result: RunnerIntegrationsComputerUseResult["result"],
): ComputerUseOutcome {
  if (result.kind === "ok") return { kind: "ok", value: result.value };
  return {
    code: result.code,
    kind: "error",
    message: result.message,
    // Only a Mac already running a session says this same call could succeed
    // unchanged once that one ends; every other refusal needs something else
    // to change first, and `outcome-unknown` is never tried again at all.
    retryable: result.code === "busy",
  };
}

function settledComputerUse(outcome: ComputerUseOutcome): ComputerUseSend {
  const settled = Promise.resolve(outcome);
  return { outcome: settled, audit: settled };
}

function agentPendingCount(entry: AttachedIntegrations): number {
  return entry.pending.size;
}

/**
 * Whether two status reports say the same thing, so an unchanged report is not announced again.
 * Every fact a reader acts on counts: a Windows or Linux desktop's session, its Physical Input
 * Seat and what its driver offers change without any operation's state changing, and a report
 * that only moves the seat (taken, yielded, released) must still reach the Host's seat
 * reconciliation and every page.
 */
function sameAppStatus(
  left: readonly MachineAppStatus[],
  right: readonly MachineAppStatus[],
): boolean {
  return (
    left.length === right.length &&
    left.every((app, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        app.definitionId === other.definitionId &&
        app.macSession === other.macSession &&
        app.desktopSession === other.desktopSession &&
        sameJson(app.inputSeat, other.inputSeat) &&
        sameJson(app.desktopCapabilities, other.desktopCapabilities) &&
        app.operations.length === other.operations.length &&
        app.operations.every((operation, operationIndex) => {
          const otherOperation = other.operations[operationIndex];
          return (
            otherOperation !== undefined &&
            operation.operation === otherOperation.operation &&
            operation.state === otherOperation.state &&
            operation.detail === otherOperation.detail &&
            operation.remedy === otherOperation.remedy &&
            operation.remedyCode === otherOperation.remedyCode &&
            operation.access === otherOperation.access
          );
        })
      );
    })
  );
}

/** Structural equality of two parsed status values, whatever order their keys arrived in. */
function sameJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}

function stableJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "object" && field !== null && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : field,
  );
}

/** Only a Mac's relayed frames name the device; a direct Runner's wire never carries them. */
export function routeTarget(route?: DeviceDriverRoute): Partial<DeviceDriverTarget> {
  return route?.relayed ? { deviceId: route.deviceId, driverGeneration: route.generation } : {};
}
function sameRoute(left?: DeviceDriverRoute, right?: DeviceDriverRoute): boolean {
  if (!left?.relayed && !right?.relayed) return true;
  return (
    left?.deviceId === right?.deviceId &&
    left?.generation === right?.generation &&
    left?.runnerId === right?.runnerId
  );
}
