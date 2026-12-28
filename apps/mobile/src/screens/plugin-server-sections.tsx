import {
  mutationIdempotencyKey,
  unwrapRpcResult,
  type AppStatusTone,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import {
  pluginComputerRemoval,
  pluginServerRefusalText,
  pluginServerSecretsToSend,
  pluginServerView,
  type PluginServerRow,
} from "@opensteer/client/plugins";
import type { DeviceId } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { useHereDeviceId } from "../computers/here-device.js";
import { confirmDestructive } from "./confirm.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

const tones: Readonly<Record<AppStatusTone, NativeSettingsTone>> = {
  ok: "good",
  muted: "neutral",
  bad: "bad",
  warn: "attention",
  busy: "attention",
};

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;

function runWithHomeRefusal(
  action: ReturnType<typeof usePluginAction>,
  key: string,
  operation: () => Promise<unknown>,
) {
  action.run(key, async () => {
    try {
      await operation();
    } catch (reason: unknown) {
      const refusal = pluginServerRefusalText(reason);
      if (refusal) action.setError(refusal);
      throw reason;
    }
  });
}

/**
 * The computers a plugin runs on: how it is on each, with what can be done there, and where else
 * it can go. `choose` opens that choice, which a plugin with no computer yet needs.
 */
export function usePluginServerSections(input: {
  readonly host: HostClient;
  readonly deploymentId: string;
  readonly plugin: InstalledPluginView["plugin"] | null;
}): {
  readonly sections: NativeSettingsSection[];
  readonly sheet: ReactNode;
  readonly choose: () => void;
} {
  const { host, plugin } = input;
  const pluginId = plugin?.id ?? "";
  const name = plugin?.name ?? "";
  const action = usePluginAction(host, `server:${pluginId}`, "change where it runs", "changed");
  const [secretsOn, setSecretsOn] = useState<PluginServerRow | null>(null);
  const [placing, setPlacing] = useState(false);
  const machines = useHostSelector(host, selectMachines);
  const here = useHereDeviceId(input.deploymentId);
  const choose = () => setPlacing(true);
  if (!plugin?.server) return { sections: [], sheet: null, choose };
  const { placement, rows, secrets } = pluginServerView(plugin.server, machines, here, plugin);
  const busy = action.pending !== null;
  const send = (
    type:
      | "plugins.server.install"
      | "plugins.server.start"
      | "plugins.server.stop"
      | "plugins.server.uninstall",
    deviceId: DeviceId,
    done?: () => void,
  ) =>
    runWithHomeRefusal(action, `${type}:${deviceId}`, async () => {
      await host.dispatch({
        type,
        pluginId,
        deviceId,
        idempotencyKey: mutationIdempotencyKey(`${type}:${pluginId}:${deviceId}`),
      });
      done?.();
    });
  const button = (
    row: PluginServerRow,
    label: string,
    onPress: () => void,
    destructive = false,
  ): NativeSettingsRow => ({
    key: `${row.key}:${label}`,
    kind: "button",
    // Several computers each have their own, so the button names its computer.
    label: rows.length > 1 ? `${label} on ${row.name}` : label,
    disabled: busy,
    ...(destructive ? { destructive } : {}),
    onPress,
  });
  const sections: NativeSettingsSection[] = [
    {
      key: "computers",
      title: "Computers",
      rows: [
        ...rows.flatMap((row): NativeSettingsRow[] => [
          {
            key: row.key,
            kind: "status",
            tone: tones[row.status.tone],
            label: row.name,
            detail: [row.status.label, row.behind, row.lastError].filter(Boolean).join(" · "),
          },
          ...(row.controls.start
            ? [button(row, "Start", () => send("plugins.server.start", row.deviceId))]
            : []),
          ...(row.controls.stop
            ? [button(row, "Stop", () => send("plugins.server.stop", row.deviceId))]
            : []),
          ...(secrets ? [button(row, "Edit secrets", () => setSecretsOn(row))] : []),
          ...(row.canRemove
            ? [
                {
                  key: `${row.key}:remove`,
                  kind: "button" as const,
                  label: `Remove from ${row.name}`,
                  destructive: true,
                  disabled: busy,
                  onPress: () => {
                    const removal = pluginComputerRemoval(
                      name,
                      row.place,
                      machines,
                      plugin.server?.kind,
                    );
                    confirmDestructive({
                      title: removal.title,
                      message: removal.lines.join(" "),
                      confirm: removal.confirm,
                      onConfirm: () => send("plugins.server.uninstall", row.deviceId),
                    });
                  },
                },
              ]
            : []),
        ]),
        ...(placement
          ? [
              {
                key: "place",
                kind: "button" as const,
                label: placement.label,
                opens: true,
                disabled: busy,
                onPress: choose,
              },
            ]
          : []),
      ],
      ...(action.footer ? { footer: action.footer } : {}),
    },
  ];
  return {
    choose,
    sections,
    sheet: secretsOn ? (
      <ServerSecrets
        computerName={secretsOn.name}
        deviceId={secretsOn.deviceId}
        host={host}
        name={name}
        onClose={() => setSecretsOn(null)}
        pluginId={pluginId}
      />
    ) : placing && placement ? (
      <NativeSettingsPage
        sheet={{
          title: placement.label,
          onClose: () => {
            if (!busy) setPlacing(false);
          },
        }}
        sections={[
          {
            key: "computers",
            title: "Choose a computer",
            rows: placement.targets.map((target) => ({
              key: target.deviceId,
              kind: "button" as const,
              label: target.name,
              ...(target.away ? { detail: target.away } : {}),
              disabled: busy,
              onPress: () =>
                send("plugins.server.install", target.deviceId, () => setPlacing(false)),
            })),
            ...(action.footer ? { footer: action.footer } : {}),
          },
        ]}
      />
    ) : null,
  };
}

function ServerSecrets(props: {
  computerName: string;
  deviceId: DeviceId;
  host: HostClient;
  name: string;
  onClose: () => void;
  pluginId: string;
}) {
  const { host, pluginId, deviceId } = props;
  const read = usePluginRead(
    host,
    () =>
      host.rpc["plugins.server.secrets.list"]({
        pluginId,
        deviceId,
      }).then(unwrapRpcResult),
    `server-secrets:${pluginId}:${deviceId}`,
    "its secrets",
    { pluginId },
  );
  const save = usePluginAction(
    host,
    `server-secrets:${pluginId}:${deviceId}`,
    "save these values",
    "saved",
  );
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const secrets = read.data?.secrets ?? null;
  return (
    <NativeSettingsPage
      sheet={{
        title: `Secrets on ${props.computerName}`,
        onClose: () => {
          if (save.pending === null) props.onClose();
        },
      }}
      sections={[
        {
          key: "fields",
          title: "Enter only what changed",
          rows: secrets
            ? [
                ...secrets.map((secret) => ({
                  key: secret.name,
                  kind: "input" as const,
                  label: secret.stored ? secret.title : `${secret.title} · not set`,
                  secure: true,
                  value: values[secret.name] ?? "",
                  onChange: (value: string) =>
                    setValues((current) => ({ ...current, [secret.name]: value })),
                })),
                {
                  key: "save",
                  kind: "primary" as const,
                  label: save.pending ? "Saving…" : "Save",
                  disabled: save.pending !== null,
                  onPress: () => {
                    const entered = pluginServerSecretsToSend(secrets, values);
                    if (!entered.ok || Object.keys(entered.secrets).length === 0) {
                      save.setError(entered.ok ? "Enter a new value to change." : entered.message);
                      return;
                    }
                    runWithHomeRefusal(save, "save", async () => {
                      await host.dispatch({
                        type: "plugins.server.secrets.set",
                        pluginId,
                        deviceId,
                        secrets: entered.secrets,
                        idempotencyKey: mutationIdempotencyKey(
                          `plugins.server.secrets.set:${pluginId}:${deviceId}`,
                        ),
                      });
                      props.onClose();
                    });
                  },
                },
              ]
            : [{ key: "loading", kind: "text", label: read.error ?? "Loading…" }],
          footer: save.footer ?? { text: `${props.name} restarts with the new values.` },
        },
      ]}
    />
  );
}
