import {
  operationReview,
  refused,
  RequestIdSchema,
  requestHoldLimitMs,
  requestOperationCallsMaxLength,
  shortRequestHoldMs,
} from "@opensteer/core";
import {
  assertTaskScriptScope,
  type OperationReviewTarget,
  authorizeTarget,
  operationReviewForm,
  type OpensteerStore,
} from "@opensteer/database";
import type { ReplResult } from "../computer-use/computer-repl/computer-repl-service.js";
import { callerLineage, callerThread, type RunCaller } from "../mcp/agent-caller.js";
import type { ToolCall } from "../mcp/handlers/types.js";
import { fingerprint, operationId } from "../mcp/operations.js";
import type { RequestHold } from "../mcp/request-hold.js";
import { directOperationCopy } from "./agent-work-service.js";

export interface ScriptReviewPorts {
  store: Pick<OpensteerStore, "admitExecution" | "requests">;
  requestHold?: Pick<RequestHold, "admit" | "wait">;
  longRequestHold?: (caller: RunCaller) => Promise<boolean>;
}
type ScriptTool = "computer_use" | "browser_use";

/** One per invocation. Only the first write waits, before the device or browser takes a lease. */
export function taskScriptReview(
  ports: ScriptReviewPorts,
  tool: ScriptTool,
  call: ToolCall<ScriptTool>,
  calls: string,
) {
  const { caller, operationKey } = call;
  if (caller.kind === "connection") throw new Error("Direct work has its own operation");
  const thread = callerThread(caller);
  const lineage = callerLineage(caller);
  const scope = {
    mode: caller.accessMode,
    connectionId: lineage?.agentConnectionId ?? null,
    revision: lineage?.revision ?? null,
  };
  const resume = RequestIdSchema.safeParse(operationKey).data;
  const ask = resume !== undefined || operationReview(caller.accessMode, "write", "task") === "ask";
  let approved = false;
  let binding: string | undefined;
  let answer: Promise<void> | undefined;
  let pending: string | undefined;
  const changed = () =>
    refused(
      "forbidden",
      "The task, its access or the script target changed. The change was not authorized.",
    );
  const recheck = async (target?: OperationReviewTarget) => {
    call.signal?.throwIfAborted();
    await call.checkLive?.();
    const current = await ports.store.admitExecution({
      ownerUserId: caller.userId,
      subject: { kind: "binding", bindingId: caller.key },
    });
    assertTaskScriptScope(scope, current);
    if (target && authorizeTarget(current, target.grant) !== "read-write") throw changed();
  };
  const review = async (target: OperationReviewTarget, digest: string) => {
    if (calls.length > requestOperationCallsMaxLength)
      throw refused(
        "bad_request",
        `Use at most ${requestOperationCallsMaxLength} characters for a script that needs approval.`,
      );
    const { presentation } = operationReviewForm(
      { calls, target, agentReason: call.input.reason ?? null },
      directOperationCopy(tool, target, thread.title),
    );
    const requests = ports.store.requests;
    const origin =
      caller.kind === "run"
        ? { originatingRunId: caller.claims.runId }
        : caller.program.kind === "trigger"
          ? { originatingOccurrenceId: caller.program.occurrenceId }
          : { originatingWatchActivationId: caller.program.activationId };
    const hold = caller.kind === "run" && call.hold !== false ? ports.requestHold : undefined;
    const steers = hold && caller.kind === "run" ? await hold.admit(caller) : 0;
    let request = resume
      ? await requests.get(resume)
      : (
          await requests.create({
            callId: `script:${tool}:${operationId(caller, operationKey, tool)}`,
            scriptReview: digest,
            kind: "person.question",
            mode: "durable",
            ...origin,
            originatingThreadId: thread.id,
            requestedBy: caller.userId,
            requiredActor: "owner",
            payload: { kind: "person.question" },
            presentation,
          })
        ).request;
    if (
      !request ||
      request.requestedBy !== caller.userId ||
      request.originatingThreadId !== thread.id ||
      !request.callId.startsWith(`script:${tool}:`)
    )
      throw changed();
    if (
      request.status === "pending" &&
      caller.kind === "run" &&
      hold &&
      request.originatingRunId === caller.claims.runId
    ) {
      await hold.wait({
        caller,
        tool,
        result: { requestId: request.id, status: "pending" },
        steersAtAdmission: steers,
        admittedAt: Date.now(),
        // The computer REPL's own deadline keeps running during a callback.
        limitMs:
          tool === "browser_use" && (await ports.longRequestHold?.(caller))
            ? requestHoldLimitMs
            : shortRequestHoldMs,
        signal: call.signal ?? new AbortController().signal,
      });
      request = await requests.get(request.id);
    }
    if (request?.status === "pending") {
      pending = request.id;
      throw refused("conflict", "This change needs the person's approval. Nothing was sent.");
    }
    if (request?.status === "declined")
      throw refused("forbidden", "The person declined the change. Nothing was sent.");
    if (request?.status !== "fulfilled") throw changed();
    await recheck(target);
    if (!(await requests.claimScriptReview(request.id, digest))) throw changed();
    approved = true;
  };
  return {
    recheck,
    scope,
    get observing() {
      return ("readOnly" in call.input && call.input.readOnly === true) || (ask && !approved);
    },
    async authorize(target: OperationReviewTarget, generation: string, write: boolean) {
      if (write && "readOnly" in call.input && call.input.readOnly)
        throw refused("forbidden", "This script is read-only. Use a new script for changes.");
      if (!ask) return recheck(write ? target : undefined);
      const digest = fingerprint({
        tool,
        code: call.input.code,
        target: target.grant,
        device: target.device?.id ?? null,
        generation,
        thread: thread.id,
        program: caller.kind === "program" ? caller.key : null,
        scope,
      });
      if (binding && binding !== digest) throw changed();
      if (!write) return recheck();
      binding = digest;
      await recheck(target);
      answer ??= review(target, digest);
      await answer;
    },
    // Computer scripts can catch callback errors. The calling agent still gets the actual decision.
    async result() {
      if (!pending) {
        await answer;
        return;
      }
      const next = `Waiting for the person's approval. Nothing was sent. opensteer_request_read accepts requestId "${pending}" and optional waitMs. Approval applies once to the matching ${tool} script and target with this requestId as operationKey.`;
      const content: ReplResult["content"] = [{ type: "text", text: next }];
      return { content, structuredContent: { status: "pending", requestId: pending, next } };
    },
  };
}
export type TaskScriptReview = ReturnType<typeof taskScriptReview>;
