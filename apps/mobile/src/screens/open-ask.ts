import { askTarget, type AttentionTarget } from "@opensteer/client/host";
import type { Request } from "@opensteer/core";

/**
 * Where an ask is answered on the phone: a task's at its Request in the task; a connected
 * agent's in that agent's view, where its asks stand at the foot; the Home's own, which no task
 * or agent made, in the Request's own sheet over Home.
 */
export type AskRoute =
  | {
      readonly name: "Thread";
      readonly params: {
        readonly deploymentId: string;
        readonly threadId: string;
        readonly requestId: string;
      };
    }
  | {
      readonly name: "AgentView";
      readonly params: {
        readonly deploymentId: string;
        readonly connectionId: string;
        readonly requestId: string;
      };
    }
  | {
      readonly name: "RequestSheet";
      readonly params: { readonly deploymentId: string; readonly requestId: string };
    };

/** Where Needs you sends the person for `target` (`attentionTarget`). */
export function attentionRoute(deploymentId: string, target: AttentionTarget): AskRoute {
  switch (target.kind) {
    case "task":
      return {
        name: "Thread",
        params: { deploymentId, threadId: target.threadId, requestId: target.requestId },
      };
    case "agent":
      return {
        name: "AgentView",
        params: { deploymentId, connectionId: target.connectionId, requestId: target.requestId },
      };
    case "home":
      return { name: "RequestSheet", params: { deploymentId, requestId: target.requestId } };
  }
}

/** Where one waiting Request is answered, by who asked it (`askTarget`). */
export function askRoute(
  deploymentId: string,
  request: Pick<Request, "id" | "originatingThreadId" | "originatingConnectionId">,
): AskRoute {
  return attentionRoute(deploymentId, askTarget(request));
}
