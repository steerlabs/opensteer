import type { Chapter, Ctx } from "./story/engine.js";
import { docFav, ic, type StoryTask } from "./story/kit.js";
import {
  appPlace,
  composer,
  outsideDock,
  questionCard,
  threadDock,
  watchBar,
  workLog,
} from "./story/mac.js";
import {
  agentClick,
  bg,
  clickOn,
  dock,
  finish,
  occupy,
  press as pressOn,
  say,
  selectRow,
  selectTab,
  setRow,
  step,
  YOU,
} from "./story/moves.js";
import { crop, isCompact, mountSceneTabs, windowStage } from "./story/scene.js";
import { aim } from "./story/sites.js";
import {
  airtableIcon,
  cutover,
  dropboxIcon,
  eventbriteIcon,
  notice,
  orders,
  pressLibrary,
  previewCrop,
  sponsors,
  statusIcon,
} from "./scenes/gallery-pages.js";
import {
  enterHand,
  identify,
  studio,
  previewLogo,
  workPage,
  workTab,
  workspace,
} from "./scenes/work.js";
import "./gallery.css";

const tickets: StoryTask = {
  id: "tickets",
  tone: "purple",
  glyph: "task-chart",
  title: "Export 684 ticket orders",
};
const placements: StoryTask = {
  id: "placements",
  tone: "sky",
  glyph: "task-document",
  title: "Assign 18 sponsor booths",
};
const speakers: StoryTask = {
  id: "speakers",
  tone: "green",
  glyph: "task-inbox",
  title: "Draft 9 speaker briefs",
};
const press: StoryTask = {
  id: "press",
  tone: "magenta",
  glyph: "task-rocket",
  title: "Build the press kit",
};
const incident: StoryTask = {
  id: "incident",
  tone: "ink",
  glyph: "agent-claude-code",
  title: "Close the order delay incident",
  ask: "Run a script in Statuspage?",
  from: "Claude Code",
};
const cutoverTask: StoryTask = {
  id: "cutover",
  tone: "purple",
  glyph: "task-document",
  title: "Plan a warehouse cutover",
  ask: "When can we switch warehouses?",
};

const pages = {
  parallel: workspace({
    tasks: [tickets, placements, speakers].map((task) => ({ task, state: "work" })),
    tabs: [
      workTab("orders", eventbriteIcon, "Eventbrite orders"),
      workTab("sponsors", airtableIcon, "Sponsor booths"),
    ],
    place: "orders",
    places:
      workPage(
        "orders",
        "www.eventbrite.com",
        "/organizations/events",
        eventbriteIcon,
        orders(tickets),
      ) +
      workPage("sponsors", "airtable.com", "/app53Tq8fGE7hRkK", airtableIcon, sponsors(placements)),
  }),
  real: workspace({
    tasks: [{ task: press, state: "work" }],
    tabs: [
      workTab("assets", dropboxIcon, "Press assets"),
      { id: "preview", icon: previewLogo, title: "Preview" },
    ],
    place: "assets",
    places:
      workPage("assets", "www.dropbox.com", "/home/Press", dropboxIcon, pressLibrary(press)) +
      appPlace("preview", {
        icon: previewLogo,
        name: "Preview",
        computer: studio,
        page: previewCrop(),
        watch: watchBar("Preview", studio),
      }),
  }),
  together: workspace({
    tasks: [{ task: cutoverTask, state: "work" }],
    tabs: [workTab("cutover", docFav, "Warehouse cutover")],
    place: "cutover",
    places: workPage("cutover", "docs.google.com", "/document", docFav, cutover(cutoverTask)),
    docks: threadDock(cutoverTask, {
      body: `<div class="msg">Write the warehouse cutover plan in our ops doc.</div>
        ${workLog(
          cutoverTask.id,
          [
            ["ui-globe", "Opened", "Warehouse cutover in Work"],
            ["ui-pencil", "Wrote", "the routing plan"],
          ],
          { done: "Worked for 1m 40s", at: "1 2" },
        )}
        <p class="say">I need the maintenance window before I can write the first step.</p>
        <div class="msg msg--later" data-say="in-doc">It’s in the doc.</div>
        <p class="say" data-say="next">Got it: Saturday, Feb 20, 10 to 11 PM. Writing the steps.</p>`,
      foot: `${questionCard(
        "cutover",
        "When can we switch warehouses?",
        "The carrier’s last pickup leaves at 8 PM. Pick a window, or put one in the doc.",
        [
          ["Sat, Feb 20 · 10–11 PM PT", "After the last pickup"],
          ["Sun, Feb 21 · 5–6 AM PT", "Before the first orders"],
        ],
      )}${composer({ hint: "Type your own answer…", computer: studio, send: "stop", cls: "cmp--attached" })}`,
    }),
  }),
  approve: workspace({
    tasks: [{ task: incident, state: "ask" }],
    tabs: [workTab("notice", statusIcon, "Update incident · Statuspage")],
    place: "notice",
    places: workPage(
      "notice",
      "manage.statuspage.io",
      "/pages/northline/incidents",
      statusIcon,
      notice(),
    ),
    docks: outsideDock({
      id: "outside-notice",
      name: "Claude Code",
      agentMark: ic("agent-claude-code", "ic--brand"),
      title: incident.title,
      ask: "Run a script in Statuspage?",
      where: "Statuspage · Studio Mac",
      says: "Post the resolution and notify the 12,400 subscribers.",
      calls: true,
      steps: [
        ["ui-check", "Opened manage.statuspage.io in Work"],
        ["ui-check", "Drafted the resolution"],
        ["ui-check", "You allowed this once"],
        ["ui-check", "Posted the update · 12,400 notified"],
        ["ui-dot", "Opening x.com in Work"],
      ],
    }),
  }),
};

