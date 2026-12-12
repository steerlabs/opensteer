import { type Ctx, type Shot } from "./engine.js";
import { ic, mark, TASKS } from "./kit.js";
import {
  TOUCH,
  YOU,
  agentClick,
  bg,
  clickOn,
  dock,
  occupy,
  say,
  screen,
  selectRow,
  selectTab,
  setRow,
  step,
  tap,
} from "./moves.js";
import { aim, pointIn } from "./sites.js";
import type { StoryChapter } from "./player.js";
import { THREADS } from "./world.js";

/**
 * The hero film, one working morning in seven chapters. From an iPhone Alex directs Claude
 * to finish a board deck with the numbers from an intranet report; Claude builds it in Keynote on the Mac mini; Alex steps in only to
 * enter the board portal’s sign-in code; Claude checks every slide on Alex's iPhone by using its screen; Alex adds a slide
 * and approves the send from the phone; ChatGPT, asked in its own app, needs the sales portal, and its
 * request arrives in External agents for Alex to allow once; and
 * every agent and device shows in one place. The person and an agent never use the same thing at
 * the same moment: one acts, the other watches or waits.
 */

/**
 * Each shot comes in a wide framing (a landscape film), a narrow one (a phone held upright) and,
 * where the wide one would crop something, a `mid` one for a film about as tall as it is wide, as
 * in the hero's right-hand pane beside its words.
 */
type Pair = { wide: Shot; narrow: Shot; mid?: Shot };
const S = {
  opening: {
    wide: { x: 608, y: 115, w: 1820, h: 1320 },
    narrow: { x: 612, y: 125, w: 1400, h: 1090 },
  },
  win: { wide: { x: 576, y: 130, w: 1648, h: 1020 }, narrow: { x: 690, y: 190, w: 640, h: 920 } },
  // The middle sheet: the page or app a tab shows.
  page: { wide: { x: 900, y: 170, w: 1240, h: 900 }, narrow: { x: 938, y: 218, w: 772, h: 508 } },
  dock: { wide: { x: 1210, y: 280, w: 990, h: 876 }, narrow: { x: 1712, y: 654, w: 412, h: 460 } },
  phone: {
    wide: { x: 540, y: 120, w: 2210, h: 1120 },
    narrow: { x: 2190, y: 252, w: 433, h: 612 },
  },
  // The Mac's conversation beside the phone's: an answer crossing between them.
  reply: {
    wide: { x: 1660, y: 170, w: 1038, h: 1080 },
    narrow: { x: 2190, y: 607, w: 433, h: 598 },
  },
  // ChatGPT in its own browser window, close enough to read.
  chat: { wide: { x: 0, y: 250, w: 700, h: 620 }, narrow: { x: 36, y: 263, w: 604, h: 594 } },
  // ChatGPT beside Opensteer's sidebar, where its request arrives in External agents.
  meet: { wide: { x: 12, y: 162, w: 994, h: 696 }, narrow: { x: 664, y: 190, w: 440, h: 640 } },
  // An outside agent's request in the dock, close enough to read, beside the person's own page.
  ask: { wide: { x: 1296, y: 600, w: 844, h: 540 }, narrow: { x: 1712, y: 690, w: 412, h: 410 } },
  // The page an agent works in, beside its conversation.
  work: { wide: { x: 926, y: 186, w: 1204, h: 912 }, narrow: { x: 938, y: 329, w: 772, h: 584 } },
  all: { wide: { x: 0, y: 90, w: 2800, h: 1410 }, narrow: { x: -80, y: 90, w: 2810, h: 1410 } },
  allIn: {
    wide: { x: 110, y: 150, w: 2580, h: 1300 },
    narrow: { x: -80, y: 90, w: 2810, h: 1410 },
    // Width-bound here, so pulling in would cut the ChatGPT window at the left edge.
    mid: { x: 0, y: 90, w: 2800, h: 1410 },
  },
} satisfies Record<string, Pair>;

