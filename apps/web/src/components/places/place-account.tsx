import {
  computerRemovalWorkIn,
  desktopProfileRemoval,
  macRemovalErases,
} from "@opensteer/client/computers";
import { discardAllStagedFiles } from "../attachments/use-staged-attachments.js";
import { composerDrafts } from "../composer-drafts.js";
import { clearQuestionDrafts } from "../question-drafts.js";
import { forgetSavedState } from "../../host/personal-checkpoint-storage.js";
import { createContext, use, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { Dialog, DialogFacts, type DialogFact, type DialogQuestion } from "../dialog.js";
import { SetupFrame } from "../first-run/setup-frame.js";
import { setPendingLocalSetup } from "../first-run/setup-memory.js";
import { ErrorNotice } from "../onboarding-card.js";
import { forgetAddThisMac } from "./add-this-mac.js";

type AccountState = DeploymentAccessSnapshot["account"];

const SignOutRequestContext = createContext<(() => void) | null>(null);

/**
 * Every way to sign out (the account menu, Settings, Switch account on a setup screen) opens the
 * one sign-out dialog the app keeps at its top, so each asks the same question and none can be
 * left half-open behind a screen that changed.
 */
export const SignOutRequestProvider = SignOutRequestContext.Provider;

/** Opens the sign-out dialog; null where nobody can sign out, such as a build without accounts. */
export function useSignOutRequest(): (() => void) | null {
  return use(SignOutRequestContext);
}

/**
 * What stands in for the places an Account lists while that Account is not
 * signed in: one card that says what signing in brings, instead of a list of
 * places this app can no longer vouch for.
 */
export function PlaceSignInCard({
  account,
  onCancel,
  onSignIn,
  pending = false,
}: {
  readonly account: AccountState;
  readonly onCancel: () => void;
  readonly onSignIn: () => void;
  readonly pending?: boolean;
}) {
  if (!account.available || account.status === "signed-in") return null;
  if (account.status === "authorizing") {
    return (
      <div aria-live="polite" className="place-card" role="status">
        <p className="place-card__title">Finish signing in in your browser</p>
        <p className="place-card__body">This window continues by itself.</p>
        <button className="btn btn--small btn--ghost" onClick={onCancel} type="button">
          Cancel
        </button>
      </div>
    );
  }
  const again = account.status === "error";
  return (
    <div className={`place-card${again ? " place-card--attention" : ""}`}>
      <p className="place-card__title">
        {again ? "Sign in again" : "Sign in to see your other computers"}
      </p>
      <p className="place-card__body">
        {again
          ? "You were signed out on this computer. Sign in again to see your other computers. They keep running."
          : "Open your other computers from here."}
      </p>
      <button
        className="btn btn--small btn--primary"
        disabled={pending}
        onClick={onSignIn}
        type="button"
      >
        {again ? "Sign in again" : "Sign in"}
      </button>
    </div>
  );
}

type PreviewBridge = Pick<OpensteerDesktopBridge, "accountSignOutPreview">;
type Memberships = Awaited<ReturnType<PreviewBridge["accountSignOutPreview"]>>;
type AccountLeaves =
  | { readonly state: "loading" }
  | { readonly state: "error" }
  | { readonly state: "ready"; readonly memberships: Memberships };

async function readLeaves(bridge: PreviewBridge): Promise<AccountLeaves> {
  try {
    return { state: "ready", memberships: await bridge.accountSignOutPreview() };
  } catch {
    return { state: "error" };
  }
}

function sameMemberships(before: Memberships, after: Memberships) {
  return (
    before.length === after.length &&
    before.every(({ deploymentId, name }) =>
      after.some((entry) => entry.deploymentId === deploymentId && entry.name === name),
    )
  );
}

/**
 * What Opensteer kept in this app for the person signing out: drafts, files, a setup begun, and
 * the copy of their tasks it opens on.
 */
export async function clearLocalDraftsAndSetup(): Promise<void> {
  forgetAddThisMac();
  setPendingLocalSetup(null);
  clearQuestionDrafts();
  discardAllStagedFiles();
  await Promise.all([composerDrafts.clearAll().catch(() => {}), forgetSavedState()]);
}

function draftWarning(where: "app" | "browser"): DialogFact {
  return {
    icon: "trash",
    text: `You may lose unsent drafts and their attachments in this ${where}.`,
    danger: true,
  };
}

/**
 * Sign-out stopped this computer's Opensteer and the account's session is gone; what is left is
 * telling the account's Opensteer this computer left. Until that is done nothing else shows, so a
 * sign-in can't start on top of it. When it can't be done, the screen says so and tries again.
 */
export function SignOutProgress({
  bridge,
  state,
}: {
  readonly bridge: Pick<OpensteerDesktopBridge, "signOut">;
  readonly state: NonNullable<DeploymentAccessSnapshot["signOutState"]>;
}) {
  const [pending, setPending] = useState(false);
  const finishing = state === "finishing" || pending;
  return (
    <SetupFrame
      account={false}
      description={
        finishing
          ? "Removing this computer from your account."
          : "This computer couldn’t reach your account to finish. Check its internet connection, then try again."
      }
      footer={
        finishing ? null : (
          <button
            className="btn btn--primary"
            onClick={() => {
              setPending(true);
              void bridge
                .signOut()
                .then(clearLocalDraftsAndSetup, () => {})
                .finally(() => setPending(false));
            }}
            type="button"
          >
            Try again
          </button>
        )
      }
      stepKey={finishing ? "finishing" : "failed"}
      title={finishing ? "Signing out…" : "Sign-out didn’t finish"}
    >
      {finishing ? <span aria-hidden className="setup-spinner" /> : null}
    </SetupFrame>
  );
}

/** What signing out does on this computer: pause the agents here, remove it, or neither. */
type SignOutKind = "pause" | "remove" | "plain";

const signOutQuestions = {
  pause: { question: { icon: "pause", tone: "amber" }, title: "Sign out and pause your agents?" },
  remove: {
    question: { icon: "desktop", tone: "neutral" },
    title: "Sign out and remove this computer?",
  },
  plain: { question: { icon: "log-out", tone: "neutral" }, title: "Sign out of Opensteer?" },
} as const satisfies Record<SignOutKind, { question: DialogQuestion; title: string }>;

/**
 * This computer can host one Opensteer and be a device of others at the same time.
 * Signing out pauses the first and removes this computer from the others it joined by account.
 */
export function SignOutDialog({
  bridge = null,
  mainName = null,
  onClose,
  onConfirm,
  snapshot = null,
}: {
  readonly bridge?: PreviewBridge | null;
  /** The name of the account's main computer, when known. */
  readonly mainName?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => Promise<void>;
  readonly snapshot?: DeploymentAccessSnapshot | null;
}) {
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inventory, setInventory] = useState<AccountLeaves>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const submitting = useRef(false);
  const account = snapshot?.account;
  const main = snapshot?.mainComputer;
  const hosts = main?.here === "main";
  const canCheck = typeof bridge?.accountSignOutPreview === "function";
  const leaves = inventory.state === "ready" ? inventory.memberships : [];
  // Until the list is read, a computer already added to the account reads as one it removes, so
  // the question doesn't change under the person as the answer arrives.
  const kind: SignOutKind = hosts
    ? "pause"
    : leaves.length > 0 || (inventory.state !== "ready" && main?.joined === true)
      ? "remove"
      : "plain";
  const context = JSON.stringify([
    account?.issuer,
    account?.subject,
    account?.email,
    account?.status,
    hosts,
  ]);
  const [openedFor] = useState(context);
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = context === openedFor;
    if (!active.current && !submitting.current) onClose();
    return () => {
      active.current = false;
    };
  }, [context, openedFor, onClose]);

  useEffect(() => {
    if (!bridge || !canCheck) return;
    let live = true;
    void readLeaves(bridge).then((result) => {
      if (live) setInventory(result);
    });
    return () => {
      live = false;
    };
  }, [bridge, canCheck, attempt]);

  const close = () => {
    if (!submitting.current) onClose();
  };
  const confirm = async () => {
    if (!bridge || inventory.state !== "ready" || submitting.current || !active.current) return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      // A device can join while this dialog is open. Never approve a different list silently.
      const current = await readLeaves(bridge);
      if (!active.current) {
        onClose();
        return;
      }
      if (current.state !== "ready" || !sameMemberships(leaves, current.memberships)) {
        setInventory(current);
        if (current.state === "ready")
          setError("Your devices changed while this was open. Check what signing out does now.");
        return;
      }
      await onConfirm();
    } catch {
      setError("Signing out didn’t finish. Try again.");
      return;
    } finally {
      submitting.current = false;
      setPending(false);
    }
    void clearLocalDraftsAndSetup();
    onClose();
  };
  const deletes = leaves.length > 0;
  const removal: DialogFact[] = [];
  if (deletes) {
    const names = new Intl.ListFormat("en").format(
      leaves.map(({ deploymentId, name }) =>
        deploymentId === main?.elsewhere?.deploymentId ? (mainName ?? name) : name,
      ),
    );
    const profiles =
      leaves.length === 1
        ? "You lose the browser profiles kept here for that Opensteer."
        : "You lose the browser profiles kept here for those Opensteers.";
    removal.push(
      { icon: "alert-circle", text: computerRemovalWorkIn(names), danger: true },
      { icon: "trash", text: `${profiles} ${desktopProfileRemoval}`, danger: true },
    );
    if (navigator.platform.startsWith("Mac"))
      removal.push({ icon: "alert-circle", text: macRemovalErases, danger: true });
  }
  const facts: readonly DialogFact[] =
    kind === "pause"
      ? [
          {
            icon: "pause",
            text: deletes
              ? `Agents in ${main?.hereName ?? "the Opensteer on this computer"} pause until you sign in here again.`
              : "They pause until you sign in here again.",
          },
          {
            icon: "folder",
            text: deletes
              ? "Its tasks and files stay on this computer."
              : "Tasks and files stay on this computer.",
          },
          ...removal,
        ]
      : kind === "remove"
        ? removal
        : [
            {
              icon: "user",
              text: account?.email ? (
                <>
                  You’re signed in as <span className="onboarding__address">{account.email}</span>.
                </>
              ) : (
                "You can sign in again at any time."
              ),
            },
          ];
  const asked = signOutQuestions[kind];
  return (
    <Dialog
      footer={
        <>
          <button
            autoFocus
            className="btn btn--ghost"
            disabled={pending}
            onClick={close}
            type="button"
          >
            Cancel
          </button>
          <button
            className={deletes || kind === "remove" ? "btn btn--destructive" : "btn btn--primary"}
            disabled={pending || !canCheck || inventory.state !== "ready" || context !== openedFor}
            onClick={() => void confirm()}
            type="button"
          >
            {pending ? (
              <span role="status">Signing out…</span>
            ) : kind === "remove" ? (
              "Sign out and remove"
            ) : (
              "Sign out"
            )}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={close}
      question={asked.question}
      title={<span id={titleId}>{asked.title}</span>}
    >
      <DialogFacts facts={[...facts, draftWarning("app")]} />
      {inventory.state === "loading" && canCheck ? (
        <span className="visually-hidden" role="status">
          Checking what signing out changes…
        </span>
      ) : null}
      {!canCheck ? (
        <ErrorNotice message="Update Opensteer before signing out on this computer." />
      ) : inventory.state === "error" ? (
        <div className="dialog-retry">
          <ErrorNotice message="Opensteer couldn’t check what signing out removes." />
          <button
            className="btn btn--small"
            onClick={() => {
              setInventory({ state: "loading" });
              setAttempt((value) => value + 1);
            }}
            type="button"
          >
            Try again
          </button>
        </div>
      ) : null}
      <ErrorNotice message={error} />
    </Dialog>
  );
}

/** Signing out ends this browser’s session. Other devices stay signed in. */
export function BrowserSignOutDialog({
  failed,
  onClose,
  onConfirm,
  where,
}: {
  readonly failed: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  /** Where the agents keep running: its own name, or "your Cloud Computer". Null: they don't. */
  readonly where: string | null;
}) {
  const titleId = useId();
  return (
    <Dialog
      footer={
        <>
          <button autoFocus className="btn btn--ghost" onClick={onClose} type="button">
            Cancel
          </button>
          <button className="btn btn--primary" onClick={onConfirm} type="button">
            Sign out
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={onClose}
      question={{ icon: "globe", tone: "neutral" }}
      title={<span id={titleId}>Sign out of this browser?</span>}
    >
      <DialogFacts
        facts={[
          ...(where
            ? [{ icon: "check", text: `Your agents keep running on ${where}.` } as const]
            : []),
          { icon: "check", text: "Your phone and computers stay signed in." },
          draftWarning("browser"),
        ]}
      />
      <ErrorNotice message={failed ? "Signing out didn’t finish. Try again." : null} />
    </Dialog>
  );
}
