import { requestStillOpenGuidance } from "@opensteer/shared/requestGuidance";
import {
  savedLoginAgentResult,
  cardAgentResult,
  chromeCookiesAgentResult,
} from "../browser/agent-request-results.js";
import {
  approvedProfile,
  questionResult,
  commandReceipt,
  pluginAccountResult,
  requestResult,
} from "./request-result.js";
import { OpensteerError, RequestIdSchema, type Request } from "@opensteer/core";
import type { HeldRunStopReason, OpensteerStore } from "@opensteer/database";
import { runAuthorityScope, type RealtimeHub } from "@opensteer/orchestration";
import { PasswordSignInRequestResponseSchema } from "@opensteer/protocol";
import { isRecord } from "@opensteer/shared/isRecord";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { answerAttachments, type ContinuationService } from "../agents/continuation-service.js";
import { chromeCookiesResult } from "../browser/browser-source-service.js";
import { savedLoginRequestResult } from "../browser/password-sign-in-service.js";
import type { RunCaller } from "./agent-caller.js";
import { changeSignals } from "./request-wait.js";

/** Only a failed read or stop is tried again by the clock: nothing says when it would work. */
const retryMs = 500;
/** At the limit an answer is too late to hand over, so it looks this often in the last moments. */
const lastLooks = { forMs: 2_000, everyMs: 100 };

type HoldStore = Pick<OpensteerStore, "stopHeldRun"> & {
  readonly requests: Pick<
    OpensteerStore["requests"],
    "holdSnapshot" | "markToolDelivered" | "personSteerCount"
  >;
};

interface RequestHoldOptions {
  readonly store: HoldStore;
  readonly continuations: Pick<ContinuationService, "outcome">;
  readonly realtime: Pick<RealtimeHub, "observeScopes">;
  readonly onStopped: (
    stop: NonNullable<Awaited<ReturnType<OpensteerStore["stopHeldRun"]>>>,
  ) => void;
  readonly onError: (error: unknown) => void;
}

export class RequestHold {
  readonly options: RequestHoldOptions;

  constructor(options: RequestHoldOptions) {
    this.options = options;
  }

  /** Read before the handler runs, so a steer arriving while it works still counts. */
  admit(caller: RunCaller): Promise<number> {
    return this.options.store.requests.personSteerCount(caller.claims.runId);
  }

  async wait(input: {
    readonly caller: RunCaller;
    readonly result: Record<string, unknown>;
    readonly tool: string;
    readonly tools?: ReadonlySet<string>;
    readonly admittedAt: number;
    readonly steersAtAdmission: number;
    readonly limitMs: number;
    readonly signal: AbortSignal;
  }): Promise<{ readonly record: Record<string, unknown>; readonly text?: string } | null> {
    const id = RequestIdSchema.safeParse(input.result.requestId);
    if (!id.success) return null;
    const { claims } = input.caller;
    const deadline = input.admittedAt + input.limitMs;
    const executionEnded = ended();
    const pastDeadline = new Error("Request hold deadline reached");
    let stopped = false;
    let admitted = false;
    let failed = false;
    let reported = false;
    const stopRun = async (reason: HeldRunStopReason) => {
      const stop = await this.options.store.stopHeldRun(claims, reason);
      if (!stop) throw executionEnded;
      stopped = true;
      this.options.onStopped(stop);
    };
    // The Request is open, so a failed read must not hand a live Run back its turn.
    const survive = (error: unknown) => {
      if (error === executionEnded || input.signal.aborted) throw error;
      if (error === pastDeadline) return;
      failed = true;
      if (!reported) {
        reported = true;
        this.options.onError(error);
      }
    };
    // Every commit that can change what is read below publishes one of these: the Request's under
    // `requests`, the Run's and its messages' under the task, an ended Run or grant its own authority.
    // The wait never lasts long, which makes up for a signal that is lost.
    const changes = changeSignals(
      (wake) =>
        this.options.realtime.observeScopes(
          ["requests", runAuthorityScope(claims.runId), `thread:${claims.threadId}`],
          wake,
        ),
      input.signal,
    );
    try {
      for (;;) {
        input.signal.throwIfAborted();
        failed = false;
        try {
          const snapshot = await this.options.store.requests.holdSnapshot(
            id.data,
            claims.runId,
            input.steersAtAdmission,
          );
          if (!snapshot || snapshot.request.command?.resumeTask === false) return null;
          if (["completed", "failed", "interrupted"].includes(snapshot.run.status))
            throw executionEnded;
          if (!stopped) {
            if (snapshot.run.phase !== "turn" || snapshot.run.voiceSessionId !== null)
              return admitted
                ? { record: { ...input.result, next: requestStillOpenGuidance } }
                : null;
            admitted = true;
            if (snapshot.queued) {
              await stopRun("queued-input");
            } else if (Date.now() < deadline) {
              const outcome = await withTimeout(
                this.options.continuations.outcome(snapshot.request, input.tools),
                deadline - Date.now(),
                { signal: input.signal, timeoutError: () => pastDeadline },
              );
              if (outcome) {
                const reason = continuationRequired(outcome.request);
                if (reason) {
                  await stopRun(reason);
                  throw executionEnded;
                }
                const grant = input.caller.agentConnection?.grant;
                const choice = approvedProfile(outcome.request, grant);
                const record = choice
                  ? outcomeRecord(input.tool, input.result, outcome, choice)
                  : requestResult(outcome.request, "Check browser_profile_list.");
                input.signal.throwIfAborted();
                const delivery = await this.options.store.requests.markToolDelivered(
                  id.data,
                  claims,
                );
                if (delivery === "refused") throw executionEnded;
                return choice ? { record, text: outcome.text } : { record };
              }
              if (snapshot.steered)
                return {
                  record: {
                    ...input.result,
                    next: `${requestStillOpenGuidance} A private steer released this call without answering the Request.`,
                  },
                };
            }
          }
        } catch (error) {
          survive(error);
        }
        const left = deadline - Date.now();
        if (!stopped && left <= 0) await stopRun("limit").catch(survive);
        const atMost = failed ? retryMs : Infinity;
        const look =
          left > lastLooks.forMs ? left - lastLooks.forMs : Math.min(left, lastLooks.everyMs);
        await changes.next(!stopped && left > 0 ? Math.min(atMost, look) : atMost);
      }
    } finally {
      changes.close();
    }
  }
}

