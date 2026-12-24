import { useEffect } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { useHostSelector } from "./use-host-snapshot.js";

const pluginsRevision = (snapshot: HostSnapshot) => snapshot.pluginsRevision;

/**
 * Moves when any plugin changes, or a computer one is on: put it in a read's dependencies and the
 * read runs again then, and after a reconnect.
 */
export function usePluginsRevision(client: HostClient): number {
  useEffect(() => client.subscribePluginsChanged?.(() => undefined), [client]);
  return useHostSelector(client, pluginsRevision);
}
