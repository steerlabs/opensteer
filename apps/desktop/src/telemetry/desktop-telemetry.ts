import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  TelemetryAppVersionSchema,
  TelemetryBatchRequestSchema,
  TelemetryEventPayloadSchema,
  coarseOsVersion,
  telemetryEventsPath,
  type TelemetryArch,
  type TelemetryEvent,
  type TelemetryEventPayload,
  type TelemetryFeature,
  type TelemetryInstallId,
  type TelemetryPlatform,
  type TelemetryReleaseChannel,
} from "@opensteer/control-plane-protocol/telemetry";
import type { DesktopTelemetryState } from "@opensteer/protocol/desktop";
import { resolveDesktopTelemetryPolicy, type DesktopTelemetryPolicy } from "./telemetry-policy.js";
import {
  deriveTelemetryInstallId,
  type DesktopTelemetryPreferenceStore,
} from "./telemetry-store.js";

export const defaultTelemetryFlushIntervalMs = 30_000;
export const defaultTelemetryDailyCheckIntervalMs = 60 * 60_000;
export const defaultTelemetryBatchSize = 25;
export const defaultTelemetryMaxQueueSize = 100;
export const defaultTelemetrySendTimeoutMs = 5_000;
export const defaultTelemetryShutdownFlushMs = 1_000;
export const defaultTelemetryImmediateCooldownMs = 5 * 60_000;

export interface DesktopTelemetryServiceOptions {
  readonly accountUrl: URL | null;
  readonly appVersion: string;
  readonly arch: string;
  readonly dailyCheckIntervalMs?: number;
  readonly environment?: NodeJS.ProcessEnv;
  /**
   * When true, holds disk writes and outbound sends until `applyEnvironment`
   * delivers the user's login-shell environment (so `~/.zshenv` / `~/.zprofile`
   * / `~/.bash_profile` opt-outs apply to Finder/Dock/login-item launches).
   * If the probe fails or times out, call `failEnvironmentProbe()` to keep
   * telemetry fail-closed for the session.
   */
  readonly environmentPending?: boolean;
  readonly fetch: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
  readonly flushIntervalMs?: number;
  readonly immediateCooldownMs?: number;
  readonly maxBatchSize?: number;
  readonly maxQueueSize?: number;
  readonly now?: () => Date;
  readonly osVersion: string;
  readonly packaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly releaseChannel?: TelemetryReleaseChannel;
  readonly sendTimeoutMs?: number;
  readonly store: DesktopTelemetryPreferenceStore;
  readonly testGuest?: boolean;
}

const IsoTimestampSchema = z.iso.datetime({ offset: true });

interface QueuedTelemetryItem {
  readonly appVersion?: string;
  readonly event: TelemetryEvent;
  attempts: number;
}

interface PendingBufferedEvent {
  readonly appVersion?: string;
  readonly event: TelemetryEvent;
  readonly immediate: boolean;
}

interface TelemetrySenderOptions {
  readonly appVersion: string;
  readonly arch: TelemetryArch;
  readonly dailyCheckIntervalMs: number;
  readonly endpoint: URL;
  readonly fetch: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
  readonly flushIntervalMs: number;
  readonly getReleaseChannel: () => TelemetryReleaseChannel;
  readonly installId: TelemetryInstallId;
  readonly maxBatchSize: number;
  readonly maxQueueSize: number;
  readonly onDailyCheck: () => void;
  readonly osVersion: string;
  readonly platform: TelemetryPlatform;
  readonly sendTimeoutMs: number;
}

/**
 * Active network sender. Only instantiated when telemetry is eligible,
 * enabled, login-shell environment has resolved cleanly, and first-run notice
 * has been acknowledged. Discarding stops all timers, aborts any in-flight
 * request, and drops queued events without further network I/O.
 */
class TelemetrySender {
  readonly #options: TelemetrySenderOptions;
  readonly #queue: QueuedTelemetryItem[] = [];
  #timer: ReturnType<typeof setInterval> | null = null;
  #dailyTimer: ReturnType<typeof setInterval> | null = null;
  #inFlight: Promise<void> | null = null;
  #activeController: AbortController | null = null;
  #discarded = false;

