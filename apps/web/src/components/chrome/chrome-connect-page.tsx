import type { ChromeConnectLink } from "@opensteer/client/host";
import { OnboardingCard } from "../onboarding-card.js";
import { useChromeConnectEnvironment } from "./chrome-environment.js";
import { ConnectChrome } from "./connect-chrome.js";

/**
 * `/connect/chrome`: Chrome connects automatically through the Opensteer app
 * on this Mac once the extension is installed.
 */
export function ChromeConnectPage({ fragment: _fragment }: { readonly fragment: string }) {
  return <ChromeConnectCard state={{ error: null, link: null }} />;
}

export type ChromeConnectLinkState =
  | { readonly error: null; readonly link: ChromeConnectLink | null }
  | { readonly error: string; readonly link: null };

export function ChromeConnectCard({ state: _state }: { readonly state: ChromeConnectLinkState }) {
  const environment = useChromeConnectEnvironment({ desktopBridge: null, hostHere: null });
  return (
    <OnboardingCard
      description="Install the Opensteer Chrome extension on a Mac signed in to Opensteer. It connects by itself."
      eyebrow="Opensteer"
      title="Connect Chrome"
      titleId="chrome-connect-title"
    >
      <div className="chrome-connect-page">
        <ConnectChrome client={null} environment={environment} />
      </div>
    </OnboardingCard>
  );
}
