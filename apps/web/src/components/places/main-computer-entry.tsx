import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { cantOpenWords, mainComputerWords, moveHereProblemLine } from "@opensteer/client/computers";
import {
  desktopRefusalStands,
  type DeploymentAccessSnapshot,
  type DesktopMainComputerStanding,
} from "@opensteer/protocol/desktop";
import { DeploymentIdSchema } from "@opensteer/core";
import { usePlaceChecks, type DesktopPlaces } from "../../desktop/places-context.js";
import { act, failureStands, failureWords } from "../use-action.js";
import { AwayScreen } from "../away-screen.js";
import { Dialog, DialogFacts } from "../dialog.js";
import { SetupFrame } from "../first-run/setup-frame.js";
import { Icon } from "../icon.js";
import { ErrorNotice } from "../onboarding-card.js";
import { useStandingPopUp } from "../pop-up.js";
import { SignInScreen } from "./sign-in-screens.js";
import { addThisMacWish, forgetAddThisMac, rememberAddThisMac } from "./add-this-mac.js";
import { notUsedHereTitle } from "./desktop-first-screen-words.js";

/**
 * The screens the account decides before anything else on this computer: sign in (it is
 * required), or add this computer to the account's Opensteer on another computer. Each reads
 * `snapshot.mainComputer`, which desktop main derives once. Only the account signed in is ever
 * active here: another account's Opensteer saved on this computer stays stopped and out of sight,
 * so it decides nothing.
 */
export type EntryGate =
  | {
      readonly kind: "sign-in";
      /** `keep-using` when this computer has its own Opensteer from before accounts. */
      readonly variant: "welcome" | "keep-using";
      readonly offline: boolean;
    }
  | {
      readonly kind: "add-this-mac";
      /** This computer has its own Opensteer without an account, which this replaces. */
      readonly replacing: boolean;
    }
  /** Opensteer is moving onto this computer: a Change aimed here. */
  | { readonly kind: "moving" }
  /** This computer is already joining as a device after a move away. */
  | { readonly kind: "handoff"; readonly failed: boolean }
  /** Signed in, and the account's list isn't read yet: nothing to choose from yet. */
  | { readonly kind: "checking" };

/** Which entry screen, if any, stands in front of everything else. */
export function entryGate(snapshot: DeploymentAccessSnapshot): EntryGate | null {
  const main = snapshot.mainComputer;
  const account = snapshot.account;
  // An app that predates the standing, or a build with no account to sign in to.
  if (!main || !account.available) return null;
  if (account.status === "signed-in") {
    // A move onto this computer stands in front of everything, whatever was open before it began.
    if (main.move) return { kind: "moving" };
    if (main.handoff) return { kind: "handoff", failed: main.handoff === "failed" };
    // An account from before one Opensteer each that lists several: the person chooses which in
    // the list first, and this computer joins none of them before that.
    if (main.choose === true) return null;
    if (main.here === "unlinked" && (main.elsewhere || main.startNew))
      return { kind: "add-this-mac", replacing: true };
    if (snapshot.selectedDeploymentId !== null) {
      // The Opensteer that moved away from this computer stays selected here. While the computer it
      // moved to is silent for good, the way on from what this one kept is on that same screen.
      const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
      return main.startNew?.keptFrom &&
        main.startNew.deploymentId === selected?.id &&
        selected.statusInfo.status === "offline"
        ? { kind: "add-this-mac", replacing: false }
        : null;
    }
    // Nothing of this account's runs here: none at all, or another account's, kept for it.
    if (main.here !== "none" && main.here !== "other-account") return null;
    // Already one of its devices (its main computer until Opensteer moved away): never asked again.
    if (main.joined === true && !main.startNew) return null;
    if (main.elsewhere || main.startNew) return { kind: "add-this-mac", replacing: false };
    if (
      !main.accountKnown &&
      snapshot.directoryFailure === null &&
      (snapshot.personalSetup?.deploymentId ?? null) === null &&
      // What this computer keeps couldn't be read: the list never becomes known, so the next
      // screen says why instead of this one waiting for it.
      snapshot.personalSetup?.state !== "repair-required"
    )
      return { kind: "checking" };
    return null;
  }
  // A sign-in that ended on its own is not a sign-out: the main computer keeps running and
  // keeps its window, with its "Sign in again" mark, and so does a computer already in an
  // Opensteer. A Sign out that stopped this computer's Opensteer is one, even when it couldn't
  // be confirmed online.
  if (account.status === "error" && main.here !== "parked") {
    if (main.here === "main" || main.here === "unknown") return null;
    const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
    if (selected && !selected.onThisComputer) return null;
  }
  // Signed out, every computer opens on the same welcome, a main computer Sign out stopped too:
  // what signing in brings is said once the account is known. Only an Opensteer from before
  // accounts is told that signing in keeps it.
  return {
    kind: "sign-in",
    offline: !main.online,
    variant:
      main.hereName !== null && (main.here === "unlinked" || main.here === "unknown")
        ? "keep-using"
        : "welcome",
  };
}

