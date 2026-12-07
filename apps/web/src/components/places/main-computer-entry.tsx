import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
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
  /** Signed in, and the account's list isn't read yet: nothing to choose from yet. */
  | { readonly kind: "checking" };

/** Which entry screen, if any, stands in front of everything else. */
export function entryGate(snapshot: DeploymentAccessSnapshot): EntryGate | null {
  const main = snapshot.mainComputer;
  const account = snapshot.account;
  // An app that predates the standing, or a build with no account to sign in to.
  if (!main || !account.available) return null;
  if (account.status === "signed-in") {
    if (main.here === "other-account") return { kind: "other-account" };
    if (main.here === "unlinked" && main.elsewhere)
      return { kind: "add-this-mac", replacing: true };
    if (snapshot.selectedDeploymentId !== null) return null;
    if (main.here === "none" && main.elsewhere) return { kind: "add-this-mac", replacing: false };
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
  const elsewhere = main.elsewhere!;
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
    return (
      <OnboardingCard
        bare
        description={`It connects by itself when ${computer ?? "your main computer"} is back.`}
        live
        title="This Mac is added to Opensteer"
      >
        <div aria-live="polite" className="place-card" role="status">
          <p className="place-card__title">
            {computer ?? "Your main computer"} isn’t reachable right now
          </p>
          <p className="place-card__body">
            {row?.statusInfo.reason ??
              (computer
                ? `${computer} is asleep, or Opensteer isn’t open on it.`
                : "It may be asleep, or Opensteer isn’t open on it.")}
          </p>
          <button
            className="btn btn--small btn--ghost"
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
      {useAnotherAccount}
    </OnboardingCard>
  );
}

/**
 * A different account signed in on a Mac that has someone's Opensteer. Two ways on: erase that
 * Opensteer from this Mac (Start fresh, confirmed first), or sign in as the account it belongs
 * to. There are no backups yet, and the screen does not pretend otherwise.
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
        into a folder on this Mac and never opens them again, and there’s no backup to restore them
        from.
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
