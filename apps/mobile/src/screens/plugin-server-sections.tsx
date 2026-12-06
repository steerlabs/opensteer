import {
  mutationIdempotencyKey,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { fixDeviceDraftText } from "@opensteer/client/settings";
import type { PluginServerSecretView, PluginServerView } from "@opensteer/protocol";
import { useCallback, useState, type ReactNode } from "react";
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

/** The most a secret's value may be, as the Host takes it. */
const secretValueMax = 4_096;

/**
 * The values to send for a server's secrets: only the fields typed in, each checked the way the
 * Host checks it. A field left empty keeps its stored value.
 */
export function pluginServerSecretsToSend(
  secrets: readonly Pick<PluginServerSecretView, "name" | "title">[],
  entered: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly secrets: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly message: string } {
  const values: Record<string, string> = {};
  for (const secret of secrets) {
    const value = entered[secret.name] ?? "";
    if (value === "") continue;
    if (value.length > secretValueMax || value.includes("\0"))
      return { ok: false, message: `${secret.title}: Invalid value` };
    values[secret.name] = value;
  }
  return Object.keys(values).length
    ? { ok: true, secrets: values }
    : { ok: false, message: "Enter a new value to change." };
}

/**
 * A plugin's server part on a phone: where it runs and its state, Start and Stop, the secrets its
 * owner sets, and a task to fix it. The plugin page and the other-device page both show it.
 */
export function usePluginServerSections(input: {
  readonly host: HostClient;
  readonly deploymentId: string;
  readonly pluginId: string;
  readonly name: string;
  /** Null shows nothing: the plugin has no server part. */
  readonly server: PluginServerView | null;
}): { readonly sections: NativeSettingsSection[]; readonly sheet: ReactNode } {
  const { host, pluginId, name, server } = input;
  const tasks = useOpenTask(input.deploymentId, host);
  const run = usePluginAction(host, `server:${pluginId}`, "change its server", "changed");
  const [changing, setChanging] = useState(false);
  const [saved, setSaved] = useState(false);
  const computerId = server?.computerId ?? null;
  const selectComputer = useCallback(
    (snapshot: HostSnapshot) =>
      computerId === null
        ? null
        : (snapshot.machines.find((machine) => machine.id === computerId)?.name ??
          "a removed computer"),
    [computerId],
  );
  const computer = useHostSelector(host, selectComputer);
  if (!server) return { sections: [], sheet: null };
  const state = stateWords[server.state];
  const wanted = server.desiredState === "running";
  const dispatch = (type: "plugins.server.start" | "plugins.server.stop") =>
    run.run(type, () =>
      host.dispatch({ type, pluginId, idempotencyKey: mutationIdempotencyKey(type) }),
    );
  const rows: NativeSettingsRow[] = [
    {
      key: "state",
      kind: "status",
      tone: state.tone,
      label: state.label,
      detail: computer ? `On ${computer}` : "No computer chosen",
    },
    ...(server.lastError && server.state === "failed"
      ? [{ key: "error", kind: "text" as const, label: server.lastError }]
      : []),
    ...(!wanted || server.state === "failed"
      ? [
          {
            key: "start",
            kind: "button" as const,
            label: run.pending === "plugins.server.start" ? "Starting…" : "Start",
            disabled: run.pending !== null,
            onPress: () => dispatch("plugins.server.start"),
          },
        ]
      : []),
    ...(wanted
      ? [
          {
            key: "stop",
            kind: "button" as const,
            label: run.pending === "plugins.server.stop" ? "Stopping…" : "Stop",
            disabled: run.pending !== null,
            onPress: () => dispatch("plugins.server.stop"),
          },
        ]
      : []),
    ...(server.secretCount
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
              setChanging(true);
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
  return {
    sections: [
      {
        key: "server",
        title: "Server",
        rows,
        ...(run.footer
          ? { footer: run.footer }
          : saved
            ? { footer: { text: "Secrets changed" } }
            : {}),
      },
    ],
    sheet: changing ? (
      <ServerSecrets
        host={host}
        name={name}
        onClose={() => setChanging(false)}
        onSaved={() => {
          setChanging(false);
          setSaved(true);
        }}
        pluginId={pluginId}
      />
    ) : null,
  };
}

function ServerSecrets(props: {
  host: HostClient;
  name: string;
  onClose: () => void;
  onSaved: () => void;
  pluginId: string;
}) {
  const { host, pluginId } = props;
  const read = usePluginRead(
    host,
    () => host.rpc["plugins.server.secrets.list"]({ pluginId }).then(unwrapRpcResult),
    `server-secrets:${pluginId}`,
    "its secrets",
    { pluginId },
  );
  const save = usePluginAction(host, `server-secrets:${pluginId}`, "save these values", "saved");
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const secrets = read.data?.secrets ?? null;
  return (
    <NativeSettingsPage
      sheet={{
        title: `${props.name}’s secrets`,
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
                    if (!entered.ok) {
                      save.setError(entered.message);
                      return;
                    }
                    save.run("save", async () => {
                      await host.dispatch({
                        type: "plugins.server.secrets.set",
                        pluginId,
                        secrets: entered.secrets,
                        idempotencyKey: mutationIdempotencyKey("plugins.server.secrets.set"),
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
