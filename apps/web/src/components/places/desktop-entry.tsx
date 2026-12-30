import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { cloudComputerWebsite, cloudWords } from "@opensteer/client/computers";
import { useCloudComputer, useCloudComputerDirectory } from "@opensteer/client/react";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  DesktopConnectPrivateDeploymentInputSchema,
  type DesktopConnectPrivateDeploymentInput,
} from "@opensteer/protocol/desktop";
import { useComputerFacts } from "../../desktop/use-computer-facts.js";
import { usePlaceChecks, type DesktopPlaces } from "../../desktop/places-context.js";
import { placeRows, thisComputerLabel, type PlaceRow } from "../../desktop/places.js";
import { useAct } from "../use-action.js";
import { BrandMark } from "../brand.js";
import { accountInitial, SetupFooter, SetupFrame } from "../first-run/setup-frame.js";
import { Icon, type IconName } from "../icon.js";
import { InlineFailure } from "../notice.js";
import { ErrorNotice } from "../onboarding-card.js";
import { desktopFirstScreenWords } from "./desktop-first-screen-words.js";
import { AppUpdateAction } from "../app-update.js";
import { PlaceList, plainStatus } from "./place-list.js";
import { PlaceUpdate } from "./place-update.js";
import { UseMyAccountDialog } from "./main-computer-entry.js";
import { clearLocalDraftsAndSetup } from "./place-account.js";
import { SignInScreen } from "./sign-in-screens.js";
import { cloudComputerAccountFor } from "../cloud-computer-account.js";
import { SetupSteps, usePlaceCloudComputers } from "../settings/sections/cloud-computer.js";

export type ConnectKind = "address";

/**
 * Which question started this computer's Opensteer: "Where should your agents run? › This
 * computer", or the welcome of a build with no account to sign in to.
 */
export type StartedFrom = "on-this-mac" | "other";
export type SetUpHere = (name: string | undefined, from: StartedFrom) => void;

/**
 * The first screen with nothing on this computer yet. Signing in is required, so the account is
 * the only door. A build with no account to sign in to keeps a welcome of its own. Signed in, the
 * account decides what comes next: here, where its agents should run.
 */
export function DesktopWelcome({
  error,
  onConnect,
  onSetUpHere,
  places,
}: {
  readonly error: string | null;
  readonly onConnect: (kind: ConnectKind) => void;
  readonly onSetUpHere: SetUpHere | null;
  readonly places: DesktopPlaces;
}) {
  const { bridge, snapshot } = places;
  const account = snapshot.account;
  const { error: actionError, run: start } = useAct(null);
  usePlaceChecks(bridge, account.status === "signed-in");
  const run = (operation: () => Promise<void>) =>
    void start({ label: "do this", done: "done" }, operation);

  if (account.status === "signed-in") {
    return (
      <DesktopWhere
        key={JSON.stringify([account.issuer, account.subject])}
        error={actionError ?? error}
        onSetUpHere={onSetUpHere}
        places={places}
        run={run}
      />
    );
  }

  // macOS refused Opensteer this Mac's keychain (locked, a login from another computer, a
  // managed Mac): the account can't keep a sign-in, so it reads as unavailable with an error.
  // Saying so, and how to try again, rather than a welcome with Sign in silently gone.
  if (!account.available && account.status === "error") {
    return (
      <SetupFrame
        art={<Icon className="setup-art-icon" name="key" />}
        description="Opensteer keeps your sign-in in this Mac’s keychain, and the keychain isn’t letting it in. Unlock the login keychain in Keychain Access, or log in at the Mac itself instead of from another computer, then try again."
        footer={
          <button
            className="btn btn--primary"
            onClick={() => run(() => bridge.signIn())}
            type="button"
          >
            Try again
          </button>
        }
        stepKey="keychain"
        title={desktopFirstScreenWords.keychainTitle}
      >
        <ErrorNotice message={actionError ?? error} />
      </SetupFrame>
    );
  }

  // A development build with no Opensteer account service. A packaged build always has one (its
  // release manifest requires it), and the Mac app refuses these paths whenever one exists.
  if (!account.available) {
    return (
      <SetupFrame
        art={<BrandMark large />}
        description="Your AI agent, working on your computer."
        footer={
          <button
            className="btn btn--primary"
            disabled={onSetUpHere === null}
            onClick={() => onSetUpHere?.(undefined, "other")}
            type="button"
          >
            Start Opensteer on this computer
          </button>
        }
        stepKey="no-account"
        title={desktopFirstScreenWords.welcomeTitle}
      >
        <ErrorNotice message={actionError ?? error} />
        <p className="setup-frame__note">
          <button className="link-btn" onClick={() => onConnect("address")} type="button">
            {desktopFirstScreenWords.addByAddress}
          </button>
        </p>
      </SetupFrame>
    );
  }

  return <SignInScreen account={account} bridge={bridge} />;
}

