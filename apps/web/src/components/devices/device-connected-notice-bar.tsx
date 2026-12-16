import { computerGlyph, visibleDeviceConnectedNotices } from "@opensteer/client/computers";
import { dismissDeviceConnectedNotice } from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { useState } from "react";
import { act, failureWords } from "../use-action.js";
import { useHereId } from "../computers/here.js";
import { computerIcon } from "../computers/device-art.js";
import { Icon } from "../icon.js";
import { useShell } from "../app-shell.js";
import { DeviceRemoveDialog } from "./device-page.js";

/**
 * Unobtrusive passing notice shown on all of the person's other devices when
 * a new Mac or phone signs in to this Opensteer.
 */
export function DeviceConnectedNoticeBar() {
  const { hostClient, reportActionError, snapshot } = useShell();
  const hereId = useHereId();
  const notices = visibleDeviceConnectedNotices(snapshot.deviceConnectedNotices, hereId);
  const notice = notices[0] ?? null;
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [removingMachine, setRemovingMachine] = useState<Pick<
    MachineSummary,
    "id" | "name" | "status" | "selfRunnerId" | "capabilities"
  > | null>(null);

  if (!notice && !removingMachine) return null;

  const dismiss = async () => {
    if (!notice || dismissingId === notice.deviceId) return;
    setDismissingId(notice.deviceId);
    try {
      await act(
        hostClient,
        { label: "dismiss this notice", done: "dismissed", happened: "this notice was dismissed" },
        () => dismissDeviceConnectedNotice(hostClient, notice.deviceId),
      );
      await hostClient.refresh();
    } catch (reason) {
      const message = failureWords(reason);
      if (message) reportActionError(message);
    } finally {
      setDismissingId(null);
    }
  };

  const live = snapshot.machines.find((candidate) => candidate.id === notice?.deviceId);
  const openRemove = () => {
    if (!notice) return;
    setRemovingMachine(
      live ?? {
        id: notice.deviceId,
        name: notice.name,
        status: "online",
        selfRunnerId: null,
      },
    );
  };

  return (
    <>
      {notice ? (
        <div className="device-finish-bar" role="status">
          <Icon name={live ? computerIcon(computerGlyph(live)) : "laptop"} />
          <span className="device-finish-bar__text">{`${notice.name} connected`}</span>
          <span className="device-finish-bar__actions">
            <button
              className="link-btn"
              disabled={dismissingId === notice.deviceId}
              onClick={openRemove}
              type="button"
            >
              Remove
            </button>
            <button
              aria-label={`Dismiss ${notice.name} connected notice`}
              className="btn btn--small btn--ghost"
              disabled={dismissingId === notice.deviceId}
              onClick={() => void dismiss()}
              type="button"
            >
              {dismissingId === notice.deviceId ? "Dismissing…" : "Dismiss"}
            </button>
          </span>
        </div>
      ) : null}
      {removingMachine ? (
        <DeviceRemoveDialog
          hostClient={hostClient}
          machine={removingMachine}
          onClose={() => setRemovingMachine(null)}
          onError={(message) => reportActionError(message)}
          profiles={snapshot.browserProfiles}
        />
      ) : null}
    </>
  );
}
