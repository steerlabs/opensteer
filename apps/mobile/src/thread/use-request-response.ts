import { usePopUps } from "../ui/pop-up.js";
import { useAnswerDelay } from "@opensteer/client/react";
import { useScreenShowing } from "./screen-showing.js";
import { chromeSkipWords, requestDecision, type ReviewedRequest } from "@opensteer/client/host";
import type { CardChoice } from "@opensteer/protocol";
import {
  browserSiteLabel,
  browserSignInProblemMessage,
  mutationIdempotencyKey,
  requestStillPending,
  type HostClient,
  type PasswordSignInAccount,
  type SurfaceModel,
} from "@opensteer/client/host";
import { requestOptionDeclines, type RequestResponse } from "@opensteer/core";
import type { BrowserSignInDecision } from "@opensteer/protocol/browser-sources";
import * as Haptics from "expo-haptics";
import { useEffect, useRef } from "react";
import { AccessibilityInfo } from "react-native";
import type { ActionLineValue } from "../ui/action-line.js";
import { authorizeAiSharing, useAiSharing } from "../ui/ai-sharing.js";
import { actionLine, notDone, useScreenAction } from "../ui/client-feedback.js";
import { nextRequestSubmission } from "./request-form-model.js";
import { updateRequestSession, useRequestSession, type RequestSession } from "./request-session.js";
import type { ThreadMutationGate } from "./thread-mutation-gate.js";

const answerSpec = {
  label: "send your answer",
  done: "sent",
  happened: "your answer was sent",
} as const;

/** Words this client wrote itself for why an answer stopped, as a line under the answers. */
export function requestStopLine(text: string): ActionLineValue {
  return { key: `stop:${text}`, text, tone: "danger", haptic: "error" };
}

export interface RequestResponder {
  readonly delay: ReturnType<typeof useAnswerDelay>;
  /** The Host took an answer this client sent by its own command. */
  readonly admitted: () => void;
  readonly session: RequestSession;
  /**
   * Choices and forms: a retry is only ever the response just chosen. `onSent`
   * runs once the Host admitted it.
   */
  readonly submit: (
    response: RequestResponse,
    busyId: string,
    onSent?: () => void,
  ) => Promise<void>;
  readonly respondSignIn: (decision: BrowserSignInDecision, busyId: string) => Promise<void>;
  readonly respondPassword: (approval?: {
    readonly account: PasswordSignInAccount | CardChoice;
    readonly remember: boolean;
  }) => Promise<void>;
  /** A step this client takes itself before the Host hears, under the same claim. */
  readonly attempt: (
    busyId: string,
    options: { readonly shareWithAi: boolean },
    act: (reviewed: ReviewedRequest) => Promise<void>,
  ) => Promise<void>;
}

/**
 * Sends a Request's answers from whichever surface holds it.
 *
 * A successful dispatch only means the Host admitted the answer; the Runner may
 * still fail to take it and leave the same Request pending. So nothing here
 * records "answered": the Request leaving the snapshot is what removes it.
 */
