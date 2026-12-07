import { useState } from "react";
import {
  chromeConnectPageUrl,
  readChromeConnectLink,
  type ChromeConnectLink,
} from "@opensteer/client/host";
import { ErrorNotice, OnboardingCard } from "../onboarding-card.js";
import { useChromeConnectEnvironment } from "./chrome-environment.js";
import { ConnectChrome } from "./connect-chrome.js";

/**
 * `/connect/chrome`: Chrome connects automatically through the Opensteer app
 * on this Mac once the extension is installed. When opened with a legacy
 * `#<invitation>` fragment (for already-released extensions that still pair
 * through their own `connect.html`), hands that one-use link to the extension.
 */
export function ChromeConnectPage({ fragment }: { readonly fragment: string }) {
  const [state] = useState((): ChromeConnectLinkState => {
    if (!fragment.replace(/^#/u, "").trim()) {
      return { error: null, link: null };
    }
    try {
      return { error: null, link: readChromeConnectLink(fragment, window.location.origin) };
    } catch {
      return {
        error: "This link doesn’t work. Go back to Opensteer and choose Connect Chrome again.",
        link: null,
      };
    }
  });
  return <ChromeConnectCard state={state} />;
}

export type ChromeConnectLinkState =
  | { readonly error: null; readonly link: ChromeConnectLink | null }
  | { readonly error: string; readonly link: null };

export function ChromeConnectCard({ state }: { readonly state: ChromeConnectLinkState }) {
  const environment = useChromeConnectEnvironment({ desktopBridge: null, hostHere: null });
  const [copied, setCopied] = useState<boolean | null>(null);
  if (state.error) {
    return (
      <OnboardingCard
        description="Connection links work once and expire after 15 minutes."
        eyebrow="Opensteer"
        title="Connect Chrome"
        titleId="chrome-connect-title"
      >
        <ErrorNotice message={state.error} />
      </OnboardingCard>
    );
  }
  if (state.link) {
    const { deploymentName, extensionDirectory, invitation } = state.link;
    const otherBrowser = environment.place !== "chromium";
    return (
      <OnboardingCard
        description={`Lets agents in ${deploymentName} use websites you’re signed in to in this Chrome profile. You approve each site once.`}
        eyebrow="Opensteer"
        title={`Connect Chrome to ${deploymentName}`}
        titleId="chrome-connect-title"
      >
        <div className="chrome-connect-page">
          <ConnectChrome
            client={null}
            environment={environment}
            invitation={invitation}
            linkExtensionDirectory={extensionDirectory}
          />
          {otherBrowser && environment.place !== "phone" ? (
            <div className="chrome-connect-page__copy">
              <button
                className="btn onboarding__primary"
                onClick={() =>
                  void environment
                    .copy(chromeConnectPageUrl(window.location.origin, invitation))
                    .then(setCopied)
                }
                type="button"
              >
                Copy this page’s address
              </button>
              <p aria-live="polite" className="connect-chrome__hint">
                {copied === true
                  ? "Copied. Paste it into Chrome’s address bar."
                  : copied === false
                    ? "Couldn’t copy. Go back to Opensteer and choose Connect Chrome from Chrome."
                    : "The address works once, for 15 minutes."}
              </p>
            </div>
          ) : null}
        </div>
      </OnboardingCard>
    );
  }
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