function useRun() {
  const [error, setError] = useState<string | null>(null);
  /** The error is a refusal that would be the same again. */
  const [stands, setStands] = useState(false);
  const [pending, setPending] = useState(false);
  const run = (operation: () => Promise<unknown>, fallback = "That didn’t work. Try again.") => {
    setPending(true);
    setError(null);
    setStands(false);
    void act(null, { label: "do this", done: "done" }, async () => {
      await operation();
    })
      .catch((reason: unknown) => {
        setError(failureWords(reason) ?? fallback);
        setStands(failureStands(reason));
      })
      .finally(() => setPending(false));
  };
  return { error, pending, run, setError, stands };
}

/**
 * The name of the computer the account's Opensteer runs on, when this app already heard it from
 * that Opensteer; null otherwise. Reads what is known and asks nothing new.
 */
export function useComputerName(places: DesktopPlaces, deploymentId: string | null): string | null {
  const facts = useSyncExternalStore(places.facts.subscribe, places.facts.getSnapshot);
  return deploymentId ? (facts.get(deploymentId)?.homeName ?? null) : null;
}

/** Sign-in is required on this computer: the welcome, the browser's wait, or no network. */
export function SignInGate({
  gate,
  places,
}: {
  readonly gate: Extract<EntryGate, { kind: "sign-in" }>;
  readonly places: DesktopPlaces;
}) {
  return (
    <SignInScreen
      account={places.snapshot.account}
      bridge={places.bridge}
      keepUsing={gate.variant === "keep-using"}
      offline={gate.offline}
    />
  );
}

/** Signed in, before the account's list says where its Opensteer is. */
export function CheckingAccount() {
  return (
    <SetupFrame
      art={<span aria-hidden className="setup-spinner" />}
      description="Checking your account."
      stepKey="checking"
      title="Opening Opensteer…"
    />
  );
}

