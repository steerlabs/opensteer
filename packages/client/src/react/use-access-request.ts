import { useAnswerDelay } from "./use-answer-delay.js";
import { useScreenVisible } from "./screen-visible.js";
import type { CommandRequestOutcome } from "@opensteer/core";
import { useEffect, useRef, useState } from "react";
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
import { mutationIdempotencyKey } from "../host/rpc-result.js";
import {
  commandApproval,
  type CommandApprovalRefusal,
  commandApprovalRefusal,
  commandDecline,
  commandDoneMyself,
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
  const enabled = client && request?.command && accessProposal(request.command);
  const read = useClientRead(enabled ? accessRead(client) : null);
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
  // What it asks is the Home's own words; only what it came to is read from the settings.
  const asked = current?.status === "pending" && !current.command?.outcome;
  const loading = !!enabled && !asked && !read.data && !read.issue;
  const visible = useScreenVisible(saving);
  const paused = useRef(false);
  const refresh = result.refresh;
  useEffect(() => {
    if (!saving || !visible) {
      paused.current = !!saving;
      return;
    }
    if (paused.current) refresh();
    paused.current = false;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [saving, refresh, visible]);
  return {
    card: enabled && current && !loading ? accessRequestView(current, read.data) : null,
    loading,
  };
}

/** What an answer came to, as each surface's own line says it beside the buttons. */
interface Said {
  readonly key: string;
  readonly text: string;
  readonly tone: "danger";
  readonly haptic: "error";
}

/** The approval response can arrive before the live request catches up. Never carry a local
 * outcome or an armed button to a new revision, or over an answer from another device. */
export function useCommandReview(
  client: HostClient,
  request: RequestView,
  original: CommandRequestView,
  visible: boolean,
) {
  // Said of the Request and not of one revision: the card written anew says why, until a press.
  const [changed, setChanged] = useState<{ readonly id: string; readonly line: Said } | null>(null);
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
    ? JSON.stringify([view.identity, access.title, access.lines, access.note])
    : view.identity;
  const delay = useAnswerDelay(request, visible, loading ? undefined : identity);
  const record = (outcome: CommandRequestOutcome | null) =>
    setResult({ identity: original.identity, outcome });
  return {
    view,
    identity,
    access,
    loading,
    delay,
    offline: connection?.network === "offline",
    /** Why the last Allow was refused, where the card changed: also on the one written anew. */
    changed: request.status === "pending" && changed?.id === request.id ? changed.line : null,
    /** Allows it. `refusal` makes the failure of the Home's reason that this surface says. */
    approve: async (refusal: (refused: CommandApprovalRefusal) => Error) => {
      const reviewed = delay.read();
      if (!reviewed || loading) return;
      setChanged(null);
      try {
        const answered = (await client.dispatch(commandApproval(reviewed))) as {
          readonly outcome?: CommandRequestOutcome;
        };
        if (answered.outcome) record(answered.outcome);
      } catch (error) {
        // The Home's reason, where it says one: changed since it was read, or no longer asked.
        const refused = commandApprovalRefusal(error);
        if (refused?.reason !== "request-changed") throw refused ? refusal(refused) : error;
        // Only this is as true of the next revision. Any other outcome stays with the one it is of.
        const { words: text } = refused;
        const line = { key: original.identity, text, tone: "danger", haptic: "error" } as const;
        setChanged({ id: request.id, line });
      }
    },
    /** Not now, or done by the person themselves. */
    decline: async (done: boolean) => {
      const reviewed = delay.read();
      if (!reviewed || loading) return;
      setChanged(null);
      const key = mutationIdempotencyKey(`request:${request.id}`);
      await client.dispatch((done ? commandDoneMyself : commandDecline)(reviewed, key));
      if (access && !done) record(null);
    },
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
    client && requestId ? () => readRequest(client, threadId, requestId) : null,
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
  const { tool } = useToolOutput(client, threadId, entry);
  const refusal = client ? toolAccessRefusal(tool) : null;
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
