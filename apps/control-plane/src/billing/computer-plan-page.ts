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
