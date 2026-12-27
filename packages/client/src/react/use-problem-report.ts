import { useEffect, useMemo } from "react";
import { restoredBackupLine } from "../computers/main-computer.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import type { HostClient } from "../host/client.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { createClientRead } from "../reads/client-read.js";
import { cloudComputerReport } from "../settings/cloud-computer-version.js";
import { useClientRead } from "./use-client-read.js";
import { useHostSelectorWhen } from "./use-host-snapshot.js";

/** Diagnostics and About share one read. Neither the disk sample nor an update result
 * changes a stored resource, so refresh while the page is visible and on reconnect. */
export function useProblemReport(host: HostClient | null, visible: boolean) {
  const resource = useMemo(
    () =>
      host &&
      createClientRead(host, {
        key: "problems",
        label: "problems",
        read: async () => unwrapRpcResult(await host.rpc["problems.get"]({})),
        subscribeInvalidation: (invalidate) =>
          host.subscribePluginsChanged((change) => {
            if (!change.categories) invalidate();
          }),
      }),
    [host],
  );
  const read = useClientRead(resource, { enabled: visible });
  const { data, refresh } = read;
  const cloud = data?.reporting.destination === "operator";
  const sample = cloud || !!data?.workspaceDisk;
  useEffect(() => {
    if (!visible || !sample) return;
    const timer = setInterval(refresh, 60_000);
    return () => clearInterval(timer);
  }, [visible, sample, refresh]);
  const current =
    cloud && read.status === "ready" && (!read.stale || read.refreshing) ? data : null;
  const report = useMemo(() => cloudComputerReport(current?.body ?? null), [current]);
  const restoredFrom = useHostSelectorWhen(
    host,
    cloud,
    (snapshot) => snapshot.mainComputer?.restoredFrom,
    undefined,
  );
  const version = report?.version;
  return {
    data,
    error: read.issue ? presentClientIssue(read.issue).title : null,
    cloudVersion:
      version && restoredFrom
        ? {
            ...version,
            detail: [version.detail, restoredBackupLine(restoredFrom)].filter(Boolean).join(" · "),
          }
        : (version ?? null),
    cloudDisk: report?.disk,
    workspaceLow: !!current?.workspaceDisk,
  };
}
