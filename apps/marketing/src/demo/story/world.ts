import { brandIcon } from "../icons/brands.js";
import { chatgpt, crm, deck, deckSlides, boardVerify, boardIcon, ledgerIcon } from "./biz.js";
import { TASKS, sheetFav, favicon, ic, mark, profile, bulletinFav } from "./kit.js";
import {
  appPlace,
  askCard,
  composer,
  desktopWindow,
  outsideDock,
  sidebar,
  threadDock,
  watchBar,
  webPlace,
  workLog,
} from "./mac.js";
import { TOUCH_CURSOR, YOU_CURSOR } from "./moves.js";
import {
  agentTouch,
  drawerScreen,
  homeScreen,
  iosHome,
  iphone,
  phoneChrome,
  opensteerAppIcon,
  liveView,
  pushBanner,
  threadScreen,
  type IosApp,
} from "./phone.js";

/**
 * The hero film's set: the Mac's Opensteer window in the middle, the iPhone beside it (Alex's
 * controller, and also a screen an agent can use), the other computers and the Agent Phone along
 * the bottom, and ChatGPT in a browser on the left. Everything sits on a 2800 x 1500 canvas the
 * camera moves across.
 */

export const WORLD = { width: 2800, height: 1500 };
const AT = {
  win: { x: 680, y: 190 },
  phone: { x: 2196, y: 290 },
  gpt: { x: 36, y: 300 },
};

const deckTask = TASKS["deck"]!;

// External calls land in AgentsMenu, never in Tasks.
const agentsMenu = `<div class="agent-list">
 <div class="agent-list__row"><span class="tm tm--agent">${ic("agent-chatgpt")}</span><b>ChatGPT</b><small>Asking</small></div>
 <div class="agent-list__foot">${ic("ui-plus")}Connect${ic("ui-settings")}</div>
</div>`;

// ---------------------------------------------------------------------------
// Small marks

const salesFav = favicon("ledger");
const keynoteIcon = `<img class="os-app-art" src="/demo/Keynote.webp" alt="">`;
const boardFav = `<span class="fav">${keynoteIcon}</span>`;
const portalFav = favicon("boardroom");
const phoneFav = `<span class="fav fav--glyph">${ic("ui-phone")}</span>`;
// ---------------------------------------------------------------------------
// The Mac window

const side = sidebar({
  tasks: [
    { task: deckTask, state: "work", show: false },
    { task: TASKS["support"]!, state: "work" },
    { task: TASKS["forecast"]!, state: "work" },
    { task: TASKS["leads"]!, state: "wait" },
  ],
  tabs: [
    {
      id: "crm2",
      icon: `${salesFav}${profile("W", "w")}`,
      title: "Q3 Sales Dashboard · Intranet",
      show: false,
    },
    {
      id: "crm",
      icon: `${salesFav}${profile("W", "w")}`,
      title: "Q3 Pipeline · Intranet",
      on: true,
    },
    { id: "deck", icon: boardFav, title: "Q3 Board Update", show: false },
    {
      id: "boardportal",
      icon: `${portalFav}${profile("W", "w")}`,
      title: "Northstar Boardroom",
      show: false,
    },
    { id: "forecast", icon: sheetFav, title: "Q4 Forecast" },
    { id: "bulletin", icon: bulletinFav, title: "Sales bulletin" },
    { id: "iphone", icon: phoneFav, title: "Alex’s iPhone" },
  ],
});

/** Company apps alongside the system apps on Alex’s iPhone. */
const appTile = (icon: string, cls: string): string =>
  `<span class="ios__tile ${cls}">${icon}</span>`;
const nativeApp = (
  name: "Keynote" | "Files" | "Maps" | "Notes" | "Photos" | "Safari" | "Messages" | "Phone",
): IosApp => ({
  id: name.toLowerCase(),
  name,
  icon: `<img class="ip__appIcon" src="/demo/ios${name}.webp" alt="" />`,
});
const APPS: IosApp[] = [
  { id: "sales", name: "Sales", icon: appTile(ledgerIcon, "ios__tile--brand") },
  { id: "board", name: "Boardroom", icon: appTile(boardIcon, "ios__tile--brand") },
  nativeApp("Keynote"),
  nativeApp("Files"),
  nativeApp("Maps"),
  nativeApp("Notes"),
  nativeApp("Photos"),
  { id: "os", name: "Opensteer", icon: opensteerAppIcon },
];
const DOCK_APPS: IosApp[] = [
  nativeApp("Phone"),
  nativeApp("Safari"),
  nativeApp("Messages"),
  { id: "quotes", name: "Quotes", icon: appTile(brandIcon("quotes"), "ios__tile--brand") },
];

