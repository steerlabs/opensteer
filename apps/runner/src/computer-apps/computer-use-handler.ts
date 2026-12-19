import type {
  IphoneRunnerMethod,
  IphoneRunnerParams,
  IphoneRunnerResult,
  IphoneRunnerEvent,
} from "@opensteer/protocol/iphone-bridge";
import { ComputerAppIdentitySchema, WindowIdSchema } from "@opensteer/core";
import { WebSocket } from "ws";
import type { RunId } from "@opensteer/core";
import {
  type MacSessionState,
  macWindowVideoParams,
  displayMaxEnvelopeBytes,
  computerUseBridgePasswordsResults,
  ComputerUseBridgeDataStatusResultSchema,
  ComputerUseBridgePermissionsResultSchema,
  type ComputerUseBridgeDriver,
  type PasswordSignInAuthorityCommand,
  type PasswordSignInAuthorityEvent,
  type LoginReceiverKey,
  ComputerViewNativeResultSchema,
  macOwnerViewVersion,
  computerUseUpdateSentence,
  type ComputerViewNativeResult,
  type HostIntegrationsComputerView,
  ComputerUseDispatchActParamsSchema,
  ComputerUseWindowsParamsSchema,
  ComputerUseBindParamsSchema,
  type HostIntegrationsComputerAppWindows,
  ComputerUseDispatchObserveParamsSchema,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseResolveAppParamsSchema,
  appleDataHelperResults,
  computerUseHelperResults,
  type AppleDataPluginsMcpParams,
  computerUseRequestMayHaveEffect,
  type ComputerUseBridgeEvent,
  type ComputerUseBridgeMethod as AllComputerUseBridgeMethods,
  type ComputerUseDataGrants,
  type ComputerUseIMessageAccountResultSchema,
  type ComputerUseIMessagePollParamsSchema,
  type ComputerUseIMessagePollResult,
  type ComputerUseIMessageSendParamsSchema,
  type ComputerUseIMessageSendResultSchema,
  type ComputerUsePermissions,
  type ComputerUseSessionApp,
  type ComputerUseSessionId,
  type HostIntegrationsComputerUse,
  type PermissionRemedy,
} from "@opensteer/protocol";
import { z } from "zod";
import {
  ComputerUseBridgeClient,
  ComputerUseBridgeDeadlineError,
  ComputerUseBridgeError,
  type ComputerUseBridgeRequestOptions,
} from "./computer-use-bridge-client.js";
import type { ComputerAppValue } from "./provider.js";

type ComputerUseBridgeMethod = Exclude<AllComputerUseBridgeMethods, IphoneRunnerMethod>;

/** How long a status probe may take before this Mac counts as unreachable. */
export const computerUsePermissionsTimeoutMs = 5_000;
/** Coalesce readiness inspections without separating grants from their negotiated capability. */
const computerUsePermissionsCacheMs = 5_000;
/** How long ending one session may take; the helper closes outside its work queue. */
const sessionCloseTimeoutMs = 10_000;
/**
 * What a caller is told when the Mac answers something this build cannot read.
 * It never names the schema: the model can only observe again either way.
 */
const unexpectedAnswerSentence = "The Mac returned an unexpected answer.";
const stoppedByUserSentence = "The person stopped this session.";
/** Stopped sessions remembered, which is far more than one Mac can produce. */
const rememberedStoppedSessions = 64;
/** How long desktop main may take to acknowledge an approval frame it relays. */
/**
 * Each bridge method's answer schema. The approval methods are desktop main's
 * own rather than the helper's, so they are the entries the helper's table
 * does not have; main acknowledges each at once.
 */
/** Reading `chat.db` and asking Messages its account are quick; a send waits on Messages. */
const imessageReadTimeoutMs = 15_000;
const imessageSendTimeoutMs = 45_000;

const bridgeResults = {
  ...computerUseHelperResults,
  ...appleDataHelperResults,
  // The bridge's own answer: a desktop with a v12 driver names it to a Runner that opted in.
  "permissions.get": ComputerUseBridgePermissionsResultSchema,
  "data.status": ComputerUseBridgeDataStatusResultSchema,
  ...computerUseBridgePasswordsResults,
} satisfies Readonly<Record<ComputerUseBridgeMethod, z.ZodType>>;

type ComputerUseReadiness = z.infer<(typeof bridgeResults)["permissions.get"]>;
type ReadinessChange = "readiness-changed" | "readiness-unknown";

/** A helper session event, which the Host hears as a computer-use event. */
export type ComputerUseSessionEvent = Extract<ComputerUseBridgeEvent, { event: "session.stopped" }>;

/** What desktop main says about approvals, which this Runner relays to its Host. */

/**
 * One Mac's computer use, as the `integrations` module handler sees it.
 *
 * It owns the bridge client and the only state this side keeps: which sessions
 * it has opened. Opening is bookkeeping — the session's id and the Thread's
 * title — and happens once per session; every observe and act then carries the
 * app and the access the Host resolved for that call, which the helper
 * enforces on the call itself.
 *
 * Every call carries the Host's deadline, less the time already spent here.
 * A call this end stops waiting for ends its own session and nothing else: the
 * bridge is every Run's on this Runner.
 *
 * Nothing here is durable. A session is forgotten when the Host closes it, when
 * the person stops it, when a call on it runs past its deadline, and when the
 * bridge drops — the desktop closes the helper's side then, so remembering it
 * would make the next `observe` ask a session that no longer exists.
 */
