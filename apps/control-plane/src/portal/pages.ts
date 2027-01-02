import {
  appleMark,
  avatar,
  brandMark,
  escapeHtml,
  frame,
  googleMark,
  icon,
  identity,
  renderBrowserPage,
  statusMark,
  statusPageBody,
  tile,
  type BrowserPageFonts,
  type BrowserPageIcon,
} from "@opensteer/shared/browserPage";
import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";
import {
  accountSignInProviderLabel,
  desktopReturn,
  openDesktopAppLabel,
  openDesktopAppUrl,
  type AccountSignInProvider,
} from "@opensteer/core";
import {
  cantOpenText,
  runsOnName,
  cloudWords,
  companySignInHint,
  type CantOpenCase,
  type CantOpenReason,
  type Opensteer,
} from "@opensteer/control-plane-protocol";
import type { ConsentGrant } from "../account/account-oauth.js";
import { denyFraming } from "./browser-http.js";
import { deviceWord, isHandheld, type BrowserPlatform } from "./platform.js";

/**
 * Every page either vhost of this process renders. Routes decide *which* page
 * and with what facts; the words and markup of each moment live here, so the
 * Account host and the website read as one product, in the app's setup frame.
 *
 * The policy allows the inline stylesheet and this origin's own fonts, and
 * nothing else. A page that needs a script passes its own policy with a nonce, and
 * `sendBrowserPage` adds the one script every page has.
 */
export const browserPageContentSecurityPolicy = `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; ${denyFraming}`;

export function browserPagePolicyWithScript(nonce: string, extra: readonly string[] = []): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "font-src 'self'",
    ...extra,
    "base-uri 'none'",
    denyFraming,
  ].join("; ");
}

/**
 * Every page listens for its own end, so a browser asks for it again instead of keeping it.
 * `unload=(self)` in `secureBrowserResponse` is what lets a page listen for that.
 */
const asksAgain = 'addEventListener("unload",()=>{})';
const firstTaskPrefix = "opensteer.first-task:";
// Every Account sign-out lands on the welcome in the same tab.
const signedOut = `${asksAgain};
try {
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i);
    if (key?.startsWith(${JSON.stringify(firstTaskPrefix)})) sessionStorage.removeItem(key);
  }
} catch {}
if (location.hash.startsWith("#job=")) history.replaceState(history.state, "", location.pathname + location.search);`;

const scriptSource = (text: string) =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

const defaultSource = scriptSource(asksAgain);
const signedOutSource = scriptSource(signedOut);

function policyWithAsksAgain(policy: string, source: string): string {
  const directives = policy.split("; ");
  const scripts = directives.findIndex((directive) => directive.startsWith("script-src "));
  if (scripts === -1) directives.push(`script-src ${source}`);
  else directives[scripts] += ` ${source}`;
  return directives.join("; ");
}

export function sendBrowserPage(
  reply: FastifyReply,
  page: {
    readonly body: string;
    readonly fonts: BrowserPageFonts | undefined;
    readonly policy?: string;
    readonly signedOut?: boolean;
    /** An origin the page's one action is about to need. */
    readonly preconnect?: string;
    /** An address the page goes on to by itself. The default policy lets it be an app's. */
    readonly refresh?: string;
    readonly title: string;
  },
): string {
  void reply
    .header("cache-control", "no-store")
    .header(
      "content-security-policy",
      policyWithAsksAgain(
        page.policy ?? browserPageContentSecurityPolicy,
        page.signedOut ? signedOutSource : defaultSource,
      ),
    )
    .type("text/html; charset=utf-8");
  return renderBrowserPage({
    body: `${page.body}<script>${page.signedOut ? signedOut : asksAgain}</script>`,
    title: page.title,
    ...(page.fonts ? { fonts: page.fonts } : {}),
    ...(page.preconnect ? { preconnect: page.preconnect } : {}),
    ...(page.refresh ? { refresh: page.refresh } : {}),
  });
}

/** The account signed in, and where its "Switch account" posts. */
export interface SignedInAccount {
  readonly email: string;
  /** Signing this browser out; Switch account posts here. */
  readonly signOutAction: string;
}

function accountFoot(account: SignedInAccount, end?: string) {
  return {
    start: identity({ email: account.email, switchAction: account.signOutAction }),
    ...(end ? { end } : {}),
  };
}

function script(nonce: string, source: string): string {
  return `<script nonce="${escapeHtml(nonce)}">${source}</script>`;
}

/* ---- Account host: authentication moments ---- */

export function accountFrontDoorBody(): string {
  return frame({
    art: brandMark("large"),
    title: "Opensteer account",
    content: `<div class="moves"><a class="btn btn--primary btn--large" href="/sign-in">Sign in</a></div>`,
  });
}

function providerButtons(input: {
  readonly apple: string | null;
  readonly google: string | null;
  /** The page that asks for a work email: one quiet link under the buttons. */
  readonly companySignInHref: string | undefined;
  readonly first: AccountSignInProvider | undefined;
}): string {
  if (!input.google && !input.apple && !input.companySignInHref) return "";
  const google = input.google ?? "";
  const apple = input.apple ?? "";
  const company = input.companySignInHref
    ? `<a class="foot-link" href="${escapeHtml(input.companySignInHref)}">Use your company sign-in</a>`
    : "";
  return `<div class="providers">${input.first === "google" ? `${google}${apple}` : `${apple}${google}`}${company}</div>`;
}

export function signInBody(input: {
  readonly hiddenFields: string;
  readonly reauthorization: boolean;
  readonly hostedOAuth?: boolean;
  /** The service owner's own app that asks (browser-app.ts), by the name its settings give it. */
  readonly browserApp?: string;
  readonly googleSignIn: boolean;
  readonly appleSignIn?: boolean;
  /** The App Review account's email form, folded away under the providers. */
  readonly appReviewSignIn?: boolean;
  readonly companySignInHref?: string;
  readonly providerHint?: AccountSignInProvider;
}): string {
  const hinted = input.providerHint === "apple" ? input.appleSignIn : input.googleSignIn;
  const activeHint = hinted && !input.hostedOAuth ? input.providerHint : undefined;
  const description = input.hostedOAuth
    ? "Sign in with the account you use in Opensteer."
    : activeHint
      ? `Continue with ${accountSignInProviderLabel(activeHint)}, like last time.`
      : input.reauthorization
        ? "Sign in again to continue."
        : input.browserApp
          ? `${input.browserApp} uses your Opensteer account. New here? This makes one.`
          : undefined;
  return frame({
    art: brandMark("large"),
    title: input.reauthorization
      ? "Confirm it’s you"
      : `Sign in to ${input.browserApp ?? "Opensteer"}`,
    ...(description ? { description } : {}),
    content: signInForms(input, activeHint),
  });
}

export const noSignIn = '<p role="alert">Sign-in is unavailable right now. Try again later.</p>';

