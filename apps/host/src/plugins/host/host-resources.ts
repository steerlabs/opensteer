import type { UserId } from "@opensteer/core";
import type { PluginCaller, PluginInput } from "../engine-protocol.js";
import type { HostTools } from "./host-tools.js";

/** The single dispatch point for the host's background work. No declarations
 * or runs are exposed until the scheduler owns their execution. */
export async function hostBackgroundResources(
  tools: HostTools,
  owner: UserId,
  context: PluginCaller,
  input: PluginInput<"resourcesRead"> | PluginInput<"resourcesUpdate">,
) {
  const app = (await tools.plugins(owner)).find((app) => app.id === input.pluginId);
  if (!app) return;
  await tools.options.authority.assert(context, "resourcesRead", app.id);
  if ("change" in input) return { items: [], changed: false };
  const definitions = input.cursor ? {} : { definitions: [] };
  if (input.resource === "workflows") return { ...definitions, items: [] };
  if (input.resource === "webhooks") return [];
  return { ...definitions, ...(input.cursor ? {} : { schedules: [] }), runs: [] };
}
