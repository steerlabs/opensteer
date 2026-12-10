import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { mainComputerWords, moveHereProblemLine } from "@opensteer/client/computers";
import type {
  DeploymentAccessSnapshot,
  DesktopMainComputerStanding,
  DesktopPersonalOldDataState,
} from "@opensteer/protocol/desktop";
import { DeploymentIdSchema } from "@opensteer/core";
import { usePlaceChecks, type DesktopPlaces } from "../../desktop/places-context.js";
import { act, failureWords } from "../use-action.js";
import { Dialog } from "../dialog.js";
import { ErrorNotice, OnboardingCard } from "../onboarding-card.js";
import { WindowLayer } from "../window-layer.js";
import { desktopFirstScreenWords } from "./desktop-first-screen-words.js";
import { addThisMacWish, rememberAddThisMac } from "./add-this-mac.js";

/**
 * The screens the account decides before anything else on this Mac: sign in (it is required),
 * add this Mac to the account's Opensteer on another computer, or a different account's
 * Opensteer on this Mac. Each reads `snapshot.mainComputer`, which desktop main derives once.
 */
export type EntryGate =
  | {
      readonly kind: "sign-in";
      /** `keep-using` when this Mac has its own Opensteer from before accounts. */
      readonly variant: "welcome" | "keep-using";
      readonly offline: boolean;
    }
  | { readonly kind: "other-account" }
  | {
      readonly kind: "add-this-mac";
      /** This Mac has its own Opensteer without an account, which this replaces. */
      readonly replacing: boolean;
    }
  /** Opensteer is moving onto this Mac: a Change aimed here. */
  | { readonly kind: "moving" }
  /** Signed in, and the account's list isn't read yet: nothing to choose from yet. */
  | { readonly kind: "checking" };

/** Which entry screen, if any, stands in front of everything else. */
export function entryGate(snapshot: DeploymentAccessSnapshot): EntryGate | null {
  const main = snapshot.mainComputer;
  const account = snapshot.account;
  // An app that predates the standing, or a build with no account to sign in to.
  if (!main || !account.available) return null;
  if (account.status === "signed-in") {
    // A move onto this Mac stands in front of everything, whatever was open before it began.
    if (main.move) return { kind: "moving" };
    if (main.here === "other-account") return { kind: "other-account" };
    if (main.here === "unlinked" && (main.elsewhere || main.startNew))
      return { kind: "add-this-mac", replacing: true };
    if (snapshot.selectedDeploymentId !== null) return null;
    // Already one of its devices (its main computer until Opensteer moved away): never asked again.
    if (main.here === "none" && main.joined === true && !main.startNew) return null;
    if (main.here === "none" && (main.elsewhere || main.startNew))
      return { kind: "add-this-mac", replacing: false };
    if (
      main.here === "none" &&
      !main.accountKnown &&
      snapshot.directoryFailure === null &&
      (snapshot.personalSetup?.deploymentId ?? null) === null &&
      // What this Mac keeps couldn't be read: the list never becomes known, so the next screen
      // says why instead of this one waiting for it.
      snapshot.personalSetup?.state !== "repair-required"
    )
      return { kind: "checking" };
    return null;
  }
  // A sign-in that ended on its own is not a sign-out: the main computer keeps running and
  // keeps its window, with its "Sign in again" mark, and so does a Mac already in an Opensteer.
  if (account.status === "error" && (main.here === "main" || main.here === "unknown")) return null;
  if (account.status === "error" && snapshot.selectedDeploymentId !== null) {
    const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
    if (selected && !selected.onThisComputer) return null;
  }
  return {
    kind: "sign-in",
    offline: !main.online,
    variant:
      main.hereName !== null && main.here !== "main" && main.here !== "parked"
        ? "keep-using"
        : "welcome",
  };
}

function useRun() {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const run = (operation: () => Promise<unknown>, fallback = "That didn’t work. Try again.") => {
    setPending(true);
    setError(null);
    void act(null, { label: "do this", done: "done" }, async () => {
      await operation();
    })
      .catch((reason: unknown) => setError(failureWords(reason) ?? fallback))
      .finally(() => setPending(false));
  };
  return { error, pending, run, setError };
}