/**
 * Signed in on a computer that isn't where the account's agents run: this computer joins them.
 * The account's Opensteer opens by itself, and there the person chooses what agents may use here
 * and adds it; opening it adds nothing. While that computer can't be reached, this says it is
 * asleep (or signed out) and opens it once it answers.
 *
 * When this computer has its own Opensteer from before accounts, it first says that joining
 * leaves that one stopped here, with nothing deleted, and waits for Continue.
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
  const target = main.elsewhere?.deploymentId ?? startNew?.deploymentId ?? null;
  const account = snapshot.account;
  const wish = addThisMacWish(account);
  // Continue was pressed for this computer's own Opensteer, or there is none to leave stopped.
  const [confirmed, setConfirmed] = useState(
    () => !replacing || (wish !== null && wish.deploymentId === target),
  );
  const { error, pending, run, stands } = useRun();
  // Start new, or going on from what this computer kept, confirmed in the dialog that takes over
  // from "Can't wake it?".
  const [starting, setStarting] = useState<"new" | "kept" | null>(null);
  usePlaceChecks(bridge, true);
  const row = target ? snapshot.deployments.find(({ id }) => id === target) : undefined;
  // What answers now opens; the list's reason only says why one that doesn't can't.
  const reachable = row !== undefined && row.statusInfo.status !== "offline";
  const elsewhere = main.elsewhere?.deploymentId === target ? main.elsewhere : null;
  const kind =
    elsewhere?.kind ?? (startNew?.computerKind === "cloud-computer" ? "cloud" : "computer");
  // The account's Opensteer is named after a person; what runs it is a computer. Say the
  // computer's name when it is known, and otherwise say "your other computer", never the Opensteer.
  const computer = useComputerName(places, target) ?? startNew?.computerName ?? null;

  const open = () => {
    if (!target || !account.issuer || !account.subject) {
      run(() => bridge.checkDeployments());
      return;
    }
    rememberAddThisMac({ deploymentId: target, issuer: account.issuer, subject: account.subject });
    const deploymentId = DeploymentIdSchema.parse(target);
    run(async () => {
      try {
        if (bridge.addThisMac) await bridge.addThisMac({ deploymentId });
        else await bridge.select({ deploymentId });
      } catch (reason) {
        // It can't be used here, so nothing waits for it to answer.
        if (desktopRefusalStands(reason)) forgetAddThisMac();
        throw reason;
      }
    });
  };
  // Opens by itself once that computer answers, and once only: a failure waits for Try again.
  const opened = useRef(false);
  useEffect(() => {
    if (!reachable) opened.current = false;
    if (!confirmed || !reachable || !target || opened.current) return;
    if (snapshot.selectedDeploymentId === target) return;
    opened.current = true;
    open();
  });

  if (confirmed && !reachable && target) {
    const away = cantOpenWords(computer, {
      cantOpen: elsewhere?.cantOpen,
      cloudReason: elsewhere?.cloudReason,
      kind,
      signedOut: row?.mainComputerSignedOut,
    });
    // The help every app shows for this case: how to wake a computer that sleeps, in a dialog as
    // the desktop app asks it; anything else says what does help, in place.
    return (
      <>
        <AwayScreen
          detail={away.detail}
          help={
            startNew
              ? (closeHelp) => (
                  <StartNewHere
                    disabled={!bridge.startNewHere}
                    keptFrom={startNew.keptFrom}
                    onChoose={(choice) => {
                      closeHelp();
                      setStarting(choice);
                    }}
                  />
                )
              : null
          }
          helpIn={away.case === "asleep" ? "dialog" : "place"}
          home={kind}
          lastSeenAt={startNew ? Date.parse(startNew.lastSeenAt) : null}
          onRetry={() => run(() => bridge.checkDeployments())}
          progress={main.joined === true ? null : { journey: "join", step: 1 }}
          retrying={pending}
          signedOut={away.case === "paused"}
          tips={away.help}
          title={away.title}
        />
        {starting === "new" && startNew ? (
          <StartNewDialog bridge={bridge} offer={startNew} onClose={() => setStarting(null)} />
        ) : null}
        {starting === "kept" && startNew?.keptFrom ? (
          <GoOnHereDialog bridge={bridge} offer={startNew} onClose={() => setStarting(null)} />
        ) : null}
      </>
    );
  }

  if (confirmed)
    return (
      <SetupFrame
        art={error ? undefined : <span aria-hidden className="setup-spinner" />}
        description={
          error ??
          (computer ? `Your agents run on ${computer}.` : "Your agents run on your other computer.")
        }
        footer={
          !error ? null : !stands ? (
            <button className="btn btn--primary" disabled={pending} onClick={open} type="button">
              Try again
            </button>
          ) : replacing ? (
            <button
              className="btn"
              onClick={() => {
                opened.current = false;
                setConfirmed(false);
              }}
              type="button"
            >
              Back
            </button>
          ) : null
        }
        progress={{ journey: "join", step: 1 }}
        stepKey={stands ? "refused" : error ? "open-failed" : "opening"}
        title={stands ? notUsedHereTitle : error ? "Opensteer couldn’t open" : "Opening Opensteer…"}
      />
    );

  return (
    <SetupFrame
      description={
        computer
          ? `Your agents run on ${computer}. Add this computer to use them here too.`
          : "Your agents run on your other computer. Add this computer to use them here too."
      }
      footer={
        <button className="btn btn--primary" onClick={() => setConfirmed(true)} type="button">
          Continue
        </button>
      }
      progress={{ journey: "join", step: 1 }}
      stepKey="replacing"
      title="Add this computer"
    >
      <ul className="setup-facts">
        <li>
          <Icon name="pause" />
          <span>
            {main.hereName
              ? `${main.hereName}, the Opensteer already on this computer, stops.`
              : "The Opensteer already on this computer stops."}
          </span>
        </li>
        <li>
          <Icon name="folder" />
          <span>Its tasks and files stay on this computer. Nothing is deleted.</span>
        </li>
      </ul>
    </SetupFrame>
  );
}

/**
 * Using this computer for the account signed in, when another account's Opensteer is kept here.
 * Nothing is destroyed: that Opensteer's folders move aside, where its owner can still find them,
 * and Opensteer never opens them again. The app restarts once it is done, with nothing started,
 * and the person sets up theirs.
 */
