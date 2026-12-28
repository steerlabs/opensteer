import {
  parseMobileAgentDeepLink,
  parseMobileAskDeepLink,
  parseMobileThreadDeepLink,
} from "@opensteer/core";
import { z } from "zod";

/**
 * The only field of a push payload this app reads. Everything else the Account
 * sends — `deploymentId`, `threadId`, `requestId`, `kind` — is ignored rather
 * than cross-checked, because a second source of truth about where to go is a
 * second thing that can disagree.
 */
const NotificationPayloadSchema = z.looseObject({ deepLink: z.string().min(1).max(2_048) });

/** The notification payload, as much of it as this app will look at. */
export interface NotificationData {
  readonly data?: unknown;
}

export function notificationDeepLink(payload: NotificationData): string | null {
  const parsed = NotificationPayloadSchema.safeParse(payload.data);
  return parsed.success ? parsed.data.deepLink : null;
}

/** Only presentation and dismissal need to recognize the Thread; taps pass the URL unchanged. */
export function notificationThread(payload: NotificationData) {
  const deepLink = notificationDeepLink(payload);
  return deepLink === null ? null : parseMobileThreadDeepLink(deepLink);
}

/** The Home a notification is from; null when its link cannot be read. */
function notificationDeploymentId(payload: NotificationData): string | null {
  const deepLink = notificationDeepLink(payload);
  if (deepLink === null) return null;
  return (
    (
      parseMobileThreadDeepLink(deepLink) ??
      parseMobileAskDeepLink(deepLink) ??
      parseMobileAgentDeepLink(deepLink)
    )?.deploymentId ?? null
  );
}

/** What the person is looking at right now: a task, or a connected agent's view. */
export type VisibleView =
  | { readonly kind: "task"; readonly deploymentId: string; readonly threadId: string }
  | {
      readonly kind: "agent";
      readonly deploymentId: string;
      readonly connectionId: string;
      /**
       * Which agent asked a Request, as the phone holds it now (null when it holds no such ask):
       * an agent's alert comes with a link that names its Request and not who asked.
       */
      readonly askedBy: (requestId: string) => string | null;
    };

export function sameView(left: VisibleView, right: VisibleView): boolean {
  switch (left.kind) {
    case "task":
      return (
        right.kind === "task" &&
        left.deploymentId === right.deploymentId &&
        left.threadId === right.threadId
      );
    case "agent":
      return (
        right.kind === "agent" &&
        left.deploymentId === right.deploymentId &&
        left.connectionId === right.connectionId
      );
  }
}

/**
 * Whether a notification is news of `view`. A task's names the task in its link. A connected
 * agent's ask comes with a link naming its Request, which the view says is its own or
 * not (`askedBy`); an ask the phone does not hold yet is news of no view.
 */
export function notificationAbout(payload: NotificationData, view: VisibleView): boolean {
  switch (view.kind) {
    case "task": {
      const destination = notificationThread(payload);
      return (
        destination !== null &&
        destination.deploymentId === view.deploymentId &&
        destination.threadId === view.threadId
      );
    }
    case "agent": {
      const deepLink = notificationDeepLink(payload);
      const ask = deepLink === null ? null : parseMobileAskDeepLink(deepLink);
      return (
        ask?.requestId !== undefined &&
        ask.deploymentId === view.deploymentId &&
        view.askedBy(ask.requestId) === view.connectionId
      );
    }
  }
}

/**
 * Whether an incoming notification is worth interrupting with.
 *
 * Telling somebody about the thing they are watching arrive is noise, so it is
 * delivered silently and left in the list. That takes both facts: the view is
 * on screen *and* the screen is showing its latest activity — somebody reading
 * back through older messages did not see this one. News of the Home whose own
 * pop-ups are on screen (`toldBy`) is said there. Anything the destination
 * cannot be read from is presented, because suppressing a notification this app
 * failed to understand would hide it for no reason anybody could discover.
 */
export function shouldPresentNotification(
  payload: NotificationData,
  visible: VisibleView | null,
  atLatest: boolean,
  toldBy: string | null = null,
): boolean {
  if (toldBy !== null && notificationDeploymentId(payload) === toldBy) return false;
  return visible === null || !atLatest || !notificationAbout(payload, visible);
}

/** A notification the system is currently showing, as this app reads it. */
export interface PresentedNotification {
  readonly identifier: string;
  readonly payload: NotificationData;
}

/**
 * Clears what the system is still showing for one view.
 *
 * Opening a view answers every alert about it, and leaving them on the lock
 * screen would ask the person to dismiss the same news twice. Only this
 * view's are cleared: another's alert is still unread work.
 */
export async function dismissViewNotifications(input: {
  readonly dismiss: (identifier: string) => Promise<void>;
  readonly presented: () => Promise<readonly PresentedNotification[]>;
  readonly visible: VisibleView;
}): Promise<void> {
  for (const notification of await input.presented())
    if (notificationAbout(notification.payload, input.visible))
      await input.dismiss(notification.identifier);
}