/** The price as the plan says it, with its interval set apart: "$20.00", " a month". */
function priceParts(plan: { readonly price: string; readonly line: string }) {
  return plan.line.startsWith(plan.price)
    ? { amount: plan.price, interval: plan.line.slice(plan.price.length) }
    : { amount: plan.line, interval: "" };
}

/**
 * Signed in, and the account has no Opensteer yet: where should its agents run? On this computer
 * (free, while it is awake), chosen already, or on a Cloud Computer at the price checkout sells
 * now, which is never chosen for the person. Once the account has a Cloud Computer, this follows
 * it until it is ready to open, even before this computer has a directory entry for it.
 *
 * A computer runs one Opensteer. When this one keeps another account's, which account should use
 * it comes first: that account (most often the reason, and nothing of this one is here yet), or
 * this one, which moves the other's tasks and files aside. A Cloud Computer keeps both. Nothing
 * else about the other account is shown, not even whose it is.
 */
function DesktopWhere({
  error,
  onSetUpHere,
  places,
  run,
}: {
  readonly error: string | null;
  readonly onSetUpHere: SetUpHere | null;
  readonly places: DesktopPlaces;
  readonly run: (operation: () => Promise<void>) => void;
}) {
  const { bridge, snapshot } = places;
  const account = snapshot.account;
  const [removing, setRemoving] = useState(false);
  const [openFailure, setOpenFailure] = useState<string | null>(null);
  const [choice, setChoice] = useState<"here" | "cloud" | null>(onSetUpHere ? "here" : null);
  const taken = snapshot.mainComputer?.here === "other-account";
  const cloudAccount = useMemo(() => cloudComputerAccountFor(bridge), [bridge]);
  const cloud = useCloudComputer(cloudAccount);
  const portalOrigin = account.portalOrigin ?? null;
  const refresh = cloud.refresh;
  // Back from checkout in the browser: the account's answer is read again.
  useEffect(() => {
    if (!refresh) return;
    const again = () => void refresh();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [refresh]);
  const screen = cloud.screen;
  const readyId =
    screen.kind === "computer" && screen.computer.address ? screen.computer.deploymentId : null;
  const directory = useCloudComputerDirectory(
    bridge,
    account.status === "signed-in" ? account : null,
    readyId && !snapshot.deployments.some(({ id }) => id === readyId) ? readyId : null,
    Boolean(snapshot.directoryFailure),
  );
  useEffect(() => {
    if (readyId && typeof bridge.refreshDirectory !== "function")
      void bridge.checkDeployments().catch(() => undefined);
  }, [bridge, readyId]);

  const openWebsite = (page: "checkout" | "home" | "billing") => {
    if (!portalOrigin) return;
    setOpenFailure(null);
    const open = () => bridge.openExternalUrl({ url: cloudComputerWebsite(portalOrigin, page) });
    const opened = page === "checkout" ? cloud.openCheckout?.(open) : open();
    void opened?.catch(() =>
      setOpenFailure("Your browser couldn’t open the Opensteer website. Try again."),
    );
  };
  const setupUnreadable =
    snapshot.personalSetup?.deploymentId === null &&
    snapshot.personalSetup.state === "repair-required";

  // The choice below exists only for an account known to have no Opensteer. While its list
  // couldn't be read, or what this computer already keeps couldn't be, neither is offered.
  const unread = snapshot.directoryFailure !== null ? "account" : setupUnreadable ? "mac" : null;
  if (unread !== null) {
    return (
      <SetupFrame
        description={
          unread === "account"
            ? "Check your connection, then try again."
            : "Opensteer can’t be set up until it can read what this computer already keeps."
        }
        footer={
          <button
            className="btn btn--primary"
            onClick={() => run(() => bridge.checkDeployments())}
            type="button"
          >
            Try again
          </button>
        }
        progress={{ journey: "start", step: 1 }}
        stepKey={`unread-${unread}`}
        title={
          unread === "account"
            ? "Couldn’t check your account"
            : "Opensteer on this computer couldn’t be loaded"
        }
      >
        <ErrorNotice message={error} />
      </SetupFrame>
    );
  }

  if (screen.kind === "preparing" || screen.kind === "computer") {
    const { computer } = screen;
    const preparing = screen.kind === "preparing";
    const ready = computer.address !== null;
    const busy = cloud.pending !== null;
    const manageBilling = computer.lapse && !computer.given;
    const description = preparing
      ? cloudWords("cloud.preparing.footer")
      : ready
        ? (directory?.detail ?? cloudWords("cloud.ready.notListed"))
        : [computer.status.reason, computer.lapse].filter(Boolean).join(" ");
    return (
      <SetupFrame
        art={<Icon className="setup-art-icon" name="cloud" />}
        description={description}
        footer={
          <>
            {directory ? (
              <button
                className="btn btn--ghost"
                disabled={directory.pending}
                onClick={directory.retry}
                type="button"
              >
                {directory.label}
              </button>
            ) : (
              <button
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => {
                  cloud.dismissFailure?.();
                  setOpenFailure(null);
                  void refresh?.();
                  if (readyId) run(() => bridge.checkDeployments());
                }}
                type="button"
              >
                Check status
              </button>
            )}
            {computer.canResume && (computer.given || !computer.lapse) ? (
              <button
                className="btn btn--primary"
                disabled={busy}
                onClick={() => void cloud.act?.({ action: "resume", id: computer.id })}
                type="button"
              >
                {cloudWords(cloud.pending === "resume" ? "cloud.resuming" : "cloud.resume")}
              </button>
            ) : portalOrigin && (computer.lapse || computer.status.tone === "attention") ? (
              <button
                className="btn btn--primary"
                onClick={() => openWebsite(manageBilling ? "billing" : "home")}
                type="button"
              >
                {cloudWords(manageBilling ? "cloud.plan.manage" : "cloud.account.openWebsite")}
              </button>
            ) : null}
          </>
        }
        progress={{ journey: "start", step: 2 }}
        stepKey={preparing ? "cloud-preparing" : "cloud-computer"}
        title={
          preparing
            ? cloudWords("cloud.preparing.title")
            : ready
              ? cloudWords("cloud.ready.title")
              : computer.status.label
        }
      >
        {preparing && computer.steps ? <SetupSteps steps={computer.steps} /> : null}
        <ErrorNotice message={cloud.actionFailure ?? openFailure ?? error} />
      </SetupFrame>
    );
  }

  const offer = screen.kind === "offer" ? screen : null;
  const openCheckout = () => openWebsite("checkout");

  const lostCheckout = screen.kind === "failed" && cloud.checkoutFollowed;
  if (offer?.waiting || lostCheckout)
    return (
      <SetupFrame
        art={<Icon className="setup-art-icon" name="cloud" />}
        description={
          lostCheckout ? screen.failure.message : cloudWords("cloud.checkoutWaiting.detail")
        }
        footer={
          <>
            {/* A person can always turn back: the watch stops and the choice returns. */}
            <button
              className="btn btn--ghost"
              onClick={() => {
                setOpenFailure(null);
                setChoice(onSetUpHere ? "here" : null);
                cloud.stopFollowingCheckout?.();
              }}
              type="button"
            >
              Choose something else
            </button>
            {lostCheckout ? (
              <button className="btn" onClick={() => void refresh?.()} type="button">
                Try again
              </button>
            ) : (
              <button className="btn" onClick={openCheckout} type="button">
                {cloudWords("cloud.checkoutAgain")}
              </button>
            )}
          </>
        }
        progress={{ journey: "start", step: 1 }}
        stepKey="checkout"
        title={
          lostCheckout ? "Checking your Cloud Computer" : cloudWords("cloud.checkoutWaiting.title")
        }
      >
        <span className="visually-hidden" role="status">
          Waiting for checkout
        </span>
        <ErrorNotice message={openFailure ?? error} />
      </SetupFrame>
    );

  const cloudOnSale = Boolean(offer?.plan && portalOrigin);
  const checkFailure =
    screen.kind === "failed" ? (
      <InlineFailure action={{ label: "Try again", run: () => void refresh?.() }}>
        {screen.failure.message}
      </InlineFailure>
    ) : null;

  if (taken)
    return (
      <SetupFrame
        account="plain"
        description={desktopFirstScreenWords.takenDetail}
        progress={{ journey: "start", step: 1 }}
        stepKey="taken"
        title={desktopFirstScreenWords.takenTitle}
        width="wide"
      >
        <ErrorNotice message={openFailure ?? error} />
        <div className="account-choices">
          <section aria-labelledby="account-choice-other" className="account-choice">
            <div className="account-choice__who">
              <span aria-hidden className="account-choice__avatar account-choice__avatar--other">
                <Icon name="user" />
              </span>
              <span className="account-choice__names">
                <h2 className="account-choice__title" id="account-choice-other">
                  The other account
                </h2>
                <span className="account-choice__state">Paused on this computer</span>
              </span>
            </div>
            <p className="account-choice__body">Its agents pick up where they left off.</p>
            <button
              className="btn"
              onClick={() => run(() => bridge.signOut().then(() => clearLocalDraftsAndSetup(null)))}
              type="button"
            >
              Sign in with it
            </button>
          </section>
          <section
            aria-labelledby="account-choice-yours"
            className="account-choice account-choice--yours"
          >
            <div className="account-choice__who">
              <span aria-hidden className="account-choice__avatar">
                {accountInitial(account.email ?? null)}
              </span>
              <span className="account-choice__names">
                <h2 className="account-choice__title" id="account-choice-yours">
                  Your account
                </h2>
                <span className="account-choice__email">{account.email}</span>
              </span>
            </div>
            <p className="account-choice__body">
              Start fresh here. The other account’s tasks and files move to a folder.
            </p>
            <button className="btn btn--primary" onClick={() => setRemoving(true)} type="button">
              Use my account…
            </button>
          </section>
        </div>
        {checkFailure}
        {cloudOnSale ? (
          <p className="setup-frame__note">
            Want to keep both?{" "}
            <button className="link-btn" onClick={openCheckout} type="button">
              Run yours on a Cloud Computer
            </button>
          </p>
        ) : null}
        {removing ? (
          <UseMyAccountDialog bridge={bridge} onClose={() => setRemoving(false)} />
        ) : null}
      </SetupFrame>
    );

  const here = snapshot.personalSetup?.name ?? thisComputerLabel();
  const price = offer?.plan ? priceParts(offer.plan) : null;
  return (
    <SetupFrame
      description="Your phone and other computers reach them there."
      footer={
        choice === "cloud" ? (
          <button
            className="btn btn--primary"
            disabled={!cloudOnSale}
            onClick={openCheckout}
            type="button"
          >
            Continue to checkout
          </button>
        ) : (
          <button
            className="btn btn--primary"
            disabled={choice === null || onSetUpHere === null}
            onClick={() => onSetUpHere?.(undefined, "on-this-mac")}
            type="button"
          >
            {desktopFirstScreenWords.useThisComputer}
          </button>
        )
      }
      progress={{ journey: "start", step: 1 }}
      stepKey="where"
      title={desktopFirstScreenWords.whereTitle}
      width="wide"
    >
      <ErrorNotice message={openFailure ?? error} />
      <fieldset className="where-choices">
        <legend className="visually-hidden">Where your agents run</legend>
        <WhereChoice
          checked={choice === "here"}
          disabled={onSetUpHere === null}
          facts={[
            ["Cost", <span className="where-choice__price">Free</span>],
            ["Runs", "While this computer is awake"],
            ["Uses", "This computer’s apps and files"],
          ]}
          icon="laptop"
          onChoose={() => setChoice("here")}
          recommended
          subtitle={here}
          title={desktopFirstScreenWords.thisComputer}
        />
        <WhereChoice
          checked={choice === "cloud"}
          disabled={!cloudOnSale}
          facts={[
            [
              "Cost",
              screen.kind === "loading" ? (
                "Checking…"
              ) : screen.kind === "failed" ? (
                "Couldn’t check"
              ) : price ? (
                <span className="where-choice__price">
                  {price.amount}
                  {price.interval ? (
                    <span className="where-choice__interval">{price.interval}</span>
                  ) : null}
                </span>
              ) : (
                cloudWords("cloud.notForSale")
              ),
            ],
            ["Runs", "Always on"],
            ["Uses", "Its own browser"],
          ]}
          icon="cloud"
          onChoose={() => setChoice("cloud")}
          subtitle="Runs in the cloud"
          title="Cloud Computer"
        />
      </fieldset>
      {checkFailure}
    </SetupFrame>
  );
}

