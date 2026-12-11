import { brandIcon } from "../icons/brands.js";
import { ic, type TaskTone } from "./kit.js";
import { browserNav, chromeAddress, chromeProfile } from "./mac.js";
import { opensteerAppIcon } from "./phone.js";
import { agentPointer } from "./sites.js";

/**
 * The business pages the hero film works in: a Salesforce report signed in on the Work profile,
 * the board deck in PowerPoint on the Mac mini, and ChatGPT in a browser on the side. Each is drawn
 * once and can be drawn again inside the phone; the script moves them forward with data attributes.
 */

export const sfCloud = brandIcon("salesforce");
export const pptIcon = brandIcon("powerpoint");
export const gptMark = brandIcon("openai");

// ---------------------------------------------------------------------------
// Salesforce: the Q3 pipeline report

const DEALS = [
  ["Northwind Health", "Enterprise renewal", "$640,000", "Closed Won", "Sep 28"],
  ["Lumen Logistics", "Fleet expansion", "$420,000", "Closed Won", "Sep 19"],
  ["Harbor & Pine", "Platform migration", "$385,000", "Negotiation", "Oct 30"],
  ["Cobalt Analytics", "Analytics add-on", "$212,000", "Closed Won", "Aug 22"],
  ["Meridian Bio", "Pilot to production", "$198,000", "Proposal", "Nov 14"],
  ["Brightline Freight", "Multi-site rollout", "$176,000", "Closed Won", "Jul 30"],
] as const;

/** Closed won by region, in $M, against the quarter before. */
const REGIONS = [
  ["NA West", 1.62, 1.18],
  ["NA East", 1.31, 0.96],
  ["EMEA", 1.12, 0.79],
  ["APAC", 0.77, 0.56],
] as const;

export function crm(
  cls = "",
  tone: TaskTone = "sky",
  title = "Build the Q3 board deck",
  glyph = "task-chart",
): string {
  const max = 1.8;
  const bars = REGIONS.map(
    ([name, q3, q2]) => `<div class="crm__bar"><span class="crm__cols">
      <i class="is-q2" style="height:${((q2 / max) * 100).toFixed(1)}%"></i>
      <i class="is-q3" style="height:${((q3 / max) * 100).toFixed(1)}%"><b>$${q3.toFixed(2)}M</b></i>
    </span><small>${name}</small></div>`,
  ).join("");
  const rows = DEALS.map(
    ([acct, opp, amt, stage, close], i) => `<div class="crm__row" data-d="${i}">
      <span class="crm__acct">${acct}</span><span>${opp}</span><span class="crm__amt">${amt}</span>
      <span><em class="crm__stage${stage === "Closed Won" ? " is-won" : ""}">${stage}</em></span><span>${close}</span></div>`,
  ).join("");
  return `<div class="site crm${cls ? ` ${cls}` : ""}" data-q="">
    <div class="site__scroll">
      <header class="crm__nav">
        <div class="crm__global">
          <span class="crm__logo">${sfCloud}</span>
          <span class="crm__search">${ic("ui-search")}Search…</span>
          <span class="crm__actions">${ic("ui-star")}${ic("ui-settings")}${ic("ui-bell")}<span class="crm__me">A</span></span>
        </div>
        <div class="crm__navigation">${ic("ui-grid")}<b class="crm__app">Sales</b>
          <nav><span>Home</span><span>Opportunities</span><span>Accounts</span><span class="is-on">Reports ${ic("ui-chevron-down")}</span><span>Dashboards</span></nav>
        </div>
      </header>
      <section class="crm__head">
        <small>${ic("ui-chart-column")}Report · Opportunities</small>
        <h3>Q3 Pipeline by Region</h3>
        <div class="crm__filters"><span class="crm__chip crm__chip--q">Close date: <b>Q3 FY25</b>${ic("ui-chevron-down")}</span><span class="crm__chip">Owner: All</span><span class="crm__chip">Stage: All</span></div>
        <span class="crm__export">${ic("ui-download")}Export</span>
      </section>
      <section class="crm__kpis">
        <div><small>Closed won</small><b>$4.82M</b><em>▲ 38% vs Q2</em></div>
        <div><small>Open pipeline</small><b>$11.6M</b><em>for Q4</em></div>
        <div><small>Win rate</small><b>31%</b><em>▲ 4 pts</em></div>
        <div><small>Avg deal</small><b>$86K</b><em>56 deals</em></div>
      </section>
      <section class="crm__chart"><header><b>Closed won by region</b><span><i class="is-q2"></i>Q2<i class="is-q3"></i>Q3</span></header><div class="crm__bars">${bars}</div></section>
      <section class="crm__table">
        <div class="crm__row crm__row--head"><span>Account</span><span>Opportunity</span><span class="crm__amt">Amount</span><span>Stage</span><span>Close</span></div>
        ${rows}
      </section>
    </div>
    ${agentPointer(tone, glyph, title)}
  </div>`;
}

