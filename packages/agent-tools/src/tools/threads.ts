import { defineAgentTool } from "../registry.js";
import {
  AssignmentIdSchema,
  DeviceIdSchema,
  ExecutionNodeIdSchema,
  BrowserPageContentPartSchema,
  ComputerAppContentPartSchema,
  DelegationModelChoiceSchema,
  HarnessInstanceIdSchema,
  IsoDateTimeSchema,
  MessageIdSchema,
  PhoneContentPartSchema,
  RunIdSchema,
  TaskGroupIdSchema,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
  NewThreadFolderSchema,
  ThreadFolderSchema,
  ThreadIdSchema,
  ThreadTitleSchema,
  trimMessageText,
} from "@opensteer/core";
import { TranscriptItemIdSchema } from "@opensteer/protocol/transcript";

import { z } from "zod";

import { OperationKeySchema, CursorSchema } from "./inputs.js";
import {
  TaskSchema,
  TaskDecisionFields,
  TaskDecisionSchema,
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
/** What a wait that ran out answers. */
export const waitTimedOutText = "The wait timed out. It did not stop the work.";
const ThreadWaitTimeoutSchema = z.number().int().min(1).max(threadWaitMaxMs).default(50_000);

const TargetTaskIdSchema = ThreadIdSchema.optional().describe(
  "Defaults to the caller's task when it has one. Required otherwise.",
);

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
  if (input.aroundMessageId && (input.query || input.cursor))
    ctx.addIssue({ code: "custom", message: "aroundMessageId excludes query and cursor" });
  if (input.view === "activity" && input.query)
    ctx.addIssue({
      code: "custom",
      message:
        "query searches messages. Leave out view, or read the activity around a message it finds with aroundMessageId.",
    });
}
const readInput = z
  .strictObject({
    taskId: ThreadIdSchema.optional().describe(
      "Defaults to the caller's task or background job history. Required in Voice and for connected agents.",
    ),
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
      .describe("nextTextOffset of a cut-off item, with its itemId."),
    cursor: CursorSchema.optional(),
    query: z.string().trim().min(1).max(256).optional().describe("Messages only."),
    aroundMessageId: MessageIdSchema.optional().describe(
      "Items around this one; excludes query and cursor.",
    ),
  })
  .superRefine(validateReadWindow);
