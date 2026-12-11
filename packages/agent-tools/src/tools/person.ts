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
    "Send this Run’s requester a message in this task now, while work continues; it may notify their devices. It expects no answer: to get one, use ask_person. On a delegation, tell the delegating task instead unless told to message the person. On a background wake, use it only for news worth interrupting the person for; send finds a task asked for to that task with opensteer_task_send queue, and otherwise just say briefly what happened in your final reply. Put the completed answer in your final reply without a duplicate message.",
  input: z.strictObject({ message: PersonMessageSchema }),
  output: PersonMessageOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const show_to_person = defineAgentTool({
  name: "show_to_person",
  title: "Show a tab or task",
  description:
    "Ask devices viewing this task, or one above it, to bring an explicit tab or task into view. tabId comes from tab_list or tab_open; taskId comes from opensteer_task_list or opensteer_task_read. Asleep tabs may wake. A closed or unavailable target is not replaced. On a delegation, send it to the delegating task instead unless told to show the person. sent-unconfirmed means delivery, not proof the person saw it.",
  input: z.strictObject({
    target: z.union([
      z.strictObject({
        tabId: TabIdSchema.describe("From tab_list, tab_open, or a bound computer_use handle."),
      }),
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
  label: z
    .string()
    .trim()
    .min(1)
    .max(requestLabelMaxLength)
    .describe("The answer the person taps, in a few words."),
  description: z.string().trim().min(1).max(requestChoiceTextMaxLength).optional(),
});

const AskPersonQuestionSchema = z
  .strictObject({
    question: z.string().trim().min(1).max(requestTextMaxLength),
    options: z
      .array(AskPersonOptionSchema)
      .min(2)
      .max(askPersonOptionLimit)
      .optional()
      .describe("Omit for an open question."),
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
    "Ask the person for a decision or answer only they can give, in Needs you and on their devices. detail carries the prepared work (the exact draft or plan) so one answer settles it. They can type their own answer unless custom is false, and attach photos or files to it: ask for a document, screenshot or photo this way, and the files reach you with the answer. While they watch, the call waits; otherwise it returns pending and their answer continues this task later, even days later. A dismissed question means no until something changes. Passwords, codes and access go through Request tools, never here. On a delegation, ask the delegating task instead unless told to ask the person.",
  input: z.strictObject({
    title: z
      .string()
      .trim()
      .min(1)
      .max(requestTitleMaxLength)
      .describe("The decision in one short line, as Needs you and the notification show it."),
    detail: z
      .string()
      .trim()
      .min(1)
      .max(requestTextMaxLength)
      .optional()
      .describe(
        "Markdown above the questions. The work comes first: words the person would send go in a draft fence exactly as they would go out, then at most two short sentences the decision needs. IDs, timestamps and how the work got here add nothing.",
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
