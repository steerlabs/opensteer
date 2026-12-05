import { DeviceIdSchema, HarnessInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { CursorSchema } from "./inputs.js";
import { AiAccountListOutputSchema } from "./outputs.js";

export const AiAccountListInputSchema = z.strictObject({
  computerId: DeviceIdSchema.optional().describe("Default: this task's computer."),
  query: z
    .string()
    .trim()
    .max(256)
    .transform((query) => query || undefined)
    .optional(),
  aiAccountId: HarnessInstanceIdSchema.optional().describe("Page one account's models."),
  cursor: CursorSchema.optional(),
});
export type AiAccountListInput = z.output<typeof AiAccountListInputSchema>;

export const opensteer_ai_account_list = defineAgentTool({
  name: "opensteer_ai_account_list",
  title: "List AI accounts",
  description:
    "List task-capable AI accounts, models/options, access ceiling, budgets and delegation default. Copy exact aiAccountId/model values; never substitute an unavailable choice.",
  input: AiAccountListInputSchema,
  output: AiAccountListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const aiAccountTools = [opensteer_ai_account_list] as const;