export function UseMyAccountDialog({
  bridge,
  onClose,
}: {
  readonly bridge: DesktopPlaces["bridge"];
  readonly onClose: () => void;
}) {
  const titleId = useId();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const reset = bridge.personalDataReset;
  useEffect(() => {
    let live = true;
    if (!reset?.prepareErase) {
      setError("Update Opensteer, then try again.");
      return;
    }
    reset.prepareErase().then(
      () => live && setReady(true),
      () => live && setError("Opensteer couldn’t get ready to move them. Try again."),
    );
    return () => {
      live = false;
      // Closed without moving: the plan goes with the dialog. A move under way keeps it.
      void reset.cancelErase?.().catch(() => undefined);
    };
  }, [reset]);
  return (
    <Dialog
      footer={
        <>
          <button
            autoFocus
            className="btn btn--ghost"
            disabled={working}
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={working || !ready}
            onClick={() => {
              if (!reset) return;
              setWorking(true);
              setError(null);
              // A finished move restarts the app, so this window never hears back.
              reset.startFresh().then(
                (result) => {
                  // The person cancelled the confirmation: nothing was moved and nothing is said.
                  if (result === "cancelled") setWorking(false);
                },
                () => {
                  setWorking(false);
                  setError("Opensteer couldn’t move them. Nothing changed. Try again.");
                },
              );
            }}
            type="button"
          >
            {working ? "Moving…" : "Move and restart"}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={working ? () => undefined : onClose}
      question={{ icon: "folder", tone: "accent" }}
      title={<span id={titleId}>Use your account on this computer?</span>}
    >
      <DialogFacts
        facts={[
          {
            icon: "folder",
            text: "The other account’s tasks and files move to a folder here. Nothing is deleted.",
          },
          { icon: "reload", text: "Opensteer restarts, then you set up yours." },
        ]}
      />
      <ErrorNotice message={error} />
    </Dialog>
  );
}

const timeOfDay = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayAndTime = (iso: string) =>
  new Date(iso).toLocaleString([], { dateStyle: "long", timeStyle: "short" });

/**
 * Inside "Can't wake it?" once the account's computer hasn't been heard from for about an hour:
 * starting a new, empty Opensteer here instead. It deletes the account's Opensteer on that
 * computer for good, so it is the last thing offered and is confirmed first. The Account still
 * answers `lease-active` when that computer was heard from after all, and then says when to ask
 * again. When Opensteer once moved away from this computer, what it kept then is offered first.
 */
function StartNewHere({
  disabled,
  keptFrom,
  onChoose,
}: {
  readonly disabled: boolean;
  readonly keptFrom: string | undefined;
  readonly onChoose: (choice: "new" | "kept") => void;
}) {
  return (
    <div className="away-start-new">
      {keptFrom ? (
        <>
          <p>This computer still has your Opensteer as it was on {dayAndTime(keptFrom)}.</p>
          <button
            className="btn btn--small"
            disabled={disabled}
            onClick={() => onChoose("kept")}
            type="button"
          >
            Go on from there…
          </button>
        </>
      ) : null}
      <p>Gone for good? Start a new, empty Opensteer here instead.</p>
      <button
        className="btn btn--small btn--danger"
        disabled={disabled}
        onClick={() => onChoose("new")}
        type="button"
      >
        Start new on this computer…
      </button>
    </div>
  );
}

/** What starting new deletes, asked in place of "Can't wake it?", which it takes over. */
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
          <button
            autoFocus
            className="btn btn--ghost"
            disabled={pending}
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            className="btn btn--destructive"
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
            {pending ? "Starting…" : "Delete and start new"}
          </button>
        </>
      }
      continued
      labelledBy={titleId}
      onClose={pending ? () => undefined : onClose}
      question={{ icon: "trash", tone: "danger" }}
      title={<span id={titleId}>Start a new, empty Opensteer here?</span>}
    >
      <DialogFacts
        facts={[
          {
            danger: true,
            icon: "trash",
            text: `The Opensteer on ${name} is deleted from your account, with its tasks, automations and files.`,
          },
          {
            icon: "download",
            text: `To keep a copy, export it on ${name} first, if you still can.`,
          },
          {
            icon: "folder",
            text: cloud
              ? "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings."
              : `Its files stay on ${name}’s disk, but Opensteer won’t show them anymore.`,
          },
        ]}
      />
      <ErrorNotice message={error} />
    </Dialog>
  );
}

