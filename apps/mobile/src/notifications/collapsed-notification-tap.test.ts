import { describe, expect, it, vi } from "vitest";
import { createExpoNotificationPort, type ExpoNotificationsLike } from "./notification-port.js";

type ResponseListener = Parameters<
  ExpoNotificationsLike["addNotificationResponseReceivedListener"]
>[0];
type Response = Parameters<ResponseListener>[0];

function createFixture() {
  let retained: Response | null = null;
  let emit!: ResponseListener;
  const clear = vi.fn(() => {
    retained = null;
  });
  const notifications: ExpoNotificationsLike = {
    AndroidImportance: { DEFAULT: 5 },
    DEFAULT_ACTION_IDENTIFIER: "expo.modules.notifications.actions.DEFAULT",
    addNotificationResponseReceivedListener: (listener) => {
      emit = listener;
      return { remove: () => undefined };
    },
    addPushTokenListener: () => ({ remove: () => undefined }),
    clearLastNotificationResponse: clear,
    dismissNotificationAsync: async () => undefined,
    getDevicePushTokenAsync: async () => ({ data: "f".repeat(64), type: "ios" }),
    getLastNotificationResponse: () => retained,
    getPermissionsAsync: async () => ({ canAskAgain: false, granted: true }),
    getPresentedNotificationsAsync: async () => [],
    requestPermissionsAsync: async () => ({ canAskAgain: false, granted: true }),
    setNotificationChannelAsync: async () => null,
    setNotificationHandler: () => undefined,
  };
  const instance = createExpoNotificationPort({
    application: {
      ApplicationReleaseType: { APP_STORE: 5 },
      getIosPushNotificationServiceEnvironmentAsync: async () => "production",
      getIosApplicationReleaseTypeAsync: async () => 5,
    },
    androidPushConfigured: true,
    brandColor: "#e6beb0",
    channelName: "Opensteer",
    notifications,
    platform: "ios",
    registry: { register: async (_id, request) => request, unregister: async () => undefined },
    signedInSubject: async () => null,
  });
  return {
    clear,
    instance,
    tap(response: Response) {
      retained = response;
      emit(response);
    },
  };
}

function collapsedResponse(
  identifier: string,
  deepLink: string,
  extra: { readonly date?: number; readonly notificationId?: string } = {},
): Response {
  return {
    actionIdentifier: "expo.modules.notifications.actions.DEFAULT",
    notification: {
      ...(extra.date === undefined ? {} : { date: extra.date }),
      request: {
        identifier,
        content: {
          data: {
            deepLink,
            ...(extra.notificationId === undefined ? {} : { notificationId: extra.notificationId }),
          },
        },
      },
    },
  };
}

describe("successive collapsed notification taps", () => {
  const dep = "dep_00000000-0000-4000-8000-000000000001";
  const thread = "thr_00000000-0000-4000-8000-000000000002";

  it("opens each successive collapsed reply notification in the same thread", async () => {
    const f = createFixture();
    const opened: string[] = [];
    f.instance.onOpened(({ deepLink }) => {
      opened.push(deepLink);
    });
    const collapseId = "osn1_thread_reply_collapse_id";
    const first = `com.opensteer.mobile:/deployments/${dep}/threads/${thread}?messageId=msg_00000000-0000-4000-8000-000000000001`;
    const second = `com.opensteer.mobile:/deployments/${dep}/threads/${thread}?messageId=msg_00000000-0000-4000-8000-000000000002`;

    f.tap(collapsedResponse(collapseId, first, { date: 1_700_000_001 }));
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(1));

    f.tap(collapsedResponse(collapseId, second, { date: 1_700_000_002 }));
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(2));

    expect(opened).toEqual([first, second]);
  });

  it("opens later collapsed failure notifications with the same link while deduping replays", async () => {
    const f = createFixture();
    const opened: string[] = [];
    f.instance.onOpened(({ deepLink }) => {
      opened.push(deepLink);
    });
    const collapseId = "osn1_thread_failure_collapse_id";
    const link = `com.opensteer.mobile:/deployments/${dep}/threads/${thread}`;

    f.tap(collapsedResponse(collapseId, link, { date: 1_700_000_010, notificationId: "ntf_1" }));
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(1));

    const later = collapsedResponse(collapseId, link, {
      date: 1_700_000_020,
      notificationId: "ntf_2",
    });
    f.tap(later);
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(2));

    // Replaying the exact same response is deduplicated.
    f.tap(later);
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(3));

    // Distinct notificationId even within the same timestamp still opens.
    f.tap(collapsedResponse(collapseId, link, { date: 1_700_000_020, notificationId: "ntf_3" }));
    await vi.waitFor(() => expect(f.clear).toHaveBeenCalledTimes(4));

    expect(opened).toEqual([link, link, link]);
  });
});
