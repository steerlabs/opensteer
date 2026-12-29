import { toolRequestAnswerer } from "@opensteer/agent-tools/outputs";
import {
  answeredQuestionPreviewBytes,
  agentGrantAllows,
  type AgentGrant,
  BrowserRequestOutcomeSchema,
  OpensteerError,
  RequestIdSchema,
  requestIsAgentAnswerable,
  personQuestionRecord,
  personQuestionRecordWithin,
  requestTitleText,
  commandAgentStatus,
  commandAgentReceipt,
  formatReferenceLink,
  type Request,
} from "@opensteer/core";
import { commandRequestState } from "@opensteer/database";
import { commandWaitingFor } from "../commands/requests.js";
import { requestPendingGuidance } from "@opensteer/shared/requestGuidance";

/** A held command and an explicit wait deliver the same receipt. The outcome
 * was projected for the proposer before storage. A connection never gets the
 * owner's result from an approved write, even on a retry. */
export function commandReceipt(request: Request) {
  if (!request.command) return undefined;
  const result = commandRequestState({ ...request, command: request.command });
  return result?.status === "answered"
    ? {
        ...result,
        outcome: commandAgentReceipt(
          request.command.type,
          result.outcome,
          Boolean(request.command.proposer.connectionId),
        ),
      }
    : result;
}

export function immediateRequestResult(
  kind: Request["kind"],
  status: "fulfilled" | "blocked",
  next: string,
) {
  return { requestId: null, kind, status, next };
}

export function requestResult(
  request: Pick<Request, "id" | "kind" | "status">,
  next: string,
  replayed?: boolean,
) {
  return {
    requestId: request.id,
    link: formatReferenceLink(request.id, "Request"),
    kind: request.kind,
    status: request.status,
    ...(replayed === undefined ? {} : { replayed }),
    next,
  };
}

/** The access_request contract predates command Requests. The same receipt
 * is returned whether the caller waited here, retried, or kept working. */
export function pluginAccountResult(request: Pick<Request, "id" | "status">, manual = false) {
  return requestResult(
    { ...request, kind: "plugin.account" },
    request.status === "pending"
      ? manual
        ? "This task will not resume automatically. Read the Request with opensteer_request_read and pass waitMs to wait."
        : requestPendingGuidance
      : request.status === "fulfilled"
        ? "The account was linked. Use plugin_search to check which tools are available."
        : "The request is closed. Continue without this account.",
  );
}

const requestQuestionFullBytes = 16 * 1024;

export function agentRequest(request: Request, detail: "full" | "list", grant?: AgentGrant) {
  // A command an agent proposed reads as what was sent and where it stands: never the Home's
  // sentence, card or anything it looked up (rule 5).
  if (request.command) {
    // The one value-free status every agent surface reads, and nothing of who answered or on
    // which of the person's devices.
    const title = `Proposal: ${request.command.type}`;
    const status = request.status === "withdrawn" ? request.status : commandAgentStatus(request);
    return {
      id: request.id,
      link: formatReferenceLink(request.id, title),
      kind: request.kind,
      status,
      ...(status === "approved-running" ? { waitingFor: "execution" as const } : {}),
      type: request.command.type,
      ...(request.status === "pending" ? { waitingFor: commandWaitingFor(request.command) } : {}),
      ...(request.cancellationReason ? { cancellationReason: request.cancellationReason } : {}),
      title,
      reason: request.command.agentReason,
      originatingThreadId: request.originatingThreadId,
      createdAt: request.createdAt,
      resolvedAt: request.resolvedAt,
    };
  }
  // Direct-work approvals share the storage kind of ask_person. Their display
  // detail includes the complete call for review, including its arguments.
  const question = requestQuestion(request, detail);
  return {
    id: request.id,
    link: formatReferenceLink(request.id, requestTitleText(request.presentation)),
    kind: request.kind,
    status: request.status,
    ...(request.status === "pending"
      ? {
          waitingFor: requestIsAgentAnswerable(request)
            ? ("answer" as const)
            : ("person-action" as const),
        }
      : {}),
    ...(detail === "full" ? approvedProfile(request, grant) : {}),
    ...(request.cancellationReason ? { cancellationReason: request.cancellationReason } : {}),
    title: requestTitleText(request.presentation),
    reason:
      request.agentOperation?.agentReason ??
      ("reason" in request.payload ? request.payload.reason : null),
    originatingThreadId: request.originatingThreadId,
    createdAt: request.createdAt,
    resolvedAt: request.resolvedAt,
    ...(question ? { question } : {}),
    settlementProvenance: request.settlementProvenance
      ? toolRequestAnswerer(
          "kind" in request.settlementProvenance
            ? request.settlementProvenance
            : { deviceLabel: request.settlementProvenance.deviceLabel },
        )
      : request.settlementProvenance,
  };
}

