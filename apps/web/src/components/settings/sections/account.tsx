import { useState } from "react";
import { Link, Route, Routes } from "react-router";
import type {
  DeploymentAccessSnapshot,
  DesktopAccountAuthStatus,
} from "@opensteer/protocol/desktop";
import { mainComputerWords } from "@opensteer/client/computers";
import { accountPortalHref } from "../../../portal/account-portal.js";
import { outcomeWords, runAction } from "../../use-action.js";
import { useShell } from "../../app-shell.js";
import { deploymentMutationsBlockedReason } from "../../deployment-operation.js";
import { SectionHeader, SettingsError, SettingsGroup, SettingsRow } from "../primitives.js";
import { OwnerNameRow } from "./owner-name.js";
import { BackupsAndExport } from "./backups.js";
import { HomeAccountLinkCard } from "./home-account-link-card.js";
import { CloudComputerEntryRow, CloudComputerPage } from "./cloud-computer.js";

/**
 * The Opensteer Account: the one thing in the product anybody signs in to. Signed in, Opensteer
 * is reachable from the person's other devices by itself, so there is no switch for it here.
 * Where you're signed in lives in Devices.
 */
export function AccountSection() {
  return (
    <Routes>
      <Route index element={<AccountHome />} />
      <Route path="cloud-computer" element={<CloudComputerPage />} />
    </Routes>
  );
}

function AccountHome() {
  const { deploymentAccess, desktopBridge, snapshot } = useShell();
  const portalOrigin = snapshot.identityConfig?.portalOrigin ?? null;
  const signedIn = deploymentAccess?.account.status === "signed-in";
  return (
    <>
      <SectionHeader title="Account" />
      <SettingsGroup heading={null} headingId="settings-account-name">
        <OwnerNameRow />
      </SettingsGroup>
      <SettingsGroup heading={null} headingId="settings-account">
        {desktopBridge ? (
          <AccountSessionRow account={deploymentAccess?.account ?? null} />
        ) : (
          <BrowserAccountRow
            portalHref={accountPortalHref({
              desktop: false,
              identityConfig: snapshot.identityConfig,
            })}
          />
        )}
      </SettingsGroup>
      <BackupsAndExport />
      <HomeAccountLinkCard />
      <SettingsGroup heading={null} headingId="settings-account-cloud">
        <CloudComputerEntryRow />
      </SettingsGroup>
      {desktopBridge && signedIn && portalOrigin ? (
        <>
          {/* Deleting happens in the Opensteer account; Export, above, comes first. */}
          <p className="settings-footnote">{mainComputerWords("deletion.exportFirst")}</p>
          <p className="settings-footer-link">
            <a
              className="settings-link settings-link--danger"
              href={`${portalOrigin}/account/delete`}
              rel="noreferrer"
              target="_blank"
            >
              Delete Account…
            </a>
          </p>
        </>
      ) : null}
    </>
  );
}

/**
 * The Account row on Desktop: who is signed in, and signing in when nobody is. Signing out lives
 * on the Account page alone, so this row points there instead of offering it a second time.
 */
function AccountSessionRow({
  account,
}: {
  readonly account: DeploymentAccessSnapshot["account"] | null;
}) {
  const { deploymentAccess, desktopBridge } = useShell();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const blockedReason = deploymentMutationsBlockedReason(deploymentAccess);
  const action =
    account?.status === "signed-in" ? "account" : account?.available ? "sign-in" : null;

  function act() {
    if (!desktopBridge || action !== "sign-in" || pending) return;
    setPending(true);
    setError(null);
    void runAction(null, {
      label: "sign in",
      done: "signed in",
      happened: "you were signed in",
      execute: () => desktopBridge.signIn(),
    }).then((outcome) => {
      setError(outcomeWords(outcome));
      setPending(false);
    });
  }

  const copy =
    account?.available === false && account.status === "signed-out"
      ? { title: "Not signed in", detail: "Opensteer account sign-in isn’t available yet." }
      : accountStateCopy[account?.status ?? "unknown"];
  return (
    <>
      <SettingsRow
        action={
          action === "account" ? (
            <Link className="btn" to="/account">
              Open
            </Link>
          ) : action === "sign-in" ? (
            <button
              className="btn"
              disabled={pending || blockedReason !== null}
              onClick={act}
              title={blockedReason ?? undefined}
              type="button"
            >
              {pending ? "Signing in…" : "Sign in"}
            </button>
          ) : undefined
        }
        detail={copy.detail}
        title={account?.status === "signed-in" ? (account.email ?? copy.title) : copy.title}
      />
      <SettingsError message={error} />
    </>
  );
}

/**
 * A browser session holds Host credentials. Account management opens the
 * Host-advertised Account portal, which owns its own sign-in.
 */
function BrowserAccountRow({ portalHref }: { readonly portalHref: string | null }) {
  return (
    <SettingsRow
      action={
        portalHref ? (
          <a className="btn" href={portalHref} rel="noreferrer">
            Sign in
          </a>
        ) : undefined
      }
      detail={portalHref ? "Open your Opensteer from any device" : "Account sign-in unavailable"}
      title="Opensteer account"
    />
  );
}

/** One wording per credential state. */
const accountStateCopy: Readonly<
  Record<DesktopAccountAuthStatus | "unknown", { readonly title: string; readonly detail: string }>
> = {
  authorizing: {
    title: "Signing in…",
    detail: "Finish signing in in your browser. This continues by itself.",
  },
  error: {
    title: "Signed out",
    detail: "Sign in again. Opensteer keeps running meanwhile.",
  },
  "signed-in": { title: "Opensteer account", detail: "Signed in. Sign out from Account." },
  "signed-out": {
    title: "Not signed in",
    detail: "Sign in to use Opensteer.",
  },
  unknown: { title: "Checking…", detail: "Checking your Account…" },
};