export const opensteer_task_read = defineAgentTool({
  name: "opensteer_task_read",
  targetFields: ["taskId"],
  title: "Read a task",
  description:
    "Read a task with its AI account, model, access mode, doneBy, lastVisitedAt, pendingRequests, work, recentRuns (a failed one with its failure) and recentPlaces, which may be closed by now. messages returns messages and settled questions, newest first; activity adds places, apps, settled Requests and one item per tool call. Tool text is clipped unless you name its itemId; sign-in, card and computer_use calls show status only.",
  input: readInput,
  output: ThreadReadOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_list = defineAgentTool({
  name: "opensteer_task_list",
  title: "List tasks",
  description:
    "List reachable tasks with their work state, newest updated first. query matches titles, messages and the start of an ID (10 characters or more): check the ID you get. parentTaskId lists tasks nested under or delegated by that task. changedSince lists tasks with new messages, settled questions or non-quiet Done changes after that time.",
  input: z.strictObject({
    changedSince: IsoDateTimeSchema.optional(),
    cursor: CursorSchema.optional(),
    done: z.boolean().optional(),
    folder: ThreadFolderSchema.optional(),
    groupId: TaskGroupIdSchema.optional(),
    hasPendingRequests: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).default(25),
    parentTaskId: ThreadIdSchema.optional(),
    query: z.string().trim().min(1).max(256).optional(),
  }),
  output: ThreadListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

/** Places a Run forwards to a delegated task; omits draft-UI metadata (`auto`, `documentId`). */
const DelegatedPlaceInputSchema = z.discriminatedUnion("type", [
  BrowserPageContentPartSchema.omit({ auto: true, documentId: true }),
  ComputerAppContentPartSchema.omit({ auto: true }),
  PhoneContentPartSchema.omit({ auto: true }),
]);

export const opensteer_task_delegate = defineAgentTool({
  name: "opensteer_task_delegate",
  targetFields: ["taskId"],
  title: "Delegate work",
  description:
    "Start a delegated task, or continue a finished one with taskId. It is for work with an end: to look after something overnight or longer, create an automation with ownTask instead (opensteer:automations), for a child that waits for events either ends and misses them or keeps its computer running all the time. It knows only message and places, so give it the goal, the context and what done means, and never secrets. Questions and results arrive here mid-reply when your engine allows it, otherwise on your next turn. A stopped child tells you it stopped. Keep delegationId for status, wait or cancel. A child returns its final reply once it has no pending work, or an error if it fails. It works on one delegation at a time and receives Agent home's AGENTS.md wherever it runs, but finds Agent home's skills and files only on the Home computer, and over ssh elsewhere. Mode async returns once admitted; mode wait waits up to timeoutMs. Change a task's active work with opensteer_task_send instead. In writing, cite returned items by their `link`, verbatim.",
  input: z
    .strictObject({
      mode: z.enum(["async", "wait"]).default("async"),
      timeoutMs: ThreadWaitTimeoutSchema,
      computerId: DeviceIdSchema.optional().describe(
        "From computer_list. Defaults to your computer.",
      ),
      aiAccountId: HarnessInstanceIdSchema.optional().describe("From opensteer_ai_account_list."),
      model: DelegationModelChoiceSchema.optional().describe(
        "From opensteer_ai_account_list. New delegations inherit your model and options by default.",
      ),
      places: z
        .array(DelegatedPlaceInputSchema)
        .max(63)
        .optional()
        .describe("Authorized page/app/phone content to forward; IDs in text do not attach it."),
      message: z
        .string()
        .overwrite(trimMessageText)
        .min(1)
        .max(64 * 1_024),
      title: z
        .string()
        .trim()
        .min(1)
        .max(240)
        .optional()
        .describe("New task: 2–5 words naming the outcome; defaults to the first task line."),
      folder: NewThreadFolderSchema.optional().describe(
        "New delegations on the same computer inherit your folder. Relative paths start at Agent home (main computer only). Absolute paths need full access and an existing folder. Helpers can share a folder and commit (see the `code` skill). For separate work, pass a git worktree path and remove the worktree after merge.",
      ),
      taskId: ThreadIdSchema.optional().describe(
        "Finished task to continue; it keeps its computer, AI account, model and folder.",
      ),
      accessMode: ThreadAccessModeSchema.optional().describe(
        "New tasks inherit your access mode. You can narrow it; below full access the task may stop and wait for the person's approval. For advice only, say so in message instead.",
      ),
      topLevel: z
        .boolean()
        .optional()
        .describe(
          "Show the task in the sidebar instead of nesting it. Voice always delegates to the top level. Either way the result returns here.",
        ),
    })
    .superRefine((input, context) => {
      if (input.taskId && (input.aiAccountId || input.model || input.computerId || input.folder)) {
        context.addIssue({
          code: "custom",
          message: "An existing task keeps its execution selection and folder",
        });
      }
      if (input.taskId && input.accessMode) {
        context.addIssue({
          code: "custom",
          message: "An existing task keeps its access mode",
          path: ["accessMode"],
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
    "Read one delegation's state and result. Reading a settled result counts as delivery and suppresses its automatic return; a result already claimed for return arrives in the delegating task's inbox instead.",
  input: z.strictObject({ delegationId: AssignmentIdSchema }),
  output: TaskSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_delegation_cancel = defineAgentTool({
  name: "opensteer_delegation_cancel",
  title: "Cancel a delegation",
  description:
    "Stop a delegation for good: its task's Runs, its Requests and the tasks it delegated. A finished task keeps its result and can be continued. The returned status confirms whether it stopped.",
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
    "Send to a task. report only leaves context for its next turn, whenever that comes; queue starts its next turn, or follows the current one, so it acts on it or tells the person (a Stop hold keeps it waiting); steer reaches its active Run now, and fails when it has none. The returned delegationId names the delegation it joined; null means nothing returns on its own (opensteer_task_delegate with taskId gives a finished task more work). A disposition of steering, run-queued or pending means accepted, not read; cancelled means it will never run, because the task is archived or can no longer run.",
  input: z
    .strictObject({
      delivery: z.enum(["report", "queue", "steer"]),
      freshContext: z
        .boolean()
        .optional()
        .describe(
          "Queue only: start a fresh model session for this wake; the message must carry the criteria, destination and state path.",
        ),
      message: z
        .string()
        .overwrite(trimMessageText)
        .min(1)
        .max(256 * 1_024),
      taskId: ThreadIdSchema,
    })
    .safeExtend({ operationKey: OperationKeySchema.optional() })
    .refine((input) => !input.freshContext || input.delivery === "queue", {
      message: "freshContext requires queue delivery",
      path: ["freshContext"],
    }),
  output: ThreadMessageOutputSchema.or(TaskDecisionSchema),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_interrupt = defineAgentTool({
  name: "opensteer_task_interrupt",
  targetFields: ["taskId"],
  title: "Interrupt a task",
  description:
    "Stop a task's current Run and outstanding delegated work. A chat can start again on its next wake. Other tasks hold their queue until the person writes or opensteer_task_resume releases it. A stopped child reports back to its parent. An explicit Voice conversation ID stops only its current Run.",
  input: z.strictObject({ taskId: TargetTaskIdSchema }),
  output: ThreadInterruptOutputSchema.or(TaskDecisionSchema),
  access: "write",
  destructive: true,
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_update = defineAgentTool({
  name: "opensteer_task_update",
  targetFields: ["taskId"],
  title: "Update a task",
  description:
    "Rename a task or set done (true marks Done and stops work; false reopens). Marking your own task Done takes effect at turn end.",
  input: z
    .strictObject({
      taskId: TargetTaskIdSchema,
      title: ThreadTitleSchema.optional(),
      done: z.boolean().optional(),
    })
    .refine((i) => i.title !== undefined || i.done !== undefined, "Provide title or done"),
  output: ThreadUpdateOutputSchema.extend(TaskDecisionFields).or(TaskDecisionSchema),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_wait = defineAgentTool({
  name: "opensteer_task_wait",
  targetFields: ["taskId"],
  title: "Wait for a task",
  description:
    "Wait until a task's Run settles or releases completion, a Request is pending, or the timeout passes. Work you delegated returns by itself once you end your reply. A timeout leaves work running. Never wait on yourself. For a parent use afterMessageId. When hasMore is true, wait again after the last message.",
  input: z.strictObject({
    taskId: ThreadIdSchema,
    afterMessageId: MessageIdSchema.optional().describe(
      "Return published messages after this ID; omit to wait for the Run to settle.",
    ),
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
    "Set a task's AI account or model with values copied from opensteer_ai_account_list; a refused choice has no substitute. Its access mode stays. It applies from the task's next turn. If the session cannot continue, the new engine gets the conversation so far. What new tasks start with is the settings area of opensteer_state, changed with opensteer_command execution.preferences.remember.",
  input: z
    .strictObject({
      taskId: TargetTaskIdSchema,
      aiAccountId: HarnessInstanceIdSchema.optional(),
      modelSelection: ModelSelectionSchema.optional(),
    })
    .superRefine((input, ctx) => {
      if (!input.aiAccountId && !input.modelSelection)
        ctx.addIssue({ code: "custom", message: "Provide aiAccountId or modelSelection" });
    }),
  output: ThreadConfigureOutputSchema.or(TaskDecisionSchema),
  access: "write",

  callers: ["run", "program", "connection"] as const,
});
export const opensteer_task_queue = defineAgentTool({
  name: "opensteer_task_queue",
  targetFields: ["taskId"],
  title: "Manage a task queue",
  description:
    "List, cancel, move or steer a task's waiting inputs. list shows what you may do to each; move puts one before beforeMessageId, or last with null; steer sends one to the active expectedRunId.",
  input: z
    .strictObject({
      action: z.enum(["list", "cancel", "move", "steer"]),
      taskId: TargetTaskIdSchema,
      messageId: MessageIdSchema.optional(),
      beforeMessageId: MessageIdSchema.nullable().optional(),
      expectedRunId: RunIdSchema.optional(),
    })
    .superRefine((input, ctx) => {
      if (["cancel", "move", "steer"].includes(input.action) !== !!input.messageId)
        ctx.addIssue({
          code: "custom",
          message:
            input.action === "list"
              ? "list excludes messageId"
              : "cancel, move and steer require messageId",
        });
      if ((input.action === "move") !== (input.beforeMessageId !== undefined))
        ctx.addIssue({
          code: "custom",
          message:
            input.action === "move"
              ? "move requires beforeMessageId (null for the end)"
              : "Only move accepts beforeMessageId",
        });
      if ((input.action === "steer") !== !!input.expectedRunId)
        ctx.addIssue({
          code: "custom",
          message:
            input.action === "steer"
              ? "steer requires expectedRunId"
              : "Only steer accepts expectedRunId",
        });
    }),
  output: ThreadQueueOutputSchema.or(TaskDecisionSchema),
  access: "write",
  readsOnly: (input) => input.action === "list",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_task_create = defineAgentTool({
  name: "opensteer_task_create",
  title: "Create a task",
  description:
    "Start a standalone top-level task of its own, such as one per scheduled run, independent of the caller, unlike opensteer_task_delegate. Its starting context is only message, so never include secrets. Nothing returns automatically; opensteer_task_wait waits on its taskId.",
  input: z
    .strictObject(opensteer_task_delegate.input.shape)
    .omit({ taskId: true, places: true, topLevel: true })
    .safeExtend({
      groupId: TaskGroupIdSchema.optional().describe(
        "Task list section ID from task.groupId or, when available, opensteer_state settings → taskGroups[].id.",
      ),
      operationKey: OperationKeySchema.optional(),
    }),
  output: opensteer_task_delegate.output
    .extend({
      ...TaskDecisionFields,
      workspaceReturn: ThreadWaitOutputSchema.shape.workspaceReturn,
      initialMessageId: MessageIdSchema.optional(),
      disposition: z.enum(["cancelled", "pending", "steering", "run-queued"]).optional(),
    })
    .or(TaskDecisionSchema),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_delegation_wait = defineAgentTool({
  name: "opensteer_delegation_wait",
  title: "Wait for a delegation",
  description:
    "Wait for a delegation to settle or raise a pending Request. Without a wait, its result returns by itself once you end your reply. Reading a settled result suppresses automatic return; timeout stops nothing.",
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
  output: ThreadReadOutputSchema.transform(
    ({ recentRuns: _runs, recentPlaces: _places, ...history }) => history,
  ),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});
export const opensteer_subagent_stop = defineAgentTool({
  name: "opensteer_subagent_stop",
  title: "Stop a subagent",
  description:
    "Ask one subagent of this Run to stop; this needs engine support and never stops the parent. stopping means requested; opensteer_subagent_read shows interrupted once it ended.",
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
    "Release a task's held queue. A person's Stop holds until they write or ask to resume.",
  input: z.strictObject({ taskId: TargetTaskIdSchema }),
  targetFields: ["taskId"],
  output: ThreadQueueOutputSchema.or(TaskDecisionSchema),
  access: "write",
  callers: ["run", "program", "connection"] as const,
});