const render = (): string =>
  windowStage(
    Object.entries(pages)
      .map(
        ([id, html]) =>
          `<div class="demo-panel demo-gallery" data-panel="${id}" hidden>${html}</div>`,
      )
      .join(""),
  );

function show(ctx: Ctx, id: keyof typeof pages): void {
  for (const panel of ctx.all(".demo-panel")) panel.hidden = panel.dataset["panel"] !== id;
  ctx.cls(".sc", "demo-compact", isCompact(ctx));
  ctx.cls(YOU, "is-on", false);
}

const parallel: Chapter = {
  id: "parallel",
  ms: 8500,
  async run(ctx) {
    show(ctx, "parallel");
    selectTab(ctx, "orders");
    identify(ctx, "orders", tickets);
    identify(ctx, "sponsors", placements);
    await crop(ctx, [-12, -12, 994], [-10, -8, 320]);
    await ctx.wait(950);
    await crop(ctx, [-12, -12, 994], [248, -8, 435]);
    // Each task runs on its own: the speaker briefs finish while the export is still going.
    bg(async () => {
      await ctx.wait(1900);
      finish(ctx, speakers.id);
    });
    const report = ctx.all(".event-orders");
    await ctx.wait(500);
    await aim(ctx, report, ".event-totals strong");
    await ctx.wait(600);
    await aim(ctx, report, ".orders-export");
    await agentClick(ctx, report);
    ctx.one(".orders-result").hidden = false;
    ctx.cls(".event-orders", "is-idle");
    finish(ctx, tickets.id);
    occupy(ctx, "orders", null);
    await ctx.wait(1400);

    selectTab(ctx, "sponsors");
    selectRow(ctx, placements.id);
    const grid = ctx.all(".sponsor-page");
    await ctx.wait(550);
    await aim(ctx, grid, ".sponsor-page h3", 0.35, 0.6);
    await ctx.wait(550);
    await aim(ctx, grid, ".sponsor-placement");
    await agentClick(ctx, grid);
    ctx.cls(".sponsor-placement", "is-editing");
    await ctx.type(".sponsor-placement", "B-09", { cps: 45 });
    ctx.cls(".sponsor-placement", "is-editing", false);
    ctx.one(".sponsor-status").innerHTML =
      '<span class="demo-pill demo-pill--blue">Confirmed</span>';
    ctx.one(".sponsor-result").hidden = false;
    ctx.cls(".sponsor-page", "is-idle");
    finish(ctx, placements.id);
    occupy(ctx, "sponsors", null);
    await ctx.wait(2150);
  },
};

