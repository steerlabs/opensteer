import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { ComputerUseOutputSchema } from "./computer-outputs.js";
import { OperationKeySchema } from "./inputs.js";
import { PersonMessageOutputSchema } from "./outputs.js";

const page = {
  html: z.string().min(1).max(512_000).optional(),
  path: z.string().min(1).max(4096).optional(),
};
const source =
  "Supply html or a task file path. Inline CSS and JS. Local images are embedded. No network access. The frame fits content, so avoid viewport height units.";

export const html_preview = defineAgentTool({
  name: "html_preview",
  title: "Preview HTML",
  description:
    "Inspect a visual privately. Returns a screenshot, height and console diagnostics. " + source,
  input: z.strictObject({
    ...page,
    width: z.number().int().min(240).max(1800).optional(),
    theme: z.enum(["light", "dark"]).optional(),
  }),
  output: ComputerUseOutputSchema,
  access: "read",
  callers: ["run"] as const,
});
export const html_render = defineAgentTool({
  name: "html_render",
  title: "Render HTML",
  description:
    "Display a chart, diagram or interactive HTML document inline in this conversation. Supports --background, --foreground, --muted, --primary and --border. " +
    source,
  input: z.strictObject({
    ...page,
    title: z.string().trim().min(1).max(200),
    height: z.number().int().min(80).max(2000).optional(),
    operationKey: OperationKeySchema.optional(),
  }),
  output: PersonMessageOutputSchema,
  access: "write",
  callers: ["run"] as const,
});