/**
 * "Signed in as" above a title. The eyebrow is set in capitals, so the address inside it keeps its
 * own case and breaks anywhere rather than running past a narrow window.
 */
export function SignedInAs({ email }: { readonly email: string }) {
  return (
    <>
      Signed in as <span className="eyebrow__value">{email}</span>
    </>
  );
}

/**
 * The name of the computer the account's Opensteer runs on, when this app already heard it from
 * that Opensteer; null otherwise. Reads what is known and asks nothing new.
 */
function useComputerName(places: DesktopPlaces, deploymentId: string | null): string | null {
  const facts = useSyncExternalStore(places.facts.subscribe, places.facts.getSnapshot);
  return deploymentId ? (facts.get(deploymentId)?.homeName ?? null) : null;
}

/**
 * Sign-in is required on this Mac. One action, which opens the account's sign-in page in the
 * browser (it offers Apple and Google). A Mac with its own Opensteer from before is told plainly
 * that nothing on it is deleted.
 */
export function SignInGate({
  gate,
  places,
}: {
  readonly gate: Extract<EntryGate, { kind: "sign-in" }>;
  readonly places: DesktopPlaces;
}) {
  const { bridge, snapshot } = places;
  const account = snapshot.account;
  const { error, pending, run, setError } = useRun();
  const cancelled = useRef(false);
  const previous = useRef(account.status);
  useEffect(() => {
    const was = previous.current;
    previous.current = account.status;
    if (was !== "authorizing" || account.status === "authorizing") return;
    if (cancelled.current) {
      cancelled.current = false;
      setError("Signing in was cancelled.");
    } else if (account.status === "signed-out") {
      setError("Signing in didn’t finish. Try again.");
    }
  }, [account.status, setError]);
  const reason = error ?? (account.status === "error" ? (account.detail ?? null) : null);

  if (account.status === "authorizing") {
    return (
      <OnboardingCard bare live title={desktopFirstScreenWords.welcomeTitle}>
        <div aria-live="polite" className="place-card" role="status">
          <p className="place-card__title">Finish signing in in your browser</p>
          <p className="place-card__body">This window continues by itself.</p>
          <button
            className="btn btn--small btn--ghost"
            onClick={() => {
              cancelled.current = true;
              run(() => bridge.cancel());
            }}
            type="button"
          >
            Cancel
          </button>
        </div>
      </OnboardingCard>
    );
  }

  if (gate.offline) {
    return (
      <OnboardingCard
        bare
        description="Connect this Mac to the internet, then try again."
        live
        title="Signing in needs the internet"
      >
        <button
          className="btn btn--primary onboarding__primary"
          disabled={pending}
          onClick={() => run(() => bridge.checkDeployments())}
          type="button"
        >
          Try again
        </button>
      </OnboardingCard>
    );
  }

  const keepUsing = gate.variant === "keep-using";
  return (
    <OnboardingCard
      bare
      description={
        keepUsing
          ? "Opensteer now works with your account. Nothing on this Mac is deleted."
          : "Sign in to start. Your browser opens so you can continue with Apple or Google."
      }
      live
      title={keepUsing ? "Sign in to keep using Opensteer" : desktopFirstScreenWords.welcomeTitle}
    >
      <ErrorNotice message={reason} />
      <button
        className="btn btn--primary onboarding__primary"
        disabled={pending}
        onClick={() => run(() => bridge.signIn())}
        type="button"
      >
        {desktopFirstScreenWords.signIn}
      </button>
    </OnboardingCard>
  );
}

/** Signed in, before the account's list says where its Opensteer is. */
export function CheckingAccount() {
  return (
    <OnboardingCard bare live title="Opening Opensteer…">
      <p className="desktop-entry__note" role="status">
        Checking your account.
      </p>
    </OnboardingCard>
  );
}

/**
 * The account already has Opensteer on another computer. This Mac is added to it as a device,
 * with one choice: whether agents may use this Mac. When this Mac has its own Opensteer from
 * before accounts, the screen says first that its tasks and files stay on this Mac's disk,
 * unshown, and that nothing is deleted.
 */