/** A held question and a replay carry the same non-secret answer, once. */
export function questionResult(request: Request, replayed: boolean, program = false) {
  const question = request.status === "pending" ? null : requestQuestion(request);
  const next =
    request.status === "pending"
      ? requestPendingGuidance +
        (program
          ? " This program does not resume automatically."
          : " Files arrive as separate task input.")
      : question?.outcome === "answered"
        ? "The person answered."
        : request.status === "declined"
          ? "Dismissed without an answer."
          : "The question closed without an available answer.";
  return { ...requestResult(request, next, replayed), ...(question ? { question } : {}) };
}

function requestQuestion(request: Request, detail: "full" | "list" = "full") {
  const rawQuestion = request.agentOperation ? null : personQuestionRecord(request);
  const question = rawQuestion
    ? personQuestionRecordWithin(
        rawQuestion,
        detail === "full" ? requestQuestionFullBytes : answeredQuestionPreviewBytes,
      )
    : null;
  return question;
}

/** The Host's actual choice. A null result also withholds the text naming that choice. */
export function approvedProfile(request: Request, grant?: AgentGrant) {
  const choice =
    request.kind === "browser.access" &&
    request.status === "fulfilled" &&
    request.response?.kind === "external"
      ? BrowserRequestOutcomeSchema.safeParse(request.response.value).data
      : undefined;
  if (!choice) return {};
  const profileId = choice.profile.id;
  const shared = !grant || agentGrantAllows(grant, { kind: "browser-profile", profileId }, "read");
  return shared ? { profile: choice.profile } : null;
}

/** A task command can stop at a person decision before it has a normal tool result. */
export function taskChangeReceipt(error: unknown) {
  if (!(error instanceof OpensteerError) || error.reason !== "asks-person") return;
  const requestId = RequestIdSchema.safeParse(error.details?.requestId).data;
  if (!requestId) return;
  return {
    status: "pending" as const,
    requestId,
    link: formatReferenceLink(requestId, "Request"),
    waitingFor:
      error.details?.waitingFor === "person-action"
        ? ("person-action" as const)
        : ("approval" as const),
    next: "The person must decide in Opensteer. Check this Request with opensteer_request_read and requestId.",
  };
}

/** Fill from reachable rows only. The cursor always follows a returned row. A raw database
 * count may include proposals whose targets have since left the grant. */
export async function reachableRequestPage(
  read: (
    before: string | undefined,
    limit: number,
  ) => Promise<{
    requests: readonly Request[];
    window: { nextBefore: string | null; totalItems: number };
  }>,
  reaches: ((request: Request) => Promise<boolean>) | undefined,
  cursor: string | undefined,
  limit: number,
) {
  const requests: Request[] = [];
  let before = cursor;
  let nextBefore: string | null = null;
  for (;;) {
    const page = await read(before, requests.length === limit ? limit : limit - requests.length);
    if (!reaches)
      return {
        requests: page.requests,
        nextBefore: page.window.nextBefore,
        totalItems: page.window.totalItems,
      };
    for (const request of page.requests) {
      if (!(await reaches(request))) continue;
      if (requests.length === limit) return { requests, nextBefore };
      requests.push(request);
    }
    if (!page.window.nextBefore)
      return { requests, nextBefore: null, ...(!cursor ? { totalItems: requests.length } : {}) };
    before = page.window.nextBefore;
    if (requests.length === limit && !nextBefore) nextBefore = before;
  }
}
