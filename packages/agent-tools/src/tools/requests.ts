import { defineAgentTool } from "../registry.js";
import { RequestIdSchema, RequestResponseSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { CursorSchema } from "./inputs.js";
import { RequestListOutputSchema, RequestWithdrawOutputSchema } from "./outputs.js";
export const opensteer_request_list = defineAgentTool({
  name: "opensteer_request_list",
  title: "List Requests",
  description:
    "List Requests across reachable tasks newest first (includes non-secret question details/outcomes; pending != permission).",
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
  description: "Read a Request's status, revision and non-secret question details or answer.",
  input: z.strictObject({ requestId: RequestIdSchema }),
  output: RequestWithdrawOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_request_answer = defineAgentTool({
  name: "opensteer_request_answer",
  title: "Answer a Request",
  description:
    "Answer a non-permission question using expectedRevision from read (requires write access to asking task; never approves permission Requests).",
  input: z.strictObject({
    requestId: RequestIdSchema,
    response: RequestResponseSchema,
    expectedRevision: z.string().min(1).max(128),
  }),
  output: RequestWithdrawOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});
export const opensteer_request_withdraw = defineAgentTool({
  name: "opensteer_request_withdraw",
  title: "Withdraw a Request",
  description: "Withdraw this task's own pending Request.",
  input: z.strictObject({ requestId: RequestIdSchema }),
  output: RequestWithdrawOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  destructive: true,
});
