import { discardAllStagedFiles } from "../attachments/use-staged-attachments.js";
import { cleanTaskStartJournals, composerDrafts } from "../composer-drafts.js";
import { useEffect, useId, useState } from "react";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { Dialog } from "../dialog.js";
import { ErrorNotice } from "../onboarding-card.js";

type AccountState = DeploymentAccessSnapshot["account"];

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

/** The signed-in Account, at the foot of a list of places, with its one exit. */
export function PlaceAccountFooter({
  account,
  onSignOut,
}: {
  readonly account: AccountState;
  readonly onSignOut: () => void;
}) {
  if (account.status !== "signed-in") return null;
  return (
    <div className="pop-foot">
      <span aria-hidden className="account-avatar">
        {accountInitial(account.email ?? null)}
      </span>
      <span className="pop-foot__email">{account.email ?? "Signed in"}</span>
      <button className="link-btn" onClick={onSignOut} type="button">
        Sign out
      </button>
    </div>
  );
}

type AccountLeaves =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "ready"; readonly names: readonly string[] };

function useAccountLeaves(
  bridge: Pick<OpensteerDesktopBridge, "accountSignOutPreview"> | null,
): AccountLeaves {
  const [result, setResult] = useState<AccountLeaves>({ state: "loading" });
  useEffect(() => {
    let live = true;
    setResult({ state: "loading" });
    if (!bridge || typeof bridge.accountSignOutPreview !== "function") {
      setResult({
        state: "error",
        message: "Update Opensteer before signing out on this Mac.",
      });
      return;
    }
    void bridge.accountSignOutPreview().then(
      (memberships) => {
        if (live) setResult({ state: "ready", names: memberships.map(({ name }) => name) });
      },
      () => {
        if (live)
          setResult({
            state: "error",
            message:
              "Opensteer couldn’t check what signing out changes on this Mac. Close this and try again.",
          });
      },
    );
    return () => {
      live = false;
    };
  }, [bridge]);
  return result;
}

/** "Home", "Home and Studio", "Home, Studio and Lab". */
function namesInWords(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

/**
 * What signing out does, said before it is done. On the main computer it stops Opensteer on
 * this Mac (nothing is deleted); on a Mac that is a device of an Opensteer elsewhere it removes
 * this Mac from it and deletes the browser profiles kept here for it.
 */
export function SignOutDialog({
  bridge = null,
  onClose,
  onConfirm,
  snapshot = null,
}: {
  readonly bridge?: Pick<OpensteerDesktopBridge, "accountSignOutPreview"> | null;
  readonly onClose: () => void;
  readonly onConfirm: () => Promise<void>;
  readonly snapshot?: DeploymentAccessSnapshot | null;
}) {
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inventory = useAccountLeaves(bridge);
  const leaves = inventory.state === "ready" ? inventory.names : null;
  const email = snapshot?.account.email ?? null;
  const main = snapshot?.mainComputer;
  const hosts = main ? main.here === "main" : false;
  return (
    <Dialog
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className={
              hosts || (leaves && leaves.length > 0) ? "btn btn--danger" : "btn btn--primary"
            }
            disabled={pending || inventory.state !== "ready"}
            onClick={() => {
              setPending(true);
              setError(null);
              void onConfirm()
                .then(() => {
                  discardAllStagedFiles();
                  void composerDrafts
                    .clearAll()
                    .then(() => cleanTaskStartJournals())
                    .catch(() => {});
                  onClose();
                })
                .catch(() => {
                  setPending(false);
                  setError("Signing out didn’t finish. Try again.");
                });
            }}
            type="button"
          >
            {pending ? "Signing out…" : "Sign out"}
          </button>
        </>
      }
      labelledBy={titleId}
      onClose={onClose}
      title={
        <span id={titleId}>
          {email ? (
            <>
              Sign out of <span className="onboarding__address">{email}</span>?
            </>
          ) : (
            "Sign out on this computer?"
          )}
        </span>
      }
    >
      {inventory.state === "loading" ? (
        <p role="status">Checking what signing out changes…</p>
      ) : inventory.state === "error" ? (
        <ErrorNotice message={inventory.message} />
      ) : (
        <>
          {hosts ? (
            <p>
              Opensteer stops on this Mac. Agents, automations and your other devices wait until you
              sign in again. Nothing is deleted.
            </p>
          ) : null}
          {leaves && leaves.length > 0 ? (
            <p>
              This Mac is removed from {namesInWords(leaves)}, and the browser profiles kept here
              for {leaves.length === 1 ? "it" : "them"} are deleted.
            </p>
          ) : null}
          {!hosts && !(leaves && leaves.length > 0) ? (
            <p>You’ll need to sign in again to use Opensteer on this Mac.</p>
          ) : null}
        </>
      )}
      <ErrorNotice message={error} />
    </Dialog>
  );
}

function accountInitial(email: string | null): string {
  const first = [...(email ?? "").trim()][0];
  return first ? first.toLocaleUpperCase() : "·";
}
