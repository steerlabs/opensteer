import {
  adjustments,
  details,
  invoiceTotal,
  invoices,
  issuePages,
  money,
} from "./scenes/launch-pages.js";
import { enterHand } from "./scenes/work.js";
import type { Chapter, Ctx } from "./story/engine.js";
import { agentClick, clickOn, YOU } from "./story/moves.js";
import { frame, isCompact, mountScene, windowStage } from "./story/scene.js";
import { aim } from "./story/sites.js";
import "./handoff.css";

const GRID = { x: 0, y: 0, w: 1440, h: 900 };
const GRID_PHONE = { x: 0, y: 0, w: 768, h: 704 };

async function editPhoto(ctx: Ctx): Promise<void> {
  const photo = ctx.all(".issue-photo");
  await aim(ctx, photo, ".grade__view", 0.33, 0.55);
  await ctx.wait(680);
  for (const { key, position, value } of adjustments) {
    const row = `[data-adjust="${key}"]`;
    ctx.set(".grade", "edit", key);
    await aim(ctx, photo, `${row} .grade__rail`);
    await ctx.wait(310);
    ctx.one(row).style.setProperty("--position", `${position}%`);
    ctx.one(`${row} b`).textContent = value;
    ctx.cls(".grade", `has-${key}`);
    await aim(ctx, photo, `${row} .grade__rail`, position / 100);
    await ctx.wait(970);
    if (ctx.poster && key === "contrast") return;
  }
  await aim(ctx, photo, ".grade__view", 0.62, 0.35);
  await ctx.wait(1100);
  await aim(ctx, photo, ".issue-tools strong");
  await agentClick(ctx, photo);
  ctx.one(".issue-photo .issue-tools strong").textContent = "Saved";
}

async function matchBills(ctx: Ctx): Promise<void> {
  const ledger = ctx.all(".issue-costs");
  const compact = isCompact(ctx);
  let matched = 0;
  for (const [i, bill] of invoices.entries()) {
    const row = `[data-bill="${i}"]`;
    if (i > 0) {
      await aim(ctx, ledger, `${row} ${compact ? "span" : ".bills__amount"}`, 0.25);
      await ctx.wait(650);
      await aim(ctx, ledger, `${row} i`);
      await agentClick(ctx, ledger);
    }
    ctx.cls(row, "is-matched");
    matched += bill.amount;
    ctx.one(".bills__arc").style.strokeDashoffset = String(100 * (1 - matched / invoiceTotal));
    ctx.one(".bills__chart b").textContent = money(matched);
    if (i === 0) await aim(ctx, ledger, ".bills__chart", 0.27, 0.76);
    if (ctx.poster && i === 1) return;
    await ctx.wait(1190);
  }
  await aim(ctx, ledger, compact ? ".bills__chart" : ".bills__total span", 0.3, 0.65);
}

async function redactRelease(ctx: Ctx): Promise<void> {
  const preview = ctx.all(".issue-release");
  await aim(ctx, preview, ".release-sheet__name b", 0.8);
  await ctx.wait(1320);
  for (const i of details.keys()) {
    const target = `[data-detail="${i}"]`;
    await aim(ctx, preview, target, 0);
    await ctx.wait(360);
    ctx.cls(target, "is-redacted");
    await aim(ctx, preview, target, 1);
    if (ctx.poster && i === 1) return;
    await ctx.wait(1460);
  }
  await aim(
    ctx,
    preview,
    isCompact(ctx) ? ".release-sheet__name b" : ".release-sheet__signature i",
    0.46,
  );
}

async function chooseCover(ctx: Ctx): Promise<void> {
  const proof = ctx.all(".issue-proof");
  const alps = ".proof__cover:last-child";
  await aim(ctx, proof, ".proof__cover:first-child", 0.36, 0.65);
  await ctx.wait(1040);
  await aim(ctx, proof, alps, 0.6, 0.35);
  await ctx.wait(960);
  if (ctx.poster) return;
  ctx.cls(".issue-proof", "is-asking");
  await aim(ctx, proof, ".proof", 0.23, 0.6);

  // Keep the three other surfaces in view while the person answers.
  await ctx.wait(3180);
  const answer = '.proof__question [data-opt="2"]';
  await enterHand(ctx, answer, 0.95, 1.75);
  await clickOn(ctx, answer, 0.32);
  ctx.cls(YOU, "is-on", false);
  ctx.cls(".issue-proof", "is-asking", false);
  await ctx.wait(780);
  await aim(ctx, proof, alps, 0.48, 0.6);
  await agentClick(ctx, proof);
  ctx.cls(".issue-proof", "is-selected");
  ctx.one(".issue-proof .issue-tools").textContent = "Selected";
}

const issue: Chapter = {
  id: "press-day",
  async run(ctx) {
    ctx.cls(".sc", "is-compact", isCompact(ctx));
    await frame(ctx, GRID, GRID_PHONE);
    await Promise.all([editPhoto(ctx), matchBills(ctx), redactRelease(ctx), chooseCover(ctx)]);
  },
};

export function mountHandoff(el: HTMLElement): void {
  mountScene(el, {
    label:
      "Four agents work on a magazine issue. One asks which cover to use. Two others adjust a photo and match print invoices. A local model redacts contact details in Preview on your Mac.",
    width: GRID.w,
    height: GRID.h,
    // Match the thesis stage's container query. Each tab gets only half its width.
    compactWidth: 640,
    render: () => windowStage(issuePages()),
    chapters: [issue],
  });
}
