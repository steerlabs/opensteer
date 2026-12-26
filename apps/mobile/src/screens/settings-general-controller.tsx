import { resolveHostHomeKind, type QuietTaskDays } from "@opensteer/core";
import { useProblemReport } from "@opensteer/client/react";
import { useIsFocused } from "@react-navigation/native";
import { useAppForeground } from "../ui/foreground.js";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Linking } from "react-native";
import type { NotificationPreferences } from "../notifications/push-registration.js";
import { notDone, settingsFooter, useScreenAction, failureWords } from "../ui/client-feedback.js";
import type { MobileClientState } from "../client/mobile-client.js";
import { useMobileSelector } from "../ui/mobile-client-context.js";
import { useMobileNotifications, usePushRegistration } from "../ui/notifications-context.js";
import { GeneralSettingsForm } from "./settings-general-form.js";
import type { QuietTasksSetting, SearchSuggestionsSetting } from "./settings-form.types.js";
import {
  deploymentSettingsModel,
  notificationSettingsModel,
  type NotificationSettingsActionModel,
} from "./settings-model.js";
import { SettingsPageLayout } from "./settings-page-layout.js";
import { useDeploymentUpdate } from "./use-deployment-update.js";
import { useSettingsHost } from "./use-settings-host.js";
import { useInterfaceSetting } from "./settings-interface.js";
import { useManagerSetting } from "./settings-manager.js";

const selectHost = (state: MobileClientState) => state.selection.hostClient;
const selectRow = (state: MobileClientState) => state.selection.row;
const selectStorageFailure = (state: MobileClientState) => state.storageFailure;

export function GeneralSettingsController(): ReactNode {
  const page = "general";
  const notifications = useMobileNotifications();
  const registrationState = usePushRegistration();
  const hostClient = useMobileSelector(selectHost);
  const selectedRow = useMobileSelector(selectRow);
  const storageFailure = useMobileSelector(selectStorageFailure);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [notificationWorking, setNotificationWorking] = useState(false);
  const notificationInFlight = useRef(false);
  const snapshot = useSettingsHost(hostClient);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const { cloudVersion } = useProblemReport(
    resolveHostHomeKind(snapshot?.identityConfig) === "cloud-computer" ? hostClient : null,
    focused && foreground,
  );
  const desktopUpdate = useDeploymentUpdate(
    selectedRow?.deploymentId ?? null,
    selectedRow?.name ?? "",
  );
  const [quietDays, setQuietDays] = useState<QuietTaskDays | null>(null);
  const quietChange = useScreenAction(hostClient, "quiet-task-days", {
    label: "change this setting",
    done: "changed",
    happened: "this setting changed",
    execute: (days: QuietTaskDays) => hostClient!.setQuietTaskDays(days),
    reconcile: async (days) =>
      hostClient?.getSnapshot().quietTaskDays === days
        ? { kind: "confirmed", value: undefined }
        : notDone("changed"),
  });
  const hostQuietDays = snapshot?.quietTaskDays ?? null;
  const quietTasks: QuietTasksSetting | null =
    hostQuietDays === null
      ? null
      : {
          days: quietDays ?? hostQuietDays,
          line: settingsFooter(quietChange.line) ?? null,
          onChange: (days) => {
            if (days === (quietDays ?? hostQuietDays)) return;
            // The choice shows while it's sent, then springs back to what the computer holds.
            setQuietDays(days);
            void quietChange.run(days).finally(() => setQuietDays(null));
          },
        };

  const manager = useManagerSetting(hostClient);
  const preferences = hostClient?.browserPreferences ?? null;
  const [suggesting, setSuggesting] = useState(preferences?.showSearchSuggestions ?? true);
  const searchSuggestions: SearchSuggestionsSetting | null =
    preferences === null || snapshot?.searchSuggestionsAvailable !== true
      ? null
      : {
          enabled: suggesting,
          onChange: (enabled) => {
            preferences.showSearchSuggestions = enabled;
            setSuggesting(enabled);
          },
        };
  const interfaceSetting = useInterfaceSetting(hostClient);
  const deploymentModel = deploymentSettingsModel(selectedRow);
  const notificationModel = notificationSettingsModel(registrationState, notificationWorking);
  const runNotification = useCallback((operation: () => Promise<void>, fallback: string) => {
    if (notificationInFlight.current) return;
    notificationInFlight.current = true;
    setNotificationError(null);
    setNotificationWorking(true);
    void operation()
      .catch((error: unknown) =>
        setNotificationError(failureWords(error, { label: "finish that" }, fallback)),
      )
      .finally(() => {
        notificationInFlight.current = false;
        setNotificationWorking(false);
      });
  }, []);
  const onNotificationAction = useCallback(() => {
    const action = notificationModel?.action ?? null;
    if (action === null || action.disabled) return;
    runNotification(
      notificationOperation(action, notifications.registration),
      notificationFailure(action),
    );
  }, [notificationModel?.action, notifications.registration, runNotification]);
  const onPreferenceChange = useCallback(
    (kind: "approvals" | "run-outcomes", enabled: boolean) => {
      if (notificationInFlight.current) return;
      const current = registrationState.preferences;
      const next: NotificationPreferences =
        kind === "approvals"
          ? { ...current, approvalsEnabled: enabled }
          : { ...current, runOutcomesEnabled: enabled };
      runNotification(
        () => notifications.registration.setPreferences(next),
        "That notification setting did not reach your Opensteer account. Try again.",
      );
    },
    [notifications.registration, registrationState.preferences, runNotification],
  );
  return (
    <>
      <SettingsPageLayout>
        <GeneralSettingsForm
          page={page}
          deployment={deploymentModel}
          desktopUpdate={desktopUpdate}
          notificationError={notificationError}
          notifications={notificationModel}
          onNotificationAction={onNotificationAction}
          onPreferenceChange={onPreferenceChange}
          quietTasks={quietTasks}
          searchSuggestions={searchSuggestions}
          manager={manager}
          interface={interfaceSetting}
          storageError={storageFailure?.message ?? null}
          cloudVersion={cloudVersion}
          version={
            Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "unknown"
          }
        />
      </SettingsPageLayout>
    </>
  );
}
function notificationOperation(
  action: NotificationSettingsActionModel,
  registration: ReturnType<typeof useMobileNotifications>["registration"],
): () => Promise<void> {
  switch (action.kind) {
    case "open-settings":
      return () => Linking.openSettings();
    case "request-permission":
      // Asking to be notified also undoes an earlier Off.
      return async () => void (await registration.choose(true));
    case "retry-notifications":
      return () => registration.sync();
  }
}

function notificationFailure(action: NotificationSettingsActionModel): string {
  switch (action.kind) {
    case "open-settings":
      return "This phone’s settings could not be opened. Open Settings and choose Opensteer.";
    case "request-permission":
      return "This phone did not finish the notification permission request. Try again.";
    case "retry-notifications":
      return "This phone could not register for notifications. Try again.";
  }
}
