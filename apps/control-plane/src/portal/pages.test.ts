import { describe, expect, it } from "vitest";
import {
  accountDeletedBody,
  accountFrontDoorBody,
  appReviewSignInBody,
  consentBody,
  signInBody,
} from "./pages.js";

it("calls it an Opensteer account on sign-in and deletion pages", () => {
  const linked = signInBody({ hiddenFields: "", reauthorization: false, hostedOAuth: true });
  expect(linked).toContain("Sign in with the Opensteer account linked to that Home.");
  expect(accountFrontDoorBody()).toContain(">Opensteer account</h1>");
  expect(accountDeletedBody()).toContain("Your Opensteer account is deleted");
});

describe("sign-in provider hint", () => {
  it("orders the hinted provider first with a single advice line and keeps both providers available", () => {
    const apple = signInBody({
      appleSignIn: true,
      hiddenFields: "",
      providerHint: "apple",
      reauthorization: false,
    });
    expect(apple).toContain("Continue with Apple, like on your Mac");
    expect(apple.indexOf('action="/sign-in/apple"')).toBeLessThan(
      apple.indexOf('action="/sign-in/google"'),
    );

    const google = signInBody({
      appleSignIn: true,
      hiddenFields: "",
      providerHint: "google",
      reauthorization: true,
    });
    expect(google).toContain("Continue with Google, like on your Mac");
    expect(google.indexOf('action="/sign-in/google"')).toBeLessThan(
      google.indexOf('action="/sign-in/apple"'),
    );

    // Without a hint or when Apple is disabled, nothing changes.
    const plain = signInBody({ appleSignIn: true, hiddenFields: "", reauthorization: false });
    expect(plain).not.toContain("like on your Mac");
    expect(plain.indexOf('action="/sign-in/apple"')).toBeLessThan(
      plain.indexOf('action="/sign-in/google"'),
    );

    const noApple = signInBody({
      appleSignIn: false,
      hiddenFields: "",
      providerHint: "apple",
      reauthorization: false,
    });
    expect(noApple).not.toContain("like on your Mac");
    expect(noApple).toContain('action="/sign-in/google"');
  });
});

describe("App Review sign-in", () => {
  const hiddenFields = '<input type="hidden" name="oauth_query" value="q">';

  it("folds the email form under the providers only when the server offers it, including to confirm it's you", () => {
    for (const reauthorization of [false, true]) {
      const ordinary = signInBody({ appleSignIn: true, hiddenFields, reauthorization });
      expect(ordinary).not.toContain("/sign-in/app-review");
      expect(ordinary).not.toContain('type="password"');
      expect(ordinary).not.toContain("Sign in with email");

      const offered = signInBody({
        appleSignIn: true,
        appReviewSignIn: true,
        hiddenFields,
        reauthorization,
      });
      expect(offered).toContain(reauthorization ? "Confirm it’s you" : "Sign in to Opensteer");
      expect(offered).toMatch(
        /<details><summary class="fine">Sign in with email<\/summary><form class="form" method="post" action="\/sign-in\/app-review"><input type="hidden" name="oauth_query" value="q">/u,
      );
      expect(offered).toContain('name="email"');
      expect(offered).toContain('name="password"');
      // Folded away below Apple and Google, which stay the page's first choices.
      expect(offered.indexOf('action="/sign-in/apple"')).toBeLessThan(
        offered.indexOf("Sign in with email"),
      );
      expect(offered.indexOf('action="/sign-in/google"')).toBeLessThan(
        offered.indexOf("Sign in with email"),
      );
    }
  });

  it("has its own page for a refused attempt, carrying the request and offering nothing else", () => {
    const review = appReviewSignInBody({
      failure: "Email or password is incorrect.",
      hiddenFields,
    });
    expect(review).toContain('action="/sign-in/app-review"');
    expect(review).toContain('name="oauth_query" value="q"');
    expect(review).toContain("Email or password is incorrect.");
    expect(review).not.toContain("/sign-in/google");
    expect(review).not.toContain("/sign-in/apple");
  });
});

describe("consent page", () => {
  it("lends Opensteer's mark only to Opensteer's own apps", () => {
    const page = (official: boolean) =>
      consentBody({
        account: { displayName: null, email: "owner@example.test" },
        client: { name: "Opensteer", official },
        grants: [{ icon: "person", text: "Your email address" }],
        oauthQuery: "q",
      });
    expect(page(true)).toContain("device--app");
    // A Deployment named "Opensteer" still asks beside a plain server.
    expect(page(false)).not.toContain("device--app");
    expect(page(false)).not.toContain('class="orb');
    expect(page(false)).toContain("Allow Opensteer?");
  });
});