export function signInForms(
  input: {
    readonly hiddenFields: string;
    readonly googleSignIn?: boolean;
    readonly appleSignIn?: boolean;
    readonly appReviewSignIn?: boolean;
    readonly companySignInHref?: string;
  },
  first?: AccountSignInProvider,
): string {
  const apple = input.appleSignIn
    ? `<form method="post" action="/sign-in/apple">${input.hiddenFields}<button class="btn btn--apple" type="submit">${appleMark()}Continue with Apple</button></form>`
    : null;
  const google = input.googleSignIn
    ? `<form method="post" action="/sign-in/google">${input.hiddenFields}<button class="btn" type="submit">${googleMark()}Continue with Google</button></form>`
    : null;
  const providers = providerButtons({
    apple,
    google,
    companySignInHref: input.companySignInHref,
    first,
  });
  if (!input.appReviewSignIn) return providers || noSignIn;
  // App Review must be reachable from a sheet without an address bar.
  if (!apple && !google)
    return `${appReviewSignInForm(input.hiddenFields, "btn btn--primary btn--large")}${providers}`;
  return `${providers}<details class="fold"><summary>${icon("chevron")}Sign in with email</summary>${appReviewSignInForm(input.hiddenFields, "btn btn--large")}</details>`;
}

/** "Use your company sign-in": the work email decides whose provider comes next. */
export function companySignInBody(input: {
  readonly hiddenFields: string;
  /** The email that was tried, and why it led nowhere. */
  readonly tried?: { readonly email: string; readonly failure: string };
  /** The choice of sign-ins. */
  readonly backHref: string;
}): string {
  return frame({
    art: brandMark("large"),
    title: "Use your company sign-in",
    description: "Enter your work email to continue to your company’s sign-in page.",
    content: `${signInFailure(input.tried?.failure)}<form class="form providers" method="post" action="/sign-in/company">${input.hiddenFields}<label class="field"><input type="email" name="email" aria-label="Work email" placeholder="Work email" autocomplete="username" maxlength="320" value="${escapeHtml(input.tried?.email ?? "")}" required autofocus></label><button class="btn btn--primary btn--large" type="submit">Continue</button><a class="foot-link" href="${escapeHtml(input.backHref)}">Sign in another way</a></form>`,
  });
}

/**
 * The person's company vouched for them, and an Account with their email is already there. It is
 * theirs only if they can sign in to it: they do that once, and connect the two.
 */
export function companyAccountExistsBody(input: {
  readonly hiddenFields: string;
  readonly googleSignIn: boolean;
  readonly appleSignIn: boolean;
}): string {
  return frame({
    art: brandMark("large"),
    title: "You already have an Opensteer account",
    description:
      "Sign in once the way you did before. Then connect your company sign-in to that account.",
    content: signInForms(input),
  });
}

/** Signed in the old way a moment ago: the one question before the company sign-in opens it too. */
export function connectCompanyBody(input: {
  readonly company: string;
  readonly email: string;
  readonly hiddenFields: string;
}): string {
  return frame({
    art: avatar(input.email, "large"),
    title: `Connect ${input.company}?`,
    description: `You’re signed in as ${input.email}. Your ${input.company} sign-in will open this account too.`,
    content: `<form class="providers" method="post" action="/sign-in/company/connect">${input.hiddenFields}<button class="btn btn--primary" type="submit">Connect ${escapeHtml(input.company)}</button></form>`,
  });
}

export interface CompanySignInProblem {
  readonly title: string;
  readonly detail: string;
  /** What the button back to the company sign-in says. */
  readonly label: string;
}
export const companySignInProblems = {
  unreachable: {
    title: "Can’t reach your company",
    detail: "Opensteer can’t reach your company’s sign-in right now. Ask your company’s IT team.",
    label: "Try again",
  },
  refused: {
    title: "Sign-in didn’t finish",
    detail:
      "Your company’s sign-in page didn’t confirm a work account of that company. Try again with your work account, or ask your IT team.",
    label: "Try again",
  },
  companyAccount: {
    title: "Use your company sign-in",
    detail: "This account signs in with your company, not with Apple or Google.",
    label: "Continue",
  },
} as const satisfies Record<string, CompanySignInProblem>;

export function companySignInProblemBody(problem: CompanySignInProblem, href: string): string {
  const { title, detail, label } = problem;
  return statusPageBody({ title, detail, mark: "alert", tone: "warn", action: { href, label } });
}

export function unavailableSignInBody(back: string): string {
  return statusPageBody({
    title: "This sign-in method isn’t available",
    mark: "alert",
    tone: "warn",
    action: { href: back, label: "Back to sign in" },
  });
}

function signInFailure(failure: string | undefined): string {
  return failure ? `<p class="alert alert__title" role="alert">${escapeHtml(failure)}</p>` : "";
}

function appReviewSignInForm(hiddenFields: string, buttonClass: string): string {
  return `<form class="form providers" method="post" action="/sign-in/app-review">${hiddenFields}<label class="field"><input type="email" name="email" aria-label="Email" placeholder="Email" autocomplete="username" required></label><label class="field"><input type="password" name="password" aria-label="Password" placeholder="Password" autocomplete="current-password" required></label><button class="${buttonClass}" type="submit">Sign in</button></form>`;
}

/**
 * The App Review account's own sign-in, at its own address (`/sign-in/app-review`): where a
 * refused attempt lands, with the request it carried, and the same form the sign-in page folds
 * under "Sign in with email".
 */
export function appReviewSignInBody(input: {
  readonly hiddenFields: string;
  readonly failure?: string;
}): string {
  return frame({
    art: brandMark("large"),
    title: "Sign in to Opensteer",
    content: `${signInFailure(input.failure)}${appReviewSignInForm(input.hiddenFields, "btn btn--primary btn--large")}`,
  });
}

/**
 * The one question an Opensteer app's sign-in asks in the browser: continue as the account
 * this browser is signed in with, or sign in as someone else. Another app's request names
 * itself and lists what it would be able to do.
 */
export function consentBody(input: {
  readonly account: { readonly email: string } | null;
  readonly client: {
    readonly name: string | null;
    readonly official: boolean;
    /** Which Opensteer app is asking, when it is one: the phone's or the computer's. */
    readonly application?: "desktop" | "mobile";
  };
  /** True when the request asks to delete the account. */
  readonly deleting: boolean;
  readonly grants: readonly ConsentGrant[];
  readonly oauthQuery: string;
  readonly platform: BrowserPlatform;
  readonly signInProvider?: AccountSignInProvider;
}): string {
  const moves = `<form class="providers" method="post" action="/consent"><input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}"><button class="btn btn--primary" type="submit" name="decision" value="accept">Continue</button><button class="btn" type="submit" name="decision" value="switch">Use another account</button></form>`;
  const signedInWith = input.signInProvider
    ? ` Signed in with ${accountSignInProviderLabel(input.signInProvider)}.`
    : "";
  if (input.client.official) {
    const device = consentDevice(input.client.application, input.platform);
    return frame({
      art: input.account ? avatar(input.account.email, "large") : brandMark("large"),
      title: input.account ? `Continue as ${input.account.email}?` : "Continue?",
      description: `${
        input.deleting
          ? `Opensteer on this ${device} asks to delete this account.`
          : `Opensteer on this ${device} signs in with this account.`
      }${signedInWith}`,
      content: moves,
    });
  }
  // Anything else asks under its own name, and never under Opensteer's mark.
  const asking = input.client.name ?? "this app";
  return frame({
    art: tile("server"),
    title: `Allow ${asking}?`,
    ...(input.account
      ? { description: `It signs in as ${input.account.email}.${signedInWith}` }
      : {}),
    content: `<ul class="grants" aria-label="${escapeHtml(asking)} will be able to">${input.grants
      .map(
        (grant) =>
          `<li class="grant${grant.danger ? " grant--danger" : ""}">${icon(grant.icon)}${escapeHtml(grant.text)}</li>`,
      )
      .join("")}</ul>${moves}`,
  });
}

