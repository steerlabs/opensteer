import { mainComputerWords } from "@opensteer/client/computers";
import { homeFailureText, isPresenceCancelled, type HostClient } from "@opensteer/client/host";
import { useSyncExternalStore } from "react";
import { useShell } from "../../app-shell.js";
import { SettingsError, SettingsRow } from "../primitives.js";

// The request outlives Settings. Share only its status, never the archive or download callback.
const exportsByClient = new WeakMap<HostClient, ReturnType<typeof createExportStatus>>();

function createExportStatus() {
  const listeners = new Set<() => void>();
  const idle = { exporting: false, error: null };
  let snapshot: { exporting: boolean; error: string | null } = idle;
  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size && !snapshot.exporting) snapshot = idle;
      };
    },
    update(exporting: boolean, error: string | null = null) {
      snapshot = { exporting, error: listeners.size ? error : null };
      for (const listener of listeners) listener();
    },
  };
}

function exportStatus(client: HostClient) {
  let status = exportsByClient.get(client);
  if (!status) {
    status = createExportStatus();
    exportsByClient.set(client, status);
  }
  return status;
}

/** Export in Settings › Account: the person's own copy of everything in their Opensteer. */
export function ExportEverything() {
  const { hostClient } = useShell();
  const status = exportStatus(hostClient);
  const { exporting, error } = useSyncExternalStore(status.subscribe, status.read, status.read);
  const download = async () => {
    if (status.read().exporting || !hostClient.exportEverything) return;
    status.update(true);
    let failure = null;
    try {
      const { blob, filename } = await hostClient.exportEverything();
      saveFile(blob, filename);
    } catch (reason) {
      // Cancelling "Confirm it’s you" is no failure; "Sign in again" and a moved Opensteer say so.
      if (!isPresenceCancelled(reason)) {
        failure = homeFailureText(reason, "Couldn’t download everything. Try again in a moment.");
      }
    } finally {
      status.update(false, failure);
    }
  };
  if (!hostClient.exportEverything) return null;
  return (
    <>
      <SettingsRow
        id="settings-account-export"
        action={
          <button
            className="btn"
            disabled={exporting}
            onClick={() => void download()}
            type="button"
          >
            {exporting ? mainComputerWords("export.running") : mainComputerWords("export.action")}
          </button>
        }
        detail={mainComputerWords("export.detail")}
        title={mainComputerWords("export.title")}
      />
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
