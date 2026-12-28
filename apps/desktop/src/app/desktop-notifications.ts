import { readFile } from "node:fs/promises";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import { apiVersionForHost } from "@opensteer/deployment-authority";
import { HostToClientMessageSchema, unsupportedVersionCloseCode } from "@opensteer/protocol";
import {
  DesktopNotificationTargetSchema,
  type DesktopHostWebSocketEvent,
  type DesktopHomeVerification,
  type DesktopNotificationTarget,
} from "@opensteer/protocol/desktop";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { Notification } from "electron";
import { z } from "zod";

const maxShownNotifications = 512;
const maxOpenNotifications = 64;
const initialReconnectDelayMs = 2_000;
const maxReconnectDelayMs = 30_000;
/** Synthetic owner id reserved for main-process notification streams (Electron webContents ids start at 1). */
export const desktopNotificationSocketOwnerId = 0;

export interface DesktopOsNotification {
  close(): void;
  once(event: "click" | "close", listener: () => void): unknown;
  show(): void;
}

export interface DesktopNotificationPresenterOptions {
  readonly createNotification?: (input: {
    readonly body: string;
    readonly title: string;
  }) => DesktopOsNotification;
  readonly isSupported?: () => boolean;
  readonly onActivate: (target: DesktopNotificationTarget) => void | Promise<void>;
}

/**
 * Single process-wide owner of OS notification deduplication and per-thread
 * replacement. Shared by both Electron main's background streams (when the
 * window is closed or for non-selected Homes) and the open window's IPC bridge,
 * so a notification can never be shown twice across window open/close transitions.
 */
export class DesktopNotificationPresenter {
  readonly #createNotification: NonNullable<
    DesktopNotificationPresenterOptions["createNotification"]
  >;
  readonly #isSupported: () => boolean;
  readonly #onActivate: DesktopNotificationPresenterOptions["onActivate"];
  readonly #shown = new Set<string>();
  readonly #open = new Map<string, DesktopOsNotification>();

  constructor(options: DesktopNotificationPresenterOptions) {
    this.#createNotification = options.createNotification ?? ((input) => new Notification(input));
    this.#isSupported = options.isSupported ?? (() => Notification.isSupported());
    this.#onActivate = options.onActivate;
  }

  isSupported(): boolean {
    return this.#isSupported();
  }

