import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";
import { appLogo, pill } from "./work.js";

export const benefitsFav = appLogo("benefits");
export const benefitsAccount = "people@bracken.example";

export const benefits = (task: StoryTask): string => `<div class="site benefits-page">
  <div class="benefits-login demo-state">
    <header>${benefitsFav}</header>
    <div class="benefits-form">
      <h3>Staff benefits</h3>
      <label>Email address<span class="benefits-email"></span></label>
      <label>Password<span class="benefits-secret"></span></label>
      <button class="benefits-sign-in" type="button" tabindex="-1">Sign in</button>
      <small>Forgot your password?</small>
    </div>
  </div>
  <div class="benefits-signed demo-state" hidden>
    <div class="benefits-account">${benefitsFav}<b>Bracken Supply</b></div>
    <nav aria-label="Benefits sections"><span>Home</span><span>People</span><span>Policies</span><b>Benefits</b></nav>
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
