import {
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { fixDeviceDraftText } from "@opensteer/client/settings";
import {
  pluginServerRefusalText,
  pluginServerSecretsToSend,
  pluginServerView,
  type PluginServerRow,
  type PluginServerTarget,
} from "@opensteer/client/plugins";
import type { DeviceId } from "@opensteer/core";
import type { PluginServerView } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { confirmDestructive } from "./confirm.js";
import { useOpenTask } from "./open-task.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type {
  NativeSettingsRow,
  NativeSettingsSection,
  NativeSettingsTone,
} from "./native-settings-page.types.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

const stateWords: Record<
  PluginServerView["state"],
  { readonly label: string; readonly tone: NativeSettingsTone }
> = {
  running: { label: "Running", tone: "good" },
  stopped: { label: "Stopped", tone: "neutral" },
  failed: { label: "Stopped after an error", tone: "bad" },
  offline: { label: "Its computer is offline", tone: "attention" },
};

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectRemovedDevices = (snapshot: HostSnapshot) => snapshot.removedDevices;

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

function rowDetail(row: PluginServerRow, fallbackComputerId: string | null) {
  if (row.computerName) return `On ${row.computerName}`;
  return row.deviceId !== null || fallbackComputerId !== null
    ? "On a removed computer"
    : "No computer chosen";
}

/**
 * A plugin's server part on a phone: one row group per computer with its state, Start and Stop,
 * secrets per computer, adding/removing computers where allowed, and a task to fix it. The plugin
 * page and the other-device page both show it.
 */
