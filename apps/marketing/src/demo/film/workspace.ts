import { AGENT_MARK, CURSOR_MARK, LOGOS, geminiMark } from "../logos.js";
import { shareOf } from "./clock.js";
import { PACER } from "./pages/pacer.js";
import { EXCEL } from "./pages/excel.js";
import { DECK as SLIDE, POWERPOINT } from "./pages/powerpoint.js";
import { RETAILLINK } from "./pages/retaillink.js";
import { fileKeyframes, pointerClicks, pointerPath } from "./pointer.js";
import "./workspace.css";

/**
 * The Opensteer desktop app on Alex's Mac, for the morning half of the hero film: one person's
 * operating system for AI agents, moving seamlessly from waking up at 7:00 AM through Retail
 * Link autopilot (7:02 AM), side-by-side PowerPoint co-editing (9:14 AM), and live remote steering
 * from iPhone (11:30 AM).
 *
 * Frame 1 immediately proves "operating system for AI agents":
 * - Left sidebar: multiple real jobs living together (Sales report · Daily 7 AM, Q4 Board Deck ·
 *   Live, SAP Invoice · Needs approval, Front door · Watching) + Work browser tabs + Connected
 *   devices strip (MacBook Pro, iPhone, Home).
 * - Top tabs: real computer tabs (Chrome, PowerPoint, iPhone).
 * - Center workspace: Opensteer ready for your next task, splitting seamlessly into your real
 *   signed-in apps and task threads.
 */

const svg = (box: string, body: string, cls = ""): string =>
  `<svg${cls ? ` class="${cls}"` : ""} viewBox="${box}" aria-hidden="true">${body}</svg>`;

/** Something that appears at a share of the work, or goes at one. */
const on = (body: string, at: number, cls = ""): string =>
  `<span class="ws-on${cls ? ` ${cls}` : ""}" style="--at:${at}">${body}</span>`;
const off = (body: string, at: number, cls = ""): string =>
  `<span class="ws-off${cls ? ` ${cls}` : ""}" style="--at:${at}">${body}</span>`;
/** Something that shows only between two shares of the work. */
const during = (body: string, from: number, to: number, cls = ""): string =>
  `<span class="ws-win${cls ? ` ${cls}` : ""}" style="--at:${from};--to:${to}">${body}</span>`;
/** Several states of one spot, laid over each other. */
const stack = (cls: string, ...layers: string[]): string =>
  `<span class="ws-stack ${cls}">${layers.join("")}</span>`;

type Scene = "sales" | "deck" | "ask";
const SCENES = ["sales", "deck", "ask"] as const;
const layer = (scene: Scene, body: string, solid = false): string =>
  `<div class="ws-sc ws-sc--${scene} ws-p--${scene}${solid ? " ws-sc--solid" : ""}">${body}</div>`;
const scenes = (cls: string, of: (scene: Scene) => string, solid = false): string =>
  `<div class="ws-scenes ${cls}">${SCENES.map((scene) => layer(scene, of(scene), solid)).join("")}</div>`;

// ---------- The AIs' marks ----------

let gradients = 0;
const gemini = (): string => geminiMark(`ws-gem-${++gradients}`);
const mark = {
  claude: () => `<span class="ws-mk ws-mk--claude">${LOGOS.claude}</span>`,
  chatgpt: () => `<span class="ws-mk ws-mk--gpt">${LOGOS.chatgpt}</span>`,
  grok: () => `<span class="ws-mk ws-mk--grok">${LOGOS.grok}</span>`,
  muse: () => `<span class="ws-mk ws-mk--muse">${LOGOS.muse}</span>`,
  gemini: () => `<span class="ws-mk ws-mk--gem">${gemini()}</span>`,
  cursor: () => `<span class="ws-mk ws-mk--cursor">${CURSOR_MARK}</span>`,
  // Alex's own agents, one for each job in the sidebar, each in its own colour.
  sales: () => `<span class="ws-mk ws-mk--agent ws-mk--sales">${AGENT_MARK}</span>`,
  deck: () => `<span class="ws-mk ws-mk--agent ws-mk--deck">${AGENT_MARK}</span>`,
  invoice: () => `<span class="ws-mk ws-mk--agent ws-mk--invoice">${AGENT_MARK}</span>`,
  door: () => `<span class="ws-mk ws-mk--agent ws-mk--door">${AGENT_MARK}</span>`,
};
type AiKey = keyof typeof mark;

// ---------- Small icons, after lucide (the real app's set) ----------

const stroke = (d: string, cls = ""): string =>
  svg(
    "0 0 24 24",
    `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</g>`,
    cls,
  );
