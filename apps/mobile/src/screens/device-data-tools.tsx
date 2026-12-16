import {
  pluginAccessChoices,
  pluginLocalToolAddress,
  pluginLocalToolSummary,
  setPluginAccess,
  type PluginAccess,
} from "@opensteer/client/plugins";
import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { PluginLocalToolView } from "@opensteer/protocol";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useState, type ReactNode } from "react";
import { Alert } from "react-native";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { useAccessRead, missingAccess } from "./access-settings.js";
import { PluginPage } from "./plugin-detail.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

/** The device data app ID prefix; the rest is its connection on the device. */
const deviceAppPrefix = "app_device_";

/** A device data app under Devices: the tools it gives agents, their access, and turning it off. */
export function DeviceDataToolsScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string; readonly id: string }>): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  const access = useAccessRead(host);
  if (host && access.available) {
    // Previously saved destinations named a device connection. Resolve it
    // to its plugin source without offering a second set of controls.
    const connectionId = route.params.id.startsWith(deviceAppPrefix)
      ? route.params.id.slice(deviceAppPrefix.length)
      : route.params.id;
    for (const plugin of access.view?.plugins ?? []) {
      const source = plugin.sources.find(
        (s) =>
          s.grantTarget?.kind === "device-account" &&
          s.grantTarget.integrationConnectionId === connectionId,
      );
      if (source)
        return (
          <PluginPage
            host={host}
            deploymentId={route.params.deploymentId}
            pluginId={plugin.pluginId}
            source={source.source}
            initialWebhook={null}
          />
        );
    }
    return (
      <NativeSettingsPage
        sections={access.view ? [...access.status, missingAccess()] : access.status}
      />
    );
  }
  return host ? (
    <DataTools deploymentId={route.params.deploymentId} host={host} id={route.params.id} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function DataTools({
  deploymentId,
  host,
  id,
}: {
  deploymentId: string;
  host: HostClient;
  id: string;
}) {
  const read = usePluginRead(
    host,
    () => host.rpc["devices.data-tools.get"]({ id }).then(unwrapRpcResult),
    `device-data-tools:${id}`,
    "this app",
  );
  const action = usePluginAction(host, `device-data-tools:${id}`, "change access", "changed");
  const [chosen, setChosen] = useState<PluginAccess | null>(null);
  const tool = read.data;
  if (!tool)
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
                label:
                  read.issue?.reason === "not_found"
                    ? "This isn't available to agents anymore."
                    : (read.error ?? "Loading…"),
              },
            ],
          },
        ]}
      />
    );
  return (
    <DataToolsPage
      action={action}
      chosen={chosen}
      deploymentId={deploymentId}
      host={host}
      onChoose={setChosen}
      tool={tool}
    />
  );
}

function DataToolsPage({
  action,
  chosen,
  deploymentId,
  host,
  onChoose,
  tool,
}: {
  action: ReturnType<typeof usePluginAction>;
  chosen: PluginAccess | null;
  deploymentId: string;
  host: HostClient;
  onChoose: (access: PluginAccess) => void;
  tool: PluginLocalToolView;
}) {
  const navigation = useNavigation();
  const access = action.pending ? (chosen ?? tool.access) : tool.access;
  const connectionId = tool.id.startsWith(deviceAppPrefix)
    ? tool.id.slice(deviceAppPrefix.length)
    : null;
  const computer = tool.computer;
  return (
    <NativeSettingsPage
      sections={[
        {
          key: "about",
          title: "Device data app",
          rows: [
            {
              key: "title",
              kind: "text",
              label: tool.title,
              detail: computer ? `On ${computer.name}` : "No device",
            },
            ...(tool.unavailable
              ? [
                  {
                    key: "unavailable",
                    kind: "status" as const,
                    tone: "attention" as const,
                    label: tool.unavailable,
                  },
                ]
              : []),
          ],
        },
        {
          key: "access",
          title: "Agent access",
          rows: [
            {
              key: "access",
              kind: "chips",
              label: "Agents may use",
              value: access,
              choices: pluginAccessChoices,
              onChange: (value) => {
                const next = value as PluginAccess;
                onChoose(next);
                action.run("access", () => setPluginAccess(host, tool.id, next));
              },
            },
          ],
          footer: action.footer ?? {
            text: pluginAccessChoices.find(({ value }) => value === access)!.detail,
          },
        },
        {
          key: "tools",
          title: "Tools",
          footer: {
            text: `In a program, agents reach these as ${pluginLocalToolAddress(tool)}.`,
          },
          rows: tool.tools.length
            ? tool.tools.map((entry) => ({
                key: entry.name,
                kind: "text" as const,
                label: entry.name,
                detail: entry.readOnly ? "Reads" : "Writes",
              }))
            : [{ key: "none", kind: "text", label: pluginLocalToolSummary(tool) }],
        },
        {
          key: "device",
          title: "",
          rows: [
            ...(computer
              ? [
                  {
                    key: "computer",
                    kind: "button" as const,
                    label: `Manage ${computer.name}`,
                    detail: "What this device lets agents read and change",
                    opens: true,
                    onPress: () =>
                      navigation.navigate("SettingsDeviceDetail", {
                        deploymentId,
                        machineId: computer.id,
                      }),
                  },
                ]
              : []),
            ...(connectionId
              ? [
                  {
                    key: "turn-off",
                    kind: "button" as const,
                    label: computer ? `Turn off on ${computer.name}` : "Turn off",
                    destructive: true,
                    disabled: action.pending !== null,
                    onPress: () =>
                      Alert.alert(
                        `Turn off ${tool.title}?`,
                        "Agents stop using it. You can turn it on again on that device.",
                        [
                          { text: "Cancel", style: "cancel" },
                          {
                            text: "Turn off",
                            style: "destructive",
                            onPress: () =>
                              action.run("turn-off", async () => {
                                await host.dispatch({
                                  type: "integration.disconnect",
                                  connectionId: connectionId as never,
                                  idempotencyKey: mutationIdempotencyKey(
                                    `integration-disconnect:${connectionId}`,
                                  ),
                                });
                                navigation.goBack();
                              }),
                          },
                        ],
                      ),
                  },
                ]
              : []),
          ],
        },
      ]}
    />
  );
}