export class ComputerUseHandler {
  readonly #client: ComputerUseBridgeClient;
  readonly #bridge: { readonly token: string; readonly url: URL };
  readonly #videoListeners = new Set<
    (
      event: Extract<
        ComputerUseBridgeEvent,
        {
          event:
            | "display.state"
            | "display.source-ended"
            | "display.source-changed"
            | "display.owner-input";
        }
      >,
    ) => void
  >();
  readonly #sessions = new Map<ComputerUseSessionId, SessionState>();
  readonly #listeners = new Set<(event: ComputerUseSessionEvent) => void>();
  readonly #iphoneEvents = new Set<(event: IphoneRunnerEvent) => void>();
  readonly #iphoneConnections = new Set<(state: "connected" | "lost") => void>();

  readonly #passwordListeners = new Set<(event: PasswordSignInAuthorityEvent) => void>();
  #loginTextNegotiated = false;
  #passwordCapabilities: {
    authority: 2 | null;
    receiver: LoginReceiverKey | null;
  } = { authority: null, receiver: null };
  #macSession: MacSessionState | undefined;
  readonly #sessionListeners = new Set<() => void>();
  readonly #grantListeners = new Set<() => void>();
  #lastDataGrants: ComputerUseDataGrants | undefined;
  readonly #readinessListeners = new Set<(reason: ReadinessChange) => void>();
  readonly #driverListeners = new Set<() => void>();
  /** The driver capabilities last announced, so each description is announced once. */
  #describedDriver: string | undefined;
  readonly #pluginListeners = new Set<() => void>();
  /** What the desktop last said of `plugins.mcp`; an older desktop says nothing. */
  #servesPlugins = false;
  /** Bumped when this end lets the bridge go, which says nothing about the desktop. */
  #releases = 0;
  #releasing = false;
  readonly #now: () => number;
  #readinessEpoch = 0;
  /** Bumped with the epoch when the bridge's readiness is dropped outright, never on a hint. */
  #readinessResets = 0;
  #readiness: (ComputerUseReadiness & { readonly at: number }) | undefined;
  /** Whether the most recent `permissions.get` probe failed, even if prior readiness is cached. */
  #lastProbeFailed = false;
  readonly #stopped = new Set<ComputerUseSessionId>();

  constructor(options: {
    readonly bridge: { readonly token: string; readonly url: URL };
    /**
     * Whether the desktop behind this bridge is a Windows or Linux one whose Driver Protocol v12
     * driver it names on `permissions.get`; by default, whether this Runner runs off macOS.
     */
    readonly driverProtocol?: boolean;
    /** How long past a deadline the bridge is waited for, shortened by tests. */
    readonly graceMs?: number;
    readonly now?: () => number;
  }) {
    this.#bridge = options.bridge;
    this.#now = options.now ?? Date.now;
    this.#client = new ComputerUseBridgeClient({
      ...(options.driverProtocol === undefined ? {} : { driverProtocol: options.driverProtocol }),
      ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
      now: this.#now,
      iphoneScreen: true,
      // A desktop this Runner just (re)connected to may have missed the list.
      onConnected: () => {
        // The initial probe opens this connection; loss already fenced older replies.
        this.#readiness = undefined;
        for (const listener of this.#iphoneConnections) listener("connected");
      },
      ownerInputVersion: () => this.#readiness?.ownerInputVersion,
      videoProfile: () => this.#readiness?.videoProfile,
      onEvent: (event) => this.#receiveEvent(event),
      onLost: () => {
        this.#bridgeLost();
        // A desktop that only restarted is asked at once; one that is gone withdraws itself.
        if (this.#servesPlugins && !this.#releasing) void this.dataGrants().catch(() => undefined);
        for (const listener of this.#iphoneConnections) listener("lost");
      },
      token: options.bridge.token,
      url: options.bridge.url,
    });
  }

  iphoneRequest<M extends IphoneRunnerMethod>(
    method: M,
    params: IphoneRunnerParams<M>,
    options: ComputerUseBridgeRequestOptions,
  ): Promise<IphoneRunnerResult<M>> {
    return this.#client.iphoneRequest(method, params, options);
  }
  onIphoneEvent(listener: (event: IphoneRunnerEvent) => void): () => void {
    this.#iphoneEvents.add(listener);
    return () => {
      this.#iphoneEvents.delete(listener);
    };
  }
  onIphoneConnection(listener: (state: "connected" | "lost") => void): () => void {
    this.#iphoneConnections.add(listener);
    return () => {
      this.#iphoneConnections.delete(listener);
    };
  }

  async videoRequest<Method extends keyof typeof macWindowVideoParams>(
    method: Method,
    params: z.infer<(typeof macWindowVideoParams)[Method]>,
    deadline: number,
  ) {
    if (
      method === "display.resolve" &&
      "ownerInputVersion" in params &&
      params.ownerInputVersion === 2
    ) {
      await this.permissions({ deadline });
    }
    return await this.#request(method, params, { deadline });
  }

  openVideoAttachment(token: string): WebSocket {
    const url = new URL(this.#bridge.url);
    url.pathname += `/display/${encodeURIComponent(token)}`;
    return new WebSocket(url, {
      headers: { authorization: `Bearer ${this.#bridge.token}` },
      maxPayload: displayMaxEnvelopeBytes,
      perMessageDeflate: false,
      followRedirects: false,
    });
  }

  onVideoEvent(
    listener: (
      event: Extract<
        ComputerUseBridgeEvent,
        {
          event:
            | "display.state"
            | "display.source-ended"
            | "display.source-changed"
            | "display.owner-input";
        }
      >,
    ) => void,
  ): () => void {
    this.#videoListeners.add(listener);
    return () => this.#videoListeners.delete(listener);
  }

  /**
   * Readiness requires both the grants and authenticated window-protocol support. `fresh` has the
   * desktop ask its helper, whatever either of them last heard.
   */
  async permissions(
    options?: Partial<RequestOptions> & { readonly fresh?: boolean },
  ): Promise<ComputerUsePermissions> {
    options?.signal?.throwIfAborted();
    const at = this.#now();
    const readiness =
      !options?.fresh && this.#readiness && at - this.#readiness.at < computerUsePermissionsCacheMs
        ? this.#readiness
        : await this.#probePermissions({
            deadline: Math.min(options?.deadline ?? Infinity, at + computerUsePermissionsTimeoutMs),
            ...(options?.signal ? { signal: options.signal } : {}),
            ...(options?.fresh ? { fresh: true } : {}),
          });
    const { permissions } = readiness;
    options?.signal?.throwIfAborted();
    // Bridge configuration advertises this Runner's implementation, not what
    // its authenticated Desktop/helper actually negotiated. Probe failures
    // keep their original diagnosis and are retried rather than cached here.
    if (
      readiness.computerUseVersion !== 2 &&
      permissions.accessibility === "granted" &&
      permissions.screenRecording === "granted"
    )
      throw new ComputerUseBridgeError("incompatible-version", computerUseUpdateSentence);
    return permissions;
  }

  /**
   * The Driver Protocol v12 driver behind this bridge, as its desktop last described it, or
   * undefined: a Mac helper that predates v12, or a probe that has not answered yet.
   */
  driver(): ComputerUseBridgeDriver | undefined {
    const driver = this.#readiness?.driver;
    return driver ? withWaylandWindowDiscovery(driver) : undefined;
  }

  /** Whether the most recent readiness probe failed (even when an older driver description is retained). */
  readinessProbeFailed(): boolean {
    return this.#lastProbeFailed;
  }

  /**
   * Whether a Windows or Linux desktop's driver streams live window video right now; a Mac's
   * window video is said by its owner view version instead.
   */
  streamsWindowVideo(): boolean {
    return this.#readiness?.driver?.capabilities.capture.video === true;
  }

  /** Revalidate owner media independently of an individual caller's request budget. */
  async revalidateReadiness(): Promise<void> {
    const epoch = this.#readinessEpoch;
    const hadReadiness = this.#readiness !== undefined;
    try {
      await this.permissions();
      const current = this.#readiness;
      // Attachment can open a new bridge after the target was resolved.
      if (
        !hadReadiness &&
        epoch === this.#readinessEpoch &&
        (current?.permissions.accessibility !== "granted" ||
          current.permissions.screenRecording !== "granted" ||
          current.computerUseVersion !== 2 ||
          (current.ownerViewVersion !== 3 && current.driver?.capabilities.capture.video !== true))
      )
        this.#announceReadinessChanged("readiness-unknown");
    } catch {
      if (epoch === this.#readinessEpoch) this.#announceReadinessChanged("readiness-unknown");
    }
  }

  async #probePermissions({
    fresh,
    ...options
  }: RequestOptions & { readonly fresh?: true }): Promise<ComputerUseReadiness> {
    const epoch = this.#readinessEpoch;
    const resets = this.#readinessResets;
    // Which came first is read as the answer arrives: a `grants.changed` the desktop sent after
    // this answer can be read in the same turn and run before this continuation does.
    let answeredEpoch: number | undefined;
    let result: ComputerUseReadiness;
    try {
      result = await this.#request("permissions.get", fresh ? { fresh } : {}, {
        ...options,
        onAnswered: () => (answeredEpoch = this.#readinessEpoch),
      });
    } catch (error) {
      this.#lastProbeFailed = true;
      throw error;
    }
    this.#lastProbeFailed = false;
    // An answer read after a `grants.changed` may predate that change, so it is not adopted. One
    // read before it is adopted but already stale, exactly as if this continuation had run
    // before the event: the next look asks again.
    if (answeredEpoch === epoch && resets === this.#readinessResets) {
      const previous = this.#readiness;
      this.#readiness = {
        ...result,
        at: epoch === this.#readinessEpoch ? this.#now() : -Infinity,
      };
      const permissionsChanged =
        previous !== undefined &&
        (previous.permissions.accessibility !== result.permissions.accessibility ||
          previous.permissions.screenRecording !== result.permissions.screenRecording);
      if (
        previous &&
        (permissionsChanged ||
          previous.ownerViewVersion !== result.ownerViewVersion ||
          previous.ownerInputVersion !== result.ownerInputVersion ||
          previous.videoProfile !== result.videoProfile ||
          previous.computerUseVersion !== result.computerUseVersion ||
          previous.driver?.capabilities.capture.video !== result.driver?.capabilities.capture.video)
      )
        this.#announceReadinessChanged("readiness-changed");
      if (permissionsChanged) for (const listener of this.#grantListeners) listener();
      // A driver's first description — the first answer after a boot probe that timed out, or
      // after the bridge came back — is announced too, unlike a readiness change, which needs one
      // before it to differ from.
      const described = result.driver ? JSON.stringify(result.driver.capabilities) : undefined;
      if (described !== undefined && described !== this.#describedDriver) {
        this.#describedDriver = described;
        for (const listener of this.#driverListeners) listener();
      }
    }
    return result;
  }

  async #requireWindowProtocol(options: RequestOptions): Promise<void> {
    // Only a helper that reports its grants without version 2 is known to be
    // too old. One that has not reported yet may simply not be installed, and
    // real work is what installs and launches it: the call goes on to the
    // desktop, whose helper answers for its own grants and version.
    await this.permissions(options);
  }

  negotiateLoginText(enabled: boolean): void {
    this.#loginTextNegotiated = enabled;
  }

  async passwordsCapabilities(deadline = this.#now() + computerUsePermissionsTimeoutMs) {
    try {
      this.#passwordCapabilities = await this.#request("passwords.capabilities", {}, { deadline });
    } catch {
      this.#passwordCapabilities = { authority: null, receiver: null };
    }
    return this.#passwordCapabilities;
  }

  passwordsSnapshot() {
    return this.#passwordCapabilities;
  }

  onPasswordEvent(listener: (event: PasswordSignInAuthorityEvent) => void): () => void {
    this.#passwordListeners.add(listener);
    return () => this.#passwordListeners.delete(listener);
  }

  async passwordControl(
    command: PasswordSignInAuthorityCommand,
    deadline: number,
    signal?: AbortSignal,
  ) {
    try {
      return await this.#request("passwords.control", command, {
        deadline,
        ...(signal ? { signal } : {}),
      });
    } catch {
      return { type: "unavailable" as const };
    }
  }

  computerUseVersion(): 2 | undefined {
    return this.#readiness?.computerUseVersion;
  }

  videoProfile(): 1 | undefined {
    return this.#readiness?.videoProfile;
  }

  ownerViewVersion(): number | undefined {
    return this.#readiness?.ownerViewVersion;
  }

  /**
   * Whether the helper has answered on this connection. Until it has, a missing
   * owner view version means "not known yet", never "this Mac has none".
   */
  ownerViewKnown(): boolean {
    return this.#readiness !== undefined;
  }

  async resolveTabWindow(
    input: { windowId: string } | { app: import("@opensteer/protocol").ComputerAppIdentity },
    options: RequestOptions,
  ) {
    const params = z
      .union([
        z.strictObject({ windowId: WindowIdSchema }),
        z.strictObject({ app: ComputerAppIdentitySchema }),
      ])
      .parse(input);
    const result = await this.#client.request("window.resolve", params, options);
    return z
      .object({
        windowId: WindowIdSchema.nullable(),
        app: ComputerAppIdentitySchema.nullable(),
        title: z.string().max(1024).nullable(),
        unavailableReason: z.string().nullable(),
      })
      .parse(result);
  }

  async runView(
    frame: HostIntegrationsComputerView,
    signal: AbortSignal,
    receivedAt = this.#now(),
  ): Promise<ComputerViewNativeResult> {
    if (
      frame.deviceId !== undefined ||
      frame.driverGeneration !== undefined ||
      frame.version !== macOwnerViewVersion ||
      frame.target.kind !== "app"
    ) {
      throw new ComputerUseBridgeError("unsupported", "That owner view is not supported.");
    }
    const authority = {
      viewId: frame.viewId,
      generation: frame.generation,
      leaseDurationMs: frame.leaseDurationMs,
    };
    const params = frame.operation === "open" ? { ...authority, target: frame.target } : authority;
    const result = ComputerViewNativeResultSchema.parse(
      await this.#request(`view.${frame.operation}`, params, {
        deadline: receivedAt + frame.timeoutMs,
        signal,
      }),
    );
    if (result.viewId !== frame.viewId || result.generation !== frame.generation) {
      throw new ComputerUseBridgeError("failed", "The Mac answered another owner view.");
    }
    return result;
  }

  async runViewWindows(
    frame: HostIntegrationsComputerAppWindows,
    signal: AbortSignal,
    receivedAt = this.#now(),
  ) {
    return await this.#request(
      "view.windows",
      { app: frame.app },
      { deadline: receivedAt + frame.timeoutMs, signal },
    );
  }

  /** The helper's data grants, read as `permissions` reads its own two. */
  async dataGrants(
    options: { readonly deadline?: number; readonly fresh?: boolean } = {},
  ): Promise<ComputerUseDataGrants> {
    const deadline = options.deadline ?? this.#now() + computerUsePermissionsTimeoutMs;
    const releases = this.#releases;
    try {
      const result = await this.#request("data.status", options.fresh ? { fresh: true } : {}, {
        deadline,
      });
      this.#setServesPlugins(result.pluginsMcp === 1);
      const previous = this.#lastDataGrants;
      this.#lastDataGrants = result.grants;
      if (
        previous &&
        (Object.keys(result.grants) as (keyof ComputerUseDataGrants)[]).some(
          (key) => previous[key] !== result.grants[key],
        )
      )
        for (const listener of this.#grantListeners) listener();
      return result.grants;
    } catch (error) {
      // Only a desktop that says it cannot, or is not there, withdraws the plugins: a slow or
      // failed read of the grants is no reason to.
      const refused =
        error instanceof ComputerUseBridgeError &&
        (error.code === "incompatible-version" || error.code === "unsupported");
      if (refused || (releases === this.#releases && !this.#client.connected))
        this.#setServesPlugins(false);
      throw error;
    }
  }

  /** Whether the desktop can serve the plugins that come with this Mac, as it last said. */
  servesPlugins(): boolean {
    return this.#servesPlugins;
  }

  onServesPluginsChanged(listener: () => void): () => void {
    this.#pluginListeners.add(listener);
    return () => this.#pluginListeners.delete(listener);
  }

  #setServesPlugins(serves: boolean): void {
    if (this.#servesPlugins === serves) return;
    this.#servesPlugins = serves;
    for (const listener of this.#pluginListeners) listener();
  }

  /** One JSON-RPC message of a plugin that comes with this Mac, and its answer. */
  async pluginsMcp(
    params: AppleDataPluginsMcpParams,
    options: RequestOptions,
  ): Promise<AppleDataPluginsMcpParams["message"] | null> {
    return (await this.#request("plugins.mcp", params, options)).message;
  }

  /** The Apple account this Mac's Messages uses for iMessage, and its newest row. */
  async imessageAccount(): Promise<z.infer<typeof ComputerUseIMessageAccountResultSchema>> {
    return await this.#request(
      "imessage.account",
      {},
      { deadline: this.#now() + imessageReadTimeoutMs },
    );
  }

  /** The iMessage channel's next rows, renewing its claim on the account. */
  async imessagePoll(
    params: z.infer<typeof ComputerUseIMessagePollParamsSchema>,
  ): Promise<ComputerUseIMessagePollResult> {
    return await this.#request("imessage.poll", params, {
      deadline: this.#now() + imessageReadTimeoutMs,
    });
  }

  /** One iMessage reply, sent once for its key however often it is asked. */
  async imessageSend(
    params: z.infer<typeof ComputerUseIMessageSendParamsSchema>,
  ): Promise<z.infer<typeof ComputerUseIMessageSendResultSchema>> {
    return await this.#request("imessage.send", params, {
      deadline: this.#now() + imessageSendTimeoutMs,
    });
  }

  /**
   * Resolves with the helper's result, or rejects with a bridge error.
   *
   * `receivedAt` is when the frame arrived, from which the Host's `timeoutMs`
   * is counted: that one instant is the deadline of every call this frame
   * makes, and each hop is given what is left of it when its frame is written.
   * A call with none left never reaches the Mac: it is refused as not done,
   * which is true.
   */
  async run(
    frame: HostIntegrationsComputerUse,
    signal: AbortSignal,
    receivedAt: number = this.#now(),
  ): Promise<ComputerAppValue> {
    if (frame.deviceId !== undefined || frame.driverGeneration !== undefined)
      throw new ComputerUseBridgeError(
        "unsupported",
        "External screens cannot use the Mac helper.",
      );
    const deadline = receivedAt + frame.timeoutMs;
    const options = (): RequestOptions => ({ deadline, signal });
    switch (frame.operation) {
      case "permissions": {
        const result = await this.#probePermissions(options());
        return { permissions: result.permissions };
      }
      case "installed_apps": {
        const params = ComputerUseInstalledAppsParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("installed_apps", params.error);
        const result = await this.#request("apps.installed", params.data, options());
        // Rebuilt only for the type: an icon that was not asked for is an
        // absent key, which JSON has and `iconPng?: string | undefined` lacks.
        return {
          apps: result.apps.map(({ iconPng, ...app }) =>
            iconPng === undefined ? app : { ...app, iconPng },
          ),
          total: result.total,
        };
      }
      case "resolve_app": {
        const params = ComputerUseResolveAppParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("resolve_app", params.error);
        return await this.#request("app.resolve", { app: params.data.app }, options());
      }
      case "windows": {
        const params = ComputerUseWindowsParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("windows", params.error);
        await this.#requireWindowProtocol(options());
        const app = this.#target(frame);
        const session = await this.#ensureOpen(frame, deadline);
        return await this.#onSession(frame.sessionId, session, () =>
          this.#request(
            params.data.noLaunch ? "session.windowsExisting" : "session.windows",
            { app, sessionId: frame.sessionId },
            options(),
          ),
        );
      }
      case "bind": {
        const params = ComputerUseBindParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("bind", params.error);
        await this.#requireWindowProtocol(options());
        const app = this.#target(frame);
        const session = await this.#ensureOpen(frame, deadline);
        return await this.#onSession(frame.sessionId, session, () =>
          this.#request(
            params.data.noLaunch ? "session.bindExisting" : "session.bind",
            { app, windowId: params.data.windowId, sessionId: frame.sessionId },
            options(),
          ),
        );
      }
      case "observe": {
        const params = ComputerUseDispatchObserveParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("observe", params.error);
        await this.#requireWindowProtocol(options());
        const app = this.#target(frame);
        const session = await this.#ensureOpen(frame, deadline);
        return await this.#onSession(frame.sessionId, session, () =>
          this.#request(
            "session.observe",
            {
              app,
              window: params.data.window,
              includeScreenshot: params.data.includeScreenshot,
              sessionId: frame.sessionId,
            },
            options(),
          ),
        );
      }
      case "act": {
        // Validated before the session is touched: a batch this build cannot
        // read is the agent's mistake, and opening a session for it would put
        // the Mac's pill in front of the person for nothing.
        const params = ComputerUseDispatchActParamsSchema.safeParse(frame.params);
        if (!params.success) throw invalidParams("act", params.error);
        await this.#requireWindowProtocol(options());
        const saved = params.data.actions.some(
          (action) => action.type === "type" && typeof action.text !== "string",
        );
        if (saved) {
          const capabilities = await this.passwordsCapabilities(deadline);
          const receiver = capabilities.receiver;
          if (!receiver) {
            throw new ComputerUseBridgeError(
              "unsupported",
              "Update Opensteer to type saved logins.",
            );
          }
          // Sealed for another helper connection or batch: nothing has been
          // typed, and the Host seals the next act for the current connection.
          if (
            !params.data.loginContext ||
            params.data.loginContext.runId !== frame.runId ||
            params.data.loginContext.actId !== frame.requestId ||
            params.data.actions.some(
              (action) =>
                action.type === "type" &&
                typeof action.text !== "string" &&
                (action.text.sealed.binding.sessionId !== frame.sessionId ||
                  action.text.sealed.binding.connectionId !== receiver.connectionId ||
                  action.text.sealed.binding.connectionGeneration !==
                    receiver.connectionGeneration),
            )
          ) {
            throw new ComputerUseBridgeError(
              "failed",
              "The saved login was sealed for an earlier connection, so nothing was typed. Act again.",
            );
          }
        }
        const app = this.#target(frame);
        const session = await this.#ensureOpen(frame, deadline);
        return z.json().parse(
          await this.#onSession(frame.sessionId, session, () =>
            this.#request(
              "session.act",
              {
                actions: params.data.actions,
                ...(params.data.loginContext ? { loginContext: params.data.loginContext } : {}),
                app,
                window: params.data.window,
                snapshot: params.data.snapshot,
                sessionId: frame.sessionId,
              },
              options(),
            ),
          ).catch((error: unknown) => {
            if (!saved) throw error;
            throw new ComputerUseBridgeError(
              error instanceof ComputerUseBridgeError ? error.code : "failed",
              "Saved login text could not be typed.",
            );
          }),
        );
      }
      case "close":
        // Fence pending opens before yielding to the bridge. Their late answers
        // cannot restore a session whose owner has already ended it.
        this.#forgetSession(frame.sessionId);
        return await this.#request("session.close", { sessionId: frame.sessionId }, options());
    }
  }

  /** The bridge connection owns all native work, including pending opens. */
  releaseSessions(): void {
    this.#setMacSession(undefined);
    this.#readinessEpoch += 1;
    this.#readinessResets += 1;
    this.#readiness = undefined;
    this.#forgetEverySession();
    this.#passwordCapabilities = { authority: null, receiver: null };
    this.#releases += 1;
    this.#releasing = true;
    this.#client.disconnect();
    this.#releasing = false;
  }

  onEvent(listener: (event: ComputerUseSessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  macSession(): MacSessionState | undefined {
    return this.#macSession;
  }

  onMacSessionChanged(listener: () => void): () => void {
    this.#sessionListeners.add(listener);
    return () => this.#sessionListeners.delete(listener);
  }

  #setMacSession(state: MacSessionState | undefined): void {
    if (this.#macSession === state) return;
    this.#macSession = state;
    for (const listener of this.#sessionListeners) listener();
  }

  /** The person at the Mac answered macOS about a grant. */
  onGrantsChanged(listener: () => void): () => void {
    this.#grantListeners.add(listener);
    return () => this.#grantListeners.delete(listener);
  }

  /** A Windows or Linux driver described itself with capabilities not announced before. */
  onDriverDescribed(listener: () => void): () => void {
    this.#driverListeners.add(listener);
    return () => this.#driverListeners.delete(listener);
  }

  /** A completed check changed window readiness, or its authority could not be checked. */
  onReadinessChanged(listener: (reason: ReadinessChange) => void): () => void {
    this.#readinessListeners.add(listener);
    return () => this.#readinessListeners.delete(listener);
  }

  /**
   * Hands desktop main the Host's whole approval list for this Mac. It never
   * reaches the helper; main shows the panels and answers later, as an event.
   * Connecting for it is what brings the bridge up when nothing else has.
   */

  /** Hands desktop main what the Host did with one of its answers. */

  close(): void {
    this.#setMacSession(undefined);
    this.#readinessEpoch += 1;
    this.#readinessResets += 1;
    this.#readiness = undefined;
    this.#forgetEverySession();
    this.#client.close();
  }

  #target(frame: HostIntegrationsComputerUse): ComputerUseSessionApp {
    // The frame schema refuses an `observe` or `act` without both, so this is
    // the type narrowing and not a second policy.
    if (!frame.app || !frame.access) {
      throw new ComputerUseBridgeError("failed", "This request named no app.");
    }
    return { access: frame.access, identity: frame.app };
  }

  /**
   * The session the helper holds for this id, opened once.
   *
   * Concurrent calls on a new session share the one open. An open that fails
   * leaves nothing behind here, so the next call opens again; one this end
   * stopped waiting for is ended on the Mac as well, since it may have
   * happened there.
   */
  async #ensureOpen(frame: HostIntegrationsComputerUse, deadline: number): Promise<SessionState> {
    const sessionId = frame.sessionId;
    if (this.#stopped.has(sessionId)) {
      throw new ComputerUseBridgeError("stopped-by-user", stoppedByUserSentence);
    }
    let state = this.#sessions.get(sessionId);
    if (!state) {
      const opening: SessionState = { opened: Promise.resolve(), runId: frame.runId };
      // No signal: a cancelled first call must not fail the calls sharing
      // this open, and opening is bookkeeping the helper answers at once.
      this.#sessions.set(sessionId, opening);
      opening.opened = (async () => {
        if (this.#loginTextNegotiated) await this.passwordsCapabilities(deadline);
        this.#requireCurrent(sessionId, opening);
        return await this.#request(
          "session.open",
          {
            sessionId,
            threadTitle: frame.threadTitle,
            // Bindings also have a runId. Only the Host can attest to Run authority.
            ...(frame.allowLockedUse ? { allowLockedUse: true as const } : {}),
            runId: frame.runId,
          },
          { deadline },
        );
      })()
        .then((result) => {
          if (result.sessionId !== sessionId) {
            throw new ComputerUseBridgeError("failed", unexpectedAnswerSentence);
          }
        })
        .catch((error: unknown) => {
          if (this.#sessions.get(sessionId) === opening) {
            this.#sessions.delete(sessionId);
            if (error instanceof ComputerUseBridgeDeadlineError) this.#endSession(sessionId);
          }
          throw error;
        });
      this.#sessions.set(sessionId, opening);
      state = opening;
    }
    if (state.runId !== frame.runId)
      throw new ComputerUseBridgeError("no-session", "That session belongs to another Run.");
    await state.opened;
    this.#requireCurrent(sessionId, state);
    return state;
  }

  /**
   * One observe or act on an open session. A call this end gave up on ends
   * that session — on the Mac and for the Host — because the helper may still
   * be working on it for nobody; every other session carries on.
   */
  async #onSession<Result>(
    sessionId: ComputerUseSessionId,
    state: SessionState,
    call: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await call();
    } catch (error) {
      if (
        error instanceof ComputerUseBridgeDeadlineError &&
        this.#sessions.get(sessionId) === state
      ) {
        this.#forgetSession(sessionId);
        this.#endSession(sessionId);
      }
      throw error;
    }
  }

  /**
   * Withdraws one session and asks the Mac to close it. The Host can already
   * drop its binding, but the notification carries no close receipt.
   */
  #endSession(sessionId: ComputerUseSessionId): void {
    void this.#request(
      "session.close",
      { sessionId },
      { deadline: this.#now() + sessionCloseTimeoutMs },
    ).catch(() => undefined);
    this.#announce({
      event: "session.stopped",
      kind: "event",
      params: { reason: "app-quit", sessionId, unconfirmed: true },
    });
  }

  #requireCurrent(sessionId: ComputerUseSessionId, state: SessionState): void {
    if (this.#stopped.has(sessionId)) {
      throw new ComputerUseBridgeError("stopped-by-user", stoppedByUserSentence);
    }
    if (this.#sessions.get(sessionId) !== state) {
      throw new ComputerUseBridgeError("no-session", "The computer use session has ended.");
    }
  }

  /**
   * One bridge call, with the answer parsed by the schema of the method that
   * was asked. Nothing unvalidated is ever handed back: a Mac answering a
   * shape this build cannot read is a refusal the model can act on — observe
   * again — rather than JSON passed through to the Host.
   */
  async #request<Method extends ComputerUseBridgeMethod>(
    method: Method,
    params: unknown,
    options: RequestOptions & { readonly onAnswered?: () => void },
  ): Promise<z.infer<(typeof bridgeResults)[Method]>> {
    const answer = await this.#client.request(method, params, {
      deadline: options.deadline,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onAnswered ? { onAnswered: options.onAnswered } : {}),
    });
    const parsed = bridgeResults[method].safeParse(answer);
    if (!parsed.success) {
      if (!computerUseRequestMayHaveEffect(method, params)) {
        throw new ComputerUseBridgeError("failed", unexpectedAnswerSentence);
      }
      throw new ComputerUseBridgeError(
        "outcome-unknown",
        method === "session.act"
          ? "The Mac returned an unexpected answer; the actions may already have taken effect."
          : "The Mac returned an unexpected answer; the change may already have been made.",
      );
    }
    return parsed.data as z.infer<(typeof bridgeResults)[Method]>;
  }

  #receiveEvent(event: ComputerUseBridgeEvent): void {
    if (event.event === "mac.session") {
      this.#setMacSession(event.state);
      return;
    }
    if (
      event.event === "iphone.targetsChanged" ||
      event.event === "iphone.standbyPresence" ||
      event.event === "iphone.sessionEnded" ||
      event.event === "iphone.displayState"
    ) {
      for (const listener of this.#iphoneEvents) listener(event);
      return;
    }
    if (event.event === "passwords.event") {
      for (const listener of this.#passwordListeners) listener(event.params);
      return;
    }
    if (
      event.event === "display.owner-input" ||
      event.event === "display.state" ||
      event.event === "display.source-ended" ||
      event.event === "display.source-changed"
    ) {
      for (const listener of this.#videoListeners) listener(event);
      return;
    }
    if (event.event === "grants.changed") {
      this.#passwordCapabilities = { ...this.#passwordCapabilities, receiver: null };
      this.#readinessEpoch += 1;
      // A refresh hint invalidates freshness, not the last negotiated capability.
      if (this.#readiness) this.#readiness = { ...this.#readiness, at: -Infinity };
      for (const listener of this.#grantListeners) listener();
      return;
    }
    if (event.event === "session.stopped") {
      this.#forgetSession(event.params.sessionId);
      if (event.params.reason === "user") {
        if (this.#stopped.size >= rememberedStoppedSessions) {
          const oldest = this.#stopped.values().next();
          if (!oldest.done) this.#stopped.delete(oldest.value);
        }
        this.#stopped.add(event.params.sessionId);
      }
    }
    this.#announce(event);
  }

  #announce(event: ComputerUseSessionEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #forgetSession(sessionId: ComputerUseSessionId): void {
    this.#sessions.delete(sessionId);
  }

  #forgetEverySession(): void {
    this.#sessions.clear();
  }

  #announceReadinessChanged(reason: ReadinessChange): void {
    for (const listener of this.#readinessListeners) listener(reason);
  }

  #bridgeLost(): void {
    this.#setMacSession(undefined);
    this.#passwordCapabilities = { authority: null, receiver: null };
    this.#readinessEpoch += 1;
    this.#readinessResets += 1;
    this.#readiness = undefined;
    this.#lastDataGrants = undefined;
    this.#announceReadinessChanged("readiness-unknown");
    for (const listener of this.#grantListeners) listener();
    const sessions = [...this.#sessions.keys()];
    this.#forgetEverySession();
    // The desktop starts cleanup when this socket goes away. The Host must
    // withdraw its binding even with no pending call or close receipt.
    for (const sessionId of sessions) {
      this.#announce({
        event: "session.stopped",
        kind: "event",
        params: { reason: "app-quit", sessionId, unconfirmed: true },
      });
    }
  }
}

