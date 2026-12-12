import summit from "../assets/alpenglow.webp";
import { ic } from "../story/kit.js";
import { iphone } from "../story/phone.js";

const photo = `<img alt="" src="${summit}" width="361" height="451">`;
const adjust = `<section class="ip__scr edit" data-scr="photos">
  <header class="edit__tools"><span>${ic("ui-close")}</span><b>Adjust</b><span class="edit__done">${ic("ui-check")}</span></header>
  <header class="edit__saved"><span>${ic("ui-chevron-left")}</span><b>Today<small>6:12 AM</small></b><span>${ic("ui-more")}</span></header>
  <div class="edit__photo">${photo}<small>Brilliance</small></div>
  <div class="edit__controls"><div class="edit__dial">
    <span>${ic("ui-sliders")}</span><span class="edit__exposure"></span>
    <span class="edit__value">0</span>
    <span class="edit__light"></span><span class="edit__contrast"></span>
  </div>
  <div class="edit__scale"><i></i></div></div>
</section>`;

const keys = (row: string) =>
  [...row].map((letter) => `<span data-key="${letter}">${letter}</span>`).join("");
const keyboard = `<div class="droid__keyboard">
  <div>${keys("qwertyuiop")}</div>
  <div>${keys("asdfghjkl")}</div>
  <div><span>${ic("ui-arrow-up")}</span>${keys("zxcvbnm")}<span>⌫</span></div>
  <div><span>?123</span><span>,</span><span data-key=" ">English</span><span data-key=".">.</span><span>↵</span></div>
</div>`;

const android = `<div class="droid">
  <div class="droid__glass">
    <div class="droid__status"><b>9:41</b><i></i><span>${ic("ui-wifi")}${ic("ui-signal")}${ic("ui-battery")}</span></div>
    <div class="droid__home">
      <time>09<br/>41</time><span>Thu, Oct 15</span>
      <div class="droid__apps">
        <div><i class="droid__journal">${ic("ui-note")}</i>Field notes</div>
        <div><i class="droid__pics"><img src="/demo/android-photos.webp" alt=""></i>Photos</div>
        <div><i class="droid__chrome">${ic("brand-chrome")}</i>Chrome</div>
      </div>
    </div>
    <div class="post">
      <header>${ic("ui-arrow-left")}Field note<small>Offline</small></header>
      <div class="post__photo">${photo}</div>
      <div class="post__caption"><span class="post__text"></span></div>
      <div class="post__option">${ic("ui-users")}Add observer${ic("ui-chevron-right")}</div>
      <div class="post__option">${ic("ui-compass")}Set location${ic("ui-chevron-right")}</div>
      <div class="post__share">Save on device</div>
    </div>
    ${keyboard}
  </div>
</div>`;

// Each phone is a rigid stack. The finished glass and the side rails turn together.
const handset = (face: string): string => `<div class="handset">
  <div class="handset__edge"></div>
  ${face}
  <div class="handset__glass"></div>
</div>`;

export const phonePair = (): string => `<div class="phones">
  ${handset(iphone({ screens: adjust, scr: "photos", cls: "edit-phone" }))}
  ${handset(android)}
</div>`;
