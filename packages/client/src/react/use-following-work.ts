import type { FollowingWork } from "@opensteer/protocol/personal-sync";
import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";

/**
 * What a change of the main computer takes along, counted by the Home as this opens; null until
 * it answered, when it can't, and at a Home that doesn't.
 */
export function useFollowingWork(host: Pick<HostClient, "getSnapshot" | "rpc">) {
  const available = host.getSnapshot().workFollowsMainComputerAvailable === true;
  const [work, setWork] = useState<FollowingWork | null>(null);
  useEffect(() => {
    if (!available) return;
    let open = true;
    void host.rpc["mainComputer.change.preview"]({}).then(
      (answer) => {
        if (open && answer.ok) setWork(answer.data);
      },
      () => undefined,
    );
    return () => {
      open = false;
    };
  }, [available, host]);
  return work;
}
