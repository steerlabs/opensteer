import { useWebAnswer } from "./answer-place.js";
import { mutationIdempotencyKey, pausedTaskView, requestDecision } from "@opensteer/client/host";
import { useThreadRow } from "@opensteer/client/react";
import type { Request, RequestSettlement } from "@opensteer/core";
import { useState } from "react";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { outcomeWords, runAction } from "./use-action.js";

type Busy = "check" | "decline";

/**
 * A task whose AI account is signed out. The panel's title says which account;
 * `pausedTaskView` says the one line under it and the ways forward, each one button.
 */
export function PausedTaskAction({
  disabled = false,
  request,
  settlement,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
  /** A `home-auth` settlement: the signed-out account the task could not run on. */
  readonly settlement: RequestSettlement;
}) {
  const { hostClient, openHarnessAuthentication, placements, refreshHarnessCatalog } = useShell();
  const thread = useThreadRow(hostClient, request.originatingThreadId);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const view = pausedTaskView({
    canSignIn: openHarnessAuthentication !== undefined,
    checked,
    placements,
    settlement,
    thread,
  });
  const { checkAgain, signIn } = view;
  const blocked = disabled || busy !== null;

  const delay = useWebAnswer(request);
  async function decline() {
    const reviewed = delay.read();
    if (!reviewed || blocked) return;
    setBusy("decline");
    setError(null);
    const outcome = await runAction(hostClient, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(reviewed),
          response: { kind: "external", value: { decision: "declined" } },
          type: "request.respond",
        }),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusy(null);
  }

  async function check() {
    if (blocked || !checkAgain) return;
    setBusy("check");
    setError(null);
    // A ready account continues the task; one still signed out says so. A check that could not
    // read the account has said why already and proves nothing.
    if (await refreshHarnessCatalog(checkAgain)) setChecked(true);
    setBusy(null);
  }

  return (
    <div className="unified-ask">
      {view.note ? <ActionNote>{view.note}</ActionNote> : null}
      <div {...delay.bind} className="unified-ask__actions">
        <button
          className="btn btn--ghost"
          disabled={blocked}
          onClick={() => void decline()}
          type="button"
        >
          {busy === "decline" ? "Dismissing…" : view.declineLabel}
        </button>
        {checkAgain ? (
          <button className="btn" disabled={blocked} onClick={() => void check()} type="button">
            {busy === "check" ? "Checking…" : "Try again"}
          </button>
        ) : null}
        {signIn ? (
          <button
            className="btn btn--primary"
            disabled={blocked}
            onClick={() =>
              openHarnessAuthentication?.(signIn.placement, { request: signIn.request })
            }
            type="button"
          >
            {signIn.buttonLabel}
          </button>
        ) : null}
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </div>
  );
}
