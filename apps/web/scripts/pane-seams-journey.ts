/**
 * The seams that size the sidebar, the docked conversation and Tabs, in headless Chromium
 * against the mock Host: the production web build and real pointer input. Each is a gap with no
 * line; a pill finds the pointer after a moment and follows it; held, its pane follows the pointer
 * with React committing almost nothing; past a limit the pane gives and springs back; it catches
 * at the default, and the conversation at an even split with the place, which it keeps as the
 * window and the sidebar change; pulled far enough, the sidebar and the conversation hide and
 * come back at the width kept; a double-click springs home, or lands at once for reduced motion.
 * And every gap between surfaces is the one gutter, whatever stands beside the sheet. Screenshots
 * of each state land in the artifact directory.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { BrowserContext, Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_PANE_SEAMS_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-pane-seams-evidence"),
);
await mkdir(artifactDirectory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const web = await openMockWeb("opensteer-pane-seams-web");

const sidebar = {
  name: "Resize navigation sidebar",
  pane: ".sidebar",
  min: 224,
  max: 360,
  home: 248,
};
const dock = {
  name: "Resize conversation",
  pane: ".workspace__conversation",
  min: 340,
  home: 400,
};
const sheetFloor = 240;

/**
 * Counts, while a pane's seam is held, React commits and renders of the two components that own
 * a seam's pane: the one drawing `.app-shell` and the one drawing `.workspace`. Neither may render
 * for a held seam. Other components may: a toolbar or composer that folds to fit renders as its
 * width crosses a fold. A component rendered when the fiber that holds it is a new one that
 * performed work (React's flag 1), as React DevTools tells it.
 */
const commitCounter = `(() => {
  globalThis.__heldCommits = 0;
  globalThis.__heldOwnerRenders = 0;
  const last = new Map();
  const ownerOf = (root, element) => {
    const stack = [root.current];
    while (stack.length) {
      const fiber = stack.pop();
      if (fiber.stateNode === element) {
        let up = fiber.return;
        while (up && typeof up.type !== "function") up = up.return;
        return up;
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return null;
  };
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject() { return 1; },
    onCommitFiberRoot(_, root) {
      const held = !!document.querySelector(".pane-resize-handle[data-resizing]");
      if (held) globalThis.__heldCommits++;
      for (const selector of [".app-shell", ".workspace"]) {
        const element = document.querySelector(selector);
        const owner = element ? ownerOf(root, element) : null;
        if (held && owner && owner !== last.get(selector) && (owner.flags & 1) === 1)
          globalThis.__heldOwnerRenders++;
        last.set(selector, owner);
      }
    },
    onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, checkDCE() {},
  };
})();`;

/** A page on the mock Host's Home, before any place is open. */
async function openHome(context: BrowserContext): Promise<Page> {
  await context.route(
    (url) => url.origin !== web.origin,
    (route) => route.fulfill({ body: "", status: 204 }),
  );
  await context.addInitScript("globalThis.__name = (value) => value;");
  await context.addInitScript(commitCounter);
  const page = await context.newPage();
  await page.goto(web.origin);
  return page;
}

async function openWork(context: BrowserContext): Promise<Page> {
  const page = await openHome(context);
  const tab = page.locator('.side-tab[data-kind="page"]').first();
  await tab.waitFor();
  await tab.locator(".side-tab__main").click();
  await page.locator(".workspace--work .place").waitFor();
  await page.getByRole("separator", { name: dock.name }).waitFor();
  await settle(page);
  return page;
}

async function settle(page: Page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((animation) =>
          Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)),
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  await page.waitForTimeout(150);
}

const widthOf = (page: Page, selector: string) =>
  page.evaluate(
    (selector) => document.querySelector(selector)!.getBoundingClientRect().width,
    selector,
  );

