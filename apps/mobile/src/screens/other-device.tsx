import { deviceWords } from "@opensteer/client/computers";
import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { usePlugin } from "@opensteer/client/react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { confirmDestructive } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { useOpenTask } from "./open-task.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow } from "./native-settings-page.types.js";
import { usePluginServerSections } from "./plugin-server-sections.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

type Params = StaticScreenProps<{ readonly deploymentId: string; readonly pluginId: string }>;

/** One device that runs no Opensteer, reached through a local server on one of the computers. */
export function OtherDeviceScreen({ route }: Params): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <OtherDevice
      deploymentId={route.params.deploymentId}
      host={host}
      key={`${route.params.deploymentId}:${route.params.pluginId}`}
      pluginId={route.params.pluginId}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function OtherDevice(props: { deploymentId: string; host: HostClient; pluginId: string }) {
  const { deploymentId, host, pluginId } = props;
  const navigation = useNavigation();
  const tasks = useOpenTask(deploymentId, host);
  const overview = usePluginRead(
    host,
    () => host.rpc["devices.overview.get"]({}).then(unwrapRpcResult),
    "other-devices",
    "devices",
  );
  const device = overview.data?.otherDevices?.find((each) => each.pluginId === pluginId) ?? null;
  // The plugin whose server reaches the device: its state, secrets and removal.
  const { plugin, error, retry } = usePlugin(host, pluginId);
  const name = device?.name ?? "this device";
  const server = usePluginServerSections({
    host,
    deploymentId,
    pluginId,
    name,
    server: plugin?.server ?? null,
  });
  const removal = usePluginAction(
    host,
    `other-device:${pluginId}`,
    "remove this device",
    "removed",
  );
  if (!device)
    return (
      <NativeSettingsPage
        sections={[
          {
            key: "gone",
            title: "",
            rows: [
              {
                key: "gone",
                kind: "text",
                label: overview.data
                  ? "This device isn't here any more."
                  : (overview.error ?? "Loading…"),
              },
            ],
          },
        ]}
      />
    );
  const computer = device.computer;
  const setupThreadId = device.setupThreadId;
  const setupTitle = setupThreadId
    ? (host.getSnapshot().threads.find(({ id }) => id === setupThreadId)?.title ?? null)
    : null;
  const rows: NativeSettingsRow[] = [
    { key: "name", kind: "text", label: device.name },
    ...(error
      ? [
          {
            key: "plugin-error",
            kind: "status" as const,
            tone: "bad" as const,
            label: presentClientIssue(error).title,
          },
          { key: "plugin-retry", kind: "button" as const, label: "Try again", onPress: retry },
        ]
      : []),
    ...(device.issue
      ? [{ key: "issue", kind: "status" as const, tone: "attention" as const, label: device.issue }]
      : []),
    ...(computer
      ? [
          {
            key: "computer",
            kind: "button" as const,
            label: `Through ${computer.name}`,
            detail:
              computer.status === "online"
                ? deviceWords("devices.status.awake")
                : `Waiting for ${computer.name}`,
            opens: true,
            onPress: () =>
              navigation.navigate("SettingsDeviceDetail", { deploymentId, machineId: computer.id }),
          },
        ]
      : []),
    ...(setupThreadId
      ? [
          {
            key: "setup",
            kind: "button" as const,
            label: setupTitle ? `Set up in ${setupTitle}` : "Set up in a task",
            opens: true,
            onPress: () => tasks.openThread(setupThreadId),
          },
        ]
      : []),
  ];
  return (
    <>
      <NativeSettingsPage
        sections={[
          { key: "device", title: "Device", rows },
          ...server.sections,
          ...(plugin
            ? [
                {
                  key: "remove",
                  title: "",
                  rows: [
                    {
                      key: "remove",
                      kind: "button" as const,
                      label: `Remove ${device.name}`,
                      destructive: true,
                      disabled: removal.pending !== null,
                      onPress: () =>
                        confirmDestructive({
                          title: `Remove ${device.name}?`,
                          message:
                            "Agents can no longer use it. What it saved on its computer, such as a sign-in, is deleted.",
                          confirm: "Remove",
                          onConfirm: () =>
                            removal.run("remove", async () => {
                              await host.dispatch({
                                type: "plugins.remove",
                                pluginId,
                                idempotencyKey: mutationIdempotencyKey("plugins.remove"),
                              });
                              navigation.goBack();
                            }),
                        }),
                    },
                  ],
                  ...(removal.footer ? { footer: removal.footer } : {}),
                },
              ]
            : []),
        ]}
      />
      {server.sheet}
    </>
  );
}
