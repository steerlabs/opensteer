import { cloudComputerPriceLine } from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import type { ComputerOffers } from "./computer-offers.js";
import type { ComputerOffer } from "./plans.js";

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const left = seconds % 60;
  return [
    hours || !seconds ? hours + " h" : "",
    minutes ? minutes + " min" : "",
    left ? left + " s" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function description(plan: ComputerOffer) {
  const { memoryGiB, diskGb, sandboxCpuSeconds, aloneSeconds } = plan.includes;
  return `<strong>${escapeHtml(plan.name)} · ${escapeHtml(cloudComputerPriceLine(plan, "en-US").line)}</strong><br>
    ${memoryGiB} GiB memory · ${memoryGiB / 4} processors · ${diskGb} GB disk<br>
    ${sandboxCpuSeconds ? duration(sandboxCpuSeconds) + " of sandbox processor time each UTC week" : "No sandboxes"}<br>
    ${duration(aloneSeconds)} awake while you’re away each UTC month`;
}

function taxNote(tax: ComputerOffers["tax"]) {
  return tax === "added"
    ? "Tax is added to the recurring price. "
    : tax === "included"
      ? "Tax included. "
      : "";
}

export function listPlans(offers: ComputerOffers, choose: boolean, again = false) {
  const rows = offers.plans
    .map((plan) =>
      choose
        ? `<label class="consent"><input type="radio" name="plan" value="${escapeHtml(plan.id)}" required><span>${description(plan)}</span></label>`
        : `<p class="lead">${description(plan)}</p>`,
    )
    .join("");
  return `${choose ? `<input type="hidden" name="version" value="${offers.version}">` : ""}${rows}
    <p class="fine">${taxNote(offers.tax)}Cancel any time. Use your computer as long as you like. After its time alone runs out, it sleeps when you leave. Sandboxes can pause when their time runs out. There are no extra usage charges. Turn on “Keep computer running” in the app to use your time away.</p>${again ? effects : ""}`;
}

export const changePlanPath = "/cloud-computer/plan";
const when = (seconds: number) => new Date(seconds * 1000).toUTCString();
const effects =
  '<p class="fine">Hours count as soon as the plan starts. For changes to size and disk, choose “Shut down” and start again from power-off. Waking from sleep doesn’t change the size. The disk never shrinks.</p>';

export function changesFor(
  id: string,
  view: Awaited<ReturnType<import("./plan-changes.js").PlanChanges["view"]>>,
) {
  if (!view) return "";
  const { current, waiting, next, targets } = view;
  const pending = !waiting
    ? ""
    : view.payable && waiting.expiresAt
      ? `<p class="lead">Payment for ${escapeHtml(waiting.target.name)} is open until ${when(waiting.expiresAt)}. Your current plan stays in place until payment.</p>
    ${waiting.pay ? `<a class="btn btn--primary" rel="noreferrer" href="${escapeHtml(waiting.pay)}">Complete payment with Stripe</a>` : ""}
    <form method="post" action="${changePlanPath}"><input type="hidden" name="id" value="${escapeHtml(id)}"><button class="btn" name="cancel" value="${escapeHtml(waiting.key)}">Cancel this change</button></form>`
      : `<p class="lead">We’re confirming this change with Stripe. <a href="/cloud-computer">Refresh</a></p>`;
  const usage = view.usage;
  const size = (
    label: string,
    machine: NonNullable<typeof usage>["size"]["now"],
    disk?: number,
  ) => {
    const specs = [
      machine && `${machine.memoryGiB} GiB memory · ${machine.processors} processors`,
      disk && `${disk} GB disk`,
    ].filter(Boolean);
    return specs.length ? `<p class="fine">${label} · ${escapeHtml(specs.join(" · "))}</p>` : "";
  };
  const actual = usage
    ? size("Now", usage.size.now, usage.disk.nowGb) +
      (usage.size.next || usage.disk.nextGb
        ? size(
            "After Shut down and start",
            usage.size.next ?? usage.size.now,
            usage.disk.nextGb ?? usage.disk.nowGb,
          )
        : "")
    : "";
  const later = next
    ? `<p class="lead">Your next plan starts on ${when(next.at)}.</p><p class="lead">${description(next.plan)}</p>`
    : "";
  const choices = targets
    .map(
      (plan) => `<form method="post" action="${changePlanPath}">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="plan" value="${escapeHtml(plan.id)}">
      <button class="btn btn--block" type="submit">${next ? "Keep" : "Review"} ${escapeHtml(plan.name)} · ${escapeHtml(cloudComputerPriceLine(plan, "en-US").line)}</button></form>`,
    )
    .join("");
  return `<p class="lead">${description(current)}</p>${actual}${later}<p class="fine">${taxNote(view.tax)}Cancel any time. Turn on “Keep computer running” in the app to use your time away.</p>${pending}${choices ? `<h2 class="section-title">Change plan</h2>${choices}` : ""}${effects}`;
}

export function confirmation(id: string, change: import("./plan-changes.js").PlanChange) {
  const { target, kind, due, end, key } = change;
  const amount = cloudComputerPriceLine(
    { currency: target.currency, amountMinor: due },
    "en-US",
  ).price;
  const timing =
    kind === "down"
      ? `Your current plan lasts until ${when(end)}. The new plan starts then.`
      : kind === "restore"
        ? "Keep your current plan and cancel the scheduled change."
        : "The new plan starts when Stripe confirms payment.";
  return `<p class="lead">${description(target)}</p><p class="lead"><strong>Due today · ${escapeHtml(amount)}</strong><br>${change.credit ? `Account credit applied · ${escapeHtml(cloudComputerPriceLine({ currency: target.currency, amountMinor: change.credit }, "en-US").price)}<br>` : ""}${timing}</p>
    <p class="lead">Next payment on ${when(end)} · ${escapeHtml(cloudComputerPriceLine(target, "en-US").price)}. ${taxNote(change.tax)}Cancel any time.</p>${effects}
    <form method="post" action="${changePlanPath}">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="confirm" value="${escapeHtml(key)}">
      <button class="btn btn--primary" type="submit">Confirm change</button>
    </form>`;
}
