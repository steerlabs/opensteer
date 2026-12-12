import type { Chapter, Ctx } from "./story/engine.js";
import { sheetFav, type StoryTask } from "./story/kit.js";
import { appPlace, watchBar } from "./story/mac.js";
import { clickOn, selectRow, selectTab, YOU } from "./story/moves.js";
import { frame, isCompact, mountScene, windowStage } from "./story/scene.js";
import { aim } from "./story/sites.js";
import {
  quote,
  FIRST_ROW,
  LAST_ROW,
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
// Your apps, signed in and ready: Gemini reads three quotes in Maya's purchasing portal,
// where her account pricing shows, and fills the local bid sheet on her Mac with every price and the
// cheapest source for each part. Maya steps into Bid Desk and orders 2,500 instead of 500: the price
// breaks move, and the cheapest supplier for most parts changes under her.

const task: StoryTask = {
  id: "restock",
  tone: "sky",
  glyph: "task-chart",
  title: "Price the Line 4 restock",
};

const XL = '[data-pl="bids"]';

const render = (): string =>
  windowStage(
    workspace({
      tasks: [{ task, state: "work" }],
      tabs: [
        ...SUPPLIERS.map((id) => workTab(id, sheetFav, `${SUPPLIER_NAME[id]} · Line 4 quote`)),
        { id: "bids", icon: sheetFav, title: "Line 4 Restock" },
      ],
      place: "dk",
      places:
        SUPPLIERS.map((id) =>
          workPage(
            id,
            "purchasing.northstar.internal",
            `/quotes/line-4/${id}`,
            sheetFav,
            quote(id, task),
          ),
        ).join("") +
        appPlace("bids", {
          icon: sheetFav,
          name: "Bid Desk",
          computer: studio,
          page: workbook(),
          watch: watchBar("Bid Desk", studio),
        }),
    }),
  );

// The canvas is the window and a margin of the pane around its top left corner.
const W = 1180;
const H = 840;
/** The window's corner on the pane, its sidebar of signed-in tabs, and the page beside it. */
const opening = { x: -46, y: -46, w: 1010, h: 850 };
const openingCompact = { x: -26, y: -26, w: 746, h: 516 };
/** The workbook, close enough to read every price. */
const sheet = { x: 252, y: 4, w: 912, h: 722 };
const sheetCompact = { x: 258, y: 62, w: 910, h: 642 };
/** The whole workbook, from the quantity cell to the bar under it that says whose turn it is. */
const stepIn = { x: 256, y: 136, w: 924, h: 716 };
const takeCompact = { x: 246, y: 188, w: 940, h: 660 };
const quantity = { x: 254, y: 128, w: 632, h: 470 };
const quantityCompact = { x: 258, y: 162, w: 480, h: 330 };
/** A phone holds the quantity and the price columns through to the cheapest source. */
const columnsCompact = { x: 270, y: 216, w: 726, h: 504 };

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

/** Run the row changes and the cursor together so a seek cancels both. */
async function scanRows(ctx: Ctx, ms: number, visit: (r: number) => void): Promise<void> {
  for (let r = 0; r < PARTS.length; r++) {
    visit(r);
    await ctx.wait(ms);
  }
}

/** Gemini reads one supplier's list, row by row, from the price column. */
async function readList(ctx: Ctx, id: SupplierId): Promise<void> {
  selectTab(ctx, id);
  identify(ctx, id, task);
  const page = ctx.all(`.sp--${id}`);
  await ctx.wait(260);
  await aim(ctx, page, ".sp__priceHead", 0.02, 0.55);
  await Promise.all([
    aim(ctx, page, `tr[data-r="${PARTS.length - 1}"] .sp__price`, 0.02, 0.5),
    scanRows(ctx, 70, (r) => ctx.cls(`.sp--${id} tr[data-r="${r}"]`, "is-read")),
  ]);
  await ctx.wait(160);
}

/** ...and writes that column of the workbook. */
async function writeColumn(ctx: Ctx, id: SupplierId, qty: number): Promise<void> {
  const col = SUPPLIER_COL[id];
  const i = SUPPLIERS.indexOf(id);
  const unit = prices(qty);
  select(ctx, `${col}${FIRST_ROW}`);
  await ctx.wait(130);
  select(ctx, `${col}${FIRST_ROW}`, `${col}${LAST_ROW}`);
  formula(ctx, `${unit[0]![i]}`);
  await scanRows(ctx, 62, (r) => put(ctx, `${col}${FIRST_ROW + r}`, usd(unit[r]![i]!)));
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

/** Marks each part's cheapest price with a green highlight, as conditional formatting does. */
function markBest(ctx: Ctx, m: Mix): void {
  PARTS.forEach((_, r) => {
    for (const id of SUPPLIERS)
      ctx.cls(`.xl [data-cell="${SUPPLIER_COL[id]}${FIRST_ROW + r}"]`, "is-good", m.from[r] === id);
  });
}

async function writeBest(ctx: Ctx, m: Mix, flash = "is-new"): Promise<void> {
  select(ctx, `E${FIRST_ROW}`, `F${LAST_ROW}`);
  formula(ctx, `=MIN(B${FIRST_ROW}:D${FIRST_ROW})`);
  PARTS.forEach((_, r) => {
    for (const id of SUPPLIERS)
      ctx.cls(`.xl [data-cell="${SUPPLIER_COL[id]}${FIRST_ROW + r}"]`, "is-good", false);
  });
  await scanRows(ctx, 70, (r) => {
    put(ctx, `E${FIRST_ROW + r}`, usd(m.best[r]!), flash);
    put(ctx, `F${FIRST_ROW + r}`, SUPPLIER_NAME[m.from[r]!], flash);
    ctx.cls(`.xl [data-cell="${SUPPLIER_COL[m.from[r]!]}${FIRST_ROW + r}"]`, "is-good");
  });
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
  async run(ctx) {
    ctx.cls(".sc", "is-compact", isCompact(ctx));
    selectTab(ctx, "dk");
    selectRow(ctx, task.id);
    ctx.set(XL, "ctl", "agent");
    select(ctx, "B2");
    await frame(ctx, opening, openingCompact);
    await ctx.wait(500);
    // A phone can't hold the tabs and the price column at once: show the tabs, then the list.
    if (isCompact(ctx)) await ctx.frame(sheetCompact, 900);

    // Read the three quotes in sequence, then stay in one workbook for the handoff.
    for (const id of SUPPLIERS) await readList(ctx, id);
    selectTab(ctx, "bids");
    identify(ctx, "bids", task);
    await frame(ctx, sheet, sheetCompact, 850);
    for (const id of SUPPLIERS) await writeColumn(ctx, id, 500);

    // The cheapest source for every part, and what the mix saves.
    const at500 = mix(500);
    await writeBest(ctx, at500);
    await writeTotals(ctx, null, at500);
    await ctx.wait(600);

    // Use the same takeover control as the app watch pane. The worksheet stays in place.
    await frame(ctx, stepIn, takeCompact, 760);
    await ctx.wait(600);
    await enterHand(ctx, `.xl [data-cell="F${TOTAL_ROW}"]`);
    await clickOn(ctx, `${XL} .pl__take`);
    ctx.set(XL, "ctl", "you");
    await Promise.all([
      clickOn(ctx, '.xl [data-cell="B2"]', 0.4, 0.55),
      frame(ctx, quantity, quantityCompact, 820),
    ]);
    select(ctx, "B2");
    ctx.cls('.xl [data-cell="B2"]', "is-editing");
    await ctx.type('.xl [data-cell="B2"], .xl__f', "2500", { cps: 12 });
    await ctx.wait(260);
    ctx.cls('.xl [data-cell="B2"]', "is-editing", false);
    put(ctx, "B2", "2,500", "is-recalc");
    select(ctx, "B3");
    formula(ctx, "");

    await ctx.wait(560);
    ctx.cls(YOU, "is-on", false);
    ctx.set(XL, "ctl", "agent");
    await frame(ctx, stepIn, columnsCompact, 850);

    // The agent resumes at the new quantity and replaces the price block.
    const at2500 = mix(2500);
    const unit = prices(2500);
    select(ctx, `B${FIRST_ROW}`, `D${LAST_ROW}`);
    formula(ctx, String(unit[0]![0]));
    await scanRows(ctx, 85, (r) =>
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
    select(ctx, `E${SAVED_ROW}`);
    formula(ctx, `=MIN(B${TOTAL_ROW}:D${TOTAL_ROW})-E${TOTAL_ROW}`);
    await ctx.wait(1550);
  },
};

export function mountLightSplit(el: HTMLElement): void {
  mountScene(el, {
    label:
      "Gemini reads three private quotes from DigiKey, Mouser and Arrow in Maya’s purchasing portal, and fills a local bid sheet with every price and the cheapest supplier for each part. Maya takes over, changes the quantity from 500 to 2,500 and hands the sheet back to Gemini, who updates the prices and highlights the new savings.",
    width: W,
    height: H,
    render,
    chapters: [restock],
  });
}