/**
 * One answer to "Where should your agents run?": a card that is a radio, so the arrow keys move
 * between them and the choice reads as one of two. What it costs, when it runs and what agents
 * use there are set out the same way on both, so they compare at a glance.
 */
function WhereChoice({
  checked,
  disabled,
  facts,
  icon,
  onChoose,
  recommended = false,
  subtitle,
  title,
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly facts: readonly (readonly [string, ReactNode])[];
  readonly icon: IconName;
  readonly onChoose: () => void;
  readonly recommended?: boolean;
  readonly subtitle: string;
  readonly title: string;
}) {
  return (
    <label className={disabled ? "where-choice where-choice--disabled" : "where-choice"}>
      <input
        checked={checked}
        className="where-choice__input"
        disabled={disabled}
        name="where"
        onChange={onChoose}
        type="radio"
      />
      <span className="where-choice__head">
        <span aria-hidden className="where-choice__icon">
          <Icon name={icon} />
        </span>
        <span className="where-choice__names">
          <span className="where-choice__title">
            {title}
            {recommended ? <span className="where-choice__badge">Recommended</span> : null}
          </span>
          <span className="where-choice__subtitle">{subtitle}</span>
        </span>
        <span aria-hidden className="where-choice__radio" />
      </span>
      <span aria-hidden className="where-choice__rule" />
      <span className="where-choice__facts">
        {facts.map(([label, value]) => (
          <span className="where-choice__fact" key={label}>
            <span className="where-choice__label">{label}</span>
            <span className="where-choice__value">{value}</span>
          </span>
        ))}
      </span>
    </label>
  );
}

