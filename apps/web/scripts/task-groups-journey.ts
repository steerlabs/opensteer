/**
 * Groups of tasks in headless Chromium against the mock Host: making one from the Tasks menu and
 * from a task, dragging tasks into, between and out of groups and onto a collapsed heading,
 * reordering groups by drag and key, collapsing, renaming, deleting, starting a task in one, and
 * the list at a phone's width. Screenshots at each step.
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

/** Presses a row, lifts it, moves the pointer to `y`, then runs `during` and releases. */
async function drag(page: Page, key: string, y: number, during?: () => Promise<unknown>) {
  const from = (await row(page, key).boundingBox())!;
  const start = { x: from.x + 60, y: from.y + from.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x, start.y + (y > start.y ? 8 : -8), { steps: 2 });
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

  await check("the Tasks menu makes a group, last in the list and open", async () => {
    await page.getByRole("button", { name: "Show tasks: Active" }).click();
    await shot(page, "02-tasks-menu.png");
    await page.getByRole("menuitem", { name: "New group…" }).click();
    await shot(page, "03-name-group.png");
    await nameGroup(page, "Sales");
    const rows = await drawn(page);
    await shot(page, "04-empty-group.png");
    expectThat({ rows }, rows.slice(-2).join() === "# Sales,(empty)", "no empty Sales at the end");
    return { rows: rows.slice(-3) };
  });

  const [a, b, c, d] = before as [string, string, string, string];

  await check("a task's menu moves it to a group, and to a new one", async () => {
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
    await nameGroup(page, "Hiring");
    await page.waitForTimeout(200);
    const rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(-4).join() === ["# Sales", a, "# Hiring", b].join(),
      "the two groups do not hold their tasks",
    );
    return { rows: rows.slice(-4) };
  });

  await check("a task drags into a group, between groups, and out again", async () => {
    await drag(page, c, (await middle(page, a)) + 20, () => shot(page, "07-drag-into-group.png"));
    let rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(-5).join() === ["# Sales", a, c, "# Hiring", b].join(),
      "the task did not land below the one in Sales",
    );
    expectThat({}, (await homeGroup(page, c)) === "Sales", "the Home does not have it in Sales");
    await drag(page, a, (await middle(page, b)) + 20);
    rows = await drawn(page);
    expectThat(
      { rows },
      rows.slice(-5).join() === ["# Sales", c, "# Hiring", b, a].join(),
      "the task did not move between groups",
    );
    await drag(page, a, (await middle(page, d)) - 4);
    rows = await drawn(page);
    expectThat({ rows }, rows[0] === a || rows[1] === a, "the task did not leave its group");
    expectThat({}, (await homeGroup(page, a)) === null, "the Home still has it in a group");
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

  await check("groups reorder by drag and by ⌘↓, and only among themselves", async () => {
    const { page } = second;
    const sales = await groupId(page, "Sales");
    const hiring = await groupId(page, "Hiring");
    const headings = async () => (await drawn(page)).filter((entry) => entry.startsWith("#"));
    await drag(page, hiring, (await middle(page, sales)) - 10, () =>
      shot(page, "11-drag-group.png"),
    );
    expectThat(
      { headings: await headings() },
      (await headings()).join() === "# Hiring,# Sales,# Ops",
      "Hiring did not go above Sales",
    );
    const main = row(page, hiring).locator(".side-group__main");
    await main.focus();
    await page.keyboard.press("Meta+ArrowDown");
    await settle(page);
    expectThat(
      { headings: await headings() },
      (await headings()).join() === "# Sales,# Hiring,# Ops",
      "⌘↓ did not move it back down",
    );
    const focused = await page.evaluate(() =>
      document.activeElement?.closest("[data-motion-key]")?.getAttribute("data-motion-key"),
    );
    expectThat({ focused }, focused === hiring, "the heading lost its focus");
    return { headings: await headings() };
  });

  await check("the task open on screen stays in view under a collapsed heading", async () => {
    const { page } = second;
    const open = seeded.sales[1]!;
    await row(page, open).locator(".side-task__main").click();
    await heading(page, "Sales").locator(".side-group__main").click();
    await settle(page);
    await shot(page, "12-collapsed-open-task.png");
    const rows = await drawn(page);
    const at = rows.indexOf("# Sales");
    expectThat(
      { rows },
      rows[at + 1] === open && rows[at + 2] === "# Hiring",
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
    await menu(page, "group", sales, "Delete group…");
    await shot(page, "17-delete-group.png");
    await page.getByRole("button", { name: "Delete group", exact: true }).click();
    await heading(page, "Deals").waitFor({ state: "detached" });
    await settle(page);
    const after = await drawn(page);
    expectThat(
      { after },
      [started, ...seeded.sales].every((id) => after.indexOf(id) < after.indexOf("# Hiring")),
      "its tasks are not back among those in no group",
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

  await check("a group made below the fold comes into view", async () => {
    const { context, page } = await open({ width: 1440, height: 560 });
    const fits = () =>
      page.locator(listSelector).evaluate((list) => {
        const { bottom, top } = list.getBoundingClientRect();
        const heading = [...list.querySelectorAll(":scope > .side-group")].at(-1)!;
        return {
          scrolls: list.scrollHeight > list.clientHeight + 100,
          // A row slides its last 4px in, so that much of its blank edge may be past the list's.
          shown: [heading, heading.nextElementSibling!].every((row) => {
            const box = row.getBoundingClientRect();
            return box.top >= top && box.bottom <= bottom + 4;
          }),
        };
      });
    for (const name of ["Sales", "Hiring"]) {
      await page.locator(listSelector).evaluate((list) => (list.scrollTop = 0));
      await page.getByRole("button", { name: "Show tasks: Active" }).click();
      await page.getByRole("menuitem", { name: "New group…" }).click();
      await nameGroup(page, name);
      const fit = await fits();
      expectThat({ fit, name }, fit.scrolls && fit.shown, "the new group is out of sight");
    }
    await shot(page, "18-made-below-the-fold.png");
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

/** Three groups as a person might have them: two tasks, two tasks, and none. */
async function seed(page: Page, first = "Sales") {
  const seeded = await page.evaluate(async (first) => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient;
    const tasks = [
      ...document.querySelectorAll<HTMLElement>(
        ".side-section--tasks .side-list > [data-thread-id]",
      ),
    ].map((entry) => entry.dataset.threadId!);
    const into = async (name: string, members: string[]) => {
      const groupId = await client.createTaskGroup(name);
      for (const id of [...members].reverse())
        await client.placeTask(id, { pinned: false, groupId, after: null });
      return members;
    };
    const sales = await into(first, tasks.slice(1, 3));
    const hiring = await into("Hiring", tasks.slice(3, 5));
    await into("Ops", []);
    return { sales, hiring };
  }, first);
  await settle(page);
  return seeded;
}
