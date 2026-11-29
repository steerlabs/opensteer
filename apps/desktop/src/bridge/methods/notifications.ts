import { desktopWindowForContents } from "../../app/electron-window.js";
import { DesktopNotificationPresenter } from "../../app/desktop-notifications.js";
import { app, Notification } from "electron";
import {
  DesktopBadgeCountInputSchema,
  DesktopNotificationPreferenceInputSchema,
  DesktopNotificationResultSchema,
  DesktopNotificationSupportSchema,
  DesktopNotificationTargetSchema,
  DesktopNotificationTestResultSchema,
  type DesktopNotificationTestResult,
} from "@opensteer/protocol/desktop";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

/**
 * Fallback process-wide presenter used when no explicit presenter is wired
 * (e.g. isolated bridge unit tests). Production main injects one shared with
 * `DesktopNotificationService` so IPC and background streams share dedupe.
 */
const fallbackPresenter = new DesktopNotificationPresenter({
  onActivate: () => undefined,
});

export const handleGetNotificationSupport =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return DesktopNotificationSupportSchema.parse({ supported: Notification.isSupported() });
  };

/** Only the bundled main frame can ask for an alert, and only about its own Deployment's ids. */
export const handleShowNotification =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const target = DesktopNotificationTargetSchema.parse(envelope.input);
    const presenter = context.options.notifications.presenter ?? fallbackPresenter;
    const sender = event.sender;
    const status = presenter.show(target, {
      onClick: () => {
        if (!sender.isDestroyed()) {
          const window = desktopWindowForContents(sender);
          if (window && !window.isDestroyed()) {
            if (window.isMinimized()) window.restore();
            window.show();
            window.focus();
          }
          sender.send(desktopBridgeChannels.notificationActivated, target);
          return;
        }
        // The window was closed and destroyed after the alert was shown:
        // recreate it through main's activation path.
        void Promise.resolve(context.options.notifications.activate?.(target)).catch(
          () => undefined,
        );
      },
    });
    return DesktopNotificationResultSchema.parse({ status });
  };

/** Test notifications not yet settled, held so Electron cannot collect one before it answers. */
const pendingTests = new Set<Notification>();
const testSettleTimeoutMs = 15_000;

/**
 * One real notification. `sent` means the system took it for delivery, which
 * it also does for a person who turned notifications off, so it says nothing
 * about permission; `failed` is the system refusing it outright, as macOS does
 * for an app it will not schedule notifications for.
 */
export const handleTestNotification =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (!Notification.isSupported()) {
      return DesktopNotificationTestResultSchema.parse({ outcome: "unsupported" });
    }
    const notification = new Notification({
      body: "You'll hear from your agents like this.",
      title: "Notifications are on",
    });
    pendingTests.add(notification);
    return new Promise<DesktopNotificationTestResult>((resolvePromise) => {
      const settle = (outcome: DesktopNotificationTestResult["outcome"]) => {
        if (!pendingTests.delete(notification)) return;
        clearTimeout(timeout);
        resolvePromise(DesktopNotificationTestResultSchema.parse({ outcome }));
      };
      const timeout = setTimeout(() => settle("failed"), testSettleTimeoutMs);
      notification.once("show", () => settle("sent"));
      notification.once("failed", () => settle("failed"));
      try {
        notification.show();
      } catch {
        settle("failed");
      }
    });
  };

export const handleOpenNotificationSettings =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    await context.options.notifications.openSettings();
  };

/** The dock count on macOS, and the launcher count where a Linux desktop draws one. */
export const handleSetNotificationPreference =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { deploymentId, enabled } = DesktopNotificationPreferenceInputSchema.parse(
      envelope.input,
    );
    await context.options.notifications.setPreference?.(deploymentId, enabled);
  };

export const handleSetBadgeCount =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { count, deploymentId } = DesktopBadgeCountInputSchema.parse(envelope.input);
    app.setBadgeCount(count);
    context.options.notifications.badgeCount?.(count, deploymentId);
  };
