import { DeviceIdSchema, HarnessInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { CursorSchema } from "./inputs.js";
import { AiAccountListOutputSchema } from "./outputs.js";

export const AiAccountListInputSchema = z.strictObject({
  computerId: DeviceIdSchema.optional().describe(
    "From computer_list; defaults to this task's computer.",
  ),
  query: z
    .string()
    .trim()
    .max(256)
    .transform((query) => query || undefined)
    .optional()
    .describe("Words that must all match a model, provider or account name."),
  aiAccountId: HarnessInstanceIdSchema.optional().describe("Page one account's models."),
  cursor: CursorSchema.optional(),
});
export type AiAccountListInput = z.output<typeof AiAccountListInputSchema>;

export const opensteer_ai_account_list = defineAgentTool({
  name: "opensteer_ai_account_list",
  title: "List AI accounts",
  description:
    "List the AI accounts that can run tasks, with their models and options, your access ceiling, time limits and the default for delegated tasks. aiAccountId and model values work only when copied exactly; an unavailable choice has no substitute.",
  input: AiAccountListInputSchema,
  output: AiAccountListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const aiAccountTools = [opensteer_ai_account_list] as const;
