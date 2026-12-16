import type { CommandRequestOutcome } from "@opensteer/core";
import { useEffect, useState } from "react";
import { accessRead } from "../access/client.js";
import {
  type AccessRequest,
  accessProposal,
  accessRefusalView,
  accessRequestView,
  toolAccessRefusal,
} from "../access/requests.js";
import { readAskWithNoTask } from "../host/ask-read.js";
import type { Turn } from "../host/agent-activity-model.js";
import type { HostClient, RequestView, ToolEntry, RequestReceiptEntry } from "../host/client.js";
import {
  commandApproveArmMs,
  commandRequestView,
  type CommandRequestView,
} from "../host/command-request.js";
import { useClientConnection } from "./use-client-connection.js";
import { useClientRead } from "./use-client-read.js";
import { useHostRead } from "./use-host-read.js";
import { useToolOutput } from "./use-tool-output.js";

type ReviewRequest = AccessRequest & Pick<RequestView, "id" | "originatingThreadId">;

function readRequest(client: HostClient, threadId: string | null, requestId: string) {
  return threadId ? client.readRequest(threadId, requestId) : readAskWithNoTask(client, requestId);
}

export function useAccessRequest(client: HostClient | null, request: ReviewRequest | null) {
  const enabled =
    client?.accessRulesAvailable?.() && request?.command && accessProposal(request.command);
  const read = useClientRead(enabled && client ? accessRead(client) : null);
  // An approval can leave the waiting list before the write finishes. A linked page
  // or a transcript holds a snapshot, so re-read only while that write is running.
  const running = enabled && request.command?.outcome?.status === "running" ? request : null;
  const result = useHostRead(
    running && client ? () => readRequest(client, running.originatingThreadId, running.id) : null,
    `access-result:${running?.id}`,
    client,
  );
  const current = result.data && result.data.status !== "pending" ? result.data : request;
  const saving = !!running && current?.command?.outcome?.status === "running";
  const refresh = result.refresh;
  useEffect(() => {
    if (!saving) return;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [saving, refresh]);
  return {
    card: current && read.data ? accessRequestView(current, read.data) : null,
    loading: !!enabled && !read.data && !read.issue,
  };
}

/** The approval response can arrive before the live request catches up. Never carry a local
 * outcome or an armed button to a new revision, or over an answer from another device. */
export function useCommandReview(
  client: HostClient,
  request: RequestView,
  original: CommandRequestView,
) {
  const [result, setResult] = useState<{
    identity: string;
    outcome: CommandRequestOutcome | null;
  } | null>(null);
  const answered =
    result?.identity === original.identity && request.status === "pending"
      ? {
          ...request,
          ...(result.outcome
            ? {
                status: "fulfilled" as const,
                command: { ...request.command!, outcome: result.outcome },
              }
            : { status: "declined" as const }),
        }
      : null;
  const view = answered ? commandRequestView(answered)! : original;
  const { card: access, loading } = useAccessRequest(client, answered ?? request);
  const connection = useClientConnection(access || loading ? client.connection : null);
  const identity = access
    ? JSON.stringify([view.identity, access.title, access.note])
    : view.identity;
  const [armedFor, setArmedFor] = useState<string | null>(null);
  useEffect(() => {
    if (loading) return;
    const timer = setTimeout(() => setArmedFor(identity), commandApproveArmMs);
    return () => clearTimeout(timer);
  }, [identity, loading]);
  return {
    view,
    identity,
    access,
    loading,
    armed: armedFor === identity,
    offline: connection?.network === "offline",
    record: (outcome: CommandRequestOutcome | null) =>
      setResult({ identity: original.identity, outcome }),
  };
}

/** A transcript's question preview omits the command. Only a full, settled request can
 * stand in for that preview, including when it was answered on another device. */
export function useAccessReceipt(
  client: HostClient | null,
  threadId: string | null,
  requestId: string | null,
  connectionId?: string,
) {
  const read = useHostRead(
    client?.accessRulesAvailable?.() && requestId
      ? () => readRequest(client, threadId, requestId)
      : null,
    JSON.stringify([threadId, requestId]),
    client,
  );
  const request = read.data;
  return useAccessRequest(
    client,
    request?.status === "pending" ||
      (connectionId && request?.originatingConnectionId !== connectionId)
      ? null
      : request,
  ).card;
}

/** Only mounted for failed calls. Older pages can carry just a reference to the output. */
export function useAccessFailure(
  client: HostClient | null,
  threadId: string | null,
  entry: ToolEntry,
) {
  const available = client?.accessRulesAvailable?.();
  const { tool } = useToolOutput(available ? client : null, threadId, entry);
  const refusal = available ? toolAccessRefusal(tool) : null;
  const read = useClientRead(client && refusal ? accessRead(client) : null);
  return read.data && refusal ? accessRefusalView(read.data, refusal.target, refusal) : null;
}

/** The result belongs under the reply even when the work is folded. An answered
 * question already has a row of its own, unlike a cancellation. */
export function accessSteps(work: Turn["work"]) {
  return work.filter((entry): entry is ToolEntry | RequestReceiptEntry =>
    entry.kind === "tool"
      ? entry.state === "failed"
      : entry.kind === "request" && entry.requestKind === "person.question" && !entry.question,
  );
}
