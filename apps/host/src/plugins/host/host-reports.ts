import type { PluginHostRunUpdate, PluginHostStore } from "@opensteer/database";
import type { CallbackInput, Report } from "@opensteer/plugin-host/protocol";
import type { PluginChangeNotices } from "../../runtime/plugin-change-notices.js";

export type BackgroundNotices = Pick<PluginChangeNotices, "dataChanged" | "pluginChanged">;

export const isWake = (source: CallbackInput<"/report">["source"]) =>
  source === "wake" || source === "alarm" || source === "queued";

function runUpdates(report: Report): PluginHostRunUpdate[] {
  return (report.batch?.runs ?? []).map(
    ({ run, time, wakeAt, status, error, payload, forUser, stateCleared }) => ({
      kind: run.kind,
      name: run.kind === "scheduled" ? run.job : run.workflow,
      runKey: run.kind === "scheduled" ? run.slot : run.executionId,
      status,
      time: new Date(time),
      wakeAt: wakeAt == null ? null : new Date(wakeAt),
      error: error ?? null,
      payload,
      forUser: forUser ?? null,
      ...(stateCleared ? { stateCleared } : {}),
    }),
  );
}

/** A successful acknowledgement lets the worker advance the plugin's event outbox.
 * There are no subscribers. A report belongs to its build even when its call failed. */
export async function recordHostReport(
  store: Pick<PluginHostStore, "acceptReport">,
  notices: BackgroundNotices,
  { plugin, build, report, source }: CallbackInput<"/report">,
) {
  const { failure, parked } = report.status;
  const runs = runUpdates(report);
  const owner = await store.acceptReport(
    plugin,
    build,
    {
      nextWakeAt: report.nextWakeAt === null ? null : new Date(report.nextWakeAt),
      failure,
      parked,
    },
    runs,
    !isWake(source),
  );
  if (!owner) return false;
  if (report.pagesChanged) notices.dataChanged(owner, plugin);
  if (runs.length || failure || parked.length)
    notices.pluginChanged(owner, {
      pluginIds: [plugin],
      ...(runs.length
        ? {
            categories: [
              ...(runs.some((r) => r.kind === "scheduled")
                ? ["scheduledRuns" as const, "schedules" as const]
                : []),
              ...(runs.some((r) => r.kind === "workflow") ? ["workflowRuns" as const] : []),
            ],
          }
        : {}),
    });
  return true;
}