  show(
    input: DesktopNotificationTarget,
    options?: { readonly onClick?: () => void },
  ): "shown" | "unsupported" {
    const target = DesktopNotificationTargetSchema.parse(input);
    if (!this.#isSupported()) return "unsupported";
    const shownKey = `${target.deploymentId}:${target.notificationId}`;
    if (this.#shown.has(shownKey)) return "shown";
    this.#shown.add(shownKey);
    if (this.#shown.size > maxShownNotifications) {
      const oldest = this.#shown.values().next().value;
      if (oldest !== undefined) this.#shown.delete(oldest);
    }

    const threadKey =
      target.kind === "agent-access"
        ? `${target.deploymentId}:${target.notificationId}`
        : target.kind === "device-connected"
          ? `${target.deploymentId}:device:${target.deviceId ?? target.notificationId}`
          : `${target.deploymentId}:${target.threadId}`;
    const notification = this.#createNotification({ body: target.body, title: target.title });
    const release = () => {
      if (this.#open.get(threadKey) === notification) this.#open.delete(threadKey);
    };
    notification.once("close", release);
    notification.once("click", () => {
      release();
      if (options?.onClick) {
        options.onClick();
        return;
      }
      void Promise.resolve(this.#onActivate(target)).catch(() => undefined);
    });
    try {
      notification.show();
    } catch (error) {
      this.#shown.delete(shownKey);
      throw error;
    }
    const previous = this.#open.get(threadKey);
    this.#open.delete(threadKey);
    this.#open.set(threadKey, notification);
    previous?.close();
    if (this.#open.size > maxOpenNotifications) {
      const oldest = this.#open.entries().next().value;
      if (oldest) {
        this.#open.delete(oldest[0]);
        oldest[1].close();
      }
    }
    return "shown";
  }

  closeAll(): void {
    for (const notification of this.#open.values()) notification.close();
    this.#open.clear();
  }
}

export interface DesktopNotificationTransport {
  openWebSocket(
    ownerId: number,
    input: { readonly expectedDeploymentId: DeploymentId; readonly path: "/v1/realtime" },
    onEvent: (event: DesktopHostWebSocketEvent) => void,
    options?: { readonly allowBackground?: boolean },
  ): Promise<{ readonly connectionId: string }>;
  sendWebSocket(
    ownerId: number,
    input: { readonly connectionId: string; readonly type: "text"; readonly data: string },
  ): void;
  closeWebSocket(
    ownerId: number,
    input: { readonly connectionId: string; readonly code?: number; readonly reason?: string },
  ): void;
}

export interface DesktopNotificationDeployment {
  readonly currentApiVersion?: number | undefined;
  readonly deploymentId: DeploymentId;
  readonly signedOut?: boolean;
}

export interface DesktopNotificationServiceOptions {
  readonly reverifyHome?: (deploymentId: DeploymentId) => Promise<DesktopHomeVerification>;
  readonly deployments: () => readonly DesktopNotificationDeployment[];
  readonly selectedDeploymentId: () => DeploymentId | null;
  readonly isEnabled?: (deploymentId: DeploymentId) => boolean;
  readonly localDeviceId?: (deploymentId: DeploymentId) => string | null;
  readonly presenter: Pick<DesktopNotificationPresenter, "show">;
  readonly transport: DesktopNotificationTransport;
  readonly schedule?: (run: () => void, delayMs: number) => () => void;
  readonly log?: (
    event: string,
    fields: Readonly<Record<string, string | number | boolean>>,
  ) => void;
}

interface HomeStreamState {
  apiVersion: number;
  readonly deploymentId: DeploymentId;
  connectionId: string | null;
  connecting: boolean;
  generation: number;
  reconnectDelayMs: number;
  cancelReconnect: (() => void) | null;
  authStopped: boolean;
  legacyAttach: boolean;
}

/**
 * Maintains lightweight `/v1/realtime` (`interests: []`) notification streams in
 * Electron main so the Desktop app can destroy its hidden renderer window when
 * closed or launched at login while still delivering OS notifications for every
 * signed-in Home.
 *
 * While the main window is open, the renderer owns the selected Home's socket
 * (and suppresses alerts for the thread the person is actively reading), so this
 * service drops its own socket for the selected Home and covers background Homes.
 * When the window closes, this service immediately covers every signed-in Home.
 */
export class DesktopNotificationService {
  readonly #options: DesktopNotificationServiceOptions;
  readonly #schedule: NonNullable<DesktopNotificationServiceOptions["schedule"]>;
  readonly #streams = new Map<DeploymentId, HomeStreamState>();
  #windowOpen = false;
  #disposed = false;

  constructor(options: DesktopNotificationServiceOptions) {
    this.#options = options;
    this.#schedule =
      options.schedule ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  setWindowOpen(open: boolean): void {
    if (this.#disposed || this.#windowOpen === open) return;
    this.#windowOpen = open;
    this.sync();
  }

  /** Reconciles open background streams with the current Home catalog and window state. */
  sync(): void {
    if (this.#disposed) return;
    const selected = this.#windowOpen ? this.#options.selectedDeploymentId() : null;
    const desired = new Map<DeploymentId, number>();
    for (const entry of this.#options.deployments()) {
      if (entry.signedOut) continue;
      if (selected && entry.deploymentId === selected) continue;
      if (this.#options.isEnabled && !this.#options.isEnabled(entry.deploymentId)) continue;
      desired.set(entry.deploymentId, apiVersionForHost(entry.currentApiVersion));
    }

    for (const [deploymentId, stream] of this.#streams) {
      if (!desired.has(deploymentId)) {
        this.#teardown(stream);
        this.#streams.delete(deploymentId);
      }
    }

    for (const [deploymentId, apiVersion] of desired) {
      const existing = this.#streams.get(deploymentId);
      if (existing) {
        existing.apiVersion = apiVersion;
        if (existing.authStopped) {
          existing.authStopped = false;
          existing.reconnectDelayMs = initialReconnectDelayMs;
          this.#connect(existing);
        }
        continue;
      }
      const stream: HomeStreamState = {
        apiVersion,
        deploymentId,
        connectionId: null,
        connecting: false,
        generation: 0,
        reconnectDelayMs: initialReconnectDelayMs,
        cancelReconnect: null,
        authStopped: false,
        legacyAttach: false,
      };
      this.#streams.set(deploymentId, stream);
      this.#connect(stream);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const stream of this.#streams.values()) this.#teardown(stream);
    this.#streams.clear();
  }

  #teardown(stream: HomeStreamState): void {
    stream.generation += 1;
    stream.connecting = false;
    stream.cancelReconnect?.();
    stream.cancelReconnect = null;
    const connectionId = stream.connectionId;
    stream.connectionId = null;
    if (connectionId) {
      try {
        this.#options.transport.closeWebSocket(desktopNotificationSocketOwnerId, {
          connectionId,
          code: 1_000,
          reason: "Client closed",
        });
      } catch {
        // Socket may already be closed.
      }
    }
  }

  #connect(stream: HomeStreamState, verifiedRetry = false): void {
    if (this.#disposed || stream.connecting || stream.connectionId || stream.authStopped) return;
    stream.cancelReconnect?.();
    stream.cancelReconnect = null;
    stream.connecting = true;
    const generation = ++stream.generation;
    let closed = false;
    let opened = false;
    let attached = false;
    let receivedFrame = false;

    const sendAttachIfReady = () => {
      if (this.#disposed || stream.generation !== generation || closed || !opened || attached) {
        return;
      }
      const connectionId = stream.connectionId;
      if (!connectionId) return;
      attached = true;
      stream.reconnectDelayMs = initialReconnectDelayMs;
      const attachPayload = {
        type: "client.attach",
        apiVersion: stream.apiVersion,
        generation: 1,
        interests: [],
        installed: {},
        ...(stream.legacyAttach ? {} : { notificationsOnly: true }),
      };
      try {
        this.#options.transport.sendWebSocket(desktopNotificationSocketOwnerId, {
          connectionId,
          type: "text",
          data: JSON.stringify(attachPayload),
        });
        this.#options.log?.("desktop.notifications.attached", {
          deploymentId: stream.deploymentId,
          notificationsOnly: !stream.legacyAttach,
        });
      } catch (error) {
        this.#options.log?.("desktop.notifications.attach-failed", {
          deploymentId: stream.deploymentId,
          reason: error instanceof Error ? error.name : "unknown",
        });
        closed = true;
        this.#closeAndRetry(stream, generation, false);
      }
    };

    const onEvent = (event: DesktopHostWebSocketEvent) => {
      if (this.#disposed || stream.generation !== generation) return;
      if (event.type === "open") {
        opened = true;
        sendAttachIfReady();
        return;
      }
      if (event.type === "text") {
        receivedFrame = true;
        this.#handleFrame(stream.deploymentId, event.data);
        return;
      }
      if (event.type === "close") {
        closed = true;
        stream.connectionId = null;
        stream.connecting = false;
        // Older Hosts reject the additive `notificationsOnly` field with 1008
        // on the first attach before sending any frame; fall back once.
        if (event.code === 1_008 && attached && !receivedFrame && !stream.legacyAttach) {
          stream.legacyAttach = true;
          this.#connect(stream, verifiedRetry);
          return;
        }
        if (
          event.code === unsupportedVersionCloseCode &&
          !verifiedRetry &&
          !receivedFrame &&
          this.#options.reverifyHome
        ) {
          stream.connecting = true;
          void this.#options
            .reverifyHome(stream.deploymentId)
            .catch(() => "unreachable" as const)
            .then((result) => {
              if (this.#disposed || stream.generation !== generation) return;
              stream.connecting = false;
              if (typeof result === "string") {
                this.#scheduleOrStop(stream, generation, result !== "unreachable");
                return;
              }
              stream.apiVersion = apiVersionForHost(result.currentApiVersion);
              this.#connect(stream, true);
            });
          return;
        }
        const terminal = isTerminalClose(event.code, event.reason);
        this.#scheduleOrStop(stream, generation, terminal);
      }
    };

    void this.#options.transport
      .openWebSocket(
        desktopNotificationSocketOwnerId,
        { expectedDeploymentId: stream.deploymentId, path: "/v1/realtime" },
        onEvent,
        { allowBackground: true },
      )
      .then(
        ({ connectionId }) => {
          if (this.#disposed || stream.generation !== generation || closed) {
            try {
              this.#options.transport.closeWebSocket(desktopNotificationSocketOwnerId, {
                connectionId,
                code: 1_000,
                reason: "Client closed",
              });
            } catch {
              // Ignore already-closed sockets.
            }
            return;
          }
          stream.connecting = false;
          stream.connectionId = connectionId;
          sendAttachIfReady();
        },
        (error: unknown) => {
          if (this.#disposed || stream.generation !== generation) return;
          stream.connecting = false;
          stream.connectionId = null;
          const terminal = isSessionEndedError(error);
          this.#options.log?.("desktop.notifications.open-failed", {
            deploymentId: stream.deploymentId,
            reason: error instanceof Error ? error.name : "unknown",
            terminal,
          });
          this.#scheduleOrStop(stream, generation, terminal);
        },
      );
  }

