import { useCallback, useEffect, useState } from "react";
import {
  resolveDeviceDisplayName,
  unwrapRpcResult,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { TriggerSummary } from "@opensteer/triggers";
import { runRead } from "../use-action.js";

export interface AutomationsRead {
  /** Null until the first read answers. */
  readonly summaries: readonly TriggerSummary[] | null;
  /** Why the last read failed, in words; null when it did not, or offline. */
  readonly error: string | null;
  readonly retry: () => void;
}

const selectTriggerRevision = (snapshot: HostSnapshot) => snapshot.triggerRevision;

/**
 * The person's automations, read from the Host and read again whenever one
 * changes. Nothing is read while `active` is false, so a list that is not shown
 * yet costs nothing; once shown, it keeps what it read.
 */
export function useAutomations(hostClient: HostClient, active = true): AutomationsRead {
  const revision = useHostSelector(hostClient, selectTriggerRevision);
  const [summaries, setSummaries] = useState<readonly TriggerSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void runRead(hostClient, {
      resource: "automations",
      read: async () => unwrapRpcResult(await hostClient.rpc["triggers.list"]({})).triggers,
    }).then((result) => {
      if (!current) return;
      if (result.ok) setSummaries(result.value);
      setError(result.ok ? null : result.words);
    });
    return () => {
      current = false;
    };
  }, [active, attempt, hostClient, revision]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { summaries, error, retry };
}

/** The computer an automation runs on: its conversation's work location. */
export function machineOf(
  snapshot: Pick<HostSnapshot, "environments" | "removedDevices" | "threads">,
  anchorThreadId: string,
): string | null {
  const environmentId = snapshot.threads.find(({ id }) => id === anchorThreadId)?.environmentId;
  return resolveDeviceDisplayName({
    environmentId,
    environments: snapshot.environments,
    removedDevices: snapshot.removedDevices,
  });
}
