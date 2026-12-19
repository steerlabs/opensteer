import { useId, useState } from "react";
import { mutationIdempotencyKey, unwrapRpcResult } from "@opensteer/client/host";
import { fixDeviceDraftText } from "@opensteer/client/settings";
import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import {
  pluginServerRefusalText,
  pluginServerSecretsToSend,
  pluginServerView,
  type PluginServerRow,
} from "@opensteer/client/plugins";
import type { PluginServerView, PluginSummaryView } from "@opensteer/protocol";
import { Link } from "react-router";
import { useShell } from "../app-shell.js";
import { deviceRoute } from "../devices/device-routes.js";
import { Dialog } from "../dialog.js";
import { LoadingRows } from "../loading-rows.js";
import { SettingsError, SettingsRow } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { useStartTaskFor } from "../start-task-draft.js";
import { act, failureWords, Refusal } from "../use-action.js";

function withHomeRefusal<T>(work: () => Promise<T>): Promise<T> {
  return work().catch((reason: unknown) => {
    const refusal = pluginServerRefusalText(reason);
    if (refusal) throw new Refusal(refusal);
    throw reason;
  });
}

function computerLink(row: PluginServerRow) {
  if (row.computer) return <Link to={deviceRoute(row.computer.id)}>{row.computer.name}</Link>;
  return row.computerName ?? undefined;
}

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
  const [editing, setEditing] = useState<{
    readonly deviceId: DeviceId;
    readonly computerName: string | null;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  // Removing deletes what the plugin stored on that computer, so the row asks first.
  const [removing, setRemoving] = useState<DeviceId | null>(null);
  const view = pluginServerView({
    server,
    machines: snapshot.machines,
    removedDevices: snapshot.removedDevices,
    version: plugin.version,
  });
  const placementId = useId();
  const run = (label: string, work: () => Promise<unknown>, onSuccess?: () => void) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(hostClient, { label, done: "changed" }, () => withHomeRefusal(work))
      .then(() => {
        onSuccess?.();
        reload();
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const changeState = (type: "plugins.server.start" | "plugins.server.stop", deviceId: DeviceId) =>
    run(type === "plugins.server.start" ? "start the server" : "stop the server", () =>
      hostClient.dispatch({
        type,
        idempotencyKey: mutationIdempotencyKey(`${type}:${plugin.id}:${deviceId}`),
        pluginId: plugin.id,
        deviceId,
      }),
    );
  const removeFrom = (deviceId: DeviceId) =>
    run("remove the server from this computer", () =>
      hostClient.dispatch({
        type: "plugins.server.uninstall",
        idempotencyKey: mutationIdempotencyKey(`plugin-server-uninstall:${plugin.id}:${deviceId}`),
        pluginId: plugin.id,
        deviceId,
      }),
    );
  const multiple = view.rows.length > 1;
  return (
    <section className="settings-group" aria-label="Server">
      <h2 className="settings-group__title">Server</h2>
      <div className="card">
        {view.rows.length === 0 ? (
          <SettingsRow title="No computer chosen" />
        ) : (
          view.rows.map((row) => {
            const name = row.computerName ?? "this computer";
            if (removing === row.deviceId)
              return (
                <SettingsRow
                  key={row.key}
                  title={`Remove from ${name}?`}
                  detail="Its stored data on that computer goes with it."
                  action={
                    <span className="form-actions">
                      <button
                        className="btn btn--danger btn--small"
                        disabled={pending}
                        onClick={() => {
                          setRemoving(null);
                          removeFrom(row.deviceId);
                        }}
                        type="button"
                      >
                        Remove
                      </button>
                      <button
                        className="btn btn--ghost btn--small"
                        disabled={pending}
                        onClick={() => setRemoving(null)}
                        type="button"
                      >
                        Cancel
                      </button>
                    </span>
                  }
                />
              );
            return (
              <SettingsRow
                key={row.key}
                title={multiple ? (computerLink(row) ?? "Removed computer") : row.status.label}
                detail={
                  multiple
                    ? row.lastError
                      ? `${row.status.label} · ${row.lastError}`
                      : row.status.label
                    : computerLink(row)
                }
                action={
                  <span className="form-actions">
                    {row.controls.start ? (
                      <button
                        aria-label={multiple ? `Start server on ${name}` : undefined}
                        className="btn btn--small"
                        disabled={pending}
                        onClick={() => changeState("plugins.server.start", row.deviceId)}
                        type="button"
                      >
                        Start server
                      </button>
                    ) : null}
                    {row.controls.stop ? (
                      <button
                        aria-label={multiple ? `Stop server on ${name}` : undefined}
                        className="btn btn--small"
                        disabled={pending}
                        onClick={() => changeState("plugins.server.stop", row.deviceId)}
                        type="button"
                      >
                        Stop server
                      </button>
                    ) : null}
                    {view.secretsMode === "per-row" ? (
                      <button
                        aria-label={`Edit secrets on ${name}`}
                        className="btn btn--small"
                        disabled={pending}
                        onClick={() =>
                          setEditing({ deviceId: row.deviceId, computerName: row.computerName })
                        }
                        type="button"
                      >
                        Edit secrets
                      </button>
                    ) : null}
                    {row.canRemove ? (
                      <button
                        aria-label={multiple ? `Remove from ${name}` : undefined}
                        className="btn btn--small btn--ghost"
                        disabled={pending}
                        onClick={() => setRemoving(row.deviceId)}
                        type="button"
                      >
                        Remove
                      </button>
                    ) : null}
                  </span>
                }
              />
            );
          })
        )}
        {view.placement ? (
          <SettingsRow
            title={<label htmlFor={placementId}>{view.placement.label}</label>}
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
                  {view.placement.targets.map((machine) => (
                    <option key={machine.id} value={machine.id}>
                      {machine.name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn--small"
                  disabled={
                    pending || !view.placement.targets.some((machine) => machine.id === target)
                  }
                  onClick={() => {
                    const placement = view.placement;
                    if (!placement) return;
                    const deviceId = DeviceIdSchema.parse(target);
                    run(
                      placement.mode === "move"
                        ? "move the server"
                        : "add the server to this computer",
                      () =>
                        hostClient.dispatch({
                          type: "plugins.server.install",
                          idempotencyKey: mutationIdempotencyKey(
                            `plugin-server-install:${plugin.id}:${deviceId}`,
                          ),
                          pluginId: plugin.id,
                          deviceId,
                        }),
                      () => setTarget(""),
                    );
                  }}
                  type="button"
                >
                  {view.placement.buttonLabel}
                </button>
              </span>
            }
          />
        ) : null}
        {view.hasFailure ? (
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
        {view.secretsMode === "single" && view.singleSecretsDeviceId ? (
          <SettingsRow
            title="Secrets"
            detail={`${server.secretCount} declared`}
            action={
              <button
                className="btn btn--small"
                onClick={() =>
                  setEditing({ deviceId: view.singleSecretsDeviceId!, computerName: null })
                }
                type="button"
              >
                Edit secrets
              </button>
            }
          />
        ) : null}
      </div>
      <SettingsError message={error ?? view.singleError} />
      {editing ? (
        <EditSecrets
          computerName={editing.computerName}
          deviceId={editing.deviceId}
          pluginId={plugin.id}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

function EditSecrets({
  computerName,
  deviceId,
  pluginId,
  onClose,
  onSaved,
}: {
  readonly computerName: string | null;
  readonly deviceId: DeviceId;
  readonly pluginId: string;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { hostClient } = useShell();
  const read = useSettingsRead(
    () =>
      hostClient.rpc["plugins.server.secrets.list"]({
        pluginId,
        deviceId,
      }).then(unwrapRpcResult),
    `plugin-server-secrets:${pluginId}:${deviceId}`,
    false,
    { pluginId },
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const fields = read.data?.secrets ?? [];
  const hasChanges = fields.some(({ name }) => Boolean(values[name]));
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
      title={computerName ? `Edit server secrets — ${computerName}` : "Edit server secrets"}
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (pending || !hasChanges) return;
          const entered = pluginServerSecretsToSend(fields, values);
          if (!entered.ok) {
            setError(entered.message);
            return;
          }
          setPending(true);
          setError(null);
          void act(hostClient, { label: "save the server secrets", done: "saved" }, () =>
            withHomeRefusal(() =>
              hostClient.dispatch({
                type: "plugins.server.secrets.set",
                idempotencyKey: mutationIdempotencyKey(
                  `plugin-server-secrets:${pluginId}:${deviceId}`,
                ),
                pluginId,
                deviceId,
                secrets: { ...entered.secrets },
              }),
            ),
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
