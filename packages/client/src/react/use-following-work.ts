import type { FollowingWork } from "@opensteer/protocol/personal-sync";
import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";

/**
 * What a change of the main computer takes along, counted by the Home as this opens; null until
 * it answered, when it can't, and at a Home that doesn't.
 */
export function useFollowingWork(host: Pick<HostClient, "getSnapshot" | "rpc">) {
  const snapshot = host.getSnapshot();
  const available = snapshot.workFollowsMainComputerAvailable === true;
  // Refresh the preview if a computer sleeps or reconnects while the picker is open.
  const devices = JSON.stringify(
    snapshot.machines.map(({ id, status, asleepSince }) => [id, status, asleepSince]),
  );
  const [preview, setPreview] = useState<{
    host: typeof host;
    devices: string;
    work: FollowingWork;
  }>();
  useEffect(() => {
    if (!available) return;
    let open = true;
    void host.rpc["mainComputer.change.preview"]({}).then(
      (answer) => {
        if (open && answer.ok) setPreview({ host, devices, work: answer.data });
      },
      () => undefined,
    );
    return () => {
      open = false;
    };
  }, [available, host, devices]);
  if (!available || preview?.host !== host) return null;
  return preview.devices === devices ? preview.work : { ...preview.work, devices: undefined };
}
