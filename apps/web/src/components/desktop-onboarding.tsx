import { useEffect, useState, type CSSProperties } from "react";
import type {
  DesktopDeploymentSummary,
  DesktopPersonalDeploymentStatus,
  DesktopPersonalDeploymentStep,
} from "@opensteer/protocol/desktop";
import { AppUpdateAction, useAppUpdate } from "./app-update.js";
import { Icon } from "./icon.js";
import { SetupFooter, SetupFrame } from "./first-run/setup-frame.js";
import { SetupList, SetupRow, SetupStatus } from "./first-run/setup-list.js";
import { ErrorNotice } from "./onboarding-card.js";
import { desktopFirstScreenWords } from "./places/desktop-first-screen-words.js";

/** The words for each step, in the order the supervisor runs them. */
const personalSteps: ReadonlyArray<{
  readonly label: string;
  readonly step: DesktopPersonalDeploymentStep;
}> = [
  { label: "Checking this computer", step: "checking-computer" },
  { label: "Preparing your private database", step: "preparing-database" },
  { label: "Starting Opensteer", step: "starting-host" },
  { label: "Upgrading your private database", step: "upgrading-database" },
  { label: "Connecting this computer", step: "connecting-computer" },
  { label: "Starting local agents", step: "starting-local-agents" },
  { label: "Preparing your agent’s home folder", step: "preparing-agent-home" },
  { label: "Opening Opensteer", step: "ready" },
];

/** Longer than a start takes on a computer that has time for it, the first setup included. */
const overdueStartMs = 30_000;

/** Whether a start has gone on for long enough to say so. It changes only words. */
function useOverdue(starting: boolean): boolean {
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (!starting) return;
    const timer = setTimeout(() => setOverdue(true), overdueStartMs);
    return () => {
      clearTimeout(timer);
      setOverdue(false);
    };
  }, [starting]);
  return starting && overdue;
}

export function DesktopPersonalLoadFailure({
  accountAvailable,
  detail,
  onAccount,
  onAddDeployment,
}: {
  readonly accountAvailable: boolean;
  readonly detail: string;
  readonly onAccount: () => void;
  /**
   * Opens the one by-address form, the same one Welcome links to. Absent where Opensteer is
   * opened only through the account.
   */
  readonly onAddDeployment?: (() => void) | undefined;
}) {
  return (
    <SetupFrame
      description="Opensteer won’t set this computer up again until its existing setup can be read."
      footer={
        accountAvailable ? (
          <button className="btn btn--primary" onClick={onAccount} type="button">
            Sign in to use another computer
          </button>
        ) : null
      }
      stepKey="load-failure"
      title="Opensteer on this computer couldn’t be loaded"
    >
      <ErrorNotice message={detail} />
      {onAddDeployment ? (
        <p className="setup-frame__note">
          <button className="link-btn" onClick={onAddDeployment} type="button">
            {desktopFirstScreenWords.addByAddress}
          </button>
        </p>
      ) : null}
    </SetupFrame>
  );
}

export function DesktopVerifiedDeployment({
  authorizing,
  deployment,
  error,
  onBack,
  onContinue,
}: {
  readonly authorizing: boolean;
  readonly deployment: DesktopDeploymentSummary;
  readonly error: string | null;
  readonly onBack: () => void;
  readonly onContinue: () => void;
}) {
  return (
    <SetupFrame
      description={
        authorizing
          ? "Finish signing in in your browser. This window continues by itself."
          : "Opensteer checked that this is the computer it says it is. Continue with the sign-in its owner set up."
      }
      footer={
        <SetupFooter
          action={
            // The browser tab can die without anything reaching this window — closed, refused
            // by the Host, never opened at all — so the wait is never the only thing on offer.
            <button
              className={authorizing ? "btn" : "btn btn--primary"}
              onClick={onContinue}
              type="button"
            >
              {authorizing
                ? "Open the sign-in page again"
                : error
                  ? "Try sign-in again"
                  : "Continue to sign in"}
            </button>
          }
          onBack={onBack}
        />
      }
      stepKey={authorizing ? "verified-authorizing" : "verified"}
      title={deployment.name}
    >
      <dl className="desktop-verified-identity">
        <div>
          <dt>Verified address</dt>
          <dd>{deployment.canonicalOrigin}</dd>
        </div>
      </dl>
      {/* The identifier proves nothing to a reader and means everything to a
          support transcript, so it stays one disclosure away. */}
      <details className="desktop-verified-diagnostics">
        <summary>Diagnostics</summary>
        <dl className="desktop-verified-identity">
          <div>
            <dt>Identifier</dt>
            <dd>{deployment.id}</dd>
          </div>
        </dl>
      </details>
      <ErrorNotice message={error} />
    </SetupFrame>
  );
}

