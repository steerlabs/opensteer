import {
  CloudComputerIdSchema,
  cloudWords,
  zoneWords,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  cloudComputerCheckoutBody,
  cloudComputerLandingBody,
  cloudComputerLineBody,
  cloudComputerRefusal,
  cloudComputerSetupBody,
  cloudComputerStartBody,
  cloudComputerUnavailableBody,
  zoneWordsScript,
  renewalNotice,
} from "./portal-pages.js";

const plan = {
  name: "Cloud Computer",
  currency: "usd",
  amountMinor: 2900,
  interval: "month" as const,
};
const id = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");
const words = (text: string) => escapeHtml(text);
const account = {
  accountHref: "/account",
  email: "sam@example.com",
  signOutAction: "/auth/sign-out",
};

function linux(
  state: LinuxWorkspace["state"],
  fields: Partial<LinuxWorkspace> = {},
  personal = false,
  silent = false,
  given = false,
  preview: { freeUntil: string } | null = null,
) {
  return cloudComputerLandingBody({
    account,
    preview,
    state: {
      kind: "computer",
      plan,
      openAction: preview ? "/open" : null,
      computer: {
        id,
        ...(personal ? { personalLinux: true } : {}),
        ...(silent ? { silent: true } : {}),
        ...(given ? { given: true } : {}),
        egress: "assigned",
        status: "ready",
        address: "https://a.home.example.test",
        workspace: {
          revision: 7,
          state,
          alwaysOn: false,
          keys: [],
          activeWorkers: 0,
          workerLimit: 2,
          ...fields,
        },
      },
    },
    refusal: null,
    notice: null,
  });
}

