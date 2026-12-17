import { computerGlyph, visibleDeviceConnectedNotices } from "@opensteer/client/computers";
import { dismissDeviceConnectedNotice } from "@opensteer/client/host";
import { useState } from "react";
import { Link } from "react-router";
import { act, failureWords } from "../use-action.js";
import { useHereId } from "../computers/here.js";
import { computerIcon } from "../computers/device-art.js";
import { Icon } from "../icon.js";
import { useShell } from "../app-shell.js";
import { useAddingDevice } from "./adding-device.js";
import { deviceRoute } from "./device-routes.js";

/**
 * Unobtrusive passing notice shown on all of the person's other devices when
 * a new Mac or phone signs in to this Opensteer. Add a device says so itself
 * while it is open, so the notice waits.
 */
export function DeviceConnectedNoticeBar() {
  const { hostClient, reportActionError, snapshot } = useShell();
  const hereId = useHereId();
  const adding = useAddingDevice();
  const notices = visibleDeviceConnectedNotices(snapshot.deviceConnectedNotices, hereId);
  const notice = notices[0] ?? null;
  const [dismissingId, setDismissingId] = useState<string | null>(null);

  if (!notice || adding) return null;

  const dismiss = async () => {
    if (dismissingId === notice.deviceId) return;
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

  const live = snapshot.machines.find((candidate) => candidate.id === notice.deviceId);
  return (
    <div className="device-finish-bar" role="status">
      <Icon name={live ? computerIcon(computerGlyph(live)) : "laptop"} />
      <span className="device-finish-bar__text">{`${notice.name} joined`}</span>
      <span className="device-finish-bar__actions">
        {live ? (
          <Link
            className="btn btn--small"
            onClick={() => void dismiss()}
            to={deviceRoute(notice.deviceId)}
          >
            View
          </Link>
        ) : null}
        <button
          aria-label={`Dismiss ${notice.name} joined notice`}
          className="btn btn--small btn--ghost"
          disabled={dismissingId === notice.deviceId}
          onClick={() => void dismiss()}
          type="button"
        >
          {dismissingId === notice.deviceId ? "Dismissing…" : "Dismiss"}
        </button>
      </span>
    </div>
  );
}
