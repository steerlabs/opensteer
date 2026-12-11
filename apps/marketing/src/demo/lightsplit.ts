import type { Chapter, Ctx } from "./story/engine.js";
import { excelFav, type StoryTask } from "./story/kit.js";
import { appPlace, watchBar } from "./story/mac.js";
import { agentClick, clickOn, selectRow, selectTab, YOU } from "./story/moves.js";
import { frame, isCompact, mountScene, windowStage } from "./story/scene.js";
import { aim } from "./story/sites.js";
import {
  arFav,
  arrow,
  digikey,
  dkFav,
  FIRST_ROW,
  LAST_ROW,
  moFav,
  mouser,
  PARTS,
  SAVED_ROW,
  SUPPLIER_COL,
  SUPPLIER_NAME,
  SUPPLIERS,
  TOTAL_ROW,
  usd,
  workbook,
  type SupplierId,
} from "./scenes/procurement.js";
import { enterHand, identify, studio, workPage, workTab, workspace } from "./scenes/work.js";
import "./lightsplit.css";

// ---------------------------------------------------------------------------
// Your apps, signed in and ready: Gemini reads Maya's saved list at DigiKey, Mouser and Arrow,
// where her account pricing shows, and fills the Excel workbook on her Mac with every price and the
// cheapest source for each part. Maya steps into Excel and orders 2,500 instead of 500: the price
// breaks move, and the cheapest supplier for most parts changes under her.

const task: StoryTask = {
  id: "restock",
  tone: "sky",
  glyph: "task-chart",
  title: "Price the Line 4 restock",
};

const XL = '[data-pl="excel"]';

const render = (): string =>
  windowStage(
    workspace({
      tasks: [{ task, state: "work" }],
      tabs: [
        workTab("dk", dkFav, "DigiKey · myLists"),
        workTab("mo", moFav, "Mouser · Projects"),
        workTab("ar", arFav, "Arrow · BOM Tool"),
        { id: "excel", icon: excelFav, title: "Line 4 Restock.xlsx" },
      ],
      place: "dk",
      places:
        workPage("dk", "www.digikey.com", "/mylists/line-4-restock", dkFav, digikey(task)) +
        workPage("mo", "www.mouser.com", "/MyMouser/Projects/line-4-restock", moFav, mouser(task)) +
        workPage("ar", "www.arrow.com", "/en/bom-tool/line-4-restock", arFav, arrow(task)) +
        appPlace("excel", {
          icon: excelFav,
          name: "Microsoft Excel",
          computer: studio,
          page: workbook(),
          watch: watchBar("Microsoft Excel", studio),
        }),
    }),
  );

// The canvas is the window and a margin of the pane around its top left corner.
const W = 1180;
const H = 840;
/** The window's corner on the pane, its sidebar of signed-in tabs, and the page beside it. */
const opening = { x: -46, y: -46, w: 1010, h: 850 };
const openingCompact = { x: -26, y: -26, w: 640, h: 660 };
/** The workbook, close enough to read every price. */
const sheet = { x: 256, y: 46, w: 728, h: 612 };
const sheetCompact = { x: 262, y: 120, w: 596, h: 620 };
/** The whole workbook, from the quantity cell to the bar under it that says whose turn it is. */
const stepIn = { x: 256, y: 120, w: 924, h: 720 };
/** A phone holds the quantity and the price columns through to the cheapest source. */
const columnsCompact = { x: 452, y: 200, w: 540, h: 580 };

const prices = (qty: number): number[][] => PARTS.map((p) => (qty >= 2500 ? p.at2500 : p.at500));

/** The workbook's selection: a cell or a range, the Name Box, and the lit row and column headings. */
function select(ctx: Ctx, from: string, to = from): void {
  for (const xl of ctx.all(".xl")) {
    const a = xl.querySelector<HTMLElement>(`[data-cell="${from}"]`);
    const b = xl.querySelector<HTMLElement>(`[data-cell="${to}"]`);
    const box = xl.querySelector<HTMLElement>(".xl__sel");
    if (!a || !b || !box) continue;
    box.style.left = `${a.offsetLeft}px`;
    box.style.top = `${a.offsetTop}px`;
    box.style.width = `${b.offsetLeft + b.offsetWidth - a.offsetLeft}px`;
    box.style.height = `${b.offsetTop + b.offsetHeight - a.offsetTop}px`;
    box.classList.toggle("is-range", from !== to);
    const ref = xl.querySelector(".xl__ref");
    if (ref?.firstChild) ref.firstChild.textContent = from;
    const [c0, r0] = [from[0]!, Number(from.slice(1))];
    const [c1, r1] = [to[0]!, Number(to.slice(1))];
    for (const h of xl.querySelectorAll<HTMLElement>(".xl__ch"))
      h.classList.toggle("is-hl", h.dataset["col"]! >= c0 && h.dataset["col"]! <= c1);
    for (const h of xl.querySelectorAll<HTMLElement>(".xl__rh")) {
      const r = Number(h.dataset["row"]);
      h.classList.toggle("is-hl", r >= r0 && r <= r1);
    }
  }
}

