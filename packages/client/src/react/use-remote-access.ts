import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { requestPersonalRemoteAccess } from "../host/personal-remote-access.js";
import {
  RemoteAccessPortError,
  RemoteAccessRunner,
  remoteAccessActionGoal,
  remoteAccessStallMs,
  remoteAccessView,
  remoteRoute,
  remoteRouteStallsAt,
  type RemoteAccessActionId,
  type RemoteAccessFacts,
  type RemoteAccessLink,
  type RemoteAccessPort,
  type RemoteAccessView,
} from "../host/remote-access.js";
import type { usePersonalRemoteAccess } from "./use-personal-remote-access.js";

export interface RemoteAccessController {
  readonly view: RemoteAccessView;
  /** Runs an action the view offered. Ask its `confirm` first, if it has one. */
  readonly act: (action: RemoteAccessActionId) => void;
  /** Stops the steps not yet sent, as closing the view does. */
  readonly stop: () => void;
}

/**
 * "Remote access" for one computer. The caller passes its own remote
 * access observation, so a screen reads that status once, and the platform
 * port that signs in and links on this device.
 */
export function useRemoteAccess(input: {
  /** Null while this screen has no computer to talk to; requests then fail. */
  readonly hostClient: HostClient | null;
  readonly remote: ReturnType<typeof usePersonalRemoteAccess>;
  readonly port: RemoteAccessPort;
  readonly link: RemoteAccessLink | null;
  readonly signedIn: boolean | null;
  readonly computerName: string | null;
  /** The computer's own app knows whether it is online; null elsewhere. */
  readonly online?: boolean | null;
}): RemoteAccessController {
  const { computerName, hostClient, link, online = null, port, remote, signedIn } = input;
  const [connectingStalled, setConnectingStalled] = useState(false);
  // Read again the moment the Host's "connecting" has gone on long enough to offer Try again.
  const [tick, setTick] = useState(0);
  const facts = useMemo<RemoteAccessFacts>(
    () => ({
      computerName,
      connectingStalled,
      link,
      now: Date.now(),
      online,
      signedIn,
      status: remote.status,
      statusUnreadable: remote.status === null && remote.error !== null,
    }),
    // `tick` only asks for a fresh `now`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [computerName, connectingStalled, link, online, remote.error, remote.status, signedIn, tick],
  );
  const stallsAt = facts.status ? remoteRouteStallsAt(remoteRoute(facts.status, facts.now)) : null;
  useEffect(() => {
    if (stallsAt === null) return;
    const timer = setTimeout(
      () => setTick((value) => value + 1),
      Math.max(0, stallsAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [stallsAt]);
  const hostClientRef = useRef(hostClient);
  hostClientRef.current = hostClient;
  const [runner] = useState(
    () =>
      new RemoteAccessRunner({
        facts,
        port,
        request: (intent) => {
          const client = hostClientRef.current;
          return client
            ? requestPersonalRemoteAccess(client, intent)
            : Promise.reject(new RemoteAccessPortError("This computer isn’t connected right now."));
        },
      }),
  );
  useEffect(() => runner.update(facts, port), [facts, port, runner]);
  useEffect(() => () => runner.stop(), [runner]);
  const run = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);
  // "Connecting…" while nothing runs gets `remoteAccessStallMs` to resolve; then the view says
  // so and offers Try again. Anything else (reachable, a failure, a run) starts the wait over.
  const waiting =
    run.kind === "idle" && remoteAccessView({ ...facts, connectingStalled: false }, run).state;
  const quietlyConnecting = waiting === "connecting";
  useEffect(() => {
    if (!quietlyConnecting) {
      setConnectingStalled(false);
      return;
    }
    const timer = setTimeout(() => setConnectingStalled(true), remoteAccessStallMs);
    return () => clearTimeout(timer);
  }, [quietlyConnecting]);
  const view = useMemo(() => remoteAccessView(facts, run), [facts, run]);
  const act = useCallback(
    (action: RemoteAccessActionId) => {
      const goal = remoteAccessActionGoal(action, facts, run);
      if (goal) runner.start(goal);
    },
    [facts, run, runner],
  );
  const stop = useCallback(() => runner.stop(), [runner]);
  return { act, stop, view };
}
