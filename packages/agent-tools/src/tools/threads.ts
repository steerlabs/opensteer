import { defineAgentTool } from "../registry.js";
import {
  AssignmentIdSchema,
  DeviceIdSchema,
  ExecutionNodeIdSchema,
  DelegationModelChoiceSchema,
  HarnessInstanceIdSchema,
  IsoDateTimeSchema,
  MessageIdSchema,
  RunIdSchema,
  ModelSelectionSchema,
  ProviderSessionIdSchema,
  PlaceContentPartSchema,
  ThreadFolderSchema,
  ThreadIdSchema,
  ThreadTitleSchema,
} from "@opensteer/core";
import { TranscriptItemIdSchema } from "@opensteer/protocol/transcript";

import { z } from "zod";

import { OperationKeySchema, CursorSchema } from "./inputs.js";
import {
  TaskSchema,
  SubagentCancelOutputSchema,
  ThreadReadOutputSchema,
  ThreadListOutputSchema,
  ThreadMessageOutputSchema,
  ThreadInterruptOutputSchema,
  ThreadUpdateOutputSchema,
  ThreadWaitOutputSchema,
  ThreadConfigureOutputSchema,
  ThreadQueueOutputSchema,
} from "./outputs.js";
export const threadWaitMaxMs = 100_000;
const ThreadWaitTimeoutSchema = z.number().int().min(1).max(threadWaitMaxMs).default(50_000);

function validateReadWindow(
  input: {
    textOffset?: number | undefined;
    itemId?: string | undefined;
    cursor?: string | undefined;
    query?: string | undefined;
    aroundMessageId?: string | undefined;
    view: string;
  },
  ctx: z.RefinementCtx,
) {
  if (input.textOffset !== undefined && !input.itemId)
    ctx.addIssue({ code: "custom", message: "textOffset needs itemId" });
  if (input.itemId && (input.cursor || input.query || input.aroundMessageId))
    ctx.addIssue({ code: "custom", message: "itemId excludes paging and search" });
  if (input.view === "activity" && (input.query || input.aroundMessageId))
    ctx.addIssue({ code: "custom", message: "Search requires messages view" });
}
const readInput = z
  .strictObject({
    taskId: ThreadIdSchema.optional(),
    view: z.enum(["messages", "activity"]).default("messages"),
    limit: z.number().int().min(1).max(100).default(20),
    runLimit: z.number().int().min(1).max(50).default(10),
    maxCharsPerItem: z.number().int().min(1).max(50000).default(20000),
    itemId: z.string().trim().pipe(TranscriptItemIdSchema).optional(),
    textOffset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("nextTextOffset with itemId."),
    cursor: CursorSchema.optional(),
    query: z.string().trim().min(1).max(256).optional(),
    aroundMessageId: MessageIdSchema.optional(),
  })
  .superRefine(validateReadWindow);
