import { mainComputerBackupDetail, mainComputerWords } from "@opensteer/client/computers";
import {
  HostClientRequestError,
  isPresenceCancelled,
  mutationIdempotencyKey,
} from "@opensteer/client/host";
import { presenceRequiredReason } from "@opensteer/core";
import { useState } from "react";
import { useShell } from "../../app-shell.js";
import { act, failureWords } from "../../use-action.js";
import { SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";

/**
 * Backups and Export in Settings › Account: when Opensteer was last backed up, Back up now, and
 * the person's own copy of everything. Backups show only where the Home publishes them.
 */
export function BackupsAndExport() {
  const { hostClient, snapshot } = useShell();
  const status = snapshot.mainComputer;
  const [backingUp, setBackingUp] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = backingUp || status?.backingUp === true;
  const backUp = () => {
    if (running) return;
    setBackingUp(true);
    setError(null);
    void act(
      hostClient,
      { label: "back up Opensteer", done: "backed up", happened: "the backup started" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey("backup-run"),
          type: "backup.run",
        }),
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setBackingUp(false));
  };
  const exportEverything = hostClient.exportEverything?.bind(hostClient);
  const download = () => {
    if (exporting || !exportEverything) return;
    setExporting(true);
    setError(null);
    void exportEverything()
      .then(({ blob, filename }) => saveFile(blob, filename))
      .catch((reason: unknown) => {
        // Cancelling "Confirm it’s you" is no failure; "Sign in again" and a moved Opensteer say so.
        if (isPresenceCancelled(reason)) return;
        setError(
          reason instanceof HostClientRequestError &&
            (reason.reason === presenceRequiredReason || reason.code === "conflict")
            ? reason.message
            : "Couldn’t download everything. Try again in a moment.",
        );
      })
      .finally(() => setExporting(false));
  };
  if (!status && !exportEverything) return null;
  return (
    <>
      {status ? (
        <SettingsGroup heading={null} headingId="settings-account-backups">
          <SettingsRow
            action={
              <button className="btn" disabled={running} onClick={backUp} type="button">
                {running ? mainComputerWords("backup.running") : mainComputerWords("backup.now")}
              </button>
            }
            detail={mainComputerBackupDetail({ ...status, backingUp: running })}
            title={mainComputerWords("backup.title")}
          />
        </SettingsGroup>
      ) : null}
      {exportEverything ? (
        <SettingsGroup heading={null} headingId="settings-account-export">
          <SettingsRow
            action={
              <button className="btn" disabled={exporting} onClick={download} type="button">
                {exporting
                  ? mainComputerWords("export.running")
                  : mainComputerWords("export.action")}
              </button>
            }
            detail={mainComputerWords("export.detail")}
            title={mainComputerWords("export.title")}
          />
        </SettingsGroup>
      ) : null}
      <SettingsError message={error} />
    </>
  );
}

/** Hands the file to the browser, or to the Mac app, which saves it to Downloads. */
function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