/** What going on from this computer's own older Opensteer brings back, and what it costs. */
function GoOnHereDialog({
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
  const name = offer.computerKind === "cloud-computer" ? "your Cloud Computer" : offer.computerName;
  return (
    <Dialog
      footer={
        <>
          <button
            autoFocus
            className="btn btn--ghost"
            disabled={pending}
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
          <button
            className="btn btn--primary"
            disabled={pending || !bridge.startNewHere}
            onClick={() =>
              run(async () => {
                const result = await bridge.startNewHere!({
                  deploymentId: offer.deploymentId,
                  fromKept: true,
                });
                if (result.outcome === "lease-active")
                  setError(
                    `${name[0]!.toUpperCase()}${name.slice(1)} answered not long ago. You can do this at ${timeOfDay(result.leaseEndsAt)}, an hour after its last answer.`,
                  );
              })
            }
            type="button"
          >
            {pending ? "Starting…" : "Go on here"}
          </button>
        </>
      }
      continued
      labelledBy={titleId}
      onClose={pending ? () => undefined : onClose}
      title={<span id={titleId}>Go on with your Opensteer from this computer?</span>}
    >
      <DialogFacts
        facts={[
          {
            icon: "check",
            text: `Your tasks, messages and automations come back as they were on ${dayAndTime(offer.keptFrom!)}. Your files are the ones on this computer now.`,
          },
          {
            danger: true,
            icon: "trash",
            text: `What happened on ${name} since then is lost.`,
          },
          { icon: "clock", text: "Nothing runs until you press Resume." },
        ]}
      />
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
 * Opensteer moving onto this computer, step by step. It goes on by itself, across a quit or sleep; the
 * screen only says where it is and, when it is stuck on something only the person can do, what.
 */
export function MovingHereScreen({ places }: { readonly places: DesktopPlaces }) {
  const { bridge, snapshot } = places;
  const move = snapshot.mainComputer?.move;
  const { error, pending, run } = useRun();
  if (!move) return <CheckingAccount />;

  const current = moveSteps.findIndex(({ step }) => step === move.step);
  return (
    <SetupFrame
      description={mainComputerWords("moveHere.keepOn")}
      footer={
        move.problem === "sign-in" ? (
          <button
            className="btn btn--primary"
            disabled={pending}
            onClick={() => run(() => bridge.reauthorize())}
            type="button"
          >
            Sign in again
          </button>
        ) : move.problem === "download" ? (
          <>
            <button
              className="btn btn--ghost"
              disabled={pending || !bridge.cancelMoveHere}
              onClick={() => run(() => bridge.cancelMoveHere!())}
              type="button"
            >
              {mainComputerWords("moveHere.cancel")}
            </button>
            <button
              className="btn btn--primary"
              disabled={pending || !bridge.retryMoveHere}
              onClick={() => run(() => bridge.retryMoveHere!())}
              type="button"
            >
              {mainComputerWords("moveHere.tryAgain")}
            </button>
          </>
        ) : null
      }
      stepKey="moving"
      title={mainComputerWords("move.title", { target: mainComputerWords("target.thisComputer") })}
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
        <p className="setup-frame__note" role="status">
          {mainComputerWords("moveHere.signIn")}
        </p>
      ) : move.problem === "update" ? (
        <p className="setup-frame__note" role="status">
          {mainComputerWords("moveHere.update")}
        </p>
      ) : move.problem === "download" ? (
        <p className="setup-frame__note" role="status">
          {moveHereProblemLine("download")}
        </p>
      ) : move.problem ? (
        <p className="setup-frame__note" role="status">
          {moveHereProblemLine(move.problem, move.neededBytes ?? null)}
        </p>
      ) : null}
      <ErrorNotice message={error} />
    </SetupFrame>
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
    // The `restore-*` kinds come only from an older app; nothing moved onto this computer.
    case "move-stopped":
    case "restore-stopped":
    case "restore-failed":
    case "restore-blocked":
      return mainComputerWords("notice.moveStopped");
    case "start-new-later":
      return notice.until
        ? `You can start new on this computer at ${timeOfDay(notice.until)}.`
        : "You can start new on this computer soon.";
    case "start-new-failed":
      return "Opensteer couldn’t start new on this computer. Try again.";
    case "go-on-later":
      return `Your main computer answered after all. You can go on from this computer ${notice.until ? `at ${timeOfDay(notice.until)}` : "soon"}.`;
    case "go-on-failed":
      return "Opensteer couldn’t go on from this computer. Try again.";
  }
}

export function MainComputerNotice({ places }: { readonly places: DesktopPlaces }) {
  const { bridge, snapshot } = places;
  const notice = snapshot.mainComputer?.notice;
  useStandingPopUp(
    "main-computer",
    notice && bridge.dismissMainComputerNotice
      ? {
          title: mainComputerNoticeWords(notice),
          icon: "laptop",
          onClose: () => void bridge.dismissMainComputerNotice?.().catch(() => undefined),
        }
      : null,
  );
  return null;
}
