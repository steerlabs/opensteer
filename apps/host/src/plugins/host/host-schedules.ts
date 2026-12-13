import type { UserId } from "@opensteer/core";
import { description } from "@opensteer/plugin-host/protocol";
import type { PluginScheduleView, PluginWorkflowView } from "@opensteer/protocol";
import { firstTriggerFireAt } from "@opensteer/triggers";
import { pluginOwnerId } from "../engine-protocol.js";
import { failure, jobId } from "./host-runs.js";
import type { HostPlugin, HostTools } from "./host-tools.js";

// The description's next slot was computed when this build was prepared.
// Only the plugin advances its clock. This projection is for display alone.
function nextAt(
  timing: Extract<PluginScheduleView["timing"], { kind: "cron" }>,
  next: number | null,
) {
  if (next !== null && next > Date.now()) return new Date(next).toISOString();
  try {
    return firstTriggerFireAt(timing).toISOString();
  } catch {
    return null;
  }
}

export async function declarations(tools: HostTools, app: HostPlugin) {
  const { store, authority } = tools.options;
  const [raw, state, live, permission] = await Promise.all([
    store.build(app.host.build),
    store.state(app.id),
    store.activeJobs(app.id),
    authority.authorize({
      caller: pluginOwnerId,
      mode: "automatic",
      operation: "background",
      plugin: app.id,
    }),
  ]);
  const build = description.safeParse(raw).data;
  const jobs = Array.isArray(build?.scheduledJobs) ? build.scheduledJobs : [];
  const workflows: PluginWorkflowView[] = Array.isArray(build?.workflows)
    ? build.workflows
        .slice(0, 50)
        .map((name) => ({ name: name.slice(0, 240), description: null, inputSchema: {} }))
    : [];
  const parked = state?.parked.map((p) => `${p.name} (${p.runs})`).join(", ");
  const retry = live.find((r) => r.status === "retrying");
  const problem =
    state?.backgroundStopped ||
    state?.failure?.message ||
    (!state && build?.startFailure?.message) ||
    (parked && "Parked runs: " + parked) ||
    (retry && retry.name + ": " + failure(retry));
  const schedules = jobs.slice(0, 50).map((job) => {
    const timing = { kind: "cron" as const, expression: job.cron, timezone: job.timeZone ?? "UTC" };
    const active = live.find((r) => r.name === job.name);
    const enabled = permission.allowed;
    const name = job.name.slice(0, 240);
    return {
      name,
      tool: name,
      timing: {
        ...timing,
        expression: timing.expression.slice(0, 200),
        timezone: timing.timezone.slice(0, 100),
      },
      settings: {
        id: jobId(app.id, job.name),
        enabled,
        nextAt: enabled ? (active?.wakeAt?.toISOString() ?? nextAt(timing, job.next)) : null,
        running: active?.status === "running" || active?.status === "cancelling",
        accountRequired: null,
      },
      activeRun: active?.id ?? null,
    };
  });
  return {
    schedules,
    workflows,
    webhooks: [],
    backgroundUnavailable: problem?.slice(0, 500) || null,
  };
}

export async function hostBackgroundDetail(tools: HostTools, owner: UserId, plugin: string) {
  const app = (await tools.plugins(owner)).find((a) => a.id === plugin);
  if (!app) return;
  const result = await declarations(tools, app);
  return {
    ...result,
    schedules: result.schedules.map(({ activeRun: _activeRun, ...schedule }) => schedule),
  };
}
