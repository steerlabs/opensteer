import {
  AgentOperationPageSchema,
  agentOperationFailureMaxLength,
  TabIdSchema,
  type AgentOperationPage,
  type AgentOperationEnding,
  type AgentOperationFailure,
  type AgentOperationView,
} from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import type { Selectable } from "kysely";
import type { AgentOperationTable, PersonalTabTable } from "./schema.js";

/** The entries that say a connected agent copied sign-ins, or changed them. */
export const signInCopyTool = "browser_sign_ins_copy";
export const signInChangeTool = "browser_sign_ins_change";

export function operationPage(
  tab: Pick<Selectable<PersonalTabTable>, "id" | "title" | "url">,
): AgentOperationPage {
  const site = tab.url && URL.canParse(tab.url) ? new URL(tab.url).host : "";
  return { tabId: tab.id, title: outsideName(tab.title, 255), site: outsideName(site, 255) };
}

/** The owner's roster gets the page. Only their history gets reasons and the calls affordance. */
export function agentOperationView(
  row: Selectable<AgentOperationTable>,
  owner: boolean | "roster" = false,
): AgentOperationView {
  const page = owner ? AgentOperationPageSchema.safeParse(row.resultSummary?.page).data : undefined;
  const agentReason = owner === true && row.agentReason ? outsideName(row.agentReason, 2_000) : "";
  const failure = operationFailure(row);
  const tabId = TabIdSchema.safeParse(row.resultSummary?.tabId).data;
  return {
    id: row.id,
    tool: row.tool,
    target: row.target,
    mode: row.mode,
    effect: row.effect,
    state: row.state,
    // The Home takes a note as a read; to a person the entry says all there is.
    decision: row.tool === signInCopyTool || row.tool === signInChangeTool ? null : row.decision,
    outcome: row.outcome,
    ending: row.ending,
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
    handedOffAt: row.handedOffAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    ...(page ? { page } : {}),
    ...(agentReason ? { agentReason } : {}),
    ...(owner === true && row.calls ? { canReadCalls: true } : {}),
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