const frame = (ctx: Ctx, name: keyof typeof S, ms?: number): Promise<void> => {
  const pair: Pair = S[name];
  // Keep the edge of the Mac and its connector out of single-device close-ups.
  ctx.cls(
    ".wd",
    "is-solo",
    ctx.layout === "narrow" && (name === "phone" || name === "reply" || name === "chat"),
  );
  return ctx.frame(pair[ctx.layout] ?? pair.wide, ms);
};

// ---------------------------------------------------------------------------
// Where things are

const deckTask = TASKS["deck"]!;
const deckMark = mark(deckTask.tone, deckTask.glyph);
const gptTile = `<span class="tm tm--agent">${ic("agent-chatgpt")}</span>`;

const CRM = '.pl[data-pl="crm"] .site.crm';
const CRM2 = '.pl[data-pl="crm2"] .site.crm';
const DECK_PL = '.pl[data-pl="deck"]';
const DK = '[data-dk="deck"]';
const PHONE_DECK = '.ip [data-scr="deck"]';

/** Every copy of a page an agent is in: the Mac's, and the phone's live view of it. */
const report = (ctx: Ctx): HTMLElement[] => ctx.all(CRM);
const dashboard = (ctx: Ctx): HTMLElement[] => ctx.all(CRM2);
const pp = (ctx: Ctx): HTMLElement[] => ctx.all(".site.pp");

/** A light runs along one of the threads from the window to a device (or back). */
const along = (ctx: Ctx, id: keyof typeof THREADS, reverse = false, ms = 760): Promise<void> =>
  ctx.beam({ path: THREADS[id], reverse }, { ms });

// ---------------------------------------------------------------------------
// Keynote on the Mac and Boardroom on the iPhone

/** Shows one slide of the deck on stage and marks its thumbnail, in every copy of the deck. */
function slideTo(ctx: Ctx, n: string): void {
  for (const el of ctx.all(".site.pp :is(.pp__slide, .pp__thumb)"))
    el.classList.toggle("is-cur", el.dataset["s"] === n);
}

function buildSlide(ctx: Ctx, n: string): void {
  ctx.cls(`.site.pp .pp__thumb[data-s="${n}"]`, "is-built");
  slideTo(ctx, n);
}

/** Claude adds a slide the way anyone does: the Add Slide button, and the slide goes in. */
async function newSlide(ctx: Ctx, n: string): Promise<void> {
  await aim(ctx, pp(ctx), '.pp__tools [title="New slide"]', 0.32, 0.5);
  await agentClick(ctx, pp(ctx));
  buildSlide(ctx, n);
  await ctx.wait(120);
}

/** Boardroom for iPhone: slides slide in from the right as they are swiped. `shown` is the
 * slide's place in the deck as it is now, before the churn slide exists. */
function ppiTo(ctx: Ctx, n: number, shown = n): void {
  for (const el of ctx.all(".ppi .pp__slide")) {
    const s = Number(el.dataset["s"]);
    el.classList.toggle("is-cur", s === n);
    el.classList.toggle("is-past", s < n);
  }
  for (const el of ctx.all(".ppi__n")) el.textContent = String(shown);
}

/**
 * Puts the agent's touch over a point of the iPhone's screen, in the phone itself and in the
 * Mac's stream of it. Each copy measures its own screen, so both land on the same app.
 */
async function touchAt(ctx: Ctx, sel: string, fx = 0.5, fy = 0.5): Promise<void> {
  const glides: Promise<void>[] = [];
  for (const t of ctx.all(".atouch")) {
    const scr = t.closest<HTMLElement>(".ip__screen");
    const shown = scr?.querySelector<HTMLElement>(`.ip__scr.is-shown ${sel}`);
    const el = shown ?? scr?.querySelector<HTMLElement>(sel);
    const to = scr && el ? pointIn(scr, el, fx, fy) : null;
    if (to) glides.push(ctx.glide(t, to));
  }
  await Promise.all(glides);
}

async function agentTap(ctx: Ctx, sel: string, fx = 0.5, fy = 0.5): Promise<void> {
  await touchAt(ctx, sel, fx, fy);
  await ctx.wait(90);
  ctx.cls(".atouch", "is-down");
  ctx.cls(`:is(.ip, .ipm) ${sel}`, "is-press");
  await ctx.wait(130);
  ctx.cls(".atouch", "is-down", false);
  ctx.cls(`:is(.ip, .ipm) ${sel}`, "is-press", false);
}