describe("Cloud Computer website pages", () => {
  it("keeps preview guests on the website through a resize, without changing other Cloud Computers", () => {
    const now = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    const next = { memoryGiB: 32, processors: 8, usdPerHour: 0.43 };
    const fields = { size: { now, next, big: next, mayGrowBig: false } };
    const preview = { freeUntil: "2030-03-07" };
    const guest = linux("running", fields, true, false, true, preview);
    expect(guest).not.toContain("Opensteer on your Mac or PC");
    expect(guest).toContain("Please use the website for now.");
    expect(guest).toContain('action="/open"');
    expect(guest).toContain("Restart now");
    const otherGuest = linux("running", fields, false, false, true, preview);
    expect(otherGuest).not.toMatch(/desktop or mobile app|Open Opensteer on your phone/u);
    const olderGift = linux("running", fields, true, false, true);
    const paid = linux("running", fields, true, false, false, preview);
    for (const ordinary of [olderGift, paid]) {
      expect(ordinary).toContain("Opensteer on your Mac or PC");
      expect(ordinary).not.toContain("Please use the website for now.");
    }
  });

  it("distinguishes a card retry from buying again when the owner suspended the computer", () => {
    const suspended = {
      id,
      egress: "assigned",
      status: "suspended",
      reason: "Suspended by you.",
      reasonCode: "cloud-computer-owner-suspended",
      renewalFailed: true,
    } as const;
    const notice = renewalNotice({ ...suspended, billingGraceUntil: "2027-01-09T00:05:00.000Z" });
    expect(notice).toContain("January 9, 2027 at 00:05 UTC");
    expect(notice).toContain("stays off until you resume it");
    expect(notice).not.toContain("will pause");
    expect(renewalNotice({ ...suspended, canResubscribe: true })).toContain(
      "Buying again also resumes it.",
    );
  });

  it("names no price and no billing for a computer that was given", () => {
    const body = (computer: object) =>
      cloudComputerLandingBody({
        account,
        state: {
          kind: "computer",
          plan,
          openAction: null,
          computer: {
            id,
            egress: "assigned",
            status: "suspended",
            reason: "Opensteer moved to another computer.",
            left: true,
            lapseDeletesAt: "2027-01-23T12:00:00.000Z",
            ...computer,
          },
        },
        refusal: null,
        notice: null,
      });
    const paid = body({ canResubscribe: true });
    expect(paid).toContain("$29");
    expect(paid).toContain("/cloud-computer/billing");
    expect(paid).toContain("Restart the subscription");
    const given = body({ given: true });
    expect(given).toContain(words(cloudWords("cloud.given")));
    expect(given).toContain(
      "We keep it until January 23, 2027 at 12:00 UTC, and longer if you haven’t told us in writing that you have your files.",
    );
    // Free use ended, and Opensteer never moved.
    const ended = body({ given: true, left: undefined, reason: "Free use ended." });
    expect(ended).toContain("It’s kept until January 23, 2027 at 12:00 UTC.");
    expect(ended).not.toContain("in writing");
    for (const absent of ["$29", "/cloud-computer/billing", "Restart", "/cloud-computer/resume"])
      expect(given).not.toContain(absent);
    // Opensteer left it, and nobody took it back: the words say Resume, and the button is there.
    const returns = body({ given: true, canReturn: true });
    expect(returns).toContain("Resume is only available during free use.");
    expect(returns).toContain("You can ask for your files until January 23, 2027 at 12:00 UTC.");
    expect(returns).toContain('action="/cloud-computer/resume"');
    expect(returns).not.toContain("$29");
    const left = body({
      given: true,
      canReturn: true,
      personalLinux: true,
      ownBrowser: true,
      egress: "pending",
    });
    expect(left).toContain("with whatever files are still on it");
    expect(left).not.toContain(cloudWords("cloud.ip.title"));
    expect(left).not.toContain(words(cloudWords("cloud.ip.pendingDetail")));
  });

  it("names the free Opensteer on one's own computer in line, unless nobody can buy", () => {
    const line = (salesClosed: boolean) =>
      cloudComputerLineBody({
        account,
        downloadUrl: "https://download.test/app",
        place: { number: 214 },
        salesClosed,
      });
    expect(line(false)).toContain(
      words(
        "Opensteer also runs on your own Mac or Linux server today, for free. Your AI can work there while it’s awake.",
      ),
    );
    // The way out is no button to press, and comes last.
    expect(line(false)).toMatch(
      /own Mac or Linux server.*Download it<\/a><\/p><form [^>]*><button class="quiet-btn"[^>]*>Give up my place</u,
    );
    expect(line(true)).toContain("You’re number 214");
    expect(line(true)).toContain(">Give up my place</button>");
    expect(line(true)).not.toMatch(/own Mac or Linux server|Download it/u);
  });

  it("sends nobody with a given computer to the apps for more settings", () => {
    const more = "sign in with this account in the Opensteer desktop or mobile app";
    expect(linux("running", {}, true)).toContain(more);
    expect(linux("running", {}, true, false, true)).not.toContain(more);
  });

  it("says until when a given one is free, and never that its running time costs anything", () => {
    const page = (
      state: LinuxWorkspace["state"],
      autoWake: boolean,
      options: {
        readonly extraUsdADay?: number;
        readonly workerLimit?: number;
      } = {},
    ) =>
      cloudComputerLandingBody({
        account,
        notice: null,
        preview: {
          freeUntil: "2030-03-07",
          ...(options.extraUsdADay !== undefined ? { extraUsdADay: options.extraUsdADay } : {}),
        },
        refusal: null,
        state: {
          kind: "computer",
          plan,
          openAction: null,
          computer: {
            id,
            address: "https://a.home.example.test",
            egress: "assigned",
            given: true,
            personalLinux: true,
            status: "ready",
            workspace: {
              activeWorkers: 0,
              alwaysOn: false,
              ...(autoWake ? { autoWake } : {}),
              keys: [],
              revision: 7,
              state,
              workerLimit: options.workerLimit ?? 2,
              workerAccess: { revision: 1, limit: 0 },
              workerDayMostUsd: 5,
            },
          },
        },
      });
    for (const body of [
      page("running", false, { extraUsdADay: 5 }),
      page("stopped", true, { extraUsdADay: 5 }),
      page("stopped", false, { extraUsdADay: 5 }),
    ]) {
      expect(body).toContain(
        "Free until March 7. No card. Extra computers are included up to $5 a day.",
      );
      expect(body).not.toMatch(/charges|\$29/u);
    }
    const alone = page("running", false, { extraUsdADay: 5, workerLimit: 0 });
    expect(alone).toContain("Free until March 7. No card.");
    expect(alone).not.toMatch(
      /Extra computers are included|Extra computers for heavy work|Heavy work is included|\$5/,
    );
    expect(alone).toContain(
      "We delete your Cloud Computer, its disks and their copies. This takes a while.",
    );
    expect(alone).toContain(
      words(
        "Save your files to another computer first. Export in Settings doesn’t include Ubuntu files outside Agent home or unsent drafts. Keep the download private. Don’t share it.",
      ),
    );
    expect(alone).toContain("This can’t be undone.");
    expect(alone).toContain("Your Opensteer account stays.");
    expect(alone).not.toMatch(/Stripe|subscription|refund|three days|Manage billing|>Plan</i);
    const noExtraConfigured = page("running", false, { workerLimit: 2 });
    expect(noExtraConfigured).toContain("Free until March 7. No card.");
    expect(noExtraConfigured).not.toMatch(
      /Extra computers are included|Heavy work is included|\$5/,
    );
    const paid = linux("running", { workerLimit: 2 }, true);
    expect(paid).toContain("Stripe");
    expect(paid).toContain(
      "We delete your Cloud Computer, its disks and their copies. This takes a while.",
    );
    expect(paid).toContain(
      "We ask Stripe to delete the customer record when no other subscription needs it. Stripe keeps its own records of past payments.",
    );
    expect(paid).not.toMatch(/three days|payment details kept with Stripe|and its backups/iu);
    expect(paid).toContain(">Plan<");
    expect(paid).toContain("Manage billing");
  });

  it("shows preview terms on the start page without a single date, with or without extra computers", () => {
    const signIn = {
      appleSignIn: true,
      googleSignIn: true,
      signInPath: "/auth/sign-in",
    };
    const withoutExtras = cloudComputerStartBody({
      preview: { freeUntil: "2030-03-07" },
      signIn,
    });
    expect(withoutExtras).toContain("Free during the preview. No card.");
    expect(withoutExtras).not.toContain("March 7");
    expect(withoutExtras).not.toMatch(/Heavy work is included|Extra computers are included|\$5/);
    const withExtras = cloudComputerStartBody({
      preview: { freeUntil: "2030-03-07", extraUsdADay: 5 },
      signIn,
    });
    expect(withExtras).toContain(
      "Free during the preview. No card. Heavy work is included, up to $5 a day.",
    );
    expect(withExtras).not.toContain("March 7");
  });

  it("shows setup steps for a given computer", () => {
    const body = cloudComputerSetupBody({
      account,
      computer: { id, given: true, egress: "pending", status: "preparing" },
    });
    expect(body).toContain('<ol class="progress">');
    expect(body).not.toContain("Payment confirmed");
  });

  it("shows recorded deletion actions and pending deletion progress on the website", () => {
    const deleting = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          egress: "unavailable",
          status: "needs_attention",
          reason: "Cloud Computer deletion is in progress.",
          reasonCode: "cloud-computer-deletion-pending",
          deletion: {
            requestedAt: "2026-12-28T12:00:00Z",
            startedAt: "2026-12-28T12:00:00Z",
            computerDestroyedAt: "2026-12-29T12:00:00Z",
            backupsUnreadableAt: "2026-12-29T12:00:00Z",
            storedBackupDataRemovedAt: null,
          },
        },
      },
      refusal: null,
      notice: null,
    });
    expect(deleting).toContain(
      "Deleting. Your computer and its disks go first. Some copies are removed by hand within a few days.",
    );
    expect(deleting).toContain("Computer and disk deleted — Done December 29, 2026");
    expect(deleting).toContain("Copy deletion requested — Done December 29, 2026");
    expect(deleting).toContain("Backup cleanup on our side — Pending since December 28, 2026");
    expect(deleting).not.toMatch(/Backups made impossible to open|Stored backup data removed/u);
    const lapsed = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          egress: "assigned",
          status: "suspended",
          reason: "Your subscription needs attention.",
          reasonCode: "cloud-computer-billing-problem",
          lapseDeletesAt: "2027-01-08T12:00:00Z",
        },
      },
      refusal: null,
      notice: null,
    });
    expect(lapsed).toContain(
      words(
        "Unless the payment is fixed, we can delete the computer, its disks and their copies from January 8, 2027. This takes a while. You can’t count on getting anything back.",
      ),
    );
  });

  it("offers one computer, requires consent for Ubuntu and keeps legacy checkout unchanged", () => {
    const checkout = (personal: boolean) =>
      cloudComputerCheckoutBody({
        account,
        plan: { ...plan, ...(personal ? { personalLinux: true as const } : {}) },
        requestId: "00000000-0000-4000-8000-000000000009",
        refusal: null,
      });
    const current = checkout(true);
    expect(current).toContain(words(cloudWords("cloud.personal.access")));
    expect(current).toContain(words(cloudWords("cloud.personal.consent")));
    expect(current).toContain('type="checkbox" name="personalLinux" value="1" required');
    expect(current).not.toContain(" checked");
    expect(checkout(false)).not.toContain("personalLinux");
    const closed = cloudComputerLandingBody({
      account,
      state: { kind: "offer", plan: null, deleted: false },
      refusal: null,
      notice: null,
    });
    expect(closed).toContain(words(cloudWords("cloud.notForSaleDetail")));
    expect(closed).not.toContain("/checkout");
  });

  it("names the existing computer when restarting its subscription", () => {
    const body = cloudComputerCheckoutBody({
      account,
      plan,
      requestId: "00000000-0000-4000-8000-000000000009",
      refusal: null,
      renew: id,
    });
    expect(body).toContain("Restart billing for your existing Cloud Computer.");
    expect(body).not.toContain("saved files stay in place");
  });

  it("shows the shared folder observation before the computer status on the web", () => {
    const since = "2026-12-29T04:30:00.000Z";
    const message = words("Saving in ~/projects has stopped and won't resume on its own.");
    for (const personal of [true, false]) {
      const body = linux(
        "running",
        { device: "online", sharedFolder: { state: "stopped", since } },
        personal,
      );
      expect(body).toContain(message);
      expect(body).toContain(cloudWords("cloud.status.running"));
      expect(body.indexOf(message)).toBeLessThan(body.indexOf(cloudWords("cloud.status.running")));
      expect(linux("running", { sharedFolder: null }, personal)).not.toContain(message);
      expect(linux("running", {}, personal)).not.toContain(message);
    }
  });

  it("keeps the risk to recent work in power confirmations and drops sleep advice", () => {
    const now = { memoryGiB: 32, processors: 8, usdPerHour: 0.43 };
    const next = { memoryGiB: 16, processors: 4, usdPerHour: 0.26 };
    for (const personal of [true, false]) {
      const body = linux(
        "running",
        {
          sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" },
          size: { now, next, big: now, mayGrowBig: false },
          device: "online",
          idleBlocker: "container",
          activeWorkers: 0,
        },
        personal,
      );
      expect(body).not.toContain("Stop it when you’re done");
      for (const action of ["Restart now", personal ? "Shut down" : "Stop Linux", "Suspend"]) {
        const confirm = body.split(">" + action + "</summary>")[1]?.split("</details>")[0];
        expect(confirm).toContain("only copy of recent work");
      }
    }
  });

  it("does not advise restarting a failed computer while folder saving is stopped", () => {
    const body = linux(
      "failed",
      { workerLimit: 0, sharedFolder: { state: "stopped", since: "2026-12-29T04:30:00.000Z" } },
      true,
    );
    expect(body).toContain(words("Don't shut down, restart or resize your computer."));
    expect(body).toContain("Needs attention");
    expect(body).not.toContain("Choose Shut down");
    expect(linux("failed", { workerLimit: 0, sharedFolder: null }, true)).toContain(
      "Choose Shut down",
    );
  });

  it("waits for Google capacity without advising the owner to end the retry", () => {
    const waiting = linux("failed", { noMachine: true, workerLimit: 0 }, true);
    expect(waiting).toContain("No computer is free at Google right now.");
    expect(waiting).toContain("Yours is off.");
    expect(waiting).toContain("as soon as one is free.");
    expect(waiting).not.toContain("Choose Shut down");
    expect(waiting).not.toContain('value="start"');
    expect(waiting).not.toContain('value="stop"');
    expect(linux("running", { noMachine: true, device: "online" }, true)).not.toContain(
      "No computer is free",
    );
  });

  it("reports the personal computer's actual state even when Account is already available", () => {
    for (const [label, html] of [
      ["Setting up Ubuntu", linux("available", { device: "available" }, true)],
      ["Starting your Cloud Computer", linux("starting", { device: "connecting" }, true)],
      ["Reconnecting", linux("running", { device: "offline" }, true)],
      ["Connecting", linux("running", { connectionPendingUpdate: true }, true)],
      ["Sleeping", linux("stopped", { autoWake: true }, true)],
      ["Stopped", linux("stopped", {}, true)],
      ["Needs attention", linux("failed", {}, true)],
    ] as const) {
      expect(html).toContain(label);
      expect(html).not.toContain("Linux workspace");
      expect(html).not.toContain("Set up and connect");
      expect(html).not.toContain("Cloud Computer is ready");
      expect(html).not.toContain(">Running<");
    }
    const help = words(cloudWords("cloud.reason.not-responding"));
    expect(help).toContain("write to us at tim@opensteer.com");
    const recovery = words(
      "Your computer isn’t answering. Choose Shut down, wait until it says Stopped (this can take a few minutes), then start it again. What’s running on it ends, and the last few seconds of saving can be missing. If that doesn’t help, write to us at tim@opensteer.com.",
    );
    const failed = linux("failed", { workerLimit: 0 }, true);
    expect(failed).toContain(recovery);
    expect(failed).toContain(">Shut down</summary>");
    expect(failed).toContain(">Start computer</button>");
    expect(failed).not.toContain(help);
    expect(linux("failed", {}, true)).toContain(help);
    expect(linux("failed", { workerLimit: 0, activeWorkers: 1 }, true)).not.toContain(recovery);
    expect(linux("failed", { workerLimit: 0 }, false)).not.toContain(recovery);
    const silent = linux("failed", { workerLimit: 0 }, true, true);
    expect(silent).toContain(help);
    expect(silent).not.toContain(recovery);
    const resting = linux(
      "failed",
      {
        workerLimit: 0,
        trafficToday: { gb: 30.4, limitGb: 30, until: "2027-01-08T00:00:00Z", rest: "person" },
      },
      true,
    );
    expect(resting).not.toContain(">Start computer</button>");
    expect(resting).not.toContain(recovery);
    expect(linux("running", { device: "online" }, true, true)).toContain(help);
    const offline = linux("running", { device: "offline" }, true);
    expect(offline).not.toContain(help);
    expect(offline).toContain("Tasks wait until your computer answers again.");
    expect(offline).not.toContain("Ubuntu is running");
    const anew = words(cloudWords("cloud.personal.startsAnew"));
    expect(linux("starting", { startsAnew: true }, true)).toContain(anew);
    expect(linux("starting", {}, true)).not.toContain(anew);
    const sleeping = linux("stopped", { autoWake: true }, true);
    expect(sleeping).toContain(">Wake computer</button>");
    const shutdown = /<details[^>]*><summary[^>]*>Shut down<\/summary>(.*?)<\/details>/su.exec(
      sleeping,
    )?.[1];
    expect(shutdown).toContain("work still in memory");
    expect(shutdown).toContain("Your saved files stay.");
    expect(shutdown).toContain("You may need to reopen programs when you wake your computer.");
    expect(shutdown).not.toContain("stay on disk");
    expect(shutdown).toContain("Confirm shutdown");
    expect(sleeping).not.toContain("Keep Linux stopped");
    const stopped = linux("stopped", {}, true);
    expect(stopped).toContain(">Start computer</button>");
    expect(stopped).not.toContain("Confirm shutdown");
    const active = linux("running", { device: "online" }, true);
    expect(active).toContain("Opensteer web address");
    expect(active).toContain("Settings → AI");
    expect(active).toContain("Confirm shutdown");
    expect(active).not.toContain("stay on disk");
    expect(active).toContain(words(cloudWords("cloud.personal.delete")));
    expect(active).not.toContain("If your Cloud Computer includes a Linux workspace (Ubuntu)");
  });

  it("offers another try at connecting only where the apps do, with what it allows", () => {
    const consent = words(cloudWords("cloud.personal.retryConfirm"));
    for (const device of ["available", "expired"] as const) {
      const html = linux("running", { device }, true);
      expect(html).toContain(">Retry setup</summary>");
      expect(html).toContain(consent);
      expect(html).toContain('name="action" value="connect">Allow and try again</button>');
      expect(html).toContain(
        "choose Retry setup in Cloud Computer settings or on the Opensteer website",
      );
    }
    for (const html of [
      linux("running", { device: "online" }, true),
      linux("running", { device: "offline" }, true),
      linux("running", { device: "connecting" }, true),
      linux("running", { device: "expired", connectionPendingUpdate: true }, true),
      linux("stopped", { device: "available" }, true),
      linux("available", { device: "available" }, true),
      linux("running", { device: "available" }),
    ]) {
      expect(html).not.toContain('value="connect"');
      expect(html).not.toContain("Retry setup");
    }
  });

  it("offers sign-in with the price when signed out, and never a checkout form", () => {
    const body = cloudComputerLandingBody({
      account: null,
      state: { kind: "signed-out", plan, signInHref: "/sign-in?return=%2Fcloud-computer" },
      refusal: null,
      notice: null,
    });
    expect(body).toContain("$29.00 a month");
    expect(body).toContain(words(cloudWords("cloud.point.awake.title")));
    expect(body).toContain(
      words("Only those that work with files on your computer need it awake."),
    );
    expect(body).toContain('href="/sign-in?return=%2Fcloud-computer"');
    expect(body).not.toContain("<form");
  });

  it("links an offer to the checkout page and says when the last one was deleted", () => {
    const body = cloudComputerLandingBody({
      account,
      state: { kind: "offer", plan, deleted: true },
      refusal: null,
      notice: null,
    });
    expect(body).toContain('href="/cloud-computer/checkout"');
    expect(body).toContain(words(cloudWords("cloud.web.deleted.detail")));
    expect(body).not.toMatch(/<form[^>]*action="\/cloud-computer/u);
    // The account at its foot, with the way back to the account page.
    expect(body).toContain("sam@example.com");
    expect(body).toContain('href="/account">Account</a>');
  });

  it("says before buying what moves and what you do again", () => {
    const body = cloudComputerCheckoutBody({
      account,
      plan: { ...plan, browser: true },
      requestId: "00000000-0000-4000-8000-000000000009",
      refusal: null,
    });
    for (const fact of [
      "You switch when you like, in Devices",
      "everything in it is copied to your Cloud Computer while you work: tasks, messages, automations, connected apps and your agents’ files",
      "Sign in to your sites and AI accounts once on your Cloud Computer.",
    ])
      expect(body).toContain(words(fact));
    expect(body).not.toContain(words("stays connected"));
    // No browser on it, no sites to sign in to there.
    const without = cloudComputerCheckoutBody({
      account,
      plan,
      requestId: "00000000-0000-4000-8000-000000000009",
      refusal: null,
    });
    expect(without).toContain("Sign in to your AI accounts once on your Cloud Computer.");
    expect(without).not.toContain("your sites");
  });

  it("asks for one explicit click to buy, carrying the request id", () => {
    const body = cloudComputerCheckoutBody({
      account,
      plan,
      requestId: "00000000-0000-4000-8000-000000000009",
      refusal: cloudComputerRefusal("conflict", "You already have a checkout in progress."),
    });
    expect(body).toContain(
      '<form class="form" id="checkout" method="post" action="/cloud-computer/checkout">',
    );
    expect(body).toContain('form="checkout" type="submit">Continue to checkout</button>');
    expect(body).toContain('name="requestId" value="00000000-0000-4000-8000-000000000009"');
    expect(body).toContain('type="submit">Continue to checkout</button>');
    expect(body).toContain(words(cloudWords("cloud.web.next.inProgress")));
    expect(body).not.toContain("<script");
  });

  it("shows setup steps without power controls while preparing", () => {
    const body = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: { id, egress: "pending", status: "preparing" },
      },
      refusal: null,
      notice: null,
    });
    expect(body).toContain("Setting up your Cloud Computer");
    expect(body).toContain('<ol class="progress"><li data-state="done">Payment confirmed</li>');
    expect(body).toContain(words(cloudWords("cloud.web.preparing.refresh")));
    expect(body).not.toContain("/cloud-computer/suspend");
    expect(body).not.toContain("/cloud-computer/delete");
  });

  it("asks for the first task while the computer is made, keeping it in this tab", () => {
    const body = cloudComputerSetupBody({
      account,
      computer: { id, egress: "pending", status: "preparing" },
      firstTask: { key: "k1", nonce: "n0", statePath: "/state" },
    });
    expect(body).toContain('<textarea id="job"');
    expect(body).toContain(
      'placeholder="Write it as you would to a person. Leave out private details."',
    );
    expect(body).toContain(
      words(
        "It gets it, starts it and shows it to you. To send changes back, it needs your sign-in at GitHub.",
      ),
    );
    expect(body).toContain(words(cloudWords("cloud.first.keep")));
    expect(body).toContain(`data-text="${words(cloudWords("cloud.first.followText"))}"`);
    expect(body).toContain('<script nonce="n0">');
    expect(body).toContain('const key = "k1"');
    // The person's zone goes into the idea, named in the page as the app names it.
    const named = runInNewContext(zoneWordsScript) as (zone: string) => string;
    for (const [zone, words] of [
      ["America/New_York", "New York time"],
      ["America/Argentina/Buenos_Aires", "Buenos Aires time"],
      ["Europe/Berlin", "Berlin time"],
      ["UTC", "UTC"],
      ["Etc/GMT+5", "Etc/GMT+5"],
    ] as const) {
      expect(zoneWords(zone)).toBe(words);
      expect(named(zone)).toBe(words);
    }
    expect(body).toContain('<ol class="progress">');
    // Without a script the browser follows by itself, as before.
    expect(body).toContain('<noscript><meta http-equiv="refresh" content="5;url=/"></noscript>');
  });

  function waiting(draft = "", examples = ["Write a letter"]) {
    const page = cloudComputerSetupBody({
      account,
      computer: { id, egress: "pending", status: "preparing" },
      firstTask: { key: "k1", nonce: "n0", statePath: "/state" },
    });
    const job = Object.assign(new EventTarget(), {
      maxLength: 2_000,
      value: "",
      focus() {},
      setSelectionRange() {},
    });
    const ideas = examples.map((text) => Object.assign(new EventTarget(), { dataset: { text } }));
    const change = new EventTarget();
    const retry = { hidden: true };
    const limit = { hidden: true };
    const making = { innerHTML: "Starting" };
    const elements = { job, retry, limit, making };
    let look!: () => Promise<void>;
    let response: Response | null = null;
    let askedFor: string | null = null;
    runInNewContext(page.split('<script nonce="n0">')[1]!.split("</script>")[0]!, {
      document: {
        getElementById: (name: keyof typeof elements) => elements[name],
        querySelectorAll: () => ideas,
        querySelector: (selector: string) => (selector === ".identity form" ? change : null),
      },
      sessionStorage: {
        getItem: () => draft,
        removeItem: (name: string) => {
          if (name === "k1") draft = "";
        },
        setItem: (_key: string, text: string) => {
          draft = text;
        },
      },
      setTimeout: (check: typeof look) => {
        look = check;
      },
      AbortSignal,
      location: { replace() {} },
      fetch: async (_url: string, init: RequestInit) => {
        askedFor = new Headers(init.headers).get("x-opensteer-first-task");
        if (!response) throw new Error("Offline");
        return response;
      },
    });
    return {
      ...elements,
      page,
      saved: () => draft,
      account: () => askedFor,
      add: (index = 0) => ideas[index]!.dispatchEvent(new Event("click")),
      switchAccount: () => change.dispatchEvent(new Event("submit")),
      check: (next: Response | null) => {
        response = next;
        return look();
      },
    };
  }

  it("clears the waiting page and the tab on Switch account", () => {
    const tab = waiting("My draft");
    expect(tab.page).toContain('action="/auth/sign-out"');
    tab.switchAccount();
    expect(tab.saved()).toBe("");
    expect(tab.job.value).toBe("");
  });

  it("keeps the draft through an interruption and clears it when signed out", async () => {
    const tab = waiting("My draft");
    await tab.check(new Response(null, { status: 503 }));
    expect(tab.account()).toBe("k1");
    expect(tab.saved()).toBe("My draft");
    await tab.check(Response.json({ ready: false, signedOut: true }));
    expect(tab.saved()).toBe("");
    expect(tab.job.value).toBe("");
  });

  it("keeps each example once when alternating between them", () => {
    const first = cloudWords("cloud.first.followText");
    const second = cloudWords("cloud.first.projectText");
    const tab = waiting("", [first, second]);
    tab.add(0);
    const written = tab.job.value;
    tab.add(1);
    tab.add(0);
    expect(tab.saved()).toBe(written.trimEnd() + "\n\n" + second);
  });

  it("adds an example once, below what is written, and keeps the person's edits in this tab", () => {
    const tab = waiting("Find twenty leads");
    tab.add();
    tab.add();
    expect(tab.job.value).toBe("Find twenty leads\n\nWrite a letter");
    expect(waiting(tab.saved()).job.value).toBe(tab.job.value);
    tab.job.value += " each";
    tab.job.dispatchEvent(new Event("input"));
    expect(tab.saved()).toBe("Find twenty leads\n\nWrite a letter each");
    const empty = waiting();
    empty.add();
    expect(empty.saved()).toBe("Write a letter");
  });

  it("keeps the whole draft when an example would go past the limit", () => {
    const full = "a".repeat(1_999);
    const tab = waiting(full);
    tab.add();
    expect(tab.job.value).toBe(full);
    expect(tab.saved()).toBe(full);
    expect(tab.limit.hidden).toBe(false);
    tab.job.dispatchEvent(new Event("input"));
    expect(tab.limit.hidden).toBe(true);
  });

  it("shows that it is still trying after three consecutive misses and clears on recovery", async () => {
    const tab = waiting("My draft");
    await tab.check(null);
    await tab.check(new Response(null, { status: 503 }));
    expect(tab.retry.hidden).toBe(true);
    await tab.check(Response.json({ making: "Installing" }));
    await tab.check(new Response("unreadable"));
    await tab.check(null);
    expect(tab.retry.hidden).toBe(true);
    await tab.check(new Response(null, { status: 503 }));
    expect(tab.retry.hidden).toBe(false);
    expect(tab.page).toContain("still trying");
    expect(tab.making.innerHTML).toBe("Installing");
    await tab.check(Response.json({ making: "Installing" }));
    expect(tab.retry.hidden).toBe(true);
    expect(tab.saved()).toBe("My draft");
  });

  it("omits the hosted browser's IP when the computer runs its own browser", () => {
    const body = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          personalLinux: true,
          ownBrowser: true,
          egress: "pending",
          status: "ready",
          address: "https://a.home.example.test",
        },
      },
      refusal: null,
      notice: null,
    });
    expect(body).toContain("https://a.home.example.test");
    expect(body).not.toContain(cloudWords("cloud.ip.title"));
    expect(body).not.toContain(words(cloudWords("cloud.ip.pendingDetail")));
  });

  it("shows no browser row, and no extra computers on Suspend, for one that gets neither", () => {
    const row = words(cloudWords("cloud.ip.pendingDetail"));
    const alone = words(cloudWords("cloud.personal.suspendConfirmAlone"));
    const withExtras = words(cloudWords("cloud.personal.suspendConfirm"));
    const body = (computer: object) =>
      cloudComputerLandingBody({
        account,
        state: {
          kind: "computer",
          plan,
          openAction: null,
          computer: {
            id,
            given: true,
            personalLinux: true,
            egress: "pending",
            status: "ready",
            address: "https://a.home.example.test",
            ...computer,
          },
        },
        refusal: null,
        notice: null,
      });
    const workspace = (workerLimit: number, activeWorkers = 0) => ({
      workspace: {
        revision: 7,
        state: "running",
        alwaysOn: false,
        keys: [],
        activeWorkers,
        workerLimit,
      },
    });
    const guest = body({ noBrowser: true, ...workspace(0) });
    expect(guest).toContain("https://a.home.example.test");
    expect(guest).not.toContain(cloudWords("cloud.ip.title"));
    expect(guest).not.toContain(row);
    expect(guest).toContain(alone);
    expect(guest).not.toMatch(/extra computers/iu);
    // Its person hasn't agreed yet, so it never opened.
    const waiting = { status: "needs_attention", reason: "Agree first.", address: undefined };
    expect(body({ noBrowser: true, ...waiting })).toContain(alone);
    // Everybody else keeps the row and the warning, also when the workspace can't be read now.
    for (const other of [workspace(2), workspace(0, 1), {}]) {
      expect(body(other)).toContain(row);
      expect(body(other)).toContain(withExtras);
      expect(body(other)).not.toContain(alone);
    }
    expect(body({ ...waiting, given: undefined })).toContain(withExtras);
    expect(body({ ...waiting, deploymentId: "dep_ran_before" })).toContain(withExtras);
    expect(body({ ...waiting, ranBefore: true })).toContain(withExtras);
  });

  it("lists a browser only while what is sold gets one, and promises nothing from a copy", () => {
    const browser = cloudWords("cloud.point.ip.title");
    const body = (offer: typeof plan | (typeof plan & { browser: true }) | null) => [
      cloudComputerLandingBody({
        account: null,
        state: { kind: "signed-out", plan: offer, signInHref: "/sign-in" },
        refusal: null,
        notice: null,
      }),
      cloudComputerLandingBody({
        account,
        state: { kind: "offer", plan: offer, deleted: true, given: true },
        refusal: null,
        notice: null,
      }),
    ];
    for (const html of [...body(null), ...body(plan)]) {
      expect(html).not.toContain(browser);
      expect(html).toContain("Sign in to your AI accounts once on your Cloud Computer.");
      expect(html).not.toContain("your sites");
      expect(html).toContain(words(cloudWords("cloud.point.awake.title")));
      expect(html).toContain("A saved copy of each disk");
      expect(html).toContain(words("can’t promise to bring anything back from one"));
      expect(html).not.toContain("support can bring back");
    }
    for (const html of body({ ...plan, browser: true })) {
      expect(html).toContain(browser);
      expect(html).toContain("Sign in to your sites and AI accounts once");
    }
  });

  it("shows a ready computer's address, browser IP, billing and confirmed power actions", () => {
    const body = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          egress: "assigned",
          status: "ready",
          address: "https://a.home.example.test",
        },
      },
      refusal: null,
      notice: null,
    });
    expect(body).toContain("https://a.home.example.test");
    expect(body).toContain(words(cloudWords("cloud.ip.assignedDetail")));
    expect(body).toContain('href="/cloud-computer/billing"');
    expect(body).toMatch(/<details[^>]*><summary[^>]*>Suspend<\/summary>/u);
    expect(body).toContain('action="/cloud-computer/suspend"');
    expect(body).toContain("its sessions end and its extra computers are erased.");
    expect(body).not.toContain("stay on disk");
    expect(body).toContain(words("You can lose unsaved work."));
    expect(body).toContain(`name="id" value="${id}"`);
    expect(body).toContain('action="/cloud-computer/delete"');
    expect(body).not.toContain("/cloud-computer/resume");
    expect(body).not.toContain("Linux workspace</h2>");
    expect(body).not.toContain("/cloud-computer/workspace");
  });

  it.each([true, false])("shows the Account notice beside power (personal %s)", (personal) => {
    const trafficNotice = "Uploads & downloads count together. Check again at midnight UTC.";
    const trafficToday = {
      gb: 30.4,
      limitGb: 30,
      until: "2027-01-08T00:00:00Z",
      rest: "project" as const,
    };
    const resting = linux("stopped", { trafficNotice, trafficToday }, personal);
    expect(resting.split(words(trafficNotice))).toHaveLength(2);
    if (personal)
      expect(resting.indexOf(words(trafficNotice))).toBeLessThan(
        resting.indexOf("https://a.home.example.test"),
      );
    expect(resting).not.toMatch(/value="start"|until you start it again\. You can still|Sleeping/u);
    expect(linux("failed", { trafficToday }, personal)).not.toContain('value="start"');
    const running = linux("running", { trafficNotice }, personal);
    expect(running).toContain(words(trafficNotice));
    expect(running).toContain('value="stop"');
  });

  it("guides Linux setup in the app and leaves connection and key approvals there", () => {
    const body = linux("available", { revision: 0, device: "available" });
    expect(body).toContain("Settings → Account → Opensteer Cloud Computer");
    expect(body).toContain("Set up and connect");
    expect(body).not.toContain("/cloud-computer/workspace");
    expect(linux("available")).toContain("desktop app to set up SSH");
    const waiting = linux("available", { connectionPendingUpdate: true });
    expect(waiting).not.toContain("Set up and connect");
    expect(waiting).toContain("Wait for your Cloud Computer to confirm Linux support");
  });

  it("asks before interrupting a running or possibly running machine and includes only power inputs", () => {
    for (const state of ["running", "failed"] as const) {
      const body = linux(state, {
        keys: ["SHA256:owner-key"],
        ssh: {
          address: "192.0.2.7",
          port: 22,
          user: "test-user",
          fingerprint: "SHA256:host-key",
          hostKey: "ssh-ed25519 placeholder",
        },
      });
      const stop = /<details[^>]*><summary[^>]*>Stop Linux<\/summary>(.*?)<\/details>/su.exec(
        body,
      )?.[1];
      expect(stop).toContain("Save your work first.");
      expect(stop).toContain("unsaved work");
      expect(stop).not.toContain("stay on disk");
      expect(stop).toContain('method="post" action="/cloud-computer/workspace"');
      expect(stop).toContain(`name="id" value="${id}"`);
      expect(stop).toContain('name="revision" value="7"');
      expect(stop).toContain('name="action" value="stop">Confirm stop');
      expect(body).not.toMatch(/SHA256:|ssh-ed25519|192\.0\.2\.7|test-user|<script/u);
      if (state === "failed") {
        expect(body).toContain("It may still be running.");
        expect(body).toContain("Start Linux");
      } else expect(body).not.toContain('value="start"');
    }
  });

  it("shows what keeps a running machine awake only while the report applies", () => {
    const fields = { idleBlocker: "ssh" as const };
    const reason = "An SSH connection is keeping Linux awake";
    expect(linux("running", fields)).toContain(reason);
    expect(linux("running", { ...fields, alwaysOn: true })).not.toContain(reason);
    expect(linux("running", { ...fields, activeWorkers: 1 })).not.toContain(reason);
    expect(linux("stopped", fields)).not.toContain(reason);
    expect(linux("starting", fields)).not.toContain(reason);
    // A program is named where the computer knows its name, and only then.
    const program = { idleBlocker: "program" as const };
    expect(linux("running", program)).toContain("A program is keeping Linux awake.");
    expect(linux("running", { ...program, idleProgram: "node" })).toContain(
      "node is keeping Linux awake. Linux can sleep once it’s done or closed.",
    );
    expect(linux("running", { ...fields, idleProgram: "node" })).toContain(reason);
  });

  it("distinguishes idle sleep from a manual stop and warns that shutdown stops workers", () => {
    const asleep = linux("stopped", { autoWake: true });
    expect(asleep).toContain("Linux is sleeping");
    expect(asleep).toContain("wake Linux, which can cost money");
    expect(asleep).toContain("Any work held only in memory is lost.");
    expect(asleep).toContain('name="action" value="stop">Keep Linux stopped');
    expect(asleep).toContain('name="action" value="start">Start Linux');
    const stopped = linux("stopped", { alwaysOn: true });
    expect(stopped).toContain("Linux is stopped");
    expect(stopped).not.toContain("held only in memory");
    expect(stopped).toContain("stays on until you stop it");
    expect(stopped).toContain("Running time can cost money.");
    expect(stopped).toContain('name="action" value="start"');
    expect(stopped).not.toContain('value="stop"');
    const working = linux("running", {
      activeWorkers: 1,
      workers: [
        {
          id: "00000000-0000-4000-8000-000000000008",
          startedAt: "2026-01-01T00:00:00Z",
          state: "running",
        },
      ],
    });
    expect(working).toContain("stops and erases all running extra computers");
    expect(working).not.toContain("00000000-0000-4000-8000-000000000008");
    expect(working).toContain('name="action" value="stop">Confirm stop');
  });

  it.each(["starting", "stopping"] as const)(
    "offers a fresh read without another write while %s",
    (state) => {
      const body = linux(state);
      expect(body).toContain('href="/cloud-computer">Check status</a>');
      expect(body).not.toContain("/cloud-computer/workspace");
    },
  );

  it("offers resume for a suspended computer and shows the store's reason", () => {
    const body = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          egress: "pending",
          status: "suspended",
          reason: "You suspended this Cloud Computer.",
        },
      },
      refusal: null,
      notice: null,
    });
    expect(body).toContain("You suspended this Cloud Computer.");
    expect(body).toContain('action="/cloud-computer/resume"');
    expect(body).not.toContain('action="/cloud-computer/suspend"');
    // Suspended views omit workspace data even if Linux still has a disk.
    expect(body).toContain(
      "If your Cloud Computer includes a Linux workspace (Ubuntu), its files, installed software and extra computers are deleted too.",
    );
    expect(body).toContain('action="/cloud-computer/delete"');
  });

  it("warns when it needs attention or its browser IP is paused, and opens delete after a mistyped word", () => {
    const body = cloudComputerLandingBody({
      account,
      state: {
        kind: "computer",
        plan,
        openAction: null,
        computer: {
          id,
          egress: "unavailable",
          status: "needs_attention",
          reason: "Boot failed <badly>",
        },
      },
      refusal: {
        sentence: cloudWords("cloud.web.typeWord"),
        next: cloudWords("cloud.delete.body"),
      },
      notice: null,
    });
    expect(body).toContain(words(cloudWords("cloud.status.attention")));
    expect(body).toContain("Boot failed &lt;badly&gt;");
    expect(body).toContain(words(cloudWords("cloud.ip.pausedDetail")));
    expect(body).toContain('role="alert"');
    expect(body).toMatch(/<details class="confirm" open>/u);
  });

  it("shows an Account with Opensteer elsewhere why it cannot check out, in place", () => {
    const refusal = cloudComputerRefusal(
      "conflict",
      "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
      "account-opensteer-exists",
    );
    expect(refusal).toEqual({
      sentence: "Opensteer already runs on another computer.",
      next: "To move it there, open Devices and press Switch.",
    });
    const body = cloudComputerCheckoutBody({
      account,
      plan,
      requestId: "00000000-0000-4000-8000-000000000009",
      refusal,
    });
    expect(body).toContain(words(refusal.sentence));
    expect(body).toContain(words(refusal.next));
  });

  it("explains the next step for each kind of refusal", () => {
    expect(cloudComputerRefusal("unavailable", "Not now").next).toBe(
      cloudWords("cloud.web.next.unavailable"),
    );
    expect(
      cloudComputerRefusal("conflict", "You already have a Cloud Computer subscription.").next,
    ).toBe(cloudWords("cloud.web.next.subscribed"));
    expect(cloudComputerRefusal("conflict", "This checkout expired").next).toBe(
      cloudWords("cloud.web.next.expired"),
    );
    expect(cloudComputerRefusal("conflict", "Something else").next).toBe(
      cloudWords("cloud.web.next.other"),
    );
  });

  it("says plainly when this Account offers no Cloud Computers", () => {
    expect(cloudComputerUnavailableBody()).toContain(
      words(cloudWords("cloud.web.unavailable.title")),
    );
  });
});
