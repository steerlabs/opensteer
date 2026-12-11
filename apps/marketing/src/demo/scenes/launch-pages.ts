import { brandIcon } from "../icons/brands.js";
import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";

/**
 * Launch day's four pages, drawn after the products they stand for: Gmail's reading pane, a
 * Google Calendar week, a Google Analytics report and a Slack channel. Each carries the pointer of
 * the task working in it.
 */

const pointer = (t: StoryTask): string => agentPointer(t.tone, t.glyph, t.title);

export const gmailPage = (t: StoryTask): string => `<div class="site lg">
  <header class="lg__top"><span class="lg__burger">${ic("ui-list")}</span><span class="lg__logo">${brandIcon("gmail")}</span><b>Gmail</b>
    <span class="lg__search">${ic("ui-search")}Search mail</span><span class="lg__me">M</span></header>
  <div class="lg__body">
    <nav class="lg__nav">
      <span class="lg__compose">${ic("ui-pencil")}Compose</span>
      <span class="is-on">${ic("ui-mail")}Inbox<em>46</em></span>
      <span>${ic("ui-star")}Starred</span>
      <span>${ic("ui-arrow-up")}Sent</span>
      <span>${ic("ui-file")}Drafts<em class="lg__drafts">11</em></span>
    </nav>
    <main class="lg__main">
      <div class="lg__tools">${ic("ui-arrow-left")}${ic("ui-download")}${ic("ui-clipboard")}<span>3 of 46</span></div>
      <h3>Co-announcing the Halcyon launch?<span class="lg__label">Inbox</span></h3>
      <div class="lg__msg"><span class="lg__av">JR</span><div><b>Jordan Reyes</b><small>jordan@oxbowaudio.com</small>
        <p>Congrats on launch day! Could we co-announce Thursday? We’d share it with our 40K newsletter readers.</p></div><time>9:12 AM</time></div>
      <div class="lg__reply">
        <div class="lg__to">${ic("ui-arrow-left")}Jordan Reyes</div>
        <p class="lg__text"><span class="lg__typed"></span></p>
        <div class="lg__send"><span class="lg__btn">Send</span>${ic("ui-type")}${ic("ui-image")}<em class="lg__saved">Draft saved</em></div>
      </div>
    </main>
  </div>
  ${pointer(t)}
</div>`;

const hours = ["9 AM", "10 AM", "11 AM", "12 PM", "1 PM", "2 PM", "3 PM", "4 PM"];

/** A Google Calendar week. Events sit by the hour (60px), so moving one is a change of `top`. */
export const calendarPage = (t: StoryTask): string => `<div class="site lc">
  <header class="lc__top"><span class="lc__logo">${brandIcon("calendar")}</span><b>Calendar</b>
    <span class="lc__today">Today</span><span class="lc__arrows">${ic("ui-chevron-left")}${ic("ui-chevron-right")}</span><b class="lc__month">March 2027</b>
    <span class="lc__view">Week${ic("ui-chevron-down")}</span><span class="lc__me">M</span></header>
  <div class="lc__days"><span></span><span>WED<b>17</b></span><span class="is-today">THU<b>18</b></span><span>FRI<b>19</b></span></div>
  <div class="lc__grid">
    <div class="lc__hours">${hours.map((h) => `<span>${h}</span>`).join("")}</div>
    <div class="lc__col">
      <div class="lc__ev lc__ev--b" style="top:60px;height:45px"><b>Launch rehearsal</b>10 – 10:45 AM</div>
      <div class="lc__ev lc__ev--g" style="top:360px;height:60px"><b>Press call · The Verge</b>3 – 4 PM</div>
    </div>
    <div class="lc__col lc__col--today">
      <div class="lc__ev lc__ev--b lc__ev--short" style="top:0;height:30px"><b>Standup,</b> 9 AM</div>
      <div class="lc__ev lc__ev--r" style="top:120px;height:60px"><b>Launch go/no-go</b>11 AM – 12 PM</div>
      <div class="lc__ev lc__ev--g lc__ev--short lc__press"><b>TechCrunch call,</b> <span class="lc__at lc__at--old">11 AM</span><span class="lc__at lc__at--new">2 PM</span></div>
      <div class="lc__slot"></div>
    </div>
    <div class="lc__col">
      <div class="lc__ev lc__ev--b" style="top:60px;height:60px"><b>Launch retro</b>10 – 11 AM</div>
      <div class="lc__ev lc__ev--g lc__ev--short" style="top:240px;height:30px"><b>Press call · Wired,</b> 1 PM</div>
    </div>
  </div>
  ${pointer(t)}
</div>`;

