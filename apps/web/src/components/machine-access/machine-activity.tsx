import { usePageVisible } from "../../ui-utils.js";
import type { HostClient } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { useEffect, useState } from "react";
import { formatBytes } from "../../app-model.js";
import { SettingsError } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";
import { MachineAccessHistory } from "./machine-access-history.js";
import {
  machineSessionBytes,
  machineSessionElapsed,
  machineSessionLabel,
} from "./machine-activity-words.js";

/** How often a session's own elapsed time is said again while one is open. */
const tickMs = 30_000;

/** The tasks using a computer's files and commands from elsewhere now, each with its Stop, and before. */
export function MachineActivity({
  client,
  machine,
  machineRevision,
}: {
  readonly client: HostClient;
  readonly machine: MachineSummary;
  /** Bumped by the Home when this computer's sessions change. */
  readonly machineRevision: number;
}) {
  const sessions = machine.access?.activeSessions ?? [];
  const [stopping, setStopping] = useState<readonly string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const visible = usePageVisible();
  const live = visible && sessions.length > 0;
  useEffect(() => setStopping([]), [machineRevision]);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = globalThis.setInterval(() => setNow(Date.now()), tickMs);
    return () => globalThis.clearInterval(timer);
  }, [live]);

  async function stop(sessionId: string) {
    setStopping((current) => [...current, sessionId]);
    setError(null);
    try {
      await act(
        client,
        { label: "stop this session", done: "stopped", happened: "this session stopped" },
        () => client.stopMachineAccessSession(sessionId),
      );
    } catch (reason) {
      setError(failureWords(reason));
      // A Stop that failed can be tried again.
      setStopping((current) => current.filter((id) => id !== sessionId));
    }
  }

  const headingId = `machine-activity-${machine.id}`;
  return (
    <section aria-labelledby={headingId} className="settings-group">
      <h2 className="settings-group__title" id={headingId}>
        Using it now
      </h2>
      <div className="card">
        {live ? (
          sessions.map((session) => {
            const ending = session.ending || stopping.includes(session.id);
            return (
              <div className="card__row" key={session.id}>
                <span
                  aria-hidden
                  className={ending ? "status-dot" : "status-dot status-dot--ok status-dot--pulse"}
                />
                <span className="card__row-body">
                  <span className="card__row-title">{machineSessionLabel(session)}</span>
                  <span className="card__row-detail">
                    {machineSessionElapsed(session.startedAt, now)} ·{" "}
                    {formatBytes(machineSessionBytes(session))}
                  </span>
                </span>
                <button
                  aria-label={`Stop ${machineSessionLabel(session)}`}
                  className="btn btn--small"
                  disabled={ending}
                  onClick={() => void stop(session.id)}
                  type="button"
                >
                  {ending ? "Stopping…" : "Stop"}
                </button>
              </div>
            );
          })
        ) : (
          <p className="card__empty">Nothing from another computer.</p>
        )}
      </div>
      <SettingsError message={error} />
      <MachineAccessHistory
        client={client}
        machineId={machine.id}
        machineRevision={machineRevision}
      />
    </section>
  );
}
