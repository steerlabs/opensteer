import { useEffect, useState } from "react";
import {
  workersDayChange,
  workersDayDetail,
  workersDayTitle,
  workersTitle,
  workersView,
} from "@opensteer/client/computers";
import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { Dialog } from "../../dialog.js";
import { SettingsRow, SettingsSelect, SettingsSwitch } from "../primitives.js";

export function Workers({
  workspace,
  pending,
  summary,
  change,
}: {
  readonly workspace: LinuxWorkspace;
  readonly pending: boolean;
  readonly summary: "given" | "personal" | "linux";
  readonly change: (change: LinuxWorkspaceChangeRequest["change"]) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const view = workersView(workspace, summary);
  const warning = view?.warning;
  useEffect(() => {
    if (!warning) setConfirming(false);
  }, [warning]);
  if (!view) return null;
  const flip = () => {
    setConfirming(false);
    if (!pending && view.change) change(view.change);
  };
  return (
    <>
      <SettingsRow
        id="linux-workers"
        title={workersTitle}
        detail={view.detail && <span id="linux-workers-detail">{view.detail}</span>}
        action={
          <SettingsSwitch
            label={workersTitle}
            checked={view.on}
            {...(view.detail && { describedBy: "linux-workers-detail" })}
            disabled={pending || !view.change}
            onChange={() => (warning ? setConfirming(true) : flip())}
          />
        }
      />
      {view.day ? (
        <SettingsRow
          id="linux-workers-day"
          title={workersDayTitle}
          detail={workersDayDetail}
          action={
            <SettingsSelect
              label={workersDayTitle}
              value={String(view.day.usd)}
              options={view.day.choices.map((usd) => ({ value: String(usd), label: `$${usd}` }))}
              busy={pending}
              onChange={(usd) => change(workersDayChange(Number(usd)))}
            />
          }
        />
      ) : null}
      {confirming && warning ? (
        <Dialog
          title="Turn off extra computers?"
          labelledBy="linux-workers-off-title"
          onClose={() => setConfirming(false)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={pending}
                aria-describedby="linux-workers-off"
                onClick={flip}
              >
                Turn off
              </button>
            </>
          }
        >
          <p id="linux-workers-off">{warning}</p>
        </Dialog>
      ) : null}
    </>
  );
}