/** Boardroom for iPhone, open on the board deck, one slide at a time. */
const iosBoardroom = `<section class="ip__scr ios ppi" data-scr="board">
  <header class="ppi__bar"><span class="ppi__back">${ic("ui-chevron-left")}Files</span><b>Q3 Board Update</b><span class="ppi__more">${ic("ui-more")}</span></header>
  <div class="ppi__stage"><div class="ppi__slides">${deckSlides()}</div></div>
  <div class="ppi__count"><span class="ppi__n">1</span> of <span class="ppi__of">4</span></div>
  <div class="ppi__tools">
    <span title="Edit">${ic("ui-compose")}</span><span title="Slide layout">${ic("ui-layout")}</span>
    <span title="Present">${ic("ui-play")}</span><span title="Share">${ic("ui-share")}</span>
  </div>
</section>`;

// A short label fits beside the pointer on a phone, even during a swipe.
const deckCursor = `<span class="acur__task">${deckTask.title}</span><span class="acur__agent">Claude</span>`;
const touch = agentTouch(deckTask.tone, deckTask.glyph, deckCursor);

/** The iPhone's screen as the Mac streams it: the same screens, its own copy. */
const iphoneMirror = `<div class="ipm" data-scr="ios">
  <div class="ip__screen ipm__screen">${phoneChrome}<div class="ip__stack">${iosHome(APPS, DOCK_APPS).replace('class="ip__scr ios"', 'class="ip__scr ios is-shown"')}${iosBoardroom}</div>${touch}</div>
</div>`;

// Templates keep later scenes out of style, layout and image loading until the
// opening slide is on screen. They are inserted in place on playback and seek.
const places = [
  '<template data-stage="work">',
  webPlace("crm", {
    host: "sales.northstar.internal",
    path: "/reports/q3-pipeline",
    profile: "Work",
    fav: salesFav,
    page: crm("site--mac"),
  }),
  webPlace("crm2", {
    host: "sales.northstar.internal",
    path: "/dashboards/q3",
    profile: "Work",
    fav: salesFav,
    page: crm("site--mac", "ink", "ChatGPT", "agent-chatgpt")
      .replace("Report · Opportunities", "Dashboard · Sales")
      .replace("Q3 Pipeline by Region", "Q3 Sales Dashboard"),
  }),
  webPlace("boardportal", {
    host: "board.northstar.internal",
    profile: "Work",
    fav: portalFav,
    page: boardVerify,
  }),
  "</template>",
  appPlace("deck", {
    icon: keynoteIcon,
    name: "Keynote — Q3 Board Update",
    computer: "Mac mini",
    page: deck("site--mac", deckTask.tone, deckCursor),
    watch: watchBar("Keynote", "Mac mini"),
  }),
  `<template data-stage="phone"><div class="pl pl--app pl--device" data-pl="iphone">
    <div class="pb pb--app"><span class="pb__app pb__app--glyph">${ic("ui-phone")}</span><b>Alex’s iPhone</b><span class="pb__on">·</span><span class="pb__on">iPhone Screen through Mac mini</span><span class="pb__stop">Stop</span><span class="ow__btn pb__panel">${ic("ui-panel")}</span></div>
    <div class="pl__stage pl__stage--app pl__stage--phone">${iphoneMirror}</div>
    <div class="pl__watch"><span class="pl__say pl__say--agent"><i class="pl__dot"></i>The agent in this task is using Alex’s iPhone through Mac mini. You are watching it.</span></div>
  </div></template>`,
].join("");

