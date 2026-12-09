import { mainComputerWords } from "@opensteer/client/computers";
import { homeFailureText, isPresenceCancelled } from "@opensteer/client/host";
import { useState } from "react";
import { useShell } from "../../app-shell.js";
import { SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";

/** Export in Settings › Account: the person's own copy of everything in their Opensteer. */
export function ExportEverything() {
  const { hostClient } = useShell();
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        setError(homeFailureText(reason, "Couldn’t download everything. Try again in a moment."));
      })
      .finally(() => setExporting(false));
  };
  if (!exportEverything) return null;
  return (
    <>
      <SettingsGroup heading={null} headingId="settings-account-export">
        <SettingsRow
          action={
            <button className="btn" disabled={exporting} onClick={download} type="button">
              {exporting ? mainComputerWords("export.running") : mainComputerWords("export.action")}
            </button>
          }
          detail={mainComputerWords("export.detail")}
          title={mainComputerWords("export.title")}
        />
      </SettingsGroup>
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