export function usePluginServerSections(input: {
  readonly host: HostClient;
  readonly deploymentId: string;
  readonly pluginId: string;
  readonly name: string;
  /** Null shows nothing: the plugin has no server part. */
  readonly server: PluginServerView | null;
  readonly version?: number | null;
}): { readonly sections: NativeSettingsSection[]; readonly sheet: ReactNode } {
  const { host, pluginId, name, server } = input;
  const tasks = useOpenTask(input.deploymentId, host);
  const run = usePluginAction(host, `server:${pluginId}`, "change its server", "changed");
  const [editingSecrets, setEditingSecrets] = useState<{
    readonly deviceId: DeviceId | null;
    readonly computerName: string | null;
  } | null>(null);
  const [addingComputer, setAddingComputer] = useState(false);
  const [saved, setSaved] = useState(false);
  const machines = useHostSelector(host, selectMachines);
  const removedDevices = useHostSelector(host, selectRemovedDevices);
  if (!server) return { sections: [], sheet: null };

  const view = pluginServerView({
    server,
    machines,
    removedDevices,
    installationsAvailable: host.pluginInstallationsAvailable?.() === true,
    version: input.version === undefined ? 1 : input.version,
  });

  const dispatchState = (
    type: "plugins.server.start" | "plugins.server.stop",
    deviceId: DeviceId | null,
  ) => {
    setSaved(false);
    runWithHomeRefusal(run, `${type}:${deviceId ?? "single"}`, () =>
      host.dispatch({
        type,
        pluginId,
        ...(deviceId ? { deviceId } : {}),
        idempotencyKey: mutationIdempotencyKey(`${type}:${pluginId}:${deviceId ?? "single"}`),
      }),
    );
  };

  const confirmRemove = (row: PluginServerRow) => {
    if (!row.deviceId) return;
    const deviceId = row.deviceId;
    const targetName = row.computerName ?? "this computer";
    confirmDestructive({
      title: `Remove from ${targetName}?`,
      message: "Its stored data on that computer goes with it.",
      confirm: "Remove",
      onConfirm: () => {
        setSaved(false);
        runWithHomeRefusal(run, `remove:${deviceId}`, () =>
          host.dispatch({
            type: "plugins.server.uninstall",
            pluginId,
            deviceId,
            idempotencyKey: mutationIdempotencyKey(
              `plugins.server.uninstall:${pluginId}:${deviceId}`,
            ),
          }),
        );
      },
    });
  };

  const installationRows = (row: PluginServerRow, multiple: boolean): NativeSettingsRow[] => {
    const state = stateWords[row.state];
    const startKey = `plugins.server.start:${row.deviceId ?? "single"}`;
    const stopKey = `plugins.server.stop:${row.deviceId ?? "single"}`;
    const removeKey = `remove:${row.deviceId ?? "single"}`;
    return [
      {
        key: `state:${row.key}`,
        kind: "status",
        tone: state.tone,
        label: state.label,
        detail: rowDetail(row, server.computerId),
      },
      ...(row.lastError && row.state === "failed"
        ? [{ key: `error:${row.key}`, kind: "text" as const, label: row.lastError }]
        : []),
      ...(row.controls.start
        ? [
            {
              key: `start:${row.key}`,
              kind: "button" as const,
              label: run.pending === startKey ? "Starting…" : "Start",
              disabled: run.pending !== null,
              onPress: () => dispatchState("plugins.server.start", row.deviceId),
            },
          ]
        : []),
      ...(row.controls.stop
        ? [
            {
              key: `stop:${row.key}`,
              kind: "button" as const,
              label: run.pending === stopKey ? "Stopping…" : "Stop",
              disabled: run.pending !== null,
              onPress: () => dispatchState("plugins.server.stop", row.deviceId),
            },
          ]
        : []),
      ...(view.secretsMode === "per-row"
        ? [
            {
              key: `secrets:${row.key}`,
              kind: "button" as const,
              label: "Change secrets",
              detail: `${server.secretCount} ${server.secretCount === 1 ? "secret" : "secrets"}`,
              opens: true,
              disabled: run.pending !== null,
              onPress: () => {
                setSaved(false);
                setEditingSecrets({ deviceId: row.deviceId, computerName: row.computerName });
              },
            },
          ]
        : []),
      ...(row.canRemove && row.deviceId
        ? [
            {
              key: `remove:${row.key}`,
              kind: "button" as const,
              label:
                run.pending === removeKey
                  ? "Removing…"
                  : multiple
                    ? "Remove"
                    : row.computerName
                      ? `Remove from ${row.computerName}`
                      : "Remove",
              destructive: true,
              disabled: run.pending !== null,
              onPress: () => confirmRemove(row),
            },
          ]
        : []),
    ];
  };

  // Mobile only offers adding for multi-installation servers; moving single-computer servers stays out of scope.
  const canAdd = view.placement?.mode === "add" ? view.placement : null;
  const trailingRows: NativeSettingsRow[] = [
    ...(view.secretsMode === "single"
      ? [
          {
            key: "secrets",
            kind: "button" as const,
            label: "Change secrets",
            detail: `${server.secretCount} ${server.secretCount === 1 ? "secret" : "secrets"}`,
            opens: true,
            disabled: run.pending !== null,
            onPress: () => {
              setSaved(false);
              setEditingSecrets({ deviceId: view.singleSecretsDeviceId, computerName: null });
            },
          },
        ]
      : []),
    ...(canAdd
      ? [
          {
            key: "add-computer",
            kind: "button" as const,
            label: view.rows.length === 0 ? "Add to a computer" : "Add to another computer",
            opens: true,
            disabled: run.pending !== null,
            onPress: () => {
              setSaved(false);
              setAddingComputer(true);
            },
          },
        ]
      : []),
    {
      key: "fix",
      kind: "button",
      label: "Not working? Ask an agent to fix it",
      onPress: () => void tasks.openNewTask(fixDeviceDraftText({ name, pluginId })),
    },
  ];

  const footer = run.footer ? run.footer : saved ? { text: "Secrets changed" } : undefined;
  const sections: NativeSettingsSection[] =
    view.rows.length <= 1
      ? [
          {
            key: "server",
            title: "Server",
            rows: [
              ...(view.rows.length === 1
                ? installationRows(view.rows[0]!, false)
                : [
                    {
                      key: "state",
                      kind: "status" as const,
                      tone: "neutral" as const,
                      label: "Stopped",
                      detail: "No computer chosen",
                    },
                  ]),
              ...trailingRows,
            ],
            ...(footer ? { footer } : {}),
          },
        ]
      : [
          ...view.rows.map((row, index) => ({
            key: `server:${row.key}`,
            title: index === 0 ? "Server" : "",
            rows: installationRows(row, true),
          })),
          {
            key: "server-actions",
            title: "",
            rows: trailingRows,
            ...(footer ? { footer } : {}),
          },
        ];

  return {
    sections,
    sheet: editingSecrets ? (
      <ServerSecrets
        computerName={editingSecrets.computerName}
        deviceId={editingSecrets.deviceId}
        host={host}
        name={name}
        onClose={() => setEditingSecrets(null)}
        onSaved={() => {
          setEditingSecrets(null);
          setSaved(true);
        }}
        pluginId={pluginId}
      />
    ) : addingComputer && canAdd ? (
      <AddComputerSheet
        host={host}
        onAdded={() => setAddingComputer(false)}
        onClose={() => setAddingComputer(false)}
        pluginId={pluginId}
        targets={canAdd.targets}
      />
    ) : null,
  };
}

