import { toolCallStep } from "@opensteer/protocol";
import type { ToolEntry } from "../host/client.js";

/**
 * A tool entry with the step a Home would have recorded for it: classified from
 * its identity and arguments, and settled from its output once it returned.
 * Mocks and fixtures write calls the way an engine reports them; this is the
 * Home's half.
 */
export function withToolStep(
  entry: Omit<ToolEntry, "step"> & { readonly step?: never },
): ToolEntry {
  return {
    ...entry,
    step: toolCallStep({
      tool: entry.tool,
      arguments: entry.arguments,
      integration: entry.integration,
      // Every call that ended settles, whatever it gave back.
      ...(entry.state === "running"
        ? {}
        : {
            output: entry.output ?? { text: "" },
            isError: entry.state === "failed",
            declined: entry.state === "declined",
          }),
    }),
  };
}