/** The agent swipes Boardroom for iPhone on to the next slide. */
async function agentSwipe(ctx: Ctx, to: number, shown = to): Promise<void> {
  await touchAt(ctx, ".ppi__stage", 0.84, 0.55);
  await ctx.wait(90);
  ctx.cls(".atouch", "is-down");
  await ctx.wait(90);
  // The drag: the slide follows the finger, and the finger lifts where it ends.
  await Promise.all([
    touchAt(ctx, ".ppi__stage", 0.2, 0.52),
    ctx.wait(180).then(() => ppiTo(ctx, to, shown)),
  ]);
  await ctx.wait(60);
  ctx.cls(".atouch", "is-down", false);
}

function iphoneScreen(ctx: Ctx, name: string): void {
  screen(ctx, name, ".ip");
  screen(ctx, name, ".ipm");
}

// ---------------------------------------------------------------------------
// The person's small habits

async function clickTab(ctx: Ctx, tab: string): Promise<void> {
  const sel = `.tb[data-tab="${tab}"]`;
  await ctx.fly(YOU, ctx.at(`${sel} .tb__t`, 0.28 + ctx.rand() * 0.2, 0.5));
  ctx.cls(sel, "is-hover");
  await ctx.wait(120 + ctx.rand() * 80);
  await ctx.click(YOU);
  ctx.cls(sel, "is-hover", false);
  selectTab(ctx, tab);
}

/** Asks the person something in the deck's conversation, on the Mac and the phone. */
function deckAsks(ctx: Ctx, req: "verify" | "send" | null): void {
  ctx.cls(`${DK} .req[data-req="verify"]`, "is-off", req !== "verify");
  ctx.cls(`${DK} .req[data-req="send"]`, "is-off", req !== "send");
  ctx.cls(DK, "is-asking", req !== null);
  ctx.cls(".ip", "is-asking", req === "send");
  if (req) {
    const ask = req === "verify" ? "Confirm it’s you in Boardroom" : "Send the deck to the board?";
    for (const el of ctx.all('[data-task="deck"] :is(.st__ask, .ip__rowAsk)')) el.textContent = ask;
  }
  setRow(ctx, "deck", req ? "ask" : "work");
  occupy(ctx, "deck", deckMark, req !== null);
}

// ---------------------------------------------------------------------------
function revealStage(ctx: Ctx, stage: "phone" | "work"): void {
  if (ctx.poster) return;
  for (const part of ctx.all<HTMLTemplateElement>(`template[data-stage="${stage}"]`)) {
    part.replaceWith(part.content);
  }
}

// Open on the app and its live view together. The first edit arrives from Alex's phone.
const handOff: StoryChapter = {
  id: "hand-off",
  caption: "From your iPhone, put Claude to work on your Mac.",
  async run(ctx) {
    ctx.set(".wd", "phone", "1");
    ctx.cls(".wd", "is-opening");
    ctx.cls(".wd", "is-compact", ctx.layout === "narrow");
    screen(ctx, "deck");
    ctx.set('.st[data-task="deck"], .tb[data-tab="deck"]', "show", "1");
    selectRow(ctx, "deck");
    selectTab(ctx, "deck");
    occupy(ctx, "deck", deckMark);
    buildSlide(ctx, "1");
    await frame(ctx, "opening", 0);
    await aim(ctx, pp(ctx), ".pp__stage .sl--title h5", 0.41, 0.73);
    await ctx.wait(1350);
    await aim(ctx, pp(ctx), ".pp__stage .sl--title p", 0.06, 0.5);
    await agentClick(ctx, pp(ctx));
    // Both phone views share the text of the slide about to be typed.
    revealStage(ctx, "phone");
    await ctx.type(".sl--title p", "Northstar  /  October 16", { cps: 24 });
    await aim(ctx, pp(ctx), ".pp__stage .sl--title p", 0.4, 0.82);
    revealStage(ctx, "work");
    if (ctx.layout === "narrow") say(ctx, '.ip [data-say="source"]');
    await ctx.wait(480);
    if (ctx.layout === "narrow" && !ctx.instant) {
      // Follow the reply as it’s typed, then pull back to both screens.
      await ctx.frame({ x: 1457, y: 726, w: 539, h: 470 }, 1000);
    }
    ctx.cls(TOUCH, "is-on");
    await tap(ctx, `${PHONE_DECK} .ip__cmp`);
    await ctx.type(`${PHONE_DECK} .ip__typed`, "Use our sales portal.", { cps: 26 });
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "send");
    await tap(ctx, `${PHONE_DECK} .ip__trail--send`);
    const sent = ctx.at(`${PHONE_DECK} .ip__trail--send`);
    ctx.cls(TOUCH, "is-on", false);
    ctx.one(`${PHONE_DECK} .ip__typed`).textContent = "";
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "stop");
    say(ctx, '.ip [data-say="numbers"]');
    if (ctx.layout === "narrow") {
      await ctx.wait(410);
      await frame(ctx, "opening", 980);
    } else {
      await ctx.beam(
        { from: sent, to: ctx.at('.tb[data-tab="crm"]', 0.3, 0.5), bend: 0.24 },
        { ms: 780 },
      );
    }
    await ctx.wait(980);
  },
};

