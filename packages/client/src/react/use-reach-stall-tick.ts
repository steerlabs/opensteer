import { useEffect, useState } from "react";
import { reachStallsAt, type ExternalAgentsReach } from "../host/connected-agents.js";

/**
 * Draws again the moment a reconnecting Remote access has been unreachable for `remoteAccessStallMs`,
 * so Try again appears then rather than at whatever draws next. One timer for that moment,
 * never a poll; the caller reads `externalAgentsReach` again when it draws.
 */
export function useReachStallTick(reach: ExternalAgentsReach): void {
  const [, setTick] = useState(0);
  const at = reachStallsAt(reach);
  useEffect(() => {
    if (at === null) return;
    // One millisecond past the moment, so the next read is at or after it.
    const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, at - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [at]);
}