/** The device the asking app runs on: a phone app is on a phone, a computer app on a computer. */
function consentDevice(
  application: "desktop" | "mobile" | undefined,
  platform: BrowserPlatform,
): string {
  if (application === "mobile") return isHandheld(platform) ? deviceWord(platform) : "phone";
  return isHandheld(platform) ? "computer" : deviceWord(platform);
}

/**
 * Makes a redirect to the desktop app the page a browser's sign-in ends on: it opens the app by
 * itself, and its button does where the browser didn't. Null for any other response.
 */
export function desktopReturnPage(reply: FastifyReply, fonts: BrowserPageFonts): string | null {
  const location = reply.getHeader("location");
  const ended = typeof location === "string" ? desktopReturn(location) : null;
  if (typeof location !== "string" || !ended) return null;
  reply.removeHeader("location");
  // Both this page's address and the app's carry one-use codes.
  void reply.code(200).header("referrer-policy", "no-referrer");
  return sendBrowserPage(reply, {
    body: statusPageBody({
      action: { href: location, label: openDesktopAppLabel },
      detail: ended.detail,
      mark: ended.signedIn ? "check" : "alert",
      title: ended.title,
      tone: ended.signedIn ? "ok" : "warn",
    }),
    fonts,
    refresh: location,
    title: `${ended.title} · Opensteer`,
  });
}

/**
 * A sign-in that ended with no app to answer: its page was used already or left open too long, or
 * its request never was one of ours. Which app asked isn't known by then, so it offers both the
 * desktop app and the browser, and opens neither by itself.
 */
export function signInEndedBody(input: {
  readonly expired: boolean;
  readonly platform: BrowserPlatform;
}): string {
  const computer = !isHandheld(input.platform);
  const openApp = computer
    ? `<a class="btn btn--primary btn--large" href="${openDesktopAppUrl}">${openDesktopAppLabel}</a>`
    : "";
  return frame({
    art: statusMark("warn", input.expired ? "clock" : "alert"),
    title: signInEndedTitle(input.expired),
    description: `Start again from the Opensteer ${computer ? "desktop app" : "app"}, or continue in the browser.`,
    content: `<div class="moves">${openApp}<a class="btn btn--large" href="/">Continue in browser</a></div>`,
  });
}

export function signInEndedTitle(expired: boolean): string {
  return expired ? "This sign-in page expired" : "Sign-in didn’t finish";
}

/* ---- The website: signed out ---- */

export interface SignInLinks {
  readonly appleSignIn: boolean;
  readonly companySignIn?: boolean;
  readonly googleSignIn: boolean;
  /** Where the person is taken once they are signed in; `/` without it. */
  readonly returnPath?: string;
  readonly signInPath: string;
}

/** Buttons that go straight to each provider's own sign-in; empty where there is none. */
export function signInLinks(input: SignInLinks): string {
  const back = input.returnPath ? { return: input.returnPath } : {};
  const href = (provider: AccountSignInProvider) =>
    escapeHtml(`${input.signInPath}?${new URLSearchParams({ provider, ...back })}`);
  return providerButtons({
    apple: input.appleSignIn
      ? `<a class="btn btn--apple" href="${href("apple")}">${appleMark()}Continue with Apple</a>`
      : null,
    google: input.googleSignIn
      ? `<a class="btn" href="${href("google")}">${googleMark()}Continue with Google</a>`
      : null,
    companySignInHref: input.companySignIn
      ? `${input.signInPath}?${new URLSearchParams({ provider: companySignInHint, ...back })}`
      : undefined,
    first: undefined,
  });
}

/** `/` signed out: the welcome, whose buttons go straight to Apple's or Google's sign-in. */
export function welcomeBody(
  input: Omit<SignInLinks, "returnPath"> & {
    readonly appReviewSignIn?: boolean;
    /** Where "Get the app" points; without it there is no link. */
    readonly getAppHref?: string;
  },
): string {
  const providers = signInLinks(input);
  const signIn =
    input.appReviewSignIn && !input.googleSignIn && !input.appleSignIn
      ? `<div class="providers"><a class="btn" href="${escapeHtml(input.signInPath)}">Sign in with email</a></div>`
      : providers || noSignIn;
  return frame({
    step: 0,
    art: brandMark("large"),
    title: "Welcome to Opensteer",
    description: "Sign in to use your agents from this browser.",
    content: `${signIn}<p class="fine">Already use Opensteer? Sign in with the same account.</p>`,
    ...(input.getAppHref
      ? {
          foot: {
            end: `<a class="foot-link" href="${escapeHtml(input.getAppHref)}">Get the app</a>`,
          },
        }
      : {}),
  });
}

/** One same-site step between a sign-out posted from Opensteer and this site's own cookie. */
export function signingOutBody(input: {
  readonly action: string;
  readonly nonce: string;
  /** The Opensteer address the sign-out came from, which signs out only its owner. */
  readonly route: string;
}): string {
  return `${frame({
    bare: true,
    art: brandMark("large"),
    title: "Signing out",
    content: `<form id="sign-out" method="post" action="${escapeHtml(input.action)}"><input type="hidden" name="route" value="${escapeHtml(input.route)}"><noscript><button class="btn btn--primary btn--large" type="submit">Sign out</button></noscript></form>`,
  })}${script(input.nonce, 'document.getElementById("sign-out").submit()')}`;
}

/* ---- The website: where the agents run, and setting it up ---- */

const downloadLabels: Readonly<Record<BrowserPlatform, string>> = {
  android: "Download Opensteer",
  ipad: "Download Opensteer",
  iphone: "Download Opensteer",
  linux: "Download Opensteer",
  mac: "Download for Mac",
  other: "Download Opensteer",
  windows: "Download for Windows",
};

/** Linux has a server install to run oneself, and no app to download. */
const linuxServerGuide = "https://github.com/steerlabs/opensteer/blob/main/deploy/home/README.md";

/** Moves the tab on once `/` would open Opensteer, asking every few seconds. */
export const statePath = "/state";
function pollScript(): string {
  return `const poll=async()=>{try{const response=await fetch(${JSON.stringify(statePath)},{cache:"no-store",credentials:"same-origin"});if(response.ok&&(await response.json()).ready){location.replace("/");return}}catch{}setTimeout(poll,3000)};setTimeout(poll,3000);`;
}