// ---------------------------------------------------------------------------
// 2. Claude reads the private report, then builds the deck in Keynote on the Mac mini.

const build: StoryChapter = {
  id: "build",
  caption: "Claude builds the deck from a sales portal with no API.",
  async run(ctx) {
    ctx.set(".wd", "phone", "0");
    ctx.cls(".wd", "is-opening", false);
    ctx.cls(".site.pp", "is-idle");
    screen(ctx, "ios");
    say(ctx, '.ip [data-say="numbers"], .ip [data-say="source"]', false);
    occupy(ctx, "deck", null);
    selectTab(ctx, "crm");
    ctx.cls(YOU, "is-on");
    dock(ctx, "deck");
    step(ctx, '[data-work="deck"]', "1");
    occupy(ctx, "crm", deckMark);
    // Until the churn slide goes in, the plan is slide 4.
    for (const el of ctx.all('.pp__thumb[data-s="5"] > small')) el.textContent = "4";
    await frame(ctx, ctx.layout === "narrow" ? "work" : "win", 1000);
    // Alex lets go of the mouse; the agent reads the report.
    await ctx.fly(YOU, ctx.at(".ow__mid", 0.62, 0.95));
    await aim(ctx, report(ctx), ".crm__chip--q", 0.5, 0.6);
    await agentClick(ctx, report(ctx));
    ctx.set(CRM, "q", "filter");
    await ctx.wait(240);
    await aim(ctx, report(ctx), ".crm__kpis div:first-child", 0.5, 0.62);
    ctx.set(CRM, "q", "filter read");
    await ctx.wait(320);
    for (const d of ["0", "1", "2", "3"]) {
      await aim(ctx, report(ctx), `.crm__row[data-d="${d}"] .crm__amt`, 0.5, 0.6);
      ctx.cls(`${CRM} .crm__row[data-d="${d}"]`, "is-read");
      await ctx.wait(90);
    }

    // Switch back to the deck on the Mac mini.
    step(ctx, '[data-work="deck"]', "2");
    ctx.cls(CRM, "is-idle");
    occupy(ctx, "crm", null);
    occupy(ctx, "deck", deckMark);
    await ctx.wait(420);
    await clickTab(ctx, "deck");
    await ctx.fly(YOU, ctx.at(".ow__side", 0.62, 0.9));
    ctx.cls(".wd", "is-presenting", ctx.layout === "narrow");
    await frame(ctx, "page", 900);

    // Slide by slide, with the numbers from the report.
    // A new deck opens on its title slide; each slide after it comes from the Add Slide button.
    for (const n of ["2", "3", "5"]) {
      await newSlide(ctx, n);
      if (n === "2") {
        await aim(ctx, pp(ctx), '.pp__stage .pp__slide[data-s="2"] .sl__chart', 0.5, 0.55);
        await agentClick(ctx, pp(ctx));
        // The bars grow while it goes on to the title.
        ctx.cls('.pp__slide[data-s="2"]', "has-chart");
        await ctx.wait(150);
        await aim(ctx, pp(ctx), '.pp__stage .pp__slide[data-s="2"] .pp__titleText', 0.06, 0.6);
        await agentClick(ctx, pp(ctx));
        await ctx.type('[data-s="2"] .pp__titleText', "Record Q3: $4.82M, up 38%", { cps: 52 });
        await ctx.wait(160);
      } else {
        await aim(ctx, pp(ctx), `.pp__stage .pp__slide[data-s="${n}"] h5`, 0.3, 0.6);
        await ctx.wait(220);
      }
    }
    step(ctx, '[data-work="deck"]', "3");
    await aim(ctx, pp(ctx), '.pp__thumb[data-s="2"] .pp__mini', 0.6, 0.55);
    await agentClick(ctx, pp(ctx));
    slideTo(ctx, "2");
    await aim(ctx, pp(ctx), ".pp__share", 0.5, 0.5);
    await agentClick(ctx, pp(ctx));
    ctx.cls(".site.pp", "is-idle");
  },
};

