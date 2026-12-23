/**
 * Task drag-and-drop evidence in headless Chromium against the mock Host: the
 * production web build, real pointer and keyboard input, a video, mid-drag
 * screenshots, the list's order before and after every step, frame timing
 * while a row is lifted, and how steadily each drop lands.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright-core";
import type { MockHostClient } from "@opensteer/client/mock";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_TASK_ARRANGE_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-task-arrange-evidence/web"),
);
await mkdir(artifactDirectory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const web = await openMockWeb("opensteer-task-arrange-web");

const listSelector = ".side-section--tasks .side-list";
const pinnedHeading = "tasks:pinned";
const tasksHead = "tasks:head";

/** The task list's rows as drawn: task ids, under "Pinned" and "Tasks" for the two headings. */
async function drawn(page: Page): Promise<string[]> {
  return page.locator(listSelector).evaluate(
    (list, keys) =>
      [...list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")].flatMap((row) => {
        const key = row.dataset.motionKey!;
        if (key === keys.heading) return ["Pinned"];
        if (key === keys.head) return ["Tasks"];
        return row.dataset.threadId ? [row.dataset.threadId] : [];
      }),
    { heading: pinnedHeading, head: tasksHead },
  );
}
/** The open tasks drawn below Pinned, in order. */
async function rest(page: Page): Promise<string[]> {
  const rows = await drawn(page);
  return rows.slice(rows.indexOf("Tasks") + 1);
}
const rowAt = (page: Page, key: string) =>
  page.locator(`${listSelector} > [data-motion-key="${key}"]`);

async function box(page: Page, key: string) {
  const found = await rowAt(page, key).boundingBox();
  if (!found) throw new Error(`No row ${key}`);
  return found;
}

/** Waits for every slide and fade to end (spinners loop forever and are left), and the Home's answer. */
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

/** Presses a row, lifts it past the threshold, moves the pointer to `y`, then runs `during` and releases. */
async function drag(
  page: Page,
  key: string,
  y: number,
  options: {
    readonly during?: () => Promise<unknown>;
    readonly release?: "drop" | "escape";
    readonly x?: number;
    readonly hold?: number;
  } = {},
) {
  const from = await box(page, key);
  const start = { x: from.x + Math.min(60, from.width / 3), y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y + (y > start.y ? 8 : -8), { steps: 2 });
  await page.mouse.move(options.x ?? start.x, y, { steps: 14 });
  await page.waitForTimeout(options.hold ?? 260);
  await options.during?.();
  if (options.release === "escape") await page.keyboard.press("Escape");
  await page.mouse.up();
  await settle(page);
}

/**
 * Records where every row of the task list stands on screen from the next
 * release (or arrow key), every frame for the next 900 ms.
 */
async function watchRows(page: Page, trigger: "pointerup" | "keydown") {
  await page.evaluate(
    ({ type, selector }) => {
      const list = document.querySelector<HTMLElement>(selector)!;
      const read = () => {
        const top = list.getBoundingClientRect().top + list.clientTop;
        return {
          scroll: list.scrollTop,
          top,
          bottom: top + list.clientHeight,
          rows: [...list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")].map((row) => {
            const rect = row.getBoundingClientRect();
            return { key: row.dataset.motionKey!, top: rect.top, bottom: rect.bottom };
          }),
        };
      };
      const watch = { frames: [] as ReturnType<typeof read>[], done: false };
      Reflect.set(window, "__rows", watch);
      const start = (event: Event) => {
        if (event instanceof KeyboardEvent && !event.key.startsWith("Arrow")) return;
        window.removeEventListener(type, start, { capture: true });
        watch.frames.push(read());
        const until = performance.now() + 900;
        const tick = () => {
          watch.frames.push(read());
          if (performance.now() < until) requestAnimationFrame(tick);
          else watch.done = true;
        };
        requestAnimationFrame(tick);
      };
      window.addEventListener(type, start, { capture: true });
    },
    { type: trigger, selector: listSelector },
  );
}

/**
 * How the list went from the watched release on: how far any row but `moved`
 * jumped in the first frame (it must slide from where it stood), whether any
 * row moved after the slide's end, and whether `moved` landed whole in view.
 */
