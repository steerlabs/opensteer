import pottery from "../assets/catalog-pottery.webp";
import { ic, mark, type StoryTask } from "../story/kit.js";
import { iphone } from "../story/phone.js";
import { appLogo } from "./work.js";

/**
 * The devices tile: three machines an agent can use besides the Mac you sit at, each drawn as the
 * hardware it is, with the app on its screen and a nameplate saying which agent is doing what.
 */

export interface DeviceSet {
  id: string;
  name: string;
  glyph: string;
  agent: string;
  task: StoryTask;
  doing: string;
  done: string;
}

/** The plate under a device: its name, then the agent at work on it and how far it has got. */
const plate = (set: DeviceSet): string => `<div class="rig-plate">
  <b>${ic(set.glyph)}${set.name}</b>
  <span class="rig-plate__state"><span class="rig-plate__mark">${mark(set.task.tone, set.task.glyph)}</span><span class="rig-plate__check">${ic("ui-check")}</span><span><em>${set.agent}</em> <span class="rig-plate__doing">${set.doing}</span><span class="rig-plate__done">${set.done}</span></span></span>
</div>`;

const set = (device: DeviceSet, body: string): string =>
  `<div class="rig-set rig-set--${device.id}" data-set="${device.id}" data-state="idle">${body}${plate(device)}</div>`;

// ---------------------------------------------------------------------------
// A Mac mini on a desk, with its display

const indesign = appLogo("adobeIndesign");

const catalogDesk = (): string => `<div class="site rig-desk">
  <div class="rig-menubar"><b>InDesign</b><span>File</span><span>Edit</span><span>Layout</span><span>Window</span><time>Thu 9:41</time></div>
  <div class="rig-indd">
    <header class="rig-indd__bar"><i></i><i></i><i></i>${indesign}<b>Brindle-Spring-2027.indd</b></header>
    <div class="rig-indd__body">
      <article class="rig-cover">
        <small>BRINDLE HOME</small><b>Spring<br>catalog</b>
        <img src="${pottery}" alt="" width="640" height="427">
      </article>
      <div class="rig-export">
        <h3>Export Adobe PDF</h3>
        <dl><dt>Pages</dt><dd>All 18</dd><dt>Preset</dt><dd>Press Quality</dd><dt>Marks</dt><dd>Crop &amp; bleed</dd></dl>
        <div class="rig-export__go"><span class="rig-btn">Cancel</span><span class="rig-btn rig-btn--main rig-export__btn">Export</span></div>
        <div class="rig-export__run"><span>Exporting page <b class="rig-export__page">1</b> of 18</span><i><i class="rig-export__bar"></i></i></div>
        <div class="rig-export__done">${ic("ui-check-circle")}18 pages exported</div>
      </div>
    </div>
  </div>
  <div class="rig-pdf"><span class="rig-pdf__icon"><i>PDF</i></span><small>Brindle Spring.pdf</small></div>
</div>`;

export const macSet = (device: DeviceSet): string =>
  set(
    device,
    `<div class="rig-display"><div class="rig-display__glass"><div class="rig-display__screen">${catalogDesk()}</div></div></div>
  <span class="rig-stand"></span><span class="rig-foot"></span>
  <span class="rig-mini"><i class="rig-mini__port"></i><i class="rig-mini__port"></i><i class="rig-mini__jack"></i><i class="rig-mini__led"></i></span>`,
  );

// ---------------------------------------------------------------------------
// Your iPhone, installing a TestFlight build

const testFlight =
  (): string => `<section class="ip__scr rig-tf" data-scr="testflight"><div class="site rig-tf__app">
  <header class="rig-tf__nav"><span>${ic("ui-chevron-left")}Apps</span><b>TestFlight</b></header>
  <div class="rig-tf__head">
    <span class="rig-tf__icon">${ic("ui-package")}</span>
    <div><h3>Northline Dispatch</h3><p>Northline Labs</p>
      <span class="rig-tf__btn"><span class="rig-tf__label">Install</span><span class="rig-tf__ring"><i></i></span><span class="rig-tf__open">Open</span></span>
    </div>
  </div>
  <section class="rig-tf__card">
    <h4>What to Test</h4>
    <p>Finish a delivery in airplane mode, then check it syncs.</p>
  </section>
  <section class="rig-tf__card rig-tf__meta"><span>Version</span><b>4.8 (216)</b><span>Expires</span><b>In 84 days</b></section>
  <section class="rig-tf__card rig-tf__builds"><h4>Previous Builds</h4><span><b>4.7.2 (209)</b><em>Expired</em></span><span><b>4.7.1 (204)</b><em>Expired</em></span></section>
</div></section>`;

export const iphoneSet = (device: DeviceSet): string =>
  set(
    device,
    `<div class="rig-hold">${iphone({ screens: testFlight(), scr: "testflight", cls: "rig-ip" })}</div>`,
  );

// ---------------------------------------------------------------------------
// An Android phone kept for agents, counting stock in Shopify

const stock = (): string => `<div class="site rig-shop">
  <div class="rig-shop__status"><b>9:41</b><span>${ic("ui-wifi")}${ic("ui-signal")}${ic("ui-battery")}</span></div>
  <header class="rig-shop__bar">${ic("ui-arrow-left")}<div><b>Inventory</b><small>Brindle Home · Shopify</small></div></header>
  <div class="rig-shop__where">${ic("ui-package")}Reno warehouse${ic("ui-chevron-down")}</div>
  <div class="rig-shop__product">
    <span class="rig-shop__thumb"><img src="${pottery}" alt="" width="640" height="427"></span>
    <div><b>Terracotta tumbler</b><small>SKU BH-TMB-04</small></div>
  </div>
  <div class="rig-shop__count">${ic("ui-clipboard")}Shelf count today<b>24</b></div>
  <section class="rig-shop__adjust">
    <h4>Available</h4>
    <div class="rig-shop__stepper"><span class="rig-shop__step">${ic("ui-minus")}</span><b class="rig-shop__qty">23</b><span class="rig-shop__step rig-shop__plus">${ic("ui-plus")}</span></div>
  </section>
  <span class="rig-shop__save"><span>Save</span><span>${ic("ui-check")}Saved</span></span>
  <div class="rig-shop__log"><small>History</small><span class="rig-shop__new"><b>Shelf count</b><em>Now · 23 → 24</em></span><span><b>Received</b><em>Dec 8 · +48</em></span></div>
  <span class="rig-shop__gesture"></span>
</div>`;

export const androidSet = (device: DeviceSet): string =>
  set(
    device,
    `<div class="rig-hold"><div class="rig-pixel"><span class="rig-pixel__btn rig-pixel__btn--power"></span><span class="rig-pixel__btn rig-pixel__btn--vol"></span><div class="rig-pixel__screen">${stock()}<i class="rig-pixel__cam"></i></div></div></div>`,
  );
