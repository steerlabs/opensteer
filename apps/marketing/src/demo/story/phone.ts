import opensteerIcon from "../icons/opensteer.png";
import { ic, mark, type StoryTask } from "./kit.js";
import type { TaskTone } from "./kit.js";

/**
 * Opensteer for iPhone at 393 x 852 points, from the native app: Home opens on New task, the
 * full width drawer holds the tasks, and a conversation carries its live place and request. The
 * same handset can also be an iPhone Screen an agent controls through a Mac: then it shows iOS and
 * the app the agent is using, with the agent's touches on the glass. Scenes build their phone
 * from these parts.
 */

export const status = `<div class="ip__status"><b>9:41</b><span>${ic("ui-signal")}${ic("ui-wifi")}${ic("ui-battery", "ip__batt")}</span></div>`;
export const phoneChrome = `${status}<span class="ip__island"></span><span class="ip__home"></span>`;
export const opensteerAppIcon = `<img class="ip__appIcon" src="${opensteerIcon}" width="96" height="96" alt="" />`;

const phoneComposer = (hint: string, trailing: "voice" | "stop" = "voice"): string =>
  `<div class="ip__cmp" data-trail="${trailing}"><span class="ip__round">${ic("ui-plus")}</span><span class="ip__cmpText"><span class="ip__typed"></span><span class="ip__hint">${hint}</span></span><span class="ip__trail ip__trail--voice">${ic("ui-waveform")}</span><span class="ip__trail ip__trail--send">${ic("ui-arrow-up")}</span><span class="ip__trail ip__trail--stop">${ic("ui-stop")}</span></div>`;

const phoneDock = (on: "home" | "tabs"): string =>
  `<div class="ip__dock"><span class="${on === "home" ? "is-on" : ""}">${ic("ui-home")}</span><span class="${on === "tabs" ? "is-on" : ""} ip__tabsBtn">${ic("ui-tabs")}<i class="ip__mark"></i></span></div>`;

export const homeScreen = `<section class="ip__scr" data-scr="home">
  <header class="ip__bar"><span class="ip__glass ip__side">${ic("ui-collapse")}</span></header>
  <h2 class="ip__ask">What do you want to get done?</h2>
  <div class="ip__bottom">${phoneComposer("Ask Opensteer to…")}${phoneDock("home")}</div>
</section>`;

/** The drawer's task list. Rows are the scene's own. */
export const drawerScreen = (
  rows: { task: StoryTask; state: string; show?: boolean }[],
  tabs = 6,
): string => `<section class="ip__scr ip__drawer" data-scr="drawer">
  <header class="ip__bar"><span class="ip__glass">${ic("ui-close")}</span></header>
  <div class="ip__dest">${ic("ui-tabs")}<b>Tabs</b><em>${tabs}</em></div>
  <div class="ip__dest">${ic("ui-agents")}<b>Connected agents</b><i class="ip__destDot"></i></div>
  <small class="ip__sec">Recent</small>
  <div class="ip__rows">
    ${rows
      .map(
        ({ task: t, state, show = true }) =>
          `<div class="ip__row" data-task="${t.id}" data-state="${state}" data-show="${show ? 1 : 0}">${mark(t.tone, t.glyph, "tm--ip")}<span><b>${t.title}</b><small class="ip__rowAsk">${t.ask ?? ""}</small></span><i class="ip__rowState"></i></div>`,
      )
      .join("")}
  </div>
  <small class="ip__sec ip__sec--done">Done <em>12</em></small>
  <small class="ip__sec ip__sec--done">Scheduled</small>
  <div class="ip__drawerFoot"><span class="ip__glass ip__me">A</span><span class="ip__glass ip__search">${ic("ui-search")}</span><span class="ip__new">${ic("ui-compose")}</span></div>
</section>`;

/** A task's conversation on the phone: its turns, its live place, and the request it is waiting on. */
export const threadScreen = (
  t: StoryTask,
  {
    body,
    ask,
  }: { body: string; ask?: { title: string; body: string; main?: string; other?: string } },
): string => `<section class="ip__scr" data-scr="${t.id}">
  <header class="ip__bar ip__bar--nav"><span class="ip__glass">${ic("ui-chevron-left")}</span><b>${t.title}</b><span class="ip__glass">${ic("ui-more")}</span></header>
  <div class="ip__tr">${body}</div>
  <div class="ip__bottom ip__bottom--thread">
    ${
      ask
        ? `<div class="ip__req">
      <div class="ip__reqHead">${ic("ui-shield")}<b>${ask.title}</b></div>
      <p>${ask.body}</p>
      <div class="ip__reqBtns"><span>${ask.other ?? "Reject"}</span><span class="is-main">${ask.main ?? "Allow once"}</span></div>
    </div>`
        : ""
    }
    ${phoneComposer("Reply…", "stop")}
  </div>
</section>`;

/** A live view of a page or app inside a phone conversation, scaled from its real size. */
export const liveView = (page: string, tag: string, cls = ""): string =>
  `<div class="ip__live${cls ? ` ${cls}` : ""}"><div class="ip__liveIn">${page}</div><span class="ip__liveTag">${tag}</span></div>`;

export const pushBanner = (title: string, body: string): string =>
  `<div class="ip__push"><span class="ip__pushIcon">${opensteerAppIcon}</span><span class="ip__pushText"><b>${title}</b><span>${body}</span></span><time>now</time></div>`;

// ---------------------------------------------------------------------------
// The iPhone as a screen an agent controls

export interface IosApp {
  id: string;
  name: string;
  /** The icon's face: inline SVG or a coloured tile. */
  icon: string;
}

/** iOS's Home Screen, with the apps the scene needs. */
export const iosHome = (
  apps: IosApp[],
  dockApps: IosApp[],
): string => `<section class="ip__scr ios" data-scr="ios">
  <div class="ios__grid">${apps.map((a) => `<span class="ios__app" data-app="${a.id}"><i>${a.icon}</i><small>${a.name}</small></span>`).join("")}</div>
  <div class="ios__dots"><i class="is-on"></i><i></i></div>
  <div class="ios__dock">${dockApps.map((a) => `<span class="ios__app" data-app="${a.id}" aria-label="${a.name}"><i>${a.icon}</i></span>`).join("")}</div>
</section>`;

/**
 * An agent's touch on the iPhone's glass, with its task's name, as Opensteer draws it on a phone
 * the agent controls. Its place is set relative to the screen, so each copy of the screen moves
 * with it.
 */
export const agentTouch = (tone: TaskTone, glyph: string, title: string): string =>
  `<span class="atouch atouch--${tone}"><i class="atouch__dot"></i><span class="atouch__name">${ic(glyph)}${title}</span></span>`;

/** The phone, titanium frame and all. Its screen is chosen by the scene's script. */
export const iphone = ({
  screens,
  scr = "home",
  push = "",
  over = "",
  cls = "",
}: {
  screens: string;
  scr?: string;
  push?: string;
  over?: string;
  cls?: string;
}): string => `<div class="ip${cls ? ` ${cls}` : ""}" data-scr="${scr}">
    <span class="ip__btn ip__btn--a"></span><span class="ip__btn ip__btn--b"></span><span class="ip__btn ip__btn--c"></span><span class="ip__btn ip__btn--p"></span>
    <div class="ip__glassFace"><div class="ip__screen">
      ${phoneChrome}
      <div class="ip__stack">${screens.replace(
        new RegExp(`<section class="([^"]*)" data-scr="${scr}"`),
        `<section class="$1 is-shown" data-scr="${scr}"`,
      )}</div>
      ${push}
      ${over}
    </div></div>
  </div>`;