/**
 * Signed in with no Opensteer yet: your computer, free while it's awake, or a Cloud Computer
 * at the price checkout sells now, always on. On a phone, which can't run agents, and on Linux,
 * which has no app to download, the computer choice says how to set it up elsewhere and waits.
 */
export function whereBody(input: {
  readonly account: SignedInAccount;
  readonly checkoutHref: string | null;
  /** What checkout sells a Cloud Computer for now, as one line; null while it sells none. */
  readonly cloudPrice: { readonly price: string; readonly interval: string | null } | null;
  readonly downloadUrl: string | null;
  readonly nonce: string;
  readonly platform: BrowserPlatform;
}): string {
  const linux = input.platform === "linux";
  const cloud = input.cloudPrice && input.checkoutHref ? input.cloudPrice : null;
  const choice = (inputs: {
    readonly id: "computer" | "cloud";
    readonly icon: BrowserPageIcon;
    readonly title: string;
    readonly badge?: string;
    readonly subtitle: string;
    readonly facts: readonly (readonly [string, string])[];
    readonly short: string;
  }) =>
    `<label class="choice"><input class="choice__input" type="radio" name="where" id="where-${inputs.id}" value="${inputs.id}"${inputs.id === "computer" ? " checked" : ""}><span class="choice__head"><span class="choice__icon">${icon(inputs.icon)}</span><span class="choice__names"><span class="choice__title">${escapeHtml(inputs.title)}${inputs.badge ? `<span class="choice__badge">${escapeHtml(inputs.badge)}</span>` : ""}</span><span class="choice__subtitle">${escapeHtml(inputs.subtitle)}</span><span class="choice__short">${escapeHtml(inputs.short)}</span></span><span class="choice__radio" aria-hidden="true"></span></span><span class="choice__rule"></span><span class="choice__facts">${inputs.facts
      .map(
        ([label, value]) =>
          `<span class="choice__label">${escapeHtml(label)}</span><span class="choice__value">${value}</span>`,
      )
      .join("")}</span></label>`;
  const computer = choice({
    id: "computer",
    icon: "laptop",
    title: "Your computer",
    badge: "Recommended",
    subtitle: "Mac or Windows PC",
    facts: [
      ["Cost", '<span class="choice__price">Free</span>'],
      ["Runs", "While that computer is awake"],
      ["Uses", "Its apps and files"],
    ],
    short: "Free · while it’s awake",
  });
  const cloudChoice = cloud
    ? choice({
        id: "cloud",
        icon: "cloud",
        title: "Cloud Computer",
        subtitle: "Nothing to install",
        facts: [
          [
            "Cost",
            `<span class="choice__price">${escapeHtml(cloud.price)}${cloud.interval ? `<span class="choice__interval"> a ${escapeHtml(cloud.interval)}</span>` : ""}</span>`,
          ],
          ["Runs", "Always on"],
          ["Uses", "Its own browser"],
        ],
        short: `${cloud.price}${cloud.interval ? ` a ${cloud.interval}` : ""} · always on`,
      })
    : "";
  const choices = `<fieldset class="choices"><legend class="visually-hidden">Where your agents run</legend>${computer}${cloudChoice}</fieldset>`;
  const checkout = cloud
    ? `<a class="btn btn--primary" data-for="cloud" href="${escapeHtml(input.checkoutHref!)}">${escapeHtml(cloudWords("cloud.checkout"))}</a>`
    : "";
  if (linux || isHandheld(input.platform)) {
    const where = input.downloadUrl ? shortUrl(input.downloadUrl) : null;
    const install = `<p class="lead" data-for-text="computer">${linux ? "The app is for Mac and Windows." : "A phone can’t run agents."} On your Mac or PC, ${
      where ? `open <strong>${escapeHtml(where)}</strong> and ` : ""
    }sign in with ${escapeHtml(input.account.email)}.${
      linux
        ? ` Or <a href="${linuxServerGuide}" target="_blank" rel="noopener">set it up on a Linux server</a>.`
        : ""
    }</p><p class="fine">This tab moves on by itself once it’s set up.</p>`;
    const copy = input.downloadUrl
      ? `<button class="btn btn--primary" data-for="computer" id="copy-link" type="button">Copy download link</button>`
      : "";
    return `${frame({
      step: 1,
      ...(linux ? { width: "wide" as const } : {}),
      title: "Where should your agents run?",
      description: "You can reach them from this browser and your phone either way.",
      content: `${choices}${install}`,
      foot: accountFoot(input.account, `${copy}${checkout}`),
    })}${script(
      input.nonce,
      `${pollScript()}${
        input.downloadUrl
          ? `const copy=document.getElementById("copy-link");copy.addEventListener("click",async()=>{try{await navigator.clipboard.writeText(${JSON.stringify(input.downloadUrl)});copy.textContent="Link copied"}catch{copy.textContent=${JSON.stringify(input.downloadUrl)}}});`
          : ""
      }`,
    )}`;
  }
  // The download opens in a new tab; this one goes on to the install steps and waits.
  const download = input.downloadUrl
    ? `<a class="btn btn--primary" data-for="computer" id="download" href="${escapeHtml(input.downloadUrl)}" target="_blank" rel="noopener">${escapeHtml(downloadLabels[input.platform])}</a>`
    : "";
  return `${frame({
    step: 1,
    width: "wide",
    title: "Where should your agents run?",
    description: "You can reach them from this browser and your phone either way.",
    content: choices,
    foot: accountFoot(input.account, `${download}${checkout}`),
  })}${script(
    input.nonce,
    `${pollScript()}${
      input.downloadUrl
        ? `document.getElementById("download").addEventListener("click",()=>setTimeout(()=>location.assign("/install"),300));`
        : ""
    }`,
  )}`;
}

/** `opensteer.com/download`: a download link as a person would type it. */
function shortUrl(url: string): string {
  const parsed = new URL(url);
  return `${parsed.host.replace(/^www\./u, "")}${parsed.pathname === "/" ? "" : parsed.pathname}`;
}

const thisDevice: Readonly<Record<BrowserPlatform, string>> = {
  android: "this computer",
  ipad: "this computer",
  iphone: "this computer",
  linux: "this computer",
  mac: "this Mac",
  other: "this computer",
  windows: "this PC",
};

