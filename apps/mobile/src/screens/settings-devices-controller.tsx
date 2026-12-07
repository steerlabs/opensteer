import { useUnreadableResources } from "@opensteer/client/react";
import { SettingsComputerEnrollment } from "./settings-computer-enrollment.js";
import { Sheet } from "../ui/sheet.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { AddDeviceGuide, addDeviceGuideSections } from "./add-device-guide.js";
import { unwrapRpcResult, type HostClient, type HostSnapshot } from "@opensteer/client/host";
import {
  computerAppDefinitions,
  computerAppPlatformRequirementLabel,
  type IntegrationDefinitionSummaryView,
} from "@opensteer/client/integrations";
import { pluginChangeAffects } from "@opensteer/client/plugins";
import { connectDeviceDraftText } from "@opensteer/client/settings";
import { useNavigation } from "@react-navigation/native";
import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import {
  selectHomeDeploymentId,
  selectHomeExposure,
  selectHomeKind,
  usePhoneHome,
} from "../computers/home-kind.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { useIphoneApps, useIphoneAppsState } from "../iphone-apps/context.js";
import { movePhoneHere } from "../phone-setup/move-phone-here.js";
import { headerActions } from "../navigation-header.js";
import {
  notDone,
  readLine,
  settingsFooter,
  useScreenAction,
  useScreenRead,
  failureWords,
} from "../ui/client-feedback.js";
import { useMobileClient, useHostValue, useMobileState } from "../ui/mobile-client-context.js";
import { useOpenTask } from "./open-task.js";
import { confirmDestructive } from "./confirm.js";
import { phoneLeaves } from "./device-page-model.js";
import { DeviceAppSetupSheet } from "./device-app-setup-sheet.js";
import {
  deviceListSections,
  phoneHere,
  type DeviceListRow,
  type PhoneHere,
} from "./devices-model.js";
import type { NativeSettingsSection } from "./native-settings-page.types.js";
import { otherDevicesSettingsRows } from "./settings-model.js";
import { useSettingsHost } from "./use-settings-host.js";
import { shareMacLink } from "./welcome-model.js";

const machineKinds = ["machine"] as const;

