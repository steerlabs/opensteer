import { copyText } from "@opensteer/shared/clipboard";
import type {
  AccountSignInChoice,
  DeploymentAccessSnapshot,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { useEffect, useRef, useState } from "react";
import { BrandMark } from "../brand.js";
import { SetupFrame } from "../first-run/setup-frame.js";
import { Icon } from "../icon.js";
import { ErrorNotice } from "../onboarding-card.js";
import { act, failureWords } from "../use-action.js";
import { desktopFirstScreenWords } from "./desktop-first-screen-words.js";

type Account = DeploymentAccessSnapshot["account"];
type SignInBridge = Pick<
  OpensteerDesktopBridge,
  "cancel" | "checkDeployments" | "reopenSignIn" | "signIn" | "signInLink"
>;

/** What the browser asks for, after each way to sign in. */
const waitWords: Record<AccountSignInChoice, string> = {
  apple: "Pick your Apple account there, then come back.",
  google: "Pick your Google account there, then come back.",
  company: "Enter your work email there and sign in, then come back.",
};

/**
 * Signed out, on every computer: the one welcome, with the two ways to sign in, each going straight
 * to that provider in the browser. While the browser has it, the screen waits there with Cancel and
 * a way to open the page again. Without a network it says that first, since nothing else works.
 *
 * `keepUsing` is for a computer with its own Opensteer from before accounts: signing in keeps it,
 * and the screen says so.
 */
export function SignInScreen({
  account,
  bridge,
  keepUsing = false,
  offline = false,
}: {
  readonly account: Account;
  readonly bridge: SignInBridge;
  readonly keepUsing?: boolean;
  readonly offline?: boolean;
}) {
  const [provider, setProvider] = useState<AccountSignInChoice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const cancelled = useRef(false);
  const previous = useRef(account.status);
  // A wait that ends without a sign-in says why: cancelled here, or not finished in the browser.
  useEffect(() => {
    const was = previous.current;
    previous.current = account.status;
    if (was !== "authorizing" || account.status === "authorizing") return;
    if (cancelled.current) cancelled.current = false;
    else if (account.status === "signed-out") setError("Signing in didn’t finish. Try again.");
  }, [account.status]);
  const run = (operation: () => Promise<unknown>) => {
    setPending(true);
    setError(null);
    void act(null, { label: "sign in", done: "signed in" }, async () => {
      await operation();
    })
      .catch((reason: unknown) => setError(failureWords(reason) ?? "That didn’t work. Try again."))
      .finally(() => setPending(false));
  };

  if (account.status === "authorizing")
    return (
      <BrowserWait
        bridge={bridge}
        onCancel={() => {
          cancelled.current = true;
          run(() => bridge.cancel());
        }}
        provider={provider}
      />
    );

  if (offline)
    return (
      <SetupFrame
        art={<Icon className="setup-art-icon" name="wifi" />}
        description="Connect this computer to the internet, then try again."
        footer={
          <button
            className="btn btn--primary"
            disabled={pending}
            onClick={() => run(() => bridge.checkDeployments())}
            type="button"
          >
            Try again
          </button>
        }
        progress={{ journey: "start", step: 0 }}
        stepKey="offline"
        title="Signing in needs the internet"
      />
    );

  const reason = error ?? (account.status === "error" ? (account.detail ?? null) : null);
  return (
    <SetupFrame
      art={<BrandMark large />}
      description={
        keepUsing
          ? "Opensteer now works with your account. Nothing on this computer is deleted."
          : desktopFirstScreenWords.welcomeDetail
      }
      progress={{ journey: "start", step: 0 }}
      stepKey="welcome"
      title={keepUsing ? "Sign in to keep using Opensteer" : desktopFirstScreenWords.welcomeTitle}
    >
      <ErrorNotice message={reason} />
      <ProviderButtons
        disabled={pending}
        onChoose={(chosen) => {
          setProvider(chosen);
          run(() => bridge.signIn({ provider: chosen }));
        }}
      />
      <p className="setup-frame__note">{desktopFirstScreenWords.sameAccount}</p>
    </SetupFrame>
  );
}

/**
 * Continue with Apple, Continue with Google, and under them the quiet link to a company's own
 * sign-in: each opens its sign-in in the browser.
 */
export function ProviderButtons({
  disabled = false,
  onChoose,
}: {
  readonly disabled?: boolean;
  readonly onChoose: (provider: AccountSignInChoice) => void;
}) {
  return (
    <div className="sign-in-providers">
      <button
        className="btn sign-in-provider"
        disabled={disabled}
        onClick={() => onChoose("apple")}
        type="button"
      >
        <AppleMark />
        {desktopFirstScreenWords.continueWithApple}
      </button>
      <button
        className="btn sign-in-provider"
        disabled={disabled}
        onClick={() => onChoose("google")}
        type="button"
      >
        <GoogleMark />
        {desktopFirstScreenWords.continueWithGoogle}
      </button>
      <button
        className="settings-link"
        disabled={disabled}
        onClick={() => onChoose("company")}
        type="button"
      >
        {desktopFirstScreenWords.companySignIn}
      </button>
    </div>
  );
}

/**
 * Signing in has gone to the browser. The browser can be closed, or never open, without a word
 * reaching this window, so the wait always offers the page again, its link, and Cancel.
 */
function BrowserWait({
  bridge,
  onCancel,
  provider,
}: {
  readonly bridge: SignInBridge;
  readonly onCancel: () => void;
  readonly provider: AccountSignInChoice | null;
}) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);
  const reopen = bridge.reopenSignIn;
  const link = bridge.signInLink;
  return (
    <SetupFrame
      art={
        <span className="browser-wait">
          <span className="browser-wait__tile">
            <BrandMark />
          </span>
          <span className="browser-wait__dots">
            <span />
            <span />
            <span />
          </span>
          <span className="browser-wait__tile">
            <Icon name="browser" />
          </span>
        </span>
      }
      description={provider ? waitWords[provider] : "Finish signing in there, then come back."}
      footer={
        <button className="btn" onClick={onCancel} type="button">
          Cancel
        </button>
      }
      progress={{ journey: "start", step: 0 }}
      stepKey="browser"
      title="Continue in your browser"
    >
      <span className="visually-hidden" role="status">
        Waiting for your browser
      </span>
      {reopen || link ? (
        <div className="browser-wait__again">
          <span>Didn’t open?</span>
          {reopen ? (
            <button
              className="btn btn--small"
              onClick={() => {
                setError(null);
                void reopen().catch(() =>
                  setError("Your browser couldn’t open. Copy the link instead."),
                );
              }}
              type="button"
            >
              Open again
            </button>
          ) : null}
          {link ? (
            <button
              className="btn btn--small"
              onClick={() => {
                setError(null);
                void link()
                  .then(({ url }) => (url ? copyText(url) : false))
                  .then((done) =>
                    done ? setCopied(true) : setError("The link couldn’t be copied. Try again."),
                  )
                  .catch(() => setError("The link couldn’t be copied. Try again."));
              }}
              type="button"
            >
              {copied ? "Copied" : "Copy link"}
            </button>
          ) : null}
        </div>
      ) : null}
      <ErrorNotice message={error} />
    </SetupFrame>
  );
}

function AppleMark() {
  return (
    <svg aria-hidden className="sign-in-provider__mark" fill="currentColor" viewBox="0 0 384 512">
      <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z" />
    </svg>
  );
}

function GoogleMark() {
  return (
    <svg aria-hidden className="sign-in-provider__mark" viewBox="0 0 48 48">
      <path
        d="M43.6 20.1H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"
        fill="#FFC107"
      />
      <path
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
        fill="#FF3D00"
      />
      <path
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"
        fill="#4CAF50"
      />
      <path
        d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"
        fill="#1976D2"
      />
    </svg>
  );
}
