import type { Chapter, Ctx, Shot } from "./story/engine.js";
import { frame, isCompact, mountSceneTabs } from "./story/scene.js";
import { androidSet, iphoneSet, macSet, type DeviceSet } from "./scenes/device-pages.js";
import "./devices.css";

/**
 * Put your other devices to work: a Mac mini, your iPhone and an Android phone kept for agents
 * stand in a row. The film opens on all three, then walks to each in turn while an agent finishes
 * a job on it. The plate under each device says who is working and what they got done.
 */

const mac: DeviceSet = {
  id: "mac",
  name: "Print Mac mini",
  glyph: "ui-desktop",
  agent: "Claude",
  task: { id: "catalog", tone: "amber", glyph: "task-document", title: "Export the print catalog" },
  doing: "is exporting the print catalog",
  done: "exported an 18-page PDF",
};
const phone: DeviceSet = {
  id: "iphone",
  name: "Maya’s iPhone",
  glyph: "ui-phone",
  agent: "Gemini",
  task: { id: "beta", tone: "purple", glyph: "task-rocket", title: "Install the dispatch beta" },
  doing: "is installing the dispatch beta",
  done: "installed build 216",
};
const android: DeviceSet = {
  id: "android",
  name: "Android Agent Phone",
  glyph: "ui-phone",
  agent: "Qwen",
  task: { id: "stock", tone: "green", glyph: "task-inbox", title: "Reconcile warehouse stock" },
  doing: "is counting Shopify stock",
  done: "updated stock to 24",
};

const stage = (): string => `<div class="rig" data-focus="all">
  ${macSet(mac)}
  ${iphoneSet(phone)}
  ${androidSet(android)}
</div>`;

// The row, then each device whole with its plate. On a phone the film skips the row, and the
// camera also moves in on the part of the screen being worked, then pulls back to the plate.
const row: Shot = { x: 20, y: 70, w: 1810, h: 900 };
const macWhole: Shot = { x: 40, y: 92, w: 950, h: 870 };
const macWholeCompact: Shot = { x: 40, y: 100, w: 960, h: 920 };
const macClose: Shot = { x: 380, y: 236, w: 460, h: 330 };
const iphoneWhole: Shot = { x: 1035, y: 262, w: 400, h: 690 };
const iphoneClose: Shot = { x: 1090, y: 292, w: 292, h: 360 };
const androidWhole: Shot = { x: 1425, y: 262, w: 400, h: 690 };
const androidClose: Shot = { x: 1472, y: 378, w: 308, h: 380 };

/** Lights one device (or the whole row) and lets the others fade. */
function focus(ctx: Ctx, id: string): void {
  const rig = ctx.one(".rig");
  rig.dataset["focus"] = id;
  // Plates read from further back on a phone, so they are drawn larger there.
  rig.classList.toggle("is-compact", isCompact(ctx));
}

function state(ctx: Ctx, id: string, value: "idle" | "work" | "done"): void {
  ctx.set(`.rig-set[data-set="${id}"]`, "state", value);
}

/** On a phone, the camera moves in on the work; elsewhere the whole device already reads. */
async function closeIn(ctx: Ctx, close: Shot): Promise<void> {
  if (!isCompact(ctx)) return;
  await ctx.wait(500);
  await ctx.frame(close, 900);
}

async function pullBack(ctx: Ctx, whole: Shot): Promise<void> {
  if (!isCompact(ctx)) return;
  await ctx.wait(700);
  await ctx.frame(whole, 900);
}

/**
 * The agent presses a control on a device's own screen. Nothing is drawn over the screen for it:
 * the control answers, as it would on the device.
 */
async function press(ctx: Ctx, screen: string, target: string, lead = 420): Promise<void> {
  const el = ctx.one(screen).querySelector<HTMLElement>(target);
  if (!el) return;
  await ctx.wait(lead);
  el.classList.add("is-press");
  await ctx.wait(170);
  el.classList.remove("is-press");
}

const macChapter: Chapter = {
  id: "mac",
  ms: 11000,
  async run(ctx) {
    // The row is too small to read on a phone, where the tabs under the film name the three.
    if (!isCompact(ctx)) {
      focus(ctx, "all");
      await ctx.frame(row, 0);
      await ctx.wait(1500);
    }
    focus(ctx, mac.id);
    state(ctx, mac.id, "work");
    await frame(ctx, macWhole, macWholeCompact, 1200);
    await closeIn(ctx, macClose);
    await press(ctx, ".rig-desk", ".rig-export__btn", 1100);
    ctx.set(".rig-export", "at", "run");
    for (const page of [4, 9, 13, 18]) {
      await ctx.wait(340);
      ctx.one(".rig-export__page").textContent = String(page);
    }
    await ctx.wait(360);
    ctx.set(".rig-export", "at", "done");
    await ctx.wait(420);
    ctx.cls(".rig-pdf", "is-in");
    state(ctx, mac.id, "done");
    await pullBack(ctx, macWholeCompact);
    await ctx.wait(3000);
  },
};

const iphoneChapter: Chapter = {
  id: "iphone",
  ms: 9400,
  async run(ctx) {
    focus(ctx, phone.id);
    state(ctx, phone.id, "work");
    await ctx.frame(iphoneWhole, 1200);
    await closeIn(ctx, iphoneClose);
    await ctx.wait(300);
    await press(ctx, ".rig-tf__app", ".rig-tf__btn", 700);
    ctx.set(".rig-tf__btn", "at", "load");
    await ctx.wait(1540);
    ctx.set(".rig-tf__btn", "at", "open");
    state(ctx, phone.id, "done");
    await pullBack(ctx, iphoneWhole);
    await ctx.wait(3400);
  },
};

const androidChapter: Chapter = {
  id: "android",
  ms: 9800,
  async run(ctx) {
    focus(ctx, android.id);
    state(ctx, android.id, "work");
    await ctx.frame(androidWhole, 1200);
    await closeIn(ctx, androidClose);
    await ctx.wait(300);
    await press(ctx, ".rig-shop", ".rig-shop__plus", 700);
    ctx.one(".rig-shop__qty").textContent = "24";
    ctx.cls(".rig-shop__qty", "is-new");
    await press(ctx, ".rig-shop", ".rig-shop__save", 780);
    ctx.cls(".rig-shop", "is-saved");
    state(ctx, android.id, "done");
    await pullBack(ctx, androidWhole);
    await ctx.wait(3600);
  },
};

export function mountDevices(el: HTMLElement, tablist: HTMLElement): void {
  mountSceneTabs(el, tablist, {
    label:
      "A Mac mini, an iPhone and an Android Agent Phone in a row. Claude exports an 18-page print catalog from InDesign on the Mac mini, Gemini installs a TestFlight beta on the iPhone, and Qwen updates Shopify stock to 24 on the Android phone.",
    width: 1900,
    height: 1000,
    render: stage,
    chapters: [macChapter, iphoneChapter, androidChapter],
  });
}