// ---------------------------------------------------------------------------
// PowerPoint: the board deck an agent builds, slide by slide

/** The deck's slides, as thumbnails and as the slide on stage. */
const SLIDES = [
  { id: "1", kind: "title" },
  { id: "2", kind: "bars" },
  { id: "3", kind: "deals" },
  { id: "4", kind: "churn" },
  { id: "5", kind: "plan" },
] as const;

const slideBody = (kind: (typeof SLIDES)[number]["kind"]): string => {
  switch (kind) {
    case "title":
      return `<div class="sl sl--title"><i class="sl__mark"></i><h5>Q3 Board Update</h5><p>Northstar · Board meeting, October 16</p></div>`;
    case "bars":
      return `<div class="sl sl--bars"><h5 class="sl__h"><span class="pp__titleText">Q3 bookings by region</span></h5>
        <div class="sl__chart">${REGIONS.map(
          ([name, q3], i) =>
            `<div class="sl__bar" style="--h:${((q3 / 1.8) * 100).toFixed(1)}%;--i:${i}"><i></i><b>$${q3.toFixed(1)}M</b><small>${name}</small></div>`,
        ).join("")}</div>
        <p class="sl__note">Closed won $4.82M · up 38% on Q2 · Source: Salesforce</p></div>`;
    case "deals":
      return `<div class="sl sl--deals"><h5 class="sl__h">The deals that made the quarter</h5>
        <ol>${DEALS.filter((d) => d[3] === "Closed Won")
          .slice(0, 4)
          .map(([a, o, amt]) => `<li><b>${a}</b><span>${o}</span><em>${amt}</em></li>`)
          .join("")}</ol></div>`;
    case "churn":
      return `<div class="sl sl--churn"><h5 class="sl__h">Churn held at 1.9%</h5><div class="sl__big"><b>1.9%</b><span>gross revenue churn, down from 2.6%</span></div><svg class="sl__line" viewBox="0 0 200 60" aria-hidden="true"><polyline points="0,14 50,20 100,26 150,38 200,44" /></svg></div>`;
    case "plan":
      return `<div class="sl sl--plan"><h5 class="sl__h">Q4 plan</h5><ul><li>Close Harbor &amp; Pine</li><li>Open two EMEA territories</li><li>Launch usage pricing</li></ul></div>`;
  }
};

/** Every slide of the deck, for a view that shows one at a time (the iPhone's PowerPoint). */
export const deckSlides = (): string =>
  SLIDES.map((s) => `<div class="pp__slide" data-s="${s.id}">${slideBody(s.kind)}</div>`).join("");

export function deck(
  cls = "",
  tone: TaskTone = "sky",
  title = "Build the Q3 board deck",
  glyph = "task-chart",
): string {
  const thumbs = SLIDES.map(
    (s, i) =>
      `<div class="pp__thumb" data-s="${s.id}"><small>${i + 1}</small><div class="pp__mini">${slideBody(s.kind)}</div></div>`,
  ).join("");
  const stage = SLIDES.map(
    (s) => `<div class="pp__slide" data-s="${s.id}">${slideBody(s.kind)}</div>`,
  ).join("");
  return `<div class="site pp${cls ? ` ${cls}` : ""}" data-cur="1" data-built="">
    <div class="pp__win">
      <div class="pp__bar"><span class="nm__lights"><i></i><i></i><i></i></span><span class="pp__quick">${ic("ui-home")}${ic("ui-undo")}</span><span class="pp__file">${pptIcon}Q3 Board Update</span>
        <span class="pp__people acur--${tone}"><i class="pp__you">A</i><i class="pp__bot">${ic(glyph)}</i></span><span class="pp__share">${ic("ui-share")}Share</span></div>
      <div class="pp__ribbon"><span class="is-on">Home</span><span>Insert</span><span>Design</span><span>Transitions</span><span>Animations</span><span>Slide Show</span><span>Review</span></div>
      <div class="pp__tools">
        <span class="pp__toolGroup"><span title="Paste">${ic("ui-clipboard")}</span><span title="New slide">${ic("ui-layout")}${ic("ui-chevron-down")}</span></span>
        <span class="pp__toolGroup"><span class="pp__font" title="Font">${ic("ui-type")}${ic("ui-chevron-down")}</span><span title="Bold">${ic("ui-bold")}</span><span title="Italic">${ic("ui-italic")}</span><span title="Underline">${ic("ui-underline")}</span></span>
        <span class="pp__toolGroup"><span title="Bulleted list">${ic("ui-list")}</span><span title="Arrange">${ic("ui-layers")}</span><span title="Insert picture">${ic("ui-image")}</span></span>
      </div>
      <div class="pp__body">
        <div class="pp__thumbs">${thumbs}</div>
        <div class="pp__stage">${stage}</div>
      </div>
      ${msVerify}
    </div>
    ${agentPointer(tone, glyph, title)}
  </div>`;
}

