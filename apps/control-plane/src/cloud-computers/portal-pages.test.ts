import {
  CloudComputerIdSchema,
  cloudWords,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import { describe, expect, it } from "vitest";
import {
  cloudComputerCheckoutBody,
  cloudComputerLandingBody,
  cloudComputerRefusal,
  cloudComputerUnavailableBody,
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
) {
  return cloudComputerLandingBody({
    account,
    state: {
      kind: "computer",
      plan,
      openAction: null,
      computer: {
        id,
        ...(personal ? { personalLinux: true } : {}),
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
    expect(given).toContain("It’s kept until");
    for (const absent of ["$29", "/cloud-computer/billing", "Restart", "/cloud-computer/resume"])
      expect(given).not.toContain(absent);
    // Opensteer left it, and nobody took it back: the words say Resume, and the button is there.
    const returns = body({ given: true, canReturn: true });
    expect(returns).toContain("Resume it before then");
    expect(returns).toContain('action="/cloud-computer/resume"');
    expect(returns).not.toContain("$29");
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
    const anew = words(cloudWords("cloud.personal.startsAnew"));
    expect(linux("starting", { startsAnew: true }, true)).toContain(anew);
    expect(linux("starting", {}, true)).not.toContain(anew);
    const sleeping = linux("stopped", { autoWake: true }, true);
    expect(sleeping).toContain(">Wake computer</button>");
    const shutdown = /<details[^>]*><summary[^>]*>Shut down<\/summary>(.*?)<\/details>/su.exec(
      sleeping,
    )?.[1];
    expect(shutdown).toContain("work still in memory");
    expect(shutdown).toContain("Confirm shutdown");
    expect(sleeping).not.toContain("Keep Linux stopped");
    const stopped = linux("stopped", {}, true);
    expect(stopped).toContain(">Start computer</button>");
    expect(stopped).not.toContain("Confirm shutdown");
    const active = linux("running", { device: "online" }, true);
    expect(active).toContain("Settings → AI");
    expect(active).toContain("Confirm shutdown");
    expect(active).toContain(words(cloudWords("cloud.personal.delete")));
    expect(active).not.toContain("If your Cloud Computer includes a Linux workspace (Ubuntu)");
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
      plan,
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
    expect(body).toContain("saved files and installed software stay on disk");
    expect(body).toContain(words("You can lose unsaved work."));
    expect(body).toContain(`name="id" value="${id}"`);
    expect(body).toContain('action="/cloud-computer/delete"');
    expect(body).not.toContain("/cloud-computer/resume");
    expect(body).not.toContain("Linux workspace</h2>");
    expect(body).not.toContain("/cloud-computer/workspace");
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