/** What a Wayland desktop without AT-SPI is told, when its driver names no remedy of its own. */
export const waylandAtspiRequiredSentence =
  "Turn on assistive technologies in the desktop's accessibility settings. On Wayland, Opensteer finds app windows through them.";

/**
 * A driver description as readiness must read it on Wayland, where a window is found only
 * through AT-SPI: the compositor lists none to anybody else. Without the accessibility tree no
 * window can be listed, bound or observed, so seeing an app is blocked as surely as operating
 * it, and readiness must never say `ready` for either. The `linux-atspi-disabled` remedy says so
 * in its code and its sentence: the driver's own when it named one, widened to block capture,
 * else one stated here. Every other backend, and a Wayland desktop with AT-SPI, is unchanged.
 */
export function withWaylandWindowDiscovery(
  driver: ComputerUseBridgeDriver,
): ComputerUseBridgeDriver {
  if (driver.capabilities.backend !== "linux-wayland" || driver.capabilities.accessibilityTree)
    return driver;
  const named = driver.remedies.find((remedy) => remedy.code === "linux-atspi-disabled");
  const blocks = [...new Set([...(named?.blocks ?? []), "tree", "capture"] as const)];
  const remedy: PermissionRemedy = named
    ? { ...named, blocks }
    : {
        code: "linux-atspi-disabled",
        blocks,
        detail: waylandAtspiRequiredSentence,
        requestable: false,
      };
  // Last, so a portal consent that also blocks seeing is the first step the person is shown.
  return {
    ...driver,
    remedies: [...driver.remedies.filter((entry) => entry !== named), remedy],
  };
}

export interface RequestOptions {
  /** When the call must be answered by, in the handler's clock. */
  readonly deadline: number;
  readonly signal?: AbortSignal;
}

interface SessionState {
  readonly runId: RunId;
  opened: Promise<void>;
}

/**
 * The refusal an unreadable `params` earns. It names the field rather than the
 * schema, because the field is what the caller can fix.
 */
function invalidParams(operation: string, error: z.ZodError): ComputerUseBridgeError {
  const path = error.issues[0]?.path.join(".") ?? "";
  return new ComputerUseBridgeError(
    "failed",
    `This ${operation} request could not be read${path ? ` (${path})` : ""}.`,
  );
}