const sources: [string, string, number][] = [
  ["producthunt.com / referral", "1,288", 100],
  ["google / organic", "742", 58],
  ["newsletter / email", "611", 47],
  ["x.com / social", "499", 39],
];

export const analyticsPage = (t: StoryTask): string => `<div class="site la">
  <header class="la__top"><span class="la__logo">${brandIcon("analytics")}</span><b>Analytics</b><span class="la__prop">Halcyon <em>halcyon.app</em>${ic("ui-chevron-down")}</span>
    <span class="la__search">${ic("ui-search")}Search reports</span><span class="la__me">M</span></header>
  <div class="la__body">
    <nav class="la__nav">${ic("ui-home")}${ic("ui-chart-column")}${ic("ui-compass")}${ic("ui-list")}</nav>
    <main class="la__main">
      <small>Reports › Acquisition</small>
      <h3>Traffic acquisition: Session source / medium</h3>
      <div class="la__range">Today, Mar 18${ic("ui-chevron-down")}</div>
      <div class="la__kpis">
        <div><small>Users</small><b>18,406</b></div>
        <div class="is-on"><small>Sign-ups</small><b>3,140</b></div>
        <div><small>Sign-up rate</small><b>4.6%</b></div>
      </div>
      <table class="la__table">
        <thead><tr><th>Session source / medium</th><th>Sign-ups</th><th></th></tr></thead>
        <tbody>${sources
          .map(
            ([name, n, w], i) =>
              `<tr data-row="${i}"><td>${name}</td><td>${n}</td><td><i style="width:${w}%"></i></td></tr>`,
          )
          .join("")}</tbody>
      </table>
    </main>
  </div>
  ${pointer(t)}
</div>`;

export const slackPage = (t: StoryTask): string => `<div class="site ls">
  <aside class="ls__side">
    <b class="ls__ws">Halcyon${ic("ui-chevron-down")}</b>
    <small>Channels</small>
    <span># general</span><span class="is-on"># launch</span><span># marketing</span><span># support</span>
    <small>Direct messages</small>
    <span><i class="ls__dot"></i>Sarah Chen</span><span><i class="ls__dot"></i>Dev Patel</span>
  </aside>
  <main class="ls__main">
    <header class="ls__head"><b># launch</b><span>${ic("ui-users")}24</span></header>
    <div class="ls__msgs">
      <div class="ls__msg"><span class="ls__av ls__av--a">SC</span><div><b>Sarah Chen <time>9:02 AM</time></b><p>We’re live! Huge thanks, everyone 🚀</p></div></div>
      <div class="ls__msg"><span class="ls__av ls__av--b">DP</span><div><b>Dev Patel <time>9:40 AM</time></b><p>Status page is green. Watching the sign-up queue.</p></div></div>
      <div class="ls__msg ls__msg--mine"><span class="ls__av ls__av--c">M</span><div><b>Maya Lin <time>10:18 AM</time></b><p class="ls__posted"></p></div></div>
    </div>
    <div class="ls__box"><p><span class="ls__typed"></span><em>Message #launch</em></p><div class="ls__tools">${ic("ui-plus")}${ic("ui-bold")}${ic("ui-italic")}<span class="ls__send">${ic("ui-arrow-right")}</span></div></div>
  </main>
  ${pointer(t)}
</div>`;
