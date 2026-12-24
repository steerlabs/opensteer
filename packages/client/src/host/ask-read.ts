import { RequestIdSchema, requestOrigin, type Request } from "@opensteer/core";
import { classifyClientFailure, isMissingClientResource } from "../connections/operation-error.js";
import type { HostClient, RequestView } from "./client.js";
import { unwrapRpcResult } from "./host-session-client.js";

/**
 * An ask with no task (a connected agent's, the Home's) as the Home holds it now, whatever its
 * status, with the revision an answer names while it waits (`requests.read`): no task's list holds
 * it. Null once it is gone, or is not the reader's.
 */
export async function readAskWithNoTask(
  hostClient: Pick<HostClient, "rpc">,
  requestId: string,
): Promise<RequestView | null> {
  try {
    const { request, revision } = unwrapRpcResult(
      await hostClient.rpc["requests.read"]({ requestId: RequestIdSchema.parse(requestId) }),
    );
    return { ...request, reviewedRevision: revision ?? undefined };
  } catch (error) {
    if (isMissingClientResource(classifyClientFailure(error))) return null;
    throw error;
  }
}

/**
 * Whether one Request remains in a task's pending list. Reading every page keeps absence
 * authoritative even on a busy task.
 */
async function taskRequestStillPending(
  hostClient: Pick<HostClient, "rpc">,
  threadId: string,
  requestId: string,
): Promise<boolean> {
  let before: string | undefined;
  do {
    const page = unwrapRpcResult(
      await hostClient.rpc["thread.requests.list"]({
        ...(before === undefined ? {} : { before }),
        limit: 100,
        threadId,
      }),
    );
    if (page.requests.some((candidate) => candidate.id === requestId)) return true;
    if (!page.window.hasMore) return false;
    if (page.window.nextBefore === null) {
      throw new Error("Thread Request page is missing its continuation cursor.");
    }
    before = page.window.nextBefore;
  } while (before !== undefined);
  return false;
}

/**
 * Whether a Request still waits. A task's is read from its task; one asked with no task (a
 * connected agent's, the Home's) by itself.
 */
export async function requestStillPending(
  hostClient: Pick<HostClient, "rpc">,
  request: Pick<Request, "id" | "originatingThreadId" | "originatingConnectionId">,
): Promise<boolean> {
  const origin = requestOrigin(request);
  switch (origin.kind) {
    case "task":
      return taskRequestStillPending(hostClient, origin.threadId, request.id);
    case "agent":
    case "home":
      return (await readAskWithNoTask(hostClient, request.id))?.status === "pending";
  }
}