// ---------------------------------------------------------------------------
// 3. The board portal asks for a sign-in code. Only Alex should enter it, so Claude
// asks; Alex uses Boardroom for that one step, and Claude carries on.

const takeOver: StoryChapter = {
  id: "take-over",
  caption: "Take over to sign in, then hand it back to Claude.",
  async run(ctx) {
    const portal = '.pl[data-pl="boardportal"]';
    const field = `${portal} .msv__field`;
    ctx.cls(".wd", "is-presenting", false);
    ctx.set('.tb[data-tab="boardportal"]', "show", "1");
    selectTab(ctx, "boardportal");
    await ctx.wait(600);
    say(ctx, `${DK} [data-say="verify"]`);
    deckAsks(ctx, "verify");
    occupy(ctx, "deck", null);
    occupy(ctx, "boardportal", deckMark, true);
    await frame(ctx, "dock", 900);
    await ctx.wait(1600);
    if (ctx.layout === "narrow") await ctx.frame({ x: 1080, y: 413, w: 490, h: 454 }, 900);
    else await frame(ctx, "page", 900);

    // Alex just clicks into Boardroom: the app is theirs the moment they do, and they enter the
    // code from their phone.
    await clickOn(ctx, field, 0.3, 0.6);
    ctx.set(portal, "ctl", "you");
    ctx.cls(".msv__field", "is-focus");
    await ctx.type(".msv__code", "482913", { cps: 12 });
    if (ctx.poster) return;
    await ctx.wait(160);
    await clickOn(ctx, `${portal} .msv__btn`);
    ctx.cls(".msv__btn", "is-down");
    await ctx.wait(220);
    ctx.cls(".msv", "is-saved");
    await ctx.wait(500);

    // Then tells Claude, and Claude picks the deck back up.
    await frame(ctx, ctx.layout === "narrow" ? "dock" : "win", 900);
    await clickOn(ctx, `${DK} .req[data-req="verify"] .req__opt.is-first`, 0.3, 0.5);
    deckAsks(ctx, null);
    ctx.set(portal, "ctl", "agent");
    occupy(ctx, "boardportal", null);
    selectTab(ctx, "deck");
    say(ctx, `${DK} [data-say="thanks"]`);
    await aim(ctx, pp(ctx), `.pp__thumb[data-s="3"] .pp__mini`, 0.6, 0.55);
    await ctx.wait(600);
  },
};

// ---------------------------------------------------------------------------
// 4. Claude checks every slide on Alex's iPhone, by using the phone's screen.

