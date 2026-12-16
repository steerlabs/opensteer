import { toolRequestAnswerer } from "@opensteer/agent-tools/outputs";
import {
  answeredQuestionPreviewBytes,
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

export function agentRequest(request: Request, detail: "full" | "list" = "full") {
  // A command an agent proposed reads as what was sent and where it stands: never the Home's
  // sentence, card or anything it looked up (rule 5).
  if (request.command) {
    // The one value-free status every agent surface reads, and nothing of who answered or on
    // which of the person's devices.
    const title = `Proposal: ${request.command.type}`;
    return {
      id: request.id,
      link: formatReferenceLink(request.id, title),
      kind: request.kind,
      status: request.status === "withdrawn" ? request.status : commandAgentStatus(request),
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
  const rawQuestion = request.agentOperation ? null : personQuestionRecord(request);
  const question = rawQuestion
    ? personQuestionRecordWithin(
        rawQuestion,
        detail === "full" ? requestQuestionFullBytes : answeredQuestionPreviewBytes,
      )
    : null;
  return {
    id: request.id,
    link: formatReferenceLink(request.id, requestTitleText(request.presentation)),
    kind: request.kind,
    status: request.status,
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
