import { z } from "zod";
import {
  RunnerIntegrationsWindowResolvedSchema,
  DeviceDriverTargetSchema,
  PhoneDisplayDispatchObserveParamsSchema,
  IphoneScreenDispatchActParamsSchema,
  PhoneDisplayCloseParamsSchema,
  PhoneDisplayInstalledAppsParamsSchema,
  PhoneDisplayOperationSchema,
  desktopCapabilitySummary,
  getPhoneDisplayCodec,
  type DeviceDriverTarget,
  type DeviceScreenDriverAssignment,
  type HostIntegrationsDeviceDrivers,
  type HostToIntegrationsModuleMessage,
  type HostIntegrationsWindowResolve,
  type RunnerIntegrationsMediaUplinkRequest,
  type RunnerIntegrationsWindowResolved,
} from "@opensteer/protocol";
import { RunFiles } from "../attachments/run-files.js";
import {
  MacWindowVideoRelay,
  type MacVideoEvent,
  type MacVideoUplink,
} from "./mac-window-video-relay.js";
import type { HostTransport, MediaUplink } from "@opensteer/runner-client";
import type { RunnerIntegrationsComputerViewResult } from "@opensteer/protocol";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import {
  isComputerAppDefinition,
  type ComputerAppOperation,
} from "@opensteer/integration-core/computer-app";
import { computerAppOperationContract } from "@opensteer/integration-core/computer-app-tools";
import {
  computerAppMaxConcurrentInvokes,
  computerAppMaxFrameBytes,
  HostToIntegrationsModuleMessageSchema,
  IntegrationsModuleEventSchema,
  RunnerIntegrationsComputerAppWindowsResultSchema,
  RunnerIntegrationsComputerViewResultSchema,
  type HostIntegrationsPasswordSignIn,
  type RunnerIntegrationsPasswordSignInEvent,
  type RunnerIntegrationsPasswordSignInResult,
  type HostIntegrationsComputerUse,
  type HostIntegrationsComputerView,
  type HostIntegrationsComputerAppWindows,
  type RunnerIntegrationsComputerAppWindowsResult,
  type HostIntegrationsInvoke,
  type RunnerIntegrationsComputerUseResult,
  type RunnerIntegrationsComputerUseEvent,
  type RunnerIntegrationsResult,
  type RunnerIntegrationsStatus,
} from "@opensteer/protocol";
import type { RunnerModuleStream } from "@opensteer/runner-client";
import type { RunnerLogger } from "../host/host-connection.js";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import type { ComputerUseHandler } from "./computer-use-handler.js";
import type {
  PhoneScreenDriver,
  PhoneScreenDriverConnection,
  PhoneScreenDriverEvent,
} from "./phone-screen-driver.js";
import type { LocalMcpFrame, LocalMcpServers } from "./local-mcp-servers.js";
import { computerUseUnsupportedSentence } from "./macos-app-provider.js";
import {
  ComputerAppError,
  computerAppMessageMaxLength,
  type ComputerAppInvocation,
  type ComputerAppOperationInspection,
  type ComputerAppProvider,
  type ComputerAppValue,
} from "./provider.js";

/** The integrations module's media uplink (`MediaUplink`), as this handler drives it. */
export type IntegrationsMediaUplink = MacVideoUplink &
  Pick<MediaUplink, "activate" | "deactivate" | "requestTicket" | "connectWithTicket">;

export const computerAppStatusIntervalMs = 30_000;
/** How soon a Mac whose helper has not answered yet looks again. */
const ownerViewPendingRetryMs = 1_000;

export interface ComputerAppModuleHandlerOptions {
  readonly stopped?: boolean;
  readonly files?: RunFiles;
  /**
   * This Mac's computer use, present only when the desktop app offers it. The
   * handler never constructs one: without a bridge every computer-use frame is
   * answered `unsupported`, and a client is a socket to a server that is not
   * there.
   */
  readonly computerUse?: ComputerUseHandler;
  /**
   * Whether a Windows or Linux desktop's driver streams live window video now. Absent on a
   * Mac, whose window video its owner view version says.
   */
  readonly windowVideo?: () => boolean;
  readonly phoneScreens?: PhoneScreenDriver;
  readonly hostTransport?: HostTransport;
  /**
   * This module's own media uplink, for this Mac's window pictures: active while a stream is
   * attached, with its tickets asked for and answered on that stream.
   */
  readonly mediaUplink?: IntegrationsMediaUplink;
  /** The MCP servers this computer runs: the Host admits only the exact launch the owner approved. */
  readonly localMcp?: LocalMcpServers;
  readonly logger: RunnerLogger;
  readonly providers: readonly ComputerAppProvider[];
  readonly statusIntervalMs?: number;
}

interface InFlightInvoke {
  readonly abort: AbortController;
  act?: { readonly sessionId: string; readonly sent: Promise<void> };
  readonly target?: DeviceDriverTarget;
}

type Result = RunnerIntegrationsResult["result"];
type ComputerUseResult = RunnerIntegrationsComputerUseResult["result"];
type IntegrationsStatus = Pick<
  RunnerIntegrationsStatus,
  | "apps"
  | "captureSupported"
  | "displayAvailable"
  | "ownerViewVersion"
  | "ownerViewPending"
  | "type"
  | "loginText"
  | "passwordSignIn"
>;

type OutboundEvent =
  | Pick<RunnerIntegrationsWindowResolved, "requestId" | "result" | "type">
  | Pick<RunnerIntegrationsPasswordSignInEvent, "type" | "event">
  | Pick<RunnerIntegrationsPasswordSignInResult, "type" | "requestId" | "result">
  | PhoneScreenDriverEvent
  | MacVideoEvent
  | Pick<RunnerIntegrationsMediaUplinkRequest, "type">
  | Pick<RunnerIntegrationsComputerAppWindowsResult, "requestId" | "result" | "type">
  | Pick<
      RunnerIntegrationsComputerViewResult,
      "requestId" | "result" | "type" | "deviceId" | "driverGeneration"
    >
  | LocalMcpFrame
  | IntegrationsStatus
  | Pick<RunnerIntegrationsComputerUseEvent, "event" | "type">
  | Pick<RunnerIntegrationsResult, "requestId" | "result" | "type">
  | Pick<
      RunnerIntegrationsComputerUseResult,
      "requestId" | "result" | "type" | "deviceId" | "driverGeneration"
    >;

/** What an app is told to say when this Runner cannot name the reason. */
const providerFailureSentence = "The app could not complete this request.";
/**
 * A write whose outcome this handler cannot vouch for. Anything that ends a
 * write after the provider started it — a deadline, an exception, an answer
 * too large to carry — may have happened, and a caller told "failed" would
 * run it again.
 */
const writeMayHaveHappened: Result = {
  code: "outcome-unknown",
  kind: "error",
  message: "The request may already have taken effect.",
};
/**
 * The helper bounds an observation so it fits this frame, so this is a guard
 * rather than a path an agent is expected to take. It still says the one thing
 * that helps: ask the Mac again, because an observation is never repaired.
 */
const oversizedObservationSentence = "The observation was too large; observe again.";
/** A listing is bounded by what was asked for, so asking for less is the remedy. */
const oversizedAnswerSentence = "The Mac's answer was too large; ask for fewer results.";
const computerUseFailureSentence = "The Mac could not complete this request.";
/**
 * This Runner's own capacity, said as what it is. It is not `busy`: that code
 * means another task holds the app, and the Host says so to the model.
 */