/** After the download starts: how to install it here, and a wait that opens Opensteer. */
export function installBody(input: {
  readonly account: SignedInAccount;
  readonly downloadUrl: string | null;
  readonly nonce: string;
  readonly platform: BrowserPlatform;
}): string {
  const email = escapeHtml(input.account.email);
  const steps =
    input.platform === "mac"
      ? [
          "Open the Opensteer download.",
          "Drag Opensteer into Applications.",
          `Open Opensteer and sign in with ${email}.`,
        ]
      : input.platform === "windows"
        ? [
            "Open the Opensteer installer from your downloads.",
            "Follow the installer. Opensteer opens when it finishes.",
            `Sign in with ${email}.`,
          ]
        : [
            "Install Opensteer from your downloads.",
            "Open Opensteer from your apps.",
            `Sign in with ${email}.`,
          ];
  const again = input.downloadUrl
    ? `<p class="fine">Download didn’t start? <a href="${escapeHtml(input.downloadUrl)}" target="_blank" rel="noopener">Download again</a></p>`
    : "";
  return `${frame({
    step: 2,
    title: `Install Opensteer on ${thisDevice[input.platform]}`,
    description: "Your download has started.",
    content: `<ol class="numbered">${steps.map((step) => `<li>${step}</li>`).join("")}</ol><div class="wait" role="status"><span class="spinner" aria-hidden="true"></span><span class="wait__words"><span class="wait__title">Waiting for Opensteer to open</span><span class="wait__detail">This page opens your agents when it’s ready.</span></span></div>${again}<noscript><p class="fine"><a href="/">Check again</a></p></noscript>`,
    foot: accountFoot(input.account, `<a class="btn btn--ghost" href="/">Back</a>`),
  })}${script(input.nonce, pollScript())}`;
}

/* ---- The website: opening Opensteer ---- */

/** This tab's own name for what one account's person wrote as their first task. */
export const firstTaskKey = (accountId: string) => firstTaskPrefix + accountId;

/**
 * Sends the first task along behind the `#` of the address it opens: only the browser reads that,
 * so it is in no request, and an Opensteer that doesn't know it opens as ever.
 */
function takeFirstTask(key: string): string {
  const name = JSON.stringify(key);
  return `try{const job=sessionStorage.getItem(${name});if(job&&performance.getEntriesByType("navigation")[0]?.type!=="back_forward"){sessionStorage.removeItem(${name});document.getElementById("open").action+="#job="+encodeURIComponent(job)}}catch{}`;
}

/**
 * The step between `/` and arriving in Opensteer: a one-use grant posted to that computer's
 * route. The script posts it at once, unless the person came back to this page, when it waits
 * for them; without scripts the button does.
 */
/**
 * Hands a one-use grant to Opensteer at its address. The grant is spent the moment it's posted,
 * so the page never posts it twice: back from Opensteer, its button asks this site, at `again`,
 * for a new one instead.
 */
export function openingBody(input: {
  readonly action: string;
  readonly again: string;
  readonly grant: string;
  /** Where this tab keeps a first task written while the computer was made (`firstTaskKey`). */
  readonly firstTaskKey?: string;
  readonly name: string;
  readonly nonce: string;
}): string {
  return `${frame({
    bare: true,
    art: `<span class="orb orb--large orb--breathing" aria-hidden="true"></span>`,
    title: "Opening Opensteer",
    description: `on ${input.name}`,
    content: `<form id="open" method="post" action="${escapeHtml(input.action)}"><input type="hidden" name="grant" value="${escapeHtml(input.grant)}"><noscript><button class="btn btn--primary btn--large" type="submit">Open Opensteer</button></noscript></form><form id="open-again" method="post" action="${escapeHtml(input.again)}" hidden><button class="btn btn--primary btn--large" type="submit">Open Opensteer</button></form>`,
  })}${script(
    input.nonce,
    `${input.firstTaskKey ? takeFirstTask(input.firstTaskKey) : ""}const again=()=>{document.getElementById("open").remove();document.getElementById("open-again").hidden=false};const visit=performance.getEntriesByType("navigation")[0];if(visit&&visit.type==="back_forward")again();else document.getElementById("open").submit();addEventListener("pageshow",(event)=>{if(event.persisted)again()});`,
  )}`;
}

/**
 * A computer that just took over can be listed before its route is ready. Stay on the
 * explanation, asking only for its status. The usual handoff opens it in this same tab.
 * One that was just started is asked for `startingFor` more milliseconds; then `/` says how it is.
 */
function retryOpening(deploymentId: string, startingFor?: number): string {
  const url = `${statePath}?deploymentId=${encodeURIComponent(deploymentId)}`;
  return `
    const ends = ${startingFor === undefined ? "Infinity" : `Date.now() + ${startingFor}`};
    const delays = ${startingFor === undefined ? "[3000, 5000, 10000, 15000, 25000]" : "[4000]"};
    let timer, pending;
    function schedule() {
      clearTimeout(timer);
      pending?.abort();
      pending = undefined;
      if (!document.hidden && delays.length) timer = setTimeout(check, delays[0]);
    }
    async function check() {
      if (document.hidden) return;
      ${startingFor === undefined ? "delays.shift();" : ""}
      const request = pending = new AbortController();
      timer = setTimeout(() => request.abort(), 8000);
      let opening;
      try {
        const response = await fetch(${JSON.stringify(url)}, {
          cache: "no-store", credentials: "same-origin", signal: request.signal
        });
        if (response.ok) opening = (await response.json()).opening;
      } catch {}
      if (pending !== request) return;
      clearTimeout(timer);
      pending = undefined;
      const over = Date.now() > ends;
      if (opening === "open" || opening === "stop" || over || !delays.length) {
        document.removeEventListener("visibilitychange", schedule);
        if ((opening === "open" || (over && opening !== "stop")) && !document.hidden) location.replace("/");
        return;
      }
      schedule();
    }
    document.addEventListener("visibilitychange", schedule);
    schedule();
  `;
}

/** How long after a start its silence is still the start, as an app waits for one that wakes. */
export const startingWindowMs = 6 * 60_000;
const usualStartMs = 90_000;
// The words of an app that waits (`workspaceReturnLabel`).
const waking = "Waking, usually under a minute.";
const stillWaking = "Still waking, can take 5 minutes.";

/** A Cloud Computer that was just started: it opens here by itself once it answers. */
export function startingBody(input: {
  readonly account: SignedInAccount;
  readonly accountHref: string;
  readonly deploymentId: string;
  readonly elapsedMs: number;
  readonly nonce: string;
}): string {
  const usual = usualStartMs - input.elapsedMs;
  return `${frame({
    art: `<span class="orb orb--large orb--breathing" aria-hidden="true"></span>`,
    title: "Your Cloud Computer is starting",
    description: usual > 0 ? waking : stillWaking,
    content: `<div class="moves"><a class="btn btn--primary btn--large" href="/">Try again</a></div>`,
    foot: accountFoot(
      input.account,
      `<a class="btn btn--ghost" href="${escapeHtml(input.accountHref)}">Account</a>`,
    ),
  })}${script(
    input.nonce,
    `${
      usual > 0
        ? `const words=document.querySelector(".frame__description");words.setAttribute("role","status");setTimeout(()=>{words.textContent=${JSON.stringify(stillWaking)}},${usual});`
        : ""
    }${retryOpening(input.deploymentId, startingWindowMs - input.elapsedMs)}`,
  )}`;
}

