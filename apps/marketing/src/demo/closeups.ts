import type { Chapter } from "./story/engine.js";
import { favicon, ic, profile, type StoryTask } from "./story/kit.js";
import { composer, questionCard, sidebar, threadDock, workLog } from "./story/mac.js";
import { clickOn, hover, say, setRow, YOU } from "./story/moves.js";
import { frame, isCompact, mountScene, windowStage } from "./story/scene.js";
import { brandIcon } from "./icons/brands.js";
import opensteerIcon from "./icons/opensteer-mac.png";
import { enterHand } from "./scenes/work.js";
import "./closeups.css";

// ---------------------------------------------------------------------------
// Know what needs you: Maya is on a team call while agents work. A notification comes in: Claude
// needs her answer on a $48,200 freight bill. She clicks it, Opensteer opens straight to the question
// with every other task still running beside it, and she makes the call only she should.

/** The menu bar mark, drawn as desktop main draws its template image: a disc, and a dot cut
 * clear of it when something needs the person. */
const osGlyph = `<svg class="ny__glyph" viewBox="0 0 16 16" aria-hidden="true">
  <defs><mask id="ny-gap"><rect width="16" height="16" fill="#fff"/><circle class="ny__gap" cx="12.8" cy="12.8" r="3.52" fill="#000"/></mask></defs>
  <circle cx="8" cy="8" r="5.76" fill="currentColor" mask="url(#ny-gap)"/><circle class="ny__dot" cx="12.8" cy="12.8" r="2.4" fill="currentColor"/>
</svg>`;
const tile = (name: string, cls = ""): string =>
  `<div class="zm__tile${cls ? ` ${cls}` : ""}"><span>${ic("ui-mic-off")}${name}</span></div>`;

const teamCall = `<div class="zm">
  <div class="zm__bar"><span class="nm__lights"><i></i><i></i><i></i></span><span class="zm__lock">${brandIcon("zoom")}</span><b>Zoom Meeting</b><span class="zm__view">View</span></div>
  <div class="zm__grid">
    ${tile("Priya Raman", "is-talking")}${tile("Dan Okafor")}${tile("Lena Fischer")}${tile("Maya Chen", "is-you")}
  </div>
  <div class="zm__tools">
    <span>${ic("ui-mic")}Mute</span><span>${ic("ui-video")}Stop Video</span><span>${ic("ui-users")}<i>4</i>Participants</span><span>${ic("ui-message")}Chat</span><span class="zm__share">${ic("ui-screen-share")}Share</span><span>${ic("ui-smile")}React</span><span class="zm__leave">Leave</span>
  </div>
</div>`;

/** A macOS notification banner; pointing at it shows its close button, as on a Mac. */
const banner = `<div class="ny__note">
  <span class="ny__x">${ic("ui-close")}</span>
  <img src="${opensteerIcon}" width="40" height="40" alt="" />
  <div><b>Pay vendor bills</b><p>Pay the $48,200 freight invoice?</p></div>
  <small>now</small>
</div>`;

const bills: StoryTask = {
  id: "bills",
  tone: "amber",
  glyph: "task-receipt",
  title: "Pay vendor bills",
  ask: "Pay the $48,200 freight invoice?",
};
const chase: StoryTask = {
  id: "chase",
  tone: "sky",
  glyph: "task-document",
  title: "Chase late invoices",
};
const close: StoryTask = {
  id: "close",
  tone: "green",
  glyph: "task-chart",
  title: "Close September books",
};
const renewals: StoryTask = {
  id: "renewals",
  tone: "purple",
  glyph: "task-document",
  title: "Review vendor renewals",
};

/** The task's conversation, as the dock draws it: what Maya asked, what the agent found, and its
 * question over the composer, which takes a typed answer instead. */
const billsDock = threadDock(bills, {
  cls: "is-shown is-asking",
  body: `<div class="msg">Pay this month’s vendor bills. Ask me before anything over $10k.</div>
    ${workLog(bills.id, [], { done: "Worked for 3m 12s" }).replace('class="work"', 'class="work is-done"')}
    <p class="say">September’s freight bill is <b>$48,200</b>, twice August’s. The same 31 deliveries appear on two invoices.</p>
    <div class="msg msg--later" data-say="answer">Don’t pay yet</div>
    <p class="say" data-say="held">Holding it. I’ll flag the duplicate deliveries in the carrier portal and follow up.</p>`,
  foot: `${questionCard(
    "bills",
    "Pay the $48,200 freight invoice?",
    "Carrier portal · Invoice #2018 · Due Oct 10",
    [
      ["Pay it now", "Pays the carrier $48,200 today"],
      ["Don’t pay yet", "Check the duplicate deliveries first"],
    ],
  )}${composer({ hint: "Type your own answer…", computer: "Studio Mac", send: "stop", cls: "cmp--attached" })}`,
});

