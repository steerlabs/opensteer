/**
 * Failure checklist: subject/state independence, quiet done rows and distinct
 * read and unread failures, 16/20/22px optical sizes, connected agents' marks at those sizes,
 * pending/old metadata, generated arrival, icon-only edits in
 * rows/headers/occupants/cursors without new activity, default locking,
 * keyboard/focus, reduced motion, cursor contrast and the isolated glass transport.
 * Evidence is captured from the production build at actual 1x and 2x density.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MockHostClient } from "@opensteer/client/mock";
import type { AgentConnectionId } from "@opensteer/core";
import { markColorPaint } from "@opensteer/client/host";
import type { Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory = process.env.OPENSTEER_TASK_MARKS_EVIDENCE_DIR
  ? path.resolve(process.env.OPENSTEER_TASK_MARKS_EVIDENCE_DIR)
  : await mkdtemp(path.join(tmpdir(), "opensteer-task-marks-evidence-"));
const flights = "thr_b21e07d4-9c3a-4f62-8e1d-73a5c0f4d912";
// "Build the new architecture", which handed out "Book a table for Friday".
const assigning = "thr_00000000-0000-4000-8000-000000000001";
// Grok, a connected agent whose operation waits on the person (`mockAgentWorkAgents.waiting`).
const grok = "mcn_00000000-0000-4000-8000-000000000001";
// Claude, a connected agent at work in a tab (`mockAgentWorkAgents.working`).
const claude = "mcn_00000000-0000-4000-8000-000000000002" as AgentConnectionId;
/**
 * Every mark drawn with its surface's promise (`--solid` in tokens.css): how far that colour is from
 * what its ancestors paint, in 255ths of a channel, and any picture or gradient that shows through
 * behind it. A surface that makes a promise answers for its own. Runs in the page.
 */
const solidMarks = () => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const paint = (colours: readonly string[]) => {
    context.clearRect(0, 0, 1, 1);
    for (const colour of colours) {
      context.fillStyle = "transparent";
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
    }
    return [...context.getImageData(0, 0, 1, 1).data];
  };
  const promise = (on: Element | null) =>
    on ? getComputedStyle(on).getPropertyValue("--solid") : "";
  const read = (mark: string, on: Element) => {
    const behind: string[] = [];
    const pictures: string[] = [];
    let covered = false;
    for (let each: Element | null = on; each; each = each.parentElement) {
      const { backgroundColor, backgroundImage } = getComputedStyle(each);
      behind.unshift(backgroundColor);
      const promises = promise(each) !== "" && promise(each) !== promise(each.parentElement);
      if (!covered && !promises && backgroundImage !== "none")
        pictures.push(`${each.tagName}.${each.className}`);
      covered ||= paint([backgroundColor])[3] === 255;
    }
    const promised = promise(on);
    const [wanted, painted] = [paint([promised]), paint(behind)];
    const off = Math.max(...wanted.map((c, i) => Math.abs(c - painted[i]!)));
    return { mark, promised, off, pictures, beside: on.closest(".workspace__beside") !== null };
  };
  return [
    ...[...document.querySelectorAll(".live-shade")]
      .filter((shade) => getComputedStyle(shade).display !== "none")
      .map((shade) => read("live words", shade.parentElement!)),
    ...[...document.querySelectorAll(".working-ring")]
      .filter((ring) => getComputedStyle(ring, "::after").content !== "none")
      .map((ring) =>
        read(
          ring.closest(".conv-header")
            ? "header ring"
            : ring.closest(".side-tab")
              ? "tab ring"
              : "ring",
          ring.parentElement!,
        ),
      ),
    ...[...document.querySelectorAll(".thread__body")]
      .filter((body) => getComputedStyle(body, "::after").content !== "none")
      .map((body) => read("transcript fade", body)),
  ];
};
const kept = (marks: ReturnType<typeof solidMarks>) =>
  marks.every(({ off, pictures }) => off <= 5 && pictures.length === 0);