/** Why Opensteer can't be opened right now, and what fixes it, in every app's words. */
export function cantOpenBody(input: {
  readonly retry?: { readonly deploymentId: string; readonly nonce: string };
  readonly account: SignedInAccount;
  readonly accountHref: string;
  /** The Cloud Computer page, when this service has Cloud Computers. */
  readonly cloudHref: string | null;
  /** Whether this person can buy one now. Nobody else is told of them. */
  readonly cloudOffered: boolean;
  /** What it runs on, so the words fit it. */
  readonly kind: Opensteer["kind"];
  /** The computer Opensteer runs on, when the Account knows it. */
  readonly computer: string | null;
  readonly reason: CantOpenReason;
  /** What a stopped Cloud Computer's own page says of it. */
  readonly cloudReason?: string;
  readonly billingNotice?: string;
}): string {
  const words = cantOpenText(input.reason, input.kind, {
    cloudReason: input.cloudReason,
    name: runsOnName(input.kind, input.computer),
  });
  const more =
    words.case === "asleep" && input.cloudHref && input.cloudOffered
      ? `<p class="tips__more">Want agents that are always on? <a href="${escapeHtml(input.cloudHref)}">See Cloud Computer</a></p>`
      : "";
  const move =
    words.case === "cloud-stopped" && input.cloudHref
      ? `<a class="btn btn--primary btn--large" href="${escapeHtml(input.cloudHref)}">Go to Cloud Computer</a>`
      : `<a class="btn btn--primary btn--large" href="/">Try again</a>`;
  const page = frame({
    art: cantOpenArt[words.case],
    title: words.title,
    description: words.detail,
    content: `${input.billingNotice ?? ""}<div class="moves">${move}</div><details class="tips" open><summary>${icon("chevron")}${escapeHtml(words.help.label)}</summary><div class="tips__body"><ul class="tips__list">${words.help.tips
      .map((tip) => `<li>${escapeHtml(tip)}</li>`)
      .join("")}</ul>${more}</div></details>`,
    foot: accountFoot(
      input.account,
      `<a class="btn btn--ghost" href="${escapeHtml(input.accountHref)}">Account</a>`,
    ),
  });
  return input.retry
    ? page + script(input.retry.nonce, retryOpening(input.retry.deploymentId))
    : page;
}

/** What each can't-open page shows of the computer, and how it is. */
const cantOpenArt: Readonly<Record<CantOpenCase, string>> = {
  asleep: tile("laptop", { icon: "moon", tone: "warn" }),
  paused: tile("laptop", { icon: "pause", tone: "muted" }),
  "computer-unreachable": tile("laptop", { icon: "alert", tone: "warn" }),
  "server-unreachable": tile("server", { icon: "alert", tone: "warn" }),
  "not-responding": tile("cloud", { icon: "alert", tone: "warn" }),
  "cloud-stopped": tile("cloud", { icon: "pause", tone: "muted" }),
};

/** How an Opensteer stands, in a word or two, beside its name. */
export function opensteerStatus(
  opensteer: Opensteer,
  now: Date = new Date(),
): {
  readonly label: string;
  readonly tone: "busy" | "muted" | "ok" | "warn";
} {
  // A person's computer is Awake or Asleep; a Cloud Computer or a server never sleeps, so it
  // is On or Not responding. The same words every Opensteer app shows.
  if ("open" in opensteer.reach)
    return { label: opensteer.kind === "computer" ? "Awake" : "On", tone: "ok" };
  if (opensteer.reach.cant === "asleep") {
    const { entry } = opensteer;
    const seen =
      (entry.reachability === "routed" ? entry.lastSeenAt?.observedAt : undefined) ??
      entry.mainComputer?.lastSeenAt;
    return { label: seen ? `Asleep · seen ${seenAgo(seen, now)}` : "Asleep", tone: "warn" };
  }
  if (opensteer.reach.cant === "unreachable" && opensteer.kind !== "computer")
    return { label: "Not responding", tone: "warn" };
  return {
    paused: { label: "Signed out there", tone: "muted" },
    unreachable: { label: "Can’t be reached", tone: "warn" },
    "not-responding": { label: "Not responding", tone: "warn" },
    "cloud-stopped": { label: "Stopped", tone: "muted" },
  }[opensteer.reach.cant] as { readonly label: string; readonly tone: "muted" | "warn" };
}

/** When a computer was last seen, as the apps say it: "5m", "3h", "2d", then "Sep 13". */
function seenAgo(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const elapsed = Math.max(0, now.getTime() - at);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (elapsed < minute) return "now";
  if (elapsed < hour) return `${Math.floor(elapsed / minute)}m`;
  if (elapsed < day) return `${Math.floor(elapsed / hour)}h`;
  if (elapsed < 7 * day) return `${Math.floor(elapsed / day)}d`;
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(
    at,
  );
}

const opensteerIcons = { cloud: "cloud", computer: "laptop", server: "server" } as const;

/** The control that opens an Opensteer: a post for a computer's route, a link for an address. */
function openControl(
  opensteer: Opensteer,
  connectPath: (id: string) => string,
  inner: { readonly className: string; readonly label: string },
): string | null {
  if (!("open" in opensteer.reach)) return null;
  return opensteer.reach.open === "origin"
    ? `<a class="${inner.className}" href="${escapeHtml(opensteer.reach.origin)}">${inner.label}</a>`
    : `<form method="post" action="${escapeHtml(connectPath(opensteer.entry.id))}"><button class="${inner.className}" type="submit">${inner.label}</button></form>`;
}

/**
 * An account from before one Opensteer per account, with more than one that can be opened:
 * the one fallback, a plain list to choose from.
 */
export function chooseBody(input: {
  readonly account: SignedInAccount;
  readonly accountHref: string;
  readonly connectPath: (id: string) => string;
  readonly opensteers: readonly Opensteer[];
}): string {
  const rows = input.opensteers
    .map((opensteer) => {
      const status = opensteerStatus(opensteer);
      const name = escapeHtml(opensteer.entry.name);
      const control = openControl(opensteer, input.connectPath, {
        className: "row__name",
        label: name,
      });
      return `<li class="row"><span class="row__icon">${icon(opensteerIcons[opensteer.kind])}</span><span class="row__text"><span class="row__title">${control ?? name}</span><span class="row__detail${status.tone === "warn" ? " row__detail--warn" : ""}">${escapeHtml(status.label)}</span></span>${control ? `<span class="row__go" aria-hidden="true">${icon("chevron")}</span>` : ""}</li>`;
    })
    .join("");
  return frame({
    title: "Choose which Opensteer to open",
    content: `<ul class="panel">${rows}</ul>`,
    foot: accountFoot(
      input.account,
      `<a class="btn btn--ghost" href="${escapeHtml(input.accountHref)}">Account</a>`,
    ),
  });
}

/* ---- The website: the account page ---- */