/** The seam's middle, on screen. */
async function seamAt(page: Page, name: string) {
  const box = (await page.getByRole("separator", { name, exact: true }).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

/** The pill: how visible it is and where its middle stands. */
const pill = (page: Page, name: string) =>
  page.evaluate((name) => {
    const seam = document.querySelector(`[aria-label="${name}"]`)!;
    const element = seam.querySelector(".seam__pill")!;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    // How long its opacity waits before it moves: a pointer only passing never sees it.
    const properties = style.transitionProperty.split(",").map((each) => each.trim());
    const delays = style.transitionDelay.split(",").map((each) => parseFloat(each));
    const at = properties.indexOf("opacity");
    return {
      opacity: Number(style.opacity),
      opacityDelay: at === -1 ? 0 : (delays[at % delays.length] ?? 0),
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      height: rect.height,
      color: style.backgroundColor,
      edge: seam.getAttribute("data-edge"),
    };
  }, name);

/** Samples `selector`'s width every frame until `ms` pass. */
const sampleWidths = (page: Page, selector: string, ms: number) =>
  page.evaluate(
    ({ selector, ms }) =>
      new Promise<number[]>((resolve) => {
        const widths: number[] = [];
        const start = performance.now();
        const tick = () => {
          widths.push(Math.round(document.querySelector(selector)!.getBoundingClientRect().width));
          if (performance.now() - start < ms) requestAnimationFrame(tick);
          else resolve(widths);
        };
        requestAnimationFrame(tick);
      }),
    { selector, ms },
  );

/**
 * `selector`'s width in every frame of a spring, up to the one that lands: a spring needs its
 * number of frames, so a slow machine takes longer over it. The page wears `is-resizing-pane`
 * until every seam rests, and may ease the last pixel after that: `settle` waits for it. A spring
 * that never lands ends the list after ten seconds.
 */
const springWidths = (page: Page, selector: string) =>
  page.evaluate(
    (selector) =>
      new Promise<number[]>((resolve) => {
        const widths: number[] = [];
        const start = performance.now();
        const tick = () => {
          widths.push(Math.round(document.querySelector(selector)!.getBoundingClientRect().width));
          const moving = document.documentElement.classList.contains("is-resizing-pane");
          if (moving && performance.now() - start < 10_000) requestAnimationFrame(tick);
          else resolve(widths);
        };
        requestAnimationFrame(tick);
      }),
    selector,
  );

/** Presses the seam, moves by `dx` in steps (sampling the pane each step), and holds. */
async function hold(page: Page, name: string, pane: string, dx: number, steps = 12) {
  const at = await seamAt(page, name);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  const widths: number[] = [];
  const counted = () =>
    page.evaluate(() => {
      const held = globalThis as { __heldCommits?: number; __heldOwnerRenders?: number };
      return { commits: held.__heldCommits ?? 0, ownerRenders: held.__heldOwnerRenders ?? 0 };
    });
  const before = await counted();
  const frames = page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        let count = 0;
        const tick = () => {
          count++;
          if (document.querySelector(".pane-resize-handle[data-resizing]"))
            requestAnimationFrame(tick);
          else resolve(count);
        };
        requestAnimationFrame(tick);
      }),
  );
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(at.x + (dx * step) / steps, at.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    widths.push(await widthOf(page, pane));
  }
  return {
    widths,
    async release() {
      const after = await counted();
      await page.mouse.up();
      return {
        commits: after.commits - before.commits,
        ownerRenders: after.ownerRenders - before.ownerRenders,
        frames: await frames,
      };
    },
  };
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(artifactDirectory, name) });

/**
 * Every gap around the sheet (the place, its tab strip above it, or the conversation alone) and
 * around what the panes on the ground draw, with the gutter they should each be.
 */