  #closeAndRetry(stream: HomeStreamState, generation: number, authEnded: boolean): void {
    const connectionId = stream.connectionId;
    stream.connectionId = null;
    stream.connecting = false;
    if (connectionId) {
      try {
        this.#options.transport.closeWebSocket(desktopNotificationSocketOwnerId, {
          connectionId,
          code: 1_000,
          reason: "Client closed",
        });
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.#scheduleOrStop(stream, generation, authEnded);
  }

  #scheduleOrStop(stream: HomeStreamState, generation: number, authEnded: boolean): void {
    if (this.#disposed || stream.generation !== generation) return;
    if (authEnded) {
      // Stop reconnecting on session expiry / revocation until the next catalog
      // or sign-in sync triggers a fresh connection.
      stream.authStopped = true;
      return;
    }
    const delayMs = stream.reconnectDelayMs;
    stream.reconnectDelayMs = Math.min(stream.reconnectDelayMs * 2, maxReconnectDelayMs);
    stream.cancelReconnect?.();
    stream.cancelReconnect = this.#schedule(() => {
      if (this.#disposed || stream.generation !== generation) return;
      stream.cancelReconnect = null;
      this.#connect(stream);
    }, delayMs);
  }

  #handleFrame(deploymentId: DeploymentId, raw: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }
    if (
      typeof parsedJson !== "object" ||
      parsedJson === null ||
      (parsedJson as { type?: unknown }).type !== "host.notification"
    ) {
      return;
    }
    const frame = HostToClientMessageSchema.safeParse(parsedJson);
    if (!frame.success || frame.data.type !== "host.notification") return;
    const notification = frame.data.notification;
    if (
      notification.kind === "device-connected" &&
      notification.deviceId &&
      this.#options.localDeviceId?.(deploymentId) === notification.deviceId
    ) {
      return;
    }
    const target = DesktopNotificationTargetSchema.safeParse({
      body: notification.body,
      deploymentId: DeploymentIdSchema.parse(deploymentId),
      ...(notification.agentConnectionId
        ? { agentConnectionId: notification.agentConnectionId }
        : {}),
      ...(notification.deviceId ? { deviceId: notification.deviceId } : {}),
      kind: notification.kind,
      messageId: notification.messageId,
      notificationId: notification.id,
      requestId: notification.requestId,
      threadId: notification.threadId,
      title: notification.title,
    });
    if (!target.success) return;
    try {
      this.#options.presenter.show(target.data);
    } catch (error) {
      this.#options.log?.("desktop.notifications.show-failed", {
        deploymentId,
        reason: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

function isTerminalClose(code: number | undefined, reason: string | undefined): boolean {
  if (code === 4401 || code === 4403 || code === 1008 || code === unsupportedVersionCloseCode) {
    return true;
  }
  if (!reason) return false;
  return /session-ended|unauthorized|forbidden|authentication/iu.test(reason);
}

function isSessionEndedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  return code === "unauthorized" || code === "forbidden" || code === "deployment-changed";
}

const NotificationPreferencesFileSchema = z.strictObject({
  mutedDeploymentIds: z.array(DeploymentIdSchema).max(256),
});

/**
 * Persists per-Home desktop notification mute flags in Electron main so
 * background notification streams respect the person's Settings -> Devices
 * toggle even after the renderer window has been closed and destroyed.
 */
export class DesktopNotificationPreferences {
  readonly #filePath: string;
  readonly #muted = new Set<DeploymentId>();

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  isEnabled(deploymentId: DeploymentId): boolean {
    return !this.#muted.has(deploymentId);
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.#filePath, "utf8");
      const parsed = NotificationPreferencesFileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return;
      this.#muted.clear();
      for (const id of parsed.data.mutedDeploymentIds) this.#muted.add(id);
    } catch {
      // Missing or unreadable preferences default to notifications enabled.
    }
  }

  async setEnabled(deploymentId: DeploymentId, enabled: boolean): Promise<void> {
    if (enabled) this.#muted.delete(deploymentId);
    else this.#muted.add(deploymentId);
    await replacePrivateFileAtomically(
      this.#filePath,
      `${JSON.stringify({ mutedDeploymentIds: [...this.#muted] })}\n`,
    );
  }
}
