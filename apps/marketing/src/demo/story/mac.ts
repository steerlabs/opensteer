import { brandIcon } from "../icons/brands.js";
import { ic, mark, type StoryTask } from "./kit.js";

/**
 * Opensteer's desktop window at its real 1440 x 900 size, drawn from the product's measured shell:
 * the sidebar with Tasks over Tabs, one place in the middle sheet, and the conversation dock.
 * Every scene builds its own window from these parts, so each one can show its own work.
 */

// ---------------------------------------------------------------------------
// Sidebar

export const taskRow = (t: StoryTask, state: string, show = true): string =>
  `<div class="st" data-task="${t.id}" data-state="${state}" data-show="${show ? 1 : 0}"><div class="st__in">
    ${t.from ? mark("agent", t.glyph) : mark(t.tone, t.glyph)}
    <span class="st__text"><b>${t.title}</b>${t.from ? `<small class="st__from">started by ${t.from}</small>` : ""}<small class="st__ask">${t.ask ?? ""}</small></span>
    <span class="ts"></span>
  </div></div>`;

export interface TabSpec {
  id: string;
  /** The favicon or app icon, and any profile marker over it. */
  icon: string;
  title: string;
  on?: boolean;
  show?: boolean;
}

const tabRow = ({ id, icon, title, on = false, show = true }: TabSpec): string =>
  `<div class="tb${on ? " is-on" : ""}" data-tab="${id}" data-show="${show ? 1 : 0}"><div class="tb__in">
    <span class="tb__icon">${icon}</span><span class="tb__t">${title}</span>
    <span class="tb__occ"><i class="tb__bang">!</i></span>
  </div></div>`;

interface SidebarSpec {
  tasks: { task: StoryTask; state: string; show?: boolean }[];
  tabs: TabSpec[];
  me?: string;
}

export const sidebar = ({
  tasks,
  tabs,
  me = "Alex",
}: SidebarSpec): string => `<aside class="ow__side">
  <header class="ow__head">
    <span class="ow__lights"><i></i><i></i><i></i></span>
    <span class="ow__headIcons">
      <span class="ow__btn">${ic("ui-agents")}</span>
      <span class="ow__btn">${ic("ui-waveform")}</span>
      <span class="ow__btn">${ic("ui-search")}</span>
      <span class="ow__btn">${ic("ui-collapse")}</span>
    </span>
  </header>
  <div class="ow__taskHead">
    <span>Tasks</span>
    <span class="ow__filter"><b class="ow__filterName">Active</b>${ic("ui-chevron-down")}</span><span class="ow__btn ow__newTask">${ic("ui-plus")}</span>
  </div>
  <div class="ow__tasks">
    ${tasks.map(({ task, state, show }) => taskRow(task, state, show ?? true)).join("")}
  </div>
  <section class="ow__tabs">
    <div class="ow__tabsHead"><span>Tabs</span><span class="ow__btn">${ic("ui-sliders")}</span></div>
    <div class="tb tb--new"><div class="tb__in"><span class="tb__icon">${ic("ui-plus")}</span><span class="tb__t">New tab</span></div></div>
    ${tabs.map(tabRow).join("")}
  </section>
  <footer class="ow__foot"><span class="ow__me"><i>${me[0]}</i>${me}</span><span class="ow__btn">${ic("ui-settings")}</span></footer>
</aside>`;

// ---------------------------------------------------------------------------
// Places: a web page in a Chrome profile, or a Mac app streamed from a computer

/** Browser controls for the embedded page and the separate browser window. */
export const browserNav = (): string =>
  `<span class="pb__nav"><span class="ow__btn" title="Back">${ic("ui-arrow-left")}</span><span class="ow__btn is-off" title="Forward">${ic("ui-arrow-right")}</span><span class="ow__btn" title="Reload">${ic("ui-reload")}</span></span>`;