const measureGaps = (page: Page) =>
  page.evaluate(() => {
    const box = (selector: string) => {
      const element = [...document.querySelectorAll(selector)].find(
        (each) =>
          each.getClientRects().length > 0 && getComputedStyle(each).visibility !== "hidden",
      );
      return element ? element.getBoundingClientRect() : null;
    };
    const gutter = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--sheet-gutter"),
    );
    const work = !!document.querySelector(".workspace--work");
    const sheet = box(work ? ".place" : ".workspace__conversation")!;
    const strip = work ? box(".tab-strip") : null;
    const gaps: Record<string, number> = {
      "sheet to the window's top": (strip ?? sheet).top,
      "sheet to the window's bottom": innerHeight - sheet.bottom,
    };
    // The sidebar's rimmed Tabs and its footer's line, or the window's edge.
    const sidebarShown = !document.querySelector(".app-shell--sidebar-collapsed");
    const tabs = sidebarShown ? box(".sidebar .side-section--tabs") : null;
    const footer = sidebarShown ? box(".sidebar .sidebar__footer") : null;
    if (tabs && footer) {
      gaps["window's edge to Tabs' rim"] = tabs.left;
      gaps["Tabs' rim to the sheet"] = sheet.left - tabs.right;
      gaps["window's edge to the sidebar's foot"] = footer.left;
      gaps["sidebar's foot to the sheet"] = sheet.left - footer.right;
    } else gaps["window's edge to the sheet"] = sheet.left;
    // The docked conversation's head (its line) and its rimmed composer, or the window's edge.
    const docked = work && !document.querySelector(".workspace--dock-closed");
    const head = docked ? box(".workspace__conversation .conv-header") : null;
    const composer = docked ? box(".workspace__conversation .composer") : null;
    let composerInsets: { fromSheet: number; fromWindow: number } | null = null;
    if (docked) {
      gaps["sheet to the conversation's head"] = head!.left - sheet.right;
      gaps["conversation's head to the window's edge"] = innerWidth - head!.right;
      composerInsets = {
        fromSheet: composer!.left - sheet.right,
        fromWindow: innerWidth - composer!.right,
      };
    } else gaps["sheet to the window's edge"] = innerWidth - sheet.right;
    const seams = [...document.querySelectorAll('.seam[aria-orientation="vertical"]')]
      .filter((seam) => getComputedStyle(seam).visibility !== "hidden")
      .map((seam) => {
        const rect = seam.getBoundingClientRect();
        const left = seam.getAttribute("data-pane-side") === "left";
        // A seam lies exactly over the sheet's gutter, off the sheet itself.
        return left
          ? { offSheet: sheet.left - rect.right, width: rect.width }
          : { offSheet: rect.left - sheet.right, width: rect.width };
      });
    return { gutter, gaps, composerInsets, seams };
  });

/** Checks one layout: each gap one gutter, each seam over a gutter, the composer centred. */
async function expectGutters(page: Page, state: string) {
  await settle(page);
  const observed = { state, ...(await measureGaps(page)) };
  for (const [name, gap] of Object.entries(observed.gaps))
    expectThat(
      observed,
      Math.abs(gap - observed.gutter) < 0.5,
      `${state}: ${name} is ${gap}px, not the gutter`,
    );
  for (const seam of observed.seams)
    expectThat(
      observed,
      Math.abs(seam.offSheet) < 0.5 && Math.abs(seam.width - observed.gutter) < 0.5,
      `${state}: a seam does not lie over the sheet's gutter`,
    );
  const composer = observed.composerInsets;
  expectThat(
    observed,
    !composer || Math.abs(composer.fromSheet - composer.fromWindow) < 0.5,
    `${state}: the docked composer stands nearer one side than the other`,
  );
  await shot(page, `gaps-${state.replaceAll(/[^a-z0-9]+/g, "-")}.png`);
  return observed;
}