/**
 * Microsoft's sign-in check over PowerPoint: a code from the person's authenticator app, the one
 * thing in the film only the person can do. Hidden until `.site.pp.is-verifying`.
 */
const msLogo = `<span class="msv__logo">${brandIcon("microsoft")}</span>`;
const msVerify = `<div class="msv">
  <div class="msv__card">
    <div class="msv__brand">${msLogo}<span>Microsoft</span></div>
    <div class="msv__acct">alex@northstar.com</div>
    <h6>Enter code</h6>
    <p>Enter the code displayed in the Microsoft Authenticator app on your mobile device</p>
    <div class="msv__field"><span class="msv__code"></span><em>Code</em></div>
    <div class="msv__foot"><span class="msv__btn">Verify</span></div>
  </div>
  <div class="msv__saved">Saved to SharePoint</div>
</div>`;

// ---------------------------------------------------------------------------
// ChatGPT in a browser, with Opensteer connected as an app. `data-at` on `.gpt` tells where its
// call to Opensteer stands: "ask" (waiting for the person), "work", then "done" with the answer.

export function chatgpt(): string {
  return `<div class="gpt">
    <div class="gpt__chrome">
      <div class="gpt__tabs">
        <span class="nm__lights gpt__lights"><i></i><i></i><i></i></span>
        <span class="gpt__tab">${gptMark}ChatGPT${ic("ui-close")}</span>
        <span class="ow__btn" title="New tab">${ic("ui-plus")}</span>
      </div>
      <div class="pb pb--browser gpt__toolbar">
        ${browserNav()}
        ${chromeAddress("chatgpt.com", "/", "gpt__addr")}
        ${chromeProfile()}
        <span class="ow__btn" title="Browser menu">${ic("ui-more-vertical")}</span>
      </div>
    </div>
    <div class="gpt__app">
      <aside class="gpt__side">
        <span class="gpt__new">${gptMark}New chat</span>
        <small>Today</small>
        <span class="is-on">Investor update</span><span>Hiring plan Q4</span>
        <small>Yesterday</small>
        <span>Pricing page copy</span><span>Board agenda</span>
      </aside>
      <main class="gpt__main">
        <header class="gpt__model">ChatGPT <em>6.2</em>${ic("ui-chevron-down")}</header>
        <div class="gpt__thread">
          <div class="gpt__you"><span class="gpt__typed"></span></div>
          <div class="gpt__call">
            <span class="gpt__callIcon">${opensteerAppIcon}</span>
            <span class="gpt__callText"><b>Opensteer</b>
              <span data-g="ask">Waiting for you to allow it in Opensteer</span>
              <span data-g="work">Reading the Q3 dashboard in your Salesforce…</span>
              <span data-g="done">Read the Q3 Sales Dashboard in Salesforce</span>
            </span>
            <i class="gpt__spin"></i>${ic("ui-check", "gpt__ok")}
          </div>
          <div class="gpt__ans">
            <p>Q3 closed <b>$4.82M</b>, up 38% on Q2. The three biggest wins:</p>
            <ol><li>Northwind Health <em>$640K</em></li><li>Lumen Logistics <em>$420K</em></li><li>Cobalt Analytics <em>$212K</em></li></ol>
            <p class="gpt__draft">Here’s a first draft of the investor update…</p>
          </div>
        </div>
        <div class="gpt__input"><span class="gpt__plus">${ic("ui-plus")}</span><span class="gpt__conn">${opensteerAppIcon}Opensteer</span><span class="gpt__ph"><span class="gpt__in"></span><em>Ask anything</em></span><span class="gpt__send">${ic("ui-arrow-up")}</span></div>
      </main>
    </div>
  </div>`;
}
