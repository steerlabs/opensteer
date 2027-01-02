import {
  cloudComputerPriceLine,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { escapeHtml, frame, icon, statusMark } from "@opensteer/shared/browserPage";
import type { BillingPlan } from "../billing/plans.js";
import type { BrowserOrderView } from "../cloud-computers/browser-orders.js";
import type { BrowserOnly } from "../cloud-computers/browser-only.js";
import type { StripeTax } from "../cloud-computers/stripe.js";

type Access = Awaited<ReturnType<BrowserOnly["access"]>>;
type BrowserPlan = Extract<BillingPlan, { product: "browser" }>;

/** Why there was no card page. Nobody paid in any of these. */
export const browserOrderRefusals = {
  changed: "What we offer has changed. Look at it again before you go on.",
  closed: "You can’t buy one right now. You weren’t charged.",
  full: "Somebody else just took the last free place. You weren’t charged.",
} as const;

/** The page where a browser is bought, for somebody who is signed in. */
export function browserPlansBody(input: {
  name: string;
  /** Who is signed in, and how to change that. */
  account: string;
  privacy: string;
  website: URL;
  path: string;
  person: { accountId: ControlPlaneAccountId; access: Access };
  order: BrowserOrderView | undefined;
  plans: readonly BillingPlan[];
  room: boolean;
  tax: StripeTax;
  notice?: string | undefined;
}) {
  const { access, accountId } = input.person;
  const name = input.name;
  const account = `<input type="hidden" name="account" value="${escapeHtml(accountId)}">`;
  const foot = { start: input.privacy };
  const notice = input.notice
    ? `<div class="alert" role="alert"><p class="alert__title">${escapeHtml(input.notice)}</p></div>`
    : "";
  const says = (title: string, description: string, content = "", ok = false) =>
    frame({
      ...(ok ? { art: statusMark("ok", "check") } : {}),
      title,
      description,
      content: notice + input.account + content,
      foot,
    });

  if (access.access === "ready")
    return access.canDelete
      ? says("You're in", `Open ${name} on your Mac and sign in with this account.`, "", true)
      : says(name, "Your Opensteer Cloud Computer already comes with a browser.");
  if (access.access === "deleting") return says(name, "Your browser is being deleted.");
  if (access.access === "stopped") return says(name, `${name} is unavailable for this account.`);
  if (access.access === "unavailable")
    return says(name, "Your browser is paused. Nothing in it is deleted.");
  if (input.order?.state === "paid")
    return says("Payment received", "We’re getting your browser ready. This page updates itself.");
  if (input.order?.state === "open" && input.order.url)
    return says(
      "Your payment page is open",
      "You haven’t been charged. We’re keeping a place for you for a few more minutes.",
      `<div class="moves"><a class="btn btn--primary btn--large" href="${escapeHtml(input.order.url)}">Go to payment</a>
        <form method="post" action="${input.path}">${account}<button class="btn btn--large" type="submit" name="action" value="cancel">Don’t buy</button></form></div>`,
    );

  const back =
    input.order?.state === "refunding" || input.order?.state === "refunded"
      ? `<div class="alert" role="status"><p class="alert__title">We couldn’t give you a browser.</p><p class="lead">${
          input.order.state === "refunded"
            ? "We sent your money back. Your bank can take some days to show it."
            : "Your money is on its way back, and nothing more will be charged."
        }</p></div>`
      : "";
  const plans = input.plans.filter((plan): plan is BrowserPlan => plan.product === "browser");
  if (!access.buy?.open || !plans.length)
    return says(name, "You can’t buy one right now. You can’t be charged.", back);
  if (!input.room)
    return says(name, "There’s no free place now. You can’t be charged. Look again later.", back);

  const tax = {
    added: "Tax is added on the payment page, where you see the full amount before you pay.",
    included: "Tax is included.",
  };
  const choices = plans
    .map((plan, at) => {
      const { price } = cloudComputerPriceLine(plan, "en-US");
      return `<label class="choice"><input class="choice__input" type="radio" name="plan" required value="${escapeHtml(`${plan.id}:${plan.amountMinor}`)}"${at === 0 ? " checked" : ""}><span class="choice__head"><span class="choice__names"><span class="choice__title">${escapeHtml(plan.name)}</span></span>${plans.length > 1 ? '<span class="choice__radio" aria-hidden="true"></span>' : ""}</span><span class="choice__rule"></span><span class="choice__price">${escapeHtml(price)}<span class="choice__interval"> a ${plan.interval}</span></span><span class="lead">${plan.includes.trafficGb.toLocaleString("en-US")} GB of traffic at full speed each ${plan.interval}. After that, pages load more slowly until the next one. You’re never charged more for it.</span></label>`;
    })
    .join("");
  const legal = (path: string, text: string) =>
    `<a href="${escapeHtml(new URL("/cloud/" + path, input.website).href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  return frame({
    title: name,
    description:
      "Your browser is ready as soon as you’ve paid. If we can’t give you one, you get your money back.",
    content: `${notice}${back}${input.account}<form class="form" method="post" action="${input.path}">${account}
      <input type="hidden" name="terms" value="${escapeHtml(access.buy.terms)}">
      <fieldset class="choices">${choices}</fieldset>
      <p class="lead">${icon("check")} Renews by itself until you cancel. ${input.tax ? tax[input.tax] : ""}</p>
      <label class="consent"><input type="checkbox" required name="adult" value="yes"><span>I'm 18 or older.</span></label>
      <label class="consent"><input type="checkbox" required name="usResident" value="yes"><span>I live in the United States.</span></label>
      <label class="consent"><input type="checkbox" required name="agree" value="yes"><span>I agree to the ${legal("terms", "Terms")} and ${legal("acceptable-use", "Acceptable Use Policy")} and have read the ${legal("privacy", "Privacy Policy")}.</span></label>
      <button class="btn btn--primary btn--large" type="submit" name="action" value="buy">Go to payment</button>
    </form>`,
    foot,
  });
}