export function AddThisMacScreen({
  places,
  replacing,
}: {
  readonly places: DesktopPlaces;
  readonly replacing: boolean;
}) {
  const { bridge, snapshot } = places;
  const main = snapshot.mainComputer as DesktopMainComputerStanding;
  const startNew = main.startNew ?? null;
  const elsewhere = main.elsewhere ?? {
    deploymentId: startNew?.deploymentId ?? null,
    name: startNew?.computerName ?? "Opensteer",
  };
  const account = snapshot.account;
  const wish = addThisMacWish(account);
  const waiting = wish !== null && wish.deploymentId === elsewhere.deploymentId;
  const [agents, setAgents] = useState(wish?.agents ?? false);
  const { error, pending, run } = useRun();
  const switchId = useId();
  usePlaceChecks(bridge, true);
  const row = elsewhere.deploymentId
    ? snapshot.deployments.find(({ id }) => id === elsewhere.deploymentId)
    : undefined;
  const reachable = row !== undefined && row.statusInfo.status !== "offline";
  const target = elsewhere.deploymentId;
  // The account's Opensteer is named after a person; what runs it is a computer. Say the
  // computer's name when it is known, and otherwise say "another computer", never the Opensteer.
  const computer = useComputerName(places, target);

  // Added while its computer was asleep or away: it opens by itself once that computer answers.
  const opening = useRef(false);
  useEffect(() => {
    if (!waiting || !reachable || !target || opening.current) return;
    if (snapshot.selectedDeploymentId === target) return;
    opening.current = true;
    void bridge
      .select({ deploymentId: DeploymentIdSchema.parse(target) })
      .catch(() => undefined)
      .finally(() => {
        opening.current = false;
      });
  }, [bridge, reachable, snapshot.selectedDeploymentId, target, waiting]);

  const add = () => {
    if (!target || !account.issuer || !account.subject) {
      run(() => bridge.checkDeployments());
      return;
    }
    rememberAddThisMac({
      agents,
      deploymentId: target,
      issuer: account.issuer,
      subject: account.subject,
    });
    const deploymentId = DeploymentIdSchema.parse(target);
    run(async () => {
      if (bridge.addThisMac) await bridge.addThisMac({ deploymentId });
      else await bridge.select({ deploymentId });
    });
  };

  const useAnotherAccount = (
    <button
      className="btn btn--ghost onboarding__back"
      disabled={pending}
      onClick={() => run(() => bridge.signOut())}
      type="button"
    >
      Use a different account
    </button>
  );

  if (waiting && !reachable) {
    const away = mainComputerAwayWords(computer, row?.mainComputerSignedOut === true);
    return (
      <OnboardingCard
        bare
        description={`It connects by itself when ${computer ?? "your main computer"} is back.`}
        live
        title="This Mac is added to Opensteer"
      >
        <div aria-live="polite" className="place-card" role="status">
          <p className="place-card__title">{away.title}</p>
          <p className="place-card__body">{away.detail}</p>
          <button
            className="btn btn--small"
            disabled={pending}
            onClick={() => run(() => bridge.checkDeployments())}
            type="button"
          >
            Check again
          </button>
        </div>
        <ErrorNotice message={error} />
      </OnboardingCard>
    );
  }

  return (
    <OnboardingCard
      bare
      description={
        computer
          ? `Opensteer runs on ${computer}. This Mac becomes one of its devices.`
          : "Your account already has Opensteer on another computer. This Mac becomes one of its devices."
      }
      eyebrow={account.email ? <SignedInAs email={account.email} /> : undefined}
      live
      title="Add this Mac to Opensteer"
    >
      {replacing ? (
        <div className="place-card place-card--attention">
          <p className="place-card__title">Nothing on this Mac is deleted</p>
          <p className="place-card__body">
            {main.hereName
              ? `Tasks and files from ${main.hereName} stay on this Mac’s disk, but Opensteer won’t show them anymore.`
              : "Tasks and files from the Opensteer already on this Mac stay on its disk, but Opensteer won’t show them anymore."}
          </p>
        </div>
      ) : null}
      <div className="desktop-entry__setup desktop-entry__switch">
        <div className="desktop-entry__switch-words">
          <label className="desktop-entry__switch-label" htmlFor={switchId}>
            Let agents use this Mac
          </label>
          <span className="desktop-entry__switch-detail" id={`${switchId}-detail`}>
            {agents
              ? "Agents can use this Mac’s browser, apps and files, and run tasks here."
              : "Off: you open Opensteer here, and agents don’t use this Mac."}{" "}
            You can change this later in Devices.
          </span>
        </div>
        <input
          aria-describedby={`${switchId}-detail`}
          checked={agents}
          className="switch"
          disabled={pending}
          id={switchId}
          onChange={(event) => setAgents(event.currentTarget.checked)}
          role="switch"
          type="checkbox"
        />
      </div>
      <ErrorNotice message={error} />
      <button
        className="btn btn--primary onboarding__primary"
        disabled={pending}
        onClick={add}
        type="button"
      >
        {pending ? "Adding…" : "Add this Mac"}
      </button>
      {startNew ? <StartNewHere bridge={bridge} offer={startNew} /> : null}
      {useAnotherAccount}
    </OnboardingCard>
  );
}