/** What the chooser says above itself when the place a person was in can't open. */
export interface ChooserNotice {
  readonly action: {
    readonly label: string;
    readonly quiet?: boolean;
    readonly run: () => Promise<void>;
  } | null;
  readonly body: string | null;
  readonly signIn: boolean;
  readonly title: string;
}

/**
 * The window when no place is open. An account from before one account had one Opensteer may
 * still have two or more that can be opened: only then is there a list to choose from. With one,
 * nothing is left to choose: a place that is ready opens by itself, once, and a person presses
 * Open only to try again after that failed. One that can't open says why and the one move that
 * helps, and one waiting on the account's sign-in asks for it.
 */
export function DesktopChooser({
  error,
  notice = null,
  opensItself: mayOpen,
  places,
}: {
  readonly error: string | null;
  readonly notice?: ChooserNotice | null;
  /**
   * Whether the one place may open by itself: not while something else decides what opens, such
   * as a checkout being followed, nor a place the window was already in. Every place may, unsaid.
   */
  readonly opensItself?: ((deploymentId: string) => boolean) | undefined;
  readonly places: DesktopPlaces;
}) {
  const { bridge, snapshot } = places;
  /** The last place that was opened from here, by itself or by a person: never again by itself. */
  const [opened, setOpened] = useState<string | null>(null);
  usePlaceChecks(bridge, true);
  const facts = useComputerFacts(places.facts, snapshot.deployments);
  const cloud = usePlaceCloudComputers(bridge);
  const rows = placeRows(snapshot, { thisComputer: thisComputerLabel(), facts, cloud });
  const { error: actionError, pending, run: start, say } = useAct(null);
  // A place that is gone takes its wait and its error along, and keeps no other from opening.
  const [tried, setTried] = useState<string | null>(null);
  if (tried !== null && !rows.some(({ id }) => id === tried)) {
    setTried(null);
    say(null);
  }
  const run = (operation: () => Promise<void>, place: string | null = null) => {
    setTried(place);
    void start({ label: "do this", done: "done" }, operation);
  };
  const select = (place: string) => {
    setOpened(place);
    run(() => bridge.select({ deploymentId: DeploymentIdSchema.parse(place) }), place);
  };
  const check = () => run(() => bridge.checkDeployments());
  const account = snapshot.account;
  // One that couldn't be read says it is unavailable, and signing in is how it is read again.
  const canSignIn = account.available || account.status === "error";
  // The place this computer is in opens by what it waits on: the sign-in, or another try.
  const open = (row: PlaceRow) => {
    if (!row.current) {
      select(row.id);
      return;
    }
    const selected = snapshot.deployments.find(({ id }) => id === row.id);
    if (selected?.source === "account" && account.status !== "signed-in") {
      if (canSignIn && account.status !== "authorizing") run(() => bridge.signIn(), row.id);
    } else if (selected?.availableActions.includes("retry")) {
      run(() => bridge.retry(), row.id);
    }
  };
  const signIn =
    !notice?.signIn && canSignIn && account.status !== "signed-in"
      ? {
          label: account.status === "authorizing" ? "Finish signing in in your browser" : "Sign in",
          waiting: account.status === "authorizing",
        }
      : null;
  const signInButton = signIn ? (
    <button
      className="btn btn--primary"
      disabled={pending || signIn.waiting}
      onClick={() => run(() => bridge.signIn())}
      type="button"
    >
      {signIn.label}
    </button>
  ) : null;
  const noticeAction = notice?.action ? (
    <button
      className={notice.action.quiet ? "btn" : "btn btn--primary"}
      disabled={pending}
      onClick={() => run(notice.action!.run)}
      type="button"
    >
      {notice.action.label}
    </button>
  ) : null;

  const only = rows.length === 1 ? rows[0]! : null;
  // An account's place waits on its sign-in before anything else about it can help.
  const waitsOnSignIn =
    only !== null &&
    signInButton !== null &&
    snapshot.deployments.find(({ id }) => id === only.id)?.source === "account";
  // The place the window was already in failed, or was asked for again: that is explained, never
  // reopened. Any other place that can open, opens, while it is ready or still being checked.
  const opensItself =
    only !== null &&
    (mayOpen?.(only.id) ?? true) &&
    notice === null &&
    !only.current &&
    only.opens &&
    !waitsOnSignIn &&
    plainStatus(only.status) &&
    error === null &&
    actionError === null &&
    (opened !== only.id || pending);
  const openNow = opensItself && only.status.status === "ready" && opened !== only.id;
  useEffect(() => {
    if (!openNow || only === null) return;
    select(only.id);
    // Once per place: `opened` keeps it from running again however often this redraws.
  }, [openNow, only?.id]);

  if (rows.length > 1)
    return (
      <SetupFrame
        description={notice?.body}
        footer={noticeAction}
        stepKey="chooser"
        title={notice?.title ?? desktopFirstScreenWords.chooserTitle}
      >
        <ErrorNotice message={actionError ?? error} />
        <div className="place-panel">
          <PlaceList
            busy={pending}
            label={desktopFirstScreenWords.chooserTitle}
            onCheck={() => void bridge.checkDeployments().catch(() => undefined)}
            onOpen={open}
            rows={rows}
          />
          {signIn ? (
            <button
              className="place-panel__action"
              disabled={pending || signIn.waiting}
              onClick={() => run(() => bridge.signIn())}
              type="button"
            >
              <span aria-hidden className="place-row__check" />
              <span aria-hidden className="place-row__mark">
                <Icon name="devices" />
              </span>
              <span className="place-row__text">
                <span className="place-row__name">{signIn.label}</span>
                <span className="place-row__detail">Sign in to open Opensteer</span>
              </span>
            </button>
          ) : null}
        </div>
      </SetupFrame>
    );

  const row = only;
  if (notice || !row)
    return (
      <SetupFrame
        description={notice?.body}
        footer={noticeAction ?? signInButton}
        stepKey="chooser"
        title={notice?.title ?? "Open Opensteer"}
      >
        <ErrorNotice message={actionError ?? error} />
      </SetupFrame>
    );

  const runsOn = row.runsOn ? `Your agents run on ${row.runsOn}.` : undefined;
  if (opensItself)
    return (
      <SetupFrame
        art={<span aria-hidden className="setup-spinner" />}
        description={runsOn}
        stepKey="chooser-opening"
        title="Opening Opensteer…"
      />
    );
  if (waitsOnSignIn)
    return (
      <SetupFrame
        description={runsOn}
        footer={signInButton}
        stepKey="chooser"
        title="Sign in to open Opensteer"
      >
        <ErrorNotice message={actionError ?? error} />
      </SetupFrame>
    );
  const ready = plainStatus(row.status);
  return (
    <SetupFrame
      description={ready ? runsOn : row.status.reason}
      footer={
        <>
          {ready ? null : (
            <button className="btn btn--ghost" disabled={pending} onClick={check} type="button">
              Try again
            </button>
          )}
          {row.opens ? (
            <button
              className="btn btn--primary"
              disabled={pending}
              onClick={() => open(row)}
              type="button"
            >
              {ready ? "Open" : "Open anyway"}
            </button>
          ) : null}
        </>
      }
      stepKey="chooser"
      title={ready ? "Open Opensteer" : "Opensteer isn’t available right now"}
    >
      <ErrorNotice message={actionError ?? error} />
      {row.appNeedsUpdate ? <AppUpdateAction compact /> : null}
      {row.updatable ? (
        <div className="place-row__explain">
          <PlaceUpdate row={row} />
        </div>
      ) : null}
    </SetupFrame>
  );
}