/** Chrome's own address bar and profile button, for a page open in Chrome rather than Opensteer. */
export const chromeAddress = (host: string, path: string, cls = ""): string =>
  `<span class="pb__addr pb__addr--chrome${cls ? ` ${cls}` : ""}"><span class="pb__info" title="Site information">${ic("ui-sliders")}</span><span class="pb__host">${host}<em>${path}</em></span><span class="pb__bookmark" title="Bookmark">${ic("ui-star")}</span></span>`;

export const chromeProfile = (initial = "A"): string =>
  `<span class="pb__who pb__who--chrome" title="Chrome profile"><i>${initial}</i></span>`;

/**
 * Opensteer's own browser bar, as the product draws it: the profile the tab is signed in with
 * sits at the start of the address, then the site's mark and its host.
 */
const browserBar = (host: string, profileName: string, fav: string): string =>
  `<div class="pb pb--browser">
    ${browserNav()}
    <span class="pb__addr"><span class="pb__who pb__who--${profileName[0]!.toLowerCase()}" title="Browser profile"><i>${profileName[0]}</i>${profileName}</span><span class="pb__favicon">${fav}</span><span class="pb__host">${host}</span></span>
    <span class="ow__btn" title="More">${ic("ui-more")}</span>
    <span class="ow__btn pb__panel">${ic("ui-panel")}</span>
  </div>`;

export const webPlace = (
  id: string,
  {
    host,
    profile: who,
    fav,
    page,
    on = false,
  }: { host: string; path?: string; profile: string; fav: string; page: string; on?: boolean },
): string =>
  `<div class="pl${on ? " is-shown" : ""}" data-pl="${id}">${browserBar(host, who, fav)}<div class="pl__stage">${page}</div></div>`;

/**
 * The bar under an app an agent is using: who is using it and where. There is no button to take
 * it over; the person simply clicks into the app, and the bar says it is theirs. The agent waits for
 * them; their answer in the conversation is what sends it on.
 */
export const watchBar = (app: string, computer: string, who = "The agent in this task"): string =>
  `<div class="pl__watch">
    <span class="pl__say pl__say--agent"><i class="pl__dot"></i>${who} is using ${app} on ${computer}. You are watching it.</span>
  </div>`;

export const appPlace = (
  id: string,
  {
    icon,
    name,
    computer,
    page,
    watch = "",
    on = false,
    cls = "",
  }: {
    icon: string;
    name: string;
    computer: string;
    page: string;
    watch?: string;
    on?: boolean;
    cls?: string;
  },
): string =>
  `<div class="pl pl--app${on ? " is-shown" : ""}" data-pl="${id}" data-ctl="agent">
    <div class="pb pb--app"><span class="pb__app">${icon}</span><b>${name}</b><span class="pb__on">·</span><span class="pb__on">${computer}</span><span class="pb__stop">Stop</span><span class="ow__btn pb__panel">${ic("ui-panel")}</span></div>
    <div class="pl__stage pl__stage--app${cls ? ` ${cls}` : ""}">${page}</div>
    ${watch}
  </div>`;

// ---------------------------------------------------------------------------
// The dock: New task, conversations, requests

interface ComposerSpec {
  hint: string;
  model?: string;
  effort?: string;
  /** The provider's mark, from the shared sprite. */
  provider?: string;
  computer?: string;
  send?: "send" | "stop";
  cls?: string;
  chip?: string;
}

export const composer = ({
  hint,
  model = "Opus 5.5",
  effort = "High",
  provider = brandIcon("claude"),
  computer = "Mac mini",
  send = "send",
  cls = "",
  chip = "",
}: ComposerSpec): string =>
  `<div class="cmp${cls ? ` ${cls}` : ""}" data-send="${send}">
    ${chip}
    <div class="cmp__edit"><span class="cmp__text"></span><span class="cmp__hint">${hint}</span></div>
    <div class="cmp__foot">
      <span class="ow__btn">${ic("ui-plus")}</span>
      <span class="cmp__chip cmp__model"><span class="cmp__prov">${provider}</span><b class="cmp__modelName">${model}</b><em class="cmp__effort">${effort}</em></span>
      <span class="cmp__chip cmp__computer">${ic("ui-desktop")}<b class="cmp__computerName">${computer}</b>${ic("ui-chevron-down", "ic--chev")}</span>
      <span class="cmp__go cmp__go--send">${ic("ui-arrow-up")}</span>
      <span class="cmp__go cmp__go--stop">${ic("ui-stop")}</span>
    </div>
  </div>`;

