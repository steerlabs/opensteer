import { WorkspaceTargetSchema } from "@opensteer/protocol";
import { defineAgentTool } from "../registry.js";
import {
  PersonMessageSchema,
  requestChoiceTextMaxLength,
  requestLabelMaxLength,
  requestTextMaxLength,
  requestTitleMaxLength,
} from "@opensteer/core";

import { z } from "zod";

import { OperationKeySchema } from "./inputs.js";
import { directInput } from "./tabs.js";
import {
  PersonMessageOutputSchema,
  PersonShowOutputSchema,
  RequestCreationOutputSchema,
  AgentPersonOutputSchema,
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
  title: "Show the person",
  description:
    "Show a tabId or taskId on a device following this task; an asleep tab may wake. On a delegation, queue the tabId and why it matters to the delegating task instead, unless told to show the person. In a live call, use referenceId for a run, message, request, automation, computer, attachment or connected agent. To navigate locally, use action and revision together from opensteer_state area view. A stale view requires reconsidering the action. Check the returned view. sent-unconfirmed means the outcome is unknown, and already-requested that Opensteer had this request already; neither says the person saw it. no-device-connected means nothing is following this task, so put a link in your reply.",
  input: z.strictObject({ target: WorkspaceTargetSchema }),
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

export const SingleAnswerQuestionSchema = z
  .strictObject({
    question: z.string().trim().min(1).max(requestTextMaxLength),
    options: z
      .array(AskPersonOptionSchema)
      .min(2)
      .max(askPersonOptionLimit)
      .optional()
      .describe("Omit for an open question."),
    custom: z.boolean().optional(),
  })
  .superRefine((question, context) => {
    const labels = question.options?.map(({ label }) => label) ?? [];
    if (new Set(labels).size !== labels.length)
      context.addIssue({ code: "custom", message: "Option labels must differ", path: ["options"] });
    if (question.custom === false && question.options === undefined)
      context.addIssue({
        code: "custom",
        message: "custom: false needs options",
        path: ["custom"],
      });
  });

const AskPersonQuestionSchema = SingleAnswerQuestionSchema.safeExtend({
  multiSelect: z.boolean().optional(),
}).superRefine((question, context) => {
  if (question.multiSelect === true && question.options === undefined)
    context.addIssue({
      code: "custom",
      message: "multiSelect needs options",
      path: ["multiSelect"],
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
    taskId: directInput.taskId,
    operationKey: OperationKeySchema.optional(),
    operationId: directInput.operationId,
  }),
  output: z.union([RequestCreationOutputSchema, AgentPersonOutputSchema]),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
