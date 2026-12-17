import { createContext, use, type ReactNode } from "react";
import { BrandMark } from "../brand.js";
import { Icon } from "../icon.js";

/**
 * The walks a person takes before the workspace, each a few named steps. Starting: sign in, choose
 * where the agents run, set that computer up. Joining: sign in, add this computer to the agents
 * that already run on another one.
 */
export const setupJourneys = {
  start: ["Sign in", "Choose where", "Set up"],
  join: ["Sign in", "Add this computer"],
} as const;

export type SetupJourney = keyof typeof setupJourneys;

/** Where a screen stands in its walk: which one, and the index of the step on screen. */
export interface SetupProgress {
  readonly journey: SetupJourney;
  readonly step: number;
}

/** The account signed in, as every setup screen shows it at its foot. */
export interface SetupAccount {
  readonly email: string;
  /** Switch account: the same sign-out every other way out asks, then the welcome. */
  readonly onSwitch: (() => void) | null;
  /** In a browser, the Account's own page on the Opensteer website. */
  readonly accountHref?: string | null;
}

const SetupAccountContext = createContext<SetupAccount | null>(null);

/** The account every setup screen below shows at its foot; null while none is signed in. */
export const SetupAccountProvider = SetupAccountContext.Provider;

/**
 * Every screen before the workspace, and setup's steps inside it: the brand and the walk's steps
 * along the top, one column with a title, one sentence and the screen's own content, and a foot
 * with the account on the left and the screen's moves on the right. Each screen fills the same
 * frame, so moving from one to the next changes only what it says.
 */
export function SetupFrame({
  account = true,
  art,
  children,
  description,
  footer,
  progress,
  stepKey,
  title,
  titleId,
  width = "narrow",
}: {
  /** Whether the foot shows the account signed in; `plain` shows it without Switch account. */
  readonly account?: boolean | "plain";
  /** A picture above the title: the brand, a computer, the browser it waits on. */
  readonly art?: ReactNode;
  readonly children?: ReactNode;
  readonly description?: ReactNode;
  /** The screen's moves, at the right of the foot. */
  readonly footer?: ReactNode;
  /** The walk this screen is a step of; omitted, the top shows only the brand. */
  readonly progress?: SetupProgress | null;
  /** Changes when the step does, so its content enters fresh. */
  readonly stepKey?: string;
  readonly title: ReactNode;
  readonly titleId?: string;
  /** `wide` for a screen that sets things side by side: choices, lists beside a panel. */
  readonly width?: "narrow" | "wide";
}) {
  const signedIn = use(SetupAccountContext);
  const shown = account === false ? null : signedIn;
  return (
    <main className={width === "wide" ? "setup-frame setup-frame--wide" : "setup-frame"}>
      <div className="setup-frame__bar">
        <span className="setup-frame__brand">
          <BrandMark />
          <span className="setup-frame__brand-word">Opensteer</span>
        </span>
        {progress ? <SetupSteps progress={progress} /> : null}
      </div>
      <div className="setup-frame__body">
        <div className="setup-frame__column" key={stepKey}>
          {art ? (
            <div aria-hidden className="setup-frame__art">
              {art}
            </div>
          ) : null}
          <header className="setup-frame__head">
            <h1 aria-live="polite" className="setup-frame__title" id={titleId} tabIndex={-1}>
              {title}
            </h1>
            {description ? <p className="setup-frame__description">{description}</p> : null}
          </header>
          {children}
        </div>
      </div>
      {shown || footer ? (
        <footer className="setup-frame__foot">
          {shown ? (
            <SetupIdentity account={shown} switchable={account === true} />
          ) : (
            <span className="setup-frame__identity" />
          )}
          {footer ? <div className="setup-frame__actions">{footer}</div> : null}
        </footer>
      ) : null}
    </main>
  );
}

function SetupSteps({ progress }: { readonly progress: SetupProgress }) {
  const steps = setupJourneys[progress.journey];
  return (
    <ol aria-label="Setup steps" className="setup-steps-bar">
      {steps.map((label, index) => {
        const state = index < progress.step ? "done" : index === progress.step ? "now" : "next";
        return (
          <li
            aria-current={state === "now" ? "step" : undefined}
            className={`setup-step setup-step--${state}`}
            key={label}
          >
            <span aria-hidden className="setup-step__mark">
              {state === "done" ? <Icon name="check" /> : index + 1}
            </span>
            <span className="setup-step__label">{label}</span>
            {state === "done" ? <span className="visually-hidden">, done</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

function SetupIdentity({
  account,
  switchable,
}: {
  readonly account: SetupAccount;
  readonly switchable: boolean;
}) {
  return (
    <div className="setup-frame__identity">
      <span aria-hidden className="account-avatar">
        {accountInitial(account.email)}
      </span>
      <span className="setup-frame__email">{account.email}</span>
      {switchable && account.onSwitch ? (
        <button className="setup-frame__switch" onClick={account.onSwitch} type="button">
          Switch account
        </button>
      ) : null}
      {account.accountHref ? (
        <a className="setup-frame__switch" href={account.accountHref}>
          Account
        </a>
      ) : null}
    </div>
  );
}

/** The first letter of an address, for its avatar; a dot when there is none. */
export function accountInitial(email: string | null): string {
  const first = [...(email ?? "").trim()][0];
  return first ? first.toLocaleUpperCase() : "·";
}

/** The step's moves: Back and Skip quiet, then the one action the step is for. */
export function SetupFooter({
  action,
  onBack,
  onSkip,
  skipLabel = "Skip",
}: {
  readonly action: ReactNode;
  readonly onBack?: (() => void) | undefined;
  readonly onSkip?: (() => void) | undefined;
  readonly skipLabel?: string;
}) {
  return (
    <>
      {onBack ? (
        <button className="btn btn--ghost" onClick={onBack} type="button">
          Back
        </button>
      ) : null}
      {onSkip ? (
        <button className="btn btn--ghost" onClick={onSkip} type="button">
          {skipLabel}
        </button>
      ) : null}
      {action}
    </>
  );
}
