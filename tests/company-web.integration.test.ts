import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SystemFolderContent } from "../packages/shared/src/systemFolder.js";
import { expect, it } from "vitest";
import { commandHome } from "../apps/host/src/commands/command-home.test-support.js";
import { workAccount } from "../apps/host/src/company/company-account.test-support.js";
import { systemFolder } from "../apps/host/src/company/company-home.test-support.js";
import { buildTestWeb } from "../apps/host/src/runtime/web-distribution.test-support.js";
import { companyJoinPath } from "../packages/protocol/src/index.js";
import {
  ann,
  answerInBrowser,
  bob,
  followCompanyLink,
  openCompany,
  openPerson,
  picture,
} from "./company-web.test-support.js";

const rules = {
  name: "Acme",
  supportUrl: "https://help.acme.example",
  accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  limits: { access: "auto" },
};

it(
  "joins, follows, leaves and is locked out by a company, on the web",
  { timeout: 300_000 },
  async () => {
    const close: (() => Promise<unknown>)[] = [];
    let folder: SystemFolderContent = { kind: "none" };
    const account = workAccount();
    try {
      const directory = await mkdtemp(join(tmpdir(), "company-web-"));
      close.unshift(() => rm(directory, { recursive: true, force: true }));
      const [webDistribution, company] = await Promise.all([
        buildTestWeb(join(directory, "web")),
        openCompany(),
      ]);
      close.unshift(() => company.close());
      await company.rules(rules);
      await company.secret(ann, "acme-ai", "sk-1");
      const { host } = await commandHome(close, {
        webDistribution,
        start: {
          ...account.options,
          company: { folder: { read: async () => folder } },
        },
      });
      const { context, errors, page } = await openPerson(
        close,
        host.origin,
        host.ownerHeaders.cookie!,
      );
      const button = (name: string | RegExp) =>
        page.getByRole("button", { name, exact: typeof name === "string" });
      const heading = (name: string) => page.getByRole("heading", { name, exact: true });
      const follow = (server: string) => followCompanyLink(page, server);
      // The page's own: the conversation behind it can offer one too, until the first rules are here.
      const checkNow = page
        .locator("#settings-company")
        .getByRole("button", { name: "Check now", exact: true });
      const accountPage = page.locator(".settings-section__title", { hasText: /^Account$/u });
      const alert = page.getByRole("alert");
      const settings = page.locator(".settings-content__inner, main").last();

      // Without a company nothing of one shows, and a link that names no bare address opens nothing.
      await page.goto("/settings/account");
      await accountPage.waitFor();
      expect(await page.getByText("Join a company").count()).toBe(0);
      for (const path of ["/settings/company", companyJoinPath(`${company.url}/elsewhere`)]) {
        await page.goto(path);
        await expect
          .poll(() => new URL(page.url()).pathname, { timeout: 20_000 })
          .not.toBe("/settings/company");
      }
      await follow(company.url);
      await picture(page, "join");

      // An address with no company's server is said here, and the tab it took is gone again.
      for (const [address, reason] of [
        [host.origin.origin, /isn't a company's server/u],
        ["http://127.0.0.1:9", /couldn't reach 127\.0\.0\.1:9/u],
      ] as const) {
        await follow(address);
        await button(/^Continue to/u).click();
        await expect.poll(() => alert.innerText(), { timeout: 20_000 }).toMatch(reason);
        await expect.poll(() => context.pages().length).toBe(1);
        await picture(page, "wrong-address");
      }

      // A no in the browser is said here, in the Home's words, and nothing is joined.
      await follow(company.url);
      const go = () => button(/^Continue to/u).click();
      expect(await answerInBrowser(context, company, go, "no")).toContain("Not joined");
      await expect.poll(() => alert.innerText()).toBe("You chose not to join. Nothing changed.");
      await picture(page, "said-no");
      // Told once: whoever left the page and opens the link again starts afresh.
      const putAway = page.waitForResponse(
        (response) => response.request().postData()?.includes("company.cancel") ?? false,
      );
      await page.getByRole("link", { name: "Account" }).click();
      await putAway;
      await follow(company.url);
      expect(await alert.count()).toBe(0);

      // Cancelled here while the company's page is still open there: a yes on it joins nothing.
      const cancel = async () => {
        const answered = page.waitForResponse(
          (response) => response.request().postData()?.includes("company.cancel") ?? false,
        );
        await button("Cancel").click();
        await heading("Join a company").waitFor();
        // From here on the attempt is over. A yes before it would still count.
        expect((await answered).ok()).toBe(true);
        await picture(page, "cancelled");
      };
      expect(await answerInBrowser(context, company, go, "yes", { meanwhile: cancel })).toMatch(
        /Not joined\s+This sign-in is over\. Go back to Opensteer and start again\./u,
      );
      expect(await company.live(ann)).toBe(0);
      expect(await alert.count()).toBe(0);

      // A yes, also when the app was loaded anew while the company's page was open.
      const meanwhile = async () => {
        await page.reload();
        await heading("Continue in your browser").waitFor();
        await picture(page, "loaded-anew");
      };
      expect(await answerInBrowser(context, company, go, "yes", { meanwhile })).toContain(
        "Joined Acme",
      );
      await heading("Acme").waitFor();
      await page.getByText("Joined", { exact: true }).waitFor();
      const joined = await settings.innerText();
      expect(joined).toContain("Ann Arbor");
      expect(joined).toMatch(/ann@acme\.example · joined /u);
      expect(joined).toContain("Agents get “Auto” access at most.");
      expect(joined).toContain("Acme AI");
      await picture(page, "joined");

      // A changed rule is in force with the next answer, and Check now asks for it.
      await company.rules({ ...rules, limits: { access: "auto", companyOnly: ["agents"] } });
      await checkNow.click();
      await page.getByText("Agents from outside Opensteer can’t connect.").waitFor();
      await picture(page, "changed-rule");

      // Leaving asks first, and leaves nothing of the company behind.
      await button("Leave…").click();
      await picture(page, "leave");
      await button("Leave").click();
      await page.getByText("Joined", { exact: true }).waitFor({ state: "detached" });
      await expect.poll(() => company.live(ann)).toBe(0);
      await picture(page, "left");
      await page.goto("/settings/account");
      await accountPage.waitFor();
      expect(await settings.innerText()).not.toContain("Acme");

      // Ended by the company: said once, and put away by the person.
      await follow(company.url);
      await answerInBrowser(context, company, go, "yes");
      await page.getByText("Joined", { exact: true }).waitFor();
      await company.end(ann);
      await checkNow.click();
      await page.getByText("Ended", { exact: true }).waitFor();
      await picture(page, "ended");
      await page.goto("/");
      const notice = page.getByText("What it provided is gone, and what is yours is still here.");
      await notice.waitFor();
      await picture(page, "ended-notice");
      await page.getByLabel("Pop-ups").getByRole("button", { name: "Close", exact: true }).click();
      await notice.waitFor({ state: "detached" });

      // IT ties this computer to the company while the person works in it.
      await follow(company.url);
      await answerInBrowser(context, company, go, "yes");
      await page.getByText("Joined", { exact: true }).waitFor();
      folder = systemFolder({ company: company.url });
      await checkNow.click();
      await heading("Join Acme to use Opensteer here").waitFor();
      await picture(page, "gate");
      await button("Join Acme").click();
      await expect
        .poll(() => alert.innerText())
        .toBe("Sign in to Opensteer with your work account first.");
      // This Home names no Account website, so only the app beside it can sign it in.
      await page.getByText("Open the Opensteer app on this computer and sign in there.").waitFor();
      await picture(page, "gate-without-account");
      await account.link(host.store.database);
      const joinAcme = () => button("Join Acme").click();
      expect(await answerInBrowser(context, company, joinAcme, "yes", { email: bob })).toContain(
        "Not joined",
      );
      await expect
        .poll(() => alert.innerText())
        .toMatch(/^You signed in to Acme as bob@acme\.example, but to Opensteer as ann@acme/u);
      expect(await page.getByText(/^You signed in to Acme as bob/u).count()).toBe(1);
      await picture(page, "gate-somebody-else");
      // A page loaded anew stands at the same gate.
      await page.reload();
      await heading("Join Acme to use Opensteer here").waitFor();
      await answerInBrowser(context, company, joinAcme, "yes");
      await heading("Join Acme to use Opensteer here").waitFor({ state: "detached" });
      await page.goto("/settings/company");
      await page.getByText("Joined", { exact: true }).waitFor();
      await page.getByText("This computer belongs to Acme, so only Acme can end this.").waitFor();
      expect(await button("Leave…").count()).toBe(0);
      await picture(page, "locked");

      // Ended on a locked computer, Opensteer stops there.
      await company.end(ann);
      await checkNow.click();
      await heading("Opensteer is stopped on this computer").waitFor();
      await picture(page, "gate-ended");
      await page.setViewportSize({ width: 390, height: 844 });
      await picture(page, "gate-ended-narrow");

      // The one other thing the gate lets a person do.
      await button("Sign out…").click();
      const asked = page.getByRole("dialog");
      await asked.waitFor();
      await picture(page, "gate-sign-out");
      await asked.getByRole("button", { name: "Sign out", exact: true }).click();
      await page.getByText(/^welcome back$/iu).waitFor();
      // Whoever is signed out sees nothing of the company.
      expect(await page.locator("body").innerText()).not.toContain("Acme");
      await picture(page, "signed-out");
      expect(errors).toEqual([]);
    } finally {
      for (const step of close) await step();
    }
  },
);
