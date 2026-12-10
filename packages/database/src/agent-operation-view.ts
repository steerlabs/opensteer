import {
  agentOperationFailureMaxLength,
  TabIdSchema,
  type AgentOperationEnding,
  type AgentOperationFailure,
  type AgentOperationView,
  type ThreadId,
} from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import type { Selectable } from "kysely";
import type { AgentOperationTable } from "./schema.js";

/**
 * One operation as the person's activity list shows it, from its stored row alone. What the
 * row keeps beyond that (the exact calls, the agent's own reason, the work's summary) stays on
 * the Home; only two facts are read out of the summary, each the way the person may see it.
 */
export function agentOperationView(
  row: Selectable<AgentOperationTable> & { readonly threadId: ThreadId },
): AgentOperationView {
  const failure = operationFailure(row);
  const tabId = TabIdSchema.safeParse(row.resultSummary?.tabId).data;
  return {
    id: row.id,
    sessionId: row.sessionId,
    taskId: row.threadId,
    tool: row.tool,
    target: row.target,
    mode: row.mode,
    effect: row.effect,
    state: row.state,
    decision: row.decision,
    outcome: row.outcome,
    ending: row.ending,
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
    handedOffAt: row.handedOffAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    ...(failure ? { failure } : {}),
    ...(tabId ? { tabId } : {}),
  };
}

/**
 * Why a failed or unknown operation ended so, when the Home kept it: the Home's own words for
 * what was lost (`unknown`) or for a call that never left it (`reason`), else the first line of
 * the error its work returned. That error is kept only where the agent was given it too: never
 * once an authority ending (a Stop, a Disconnect, a narrowed grant) cut the work, whose only
 * words are the Home's receipt. A refusal says why by its decision, which the view carries.
 */
function operationFailure(
  row: Pick<Selectable<AgentOperationTable>, "state" | "ending" | "resultSummary">,
): AgentOperationFailure | undefined {
  if (row.state !== "failed" && row.state !== "unknown") return undefined;
  const summary = row.resultSummary;
  if (!summary) return undefined;
  const own =
    row.state === "unknown"
      ? row.ending === null
        ? summary.unknown
        : undefined
      : summary.scriptError === undefined
        ? summary.reason
        : undefined;
  const ownWords = typeof own === "string" ? failureLine(own) : null;
  if (ownWords) return { from: "home", words: ownWords };
  if (!keepsWorkError(row.ending)) return undefined;
  const scriptError: unknown = summary.scriptError;
  const message =
    typeof scriptError === "object" && scriptError !== null && "message" in scriptError
      ? scriptError.message
      : undefined;
  const workWords = typeof message === "string" ? failureLine(message) : null;
  return workWords ? { from: "work", words: workWords } : undefined;
}

function keepsWorkError(ending: AgentOperationEnding | null): boolean {
  return ending === null || ending === "contact-lost";
}

/**
 * One line of an error as a trace row shows it, the way a native step keeps its error: the
 * first line, cleaned as any text from outside is where it enters, and cut where a character
 * starts. Null when nothing readable is left.
 */
export function failureLine(text: string): string | null {
  const first = text.split(/\r\n|[\n\r\u0085\u2028\u2029]/u, 1)[0] ?? "";
  return outsideName(first, agentOperationFailureMaxLength) || null;
}