export function DesktopPersonalSetup({
  actionError,
  computerName,
  firstRun = false,
  onBack,
  onRetry,
  requestPending = false,
  status,
}: {
  readonly actionError: string | null;
  /** What this computer is called, so the row keeps its name once the app opens. */
  readonly computerName: string;
  /** This window asked to set this computer up, rather than reopening it. */
  readonly firstRun?: boolean;
  readonly onBack?: (() => void) | undefined;
  readonly onRetry: () => void;
  readonly requestPending?: boolean;
  readonly status: DesktopPersonalDeploymentStatus;
}) {
  const error = actionError ?? status.issue?.detail ?? null;
  const failed =
    status.state === "degraded" ||
    status.state === "repair-required" ||
    status.state === "update-required" ||
    error !== null;
  const stepIndex = personalStepIndex(status.step);
  const stopped = status.state === "stopped" && !requestPending;
  const canRetry = status.canStart;
  const needsUpdate = status.state === "update-required";
  const appUpdate = useAppUpdate({ active: needsUpdate, desktopOnly: true });
  // An upgrade of the database says so itself, and takes as long as there is data.
  const overdue = useOverdue(
    !failed && !stopped && status.state !== "stopping" && status.step !== "upgrading-database",
  );
  const title =
    status.state === "update-required"
      ? "Opensteer needs an update"
      : status.state === "stopping"
        ? "Stopping this computer"
        : firstRun
          ? "Setting up Opensteer"
          : "Starting Opensteer";
  return (
    <SetupFrame
      description={
        failed || stopped ? null : `${personalSteps[stepIndex]?.label ?? "Getting ready"}…`
      }
      progress={firstRun ? { journey: "start", step: 2 } : null}
      footer={
        failed ? (
          <SetupFooter
            action={
              status.state === "update-required" ? (
                <AppUpdateAction showDetail={false} />
              ) : canRetry ? (
                <button className="btn btn--primary" onClick={onRetry} type="button">
                  Try again
                </button>
              ) : null
            }
            onBack={onBack}
          />
        ) : stopped ? (
          <SetupFooter
            action={
              <button className="btn btn--primary" onClick={onRetry} type="button">
                Start Opensteer
              </button>
            }
          />
        ) : null
      }
      title={title}
    >
      <SetupList label="This computer">
        <SetupRow
          detail={
            failed ? (
              <span role="alert">{error ?? "Local setup could not be completed."}</span>
            ) : stopped ? null : (
              <span
                aria-hidden
                className="setup-meter"
                style={
                  { "--setup-meter": `${(stepIndex + 1) / personalSteps.length}` } as CSSProperties
                }
              />
            )
          }
          icon={<Icon name="laptop" />}
          title={computerName}
          tone={failed ? "attention" : "idle"}
          trailing={failed || stopped ? null : <SetupStatus label="Starting" state="working" />}
        />
      </SetupList>
      {overdue ? (
        <p className="setup-frame__note" role="status">
          This is taking longer than usual. This computer may be busy.
        </p>
      ) : null}
      {failed && !canRetry ? (
        <p className="setup-frame__note">
          {needsUpdate && appUpdate.detail
            ? appUpdate.detail
            : "Update or repair Opensteer, then reopen the app to continue this setup safely."}
        </p>
      ) : null}
    </SetupFrame>
  );
}

export function DesktopLoadingScreen({
  error = null,
  onCancel = null,
  pending = false,
}: {
  readonly error?: string | null;
  readonly onCancel?: (() => void) | null;
  readonly pending?: boolean;
} = {}) {
  return (
    <SetupFrame
      account={false}
      art={error ? undefined : <span aria-hidden className="setup-spinner" />}
      footer={
        onCancel ? (
          <button className="btn" disabled={pending} onClick={onCancel} type="button">
            {pending ? "Cancelling…" : "Back"}
          </button>
        ) : null
      }
      stepKey={error ? "loading-failed" : "loading"}
      title={error ? "Opensteer couldn’t open" : "Opening Opensteer…"}
    >
      <ErrorNotice message={error} />
    </SetupFrame>
  );
}

export function personalStepIndex(step: DesktopPersonalDeploymentStep | null): number {
  if (step === null) return 0;
  const index = personalSteps.findIndex((candidate) => candidate.step === step);
  return index < 0 ? 0 : index;
}