/** Opensteer, opened from the notification straight to the question, the other work still going. */
const appWindow = `<div class="nyw">
  ${sidebar({
    me: "Maya",
    tasks: [
      { task: bills, state: "ask" },
      ...[chase, close, renewals].map((task) => ({ task, state: "work" })),
    ],
    tabs: [
      { id: "freight", icon: favicon("dispatch") + profile("W", "w"), title: "Carrier portal" },
      { id: "invoices", icon: favicon("ledger") + profile("W", "w"), title: "Vendor invoices" },
    ],
  })}
  <main class="nyw__main">${billsDock}</main>
</div>`;

const needsYou = (): string =>
  windowStage(`<div class="ny">
  <div class="ny__wall"></div>
  <div class="ny__call">${teamCall}</div>
  <div class="ny__bar">
    <span class="ny__menus"><span>View</span><span>Meeting</span><span>Window</span><span>Help</span></span>
    <span class="ny__extras">
      <span class="ny__item ny__os">${osGlyph}</span>
      <span class="ny__item">${ic("ui-battery", "ny__battery")}</span>
      <span class="ny__item">${ic("ui-wifi")}</span>
      <span class="ny__item">${ic("ui-sliders", "ny__cc")}</span>
      <span class="ny__clock">Wed 9:41 AM</span>
    </span>
  </div>
  ${banner}
  ${appWindow}
</div>`);

const W = 680;
const H = 640;
const whole = { x: 0, y: 0, w: W, h: H };
/** On a phone: the top right corner, where the notification lands, then the open question. */
const corner = { x: 250, y: 0, w: 430, h: 342 };
const question = { x: 222, y: 187, w: 438, h: 348 };

const notice: Chapter = {
  id: "needs-you",
  async run(ctx) {
    const ny = ".ny";
    await frame(ctx, whole, corner);
    ctx.cls('.nyw .st[data-task="bills"]', "is-on");
    await enterHand(ctx, ".zm__tile.is-you", 0.62, 0.7);
    await ctx.wait(900);

    // Mid-call, the question arrives as a notification.
    ctx.cls(ny, "is-attn");
    ctx.cls(ny, "is-note");
    if (ctx.poster && isCompact(ctx)) return;
    await ctx.wait(1700);

    // Maya clicks it, and Opensteer opens straight to the question.
    await hover(ctx, ".ny__note", 0.5, 0.5);
    ctx.cls(".ny__note", "is-hover");
    await ctx.wait(450);
    await clickOn(ctx, ".ny__note", 0.5, 0.5);
    ctx.cls(ny, "is-note", false);
    ctx.cls(ny, "is-app");
    if (isCompact(ctx)) await frame(ctx, whole, question, 900);
    await ctx.wait(2300);
    await hover(ctx, '.nyw .req__opt[data-opt="1"]', 0.6, 0.5);
    await ctx.wait(700);
    await clickOn(ctx, '.nyw .req__opt[data-opt="2"]', 0.35, 0.5);
    ctx.cls(".nyw .dk", "is-asking", false);
    ctx.cls(ny, "is-attn", false);
    say(ctx, '.nyw [data-say="answer"]');
    ctx.one(".nyw .cmp__hint").textContent = "Reply to Pay vendor bills…";
    setRow(ctx, bills.id, "work");
    await ctx.wait(900);
    say(ctx, '.nyw [data-say="held"]');
    await ctx.wait(300);
    ctx.cls(YOU, "is-on", false);
    await ctx.wait(2600);
  },
};

export function mountStream(el: HTMLElement): void {
  mountScene(el, {
    label:
      "Maya is on a team call when a notification arrives: Claude asks whether to pay a $48,200 freight invoice, twice August’s. She clicks it, Opensteer opens straight to the question while her other tasks keep running, and she tells Claude not to pay yet.",
    width: W,
    height: H,
    render: needsYou,
    chapters: [notice],
  });
}