export function DesktopConnect({
  busy: waits,
  error,
  onBack,
  onConnect,
}: {
  readonly busy: boolean;
  readonly error: string | null;
  readonly kind?: ConnectKind;
  readonly onBack: () => void;
  readonly onConnect: (input: DesktopConnectPrivateDeploymentInput) => Promise<void>;
}) {
  const formId = useId();
  const [origin, setOrigin] = useState("");
  // This form's own attempt: left and opened again, it knows nothing of an earlier one.
  const { error: formError, pending, run, say } = useAct(null);
  const busy = waits || pending;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const parsed = DesktopConnectPrivateDeploymentInputSchema.safeParse({
      kind: "address",
      origin: origin.trim(),
    });
    if (!parsed.success) {
      // A validator's issue is never drawn as it is: the form says what to enter.
      say("Enter a valid Opensteer address.");
      return;
    }
    void run({ label: "connect this" }, () => onConnect(parsed.data));
  }
  return (
    <SetupFrame
      description="The address of an Opensteer you run on a computer of your own."
      footer={
        <SetupFooter
          action={
            <button className="btn btn--primary" disabled={busy} form={formId} type="submit">
              {busy ? "Verifying…" : "Connect"}
            </button>
          }
          onBack={onBack}
        />
      }
      stepKey="address"
      title={desktopFirstScreenWords.addByAddress}
    >
      <form className="desktop-entry__form" id={formId} onSubmit={submit}>
        <label className="field" htmlFor="desktop-connect-origin">
          <span className="field__label">Opensteer address</span>
          <input
            autoCapitalize="none"
            autoComplete="url"
            autoFocus
            className="text-input"
            disabled={busy}
            id="desktop-connect-origin"
            inputMode="url"
            onChange={(event) => setOrigin(event.target.value)}
            placeholder="https://home.example.com"
            required
            spellCheck={false}
            type="url"
            value={origin}
          />
        </label>
        <ErrorNotice message={formError ?? error} />
      </form>
    </SetupFrame>
  );
}