export function accountBody(input: {
  readonly account: SignedInAccount;
  readonly signInProvider?: AccountSignInProvider;
  /** The Opensteer the agents run on; null with none yet, `choose` with more than one. */
  readonly opensteer: Opensteer | "choose" | null;
  /** The person has a browser that Opensteer runs for them, without a Cloud Computer. */
  readonly browser?: boolean;
  readonly connectPath: (id: string) => string;
  readonly billingNotice?: string;
  readonly cloud: {
    readonly plan: string;
    readonly renews: string | null;
    readonly billingHref: string | null;
    readonly pageHref: string;
  } | null;
  readonly deleteHref: string;
}): string {
  const who = `<div class="row">${avatar(input.account.email, "medium")}<span class="row__text"><span class="row__title">${escapeHtml(input.account.email)}</span>${
    input.signInProvider
      ? `<span class="row__detail">Signed in with ${escapeHtml(accountSignInProviderLabel(input.signInProvider))}</span>`
      : ""
  }</span></div>`;
  let place: string;
  if (input.opensteer === null && input.browser) {
    // They came for the browser alone, and have never heard of agents.
    place = "";
  } else if (input.opensteer === null) {
    place = `<div class="row"><span class="row__icon">${icon("laptop")}</span><span class="row__text"><span class="row__title">Your agents don’t run anywhere yet</span></span><span class="row__trailing"><a class="btn" href="/">Choose where</a></span></div>`;
  } else if (input.opensteer === "choose") {
    place = `<div class="row"><span class="row__icon">${icon("laptop")}</span><span class="row__text"><span class="row__title">Your agents run on more than one computer</span></span><span class="row__trailing"><a class="btn" href="/">Open Opensteer</a></span></div>`;
  } else {
    const opensteer = input.opensteer;
    const status = opensteerStatus(opensteer);
    const open = openControl(opensteer, input.connectPath, {
      className: "btn btn--primary",
      label: "Open Opensteer",
    });
    place = `<div class="row"><span class="row__icon">${icon(opensteerIcons[opensteer.kind])}</span><span class="row__text"><span class="row__detail">Your agents run on</span><span class="row__title">${escapeHtml(runsOnName(opensteer.kind, opensteer.computer).start)}<span class="row__status"><span class="dot dot--${status.tone}" aria-hidden="true"></span>${escapeHtml(status.label)}</span></span></span>${open ? `<span class="row__trailing">${open}</span>` : `<span class="row__trailing"><a class="btn" href="/">Why?</a></span>`}</div>`;
  }
  const cloud = input.cloud
    ? `<div class="row"><span class="row__icon">${icon("cloud")}</span><span class="row__text">${input.cloud.billingHref ? '<span class="row__detail">Plan</span>' : ""}<span class="row__title">${escapeHtml(input.cloud.plan)}${input.cloud.renews ? ` · ${escapeHtml(input.cloud.renews)}` : ""}</span><a class="row__detail" href="${escapeHtml(input.cloud.pageHref)}">Cloud Computer settings</a></span>${input.cloud.billingHref ? `<span class="row__trailing"><a class="btn" href="${escapeHtml(input.cloud.billingHref)}">Manage billing</a></span>` : ""}</div>`
    : "";
  const leave = `<div class="panel"><div class="row"><span class="row__text"><span class="row__title">Sign out of this website</span><span class="row__detail">Your apps stay signed in, on every device.</span></span><span class="row__trailing"><form method="post" action="${escapeHtml(input.account.signOutAction)}"><button class="btn" type="submit">Sign out</button></form></span></div><div class="row"><span class="row__text"><span class="row__title">Delete account</span><span class="row__detail">You’ll see what goes before anything is deleted.</span></span><span class="row__trailing"><a class="btn btn--danger" href="${escapeHtml(input.deleteHref)}">Delete account…</a></span></div></div>`;
  return frame({
    title: "Account",
    content: `${input.billingNotice ?? ""}<div class="panel">${who}${place}${cloud}</div>${leave}`,
  });
}

export function openPhoneBody(input: {
  readonly nonce: string;
  readonly platform: BrowserPlatform;
  readonly scheme: string;
  readonly iosAppUrl?: string;
  readonly androidAppUrl?: string;
}): string {
  const apple = input.iosAppUrl
    ? { href: input.iosAppUrl, label: "Get it on the App Store" }
    : null;
  const google = input.androidAppUrl
    ? { href: input.androidAppUrl, label: "Get it on Google Play" }
    : null;
  // The store for this phone first and alone where it's known; both where it isn't.
  const stores =
    input.platform === "iphone" || input.platform === "ipad"
      ? [apple]
      : input.platform === "android"
        ? [google]
        : [apple, google];
  const store = stores
    .filter((entry) => entry !== null)
    .map(
      (entry, index) =>
        `<a class="btn${index === 0 ? " btn--primary" : ""}" href="${escapeHtml(entry.href)}">${escapeHtml(entry.label)}</a>`,
    )
    .join("");
  return `${frame({
    title: "Use Opensteer on this phone",
    description: "Get the app, then sign in with the same account you use on your computer.",
    content: `<p id="provider-hint" class="lead" hidden></p><a id="open-app" class="btn btn--primary btn--large" hidden>Open in Opensteer</a><p id="incomplete" class="fine" hidden>This link is incomplete. Scan the code on your computer again.</p>`,
    foot: { end: `<a class="btn" href="/">Use it in the browser</a>${store}` },
  })}${script(
    input.nonce,
    `
    const match = /^#d=(dep_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:&p=([^&#]*))?$/i.exec(location.hash);
    if (match) {
      const hint = match[2] === "apple" || match[2] === "google" ? match[2] : null;
      const destination = ${JSON.stringify(input.scheme + ":/open?d=")} + match[1] + (hint ? "&p=" + hint : "");
      if (hint) {
        const note = document.getElementById("provider-hint");
        if (note) {
          note.textContent = "Continue with " + (hint === "apple" ? "Apple" : "Google") + ", like on your computer.";
          note.hidden = false;
        }
      }
      const button = document.getElementById("open-app");
      button.href = destination;
      button.hidden = false;
      location.href = destination;
    } else if (location.hash) {
      document.getElementById("incomplete").hidden = false;
    }`,
  )}`;
}

export function portalRestartBody(signInHref: string): string {
  return statusPageBody({
    action: { href: signInHref, label: "Start again" },
    detail: "It expired, or it started in another browser.",
    mark: "clock",
    title: "That sign-in didn’t finish",
    tone: "warn",
  });
}

