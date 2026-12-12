import { brandIcon } from "../icons/brands.js";
import { ic, type TaskTone } from "./kit.js";
import { browserNav, chromeAddress, chromeProfile } from "./mac.js";
import { opensteerAppIcon } from "./phone.js";
import { agentPointer } from "./sites.js";

/**
 * The business pages the hero film works in: a read-only intranet report in the Work profile,
 * the board deck in Keynote on the Mac mini, and ChatGPT in a browser on the side. Each is drawn
 * once and can be drawn again inside the phone; the script moves them forward with data attributes.
 */

export const ledgerIcon = brandIcon("ledger");
export const boardIcon = brandIcon("boardroom");
export const gptMark = brandIcon("openai");

// ---------------------------------------------------------------------------
// Northstar’s intranet: the Q3 pipeline report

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
          <span class="crm__logo">${ledgerIcon}Northstar <b>Intranet</b></span>
          <span class="crm__search">${ic("ui-search")}Find an account</span>
          <span class="crm__actions">${ic("ui-star")}${ic("ui-settings")}${ic("ui-bell")}<span class="crm__me">A</span></span>
        </div>
        <div class="crm__navigation">${ic("ui-grid")}<b class="crm__app">Sales ledger</b>
          <nav><span>Home</span><span>Opportunities</span><span>Accounts</span><span class="is-on">Reports ${ic("ui-chevron-down")}</span><span>Dashboards</span></nav>
        </div>
      </header>
      <section class="crm__head">
        <small>${ic("ui-chart-column")}Report · Opportunities</small>
        <h3>Q3 Pipeline by Region</h3>
        <div class="crm__filters"><span class="crm__chip crm__chip--q">Close date: <b>Q3 FY26</b>${ic("ui-chevron-down")}</span><span class="crm__chip">Owner: All</span><span class="crm__chip">Stage: All</span></div>
        <span class="crm__access">${ic("ui-file")}View only</span>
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
// Keynote: the board deck an agent builds, slide by slide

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
      return `<div class="sl sl--title"><h5>Q3 Board<br/>Update</h5><p></p></div>`;
    case "bars":
      return `<div class="sl sl--bars"><h5 class="sl__h"><span class="pp__titleText">Q3 bookings by region</span></h5>
        <div class="sl__chart">${REGIONS.map(
          ([name, q3], i) =>
            `<div class="sl__bar" style="--h:${((q3 / 1.8) * 100).toFixed(1)}%;--i:${i}"><i></i><b>$${q3.toFixed(1)}M</b><small>${name}</small></div>`,
        ).join("")}</div>
        <p class="sl__note">Closed won $4.82M · up 38% on Q2 · Source: Northstar sales ledger</p></div>`;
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

/** Every slide of the deck, for a view that shows one at a time (the iPhone's Boardroom). */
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
      <div class="pp__bar">
        <span class="nm__lights"><i></i><i></i><i></i></span>
        <span class="pp__file">Q3 Board Update${ic("ui-chevron-down")}</span>
        <div class="pp__tools">
          <span>${ic("ui-play")}</span>
          <span title="New slide">${ic("ui-plus")}</span>
          <span>${ic("ui-table")}${ic("ui-chart-column")}${ic("ui-type")}${ic("ui-layers")}${ic("ui-image")}</span>
          <span>${ic("ui-message")}</span>
          <span>100%${ic("ui-chevron-down")}</span>
        </div>
        <span class="pp__share">${ic("ui-share")}</span>
        <span class="pp__format">${ic("ui-pencil")}${ic("ui-panel")}</span>
      </div>
      <div class="pp__body">
        <div class="pp__thumbs">${thumbs}</div>
        <div class="pp__stage">${stage}</div>
      </div>
    </div>
    ${agentPointer(tone, glyph, title)}
  </div>`;
}

/**
 * Boardroom’s sign-in check: a code from the person's authenticator app, the one
 * thing in the film only the person can do. The sign-in belongs to the portal in a separate browser tab.
 */
const boardLogo = `<span class="msv__logo">${boardIcon}</span>`;
export const boardVerify = `<div class="site msv">
  <div class="msv__card">
    <div class="msv__brand">${boardLogo}<span>Northstar Boardroom</span></div>
    <div class="msv__acct">alex@northstar.example</div>
    <h6>Enter code</h6>
    <p>Enter the code from your authenticator to save this draft in the board portal.</p>
    <div class="msv__field"><span class="msv__code"></span><em>Code</em></div>
    <div class="msv__foot"><span class="msv__btn">Verify</span></div>
  </div>
  <div class="msv__saved">${ic("ui-check-circle")} Q3 Board Update saved as a private draft</div>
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
        <span class="gpt__home">${gptMark}${ic("ui-collapse")}</span>
        <span class="gpt__new">${ic("ui-compose")}New chat</span>
        <span class="gpt__new">${ic("ui-search")}Search chats</span>
        <span class="gpt__new">${ic("ui-image")}Images</span>
        <span class="gpt__new">${ic("ui-grid")}Apps</span>
        <small>Recent</small>
        <span class="is-on">Investor update</span><span>Hiring plan Q4</span>
        <span>Pricing page copy</span><span>Board agenda</span>
        <span class="gpt__account"><i>AL</i>Alex Lee</span>
      </aside>
      <main class="gpt__main">
        <header class="gpt__model">ChatGPT ${ic("ui-chevron-down")}<span>${ic("ui-share")} Share ${ic("ui-more")}</span></header>
        <div class="gpt__thread">
          <div class="gpt__you"><span class="gpt__typed"></span></div>
          <div class="gpt__call">
            <span class="gpt__callIcon">${opensteerAppIcon}</span>
            <span class="gpt__callText"><b>Opensteer</b>
              <span data-g="ask">Waiting for you to allow it in Opensteer</span>
              <span data-g="work">Reading your private Q3 sales report…</span>
              <span data-g="done">Read the Q3 report in your sales portal</span>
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
