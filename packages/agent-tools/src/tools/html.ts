import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { ComputerUseOutputSchema } from "./computer-outputs.js";
import { OperationKeySchema } from "./inputs.js";
import { PersonMessageOutputSchema } from "./outputs.js";

const page = {
  html: z.string().min(1).max(512_000).optional(),
  path: z.string().min(1).max(4096).optional(),
};
// Adapted from T3 Code, MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
const layoutGuide = [
  "The page sits directly on the conversation, 724px wide on a computer and about 360px on a phone.",
  "No page background, outer card, border, side padding or heading repeating the title.",
  "Use fluid widths and fixed pixel heights for charts. Content sets the height, so no vh units.",
  "Give a box with its own background 16px padding and var(--radius) corners.",
].join(" ");
const themeGuide = [
  "The theme is dark, with background, text and font already set. Use its CSS variables, not fixed colors:",
  "--background, --foreground, --muted, --card, --popover, --secondary, --border, --input, --ring, --primary, --accent, --destructive, --warning, --success, --info, --code-background,",
  "most with a matching -foreground (text in that color for destructive, warning, success and info),",
  "-surface tints for accent, destructive and warning, --chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
].join(" ");

export const html_preview = defineAgentTool({
  name: "html_preview",
  title: "Preview HTML",
  description:
    "Check a visual privately before html_render. Returns a screenshot, height and console output. Default width is 724px; use 390 for phones. Page rules are in html_render.",
  input: z.strictObject({
    ...page,
    width: z.number().int().min(240).max(1800).optional(),
  }),
  output: ComputerUseOutputSchema,
  access: "read",
  callers: ["run"] as const,
});
export const html_render = defineAgentTool({
  name: "html_render",
  title: "Render HTML",
  description:
    "Show a chart, diagram or interactive HTML page inline in this conversation. Supply html or a task file path. Inline CSS and JS. Local images are embedded. No network access. " +
    `${layoutGuide} ${themeGuide}`,
  input: z.strictObject({
    ...page,
    title: z.string().trim().min(1).max(200),
    height: z
      .number()
      .int()
      .min(80)
      .max(2000)
      .optional()
      .describe("Usually omit. Used only when the content has no height of its own."),
    operationKey: OperationKeySchema.optional(),
  }),
  output: PersonMessageOutputSchema,
  access: "write",
  callers: ["run"] as const,
});
