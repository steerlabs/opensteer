import { useEffect, useLayoutEffect, useState } from "react";
import type { HostClient } from "../host/client.js";

const pauseMs = 600;
const deadlines = new WeakMap<HostClient, Map<string, number>>();

type Agent = { readonly client: HostClient; readonly connectionId: string };

function agentKey({ client, connectionId }: Agent) {
  const { user, deploymentId } = client.getSnapshot();
  return JSON.stringify([deploymentId, user?.id, connectionId]);
}

function rememberStop(client: HostClient, key: string) {
  const held = deadlines.get(client) ?? new Map<string, number>();
  deadlines.set(client, held);
  const until = performance.now() + pauseMs;
  held.set(key, until);
  setTimeout(() => {
    if (held.get(key) === until) held.delete(key);
  }, pauseMs);
}

function remaining(client: HostClient, key: string) {
  const until = deadlines.get(client)?.get(key) ?? 0;
  return Math.max(0, Math.ceil(until - performance.now()));
}

/** When Resume replaces Stop, let a second tap land before enabling it. Opening an
 * already stopped agent needs no delay, and Stop must always be available at once. */
export function useResumeDelay(action: "stop" | "resume" | undefined, agent?: Agent): boolean {
  const client = agent?.client;
  const key = agent && agentKey(agent);
  const [afterStop, setAfterStop] = useState(action === "stop");

  // A replacement row can mount in the very same commit. React runs layout cleanups
  // before the new row's layout effect, so even that first paint respects the deadline.
  useLayoutEffect(() => {
    if (!client || !key) return;
    if (action === "stop") return () => rememberStop(client, key);
    setAfterStop(remaining(client, key) > 0);
    return;
  }, [action, client, key]);

  useEffect(() => {
    if (action === "stop") {
      setAfterStop(true);
      return;
    }
    if (!afterStop) return;
    const delay = client && key ? remaining(client, key) : pauseMs;
    const timer = setTimeout(() => setAfterStop(false), delay);
    return () => clearTimeout(timer);
  }, [action, afterStop, client, key]);
  return action === "resume" && afterStop;
}
