import {
  noBrowserSessionId,
  provisionalThreadTitle,
  type ContentPart,
  type ThreadViewSchema,
} from "@opensteer/core";
import type { HostApiCommand, HostApiCommandOutput } from "@opensteer/protocol";
import type { z } from "zod";
import { HostClientRequestError } from "./client.js";

type ThreadView = z.infer<typeof ThreadViewSchema>;
type Command<Type extends HostApiCommand["type"]> = Extract<HostApiCommand, { type: Type }>;
type Output<Type extends HostApiCommand["type"]> = Extract<HostApiCommandOutput, { type: Type }>;

/**
 * A message for a Home from before `page-by-tab-v1`, which knows a page only by its session: one
 * named by its tab alone is written out, after the rest, as the title and address it stands for.
 * Goes once no Home this app still speaks to is without that capability.
 */
export function writePagesOut<Message extends { readonly content: readonly ContentPart[] }>(
  message: Message,
): Message {
  const pages = message.content.flatMap((part) =>
    part.type === "browser-page" && part.sessionId === noBrowserSessionId ? [part] : [],
  );
  if (pages.length === 0) return message;
  return {
    ...message,
    content: [
      ...message.content.filter((part) => !pages.some((page) => page === part)),
      ...pages.map(({ title, url }) => ({
        type: "text" as const,
        text: [title, url].filter(Boolean).join("\n"),
      })),
    ],
  };
}

/** The Home, as this module needs it: one command at a time, and a task as it stands there. */
export interface OlderHome {
  send<Type extends HostApiCommand["type"]>(command: Command<Type>): Promise<Output<Type>>;
  thread(
    threadId: string,
  ): Promise<
    Pick<ThreadView, "accessMode" | "harnessInstanceId" | "modelSelection" | "providerSessionId">
  >;
}

/**
 * Sends what this app says in one message to a Home from before `message-execution-v1`, in the
 * commands it has: a task is opened and then sent its first message, and an AI picked for a
 * message becomes the task's before it. Such a Home queues what is sent during a reply.
 *
 * Each step has a key of its own from the message's, so sending again repeats none of them.
 * Goes once no Home this app still speaks to is without that capability.
 */
export async function sendToOlderHome(
  home: OlderHome,
  command: HostApiCommand,
): Promise<HostApiCommandOutput> {
  switch (command.type) {
    case "thread.start":
      return start(home, command);
    case "thread.sendMessage": {
      const { delivery, execution, ...message } = command;
      if (execution) await choose(home, command, execution);
      return home.send({ ...message, delivery: delivery === "steer" ? "steer" : "queue" });
    }
    case "thread.inputQueue.resume": {
      const { runId: _runId, ...rest } = command;
      return home.send(rest);
    }
    default:
      return home.send(command);
  }
}

async function start(
  home: OlderHome,
  command: Command<"thread.start">,
): Promise<Output<"thread.start">> {
  const { content, environmentId, execution, folder, groupId, origin, parentThreadId, title } =
    command;
  if (!execution || !environmentId)
    throw new HostClientRequestError({
      code: "conflict",
      message: "Choose an AI account for this task first.",
      retryable: false,
      status: 409,
    });
  const { accessMode, harnessInstanceId, modelSelection } = execution;
  const words = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const created = await home.send({
    ...(accessMode ? { accessMode } : {}),
    environmentId,
    ...(folder ? { folder } : {}),
    ...(groupId ? { groupId } : {}),
    harnessInstanceId,
    idempotencyKey: stepKey(command, "open"),
    modelSelection,
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(title ? { title } : { generateTitle: true, title: provisionalThreadTitle(words) }),
    type: "thread.create",
  });
  const { input, message, run, wasDuplicate } = await home.send({
    content,
    delivery: "queue",
    idempotencyKey: command.idempotencyKey,
    ...(origin ? { origin } : {}),
    threadId: created.thread.id,
    type: "thread.sendMessage",
  });
  // A newer Home remembers what a task started on by itself. Not waited for: the task is open.
  void home
    .send({
      ...(accessMode ? { accessMode } : {}),
      idempotencyKey: stepKey(command, "remember"),
      selection: { environmentId, harnessInstanceId, modelSelection },
      type: "execution.preferences.remember",
    })
    .catch(() => undefined);
  const { asOfSequence, thread } = created;
  return { type: "thread.start", asOfSequence, input, message, run, thread, wasDuplicate };
}

/** Makes the AI picked for a message its task's, which is all such a Home knows. */
async function choose(
  home: OlderHome,
  command: Command<"thread.sendMessage">,
  execution: NonNullable<Command<"thread.sendMessage">["execution"]>,
): Promise<void> {
  const { threadId } = command;
  const { accessMode, harnessInstanceId, modelSelection } = execution;
  const thread = await home.thread(threadId);
  if (accessMode && accessMode !== thread.accessMode)
    await home.send({
      accessMode,
      idempotencyKey: stepKey(command, "mode"),
      threadId,
      type: "thread.access.update",
    });
  const moves = harnessInstanceId !== thread.harnessInstanceId;
  if (!moves && sameModel(modelSelection, thread.modelSelection)) return;
  const update = {
    harnessInstanceId,
    modelSelection,
    threadId,
    type: "thread.execution.update",
  } as const;
  try {
    await home.send({ ...update, idempotencyKey: stepKey(command, "choose") });
  } catch (error) {
    // Its session can't move to that account: such a Home has the person agree to leave it, which
    // picking the account was. It carries the conversation over.
    if (!moves || !(error instanceof HostClientRequestError) || error.code !== "conflict")
      throw error;
    await home.send({
      ...update,
      continuation: { expectedProviderSessionId: thread.providerSessionId },
      idempotencyKey: stepKey(command, "leave"),
    });
  }
}

type Model = Command<"thread.execution.update">["modelSelection"];
/** The engine's own id for a model is the Home's reading of its catalog, not part of a choice. */
const sameModel = (left: Model, right: ThreadView["modelSelection"]) =>
  left.modelId === right.modelId &&
  left.providerId === right.providerId &&
  JSON.stringify(Object.entries(left.options).sort()) ===
    JSON.stringify(Object.entries(right.options).sort());

const stepKey = (command: { readonly idempotencyKey: string }, step: string) =>
  `${command.idempotencyKey.slice(0, 240)}:${step}`;