function formula(ctx: Ctx, text: string): void {
  for (const el of ctx.all(".xl__f")) el.textContent = text;
}

/** Writes a cell and lets it flash, the way a value arriving in a live workbook catches the eye. */
function put(ctx: Ctx, ref: string, text: string, flash = "is-new"): void {
  for (const el of ctx.all(`.xl [data-cell="${ref}"]`)) {
    el.textContent = text;
    el.classList.remove("is-new", "is-recalc");
    void el.offsetWidth;
    el.classList.add(flash);
  }
}

/** Counts a figure up or down to its new value. */
async function tick(ctx: Ctx, ref: string, from: number, to: number, ms = 520): Promise<void> {
  const steps = ctx.instant ? 1 : Math.max(1, Math.round(ms / 40));
  for (let i = 1; i <= steps; i++) {
    const k = 1 - (1 - i / steps) ** 3;
    for (const el of ctx.all(`.xl [data-cell="${ref}"]`))
      el.textContent = usd(from + (to - from) * k, false);
    if (i < steps) await ctx.wait(40);
  }
}

/** Gemini reads one supplier's list, row by row, from the price column. */
async function readList(ctx: Ctx, id: SupplierId): Promise<void> {
  selectTab(ctx, id);
  identify(ctx, id, task);
  const page = ctx.all(`.sp--${id}`);
  await ctx.wait(260);
  await aim(ctx, page, ".sp__priceHead", 0.4, 0.55);
  const last = aim(ctx, page, `tr[data-r="${PARTS.length - 1}"] .sp__price`, 0.4, 0.5);
  for (let r = 0; r < PARTS.length; r++) {
    ctx.cls(`.sp--${id} tr[data-r="${r}"]`, "is-read");
    await ctx.wait(70);
  }
  await last;
  await ctx.wait(160);
}

/** ...and writes that column of the workbook. */
async function writeColumn(ctx: Ctx, id: SupplierId, qty: number): Promise<void> {
  selectTab(ctx, "excel");
  identify(ctx, "excel", task);
  const xl = ctx.all(".xl");
  const col = SUPPLIER_COL[id];
  const i = SUPPLIERS.indexOf(id);
  const unit = prices(qty);
  select(ctx, `${col}${FIRST_ROW}`);
  await aim(ctx, xl, `[data-cell="${col}${FIRST_ROW}"]`, 0.5, 0.55);
  await agentClick(ctx, xl);
  select(ctx, `${col}${FIRST_ROW}`, `${col}${LAST_ROW}`);
  formula(ctx, `${unit[0]![i]}`);
  const glide = aim(ctx, xl, `[data-cell="${col}${LAST_ROW}"]`, 0.5, 0.55);
  for (let r = 0; r < PARTS.length; r++) {
    put(ctx, `${col}${FIRST_ROW + r}`, usd(unit[r]![i]!));
    await ctx.wait(62);
  }
  await glide;
  await ctx.wait(220);
}

interface Mix {
  best: number[];
  from: SupplierId[];
  totals: number[];
  bestTotal: number;
  single: SupplierId;
  saved: number;
}

function mix(qty: number): Mix {
  const unit = prices(qty);
  const from = unit.map((u) => SUPPLIERS[u.indexOf(Math.min(...u))]!);
  const best = unit.map((u) => Math.min(...u));
  const totals = SUPPLIERS.map((_, i) => unit.reduce((s, u) => s + u[i]! * qty, 0));
  const bestTotal = best.reduce((s, b) => s + b * qty, 0);
  const cheapest = Math.min(...totals);
  return {
    best,
    from,
    totals,
    bestTotal,
    single: SUPPLIERS[totals.indexOf(cheapest)]!,
    saved: cheapest - bestTotal,
  };
}

/** Marks each part's cheapest price with Excel's "Good" style, as conditional formatting does. */
function markBest(ctx: Ctx, m: Mix): void {
  PARTS.forEach((_, r) => {
    for (const id of SUPPLIERS)
      ctx.cls(`.xl [data-cell="${SUPPLIER_COL[id]}${FIRST_ROW + r}"]`, "is-good", m.from[r] === id);
  });
}

async function writeBest(ctx: Ctx, m: Mix, flash = "is-new"): Promise<void> {
  const xl = ctx.all(".xl");
  select(ctx, `E${FIRST_ROW}`, `F${LAST_ROW}`);
  formula(ctx, `=MIN(B${FIRST_ROW}:D${FIRST_ROW})`);
  const glide = aim(ctx, xl, `[data-cell="F${LAST_ROW}"]`, 0.4, 0.55);
  PARTS.forEach((_, r) => {
    for (const id of SUPPLIERS)
      ctx.cls(`.xl [data-cell="${SUPPLIER_COL[id]}${FIRST_ROW + r}"]`, "is-good", false);
  });
  for (let r = 0; r < PARTS.length; r++) {
    put(ctx, `E${FIRST_ROW + r}`, usd(m.best[r]!), flash);
    put(ctx, `F${FIRST_ROW + r}`, SUPPLIER_NAME[m.from[r]!], flash);
    ctx.cls(`.xl [data-cell="${SUPPLIER_COL[m.from[r]!]}${FIRST_ROW + r}"]`, "is-good");
    await ctx.wait(70);
  }
  await glide;
  markBest(ctx, m);
  select(ctx, `B${TOTAL_ROW}`, `E${TOTAL_ROW}`);
  formula(ctx, `=SUMPRODUCT($B$2,B${FIRST_ROW}:B${LAST_ROW})`);
}

