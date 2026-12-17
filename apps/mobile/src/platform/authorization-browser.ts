import type { NativeOAuthIdentity } from "@opensteer/client/auth";
import type { AccountBrowserTracker } from "./account-browser.js";
import {
  opensteerMobileIntegrationAuthorizationCallback,
  parseNativeIntegrationAuthorizationCallback,
  IntegrationAuthorizationCancelledError,
} from "@opensteer/client/integrations";

/** How the session opens, in `expo-web-browser`'s own option names. */
export interface AuthorizationSessionOptions {
  readonly preferEphemeralSession: boolean;
  /**
   * Android's Custom Tab: its toolbar, its navigation bar and its page title. (`controlsColor` is
   * iOS's Safari view only; a Custom Tab has no such option.)
   */
  readonly toolbarColor?: string;
  readonly secondaryToolbarColor?: string;
  readonly showTitle?: boolean;
}

/** `expo-web-browser`'s authentication session, as this adapter needs it. */
export interface AuthorizationSessionOpener {
  dismissAuthSession(): void;
  openAuthSessionAsync(
    url: string,
    redirectUrl: string,
    options: AuthorizationSessionOptions,
  ): Promise<{ readonly type: string; readonly url?: string }>;
}

/**
 * The session's options on `platform` (`Platform.OS`). The system browser's cookies are shared
 * (see `createAuthorizationBrowser`). Android opens a Chrome Custom Tab, which would otherwise
 * draw Chrome's white toolbar over a dark app: it takes the app's ground and says the page's
 * title; Chrome tints its controls to contrast with that toolbar. iOS's authentication session has no such chrome to style.
 */
export function authorizationSessionOptions(platform?: string): AuthorizationSessionOptions {
  if (platform !== "android") return { preferEphemeralSession: false };
  return {
    preferEphemeralSession: false,
    toolbarColor: "#080808",
    secondaryToolbarColor: "#171717",
    showTitle: true,
  };
}

/**
 * The system authorization session, wired to the OAuth deep-link broker.
 *
 * `NativeOAuthManager` asks the application to open an authorize URL and waits
 * for the callback to arrive through the broker. On a phone the two are one
 * call: iOS and Android hand the redirect straight back to the caller of an
 * authentication session, so the returned URL is fed to the broker rather than
 * waiting for the operating system to route the scheme to a cold start.
 *
 * The OAuth owner supplies the callback. Only this
 * build's registered callbacks can open a system authorization session.
 */
export function createAuthorizationBrowser(options: {
  /** Told where the account sign-in's browser is (`account-browser.ts`); Home sign-ins aren't. */
  readonly account?: AccountBrowserTracker;
  readonly broker: { accept(url: string): boolean; settled(): Promise<void> };
  readonly browser: AuthorizationSessionOpener;
  readonly oauth: NativeOAuthIdentity;
  /** `Platform.OS`, which chooses the session's look (`authorizationSessionOptions`). */
  readonly platform?: string;
}): (url: string, callback?: string) => Promise<void> {
  return async (url, callback) => {
    const redirect = authorizationRedirectOf(url, options.oauth, callback);
    const tracker = redirect === options.oauth.accountCallback ? options.account : undefined;
    // Only iOS's authentication session can be closed from the app; Android's module has no
    // dismissal, and leaving its Custom Tab ends the session by itself.
    tracker?.opened(options.platform === "ios" ? () => options.browser.dismissAuthSession() : null);
    try {
      // Host OAuth may federate to the Account immediately after Account OAuth.
      // Sharing the system browser's cookies turns that second trip into a
      // redirect instead of asking the person to authenticate twice.
      const result = await options.browser.openAuthSessionAsync(
        url,
        redirect,
        authorizationSessionOptions(options.platform),
      );
      // Typed, so the screen says "cancelled" from the failure's reason, never from its words.
      if (result.type !== "success") throw new IntegrationAuthorizationCancelledError();
      if (result.url === undefined || !options.broker.accept(result.url)) {
        throw new Error("The authorization browser did not return an Opensteer callback.");
      }
      tracker?.returned();
      // The browser closing is not proof that its code was exchanged and saved.
      // Keep the sign-in action pending until the broker has delivered the result.
      await options.broker.settled();
    } finally {
      tracker?.closed();
    }
  };
}

/** Opens a provider flow that returns its attempt and optional finish proof to this app. */
export function createIntegrationAuthorizationBrowser(options: {
  readonly browser: AuthorizationSessionOpener;
  /** `Platform.OS`, which chooses the session's look (`authorizationSessionOptions`). */
  readonly platform?: string;
}): (url: string, signal?: AbortSignal) => Promise<string> {
  return async (url, signal) => {
    let launch: URL;
    try {
      launch = new URL(url);
    } catch {
      throw new Error("The integration authorization address is not a URL.");
    }
    if (launch.protocol !== "https:" && launch.protocol !== "http:") {
      throw new Error("An integration authorization address must be served over HTTP.");
    }
    let abort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      abort = () => {
        reject(new IntegrationAuthorizationCancelledError());
        try {
          options.browser.dismissAuthSession();
        } catch {
          // Android's module has no dismissal, so its tab stays open for the person to
          // close. Nothing is lost: a return from it finds no attempt to finish.
        }
      };
    });
    signal?.addEventListener("abort", abort, { once: true });
    const result = await Promise.race([
      options.browser.openAuthSessionAsync(
        launch.toString(),
        opensteerMobileIntegrationAuthorizationCallback,
        authorizationSessionOptions(options.platform),
      ),
      aborted,
    ]).finally(() => signal?.removeEventListener("abort", abort));
    if (result.type !== "success") throw new IntegrationAuthorizationCancelledError();
    if (
      result.url === undefined ||
      parseNativeIntegrationAuthorizationCallback(result.url) === null
    ) {
      throw new Error("The authorization browser did not return an integration attempt.");
    }
    return result.url;
  };
}

export function authorizationRedirectOf(
  authorizeUrl: string,
  oauth: NativeOAuthIdentity,
  callback?: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(authorizeUrl);
  } catch {
    throw new Error("The authorization address is not a URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("An authorization address must be served over HTTP.");
  }
  const redirect = callback ?? parsed.searchParams.get("redirect_uri");
  if (redirect !== oauth.accountCallback && redirect !== oauth.hostCallback) {
    throw new Error("This authorization address does not return to Opensteer on this device.");
  }
  return redirect;
}
