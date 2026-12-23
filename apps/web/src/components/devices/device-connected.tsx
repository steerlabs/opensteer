import { computerGlyph, visibleDeviceConnectedNotices } from "@opensteer/client/computers";
import { dismissDeviceConnectedNotice } from "@opensteer/client/host";
import { useNavigate } from "react-router";
import { useStandingPopUp } from "../pop-up.js";
import { useHereId } from "../computers/here.js";
import { computerIcon } from "../computers/device-art.js";
import { useShell } from "../app-shell.js";
import { useAddingDevice } from "./adding-device.js";
import { deviceRoute } from "./device-routes.js";

/**
 * Tells the person, on each of their other devices, that a new Mac or phone signed in to this
 * Opensteer. Add a device says so itself while it is open, so this waits.
 */
export function DeviceConnected() {
  const { hostClient, reportFailure, snapshot } = useShell();
  const navigate = useNavigate();
  const hereId = useHereId();
  const adding = useAddingDevice();
  const notice = visibleDeviceConnectedNotices(snapshot.deviceConnectedNotices, hereId)[0] ?? null;
  const live = snapshot.machines.find((candidate) => candidate.id === notice?.deviceId);
  const seen = (deviceId: string) =>
    void dismissDeviceConnectedNotice(hostClient, deviceId)
      .then(() => hostClient.refresh())
      .catch(reportFailure("close this notice"));
  useStandingPopUp(
    "device-connected",
    notice && !adding
      ? {
          title: `${notice.name} joined`,
          detail: "It signed in to your Opensteer.",
          icon: live ? computerIcon(computerGlyph(live)) : "laptop",
          onClose: () => seen(notice.deviceId),
          ...(live
            ? {
                action: {
                  label: "View",
                  run: () => {
                    seen(notice.deviceId);
                    void navigate(deviceRoute(notice.deviceId));
                  },
                },
              }
            : {}),
        }
      : null,
  );
  return null;
}