export function deleteAccountBody(input: {
  readonly billingNotice?: string;
  readonly action: string;
  readonly computers: readonly string[];
  /** Ties the button to the sign-in this page was shown to; see `deleteConfirmation`. */
  readonly confirm: string;
  readonly email: string;
  /**
   * Why this page is shown again: the last attempt failed after it may have turned remote
   * access off, or the page it came from was for an earlier sign-in.
   */
  readonly again?: "failed" | "signed-in-again";
  readonly keepHref: string;
  readonly servers: readonly string[];
  /** The person has their own Cloud Computer, which is deleted with the account. */
  readonly cloudComputer?: boolean;
  readonly given?: boolean;
  /** The person has a browser that Opensteer runs for them, without a Cloud Computer. */
  readonly browser?: boolean;
  /** True when Opensteer still runs on a computer, which can export a copy first. */
  readonly mainComputerCurrent?: boolean;
}): string {
  const fact = (mark: BrowserPageIcon, text: string, tone?: "ok" | "gone") =>
    `<li>${icon(mark, tone ? `icon--${tone}` : undefined)}<span>${escapeHtml(text)}</span></li>`;
  const names = (items: readonly string[]) =>
    items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  const facts = [
    ...(input.computers.length
      ? [
          fact(
            "check",
            `${names(input.computers)} ${input.computers.length === 1 ? "keeps" : "keep"} Opensteer, with ${input.computers.length === 1 ? "its" : "their"} files and tasks.`,
            "ok",
          ),
          fact(
            "x",
            `Your phone and browsers can no longer reach ${input.computers.length === 1 ? "it" : "them"}.`,
            "gone",
          ),
          fact(
            "x",
            `${input.computers.length === 1 ? "It’s" : "They’re"} removed from your account, and any move to another computer in progress is deleted.`,
            "gone",
          ),
          fact(
            "x",
            "Apps you connected through Opensteer’s sign-in need connecting again.",
            "gone",
          ),
        ]
      : []),
    ...(input.servers.length
      ? [fact("x", `${names(input.servers)} stop accepting sign-in with this account.`, "gone")]
      : []),
    ...(input.cloudComputer
      ? [
          fact(
            "x",
            input.given
              ? `Your Cloud Computer is deleted with it. ${cloudWords("cloud.delete.saveFirst")}`
              : `Your Cloud Computer is deleted with it. ${cloudWords("cloud.delete.linux")}`,
            "gone",
          ),
          fact(
            "x",
            input.given
              ? cloudWords("cloud.delete.givenWithAccount")
              : `${cloudWords("cloud.delete.billing")} ${cloudWords("cloud.deletion.copies")} ${cloudWords("cloud.delete.paymentDetails")}`,
            "gone",
          ),
          fact("x", "Your account itself is deleted at once.", "gone"),
        ]
      : []),
    ...(input.browser
      ? [
          fact(
            "x",
            "Your cloud browser is deleted with it, including its tabs, bookmarks, history and sign-ins.",
            "gone",
          ),
        ]
      : []),
    fact("signOut", "Every device is signed out."),
  ];
  const again =
    input.again === "failed"
      ? `<div class="alert" role="alert"><p class="alert__title">Your account wasn’t deleted.</p><p class="lead">Your other devices may already be unable to reach your computers. Try again, or sign in again on each computer.</p></div>`
      : input.again === "signed-in-again"
        ? `<div class="alert" role="alert"><p class="alert__title">Nothing was deleted.</p><p class="lead">This browser signed in again since that page opened. Check the account below before you delete it.</p></div>`
        : "";
  const exportHint = input.mainComputerCurrent
    ? input.cloudComputer && input.given
      ? `<p class="lead">To export, open Settings → Account on a computer and choose Download.</p>`
      : `<p class="lead">To keep a copy of your data, export it in Opensteer on your computer first.</p>`
    : "";
  return frame({
    title: "Delete your Opensteer account?",
    description: `This permanently deletes ${input.email}. It can’t be undone.`,
    content: `${input.billingNotice ?? ""}${again}<ul class="facts">${facts.join("")}</ul>${exportHint}<form id="delete-account" method="post" action="${escapeHtml(input.action)}"><input type="hidden" name="confirm" value="${escapeHtml(input.confirm)}"></form>`,
    foot: {
      start: identity({ email: input.email }),
      end: `<a class="btn btn--ghost" href="${escapeHtml(input.keepHref)}">Keep account</a><button class="btn btn--destructive" form="delete-account" type="submit">Delete account</button>`,
    },
  });
}

export function accountDeletedBody(
  input: {
    /** A Cloud Computer was deleted with it; Opensteer finishes its deletion after the account. */
    readonly cloudComputer?: boolean;
    readonly given?: boolean;
    /** So was a browser that Opensteer ran for the person, without a Cloud Computer. */
    readonly browser?: boolean;
  } = {},
): string {
  const browser = input.browser ? "Your cloud browser is being deleted too. " : "";
  return statusPageBody({
    detail: input.cloudComputer
      ? input.given
        ? `${cloudWords("cloud.delete.givenWithAccount")} ${browser}You can close this tab.`
        : `Opensteer is finishing your Cloud Computer’s deletion. ${cloudWords("cloud.deleted.linux")} ${cloudWords("cloud.delete.billing")} ${cloudWords("cloud.deletion.copies")} ${cloudWords("cloud.delete.paymentDetails")} ${browser}You can close this tab.`
      : `${browser}You can close this tab.`,
    mark: "check",
    title: "Your Opensteer account is deleted",
    tone: "ok",
  });
}

export function differentAccountBody(retryHref: string): string {
  return statusPageBody({
    action: { href: retryHref, label: "Try again" },
    detail: "Nothing was deleted. Sign in with the account you want to delete.",
    mark: "person",
    title: "That’s a different account",
    tone: "warn",
  });
}

/**
 * The popup a computer's Opensteer opens to join this account. The computer names
 * itself over `postMessage`; until it does, the page waits. Every later state
 * is drawn by the script toggling `data-state` and the `[data-when]` parts.
 */
export function personalLinkBody(input: {
  readonly account: { readonly email: string };
  readonly computerOrigin: string;
  readonly nonce: string;
  readonly script: string;
}): string {
  const host = new URL(input.computerOrigin).host;
  return `${frame({
    attributes: ' id="link" data-state="waiting" aria-live="polite"',
    art: tile("laptop"),
    title: "Link this computer",
    description: `Opensteer at ${host} asks to use your agents with ${input.account.email}.`,
    content: `<div class="moves"><button class="btn btn--primary btn--large" id="allow" type="button" disabled data-when="waiting ready linking"><span class="spinner" aria-hidden="true" data-when="waiting linking"></span>Link</button></div>
      <p class="lead" data-when="linked" hidden>You can close this window.</p>
      <p class="lead" data-when="failed" hidden>Start again from Opensteer.</p>
      <p class="lead" data-when="orphan" hidden>Open this from Opensteer’s Settings.</p>`,
    foot: { start: identity({ email: input.account.email }) },
  })}${script(input.nonce, input.script)}`;
}

/**
 * What a browser sees when a page request fails, in place of the JSON an API
 * caller gets. The words name what happened from the person's side; a
 * conflict's own message is already written for them.
 */
export function errorPageBody(input: {
  readonly back: { readonly href: string; readonly label: string };
  readonly message: string;
  readonly status: number;
}): { readonly body: string; readonly title: string } {
  const words =
    input.status === 404
      ? { detail: "That page isn’t here.", title: "Nothing here" }
      : input.status === 409
        ? { detail: input.message, title: "Not right now" }
        : input.status === 401
          ? { detail: "Your sign-in ended.", title: "Sign in again" }
          : input.status === 403
            ? { detail: "That came from somewhere this page doesn’t trust.", title: "Not allowed" }
            : input.status === 429
              ? { detail: "Wait a moment, then try again.", title: "Too many tries" }
              : input.status < 500
                ? { detail: "It may be incomplete or out of date.", title: "That link didn’t work" }
                : { detail: "Try again in a moment.", title: "Something went wrong" };
  return {
    body: statusPageBody({
      detail: words.detail,
      mark: "alert",
      title: words.title,
      tone: "warn",
      action: input.back,
    }),
    title: words.title,
  };
}
