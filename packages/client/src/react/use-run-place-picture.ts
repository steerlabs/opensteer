import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import {
  retainRunPlacePicture,
  runPlacePicture,
  subscribeRunPlacePicture,
} from "../host/run-place-picture.js";

export function useRunPlacePicture(
  client: HostClient,
  threadId: string,
  runId: string | null,
  visible: boolean,
) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeRunPlacePicture(client, threadId, listener),
    [client, threadId],
  );
  const get = useCallback(
    () => runPlacePicture(client, threadId, runId),
    [client, threadId, runId],
  );
  const picture = useSyncExternalStore(subscribe, get, get);
  useEffect(
    () => (visible ? retainRunPlacePicture(client, threadId, runId) : undefined),
    [client, threadId, runId, visible],
  );
  return picture;
}
