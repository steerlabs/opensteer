import opensteerMark from "../../assets/opensteer-mark.webp";
import { useState } from "react";
import { accountSignInProviderLabel } from "@opensteer/core";
import { shellPerson } from "../../account/shell-person.js";
import { accountPortalAccountUrl, accountPortalHref } from "../../portal/account-portal.js";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { PlaceSignInCard, useSignOutRequest } from "../places/place-account.js";
import { SettingsGroup, SettingsRow } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";
import { ErrorNotice } from "../onboarding-card.js";
import { PersonAvatar } from "./person-avatar.js";

function useAccountIdentity() {
  const { deploymentAccess, desktopBridge, snapshot } = useShell();
  const places = useDesktopPlaces();
  const { user, ownerProfile, sessionSurface } = snapshot;
  const access = places?.snapshot ?? deploymentAccess;
  const bridge = places?.bridge ?? desktopBridge;
  const account = access?.account ?? null;
  const person = shellPerson({
    user,
    ownerProfile,
    account,
    desktop: bridge !== null,
    sessionSurface,
  });
  return { access, account, bridge, person };
}

/** The signed-in person, or the available way to sign in. */
export function AccountIdentity() {
  const { account, bridge, person } = useAccountIdentity();
  const { snapshot } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (operation: () => Promise<void>) => {
    setPending(true);
    setError(null);
    void act(
      null,
      { label: "sign in", done: "signed in", happened: "you were signed in" },
      operation,
    )
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  const portalHref = bridge
    ? null
    : accountPortalHref({ desktop: false, identityConfig: snapshot.identityConfig });
  return (
    <>
      <header className="account-person">
        {person ? (
          <PersonAvatar person={person} size="large" />
        ) : (
          <span aria-hidden className="account-person__brand">
            <img alt="" decoding="async" src={opensteerMark} />
          </span>
        )}
        <div className="account-person__words">
          <h2 className="account-person__name">{person ? person.name : "Not signed in"}</h2>
          {person?.email ? <p className="account-person__email">{person.email}</p> : null}
          {person?.signInProvider ? (
            <p className="account-person__provider">
              {`Signed in with ${accountSignInProviderLabel(person.signInProvider)}`}
            </p>
          ) : null}
        </div>
      </header>

      {person === null && bridge && account ? (
        account.available ? (
          <>
            <PlaceSignInCard
              account={account}
              onCancel={() => run(() => bridge.cancel())}
              onSignIn={() => run(() => bridge.signIn())}
              pending={pending}
            />
            <ErrorNotice message={error} />
          </>
        ) : (
          <p className="settings-footnote">Opensteer account sign-in isn’t available yet.</p>
        )
      ) : null}
      {person === null && !bridge && portalHref ? (
        <SettingsGroup heading={null} headingId="account-sign-in">
          <SettingsRow
            action={
              <a className="btn" href={portalHref} rel="noreferrer">
                Sign in
              </a>
            }
            detail="Open your Opensteer from any device"
            title="Opensteer account"
          />
        </SettingsGroup>
      ) : null}
    </>
  );
}

/**
 * Sign-out after profile and data controls. In the app it opens the one sign-out dialog the window
 * keeps, which says what signing out changes on this computer before anything does. A browser
 * signs out only itself, and keeps the Account's own page on the website one row above.
 */
export function AccountSignOutRow() {
  const { access, account, bridge, person } = useAccountIdentity();
  const { snapshot } = useShell();
  const requestSignOut = useSignOutRequest();
  if (!person || (bridge && account?.status !== "signed-in")) return null;
  if (!bridge) {
    const portal = accountPortalHref({ desktop: false, identityConfig: snapshot.identityConfig });
    return (
      <>
        {portal ? (
          <SettingsRow
            action={
              <a
                aria-label="Open Account (opens in a new tab)"
                className="btn"
                href={accountPortalAccountUrl(portal)}
                rel="noreferrer"
                target="_blank"
              >
                Open
                <Icon name="external-link" />
              </a>
            }
            detail="Your plan and account, on the Opensteer website."
            title="Account"
          />
        ) : null}
        {requestSignOut ? (
          <SettingsRow
            action={
              <button className="btn" onClick={requestSignOut} type="button">
                Sign out
              </button>
            }
            detail="Your phone and computers stay signed in."
            title="Sign out of this browser"
          />
        ) : null}
      </>
    );
  }
  if (!requestSignOut) return null;
  return (
    <SettingsRow
      action={
        <button className="btn" onClick={requestSignOut} type="button">
          Sign out…
        </button>
      }
      detail={
        access?.mainComputer?.here === "main"
          ? "Your agents pause until you sign in on this computer again."
          : "See what changes on this computer before you sign out."
      }
      title="Sign out on this computer"
    />
  );
}