/** How a tab's working ring is drawn, on each of the first frames that show one. */
const watchRings = () => {
  const seen = { promised: 0, masked: 0 };
  Reflect.set(window, "seenRings", seen);
  const look = () => {
    const ring = document.querySelector(".side-tab .occupant-mark .working-ring");
    if (ring)
      seen[getComputedStyle(ring, "::after").content === "none" ? "masked" : "promised"] += 1;
    if (seen.promised + seen.masked < 30) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
};
const { checks, check, abort } = journeyChecks();
await mkdir(directory, { recursive: true });
const web = await openMockWeb("opensteer-task-marks");
const screenshots: string[] = [];
const capture = async (page: Page, name: string, density: number, selector?: string) => {
  await page.evaluate(() => document.fonts.ready);
  const file = path.join(directory, `${name}@${density}x.png`);
  if (selector) await page.locator(selector).screenshot({ path: file, animations: "disabled" });
  else await page.screenshot({ path: file, animations: "disabled" });
  screenshots.push(file);
};
try {
  // The same release, as Opensteer's own and as a person's: from the first frame, only our own
  // trusts its surfaces (`standard-interface.ts`).
  for (const [name, origin, marked] of [
    ["Opensteer's own", web.origin, false],
    ["a person's, served by the Home", web.origin, true],
    [
      "a person's, served by Desktop",
      web.origin.replace("127.0.0.1", "home-ui-1.localhost"),
      false,
    ],
  ] as const)
    await check(`marks of an interface that is ${name}`, async () => {
      const context = await web.browser.newContext({ viewport: { width: 1440, height: 1000 } });
      await context.addInitScript("globalThis.__name = (value) => value;");
      await context.addInitScript(watchRings);
      if (marked) {
        // Where the Home puts its script (static-distribution.ts).
        await context.route(`${origin}/`, async (route) => {
          const page = await route.fetch();
          const script = '<script data-interface="uib_1.0" src="/opensteer-start.js"></script>';
          await route.fulfill({
            body: (await page.text()).replace(/^<!doctype[^>]*>/iu, (type) => type + script),
            contentType: "text/html",
          });
        });
        await context.route(`${origin}/opensteer-start.js`, (route) =>
          route.fulfill({
            body: "document.documentElement.dataset.customInterface = document.currentScript.dataset.interface;",
            contentType: "text/javascript",
          }),
        );
      }
      const page = await context.newPage();
      await page.goto(`${origin}/`);
      const seen = await page
        .waitForFunction(() => {
          const seen = Reflect.get(window, "seenRings") as { promised: number; masked: number };
          return seen.promised + seen.masked >= 30 ? seen : null;
        })
        .then((handle) => handle.jsonValue() as Promise<{ promised: number; masked: number }>);
      await context.close();
      const own = name === "Opensteer's own";
      expectThat(
        seen,
        own ? seen.masked === 0 : seen.promised === 0,
        "a ring is drawn the wrong way",
      );
      return seen;
    });
  for (const density of [1, 2]) {
    const context = await web.browser.newContext({
      deviceScaleFactor: density,
      viewport: { width: 1440, height: 1000 },
    });
    // tsx names the functions inside `solidMarks`, which the page has no helper for.
    await context.addInitScript("globalThis.__name = (value) => value;");
    await context.route(
      (url) => url.origin !== web.origin,
      (route) => route.fulfill({ status: 204, body: "" }),
    );
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${web.origin}/tasks/${flights}`);
    await page.locator(".conv-header .task-mark").waitFor();
    await page.evaluate(() => document.fonts.ready);

    await check(`${density}x · row identity, independent state and 20/22px artwork`, async () => {
      const observed = await page.evaluate(
        ({ id }) => {
          const row = document.querySelector(`.side-task[data-thread-id="${id}"]`)!;
          const mark = row.querySelector<HTMLElement>(".task-mark")!;
          const svg = mark.querySelector("svg")!;
          const head = document.querySelector(".conv-header .task-mark")!;
          const title = document.querySelector<HTMLElement>(".conv-header__name")!;
          return {
            titleFits: title.scrollWidth <= title.clientWidth,
            icon: mark.dataset.icon,
            aria: mark.getAttribute("aria-hidden"),
            box: mark.getBoundingClientRect().width,
            glyph: svg.getBoundingClientRect().width,
            stroke: getComputedStyle(svg).strokeWidth,
            header: head.getBoundingClientRect().width,
            headerText: document.querySelector(".conv-header")!.textContent,
            // The title names the task and its state; only a state that asks something of the
            // reader is said in visible words, and the ring around the mark shows work.
            headerLabel: document.querySelector(".conv-header__menu")?.getAttribute("aria-label"),
            headerRings: document.querySelectorAll(".conv-header .working-ring").length,
            state: row.querySelector(".task-state")?.getAttribute("data-state"),
          };
        },
        { id: flights },
      );
      expectThat(
        observed,
        observed.titleFits &&
          observed.icon === "plane" &&
          observed.box === 20 &&
          observed.glyph === 14 &&
          observed.header === 20 &&
          observed.state === "working" &&
          observed.aria === "true" &&
          observed.headerLabel === "Tokyo flights in May, working" &&
          observed.headerRings === 1,
        "row/header identity, geometry or state is wrong",
      );
      await capture(page, "sidebar", density, ".sidebar");
      return observed;
    });
    await check(
      `${density}x · marks that stay for minutes stand on the ground promised`,
      async () => {
        const marks = await page.evaluate(solidMarks);
        const row = page.locator(".side-tab:not(.is-active):has(.occupant-mark .working-ring)");
        await row.first().hover();
        const hovered = await row.first().evaluate((el) => {
          const ring = el.querySelector(".occupant-mark .working-ring")!;
          return getComputedStyle(ring, "::after").content;
        });
        await page.mouse.move(0, 0);
        const kinds = new Set(marks.map(({ mark }) => mark));
        expectThat(
          { marks, hovered },
          ["header ring", "tab ring", "live words", "transcript fade"].every((kind) =>
            kinds.has(kind),
          ) &&
            kept(marks) &&
            hovered === "none",
          "a mark is drawn for solid ground where there is none, or a lasting mark is not",
        );
        return { marks, hovered };
      },
    );
    await check(`${density}x · what paints over a promise takes it back`, async () => {
      const group = page.locator(".side-tab-group").first();
      await group.hover();
      const promises = await page.evaluate(() => {
        const promise = (on: Element) => getComputedStyle(on).getPropertyValue("--solid");
        // A collapsed group holding the open tab, while another is dragged over it.
        const group = document.querySelector(".side-tab-group")!;
        const list = group.closest(".side-list")!;
        group.classList.add("is-active");
        list.setAttribute("data-sorting", "");
        group.setAttribute("data-sort", "target");
        const target = promise(group);
        group.classList.remove("is-active");
        list.removeAttribute("data-sorting");
        group.removeAttribute("data-sort");
        const conversation = document.querySelector(".thread")!;
        const cards = [
          "app-card",
          "composer",
          "composer-notice",
          "input-card",
          "md-block",
          "msg--user",
          "reply__bubble",
          "request-card",
          "request-row",
        ].map((name) => {
          const card = document.createElement("div");
          card.className = name;
          conversation.append(card);
          const held = promise(card);
          card.remove();
          return [name, held];
        });
        return { conversation: promise(conversation), target, ...Object.fromEntries(cards) };
      });
      await page.mouse.move(0, 0);
      const { conversation, ...over } = promises;
      expectThat(
        promises,
        conversation !== "" && Object.values(over).every((promise) => promise === ""),
        "something with a ground of its own keeps the promise of the one under it",
      );
      return promises;
    });
    await check(
      `${density}x · searchable task picker, keyboard choice, default and focus`,
      async () => {
        // From the task's row in the list, the one place its icon is changed.
        const row = page.locator(`.side-task[data-thread-id="${flights}"] .side-task__main`);
        const change = async () => {
          await row.click({ button: "right" });
          await page.locator('[data-action="change-icon"]').click();
        };
        await change();
        const picker = page.getByRole("dialog", { name: "Task icon", exact: true });
        await picker.waitFor();
        const count = await picker.locator(".workspace-icon-picker__grid button").count();
        expectThat(
          { count },
          count === 130 &&
            (await picker.getByRole("button", { name: "Initials", exact: true }).count()) === 0,
          "task icon catalog or default option is wrong",
        );
        await capture(page, "change-icon-picker", density);
        await picker.getByRole("searchbox", { name: "Search icons" }).fill("hotel");
        await picker.getByRole("searchbox", { name: "Search icons" }).press("Enter");
        await page.waitForFunction(
          () =>
            document.querySelector(".conv-header .task-mark")?.getAttribute("data-icon") ===
            "hotel",
        );
        const focused = await row.evaluate((el) => el === document.activeElement);
        expectThat({ focused }, focused, "focus did not return to the task's row");
        await change();
        await page.getByRole("button", { name: "Use default", exact: true }).click();
        await page.waitForFunction(
          () =>
            document.querySelector(".conv-header .task-mark")?.getAttribute("data-icon") ===
            "document",
        );
        await page.evaluate(async (id) => {
          const m = Reflect.get(window, "opensteerMock") as MockHostClient;
          await m.dispatch({
            type: "thread.icon.set",
            threadId: id,
            icon: "plane",
            idempotencyKey: "journey-restore-plane",
          });
        }, flights);
        return { count, focused, defaultIcon: "document" };
      },
    );
    await check(`${density}x · a subagent beside its conversation`, async () => {
      await page.evaluate(() => {
        const mock = Reflect.get(window, "opensteerMock") as MockHostClient;
        const { id } = mock
          .getSnapshot()
          .threads.find(({ title }) => title === "Subagents everywhere")!;
        history.pushState({}, "", `/tasks/${id}`);
        dispatchEvent(new PopStateEvent("popstate"));
      });
      await page
        .locator('[data-agent-key^="node:"] > .agent-step__row > button.agent-step__head')
        .filter({ hasText: "Trace the client" })
        .first()
        .click();
      await page.locator(".workspace__beside .live-shade").first().waitFor({ state: "attached" });
      const marks = await page.evaluate(solidMarks);
      expectThat(
        { marks },
        // The pane shows the page's own light through it; the conversation does not.
        kept(marks) && marks.some(({ mark, beside }) => mark === "live words" && !beside),
        "live words are drawn for solid ground over the page's light",
      );
      return { marks };
    });
    // A task that handed out work draws the task it handed out with that task's own mark.
    await page.goto(`${web.origin}/tasks/${assigning}`);
    await page.locator(".subagent-mark .task-mark").first().waitFor();
    await capture(page, "conversation-assignment", density);
    await check(`${density}x · assignment marks`, async () => {
      const marks = await page.locator(".subagent-mark .task-mark").count();
      expectThat({ marks }, marks > 0, "assignment identity is wrong");
      return { marks };
    });
    // A connected agent's mark stands at a task mark's size beside one: whole inside its button
    // on a tab's row, cut round from the icon of a start tile it is in, in its own view's head, and
    // on what it asks.
    await page.goto(`${web.origin}/?mock-agents&mock-agent-work`);
    await page.locator(".side-tab .occupant-mark--agent .agent-mark").first().waitFor();
    await capture(page, "agent-marks-sidebar", density, ".sidebar");
    await check(`${density}x · agent marks at a task mark's sizes`, async () => {
      const tabs = await page.locator(".side-tab .occupant-mark--agent").evaluateAll((buttons) =>
        buttons.map((button) => {
          const mark = button.querySelector(".agent-mark")!.getBoundingClientRect();
          const own = button.getBoundingClientRect();
          const row = button.closest(".side-tab")!.getBoundingClientRect();
          return {
            size: [mark.width, mark.height],
            centred:
              Math.abs(mark.x + mark.width / 2 - (own.x + own.width / 2)) <= 0.5 &&
              Math.abs(mark.y + mark.height / 2 - (own.y + own.height / 2)) <= 0.5,
            inRow: mark.top >= row.top && mark.bottom <= row.bottom && mark.right <= row.right,
          };
        }),
      );
      const taskSizes = await page
        .locator(".side-tab .occupant-mark .task-mark")
        .evaluateAll((marks) => marks.map((mark) => mark.getBoundingClientRect().width));
      await page.locator(".side-new__main").first().click();
      await page.locator(".start-tile").first().waitFor();
      await page.evaluate((connectionId) => {
        (Reflect.get(window, "opensteerMock") as MockHostClient).mockComputerUseSession({
          owner: { kind: "agent", connectionId },
        });
      }, claude);
      const startTile = ".start-tile:has(.start-tile__task .agent-mark)";
      await page.locator(startTile).waitFor();
      await capture(page, "agent-marks-start-tile", density, startTile);
      const start = await page.locator(`${startTile} .start-tile__task`).evaluate((holder) => {
        const mark = holder.querySelector(".agent-mark")!.getBoundingClientRect();
        return {
          size: [mark.width, mark.height],
          roundCut: parseFloat(getComputedStyle(holder).borderTopLeftRadius) >= mark.width / 2,
        };
      });
      await page.goto(
        `${web.origin}/agents/${encodeURIComponent(grok)}?mock-agents&mock-agent-work`,
      );
      await page.locator(".operation-request__by .agent-mark").waitFor();
      // The card slides in, and a box read part way can round to just off its size.
      await page
        .locator(".request-card:has(.operation-request__by)")
        .evaluate((card) => Promise.all(card.getAnimations().map(({ finished }) => finished)));
      const sizeOf = (selector: string) =>
        page.locator(selector).evaluate((mark) => {
          const box = mark.getBoundingClientRect();
          return [box.width, box.height];
        });
      const observed = {
        tabs,
        taskSizes,
        start,
        header: await sizeOf(".conv-header__mark .agent-mark"),
        request: await sizeOf(".operation-request__by .agent-mark"),
      };
      expectThat(
        observed,
        tabs.length > 0 &&
          tabs.every(({ size, centred, inRow }) => size.join() === "16,16" && centred && inRow) &&
          taskSizes.length > 0 &&
          taskSizes.every((width) => width === 16) &&
          start.size.join() === "16,16" &&
          start.roundCut &&
          observed.header.join() === "20,20" &&
          observed.request.join() === "16,16",
        "an agent's mark is not its task-mark size, spills out of its button or row, or is cut square",
      );
      return observed;
    });
    await page.goto(`${web.origin}/`);
    await page.locator(".side-task[data-thread-id]").first().waitFor();
    await page.evaluate(async () => {
      const client = Reflect.get(window, "opensteerMock") as MockHostClient;
      const snapshot = client.getSnapshot();
      const task = snapshot.threads.find(
        (thread) => thread.listed && thread.purpose === "task" && thread.status === "idle",
      )!;
      const unread = task.latestRunCompletedAt;
      if (unread) await client.visitThread(task.id, unread);
      await client.setTaskDone(task.id, true);
    });
    await page.getByRole("button", { name: /^Done, \d+ tasks?$/u }).click();
    const doneList = page.getByRole("list", { name: "Done", exact: true });
    await doneList.locator(".side-task[data-thread-id]").first().waitFor();
    await check(`${density}x · quiet settled rows retain exceptional failure`, async () => {
      // Done shows in place of Tasks, so each list is read in its own view.
      const read = (done: boolean) =>
        page.locator(".side-task[data-thread-id]").evaluateAll(
          (rows, done) =>
            rows.map((row) => ({
              classes: row.className,
              done,
              failureSeen: row.querySelector(".task-state__disc")?.hasAttribute("data-seen"),
              state: row.querySelector(".task-state")?.getAttribute("data-state"),
              quiet: row.querySelector(".task-mark")?.classList.contains("task-mark--quiet"),
              unread:
                row
                  .querySelector(".side-task__main")
                  ?.getAttribute("aria-label")
                  ?.includes(", unread") ?? false,
              title: row.textContent,
            })),
          done,
        );
      const doneRows = await read(true);
      await page.getByRole("button", { name: /^Show tasks:/u }).click();
      // The choice's name carries how many Active holds: "Active 9".
      await page.getByRole("menuitemradio", { name: /^Active(?: \d+)?$/u }).click();
      await page.getByRole("list", { name: "Tasks", exact: true }).waitFor();
      const observed = [...doneRows, ...(await read(false))];
      const quiet = observed.filter((row) => row.done && row.state === "finished");
      // A read failure keeps its cross, muted like the rest of the row.
      const unreadFailures = observed.filter((row) => row.state === "failed" && row.unread);
      const seenFailure = observed.find((row) =>
        row.title?.includes("Download the September card statements"),
      );
      const asking = observed.filter((row) => row.state === "asking");
      expectThat(
        { rows: observed },
        quiet.length > 0 &&
          quiet.every((row) => row.quiet) &&
          unreadFailures.length > 0 &&
          unreadFailures.every((row) => !row.quiet && row.failureSeen === false) &&
          seenFailure?.state === "failed" &&
          seenFailure.failureSeen === true &&
          !seenFailure.unread &&
          seenFailure.quiet === true &&
          asking.length > 0 &&
          asking.every((row) => !row.quiet),
        "done rows are loud, an unread failure or an ask was muted, or a read failure lost its quiet cross",
      );
      return { rows: observed };
    });
    await page.goto(`${web.origin}/tasks/${flights}`);
    await page.locator(".side-tab").first().waitFor();
    const current = await page.evaluate(() => {
      const m = Reflect.get(window, "opensteerMock") as MockHostClient;
      m.scriptPlaces();
      const s = m.getSnapshot();
      return {
        run: s.runQueue.find((run) => run.threadId === "thr_b21e07d4-9c3a-4f62-8e1d-73a5c0f4d912")!,
        tabId: [...s.tabs.rows.values()].find(
          (row) => row.kind === "page" && row.title === "Launch brief",
        )!.tabId as string,
      };
    });
    await page.evaluate(
      ({ id, tabId }) =>
        (Reflect.get(window, "opensteerMock") as MockHostClient).actInPlace(id, tabId),
      { id: flights, tabId: current.tabId },
    );
    await page.locator(`.side-tab[data-place-key="${current.tabId}"] .side-tab__main`).click();
    await page.locator(".browser-stage .cursor-layer--middle").waitFor();
    // The page this device shows for the tab, which choosing the tab bound.
    const viewer = await page
      .waitForFunction((tabId) => {
        const viewer = (Reflect.get(window, "opensteerMock") as MockHostClient).tabViewer(tabId);
        return viewer?.kind === "page"
          ? { sessionId: viewer.sessionId as string, id: viewer.surfaceId as string }
          : null;
      }, current.tabId)
      .then((handle) => handle.jsonValue() as Promise<{ sessionId: string; id: string }>);
    const tab = { ...viewer, title: "Launch brief" };
    await page.waitForFunction(
      ({ sessionId, id }) =>
        (Reflect.get(window, "opensteerMock") as MockHostClient).mockMediaPicture({
          kind: "browser",
          sessionId,
          surfaceId: id,
        }) !== null &&
        (document.querySelector(".browser-stage canvas")?.getBoundingClientRect().width ?? 0) > 0,
      tab,
    );
    await page.clock.install();
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
    await page.evaluate(
      ({ id, tab, tabId, run }) => {
        const m = Reflect.get(window, "opensteerMock") as MockHostClient;
        const now = Date.now();
        const geometryRevision =
          m.mockMediaPicture({ kind: "browser", sessionId: tab.sessionId, surfaceId: tab.id })
            ?.geometry.geometryRevision ?? 1;
        // The Host says where a Run acts by the tab it acts in.
        m.scriptPlaces().apply({
          type: "host.place-activity",
          activity: {
            tabId,
            threadId: id,
            runId: run.id,
            generation: 1,
            seq: 1,
            order: 1000,
            at: now,
            expiresAt: now + 15000,
            pointer: { x: 0.35, y: 0.3 },
            geometryRevision,
          },
        });
      },
      { id: flights, tab, tabId: current.tabId, run: current.run },
    );
    const cursor = page.locator(`.browser-stage .acur[data-thread-id="${flights}"]`);
    await page.waitForFunction(
      ({ sessionId, id }) =>
        (Reflect.get(window, "opensteerMock") as MockHostClient).mockMediaPicture({
          kind: "browser",
          sessionId,
          surfaceId: id,
        }) !== null &&
        (document.querySelector(".browser-stage canvas")?.getBoundingClientRect().width ?? 0) > 0,
      tab,
    );
    await cursor.locator(".acur__ptr").waitFor();
    await capture(page, "cursor-over-page", density);
    await check(
      `${density}x · icon-only edit reaches cursor and occupants without new activity`,
      async () => {
        const beforeArt = await cursor.locator(".workspace-icon-glyph").innerHTML();
        await page.evaluate(async (id) => {
          const m = Reflect.get(window, "opensteerMock") as MockHostClient;
          await m.dispatch({
            type: "thread.icon.set",
            threadId: id,
            icon: "hotel",
            idempotencyKey: "journey-cursor-hotel",
          });
        }, flights);
        await page.waitForFunction(
          (id) =>
            document
              .querySelector(`.side-task[data-thread-id="${id}"] .task-mark`)
              ?.getAttribute("data-icon") === "hotel",
          flights,
        );
        const observed = {
          cursorGlyph: await cursor.locator(".workspace-icon-glyph").count(),
          cursorArt: await cursor.locator(".workspace-icon-glyph").innerHTML(),
          occupants: await page
            .locator(`.occupant-mark[data-thread-id="${flights}"] .task-mark[data-icon="hotel"]`)
            .count(),
          color: await cursor.evaluate((el) =>
            getComputedStyle(el).getPropertyValue("--acur-color").trim(),
          ),
          label: await cursor.locator(".acur__name").textContent(),
        };
        expectThat(
          observed,
          observed.cursorGlyph === 1 &&
            observed.cursorArt !== beforeArt &&
            observed.occupants > 0 &&
            observed.color === markColorPaint.lime.cursor &&
            observed.label === "Tokyo flights in May",
          "live icon edit did not propagate to occupants/cursor",
        );
        await page.emulateMedia({ reducedMotion: "reduce" });
        const animations = await page
          .locator(".working-ring:not([data-settling])")
          .evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
        expectThat(
          { animations },
          animations.length > 0 && animations.every((name) => name === "none"),
          "working rings still turn under reduced motion",
        );
        return { ...observed, animations };
      },
    );
    await check(`${density}x · no renderer errors`, async () => {
      expectThat({ pageErrors }, pageErrors.length === 0, "renderer errors occurred");
      return { pageErrors };
    });
    await context.close();
  }
} catch (error) {
  abort(error);
} finally {
  await web.close();
}
await finishJourney(directory, checks, {
  artifactDirectory: directory,
  screenshots,
  palette: markColorPaint,
  command: "pnpm --filter @opensteer/web test:task-marks",
  head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  viewport: { width: 1440, height: 1000 },
  densities: [1, 2],
});
