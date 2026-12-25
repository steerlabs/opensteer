import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import {
  copiedCompanyServer,
  realCompanyServer,
  type TestCompanyServer,
} from "../apps/host/src/company/company-server.test-support.js";
import { companyJoinPath } from "../packages/protocol/src/index.js";

/*
 * A person and their company in the web app itself: the production build, served by a whole Home,
 * in a real browser. `OPENSTEER_COMPANY_SERVER` names a checkout of the company's server, whose own
 * pages are then clicked through; without one its wire answers, and the person's yes or no is
 * given for them. `OPENSTEER_COMPANY_ARTIFACT_DIR` keeps a picture of every stop.
 */
export const ann = "ann@acme.example";
export const bob = "bob@acme.example";
const checkout = process.env.OPENSTEER_COMPANY_SERVER;
const artifacts = process.env.OPENSTEER_COMPANY_ARTIFACT_DIR;

export const openCompany = (): Promise<TestCompanyServer> =>
  checkout ? realCompanyServer(checkout) : copiedCompanyServer();

/** A browser signed in to the Home at `origin`, and what went wrong in its page. */
export async function openPerson(
  close: (() => Promise<unknown>)[],
  origin: URL,
  cookies: string,
): Promise<{ context: BrowserContext; errors: string[]; page: Page }> {
  const browser = await chromium.launch({ headless: true });
  close.unshift(() => browser.close());
  const context = await browser.newContext({
    baseURL: origin.href,
    reducedMotion: "reduce",
    viewport: { width: 1280, height: 860 },
  });
  context.setDefaultTimeout(20_000);
  await context.addCookies(
    cookies.split("; ").map((pair) => ({
      name: pair.slice(0, pair.indexOf("=")),
      value: pair.slice(pair.indexOf("=") + 1),
      url: origin.href,
    })),
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, errors, page };
}

/** Opens the app as IT's link does, which names the company's server in full. */
export async function followCompanyLink(page: Page, server: string): Promise<void> {
  await page.goto(companyJoinPath(server));
  await page.getByRole("heading", { name: "Join a company", exact: true }).waitFor();
  await page.getByText(server, { exact: true }).waitFor();
}

/** The company's page in the tab the app opened: sign in, look, answer. */
export async function answerInBrowser(
  context: BrowserContext,
  company: TestCompanyServer,
  press: () => Promise<void>,
  says: "yes" | "no",
  { email = ann, meanwhile }: { email?: string; meanwhile?: () => Promise<void> } = {},
): Promise<string> {
  const launch = /\/v1\/integration-authorizations\/[^/]+\/launch/u;
  if (!checkout)
    // The copy has no pages: it answers for the person as soon as the browser is on its way.
    await context.route(launch, async (route) => {
      const launched = await route.fetch({ maxRedirects: 0 });
      await meanwhile?.();
      const back = await company.visit(launched.headers().location!, email, says);
      await route.fulfill({
        contentType: "text/html",
        body: `<script>location.replace(${JSON.stringify(back.href)})</script>`,
      });
    });
  const opened = context.waitForEvent("page");
  await press();
  const tab = await opened;
  if (checkout) {
    const who = tab.getByRole("link", { name: email === ann ? "Ann Arbor" : "Bob Berg" });
    const answer = tab.locator(`button[name=answer][value=${says}]`);
    await who.or(answer).first().waitFor();
    // Signed in from the last time, perhaps as somebody else.
    if (await answer.isVisible()) {
      if (!(await tab.getByText(email).isVisible())) {
        await tab.getByRole("button", { name: "Not you?" }).click();
        await who.click();
      }
    } else await who.click();
    await answer.waitFor();
    await picture(tab, `company-page-${says}`);
    await meanwhile?.();
    await answer.click();
  }
  await tab.getByRole("heading", { name: /Joined|Not joined/u }).waitFor();
  const said = await tab.locator("body").innerText();
  await tab.close();
  await context.unroute(launch);
  return said;
}

let taken = 0;
export async function picture(page: Page, name: string): Promise<void> {
  if (!artifacts) return;
  await mkdir(artifacts, { recursive: true });
  const at = String((taken += 1)).padStart(2, "0");
  // At rest: a dialog that is still arriving is not what a person sees.
  await page.screenshot({
    animations: "disabled",
    path: join(artifacts, `${at}-${name}.png`),
  });
}
