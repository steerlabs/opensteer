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
    ${sandboxCpuSeconds ? duration(sandboxCpuSeconds) + " of sandbox processor time each week" : "No sandboxes"}<br>
    ${duration(aloneSeconds)} awake while you’re away each UTC month`;
}

export function listPlans(offers: ComputerOffers, choose: boolean) {
  const rows = offers.plans
    .map((plan) =>
      choose
        ? `<label class="consent"><input type="radio" name="plan" value="${escapeHtml(plan.id)}" required><span>${description(plan)}</span></label>`
        : `<p class="lead">${description(plan)}</p>`,
    )
    .join("");
  return `${choose ? `<input type="hidden" name="version" value="${offers.version}">` : ""}${rows}
    <p class="fine">${offers.tax === "added" ? "Tax is added at checkout. " : offers.tax === "included" ? "Tax included. " : ""}Use your computer as long as you like. After its time alone runs out, it sleeps when you leave. Sandboxes can pause when their time runs out. There are no extra usage charges.</p>`;
}

export const changePlanPath = "/cloud-computer/plan";
const when = (seconds: number) => new Date(seconds * 1000).toUTCString();
const effects =
  '<p class="fine">Hours count as soon as the plan starts. Changes to size and disk take effect the next time you start from power-off. Waking from sleep doesn’t change the size. The disk never shrinks.</p>';

export function changesFor(
  id: string,
  view: Awaited<ReturnType<import("./plan-changes.js").PlanChanges["view"]>>,
) {
  if (!view) return "";
  const { current, waiting, next, targets } = view;
  const pending = waiting
    ? `<p class="lead">Your change to ${escapeHtml(waiting.target.name)} is waiting for confirmation. Your current plan stays in place until then.</p>
    ${waiting.pay ? `<a class="btn btn--primary" rel="noreferrer" href="${escapeHtml(waiting.pay)}">Complete payment with Stripe</a>` : ""}`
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
  return `<p class="lead">${description(current)}</p>${later}${pending}${choices ? `<h2 class="section-title">Change plan</h2>${choices}${effects}` : ""}`;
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
  return `<p class="lead">${description(target)}</p><p class="lead"><strong>Due today · ${escapeHtml(amount)}</strong><br>${timing}</p>${effects}
    <form method="post" action="${changePlanPath}">
      <input type="hidden" name="id" value="${escapeHtml(id)}">
      <input type="hidden" name="confirm" value="${escapeHtml(key)}">
      <button class="btn btn--primary" type="submit">Confirm change</button>
    </form>`;
}
