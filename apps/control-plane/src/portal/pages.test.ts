import {
  cloudWords,
  type AccountDeploymentDirectoryEntry,
  type Opensteer,
} from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  accountBody,
  accountDeletedBody,
  accountFrontDoorBody,
  appReviewSignInBody,
  cantOpenBody,
  chooseBody,
  consentBody,
  deleteAccountBody,
  firstTaskKey,
  installBody,
  openingBody,
  opensteerStatus,
  openPhoneBody,
  signInBody,
  signingOutBody,
  welcomeBody,
  whereBody,
} from "./pages.js";

const account = { email: "sam@example.com", signOutAction: "/auth/sign-out" };
const plan = { price: "$20.00", interval: "month" };

/** The words a person reads: no markup, no scripts, entities decoded; " | " between blocks. */
function words(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gu, " ")
    .replace(/<(?:a|button|h1|li|p|summary)\b/gu, " | $&")
    .replace(/<[^>]+>/gu, " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replace(/\s+/gu, " ");
}

function opensteer(reach: Opensteer["reach"], kind: Opensteer["kind"] = "computer"): Opensteer {
  return {
    entry: { id: "dep_1", name: "Sam’s first Mac" } as AccountDeploymentDirectoryEntry,
    computer: "Sam’s Mac mini",
    kind,
    reach,
  };
}

it("calls it an Opensteer account on sign-in and deletion pages", () => {
  const linked = signInBody({
    googleSignIn: true,
    hiddenFields: "",
    reauthorization: false,
    hostedOAuth: true,
  });
  expect(linked).toContain("Sign in with the account you use in Opensteer.");
  expect(accountFrontDoorBody()).toContain(">Opensteer account</h1>");
  expect(accountDeletedBody()).toContain("Your Opensteer account is deleted");
});

it("adds one quiet link under the two buttons, and nothing where there is no company sign-in", () => {
  const link = (href: string) => `<a class="foot-link" href="${href}">Use your company sign-in</a>`;
  const signIn = {
    googleSignIn: true,
    appleSignIn: true,
    hiddenFields: "",
    reauthorization: false,
  };
  const offered = signInBody({ ...signIn, companySignInHref: "/sign-in/company?a=1&b=2" });
  expect(offered.replace(link("/sign-in/company?a=1&amp;b=2"), "")).toBe(signInBody(signIn));

  const welcome = { googleSignIn: true, appleSignIn: true, signInPath: "/auth/sign-in" };
  const website = welcomeBody({ ...welcome, companySignIn: true });
  expect(website.replace(link("/auth/sign-in?provider=company"), "")).toBe(welcomeBody(welcome));
  expect(website.indexOf("Continue with Google")).toBeLessThan(website.indexOf("company sign-in"));
});

describe("sign-in provider hint", () => {
  it("ignores hints for an unavailable Google sign-in and exposes the sole email form", () => {
    const input = {
      googleSignIn: false,
      hiddenFields: "",
      providerHint: "google",
      reauthorization: false,
    } as const;
    const email = signInBody({ ...input, appReviewSignIn: true });
    expect(email).not.toContain("Google");
    expect(email).not.toContain("<details");
    expect(email).toContain('action="/sign-in/app-review"');
    const apple = signInBody({ ...input, appleSignIn: true });
    expect(apple).toContain("Continue with Apple");
    expect(apple).not.toContain("Google");
    const unavailable = signInBody(input);
    expect(unavailable).not.toContain("<form");
    expect(unavailable).toContain("Sign-in is unavailable");
  });

  it("orders the hinted provider first with a single advice line and keeps both providers available", () => {
    const apple = signInBody({
      googleSignIn: true,
      appleSignIn: true,
      hiddenFields: "",
      providerHint: "apple",
      reauthorization: false,
    });
    expect(apple).toContain("Continue with Apple, like last time.");
    expect(apple.indexOf('action="/sign-in/apple"')).toBeLessThan(
      apple.indexOf('action="/sign-in/google"'),
    );

    const google = signInBody({
      googleSignIn: true,
      appleSignIn: true,
      hiddenFields: "",
      providerHint: "google",
      reauthorization: true,
    });
    expect(google).toContain("Continue with Google, like last time.");
    expect(google.indexOf('action="/sign-in/google"')).toBeLessThan(
      google.indexOf('action="/sign-in/apple"'),
    );

    // Without a hint or when Apple is disabled, nothing changes.
    const plain = signInBody({
      googleSignIn: true,
      appleSignIn: true,
      hiddenFields: "",
      reauthorization: false,
    });
    expect(plain).not.toContain("like last time");
    expect(plain.indexOf('action="/sign-in/apple"')).toBeLessThan(
      plain.indexOf('action="/sign-in/google"'),
    );

    const noApple = signInBody({
      googleSignIn: true,
      appleSignIn: false,
      hiddenFields: "",
      providerHint: "apple",
      reauthorization: false,
    });
    expect(noApple).not.toContain("like last time");
    expect(noApple).toContain('action="/sign-in/google"');
  });
});

