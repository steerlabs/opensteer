/**
 * Groups of tasks in headless Chromium against the mock Host: making one from the Tasks menu (atop
 * the list) and from a task (where the task stood, never drawn anywhere else on the way), dragging
 * tasks into, between and out of groups, at a group's foot last in it or just after it, and onto
 * a collapsed heading, moving groups among the tasks by drag and key, collapsing, renaming,
 * deleting (its tasks staying where it stood), starting a task in one, and the list at a phone's
 * width. Screenshots at each step.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright-core";
import type { MockHostClient } from "@opensteer/client/mock";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_TASK_GROUPS_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-task-groups-evidence/web"),
);
await mkdir(artifactDirectory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const web = await openMockWeb("opensteer-task-groups-web");

const listSelector = ".side-section--tasks .side-list";
/** Tall enough for the whole list, so every drag is between rows in view. */
const desk = { width: 1440, height: 1800 };

/** The list as drawn: a group as `# name`, its empty line as `(empty)`, every task by ID. */
async function drawn(page: Page): Promise<string[]> {
  return page.locator(listSelector).evaluate((list) =>
    [...list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")].flatMap((row) => {
      if (row.matches(".side-group"))
        return [`# ${row.querySelector(".side-group__name")!.textContent}`];
      if (row.matches(".side-group__empty")) return ["(empty)"];
      return row.dataset.threadId ? [row.dataset.threadId] : [];
    }),
  );
}
const row = (page: Page, key: string) =>
  page.locator(`${listSelector} > [data-motion-key="${key}"]`);
const heading = (page: Page, name: string) =>
  page.locator(`${listSelector} > .side-group`, {
    has: page.locator(".side-group__name", { hasText: new RegExp(`^${name}$`, "u") }),
  });
const groupId = async (page: Page, name: string) =>
  (await heading(page, name).getAttribute("data-motion-key"))!;
/** How far a row stands in from the list's edge. */
const inset = (page: Page, key: string) =>
  row(page, key).evaluate(
    (entry) =>
      entry.getBoundingClientRect().left - entry.parentElement!.getBoundingClientRect().left,
  );

/**
 * Records where every row of the list stands, every frame for the next 1.2 s; `jumps` then says
 * which rows got where they were going in one frame rather than sliding or easing there (a row
 * that comes or goes fades, and is left out), and whether anything still moved at the end.
 */
async function watchMotion(page: Page): Promise<{
  jumps: () => Promise<{ jumps: string[]; restless: boolean; frames: number }>;
}> {
  await page.locator(listSelector).evaluate((list) => {
    const frames: { at: number; rows: Record<string, [number, number]> }[] = [];
    const read = () => {
      const rows: Record<string, [number, number]> = {};
      for (const row of list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")) {
        const box = row.getBoundingClientRect();
        rows[row.dataset.motionKey!] = [box.top, box.left];
      }
      frames.push({ at: performance.now(), rows });
    };
    const until = performance.now() + 1200;
    const tick = () => {
      read();
      if (performance.now() < until) requestAnimationFrame(tick);
    };
    tick();
    Reflect.set(window, "motionWatch", frames);
  });
  return {
    jumps: async () => {
      await page.waitForTimeout(1300);
      return page.evaluate(() => {
        const frames = Reflect.get(window, "motionWatch") as {
          at: number;
          rows: Record<string, [number, number]>;
        }[];
        const first = frames[0]!.rows;
        const last = frames.at(-1)!.rows;
        const jumps = new Set<string>();
        for (const [index, frame] of frames.entries()) {
          const before = frames[index - 1];
          // A frame the runner was late to draw says nothing of how a row moved.
          if (!before || frame.at - before.at > 40) continue;
          for (const [key, now] of Object.entries(frame.rows)) {
            const then = before.rows[key];
            if (!then || !first[key] || !last[key]) continue;
            for (const axis of [0, 1] as const) {
              const whole = Math.abs(last[key]![axis] - first[key]![axis]);
              const step = Math.abs(now[axis] - then[axis]);
              if (step > 8 && step >= whole * 0.85) jumps.add(`${key} ${axis ? "left" : "top"}`);
            }
          }
        }
        const end = frames.slice(-12);
        const restless = end.some((frame, index) =>
          Object.entries(frame.rows).some(([key, [top, left]]) => {
            const then = end[index - 1]?.rows[key];
            return then !== undefined && Math.hypot(then[0] - top, then[1] - left) > 0.5;
          }),
        );
        return { jumps: [...jumps], restless, frames: frames.length };
      });
    },
  };
}