export function DevicesSettingsController(): ReactNode {
  const [adding, setAdding] = useState(false);
  const [settingUp, setSettingUp] = useState<IntegrationDefinitionSummaryView | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const navigation = useNavigation();
  const client = useMobileClient();
  const { rows, selection } = useMobileState();
  const snapshot = useSettingsHost(selection.hostClient);
  const iphone = useIphoneAppsState(useIphoneApps());
  const tasks = useOpenTask(selection.deploymentId, selection.hostClient);
  const host = selection.hostClient;
  const machinesRead = useUnreadableResources(host, machineKinds);
  const deploymentId = selection.deploymentId;
  const overview = useScreenRead(host, {
    key: "devices-overview",
    label: "devices",
    read: host === null ? null : () => host.rpc["devices.overview.get"]({}).then(unwrapRpcResult),
    subscribeInvalidation: (listener) => {
      if (host === null) return () => {};
      const plugins = host.subscribePluginsChanged((change) => {
        if (pluginChangeAffects(change)) listener();
      });
      const machines = onMachinesChanged(host, listener);
      return () => {
        plugins();
        machines();
      };
    },
  });
  const sessions = useScreenRead(host, {
    key: "devices-sessions",
    label: "where you're signed in",
    read: host === null ? null : () => host.rpc["sessions.list"]({}).then(unwrapRpcResult),
    subscribeInvalidation: (listener) =>
      host === null ? () => {} : onMachinesChanged(host, listener),
  });
  const dataTools = useScreenRead(host, {
    key: "device-data-tools",
    label: "device data tools",
    read:
      host === null
        ? null
        : () =>
            Promise.all([
              host.rpc["integrations.get"]({}).then(unwrapRpcResult),
              host.rpc["integration.platform.get"]({}).then(unwrapRpcResult),
            ]).then(([dashboard, platform]) => ({
              connections: dashboard.connections,
              definitions: computerAppDefinitions(
                platform.catalog.map(({ definition }) => definition),
              ),
            })),
    subscribeInvalidation: (listener) =>
      host === null ? () => {} : onMachinesChanged(host, listener),
  });
  const signOutDevice = useScreenAction(host, "device-session-sign-out", {
    label: "sign out that device",
    done: "signed out",
    happened: "that device was signed out",
    execute: (session: Parameters<typeof client.removeHostSession>[0]) =>
      client.removeHostSession(session),
    reconcile: async (session) => {
      if (host === null) return null;
      const listed = unwrapRpcResult(await host.rpc["sessions.list"]({})).sessions;
      return listed.some((row) => row.id === session.id)
        ? notDone("signed out")
        : { kind: "confirmed", value: undefined };
    },
  });
  const waiting = useHostValue(host, selectWaitingThreads, "");
  const iphoneAppsAvailable = useHostValue(host, (value) => value.iphoneAppsAvailable, false);
  const devicesAvailable = useHostValue(host, selectDevicesAvailable, false);
  const homeKind = usePhoneHome({
    exposure: useHostValue(host, selectHomeExposure, undefined),
    homeKind: useHostValue(host, selectHomeKind, undefined),
    deploymentId: useHostValue(host, selectHomeDeploymentId, null),
  }).kind;
  const deploymentName = rows.find((row) => row.deploymentId === deploymentId)?.name ?? "";

  useLayoutEffect(() => {
    navigation.setOptions(
      headerActions({
        right: { icon: "plus", label: "Add a device", onPress: () => setAdding(true) },
      }),
    );
  }, [navigation]);

  const here = useMemo(
    (): PhoneHere =>
      deploymentId === null
        ? { state: "none" }
        : phoneHere({
            deploymentId,
            iphoneAppsAvailable,
            iphone,
            deploymentName: (id) => rows.find((row) => row.deploymentId === id)?.name,
          }),
    [deploymentId, iphone, iphoneAppsAvailable, rows],
  );

  const sections = useMemo(
    () =>
      deviceListSections({
        machines: snapshot?.machines ?? [],
        sessions: sessions.data?.sessions ?? [],
        here,
        noun: thisPhoneNoun,
        home: homeKind,
        deploymentName,
        devicesAvailable,
      }),
    [deploymentName, devicesAvailable, here, homeKind, sessions.data, snapshot?.machines],
  );
  const pluginRows = useMemo(
    () =>
      otherDevicesSettingsRows(
        overview.data?.otherDevices ?? [],
        new Set(waiting.split(" ").filter(Boolean)),
      ),
    [overview.data, waiting],
  );

  const open = (row: DeviceListRow): void => {
    const opens = row.opens;
    if (opens === null || deploymentId === null) return;
    switch (opens.kind) {
      case "device":
        navigation.navigate("SettingsDeviceDetail", { deploymentId, machineId: opens.machineId });
        return;
      case "set-up":
        navigation.navigate("SetUpPhone", { deploymentId });
        return;
      case "use-here": {
        const elsewhere = opens.elsewhereName;
        confirmDestructive({
          title: `Use this ${thisPhoneNoun} here instead?`,
          message: `${phoneLeaves(thisPhoneNoun, elsewhere)} Then you set it up here.`,
          confirm: "Use it here",
          onConfirm: () => {
            setFailure(null);
            void movePhoneHere(client, opens.elsewhere, () =>
              navigation.navigate("SetUpPhone", { deploymentId }),
            ).catch((error: unknown) =>
              setFailure(
                failureWords(
                  error,
                  { label: `move this ${thisPhoneNoun}`, done: "moved" },
                  `This ${thisPhoneNoun} couldn't leave ${elsewhere}.`,
                ),
              ),
            );
          },
        });
        return;
      }
      case "session":
        confirmDestructive({
          title: `Sign out ${row.title}?`,
          message: "It loses access to this Opensteer.",
          confirm: "Sign out",
          onConfirm: () => {
            setFailure(null);
            void signOutDevice.run(opens.session).then((outcome) => {
              if (outcome.kind === "confirmed") sessions.refresh();
            });
          },
        });
        return;
    }
  };

  const answer =
    failure === null
      ? settingsFooter(signOutDevice.line)
      : { text: failure, tone: "danger" as const };
  const missing = settingsFooter(readLine(sessions, sessions.refresh));
  const dataToolsFooter = settingsFooter(readLine(dataTools, dataTools.refresh));
  // Devices that could not be read are said so, with Try again, never listed empty or stale.
  const unreadableDevices: NativeSettingsSection[] = machinesRead.unreadable
    ? [
        {
          key: "devices-unreadable",
          title: "",
          rows: [],
          footer: {
            text: machinesRead.held
              ? "Couldn't refresh your devices. Showing what was last loaded."
              : "Couldn't load your devices.",
            tone: "danger",
            link: { label: "Try again", onPress: machinesRead.retry },
          },
        },
      ]
    : [];
  const nativeSections: NativeSettingsSection[] = [
    ...(answer === undefined ? [] : [{ key: "failure", title: "", rows: [], footer: answer }]),
    ...unreadableDevices,
    // Held devices stay with their controls, under the error.
    ...(machinesRead.unreadable && !machinesRead.held ? [] : sections).map((section) => ({
      key: section.key,
      title: section.title,
      ...(section.footer === null ? {} : { footer: { text: section.footer } }),
      rows: section.rows.flatMap((row) => [
        {
          key: row.key,
          kind: "button" as const,
          label: row.title,
          detail: row.detail,
          symbol: row.symbol,
          ...(row.tone ? { tone: row.tone } : {}),
          opens:
            row.opens !== null && row.opens.kind !== "use-here" && row.opens.kind !== "session",
          onPress: () => open(row),
        },
        ...(row.opens?.kind === "use-here"
          ? [
              {
                key: `${row.key}:use-here`,
                kind: "button" as const,
                label: "Use it here instead",
                onPress: () => open(row),
              },
            ]
          : []),
      ]),
    })),
    ...(sessions.data === null
      ? [
          {
            key: "signed-in-waiting",
            title: "Also signed in",
            rows: missing
              ? []
              : [0, 1, 2].map((index) => ({
                  key: `placeholder:${index}`,
                  kind: "placeholder" as const,
                  label: "Not loaded yet",
                })),
            ...(missing ? { footer: missing } : {}),
          },
        ]
      : []),
    ...(pluginRows.length === 0
      ? []
      : [
          {
            key: "plugins",
            title: "Reached through plugins",
            rows: pluginRows.map((device) => ({
              key: device.key,
              kind: "button" as const,
              label: device.name,
              detail: device.detail,
              symbol: device.symbol,
              opens: true,
              onPress: () => {
                const opens = device.opens;
                if (opens.kind === "task") {
                  tasks.openThread(opens.threadId);
                  return;
                }
                if (deploymentId === null) return;
                navigation.navigate("SettingsOtherDevice", {
                  deploymentId,
                  pluginId: opens.pluginId,
                });
              },
            })),
          },
        ]),
  ];
  if (dataTools.data?.definitions.length || dataToolsFooter)
    nativeSections.push({
      key: "device-data-tools",
      title: "Device data tools",
      rows: (dataTools.data?.definitions ?? []).map((definition) => ({
        key: definition.id,
        kind: "button",
        label: definition.name,
        detail: [computerAppPlatformRequirementLabel(definition), definition.description]
          .filter(Boolean)
          .join(" · "),
        mark: { definitionId: definition.id, name: definition.name },
        onPress: () => setSettingUp(definition),
      })),
      ...(dataToolsFooter ? { footer: dataToolsFooter } : {}),
    });

  return (
    <>
      <NativeSettingsPage sections={nativeSections} />
      {settingUp && dataTools.data && host && deploymentId ? (
        <DeviceAppSetupSheet
          connections={dataTools.data.connections}
          definition={settingUp}
          deploymentId={deploymentId}
          host={host}
          onClose={() => {
            setSettingUp(null);
            dataTools.refresh();
          }}
        />
      ) : null}
      <Sheet open={adding} title="Add a device" onClose={() => setAdding(false)}>
        {adding && selection.hostClient ? (
          <SettingsComputerEnrollment host={selection.hostClient} />
        ) : null}
        <AddDeviceGuide
          sections={addDeviceGuideSections({
            mac: {
              homeName:
                selection.hostClient?.getSnapshot().identityConfig?.deployment.name ??
                deploymentName,
              portalOrigin:
                selection.hostClient?.getSnapshot().identityConfig?.portalOrigin ?? null,
              onShareLink: shareMacLink,
            },
            onConnectSomethingElse: () => {
              setAdding(false);
              void tasks.openNewTask(connectDeviceDraftText);
            },
          })}
        />
      </Sheet>
    </>
  );
}

const selectDevicesAvailable = (snapshot: HostSnapshot): boolean =>
  snapshot.devicesAvailable === true;

/** The Threads with a pending Request, as one string so a change elsewhere re-renders nothing. */
const selectWaitingThreads = (snapshot: HostSnapshot): string =>
  snapshot.threads
    .filter((thread) => thread.pendingRequests > 0)
    .map((thread) => thread.id)
    .join(" ");

/** Calls `listener` when the Host's list of computers moves; their sessions and plugins move with it. */
function onMachinesChanged(host: HostClient, listener: () => void): () => void {
  let revision = host.getSnapshot().machineRevision;
  return host.subscribe(() => {
    const next = host.getSnapshot().machineRevision;
    if (next === revision) return;
    revision = next;
    listener();
  });
}