async function rowsAfter(page: Page, moved: string) {
  await page.waitForFunction(() => (Reflect.get(window, "__rows") as { done: boolean }).done);
  const { frames } = await page.evaluate(
    () =>
      Reflect.get(window, "__rows") as {
        frames: {
          scroll: number;
          top: number;
          bottom: number;
          rows: { key: string; top: number; bottom: number }[];
        }[];
      },
  );
  const [release, first] = frames;
  const last = frames.at(-1)!;
  const jolt = Math.max(
    0,
    ...release!.rows
      .filter((row) => row.key !== moved)
      .map((row) => {
        const then = first!.rows.find((entry) => entry.key === row.key);
        return then ? Math.abs(then.top - row.top) : 0;
      }),
  );
  // The slide takes 240 ms; after 500 ms nothing may still be moving.
  const late = frames.slice(Math.floor(frames.length * 0.6));
  const restless = late.some((frame, index) =>
    index === 0
      ? false
      : frame.rows.some((row) => {
          const then = late[index - 1]!.rows.find((entry) => entry.key === row.key);
          return then !== undefined && Math.abs(then.top - row.top) > 0.5;
        }),
  );
  const landed = last.rows.find((row) => row.key === moved);
  return {
    frames: frames.length,
    jolt: Math.round(jolt * 10) / 10,
    restless,
    inView: !!landed && landed.top >= last.top - 0.5 && landed.bottom <= last.bottom + 0.5,
  };
}

function expectSteady(observed: Awaited<ReturnType<typeof rowsAfter>>, what: string) {
  expectThat(observed, observed.jolt <= 2, `${what}: the rows jumped as it landed`);
  expectThat(observed, !observed.restless, `${what}: the rows never came to rest`);
  expectThat(observed, observed.inView, `${what}: the moved row did not land in view`);
}

/**
 * Counts React commits, rows added, removed or reordered in the list, and
 * frame intervals and long tasks while a row is lifted during `run`. Frame
 * timing is evidence only, as in the tab-drag journey: a shared runner's frames
 * say little about the code. What keeps a drag smooth is asserted instead: no
 * render and no row moved in the DOM while a row is lifted.
 */