/** Fails the check if `motion` saw a row jump, or saw the list still moving at its end. */
function expectSmooth(
  motion: { jumps: string[]; restless: boolean; frames: number },
  what: string,
) {
  expectThat(motion, motion.jumps.length === 0, `${what}: a row jumped`);
  expectThat(motion, !motion.restless, `${what}: the list never came to rest`);
}

/**
 * Records the list as drawn at every change to it until `stop`: what a person could have seen
 * on the way, frame by frame.
 */
async function watchList(page: Page): Promise<{ stop: () => Promise<string[][]> }> {
  await page.locator(listSelector).evaluate((list) => {
    const seen: string[][] = [];
    const record = () =>
      seen.push(
        [...list.querySelectorAll<HTMLElement>(":scope > [data-motion-key]")].flatMap((entry) => {
          if (entry.matches(".side-group"))
            return [`# ${entry.querySelector(".side-group__name")!.textContent}`];
          if (entry.matches(".side-group__empty")) return ["(empty)"];
          return entry.dataset.threadId ? [entry.dataset.threadId] : [];
        }),
      );
    const observer = new MutationObserver(record);
    observer.observe(list, { childList: true });
    Reflect.set(window, "listWatch", { seen, observer });
  });
  return {
    stop: () =>
      page.evaluate(() => {
        const { seen, observer } = Reflect.get(window, "listWatch") as {
          seen: string[][];
          observer: MutationObserver;
        };
        observer.disconnect();
        return seen;
      }),
  };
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

const shot = (page: Page, name: string) =>
  page.screenshot({ animations: "disabled", path: path.join(artifactDirectory, name) });

/**
 * Presses a row, lifts it, moves the pointer to `y`, then runs `during` and releases. A `y` to
 * work out is worked out once the row has lifted, as a group lifting folds its tasks away.
 */
async function drag(
  page: Page,
  key: string,
  to: number | (() => Promise<number>),
  during?: () => Promise<unknown>,
) {
  const from = (await row(page, key).boundingBox())!;
  const start = { x: from.x + 60, y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y + (typeof to === "number" && to < start.y ? -8 : 8), {
    steps: 2,
  });
  if (typeof to !== "number") await settle(page);
  const y = typeof to === "number" ? to : await to();
  await page.mouse.move(start.x, y, { steps: 14 });
  await page.waitForTimeout(260);
  await during?.();
  await page.mouse.up();
  await settle(page);
}
const middle = async (page: Page, key: string) => {
  const box = (await row(page, key).boundingBox())!;
  return box.y + box.height / 2;
};

/** The group the Home keeps a task in, by name. */
const homeGroup = (page: Page, id: string) =>
  page.evaluate((threadId) => {
    const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
    const groupId = snapshot.threads.find((entry) => entry.id === threadId)?.groupId ?? null;
    return snapshot.taskGroups?.find(({ id }) => id === groupId)?.name ?? null;
  }, id);

async function menu(page: Page, target: "task" | "group", key: string, choose?: string) {
  await row(page, key)
    .locator(target === "task" ? ".side-task__main" : ".side-group__main")
    .click({ button: "right" });
  if (choose) await page.getByRole("menuitem", { name: choose, exact: true }).click();
}

async function nameGroup(page: Page, name: string) {
  const field = page.getByRole("textbox", { name: "Group name" });
  await field.fill(name);
  await field.press("Enter");
  await heading(page, name).waitFor();
  await settle(page);
}

async function open(viewport: { readonly width: number; readonly height: number }, touch = false) {
  const context = await web.browser.newContext({ viewport, hasTouch: touch });
  await context.route(
    (url) => url.origin !== web.origin,
    (route) => route.fulfill({ body: "", status: 204 }),
  );
  await context.addInitScript("globalThis.__name = (value) => value;");
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/?mock-world=busy`);
  await page.locator(`${listSelector} > .side-task`).first().waitFor({ state: "attached" });
  await page.evaluate(() =>
    (Reflect.get(window, "opensteerMock") as { scriptPlaces(): unknown }).scriptPlaces(),
  );
  await settle(page);
  return { context, page, errors };
}

try {
  const { context, page, errors } = await open(desk);
  const before = await drawn(page);

  await check("with no groups the list is the tasks alone", async () => {
    await shot(page, "01-no-groups.png");
    expectThat(
      { before },
      before.every((entry) => entry.startsWith("thr_")),
      "a heading showed",
    );
    return { tasks: before.length };
  });

  await check("the Tasks menu makes a group atop the list, open", async () => {
    await page.getByRole("button", { name: "Show tasks: Active" }).click();
    await shot(page, "02-tasks-menu.png");
    await page.getByRole("menuitem", { name: "New group…" }).click();
    await shot(page, "03-name-group.png");
    await nameGroup(page, "Sales");
    const rows = await drawn(page);
    await shot(page, "04-empty-group.png");
    expectThat(
      { rows },
      rows.join() === ["# Sales", "(empty)", ...before].join(),
      "no empty Sales atop the list",
    );
    return { rows: rows.slice(0, 3) };
  });

  const [a, b, c, d] = before as [string, string, string, string];

  await check("a task's menu moves it to a group, and makes one where it stands", async () => {
    await menu(page, "task", a);
    await page.getByRole("menuitem", { name: "Move to group" }).hover();
    await page.getByRole("menuitemradio", { name: "Sales" }).waitFor();
    await settle(page);
    await shot(page, "05-move-menu.png");
    await page.getByRole("menuitemradio", { name: "Sales" }).click();
    await settle(page);
    expectThat(
      { group: await homeGroup(page, a) },
      (await homeGroup(page, a)) === "Sales",
      "not in Sales",
    );
    await menu(page, "task", b);
    await page.getByRole("menuitem", { name: "Move to group" }).hover();
    await page.getByRole("menuitem", { name: "New group…" }).click();
    await shot(page, "06-new-group-from-task.png");
    const watch = await watchList(page);
    const motion = await watchMotion(page);
    await nameGroup(page, "Hiring");
    await page.waitForTimeout(200);
    const seen = await watch.stop();
    expectSmooth(await motion.jumps(), "making a group from a task");
    const rows = await drawn(page);
    await shot(page, "06b-made-from-task.png");
    expectThat(
      { rows },
      rows.slice(0, 5).join() === ["# Sales", a, "# Hiring", b, c].join(),
      "the new group does not stand where its task stood, holding it",
    );
    // Whatever arrived first, the group or its task, nothing was drawn anywhere else.
    const astray = seen.filter((order) => {
      const at = order.indexOf("# Hiring");
      return at >= 0 ? order[at + 1] !== b || order[at - 1] !== a : order.indexOf(b) !== 2;
    });
    expectThat({ astray }, astray.length === 0, "the group or its task was drawn out of place");
    // Its tasks stand in from the rest, and the rest stands clear of the group.
    const [grouped, loose] = [await inset(page, b), await inset(page, c)];
    expectThat({ grouped, loose }, grouped >= loose + 12, "the group's task is not indented");
    return { rows: rows.slice(0, 5), frames: seen.length, grouped, loose };
  });

  await check("a task drags into a group, between groups, and out at a group's foot", async () => {
    await drag(page, c, (await middle(page, a)) + 20, () => shot(page, "07-drag-into-group.png"));
    let rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(0, 6).join() === ["# Sales", a, c, "# Hiring", b, d].join(),
      "the task did not land below the one in Sales",
    );
    expectThat({}, (await homeGroup(page, c)) === "Sales", "the Home does not have it in Sales");
    // At Hiring's foot, the upper half of the gap is last in it.
    let motion: Awaited<ReturnType<typeof watchMotion>> | null = null;
    await drag(page, a, await middle(page, b), async () => {
      await shot(page, "07b-drag-to-foot.png");
      motion = await watchMotion(page);
    });
    expectSmooth(await motion!.jumps(), "a drop last in a group");
    rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(0, 6).join() === ["# Sales", c, "# Hiring", b, a, d].join(),
      "the task did not go last in Hiring",
    );
    expectThat({}, (await homeGroup(page, a)) === "Hiring", "the Home does not have it in Hiring");
    // And the lower half just after it, out of the group, eased out of its indent.
    const step = (await row(page, a).boundingBox())!.height;
    await drag(page, a, (await middle(page, a)) + step / 2, async () => {
      await shot(page, "07c-drag-after-group.png");
      motion = await watchMotion(page);
    });
    expectSmooth(await motion!.jumps(), "a drop just after a group");
    rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(0, 6).join() === ["# Sales", c, "# Hiring", b, a, d].join(),
      "the task did not stay just after Hiring",
    );
    expectThat({}, (await homeGroup(page, a)) === null, "the Home still has it in a group");
    const [out, loose] = [await inset(page, a), await inset(page, d)];
    expectThat({ out, loose }, out === loose, "the task kept the group's indent");
    return { rows };
  });

  await check("a task dropped on a collapsed heading joins that group", async () => {
    await heading(page, "Sales").locator(".side-group__main").click();
    await settle(page);
    const sales = await groupId(page, "Sales");
    await shot(page, "08-collapsed.png");
    let rows = await drawn(page);
    expectThat({ rows }, !rows.includes(c), "a collapsed group still shows its task");
    await drag(page, a, await middle(page, sales), () => shot(page, "09-drop-on-heading.png"));
    expectThat({}, (await homeGroup(page, a)) === "Sales", "it did not join Sales");
    rows = await drawn(page);
    expectThat({ rows }, !rows.includes(a), "a collapsed group shows the task dropped on it");
    await page.reload();
    await page.locator(`${listSelector} > .side-task`).first().waitFor();
    return { count: await heading(page, "Sales").count() };
  });

  await context.close();

  // The mock forgets a reload, so what follows starts from its own groups.
  const second = await open(desk);
  const seeded = await seed(second.page);
  await shot(second.page, "10-grouped.png");

  await check("groups move among the tasks by drag and by ⌘↓, their tasks with them", async () => {
    const { page } = second;
    const sales = await groupId(page, "Sales");
    const hiring = await groupId(page, "Hiring");
    const ops = await groupId(page, "Ops");
    const [first, , , , , sixth, seventh] = seeded.tasks;
    const order = ["# Ops", "(empty)", first!, "# Sales", ...seeded.sales, "# Hiring"];
    expectThat(
      { rows: await drawn(page) },
      (await drawn(page)).join().startsWith([...order, ...seeded.hiring, sixth].join()),
      "the groups are not where their first tasks stood",
    );
    await drag(page, hiring, (await middle(page, sales)) - 10, () =>
      shot(page, "11-drag-group.png"),
    );
    let rows = await drawn(page);
    expectThat(
      { rows },
      rows
        .join()
        .startsWith(["# Ops", "(empty)", first, "# Hiring", ...seeded.hiring, "# Sales"].join()),
      "Hiring did not go above Sales, with its tasks",
    );
    const main = row(page, hiring).locator(".side-group__main");
    await main.focus();
    // Past Sales, a whole group being one row, then past a task.
    await page.keyboard.press("Meta+ArrowDown");
    await settle(page);
    await page.keyboard.press("Meta+ArrowDown");
    await settle(page);
    rows = await drawn(page);
    const after = [first, "# Sales", ...seeded.sales, sixth, "# Hiring", ...seeded.hiring];
    expectThat(
      { rows },
      rows.join().includes([...after, seventh].join()),
      "⌘↓ did not move it down past Sales and then a task",
    );
    const focused = await page.evaluate(() =>
      document.activeElement?.closest("[data-motion-key]")?.getAttribute("data-motion-key"),
    );
    expectThat({ focused }, focused === hiring, "the heading lost its focus");
    // A group dragged down between two tasks lands there.
    let motion: Awaited<ReturnType<typeof watchMotion>> | null = null;
    await drag(
      page,
      ops,
      async () => (await middle(page, seventh!)) + 10,
      async () => {
        await shot(page, "11b-drag-group-down.png");
        motion = await watchMotion(page);
      },
    );
    expectSmooth(await motion!.jumps(), "a group dropped between tasks");
    rows = await drawn(page);
    expectThat(
      { rows },
      rows.join().includes([seventh, "# Ops", "(empty)"].join()),
      "Ops did not land below the task it was dropped under",
    );
    return { rows };
  });

  await check("the task open on screen stays in view under a collapsed heading", async () => {
    const { page } = second;
    const open = seeded.sales[1]!;
    await row(page, open).locator(".side-task__main").click();
    await settle(page);
    const motion = await watchMotion(page);
    await heading(page, "Sales").locator(".side-group__main").click();
    expectSmooth(await motion.jumps(), "collapsing a group");
    await settle(page);
    await shot(page, "12-collapsed-open-task.png");
    const rows = await drawn(page);
    const at = rows.indexOf("# Sales");
    expectThat(
      { rows },
      rows[at + 1] === open && rows[at + 2] === seeded.tasks[5],
      "the open task is not the one row under its collapsed group",
    );
    await heading(page, "Sales").locator(".side-group__main").click();
    await settle(page);
    return { rows };
  });

  await check("a group's menu renames, starts a task in it, and deletes it", async () => {
    const { page } = second;
    const sales = await groupId(page, "Sales");
    await menu(page, "group", sales);
    await shot(page, "13-group-menu.png");
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    const field = page.getByRole("textbox", { name: "Group name" });
    await field.fill("hiring");
    await page.getByText("You already have a group named Hiring.").waitFor();
    await shot(page, "14-name-taken.png");
    await field.fill("Deals");
    await field.press("Enter");
    await heading(page, "Deals").waitFor();
    await menu(page, "group", sales, "New task");
    await page.getByRole("region", { name: "Task group" }).waitFor();
    await settle(page);
    await shot(page, "15-new-task-in-group.png");
    await page.locator('[contenteditable="true"], textarea').first().click();
    await page.keyboard.type("Draft the renewal email");
    await page.getByRole("button", { name: "Start task" }).click();
    await page.waitForURL(/\/tasks\//u);
    await settle(page);
    const rows = await drawn(page);
    const started = rows[rows.indexOf("# Deals") + 1]!;
    expectThat({ rows }, !seeded.sales.includes(started), "no new task heads the group");
    expectThat({}, (await homeGroup(page, started)) === "Deals", "it started outside its group");
    await shot(page, "16-started-in-group.png");
    const kept = await drawn(page);
    await menu(page, "group", sales, "Delete group…");
    await shot(page, "17-delete-group.png");
    const motion = await watchMotion(page);
    await page.getByRole("button", { name: "Delete group", exact: true }).click();
    await heading(page, "Deals").waitFor({ state: "detached" });
    expectSmooth(await motion.jumps(), "deleting a group");
    await settle(page);
    const after = await drawn(page);
    expectThat(
      { after, kept },
      after.join() === kept.filter((entry) => entry !== "# Deals").join(),
      "its tasks did not stay where the group stood",
    );
    const insets = await Promise.all([started, ...seeded.sales].map((id) => inset(page, id)));
    expectThat(
      { insets },
      insets.every((left) => left === insets[0]),
      "a task kept its indent",
    );
    return { after };
  });

  await check("search finds tasks by their group's name", async () => {
    const { page } = second;
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByRole("combobox").fill("hiring");
    await page.locator("#sidebar-results .side-task").first().waitFor();
    const found = await page
      .locator("#sidebar-results [data-voice-row]")
      .evaluateAll((rows) => rows.map((entry) => (entry as HTMLElement).dataset.voiceRow));
    await shot(page, "18-search.png");
    expectThat(
      { found, hiring: seeded.hiring },
      seeded.hiring.every((id) => found.includes(id)),
      "Hiring's tasks were not found",
    );
    return { found };
  });
  expectThat({ errors: second.errors }, second.errors.length === 0, "the page threw");
  await second.context.close();

  await check("a group made out of sight comes into view", async () => {
    const { context, page } = await open({ width: 1440, height: 560 });
    const fits = (name: string) =>
      page.locator(listSelector).evaluate((list, name) => {
        const { bottom, top } = list.getBoundingClientRect();
        const heading = [...list.querySelectorAll(":scope > .side-group")].find(
          (entry) => entry.querySelector(".side-group__name")?.textContent === name,
        )!;
        return {
          scrolls: list.scrollHeight > list.clientHeight + 100,
          // A row slides its last 4px in, so that much of its blank edge may be past the list's.
          shown: [heading, heading.nextElementSibling!].every((row) => {
            const box = row.getBoundingClientRect();
            return box.top >= top - 4 && box.bottom <= bottom + 4;
          }),
        };
      }, name);
    // Made from the Tasks menu while the list is scrolled to its foot: atop the list, scrolled to.
    for (const name of ["Sales", "Hiring"]) {
      await page.locator(listSelector).evaluate((list) => (list.scrollTop = list.scrollHeight));
      await page.getByRole("button", { name: "Show tasks: Active" }).click();
      await page.getByRole("menuitem", { name: "New group…" }).click();
      await nameGroup(page, name);
      const fit = await fits(name);
      expectThat({ fit, name }, fit.scrolls && fit.shown, "the new group is out of sight");
    }
    await shot(page, "18-made-out-of-sight.png");
    await context.close();
    return {};
  });

  for (const [name, width, height] of [
    ["phone", 390, 844],
    ["narrow", 320, 640],
    ["tablet", 820, 1180],
  ] as const)
    await check(`at ${name} width headings keep their count and nothing overflows`, async () => {
      const { context, page } = await open({ width, height }, true);
      await seed(page, "Quarterly business reviews and renewals");
      await page.locator('button[aria-controls="app-sidebar"]:visible').first().click();
      await page.locator(`${listSelector} > .side-group`).first().scrollIntoViewIfNeeded();
      await settle(page);
      await shot(page, `19-${name}.png`);
      const fit = await page.locator(`${listSelector} > .side-group`).evaluateAll((headings) =>
        headings.map((heading) => {
          const list = heading.parentElement!.getBoundingClientRect();
          const box = heading.getBoundingClientRect();
          const count = heading.querySelector(".side-group__count")!.getBoundingClientRect();
          const name = heading.querySelector(".side-group__name")!.getBoundingClientRect();
          return {
            name: name.left - box.left,
            inside: box.right <= list.right + 0.5,
            counted: count.width > 0 && count.right <= box.right,
            height: box.height,
          };
        }),
      );
      expectThat(
        { fit },
        fit.length === 3 &&
          fit.every(({ inside, counted, name }) => inside && counted && name === fit[0]!.name),
        "a heading overflows, lost its count, or its name left the others' edge",
      );
      await context.close();
      return { fit };
    });

  expectThat({ errors }, errors.length === 0, "the page threw");
} catch (error) {
  abort(error);
} finally {
  await web.close();
}
await finishJourney(artifactDirectory, checks);

/**
 * Three groups as a person might make them: two made from a task and given the one below it,
 * standing where their first tasks stood, and an empty one, atop the list.
 */
async function seed(page: Page, first = "Sales") {
  const seeded = await page.evaluate(async (first) => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient;
    const tasks = [
      ...document.querySelectorAll<HTMLElement>(
        ".side-section--tasks .side-list > [data-thread-id]",
      ),
    ].map((entry) => entry.dataset.threadId!);
    const into = async (name: string, members: string[]) => {
      const groupId = await client.createTaskGroup(name, members[0]);
      await client.placeTask(members[1]!, { pinned: false, groupId, after: members[0]! });
      return members;
    };
    const sales = await into(first, tasks.slice(1, 3));
    const hiring = await into("Hiring", tasks.slice(3, 5));
    await client.createTaskGroup("Ops");
    return { tasks, sales, hiring };
  }, first);
  await settle(page);
  return seeded;
}
