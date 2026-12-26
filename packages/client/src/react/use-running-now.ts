import { useScreenVisible } from "./screen-visible.js";
import { useEffect, useMemo, useState } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { SubagentCache } from "../host/subagent-model.js";
import { runningNow, sameRunningNow, type RunningNow } from "../host/subagent-now.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { useThreadTranscript } from "./use-thread-transcript.js";
import { useWorkerTranscripts } from "./use-worker-transcripts.js";

/**
 * What runs in one conversation now. Its subagents and commands are cards in
 * the thread's own transcript, never in the Host snapshot, so this reads both.
 * Out of reach of the conversation's computer, everything is last known.
 */
export function useRunningNow(
  hostClient: HostClient,
  threadId: string,
  reachable: boolean,
  /** Whether its screen is in front; one stacked out of sight holds no subscription. */
  observed = true,
): RunningNow | null {
  const { entries, requests } = useThreadTranscript(hostClient, threadId, observed);
  // A working assignee's step shows while its own transcript is held live.
  const workers = useWorkerTranscripts(hostClient);
  const select = useMemo(() => {
    const cache = new SubagentCache();
    let held: { readonly inputs: readonly unknown[]; readonly value: RunningNow | null } | null =
      null;
    return (snapshot: HostSnapshot) => {
      // Only these snapshot fields move a card; anything else costs a comparison.
      const inputs = [
        snapshot.assignments,
        snapshot.connection,
        snapshot.environments,
        snapshot.network,
        snapshot.threads,
        snapshot.waitingRequests,
      ];
      if (held && inputs.every((input, index) => input === held?.inputs[index])) return held.value;
      const value = runningNow(
        {
          ...snapshot,
          connection: reachable ? snapshot.connection : "offline",
          transcripts: { ...workers, [threadId]: entries },
          requests: { [threadId]: requests },
        },
        threadId,
        cache,
      );
      held = { inputs, value };
      return value;
    };
  }, [entries, reachable, requests, threadId, workers]);
  return useHostSelector(hostClient, select, sameRunningNow);
}

const outputEveryMs = 2_000;

/** The latest output of what `threadId` left running, read while someone looks; null stops. */
export function useBackgroundOutput(
  hostClient: Pick<HostClient, "readBackgroundWork">,
  threadId: string | null,
): ReadonlyMap<string, string> | null {
  const visible = useScreenVisible(threadId !== null);
  const [output, setOutput] = useState<ReadonlyMap<string, string> | null>(null);
  // Keep the last output on screen until its replacement arrives after a pause.
  useEffect(() => () => setOutput(null), [hostClient, threadId]);
  useEffect(() => {
    if (threadId === null || !visible) return;
    const lifetime = new AbortController();
    const read = async (): Promise<void> => {
      // A read that fails says nothing new; the next one may.
      await hostClient.readBackgroundWork(threadId, lifetime.signal).then(
        (value) => {
          if (!lifetime.signal.aborted) setOutput(value);
        },
        () => undefined,
      );
      if (!lifetime.signal.aborted) timer = setTimeout(read, outputEveryMs);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    void read();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [hostClient, threadId, visible]);
  return output;
}