export const contextChip = (icon: string, title: string, where: string): string =>
  `<div class="cmp__ctx">${icon}<b>${title}</b><span>${where}</span></div>`;

/** One model in the composer's model menu: its lab's mark, its name, and whose plan pays for it. */
interface ModelChoice {
  id: string;
  mark: string;
  name: string;
  via: string;
  on?: boolean;
}

export const modelMenu = (models: ModelChoice[]): string => `<div class="pop pop--model">
  <small>Model</small>
  ${models
    .map(
      (m) =>
        `<div class="pop__row${m.on ? " is-on" : ""}" data-model="${m.id}">${ic("ui-check", "pop__check")}<span class="pop__mark">${m.mark}</span><span><b>${m.name}</b><small>${m.via}</small></span></div>`,
    )
    .join("")}
  <div class="pop__row pop__row--add">${ic("ui-plus")}<span><b>Add any model</b><small>API key, gateway or local server</small></span></div>
</div>`;

/** The New task page of the dock, with the menus its composer opens. */
export const newTaskDock = (opts: {
  chip?: string;
  menus?: string;
  composer?: Partial<ComposerSpec>;
}): string =>
  `<div class="dk" data-dk="new">
  <header class="dk__head">${mark("neutral", "task-document", "tm--lg")}<b>New task</b>${ic("ui-chevron-down", "ic--chev")}</header>
  <div class="dk__new">
    <h3>What do you want<br />to get done?</h3>
    ${composer({ hint: "Ask Opensteer to…", chip: opts.chip ?? "", cls: "cmp--new", ...opts.composer })}
    ${opts.menus ?? ""}
  </div>
</div>`;

/** A task's conversation in the dock. Its body and foot are the scene's own. */
export const threadDock = (
  t: StoryTask,
  { body, foot, cls = "" }: { body: string; foot: string; cls?: string },
): string => `<div class="dk${cls ? ` ${cls}` : ""}" data-dk="${t.id}">
  <header class="dk__head">${mark(t.tone, t.glyph, "tm--lg")}<b>${t.title}</b>${ic("ui-chevron-down", "ic--chev")}<i class="dk__dot"></i></header>
  <div class="dk__body"><div class="tr">${body}</div></div>
  <div class="dk__foot">${foot}</div>
</div>`;

/** The steps a task's agent has taken, each revealed by the script in turn. */
export const workLog = (
  id: string,
  lines: [string, string, string][],
  { done = "Worked for 2m 10s", at = "" }: { done?: string; at?: string } = {},
): string =>
  `<div class="work" data-work="${id}" data-at="${at}">
    <div class="work__head"><span class="work__on">Working</span><span class="work__done">${done}</span>${ic("ui-chevron-down", "ic--chev")}</div>
    ${lines.map(([glyph, verb, what], i) => `<div class="work__line" data-w="${i + 1}">${ic(glyph)}<b>${verb}</b><span>${what}</span></div>`).join("")}
  </div>`;

/** A request the agent needs answered, with its two choices. */
export const askCard = (
  id: string,
  title: string,
  body: string,
  main = "Allow once",
  other = "Reject",
): string =>
  `<div class="req" data-req="${id}">
    <div class="req__head">${ic("ui-shield")}<b>${title}</b></div>
    <p>${body}</p>
    <div class="req__opt is-first"><i>1</i>${main}</div>
    <div class="req__opt"><i>2</i>${other}</div>
  </div>`;

