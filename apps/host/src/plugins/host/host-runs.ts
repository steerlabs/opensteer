import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import type { IdentifiedHostRun, PluginHostRunKind, PluginHostStore } from "@opensteer/database";
import {
  pluginRunsMax,
  type PluginScheduledRunView,
  type PluginWorkflowRunView,
} from "@opensteer/protocol";
import type { HostTools } from "./host-tools.js";

export function jobId(plugin: string, name: string) {
  return (
    "job_" +
    createHash("sha256")
      .update(JSON.stringify([plugin, name]))
      .digest("hex")
  );
}

export function failure(run: Pick<IdentifiedHostRun, "error" | "status">) {
  const message = run.error?.message;
  if (run.status === "retrying")
    return ("Retrying. " + (message || "The job failed.")).slice(0, 1000);
  if (run.status === "parked") return (message || "The plugin parked this run.").slice(0, 1000);
  return message?.slice(0, 1000) || null;
}

export function scheduledRun(r: IdentifiedHostRun): PluginScheduledRunView {
  const status = {
    completed: "succeeded",
    skipped: "expired",
    failed: "failed",
    cancelled: "cancelled",
    parked: "interrupted",
    retrying: "failed",
    cancelling: "running",
    running: "running",
    waiting: "ready",
    sleeping: "ready",
    suspended: "interrupted",
  } as const;
  return {
    id: r.id,
    schedule: r.name.slice(0, 240),
    status: status[r.status],
    scheduledAt: Number.isFinite(Date.parse(r.runKey))
      ? new Date(r.runKey).toISOString()
      : r.startedAt.toISOString(),
    expiresAt: null,
    approval: null,
    failure: failure(r),
  };
}

export function workflowRun(r: IdentifiedHostRun): PluginWorkflowRunView {
  const status = {
    completed: "complete",
    failed: "errored",
    cancelled: "terminated",
    skipped: "terminated",
    parked: "paused",
    retrying: "waiting",
    cancelling: "waitingForPause",
    running: "running",
    waiting: "waiting",
    sleeping: "waiting",
    suspended: "paused",
  } as const;
  return {
    id: r.id,
    workflow: r.name.slice(0, 240),
    status: status[r.status],
    createdAt: r.startedAt.toISOString(),
    failure: failure(r),
  };
}

interface RunInput {
  pluginId: string;
  cursor?: string | undefined;
  runIds?: string[] | undefined;
  workflow?: string | undefined;
}

/** The cursor stays short even for a long plugin-supplied execution ID. The original
 * timestamp anchors the page if the last run has since moved to the front. */
export async function runPage(
  store: PluginHostStore,
  kind: PluginHostRunKind,
  input: RunInput,
  limit: number,
) {
  const { pluginId, workflow, runIds } = input;
  const scope = createHash("sha256")
    .update(JSON.stringify([pluginId, kind, workflow, runIds]))
    .digest("base64url");
  let cursor;
  if (input.cursor) {
    const [key, time, id, ...rest] = input.cursor.split(".");
    const at = new Date(Number(time));
    const run =
      key === scope && id && rest.length === 0 && Number.isFinite(at.getTime())
        ? await store.run(pluginId, id)
        : undefined;
    if (
      !run ||
      run.kind !== kind ||
      (workflow && run.name !== workflow) ||
      (runIds && !runIds.includes(run.id))
    )
      throw new OpensteerError({
        code: "bad_request",
        reason: "plugin-cursor-stale",
        message: "This list changed. Open it again.",
      });
    cursor = { updatedAt: at, name: run.name, runKey: run.runKey };
  }
  const { items, nextCursor } = await store.runs(pluginId, {
    kind,
    limit,
    ...(workflow ? { name: workflow } : {}),
    ...(runIds ? { ids: runIds } : {}),
    ...(cursor ? { cursor } : {}),
  });
  return {
    items,
    cursor: nextCursor ? [scope, nextCursor.updatedAt.getTime(), items.at(-1)!.id].join(".") : null,
  };
}

export async function hostScheduleRuns(
  tools: HostTools,
  owner: UserId,
  input: RunInput & { pending?: boolean | undefined },
) {
  if (!(await tools.plugins(owner)).some((app) => app.id === input.pluginId)) return;
  if (input.pending) return { runs: [], pending: [], cursor: null };
  const page = await runPage(tools.options.store, "scheduled", input, pluginRunsMax);
  return { runs: page.items.map(scheduledRun), pending: [], cursor: page.cursor };
}

export async function hostWorkflowRuns(tools: HostTools, owner: UserId, input: RunInput) {
  if (!(await tools.plugins(owner)).some((app) => app.id === input.pluginId)) return;
  const page = await runPage(tools.options.store, "workflow", input, pluginRunsMax);
  return { runs: page.items.map(workflowRun), cursor: page.cursor };
}
