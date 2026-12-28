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
    "Send this Run’s requester a message (up to 2,000 characters) in this task now, while work continues; it may notify their devices. For an answer, use ask_person. On a background wake or in a delegation, nobody is waiting and it may interrupt the person.",
  input: z.strictObject({ message: PersonMessageSchema }),
  output: PersonMessageOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const show_to_person = defineAgentTool({
  name: "show_to_person",
  title: "Show the person",
  description:
    "Put a tabId, a taskId or, by referenceId, a run, message, request, automation, computer, attachment or connected agent on the person's screen, in place of the tab or task there now. When they did not ask to see it, look first at what they are doing. Returns the view it left. opensteer_state area view lists the open screens and what is on each: pass a screenId to choose one, else it goes to the first. action with its revision runs one of that view's own actions; stale means the view changed first. changed and already-visible mean it is there, in view unless foreground is false: then their Opensteer is behind something else. Put a returned link in your reply.",
  input: z.strictObject({
    target: WorkspaceTargetSchema,
    screenId: z.string().min(1).max(64).optional(),
    ...directInput,
  }),
  output: PersonShowOutputSchema,
  access: "write",
  callers: ["run", "connection"] as const,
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

function singleAnswerQuestion(customByDefault: boolean) {
  return z
    .strictObject({
      question: z.string().trim().min(1).max(requestTextMaxLength),
      options: z
        .array(AskPersonOptionSchema)
        .min(1)
        .max(askPersonOptionLimit)
        .optional()
        .describe("Omit for an open question."),
      custom: z.boolean().optional(),
    })
    .superRefine((question, context) => {
      const labels = question.options?.map(({ label }) => label) ?? [];
      if (new Set(labels).size !== labels.length)
        context.addIssue({
          code: "custom",
          message: "Option labels must differ",
          path: ["options"],
        });
      if (labels.length === 1 && !(question.custom ?? customByDefault))
        context.addIssue({
          code: "custom",
          message: "A single suggestion needs a typed alternative. Set custom to true.",
          path: ["options"],
        });
      if (question.custom === false && question.options === undefined)
        context.addIssue({
          code: "custom",
          message: "custom: false needs options",
          path: ["custom"],
        });
    });
}
// A connected agent must opt into a write-in answer. Tasks and automations allow it by default.
export const SingleAnswerQuestionSchema = singleAnswerQuestion(false);
const AskPersonQuestionSchema = singleAnswerQuestion(true)
  .safeExtend({
    multiSelect: z.boolean().optional(),
  })
  .superRefine((question, context) => {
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
    "Ask the person for a decision or answer only they can give. It shows in the task and reaches their devices. detail carries the prepared work (the exact draft or plan) so one answer settles it. They can type their own answer unless custom is false, and attach files: ask here for documents, screenshots or photos, which arrive with the answer. The call may wait for them. New work arriving for this task ends the wait and anything else running in this step, so ask alone; their answer then continues this task, even days later. A dismissed question means no until something changes. Passwords, codes and access go through Request tools, never here. On a delegation, ask the delegating task instead unless told to ask the person.",
  input: z.strictObject({
    title: z
      .string()
      .trim()
      .min(1)
      .max(requestTitleMaxLength)
      .describe("The decision in one short line, as the task and the notification show it."),
    detail: z
      .string()
      .trim()
      .min(1)
      .max(requestTextMaxLength)
      .optional()
      .describe("Markdown shown above the questions"),
    questions: z.array(AskPersonQuestionSchema).min(1).max(askPersonQuestionLimit),
    taskId: directInput.taskId,
    operationKey: OperationKeySchema.optional(),
    operationId: directInput.operationId,
  }),
  output: z.union([RequestCreationOutputSchema, AgentPersonOutputSchema]),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