function AddComputerSheet(props: {
  host: HostClient;
  onAdded: () => void;
  onClose: () => void;
  pluginId: string;
  targets: readonly PluginServerTarget[];
}) {
  const { host, pluginId, targets } = props;
  const add = usePluginAction(host, `server-install:${pluginId}`, "add to this computer", "added");
  return (
    <NativeSettingsPage
      sheet={{
        title: "Add to a computer",
        onClose: () => {
          if (add.pending === null) props.onClose();
        },
      }}
      sections={[
        {
          key: "computers",
          title: "Choose a computer",
          rows: targets.map((target) => ({
            key: target.id,
            kind: "button" as const,
            label: add.pending === target.id ? `Adding to ${target.name}…` : target.name,
            disabled: add.pending !== null,
            onPress: () =>
              runWithHomeRefusal(add, target.id, async () => {
                await host.dispatch({
                  type: "plugins.server.install",
                  pluginId,
                  deviceId: target.id,
                  idempotencyKey: mutationIdempotencyKey(
                    `plugins.server.install:${pluginId}:${target.id}`,
                  ),
                });
                props.onAdded();
              }),
          })),
          ...(add.footer ? { footer: add.footer } : {}),
        },
      ]}
    />
  );
}

function ServerSecrets(props: {
  computerName: string | null;
  deviceId: DeviceId | null;
  host: HostClient;
  name: string;
  onClose: () => void;
  onSaved: () => void;
  pluginId: string;
}) {
  const { host, pluginId, deviceId } = props;
  const read = usePluginRead(
    host,
    () =>
      host.rpc["plugins.server.secrets.list"]({
        pluginId,
        ...(deviceId ? { deviceId } : {}),
      }).then(unwrapRpcResult),
    `server-secrets:${pluginId}:${deviceId ?? "single"}`,
    "its secrets",
    { pluginId },
  );
  const save = usePluginAction(
    host,
    `server-secrets:${pluginId}:${deviceId ?? "single"}`,
    "save these values",
    "saved",
  );
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const secrets = read.data?.secrets ?? null;
  return (
    <NativeSettingsPage
      sheet={{
        title: props.computerName
          ? `${props.name}’s secrets · ${props.computerName}`
          : `${props.name}’s secrets`,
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
                        ...(deviceId ? { deviceId } : {}),
                        secrets: entered.secrets,
                        idempotencyKey: mutationIdempotencyKey(
                          `plugins.server.secrets.set:${pluginId}:${deviceId ?? "single"}`,
                        ),
                      });
                      setValues({});
                      props.onSaved();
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
