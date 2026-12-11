import { brandIcon, type BrandIcon } from "./icons/brands.js";
import type { Chapter, Ctx } from "./story/engine.js";
import { calendarFav, favicon, mailFav, slackFav, type StoryTask } from "./story/kit.js";
import { composer, questionCard, threadDock, webPlace, workLog } from "./story/mac.js";
import {
  agentClick,
  bg,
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
import { analyticsPage, calendarPage, gmailPage, slackPage } from "./scenes/launch-pages.js";
import { enterHand, identify, workTab, workspace } from "./scenes/work.js";
import "./handoff.css";

/**
 * Launch day: four tasks, each with its own model, each working in its own tab. The Tasks list is
 * where the person sees all of them; opening a task shows its tab with the agent's pointer in it,
 * and its conversation names the model. One task asks a question only the person can answer.
 */

interface Job {
  task: StoryTask;
  tab: string;
  host: string;
  fav: string;
  tabTitle: string;
  page: (t: StoryTask) => string;
  model: string;
  effort: string;
  lab: BrandIcon;
  prompt: string;
  steps: [string, string, string][];
}

const replies: Job = {
  task: { id: "replies", tone: "sky", glyph: "task-inbox", title: "Draft partner replies" },
  tab: "gmail",
  host: "mail.google.com",
  fav: mailFav,
  tabTitle: "Inbox (46) · Gmail",
  page: gmailPage,
  model: "Qwen 3",
  effort: "Ollama",
  lab: "qwen",
  prompt: "Draft a reply to every partner who wrote about the launch.",
  steps: [
    ["ui-mail", "Read", "46 partner emails"],
    ["ui-pencil", "Drafted", "replies in your voice"],
  ],
};

const press: Job = {
  task: {
    id: "press",
    tone: "purple",
    glyph: "task-document",
    title: "Book press calls",
    ask: "Move the TechCrunch call to 2 PM?",
  },
  tab: "calendar",
  host: "calendar.google.com",
  fav: calendarFav,
  tabTitle: "Google Calendar",
  page: calendarPage,
  model: "Gemini",
  effort: "High",
  lab: "gemini",
  prompt: "Book the press calls for launch week.",
  steps: [
    ["ui-mail", "Read", "3 press requests in Gmail"],
    ["ui-check", "Booked", "The Verge and Wired"],
  ],
};

const signups: Job = {
  task: { id: "signups", tone: "green", glyph: "task-chart", title: "Trace launch signups" },
  tab: "analytics",
  host: "analytics.google.com",
  fav: favicon("analytics"),
  tabTitle: "Traffic acquisition · Analytics",
  page: analyticsPage,
  model: "Claude Opus 5.5",
  effort: "High",
  lab: "claude",
  prompt: "Where did today’s sign-ups come from?",
  steps: [
    ["ui-globe", "Opened", "Traffic acquisition"],
    ["ui-chart-column", "Read", "3,140 sign-ups by source"],
  ],
};

const updates: Job = {
  task: { id: "updates", tone: "magenta", glyph: "task-rocket", title: "Post the launch update" },
  tab: "slack",
  host: "app.slack.com",
  fav: slackFav,
  tabTitle: "#launch · Slack",
  page: slackPage,
  model: "GPT-6.2 Sol",
  effort: "Medium",
  lab: "openai",
  prompt: "Post a launch update in #launch with today’s numbers.",
  steps: [
    ["ui-globe", "Opened", "#launch in Slack"],
    ["ui-pencil", "Wrote", "the update"],
  ],
};

const JOBS = [replies, press, signups, updates];

const labmark = (name: BrandIcon): string =>
  `<span class="labmark${name === "claude" ? " labmark--claude" : ""}">${brandIcon(name)}</span>`;

const SAYS: Record<string, string> = {
  replies: "46 replies are in Drafts, ready for you to send.",
  signups: "Product Hunt brought 41% of today’s 3,140 sign-ups. Google search is next at 24%.",
  updates: "Posted the update in #launch.",
  press: "Moved the TechCrunch call to 2 PM and sent Sarah the new time.",
};

const jobDock = (j: Job): string =>
  threadDock(j.task, {
    body: `<div class="msg">${j.prompt}</div>
      ${workLog(j.task.id, j.steps, { done: "Worked for 4m", at: "1 2" })}
      <p class="say" data-say="${j.task.id}">${SAYS[j.task.id]}</p>`,
    foot: `${
      j === press
        ? questionCard(
            "press",
            "Move the TechCrunch call to 2 PM?",
            "It clashes with the launch go/no-go at 11 AM. Sarah at TechCrunch is free at 2 PM.",
            [
              ["Move it to 2 PM", "Sends Sarah the new time"],
              ["Keep it at 11 AM", "You’ll miss the go/no-go"],
            ],
          )
        : ""
    }${composer({
      // While a question waits, the composer takes a typed answer instead, as in the app.
      hint: j === press ? "Type your own answer…" : `Reply to ${j.task.title}…`,
      model: j.model,
      effort: j.effort,
      provider: labmark(j.lab),
      computer: "Studio Mac",
      send: "stop",
      cls: "cmp--attached",
    })}`,
  });

function render(): string {
  return windowStage(
    workspace({
      tasks: JOBS.map(({ task }) => ({ task, state: "work" })),
      tabs: JOBS.map((j) => workTab(j.tab, j.fav, j.tabTitle)),
      place: replies.tab,
      places: JOBS.map((j) =>
        webPlace(j.tab, {
          host: j.host,
          profile: "Work",
          fav: j.fav,
          page: j.page(j.task),
          on: j === replies,
        }),
      ).join(""),
      docks: JOBS.map(jobDock).join(""),
    }),
  );
}

const pageOf = (ctx: Ctx, j: Job): HTMLElement[] => ctx.all(`[data-pl="${j.tab}"] .site`);

/** Opens a task as the product does: its tab in the middle, its conversation in the dock. */
function open(ctx: Ctx, j: Job): void {
  selectRow(ctx, j.task.id);
  selectTab(ctx, j.tab);
  dock(ctx, j.task.id);
}

// The whole window, and on a phone the Tasks list with the open page's first inches.
const ALL = { x: -20, y: -16, w: 1480, h: 932 };
const LIST = { x: -6, y: 30, w: 610, h: 640 };
// The question beside the week it is about; on a phone, the question card alone at a readable size,
// cut to the phone stage's shape so no strip of the page beside it shows.
const ASK = { x: 281, y: 290, w: 1159, h: 610 };
const ASK_PHONE = { x: 1040, y: 566, w: 404, h: 330 };

const day: Chapter = {
  id: "launch-day",
  ms: 17500,
  async run(ctx) {
    for (const j of JOBS) identify(ctx, j.tab, j.task);
    open(ctx, replies);
    await frame(ctx, ALL, LIST);

    // Qwen writes a reply in Gmail.
    const mail = pageOf(ctx, replies);
    await aim(ctx, mail, ".lg__text", 0.04, 0.3);
    await ctx.type(
      '[data-pl="gmail"] .lg__typed',
      "Thursday works for us. I’ll send our announcement draft by noon.",
      { cps: 58 },
    );
    ctx.cls('[data-pl="gmail"] .lg', "is-saved");
    ctx.one('[data-pl="gmail"] .lg__drafts').textContent = "12";
    await ctx.wait(500);

    // The person opens Trace launch signups: Claude is reading the report.
    await enterHand(ctx, '.st[data-task="signups"]', 0.7, 2.2);
    await clickOn(ctx, '.st[data-task="signups"]', 0.4);
    open(ctx, signups);
    finish(ctx, replies.task.id);
    identify(ctx, replies.tab, replies.task);
    const ga = pageOf(ctx, signups);
    for (const row of [0, 1]) {
      await aim(ctx, ga, `.la__table tr[data-row="${row}"]`, 0.3, 0.5);
      ctx.cls(`.la__table tr[data-row="${row}"]`, "is-read");
      await ctx.wait(420);
    }
    say(ctx, '[data-say="signups"]');
    await ctx.wait(650);

    // Then Post the launch update: GPT is writing in Slack.
    await clickOn(ctx, '.st[data-task="updates"]', 0.4);
    open(ctx, updates);
    const slack = pageOf(ctx, updates);
    await aim(ctx, slack, ".ls__box p", 0.05, 0.5);
    bg(async () => {
      await ctx.wait(500);
      finish(ctx, signups.task.id);
    });
    await ctx.type(
      '[data-pl="slack"] .ls__typed',
      "We’re live: 3,140 sign-ups so far, 41% from Product Hunt.",
      {
        cps: 60,
      },
    );

    // Book press calls needs an answer: its row turns amber and its tab carries the mark.
    setRow(ctx, press.task.id, "ask");
    identify(ctx, press.tab, press.task, true);
    ctx.cls(`[data-dk="${press.task.id}"]`, "is-asking");
    await ctx.wait(900);
    await clickOn(ctx, '.st[data-task="press"]', 0.4);
    open(ctx, press);
    ctx.cls(YOU, "is-on", false);
    await frame(ctx, ASK, ASK_PHONE, 700);
    ctx.cls(YOU, "is-on");
    await ctx.wait(1500);
    await clickOn(ctx, '[data-dk="press"] .req__opt[data-opt="1"]', 0.3);
    ctx.cls(YOU, "is-on", false);
    ctx.cls(`[data-dk="${press.task.id}"]`, "is-asking", false);
    ctx.one(`[data-dk="${press.task.id}"] .cmp__hint`).textContent =
      `Reply to ${press.task.title}…`;
    setRow(ctx, press.task.id, "work");
    identify(ctx, press.tab, press.task);

    // Gemini moves the call, and every task is done or on its way.
    const cal = pageOf(ctx, press);
    await aim(ctx, cal, ".lc__press", 0.4, 0.5);
    await agentClick(ctx, cal);
    ctx.cls('[data-pl="calendar"] .lc', "is-moved");
    await ctx.wait(650);
    step(ctx, '[data-work="press"]', "3");
    say(ctx, '[data-say="press"]');
    finish(ctx, press.task.id);
    finish(ctx, updates.task.id);
    ctx.one('[data-pl="slack"] .ls__posted').textContent = ctx.one(
      '[data-pl="slack"] .ls__typed',
    ).textContent;
    ctx.cls('[data-pl="slack"] .ls', "is-posted");
    await ctx.wait(900);
    if (!isCompact(ctx)) await frame(ctx, ALL, LIST, 800);
    await ctx.wait(2600);
  },
};

export function mountHandoff(el: HTMLElement): void {
  mountScene(el, {
    label:
      "Opensteer on Maya’s Mac on launch day. Four tasks run at once: Qwen drafts partner replies in Gmail, Claude traces sign-ups in Google Analytics, GPT posts the update in Slack, and Gemini books press calls in Google Calendar. Gemini asks whether to move the TechCrunch call to 2 PM; Maya answers and Gemini moves it.",
    width: 1440,
    height: 900,
    render,
    chapters: [day],
  });
}
