import type { NativeOAuthIdentity } from "@opensteer/client/auth";
import {
  createId,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { describe, expect, it, vi } from "vitest";
import {
  authorizationRedirectOf,
  createAuthorizationBrowser,
  createIntegrationAuthorizationBrowser,
  authorizationSessionOptions,
  type AuthorizationSessionOpener,
  type AuthorizationSessionOptions,
} from "./authorization-browser.js";
import { IntegrationAuthorizationCancelledError } from "@opensteer/client/integrations";
import { createAccountBrowser } from "./account-browser.js";

const oauth: NativeOAuthIdentity = {
  accountCallback: opensteerMobileAccountOAuthCallback,
  application: "mobile",
  clientId: opensteerMobileOAuthClientId,
  hostCallback: opensteerMobileHostOAuthCallback,
};

const authorizeUrl = (redirect: string): string =>
  `https://account.example.com/oauth2/authorize?client_id=opensteer-mobile&redirect_uri=${encodeURIComponent(redirect)}&state=abc`;

class FakeBrowser implements AuthorizationSessionOpener {
  dismissed = 0;
  dismissAuthSession() {
    this.dismissed += 1;
  }
  result: { readonly type: string; readonly url?: string } = { type: "dismiss" };
  opened: {
    readonly options: AuthorizationSessionOptions;
    readonly redirect: string;
    readonly url: string;
  }[] = [];

  async openAuthSessionAsync(
    url: string,
    redirectUrl: string,
    options: AuthorizationSessionOptions,
  ) {
    this.opened.push({ options, redirect: redirectUrl, url });
    return this.result;
  }
}

describe("authorizationRedirectOf", () => {
  it("reads the registered Account callback out of the authorize URL", () => {
    expect(authorizationRedirectOf(authorizeUrl(oauth.accountCallback), oauth)).toBe(
      oauth.accountCallback,
    );
  });

  it("refuses a redirect this build does not own", () => {
    expect(() => authorizationRedirectOf(authorizeUrl("com.attacker.app:/steal"), oauth)).toThrow(
      /does not return to Opensteer/u,
    );
  });

  it("refuses an authorize address that is not a web address", () => {
    expect(() =>
      authorizationRedirectOf("com.opensteer.mobile:/oauth/account-callback", oauth),
    ).toThrow(/served over HTTP/u);
    expect(() => authorizationRedirectOf("not a url", oauth)).toThrow(/not a URL/u);
  });
});

describe("createIntegrationAuthorizationBrowser", () => {
  // Android's module exposes neither dismissal, so Expo's call throws there.
  it("ends the wait even where the platform cannot dismiss the session", async () => {
    const browser = new FakeBrowser();
    browser.openAuthSessionAsync = () => new Promise(() => {});
    browser.dismissAuthSession = () => {
      throw new Error("The method or property WebBrowser.dismissBrowser is not available.");
    };
    const controller = new AbortController();
    const waiting = createIntegrationAuthorizationBrowser({ browser })(
      "https://host.example/v1/integration-authorizations/launch",
      controller.signal,
    );
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      controller.abort();
      await expect(
        withTimeout(waiting, 1_000, { timeoutError: () => new Error("The wait never ended.") }),
      ).rejects.toBeInstanceOf(IntegrationAuthorizationCancelledError);
      await new Promise((resolve) => setImmediate(resolve));
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("ends the session and the wait when its signal aborts", async () => {
    const browser = new FakeBrowser();
    browser.openAuthSessionAsync = () => new Promise(() => {});
    const controller = new AbortController();
    const waiting = createIntegrationAuthorizationBrowser({ browser })(
      "https://host.example/v1/integration-authorizations/launch",
      controller.signal,
    );
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(IntegrationAuthorizationCancelledError);
    expect(browser.dismissed).toBe(1);
  });

  it("watches the fixed native integration callback and returns only its identifiers", async () => {
    const browser = new FakeBrowser();
    const deploymentId = createId("deployment");
    const attemptId = "ioa_00000000-0000-4000-8000-000000000002";
    browser.result = {
      type: "success",
      url: `com.opensteer.mobile:/oauth/integration-callback?deployment_id=${deploymentId}&attempt_id=${attemptId}`,
    };
    const open = createIntegrationAuthorizationBrowser({ browser });
    await expect(open("https://host.example/v1/integration-authorizations/launch")).resolves.toBe(
      browser.result.url,
    );
    expect(browser.opened[0]).toMatchObject({
      redirect: "com.opensteer.mobile:/oauth/integration-callback",
      options: { preferEphemeralSession: false },
    });
  });

  it("does not treat browser closure or a foreign return as completion", async () => {
    const browser = new FakeBrowser();
    const open = createIntegrationAuthorizationBrowser({ browser });
    await expect(open("https://host.example/launch")).rejects.toThrow(/cancelled/u);
    browser.result = { type: "success", url: oauth.accountCallback };
    await expect(open("https://host.example/launch")).rejects.toThrow(/integration attempt/u);
  });
});

describe("authorizationSessionOptions", () => {
  it("draws Android's Custom Tab in the app's dark chrome", () => {
    expect(authorizationSessionOptions("android")).toEqual({
      preferEphemeralSession: false,
      toolbarColor: "#080808",
      secondaryToolbarColor: "#171717",
      showTitle: true,
    });
  });

  it("leaves iOS's authentication session as it was", () => {
    expect(authorizationSessionOptions("ios")).toEqual({ preferEphemeralSession: false });
    expect(authorizationSessionOptions()).toEqual({ preferEphemeralSession: false });
  });

  it("opens Android's integration sign-in with those colours", async () => {
    const browser = new FakeBrowser();
    const open = createIntegrationAuthorizationBrowser({ browser, platform: "android" });
    await expect(open("https://host.example/launch")).rejects.toThrow(/cancelled/u);
    expect(browser.opened[0]?.options).toEqual(authorizationSessionOptions("android"));
  });
});

describe("createAuthorizationBrowser", () => {
  it("opens an authorization with the callback supplied by the OAuth owner", async () => {
    const browser = new FakeBrowser();
    browser.result = { type: "success", url: `${oauth.hostCallback}?code=abc&state=abc` };
    const open = createAuthorizationBrowser({
      browser,
      oauth,
      broker: { accept: () => true, settled: async () => {} },
    });
    const url = authorizeUrl(oauth.hostCallback).replace(
      "/oauth2/authorize",
      "/v1/auth/native/oauth2/authorize",
    );
    await open(url, oauth.hostCallback);
    expect(browser.opened[0]?.redirect).toBe(oauth.hostCallback);
    await expect(open(url, "com.attacker.app:/steal")).rejects.toThrow(/does not return/u);
  });

  it("keeps sign-in pending until the callback is processed", async () => {
    const browser = new FakeBrowser();
    browser.result = { type: "success", url: `${oauth.accountCallback}?code=abc&state=abc` };
    let finishDelivery: () => void = () => undefined;
    const delivery = new Promise<void>((resolve) => {
      finishDelivery = resolve;
    });
    const openExternal = createAuthorizationBrowser({
      broker: { accept: () => true, settled: () => delivery },
      browser,
      oauth,
    });
    let completed = false;
    const signingIn = openExternal(authorizeUrl(oauth.accountCallback)).then(() => {
      completed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);
    finishDelivery();
    await signingIn;
    expect(completed).toBe(true);
  });

  it("rejects a successful browser result that the callback broker refuses", async () => {
    const browser = new FakeBrowser();
    browser.result = { type: "success", url: "com.attacker.app:/callback" };
    const openExternal = createAuthorizationBrowser({
      broker: { accept: () => false, settled: async () => undefined },
      browser,
      oauth,
    });
    await expect(openExternal(authorizeUrl(oauth.accountCallback))).rejects.toThrow(
      "The authorization browser did not return an Opensteer callback.",
    );
  });

  it("clears the pending flow when the person closes the browser", async () => {
    const accepted: string[] = [];
    const browser = new FakeBrowser();
    browser.result = { type: "cancel" };
    const openExternal = createAuthorizationBrowser({
      broker: {
        settled: async () => undefined,
        accept: (url) => {
          accepted.push(url);
          return true;
        },
      },
      browser,
      oauth,
    });

    await expect(openExternal(authorizeUrl(oauth.hostCallback))).rejects.toThrow(
      "Sign-in was cancelled.",
    );

    expect(accepted).toEqual([]);
  });

  it("never opens a browser for an authorize address with a foreign redirect", async () => {
    const browser = new FakeBrowser();
    const openExternal = createAuthorizationBrowser({
      broker: { accept: () => true, settled: async () => undefined },
      browser,
      oauth,
    });

    await expect(openExternal(authorizeUrl("com.attacker.app:/steal"))).rejects.toThrow(
      /does not return to Opensteer/u,
    );
    expect(browser.opened).toEqual([]);
  });
});

describe("the account sign-in's browser, as the Welcome reads it", () => {
  /** A browser that stays open until the test answers for the person. */
  function heldBrowser() {
    const browser = new FakeBrowser();
    let answer: (result: { readonly type: string; readonly url?: string }) => void = () => {};
    browser.openAuthSessionAsync = (url, redirect, options) => {
      browser.opened.push({ options, redirect, url });
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    browser.dismissAuthSession = () => {
      browser.dismissed += 1;
      answer({ type: "dismiss" });
    };
    return {
      answer: (result: { readonly type: string; readonly url?: string }) => answer(result),
      browser,
    };
  }

  it("is open while the browser is, back while sign-in finishes, then closed", async () => {
    const account = createAccountBrowser();
    const { answer, browser } = heldBrowser();
    let deliver: () => void = () => {};
    const openExternal = createAuthorizationBrowser({
      account,
      broker: {
        accept: () => true,
        settled: () =>
          new Promise<void>((resolve) => {
            deliver = resolve;
          }),
      },
      browser,
      oauth,
      platform: "ios",
    });
    const signingIn = openExternal(authorizeUrl(oauth.accountCallback));
    expect(account.getSnapshot()).toEqual({ cancellable: true, phase: "open" });
    answer({ type: "success", url: `${oauth.accountCallback}?code=abc&state=abc` });
    await vi.waitFor(() => expect(account.getSnapshot().phase).toBe("returned"));
    expect(account.getSnapshot().cancellable).toBe(false);
    deliver();
    await signingIn;
    expect(account.getSnapshot()).toEqual({ cancellable: false, phase: "closed" });
  });

  it("closes iOS's session from the app, which ends the sign-in as cancelled", async () => {
    const account = createAccountBrowser();
    const { browser } = heldBrowser();
    const openExternal = createAuthorizationBrowser({
      account,
      broker: { accept: () => true, settled: async () => undefined },
      browser,
      oauth,
      platform: "ios",
    });
    const signingIn = openExternal(authorizeUrl(oauth.accountCallback));
    account.cancel();
    await expect(signingIn).rejects.toBeInstanceOf(IntegrationAuthorizationCancelledError);
    expect(browser.dismissed).toBe(1);
    expect(account.getSnapshot().phase).toBe("closed");
  });

  it("offers no Cancel on Android, whose Custom Tab only closes itself", async () => {
    const account = createAccountBrowser();
    const { answer, browser } = heldBrowser();
    const openExternal = createAuthorizationBrowser({
      account,
      broker: { accept: () => true, settled: async () => undefined },
      browser,
      oauth,
      platform: "android",
    });
    const signingIn = openExternal(authorizeUrl(oauth.accountCallback));
    expect(account.getSnapshot()).toEqual({ cancellable: false, phase: "open" });
    account.cancel();
    expect(browser.dismissed).toBe(0);
    answer({ type: "dismiss" });
    await expect(signingIn).rejects.toBeInstanceOf(IntegrationAuthorizationCancelledError);
    expect(account.getSnapshot().phase).toBe("closed");
  });

  it("says nothing about a Home's own sign-in", async () => {
    const account = createAccountBrowser();
    const browser = new FakeBrowser();
    browser.result = { type: "success", url: `${oauth.hostCallback}?code=abc&state=abc` };
    const phases: string[] = [];
    account.subscribe(() => phases.push(account.getSnapshot().phase));
    await createAuthorizationBrowser({
      account,
      broker: { accept: () => true, settled: async () => undefined },
      browser,
      oauth,
      platform: "ios",
    })(authorizeUrl(oauth.hostCallback));
    expect(phases).toEqual([]);
  });
});
