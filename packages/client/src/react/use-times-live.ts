import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";
import { canRespondToRequests } from "../host/host-connection.js";

/**
 * How often the person's Home came to answer here since this was drawn: 0 until it first does, one
 * more each time it is back and for a restored one. What a screen asked for then is asked again.
 */
export function useTimesLive(client: Pick<HostClient, "getSnapshot" | "subscribe"> | null): number {
  const [times, setTimes] = useState(0);
  useEffect(() => {
    if (client === null) return;
    let live = false;
    const read = (): void => {
      const now = canRespondToRequests(client.getSnapshot());
      if (now && !live) setTimes((before) => before + 1);
      live = now;
    };
    read();
    return client.subscribe(read);
  }, [client]);
  return times;
}