const deckDock = threadDock(deckTask, {
  body: `<div class="tr__ctx">${salesFav}<b>Q3 Pipeline</b><span>Intranet · Work</span></div>
    <div class="msg">Build the Q3 board deck in Keynote. Use our sales portal.</div>
    ${workLog(
      "deck",
      [
        ["ui-globe", "Read", "Q3 report in the sales portal"],
        ["ui-app", "Using Keynote", "on Mac mini"],
        ["ui-pencil", "Built", "the deck with live charts"],
        ["ui-phone", "Checked", "every slide on Alex’s iPhone"],
        ["ui-message", "Sent", "the private board packet"],
      ],
      { done: "Worked for 6m 12s" },
    )}
    <p class="say" data-say="verify">The deck is ready. Please sign in to save the draft in Boardroom.</p>
    <p class="say" data-say="thanks">Saved as a private draft. Checking every slide on your iPhone next.</p>
    <p class="say" data-say="ready">Every slide reads clearly on iPhone. Ready to share it with the board?</p>
    <div class="msg msg--later" data-say="churn">Add a churn slide first.</div>
    <p class="say" data-say="churned">Added “Churn held at 1.9%” as slide 4.</p>
    <p class="say" data-say="sent">Sent Q3 Board Update to 5 board members.</p>`,
  foot: `${askCard("verify", "Confirm it’s you in Boardroom", "Sign in to save the draft. Only you can complete this step.", "Done", "Not now")}
    ${askCard("send", "Send the deck to the board?", "Publishes Q3 Board Update to 5 directors in the private board portal.", "Allow once", "Reject")}
    ${composer({ hint: "Reply to Build the Q3 board deck…", model: "Opus 5.5", computer: "Mac mini", send: "stop", cls: "cmp--attached" })}`,
});

const gptDock = outsideDock({
  id: "gpt",
  name: "ChatGPT",
  agentMark: ic("agent-chatgpt"),
  ask: "Open the sales portal in your Work browser?",
  where: "Work · Mac mini",
  page: `${salesFav}<span>sales.northstar.internal<em>/dashboards/q3</em></span>`,
  says: "I need the Q3 numbers from your sales dashboard for the investor update.",
  steps: [
    ["ui-dot", "Open the sales portal in Work", "Waiting for you"],
    ["ui-check", "You allowed this once"],
    ["ui-check", "Opened the Q3 Sales Dashboard"],
    ["ui-check", "Read closed won and the top deals"],
  ],
});

const heroWindow = (): string =>
  desktopWindow({
    side,
    over: agentsMenu,
    places,
    docks: `<template data-stage="work">${deckDock}${gptDock}</template>`,
    place: "deck",
  });

// ---------------------------------------------------------------------------
// The iPhone

const phoneDeck = threadScreen(deckTask, {
  body: `<div class="ip__msg">Build the Q3 board deck in Keynote.</div>
    <div class="ip__work"><span class="ip__ring"></span><span class="ip__workText">${brandIcon("claude")}Claude · Keynote on Mac mini</span></div>
    ${liveView(deck("site--phone"), `${boardFav}Q3 Board Update`, "ip__live--deck")}
    <p class="ip__say" data-say="source">The deck is open on your Mac. Where can I find the Q3 numbers?</p>
    <div class="ip__msg ip__msg--later" data-say="numbers">Use our sales portal.</div>
    <p class="ip__say" data-say="ready">Every slide reads clearly on iPhone. Ready to share it with the board?</p>
    <div class="ip__msg ip__msg--later" data-say="churn">Add a churn slide first.</div>
    <p class="ip__say" data-say="churned">Added “Churn held at 1.9%” as slide 4.</p>
    <p class="ip__say" data-say="sent">Sent Q3 Board Update to 5 board members.</p>`,
  ask: {
    title: "Send the deck to the board?",
    body: "Shares this draft with 5 directors in Boardroom.",
  },
});

const heroPhone = (): string =>
  iphone({
    screens: `<template data-stage="work">${homeScreen}${drawerScreen([
      { task: deckTask, state: "work" },
      { task: TASKS["support"]!, state: "work" },
      { task: TASKS["forecast"]!, state: "work" },
      { task: TASKS["leads"]!, state: "wait" },
    ])}</template>${phoneDeck}<template data-stage="phone">${iosHome(APPS, DOCK_APPS)}${iosBoardroom}</template>`,
    scr: "deck",
    push: pushBanner(deckTask.title, "Send the deck to the board? Opensteer needs your OK."),
    over: touch,
  });

// ---------------------------------------------------------------------------
// The other machines

const deviceTag = (name: string, status: string): string =>
  `<div class="dv__tag"><b>${name}</b><span class="dv__status">${status}</span></div>`;

const forecast = TASKS["forecast"]!;
const support = TASKS["support"]!;
const leads = TASKS["leads"]!;