const computerUseCapacitySentence =
  "The Mac is already running as many computer use requests as it can; try again when one finishes.";
/** What `ComputerUseErrorSchema` allows a refusal's sentence to be. */
const computerUseMessageMaxLength = 1_000;

/** Owns one attached `integrations` stream and every app call running on it. */
export class ComputerAppModuleHandler {
  readonly #files: RunFiles | undefined;
  readonly #computerUse: ComputerUseHandler | undefined;
  readonly #windowVideo: (() => boolean) | undefined;
  readonly #stopped: boolean;
  readonly #phoneScreens: PhoneScreenDriver | undefined;
  #screenConnection: PhoneScreenDriverConnection | undefined;
  readonly #assignments = new Map<DeviceDriverTarget["deviceId"], DeviceScreenDriverAssignment>();
  readonly #standbyAssignments = new Map<
    DeviceDriverTarget["deviceId"],
    DeviceScreenDriverAssignment
  >();
  readonly #screenInFlight = new Map<string, InFlightInvoke>();
  readonly #screenStatus = new Map<string, string>();
  readonly #screenPresence = new Map<string, string>();
  readonly #hostTransport: HostTransport | undefined;
  #video: MacWindowVideoRelay | undefined;
  /** The last relay's teardown, which the next one's first start waits for. */
  #videoSettled: Promise<void> = Promise.resolve();
  readonly #mediaUplink: IntegrationsMediaUplink | undefined;
  readonly #localMcp: LocalMcpServers | undefined;
  /** Kept for 0.1.808: whether this connection's Home reads `confirmed` on an MCP session's close. */
  #hostReadsMcpConfirmed = false;
  readonly #logger: RunnerLogger;
  readonly #providers: readonly ComputerAppProvider[];
  readonly #providersByDefinitionId: ReadonlyMap<string, ComputerAppProvider>;
  readonly #statusIntervalMs: number;
  readonly #inFlight = new Map<string, InFlightInvoke>();
  /**
   * Calls whose provider promise has not settled, answered or not.
   *
   * Being answered and being finished are two different things. A provider that
   * ignores its `AbortSignal` goes on running after a cancel, a deadline or a
   * detach has already sent that call's result, and counting only the calls
   * still awaiting an answer would admit a new one on top of it — enough
   * cancels and a computer runs unbounded overlapping work. The concurrency
   * bound is about what this computer is doing, so the slot is held by the
   * provider's own promise and this count outlives any one stream.
   */
  #executing = 0;
  #detachComputerUseEvents: (() => void) | undefined;

  #detachPasswordEvents: (() => void) | undefined;
  #detachMacSession: (() => void) | undefined;
  #detachGrantEvents: (() => void) | undefined;
  #inspectionWaiting: RunnerModuleStream | undefined;
  #inspection: Promise<void> = Promise.resolve();
  #lastStatus: string | undefined;
  #publishedStatus: IntegrationsStatus | undefined;
  #statusTimer: ReturnType<typeof setInterval> | undefined;
  /** While this Mac's helper has not answered, the next look comes this soon. */
  #pendingTimer: ReturnType<typeof setTimeout> | undefined;
  /** Backoff pacing for repeated failed portable readiness probes triggered by `grants.changed`. */
  #grantFailureBackoffStep = 0;
  #grantRetryTimer: ReturnType<typeof setTimeout> | undefined;
  #stream: RunnerModuleStream | undefined;

