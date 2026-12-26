import { useEffect } from "react";
import type { HostClient } from "../host/client.js";
import { canRespondToRequests } from "../host/host-connection.js";

/**
 * Reads Done once the person's Home answers here, never from a saved start, and again when what was
 * held for the viewer was cleared: a restored Home, another sign-in. The client keeps it current
 * from then on.
 */
export function useDoneTasks(client: HostClient | null): void {
  useEffect(() => {
    if (client === null) return;
    let asked = false;
    const ask = (): void => {
      const snapshot = client.getSnapshot();
      if (snapshot.session !== "authenticated") asked = false;
      else if (!asked && canRespondToRequests(snapshot)) {
        asked = true;
        void client.loadDoneTasks().catch(() => undefined);
      }
    };
    ask();
    return client.subscribe(ask);
  }, [client]);
}
