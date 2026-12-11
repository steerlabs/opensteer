import { RequestIdSchema } from "@opensteer/core";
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