try {
  const context = await web.browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await openWork(context);

  await check("a seam is a gap with nothing drawn at rest", async () => {
    await page.mouse.move(700, 450);
    await page.waitForTimeout(300);
    const observed = await page.evaluate(() => {
      const side = document
        .querySelector('[aria-label="Resize navigation sidebar"]')!
        .getBoundingClientRect();
      const sidebar = document.querySelector(".sidebar")!.getBoundingClientRect();
      const place = document.querySelector(".place")!.getBoundingClientRect();
      const pills = [...document.querySelectorAll(".seam__pill, .seam__light")].map((element) =>
        Number(getComputedStyle(element).opacity),
      );
      return { seamWidth: side.width, gap: place.left - sidebar.right, pills };
    });
    expectThat(observed, observed.seamWidth === 6, "the sidebar's seam is not the sheets' gutter");
    expectThat(
      observed,
      Math.abs(observed.gap - 6) < 0.5,
      "the place does not stand a gutter off the sidebar",
    );
    expectThat(
      observed,
      observed.pills.every((opacity) => opacity === 0),
      "a pill shows at rest",
    );
    await shot(page, "01-rest.png");
    return observed;
  });

  await check(
    "reached for, the pill waits a moment, then finds and follows the pointer",
    async () => {
      const at = await seamAt(page, dock.name);
      await page.mouse.move(at.x, 300);
      const passing = await pill(page, dock.name);
      await page.waitForTimeout(400);
      const shown = await pill(page, dock.name);
      await page.mouse.move(at.x, 520, { steps: 4 });
      await page.waitForTimeout(300);
      const followed = await pill(page, dock.name);
      await shot(page, "02-dock-hover.png");
      const observed = { passing, shown, followed };
      // Pointed at, the pill waits before it draws; read at once, it has not begun to.
      expectThat(
        observed,
        passing.opacityDelay >= 0.08 && passing.opacity < 1,
        "the pill draws for a pointer only passing",
      );
      expectThat(observed, shown.opacity === 1, "the pill does not show for a pointer that stays");
      expectThat(observed, Math.abs(shown.y - 300) < 2, "the pill is not at the pointer");
      expectThat(observed, Math.abs(followed.y - 520) < 2, "the pill does not follow the pointer");
      expectThat(observed, Math.abs(shown.x - at.x) < 1, "the pill is not centred in the gap");
      return observed;
    },
  );

  await check("held, the sidebar follows the pointer without rendering the shell", async () => {
    const start = await widthOf(page, sidebar.pane);
    const held = await hold(page, sidebar.name, sidebar.pane, 60, 20);
    const lit = await pill(page, sidebar.name);
    await shot(page, "03-sidebar-held.png");
    const { commits, ownerRenders, frames } = await held.release();
    await settle(page);
    const end = await widthOf(page, sidebar.pane);
    const stored = await page.evaluate(() => localStorage.getItem("opensteer.sidebar-width"));
    const observed = {
      start,
      end,
      stored,
      widths: held.widths,
      commits,
      ownerRenders,
      frames,
      lit,
    };
    expectThat(
      observed,
      held.widths.at(-1) === start + 60,
      "the sidebar did not follow the pointer",
    );
    expectThat(
      observed,
      new Set(held.widths).size >= 15,
      "the sidebar did not move a frame at a time",
    );
    expectThat(
      observed,
      end === start + 60 && stored === String(start + 60),
      "the width is not kept",
    );
    expectThat(observed, lit.opacity === 1 && lit.height > 40, "the held pill is not lit and long");
    expectThat(observed, ownerRenders === 0, "the shell or the workspace rendered while held");
    expectThat(observed, commits < held.widths.length, "React committed for every frame it moved");
    return observed;
  });

  await check(
    "held, the conversation follows the pointer without rendering the workspace",
    async () => {
      const start = await widthOf(page, dock.pane);
      const held = await hold(page, dock.name, dock.pane, -320, 20);
      const { commits, ownerRenders, frames } = await held.release();
      await settle(page);
      const end = await widthOf(page, dock.pane);
      const observed = { start, end, widths: held.widths, commits, ownerRenders, frames };
      expectThat(observed, held.widths.at(-1) === start + 320, "the conversation did not follow");
      expectThat(observed, end === start + 320, "the width is not kept");
      expectThat(observed, ownerRenders === 0, "the shell or the workspace rendered while held");
      return observed;
    },
  );

  await check("a narrow window limits the dock without replacing its saved width", async () => {
    const kept = await widthOf(page, dock.pane);
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 900, height: viewport.height });
    await settle(page);
    const limited = await widthOf(page, dock.pane);
    const middle = await widthOf(page, ".place");
    const seam = page.getByRole("separator", { name: dock.name });
    await seam.press("ArrowLeft");
    const stored = await page.evaluate(() => localStorage.getItem("opensteer.dock-width"));
    await page.setViewportSize(viewport);
    await settle(page);
    const restored = await widthOf(page, dock.pane);
    const observed = { kept, limited, middle, stored, restored };
    expectThat(observed, limited < kept && middle === sheetFloor, "the tab lost its minimum width");
    expectThat(observed, stored === String(kept) && restored === kept, "the dock lost its width");
    return observed;
  });

  await check("past its most the sidebar gives, then springs back to it", async () => {
    const held = await hold(page, sidebar.name, sidebar.pane, 200);
    const strained = await pill(page, sidebar.name);
    await page.mouse.up();
    const spring = await springWidths(page, sidebar.pane);
    await settle(page);
    const end = await widthOf(page, sidebar.pane);
    const observed = { widths: held.widths, strained: strained.edge, spring, end };
    const furthest = Math.max(...held.widths);
    expectThat(
      observed,
      furthest > sidebar.max && furthest < sidebar.max + 40,
      "it did not give a little",
    );
    expectThat(observed, strained.edge === "strain", "the pill does not strain");
    expectThat(observed, end === sidebar.max, "it did not settle at its most");
    expectThat(observed, new Set(spring).size >= 3, "it jumped back instead of springing");
    return observed;
  });

  await check("it catches at its default on the way past", async () => {
    const start = await widthOf(page, sidebar.pane);
    const held = await hold(page, sidebar.name, sidebar.pane, sidebar.home + 4 - start, 30);
    await held.release();
    await settle(page);
    const end = await widthOf(page, sidebar.pane);
    expectThat({ start, end }, end === sidebar.home, "it did not catch at the default");
    return { start, end };
  });

  await check("a double-click springs home; the keys still step at once", async () => {
    const seam = page.getByRole("separator", { name: dock.name, exact: true });
    await seam.focus();
    await page.keyboard.press("End");
    const keyed = await widthOf(page, dock.pane);
    const middle = await widthOf(page, ".place");
    const max = Number(await seam.getAttribute("aria-valuemax"));
    await seam.dblclick();
    const spring = await springWidths(page, dock.pane);
    await settle(page);
    const end = await widthOf(page, dock.pane);
    const observed = { keyed, max, middle, spring, end };
    expectThat(
      observed,
      keyed === max && middle === sheetFloor,
      "End did not reach the tab's floor",
    );
    expectThat(observed, end === dock.home, "the double-click did not land at the default");
    expectThat(observed, new Set(spring).size >= 4, "the double-click jumped instead of springing");
    return observed;
  });

  await check("it catches at an even split and keeps it as the room changes", async () => {
    const fresh = await web.browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await openWork(fresh);
    const seam = page.getByRole("separator", { name: dock.name, exact: true });
    /** How far the seam stands from the room's middle, and the two sides it divides. */
    const split = () =>
      page.evaluate((name) => {
        const gutter = parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue("--sheet-gutter"),
        );
        const room = document.querySelector(".workspace")!.getBoundingClientRect();
        const seam = document.querySelector(`[aria-label="${name}"]`)!.getBoundingClientRect();
        const place = document.querySelector(".place")!.getBoundingClientRect();
        const conversation = document
          .querySelector(".workspace__conversation")!
          .getBoundingClientRect();
        return {
          offMiddle: seam.left + seam.width / 2 - (room.left + room.width / 2),
          place: place.width,
          // The conversation keeps one gutter from the window's edge, as the place does from the
          // sidebar's.
          conversation: conversation.width - gutter,
          dock: conversation.width,
          stored: localStorage.getItem("opensteer.dock-width"),
        };
      }, dock.name);
    const even = (state: Awaited<ReturnType<typeof split>>) =>
      Math.abs(state.offMiddle) <= 1 &&
      Math.abs(state.place - state.conversation) <= 1 &&
      state.stored === "half";

    // Let go a few pixels short of the middle: the seam catches there.
    const at = await seamAt(page, dock.name);
    const room = (await page.locator(".workspace").boundingBox())!;
    const held = await hold(page, dock.name, dock.pane, room.x + room.width / 2 - at.x + 4, 20);
    await held.release();
    await settle(page);
    const caught = await split();
    await shot(page, "08-dock-even.png");
    // The sidebar's seam moves the room: the split stays even as it moves, and the workspace
    // renders no frame of it.
    const sidebarHeld = await hold(page, sidebar.name, sidebar.pane, 40);
    const sidebarMoving = await split();
    const { ownerRenders } = await sidebarHeld.release();
    await settle(page);
    const sidebarMoved = await split();
    // Clicked while the sidebar still springs back from past its most, the dock's seam changes
    // nothing, though the dock has moved since the workspace last rendered.
    const springing = await hold(page, sidebar.name, sidebar.pane, 200);
    await springing.release();
    const stillSpringing = await page.evaluate(() =>
      document.documentElement.classList.contains("is-resizing-pane"),
    );
    const clickAt = await seamAt(page, dock.name);
    await page.mouse.click(clickAt.x, clickAt.y);
    await settle(page);
    const clicked = await split();
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await settle(page);
    const sidebarAway = await split();
    await page.setViewportSize({ width: 1000, height: 800 });
    await settle(page);
    const narrower = await split();
    await page.reload();
    await seam.waitFor();
    await settle(page);
    const reloaded = await split();
    // Dragged off it, the dock keeps pixels again; a key's step stops at the even split.
    const off = await hold(page, dock.name, dock.pane, -50);
    await off.release();
    await settle(page);
    const dragged = await split();
    for (let press = 0; press < 3; press++) await seam.press("ArrowRight");
    const keyed = await split();
    // Where the even split stands at the default, a double-click is still a reset to it.
    await page.setViewportSize({ width: 806, height: 800 });
    await settle(page);
    const together = await split();
    await seam.dblclick();
    await settle(page);
    const reset = await split();
    await fresh.close();
    const observed = {
      caught,
      sidebarMoving,
      sidebarMoved,
      ownerRenders,
      stillSpringing,
      clicked,
      sidebarAway,
      narrower,
      reloaded,
      dragged,
      keyed,
      together,
      reset,
    };
    expectThat(observed, even(caught), "the seam did not catch at the even split");
    expectThat(
      observed,
      // The sidebar widened by 40: each side gives half.
      even(sidebarMoving) && even(sidebarMoved) && sidebarMoved.place === caught.place - 20,
      "the sidebar's seam did not keep the split even",
    );
    expectThat(observed, ownerRenders === 0, "the workspace rendered while the sidebar moved");
    expectThat(observed, even(clicked), "a click on the dock's seam lost the even split");
    expectThat(
      observed,
      even(sidebarAway) && sidebarAway.place > caught.place,
      "putting the sidebar away did not keep the split even",
    );
    expectThat(observed, even(narrower), "a narrower window did not keep the split even");
    expectThat(observed, even(reloaded), "the even split did not survive a reload");
    expectThat(
      observed,
      dragged.stored === String(reloaded.dock + 50),
      "dragged off the even split, the dock did not keep its width",
    );
    expectThat(observed, even(keyed), "the keys stepped past the even split");
    expectThat(
      observed,
      even(together) && together.dock === dock.home && reset.stored === String(dock.home),
      "where the even split is the default, a double-click did not reset to the default",
    );
    return observed;
  });

  await check(
    "pulled far enough, the sidebar offers to hide, hides, and comes back as kept",
    async () => {
      const kept = await widthOf(page, sidebar.pane);
      const held = await hold(page, sidebar.name, sidebar.pane, -(kept - sidebar.min) - 110);
      const hint = await page.evaluate(() => {
        const element = document.querySelector(
          '[aria-label="Resize navigation sidebar"] .seam__hint',
        )!;
        return { opacity: Number(getComputedStyle(element).opacity), text: element.textContent };
      });
      await page.waitForTimeout(250);
      await shot(page, "04-sidebar-offers-to-hide.png");
      await held.release();
      await settle(page);
      const hidden = await page.evaluate(() => ({
        collapsed: !!document.querySelector(".app-shell--sidebar-collapsed"),
        seam: !!document.querySelector('[aria-label="Resize navigation sidebar"]'),
      }));
      await page.locator(".sidebar__restore").first().click();
      await settle(page);
      const back = await widthOf(page, sidebar.pane);
      const observed = { kept, hint, hidden, back };
      expectThat(observed, hint.text === "Release to hide", "the seam does not say it will hide");
      expectThat(observed, hidden.collapsed && !hidden.seam, "letting go did not hide the sidebar");
      expectThat(observed, back === kept, "the sidebar came back at the width it was dragged to");
      return observed;
    },
  );

  await check("pulled far enough, the conversation hides and comes back as kept", async () => {
    const kept = await widthOf(page, dock.pane);
    const held = await hold(page, dock.name, dock.pane, kept - dock.min + 110);
    const edge = (await pill(page, dock.name)).edge;
    await shot(page, "05-dock-offers-to-hide.png");
    await held.release();
    await settle(page);
    const closed = await page.evaluate(() => !!document.querySelector(".workspace--dock-closed"));
    await shot(page, "06-dock-hidden.png");
    await page.locator(".workspace__middle .chat-toggle__main").click();
    await settle(page);
    const back = await widthOf(page, dock.pane);
    const observed = { kept, edge, closed, back };
    expectThat(observed, edge === "hide", "the seam did not offer to hide");
    expectThat(observed, closed, "letting go did not put the conversation away");
    expectThat(
      observed,
      back === kept,
      "the conversation came back at the width it was dragged to",
    );
    return observed;
  });

  await check("Tabs' seam shows a grabber on its rim and a light that follows", async () => {
    const split = (await page.locator(".side-split").boundingBox())!;
    const rimBefore = await page.evaluate(
      () => getComputedStyle(document.querySelector(".side-section--tabs")!).borderTopColor,
    );
    await page.mouse.move(split.x + 60, split.y + 2);
    await page.waitForTimeout(400);
    const observed = await page.evaluate(() => {
      const split = document.querySelector(".side-split")!;
      const grab = split.querySelector(".seam__pill")!.getBoundingClientRect();
      const light = split.querySelector(".seam__light")!.getBoundingClientRect();
      const tabs = document.querySelector(".side-section--tabs")!;
      return {
        fixed: split.hasAttribute("data-fixed"),
        grabOpacity: Number(getComputedStyle(split.querySelector(".seam__pill")!).opacity),
        grabX: grab.left + grab.width / 2,
        tabsX: tabs.getBoundingClientRect().left + tabs.getBoundingClientRect().width / 2,
        grabY: grab.top + grab.height / 2,
        rimY: tabs.getBoundingClientRect().top,
        lightX: light.left + light.width / 2,
        rim: getComputedStyle(tabs).borderTopColor,
      };
    });
    await page.screenshot({
      path: path.join(artifactDirectory, "07-tabs-hover.png"),
      clip: { x: 0, y: split.y - 80, width: 260, height: 160 },
    });
    const result = { ...observed, rimBefore, pointerX: split.x + 60 };
    expectThat(result, !observed.fixed, "Tabs cannot move in this window");
    expectThat(result, observed.grabOpacity === 1, "the grabber does not show");
    expectThat(result, Math.abs(observed.grabX - observed.tabsX) < 2, "the grabber is not centred");
    expectThat(
      result,
      Math.abs(observed.grabY - observed.rimY) < 2,
      "the grabber is not on the rim",
    );
    expectThat(result, Math.abs(observed.lightX - (split.x + 60)) < 3, "the light does not follow");
    expectThat(result, observed.rim !== rimBefore, "the rim does not brighten");
    return result;
  });

  await check("only wide tables and code grow beyond the reading column", async () => {
    // The mock expense report has a short table and a short code block in the same reply.
    await page.goto(`${web.origin}/tasks/thr_00000000-0000-4000-8000-000000000004?panel=browser`);
    const reply = page.locator(".transcript .msg--assistant__body .md-prose:has(table)").first();
    await reply.waitFor();
    await page.getByRole("separator", { name: dock.name }).press("End");
    await settle(page);
    const observed = await reply.evaluate((body) => {
      const scroll = body.closest(".transcript-scroll")!;
      const table = body.querySelector("table")!;
      const code = body.querySelector(".md-block")!;
      const measure = () => ({
        prose: body.querySelector("p")!.clientWidth,
        table: table.clientWidth,
        code: code.clientWidth,
        overflow: scroll.scrollWidth - scroll.clientWidth,
      });
      const short = measure();
      // Give both blocks a long unbreakable value without changing the surrounding prose.
      const long = "transaction_".repeat(20);
      table.querySelector("td")!.textContent = long;
      code.querySelector("code")!.textContent = long;
      return { short, wide: measure() };
    });
    const { short, wide } = observed;
    expectThat(
      observed,
      short.table === short.prose && short.code === short.prose,
      "short blocks left the reading column",
    );
    expectThat(
      observed,
      wide.prose === short.prose &&
        wide.table > wide.prose &&
        wide.code > wide.prose &&
        !wide.overflow,
      "wide blocks did not use the space beside the prose or scrolled the entire transcript",
    );
    return observed;
  });
  await context.close();

  await check("a wide dock survives a reload and dragging past the tab to hide it", async () => {
    const fresh = await web.browser.newContext({
      viewport: { width: 1600, height: 900 },
      reducedMotion: "reduce",
    });
    const page = await openWork(fresh);
    const seam = page.getByRole("separator", { name: dock.name });
    await seam.press("End");
    const kept = await widthOf(page, dock.pane);
    await page.reload();
    await seam.waitFor();
    await settle(page);
    const reloaded = await widthOf(page, dock.pane);
    const held = await hold(page, dock.name, dock.pane, -90);
    const edge = (await pill(page, dock.name)).edge;
    await held.release();
    await settle(page);
    const hidden = await page.locator(".workspace--talk").isVisible();
    await page.locator('.side-tab[data-kind="page"] .side-tab__main').first().click();
    await settle(page);
    const restored = await widthOf(page, dock.pane);
    await fresh.close();
    const observed = { kept, reloaded, edge, hidden, restored };
    expectThat(observed, kept > 900 && kept === reloaded, "the wide dock did not survive reload");
    expectThat(observed, edge === "hide-beside" && hidden, "the tab did not hide on release");
    expectThat(observed, restored === kept, "reopening the tab changed the dock width");
    return observed;
  });

  await check(
    "every gap between surfaces is one gutter, whatever stands beside the sheet",
    async () => {
      const fresh = await web.browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await openHome(fresh);
      await page.locator(".workspace--talk .composer").waitFor();
      const collapse = () => page.getByRole("button", { name: "Collapse sidebar" }).click();
      const restore = () => page.locator(".sidebar__restore").first().click();
      const toggleDock = () => page.locator(".workspace__middle .chat-toggle__main").click();
      const observed = [await expectGutters(page, "talk, sidebar shown")];
      await collapse();
      observed.push(await expectGutters(page, "talk, sidebar away"));
      await restore();
      await page.locator('.side-tab[data-kind="page"]').first().locator(".side-tab__main").click();
      await page.locator(".workspace--work .place").waitFor();
      observed.push(await expectGutters(page, "work, sidebar shown, dock open"));
      await toggleDock();
      observed.push(await expectGutters(page, "work, sidebar shown, dock closed"));
      await collapse();
      observed.push(await expectGutters(page, "work, sidebar away, dock closed"));
      await toggleDock();
      observed.push(await expectGutters(page, "work, sidebar away, dock open"));
      // Narrower than 1200px the sidebar is a drawer and the sheet meets the window's edge.
      await page.setViewportSize({ width: 1000, height: 800 });
      observed.push(await expectGutters(page, "work, sidebar a drawer, dock open"));
      await fresh.close();
      return { observed };
    },
  );

  await check("with reduced motion, a double-click lands at once", async () => {
    const still = await web.browser.newContext({
      viewport: { width: 1440, height: 900 },
      reducedMotion: "reduce",
    });
    const quiet = await openWork(still);
    const seam = quiet.getByRole("separator", { name: dock.name, exact: true });
    await seam.focus();
    await quiet.keyboard.press("End");
    await seam.dblclick();
    const spring = await sampleWidths(quiet, dock.pane, 120);
    await still.close();
    expectThat(
      { spring },
      spring.every((width) => width === dock.home),
      "it moved instead of landing",
    );
    return { spring };
  });
} catch (error) {
  abort(error);
} finally {
  await web.close();
  await finishJourney(artifactDirectory, checks);
}
