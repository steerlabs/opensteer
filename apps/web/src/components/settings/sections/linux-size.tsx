import { useEffect, useState } from "react";
import { growthTitle, restartEnds, sizeView } from "@opensteer/client/computers";
import type { RunningTask } from "@opensteer/client/host";
import type {
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
} from "@opensteer/control-plane-protocol";
import { Dialog } from "../../dialog.js";
import { SettingsRow, SettingsSwitch } from "../primitives.js";

export function LinuxSize({
  workspace,
  given,
  pending,
  change,
  readRunning,
}: {
  readonly workspace: LinuxWorkspace;
  readonly given: boolean;
  readonly pending: boolean;
  readonly change: (change: LinuxWorkspaceChangeRequest["change"]) => void;
  readonly readRunning?: (signal: AbortSignal) => Promise<readonly RunningTask[] | undefined>;
}) {
  const [confirming, setConfirming] = useState(false);
  const view = sizeView(workspace, given);
  const restart = view?.restart;
  useEffect(() => {
    if (!restart) setConfirming(false);
  }, [restart]);
  if (!view) return null;
  const { keep, keepLabel, growthDetail } = view;
  return (
    <>
      <SettingsRow
        id="linux-size"
        title={view.title}
        detail={view.detail}
        action={
          keep || restart ? (
            <>
              {keep ? (
                <button
                  type="button"
                  className="btn btn--small"
                  disabled={pending}
                  onClick={() => change(keep)}
                >
                  {keepLabel}
                </button>
              ) : null}
              {restart ? (
                <button
                  type="button"
                  className="btn btn--small"
                  aria-haspopup="dialog"
                  disabled={pending}
                  onClick={() => setConfirming(true)}
                >
                  Restart now
                </button>
              ) : null}
            </>
          ) : undefined
        }
      />
      <SettingsRow
        id="linux-growth"
        title={growthTitle}
        detail={growthDetail && <span id="linux-growth-detail">{growthDetail}</span>}
        action={
          <SettingsSwitch
            label={growthTitle}
            checked={view.growthOn}
            {...(growthDetail && { describedBy: "linux-growth-detail" })}
            disabled={pending}
            onChange={() => change(view.growth)}
          />
        }
      />
      {confirming && restart ? (
        <Restart
          workspace={workspace}
          becomes={view.detail}
          pending={pending}
          readRunning={readRunning}
          onClose={() => setConfirming(false)}
          onRestart={() => {
            setConfirming(false);
            change(restart);
          }}
        />
      ) : null}
    </>
  );
}

function Restart({
  workspace,
  becomes,
  pending,
  readRunning,
  onClose,
  onRestart,
}: {
  readonly workspace: LinuxWorkspace;
  readonly becomes: string | null;
  readonly pending: boolean;
  readonly readRunning:
    ((signal: AbortSignal) => Promise<readonly RunningTask[] | undefined>) | undefined;
  readonly onClose: () => void;
  readonly onRestart: () => void;
}) {
  const [running, setRunning] = useState<{ readonly tasks: readonly RunningTask[] | undefined }>();
  useEffect(() => {
    const ending = new AbortController();
    const read = readRunning?.(ending.signal) ?? Promise.reject(new Error("Not this computer"));
    read.then(
      (tasks) => !ending.signal.aborted && setRunning({ tasks }),
      () => !ending.signal.aborted && setRunning({ tasks: undefined }),
    );
    return () => ending.abort();
  }, [readRunning]);
  const ends = running && restartEnds(running.tasks, workspace);
  return (
    <Dialog
      labelledBy="linux-restart-title"
      title="Restart now?"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--danger"
            // Nobody agrees to a list that isn't there yet.
            disabled={pending || !ends}
            onClick={onRestart}
          >
            Restart now
          </button>
        </>
      }
    >
      <p>
        {becomes} It takes one to two minutes. Files stay. Tasks at work go on by themselves
        afterwards, and programs do not.
      </p>
      {!ends ? (
        <p role="status">Looking at what runs there…</p>
      ) : ends.length ? (
        <>
          <p>This ends:</p>
          <ul>
            {ends.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      ) : (
        <p>Nothing runs there now.</p>
      )}
    </Dialog>
  );
}
