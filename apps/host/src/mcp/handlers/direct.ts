import { OpensteerError, formatReferenceLink } from "@opensteer/core";
import { boundedReplFailure, type ReplFailure } from "../../computer-use/computer-repl/messages.js";
import type { ReplResult } from "../../computer-use/computer-repl/computer-repl-service.js";
import {
  OperationOutcomeUnknown,
  type AgentWorkService,
  type DirectOperationResult,
} from "../../agent-work/agent-work-service.js";

/**
 * What a connected agent's direct tool returns: the tool's own result beside the operation's
 * receipt and, when the person has to decide first, what to do next. Direct work has no task.
 */
export function directResult<Result extends object>(outcome: DirectOperationResult<Result>) {
  const { status, operationId } = outcome;
  return {
    ...(outcome.status === "completed" && outcome.result ? outcome.result : {}),
    status,
    operationId,
    ...(outcome.replayed ? { replayed: outcome.replayed } : {}),
    ...(outcome.status === "completed" ? { summary: outcome.summary } : {}),
    ...(outcome.status === "pending"
      ? {
          requestId: outcome.requestId,
          ...(outcome.requestId ? { link: formatReferenceLink(outcome.requestId, "Request") } : {}),
        }
      : {}),
    ...(outcome.status === "completed" ? {} : { next: outcome.next }),
  };
}

export async function browserEffect<Result>(run: () => Promise<Result>): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof OpensteerError &&
      (error.reason === "outcome-unknown" || error.reason === "browser-tab-open-outcome-unknown")
    )
      throw new OperationOutcomeUnknown(error.message);
    throw error;
  }
}

export function scriptFailure(result: ReplResult): ReplFailure | undefined {
  if (!result.isError) return undefined;
  const text = result.content.find((item) => item.type === "text");
  return (
    result.structuredContent?.error ??
    boundedReplFailure({
      code: "failed",
      message: text?.text ?? "The script failed.",
      performed: [],
    })
  );
}

export function endedScriptOutput(
  receipt: {
    status: "failed" | "unknown";
    next: string;
    operationId: string;
    profileId?: string;
  },
  error: ReplFailure,
  content?: ReplResult["content"],
) {
  return {
    isError: true as const,
    content: content ?? [
      {
        type: "text" as const,
        text: `${error.method ? `${error.method}: ` : ""}${error.code}: ${error.message}`,
      },
    ],
    structuredContent: { ...receipt, error },
  };
}

/** The direct-work pipeline, or a refusal on a Home that was started without it. */
export function requireDirectWork(work: AgentWorkService | undefined): AgentWorkService {
  if (!work)
    throw new OpensteerError({
      code: "conflict",
      message: "This Opensteer doesn’t run direct work for connected agents.",
    });
  return work;
}
