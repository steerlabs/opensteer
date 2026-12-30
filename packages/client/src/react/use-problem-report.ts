import {
  cloudComputerDiskFull,
  cloudComputerDiskFullCode,
  cloudComputerDiskNearlyFull,
  homeDiskLow,
  supportEmail,
} from "@opensteer/control-plane-protocol";
import { useEffect, useMemo, useState } from "react";
import { restoredBackupLine } from "../computers/main-computer.js";
import { presentClientIssue } from "../feedback/client-issue.js";
import type { HostClient, RunEntry } from "../host/client.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { createClientRead } from "../reads/client-read.js";
import { cloudComputerReport } from "../settings/cloud-computer-version.js";
import { useClientRead } from "./use-client-read.js";
import { useHostSelectorWhen } from "./use-host-snapshot.js";

/** Only the latest failure on the current Cloud Computer links to its settings. */
export function useCloudDiskSettings(
  host: HostClient | null,
  threadId: string | null,
  run: RunEntry,
) {
  const endedAt = run.endedAt;
  return useHostSelectorWhen(
    host,
    !!threadId && !!endedAt,
    (snapshot) => {
      if (!endedAt || snapshot.identityConfig?.homeKind !== "cloud-computer") return false;
      const main = snapshot.mainComputer;
      if (main && (main.state !== "ok" || (main.restoredFrom && main.restoredFrom >= endedAt)))
        return false;
      const thread = snapshot.threads.find((t) => t.id === threadId);
      return (
        thread?.latestRunStatus === "failed" &&
        thread.failureCode === cloudComputerDiskFullCode &&
        thread.latestRunCompletedAt === endedAt
      );
    },
    false,
  );
}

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
  // The retained value is stale during every refresh. Remember a failed read
  // even when another one starts immediately, without issuing another request.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!visible || !resource) return;
    const settled = () => {
      const next = resource.getSnapshot();
      if (next.status !== "ready" || !next.refreshing)
        setFailed(next.status === "ready" && next.stale);
    };
    settled();
    return resource.subscribe(settled);
  }, [visible, resource]);
  const fresh = visible && read.status === "ready" && (!read.stale || (read.refreshing && !failed));
  const current = cloud && fresh ? data : null;
  const report = useMemo(() => cloudComputerReport(current?.body ?? null), [current]);
  const restoredFrom = useHostSelectorWhen(
    host,
    cloud,
    (snapshot) => snapshot.mainComputer?.restoredFrom,
    undefined,
  );
  const version = report?.version;
  const free = current?.workspaceDisk?.freeBytes;
  const ubuntuHelp =
    free === 0
      ? cloudComputerDiskFull
      : free !== undefined && free < 1024 ** 2
        ? cloudComputerDiskNearlyFull
        : null;
  const ubuntu =
    ubuntuHelp ??
    (free === undefined
      ? null
      : "Ubuntu's disk is almost full. Ask your agent to show you large files before you decide what to remove.");
  const home = report?.disk === "85-95" || report?.disk === "over-95" ? homeDiskLow : null;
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
    ubuntuHelp,
    diskSupportAddress: ubuntuHelp || home ? supportEmail : null,
    cloudSpace: [ubuntu, home].filter(Boolean).join("\n\n") || null,
    diskStale: cloud && !fresh,
  };
}