const iphone: StoryChapter = {
  id: "iphone",
  caption: "Claude checks every slide in the board’s iPhone app.",
  async run(ctx) {
    ctx.one(".wd").dataset["phone"] = "1";
    step(ctx, '[data-work="deck"]', "4");
    ctx.cls(".site.pp", "is-idle");
    // A narrow screen can't hold the Mac and the phone at once: it sees the Mac's tab and mirror
    // first, and moves to the handset during the swipes.
    await (ctx.layout === "narrow" ? frame(ctx, "win", 1100) : frame(ctx, "phone", 1300));
    // Alex watches it from the Mac too: the iPhone's own tab streams its screen.
    await clickTab(ctx, "iphone");
    occupy(ctx, "iphone", deckMark);
    await ctx.fly(YOU, ctx.at(".ow__side", 0.62, 0.9));
    ctx.cls('.th[data-th="phone"]', "is-on");
    if (ctx.layout === "narrow") await ctx.frame({ x: 938, y: 236, w: 772, h: 644 }, 900);
    await along(ctx, "phone");

    // Its touches: open Boardroom, then swipe through the deck as a board member would.
    await touchAt(ctx, '.ios__app[data-app="board"]', 0.5, 0.42);
    ctx.cls(".atouch", "is-on");
    await ctx.wait(420);
    await agentTap(ctx, '.ios__app[data-app="board"]', 0.5, 0.42);
    iphoneScreen(ctx, "board");
    ppiTo(ctx, 1);
    await ctx.wait(1000);
    await agentSwipe(ctx, 2);
    if (ctx.layout === "narrow") await frame(ctx, "phone", 1000);
    else await ctx.wait(1000);
    if (ctx.poster) return;
    await agentSwipe(ctx, 3);
    await ctx.wait(700);
    // The Q4 plan is the deck's fourth slide until the churn slide goes in before it.
    await agentSwipe(ctx, 5, 4);
    await ctx.wait(700);

    // Done with the phone: back to the Home Screen, and the phone is Alex's again.
    ctx.cls(".atouch", "is-on", false);
    iphoneScreen(ctx, "ios");
    occupy(ctx, "iphone", null);
    selectTab(ctx, "deck");
    ctx.cls(".site.pp", "is-idle", false);
    say(ctx, `${DK} [data-say="ready"]`);
    await ctx.wait(300);
  },
};

// ---------------------------------------------------------------------------
// 5. Sending needs Alex's OK. Alex answers from the phone, and adds a slide first.

const approve: StoryChapter = {
  id: "approve",
  caption: "Ask for one last edit, then share it with the board.",
  async run(ctx) {
    deckAsks(ctx, "send");
    say(ctx, '.ip [data-say="ready"]');
    await ctx.wait(500);
    await ctx.beam(
      {
        from: ctx.at(`${DK} .req[data-req="send"]`, 0.92, 0.2),
        to: ctx.at(".ip__screen", 0.5, 0.07),
        bend: -0.18,
      },
      { ms: 800 },
    );
    ctx.cls(".ip", "has-push");
    ctx.cls(TOUCH, "is-on");
    await ctx.wait(1100);

    // Open it from the notification: the task, its live deck, the request.
    await tap(ctx, ".ip__push", 0.45, 0.55);
    ctx.cls(".ip", "has-push", false);
    screen(ctx, "deck", ".ip");
    await frame(ctx, "reply", 1100);
    await ctx.wait(1100);

    // One more slide first. Replying answers the request; the agent asks again when it's done.
    await tap(ctx, `${PHONE_DECK} .ip__cmp`, 0.5, 0.5);
    await ctx.type(`${PHONE_DECK} .ip__typed`, "Add a churn slide first.", { cps: 28 });
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "send");
    await ctx.wait(160);
    await tap(ctx, `${PHONE_DECK} .ip__trail--send`);
    const sent = ctx.at(`${PHONE_DECK} .ip__trail--send`);
    ctx.one(`${PHONE_DECK} .ip__typed`).textContent = "";
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "stop");
    say(ctx, '.ip [data-say="churn"]');
    deckAsks(ctx, null);
    await ctx.beam(
      { from: sent, to: ctx.at(`${DK} .dk__body`, 0.8, 0.72), bend: 0.2 },
      { ms: 760 },
    );
    say(ctx, `${DK} [data-say="churn"]`);

    // The new slide goes in on the Mac; the phone's live view shows the same deck.
    // After slide 3: select it, then New Slide puts the churn slide in after it.
    await aim(ctx, pp(ctx), '.pp__thumb[data-s="3"] .pp__mini', 0.6, 0.55);
    await agentClick(ctx, pp(ctx));
    slideTo(ctx, "3");
    await newSlide(ctx, "4");
    for (const el of ctx.all('.pp__thumb[data-s="5"] > small')) el.textContent = "5";
    for (const el of ctx.all(".ppi__of")) el.textContent = "5";
    ppiTo(ctx, 5);
    await aim(ctx, pp(ctx), '.pp__stage .pp__slide[data-s="4"] .sl__big', 0.3, 0.5);
    await ctx.wait(900);
    say(ctx, `:is(${DK}, .ip) [data-say="churned"]`);
    deckAsks(ctx, "send");
    if (ctx.poster) return;
    await ctx.wait(1000);

    // Allow once, from the phone; the Mac's request resolves as the answer lands.
    await tap(ctx, ".ip__reqBtns .is-main");
    const allowed = ctx.at(".ip__reqBtns .is-main");
    ctx.cls(".ip", "is-asking", false);
    await ctx.beam(
      { from: allowed, to: ctx.at(`${DK} .req[data-req="send"]`, 0.5, 0.5), bend: 0.2 },
      { ms: 720 },
    );
    deckAsks(ctx, null);
    step(ctx, '[data-work="deck"]', "5");
    ctx.cls('[data-work="deck"]', "is-done");
    ctx.set(`${DK} .cmp`, "send", "send");
    say(ctx, `:is(${DK}, .ip) [data-say="sent"]`);
    setRow(ctx, "deck", "done");
    occupy(ctx, "deck", null);
    // Done: nobody is using Keynote now, so its bar has nothing to say.
    ctx.set(DECK_PL, "ctl", "done");
    ctx.cls(".site.pp", "is-idle");
    ctx.cls(TOUCH, "is-on", false);
    // The phone's thread finishes too: no spinner, nothing to stop.
    ctx.cls(`${PHONE_DECK} .ip__work`, "is-done");
    ctx.one(`${PHONE_DECK} .ip__workText`).textContent = "Done · shared in Boardroom";
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "voice");
    await ctx.wait(1300);
  },
};