const macbook = `<div class="dv dv--mbp" data-dv="mbp">
  <div class="dv__lid"><div class="dv__screen">
    <div class="mini-xl">
      <div class="mini-xl__bar"><i></i><i></i><i></i><span>${brandIcon("quotes")}Q4 Forecast</span></div>
      <div class="mini-xl__grid">${Array.from({ length: 30 }, (_, i) => `<i${i % 6 === 0 ? ' class="is-h"' : i === 21 ? ' class="is-on"' : ""}></i>`).join("")}</div>
      <p class="mini-xl__ok" data-mt="2">✓ Q4 forecast updated · $5.6M</p>
    </div>
  </div></div>
  <div class="dv__base"></div>
  ${deviceTag("Work MacBook Pro", `${mark(forecast.tone, forecast.glyph, "tm--xs")}Gemini · Update the Q4 forecast`)}
</div>`;

const mini = `<div class="dv dv--mini" data-dv="mini">
  <div class="dv__box"><i class="dv__led"></i></div>
  ${deviceTag("Mac mini", `${mark(deckTask.tone, deckTask.glyph, "tm--xs")}Claude · Sent the board deck`)}
</div>`;

const studio = `<div class="dv dv--studio" data-dv="studio">
  <div class="dv__box"><span class="dv__ports"><i></i><i></i><i></i></span><i class="dv__led"></i></div>
  ${deviceTag("Studio Mac", `${mark(support.tone, support.glyph, "tm--xs")}Qwen 3 local · Support tickets`)}
</div>`;

const pixel = `<div class="dv dv--pixel" data-dv="pixel">
  <div class="dv__phone"><div class="dv__phoneScreen">
    <div class="pxl__status"><span>9:41</span><span class="pxl__indicators">${ic("ui-signal")}${ic("ui-wifi")}${ic("ui-battery")}</span></div>
    <div class="pxl__chat">
      <b class="pxl__who">Dana Ortiz · Lumen</b>
      <span class="pxl__in">Can we see the demo again?</span>
      <span class="pxl__out">Of course. Thursday 2:00 or 4:30?</span>
      <span class="pxl__in">4:30 works</span>
      <span class="pxl__out">Booked. Invite sent ✓</span>
    </div>
  </div></div>
  ${deviceTag("Pixel 7", `${mark(leads.tone, leads.glyph, "tm--xs")}GPT · Follow up with leads`)}
</div>`;

const thread = (id: string, d: string): string =>
  `<g class="th" data-th="${id}"><path class="th__glow" d="${d}"/><path class="th__line" d="${d}" pathLength="1"/><path class="th__pulse" d="${d}" pathLength="1"/></g>`;

/** The threads of light from the window to everything it reaches, in canvas coordinates. */
export const THREADS = {
  mbp: "M1250 1096 C 1210 1130, 960 1100, 930 1140",
  mini: "M1400 1096 C 1400 1170, 1335 1210, 1330 1278",
  studio: "M1550 1096 C 1580 1160, 1700 1180, 1700 1246",
  pixel: "M1740 1096 C 1830 1120, 1990 1110, 2010 1150",
  phone: "M2124 600 C 2150 600, 2165 610, 2196 610",
  gpt: "M640 560 C 654 560, 664 548, 680 548",
} as const;

const threads = `<svg class="threads" viewBox="0 0 ${WORLD.width} ${WORLD.height}" aria-hidden="true">
  ${Object.entries(THREADS)
    .map(([id, d]) => thread(id, d))
    .join("")}
</svg>`;

/** The canvas the camera films. */
export function world(): string {
  return `<div class="wd" data-gpt="0">
    <div class="wd__glow wd__glow--a"></div><div class="wd__glow wd__glow--b"></div>
    ${threads}
    <template data-stage="work"><div class="wd__gpt" style="left:${AT.gpt.x}px;top:${AT.gpt.y}px">${chatgpt()}</div></template>
    <div class="wd__win" style="left:${AT.win.x}px;top:${AT.win.y}px">${heroWindow()}</div>
    <div class="wd__phone" style="left:${AT.phone.x}px;top:${AT.phone.y}px">${heroPhone()}</div>
    <template data-stage="work"><div class="wd__devices">${macbook}${mini}${studio}${pixel}</div></template>
    ${YOU_CURSOR}
    ${TOUCH_CURSOR}
  </div>`;
}
