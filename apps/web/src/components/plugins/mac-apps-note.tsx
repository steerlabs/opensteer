import { useEffect, useRef, useState } from "react";
import type { DeviceId } from "@opensteer/core";
import { usePluginsList } from "@opensteer/client/react";
import {
  computersOff,
  macAppsNote,
  macAppsNoteKey,
  type PluginSummaryView,
} from "@opensteer/client/plugins";
import { useShell } from "../app-shell.js";
import { TurnOnButton, useHereDeviceId } from "../devices/device-permissions.js";
import { Notice } from "../notice.js";

function wasRead(key: string): boolean {
  try {
    return window.localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}
function markRead(key: string): void {
  try {
    window.localStorage.setItem(key, "1");
  } catch {
    // Without storage it may be said again; nothing depends on it.
  }
}

/**
 * Says once why plugins that worked before the move to one plugin system are off in macOS. It is
 * gone once every one is on, or the person dismissed it, and does not come back on this device.
 */
export function MacAppsNote({
  deviceId,
  plugins,
}: {
  readonly deviceId?: DeviceId | undefined;
  /** Null until they are read. */
  readonly plugins: readonly PluginSummaryView[] | null;
}) {
  const { snapshot } = useShell();
  const hereId = useHereDeviceId();
  const key = macAppsNoteKey(snapshot.deploymentId ?? "");
  const [read, setRead] = useState(() => wasRead(key));
  const note =
    read || !plugins
      ? null
      : macAppsNote(plugins, { hereId, off: computersOff(snapshot.machines), deviceId });
  const shown = useRef(false);
  const done = shown.current && plugins !== null && note === null && !read;
  useEffect(() => {
    if (note) shown.current = true;
    if (done) markRead(key);
  });
  if (!note) return null;
  const { text, turnOn } = note;
  return (
    <Notice icon="laptop">
      <div className="mac-apps-note">
        <p>{text}</p>
        <div className="form-actions">
          {turnOn ? (
            <TurnOnButton
              className="btn btn--small btn--primary"
              name={turnOn.name}
              named
              permissions={turnOn.permissions}
              plugin={turnOn.app.bundleId}
            />
          ) : null}
          <button
            className="btn btn--small btn--ghost"
            onClick={() => {
              markRead(key);
              setRead(true);
            }}
            type="button"
          >
            Dismiss
          </button>
        </div>
      </div>
    </Notice>
  );
}

/** The same on this Mac's own page, which has read no plugins of its own. */
export function ThisMacAppsNote({ deviceId }: { readonly deviceId: DeviceId }) {
  const { hostClient, snapshot } = useShell();
  const enabled = !wasRead(macAppsNoteKey(snapshot.deploymentId ?? ""));
  const { state } = usePluginsList(hostClient, { deviceId, enabled });
  return <MacAppsNote deviceId={deviceId} plugins={state.plugins} />;
}
