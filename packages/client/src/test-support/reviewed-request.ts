import { requestDecision, type RequestView, type ReviewedRequest } from "../host/client.js";

/** A simulated decision for client tests that send commands without rendering a card. */
export function reviewedForTest<T extends Pick<RequestView, "id" | "reviewedRevision">>(
  request: T,
) {
  return request as T & Pick<ReviewedRequest, "id" | "reviewedRevision">;
}

export function decisionForTest(request: Pick<RequestView, "id" | "reviewedRevision">) {
  return requestDecision(reviewedForTest(request));
}