// ---------------------------------------------------------------------------
// 6. ChatGPT, outside Opensteer, needs Alex’s private report. Its request arrives in External agents
// and Alex allows it once, watches it read the dashboard, and the answer lands in ChatGPT.

const GPT = ".gpt";
const AGENTS = ".ow__agents";
const GPT_ROW = ".agent-list__row";
const GPT_DK = '[data-dk="gpt"]';

const outside: StoryChapter = {
  id: "outside",
  caption: "ChatGPT reads the same private report with your OK.",
  async run(ctx) {
    // Alex is in ChatGPT, with Opensteer connected to it; Opensteer rests on Alex's own report.
    ctx.cls(YOU, "is-on");
    selectTab(ctx, "crm");
    ctx.one(".wd").dataset["gpt"] = "1";
    await frame(ctx, "chat", 1300);
    await clickOn(ctx, ".gpt__input", 0.5, 0.5);
    ctx.cls(".gpt__in", "is-typing");
    await ctx.type(".gpt__in", "Read Q3 sales in our intranet and draft the investor update.", {
      cps: 40,
    });
    await clickOn(ctx, ".gpt__send");
    ctx.cls(".gpt__in", "is-typing", false);
    ctx.one(".gpt__typed").textContent = ctx.one(".gpt__in").textContent;
    ctx.one(".gpt__in").textContent = "";
    await ctx.wait(450);
    // ChatGPT reaches for Opensteer, which asks Alex before it opens anything.
    ctx.set(GPT, "at", "ask");
    await ctx.wait(900);

    // The pending request lights up the External agents button.
    await frame(ctx, "meet", 1100);
    ctx.cls('.th[data-th="gpt"]', "is-on");
    await ctx.beam(
      { from: ctx.at(".gpt__call", 0.96, 0.5), to: ctx.at(AGENTS), bend: -0.16 },
      { ms: 800 },
    );
    ctx.cls(AGENTS, "has-request");
    await clickOn(ctx, AGENTS);
    ctx.cls(".agent-list", "is-open");
    await ctx.wait(800);
    await ctx.fly(YOU, ctx.at(GPT_ROW, 0.36, 0.5));
    ctx.cls(GPT_ROW, "is-hover");
    await ctx.wait(160);
    await ctx.click(YOU);
    ctx.cls(GPT_ROW, "is-hover", false);
    ctx.cls(".agent-list", "is-open", false);
    selectRow(ctx, null);
    dock(ctx, "gpt");
    ctx.cls(GPT_DK, "is-asking");
    step(ctx, '[data-work="gpt"]', "1");
    await frame(ctx, "ask", 1100);
    await ctx.wait(1700);
    await clickOn(ctx, `${GPT_DK} .req__btns .is-main`);

    // Allowed once: ChatGPT opens its own tab of the dashboard and reads it, under its own pointer.
    ctx.cls(GPT_DK, "is-asking", false);
    ctx.cls(AGENTS, "has-request", false);
    step(ctx, '[data-work="gpt"]', "2");
    ctx.set(GPT, "at", "work");
    ctx.cls(YOU, "is-on", false);
    await frame(ctx, "work", 1100);
    ctx.set('.tb[data-tab="crm2"]', "show", "1");
    ctx.cls('.tb[data-tab="crm2"]', "is-new");
    occupy(ctx, "crm2", gptTile);
    selectTab(ctx, "crm2");
    step(ctx, '[data-work="gpt"]', "3");
    await aim(ctx, dashboard(ctx), ".crm__kpis div:first-child", 0.5, 0.62);
    ctx.set(CRM2, "q", "read");
    await ctx.wait(600);
    for (const d of ["0", "1", "3"]) {
      await aim(ctx, dashboard(ctx), `.crm__row[data-d="${d}"] .crm__amt`, 0.5, 0.6);
      ctx.cls(`${CRM2} .crm__row[data-d="${d}"]`, "is-read");
      await ctx.wait(160);
    }
    step(ctx, '[data-work="gpt"]', "4");
    ctx.cls(CRM2, "is-idle");
    occupy(ctx, "crm2", null);
    ctx.cls(`${GPT_DK} .ext-bar`, "is-quiet");
    ctx.one(`${GPT_DK} .ext-bar__work`).textContent = "Read the Q3 Sales Dashboard";
    await ctx.wait(400);

    // What it read goes back to ChatGPT, and the answer is Alex's, in Alex's chat.
    await frame(ctx, ctx.layout === "narrow" ? "chat" : "meet", 1100);
    await ctx.beam(
      { from: ctx.at(AGENTS), to: ctx.at(".gpt__call", 0.96, 0.5), bend: 0.16 },
      { ms: 760 },
    );
    ctx.set(GPT, "at", "done");
    await ctx.wait(2600);
  },
};

