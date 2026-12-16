import type { Chapter } from "./story/engine.js";
import { brandIcon } from "./icons/brands.js";
import { ic, type StoryTask } from "./story/kit.js";
import { composer, threadDock, workLog } from "./story/mac.js";
import {
  agentClick,
  clickOn,
  dock,
  finish,
  say,
  selectRow,
  selectTab,
  setRow,
  step,
  YOU,
} from "./story/moves.js";
import { frame, isCompact, mountScene, windowStage } from "./story/scene.js";
import { aim } from "./story/sites.js";
import { benefits, benefitsAccount, benefitsFav } from "./scenes/benefits.js";
import { enterHand, identify, studio, workPage, workTab, workspace } from "./scenes/work.js";
import "./controls.css";

// ---------------------------------------------------------------------------
// Choose what an agent can use: an agent asks for a saved login, Maya allows it only this time,
// and the portal opens signed in.

const renewal: StoryTask = {
  id: "renewal",
  tone: "purple",
  glyph: "task-document",
  title: "Check benefits renewal",
  ask: "Sign in to benefits.bracken.internal",
};

/** The product's saved-login request, word for word, with its three answers. */
const signInCard = `<div class="req req--login" data-req="login">
  <div class="req__head">${ic("ui-key")}<b>Sign in to benefits.bracken.internal</b></div>
  <div class="login__why"><small>Agent’s reason</small>Check when the 2027 benefits renewal is due.</div>
  <p class="login__saved">Saved on ${studio}</p>
  <p class="login__as">Sign in as <b>${benefitsAccount}</b></p>
  <p class="login__fine">Let your agents sign in to benefits.bracken.internal as ${benefitsAccount}. Opensteer fills your saved login on benefits.bracken.internal, and in apps on your devices, like your phone, for Opensteer and connected agents you allow. It isn't handed to the agent, but an agent working in that page can read it, and a tricked agent could reveal it.</p>
  <div class="login__foot"><small>Expires in 14 minutes</small>
    <span class="login__btn">Not now</span><span class="login__btn login-once">Only this time</span><span class="login__btn login__btn--main">${ic("ui-key")}Allow</span></div>
</div>`;

const renewalDock = threadDock(renewal, {
  body: `<div class="msg">When is our benefits renewal due in our staff portal?</div>
    ${workLog(
      "renewal",
      [
        ["ui-globe", "Opened", "benefits.bracken.internal in Work"],
        ["ui-key", "Signed in", `as ${benefitsAccount}`],
        ["ui-file", "Read", "2027 health benefits"],
      ],
      { done: "Worked for 1m 05s", at: "1" },
    )}
    <p class="say" data-say="allowed"><span class="login__done">${ic("ui-key")}Allowed agents to sign in to benefits.bracken.internal as ${benefitsAccount}</span></p>
    <p class="say" data-say="due">Renewal plans are due <b>Dec 18</b>. New coverage starts Feb 1, 2027.</p>`,
  foot: `${signInCard}${composer({
    hint: "Reply to Check benefits renewal…",
    model: "Opus 5.5",
    provider: `<span class="labmark labmark--claude">${brandIcon("claude")}</span>`,
    computer: studio,
    send: "stop",
    cls: "cmp--attached",
  })}`,
});

const permissions = (): string =>
  windowStage(
    workspace({
      tasks: [{ task: renewal, state: "ask" }],
      tabs: [workTab("benefits", benefitsFav, "Bracken Benefits · Sign in")],
      place: "benefits",
      places: workPage(
        "benefits",
        "benefits.bracken.internal",
        "/login",
        benefitsFav,
        benefits(renewal),
      ),
      docks: renewalDock,
    }),
  );

// The request, whole; then the page it opens.
const CARD = { x: 960, y: 449, w: 480, h: 451 };
const CARD_PHONE = { x: 956, y: 437, w: 488, h: 388 };
const PAGE = { x: 236, y: 6, w: 600, h: 564 };

const grant: Chapter = {
  id: "grant",
  async run(ctx) {
    selectTab(ctx, "benefits");
    dock(ctx, renewal.id);
    selectRow(ctx, renewal.id);
    identify(ctx, "benefits", renewal, true);
    ctx.cls(`[data-dk="${renewal.id}"]`, "is-asking");
    await frame(ctx, CARD, CARD_PHONE);
    if (ctx.poster && isCompact(ctx)) return;
    await ctx.wait(2300);
    await enterHand(ctx, ".req--login", 0.35, 1.05);
    await clickOn(ctx, ".login-once");
    ctx.cls(YOU, "is-on", false);
    ctx.cls(`[data-dk="${renewal.id}"]`, "is-asking", false);
    say(ctx, '[data-say="allowed"]');
    setRow(ctx, renewal.id, "work");
    identify(ctx, "benefits", renewal);
    await ctx.wait(1300);

    // Opensteer fills the login; the agent signs in.
    await frame(ctx, PAGE, PAGE, 700);
    ctx.one(".benefits-email").textContent = benefitsAccount;
    ctx.one(".benefits-secret").textContent = "••••••••••••";
    await ctx.wait(500);
    const portal = ctx.all(".benefits-page");
    await aim(ctx, portal, ".benefits-sign-in");
    await agentClick(ctx, portal);
    step(ctx, '[data-work="renewal"]', "2", "3");
    ctx.one(".benefits-login").hidden = true;
    ctx.one(".benefits-signed").hidden = false;
    await aim(ctx, portal, ".benefits-date b", 0.3, 0.6);
    await ctx.wait(1200);
    say(ctx, '[data-say="due"]');
    finish(ctx, renewal.id);
    await frame(ctx, CARD, CARD_PHONE, 800);
    await ctx.wait(2600);
  },
};

export function mountControls(el: HTMLElement): void {
  mountScene(el, {
    label:
      "In Opensteer, the task Check benefits renewal asks to sign in to benefits.bracken.internal with the login saved on Studio Mac. Maya chooses Only this time; Opensteer fills the login, the agent signs in, and finds that renewal plans are due Dec 18.",
    width: 1440,
    height: 900,
    render: permissions,
    chapters: [grant],
  });
}
