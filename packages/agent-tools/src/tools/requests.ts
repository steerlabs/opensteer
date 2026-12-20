import { defineAgentTool } from "../registry.js";
import {
  agentOperationHoldMs,
  RequestIdSchema,
  RequestResponseSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { CursorSchema } from "./inputs.js";
import {
  RequestListOutputSchema,
  RequestWithdrawOutputSchema,
  TaskDecisionSchema,
} from "./outputs.js";
export const opensteer_request_list = defineAgentTool({
  name: "opensteer_request_list",
  title: "List Requests",
  description:
    "List Requests across reachable tasks, newest first. Non-secret question Requests include their details and outcome. A pending Request is not permission.",
  input: z.strictObject({
    cursor: CursorSchema.optional(),
    limit: z.number().int().min(1).max(100).default(50),
    status: z.enum(["pending", "all"]).default("all"),
    taskId: ThreadIdSchema.optional(),
  }),
  output: RequestListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_request_read = defineAgentTool({
  name: "opensteer_request_read",
  title: "Read a Request",
  description: `Read a Request's status, revision and non-secret details or answer. Set waitMs to wait up to ${agentOperationHoldMs} ms for settlement. A timeout returns the current state and leaves the request open.`,
  input: z.strictObject({
    requestId: RequestIdSchema,
    waitMs: z.number().int().min(0).max(agentOperationHoldMs).optional(),
  }),
  output: RequestWithdrawOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
/** An engine's question takes words and choices; only the person attaches files, to their own questions. */
const [choiceResponse, formResponse, externalResponse] = RequestResponseSchema.options;
const EngineQuestionResponseSchema = z.discriminatedUnion("kind", [
  choiceResponse,
  formResponse.omit({ attachments: true }),
  externalResponse,
]);
export const opensteer_request_answer = defineAgentTool({
  name: "opensteer_request_answer",
  title: "Answer a Request",
  description:
    "Answer a question a task's engine asked, with its response shape and the expectedRevision you read. This needs write access to the asking task. Questions from ask_person and permission Requests go to the person.",
  input: z.strictObject({
    requestId: RequestIdSchema,
    response: EngineQuestionResponseSchema,
    expectedRevision: z.string().min(1).max(128),
  }),
  output: RequestWithdrawOutputSchema.or(TaskDecisionSchema),
  access: "write",
  callers: ["run", "program"] as const,
});
export const opensteer_request_withdraw = defineAgentTool({
  name: "opensteer_request_withdraw",
  title: "Withdraw a Request",
  description:
    "Withdraw a pending Request this task originated and no longer needs; finished Requests and other tasks' Requests are refused.",
  input: z.strictObject({ requestId: RequestIdSchema }),
  output: RequestWithdrawOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  destructive: true,
});
