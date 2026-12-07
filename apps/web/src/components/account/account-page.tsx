import { useState } from "react";
import { Link } from "react-router";
import { shellPerson } from "../../account/shell-person.js";
import { accountPortalHref } from "../../portal/account-portal.js";
import { useDesktopPlaces, type DesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { devicesRoute } from "../devices/device-routes.js";
import { PlaceMenuPlaces } from "../places/place-menu.js";
import { PlaceSignInCard, SignOutDialog } from "../places/place-account.js";
import { SettingsPage } from "../settings/settings-shell.js";
import { SettingsGroup, SettingsRow } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";
import { ErrorNotice } from "../onboarding-card.js";
import { PersonAvatar } from "./person-avatar.js";

const noop = () => {};

/**
 * Who is signed in, and the Account's own controls: signing out, and, while this account or Mac
 * still has more than one Opensteer, switching between them. Name, remote access and the Cloud
 * Computer stay in Settings › Account.
 */
export function AccountPage() {
  const { deploymentAccess, desktopBridge, snapshot } = useShell();
  const places = useDesktopPlaces();
  const { user, ownerProfile } = snapshot;
  const access = places?.snapshot ?? deploymentAccess;
  const bridge = places?.bridge ?? desktopBridge;
  const account = access?.account ?? null;
  const person = shellPerson({ user, ownerProfile, account, desktop: bridge !== null });
  const [signingOut, setSigningOut] = useState(false);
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
    <SettingsPage title="Account">
      <header className="account-person">
        {person ? (
          <PersonAvatar person={person} size="large" />
        ) : (
          <span aria-hidden className="account-person__brand">
            <img alt="" decoding="async" src="/opensteer.png" />
          </span>
        )}
        <div className="account-person__words">
          <h1 className="settings-section__title account-person__name">
            {person ? person.name : "Not signed in"}
          </h1>
          {person?.email ? <p className="account-person__email">{person.email}</p> : null}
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

      {places && severalOpensteers(places) ? (
        // Only while there is more than one to switch between, in the full window's panel.
        <div className="place-panel account-switcher">
          <PlaceMenuPlaces onClose={noop} places={places} severalOnly />
        </div>
      ) : null}

      <SettingsGroup heading={null} headingId="account-more">
        {person && bridge && account?.status === "signed-in" ? (
          <SettingsRow
            action={
              <button className="btn" onClick={() => setSigningOut(true)} type="button">
                Sign out…
              </button>
            }
            title="Sign out on this computer"
          />
        ) : null}
        {person && !bridge ? (
          <SettingsRow
            action={
              <Link className="btn" to={devicesRoute}>
                Devices
              </Link>
            }
            detail="Every device signed in to your Opensteer is listed in Devices, where you can sign it out."
            title="Sign out this browser"
          />
        ) : null}
        <SettingsRow
          action={
            <Link className="btn" to="/settings/account">
              Open
            </Link>
          }
          detail="Your name, remote access and Cloud Computer"
          title="Account settings"
        />
      </SettingsGroup>

      {signingOut && bridge ? (
        <SignOutDialog
          bridge={bridge}
          onClose={() => setSigningOut(false)}
          onConfirm={() => bridge.signOut()}
          snapshot={access}
        />
      ) : null}
    </SettingsPage>
  );
}

/** Whether this account or Mac still has more than one Opensteer to switch between. */
function severalOpensteers(places: DesktopPlaces): boolean {
  return places.snapshot.deployments.filter((row) => row.kind === "personal").length > 1;
}
