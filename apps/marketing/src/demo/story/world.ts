import { brandIcon } from "../icons/brands.js";
import { chatgpt, crm, deck, deckSlides, gptMark, pptIcon, sfCloud } from "./biz.js";
import {
  TASKS,
  excelFav,
  favicon,
  ic,
  mailFav,
  mark,
  profile,
  slackFav,
  type StoryTask,
} from "./kit.js";
import {
  appPlace,
  askCard,
  contextChip,
  desktopWindow,
  modelMenu,
  newTaskDock,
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

/** ChatGPT's work through Opensteer: a task of its own, named after Alex's chat. */
const gptTask: StoryTask = {
  id: "gpt",
  tone: "ink",
  glyph: "agent-chatgpt",
  title: "Investor update",
  ask: "Open Salesforce in Work?",
  from: "ChatGPT",
};

// ---------------------------------------------------------------------------
// Small marks

const sfFav = favicon("salesforce", "sf");
const pptFav = favicon("powerpoint", "app");
const phoneFav = `<span class="fav fav--glyph">${ic("ui-phone")}</span>`;
const brand = (svg: string, cls = ""): string =>
  `<span class="labmark${cls ? ` ${cls}` : ""}">${svg}</span>`;
// ---------------------------------------------------------------------------
// The Mac window

const side = sidebar({
  tasks: [
    { task: gptTask, state: "ask", show: false },
    { task: deckTask, state: "work", show: false },
    { task: TASKS["support"]!, state: "work" },
    { task: TASKS["forecast"]!, state: "work" },
    { task: TASKS["leads"]!, state: "wait" },
  ],
  tabs: [
    {
      id: "crm2",
      icon: `${sfFav}${profile("W", "w")}`,
      title: "Q3 Sales Dashboard · Salesforce",
      show: false,
    },
    {
      id: "crm",
      icon: `${sfFav}${profile("W", "w")}`,
      title: "Q3 Pipeline · Salesforce",
      on: true,
    },
    { id: "deck", icon: pptFav, title: "Q3 Board Update", show: false },
    { id: "mail", icon: `${mailFav}${profile("W", "w")}`, title: "Inbox (12)" },
    { id: "forecast", icon: excelFav, title: "Q4 Forecast" },
    { id: "slack", icon: slackFav, title: "#sales · Slack" },
    { id: "iphone", icon: phoneFav, title: "Alex’s iPhone" },
  ],
});

/** The native-style launch grid mixes real third-party marks with system app illustrations. */
const appTile = (icon: string, cls: string): string =>
  `<span class="ios__tile ${cls}">${icon}</span>`;
const APPS: IosApp[] = [
  { id: "sf", name: "Salesforce", icon: appTile(sfCloud, "ios__tile--brand") },
  { id: "ppt", name: "PowerPoint", icon: appTile(pptIcon, "ios__tile--brand") },
  { id: "excel", name: "Excel", icon: appTile(brandIcon("excel"), "ios__tile--brand") },
  { id: "slack", name: "Slack", icon: appTile(brandIcon("slack"), "ios__tile--brand") },
  { id: "cal", name: "Calendar", icon: appTile("<small>THU</small><b>16</b>", "ios__cal") },
  { id: "mail", name: "Mail", icon: appTile(ic("ui-mail"), "ios__mail") },
  { id: "notes", name: "Notes", icon: appTile(ic("ui-note"), "ios__notes") },
  { id: "os", name: "Opensteer", icon: opensteerAppIcon },
];
const DOCK_APPS: IosApp[] = [
  { id: "phone", name: "Phone", icon: appTile(ic("ui-phone-call"), "ios__phone") },
  { id: "safari", name: "Safari", icon: appTile(ic("ui-compass"), "ios__safari") },
  { id: "msgs", name: "Messages", icon: appTile(ic("ui-message"), "ios__messages") },
  { id: "photos", name: "Photos", icon: appTile(ic("ui-image"), "ios__photos") },
];

/** PowerPoint for iPhone, open on the board deck, one slide at a time. */
const iosPowerPoint = `<section class="ip__scr ios ppi" data-scr="ppt">
  <header class="ppi__bar"><span class="ppi__back">${ic("ui-chevron-left")}Files</span><b>Q3 Board Update</b><span class="ppi__more">${ic("ui-more")}</span></header>
  <div class="ppi__stage"><div class="ppi__slides">${deckSlides()}</div></div>
  <div class="ppi__count"><span class="ppi__n">1</span> of <span class="ppi__of">4</span></div>
  <div class="ppi__tools">
    <span title="Edit">${ic("ui-compose")}</span><span title="Slide layout">${ic("ui-layout")}</span>
    <span title="Present">${ic("ui-play")}</span><span title="Share">${ic("ui-share")}</span>
  </div>
</section>`;

const touch = agentTouch(deckTask.tone, deckTask.glyph, deckTask.title);

/** The iPhone's screen as the Mac streams it: the same screens, its own copy. */
const iphoneMirror = `<div class="ipm" data-scr="ios">
  <div class="ip__screen ipm__screen">${phoneChrome}<div class="ip__stack">${iosHome(APPS, DOCK_APPS).replace('class="ip__scr ios"', 'class="ip__scr ios is-shown"')}${iosPowerPoint}</div>${touch}</div>
</div>`;

const places = [
  webPlace("crm", {
    host: "northstar.lightning.force.com",
    path: "/reports/q3-pipeline",
    profile: "Work",
    fav: sfFav,
    page: crm("site--mac"),
    on: true,
  }),
  webPlace("crm2", {
    host: "northstar.lightning.force.com",
    path: "/dashboards/q3",
    profile: "Work",
    fav: sfFav,
    page: crm("site--mac", "ink", "ChatGPT", "agent-chatgpt")
      .replace("Report · Opportunities", "Dashboard · Sales")
      .replace("Q3 Pipeline by Region", "Q3 Sales Dashboard"),
  }),
  appPlace("deck", {
    icon: pptIcon,
    name: "Microsoft PowerPoint — Q3 Board Update",
    computer: "Mac mini",
    page: deck("site--mac"),
    watch: watchBar("Microsoft PowerPoint", "Mac mini"),
  }),
  `<div class="pl pl--app pl--device" data-pl="iphone">
    <div class="pb pb--app"><span class="pb__app pb__app--glyph">${ic("ui-phone")}</span><b>Alex’s iPhone</b><span class="pb__on">·</span><span class="pb__on">iPhone Screen through Mac mini</span><span class="pb__stop">Stop</span><span class="ow__btn pb__panel">${ic("ui-panel")}</span></div>
    <div class="pl__stage pl__stage--app pl__stage--phone">${iphoneMirror}</div>
    <div class="pl__watch"><span class="pl__say pl__say--agent"><i class="pl__dot"></i>The agent in this task is using Alex’s iPhone through Mac mini. You are watching it.</span></div>
  </div>`,
].join("");

const MODELS = [
  { id: "gpt", mark: brand(gptMark), name: "GPT-6.2 Sol", via: "Your ChatGPT plan", on: true },
  {
    id: "claude",
    mark: brand(brandIcon("claude"), "labmark--claude"),
    name: "Claude Opus 5.5",
    via: "Your Claude plan",
  },
  { id: "gemini", mark: brand(brandIcon("gemini")), name: "Gemini", via: "Google AI" },
  { id: "grok", mark: brand(brandIcon("grok")), name: "Grok", via: "xAI API key" },
  { id: "deepseek", mark: brand(brandIcon("deepseek")), name: "DeepSeek", via: "OpenRouter" },
  { id: "qwen", mark: brand(brandIcon("qwen")), name: "Qwen 3", via: "Local · Ollama on Mac mini" },
];

const newDock = newTaskDock({
  chip: contextChip(sfFav, "Q3 Pipeline", "Salesforce · Work"),
  menus: modelMenu(MODELS),
  composer: { model: "GPT-6.2 Sol", provider: brand(gptMark), effort: "High" },
});

const deckDock = threadDock(deckTask, {
  body: `<div class="tr__ctx">${sfFav}<b>Q3 Pipeline</b><span>Salesforce · Work</span></div>
    <div class="msg">Build the Q3 board deck in PowerPoint from this report.</div>
    ${workLog(
      "deck",
      [
        ["ui-globe", "Read", "Q3 pipeline report in Salesforce"],
        ["ui-app", "Using PowerPoint", "on Mac mini"],
        ["ui-pencil", "Built", "the deck with live charts"],
        ["ui-phone", "Checked", "every slide on Alex’s iPhone"],
        ["ui-message", "Sent", "it to the board from Gmail"],
      ],
      { done: "Worked for 6m 12s" },
    )}
    <p class="say" data-say="verify">The deck is built. Microsoft wants a sign-in code before it can save, and only you should enter that.</p>
    <p class="say" data-say="thanks">Saved to SharePoint. Checking every slide on your iPhone next.</p>
    <p class="say" data-say="ready">Every slide reads clearly on iPhone. Sending it needs your OK.</p>
    <div class="msg msg--later" data-say="churn">Add a churn slide first.</div>
    <p class="say" data-say="churned">Added “Churn held at 1.9%” as slide 4.</p>
    <p class="say" data-say="sent">Sent Q3 Board Update to 5 board members.</p>`,
  foot: `${askCard("verify", "Confirm it’s you in PowerPoint", "Enter the code from Microsoft Authenticator so the deck can save to SharePoint.", "Done", "Not now")}
    ${askCard("send", "Send the deck to the board?", "Emails Q3 Board Update to 5 board members from alex@northstar.com.", "Allow once", "Reject")}
    <div class="cmp cmp--attached" data-send="stop"><div class="cmp__edit"><span class="cmp__text"></span><span class="cmp__hint">Reply to Build the Q3 board deck…</span></div>
      <div class="cmp__foot"><span class="ow__btn">${ic("ui-plus")}</span><span class="cmp__chip cmp__model"><span class="cmp__prov">${brand(brandIcon("claude"), "labmark--claude")}</span><b class="cmp__modelName">Claude Opus 5.5</b><em class="cmp__effort">High</em></span><span class="cmp__chip cmp__computer">${ic("ui-desktop")}<b class="cmp__computerName">Mac mini</b>${ic("ui-chevron-down", "ic--chev")}</span><span class="cmp__go cmp__go--send">${ic("ui-arrow-up")}</span><span class="cmp__go cmp__go--stop">${ic("ui-stop")}</span></div></div>`,
});

const gptDock = outsideDock({
  id: "gpt",
  name: "ChatGPT",
  agentMark: ic("agent-chatgpt"),
  title: gptTask.title,
  ask: "Open Salesforce in your Work browser?",
  where: "Work · Mac mini",
  page: `${sfFav}<span>northstar.lightning.force.com<em>/dashboards/q3</em></span>`,
  says: "I need the Q3 numbers from your sales dashboard for the investor update.",
  steps: [
    ["ui-dot", "Open Salesforce in Work", "Waiting for you"],
    ["ui-check", "You allowed this once"],
    ["ui-check", "Opened the Q3 Sales Dashboard"],
    ["ui-check", "Read closed won and the top deals"],
  ],
});

const heroWindow = (): string =>
  desktopWindow({
    side,
    places,
    docks: `${newDock}${deckDock}${gptDock}`,
    place: "crm",
  });

// ---------------------------------------------------------------------------
// The iPhone

const phoneDeck = threadScreen(deckTask, {
  body: `<div class="ip__msg">Build the Q3 board deck in PowerPoint from this report.</div>
    <div class="ip__work"><span class="ip__ring"></span><span class="ip__workText">Using PowerPoint on Mac mini</span></div>
    ${liveView(deck("site--phone"), `${pptFav}Q3 Board Update`, "ip__live--deck")}
    <p class="ip__say" data-say="ready">Every slide reads clearly on iPhone. Sending it needs your OK.</p>
    <div class="ip__msg ip__msg--later" data-say="churn">Add a churn slide first.</div>
    <p class="ip__say" data-say="churned">Added “Churn held at 1.9%” as slide 4.</p>
    <p class="ip__say" data-say="sent">Sent Q3 Board Update to 5 board members.</p>`,
  ask: {
    title: "Send the deck to the board?",
    body: "Emails Q3 Board Update to 5 board members from your Gmail.",
  },
});

const heroPhone = (): string =>
  iphone({
    screens: `${homeScreen}${drawerScreen([
      { task: deckTask, state: "work" },
      { task: TASKS["support"]!, state: "work" },
      { task: TASKS["forecast"]!, state: "work" },
      { task: TASKS["leads"]!, state: "wait" },
    ])}${phoneDeck}${iosHome(APPS, DOCK_APPS)}${iosPowerPoint}`,
    scr: "ios",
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
      <div class="mini-xl__bar"><i></i><i></i><i></i><span>${brandIcon("excel")}Q4 Forecast.xlsx</span></div>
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
    <div class="wd__gpt" style="left:${AT.gpt.x}px;top:${AT.gpt.y}px">${chatgpt()}</div>
    <div class="wd__win" style="left:${AT.win.x}px;top:${AT.win.y}px">${heroWindow()}</div>
    <div class="wd__phone" style="left:${AT.phone.x}px;top:${AT.phone.y}px">${heroPhone()}</div>
    <div class="wd__devices">${macbook}${mini}${studio}${pixel}</div>
    ${YOU_CURSOR}
    ${TOUCH_CURSOR}
  </div>`;
}
