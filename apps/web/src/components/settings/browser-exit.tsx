import { useState } from "react";
import {
  exitOptions,
  exitSwitch,
  otherBrowsersExitWords,
  selectBrowserExit,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useBrowserExit, useHostSelector, useOtherCloudBrowsers } from "@opensteer/client/react";
import type { MachineSummary } from "@opensteer/protocol";

export function DeviceExitSwitch({
  client,
  machine,
}: {
  client: HostClient;
  machine: MachineSummary;
}) {
  const exit = exitSwitch(machine, useHostSelector(client, selectBrowserExit));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  if (!exit) return null;
  return (
    <section className="settings-group" aria-label="Browser exit">
      <div className="card">
        <label className="card__row">
          <span className="card__row-body">
            <span className="card__row-title">Allow Cloud Browser traffic</span>
            <span className="card__row-detail" role="status">
              {error
                ? "Couldn’t change this setting. Reconnect the computer and try again."
                : exit.detail}
            </span>
          </span>
          <input
            className="switch"
            type="checkbox"
            role="switch"
            checked={exit.enabled}
            disabled={saving || exit.pending}
            onChange={(event) => {
              setSaving(true);
              setError(false);
              void exit
                .change(client, event.currentTarget.checked)
                .catch(() => setError(true))
                .finally(() => setSaving(false));
            }}
          />
        </label>
      </div>
    </section>
  );
}

export function BrowserExitChoice({
  client,
  machines,
}: {
  client: HostClient;
  machines: HostSnapshot["machines"];
}) {
  const view = useBrowserExit(client);
  const others = useOtherCloudBrowsers(client);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [choice, choose] = useState<string>();
  if (!view) return null;
  const model = exitOptions(view, machines);
  const current = model.options.find((o) => o.selected)?.key ?? "unavailable";
  const selected = model.options.find(
    (o) => o.key === (choice ?? (model.reapply ? current : undefined)),
  );
  return (
    <section className="settings-group" aria-labelledby="browser-exit-title">
      <h2 className="settings-group__title" id="browser-exit-title">
        Where sites see you
      </h2>
      <div className="card">
        <div className="card__row">
          <span className="card__row-body">
            <span role="status" className="card__row-title">
              {model.description}
            </span>
            <span className="card__row-detail">
              {model.warning ??
                (view.mutable
                  ? "Applies to every tab and agent. Allow a computer in Devices to use its connection."
                  : view.switching
                    ? "Waiting for the previous browser to stop."
                    : "The browser must be stopped before changing this connection.")}
            </span>
            {view.selected.kind === "device" &&
            !view.switching &&
            view.health !== "carrying" &&
            !view.observation?.applied ? (
              <span className="card__row-detail">
                Traffic waits for this computer. It won’t switch automatically.
              </span>
            ) : null}
            {others && view.selected.kind === "device" ? (
              <span className="card__row-detail">{otherBrowsersExitWords}</span>
            ) : null}
          </span>
          <span className="card__row-actions">
            <select
              aria-label="Cloud Browser exit"
              value={selected?.key ?? current}
              disabled={!model.editable || saving}
              onChange={(e) => {
                choose(e.target.value);
                setError(false);
              }}
            >
              {current === "unavailable" ? (
                <option disabled value="unavailable">
                  {model.current}
                </option>
              ) : null}
              {model.options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.name}
                </option>
              ))}
            </select>
            {selected && (!selected.selected || model.reapply) ? (
              <button
                className="btn btn--small"
                type="button"
                disabled={saving || !model.editable}
                onClick={() => {
                  setSaving(true);
                  setError(false);
                  void model
                    .change(client, selected.setting)
                    .then(() => choose(undefined))
                    .catch(() => setError(true))
                    .finally(() => setSaving(false));
                }}
              >
                {model.warning ? "Restart and change exit" : "Change exit"}
              </button>
            ) : null}
          </span>
        </div>
        {error ? (
          <p role="alert">The exit couldn’t be changed. Check the computer and try again.</p>
        ) : null}
      </div>
    </section>
  );
}