/**
 * A different account signed in on a Mac that has someone's Opensteer. Two ways on: erase that
 * Opensteer from this Mac (Start fresh, confirmed first), or sign in as the account it belongs
 * to. Only its owner can export a copy of it first, so erasing says so.
 */
export function OtherAccountScreen({ places }: { readonly places: DesktopPlaces }) {
  const { bridge, snapshot } = places;
  const owner = snapshot.mainComputer?.ownerEmail ?? null;
  const email = snapshot.account.email ?? null;
  const [confirming, setConfirming] = useState(false);
  const { error, pending, run } = useRun();
  // The other account comes first: signing in as it is the safe way on. Erasing is offered,
  // quietly, for someone who means to replace that Opensteer with their own.
  return (
    <OnboardingCard
      bare
      description={
        owner ? (
          <>
            It belongs to <span className="onboarding__address">{owner}</span>.
          </>
        ) : (
          "It belongs to a different account."
        )
      }
      eyebrow={email ? <SignedInAs email={email} /> : undefined}
      live
      title="This Mac has another account’s Opensteer"
    >
      <ErrorNotice message={error} />
      <button
        className="btn btn--primary onboarding__primary"
        disabled={pending}
        onClick={() =>
          run(async () => {
            await bridge.signOut();
            await bridge.signIn();
          })
        }
        type="button"
      >
        {owner ? (
          <span className="onboarding__address">Sign in as {owner}</span>
        ) : (
          "Sign in with the other account"
        )}
      </button>
      <button
        className="btn btn--ghost onboarding__back onboarding__danger"
        disabled={pending}
        onClick={() => setConfirming(true)}
        type="button"
      >
        Erase from this Mac…
      </button>
      {confirming ? (
        <EraseDialog bridge={bridge} onClose={() => setConfirming(false)} owner={owner} />
      ) : null}
    </OnboardingCard>
  );
}

