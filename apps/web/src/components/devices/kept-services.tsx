import { serviceView } from "@opensteer/client/computers";
import { unwrapRpcResult, type KeptService } from "@opensteer/client/host";
import { useState } from "react";
import { Link } from "react-router";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { SettingsError, SettingsUnreadable } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";

const keyOf = ({ environmentId, name, threadId }: KeptService) =>
  `${environmentId} ${name} ${threadId}`;

/**
 * What tasks keep running on the person's computers, in one place. It goes on when its task is
 * Done, so this is where it ends. Where nothing does, or an older Home cannot say it, there is no
 * such section. A list that could not be read may hold something, so that is said.
 */
export function KeptServices() {
  const { hostClient, snapshot } = useShell();
  const [asking, setAsking] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useSettingsRead(
    () => hostClient.rpc["machines.services.list"]({}).then(unwrapRpcResult),
    "kept-services",
    false,
    undefined,
    "what keeps running",
    "machine",
  );
  const services = read.data?.services ?? [];
  if (!read.data && read.issue && read.issue.code !== "unsupported")
    return (
      <section aria-labelledby="devices-kept-title" className="settings-group">
        <h2 className="settings-group__title" id="devices-kept-title">
          Kept running
        </h2>
        <SettingsUnreadable label="what keeps running" onRetry={read.reload} />
      </section>
    );
  if (!services.length) return null;
  const asked = services.find((service) => keyOf(service) === asking);

  function stop(service: KeptService) {
    setStopping(true);
    setError(null);
    void act(
      hostClient,
      { label: "stop this", done: "stopped", happened: "this was stopped" },
      () => hostClient.stopKeptService(service),
    )
      .then(() => {
        setAsking(null);
        read.reload();
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setStopping(false));
  }

  return (
    <section aria-labelledby="devices-kept-title" className="settings-group">
      <h2 className="settings-group__title" id="devices-kept-title">
        Kept running
      </h2>
      <p className="settings-group__caption">
        Tasks set these up to go on by themselves, also after the task is done.
      </p>
      <ul className="card devices-list">
        {services.map((service) => {
          const { title, computer } = serviceView(service, snapshot.machines);
          return (
            <li className="card__row devices-row" key={keyOf(service)}>
              <span aria-hidden className="devices-row__glyph">
                <Icon name="terminal" />
              </span>
              <span className="card__row-body">
                <span className="card__row-title">{title}</span>
                <span className="card__row-detail">
                  {service.title === null ? (
                    "From a deleted task"
                  ) : (
                    <>
                      From{" "}
                      <Link to={`/tasks/${service.threadId}`}>
                        {service.title.trim() || "Untitled task"}
                      </Link>
                    </>
                  )}
                  {computer ? ` · ${computer}` : ""}
                </span>
              </span>
              <span className="card__row-actions">
                {service.stopping ? (
                  <span className="card__row-detail">Stopping…</span>
                ) : (
                  <button
                    aria-label={`Stop ${title}`}
                    className="settings-link"
                    onClick={() => setAsking(keyOf(service))}
                    type="button"
                  >
                    Stop
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {asked ? (
        <Dialog
          title="Stop this?"
          labelledBy="stop-kept-title"
          onClose={() => setAsking(null)}
          footer={
            <>
              <button className="btn btn--ghost" onClick={() => setAsking(null)} type="button">
                Cancel
              </button>
              <button
                className="btn btn--danger"
                disabled={stopping}
                onClick={() => stop(asked)}
                type="button"
              >
                Stop
              </button>
            </>
          }
        >
          <p>{serviceView(asked, snapshot.machines).title} ends. Its files stay.</p>
          <SettingsError message={error} />
        </Dialog>
      ) : null}
    </section>
  );
}
