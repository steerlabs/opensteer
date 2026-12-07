import { useState } from "react";
import { Link } from "react-router";
import { mutationIdempotencyKey, unwrapRpcResult } from "@opensteer/client/host";
import { rememberSignedOutHere } from "../../account/signed-out-here.js";
import { shellPerson } from "../../account/shell-person.js";
import { accountPortalHref } from "../../portal/account-portal.js";
import { useDesktopPlaces } from "../../desktop/places-context.js";
import { useShell } from "../app-shell.js";
import { devicesRoute } from "../devices/device-routes.js";
import { hasSeveralPlaces, PlaceMenuPlaces } from "../places/place-menu.js";
import { PlaceSignInCard, SignOutDialog } from "../places/place-account.js";
import { SettingsPage } from "../settings/settings-shell.js";
import { deploymentMutationsBlockedReason } from "../deployment-operation.js";
import { SettingsGroup, SettingsRow, SettingsSignOut } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { act, failureWords } from "../use-action.js";
import { ErrorNotice } from "../onboarding-card.js";
import { PersonAvatar } from "./person-avatar.js";

const noop = () => {};

/**
 * Who is signed in, and the Account's own controls: signing out, and, while this account or Mac
 * still has more than one Opensteer, switching between them. Name and the Cloud Computer stay
 * in Settings › Account.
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
  const blockedReason = deploymentMutationsBlockedReason(access);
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

      {places && hasSeveralPlaces(places) ? (
        // Only while there is more than one to switch between, in the full window's panel.
        <div className="place-panel account-switcher">
          <PlaceMenuPlaces onClose={noop} places={places} severalOnly />
        </div>
      ) : null}

      <SettingsGroup heading={null} headingId="account-more">
        <SettingsRow
          action={
            <Link className="btn" to="/settings/account">
              Open
            </Link>
          }
          detail="Your name and Cloud Computer"
          title="Account settings"
        />
        {person && bridge && account?.status === "signed-in" ? (
          <SettingsRow
            action={
              <button
                className="btn"
                disabled={blockedReason !== null}
                onClick={() => setSigningOut(true)}
                title={blockedReason ?? undefined}
                type="button"
              >
                Sign out…
              </button>
            }
            title="Sign out on this computer"
          />
        ) : null}
        {person && !bridge ? <BrowserSignOutRow /> : null}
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

/**
 * Signing this browser out, on the web: the same sign-out, with the same confirmation, as this
 * browser's row in Devices › Also signed in. Until the session list says which session is this
 * browser's, the row points to Devices, where every signed-in device can be signed out.
 */
function BrowserSignOutRow() {
  const { hostClient } = useShell();
  const sessions = useSettingsRead(
    () => hostClient.rpc["sessions.list"]({}).then(unwrapRpcResult),
    "account-sessions",
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = sessions.data?.sessions.find((session) => session.current) ?? null;
  if (!current)
    return (
      <SettingsRow
        action={
          <Link className="btn" to={devicesRoute}>
            Devices
          </Link>
        }
        detail="Sign out this browser, or any other device, in Devices."
        title="Sign out"
      />
    );
  const signOut = () => {
    if (pending) return;
    setPending(true);
    setError(null);
    void act(
      hostClient,
      { label: "sign out this device", done: "signed out", happened: "this device was signed out" },
      () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`session:${current.id}`),
          sessionId: current.id,
          type: "session.revoke",
        }),
    )
      .then(() => {
        rememberSignedOutHere();
        window.location.assign("/");
      })
      .catch((reason: unknown) => setError(failureWords(reason)))
      .finally(() => setPending(false));
  };
  return (
    <SettingsRow
      action={
        <SettingsSignOut
          error={error}
          label="Sign out this browser"
          onConfirm={signOut}
          pending={pending}
          variant="button"
          warning="This browser window loses access. Your agent, files and tasks stay on this Opensteer."
        />
      }
      detail="Other devices stay signed in."
      title="Sign out this browser"
    />
  );
}
