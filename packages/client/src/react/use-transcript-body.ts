import { useCallback, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { useHostRead } from "./use-host-read.js";
import { useSnapshotSelector } from "./use-host-snapshot.js";
import { useThreadTranscriptSelector } from "./use-thread-transcript.js";

interface BodyScope {
  readonly generation?: number | undefined;
  readonly synchronized: boolean;
}
const selectBodyScope = ({ generation, synchronized }: BodyScope): BodyScope => ({
  generation,
  synchronized,
});
const sameBodyScope = (left: BodyScope, right: BodyScope) =>
  left.generation === right.generation && left.synchronized === right.synchronized;
const still = (scope: BodyScope) => ({ getSnapshot: () => scope, subscribe: () => () => {} });
const notRead = still({ synchronized: false });
const atHand = still({ synchronized: true });

export function useTranscriptBody(input: {
  readonly client: HostClient | null | undefined;
  readonly threadId: string | null | undefined;
  readonly itemId: string | undefined;
  readonly nodeId?: string | undefined;
  readonly revision?: string | undefined;
  readonly generation?: number | undefined;
  readonly enabled: boolean;
}) {
  const { client, itemId, threadId, nodeId, enabled, revision } = input;
  const transcript = useThreadTranscriptSelector(
    client ?? null,
    enabled && !nodeId && itemId ? (threadId ?? null) : null,
    selectBodyScope,
    sameBodyScope,
    false,
  );
  // A subagent's step is of its own transcript, which catches up apart from the conversation's.
  const node = useSnapshotSelector(
    !enabled || !nodeId || !itemId || !threadId
      ? notRead
      : client?.getNodeTranscript
        ? (client.getNodeTranscript(threadId, nodeId) ?? notRead)
        : atHand,
    selectBodyScope,
    sameBodyScope,
  );
  const scope = nodeId ? node : transcript;
  const ready = enabled && scope.synchronized;
  const generation = scope.generation ?? input.generation;
  const read = useCallback(async () => {
    const body = await client!.readTranscriptItem(threadId!, itemId!, nodeId);
    if (client!.getCachedTranscriptItem) return null;
    return body ?? null;
  }, [client, itemId, threadId, nodeId]);
  const subscribe = useCallback(
    (listener: () => void) =>
      ready && threadId && itemId
        ? (client?.subscribeTranscriptBody?.(threadId, itemId, nodeId, listener) ?? (() => {}))
        : () => {},
    [client, itemId, threadId, nodeId, ready, generation],
  );
  const cached = useCallback(() => {
    const value =
      ready && threadId && itemId
        ? client?.getCachedTranscriptItem?.(threadId, itemId, nodeId)
        : undefined;
    return !revision || value?.item.revision === revision ? (value ?? null) : null;
  }, [client, itemId, threadId, nodeId, ready, revision]);
  const data = useSyncExternalStore(subscribe, cached, cached);
  const load = useHostRead(
    ready && !!client && !!threadId && !!itemId ? read : null,
    JSON.stringify([threadId, nodeId, itemId, revision, generation]),
    client ?? null,
  );
  return { ...load, data: data ?? load.data };
}
