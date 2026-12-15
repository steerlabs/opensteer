import { useEffect, useState } from "react";
import {
  workerAccessView,
  workerConsent,
  workerDurations,
  workerSelectionSummary,
  type WorkerSelection,
} from "@opensteer/client/computers";
import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { Dialog } from "../../dialog.js";
import { SettingsDisclosure, SettingsRow, SettingsSelect } from "../primitives.js";

export function Workers({
  workspace,
  pending,
  change,
}: {
  readonly workspace: LinuxWorkspace;
  readonly pending: boolean;
  readonly change: (change: LinuxWorkspaceChangeRequest["change"]) => void;
}) {
  const [editing, setEditing] = useState<WorkerSelection | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);
  const access = workspace.workerAccess;
  const view = workerAccessView(workspace);
  const until = access?.limit && access.expiresAt ? Date.parse(access.expiresAt) : null;
  const reviewing = editing !== null;
  useEffect(() => {
    if (!reviewing || until === null) return;
    const timer = setTimeout(() => setEditing(null), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [reviewing, until]);
  // A refresh can replace a worker without changing the count or its short label.
  const target = view?.workers.find((worker) => worker.id === stopping);
  useEffect(() => {
    if (stopping && stopping !== "all" && !target) setStopping(null);
  }, [stopping, target]);
  if (!view) return null;
  const { canAllow, canStop, allowed, detail, limits, workers } = view;
  return (
    <>
      <SettingsRow
        id="linux-workers"
        className="linux-workspace-action"
        title="Workers"
        detail={<span role="status">{detail}</span>}
        action={
          <>
            {canStop ? (
              <button
                type="button"
                className="settings-link settings-link--danger"
                disabled={pending}
                aria-haspopup="dialog"
                onClick={() => setStopping("all")}
              >
                Turn off workers
              </button>
            ) : null}
            {canAllow ? (
              <button
                type="button"
                className="btn"
                aria-haspopup="dialog"
                disabled={pending}
                onClick={() => setEditing(view.initial)}
              >
                {allowed ? "Change limits" : "Allow workers"}
              </button>
            ) : null}
          </>
        }
      />
      {access && workers.length > 0 ? (
        <div className="linux-workspace-guides">
          <SettingsDisclosure id="linux-active-workers" icon="server" title="Active workers">
            {workers.map((worker) => (
              <SettingsRow
                key={worker.id}
                className="linux-workspace-action"
                title={worker.title}
                detail={worker.detail}
                action={
                  <button
                    type="button"
                    className="settings-link settings-link--danger"
                    aria-label={`Stop worker ${worker.id}`}
                    aria-haspopup="dialog"
                    disabled={pending}
                    onClick={() => setStopping(worker.id)}
                  >
                    Stop
                  </button>
                }
              />
            ))}
          </SettingsDisclosure>
        </div>
      ) : null}
      {access && editing && canAllow ? (
        <Dialog
          title={allowed ? "Change worker limits" : "Allow workers"}
          labelledBy="linux-worker-edit-title"
          onClose={() => setEditing(null)}
          footer={
            <>
              <small role="status" aria-atomic="true">
                {workerSelectionSummary(editing)}
              </small>
              <button type="button" className="btn btn--ghost" onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={pending}
                aria-describedby="linux-worker-consent"
                onClick={() => {
                  setEditing(null);
                  if (pending || (until !== null && Date.now() >= until)) return;
                  change({ kind: "allow-workers", accessRevision: access.revision, ...editing });
                }}
              >
                {allowed ? "Update limits" : "Allow access"}
              </button>
            </>
          }
        >
          <SettingsRow
            title="Maximum workers at once"
            action={
              <SettingsSelect
                label="Maximum workers at once"
                value={String(editing.limit)}
                options={limits}
                onChange={(value) => setEditing({ ...editing, limit: Number(value) })}
              />
            }
          />
          <SettingsRow
            title="Allow for"
            action={
              <SettingsSelect
                label="Worker access duration"
                value={String(editing.durationHours ?? "always")}
                options={workerDurations}
                onChange={(value) => {
                  const duration = workerDurations.find((entry) => entry.value === value);
                  if (duration) setEditing({ ...editing, durationHours: duration.hours });
                }}
              />
            }
          />
          <p id="linux-worker-consent" aria-live="polite">
            {workerConsent(editing)}
          </p>
        </Dialog>
      ) : null}
      {access && canStop && (target || stopping === "all") ? (
        <Dialog
          title={target ? "Stop this worker?" : "Turn off workers?"}
          labelledBy="linux-worker-stop-title"
          onClose={() => setStopping(null)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setStopping(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={pending}
                aria-describedby="linux-worker-stop-notice"
                onClick={() => {
                  if (pending) return;
                  setStopping(null);
                  change(
                    target
                      ? {
                          kind: "stop-worker",
                          accessRevision: access.revision,
                          workerId: target.id,
                        }
                      : { kind: "stop-workers", accessRevision: access.revision },
                  );
                }}
              >
                {target ? "Stop worker" : "Turn off"}
              </button>
            </>
          }
        >
          <p id="linux-worker-stop-notice" className="linux-workspace-fingerprint">
            {target?.notice ?? view.stopNotice}
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