const real: Chapter = {
  id: "real",
  ms: 7000,
  async run(ctx) {
    show(ctx, "real");
    selectTab(ctx, "assets");
    selectRow(ctx, press.id);
    identify(ctx, "assets", press);
    await crop(ctx, [-12, -12, 952], [248, -8, 435]);
    const library = ctx.all(".press-library");
    await ctx.wait(600);
    await aim(ctx, library, ".press-file-name", 0.4, 0.6);
    await ctx.wait(600);
    await aim(ctx, library, ".press-download", 0.4, 0.45);
    await agentClick(ctx, library);
    selectTab(ctx, "preview");
    occupy(ctx, "assets", null);
    // Preview is a Mac app streamed from Studio Mac: no pointer, only the app's own changes, and
    // the bar under it saying who is using it.
    await crop(ctx, [-40, -12, 1520], [248, -8, 435], 700);
    await ctx.wait(500);
    ctx.cls(".press-preview", "is-selecting");
    await ctx.wait(1000);
    await pressOn(ctx, ".press-crop");
    ctx.cls(".press-preview", "is-selecting", false);
    ctx.cls(".press-preview", "is-cropped");
    ctx.one(".press-dimensions").textContent = "2400 × 1350";
    ctx.one(".press-result").hidden = false;
    finish(ctx, press.id);
    await ctx.wait(3200);
  },
};

const DOC: [number, number, number] = [244, -12, 930];
const DOC_PHONE: [number, number, number] = [250, -8, 435];
const ASK: [number, number, number] = [-40, -12, 1520];
const ASK_PHONE: [number, number, number] = [1012, 362, 430];
const CUT_DK = '[data-dk="cutover"]';

const together: Chapter = {
  id: "together",
  ms: 13000,
  async run(ctx) {
    show(ctx, "together");
    selectTab(ctx, "cutover");
    selectRow(ctx, cutoverTask.id);
    identify(ctx, "cutover", cutoverTask);
    dock(ctx, cutoverTask.id);
    await crop(ctx, [-40, -12, 1520], DOC_PHONE);
    const document = ctx.all(".cutover-doc");
    await ctx.wait(500);
    await aim(ctx, document, ".doc-paper h3", 0.3, 0.6);
    await ctx.wait(400);
    // It reaches the window, which only Maya can choose, and asks.
    await aim(ctx, document, ".cutover-window", 0.35, 0.52);
    await ctx.wait(400);
    ctx.cls(".cutover-doc", "is-idle");
    identify(ctx, "cutover", cutoverTask, true);
    setRow(ctx, cutoverTask.id, "ask");
    ctx.cls(CUT_DK, "is-asking");
    await crop(ctx, ASK, ASK_PHONE, 700);
    await ctx.wait(1900);

    // She writes the window straight into the doc, where the agent is working.
    await crop(ctx, DOC, DOC_PHONE, 700);
    await enterHand(ctx, ".doc-tools", 0.65, 0.55);
    await clickOn(ctx, ".cutover-window");
    ctx.one(".cutover-window").textContent = "";
    await ctx.type(".cutover-window", "Sat, Feb 20 · 10–11 PM PT", { cps: 40 });
    await ctx.wait(300);

    // And answers in the composer, which takes her own words.
    await crop(ctx, ASK, ASK_PHONE, 700);
    await clickOn(ctx, `${CUT_DK} .cmp__edit`, 0.3, 0.5);
    ctx.cls(`${CUT_DK} .cmp`, "is-focus");
    ctx.set(`${CUT_DK} .cmp`, "send", "send");
    await ctx.type(`${CUT_DK} .cmp__text`, "It’s in the doc.", { cps: 30 });
    ctx.cls(`${CUT_DK} .cmp`, "is-ready");
    await clickOn(ctx, `${CUT_DK} .cmp__go--send`);
    ctx.one(`${CUT_DK} .cmp__text`).textContent = "";
    ctx.cls(`${CUT_DK} .cmp`, "is-ready", false);
    ctx.cls(`${CUT_DK} .cmp`, "is-focus", false);
    ctx.set(`${CUT_DK} .cmp`, "send", "stop");
    ctx.one(`${CUT_DK} .cmp__hint`).textContent = `Reply to ${cutoverTask.title}…`;
    ctx.cls(CUT_DK, "is-asking", false);
    say(ctx, `${CUT_DK} [data-say="in-doc"]`);
    ctx.cls(YOU, "is-on", false);
    setRow(ctx, cutoverTask.id, "work");
    identify(ctx, "cutover", cutoverTask);
    await ctx.wait(700);
    say(ctx, `${CUT_DK} [data-say="next"]`);
    await crop(ctx, [-40, -12, 1520], DOC_PHONE, 800);
    ctx.cls(".cutover-doc", "is-idle", false);
    await aim(ctx, document, ".cutover-next", 0.12, 0.5);
    await agentClick(ctx, document);
    ctx.one(".cutover-next").textContent = "";
    await ctx.type(".cutover-next", "Sat 10:00 PM: pause order routing", { cps: 44 });
    ctx.one(".cutover-result").hidden = false;
    ctx.cls(".cutover-doc", "is-idle");
    finish(ctx, cutoverTask.id);
    await ctx.wait(2200);
  },
};