describe("App Review sign-in", () => {
  const hiddenFields = '<input type="hidden" name="oauth_query" value="q">';

  it("folds the email form under the providers only when the server offers it, including to confirm it's you", () => {
    for (const reauthorization of [false, true]) {
      const ordinary = signInBody({
        googleSignIn: true,
        appleSignIn: true,
        hiddenFields,
        reauthorization,
      });
      expect(ordinary).not.toContain("/sign-in/app-review");
      expect(ordinary).not.toContain('type="password"');
      expect(ordinary).not.toContain("Sign in with email");

      const offered = signInBody({
        googleSignIn: true,
        appleSignIn: true,
        appReviewSignIn: true,
        hiddenFields,
        reauthorization,
      });
      expect(offered).toContain(reauthorization ? "Confirm it’s you" : "Sign in to Opensteer");
      expect(offered).toMatch(
        /<details class="fold"><summary>.*Sign in with email<\/summary><form class="form providers" method="post" action="\/sign-in\/app-review"><input type="hidden" name="oauth_query" value="q">/u,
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

describe("the question an app's sign-in asks", () => {
  const consent = (input: Partial<Parameters<typeof consentBody>[0]> = {}) =>
    consentBody({
      account: { email: "owner@example.test" },
      client: { application: "desktop", name: "Opensteer", official: true },
      deleting: false,
      grants: [{ icon: "person", text: "Your email address" }],
      oauthQuery: "q",
      platform: "mac",
      ...input,
    });

  it("asks Opensteer's own apps only whether to continue as the account signed in", () => {
    const page = consent({ signInProvider: "google" });
    expect(page).toContain("Continue as owner@example.test?");
    expect(words(page)).toContain(
      "Opensteer on this Mac signs in with this account. Signed in with Google.",
    );
    expect(page).toContain('name="decision" value="accept">Continue</button>');
    expect(page).toContain('name="decision" value="switch">Use another account</button>');
    expect(page).not.toContain('value="deny"');
    expect(page).toContain('name="oauth_query" value="q"');
  });

  it("names the device the asking app runs on, never a Mac that isn't one", () => {
    expect(words(consent({ platform: "windows" }))).toContain("Opensteer on this PC signs in");
    expect(words(consent({ platform: "linux" }))).toContain("Opensteer on this computer signs in");
    const phone = consent({
      client: { application: "mobile", name: "Opensteer", official: true },
      platform: "iphone",
    });
    expect(words(phone)).toContain("Opensteer on this iPhone signs in");
    expect(words(consent({ deleting: true }))).toContain(
      "Opensteer on this Mac asks to delete this account.",
    );
  });

  it("lends Opensteer's mark only to Opensteer's own apps", () => {
    const other = consent({ client: { name: "Opensteer", official: false } });
    // A Deployment named "Opensteer" still asks under its own name, beside a plain server.
    expect(other).toContain("Allow Opensteer?");
    expect(other).toContain("Your email address");
    expect(other).not.toContain("avatar--large");
    expect(consent()).toContain("avatar--large");
  });
});

describe("the website signed out", () => {
  it("only links to available methods, including a single email sign-in", () => {
    const input = { googleSignIn: false, appleSignIn: false, signInPath: "/auth/sign-in" };
    const email = welcomeBody({ ...input, appReviewSignIn: true });
    expect(email).toContain('href="/auth/sign-in">Sign in with email');
    expect(email).not.toContain("provider=");
    const apple = welcomeBody({ ...input, appleSignIn: true });
    expect(apple).toContain("provider=apple");
    expect(apple).not.toContain("provider=google");
    expect(welcomeBody(input)).toContain("Sign-in is unavailable");
  });
  it("goes straight to Apple's or Google's sign-in, offering Apple only where it's set up", () => {
    const page = welcomeBody({
      googleSignIn: true,
      appleSignIn: true,
      signInPath: "/auth/sign-in",
    });
    expect(page).toContain('href="/auth/sign-in?provider=apple"');
    expect(page).toContain('href="/auth/sign-in?provider=google"');
    expect(page).toContain("Welcome to Opensteer");
    expect(page).not.toContain("Get the app");
    const noApple = welcomeBody({
      googleSignIn: true,
      appleSignIn: false,
      getAppHref: "https://example.com/download",
      signInPath: "/auth/sign-in",
    });
    expect(noApple).not.toContain("provider=apple");
    expect(noApple).toContain('href="https://example.com/download">Get the app</a>');
  });

  it("signs out from Opensteer's own address by posting again from this one", () => {
    const page = signingOutBody({
      action: "/auth/sign-out",
      nonce: "n0",
      route: 'https://connect-1.connect.test"<',
    });
    expect(page).toContain(
      '<form id="sign-out" method="post" action="/auth/sign-out"><input type="hidden" name="route" value="https://connect-1.connect.test&quot;&lt;">',
    );
    expect(page).toContain('<script nonce="n0">document.getElementById("sign-out").submit()');
    expect(page).toContain("<noscript>");
  });
});

describe("where the agents run", () => {
  const where = (input: Partial<Parameters<typeof whereBody>[0]> = {}) =>
    whereBody({
      account,
      checkoutHref: "/cloud-computer/checkout",
      cloudPrice: plan,
      downloadUrl: "https://example.com/download",
      nonce: "n0",
      platform: "mac",
      ...input,
    });

  it("offers this computer free and a Cloud Computer at the price checkout sells", () => {
    const page = where();
    expect(page).toContain("Where should your agents run?");
    expect(words(page)).toContain("Your computer Recommended Mac or Windows PC");
    expect(words(page)).toContain("$20.00 a month");
    expect(page).toContain(
      '<a class="btn btn--primary" data-for="computer" id="download" href="https://example.com/download" target="_blank" rel="noopener">Download for Mac</a>',
    );
    expect(page).toContain('data-for="cloud" href="/cloud-computer/checkout"');
    expect(page).toContain('location.assign("/install")');
    expect(where({ platform: "windows" })).toContain(">Download for Windows</a>");
  });

  it("promises no download on Linux, and names the server install there is", () => {
    const page = where({ platform: "linux" });
    expect(words(page)).toContain(
      "The app is for Mac and Windows. On your Mac or PC, open example.com/download and sign in with sam@example.com. Or | set it up on a Linux server .",
    );
    expect(page).toContain("/deploy/home/README.md");
    expect(page).not.toContain('id="download"');
    expect(page).toContain('fetch("/state"');
  });

  it("offers no Cloud Computer while checkout sells none, and no download it doesn't have", () => {
    const page = where({ checkoutHref: null, cloudPrice: null, downloadUrl: null });
    expect(page).not.toContain("Cloud Computer");
    expect(page).not.toContain("Download");
    // One can be given to them while they look at this page.
    expect(page).toContain('fetch("/state"');
  });

  it("tells a phone how to set up a computer, and waits for it", () => {
    const page = where({ platform: "iphone" });
    expect(words(page)).toContain(
      "A phone can’t run agents. On your Mac or PC, open example.com/download and sign in with sam@example.com.",
    );
    expect(page).toContain(">Copy download link</button>");
    expect(page).not.toContain('id="download"');
    expect(page).toContain('fetch("/state"');
  });
});

describe("installing Opensteer", () => {
  it("says how to install it on this computer and waits for it to open", () => {
    const mac = installBody({
      account,
      downloadUrl: "https://example.com/download",
      nonce: "n0",
      platform: "mac",
    });
    expect(mac).toContain("Install Opensteer on this Mac");
    expect(words(mac)).toContain("Drag Opensteer into Applications.");
    expect(words(mac)).toContain("Open Opensteer and sign in with sam@example.com.");
    expect(mac).toContain('fetch("/state"');
    expect(mac).toContain('<noscript><p class="fine"><a href="/">Check again</a>');
    const pc = installBody({ account, downloadUrl: null, nonce: "n0", platform: "windows" });
    expect(pc).toContain("Install Opensteer on this PC");
    expect(pc).not.toContain("Applications");
    expect(pc).not.toContain("Download again");
    expect(installBody({ account, downloadUrl: null, nonce: "n0", platform: "linux" })).toContain(
      "Install Opensteer on this computer",
    );
  });
});

describe("opening Opensteer", () => {
  it("posts the one-use grant to that computer, waiting for the person when they came back", () => {
    const page = openingBody({
      action: "https://connect-1.example.test/v1/auth/session-exchange",
      again: "/deployments/dep_1/connect",
      grant: 'g"<',
      name: "Sam’s <Mac>",
      nonce: "n0",
    });
    expect(page).toContain(
      '<form id="open" method="post" action="https://connect-1.example.test/v1/auth/session-exchange">',
    );
    expect(page).toContain('name="grant" value="g&quot;&lt;"');
    expect(page).toContain("on Sam’s &lt;Mac&gt;");
    expect(page).toContain('"back_forward"');
    expect(page).not.toContain("frame__bar");
    // Back on this page, the spent grant is gone and its button asks this site for a new one.
    const again = page.slice(page.indexOf('<form id="open-again"'));
    expect(again).toMatch(
      /^<form id="open-again" method="post" action="\/deployments\/dep_1\/connect" hidden><button[^>]*type="submit">Open Opensteer<\/button><\/form>/u,
    );
    expect(page).toContain('document.getElementById("open").remove()');
  });

  it("takes a first task written meanwhile along behind the address, once and not on the way back", () => {
    const key = firstTaskKey("acct_1");
    const page = openingBody({
      action: "https://connect-1.example.test/v1/auth/session-exchange",
      again: "/deployments/dep_1/connect",
      firstTaskKey: key,
      grant: "g",
      name: "Cloud",
      nonce: "n0",
    });
    const script = /<script nonce="n0">([\s\S]*)<\/script>/u.exec(page)![1]!;
    const open = (kept: Map<string, string>, type: string) => {
      const form = { action: "https://home.test/x", remove: () => {}, submit: () => {} };
      runInNewContext(script, {
        addEventListener: () => {},
        document: { getElementById: () => form },
        performance: { getEntriesByType: () => [{ type }] },
        sessionStorage: {
          getItem: (name: string) => kept.get(name) ?? null,
          removeItem: (name: string) => kept.delete(name),
        },
      });
      return form.action;
    };
    const kept = new Map([[key, "News & weather"]]);
    expect(open(kept, "back_forward")).toBe("https://home.test/x");
    expect(open(kept, "navigate")).toBe("https://home.test/x#job=News%20%26%20weather");
    expect(open(kept, "navigate")).toBe("https://home.test/x");
  });

  it("says why it can't open and what fixes it, in the apps' words", () => {
    const cant = (
      reason: Parameters<typeof cantOpenBody>[0]["reason"],
      cloudHref: string | null,
      kind: Parameters<typeof cantOpenBody>[0]["kind"] = "computer",
      cloudReason?: string,
      cloudOffered = true,
    ) =>
      words(
        cantOpenBody({
          account,
          accountHref: "/account",
          cloudHref,
          cloudOffered,
          kind,
          computer: "Sam’s Mac mini",
          reason,
          ...(cloudReason ? { cloudReason } : {}),
        }),
      );
    expect(cant("asleep", "/cloud-computer")).toContain(
      "Sam’s Mac mini is asleep | Wake it to use your agents. | Try again | Can’t wake it?",
    );
    expect(cant("asleep", "/cloud-computer")).toContain("See Cloud Computer");
    expect(cant("asleep", null)).not.toContain("Cloud Computer");
    expect(cant("asleep", "/cloud-computer", "computer", undefined, false)).not.toContain(
      "Cloud Computer",
    );
    expect(cant("paused", null)).toContain("Opensteer is paused on Sam’s Mac mini");
    expect(cant("paused", null)).toContain(
      "Your agents start again as soon as you sign in there with this same account.",
    );
    expect(cant("unreachable", null)).toContain(
      "Sam’s Mac mini can’t be reached | Open Opensteer on it and sign in with this same account.",
    );
    // A server is never told to open Opensteer on it, or to wake.
    const server = cant("unreachable", null, "server");
    expect(server).toContain(
      "Can’t reach Sam’s Mac mini | It may be off or offline. Try again in a minute.",
    );
    expect(server).toContain("Check that Opensteer is running on it.");
    expect(server).not.toMatch(/asleep|wake|sign in with/iu);
    const cloud = cant("not-responding", null, "cloud");
    expect(cloud).toContain("Your Cloud Computer isn’t responding");
    expect(cloud).toContain("We haven’t checked your latest files yet.");
    expect(cloud).toContain("If this keeps happening, contact support from opensteer.com/help.");
    expect(cloud).not.toContain("asleep");
    const stopped = cant("cloud-stopped", "/cloud-computer", "cloud", "The last payment failed.");
    expect(stopped).not.toContain("Your tasks and files are safe.");
    expect(stopped).toContain("If this keeps happening, contact support from opensteer.com/help.");
    expect(stopped).toContain(
      "Your Cloud Computer is stopped | The last payment failed. | Go to Cloud Computer",
    );
    expect(cant("cloud-stopped", null, "cloud")).toContain(
      "Its page in your account says why, and how to start it again.",
    );
    // The account is named at the foot, never inside a sentence.
    for (const reason of ["asleep", "paused", "unreachable"] as const) {
      const page = cant(reason, null);
      expect(page.split("sam@example.com")).toHaveLength(2);
      expect(page).toContain("sam@example.com | Switch account | Account");
    }
  });
});

describe("choosing an Opensteer", () => {
  it("opens a computer by posting, an address by linking, and offers nothing it can't open", () => {
    const page = chooseBody({
      account,
      accountHref: "/account",
      connectPath: (id) => `/deployments/${id}/connect`,
      opensteers: [
        opensteer({ open: "route" }),
        opensteer({ open: "origin", origin: "https://studio.example.test" }, "server"),
        opensteer({ cant: "asleep" }),
      ],
    });
    expect(page).toContain("Choose which Opensteer to open");
    expect(page).toContain(
      '<form method="post" action="/deployments/dep_1/connect"><button class="row__name" type="submit">Sam’s first Mac</button></form>',
    );
    expect(page).toContain('<a class="row__name" href="https://studio.example.test">');
    // Here it is the Opensteer that is chosen, by its own name.
    expect(words(page)).toContain("Sam’s first Mac Asleep");
  });
});

describe("how an Opensteer is", () => {
  it("says a person's computer is Awake or Asleep, and anything always on is On", () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const seen = (observedAt: string) =>
      ({
        id: "dep_1",
        name: "Sam’s Mac mini",
        reachability: "routed",
        lastSeenAt: { expiresAt: observedAt, observedAt },
        mainComputer: null,
      }) as unknown as AccountDeploymentDirectoryEntry;
    const label = (one: Opensteer) => opensteerStatus(one, now).label;
    expect(label(opensteer({ open: "route" }))).toBe("Awake");
    expect(label(opensteer({ open: "route" }, "cloud"))).toBe("On");
    expect(label(opensteer({ open: "origin", origin: "https://box.example.test" }, "cloud"))).toBe(
      "On",
    );
    expect(label(opensteer({ open: "origin", origin: "https://box.example.test" }, "server"))).toBe(
      "On",
    );
    expect(label(opensteer({ cant: "not-responding" }, "cloud"))).toBe("Not responding");
    expect(label(opensteer({ cant: "unreachable" }, "server"))).toBe("Not responding");
    expect(label(opensteer({ cant: "asleep" }))).toBe("Asleep");
    const asleep = (observedAt: string) =>
      label({
        computer: null,
        entry: seen(observedAt),
        kind: "computer",
        reach: { cant: "asleep" },
      });
    expect(asleep("2026-12-17T11:55:00.000Z")).toBe("Asleep · seen 5m");
    expect(asleep("2026-12-17T09:00:00.000Z")).toBe("Asleep · seen 3h");
    expect(asleep("2026-09-13T09:00:00.000Z")).toBe("Asleep · seen Sep 13");
  });
});

describe("the account page", () => {
  const base = {
    account,
    connectPath: (id: string) => `/deployments/${id}/connect`,
    cloud: null,
    deleteHref: "/account/delete",
  };

  it("says where the agents run, opens it, and signs only this browser out", () => {
    const page = accountBody({
      ...base,
      opensteer: opensteer({ open: "route" }),
      signInProvider: "google",
    });
    expect(words(page)).toContain("sam@example.com Signed in with Google");
    expect(words(page)).toContain("Your agents run on Sam’s Mac mini Awake");
    expect(page).toContain(
      '<form method="post" action="/deployments/dep_1/connect"><button class="btn btn--primary" type="submit">Open Opensteer</button></form>',
    );
    expect(words(page)).toContain(
      "Sign out of this website Your apps stay signed in, on every device.",
    );
    expect(page).toContain('href="/account/delete">Delete account…</a>');
    expect(page).not.toContain("Plan");
  });

  it("shows the Cloud Computer's plan and billing, and a computer not set up yet", () => {
    const cloud = accountBody({
      ...base,
      cloud: {
        billingHref: "/cloud-computer/billing",
        pageHref: "/cloud-computer",
        plan: "$20.00 a month",
        renews: "renews January 16",
      },
      opensteer: opensteer({ open: "route" }, "cloud"),
    });
    expect(words(cloud)).toContain("Plan $20.00 a month · renews January 16");
    expect(cloud).toContain('href="/cloud-computer/billing">Manage billing</a>');
    expect(words(cloud)).toContain("Your agents run on Your Cloud Computer On");
    expect(words(accountBody({ ...base, opensteer: null }))).toContain(
      "Your agents don’t run anywhere yet",
    );
    // Somebody with only a browser isn't asked about agents.
    expect(words(accountBody({ ...base, browser: true, opensteer: null }))).not.toContain("agents");
    expect(accountBody({ ...base, opensteer: opensteer({ cant: "asleep" }) })).not.toContain(
      "Open Opensteer",
    );
  });
});

describe("opening Opensteer on a phone", () => {
  const phone = (platform: Parameters<typeof openPhoneBody>[0]["platform"]) =>
    openPhoneBody({
      androidAppUrl: "https://play.example.test/opensteer",
      iosAppUrl: "https://apps.example.test/opensteer",
      nonce: "n0",
      platform,
      scheme: "com.opensteer.app",
    });

  it("offers this phone's store first, and the browser second", () => {
    expect(phone("iphone")).toContain("Get it on the App Store");
    expect(phone("iphone")).not.toContain("Google Play");
    expect(phone("android")).toContain("Get it on Google Play");
    expect(phone("android")).not.toContain("App Store");
    expect(phone("other")).toContain("App Store");
    expect(phone("other")).toContain("Google Play");
    expect(phone("iphone")).toContain('<a class="btn" href="/">Use it in the browser</a>');
    expect(
      openPhoneBody({ nonce: "n0", platform: "iphone", scheme: "com.opensteer.app" }),
    ).not.toContain("App Store");
  });
});

describe("the page that deletes an account", () => {
  const base = {
    action: "/account/delete",
    computers: [],
    confirm: "c0",
    email: "sam@example.com",
    keepHref: "/account",
    servers: [],
  };

  it("carries what it was shown for, and says when a later sign-in stopped it", () => {
    expect(deleteAccountBody({ ...base, confirm: 'c"<' })).toContain(
      '<form id="delete-account" method="post" action="/account/delete"><input type="hidden" name="confirm" value="c&quot;&lt;"></form>',
    );
    expect(words(deleteAccountBody(base))).not.toContain("Nothing was deleted");
    expect(words(deleteAccountBody({ ...base, again: "signed-in-again" }))).toContain(
      "Nothing was deleted. | This browser signed in again since that page opened. Check the account below before you delete it.",
    );
  });

  it.each([false, true])(
    "shows what to save before deleting a gift with the account (current %s)",
    (mainComputerCurrent) => {
      const before = deleteAccountBody({
        ...base,
        cloudComputer: true,
        given: true,
        mainComputerCurrent,
      });
      const warning = escapeHtml(
        "Save your files to another computer first. Export in Settings doesn’t include Ubuntu files outside Agent home or unsent drafts. Keep the download private. Don’t share it.",
      );
      expect(before).toContain(warning);
      expect(before.indexOf(warning)).toBeLessThan(before.indexOf('<form id="delete-account"'));
      expect(before).not.toContain("To keep a copy of your data");
      expect(accountDeletedBody({ cloudComputer: true, given: true })).not.toContain(warning);
    },
  );

  it("describes a given computer separately when deleting the entire account", () => {
    for (const body of [
      deleteAccountBody({ ...base, cloudComputer: true, given: true }),
      accountDeletedBody({ cloudComputer: true, given: true }),
    ]) {
      expect(body).toContain("We delete your Cloud Computer, its disks and their copies.");
      expect(body).toContain("This takes a while.");
      expect(body).not.toMatch(
        /Stripe|subscription|three days|account stays|refund|workers|Linux workspace|backup/iu,
      );
    }
  });

  it("says before confirming what deleting its Cloud Computer with it promises", () => {
    const body = deleteAccountBody({ ...base, cloudComputer: true });
    for (const promise of [
      "Your Cloud Computer is deleted with it.",
      "If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.",
      "Save any work you need to another computer first.",
      // The same promise as deleting only the Cloud Computer.
      cloudWords("cloud.delete.billing"),
      "We delete your Cloud Computer, its disks and their copies. This takes a while.",
      "We ask Stripe to delete the customer record when no other subscription needs it.",
      "Stripe keeps its own records of past payments.",
      "Your account itself is deleted at once.",
    ])
      expect(body).toContain(escapeHtml(promise));
    expect(body).not.toMatch(
      /three days|Opensteer deletes the computer|and its backups|payment details kept with Stripe/iu,
    );
    expect(cloudWords("cloud.delete.body")).toContain(cloudWords("cloud.delete.billing"));
    expect(body).toContain('<form id="delete-account" method="post" action="/account/delete">');
    expect(body).toContain('href="/account">Keep account</a>');
    expect(body).toContain('form="delete-account" type="submit">Delete account</button>');
    // Never a promise the code doesn't keep: no automatic refund, no order it doesn't enforce.
    expect(body).not.toContain("nothing more is charged");
    expect(body).not.toContain("refunds it in full");
    expect(body).not.toContain("then Opensteer");
  });

  it("says what a computer keeps and what goes", () => {
    const body = words(deleteAccountBody({ ...base, computers: ["Sam’s Mac mini"] }));
    expect(body).toContain("Sam’s Mac mini keeps Opensteer, with its files and tasks.");
    expect(body).toContain("Your phone and browsers can no longer reach it.");
    expect(body).toContain(
      "It’s removed from your account, and any move to another computer in progress is deleted.",
    );
    expect(body).not.toMatch(/backup/iu);
    const two = words(deleteAccountBody({ ...base, computers: ["Sam’s Mac mini", "Work Mac"] }));
    expect(two).toContain(
      "They’re removed from your account, and any move to another computer in progress is deleted.",
    );
  });

  it("says once the account is deleted that its Cloud Computer's deletion is being finished", () => {
    const body = accountDeletedBody({ cloudComputer: true });
    expect(body).toContain("Your Opensteer account is deleted");
    expect(body).toContain(escapeHtml("Opensteer is finishing your Cloud Computer’s deletion."));
    expect(body).toContain(
      "This includes any Linux workspace (Ubuntu) it had, with its files and extra computers.",
    );
    expect(body).toContain(escapeHtml(cloudWords("cloud.delete.billing")));
    expect(body).toContain(
      escapeHtml("We delete your Cloud Computer, its disks and their copies. This takes a while."),
    );
    expect(body).toContain(
      escapeHtml(
        "We ask Stripe to delete the customer record when no other subscription needs it. Stripe keeps its own records of past payments.",
      ),
    );
    expect(body).not.toMatch(/three days|its disk, its backups|payment details kept with Stripe/iu);
    // Without a Cloud Computer the pages say nothing about one.
    expect(accountDeletedBody()).not.toContain("Cloud Computer");
    expect(deleteAccountBody(base)).not.toContain("Cloud Computer");
    expect(accountDeletedBody()).not.toContain("Linux workspace");
    expect(deleteAccountBody(base)).not.toContain("Linux workspace");
  });

  it.each([
    { browser: true, cloudComputer: false },
    { browser: true, cloudComputer: true },
    { browser: false, cloudComputer: true },
    { browser: false, cloudComputer: false },
  ])("says what goes for somebody with %o", (has) => {
    const before = words(deleteAccountBody({ ...base, ...has }));
    const after = words(accountDeletedBody(has));
    const said = (page: string, sentence: string) => page.includes(sentence);
    expect(
      said(
        before,
        "Your cloud browser is deleted with it, including its tabs, bookmarks, history and sign-ins.",
      ),
    ).toBe(has.browser);
    expect(said(after, "Your cloud browser is being deleted too. You can close this tab.")).toBe(
      has.browser,
    );
    expect(said(before, "Your Cloud Computer is deleted with it.")).toBe(has.cloudComputer);
    expect(said(after, "Cloud Computer")).toBe(has.cloudComputer);
    expect(after).toContain("You can close this tab.");
  });
});

it("never says what the product doesn't call things", () => {
  const pages = [
    accountFrontDoorBody(),
    signInBody({
      googleSignIn: true,
      appleSignIn: true,
      hiddenFields: "",
      hostedOAuth: true,
      reauthorization: true,
    }),
    welcomeBody({
      googleSignIn: true,
      appleSignIn: true,
      getAppHref: "https://x.test",
      signInPath: "/auth/sign-in",
    }),
    whereBody({
      account,
      checkoutHref: "/c",
      cloudPrice: plan,
      downloadUrl: "https://x.test/d",
      nonce: "n",
      platform: "windows",
    }),
    installBody({ account, downloadUrl: "https://x.test/d", nonce: "n", platform: "linux" }),
    ...(["asleep", "paused", "unreachable", "not-responding", "cloud-stopped"] as const).flatMap(
      (reason) =>
        (["cloud", "computer", "server"] as const).map((kind) =>
          cantOpenBody({
            account,
            accountHref: "/account",
            cloudHref: "/c",
            cloudOffered: true,
            kind,
            computer: "Box",
            reason,
          }),
        ),
    ),
    accountBody({
      account,
      cloud: null,
      connectPath: () => "/",
      deleteHref: "/d",
      opensteer: "choose",
    }),
    deleteAccountBody({
      action: "/d",
      cloudComputer: true,
      computers: ["Box"],
      confirm: "c0",
      email: "sam@example.com",
      again: "failed",
      keepHref: "/account",
      mainComputerCurrent: true,
      servers: ["Server"],
    }),
  ].map(words);
  for (const page of pages) {
    expect(page).not.toMatch(/\bhomes?\b|\bhosts?\b|main computer|deployment/iu);
    expect(page).not.toMatch(/Your Opensteers|Switch Opensteer/u);
    // "Account" names a page; inside a sentence it's an account.
    for (const sentence of page.split(" | ")) expect(sentence).not.toMatch(/[a-z,] Account\b/u);
  }
  // A PC or a Linux computer is never called a Mac.
  expect(pages[3]).not.toMatch(/\bMac\b(?! or Windows PC| and Windows| or PC)/u);
  expect(pages[4]).not.toContain("Mac");
});