  constructor(options: TelemetrySenderOptions) {
    this.#options = options;
    if (options.flushIntervalMs > 0) {
      this.#timer = setInterval(() => {
        void this.flush().catch(() => undefined);
      }, options.flushIntervalMs);
      this.#timer.unref?.();
    }
    if (options.dailyCheckIntervalMs > 0) {
      this.#dailyTimer = setInterval(() => {
        if (!this.#discarded) this.#options.onDailyCheck();
      }, options.dailyCheckIntervalMs);
      this.#dailyTimer.unref?.();
    }
  }

  enqueue(event: TelemetryEvent, immediate = false, appVersion?: string): void {
    if (this.#discarded) return;
    if (this.#queue.length >= this.#options.maxQueueSize) {
      this.#queue.shift();
    }
    this.#queue.push({
      event,
      ...(appVersion !== undefined ? { appVersion } : {}),
      attempts: 0,
    });
    if (immediate || this.#queue.length >= this.#options.maxBatchSize) {
      void this.flush().catch(() => undefined);
    }
  }

  async flush(signal?: AbortSignal): Promise<void> {
    while (this.#inFlight) {
      if (this.#discarded || signal?.aborted) return;
      await this.#inFlight;
    }
    if (this.#discarded || this.#queue.length === 0 || signal?.aborted) return;
    const run = this.#drain(signal);
    this.#inFlight = run;
    try {
      await run;
    } finally {
      if (this.#inFlight === run) this.#inFlight = null;
    }
  }

  discard(): void {
    this.#discarded = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#dailyTimer) {
      clearInterval(this.#dailyTimer);
      this.#dailyTimer = null;
    }
    this.#activeController?.abort();
    this.#activeController = null;
    this.#queue.length = 0;
  }

  async #drain(signal?: AbortSignal): Promise<void> {
    while (!this.#discarded && !signal?.aborted && this.#queue.length > 0) {
      const batchAppVersion = this.#queue[0]!.appVersion ?? this.#options.appVersion;
      let take = 1;
      while (
        take < this.#queue.length &&
        take < this.#options.maxBatchSize &&
        (this.#queue[take]!.appVersion ?? this.#options.appVersion) === batchAppVersion
      ) {
        take += 1;
      }
      const slice = this.#queue.splice(0, take);
      for (const item of slice) item.attempts += 1;
      const parsedBatch = TelemetryBatchRequestSchema.safeParse({
        schemaVersion: 1,
        installId: this.#options.installId,
        appVersion: batchAppVersion,
        releaseChannel: this.#options.getReleaseChannel(),
        platform: this.#options.platform,
        arch: this.#options.arch,
        osVersion: this.#options.osVersion,
        events: slice.map((item) => item.event),
      });
      if (!parsedBatch.success) continue;

      const controller = new AbortController();
      this.#activeController = controller;
      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
      const timeout = setTimeout(() => controller.abort(), this.#options.sendTimeoutMs);
      timeout.unref?.();

      let shouldRetry = false;
      try {
        const response = await this.#options.fetch(this.#options.endpoint, {
          method: "POST",
          credentials: "omit",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsedBatch.data),
          signal: controller.signal,
        });
        if (!response.ok) {
          // Retry transient server or rate-limit responses once on the next cycle.
          shouldRetry = response.status === 429 || response.status >= 500;
        }
      } catch {
        shouldRetry = true;
      } finally {
        clearTimeout(timeout);
        if (signal) signal.removeEventListener("abort", onExternalAbort);
        if (this.#activeController === controller) this.#activeController = null;
      }

      if (shouldRetry && !this.#discarded && !signal?.aborted) {
        this.#requeueForSingleRetry(slice);
        return;
      }
    }
  }

  #requeueForSingleRetry(slice: readonly QueuedTelemetryItem[]): void {
    const retryable = slice.filter((item) => item.attempts < 2);
    if (retryable.length === 0) return;
    const available = Math.max(0, this.#options.maxQueueSize - this.#queue.length);
    if (available === 0) return;
    this.#queue.unshift(...retryable.slice(-available));
  }
}

function normalizedAppVersion(raw: string): string {
  const parsed = TelemetryAppVersionSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : "0.0.0";
}

function normalizedPlatform(platform: NodeJS.Platform): TelemetryPlatform {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "linux";
}

function normalizedArch(arch: string): TelemetryArch {
  return arch === "arm64" ? "arm64" : "x64";
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Owns Desktop telemetry policy, persisted user preference, anonymous hashed
 * install ID, first-run notice gating, daily active rollover, and lazy
 * transport lifecycle.
 *
 * When telemetry is unavailable, env-disabled, opted out, awaiting login-shell
 * environment resolution (or if that probe fails), or awaiting first-run setup
 * notice acknowledgement, zero senders, timers, or outbound requests exist.
 */
export class DesktopTelemetryService {
  readonly #options: DesktopTelemetryServiceOptions;
  readonly #endpoint: URL | null;
  readonly #listeners = new Set<(state: DesktopTelemetryState) => void>();
  readonly #recordedFeatures = new Set<TelemetryFeature>();
  readonly #pendingEvents: PendingBufferedEvent[] = [];
  readonly #now: () => Date;
  readonly #immediateCooldownMs: number;
  #policy: DesktopTelemetryPolicy;
  #environmentPending: boolean;
  #environmentProbeFailed = false;
  #persistenceFailed = false;
  #preferenceEnabled: boolean;
  #preferenceEpoch = 0;
  #transportEpoch = 0;
  #noticeAcknowledged: boolean;
  #releaseChannel: TelemetryReleaseChannel;
  #sender: TelemetrySender | null = null;
  #activationPromise: Promise<void> | null = null;
  #stopping = false;
  #stopped = false;
  #currentUtcDay: string | null = null;
  #lastImmediateFlushAtMs: number | null = null;

  constructor(options: DesktopTelemetryServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    this.#immediateCooldownMs = options.immediateCooldownMs ?? defaultTelemetryImmediateCooldownMs;
    this.#releaseChannel = options.releaseChannel ?? "stable";
    this.#policy = resolveDesktopTelemetryPolicy({
      accountUrl: options.accountUrl,
      ...(options.environment ? { environment: options.environment } : {}),
      packaged: options.packaged,
      platform: options.platform,
      ...(options.testGuest !== undefined ? { testGuest: options.testGuest } : {}),
    });
    this.#environmentPending =
      (options.environmentPending ?? false) &&
      this.#policy.available &&
      this.#policy.envDisabledBy === null;
    const stored = options.store.read();
    this.#preferenceEnabled = stored.enabled;
    this.#noticeAcknowledged = stored.noticeAcknowledged;
    this.#endpoint =
      this.#policy.available && options.accountUrl
        ? new URL(telemetryEventsPath, options.accountUrl)
        : null;
    this.#syncTransport();
  }

  state(): DesktopTelemetryState {
    const enabled =
      this.#policy.available &&
      this.#policy.envDisabledBy === null &&
      !this.#environmentProbeFailed &&
      !this.#persistenceFailed &&
      this.#preferenceEnabled;
    return {
      available: this.#policy.available,
      enabled,
      envDisabledBy: this.#policy.envDisabledBy,
      preferenceEnabled: this.#preferenceEnabled,
      noticeAcknowledged: this.#noticeAcknowledged,
    };
  }

  /** Exposed for tests to assert zero transport initialization when disabled or held. */
  hasActiveSender(): boolean {
    return this.#sender !== null;
  }

  subscribe(listener: (state: DesktopTelemetryState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setReleaseChannel(channel: TelemetryReleaseChannel): void {
    this.#releaseChannel = channel;
  }

  /**
   * Merges the user's login-shell environment (for Finder/Dock/login-item
   * launches where `~/.zshenv` / `~/.zprofile` are not in `process.env`) and
   * releases the startup hold if no opt-out variable is set.
   */
  applyEnvironment(loginEnvironment: Readonly<Record<string, string>>): DesktopTelemetryState {
    const previous = this.state();
    // A later refresh cannot undo a failed check or an opt-out from either source.
    if (this.#environmentProbeFailed || this.#policy.envDisabledBy !== null) return previous;
    const merged: NodeJS.ProcessEnv = {
      ...(this.#options.environment ?? process.env),
      ...loginEnvironment,
    };
    this.#policy = resolveDesktopTelemetryPolicy({
      accountUrl: this.#options.accountUrl,
      environment: merged,
      packaged: this.#options.packaged,
      platform: this.#options.platform,
      ...(this.#options.testGuest !== undefined ? { testGuest: this.#options.testGuest } : {}),
    });
    this.#environmentPending = false;
    this.#environmentProbeFailed = false;
    this.#syncTransport();
    const next = this.state();
    if (
      next.enabled !== previous.enabled ||
      next.envDisabledBy !== previous.envDisabledBy ||
      next.available !== previous.available
    ) {
      this.#notify(next);
    }
    return next;
  }

  /**
   * Fails closed for the current session when the login-shell environment
   * probe errors or times out so a slow shell profile can never defeat a
   * `DO_NOT_TRACK` / `OPENSTEER_TELEMETRY` opt-out.
   */
  failEnvironmentProbe(): DesktopTelemetryState {
    const previous = this.state();
    if (this.#environmentProbeFailed) return previous;
    this.#environmentPending = false;
    this.#environmentProbeFailed = true;
    this.#transportEpoch += 1;
    this.#activationPromise = null;
    this.#discardAll();
    // On a fresh install that has not yet acknowledged Step 1, persist a
    // seedless `noticeAcknowledged: false` record so a subsequent relaunch
    // still holds sends even if `personal-deployment.v1.json` was created.
    if (!this.#noticeAcknowledged && this.#policy.available) {
      void this.#options.store.persistPendingNotice().catch(() => undefined);
    }
    const next = this.state();
    if (next.enabled !== previous.enabled) {
      this.#notify(next);
    }
    return next;
  }

  async setEnabled(enabled: boolean): Promise<DesktopTelemetryState> {
    if (!this.#policy.available) return this.state();
    const epoch = ++this.#preferenceEpoch;

    if (!enabled) {
      // Fail closed immediately: stop timers, abort any in-flight request, and
      // discard buffered events BEFORE persisting so a disk failure can never
      // leave telemetry sending during this session.
      this.#preferenceEnabled = false;
      this.#noticeAcknowledged = true;
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardAll();
      this.#notify(this.state());
      await this.#options.store.update((current) => ({
        ...current,
        enabled: false,
        noticeAcknowledged: true,
      }));
      return this.state();
    }

    // Fail closed when enabling: persist first before activating transport, and
    // re-check the epoch after awaiting so a concurrent opt-out always wins.
    await this.#options.store.update((current) => ({
      ...current,
      enabled: true,
      noticeAcknowledged: true,
    }));
    if (epoch !== this.#preferenceEpoch) return this.state();
    this.#persistenceFailed = false;
    this.#preferenceEnabled = true;
    this.#noticeAcknowledged = true;
    this.#syncTransport();
    const next = this.state();
    this.#notify(next);
    return next;
  }

  /**
   * Marks the first-run setup telemetry notice as acknowledged (when the person
   * leaves Step 1 of Setup). Only after acknowledgement can queued events
   * flush — if the person opted out during Step 1, nothing is ever sent.
   */
  async acknowledgeNotice(): Promise<DesktopTelemetryState> {
    if (
      !this.#policy.available ||
      this.#noticeAcknowledged ||
      this.#environmentProbeFailed ||
      this.#policy.envDisabledBy !== null
    ) {
      return this.state();
    }
    const persisted = await this.#options.store.update((current) => ({
      ...current,
      noticeAcknowledged: true,
    }));
    this.#persistenceFailed = false;
    this.#noticeAcknowledged = persisted.noticeAcknowledged;
    this.#syncTransport();
    const next = this.state();
    this.#notify(next);
    return next;
  }

  recordAppStarted(input: {
    readonly openedAtLogin: boolean;
    readonly firstLaunch?: boolean;
  }): void {
    if (!this.#acceptsEvents()) return;
    this.#currentUtcDay = utcDayKey(this.#now());
    const firstLaunch =
      input.firstLaunch ?? (this.#options.store.createdThisLaunch() || !this.#noticeAcknowledged);
    this.#enqueueValidated({
      name: "app_started",
      properties: {
        firstLaunch,
        openedAtLogin: input.openedAtLogin,
      },
    });
  }

  record(
    payload: TelemetryEventPayload,
    options: {
      readonly appVersion?: string;
      readonly immediate?: boolean;
      readonly occurredAt?: string;
    } = {},
  ): void {
    if (!this.#acceptsEvents()) return;
    const parsed = TelemetryEventPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    this.#checkUtcDayRollover();
    if (parsed.data.name === "feature_used") {
      if (this.#recordedFeatures.has(parsed.data.properties.feature)) return;
      this.#recordedFeatures.add(parsed.data.properties.feature);
    }
    const parsedAppVersion =
      options.appVersion !== undefined
        ? TelemetryAppVersionSchema.safeParse(options.appVersion.trim())
        : null;
    const parsedOccurredAt =
      options.occurredAt !== undefined ? IsoTimestampSchema.safeParse(options.occurredAt) : null;
    this.#enqueueValidated(parsed.data, {
      ...(parsedAppVersion?.success ? { appVersion: parsedAppVersion.data } : {}),
      ...(options.immediate !== undefined ? { immediate: options.immediate } : {}),
      ...(parsedOccurredAt?.success ? { occurredAt: parsedOccurredAt.data } : {}),
    });
  }

  async flush(): Promise<void> {
    if (this.#activationPromise) {
      await this.#activationPromise;
    }
    await this.#sender?.flush();
  }

  /**
   * Best-effort flush on quit that finishes within its own bounded deadline
   * (strictly shorter than the shutdown step timeout) and NEVER rejects, so a
   * slow or offline telemetry endpoint can never mark app quit as failed.
   */
  async stop(signal?: AbortSignal, maxWaitMs = defaultTelemetryShutdownFlushMs): Promise<void> {
    if (this.#stopped || this.#stopping) return;
    this.#stopping = true;

    // If quitting on a fresh install before Step 1 was left (including when the
    // login-shell probe has not resolved or an env opt-out was active), persist
    // a seedless `noticeAcknowledged: false` record so relaunching stays gated.
    if (!this.#noticeAcknowledged && this.#policy.available) {
      this.#pendingEvents.length = 0;
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardSenderOnly();
      await this.#options.store.persistPendingNotice().catch(() => undefined);
      this.#stopped = true;
      return;
    }

    if (
      this.#environmentPending ||
      this.#environmentProbeFailed ||
      this.#persistenceFailed ||
      this.#policy.envDisabledBy !== null ||
      !this.#preferenceEnabled ||
      (!this.#sender && !this.#activationPromise)
    ) {
      this.#pendingEvents.length = 0;
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardSenderOnly();
      this.#stopped = true;
      return;
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      if (!controller.signal.aborted) {
        const flushWork = (async () => {
          if (this.#activationPromise) {
            await this.#activationPromise;
          }
          if (controller.signal.aborted) return;
          await this.#sender?.flush(controller.signal);
        })();
        await Promise.race([
          flushWork,
          new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            controller.signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(
              () => {
                controller.abort();
                resolve();
              },
              Math.max(0, maxWaitMs),
            );
            timer.unref?.();
          }),
        ]);
      }
    } catch {
      // Shutdown flush is strictly best-effort.
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      this.#stopped = true;
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardAll();
    }
  }

  #acceptsEvents(): boolean {
    return (
      !this.#stopped &&
      !this.#stopping &&
      this.#endpoint !== null &&
      this.#policy.available &&
      this.#policy.envDisabledBy === null &&
      !this.#environmentProbeFailed &&
      !this.#persistenceFailed &&
      this.#preferenceEnabled
    );
  }

  #enqueueValidated(
    payload: TelemetryEventPayload,
    options: {
      readonly appVersion?: string;
      readonly immediate?: boolean;
      readonly occurredAt?: string;
    } = {},
  ): void {
    const now = this.#now();
    const event: TelemetryEvent = {
      ...payload,
      eventId: randomUUID(),
      occurredAt: options.occurredAt ?? now.toISOString(),
    };
    let immediate = options.immediate ?? false;
    if (
      options.immediate === undefined &&
      payload.name === "personal_boot" &&
      payload.properties.outcome !== "ready"
    ) {
      const nowMs = now.getTime();
      if (
        this.#lastImmediateFlushAtMs === null ||
        nowMs - this.#lastImmediateFlushAtMs >= this.#immediateCooldownMs
      ) {
        immediate = true;
        this.#lastImmediateFlushAtMs = nowMs;
      }
    }

    if (this.#sender) {
      this.#sender.enqueue(event, immediate, options.appVersion);
      return;
    }

    // Held awaiting first-run notice acknowledgement, login-shell probe, or initial seed persist.
    const maxQueue = this.#options.maxQueueSize ?? defaultTelemetryMaxQueueSize;
    if (this.#pendingEvents.length >= maxQueue) {
      this.#pendingEvents.shift();
    }
    this.#pendingEvents.push({
      event,
      ...(options.appVersion !== undefined ? { appVersion: options.appVersion } : {}),
      immediate,
    });
  }

  #checkUtcDayRollover(): void {
    if (!this.#acceptsEvents()) return;
    const today = utcDayKey(this.#now());
    if (this.#currentUtcDay === null) {
      this.#currentUtcDay = today;
      return;
    }
    if (today === this.#currentUtcDay) return;
    this.#currentUtcDay = today;
    this.#recordedFeatures.clear();
    this.#enqueueValidated({ name: "app_active", properties: {} });
  }

  #discardSenderOnly(): void {
    if (this.#sender) {
      this.#sender.discard();
      this.#sender = null;
    }
  }

  #discardAll(): void {
    this.#pendingEvents.length = 0;
    this.#discardSenderOnly();
  }

  #syncTransport(): void {
    // Persist seedless `noticeAcknowledged: false` on brand-new packaged Mac
    // installs once env is known (even if env-disabled) so a relaunch after
    // `personal-deployment.v1.json` is written can never skip Step 1.
    if (
      !this.#noticeAcknowledged &&
      !this.#environmentPending &&
      this.#policy.available &&
      !this.#stopped
    ) {
      void this.#options.store.persistPendingNotice().catch(() => undefined);
    }

    if (!this.#acceptsEvents()) {
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardAll();
      return;
    }
    if (this.#environmentPending || !this.#noticeAcknowledged) {
      this.#transportEpoch += 1;
      this.#activationPromise = null;
      this.#discardSenderOnly();
      return;
    }

    if (this.#sender) return;
    if (this.#options.store.isPersisted()) {
      this.#activateSender();
      return;
    }
    if (this.#activationPromise) return;
    const epoch = ++this.#transportEpoch;
    this.#activationPromise = this.#persistAndActivate(epoch);
  }

  async #persistAndActivate(epoch: number): Promise<void> {
    try {
      await this.#options.store.ensurePersisted();
    } catch {
      if (epoch !== this.#transportEpoch) return;
      this.#activationPromise = null;
      this.#persistenceFailed = true;
      this.#discardAll();
      this.#notify(this.state());
      return;
    }
    if (epoch !== this.#transportEpoch) return;
    this.#activationPromise = null;
    if (
      this.#stopped ||
      this.#environmentPending ||
      this.#environmentProbeFailed ||
      this.#persistenceFailed ||
      this.#policy.envDisabledBy !== null ||
      !this.#preferenceEnabled ||
      !this.#noticeAcknowledged
    ) {
      return;
    }
    this.#activateSender();
  }

  #activateSender(): void {
    if (this.#sender || !this.#endpoint) return;
    const record = this.#options.store.read();
    const sender = new TelemetrySender({
      appVersion: normalizedAppVersion(this.#options.appVersion),
      arch: normalizedArch(this.#options.arch),
      dailyCheckIntervalMs:
        this.#options.dailyCheckIntervalMs ?? defaultTelemetryDailyCheckIntervalMs,
      endpoint: this.#endpoint,
      fetch: this.#options.fetch,
      flushIntervalMs: this.#options.flushIntervalMs ?? defaultTelemetryFlushIntervalMs,
      getReleaseChannel: () => this.#releaseChannel,
      installId: deriveTelemetryInstallId(record.installSeed),
      maxBatchSize: this.#options.maxBatchSize ?? defaultTelemetryBatchSize,
      maxQueueSize: this.#options.maxQueueSize ?? defaultTelemetryMaxQueueSize,
      onDailyCheck: () => this.#checkUtcDayRollover(),
      osVersion: coarseOsVersion(this.#options.osVersion),
      platform: normalizedPlatform(this.#options.platform),
      sendTimeoutMs: this.#options.sendTimeoutMs ?? defaultTelemetrySendTimeoutMs,
    });
    this.#sender = sender;

    if (this.#pendingEvents.length > 0) {
      const drained = this.#pendingEvents.splice(0);
      let triggerImmediate = false;
      for (const item of drained) {
        triggerImmediate ||= item.immediate;
        sender.enqueue(item.event, false, item.appVersion);
      }
      if (triggerImmediate) void sender.flush().catch(() => undefined);
    }
  }

  #notify(next: DesktopTelemetryState): void {
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // Listener failures never affect telemetry state persistence.
      }
    }
  }
}