async function writeTotals(ctx: Ctx, from: Mix | null, to: Mix): Promise<void> {
  const ticks = SUPPLIERS.map((_, i) =>
    tick(ctx, `${"BCD"[i]}${TOTAL_ROW}`, from?.totals[i] ?? 0, to.totals[i]!),
  );
  ticks.push(tick(ctx, `E${TOTAL_ROW}`, from?.bestTotal ?? 0, to.bestTotal));
  ticks.push(tick(ctx, `E${SAVED_ROW}`, from?.saved ?? 0, to.saved));
  put(ctx, `F${TOTAL_ROW}`, "Best mix", from ? "is-recalc" : "is-new");
  put(ctx, `F${SAVED_ROW}`, `vs. all ${SUPPLIER_NAME[to.single]}`, from ? "is-recalc" : "is-new");
  for (const el of ctx.all(".xl__sumText")) el.textContent = `Sum: ${usd(to.bestTotal, false)}`;
  await Promise.all(ticks);
}

const restock: Chapter = {
  id: "restock",
  ms: 17000,
  async run(ctx) {
    selectTab(ctx, "dk");
    selectRow(ctx, task.id);
    ctx.set(XL, "ctl", "agent");
    select(ctx, "B2");
    await frame(ctx, opening, openingCompact);
    await ctx.wait(500);
    // A phone can't hold the tabs and the price column at once: show the tabs, then the list.
    if (isCompact(ctx)) await ctx.frame(sheetCompact, 900);

    // Three signed-in lists, one column each, as fast as the pages load.
    await readList(ctx, "dk");
    await frame(ctx, sheet, sheetCompact, 900);
    await writeColumn(ctx, "dk", 500);
    await readList(ctx, "mo");
    await writeColumn(ctx, "mo", 500);
    await readList(ctx, "ar");
    await writeColumn(ctx, "ar", 500);

    // The cheapest source for every part, and what the mix saves.
    if (isCompact(ctx)) await ctx.frame(columnsCompact, 900);
    const at500 = mix(500);
    await writeBest(ctx, at500);
    await writeTotals(ctx, null, at500);
    ctx.cls(".xl", "is-idle");
    await ctx.wait(1300);

    // Maya just clicks into the same Excel window and orders 2,500 instead.
    await frame(ctx, stepIn, columnsCompact, 900);
    await enterHand(ctx, `.xl [data-cell="C${FIRST_ROW + 3}"]`, 0.6, 0.5);
    await clickOn(ctx, `.xl [data-cell="B2"]`, 0.4, 0.55);
    ctx.set(XL, "ctl", "you");
    select(ctx, "B2");
    formula(ctx, "500");
    ctx.cls(`.xl [data-cell="B2"]`, "is-editing");
    for (const el of ctx.all(`.xl [data-cell="B2"]`)) el.textContent = "";
    await ctx.type(`.xl [data-cell="B2"]`, "2500", { cps: 16 });
    formula(ctx, "2500");
    await ctx.wait(260);
    ctx.cls(`.xl [data-cell="B2"]`, "is-editing", false);
    put(ctx, "B2", "2,500", "is-recalc");
    select(ctx, "B3");
    formula(ctx, "");

    // Every price break moves, and the cheapest supplier changes for most parts.
    const at2500 = mix(2500);
    const unit = prices(2500);
    PARTS.forEach((_, r) =>
      SUPPLIERS.forEach((id, i) =>
        put(ctx, `${SUPPLIER_COL[id]}${FIRST_ROW + r}`, usd(unit[r]![i]!), "is-recalc"),
      ),
    );
    markBest(ctx, at2500);
    PARTS.forEach((_, r) => {
      put(ctx, `E${FIRST_ROW + r}`, usd(at2500.best[r]!), "is-recalc");
      put(
        ctx,
        `F${FIRST_ROW + r}`,
        SUPPLIER_NAME[at2500.from[r]!],
        at2500.from[r] === at500.from[r] ? "is-recalc" : "is-swap",
      );
    });
    await writeTotals(ctx, at500, at2500);
    await ctx.wait(900);
    ctx.cls(YOU, "is-on", false);
    ctx.set(XL, "ctl", "agent");
    await ctx.wait(3200);
  },
};

export function mountLightSplit(el: HTMLElement): void {
  mountScene(el, {
    label:
      "Gemini reads Maya’s saved parts lists at DigiKey, Mouser, and Arrow, signed in with her account pricing, and fills an Excel workbook with every price and the cheapest supplier for each part. Maya changes the order quantity from 500 to 2,500 in the same workbook, and the cheapest supplier changes for most parts.",
    width: W,
    height: H,
    render,
    chapters: [restock],
  });
}
