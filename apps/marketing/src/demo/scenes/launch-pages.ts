import summit from "../assets/northstar.webp";
import alps from "../assets/alpenglow.webp";
import berlin from "../assets/press-facade.webp";
import { ic } from "../story/kit.js";
import { questionCard } from "../story/mac.js";
import { agentPointer } from "../story/sites.js";
import { appLogo, previewLogo } from "./work.js";

// Three private publishing tools and one document in Preview. Only the pointers
// carry task names, just as they do on the surfaces in the full workspace.
export const adjustments = [
  { key: "exposure", label: "Exposure", value: "+0.6", position: 65 },
  { key: "contrast", label: "Contrast", value: "+24", position: 74 },
  { key: "warmth", label: "Warmth", value: "+12", position: 62 },
];

const photo = () => `<div class="site issue-photo">
  <div class="issue-bar">${appLogo("archive")}<b>Photo archive</b>
    <span class="issue-tools">${ic("ui-undo")}${ic("ui-sliders")}<strong>Save edit</strong></span>
  </div>
  <div class="grade">
    <div class="grade__view"><img src="${summit}" alt=""></div>
    <div class="grade__controls">
      <div class="grade__heading">${ic("ui-sliders")} Adjust ${ic("ui-chevron-down")}</div>
      ${adjustments
        .map(
          ({ key, label }) => `<div class="grade__row" data-adjust="${key}">
        <span>${label}<b>0</b></span><div class="grade__rail"><i></i></div>
      </div>`,
        )
        .join("")}
    </div>
  </div>
  ${agentPointer("sky", "task-document", "Edit photo")}
</div>`;

export const invoices = [
  { label: "Paper", amount: 4200 },
  { label: "Press run", amount: 1800 },
  { label: "Binding", amount: 1560 },
  { label: "Delivery", amount: 840 },
];
export const invoiceTotal = invoices.reduce((sum, bill) => sum + bill.amount, 0);
export const money = (amount: number) => `$${amount.toLocaleString("en-US")}`;

const costs = () => `<div class="site issue-costs">
  <div class="issue-bar">${appLogo("ledger")}<b>Print budget</b>
    <span class="issue-tools">Issue 08 ${ic("ui-chevron-down")}</span>
  </div>
  <div class="bills">
    <div class="bills__chart">
      <svg viewBox="0 0 200 200" fill="none" stroke-width="15">
        <circle cx="100" cy="100" r="90" stroke="#e4efe9"/>
        <circle class="bills__arc" cx="100" cy="100" r="90" stroke="#14946b" stroke-linecap="round" pathLength="100" stroke-dasharray="100" transform="rotate(-90 100 100)"/>
      </svg>
      <b></b><span>matched</span>
    </div>
    <div class="bills__list">
      <div class="bills__heading">Invoices <span>Amount</span></div>
      ${invoices.map(({ label, amount }, i) => `<div class="bills__line" data-bill="${i}"><i>${ic("ui-check")}</i><span>${label}</span><span class="bills__amount">${money(amount)}</span></div>`).join("")}
      <div class="bills__total">Total <span>${money(invoiceTotal)}</span></div>
    </div>
  </div>
  ${agentPointer("green", "task-receipt", "Match bills")}
</div>`;

export const details = [
  ["Email", "lena@example.com"],
  ["Phone", "(415) 555-0136"],
  ["Address", "28 Vale St, San Francisco"],
];

const release = () => `<div class="site issue-release">
  <div class="issue-bar">${previewLogo}<b>Release.pdf</b>
    <span class="issue-tools">${ic("ui-desktop")} Local model</span>
  </div>
  <div class="release-sheet">
    <div class="release-sheet__title">Photo release</div>
    <div class="release-sheet__name">Contributor <b>Lena Ortiz</b></div>
    ${details.map(([label, value], index) => `<div class="release-sheet__field">${label}<span data-detail="${index}">${value}</span></div>`).join("")}
    <div class="release-sheet__signature">Signature <i>Lena Ortiz</i></div>
  </div>
  ${agentPointer("magenta", "task-document", "Redact details")}
</div>`;

const cover = (src: string, title: string) => `<div class="proof__cover">
  <img src="${src}" alt="" decoding="async" fetchpriority="low">
  <div class="proof__ink"><b>Roam</b><span>08 &nbsp; / &nbsp; TRAVEL JOURNAL</span><strong>${title}</strong></div>
</div>`;

const proof = () => `<div class="site issue-proof">
  <div class="issue-bar">${appLogo("boardroom")}<b>Cover proof</b>
    <span class="issue-tools">Issue 08</span>
  </div>
  <div class="proof">
    ${cover(berlin, "Berlin")}
    ${cover(alps, "The Alps")}
  </div>
  <div class="ow proof__question">
    ${questionCard("cover", "Which cover?", "Both photos are cleared for print.", [
      ["Berlin", "Architecture"],
      ["The Alps", "Landscape"],
    ])}
  </div>
  ${agentPointer("purple", "task-rocket", "Set cover")}
</div>`;

export const issuePages = () =>
  `<div class="issue">${photo()}${costs()}${release()}${proof()}</div>`;