export function useRequestResponse(input: {
  readonly canRespond: boolean;
  /** Rechecks the Thread's own state at the tap boundary, before dispatch. */
  readonly canStartResponse: () => boolean;
  readonly gate: ThreadMutationGate;
  readonly hostClient: HostClient;
  /** The Host admitted the answer, so a sheet showing it can go. */
  readonly onAdmitted?: () => void;
  readonly surface: SurfaceModel;
}): RequestResponder {
  // `canRespond` never locks answers: a tap while unreachable is answered "Not sent".
  const { canStartResponse, gate, hostClient, onAdmitted, surface } = input;
  const { request } = surface;
  const { deploymentId, user } = hostClient.getSnapshot();
  const session = useRequestSession(request, deploymentId, user?.id ?? null);
  const delay = useAnswerDelay(request, useScreenShowing(), String(session.questionIndex));
  const aiSharing = useAiSharing();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const revision = request.reviewedRevision;
  const currentRevision = useRef(revision);
  currentRevision.current = revision;
  const answerable = surface.denied === null && request.status === "pending";
  const stillAnswerable = useRef(answerable);
  stillAnswerable.current = answerable;

  const admitted = (): void => {
    if (mounted.current) onAdmitted?.();
  };

  // One answer per Request on this phone, whichever surface sent it.
  const answering = useScreenAction<() => Promise<void>, void>(
    hostClient,
    `request-answer:${request.id}`,
    { ...answerSpec, execute: (act) => act() },
  );
  const fail = (line: ActionLineValue): void => {
    updateRequestSession(session, { failure: line });
  };
  // The last answer tried, so a check that finds it untaken can offer it again.
  const last = useRef<(() => Promise<void>) | null>(null);
  // A lost answer is settled by the Request: once it is no longer waiting the
  // card goes by itself; while it waits it was not taken, and trying again
  // reuses its key.
  const check = (): void => {
    void requestStillPending(hostClient, request).then(
      (pending) => {
        const again = last.current;
        const untaken = notDone(answerSpec.done);
        updateRequestSession(session, {
          failure: pending
            ? actionLine(
                { outcome: untaken, issue: "issue" in untaken ? untaken.issue : null },
                { retry: again ? () => void again() : undefined },
                request.id,
              )
            : null,
        });
      },
      () => undefined,
    );
  };

  const attempt: RequestResponder["attempt"] = async (busyId, options, act) => {
    const reviewed = delay.read();
    if (!reviewed) return;
    last.current = () => attempt(busyId, options, act);
    if (session.responding || !answerable || !canStartResponse()) return;
    if (options.shareWithAi && !(await authorizeAiSharing(aiSharing, hostClient))) return;
    if (
      !mounted.current ||
      !delay.ready() ||
      session.responding ||
      !stillAnswerable.current ||
      currentRevision.current !== revision ||
      !canStartResponse()
    )
      return;
    const claim = gate.acquire("request");
    if (claim === null) return;
    updateRequestSession(session, { failure: null, pendingId: busyId, responding: true });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    try {
      const outcome = await answering.run(() => act(reviewed));
      if (outcome.kind !== "confirmed") {
        const line = actionLine({ outcome, issue: outcome.issue }, { check }, busyId);
        if (line !== null) fail(line);
      }
    } finally {
      gate.release(claim);
      updateRequestSession(session, { pendingId: null, responding: false });
    }
  };

  const submit: RequestResponder["submit"] = (response, busyId, onSent) => {
    const option =
      response.kind === "choice" && request.presentation.kind === "choice"
        ? request.presentation.options.find(({ id }) => id === response.optionId)
        : undefined;
    const declined =
      (response.kind === "external" && response.value?.["decision"] === "declined") ||
      (option !== undefined && requestOptionDeclines(option));
    return attempt(busyId, { shareWithAi: !declined }, async (reviewed) => {
      const submission = nextRequestSubmission(session.held, response, () =>
        mutationIdempotencyKey(`request:${request.id}`),
      );
      session.held = submission;
      await hostClient.dispatch({
        idempotencyKey: submission.idempotencyKey,
        ...requestDecision(reviewed),
        response: submission.response,
        type: "request.respond",
      });
      if (session.held === submission) session.held = null;
      onSent?.();
      admitted();
    });
  };

  const popUps = usePopUps();
  // A sign-in has its own command: the answer names a Chrome and may need that
  // Chrome to finish, so the Host replies with what happened.
  const respondSignIn: RequestResponder["respondSignIn"] = (decision, busyId) => {
    const { payload } = request;
    if (payload.kind !== "browser.sign-in") return Promise.resolve();
    return attempt(busyId, { shareWithAi: decision.decision === "allow" }, async (reviewed) => {
      const signature = JSON.stringify(decision);
      if (session.heldSignIn?.signature !== signature) {
        session.heldSignIn = {
          key: mutationIdempotencyKey(`browser-sign-in:${request.id}`),
          signature,
        };
      }
      const held = session.heldSignIn;
      const domain = browserSiteLabel(payload.site);
      const result = await hostClient.dispatch({
        decision,
        idempotencyKey: held.key,
        ...requestDecision(reviewed),
        type: "browser.sign-in.respond",
      });
      if (session.heldSignIn === held) session.heldSignIn = null;
      // A sheet closes as soon as the Home takes the answer.
      if (decision.decision === "skip" && result.type === "browser.sign-in.respond") {
        const allowed = session.allowed !== null;
        void hostClient.rpc["browser.sources.get"]({}).then(
          (reply) =>
            popUps.show(request.id, {
              title: chromeSkipWords(
                reply.ok ? reply.data.sites.some((grant) => grant.site === payload.site) : allowed,
              ),
            }),
          () => popUps.show(request.id, { title: chromeSkipWords(allowed) }),
        );
      }
      const outcome = result.type === "browser.sign-in.respond" ? result.outcome : null;
      if (
        outcome === null ||
        outcome.status === "applied" ||
        outcome.problem === "session-closed"
      ) {
        if (outcome !== null && mounted.current) {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          void AccessibilityInfo.announceForAccessibility(
            outcome.status === "applied"
              ? `Signed in to ${domain} with ${outcome.sourceName}.`
              : `Allowed ${domain}.`,
          );
        }
        admitted();
        return;
      }
      if (outcome.problem === "chrome-offline") {
        updateRequestSession(session, { allowed: outcome });
        if (mounted.current) {
          void AccessibilityInfo.announceForAccessibility(
            `Allowed. ${outcome.sourceName ?? "Browser"} isn’t connected. You can sign in another way.`,
          );
        }
        return;
      }
      fail(
        requestStopLine(
          browserSignInProblemMessage(outcome.problem, {
            connectHere: false,
            context: "request",
            site: payload.site,
            sourceName: outcome.sourceName,
          }),
        ),
      );
    });
  };

  // Send only the chosen credential’s ID and revision. The Mac keeps the secret.
  const respondPassword: RequestResponder["respondPassword"] = (approval) => {
    const { payload } = request;
    if (payload.kind !== "browser.password-sign-in") return Promise.resolve();
    const busyId = approval
      ? approval.remember
        ? "password-allow"
        : "password-once"
      : "password-sign-in-decline";
    return attempt(busyId, { shareWithAi: approval !== undefined }, async (reviewed) => {
      // The screen action can start after the request has changed or closed.
      if (!mounted.current || !stillAnswerable.current || currentRevision.current !== revision)
        return;
      session.heldPasswordKey ??= mutationIdempotencyKey(`password-sign-in:${request.id}`);
      const result = await hostClient.dispatch({
        idempotencyKey: session.heldPasswordKey,
        ...requestDecision(reviewed),
        type: "browser.password-sign-in.respond",
        decision: approval
          ? "brand" in approval.account
            ? {
                kind: "approve-card",
                cardId: approval.account.id,
                revision: approval.account.revision,
                permissionVersion: 7,
              }
            : {
                kind: "approve",
                loginId: approval.account.id,
                revision: approval.account.revision,
                remember: approval.remember,
                permissionVersion: 6,
              }
          : { kind: "decline" },
      });
      if (result.type !== "browser.password-sign-in.respond") return;
      updateRequestSession(session, {
        ...(result.message ? { failure: requestStopLine(result.message) } : {}),
        ...(result.status === "pending" ? { heldPasswordKey: null } : {}),
        passwordCard: result.card ?? session.passwordCard,
      });
      if (result.status !== "pending") admitted();
    });
  };

  return { admitted, attempt, delay, respondPassword, respondSignIn, session, submit };
}
