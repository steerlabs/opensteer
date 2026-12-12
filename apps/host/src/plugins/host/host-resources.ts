import { OpensteerError, type UserId } from "@opensteer/core";
import { description, type Input } from "@opensteer/plugin-host/protocol";
import type { PluginCommand, PluginCommandResult } from "@opensteer/protocol";
import { agentDefinitions } from "../engine-detail.js";
import { pluginOwnerId, type PluginCaller, type PluginInput } from "../engine-protocol.js";
import { issueBackground } from "./host-background.js";
import { jobId, runPage, scheduledRun, workflowRun } from "./host-runs.js";
import { declarations } from "./host-schedules.js";
import { changed, hostVersion, type HostTools } from "./host-tools.js";

export { hostScheduleRuns, hostWorkflowRuns } from "./host-runs.js";
export { hostBackgroundDetail } from "./host-schedules.js";

/** Return undefined for actionable changes so the command door applies the same
 * admission, approval and recording rules as for any other plugin. */
export async function hostBackgroundResources(
  tools: HostTools,
  owner: UserId,
  context: PluginCaller,
  input: PluginInput<"resourcesRead"> | PluginInput<"resourcesUpdate">,
) {
  const app = (await tools.plugins(owner)).find((app) => app.id === input.pluginId);
  if (!app) return;
  const { authority, store } = tools.options;
  await authority.assert(context, "resourcesRead", app.id);
  if ("change" in input) {
    const change = input.change;
    if (
      change.action === "schedule.run" ||
      (change.action === "workflow.stop" && (await store.run(app.id, change.runId)))
    )
      return;
    return { items: [], changed: false };
  }
  if (input.resource === "webhooks") return [];
  const first = input.cursor ? undefined : await declarations(tools, app);
  const details = (definitions: unknown) =>
    first ? { definitions: input.outputs ? agentDefinitions(definitions) : null } : {};
  const version = hostVersion(app);
  if (input.resource === "workflows") {
    const page = await runPage(store, "workflow", input, 10);
    return {
      ...details(first?.workflows.map(({ name, inputSchema }) => ({ name, inputSchema }))),
      items: page.items.map((run) => {
        const { failure, ...view } = workflowRun(run);
        return {
          ...view,
          app: app.id,
          version,
          ...(input.outputs && failure ? { error: failure } : {}),
        };
      }),
      ...(page.cursor ? { next: page.cursor } : {}),
    };
  }
  const page = await runPage(store, "scheduled", input, 20);
  const definitions = first?.schedules.map(
    ({ name, tool, settings, activeRun, timing: { kind, ...calendar } }) => {
      const timing = { kind, calendar };
      return {
        app: app.id,
        name,
        tool,
        timing,
        input: {},
        scope: "app",
        settings: {
          id: settings.id,
          app: app.id,
          name,
          owner: pluginOwnerId,
          actor: null,
          enabled: settings.enabled,
          timing,
          nextAt: settings.nextAt,
          activeRun,
          revision: version,
        },
      };
    },
  );
  return {
    ...details(definitions),
    ...(definitions ? { schedules: definitions.map((d) => d.settings) } : {}),
    runs: page.items.map((run) => {
      const { id, status, scheduledAt, failure } = scheduledRun(run);
      const ended = ["completed", "failed", "skipped", "cancelled"].includes(run.status);
      return {
        id,
        status,
        scheduledAt,
        failure: input.outputs ? failure : null,
        app: app.id,
        owner: pluginOwnerId,
        name: run.name.slice(0, 240),
        scheduleId: jobId(app.id, run.name),
        startedAt: run.startedAt.toISOString(),
        finishedAt: ended ? run.updatedAt.toISOString() : null,
        requestId: null,
        expiresAt: null,
      };
    }),
    ...(page.cursor ? { next: page.cursor } : {}),
  };
}

/** Called inside the owner API after the command has been admitted. A schedule ID
 * identifies a declaration. Passing a history ID instead reruns that exact run.
 * The stop command accepts a history ID of either kind. */
export async function hostBackgroundCommand(
  tools: HostTools,
  owner: UserId,
  command: PluginCommand,
): Promise<PluginCommandResult | undefined> {
  if (
    command.type !== "plugins.schedule.run" &&
    command.type !== "plugins.workflow.stop" &&
    command.type !== "plugins.schedule.configure" &&
    command.type !== "plugins.webhook.remove"
  )
    return;
  const app = (await tools.plugins(owner)).find((a) => a.id === command.pluginId);
  if (!app) return;
  if (command.type === "plugins.schedule.configure" || command.type === "plugins.webhook.remove")
    return { type: command.type };
  const { store, client, authority } = tools.options;
  const build = app.host.build;
  const id = command.type === "plugins.schedule.run" ? command.scheduleId : command.runId;
  let action: Input<"/__host/run">;
  if (command.type === "plugins.schedule.run" && id.startsWith("job_")) {
    const jobs = description.parse(await store.build(build)).scheduledJobs;
    const job =
      Array.isArray(jobs) &&
      jobs.find((j) => jobId(app.id, j.name) === id && j.name.slice(0, 240) === command.schedule);
    if (!job) throw changed();
    action = { build, action: "runJob", run: { name: job.name } };
  } else {
    const run = await store.run(app.id, id);
    if (
      !run ||
      (command.type === "plugins.schedule.run" && run.name.slice(0, 240) !== command.schedule)
    )
      throw changed();
    action = {
      build,
      action: command.type === "plugins.workflow.stop" ? "cancel" : "rerun",
      run:
        run.kind === "scheduled"
          ? { kind: "scheduled", job: run.name, slot: run.runKey }
          : { kind: "workflow", workflow: run.name, executionId: run.runKey },
    };
  }
  const issued = await issueBackground(tools, app, async () => {
    await authority.assert({ caller: pluginOwnerId, mode: "automatic" }, "background", app.id);
    await tools.check(app);
  });
  try {
    authority.assertCallComputerRunning();
    const result = await client.run(app.id, action, issued.invocation.id);
    if (!result.ok)
      throw new OpensteerError({ code: "conflict", message: result.error.message.slice(0, 1000) });
    return { type: command.type };
  } finally {
    issued.release();
  }
}