const ico = {
  search: stroke(`<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>`),
  panel: stroke(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>`),
  voice: stroke(`<path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3"/>`),
  plus: stroke(`<path d="M12 5v14M5 12h14"/>`),
  doc: stroke(
    `<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>`,
  ),
  monitor: stroke(`<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>`),
  phone: stroke(`<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10.5 18h3"/>`),
  home: stroke(
    `<path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V20a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9.5"/>`,
  ),
  up: stroke(`<path d="M12 19V5M6 11l6-6 6 6"/>`),
  back: stroke(`<path d="M19 12H5M12 19l-7-7 7-7"/>`),
  fwd: stroke(`<path d="M5 12h14M12 5l7 7-7 7"/>`),
  right: stroke(`<path d="m9 18 6-6-6-6"/>`),
  reload: stroke(`<path d="M20 12a8 8 0 1 1-2.3-5.7L20 8.5M20 4v4.5h-4.5"/>`),
  more: stroke(
    `<circle cx="5" cy="12" r=".6"/><circle cx="12" cy="12" r=".6"/><circle cx="19" cy="12" r=".6"/>`,
  ),
  check: stroke(`<path d="M5 12.5l4.5 4.5L19 7.5"/>`),
  chev: stroke(`<path d="M6 9l6 6 6-6"/>`),
  sliders: stroke(
    `<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>`,
  ),
  lock: stroke(
    `<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>`,
  ),
  help: stroke(
    `<circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.2-2.4 3.6M12 17h.01"/>`,
  ),
  repeat: stroke(
    `<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>`,
  ),
  eye: stroke(
    `<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>`,
  ),
  download: stroke(`<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>`),
  sheet: stroke(
    `<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M10 3v18"/>`,
  ),
  gavel: stroke(
    `<path d="m14 13-7.5 7.5a2.1 2.1 0 0 1-3-3L11 10"/><path d="m16 16 6-6M8 8l6-6M9 7l8 8M21 11l-8-8"/>`,
  ),
  calendar: stroke(
    `<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>`,
  ),
  mail: stroke(`<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>`),
};

const spinner = `<span class="ws-spin"></span>`;
const doneMark = `<span class="ws-tick">${ico.check}</span>`;
const needs = `<span class="ws-needs">!</span>`;
const bigTick = `<span class="ws-tick ws-tick--big">${ico.check}</span>`;
const repeatMark = `<span class="ws-task__repeat">${ico.repeat}</span>`;
const watchMark = `<span class="ws-task__repeat ws-task__watch">${ico.eye}</span>`;
const liveDot = `<span class="ws-task__live"></span>`;
/** A status that spins until its work is done, then shows a check. */
const working = (doneAt: number): string =>
  stack("ws-state", off(spinner, doneAt), on(doneMark, doneAt));

// ---------- The sites' & apps' own marks ----------

const tile = (bg: string, body: string, fg = "#fff"): string =>
  `<span class="ws-fav" style="--bg:${bg};--fg:${fg}">${body}</span>`;
const letter = (text: string, cls = ""): string =>
  `<b class="ws-fav__l${cls ? ` ${cls}` : ""}">${text}</b>`;
const CHROME_GLYPH = svg(
  "0 0 24 24",
  `<defs><clipPath id="ws-ch-c"><circle cx="12" cy="12" r="10.5"/></clipPath></defs>
  <g clip-path="url(#ws-ch-c)">
    <path d="M1.5 1.5h21v10.5H12L6.8 3z" fill="#ea4335"/>
    <path d="M12 12l-5.3 9.2L1.5 6.8V1.5h5.3z" fill="#34a853"/>
    <path d="M12 7.2h10.5v15.3H8.7L12 12z" fill="#fbbc04"/>
  </g>
  <circle cx="12" cy="12" r="4.8" fill="#ffffff"/>
  <circle cx="12" cy="12" r="3.7" fill="#4285f4"/>`,
);
const FAV = {
  chrome: `<span class="ws-fav ws-fav--clear">${CHROME_GLYPH}</span>`,
  outlook: tile(
    "#0f6cbd",
    svg(
      "0 0 24 24",
      `<rect x="3" y="5" width="11" height="14" rx="1.6" fill="#fff"/><ellipse cx="8.5" cy="12" rx="2.7" ry="3.4" fill="none" stroke="#0f6cbd" stroke-width="1.8"/><path d="M15 8h6v8h-6z" fill="#7fc0f5"/>`,
    ),
  ),
  quickbooks: tile("#2ca01c", letter("qb", "ws-fav__l--qb"), "#fff"),
  powerpoint: tile("#c43e1c", letter("P")),
  excel: tile("#107c41", letter("X")),
  walmart: tile(
    "#0071ce",
    svg(
      "0 0 24 24",
      `<g fill="#ffc220">${[0, 60, 120, 180, 240, 300]
        .map(
          (deg) =>
            `<rect x="10.6" y="2.6" width="2.8" height="7" rx="1.4" transform="rotate(${deg} 12 12)"/>`,
        )
        .join("")}</g>`,
    ),
  ),
  court: tile(
    "#1f3864",
    svg(
      "0 0 24 24",
      `<circle cx="12" cy="12" r="7.6" fill="none" stroke="#d8b25a" stroke-width="1.6"/><path d="M8 15h8M9 14V10.5M12 14V10.5M15 14V10.5M7.6 10h8.8L12 7.4z" stroke="#d8b25a" stroke-width="1.2" fill="none"/>`,
    ),
  ),
} as const;
type Fav = keyof typeof FAV;

// ---------- The timelines (shares of each scene's var(--work)) ----------

/** A moment of Autopilot, in milliseconds from the start of its work, as a share of it. */
const at = (ms: number): number => shareOf("sales", ms);

/**
 * Chapter 2 (Autopilot), as shares of its work (clock.ts). Nobody asks for anything here. It is
 * 7:00, and the sales report is a job that runs every weekday at 7:00: when the lid lifts, the
 * sales agent is already in Retail Link, in Alex's own Chrome. The film's first two lines are
 * read over its first moves; then it runs the report and brings the file down.
 *
 * Then comes what only a computer allows. The agent opens the file it downloaded, and that takes
 * it out of the browser into Excel on the Mac, where the forecast lives: Opensteer's own tabs
 * turn from Chrome to Excel and the window turns with them. The film's third line ("And every
 * app on your computer.") is read over that, and the agent fills the sheet and flags what is running low.
 *
 * At the end Alex's pointer comes in and turns the same tabs to PowerPoint: the next chapter is
 * one more app on the same computer, reached the same way.
 */
const SALES = {
  running: 0.3281,
  downloaded: 0.4937,
  /** The downloaded file is opened: out of Chrome, into Excel on the Mac. */
  excel: at(9000),
  updated: at(13450),
  final: at(13850),
  /** The run is over: the schedule card and the sidebar's job turn to the next one. */
  scheduled: at(14350),
  /** Alex's pointer goes to PowerPoint in Opensteer's app tabs and clicks it: the next chapter. */
  next: at(15800),
} as const;
const pct = (ms: number): string => `${Number((at(ms) * 100).toFixed(3))}%`;
/** Opensteer's app tabs, in window ems: where Alex clicks PowerPoint. */
const PPT_TAB = [13.5, 0.95] as const;
fileKeyframes(
  "ws-sales",
  [
    pointerPath(
      "ws-ptr-sales",
      [29.6, 14.2],
      [[at(15140), at(15680), PPT_TAB[0], PPT_TAB[1], 0.09]],
    ),
    pointerClicks("ws-click-sales", "ws-ptr-press-sales", [SALES.next], 0.014),
    `@keyframes ws-ptr-waits { 0%, ${pct(14900)} { opacity: 0; } ${pct(15090)}, 100% { opacity: 1; } }`,
    // Opensteer's own tabs: Excel arrives and takes the light from Chrome when the file is opened,
    // and PowerPoint answers Alex's pointer at the end.
    `@keyframes ws-tab-excel { 0%, ${pct(8980)} { max-width: 0; padding-inline: 0; margin-left: -0.22em; opacity: 0; border-color: transparent; background-color: transparent; color: var(--ws-muted); } ${pct(9350)}, 100% { max-width: 5em; padding-inline: 0.32em 0.46em; margin-left: 0; opacity: 1; border-color: var(--ws-line-strong); background-color: var(--ws-raised); color: var(--ws-text); } }`,
    `@keyframes ws-tab-chrome { 0%, ${pct(9000)} { border-color: var(--ws-line-strong); background-color: var(--ws-raised); color: var(--ws-text); } ${pct(9250)}, 100% { border-color: transparent; background-color: transparent; color: var(--ws-muted); } }`,
    `@keyframes ws-tab-ppt { 0%, ${pct(15640)} { border-color: transparent; background-color: transparent; } ${pct(15720)}, ${pct(15790)} { border-color: transparent; background-color: #1b1b1d; } ${pct(15820)}, 100% { border-color: rgb(230 190 176 / 40%); background-color: var(--ws-hover); color: var(--ws-text); } }`,
    `.ws { --sales-excel: ${SALES.excel}; }`,
  ].join("\n"),
);

const SALES_REQUEST = "Pull yesterday’s sales.";

/**
 * Chapter 3 (Together), in the thread beside the slide: Alex, who has been typing on the slide,
 * comes over and writes what is wanted. Before sending it Alex opens the model chip: these are
 * Alex's own AI subscriptions, and this is the one place in the film an AI maker is named inside
 * Opensteer. Claude is not signed in yet; one click, and it is, on Alex's own plan, and the deck
 * agent will run on it. Then the ask is sent, and the agent answers by joining the file. The
 * slide's side of it is scored in pages/powerpoint.ts.
 */
const deckAt = (ms: number): number => shareOf("deck", ms);
const DECK = {
  focus: deckAt(4330),
  type: [deckAt(4430), deckAt(5550)],
  /** The model chip is clicked, Claude's Sign in is clicked, it is signed in, and its model shows. */
  chip: deckAt(6000),
  signin: deckAt(6900),
  signed: deckAt(7450),
  picked: deckAt(7800),
  send: deckAt(8550),
  said: deckAt(8610),
  answer: deckAt(8950),
  built: deckAt(SLIDE.done),
} as const;
const DECK_REQUEST = "Chart Q4 revenue here.";
const deckPct = (ms: number): string => `${Number((deckAt(ms) * 100).toFixed(3))}%`;
fileKeyframes(
  "ws-deck",
  [
    // Alex's pointer where it is off the slide: in from the page's edge to the reply box, aside
    // while the ask is typed, to the model chip, up to Claude's Sign in, down to Send, and back
    // toward the slide.
    pointerPath(
      "ws-ptr-deck",
      [31, 18.9],
      [
        [deckAt(3880), deckAt(4230), 34.3, 20.65],
        [deckAt(4400), deckAt(4660), 36.2, 19.3],
        [deckAt(5600), deckAt(5900), 37.6, 21.6],
        [deckAt(6330), deckAt(6770), 28.45, 12.9],
        [deckAt(8020), deckAt(8400), 40.28, 21.55],
        [deckAt(8660), deckAt(9060), 31.4, 17],
      ],
    ),
    pointerClicks(
      "ws-click-deck",
      "ws-ptr-press-deck",
      [DECK.focus, DECK.chip, DECK.signin, DECK.send],
      0.012,
    ),
    `@keyframes ws-ptr-show-deck { 0%, ${deckPct(3800)} { opacity: 0; } ${deckPct(3930)}, ${deckPct(8960)} { opacity: 1; } ${deckPct(9090)}, 100% { opacity: 0; } }`,
    // The "You" tag sits above the pointer by the reply box, and below it in the picker.
    `@keyframes ws-ptr-tag-deck { 0%, ${deckPct(6050)} { top: -1.55em; left: -2.25em; } ${deckPct(6200)}, ${deckPct(7950)} { top: 1.5em; left: 0.9em; } ${deckPct(8100)}, 100% { top: -1.55em; left: -2.25em; } }`,
    `@keyframes ws-focus-deck { 0%, ${deckPct(4300)} { border-color: var(--ws-rim); } ${deckPct(4380)}, ${deckPct(8600)} { border-color: rgb(230 190 176 / 45%); } ${deckPct(8700)}, 100% { border-color: var(--ws-rim); } }`,
    `@keyframes ws-picker { 0%, ${deckPct(6000)} { opacity: 0; visibility: hidden; transform: translateY(0.2em) scale(0.97); } ${deckPct(6006)} { opacity: 0; visibility: visible; transform: translateY(0.2em) scale(0.97); } ${deckPct(6170)}, ${deckPct(8000)} { opacity: 1; visibility: visible; transform: none; } ${deckPct(8140)} { opacity: 0; visibility: visible; transform: scale(0.99); } ${deckPct(8146)}, 100% { opacity: 0; visibility: hidden; transform: scale(0.99); } }`,
    // When each part of the picker answers the pointer (read as delays in workspace.css).
    `.ws { --deck-send: ${DECK.send}; --pick-gpt-off: ${DECK.signed}; --pick-claude-on: ${deckAt(7460)}; --pick-models-off: ${deckAt(7500)}; --pick-models-on: ${deckAt(7550)}; --pick-opus: ${deckAt(7600)}; --pick-check: ${deckAt(7620)}; }`,
  ].join("\n"),
);

/** Chapter 4 (Phone): one to one touch from the iPhone, then a short message, on the same deck. */
const PHONE_DECK = {
  asked: 0.625,
  back: 0.665,
  done: 0.9,
} as const;

const ASK = { check: 0.04, found: 0.2, asks: 0.24, answer: 0.74, done: 0.9 } as const;

/** When each character is typed: a human rhythm, slower at word starts, with small stumbles. */
const typing = (text: string, from: number, to: number): string => {
  const jitter = [0.9, 1.25, 0.8, 1.1, 0.95, 1.35, 0.85, 1.05, 1.2, 0.75];
  const weights = [...text].map((c, i) => {
    const prev = text[i - 1];
    return (jitter[i % jitter.length] ?? 1) + (prev === " " ? 0.9 : 0) + (c === "." ? 0.6 : 0);
  });
  const total = weights.reduce((a, b) => a + b, 0);
  let at = from;
  return [...text]
    .map((c, i) => {
      const span = `<span class="ws-ch" style="--at:${at.toFixed(4)}">${c === " " ? "&nbsp;" : c}</span>`;
      at += ((weights[i] ?? 1) / total) * (to - from);
      return span;
    })
    .join("");
};

// ---------- Sidebar: real jobs living together, real tabs, connected devices ----------

const taskRow = (key: string, ai: AiKey, title: string, sub: string, state: string): string =>
  `<div class="ws-task ws-task--${key}">
  <span class="ws-task__icon">${mark[ai]()}</span>
  <span class="ws-task__text"><span class="ws-task__title">${title}</span>${sub}</span>
  <span class="ws-task__state">${state}</span>
</div>`;
const plain = (text: string, cls = ""): string =>
  `<span class="ws-task__sub${cls ? ` ${cls}` : ""}">${text}</span>`;

const TASKS = [
  // 1. Sales report: the 7:00 run is under way when the film opens, and ends back on its schedule.
  taskRow(
    "sales ws-p--sales",
    "sales",
    "Sales report",
    stack(
      "ws-task__sub",
      off("Working in Retail Link", SALES.excel),
      during("Working in Excel", SALES.excel, SALES.final),
      during("3 items running low", SALES.final, SALES.scheduled),
      on("Daily · 7:00 AM", SALES.scheduled),
    ),
    stack(
      "ws-state",
      off(spinner, SALES.final),
      during(bigTick, SALES.final, SALES.scheduled),
      on(repeatMark, SALES.scheduled),
    ),
  ),
  // 2. Q4 Board Deck · Live (runs in Beat 3 Co-edit, then continues seamlessly in Beat 4 Phone)
  taskRow(
    "q4",
    "deck",
    "Q4 Board Deck",
    `<span class="ws-task__sub ws-q4-sub--deck ws-p--deck">${stack(
      "ws-stack",
      off("Live", DECK.answer, "ws-task__live-txt"),
      during("Building the chart", DECK.answer, DECK.built),
      on("Chart’s in", DECK.built),
    )}</span><span class="ws-task__sub ws-q4-sub--phone ws-p--phone">${stack(
      "ws-stack",
      off("Chart’s in", PHONE_DECK.asked),
      during("Highlighting West", PHONE_DECK.asked, PHONE_DECK.done),
      on("West is highlighted", PHONE_DECK.done),
    )}</span>`,
    `<span class="ws-state ws-q4-st--deck ws-p--deck">${stack(
      "ws-stack",
      off(liveDot, DECK.answer),
      during(spinner, DECK.answer, DECK.built),
      on(doneMark, DECK.built),
    )}</span><span class="ws-state ws-q4-st--phone ws-p--phone">${stack(
      "ws-stack",
      off(doneMark, PHONE_DECK.asked),
      during(spinner, PHONE_DECK.asked, PHONE_DECK.done),
      on(doneMark, PHONE_DECK.done),
    )}</span>`,
  ),
  // 3. SAP Invoice · Needs approval (foreshadows Beat 5a SAP GUI)
  taskRow("sap", "invoice", "SAP Invoice", plain("Needs approval", "ws-task__ask"), needs),
  // 4. Front door · Watching (foreshadows Beat 5d Doorbell camera)
  taskRow("door", "door", "Front door", plain("Watching"), watchMark),
].join("");

const work = `<span class="ws-tab__p">W</span>`;
const tabRow = (key: string, fav: Fav, name: string, ai?: AiKey): string =>
  `<div class="ws-tab ws-tab--${key}"><span class="ws-tab__fav">${FAV[fav]}${work}</span><span class="ws-tab__name">${name}</span>${ai ? `<span class="ws-tab__agent">${mark[ai]()}</span>` : "<span></span>"}</div>`;

const TABS = `<div class="ws-group"><span class="ws-group__head">${ico.chev}<span class="ws-group__name">Work</span></span><div class="ws-group__rows">
  ${tabRow("rl", "walmart", "Retail Link", "sales")}
  ${tabRow("q4", "powerpoint", "Q4 Board Deck", "deck")}
  ${tabRow("qb", "quickbooks", "QuickBooks")}
  ${tabRow("mail", "outlook", "Outlook · Inbox")}
</div></div>`;

const COUNT = `<span class="ws-count"><span class="ws-needs">!</span><span>1</span></span>`;

const deviceRow = (key: string, iconSvg: string, name: string, active = false): string =>
  `<div class="ws-dev ws-dev--${key}${active ? " is-here" : ""}"><span class="ws-dev__icon">${iconSvg}</span><span class="ws-dev__name">${name}</span><span class="ws-dev__dot"></span></div>`;

const sidebar = `<aside class="ws-side">
  <div class="ws-side__head">
    <span class="ws-lights"><span></span><span></span><span></span></span>
    <span class="ws-side__brand">Opensteer</span>
    <span class="ws-side__tools">${ico.voice}${ico.search}${ico.panel}</span>
  </div>
  <div class="ws-side__label"><span>Tasks</span>${COUNT}${ico.plus}</div>
  <div class="ws-tasks">${TASKS}</div>
  <div class="ws-tabs">
    <div class="ws-side__label ws-side__label--tabs"><span>Tabs</span>${ico.sliders}${ico.plus}</div>
    ${TABS}
  </div>
  <div class="ws-devices">
    <div class="ws-side__label ws-side__label--devs"><span>Devices</span></div>
    <div class="ws-devlist">
      ${deviceRow("mac", ico.monitor, "MacBook Pro", true)}
      ${deviceRow("phone", ico.phone, "iPhone")}
      ${deviceRow("home", ico.home, "Home")}
    </div>
  </div>
</aside>`;

// ---------- Top real computer tabs (Chrome, PowerPoint, iPhone) ----------

const appTabs = `<div class="ws-apptabs">
  <span class="ws-apptab ws-apptab--chrome"><span class="ws-apptab__ico">${FAV.chrome}</span><span>Chrome</span></span>
  <span class="ws-apptab ws-apptab--ppt"><span class="ws-apptab__ico">${FAV.powerpoint}</span><span>PowerPoint</span></span>
  <span class="ws-apptab ws-apptab--iphone"><span class="ws-apptab__ico ws-apptab__ico--phone">${ico.phone}</span><span>iPhone</span><i class="ws-apptab__live"></i></span>
  <span class="ws-apptab ws-apptab--excel"><span class="ws-apptab__ico">${FAV.excel}</span><span>Excel</span></span>
  <span class="ws-apptab__add">${ico.plus}</span>
  <span class="ws-apptabs__end">${ico.monitor}</span>
</div>`;

// ---------- The model chip and its picker ----------

const chipOf = (ai: AiKey, model: string): string =>
  `<span class="ws-chip__in">${mark[ai]()}<span>${model}</span></span>`;
const CHIP = {
  gpt: chipOf("chatgpt", "GPT-6.2 Astra"),
  claude: chipOf("claude", "Opus 5.5"),
};

/** The model picker: the AIs Alex is signed in to, and the models of the one under the pointer. */
type Ai = { key: AiKey; name: string; plan?: string };
const AIS: Ai[] = [
  { key: "chatgpt", name: "ChatGPT", plan: "Plus" },
  { key: "claude", name: "Claude", plan: "Max" },
  { key: "gemini", name: "Gemini", plan: "Pro" },
  { key: "grok", name: "Grok" },
  { key: "cursor", name: "Cursor", plan: "Pro" },
];
const signedIn = (plan: string): string =>
  `<span class="ws-ai__in"><i></i>Signed in<span class="ws-ai__plan">· ${plan}</span></span>`;
/**
 * One of Alex's AI subscriptions. Most are signed in already, on the plan Alex pays for. Claude
 * is the one the film signs in to: its button is pressed, it is busy for a moment, and then it
 * reads as the others do. Grok is left signed out, so the list is honest about being a choice.
 */
const aiRow = ({ key, name, plan }: Ai): string => {
  const live = key === "claude";
  const sub = live
    ? stack(
        "ws-ai__sub",
        off("Not signed in", DECK.signin, "ws-snap"),
        during("Signing in…", DECK.signin, DECK.signed, "ws-snap"),
        on(signedIn(plan ?? ""), DECK.signed),
      )
    : `<span class="ws-ai__sub">${plan ? signedIn(plan) : "Not signed in"}</span>`;
  const end = live
    ? stack(
        "ws-ai__end",
        off(`<span class="ws-ai__btn">Sign in</span>`, DECK.signin, "ws-snap"),
        during(`<span class="ws-ai__busy">${spinner}</span>`, DECK.signin, DECK.signed, "ws-snap"),
      )
    : plan
      ? key === "chatgpt"
        ? `<span class="ws-ai__cur"></span>`
        : ""
      : `<span class="ws-ai__btn ws-ai__btn--quiet">Sign in</span>`;
  return `<div class="ws-ai ws-ai--${key}">
  <span class="ws-ai__hl"></span>
  <span class="ws-ai__mark">${mark[key]()}</span>
  <span class="ws-ai__text"><span class="ws-ai__name">${name}</span>${sub}</span>
  ${end}
</div>`;
};
const model = (name: string, cls = "", checked = false): string =>
  `<div class="ws-model${cls ? ` ${cls}` : ""}"><span class="ws-model__hl"></span><span>${name}</span>${checked ? `<span class="ws-model__check">${ico.check}</span>` : ""}</div>`;
const tuning = `<div class="ws-tune">
  <div class="ws-tune__row"><span class="ws-tune__label">Reasoning</span><span class="ws-tune__track"><i></i><i></i><i></i><i></i><b></b></span><span class="ws-tune__val">Low</span></div>
  <div class="ws-tune__row"><span class="ws-tune__label">Fast</span><span class="ws-tune__hint">1.5x speed</span><span class="ws-tune__toggle"></span></div>
</div>`;
const picker = `<div class="ws-picker ws-picker--reply">
  <div class="ws-picker__ais"><div class="ws-picker__label">Your AI subscriptions</div>${AIS.map(aiRow).join("")}</div>
  <div class="ws-picker__models">
    <div class="ws-picker__search">${ico.search}<span>Search every AI…</span></div>
    <div class="ws-picker__list">
      <div class="ws-models ws-models--gpt">${model("GPT-6.2 Astra", "is-current", true)}${model("GPT-6.2 Sol")}${model("GPT-6.2 Mini")}</div>
      <div class="ws-models ws-models--claude">${model("Opus 5.5", "ws-model--opus", true)}${model("Sonnet 5.5")}${model("Haiku 5.5")}</div>
    </div>
    ${tuning}
    <div class="ws-picker__foot">${ico.lock}<span>Full access</span><span class="ws-picker__dim">· Kessler Home Goods</span>${ico.right}</div>
  </div>
</div>`;

// ---------- The browser: its toolbar and the page (24em by 20.02em) ----------

const browser = (fav: Fav, host: string, agent: string, page: string): string =>
  `<div class="ws-browser">
  <div class="ws-bar">
    <span class="ws-bar__nav"><span class="ws-bar__btn ws-bar__back">${ico.back}</span><span class="ws-bar__btn is-off">${ico.fwd}</span><span class="ws-bar__btn">${ico.reload}</span></span>
    <span class="ws-addr"><span class="ws-addr__profile"><span class="ws-addr__p">W</span>Work</span><span class="ws-addr__url"><span class="ws-addr__site">${FAV[fav]}</span>${host}</span></span>
    ${agent}
    <span class="ws-bar__end">${ico.more}${ico.panel}</span>
  </div>
  <div class="ws-page">${page}</div>
</div>`;
/** A Mac app as Opensteer shows it: the same frame, saying which app it is where a page's address would be. */
const macApp = (fav: Fav, app: string, file: string, agent: string, page: string): string =>
  `<div class="ws-browser ws-appwin">
  <div class="ws-bar">
    <span class="ws-addr"><span class="ws-addr__profile ws-addr__profile--mac">${ico.monitor}Mac app</span><span class="ws-addr__url"><span class="ws-addr__site">${FAV[fav]}</span>${app}<span class="ws-addr__dim">· ${file}</span></span></span>
    ${agent}
    <span class="ws-bar__end">${ico.more}${ico.panel}</span>
  </div>
  <div class="ws-page">${page}</div>
</div>`;
const badge = (ai: AiKey, ...states: string[]): string =>
  `<span class="ws-bar__agent">${mark[ai]()}${states.join("")}</span>`;
const ring = `<span class="ws-bar__ring"></span>`;
const waitDot = `<span class="ws-bar__wait">!</span>`;

// ---------- The thread ----------

const act = (at: number | null, icon: string, title: string, detail = "", cls = ""): string =>
  `<div class="ws-act${at === null ? "" : " ws-on ws-rise"}${cls ? ` ${cls}` : ""}"${at === null ? "" : ` style="--at:${at}"`}><span class="ws-act__icon">${icon}</span><span class="ws-act__text"><span class="ws-act__title">${title}</span>${detail ? ` <span class="ws-act__detail">${detail}</span>` : ""}</span></div>`;
const prose = (at: number, body: string, cls = ""): string =>
  `<p class="ws-final ws-on ws-rise${cls ? ` ${cls}` : ""}" style="--at:${at}">${body}</p>`;
const said = (body: string, at: number | null = null, cls = ""): string =>
  `<div class="ws-msg${at === null ? "" : " ws-on ws-rise"}${cls ? ` ${cls}` : ""}"${at === null ? "" : ` style="--at:${at}"`}>${body}</div>`;
const icon = (body: string, cls: string): string => `<span class="${cls}">${body}</span>`;

const threadHead = (ai: AiKey, title: string): string =>
  `<div class="ws-thread__head"><span class="ws-thread__icon">${mark[ai]()}</span><span class="ws-thread__title">${title}</span>${ico.chev}</div>`;
const reply = (
  title: string,
  chip: string,
  button: string,
  typed = "",
): string => `<div class="ws-reply">
  ${typed ? `${typed}` : `<span class="ws-reply__ph">Reply to ${title}…</span>`}
  <div class="ws-composer__row">
    <span class="ws-composer__add">${ico.plus}</span>
    <span class="ws-chip ws-chip--still">${chip}</span>
    ${stack("ws-reply__btn", button)}
  </div>
</div>`;
const replyTyping = (
  title: string,
  text: string,
  focus: number,
  from: number,
  to: number,
  sent: number,
): string =>
  `${off(`<span class="ws-reply__ph">Reply to ${title}…</span>`, from, "ws-reply__phwrap ws-snap")}
  ${on(`<span class="ws-reply__ph">Reply to ${title}…</span>`, sent, "ws-reply__phwrap ws-snap")}
  ${during(`<span class="ws-reply__typed">${typing(text, from, to)}<span class="ws-caret"></span></span>`, focus, sent, "ws-reply__field ws-snap")}`;
const stopBtn = `<span class="ws-stop"><i></i></span>`;
const sendBtn = `<span class="ws-send">${ico.up}</span>`;
const litBtn = `<span class="ws-send ws-send--lit">${ico.up}</span>`;

// ---------- Scene 1, sales: Retail Link, the sales agent ----------

const salesThread = `${threadHead("sales", "Sales report")}
  <div class="ws-flow">
    ${said(SALES_REQUEST)}
    <div class="ws-sched">
      <span class="ws-sched__icon">${ico.repeat}</span>
      <span class="ws-sched__text"><span class="ws-sched__title">Every weekday at 7:00 AM</span>${stack(
        "ws-sched__sub",
        off("Running now", SALES.scheduled, "ws-snap ws-sched__now"),
        on("Next run: Mon, 7:00 AM", SALES.scheduled),
      )}</span>
    </div>
    ${act(null, icon(FAV.walmart, "ws-act__site"), "Opened retaillink.wal-mart.com")}
    ${act(SALES.running, working(SALES.downloaded), "Running Daily POS by Store")}
    ${act(SALES.downloaded, icon(ico.download, "ws-act__ok"), "Downloaded the report")}
    ${act(SALES.excel, working(SALES.updated), "Updating Forecast.xlsx", "in Excel")}
    ${prose(SALES.final, `<b>Forecast updated.</b> 3 items are running low.`)}
  </div>
  ${reply("Sales report", CHIP.claude, `${off(stopBtn, SALES.final)}${on(sendBtn, SALES.final)}`)}`;

// ---------- Scene 2 & 3, deck + phone: Q4 Board Deck, ChatGPT, in PowerPoint ----------

const deckThread = `${threadHead("deck", "Q4 Board Deck")}
  <div class="ws-flow">
    ${act(null, icon(FAV.powerpoint, "ws-act__site"), "Opened Q4 Board Deck", "in PowerPoint")}
    ${said(DECK_REQUEST, DECK.said)}
    ${act(DECK.answer, working(DECK.built), "Building the chart", "slide 3")}
    ${prose(DECK.built, `Chart’s in. Numbers match the sheet.`, "ws-final--mid")}
    <div class="ws-phone-tail ws-p--phone">
      ${said("Highlight West.", PHONE_DECK.asked, "ws-msg--later")}
      ${act(PHONE_DECK.back, working(PHONE_DECK.done), "Highlighting West", "+31%")}
      ${prose(PHONE_DECK.done, `<b>Done.</b> West is highlighted.`)}
    </div>
  </div>
  ${reply(
    "Q4 Board Deck",
    stack(
      "ws-chip__face",
      off(CHIP.gpt, DECK.picked, "ws-snap"),
      on(CHIP.claude, DECK.picked, "ws-snap"),
    ),
    `<span class="ws-deck-btns ws-p--deck">${off(sendBtn, DECK.type[0])}${during(litBtn, DECK.type[0], DECK.said)}${during(stopBtn, DECK.said, DECK.built)}${on(sendBtn, DECK.built)}</span><span class="ws-phone-btns ws-p--phone">${off(sendBtn, PHONE_DECK.asked)}${during(stopBtn, PHONE_DECK.asked, PHONE_DECK.done)}${on(sendBtn, PHONE_DECK.done)}</span>`,
    replyTyping("Q4 Board Deck", DECK_REQUEST, DECK.focus, DECK.type[0], DECK.type[1], DECK.said),
  )}`;

// ---------- Legacy Scene 3 (preview workbench only): docket watch ----------

const askThread = `${threadHead("claude", "Kessler v. Dunmore docket")}
  <div class="ws-flow">
    ${said("Watch the docket for new filings.")}
    <div class="ws-sched ws-sched--watch">
      <span class="ws-sched__icon">${ico.eye}</span>
      <span class="ws-sched__text"><span class="ws-sched__title">Watching · Every hour</span>${stack(
        "ws-sched__sub",
        off("Next check: 11:20 AM", ASK.check, "ws-snap"),
        during("Checking now", ASK.check, ASK.found, "ws-snap ws-sched__now"),
        on("Next check: 12:20 PM", ASK.found),
      )}</span>
    </div>
    ${act(null, icon(ico.check, "ws-act__dim"), "Checked 10:20 AM.", "Nothing new.")}
    ${act(ASK.check, working(0.165), "Docket report", "11:20 AM")}
    <div class="ws-found ws-on ws-rise" style="--at:${ASK.found}"><span class="ws-found__icon">${ico.gavel}</span><span><b>New filing: Motion to Compel.</b> Response due Dec&nbsp;22.</span></div>
    ${act(ASK.answer, icon(ico.check, "ws-act__ok"), "You answered:", "Add it")}
    ${act(0.81, icon(ico.calendar, "ws-act__ok"), "Added to the calendar:", "Response due, Dec 22", "ws-act--wrap")}
    ${act(0.86, icon(ico.mail, "ws-act__ok"), "Sent Dana a note")}
    ${prose(ASK.done, `<b>Done.</b> The Dec&nbsp;22 deadline is on the calendar.`)}
  </div>
  <div class="ws-ask">
    <div class="ws-ask__q">${ico.help}<span>Add the Dec 22 deadline to the calendar and tell Dana?</span></div>
    ${stack(
      "ws-ask__answers",
      off(
        `<span class="ws-ask__opt"><span class="ws-ask__n">1</span><span>Add it</span></span><span class="ws-ask__opt"><span class="ws-ask__n">2</span><span>Not now</span></span>`,
        ASK.answer,
        "ws-ask__opts",
      ),
      on(
        `<span class="ws-ask__said"><span class="ws-ask__check">${ico.check}</span><span>You said: <b>Add it</b></span></span>`,
        ASK.answer,
        "ws-ask__done",
      ),
    )}
  </div>
  ${reply(
    "Kessler v. Dunmore docket",
    CHIP.claude,
    `${off(sendBtn, ASK.check)}${during(stopBtn, ASK.check, ASK.done)}${on(sendBtn, ASK.done)}`,
  )}`;

// ---------- The window ----------

const MAIN: Record<Scene, string> = {
  sales: `${browser(
    "walmart",
    "retaillink.wal-mart.com",
    badge("sales", off(ring, SALES.excel)),
    RETAILLINK,
  )}${macApp(
    "excel",
    "Microsoft Excel",
    "Forecast.xlsx",
    badge("sales", off(ring, SALES.final)),
    EXCEL,
  )}`,
  deck: browser(
    "powerpoint",
    "powerpoint.cloud.microsoft",
    `<span class="ws-bar__agent">${mark.deck()}<span class="ws-p--deck">${during(ring, DECK.answer, DECK.built)}</span><span class="ws-p--phone">${during(ring, PHONE_DECK.back, PHONE_DECK.done)}</span></span>`,
    POWERPOINT,
  ),
  ask: browser(
    "court",
    "ecf.cand.uscourts.gov",
    badge(
      "claude",
      during(ring, ASK.check, ASK.asks),
      during(waitDot, ASK.asks, ASK.answer),
      during(ring, ASK.answer, ASK.done),
    ),
    PACER,
  ),
};
const THREAD: Record<Scene, string> = { sales: salesThread, deck: deckThread, ask: askThread };

const pointer = `<span class="ws-ptr"><span class="ws-ptr__ring"></span>${svg(
  "0 0 16 18",
  `<path d="M2 2 2 15.2 5.6 11.9 8.1 17.3 10.4 16.3 8 11 13 10.7Z"/>`,
)}</span>`;

/** The Opensteer window, placed on the Mac's screen inside .ws-dockwrap by mac.ts / workspace.css. */
export const WORKSPACE = `<div class="ws">
  ${sidebar}
  <div class="ws-main">
    ${appTabs}
    <div class="ws-main__body">${scenes("ws-mains", (s) => MAIN[s], true)}</div>
  </div>
  <div class="ws-thread">${scenes("ws-threads", (s) => THREAD[s])}</div>
  <div class="ws-p--deck">${picker}</div>
  ${pointer}
</div>`;
