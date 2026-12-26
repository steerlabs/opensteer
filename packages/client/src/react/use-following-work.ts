import type { FollowingWork } from "@opensteer/protocol/personal-sync";
import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";
import { canRespondToRequests } from "../host/host-connection.js";
import { useHostSelector } from "./use-host-snapshot.js";

/**
 * What a change of the main computer takes along, counted by the Home as this opens and each time
 * it is back; null until it answered, and when it can't.
 */
export function useFollowingWork(host: Pick<HostClient, "getSnapshot" | "rpc" | "subscribe">) {
  const snapshot = host.getSnapshot();
  const ready = useHostSelector(host, canRespondToRequests);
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
    if (!ready) return;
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
  }, [ready, host, devices]);
  if (preview?.host !== host) return null;
  return preview.devices === devices ? preview.work : { ...preview.work, devices: undefined };
}