const EXT = '[data-dk="outside-notice"]';
const PAGE: [number, number, number] = [236, -10, 920];
const PAGE_PHONE: [number, number, number] = [250, -8, 435];
const CARD: [number, number, number] = [-40, -12, 1520];
const CARD_PHONE: [number, number, number] = [1012, 362, 430];

const approve: Chapter = {
  id: "approve",
  ms: 12500,
  async run(ctx) {
    show(ctx, "approve");
    selectTab(ctx, "notice");
    selectRow(ctx, incident.id);
    dock(ctx, "outside-notice");
    step(ctx, `${EXT} .work`, "1", "2");
    ctx.cls(EXT, "is-asking");
    await crop(ctx, PAGE, PAGE_PHONE);
    await ctx.wait(1500);

    // Claude Code, an agent outside Opensteer, asks to post the update. Maya approves it once.
    await crop(ctx, CARD, CARD_PHONE, 700);
    await ctx.wait(1700);
    await enterHand(ctx, `${EXT} .req--ext`, 0.6, 0.6);
    await clickOn(ctx, `${EXT} .req__btns .is-main`);
    ctx.cls(EXT, "is-asking", false);
    setRow(ctx, incident.id, "work");
    step(ctx, `${EXT} .work`, "3");
    ctx.cls(YOU, "is-on", false);

    // It posts the update in her Work browser.
    await crop(ctx, PAGE, PAGE_PHONE, 700);
    await ctx.wait(500);
    await pressOn(ctx, ".status-post");
    ctx.one(".status-pill").innerHTML = '<span class="demo-pill">Resolved</span>';
    ctx.one(".status-result").hidden = false;
    step(ctx, `${EXT} .work`, "4");
    await ctx.wait(1200);

    // Then it heads for x.com, which she never asked for. She stops it.
    await crop(ctx, CARD, CARD_PHONE, 700);
    step(ctx, `${EXT} .work`, "5");
    await ctx.wait(900);
    await enterHand(ctx, `${EXT} .ext-bar`, 0.5, 0.5);
    await clickOn(ctx, `${EXT} .ext-bar__stop`);
    ctx.cls(`${EXT} .ext-bar`, "is-stopped");
    setRow(ctx, incident.id, "done");
    ctx.cls(YOU, "is-on", false);
    await ctx.wait(2600);
  },
};

export function mountGallery(stage: HTMLElement, tablist: HTMLElement): void {
  mountSceneTabs(
    stage,
    tablist,
    {
      label:
        "Agents export Eventbrite orders while assigning Airtable booths; download a Dropbox photo in Chrome and crop it in Preview on a Mac; ask for a maintenance window that Maya types straight into a shared Google Doc; and Claude Code asks to post a Statuspage update, which Maya allows once before stopping it from going further.",
      width: 1440,
      height: 900,
      render,
      chapters: [parallel, real, together, approve],
    },
    { progress: true },
  );
}
