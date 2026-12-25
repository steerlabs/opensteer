import { copyText } from "@opensteer/shared/clipboard";
import {
  type CompanyJoinView,
  CompanyBrowserBlocked,
  companyWords,
  type CompanyBrowser,
  type CompanyFact,
} from "@opensteer/client/company";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useState } from "react";
import { DialogFacts } from "../dialog.js";
import type { IconName } from "../icon.js";

/**
 * Where the company's page opens: from the desktop app in the system browser; from a browser in a
 * tab opened during the person's press, severed from this page, and sent on once the Home answers.
 */
export function openCompanyBrowser(bridge: OpensteerDesktopBridge | null): CompanyBrowser {
  if (bridge)
    return {
      launch: async (url) =>
        void (await (bridge.openAuthorizationUrl ?? bridge.openExternalUrl)({ url })),
    };
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new CompanyBrowserBlocked("Allow Opensteer to open a new tab, then try again.");
  tab.opener = null;
  // In front of the person while the Home asks the address who it is: up to 10 seconds.
  const { body, documentElement } = tab.document;
  documentElement.style.colorScheme = "light dark";
  body.style.cssText = "font: 16px system-ui, sans-serif; margin: 20vh 24px; text-align: center";
  body.textContent = "Checking the address. Your company’s page opens here.";
  return {
    launch: (url) => {
      if (!tab.closed) tab.location.replace(url);
    },
    close: () => tab.close(),
  };
}

const factIcons: Record<CompanyFact["key"], IconName> = {
  gives: "sparkles",
  limits: "sliders",
  private: "message",
  told: "eye",
  ends: "log-out",
};

/** What the company will be able to do here, said before any browser opens. */
export function CompanyFacts({ facts }: { readonly facts: readonly CompanyFact[] }) {
  return <DialogFacts facts={facts.map(({ key, text }) => ({ icon: factIcons[key], text }))} />;
}

/**
 * The company's page is open in the browser: the way back to it, its link, and Cancel. The tab can
 * be closed without a word reaching this window, so all three always stand.
 */
export function CompanyBrowserWait({ join }: { readonly join: CompanyJoinView }) {
  const [copied, setCopied] = useState(false);
  const { waiting } = join;
  if (!waiting) return null;
  const { again, launchUrl } = waiting;
  return (
    <div className="company-moves">
      <button className="btn btn--small" onClick={again} type="button">
        {companyWords.openAgain}
      </button>
      {launchUrl === null ? null : (
        <button
          className="btn btn--small"
          onClick={() =>
            void copyText(launchUrl).then(
              (done) => {
                setCopied(done);
                setTimeout(() => setCopied(false), 2_000);
              },
              () => {},
            )
          }
          type="button"
        >
          <span aria-live="polite">{copied ? "Copied" : "Copy link"}</span>
        </button>
      )}
      <button className="btn btn--small btn--ghost" onClick={join.cancel} type="button">
        {companyWords.cancel}
      </button>
    </div>
  );
}