// ---------------------------------------------------------------------------
// 7. Every agent, every model, every machine, in one place.

const together: StoryChapter = {
  id: "together",
  caption: "See every agent at work across your devices.",
  async run(ctx) {
    ctx.cls(YOU, "is-on", false);
    const wd = ctx.one(".wd");
    wd.dataset["pool"] = "1";
    wd.dataset["phone"] = "1";
    wd.dataset["gpt"] = "1";
    screen(ctx, "drawer", ".ip");
    dock(ctx, "");
    selectRow(ctx, null);
    selectTab(ctx, "deck");
    slideTo(ctx, "2");
    await frame(ctx, "all", 1400);
    // Light runs out to everything at once: one place, every machine and every agent.
    for (const id of ["mbp", "mini", "studio", "pixel", "phone"] as const) {
      ctx.cls(`.th[data-th="${id}"]`, "is-on");
      bg(() => along(ctx, id, false, 900));
    }
    bg(() => along(ctx, "gpt", true, 700));
    ctx.cls(".dv", "is-busy");
    await ctx.wait(1300);
    ctx.set('.dv[data-dv="mbp"]', "mt", "2");
    setRow(ctx, "forecast", "done");
    // A slow drift in while it all settles.
    await frame(ctx, "allIn", 2400);
    await ctx.wait(1200);
  },
};

export const SCRIPT: StoryChapter[] = [
  handOff,
  build,
  takeOver,
  iphone,
  approve,
  outside,
  together,
];
