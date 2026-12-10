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

/** What one Home's read answered: the client it came from travels with it. */
interface AutomationsAnswer {
  readonly client: HostClient;
  readonly summaries: readonly TriggerSummary[] | null;
  readonly error: string | null;
}

/**
 * The person's automations, read from the Host and read again whenever one
 * changes. Nothing is read while `active` is false, so a list that is not shown
 * yet costs nothing; once shown, it keeps what it read.
 *
 * What was read belongs to the Home it was read from: after a switch to another
 * Home the list is unread again in that same render, so nothing of the earlier
 * Home's automations is ever shown, or linked to, under the new one.
 */
export function useAutomations(hostClient: HostClient, active = true): AutomationsRead {
  const revision = useHostSelector(hostClient, selectTriggerRevision);
  const [answer, setAnswer] = useState<AutomationsAnswer>({
    client: hostClient,
    summaries: null,
    error: null,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void runRead(hostClient, {
      resource: "automations",
      read: async () => unwrapRpcResult(await hostClient.rpc["triggers.list"]({})).triggers,
    }).then((result) => {
      if (!current) return;
      setAnswer((previous) => ({
        client: hostClient,
        summaries: result.ok
          ? result.value
          : previous.client === hostClient
            ? previous.summaries
            : null,
        error: result.ok ? null : result.words,
      }));
    });
    return () => {
      current = false;
    };
  }, [active, attempt, hostClient, revision]);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const own = answer.client === hostClient;
  return {
    summaries: own ? answer.summaries : null,
    error: own ? answer.error : null,
    retry,
  };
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
