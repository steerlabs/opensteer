import { defineAgentTool } from "../registry.js";
import {
  TabIdSchema,
  PersonMessageSchema,
  requestChoiceTextMaxLength,
  requestLabelMaxLength,
  requestTextMaxLength,
  requestTitleMaxLength,
  ThreadIdSchema,
} from "@opensteer/core";

import { z } from "zod";

import { OperationKeySchema } from "./inputs.js";
import { directInput } from "./tabs.js";
import {
  PersonMessageOutputSchema,
  PersonShowOutputSchema,
  RequestCreationOutputSchema,
  SessionPersonOutputSchema,
} from "./outputs.js";

export const send_to_person = defineAgentTool({
  name: "send_to_person",
  title: "Send to the person",
  description:
    "Notify the requester mid-work while continuing (expects no answer; use ask_person for answers). Refused on delegations. On background wakes, use only for news worth interrupting for (send task-requested finds via opensteer_task_send queue; otherwise brief final reply). Do not duplicate your final reply.",
  input: z.strictObject({ message: PersonMessageSchema }),
  output: PersonMessageOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const show_to_person = defineAgentTool({
  name: "show_to_person",
  title: "Show a tab or task",
  description:
    "Bring a tab or task into view on devices viewing this task (may wake asleep tabs; never substitutes closed/unavailable targets). Refused on delegations. sent-unconfirmed means delivered, not seen.",
  input: z.strictObject({
    target: z.union([
      z.strictObject({ tabId: TabIdSchema }),
      z.strictObject({ taskId: ThreadIdSchema }),
    ]),
  }),
  output: PersonShowOutputSchema,
  access: "write",
  callers: ["run"] as const,
  capability: "tabs",
});

/** The most questions one ask may hold, and the most answers one question may offer. */
export const askPersonQuestionLimit = 4;
export const askPersonOptionLimit = 6;

const AskPersonOptionSchema = z.strictObject({
  label: z.string().trim().min(1).max(requestLabelMaxLength),
  description: z.string().trim().min(1).max(requestChoiceTextMaxLength).optional(),
});

const AskPersonQuestionSchema = z
  .strictObject({
    question: z.string().trim().min(1).max(requestTextMaxLength),
    options: z.array(AskPersonOptionSchema).min(2).max(askPersonOptionLimit).optional(),
    multiSelect: z.boolean().optional(),
    custom: z.boolean().optional(),
  })
  .superRefine((question, context) => {
    const labels = question.options?.map(({ label }) => label) ?? [];
    if (new Set(labels).size !== labels.length)
      context.addIssue({ code: "custom", message: "Option labels must differ", path: ["options"] });
    if (question.multiSelect === true && question.options === undefined)
      context.addIssue({
        code: "custom",
        message: "multiSelect needs options",
        path: ["multiSelect"],
      });
    if (question.custom === false && question.options === undefined)
      context.addIssue({
        code: "custom",
        message: "custom: false needs options",
        path: ["custom"],
      });
  });

export const ask_person = defineAgentTool({
  name: "ask_person",
  opensRequest: true,
  title: "Ask the person",
  description:
    "Ask the person for a decision in Needs you; prepare the work first in detail. Allows custom answers unless custom: false. Waits if watching, else returns pending and resumes on answer. Dismissed = no; do not re-ask unchanged. Never ask for passwords, codes or access. Refused on delegations.",
  input: z.strictObject({
    title: z.string().trim().min(1).max(requestTitleMaxLength).describe("One-line decision."),
    detail: z
      .string()
      .trim()
      .min(1)
      .max(requestTextMaxLength)
      .optional()
      .describe(
        "Markdown above questions: put text the person would send first in a draft fence, then <=2 short sentences; no IDs/timestamps.",
      ),
    questions: z.array(AskPersonQuestionSchema).min(1).max(askPersonQuestionLimit),
    taskId: ThreadIdSchema.optional(),
    operationKey: OperationKeySchema.optional(),
    operationId: directInput.operationId,
  }),
  output: z.union([RequestCreationOutputSchema, SessionPersonOutputSchema]),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
