import { Route, Routes } from "react-router";
import { mainComputerWords } from "@opensteer/client/computers";
import { useShell } from "../../app-shell.js";
import { AccountIdentity } from "../../account/account-page.js";
import { SectionHeader, SettingsGroup } from "../primitives.js";
import { OwnerNameRow } from "./owner-name.js";
import { ExportEverything } from "./export.js";
import { HomeAccountLinkCard } from "./home-account-link-card.js";
import { CloudComputerEntryRow, CloudComputerPage } from "./cloud-computer.js";

/**
 * The Opensteer Account: the one thing in the product anybody signs in to, who is signed in, and
 * signing out. Signed in, Opensteer is reachable from the person's other devices by itself, so
 * there is no switch for it here. Where else you're signed in lives in Devices.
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
      <AccountIdentity />
      <SettingsGroup heading={null} headingId="settings-account-name">
        <OwnerNameRow />
      </SettingsGroup>
      <ExportEverything />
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