async function observe(page: Page, run: () => Promise<void>) {
  await page.evaluate((selector) => {
    const list = document.querySelector(selector)!;
    const state = {
      lifted: false,
      childChanges: 0,
      renders: 0,
      rendersAt: 0,
      frames: [] as number[],
      longTasks: [] as number[],
    };
    const renders = () => (globalThis as unknown as { __renders?: number }).__renders ?? 0;
    Reflect.set(window, "__drag", state);
    new MutationObserver((records) => {
      if (!state.lifted) return;
      for (const record of records) if (record.type === "childList") state.childChanges++;
    }).observe(list, { childList: true });
    new MutationObserver(() => {
      const lifted = list.hasAttribute("data-sorting");
      if (lifted && !state.lifted) state.rendersAt = renders();
      if (!lifted && state.lifted) state.renders += renders() - state.rendersAt;
      state.lifted = lifted;
    }).observe(list, { attributes: true, attributeFilter: ["data-sorting"] });
    new PerformanceObserver((entries) => {
      for (const entry of entries.getEntries()) state.longTasks.push(entry.duration);
    }).observe({ type: "longtask", buffered: false });
    let last = performance.now();
    const tick = (now: number) => {
      if (state.lifted) state.frames.push(now - last);
      last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, listSelector);
  await run();
  return page.evaluate(() => {
    const state = Reflect.get(window, "__drag") as {
      childChanges: number;
      renders: number;
      frames: number[];
      longTasks: number[];
    };
    const sorted = [...state.frames].sort((a, b) => a - b);
    return {
      childChanges: state.childChanges,
      renders: state.renders,
      frames: sorted.length,
      p95: Math.round((sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 10) / 10,
      worst: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
      longTasks: state.longTasks,
    };
  });
}

async function openWorld(world: "busy" | "stress") {
  const context = await web.browser.newContext({
    viewport: { width: 1440, height: 1000 },
    recordVideo: {
      dir: path.join(artifactDirectory, `video-${world}`),
      size: { width: 1440, height: 1000 },
    },
  });
  await context.route(
    (url) => url.origin !== web.origin,
    (route) => route.fulfill({ body: "", status: 204 }),
  );
  await context.addInitScript("globalThis.__name = (value) => value;");
  // Counts React commits that rendered any component but a site icon settling, through the
  // DevTools hook React reports every commit to.
  await context.addInitScript(`(() => {
    const icon = (fiber) => {
      for (let host = fiber.return; host; host = host.return)
        if (host.tag === 5) return !!host.stateNode.closest?.(".place-mark, .site-mark");
      return false;
    };
    const rendered = (fiber) => {
      for (let node = fiber; node; node = node.sibling) {
        if (node.flags & 1 && [0, 1, 11, 14, 15].includes(node.tag) && !icon(node)) return true;
        if (node.child && (!node.alternate || node.child !== node.alternate.child) && rendered(node.child))
          return true;
      }
      return false;
    };
    globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true, renderers: new Map(), inject() { return 1; },
      onCommitFiberRoot(_id, root) {
        if (rendered(root.current.child)) globalThis.__renders = (globalThis.__renders ?? 0) + 1;
      },
      onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, checkDCE() {},
    };
  })();`);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/?mock-world=${world}`);
  await page.locator(`${listSelector} > .side-task`).first().waitFor();
  // The world stops moving on its own, so every change during a drag is one a check makes.
  await page.evaluate(() =>
    (Reflect.get(window, "opensteerMock") as { scriptPlaces(): unknown }).scriptPlaces(),
  );
  await settle(page);
  return { context, page, errors };
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(artifactDirectory, name) });

/** Pins or unpins a task from its row's menu. */
async function menu(page: Page, id: string, action: "pin" | "unpin") {
  await rowAt(page, id).locator(".side-task__main").click({ button: "right" });
  await page.locator(`[data-action="${action}"]`).click();
  await settle(page);
}

/** The Home's own record of a task's place, read after its answer has landed. */
const homePlace = (page: Page, id: string) =>
  page.evaluate((threadId) => {
    const thread = (Reflect.get(window, "opensteerMock") as MockHostClient)
      .getSnapshot()
      .threads.find((entry) => entry.id === threadId);
    return { pinned: thread?.pinned ?? false, orderKey: thread?.orderKey ?? null };
  }, id);

try {
  const { context, page, errors } = await openWorld("busy");

  await check(
    "a task dragged down two rows lands there, sliding, with no render while lifted",
    async () => {
      const before = await rest(page);
      const [first, , third] = before;
      const target = await box(page, third!);
      await watchRows(page, "pointerup");
      const motion = await observe(page, () =>
        drag(page, first!, target.y + target.height / 2 + 2, {
          during: () => shot(page, "drag-down-mid.png"),
        }),
      );
      const steady = await rowsAfter(page, first!);
      const after = await rest(page);
      expectThat(
        { before: before.slice(0, 4), after: after.slice(0, 4) },
        after.indexOf(first!) === 2 && after[0] === before[1] && after[1] === before[2],
        "the task did not land two rows down",
      );
      expectThat(
        motion,
        motion.childChanges === 0,
        "rows were added, removed or reordered mid-drag",
      );
      expectThat(motion, motion.renders <= 2, "React rendered while the row was lifted");
      expectSteady(steady, "the drop");
      await shot(page, "drag-down-after.png");
      return { before: before.slice(0, 4), after: after.slice(0, 4), motion, steady };
    },
  );

  await check("the Home holds the dropped place once it answers", async () => {
    const shown = await rest(page);
    await page.waitForTimeout(400);
    const held = await rest(page);
    expectThat(
      { shown, held },
      shown.join() === held.join(),
      "the row stepped back after the answer",
    );
    return { held: held.slice(0, 4) };
  });

  await check("Escape puts a lifted task back where it was", async () => {
    const before = await drawn(page);
    const [first, second] = await rest(page);
    const target = await box(page, second!);
    await drag(page, first!, target.y + target.height, { release: "escape" });
    const after = await drawn(page);
    expectThat({ before, after }, before.join() === after.join(), "Escape moved the task");
    return { after: after.slice(0, 4) };
  });

  await check("a task released away from the sidebar goes back", async () => {
    const before = await drawn(page);
    const [first, second] = await rest(page);
    const target = await box(page, second!);
    await drag(page, first!, target.y + target.height, { x: 900 });
    const after = await drawn(page);
    expectThat({ before, after }, before.join() === after.join(), "the release away moved it");
    return { after: after.slice(0, 4) };
  });

  await check(
    "Pin from the menu heads Pinned; a drag above the Tasks heading pins, below it unpins",
    async () => {
      const [first, second, third] = await rest(page);
      await menu(page, first!, "pin");
      let rows = await drawn(page);
      expectThat(
        { rows },
        rows.slice(0, 3).join() === ["Pinned", first, "Tasks"].join(),
        "no Pinned",
      );
      // Drop `third` with its middle at the heading's top: under the pinned task, above Tasks.
      const head = await box(page, tasksHead);
      await watchRows(page, "pointerup");
      await drag(page, third!, head.y + 1, {
        during: () => shot(page, "drag-into-pinned-mid.png"),
      });
      expectSteady(await rowsAfter(page, third!), "the drop into Pinned");
      rows = await drawn(page);
      expectThat(
        { rows: rows.slice(0, 5) },
        rows.slice(0, 5).join() === ["Pinned", first, third, "Tasks", second].join(),
        "the drag above the heading did not pin the task below the first",
      );
      expectThat(
        await homePlace(page, third!),
        (await homePlace(page, third!)).pinned,
        "not pinned at home",
      );
      // And `first` down below the heading, under `second`.
      const target = await box(page, second!);
      await drag(page, first!, target.y + target.height / 2 + 4);
      rows = await drawn(page);
      expectThat(
        { rows: rows.slice(0, 5) },
        rows.slice(0, 5).join() === ["Pinned", third, "Tasks", second, first].join(),
        "the drag below the heading did not unpin the task",
      );
      expectThat(
        await homePlace(page, first!),
        !(await homePlace(page, first!)).pinned,
        "still pinned",
      );
      await shot(page, "pinned.png");
      return { rows: rows.slice(0, 6) };
    },
  );

  await check("⌘↓ and ⌘↑ move the focused task one place, sliding steadily", async () => {
    const [, second, third] = await rest(page);
    await rowAt(page, second!).locator(".side-task__main").focus();
    await watchRows(page, "keydown");
    await page.keyboard.press("Meta+ArrowDown");
    const steady = await rowsAfter(page, second!);
    await settle(page);
    let order = await rest(page);
    expectThat(
      { order: order.slice(0, 4) },
      order.indexOf(second!) === order.indexOf(third!) + 1,
      "⌘↓ did not move it",
    );
    const focused = await page.evaluate(
      () =>
        (document.activeElement?.closest("[data-thread-id]") as HTMLElement | null)?.dataset
          .threadId,
    );
    expectThat({ focused }, focused === second, "the moved task lost the focus");
    expectSteady(steady, "⌘↓");
    await page.keyboard.press("Meta+ArrowUp");
    await settle(page);
    order = await rest(page);
    expectThat(
      { order: order.slice(0, 4) },
      order.indexOf(second!) < order.indexOf(third!),
      "⌘↑ did not move it back",
    );
    return { order: order.slice(0, 4), steady };
  });

  await check("a working task stays where the person put it as it works", async () => {
    const before = await drawn(page);
    // The world moves again for a while: replies stream and tasks work, and nothing reorders.
    await page.waitForTimeout(1500);
    const after = await drawn(page);
    expectThat({ before, after }, before.join() === after.join(), "the list reordered by itself");
    return { rows: after.length };
  });

  await check("no page error", async () => {
    expectThat({ errors }, errors.length === 0, "the page threw");
    return { errors };
  });
  await context.close();

  const stress = await openWorld("stress");
  await check("a task pushed past the list's foot scrolls it and lands far below", async () => {
    const list = stress.page.locator(listSelector);
    const view = (await list.boundingBox())!;
    const scrollable = await list.evaluate((node) => node.scrollHeight > node.clientHeight + 4);
    if (!scrollable) return { skipped: "the stress list fits its section" };
    const before = await rest(stress.page);
    const first = before[0]!;
    const scrolls: Record<string, number> = {};
    const scrollTop = () => list.evaluate((node) => node.scrollTop);
    await stress.page.evaluate((selector) => {
      const node = document.querySelector<HTMLElement>(selector)!;
      const seen: { t: number; top: number; sorting: boolean; moving: boolean }[] = [];
      Reflect.set(window, "__scrolls", seen);
      const start = performance.now();
      node.addEventListener("scroll", () =>
        seen.push({
          t: Math.round(performance.now() - start),
          top: Math.round(node.scrollTop),
          sorting: node.hasAttribute("data-sorting"),
          moving: node.hasAttribute("data-moving"),
        }),
      );
    }, listSelector);
    const motion = await observe(stress.page, () =>
      drag(stress.page, first, view.y + view.height + 6, {
        hold: 1200,
        during: async () => {
          scrolls.held = await scrollTop();
        },
      }),
    );
    const scrolled = await scrollTop();
    scrolls.after = scrolled;
    const trace = await stress.page.evaluate(() => {
      const seen = Reflect.get(window, "__scrolls") as { top: number }[];
      return [...seen.slice(0, 3), ...seen.slice(-12)];
    });
    const after = await rest(stress.page);
    expectThat(
      { scrolls, trace, at: after.indexOf(first) },
      scrolled > 0 && after.indexOf(first) > 4,
      "the push at the foot did not scroll the list or carry the task down",
    );
    // The drop lands where the push left the list: the list holds its scroll, the task in view.
    const landed = await box(stress.page, first);
    expectThat(
      { scrolls, trace, landed, view },
      Math.abs(scrolled - (scrolls.held ?? 0)) < view.height / 2 &&
        landed.y >= view.y - 1 &&
        landed.y + landed.height <= view.y + view.height + 1,
      "the drop scrolled the list away from where the task landed",
    );
    await shot(stress.page, "pushed-down.png");
    return { scrolled, at: after.indexOf(first), motion };
  });
  await check("a Done task in the Done view does not lift", async () => {
    await stress.page.getByRole("button", { name: /^Show tasks:/u }).click();
    await stress.page.getByRole("menuitemradio", { name: /^Done(?: \d+)?$/u }).click();
    await stress.page.getByRole("list", { name: "Done", exact: true }).waitFor();
    await settle(stress.page);
    const done = await stress.page
      .locator(`${listSelector} > .side-task`)
      .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.threadId!));
    if (done.length < 2) return { skipped: "too few Done tasks" };
    const before = done.join();
    const target = await box(stress.page, done[1]!);
    await drag(stress.page, done[0]!, target.y + target.height);
    const sorting = await stress.page.locator(`${listSelector}[data-sorting]`).count();
    const after = (
      await stress.page
        .locator(`${listSelector} > .side-task`)
        .evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.threadId!))
    ).join();
    expectThat({ before, after, sorting }, before === after && sorting === 0, "a Done task moved");
    return { rows: done.length };
  });
  await check(
    "with more pinned than fits, the Tasks heading and New task stay in view wherever it is scrolled",
    async () => {
      const { page } = stress;
      // Short enough that Pinned alone outruns the list.
      await page.setViewportSize({ width: 1440, height: 700 });
      await page.getByRole("button", { name: /^Show tasks:/u }).click();
      await page.getByRole("menuitemradio", { name: /^Active(?: \d+)?$/u }).click();
      const pins = (await rest(page)).slice(0, 12);
      await page.evaluate(async (ids) => {
        const mock = Reflect.get(window, "opensteerMock") as MockHostClient;
        for (const id of ids) await mock.placeTask(id, { pinned: true, after: null });
      }, pins);
      await settle(page);
      const list = page.locator(listSelector);
      const seen: Record<string, unknown>[] = [];
      for (const at of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
        await list.evaluate((node, share) => {
          node.scrollTop = (node.scrollHeight - node.clientHeight) * share;
        }, at);
        await settle(page);
        const view = (await list.boundingBox())!;
        const head = await box(page, tasksHead);
        const edge = await list.getAttribute("data-head-at");
        const whole = head.y >= view.y - 0.5 && head.y + head.height <= view.y + view.height + 0.5;
        const scrolled = () => list.evaluate((node) => node.scrollTop);
        const before = await scrolled();
        await rowAt(page, tasksHead).getByRole("button", { name: "New task" }).focus();
        await settle(page);
        seen.push({ at, edge, whole, moved: Math.abs((await scrolled()) - before) });
      }
      await shot(page, "heading-at-top.png");
      expectThat(
        { seen },
        seen.every(({ whole }) => whole) && seen[0]!.edge === "bottom" && seen[5]!.edge === "top",
        "the Tasks heading left the list's view",
      );
      expectThat(
        { seen },
        seen.every(({ moved }) => moved === 0),
        "New task taking the focus scrolled the list",
      );
      return { seen };
    },
  );
  await check("a row under the heading comes clear of it as it takes the focus", async () => {
    const { page } = stress;
    const [, second, third] = await rest(page);
    // Scrolled until the second task is half under the heading.
    await page.locator(listSelector).evaluate(
      (list, keys) => {
        const at = (key: string) =>
          list.querySelector<HTMLElement>(`:scope > [data-motion-key="${key}"]`)!;
        const head = at(keys.head).getBoundingClientRect();
        const row = at(keys.row).getBoundingClientRect();
        list.scrollTop += row.top + row.height / 2 - head.bottom;
      },
      { head: tasksHead, row: second! },
    );
    await settle(page);
    await rowAt(page, third!).locator(".side-task__main").focus();
    await rowAt(page, second!).locator(".side-task__main").focus();
    await settle(page);
    const head = await box(page, tasksHead);
    const row = await box(page, second!);
    expectThat({ head, row }, row.y >= head.y + head.height - 1, "the heading covers the row");
    return { head, row };
  });
  await check("a drag in a list scrolled past Pinned lands where it is dropped", async () => {
    const { page } = stress;
    const before = await drawn(page);
    const [first, , third] = await rest(page);
    await page.locator(listSelector).evaluate((list, key) => {
      const row = list.querySelector<HTMLElement>(`:scope > [data-motion-key="${key}"]`)!;
      list.scrollTop = row.offsetTop - 60;
    }, first!);
    await settle(page);
    expectThat(
      {},
      (await page.locator(listSelector).getAttribute("data-head-at")) === "top",
      "this check needs the heading at the list's top",
    );
    const target = await box(page, third!);
    await watchRows(page, "pointerup");
    await drag(page, first!, target.y + target.height / 2 + 2, {
      during: () => shot(page, "drag-under-heading.png"),
    });
    expectSteady(await rowsAfter(page, first!), "the drop under the heading");
    const after = await drawn(page);
    const at = before.indexOf("Tasks");
    expectThat(
      { before: before.slice(0, at + 4), after: after.slice(0, at + 4) },
      after.indexOf("Tasks") === at && after.indexOf(first!) === at + 3,
      "the task did not land two rows down, or something was pinned or unpinned",
    );
    return { at: after.indexOf(first!) };
  });
  await check("a drag across the heading, either way, never carries it out of view", async () => {
    const { page } = stress;
    const list = page.locator(listSelector);
    const view = (await list.boundingBox())!;
    const seen: Record<string, unknown>[] = [];
    // How the heading stands every frame while a row is held past an edge and the list scrolls.
    const across = async (key: string, from: number, y: number) => {
      await list.evaluate((node, top) => {
        node.scrollTop = top;
      }, from);
      await settle(page);
      await drag(page, key, y, {
        release: "escape",
        hold: 0,
        during: async () => {
          const held = await list.evaluate(
            (node, head) =>
              new Promise<{ out: number; scrolled: number; shifted: boolean }>((resolve) => {
                const heading = node.querySelector<HTMLElement>(`[data-motion-key="${head}"]`)!;
                const start = node.scrollTop;
                const until = performance.now() + 2500;
                let out = 0;
                let shifted = false;
                const tick = () => {
                  const box = node.getBoundingClientRect();
                  const at = heading.getBoundingClientRect();
                  out = Math.max(out, box.top - at.top, at.bottom - box.bottom);
                  shifted ||= heading.style.getPropertyValue("--sort-shift") !== "";
                  if (performance.now() < until) requestAnimationFrame(tick);
                  else resolve({ out, scrolled: Math.abs(node.scrollTop - start), shifted });
                };
                tick();
              }),
            tasksHead,
          );
          seen.push(held);
        },
      });
    };
    const before = await drawn(page);
    await across(before[1]!, 0, view.y + view.height + 30);
    const [first] = await rest(page);
    const top = await rowAt(page, first!).evaluate((row) => (row as HTMLElement).offsetTop - 60);
    await across(first!, top, view.y - 30);
    const after = await drawn(page);
    expectThat({ before, after }, before.join() === after.join(), "Escape moved something");
    expectThat(
      { seen },
      seen.every(({ scrolled, shifted }) => Number(scrolled) > 40 && shifted === true),
      "this check needs each drag to scroll the list and cross the heading",
    );
    expectThat(
      { seen },
      seen.every(({ out }) => Number(out) <= 1),
      "the heading left the view",
    );
    return { seen };
  });
  await check(
    "Done and Scheduled take Tasks' place under its heading, from their first row, and leave Pinned",
    async () => {
      const { page } = stress;
      const pinned = async () => {
        const rows = await drawn(page);
        return rows.slice(0, rows.indexOf("Tasks"));
      };
      const before = await pinned();
      const list = page.locator(listSelector);
      // From the top the heading waits at the foot, from the end it is held at the top.
      for (const [view, from] of [
        ["Done", 0],
        ["Scheduled", 1e6],
      ] as const) {
        await list.evaluate((node, top) => {
          node.scrollTop = top;
        }, from);
        await settle(page);
        await page.getByRole("button", { name: /^Show tasks:/u }).click();
        await page
          .getByRole("menuitemradio", { name: new RegExp(`^${view}(?: \\d+)?$`, "u") })
          .click();
        await page.getByRole("list", { name: `Pinned and ${view}`, exact: true }).waitFor();
        await settle(page);
        const during = await pinned();
        expectThat({ view, before, during }, during.join() === before.join(), "Pinned changed");
        const clear = await list.evaluate((list) => {
          const head = list.querySelector<HTMLElement>(":scope > [data-list-head]")!;
          const first = head.nextElementSibling!.getBoundingClientRect();
          return {
            gap: first.top - head.getBoundingClientRect().bottom,
            inView: first.bottom <= list.getBoundingClientRect().bottom,
          };
        });
        expectThat(
          { view, clear },
          clear.gap >= -0.5 && clear.inView,
          "its first row is not under the heading",
        );
        await shot(page, `pinned-and-${view.toLowerCase()}.png`);
      }
      // With a Done task left open, the first way back to Tasks shows its line, where it went.
      // Every one after starts at the heading.
      const show = async (view: "Active" | "Done") => {
        await page.getByRole("button", { name: /^Show tasks:/u }).click();
        await page
          .getByRole("menuitemradio", { name: new RegExp(`^${view}(?: \\d+)?$`, "u") })
          .click();
        await settle(page);
      };
      await show("Active");
      const settled = await rowAt(page, tasksHead)
        .locator("xpath=following-sibling::li[contains(@class, 'is-quiet')][@data-thread-id]")
        .last()
        .getAttribute("data-thread-id");
      await page.evaluate(
        (id) => (Reflect.get(window, "opensteerMock") as MockHostClient).setTaskDone(id, true),
        settled!,
      );
      await show("Done");
      await rowAt(page, settled!).locator(".side-task__main").click();
      for (const view of ["Active", "Done", "Active"] as const) await show(view);
      const back = await list.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const inView = (selector: string) => {
          const row = node.querySelector(selector)!.getBoundingClientRect();
          return row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
        };
        return {
          first: inView(":scope > [data-list-head] + li"),
          doneOpen: node.querySelector(".side-done.is-filled, .side-done.is-open") !== null,
        };
      });
      expectThat({ back }, back.first && back.doneOpen, "Tasks did not start at its first row");
      return { pinned: before.length, back };
    },
  );
  await check("no page error in the long list", async () => {
    expectThat({ errors: stress.errors }, stress.errors.length === 0, "the page threw");
    return { errors: stress.errors };
  });
  await stress.context.close();
} catch (error) {
  abort(error);
} finally {
  await web.close();
  await finishJourney(artifactDirectory, checks);
}
