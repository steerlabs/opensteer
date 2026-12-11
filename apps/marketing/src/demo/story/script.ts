import { type Chapter, type Ctx, type Shot } from "./engine.js";
import { ic, mark, TASKS } from "./kit.js";
import {
  TOUCH,
  YOU,
  agentClick,
  bg,
  clearCompose,
  clickOn,
  compose,
  dock,
  hover,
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
import { THREADS } from "./world.js";

/**
 * The hero film, one working morning in seven chapters. Alex hands the Q3 board deck to Claude
 * from a Salesforce report; Claude builds it in PowerPoint on the Mac mini; Alex steps in only to
 * enter Microsoft's sign-in code; Claude checks every slide on Alex's iPhone by using its screen; Alex adds a slide
 * and approves the send from the phone; ChatGPT, asked in its own app, needs Salesforce, and its
 * request arrives in Opensteer as a task Alex allows once; and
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
  win: { wide: { x: 668, y: 180, w: 1464, h: 920 }, narrow: { x: 690, y: 190, w: 640, h: 920 } },
  // The middle sheet: the page or app a tab shows.
  page: { wide: { x: 900, y: 170, w: 1240, h: 900 }, narrow: { x: 928, y: 200, w: 792, h: 880 } },
  dock: { wide: { x: 1180, y: 150, w: 960, h: 680 }, narrow: { x: 1716, y: 190, w: 420, h: 860 } },
  // The composer with its model menu open below it.
  model: { wide: { x: 1180, y: 300, w: 960, h: 640 }, narrow: { x: 1716, y: 300, w: 420, h: 700 } },
  side: { wide: { x: 668, y: 180, w: 1464, h: 920 }, narrow: { x: 680, y: 180, w: 560, h: 760 } },
  phone: {
    wide: { x: 660, y: 170, w: 1980, h: 1020 },
    narrow: { x: 2170, y: 260, w: 470, h: 940 },
  },
  // The Mac's conversation beside the phone's: an answer crossing between them.
  reply: { wide: { x: 1700, y: 270, w: 960, h: 910 }, narrow: { x: 2170, y: 260, w: 470, h: 940 } },
  // ChatGPT in its own browser window, close enough to read.
  chat: { wide: { x: 0, y: 250, w: 700, h: 620 }, narrow: { x: 150, y: 330, w: 500, h: 520 } },
  // ChatGPT beside Opensteer's sidebar, where its request arrives as a task of its own.
  meet: { wide: { x: 12, y: 196, w: 922, h: 660 }, narrow: { x: 664, y: 190, w: 440, h: 640 } },
  // An outside agent's request in the dock, close enough to read, beside the person's own page.
  ask: { wide: { x: 1296, y: 600, w: 844, h: 540 }, narrow: { x: 1712, y: 690, w: 412, h: 410 } },
  // The page an agent works in, beside its conversation.
  work: { wide: { x: 926, y: 186, w: 1204, h: 912 }, narrow: { x: 946, y: 210, w: 640, h: 880 } },
  all: { wide: { x: 0, y: 90, w: 2800, h: 1410 }, narrow: { x: 600, y: 120, w: 1300, h: 1380 } },
  allIn: {
    wide: { x: 110, y: 150, w: 2580, h: 1300 },
    narrow: { x: 640, y: 150, w: 1220, h: 1300 },
    // Width-bound here, so pulling in would cut the ChatGPT window at the left edge.
    mid: { x: 0, y: 90, w: 2800, h: 1410 },
  },
} satisfies Record<string, Pair>;

let viewport: HTMLElement | null = null;
export const bindViewport = (el: HTMLElement): void => {
  viewport = el;
};
const aspect = (): number =>
  viewport === null ? 16 / 9 : viewport.clientWidth / Math.max(1, viewport.clientHeight);
const narrow = (): boolean => aspect() < 0.9;
const frame = (ctx: Ctx, name: keyof typeof S, ms?: number): Promise<void> => {
  const pair: Pair = S[name];
  const a = aspect();
  return ctx.frame(a < 0.9 ? pair.narrow : a < 1.45 ? (pair.mid ?? pair.wide) : pair.wide, ms);
};
/** Moves the camera only on a narrow screen, where one shot can't hold both halves of a beat. */
const frameNarrow = (ctx: Ctx, name: keyof typeof S, ms?: number): Promise<void> =>
  narrow() ? frame(ctx, name, ms) : Promise.resolve();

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
const sf = (ctx: Ctx): HTMLElement[] => ctx.all(CRM);
const sf2 = (ctx: Ctx): HTMLElement[] => ctx.all(CRM2);
const pp = (ctx: Ctx): HTMLElement[] => ctx.all(".site.pp");

/** A light runs along one of the threads from the window to a device (or back). */
const along = (ctx: Ctx, id: keyof typeof THREADS, reverse = false, ms = 760): Promise<void> =>
  ctx.beam({ path: THREADS[id], reverse }, { ms });

// ---------------------------------------------------------------------------
// PowerPoint, on the Mac and on the iPhone

/** Shows one slide of the deck on stage and marks its thumbnail, in every copy of the deck. */
function slideTo(ctx: Ctx, n: string): void {
  for (const el of ctx.all(".site.pp :is(.pp__slide, .pp__thumb)"))
    el.classList.toggle("is-cur", el.dataset["s"] === n);
}

function buildSlide(ctx: Ctx, n: string): void {
  ctx.cls(`.site.pp .pp__thumb[data-s="${n}"]`, "is-built");
  slideTo(ctx, n);
}

/** Claude adds a slide the way anyone does: Home › New Slide, and the slide goes in. */
async function newSlide(ctx: Ctx, n: string): Promise<void> {
  await aim(ctx, pp(ctx), '.pp__tools [title="New slide"]', 0.32, 0.5);
  await agentClick(ctx, pp(ctx));
  buildSlide(ctx, n);
  await ctx.wait(120);
}

/** PowerPoint for iPhone: slides slide in from the right as they are swiped. `shown` is the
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

/** The agent swipes PowerPoint for iPhone on to the next slide. */
async function agentSwipe(ctx: Ctx, to: number, shown = to): Promise<void> {
  await touchAt(ctx, ".ppi__stage", 0.84, 0.55);
  await ctx.wait(90);
  ctx.cls(".atouch", "is-down");
  await ctx.wait(90);
  // The drag: the slide follows the finger, and the finger lifts where it ends.
  const drag = touchAt(ctx, ".ppi__stage", 0.2, 0.52);
  await ctx.wait(180);
  ppiTo(ctx, to, shown);
  await drag;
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

/** Picks a model in the New task composer's menu; the composer's model chip follows. */
function pickModel(ctx: Ctx, id: string): void {
  for (const row of ctx.all(".pop--model .pop__row[data-model]"))
    row.classList.toggle("is-on", row.dataset["model"] === id);
  const row = ctx.one(`.pop--model [data-model="${id}"]`);
  const name = row.querySelector("b")?.textContent ?? "";
  const face = row.querySelector(".pop__mark")?.innerHTML ?? "";
  for (const el of ctx.all('[data-dk="new"] .cmp__modelName')) el.textContent = name;
  for (const el of ctx.all('[data-dk="new"] .cmp__prov')) el.innerHTML = face;
}

/** Asks the person something in the deck's conversation, on the Mac and the phone. */
function deckAsks(ctx: Ctx, req: "verify" | "send" | null): void {
  ctx.cls(`${DK} .req[data-req="verify"]`, "is-off", req !== "verify");
  ctx.cls(`${DK} .req[data-req="send"]`, "is-off", req !== "send");
  ctx.cls(DK, "is-asking", req !== null);
  ctx.cls(".ip", "is-asking", req === "send");
  if (req) {
    const ask =
      req === "verify" ? "Microsoft needs your sign-in code" : "Send the deck to the board?";
    for (const el of ctx.all('[data-task="deck"] :is(.st__ask, .ip__rowAsk)')) el.textContent = ask;
  }
  setRow(ctx, "deck", req ? "ask" : "work");
  occupy(ctx, "deck", deckMark, req !== null);
}

// ---------------------------------------------------------------------------
// 1. Alex hands the deck to an AI, choosing which one.

const handOff: Chapter = {
  id: "hand-off",
  ms: 10800,
  async run(ctx) {
    await frame(ctx, "win", 0);
    ctx.cls(YOU, "is-on");
    await ctx.fly(YOU, ctx.at(`${CRM} .crm__chart`, 0.34, 0.7), { ms: 0 });
    await ctx.wait(420);
    // Alex reads the report: the quarter's number, then the deals behind it.
    await hover(ctx, `${CRM} .crm__kpis div:first-child`, 0.42, 0.5);
    await ctx.wait(380);
    await hover(ctx, `${CRM} .crm__row[data-d="0"]`, 0.3, 0.5);
    await ctx.wait(260);

    // New task from the page itself: the report comes along as context.
    await clickOn(ctx, `.pl[data-pl="crm"] .pb__panel`);
    ctx.cls(".dk__new", "has-ctx");
    dock(ctx, "new");
    await frame(ctx, "dock", 1000);
    await clickOn(ctx, '[data-dk="new"] .cmp__edit', 0.62, 0.5);
    await compose(ctx, "Build the Q3 board deck in PowerPoint from this report.", 40);

    // Any model, on any plan: Alex picks Claude for this one.
    await clickOn(ctx, '[data-dk="new"] .cmp__model', 0.55, 0.5);
    ctx.cls(".pop--model", "is-open");
    await frame(ctx, "model", 700);
    await hover(ctx, '.pop--model [data-model="qwen"]', 0.4, 0.5);
    ctx.cls('.pop--model [data-model="qwen"]', "is-hover");
    await ctx.wait(260);
    ctx.cls('.pop--model [data-model="qwen"]', "is-hover", false);
    await ctx.fly(YOU, ctx.at('.pop--model [data-model="claude"]', 0.42, 0.5));
    ctx.cls('.pop--model [data-model="claude"]', "is-hover");
    await ctx.wait(140);
    await ctx.click(YOU);
    pickModel(ctx, "claude");
    await ctx.wait(220);
    ctx.cls('.pop--model [data-model="claude"]', "is-hover", false);
    ctx.cls(".pop--model", "is-open", false);
    ctx.cls('[data-dk="new"] .cmp__model', "is-flash");
    await ctx.wait(300);
    await clickOn(ctx, '[data-dk="new"] .cmp__go--send');
  },
};

// ---------------------------------------------------------------------------
// 2. Claude reads Salesforce, then builds the deck in PowerPoint on the Mac mini.

const build: Chapter = {
  id: "build",
  ms: 13300,
  async run(ctx) {
    clearCompose(ctx);
    ctx.cls('[data-dk="new"] .cmp__model', "is-flash", false);
    ctx.set('.st[data-task="deck"]', "show", "1");
    ctx.set('.ip__row[data-task="deck"]', "show", "1");
    ctx.cls('.st[data-task="deck"]', "is-new");
    selectRow(ctx, "deck");
    dock(ctx, "deck");
    step(ctx, '[data-work="deck"]', "1");
    occupy(ctx, "crm", deckMark);
    // Until the churn slide goes in, the plan is slide 4.
    for (const el of ctx.all('.pp__thumb[data-s="5"] > small')) el.textContent = "4";
    await frame(ctx, "win", 1000);
    // Alex lets go of the mouse; the agent reads the report.
    await ctx.fly(YOU, ctx.at(".ow__mid", 0.62, 0.95));
    await aim(ctx, sf(ctx), ".crm__chip--q", 0.5, 0.6);
    await agentClick(ctx, sf(ctx));
    ctx.set(CRM, "q", "filter");
    await ctx.wait(240);
    await aim(ctx, sf(ctx), ".crm__kpis div:first-child", 0.5, 0.62);
    ctx.set(CRM, "q", "filter read");
    await ctx.wait(320);
    for (const d of ["0", "1", "2", "3"]) {
      await aim(ctx, sf(ctx), `.crm__row[data-d="${d}"] .crm__amt`, 0.5, 0.6);
      ctx.cls(`${CRM} .crm__row[data-d="${d}"]`, "is-read");
      await ctx.wait(90);
    }

    // PowerPoint opens on the Mac mini, and its window joins the Tabs list.
    step(ctx, '[data-work="deck"]', "2");
    ctx.cls(CRM, "is-idle");
    occupy(ctx, "crm", null);
    ctx.set('.tb[data-tab="deck"]', "show", "1");
    ctx.cls('.tb[data-tab="deck"]', "is-new");
    occupy(ctx, "deck", deckMark);
    await ctx.wait(420);
    await clickTab(ctx, "deck");
    await ctx.fly(YOU, ctx.at(".ow__side", 0.62, 0.9));
    await frameNarrow(ctx, "page", 900);

    // Slide by slide, with the numbers from the report.
    // A new deck opens on its title slide; each slide after it comes from Home › New Slide.
    for (const n of ["1", "2", "3", "5"]) {
      if (n === "1") buildSlide(ctx, n);
      else await newSlide(ctx, n);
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
  },
};

// ---------------------------------------------------------------------------
// 3. Saving to SharePoint, Microsoft asks for a sign-in code. Only Alex should enter it, so Claude
// asks; Alex uses PowerPoint for that one step, and Claude carries on.

const takeOver: Chapter = {
  id: "take-over",
  ms: 7900,
  async run(ctx) {
    const field = `${DECK_PL} .msv__field`;
    ctx.cls(".site.pp", "is-verifying");
    await ctx.wait(600);
    say(ctx, `${DK} [data-say="verify"]`);
    deckAsks(ctx, "verify");
    ctx.cls(DECK_PL, "is-waiting");
    await frameNarrow(ctx, "dock", 900);
    await ctx.wait(1200);
    await frameNarrow(ctx, "page", 900);

    // Alex just clicks into PowerPoint: the app is theirs the moment they do, and they enter the
    // code from their phone.
    await clickOn(ctx, field, 0.3, 0.6);
    ctx.set(DECK_PL, "ctl", "you");
    ctx.cls(DECK_PL, "is-waiting", false);
    ctx.cls(".msv__field", "is-focus");
    await ctx.type(".msv__code", "482913", { cps: 12 });
    await ctx.wait(160);
    await clickOn(ctx, `${DECK_PL} .msv__btn`);
    ctx.cls(".msv__btn", "is-down");
    await ctx.wait(220);
    ctx.cls(".site.pp", "is-verifying", false);
    ctx.cls(".site.pp", "is-saved");
    await ctx.wait(500);

    // Then tells Claude, and Claude picks the deck back up.
    await frameNarrow(ctx, "dock", 900);
    await clickOn(ctx, `${DK} .req[data-req="verify"] .req__opt.is-first`, 0.3, 0.5);
    deckAsks(ctx, null);
    ctx.set(DECK_PL, "ctl", "agent");
    say(ctx, `${DK} [data-say="thanks"]`);
    await aim(ctx, pp(ctx), `.pp__thumb[data-s="3"] .pp__mini`, 0.6, 0.55);
    await ctx.wait(600);
    ctx.cls(".site.pp", "is-saved", false);
  },
};

// ---------------------------------------------------------------------------
// 4. Claude checks every slide on Alex's iPhone, by using the phone's screen.

const iphone: Chapter = {
  id: "iphone",
  ms: 10700,
  async run(ctx) {
    ctx.one(".wd").dataset["phone"] = "1";
    step(ctx, '[data-work="deck"]', "4");
    ctx.cls(".site.pp", "is-idle");
    // A narrow screen can't hold the Mac and the phone at once: it sees the Mac's tab and mirror
    // first, and moves to the handset during the swipes.
    await (narrow() ? frame(ctx, "win", 1100) : frame(ctx, "phone", 1300));
    // Alex watches it from the Mac too: the iPhone's own tab streams its screen.
    await clickTab(ctx, "iphone");
    occupy(ctx, "iphone", deckMark);
    await ctx.fly(YOU, ctx.at(".ow__side", 0.62, 0.9));
    ctx.cls('.th[data-th="phone"]', "is-on");
    await frameNarrow(ctx, "page", 900);
    await along(ctx, "phone");

    // Its touches: open PowerPoint, then swipe through the deck as a board member would.
    await touchAt(ctx, '.ios__app[data-app="ppt"]', 0.5, 0.42);
    ctx.cls(".atouch", "is-on");
    await ctx.wait(420);
    await agentTap(ctx, '.ios__app[data-app="ppt"]', 0.5, 0.42);
    iphoneScreen(ctx, "ppt");
    ppiTo(ctx, 1);
    await ctx.wait(1000);
    await agentSwipe(ctx, 2);
    if (narrow()) await frame(ctx, "phone", 1000);
    else await ctx.wait(1000);
    await agentSwipe(ctx, 3);
    await ctx.wait(700);
    // The Q4 plan is the deck's fourth slide until the churn slide goes in before it.
    await agentSwipe(ctx, 5, 4);
    await ctx.wait(700);

    // Done with the phone: back to the Home Screen, and the phone is Alex's again.
    ctx.cls(".atouch", "is-on", false);
    iphoneScreen(ctx, "ios");
    occupy(ctx, "iphone", null);
    ctx.cls(".site.pp", "is-idle", false);
    say(ctx, `${DK} [data-say="ready"]`);
    await ctx.wait(300);
  },
};

// ---------------------------------------------------------------------------
// 5. Sending needs Alex's OK. Alex answers from the phone, and adds a slide first.

const approve: Chapter = {
  id: "approve",
  ms: 13000,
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
    await ctx.wait(700);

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
    // Done: nobody is using PowerPoint now, so its bar has nothing to say.
    ctx.set(DECK_PL, "ctl", "done");
    ctx.cls(".site.pp", "is-idle");
    ctx.cls(TOUCH, "is-on", false);
    // The phone's thread finishes too: no spinner, nothing to stop.
    ctx.cls(`${PHONE_DECK} .ip__work`, "is-done");
    ctx.one(`${PHONE_DECK} .ip__workText`).textContent = "Done · sent from Gmail";
    ctx.set(`${PHONE_DECK} .ip__cmp`, "trail", "voice");
    await ctx.wait(1300);
  },
};

// ---------------------------------------------------------------------------
// 6. ChatGPT, outside Opensteer, needs Alex's Salesforce. Its request arrives in Opensteer as a task
// of its own; Alex allows it once, watches it read the dashboard, and the answer lands in ChatGPT.

const GPT = ".gpt";
const GPT_ROW = '.st[data-task="gpt"]';
const GPT_DK = '[data-dk="gpt"]';

const outside: Chapter = {
  id: "outside",
  ms: 20000,
  async run(ctx) {
    // Alex is in ChatGPT, with Opensteer connected to it; Opensteer rests on Alex's own report.
    selectTab(ctx, "crm");
    ctx.one(".wd").dataset["gpt"] = "1";
    await frame(ctx, "chat", 1300);
    await clickOn(ctx, ".gpt__input", 0.5, 0.5);
    ctx.cls(".gpt__in", "is-typing");
    await ctx.type(".gpt__in", "Pull Q3 from our Salesforce and draft the investor update.", {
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

    // The request crosses into Opensteer and lands as a task, started by ChatGPT and asking.
    await frame(ctx, "meet", 1100);
    ctx.cls('.th[data-th="gpt"]', "is-on");
    await ctx.beam(
      { from: ctx.at(".gpt__call", 0.96, 0.5), to: ctx.at(".ow__tasks", 0.1, 0.12), bend: -0.16 },
      { ms: 800 },
    );
    ctx.set(GPT_ROW, "show", "1");
    ctx.cls(GPT_ROW, "is-new");
    await ctx.wait(1300);

    // Alex opens it: the request, in the task's own conversation.
    await ctx.fly(YOU, ctx.at(`${GPT_ROW} .st__text`, 0.36, 0.3));
    ctx.cls(GPT_ROW, "is-hover");
    await ctx.wait(160);
    await ctx.click(YOU);
    ctx.cls(GPT_ROW, "is-hover", false);
    selectRow(ctx, "gpt");
    dock(ctx, "gpt");
    ctx.cls(GPT_DK, "is-asking");
    step(ctx, '[data-work="gpt"]', "1");
    await frame(ctx, "ask", 1100);
    await ctx.wait(1700);
    await clickOn(ctx, `${GPT_DK} .req__btns .is-main`);

    // Allowed once: ChatGPT opens its own tab of the dashboard and reads it, under its own pointer.
    ctx.cls(GPT_DK, "is-asking", false);
    setRow(ctx, "gpt", "work");
    step(ctx, '[data-work="gpt"]', "2");
    ctx.set(GPT, "at", "work");
    ctx.cls(YOU, "is-on", false);
    await frame(ctx, "work", 1100);
    ctx.set('.tb[data-tab="crm2"]', "show", "1");
    ctx.cls('.tb[data-tab="crm2"]', "is-new");
    occupy(ctx, "crm2", gptTile);
    selectTab(ctx, "crm2");
    step(ctx, '[data-work="gpt"]', "3");
    await aim(ctx, sf2(ctx), ".crm__kpis div:first-child", 0.5, 0.62);
    ctx.set(CRM2, "q", "read");
    await ctx.wait(600);
    for (const d of ["0", "1", "3"]) {
      await aim(ctx, sf2(ctx), `.crm__row[data-d="${d}"] .crm__amt`, 0.5, 0.6);
      ctx.cls(`${CRM2} .crm__row[data-d="${d}"]`, "is-read");
      await ctx.wait(160);
    }
    step(ctx, '[data-work="gpt"]', "4");
    ctx.cls(CRM2, "is-idle");
    occupy(ctx, "crm2", null);
    setRow(ctx, "gpt", "done");
    await ctx.wait(400);

    // What it read goes back to ChatGPT, and the answer is Alex's, in Alex's chat.
    await frame(ctx, narrow() ? "chat" : "meet", 1100);
    await ctx.beam(
      { from: ctx.at(GPT_ROW, 0.1, 0.5), to: ctx.at(".gpt__call", 0.96, 0.5), bend: 0.16 },
      { ms: 760 },
    );
    ctx.set(GPT, "at", "done");
    await ctx.wait(2600);
  },
};

// ---------------------------------------------------------------------------
// 7. Every agent, every model, every machine, in one place.

const together: Chapter = {
  id: "together",
  ms: 8000,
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
    await frame(ctx, "all", 1800);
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
    await frame(ctx, "allIn", 4200);
    await ctx.wait(1200);
  },
};

export const SCRIPT: Chapter[] = [handOff, build, takeOver, iphone, approve, outside, together];
