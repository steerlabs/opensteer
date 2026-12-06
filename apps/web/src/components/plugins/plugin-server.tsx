import { useId, useState } from "react";
import { mutationIdempotencyKey, unwrapRpcResult } from "@opensteer/client/host";
import { fixDeviceDraftText } from "@opensteer/client/settings";
import { DeviceIdSchema } from "@opensteer/core";
import { LocalMcpSecretValuesSchema } from "@opensteer/integration-core";
import type { PluginServerView, PluginSummaryView } from "@opensteer/protocol";
import { Link } from "react-router";
import { useShell } from "../app-shell.js";
import { deviceRoute } from "../devices/device-routes.js";
import { Dialog } from "../dialog.js";
import { LoadingRows } from "../loading-rows.js";
import { SettingsError, SettingsRow } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { useStartTaskFor } from "../start-task-draft.js";
import { act, failureWords } from "../use-action.js";

const serverState: Record<PluginServerView["state"], string> = {
  running: "Running",
  stopped: "Stopped",
  failed: "Failed",
  offline: "Offline",
};

export function PluginServer({
  plugin,
  reload,
  server,
}: {
  readonly plugin: PluginSummaryView;
  readonly reload: () => void;
  readonly server: PluginServerView;
}) {
  const { hostClient, snapshot } = useShell();
  const startTask = useStartTaskFor(hostClient);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const computer = snapshot.machines.find(
    (machine) =>
      server.computerId !== null &&
      (machine.id === server.computerId || machine.selfRunnerId === server.computerId),
  );
  const canStart = server.desiredState === "stopped" || server.state === "failed";
  const canStop = server.desiredState === "running";
  const targets = snapshot.machines.filter(
    (machine) =>
      machine.id !== computer?.id &&
      machine.status === "online" &&
      machine.allowedModules.includes("shell") &&
      DeviceIdSchema.safeParse(machine.id).success,
  );
  const placementId = useId();
  const run = (label: string, work: () => Promise<unknown>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(hostClient, { label, done: "changed" }, work)
      .then(() => reload())
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const changeState = (type: "plugins.server.start" | "plugins.server.stop") =>
    run(type === "plugins.server.start" ? "start the server" : "stop the server", () =>
      hostClient.dispatch({
        type,
        idempotencyKey: mutationIdempotencyKey(`${type}:${plugin.id}`),
        pluginId: plugin.id,
      }),
    );
  return (
    <section className="settings-group" aria-label="Server">
      <h2 className="settings-group__title">Server</h2>
      <div className="card">
        <SettingsRow
          title={serverState[server.state]}
          detail={computer ? <Link to={deviceRoute(computer.id)}>{computer.name}</Link> : undefined}
          action={
            <span className="form-actions">
              {canStart ? (
                <button
                  className="btn btn--small"
                  disabled={pending}
                  onClick={() => changeState("plugins.server.start")}
                  type="button"
                >
                  Start server
                </button>
              ) : null}
              {canStop ? (
                <button
                  className="btn btn--small"
                  disabled={pending}
                  onClick={() => changeState("plugins.server.stop")}
                  type="button"
                >
                  Stop server
                </button>
              ) : null}
            </span>
          }
        />
        {targets.length && plugin.version ? (
          <SettingsRow
            title={<label htmlFor={placementId}>Run on another computer</label>}
            action={
              <span className="form-actions">
                <select
                  className="text-input"
                  disabled={pending}
                  id={placementId}
                  onChange={(event) => setTarget(event.currentTarget.value)}
                  value={target}
                >
                  <option value="">Choose a computer</option>
                  {targets.map((machine) => (
                    <option key={machine.id} value={machine.id}>
                      {machine.name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn--small"
                  disabled={pending || !targets.some((machine) => machine.id === target)}
                  onClick={() => {
                    const version = plugin.version;
                    if (version === null) return;
                    run("move the server", () =>
                      hostClient.dispatch({
                        type: "plugins.server.place",
                        idempotencyKey: mutationIdempotencyKey(`plugin-server-place:${plugin.id}`),
                        pluginId: plugin.id,
                        targetDeviceId: DeviceIdSchema.parse(target),
                        version,
                      }),
                    );
                  }}
                  type="button"
                >
                  Move
                </button>
              </span>
            }
          />
        ) : null}
        {server.state === "failed" ? (
          <SettingsRow
            title="Ask an agent to check this server"
            action={
              <button
                className="btn btn--small"
                onClick={() =>
                  startTask(fixDeviceDraftText({ name: plugin.name, pluginId: plugin.id }))
                }
                type="button"
              >
                Fix
              </button>
            }
          />
        ) : null}
        {server.secretCount ? (
          <SettingsRow
            title="Secrets"
            detail={`${server.secretCount} declared`}
            action={
              <button className="btn btn--small" onClick={() => setEditing(true)} type="button">
                Edit secrets
              </button>
            }
          />
        ) : null}
      </div>
      <SettingsError message={error ?? server.lastError} />
      {editing ? (
        <EditSecrets
          pluginId={plugin.id}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

function EditSecrets({
  pluginId,
  onClose,
  onSaved,
}: {
  readonly pluginId: string;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { hostClient } = useShell();
  const read = useSettingsRead(
    () => hostClient.rpc["plugins.server.secrets.list"]({ pluginId }).then(unwrapRpcResult),
    `plugin-server-secrets:${pluginId}`,
    false,
    { pluginId },
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const fields = read.data?.secrets ?? [];
  const changes = Object.fromEntries(
    fields.flatMap(({ name }) => (values[name] ? [[name, values[name]]] : [])),
  );
  const hasChanges = Object.keys(changes).length > 0;
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={pending || !hasChanges}
            form={formId}
            type="submit"
          >
            {pending ? "Saving…" : "Save"}
          </button>
        </>
      }
      narrow
      onClose={() => {
        if (!pending) onClose();
      }}
      title="Edit server secrets"
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (pending || !hasChanges) return;
          const parsed = LocalMcpSecretValuesSchema.safeParse(changes);
          if (!parsed.success) {
            setError("Enter valid values for the server secrets.");
            return;
          }
          setPending(true);
          setError(null);
          void act(hostClient, { label: "save the server secrets", done: "saved" }, () =>
            hostClient.dispatch({
              type: "plugins.server.secrets.set",
              idempotencyKey: mutationIdempotencyKey(`plugin-server-secrets:${pluginId}`),
              pluginId,
              secrets: parsed.data,
            }),
          )
            .then(onSaved)
            .catch((reason: unknown) => setError(failureWords(reason)))
            .finally(() => setPending(false));
        }}
      >
        {fields.map((field) => (
          <label className="field" key={field.name}>
            <span className="field__label">{field.title}</span>
            <input
              autoComplete="off"
              className="text-input"
              disabled={pending}
              onChange={(event) => {
                const value = event.currentTarget.value;
                setValues((current) => ({ ...current, [field.name]: value }));
              }}
              placeholder={field.stored ? "Saved. Leave blank to keep it." : undefined}
              spellCheck={false}
              type="password"
              value={values[field.name] ?? ""}
            />
            {field.description ? <span className="field__hint">{field.description}</span> : null}
          </label>
        ))}
        {read.error ? (
          <button className="btn btn--small" onClick={read.reload} type="button">
            Try again
          </button>
        ) : !read.data ? (
          <LoadingRows label="Loading secrets" rows={1} />
        ) : null}
        <SettingsError message={error ?? read.error} />
      </form>
    </Dialog>
  );
}
