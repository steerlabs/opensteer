import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";
import { appLogo, pill } from "./work.js";

const benefitsIcon = appLogo("gusto");
/** Gusto's favicon, its lowercase g, for the tab and the address bar. */
export const gustoFav = `<span class="gusto-fav"><svg viewBox="-7.3 8 47.7 47.7" aria-hidden="true"><path fill="#FF4833" d="M33.1178 8.81018H25.3047L25.3301 11.6273C22.7986 9.05495 19.6817 8.15546 16.4751 8.15546C7.39094 8.15546 0 15.5691 0 24.6811C0 33.7931 7.39094 41.2067 16.4751 41.2067C20.2671 41.2067 23.5127 39.5219 25.1834 37.3775C25.1834 37.5081 25.1729 39.0669 25.1669 39.2395C25.1355 40.3057 24.9813 42.0116 23.9813 43.7565C22.7672 45.8738 20.1398 48.0001 16.5469 48.0001C14.8642 48.0001 13.2968 47.5091 11.9659 46.6727L8.07959 53.4631C10.5572 54.9618 13.448 55.8402 16.5469 55.8402C20.8719 55.8402 26.2613 54.1224 30.0862 48.811C33.266 44.3947 33.1178 40.2216 33.1178 36.1822C33.1178 34.1339 33.1178 8.81318 33.1178 8.81318V8.81018ZM16.4751 33.3681C11.6995 33.3681 7.81461 29.4713 7.81461 24.6811C7.81461 19.8908 11.6995 15.9941 16.4751 15.9941C21.2506 15.9941 25.1355 19.8908 25.1355 24.6811C25.1355 29.4713 21.2506 33.3681 16.4751 33.3681Z"/></svg></span>`;
export const benefitsAccount = "people@bracken.example";

export const benefits = (task: StoryTask): string => `<div class="site benefits-page">
  <div class="benefits-login demo-state">
    <header>${benefitsIcon}</header>
    <div class="benefits-form">
      <h3>Sign in to Gusto</h3>
      <label>Email address<span class="benefits-email"></span></label>
      <label>Password<span class="benefits-secret"></span></label>
      <button class="benefits-sign-in" type="button" tabindex="-1">Sign in</button>
      <small>Forgot your password?</small>
    </div>
  </div>
  <div class="benefits-signed demo-state" hidden>
    <div class="benefits-account">${benefitsIcon}<b>Bracken Supply</b></div>
    <nav aria-label="Gusto sections"><span>Home</span><span>People</span><span>Payroll</span><b>Benefits</b></nav>
    <section>
      <div class="benefits-eyebrow">Benefits / Renewal</div>
      <h3>2027 health benefits</h3>
      <div class="benefits-date">${ic("ui-bell")} <div><b>Select renewal plans by Dec 18</b><small>New coverage starts Feb 1, 2027</small></div></div>
      <ul>
        <li><b>Medical</b><span>82 enrolled</span>${pill("Plans ready", "blue")}</li>
        <li><b>Dental</b><span>76 enrolled</span>${pill("Plans ready", "blue")}</li>
        <li><b>Vision</b><span>69 enrolled</span>${pill("Plans ready", "blue")}</li>
      </ul>
    </section>
  </div>
  ${agentPointer(task.tone, task.glyph, task.title)}
</div>`;
