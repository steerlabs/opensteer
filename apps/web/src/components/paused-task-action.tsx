import { mutationIdempotencyKey, pausedTaskView, requestDecision } from "@opensteer/client/host";
import { useThreadRow } from "@opensteer/client/react";
import type { Request, RequestSettlement } from "@opensteer/core";
import { useState } from "react";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { applyThreadExecution, reviewExecutionSwitch } from "./execution-review.js";
import { outcomeWords, runAction } from "./use-action.js";

type Busy = "check" | "decline" | "switch";

/**
 * A task its AI account could not run: signed out, or out of usage. The panel's title says which;
 * `pausedTaskView` says the one line under it and the ways forward, each one button.
 */
export function PausedTaskAction({
  disabled = false,
  request,
  settlement,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
  /** A `home-auth` settlement: the account the task could not run on, and why. */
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
  const { checkAgain, signIn, switchTo } = view;
  const blocked = disabled || busy !== null;

  async function decline() {
    if (blocked) return;
    setBusy("decline");
    setError(null);
    const outcome = await runAction(hostClient, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(request),
          response: { kind: "external", value: { decision: "declined" } },
          type: "request.respond",
        }),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusy(null);
  }

  async function switchAccount() {
    if (blocked || !switchTo || !thread) return;
    setBusy("switch");
    setError(null);
    // The Home continues the task on the new account once the switch lands.
    const outcome = await runAction(hostClient, {
      label: `switch to ${switchTo.accountName}`,
      done: "switched",
      happened: `this task moved to ${switchTo.accountName}`,
      execute: () =>
        applyThreadExecution({
          hostClient,
          recheck: () =>
            reviewExecutionSwitch({
              placements,
              runQueue: [],
              selection: switchTo.selection,
              thread,
            }),
          selection: switchTo.selection,
          threadId: thread.id,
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
      <div className="unified-ask__actions">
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
        {switchTo ? (
          <button
            className="btn btn--primary"
            disabled={blocked}
            onClick={() => void switchAccount()}
            type="button"
          >
            {busy === "switch"
              ? `Switching to ${switchTo.accountName}…`
              : `Switch to ${switchTo.accountName}`}
          </button>
        ) : null}
        {checkAgain ? (
          <button className="btn" disabled={blocked} onClick={() => void check()} type="button">
            {busy === "check" ? "Checking…" : "Check again"}
          </button>
        ) : null}
        <button
          className="btn btn--ghost"
          disabled={blocked}
          onClick={() => void decline()}
          type="button"
        >
          {busy === "decline" && view.declineLabel === "Dismiss"
            ? "Dismissing…"
            : view.declineLabel}
        </button>
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </div>
  );
}