export const opensteer_task_read = defineAgentTool({
  name: "opensteer_task_read",
  targetFields: ["taskId"],
  title: "Read a task",
  description:
    "Read a task (omit taskId for this task): account, model, access mode, doneBy, pendingRequests, recentRuns and recentPlaces (recent != still open). messages returns published messages & settled non-secret questions newest first; activity adds places, apps, settled Requests and tool calls (tool text clipped unless itemId named; sign-in/card/computer_use show status only).",
  input: readInput,
  output: ThreadReadOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_list = defineAgentTool({
  name: "opensteer_task_list",
  title: "List tasks",
  description:
    "List reachable tasks newest updated first (max 50/page). parentTaskId lists delegated children with delegationId/taskStatus. changedSince filters by new messages, settled questions, or non-quiet Done changes.",
  input: z.strictObject({
    changedSince: IsoDateTimeSchema.optional(),
    cursor: CursorSchema.optional(),
    done: z.boolean().optional(),
    hasPendingRequests: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).default(25),
    parentTaskId: ThreadIdSchema.optional(),
    query: z.string().trim().min(1).max(256).optional(),
  }),
  output: ThreadListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_delegate = defineAgentTool({
  name: "opensteer_task_delegate",
  targetFields: ["taskId"],
  title: "Delegate work",
  description:
    "Start a delegated task, or continue a finished one with taskId (use opensteer_task_send for active work). Starting context is only message and places; never include secrets. Keep delegationId for status/wait/cancel. For delegated checks, ask for a brief result even when nothing changed.",
  input: z
    .strictObject({
      mode: z.enum(["async", "wait"]).default("async"),
      timeoutMs: ThreadWaitTimeoutSchema,
      computerId: DeviceIdSchema.optional().describe("Default: this task's computer."),
      aiAccountId: HarnessInstanceIdSchema.optional(),
      model: DelegationModelChoiceSchema.optional(),
      places: z
        .array(PlaceContentPartSchema)
        .max(63)
        .optional()
        .describe("Structured places to forward; text IDs do not attach them."),
      message: z
        .string()
        .trim()
        .min(1)
        .max(64 * 1_024),
      title: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .optional()
        .describe("2–5 word outcome title."),
      folder: ThreadFolderSchema.optional().describe(
        "Relative to Agent home, or absolute (full-access).",
      ),
      taskId: ThreadIdSchema.optional().describe("Finished task to continue; omit selectors."),
    })
    .superRefine((input, context) => {
      if (input.taskId && (input.aiAccountId || input.model || input.computerId || input.folder)) {
        context.addIssue({
          code: "custom",
          message: "An existing task keeps its execution selection and folder",
        });
      }
    })
    .safeExtend({ operationKey: OperationKeySchema.optional() }),
  output: TaskSchema.extend({ wait: ThreadWaitOutputSchema.optional() }),
  access: "write",
  callers: ["run", "program"] as const,
});

export const opensteer_delegation_status = defineAgentTool({
  name: "opensteer_delegation_status",
  title: "Read a delegation",
  description:
    "Read a delegation's state and result. Reading a settled result suppresses automatic return; one already claimed arrives in the delegating task's inbox.",
  input: z.strictObject({ delegationId: AssignmentIdSchema }),
  output: TaskSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_delegation_cancel = defineAgentTool({
  name: "opensteer_delegation_cancel",
  title: "Cancel a delegation",
  description:
    "Permanently stop a delegation, its Runs, Requests and delegated children (use opensteer_task_interrupt to pause). Confirm returned status before claiming stopped.",
  input: z.strictObject({ delegationId: AssignmentIdSchema }),
  output: TaskSchema,
  access: "write",
  callers: ["run", "program"] as const,
  destructive: true,
});

export const opensteer_task_send = defineAgentTool({
  name: "opensteer_task_send",
  targetFields: ["taskId"],
  title: "Send to a task",
  description:
    "Send to a task: report (passive context, starts nothing), queue (next turn or wait), steer (active Run now, never queues). Returned delegationId is null if no delegation is active (continue finished tasks with opensteer_task_delegate). Accepted != read; cancelled will not run.",
  input: z
    .strictObject({
      delivery: z.enum(["report", "queue", "steer"]),
      freshContext: z
        .boolean()
        .optional()
        .describe("queue only: fresh model session; include criteria, destination and state path."),
      message: z
        .string()
        .trim()
        .min(1)
        .max(256 * 1_024),
      taskId: ThreadIdSchema,
    })
    .safeExtend({ operationKey: OperationKeySchema.optional() })
    .refine((input) => !input.freshContext || input.delivery === "queue", {
      message: "freshContext requires queue delivery",
      path: ["freshContext"],
    }),
  output: ThreadMessageOutputSchema,
  access: "write",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_interrupt = defineAgentTool({
  name: "opensteer_task_interrupt",
  targetFields: ["taskId"],
  title: "Interrupt a task",
  description:
    "Stop a task's active Run and pause its queue (omit taskId for this task). Resumable with opensteer_task_resume.",
  input: z.strictObject({ taskId: ThreadIdSchema.optional() }),
  output: ThreadInterruptOutputSchema,
  access: "write",
  destructive: true,
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_update = defineAgentTool({
  name: "opensteer_task_update",
  targetFields: ["taskId"],
  title: "Update a task",
  description:
    "Rename a task or set done (true marks Done and stops work; false reopens). Omit taskId for this task (done applies at turn end).",
  input: z
    .strictObject({
      taskId: ThreadIdSchema.optional(),
      title: ThreadTitleSchema.optional(),
      done: z.boolean().optional(),
    })
    .refine((i) => i.title !== undefined || i.done !== undefined, "Provide title or done"),
  output: ThreadUpdateOutputSchema,
  access: "write",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_wait = defineAgentTool({
  name: "opensteer_task_wait",
  targetFields: ["taskId"],
  title: "Wait for a task",
  description:
    "Wait until a task settles, raises a pending Request, or times out (timeout stops nothing; page with afterMessageId when hasMore). Cannot wait on this task or its delegator.",
  input: z.strictObject({
    taskId: ThreadIdSchema,
    afterMessageId: MessageIdSchema.optional(),
    timeoutMs: ThreadWaitTimeoutSchema,
  }),
  output: ThreadWaitOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_task_configure = defineAgentTool({
  name: "opensteer_task_configure",
  targetFields: ["taskId"],
  title: "Configure a task",
  description:
    "Set a task's AI account or model using exact values from opensteer_ai_account_list (never substitute after refusal). Omit taskId for this task. Access mode is unchanged.",
  input: z
    .strictObject({
      taskId: ThreadIdSchema.optional(),
      aiAccountId: HarnessInstanceIdSchema.optional(),
      modelSelection: ModelSelectionSchema.optional(),
      continuation: z
        .strictObject({ expectedProviderSessionId: ProviderSessionIdSchema.nullable() })
        .optional(),
    })
    .superRefine((input, ctx) => {
      if (!input.aiAccountId && !input.modelSelection)
        ctx.addIssue({ code: "custom", message: "Provide aiAccountId or modelSelection" });
    }),
  output: ThreadConfigureOutputSchema,
  access: "write",

  callers: ["run", "program", "connection"] as const,
});
export const opensteer_task_queue = defineAgentTool({
  name: "opensteer_task_queue",
  targetFields: ["taskId"],
  title: "Manage a task queue",
  description:
    "List, cancel, move (before beforeMessageId or null for end), or steer (to active expectedRunId) waiting inputs. Omit taskId for this task.",
  input: z
    .strictObject({
      action: z.enum(["list", "cancel", "move", "steer"]),
      taskId: ThreadIdSchema.optional(),
      messageId: MessageIdSchema.optional(),
      beforeMessageId: MessageIdSchema.nullable().optional(),
      expectedRunId: RunIdSchema.optional(),
    })
    .superRefine((input, ctx) => {
      if (["cancel", "move", "steer"].includes(input.action) !== !!input.messageId)
        ctx.addIssue({ code: "custom", message: "cancel, move and steer require messageId" });
      if ((input.action === "move") !== (input.beforeMessageId !== undefined))
        ctx.addIssue({
          code: "custom",
          message: "move requires beforeMessageId (null for the end)",
        });
      if ((input.action === "steer") !== !!input.expectedRunId)
        ctx.addIssue({ code: "custom", message: "steer requires expectedRunId" });
    }),
  output: ThreadQueueOutputSchema,
  access: "write",
  readsOnly: (input) => input.action === "list",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_create = defineAgentTool({
  name: "opensteer_task_create",
  title: "Create a task",
  description:
    "Start an independent top-level task with no parent or automatic return (wait with opensteer_task_wait). Starting context is only message; never include secrets.",
  input: z
    .strictObject(opensteer_task_delegate.input.shape)
    .omit({ taskId: true, places: true })
    .safeExtend({ operationKey: OperationKeySchema.optional() }),
  output: opensteer_task_delegate.output,
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_delegation_wait = defineAgentTool({
  name: "opensteer_delegation_wait",
  title: "Wait for a delegation",
  description:
    "Wait for a delegation to settle or raise a pending Request. Reading a settled result suppresses automatic return; timeout stops nothing.",
  input: z.strictObject({ delegationId: AssignmentIdSchema, timeoutMs: ThreadWaitTimeoutSchema }),
  output: ThreadWaitOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_subagent_read = defineAgentTool({
  name: "opensteer_subagent_read",
  title: "Read a subagent",
  description: "Read a subagent's messages and activity (no reasoning).",
  input: z
    .strictObject(readInput.shape)
    .omit({ taskId: true, query: true, aroundMessageId: true })
    .safeExtend({ subagentId: ExecutionNodeIdSchema })
    .superRefine(validateReadWindow),
  output: ThreadReadOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_subagent_stop = defineAgentTool({
  name: "opensteer_subagent_stop",
  title: "Stop a subagent",
  description:
    "Request one subagent of this Run to stop (needs engine support; never stops parent). Confirm via opensteer_subagent_read.",
  input: z.strictObject({ subagentId: ExecutionNodeIdSchema }),
  output: SubagentCancelOutputSchema,
  access: "write",
  callers: ["run"] as const,
  destructive: true,
});
export const opensteer_task_resume = defineAgentTool({
  name: "opensteer_task_resume",
  title: "Resume a task",
  description:
    "Release a paused queue (omit taskId for this task). Keep a person's pause unless asked.",
  input: z.strictObject({ taskId: ThreadIdSchema.optional() }),
  targetFields: ["taskId"],
  output: ThreadQueueOutputSchema,
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