function EraseDialog({
  bridge,
  onClose,
  owner,
}: {
  readonly bridge: DesktopPlaces["bridge"];
  readonly onClose: () => void;
  readonly owner: string | null;
}) {
  const titleId = useId();
  const [plan, setPlan] = useState<DesktopPersonalOldDataState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const reset = bridge.personalDataReset;
  useEffect(() => {
    let live = true;
    if (!reset?.prepareErase) {
      setError("This version of Opensteer can’t erase it. Update Opensteer, then try again.");
      return;
    }
    reset.prepareErase().then(
      (prepared) => live && setPlan(prepared),
      () => live && setError("Opensteer couldn’t get ready to erase it. Try again."),
    );
    return () => {
      live = false;
      // Closed without erasing: the plan goes with the dialog. An erase under way keeps it.
      void reset.cancelErase?.().catch(() => undefined);
    };
  }, [reset]);
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={working} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--danger"
            disabled={working || plan === null}
            onClick={() => {
              if (!reset) return;
              setWorking(true);
              setError(null);
              // A finished erase restarts the app, so this window never hears back.
              reset.startFresh().then(
                (result) => {
                  // The person cancelled Touch ID: nothing was moved and nothing is said.
                  if (result === "cancelled") setWorking(false);
                },
                () => {
                  setWorking(false);
                  setError("Opensteer couldn’t erase it. Nothing changed. Try again.");
                },
              );
            }}
            type="button"
          >
            {working ? "Erasing…" : "Erase"}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={working ? () => undefined : onClose}
      title={
        <span id={titleId}>
          {owner ? (
            <>
              Erase <span className="onboarding__address">{owner}</span>’s Opensteer from this Mac?
            </>
          ) : (
            "Erase this Opensteer from this Mac?"
          )}
        </span>
      }
    >
      <p>
        Its tasks, files and settings leave Opensteer on this Mac for good. Opensteer moves them
        into a folder on this Mac and never opens them again. To keep a copy, sign in as its owner
        and download it with Export first.
      </p>
      {plan ? (
        <details className="start-fresh__moves">
          <summary>Where they go</summary>
          <ul>
            {plan.entries.map((move) => (
              <li key={move.source}>
                <code>{move.source}</code> → <code>{move.destination}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <ErrorNotice message={error} />
    </Dialog>
  );
}

const timeOfDay = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const dayOf = (iso: string) =>
  new Date(iso).toLocaleDateString([], { month: "long", day: "numeric" });

/**
 * The account's main computer hasn't renewed its lease in time, which an hour asleep or off is
 * enough for. Waking it is the way back, so that is what the card says; starting a new, empty
 * Opensteer here deletes the account's Opensteer for good, so it sits behind a quiet button and is
 * confirmed first. The Account still answers `lease-active` when that computer was heard from
 * after all, and then says when to ask again.
 */
function StartNewHere({
  bridge,
  offer,
}: {
  readonly bridge: DesktopPlaces["bridge"];
  readonly offer: NonNullable<DesktopMainComputerStanding["startNew"]>;
}) {
  const [confirming, setConfirming] = useState(false);
  const cloud = offer.computerKind === "cloud-computer";
  return (
    <>
      <div className="place-card place-card--attention">
        <p className="place-card__title">
          {offer.computerName} was last seen {dayOf(offer.lastSeenAt)}.
        </p>
        <p className="place-card__body">
          {cloud
            ? "If it’s only suspended or restarting, everything comes back once it runs again."
            : `If it’s only asleep or off, open Opensteer on ${offer.computerName} and everything comes back.`}
        </p>
      </div>
      <button
        className="btn btn--ghost onboarding__back onboarding__danger"
        disabled={!bridge.startNewHere}
        onClick={() => setConfirming(true)}
        type="button"
      >
        Start new on this Mac…
      </button>
      {confirming ? (
        <StartNewDialog bridge={bridge} offer={offer} onClose={() => setConfirming(false)} />
      ) : null}
    </>
  );
}

function StartNewDialog({
  bridge,
  offer,
  onClose,
}: {
  readonly bridge: DesktopPlaces["bridge"];
  readonly offer: NonNullable<DesktopMainComputerStanding["startNew"]>;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  const { error, pending, run, setError } = useRun();
  const cloud = offer.computerKind === "cloud-computer";
  const name = cloud ? "your Cloud Computer" : offer.computerName;
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--danger"
            disabled={pending || !bridge.startNewHere}
            onClick={() =>
              run(async () => {
                const result = await bridge.startNewHere!({ deploymentId: offer.deploymentId });
                if (result.outcome === "lease-active")
                  setError(`You can start new at ${timeOfDay(result.leaseEndsAt)}.`);
              })
            }
            type="button"
          >
            {pending ? "Starting…" : "Start new"}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={pending ? () => undefined : onClose}
      title={<span id={titleId}>Start a new, empty Opensteer on this Mac?</span>}
    >
      <p>
        The Opensteer on {name} is deleted from your account. Its tasks, automations and files don’t
        come to this Mac, and it can’t be opened with this account again.
      </p>
      <p>
        {cloud
          ? "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings."
          : `They stay on ${name}’s disk, but Opensteer won’t show them anymore.`}
      </p>
      <p>
        To keep a copy, open Opensteer on {name} and download it with Export first, if you still
        can.
      </p>
      <ErrorNotice message={error} />
    </Dialog>
  );
}

const moveSteps = [
  { step: "fetching", words: mainComputerWords("moveHere.copying") },
  { step: "adopting", words: mainComputerWords("moveHere.settingUp") },
  { step: "starting", words: mainComputerWords("moveHere.starting") },
] as const;

/**
 * Opensteer moving onto this Mac, step by step. It goes on by itself, across a quit or sleep; the
 * screen only says where it is and, when it is stuck on something only the person can do, what.
 */
export function MovingHereScreen({ places }: { readonly places: DesktopPlaces }) {
  const { bridge, snapshot } = places;
  const move = snapshot.mainComputer?.move;
  const { error, pending, run } = useRun();
  if (!move) return <CheckingAccount />;

  const current = moveSteps.findIndex(({ step }) => step === move.step);
  return (
    <OnboardingCard
      bare
      description={mainComputerWords("moveHere.keepOn")}
      live
      title={mainComputerWords("move.title", { target: mainComputerWords("target.thisMac") })}
    >
      <ol className="moving-here__steps" role="list">
        {moveSteps.map(({ step, words }, index) => (
          <li
            aria-current={index === current ? "step" : undefined}
            className={
              index < current
                ? "moving-here__step moving-here__step--done"
                : index === current
                  ? "moving-here__step moving-here__step--now"
                  : "moving-here__step"
            }
            key={step}
          >
            {words}
          </li>
        ))}
      </ol>
      {move.problem === "sign-in" ? (
        <div className="place-card place-card--attention" role="status">
          <p className="place-card__title">{mainComputerWords("moveHere.signIn")}</p>
          <ErrorNotice message={error} />
          <button
            className="btn btn--small"
            disabled={pending}
            onClick={() => run(() => bridge.reauthorize())}
            type="button"
          >
            Sign in again
          </button>
        </div>
      ) : move.problem === "update" ? (
        <p className="desktop-entry__note" role="status">
          {mainComputerWords("moveHere.update")}
        </p>
      ) : move.problem === "download" ? (
        <div className="place-card place-card--attention" role="status">
          <p className="place-card__body">{moveHereProblemLine("download")}</p>
          <ErrorNotice message={error} />
          <button
            className="btn btn--small"
            disabled={pending || !bridge.retryMoveHere}
            onClick={() => run(() => bridge.retryMoveHere!())}
            type="button"
          >
            {mainComputerWords("moveHere.tryAgain")}
          </button>
          <button
            className="btn btn--small btn--ghost"
            disabled={pending || !bridge.cancelMoveHere}
            onClick={() => run(() => bridge.cancelMoveHere!())}
            type="button"
          >
            {mainComputerWords("moveHere.cancel")}
          </button>
        </div>
      ) : move.problem ? (
        <p className="desktop-entry__note" role="status">
          {moveHereProblemLine(move.problem, move.neededBytes ?? null)}
        </p>
      ) : null}
    </OnboardingCard>
  );
}

/** The one sentence about what happened to the main computer, said once until dismissed. */
export function mainComputerNoticeWords(
  notice: NonNullable<DesktopMainComputerStanding["notice"]>,
): string {
  switch (notice.kind) {
    case "moved-away":
      return mainComputerWords("moved.title", {
        target: notice.computerName ?? mainComputerWords("target.unknown"),
      });
    // The `restore-*` kinds come only from an older app; nothing moved onto this Mac.
    case "move-stopped":
    case "restore-stopped":
    case "restore-failed":
    case "restore-blocked":
      return mainComputerWords("notice.moveStopped");
    case "start-new-later":
      return notice.until
        ? `You can start new on this Mac at ${timeOfDay(notice.until)}.`
        : "You can start new on this Mac soon.";
    case "start-new-failed":
      return "Opensteer couldn’t start new on this Mac. Try again.";
  }
}

export function MainComputerNotice({ places }: { readonly places: DesktopPlaces }) {
  const { bridge, snapshot } = places;
  const notice = snapshot.mainComputer?.notice;
  if (!notice || !bridge.dismissMainComputerNotice) return null;
  return (
    <WindowLayer>
      <div className="toast-layer">
        <div className="toast" role="status">
          <span className="toast__message">{mainComputerNoticeWords(notice)}</span>
          <button
            className="toast__action"
            onClick={() => void bridge.dismissMainComputerNotice?.().catch(() => undefined)}
            type="button"
          >
            OK
          </button>
        </div>
      </div>
    </WindowLayer>
  );
}