/** A new Run must rebuild file routes or receive the person's files as input. */
export function continuationRequired(request: Request): HeldRunStopReason | undefined {
  const { command } = request;
  if (
    request.status === "fulfilled" &&
    command?.type === "access.set" &&
    isRecord(command.command.change) &&
    command.command.change.kind === "files" &&
    command.command.change.rule === "allow" &&
    command.outcome?.status === "done"
  )
    return "device-access";
  return answerAttachments(request).length ? "answer-files" : undefined;
}

function ended(): OpensteerError {
  return new OpensteerError({ code: "forbidden", message: "The Request's execution has ended" });
}

function outcomeRecord(
  tool: string,
  pending: Record<string, unknown>,
  outcome: {
    readonly request: Request;
    readonly text: string;
    readonly loginRef?: string;
    readonly publicCard?: { readonly brand: string; readonly lastFour: string };
  },
  choice: NonNullable<ReturnType<typeof approvedProfile>>,
): Record<string, unknown> {
  const { request, loginRef } = outcome;
  if (tool === "ask_person") return questionResult(request, pending.replayed === true);
  if (request.command?.type === "plugins.account.link" && tool === "access_request")
    return {
      ...pluginAccountResult(request),
      ...(typeof pending.pluginId === "string" ? { pluginId: pending.pluginId } : {}),
    };
  if (request.command && tool === "opensteer_command") {
    const result = commandReceipt(request);
    if (result) {
      const { waitingFor: _waitingFor, onPending: _onPending, next: _next, ...receipt } = pending;
      return { ...receipt, ...result };
    }
  }
  const response =
    request.payload.kind === "browser.password-sign-in" && request.status === "fulfilled"
      ? PasswordSignInRequestResponseSchema.parse(
          request.response.kind === "external" ? request.response.value : undefined,
        )
      : undefined;
  if (tool === "saved_login_request" && request.payload.kind === "browser.password-sign-in") {
    if (response?.outcome === "authorized" && loginRef)
      return savedLoginAgentResult(
        { status: "ready", site: request.payload.site, loginRef, account: response.account },
        request,
      );
    return savedLoginAgentResult(savedLoginRequestResult(request), request);
  }
  if (tool === "chrome_cookies_request" && request.payload.kind === "browser.sign-in")
    return chromeCookiesAgentResult(chromeCookiesResult(request, false), request);
  if (tool === "card_request" && request.payload.kind === "browser.password-sign-in") {
    const site = request.payload.site;
    if (response?.outcome === "authorized" && loginRef && outcome.publicCard)
      return cardAgentResult(
        { status: "ready", site, cardRef: loginRef, ...outcome.publicCard },
        request,
      );
    if (
      response?.outcome === "expired" ||
      response?.outcome === "interrupted" ||
      response?.outcome === "session-closed"
    )
      return cardAgentResult({ status: "unavailable", site, reason: response.outcome }, request);
    return cardAgentResult(
      {
        status: request.status === "declined" ? "declined" : "unavailable",
        site,
        reason: "interrupted",
      },
      request,
    );
  }
  const record: Record<string, unknown> = {
    ...pending,
    ...choice,
    ...requestResult(request, outcome.text),
  };
  // A retry can see the approval before the command finishes. Discard that
  // interim status, preserving any final receipt already scoped to this caller.
  if (request.command && isRecord(record.outcome) && record.outcome.status === "running")
    delete record.outcome;
  return record;
}
