import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useCallback, useRef, useSyncExternalStore } from "react";

interface SettingsHost {
  readonly deploymentShape: HostSnapshot["deploymentShape"];
  readonly identityConfig: HostSnapshot["identityConfig"];
  readonly iphoneAppsAvailable: boolean;
  readonly machineRevision: number;
  readonly machines: HostSnapshot["machines"];
  /** Null while the Host does not move quiet tasks to Done, or has not said after how long. */
  readonly quietTaskDays: HostSnapshot["quietTaskDays"];
  readonly searchSuggestionsAvailable: boolean;
}

/**
 * The open Deployment's Host as Settings needs it, or null while none is open.
 * A Settings page stands on a stack whose Home keeps streaming beneath it, so
 * it reads without loading and re-renders only when something it shows moves.
 */
export function useSettingsHost(hostClient: HostClient | null): SettingsHost | null {
  const cached = useRef<SettingsHost | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => hostClient?.subscribe(listener) ?? (() => undefined),
    [hostClient],
  );
  const read = useCallback((): SettingsHost | null => {
    if (hostClient === null) return null;
    const snapshot = hostClient.getSnapshot();
    const previous = cached.current;
    const next: SettingsHost = {
      deploymentShape: snapshot.deploymentShape,
      identityConfig: snapshot.identityConfig,
      iphoneAppsAvailable: snapshot.iphoneAppsAvailable,
      machineRevision: snapshot.machineRevision,
      machines: snapshot.machines,
      quietTaskDays: snapshot.quietTasksAvailable === true ? snapshot.quietTaskDays : null,
      searchSuggestionsAvailable: snapshot.searchSuggestionsAvailable === true,
    };
    if (
      previous !== null &&
      (Object.keys(next) as (keyof SettingsHost)[]).every((key) => previous[key] === next[key])
    ) {
      return previous;
    }
    cached.current = next;
    return next;
  }, [hostClient]);
  return useSyncExternalStore(subscribe, read, read);
}