  constructor(options: ComputerAppModuleHandlerOptions) {
    this.#stopped = options.stopped === true;
    this.#files = options.files;
    this.#computerUse = options.computerUse;
    this.#windowVideo = options.windowVideo;
    this.#phoneScreens = options.phoneScreens;
    this.#hostTransport = options.hostTransport;
    this.#mediaUplink = options.mediaUplink;
    this.#localMcp = options.localMcp;
    this.#logger = options.logger;
    this.#providers = options.providers;
    this.#providersByDefinitionId = new Map(
      options.providers.map((provider) => [provider.definitionId, provider]),
    );
    this.#statusIntervalMs = options.statusIntervalMs ?? computerAppStatusIntervalMs;
  }

  get busy(): boolean {
    return this.#executing > 0 || this.#inFlight.size > 0 || this.#screenInFlight.size > 0;
  }

  get maxPayloadBytes(): number {
    return computerAppMaxFrameBytes;
  }

  attach(stream: RunnerModuleStream): void {
    this.#stopAttachedStream();
    this.#stream = stream;
    if (stream.screenDrivers === 1) {
      this.#screenConnection = this.#phoneScreens?.connect({
        fence: stream.fence,
        emit: (event) => this.#sendScreenEvent(stream, event),
        ...(this.#hostTransport ? { hostTransport: this.#hostTransport } : {}),
      });
    }
    this.#computerUse?.negotiateLoginText(stream.loginText === 1);
    if (this.#computerUse && this.#mediaUplink) {
      this.#video = new MacWindowVideoRelay(
        this.#computerUse,
        this.#mediaUplink,
        (event) => this.#send(stream, event),
        {
          log: (event, fields) => this.#logger.info(event, fields),
          settled: this.#videoSettled,
        },
      );
      this.#mediaUplink.activate();
      this.#mediaUplink.requestTicket();
    }
    this.#detachComputerUseEvents = this.#computerUse?.onEvent((event) => {
      const { kind: _kind, ...helperEvent } = event;
      // WebSocket messages can arrive in one read. A non-user end must
      // not overtake the final receipt while its async handler is unwinding.
      const forward = async () => {
        if (event.event === "session.stopped" && event.params.reason !== "user") {
          const receipts = [...this.#inFlight.values()].flatMap(({ act }) =>
            act?.sessionId === event.params.sessionId ? [act.sent] : [],
          );
          if (receipts.length) await Promise.all(receipts);
        }
        if (stream !== this.#stream) return;
        await this.#send(stream, {
          event: helperEvent,
          type: "runner.integrations.computer-use-event",
        });
      };
      void forward().catch((error: unknown) => {
        this.#logger.error("Computer use event could not be sent", {
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    });
    if (stream.macSessionVersion === 1) {
      this.#detachMacSession = this.#computerUse?.onMacSessionChanged(() => {
        // Reuse the existing report only for live transitions. On disconnect
        // the grants listener invalidates credentials and refreshes all providers.
        if (this.#publishedStatus && this.#stream === stream && this.#computerUse?.macSession())
          void this.#publishStatus(stream, this.#publishedStatus).catch(() => undefined);
      });
    }
    this.#detachGrantEvents = this.#computerUse?.onGrantsChanged(() => {
      this.#invalidatePasswordStatus(stream);
      if (this.#grantFailureBackoffStep === 0) {
        this.#queueInspection(stream);
        return;
      }
      this.#scheduleGrantRetry(stream);
    });
    this.#detachPasswordEvents = this.#computerUse?.onPasswordEvent((event) => {
      if (stream.passwordSignIn === 2)
        void this.#send(stream, {
          type: "runner.integrations.password-sign-in-event",
          event,
        }).catch(() => undefined);
    });
    this.#localMcp?.attach((frame) => this.#send(stream, frame), this.#hostTransport, {
      files: this.#files,
      permissionRequired: () => this.#queueInspection(stream),
    });
    this.#inspection = Promise.resolve();
    this.#lastStatus = undefined;
    this.#queueInspection(stream);
    this.#statusTimer = setInterval(() => this.#queueInspection(stream), this.#statusIntervalMs);
    this.#statusTimer.unref();
  }

  detach(): void {
    this.#stopAttachedStream();
  }

  /** Asks the Home for a one-use ticket for this module's media uplink. */
  async requestMediaUplinkTicket(): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    await this.#send(stream, { type: "runner.integrations.media.uplink.request" });
  }

  async handleFrame(frame: Buffer, isBinary: boolean): Promise<void> {
    if (isBinary) throw new Error("The integrations module accepts JSON messages only");
    if (frame.byteLength > computerAppMaxFrameBytes) {
      throw new Error("Computer app control message exceeds its size limit");
    }
    const message = HostToIntegrationsModuleMessageSchema.parse(JSON.parse(frame.toString("utf8")));
    if (this.#stopped && !isPersonFrame(message)) {
      await this.#refuseStopped(message);
      return;
    }
    if (message.type === "host.integrations.device-drivers") {
      this.#replaceScreenAssignments(message);
      return;
    }
    if ("deviceId" in message && message.deviceId !== undefined) {
      await this.#handleScreenFrame({
        ...message,
        ...DeviceDriverTargetSchema.parse(messageTarget(message)),
      });
      return;
    }
    switch (message.type) {
      case "host.integrations.mac-owner.input-reset":
      case "host.integrations.mac-owner.input":
      case "host.integrations.display.resolve":
      case "host.integrations.media.start":
      case "host.integrations.media.demand":
      case "host.integrations.media.refresh":
      case "host.integrations.media.stop":
        this.#video?.handle(message);
        return;
      case "host.integrations.media.uplink":
        if (this.#video) void this.#mediaUplink?.connectWithTicket(message.ticket);
        return;
      // A Mac window's picture travels on the media uplink, never on display frames.
      case "host.integrations.display.start":
      case "host.integrations.display.demand":
      case "host.integrations.display.refresh":
      case "host.integrations.display.stop":
      case "host.integrations.display.input-reset":
      case "host.integrations.display.input":
        return;
      case "host.integrations.password-sign-in":
        void this.#passwordSignIn(message).catch(() => {
          this.#logger.error("Password sign-in response could not be sent");
        });
        return;
      case "host.integrations.invoke":
        await this.#registerInvoke(message);
        return;
      case "host.integrations.window-resolve":
      case "host.integrations.computer-app-windows":
        this.#registerComputerView(message);
        return;
      case "host.integrations.computer-view":
        this.#registerComputerView(message);
        return;
      case "host.integrations.computer-use":
        await this.#registerComputerUse(message);
        return;
      case "host.integrations.display.power":
      case "host.integrations.computer-use-stop-recorded":
        return;
      case "host.integrations.cancel":
        this.#inFlight
          .get(message.requestId)
          ?.abort.abort(new Error("Computer app call cancelled"));
        return;
      case "host.integrations.mcp.open":
        if (this.#localMcp)
          void this.#localMcp.open(message).catch(() => {
            this.#logger.error("An MCP session could not finish opening.");
          });
        else await this.#refuseMcp(message.sessionId);
        return;
      case "host.integrations.mcp.message":
        this.#localMcp?.message(message);
        return;
      case "host.integrations.plugin-data.remove":
        await this.#localMcp?.removePluginData(message.pluginId);
        return;
      case "host.integrations.mcp.close": {
        const stream = this.#stream;
        const error = await this.#localMcp?.close(message).then(
          () => null,
          () => ({
            code: "failed" as const,
            message: "The MCP session did not confirm it closed.",
          }),
        );
        if (stream)
          await this.#send(stream, {
            type: "runner.integrations.mcp.closed",
            sessionId: message.sessionId,
            confirmed: !error,
            error: error ?? null,
          });
        return;
      }
      case "host.auxiliary.challenge":
      case "host.auxiliary.welcome":
      case "host.auxiliary.rejected":
      case "host.auxiliary.lease-renewed":
        throw new Error("The integrations module received an out-of-sequence handshake message");
    }
  }

  async #refuseStopped(message: HostToIntegrationsModuleMessage): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    const detail = "Agents are stopped. Resume them to continue.";
    switch (message.type) {
      case "host.integrations.computer-use":
        await this.#sendComputerUseResult(
          stream,
          message.requestId,
          { code: "stopped-by-user", kind: "error", message: detail },
          message.operation,
          messageTarget(message),
        );
        break;
      case "host.integrations.invoke":
        await this.#sendResult(
          stream,
          message.requestId,
          { code: "failed", kind: "error", message: detail },
          null,
        );
        break;
      case "host.integrations.mcp.open":
        await this.#refuseMcp(message.sessionId, detail);
        break;
    }
  }

  #replaceScreenAssignments(message: HostIntegrationsDeviceDrivers): void {
    if (this.#stream?.screenDrivers !== 1 || !this.#screenConnection)
      throw new Error("Screen drivers were not negotiated on this stream");
    this.#assignments.clear();
    for (const driver of message.drivers) this.#assignments.set(driver.deviceId, driver);
    this.#standbyAssignments.clear();
    for (const driver of message.standby ?? [])
      this.#standbyAssignments.set(driver.deviceId, driver);
    for (const [key, work] of this.#screenInFlight) {
      if (
        work.target &&
        this.#assignments.get(work.target.deviceId)?.generation !== work.target.driverGeneration
      ) {
        this.#screenInFlight.delete(key);
        work.abort.abort(new Error("Screen driver assignment ended"));
      }
    }
    for (const key of this.#screenStatus.keys()) {
      if (
        !message.drivers.some(
          (driver) =>
            key ===
            screenTargetKey({ deviceId: driver.deviceId, driverGeneration: driver.generation }),
        )
      )
        this.#screenStatus.delete(key);
    }
    for (const key of this.#screenPresence.keys()) {
      if (
        !(message.standby ?? []).some(
          (driver) =>
            key ===
            screenTargetKey({ deviceId: driver.deviceId, driverGeneration: driver.generation }),
        )
      )
        this.#screenPresence.delete(key);
    }
    this.#screenConnection.replaceAssignments(
      message.drivers,
      message.retainedDeviceIds,
      message.standby,
      message.preserveWifiDeviceIds,
    );
  }

  #assigned(target: DeviceDriverTarget): boolean {
    return (
      this.#stream?.screenDrivers === 1 &&
      this.#screenConnection !== undefined &&
      this.#assignments.get(target.deviceId)?.generation === target.driverGeneration
    );
  }

  #standbyAssigned(target: DeviceDriverTarget): boolean {
    return (
      this.#stream?.screenDrivers === 1 &&
      this.#screenConnection !== undefined &&
      this.#standbyAssignments.get(target.deviceId)?.generation === target.driverGeneration
    );
  }

  async #sendScreenEvent(stream: RunnerModuleStream, event: PhoneScreenDriverEvent): Promise<void> {
    if (this.#stream !== stream) return;
    if (event.type === "runner.integrations.device-presence") {
      if (stream.screenDriverStandby !== 1 || !this.#standbyAssigned(event)) return;
      const key = screenTargetKey(event);
      const fingerprint = JSON.stringify(event);
      if (this.#screenPresence.get(key) === fingerprint) return;
      this.#screenPresence.set(key, fingerprint);
      await this.#send(stream, event);
      return;
    }
    if (event.type === "runner.integrations.device-probe-result") {
      if (
        stream.screenDriverStandby !== 1 ||
        (!this.#standbyAssigned(event) && !this.#assigned(event))
      )
        return;
      await this.#send(stream, event);
      return;
    }
    if (!this.#assigned(event)) return;
    if (event.type === "runner.integrations.device-status") {
      const outbound =
        stream.screenDriverStandby === 1
          ? event
          : (({ transport: _transport, identityHash: _identityHash, ...rest }) => rest)(event);
      const key = screenTargetKey(outbound);
      const fingerprint = JSON.stringify(outbound);
      if (this.#screenStatus.get(key) === fingerprint) return;
      this.#screenStatus.set(key, fingerprint);
      await this.#send(stream, outbound);
      return;
    }
    await this.#send(stream, event);
  }

  async #handleScreenFrame(
    message: Extract<
      HostToIntegrationsModuleMessage,
      { deviceId?: DeviceDriverTarget["deviceId"] | undefined }
    > &
      DeviceDriverTarget,
  ): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    const connection = this.#screenConnection;
    if (message.type === "host.integrations.device-probe") {
      if (!connection?.probe || (!this.#standbyAssigned(message) && !this.#assigned(message))) {
        await this.#send(stream, {
          ...messageTarget(message)!,
          type: "runner.integrations.device-probe-result",
          requestId: message.requestId,
          reachable: false,
          transport: null,
        });
        return;
      }
      connection.probe(message);
      return;
    }
    if (!connection || !this.#assigned(message)) {
      if (message.type === "host.integrations.computer-use")
        await this.#sendComputerUseResult(
          stream,
          message.requestId,
          {
            kind: "error",
            code: "unsupported",
            message: "That screen driver is not assigned on this stream.",
          },
          undefined,
          messageTarget(message),
        );
      else if (message.type === "host.integrations.computer-view")
        await this.#send(stream, {
          ...messageTarget(message),
          type: "runner.integrations.computer-view-result",
          requestId: message.requestId,
          result: {
            kind: "error",
            code: "stale-generation",
            message: "That screen driver is not assigned on this stream.",
          },
        });
      return;
    }
    switch (message.type) {
      case "host.integrations.computer-use":
        await this.#registerComputerUse(message);
        return;
      case "host.integrations.cancel":
        this.#screenInFlight
          .get(screenRequestKey(message, message.requestId))
          ?.abort.abort(new Error("Screen request cancelled"));
        connection.cancel(message);
        return;
      case "host.integrations.computer-use-stop-recorded":
        connection.stopRecorded(message);
        return;
      case "host.integrations.computer-view":
        this.#registerComputerView(message);
        return;
      case "host.integrations.media.start":
      case "host.integrations.media.demand":
      case "host.integrations.media.refresh":
      case "host.integrations.media.stop":
      case "host.integrations.media.uplink":
        return;
      default:
        connection.display(message);
    }
  }

  async #runScreenOperation(
    connection: PhoneScreenDriverConnection,
    message: HostIntegrationsComputerUse,
    signal: AbortSignal,
    receivedAt: number,
  ): Promise<ComputerAppValue> {
    const context = {
      ...DeviceDriverTargetSchema.parse(messageTarget(message)),
      requestId: message.requestId,
      sessionId: message.sessionId,
      runId: message.runId,
      access: message.access,
      threadTitle: message.threadTitle,
      deadline: receivedAt + message.timeoutMs,
      signal,
    };
    const operation = PhoneDisplayOperationSchema.parse(message.operation);
    let value: unknown;
    switch (operation) {
      case "observe":
        value = await connection.observe(
          context,
          PhoneDisplayDispatchObserveParamsSchema.parse(message.params),
        );
        break;
      case "act": {
        const params = IphoneScreenDispatchActParamsSchema.safeParse(message.params);
        if (!params.success)
          throw new ComputerUseBridgeError("failed", "The phone action parameters are invalid.");
        value = await connection.act(context, params.data);
        break;
      }
      case "close":
        value = await connection.close(
          context,
          PhoneDisplayCloseParamsSchema.parse(message.params),
        );
        break;
      case "installed_apps":
        value = await connection.installedApps(
          context,
          PhoneDisplayInstalledAppsParamsSchema.parse(message.params),
        );
        break;
    }
    return z.json().parse(getPhoneDisplayCodec("iphone-screen").decodeResult(operation, value));
  }

  async #passwordSignIn(message: HostIntegrationsPasswordSignIn): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    if (this.#inFlight.has(message.requestId)) return;
    const abort = new AbortController();
    this.#inFlight.set(message.requestId, { abort });
    try {
      const result =
        stream.passwordSignIn === 2 && this.#computerUse
          ? await this.#computerUse.passwordControl(
              message.command,
              Date.now() + message.timeoutMs,
              abort.signal,
            )
          : { type: "unavailable" as const };
      if (this.#stream === stream && !abort.signal.aborted)
        await this.#send(stream, {
          type: "runner.integrations.password-sign-in-result",
          requestId: message.requestId,
          result,
        });
    } finally {
      if (this.#inFlight.get(message.requestId)?.abort === abort)
        this.#inFlight.delete(message.requestId);
    }
  }

  #registerComputerView(
    message:
      | HostIntegrationsComputerView
      | HostIntegrationsComputerAppWindows
      | HostIntegrationsWindowResolve,
  ): void {
    const stream = this.#stream;
    const target = "deviceId" in message ? messageTarget(message) : undefined;
    const calls = target ? this.#screenInFlight : this.#inFlight;
    const key = target ? screenRequestKey(target, message.requestId) : message.requestId;
    if (!stream || calls.has(key)) return;
    const connection = target ? this.#screenConnection : undefined;
    const abort = new AbortController();
    calls.set(key, { abort, ...(target ? { target } : {}) });
    // Listing an app's windows only reads what is open — the helper never
    // starts an app or asks it for a window to list it — so a start page's
    // lists for every app never wait on, or are refused for, agent work.
    const occupies =
      message.type === "host.integrations.computer-view" && message.operation === "open";
    const admitted = !occupies || this.#executing < computerAppMaxConcurrentInvokes;
    const receivedAt = Date.now();
    if (admitted) {
      if (occupies) this.#executing++;
    }
    void (async () => {
      let result:
        | RunnerIntegrationsComputerViewResult["result"]
        | RunnerIntegrationsComputerAppWindowsResult["result"]
        | RunnerIntegrationsWindowResolved["result"];
      const timer = setTimeout(() => abort.abort(), message.timeoutMs);
      timer.unref();
      try {
        if (target) {
          if (!connection || message.type !== "host.integrations.computer-view")
            result = {
              kind: "error",
              code: "unsupported",
              message: "That screen view is not available.",
            };
          else
            result = !admitted
              ? { kind: "error", code: "unavailable", message: "That computer is busy." }
              : {
                  kind: "ok",
                  value: await connection.ownerView(
                    { ...message, ...target },
                    abort.signal,
                    receivedAt,
                  ),
                };
        } else if (!this.#computerUse)
          result = { kind: "error", code: "unsupported", message: computerUseUnsupportedSentence };
        else if (!admitted)
          result = { kind: "error", code: "unavailable", message: "That computer is busy." };
        else if (message.type === "host.integrations.window-resolve")
          result = {
            kind: "ok",
            value: await this.#computerUse.resolveTabWindow(message.target, {
              signal: abort.signal,
              deadline: receivedAt + message.timeoutMs,
            }),
          };
        else if (message.type === "host.integrations.computer-app-windows")
          result = {
            kind: "ok",
            value: await this.#computerUse.runViewWindows(message, abort.signal, receivedAt),
          };
        else
          result = {
            kind: "ok",
            value: await this.#computerUse.runView(message, abort.signal, receivedAt),
          };
      } catch (error) {
        const code =
          message.type !== "host.integrations.computer-view"
            ? error instanceof ComputerUseBridgeError
              ? error.code
              : "failed"
            : error instanceof ComputerUseBridgeError && error.code === "unsupported"
              ? "unsupported"
              : error instanceof ComputerUseBridgeError && error.code === "no-session"
                ? "ended"
                : error instanceof ComputerUseBridgeError && error.code === "permission-required"
                  ? "permission-required"
                  : "unavailable";
        result = {
          kind: "error",
          code,
          message:
            error instanceof Error ? error.message.slice(0, 1000) : computerUseFailureSentence,
        };
      } finally {
        clearTimeout(timer);
        if (admitted) {
          if (occupies) this.#executing--;
        }
      }
      if (calls.get(key)?.abort !== abort || this.#stream !== stream) return;
      calls.delete(key);
      const response = { ...stream.fence, ...target, requestId: message.requestId, result };
      if (message.type === "host.integrations.window-resolve")
        await this.#send(
          stream,
          RunnerIntegrationsWindowResolvedSchema.parse({
            ...response,
            type: "runner.integrations.window-resolved",
          }),
        );
      else if (message.type === "host.integrations.computer-app-windows")
        await this.#send(
          stream,
          RunnerIntegrationsComputerAppWindowsResultSchema.parse({
            ...response,
            type: "runner.integrations.computer-app-windows-result",
          }),
        );
      else
        await this.#send(
          stream,
          RunnerIntegrationsComputerViewResultSchema.parse({
            ...response,
            type: "runner.integrations.computer-view-result",
          }),
        );
    })().catch((error: unknown) =>
      this.#logger.error("Owner view result could not be sent", { reason: String(error) }),
    );
  }

  /**
   * Hands an approval frame to desktop main, which shows and answers it. It
   * is not awaited: the Host is owed nothing for it, and a desktop that is not
   * there asks for the whole list again when it connects.
   */

  async #registerInvoke(message: HostIntegrationsInvoke): Promise<void> {
    const stream = this.#stream;
    if (!stream) throw new Error("The integrations module stream is detached");
    if (this.#inFlight.has(message.requestId)) {
      this.#logger.info("Ignoring a duplicate computer app request", {
        requestId: message.requestId,
      });
      return;
    }
    const provider = this.#providersByDefinitionId.get(message.definitionId);
    const definition = getDeviceDefinition(message.definitionId);
    if (!provider || !definition || !isComputerAppDefinition(definition)) {
      await this.#sendResult(
        stream,
        message.requestId,
        unsupported("This app is not available here."),
        null,
      );
      return;
    }
    const operation = definition.config.operations.find(({ name }) => name === message.operation);
    if (!operation) {
      await this.#sendResult(
        stream,
        message.requestId,
        unsupported("This operation is not supported."),
        null,
      );
      return;
    }
    if (message.contract !== computerAppOperationContract(operation)) {
      await this.#sendResult(
        stream,
        message.requestId,
        unsupported("This operation comes from a different Opensteer version."),
        null,
      );
      return;
    }
    if (operation.effect === "write" && message.access === "read") {
      await this.#sendResult(
        stream,
        message.requestId,
        {
          code: "failed",
          kind: "error",
          message: "This app is read only.",
        },
        null,
      );
      return;
    }
    if (validateJsonSchema(operation.inputSchema, message.arguments).length > 0) {
      await this.#sendResult(
        stream,
        message.requestId,
        {
          code: "invalid-arguments",
          kind: "error",
          message: "The arguments do not match this operation.",
        },
        null,
      );
      return;
    }
    if (this.#executing >= computerAppMaxConcurrentInvokes) {
      await this.#sendResult(
        stream,
        message.requestId,
        {
          code: "busy",
          kind: "error",
          message: "This app is busy with other requests.",
        },
        null,
      );
      return;
    }

    const abort = new AbortController();
    this.#inFlight.set(message.requestId, { abort });
    void this.#runInvoke(stream, provider, operation, message, abort).catch((error: unknown) => {
      this.#logger.error("Computer app result could not be sent", {
        reason: error instanceof Error ? error.message : String(error),
        requestId: message.requestId,
      });
    });
  }

  async #runInvoke(
    stream: RunnerModuleStream,
    provider: ComputerAppProvider,
    operation: ComputerAppOperation,
    message: HostIntegrationsInvoke,
    abort: AbortController,
  ): Promise<void> {
    const deadline = setTimeout(
      () => abort.abort(new Error("Computer app call timed out")),
      message.timeoutMs,
    );
    deadline.unref();
    // The work and the answer are held apart from here on. The race below
    // decides the answer, which is sent exactly once and at once; the slot this
    // call occupies belongs to `work`, and is given back only when the provider
    // itself is done — see `#executing`.
    this.#executing += 1;
    const releaseSlot = (): void => {
      this.#executing -= 1;
    };
    const invocation: ComputerAppInvocation = {
      access: message.access,
      contract: message.contract,
      deadline: Date.now() + message.timeoutMs,
      effect: operation.effect,
    };
    const invoke = (
      args: HostIntegrationsInvoke["arguments"],
      signal: AbortSignal,
      invocation: ComputerAppInvocation,
    ) => provider.invoke(message.operation, args, signal, invocation);
    const movesFiles =
      operation.files &&
      (operation.files === "export" ||
        message.files !== undefined ||
        (Array.isArray(message.arguments.files) && message.arguments.files.length > 0));
    const work = movesFiles
      ? this.#files
        ? this.#files.invoke(message, operation.files!, invocation, abort.signal, invoke)
        : Promise.reject(
            new ComputerAppError("unsupported", "File movement needs an updated Runner."),
          )
      : invokeProvider(provider, message, abort.signal, invocation);
    void work.then(releaseSlot, releaseSlot);
    let result: Result;
    try {
      const value = await Promise.race([work, rejectedWhenAborted(abort.signal)]);
      result = { kind: "ok", value };
    } catch (error) {
      result = this.#invokeError(error, operation.effect, abort.signal.aborted);
    } finally {
      clearTimeout(deadline);
    }

    const active = this.#inFlight.get(message.requestId);
    if (active?.abort !== abort) return;
    this.#inFlight.delete(message.requestId);
    await this.#sendResult(stream, message.requestId, result, operation.effect);
    if (result.kind === "error" && result.code === "permission-required") {
      this.#queueInspection(stream);
    }
  }

  #invokeError(error: unknown, effect: ComputerAppOperation["effect"], aborted: boolean): Result {
    if (aborted) {
      return effect === "write"
        ? writeMayHaveHappened
        : { code: "failed", kind: "error", message: "Timed out." };
    }
    if (error instanceof ComputerAppError) {
      return {
        code: error.code,
        kind: "error",
        message: boundedMessage(error.message),
      };
    }
    this.#logger.error("Computer app provider failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return effect === "write"
      ? writeMayHaveHappened
      : { code: "failed", kind: "error", message: providerFailureSentence };
  }

  /**
   * One computer-use frame, which shares everything an invoke has — this
   * stream's fence, the concurrency bound, cancellation by request id — and
   * differs only in where it goes and what it may answer.
   */
  async #registerComputerUse(message: HostIntegrationsComputerUse): Promise<void> {
    // The Host's deadline counts from here: every hop after this one is given
    // what is left of it.
    const receivedAt = Date.now();
    const stream = this.#stream;
    if (!stream) throw new Error("The integrations module stream is detached");
    const target = messageTarget(message);
    const calls = target ? this.#screenInFlight : this.#inFlight;
    const key = target ? screenRequestKey(target, message.requestId) : message.requestId;
    if (calls.has(key)) {
      this.#logger.info("Ignoring a duplicate computer use request", {
        requestId: message.requestId,
      });
      return;
    }
    const connection = target ? this.#screenConnection : undefined;
    const computerUse = target
      ? connection
        ? {
            run: (frame: HostIntegrationsComputerUse, signal: AbortSignal, receivedAt: number) =>
              this.#runScreenOperation(connection, frame, signal, receivedAt),
          }
        : undefined
      : this.#computerUse;
    if (!computerUse) {
      await this.#sendComputerUseResult(
        stream,
        message.requestId,
        {
          code: "unsupported",
          kind: "error",
          message: computerUseUnsupportedSentence,
        },
        undefined,
        target,
      );
      return;
    }
    if (occupiesSlot(message.operation) && this.#executing >= computerAppMaxConcurrentInvokes) {
      await this.#sendComputerUseResult(
        stream,
        message.requestId,
        {
          code: "failed",
          kind: "error",
          message: target
            ? "The screen driver is at its computer-use capacity."
            : computerUseCapacitySentence,
        },
        undefined,
        target,
      );
      return;
    }
    const abort = new AbortController();
    const invoke: InFlightInvoke = { abort, ...(target ? { target } : {}) };
    calls.set(key, invoke);
    const sent = this.#runComputerUse(stream, computerUse, message, abort, receivedAt).catch(
      (error: unknown) => {
        this.#logger.error("Computer use result could not be sent", {
          reason: error instanceof Error ? error.message : String(error),
          requestId: message.requestId,
        });
      },
    );
    if (!target && message.operation === "act") invoke.act = { sessionId: message.sessionId, sent };
  }

  async #runComputerUse(
    stream: RunnerModuleStream,
    computerUse: Pick<ComputerUseHandler, "run">,
    message: HostIntegrationsComputerUse,
    abort: AbortController,
    receivedAt: number,
  ): Promise<void> {
    // No timer here: the deadline travels with the call, every hop answers by
    // it, and the bridge client gives up on a call that outlives it. A timer
    // of this module's own would answer before the Mac could say what it did.
    // The slot belongs to the work, exactly as it does for an invoke: the
    // helper finishes the batch it started whatever this end decides, so a
    // cancelled `act` must not free a slot for a second batch in the same app.
    const target = messageTarget(message);
    const calls = target ? this.#screenInFlight : this.#inFlight;
    const key = target ? screenRequestKey(target, message.requestId) : message.requestId;
    const slot = occupiesSlot(message.operation);
    if (slot) this.#executing += 1;
    const releaseSlot = (): void => {
      if (slot) this.#executing -= 1;
    };
    const work = computerUse.run(message, abort.signal, receivedAt);
    void work.then(releaseSlot, releaseSlot);
    let result: ComputerUseResult;
    try {
      const value = await Promise.race([work, rejectedWhenAborted(abort.signal)]);
      result = { kind: "ok", value };
    } catch (error) {
      result = this.#computerUseError(
        error,
        message.operation,
        abort.signal.aborted,
        target !== undefined,
      );
    }

    const active = calls.get(key);
    if (active?.abort !== abort) return;
    if (abort.signal.aborted && message.operation === "act" && result.kind === "error") {
      await this.#sendComputerUseResult(
        stream,
        message.requestId,
        result,
        message.operation,
        target,
      );
      // Written native actions still own their slot. Forward their final
      // receipt on this exact stream for the Host's audit collector only.
      try {
        const value = await work;
        if (calls.get(key)?.abort === abort)
          await this.#sendComputerUseResult(
            stream,
            message.requestId,
            { kind: "ok", value },
            message.operation,
            target,
          );
      } catch {
        // The cancellation acknowledgement already reported the unknown outcome.
      } finally {
        if (calls.get(key)?.abort === abort) calls.delete(key);
      }
      return;
    }
    calls.delete(key);
    await this.#sendComputerUseResult(stream, message.requestId, result, message.operation, target);
    if (result.kind === "error" && result.code === "permission-required") {
      this.#queueInspection(stream);
    }
  }

  #computerUseError(
    error: unknown,
    operation: HostIntegrationsComputerUse["operation"],
    aborted: boolean,
    screen = false,
  ): ComputerUseResult {
    if (aborted) {
      // `act` is the one operation that changes the app, and the helper does
      // not stop mid-batch for this end, so a cancelled one may already have
      // happened. It is never retried on that answer.
      return operation === "act"
        ? {
            code: "outcome-unknown",
            kind: "error",
            message: "The actions may already have taken effect.",
          }
        : { code: "failed", kind: "error", message: "The request was cancelled." };
    }
    if (error instanceof ComputerUseBridgeError) {
      return { code: error.code, kind: "error", message: boundedSentence(error.message) };
    }
    if (screen)
      return operation === "act"
        ? {
            code: "outcome-unknown",
            kind: "error",
            message: "The actions may already have taken effect.",
          }
        : { code: "failed", kind: "error", message: "The phone could not complete this request." };
    this.#logger.error("Computer use failed", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return { code: "failed", kind: "error", message: computerUseFailureSentence };
  }

  /**
   * One inspection waiting its turn answers every request to look again made
   * before it starts, so a burst of them — refusals, the person coming back
   * to the desktop — reads each app once.
   */
  #queueInspection(stream: RunnerModuleStream): void {
    if (this.#inspectionWaiting === stream) return;
    this.#inspectionWaiting = stream;
    this.#inspection = this.#inspection
      .then(() => {
        if (this.#inspectionWaiting === stream) this.#inspectionWaiting = undefined;
        return this.#inspect(stream);
      })
      .catch((error: unknown) => {
        this.#logger.error("Computer app inspection failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
      });
  }

  #lookAgainSoon(stream: RunnerModuleStream): void {
    if (this.#pendingTimer) return;
    this.#pendingTimer = setTimeout(() => {
      this.#pendingTimer = undefined;
      if (this.#stream === stream) this.#queueInspection(stream);
    }, ownerViewPendingRetryMs);
    this.#pendingTimer.unref();
  }

  #scheduleGrantRetry(stream: RunnerModuleStream): void {
    if (this.#grantRetryTimer) return;
    const delays = [250, 1_000, 2_000, 5_000, 10_000, 30_000] as const;
    const delayMs =
      delays[Math.min(this.#grantFailureBackoffStep - 1, delays.length - 1)] ?? delays[0];
    this.#grantRetryTimer = setTimeout(() => {
      this.#grantRetryTimer = undefined;
      if (this.#stream === stream) this.#queueInspection(stream);
    }, delayMs);
    this.#grantRetryTimer.unref();
  }

  #invalidatePasswordStatus(stream: RunnerModuleStream): void {
    const current = this.#publishedStatus;
    if (!current || (!current.loginText && !current.passwordSignIn)) return;
    const { loginText: _loginText, passwordSignIn: _passwordSignIn, ...base } = current;
    const capabilities = this.#computerUse?.passwordsSnapshot();
    const status: IntegrationsStatus = {
      ...base,
      ...(stream.passwordSignIn === 2 && capabilities?.authority === 2
        ? { passwordSignIn: 2 }
        : {}),
    };
    this.#publishedStatus = status;
    this.#lastStatus = undefined;
    void this.#send(stream, status).catch(() => undefined);
  }

  async #inspect(stream: RunnerModuleStream): Promise<void> {
    if (this.#stream !== stream) return;
    const apps = await Promise.all(
      this.#providers.map(async (provider) => {
        let operations: readonly ComputerAppOperationInspection[];
        try {
          operations = await provider.inspect();
        } catch (error) {
          this.#logger.error("Computer app provider could not be inspected", {
            definitionId: provider.definitionId,
            reason: error instanceof Error ? error.message : String(error),
          });
          const definition = getDeviceDefinition(provider.definitionId);
          operations =
            definition && isComputerAppDefinition(definition)
              ? definition.config.operations.map((operation) => ({
                  detail: "This app could not be inspected.",
                  operation: operation.name,
                  remedy: null,
                  state: "unavailable" as const,
                }))
              : [];
        }
        // A Windows or Linux driver's session and input seat ride on the desktop entry.
        const driver =
          provider.definitionId === "macos-app" && provider.platforms.includes("win32")
            ? this.#computerUse?.driver()
            : undefined;
        return {
          definitionId: provider.definitionId,
          operations: [...operations],
          ...(driver ? { desktopSession: driver.session } : {}),
          ...(driver?.seat ? { inputSeat: driver.seat } : {}),
          ...(driver ? { desktopCapabilities: desktopCapabilitySummary(driver.capabilities) } : {}),
        };
      }),
    );
    if (this.#stream !== stream) return;
    const capabilities =
      this.#computerUse && (stream.loginText === 1 || stream.passwordSignIn === 2)
        ? await this.#computerUse.passwordsCapabilities()
        : undefined;
    const passwords = {
      ...(stream.loginText === 1 && capabilities?.receiver
        ? { loginText: capabilities.receiver }
        : {}),
      ...(stream.passwordSignIn === 2 && capabilities?.authority === 2
        ? { passwordSignIn: 2 as const }
        : {}),
    };
    // After an app start the helper can take longer to launch than one readiness
    // probe waits. Until it answers, owner view is not known: the status says so,
    // and the next look comes soon rather than at the next interval.
    const ownerViewPending = this.#computerUse ? !this.#computerUse.ownerViewKnown() : false;
    const ownerViewVersion = ownerViewPending ? undefined : this.#computerUse?.ownerViewVersion();
    if (this.#stream !== stream) return;
    const portableUnready =
      this.#computerUse !== undefined &&
      stream.computerUseDriver === 12 &&
      (this.#computerUse.driver() === undefined || this.#computerUse.readinessProbeFailed());
    if (portableUnready) {
      this.#grantFailureBackoffStep = Math.min(this.#grantFailureBackoffStep + 1, 6);
    } else {
      this.#grantFailureBackoffStep = 0;
      if (this.#grantRetryTimer) {
        clearTimeout(this.#grantRetryTimer);
        this.#grantRetryTimer = undefined;
      }
    }
    if (ownerViewPending) this.#lookAgainSoon(stream);
    await this.#publishStatus(stream, {
      apps,
      ...passwords,
      ...(ownerViewVersion === undefined ? {} : { ownerViewVersion }),
      ...(ownerViewPending ? { ownerViewPending: true as const } : {}),
      // Desktop bundles this Runner with a helper that speaks the capture
      // method, and replaces any older helper before a session can open. A
      // Windows or Linux driver has no owner views: it streams when its media
      // pipe does, which its description's capture video says.
      ...(this.#computerUse
        ? { displayAvailable: ownerViewVersion === 3 || this.#windowVideo?.() === true }
        : {}),
      type: "runner.integrations.status",
    });
  }

  async #publishStatus(stream: RunnerModuleStream, report: IntegrationsStatus): Promise<void> {
    // Read at publication time. A slow inspection must never restore an old session.
    const session = stream.macSessionVersion === 1 ? this.#computerUse?.macSession() : undefined;
    const status: IntegrationsStatus = {
      ...report,
      apps: report.apps.map((entry) => {
        // Driver-protocol-12 fields reach only a Host whose welcome accepted them; an
        // older Host reads its strict status without them, through the legacy remedy.
        const app = stream.computerUseDriver === 12 ? entry : withoutDriverStatus(entry);
        if (app.definitionId !== "macos-app" || app.macSession === session) return app;
        const { macSession: _old, ...base } = app;
        return session ? { ...base, macSession: session } : base;
      }),
    };
    const fingerprint = JSON.stringify(status);
    if (fingerprint === this.#lastStatus) return;
    // Reserve before sending so an unlock racing a pending lock is not deduplicated.
    this.#lastStatus = fingerprint;
    this.#publishedStatus = status;
    try {
      await this.#send(stream, status);
    } catch (error) {
      if (this.#publishedStatus === status) this.#lastStatus = undefined;
      throw error;
    }
  }

  /**
   * `ran` is the effect of the operation the provider ran, or null for a
   * refusal made before any provider was touched.
   */
  async #sendResult(
    stream: RunnerModuleStream,
    requestId: HostIntegrationsInvoke["requestId"],
    result: Result,
    ran: ComputerAppOperation["effect"] | null,
  ): Promise<void> {
    if (this.#stream !== stream) return;
    const event = { requestId, result, type: "runner.integrations.result" } as const;
    // The event schema's own refinement measures the serialised frame against
    // `computerAppMaxFrameBytes`, so one parse answers both questions a result
    // raises: is it a frame this module may send, and does it fit. A read too
    // large for either is the same thing to the agent — ask for less. A write
    // that ran has happened however large its answer was.
    const fits = IntegrationsModuleEventSchema.safeParse({
      ...stream.fence,
      module: "integrations",
      ...event,
    }).success;
    await this.#send(
      stream,
      fits
        ? event
        : {
            requestId,
            result:
              ran === "write"
                ? writeMayHaveHappened
                : { code: "failed", kind: "error", message: "Narrow the request." },
            type: "runner.integrations.result",
          },
    );
  }

  async #sendComputerUseResult(
    stream: RunnerModuleStream,
    requestId: HostIntegrationsComputerUse["requestId"],
    result: ComputerUseResult,
    operation?: HostIntegrationsComputerUse["operation"],
    target?: DeviceDriverTarget,
  ): Promise<void> {
    if (this.#stream !== stream) return;
    const event = {
      ...target,
      requestId,
      result,
      type: "runner.integrations.computer-use-result",
    } as const;
    const fits = IntegrationsModuleEventSchema.safeParse({
      ...stream.fence,
      module: "integrations",
      ...event,
    }).success;
    await this.#send(
      stream,
      fits
        ? event
        : {
            ...target,
            requestId,
            result:
              operation === "act"
                ? {
                    code: "outcome-unknown",
                    kind: "error",
                    // The Host adds what an unconfirmed act means and what to do next.
                    message: "The observation after these actions was too large to return.",
                  }
                : {
                    code: "failed",
                    kind: "error",
                    message:
                      operation === "observe"
                        ? oversizedObservationSentence
                        : oversizedAnswerSentence,
                  },
            type: "runner.integrations.computer-use-result",
          },
    );
  }

  /** This Runner was not prepared with a local MCP executor. */
  async #refuseMcp(
    sessionId: string,
    message = "The selected computer does not offer an MCP executor.",
  ): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    await this.#send(stream, {
      confirmed: true,
      error: {
        code: "failed",
        message,
      },
      sessionId,
      type: "runner.integrations.mcp.closed",
    });
  }

  /**
   * Kept for 0.1.808: set from each connection's challenge, before its module stream opens. A
   * 0.1.808 Home's strict schema refuses `confirmed` and closes the integrations stream on it.
   */
  hostReadsMcpConfirmed(reads: boolean): void {
    this.#hostReadsMcpConfirmed = reads;
  }

  async #send(stream: RunnerModuleStream, event: OutboundEvent): Promise<void> {
    if (this.#stream !== stream) return;
    const message = IntegrationsModuleEventSchema.parse({
      ...stream.fence,
      module: "integrations",
      ...event,
    });
    // Kept for 0.1.808: a 0.1.808 Home reads the close without `confirmed`. Removal order: this
    // gate goes first, once no supported Home is a 0.1.808 one; the Home's `mcpClosedConfirmed`
    // advert (`runner-authenticator.ts`) goes only after no supported Runner keeps this gate.
    if (message.type === "runner.integrations.mcp.closed" && !this.#hostReadsMcpConfirmed) {
      const { confirmed: _confirmed, ...released } = message;
      await stream.send(JSON.stringify(released), false);
      return;
    }
    await stream.send(JSON.stringify(message), false);
  }

  #stopAttachedStream(): void {
    this.#assignments.clear();
    this.#standbyAssignments.clear();
    this.#screenStatus.clear();
    this.#screenPresence.clear();
    for (const work of this.#screenInFlight.values())
      work.abort.abort(new Error("Screen stream detached"));
    this.#screenInFlight.clear();
    this.#screenConnection?.detach();
    this.#screenConnection = undefined;
    this.#mediaUplink?.deactivate();
    if (this.#video) this.#videoSettled = this.#video.close();
    this.#video = undefined;
    this.#detachComputerUseEvents?.();
    this.#detachComputerUseEvents = undefined;
    this.#detachPasswordEvents?.();
    this.#detachPasswordEvents = undefined;
    this.#detachMacSession?.();
    this.#detachMacSession = undefined;
    this.#detachGrantEvents?.();
    this.#detachGrantEvents = undefined;
    this.#localMcp?.detach();
    if (this.#statusTimer) clearInterval(this.#statusTimer);
    this.#statusTimer = undefined;
    if (this.#pendingTimer) clearTimeout(this.#pendingTimer);
    this.#pendingTimer = undefined;
    if (this.#grantRetryTimer) clearTimeout(this.#grantRetryTimer);
    this.#grantRetryTimer = undefined;
    this.#grantFailureBackoffStep = 0;
    this.#stream = undefined;
    this.#lastStatus = undefined;
    this.#publishedStatus = undefined;
    for (const invoke of this.#inFlight.values()) {
      invoke.abort.abort(new Error("Computer app module detached"));
    }
    // The requests are gone; the work they started may not be. `#executing` is
    // deliberately left alone, so the next stream on this handler sees the
    // slots a provider that ignored its abort is still occupying.
    this.#inFlight.clear();
    // The socket owns even opens that have not answered yet. Ending it fences
    // that whole lifetime before a replacement stream can start work.
    this.#computerUse?.releaseSessions();
  }
}

/**
 * Starts the provider's work as a promise, so a provider that throws before its
 * first `await` still holds — and then releases — the slot it was given.
 */
async function invokeProvider(
  provider: ComputerAppProvider,
  message: HostIntegrationsInvoke,
  signal: AbortSignal,
  invocation: ComputerAppInvocation,
): Promise<ComputerAppValue> {
  return await provider.invoke(message.operation, message.arguments, signal, invocation);
}

/**
 * Whether a computer-use operation counts against the concurrency bound.
 *
 * `close` gives a Mac back; refusing it because the Mac is busy would keep a
 * session open for no gain.
 */
function occupiesSlot(operation: HostIntegrationsComputerUse["operation"]): boolean {
  return operation !== "close";
}

function unsupported(message: string): Result {
  return { code: "unsupported", kind: "error", message };
}

function boundedMessage(message: string): string {
  const trimmed = message.trim();
  return (trimmed || providerFailureSentence).slice(0, computerAppMessageMaxLength);
}

/**
 * A Mac's own sentence, passed through inside the bound its schema states
 * rather than replaced: `busy` saying another task holds the app, and
 * `app-not-allowed` naming why, are the whole value of those refusals.
 */
function boundedSentence(message: string): string {
  const trimmed = message.trim();
  return (trimmed || computerUseFailureSentence).slice(0, computerUseMessageMaxLength);
}

function rejectedWhenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function messageTarget(message: {
  deviceId?: DeviceDriverTarget["deviceId"] | undefined;
  driverGeneration?: number | undefined;
}): DeviceDriverTarget | undefined {
  return message.deviceId === undefined || message.driverGeneration === undefined
    ? undefined
    : {
        deviceId: message.deviceId,
        driverGeneration: message.driverGeneration,
      };
}
function screenTargetKey(target: DeviceDriverTarget): string {
  return JSON.stringify([target.deviceId, target.driverGeneration]);
}
function screenRequestKey(target: DeviceDriverTarget, requestId: string): string {
  return JSON.stringify([target.deviceId, target.driverGeneration, requestId]);
}

function isPersonFrame(message: HostToIntegrationsModuleMessage): boolean {
  switch (message.type) {
    case "host.integrations.display.start":
    case "host.integrations.display.demand":
    case "host.integrations.media.start":
    case "host.integrations.media.demand":
      return message.sources.every((source) => source.kind === "owner-view");
    case "host.integrations.display.input":
    case "host.integrations.display.input-reset":
      return message.source?.kind === "owner-view";
    case "host.integrations.device-drivers":
    case "host.integrations.computer-view":
    case "host.integrations.computer-app-windows":
    case "host.integrations.window-resolve":
    case "host.integrations.mac-owner.input":
    case "host.integrations.mac-owner.input-reset":
    case "host.integrations.display.resolve":
    case "host.integrations.display.refresh":
    case "host.integrations.display.stop":
    case "host.integrations.media.refresh":
    case "host.integrations.media.stop":
    case "host.integrations.media.uplink":
    case "host.integrations.password-sign-in":
    case "host.integrations.cancel":
    case "host.integrations.mcp.close":
      return true;
    default:
      return false;
  }
}

/** A status entry as a Host before driver protocol 12 reads it. */
function withoutDriverStatus<T extends IntegrationsStatus["apps"][number]>(entry: T): T {
  if (
    entry.desktopSession === undefined &&
    entry.inputSeat === undefined &&
    entry.desktopCapabilities === undefined &&
    entry.operations.every(({ remedyCode }) => remedyCode === undefined)
  )
    return entry;
  const {
    desktopSession: _session,
    inputSeat: _seat,
    desktopCapabilities: _capabilities,
    ...rest
  } = entry;
  return {
    ...rest,
    operations: entry.operations.map(({ remedyCode: _code, ...operation }) => operation),
  } as T;
}