/** A question the agent asks, as the product draws it: numbered answers, each with what it means. */
export const questionCard = (
  id: string,
  title: string,
  body: string,
  options: [string, string][],
): string =>
  `<div class="req req--q" data-req="${id}">
    <div class="req__head"><i class="req__qmark">?</i><b>${title}</b></div>
    <p>${body}</p>
    ${options.map(([label, sub], i) => `<div class="req__opt" data-opt="${i + 1}"><i>${i + 1}</i><span><b>${label}</b><small>${sub}</small></span></div>`).join("")}
    <span class="req__dismiss">Dismiss</span>
  </div>`;

/**
 * An outside agent's task: started from its own app, it shows the steps it takes through Opensteer
 * and its request to use something of the person's, answered here. `page` names exactly what it
 * wants to open; without one, the card says where.
 */
export const outsideDock = ({
  id,
  name,
  agentMark,
  title = name,
  ask,
  where,
  page = "",
  says,
  steps,
  calls = false,
}: {
  id: string;
  name: string;
  agentMark: string;
  title?: string;
  ask: string;
  where: string;
  page?: string;
  says: string;
  steps: [string, string, string?][];
  /** A script it wants to run: the card offers to show exactly what it will run. */
  calls?: boolean;
}): string => `<div class="dk dk--ext" data-dk="${id}">
  <header class="dk__head"><span class="tm tm--agent tm--lg">${agentMark}</span><b>${title}</b>${ic("ui-chevron-down", "ic--chev")}<i class="dk__dot"></i></header>
  <div class="dk__body">
    <div class="tr">
      ${title === name ? "" : `<div class="tr__from"><span class="tm tm--agent">${agentMark}</span>Started by ${name}</div>`}
      <div class="work work--ext is-open" data-work="${id}">
        ${title === name ? `<div class="work__line">${ic("ui-browser")}<b>${where}</b></div>` : ""}
        ${steps
          .map(
            ([glyph, text, wait], i) =>
              `<div class="work__line${wait ? " work__line--wait" : ""}" data-w="${i + 1}">${ic(glyph)}<span>${text}</span>${wait ? `<em>${wait}</em>` : ""}</div>`,
          )
          .join("")}
      </div>
    </div>
  </div>
  <div class="dk__foot">
    <div class="req req--ext" data-req="${id}">
      <div class="req__who"><span class="tm tm--agent">${agentMark}</span><b>${name}</b><span>asks</span></div>
      <h4>${ask}</h4>
      ${page ? `<div class="req__page">${page}</div>` : `<small class="req__where">${where}</small>`}
      <blockquote><small>“${name}” says:</small>${says}</blockquote>
      ${calls ? `<span class="req__calls">Show exactly what it will run</span>` : ""}
      <div class="req__btns"><span>Don’t allow</span><span class="is-main">Allow once</span></div>
      <p class="req__note">“${name}” is told your answer. Allowing this once doesn’t give it any more access.</p>
    </div>
    <div class="ext-bar"><i></i><span class="ext-bar__wait">“${name}” is waiting for you</span><span class="ext-bar__work">“${name}” is working</span><span class="ext-bar__stopped">Stopped by you</span><span class="ext-bar__stop">${ic("ui-stop")}Stop</span><span class="ext-bar__resume">${ic("ui-arrow-right")}Resume</span></div>
  </div>
</div>`;

// ---------------------------------------------------------------------------
// The window

interface WindowSpec {
  side: string;
  places: string;
  docks: string;
  /** Popovers and sheets drawn over the whole window. */
  over?: string;
  place: string;
  dock?: string;
}

/** The whole window. Its moods live in data attributes and classes the scene's script sets. */
export const desktopWindow = ({
  side,
  places,
  docks,
  over = "",
  place,
  dock = "",
}: WindowSpec): string =>
  `<div class="ow" data-dock="${dock}" data-pl="${place}">
    ${side}
    <div class="ow__mid"><section class="ow__place">${places}</section></div>
    <div class="ow__dock">${docks}</div>
    ${over}
  </div>`;
