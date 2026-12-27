import { useId, useRef, useState } from "react";
import { mutationIdempotencyKey, unwrapRpcResult } from "@opensteer/client/host";
import { DeviceIdSchema, type DeviceId } from "@opensteer/core";
import {
  pluginComputerRemoval,
  pluginServerRefusalText,
  pluginServerSecretsToSend,
  pluginServerView,
  type PluginServerRow,
} from "@opensteer/client/plugins";
import type { PluginServerView, PluginSummaryView } from "@opensteer/protocol";
import { Link } from "react-router";
import { useShell } from "../app-shell.js";
import { useHereDeviceId } from "../devices/device-permissions.js";
import { deviceRoute } from "../devices/device-routes.js";
import { ConfirmDialog, Dialog } from "../dialog.js";
import { LoadingRows } from "../loading-rows.js";
import { restoreFocus } from "../restore-focus.js";
import { SettingsError, SettingsRow } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { act, failureWords, Refusal } from "../use-action.js";

function withHomeRefusal<T>(work: () => Promise<T>): Promise<T> {
  return work().catch((reason: unknown) => {
    const refusal = pluginServerRefusalText(reason);
    if (refusal) throw new Refusal(refusal);
    throw reason;
  });
}

/** Where a plugin with no computer yet is given one, which its page can lead to. */
export const pluginPlaceId = "plugin-place";

/** The computers a plugin runs on: how it is on each, and where else it can go. */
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
  const hereId = useHereDeviceId();
  const [editing, setEditing] = useState<PluginServerRow | null>(null);
  const [removing, setRemoving] = useState<PluginServerRow | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState("");
  const { placement, rows, secrets } = pluginServerView(server, snapshot.machines, hereId, plugin);
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const run = (label: string, work: () => Promise<unknown>, onSuccess?: () => void) => {
    if (pending) return;
    const pressed = document.activeElement;
    setPending(true);
    setError(null);
    void act(hostClient, { label, done: "changed" }, () => withHomeRefusal(work))
      .then(() => {
        onSuccess?.();
        reload();
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => {
        setPending(false);
        restoreFocus(pressed, () => heading.current);
      });
  };
  const send = (
    type:
      | "plugins.server.install"
      | "plugins.server.start"
      | "plugins.server.stop"
      | "plugins.server.uninstall",
    deviceId: DeviceId,
  ) =>
    hostClient.dispatch({
      type,
      idempotencyKey: mutationIdempotencyKey(`${type}:${plugin.id}:${deviceId}`),
      pluginId: plugin.id,
      deviceId,
    });
  const removal =
    removing && pluginComputerRemoval(plugin.name, removing.place, snapshot.machines, server.kind);
  return (
    <section aria-labelledby={headingId} className="settings-group">
      <h2 className="settings-group__title" id={headingId} ref={heading} tabIndex={-1}>
        Computers
      </h2>
      <div className="card">
        {rows.map((row) => (
          <SettingsRow
            key={row.key}
            title={row.listed ? <Link to={deviceRoute(row.deviceId)}>{row.name}</Link> : row.name}
            detail={[row.status.label, row.behind, row.lastError].filter(Boolean).join(" · ")}
            action={
              <span className="form-actions">
                {row.controls.start ? (
                  <button
                    aria-label={`Start on ${row.name}`}
                    className="btn btn--small"
                    disabled={pending}
                    onClick={() =>
                      run("start it", () => send("plugins.server.start", row.deviceId))
                    }
                    type="button"
                  >
                    Start
                  </button>
                ) : null}
                {row.controls.stop ? (
                  <button
                    aria-label={`Stop on ${row.name}`}
                    className="btn btn--small"
                    disabled={pending}
                    onClick={() => run("stop it", () => send("plugins.server.stop", row.deviceId))}
                    type="button"
                  >
                    Stop
                  </button>
                ) : null}
                {secrets ? (
                  <button
                    aria-label={`Edit secrets on ${row.name}`}
                    className="btn btn--small"
                    disabled={pending}
                    onClick={() => setEditing(row)}
                    type="button"
                  >
                    Edit secrets
                  </button>
                ) : null}
                {row.canRemove ? (
                  <button
                    aria-label={`Remove from ${row.name}`}
                    className="btn btn--small btn--ghost"
                    disabled={pending}
                    onClick={() => setRemoving(row)}
                    type="button"
                  >
                    Remove
                  </button>
                ) : null}
              </span>
            }
          />
        ))}
        {placement ? (
          <SettingsRow
            title={<label htmlFor={pluginPlaceId}>{placement.label}</label>}
            action={
              <span className="form-actions">
                <select
                  className="text-input"
                  disabled={pending}
                  id={pluginPlaceId}
                  onChange={(event) => setTarget(event.currentTarget.value)}
                  value={target}
                >
                  <option value="">Choose a computer</option>
                  {placement.targets.map(({ away, deviceId, name }) => (
                    <option key={deviceId} value={deviceId}>
                      {away ? `${name} (${away.toLowerCase()})` : name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn--small"
                  disabled={
                    pending || !placement.targets.some(({ deviceId }) => deviceId === target)
                  }
                  onClick={() =>
                    run(
                      placement.mode === "move" ? "move it" : "add it to this computer",
                      () => send("plugins.server.install", DeviceIdSchema.parse(target)),
                      () => setTarget(""),
                    )
                  }
                  type="button"
                >
                  {placement.buttonLabel}
                </button>
              </span>
            }
          />
        ) : null}
      </div>
      <SettingsError message={error} />
      {removing && removal ? (
        <ConfirmDialog
          {...removal}
          onClose={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            run("remove it from this computer", () =>
              send("plugins.server.uninstall", removing.deviceId),
            );
          }}
        />
      ) : null}
      {editing ? (
        <EditSecrets
          computerName={editing.name}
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
  readonly computerName: string;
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
      title={`Secrets on ${computerName}`}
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
          void act(hostClient, { label: "save the secrets", done: "saved" }, () =>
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
