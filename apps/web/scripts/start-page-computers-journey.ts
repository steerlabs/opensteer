/**
 * The New tab's computers, end to end in a real browser: the production web
 * build against the mock Host, driven in headless Chromium while the mock's
 * computers go offline, need their owner and come back. Each computer is one
 * of New tab's places, beside the person's own apps and their phones.
 *
 * Ways this journey can fail, each checked below:
 *  1. An offline computer vanishes, stays among the places that open instead
 *     of moving after them, or says nothing on its place of why.
 *  2. Chosen, an offline computer does not say why, offers a way on that
 *     leads nowhere, or draws its apps as tiles that look or act openable.
 *  3. A computer waiting on its owner does not say what it needs, the arrow
 *     keys cannot reach it among the places, or its settings do not open its
 *     page.
 *  4. Typing hides an offline computer's app, ranks it before a row that
 *     opens, offers to open it, lets the highlight land on it, or asks the
 *     Host for a view of it.
 *  5. The keyboard is dropped on the page body: by a tile or a place whose
 *     computer goes and comes back (Chromium drops focus from any node that
 *     moves), or by a way on (Add app, the notice that leads to a computer's
 *     page) that goes from under it.
 *  6. A narrow window does not lay the places along one line, wraps or cuts a
 *     place's name, loses the chosen place out of the line's view, lets Recent
 *     run past two rows, or scrolls the page sideways.
 *  7. A computer that is back does not move back to its own place, or its
 *     apps do not open.
 *  8. A first read of the approved apps that fails is never read again.
 *
 * `result.json` and screenshots go to
 * OPENSTEER_START_PAGE_COMPUTERS_E2E_ARTIFACT_DIR, or
 * `opensteer-start-page-computers-e2e` in the system temporary directory.
 */
import type { MockHostClient } from "@opensteer/client/mock";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_START_PAGE_COMPUTERS_E2E_ARTIFACT_DIR ??
    path.join(tmpdir(), "opensteer-start-page-computers-e2e"),
);
// A task whose agent holds no Mac app: there the address's middle is the start page. (Where a
// task's agent is using a Mac app, as the preview's second task does with Keynote, the middle
// shows that app's picture instead, and New tab opens the start page.)
const taskPath = "/tasks/thr_00000000-0000-4000-8000-000000000003";
// What the chosen place holds: Recent may hold the same app too.
const panel = ".start-places__panel";
const keynote = `${panel} .start-tile[aria-label^='Keynote on']`;
const field = "Search websites, apps and devices";
/** A place's tab, by its name. */
const placeTab = (name: string) => `.start-place[aria-label^="${name}, "]`;
/** A place's tab once it says `says`: how many it holds, or why it can't show them. */
const placeSays = (name: string, says: string) => `.start-place[aria-label="${name}, ${says}"]`;
type Status = "online" | "offline" | "update-pending";

const { checks, check, abort } = journeyChecks();

await rm(artifactDirectory, { force: true, recursive: true });
await mkdir(artifactDirectory, { recursive: true });
const web = await openMockWeb("opensteer-start-page-computers-web");
const { browser, origin } = web;

try {
  const context = await browser.newContext({ viewport: { height: 900, width: 1280 } });
  context.setDefaultTimeout(5_000);
  context.setDefaultNavigationTimeout(10_000);
  // Nothing leaves the machine: anything outside the app answers here.
  await context.route(
    (url) => url.origin !== origin,
    (route) => route.fulfill({ body: "", contentType: "text/plain", status: 204 }),
  );
  const page = await context.newPage();
  const shot = (name: string) =>
    page.screenshot({ animations: "disabled", path: path.join(artifactDirectory, name) });

  /** A fresh mock world on the New tab, counting the views the page asks the Host for. */
  const openStartPage = async () => {
    await page.goto(`${origin}${taskPath}?panel=browser`);
    await page.locator(placeSays("Studio Mac", "1 app")).waitFor();
    await page.evaluate(() => {
      const client = Reflect.get(window, "opensteerMock") as MockHostClient;
      const open = client.openTab;
      Reflect.set(window, "viewsAsked", 0);
      // A Mac app or phone opens as a window or phone tab; a page is not a view.
      Reflect.set(client, "openTab", (...args: Parameters<MockHostClient["openTab"]>) => {
        if (args[0].kind === "window" || args[0].kind === "phone")
          Reflect.set(window, "viewsAsked", Number(Reflect.get(window, "viewsAsked")) + 1);
        return open(...args);
      });
    });
  };
  const setStatus = (name: string, status: Status) =>
    page.evaluate(
      ([machineName, next]) => {
        const client = Reflect.get(window, "opensteerMock") as MockHostClient;
        const machine = client.getSnapshot().machines.find((item) => item.name === machineName)!;
        client.setMachineStatus(machine.id, next);
      },
      [name, status] as const,
    );
  const needsPermission = (name: string) =>
    page.evaluate((machineName) => {
      const client = Reflect.get(window, "opensteerMock") as MockHostClient;
      const machine = client.getSnapshot().machines.find((item) => item.name === machineName)!;
      client.setComputerUseReadiness(machine.id, "permission-required");
      return machine.id;
    }, name);
  /** The places in order, each as a screen reader hears its tab. */
  const places = () =>
    page.$$eval(".start-place", (nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  /** Where the place named `name` stands among the places. */
  const at = (all: readonly (string | null)[], name: string) =>
    all.findIndex((label) => label?.startsWith(`${name}, `));
  /** Chooses the place named `name`, once what it holds is drawn. */
  const choose = async (name: string) => {
    const tab = page.locator(placeTab(name));
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
    const id = await tab.getAttribute("id");
    await page.locator(`${panel}[aria-labelledby="${id}"]`).waitFor();
    return page.locator(panel);
  };
  const viewsAsked = () => page.evaluate(() => Number(Reflect.get(window, "viewsAsked")));
  const focused = () =>
    page.evaluate(() => {
      const active = document.activeElement;
      return active === document.body
        ? "body"
        : (active?.getAttribute("aria-label") ?? active?.className ?? null);
    });

  await check(
    "an offline computer moves after the places that open, says why, and its apps stay in view but never open",
    async () => {
      await openStartPage();
      const before = await places();
      await shot("1-all-online.png");
      await setStatus("Studio Mac", "offline");
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      const after = await places();
      const studio = await choose("Studio Mac");
      const tile = page.locator(keynote);
      await tile.hover();
      const observed = {
        before,
        after,
        dot: await page.locator(`${placeTab("Studio Mac")} .start-place__dot--away`).count(),
        why: await studio.locator(".start-notice").textContent(),
        waysOn: await studio.locator("button:not(.start-tile, .start-tile__pin), a").count(),
        tile: await tile.evaluate((node) => {
          const style = getComputedStyle(node);
          return {
            label: node.getAttribute("aria-label"),
            unavailable: node.classList.contains("is-unavailable"),
            background: style.backgroundColor,
            cursor: style.cursor,
          };
        }),
        viewsAsked: 0,
      };
      await shot("2-studio-mac-offline.png");
      await tile.click();
      observed.viewsAsked = await viewsAsked();
      expectThat(
        observed,
        at(before, "Studio Mac") < at(before, "Phones") && at(before, "Mac mini") === 1,
        "the computers did not start in their own order, after the person's own apps",
      );
      expectThat(
        observed,
        at(after, "Studio Mac") > at(after, "Phones") && at(after, "Mac mini") === 1,
        "the offline computer did not move after the places that open",
      );
      expectThat(observed, observed.dot === 1, "the offline place wears no dot");
      expectThat(
        observed,
        observed.why === "OfflineYou can open its apps once it’s back online.",
        "it does not say why",
      );
      expectThat(observed, observed.waysOn === 0, "it offers a way on that leads nowhere");
      expectThat(
        observed,
        observed.tile.label === "Keynote on Studio Mac, Offline" && observed.tile.unavailable,
        "its app does not say it won't open",
      );
      expectThat(
        observed,
        observed.tile.background === "rgba(0, 0, 0, 0)" && observed.tile.cursor !== "pointer",
        "its app lights up under the pointer",
      );
      expectThat(observed, observed.viewsAsked === 0, "its app asked the Host for a view");
      return observed;
    },
  );

  await check(
    "a computer waiting on its owner says what it needs; the arrow keys reach it, and its notice opens its page",
    async () => {
      await openStartPage();
      await setStatus("Studio Mac", "offline");
      const miniId = await needsPermission("Mac mini");
      await page.locator(placeSays("Mac mini", "Needs permission")).waitFor();
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      // From the first place, down the places, each shown as it is reached.
      await choose("Your apps");
      await page.locator(placeTab("Your apps")).focus();
      const visited: (string | null)[] = [];
      for (let step = 0; step < 8 && visited.at(-1) !== "Mac mini, Needs permission"; step++) {
        await page.keyboard.press("ArrowDown");
        visited.push(await focused());
      }
      const chosen = await page
        .locator('.start-place[aria-selected="true"]')
        .getAttribute("aria-label");
      const mini = page.locator(panel);
      const notice = mini.locator("button.start-notice");
      const why = await notice.textContent();
      const addApp = await mini.locator(".start-places__action").count();
      await shot("3-needs-owner.png");
      await notice.hover();
      await shot("3b-needs-owner-hover.png");
      await notice.click();
      await page.waitForURL((url) => url.pathname.startsWith("/settings/devices/"));
      const observed = { visited, chosen, why, addApp, path: new URL(page.url()).pathname };
      expectThat(
        observed,
        visited.at(-1) === "Mac mini, Needs permission" && chosen === visited.at(-1),
        "the arrow keys did not reach the computer, or did not show it",
      );
      expectThat(
        observed,
        why === "Needs permissionAllow Screen Recording on Mac mini to see its apps." &&
          addApp === 0,
        "it does not say what its owner can do, or offers Add app",
      );
      expectThat(
        observed,
        observed.path === `/settings/devices/${encodeURIComponent(miniId)}`,
        "its notice did not open its computer's page",
      );
      return observed;
    },
  );

  await check(
    "typing finds an offline computer's app after what opens, says why and never opens it",
    async () => {
      await openStartPage();
      await setStatus("Studio Mac", "offline");
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      const field = page.locator(".start-page__input");
      await field.fill("k");
      const keynoteRow = page.locator(".start-result", { hasText: "Keynote" });
      await keynoteRow.waitFor();
      const active = () =>
        page.locator(".start-result.is-active .start-result__title").textContent();
      const rows = await page.$$eval(".start-result", (nodes) =>
        nodes.map((node) => [
          node.querySelector(".start-result__title")?.textContent,
          node.querySelector(".start-result__action")?.textContent,
          node.classList.contains("is-inert"),
        ]),
      );
      const highlighted = [await active()];
      for (const key of ["ArrowDown", "ArrowUp", "ArrowUp"]) {
        await field.press(key);
        highlighted.push(await active());
      }
      await keynoteRow.hover();
      highlighted.push(await active());
      await shot("4-typed-offline-app.png");
      const url = page.url();
      // It is aria-disabled, which Playwright won't click; a person's pointer still can.
      await keynoteRow.click({ force: true });
      const observed = {
        rows,
        highlighted,
        cursor: await keynoteRow.evaluate((node) => getComputedStyle(node).cursor),
        urlAfterClick: page.url() === url,
        refusal: await page.locator(".start-page__refusal").count(),
        viewsAsked: await viewsAsked(),
      };
      expectThat(
        observed,
        JSON.stringify(rows) ===
          JSON.stringify([
            ["k", "Search the web · Guest", false],
            ["Keynote", "Offline", true],
          ]),
        "the search is not first, or the offline app is not found, said and inert after it",
      );
      expectThat(
        observed,
        highlighted.every((title) => title === "k"),
        "the highlight landed on the offline app",
      );
      expectThat(observed, observed.cursor === "default", "the offline app looks choosable");
      expectThat(
        observed,
        observed.urlAfterClick && observed.refusal === 0 && observed.viewsAsked === 0,
        "choosing the offline app did something",
      );
      return observed;
    },
  );

  await check(
    "the keyboard stays where it is as computers go and come back, and a way on that goes hands it to the field",
    async () => {
      await openStartPage();
      // A tile whose computer goes stays, saying why, and keeps the keyboard.
      await choose("Studio Mac");
      await page.locator(keynote).focus();
      const onKeynote = await focused();
      await setStatus("Studio Mac", "offline");
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      const keynoteAway = await focused();
      await setStatus("Studio Mac", "online");
      await page.locator(placeSays("Studio Mac", "1 app")).waitFor();
      const keynoteBack = await focused();
      // A place that moves along the list keeps it, both ways.
      await page.locator(placeTab("Studio Mac")).focus();
      await setStatus("Studio Mac", "offline");
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      const tabAway = await focused();
      await setStatus("Studio Mac", "online");
      await page.locator(placeSays("Studio Mac", "1 app")).waitFor();
      const tabBack = await focused();
      // Add app goes once the computer needs its owner; its notice stops being a way on once the
      // computer is only away.
      const mini = await choose("Mac mini");
      await mini.locator(".start-places__action").focus();
      const onAddApp = await focused();
      await needsPermission("Mac mini");
      await page.locator(placeSays("Mac mini", "Needs permission")).waitFor();
      const afterAddApp = await focused();
      await mini.locator("button.start-notice").focus();
      const onSettings = await focused();
      await setStatus("Mac mini", "offline");
      await page.locator(placeSays("Mac mini", "Offline")).waitFor();
      const afterSettings = await focused();
      const observed = {
        onKeynote,
        keynoteAway,
        keynoteBack,
        tabAway,
        tabBack,
        onAddApp,
        afterAddApp,
        onSettings,
        afterSettings,
      };
      expectThat(
        observed,
        onKeynote === "Keynote on Studio Mac" &&
          keynoteAway === "Keynote on Studio Mac, Offline" &&
          keynoteBack === onKeynote,
        "a tile whose computer went and came back lost the keyboard",
      );
      expectThat(
        observed,
        tabAway === "Studio Mac, Offline" && tabBack === "Studio Mac, 1 app",
        "a place that moved along the list lost the keyboard",
      );
      expectThat(
        observed,
        onAddApp === "Add an app on Mac mini" && afterAddApp === field,
        "Add app going did not hand the keyboard to the search field",
      );
      expectThat(
        observed,
        onSettings === "start-notice start-notice--attention" && afterSettings === field,
        "the notice going did not hand the keyboard to the search field",
      );
      return observed;
    },
  );

  await check(
    "a narrow window lays the places along one line, the chosen one in view, their names whole, and a notice on the tiles' edge",
    async () => {
      await page.setViewportSize({ height: 844, width: 390 });
      await openStartPage();
      await setStatus("Studio Mac", "offline");
      await needsPermission("Mac mini");
      await page.locator(placeSays("Mac mini", "Needs permission")).waitFor();
      await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
      // The last place, reached by the keyboard, comes into the line's view.
      await page.locator('.start-place[aria-selected="true"]').focus();
      await page.keyboard.press("End");
      const line = await page.locator(".start-places__list").evaluate((list) => {
        const box = list.getBoundingClientRect();
        const tabs = [...list.querySelectorAll<HTMLElement>(".start-place")];
        const chosen = list.querySelector<HTMLElement>('[aria-selected="true"]')!;
        const chosenBox = chosen.getBoundingClientRect();
        return {
          scrolls: list.scrollWidth > list.clientWidth,
          oneLine: tabs.every(
            (tab) =>
              Math.abs(tab.getBoundingClientRect().top - tabs[0]!.getBoundingClientRect().top) < 1,
          ),
          tallest: Math.max(...tabs.map((tab) => tab.getBoundingClientRect().height)),
          whole: tabs.every((tab) => {
            const name = tab.querySelector<HTMLElement>(".start-place__name")!;
            return name.scrollWidth <= name.clientWidth;
          }),
          chosen: chosen.getAttribute("aria-label"),
          chosenInView: chosenBox.left >= box.left - 1 && chosenBox.right <= box.right + 1,
        };
      });
      const pageScrollsSideways = await page.evaluate(
        () => document.scrollingElement!.scrollWidth > window.innerWidth,
      );
      // Recent keeps to two rows of what fits across, as the browser lays the grid out.
      const recent = await page
        .getByRole("region", { name: "Recent", exact: true })
        .locator(".start-grid")
        .evaluate((grid) => {
          const tops = [...grid.querySelectorAll<HTMLElement>(".start-tile")].map((tile) =>
            Math.round(tile.getBoundingClientRect().top),
          );
          return {
            tracks: getComputedStyle(grid)
              .gridTemplateColumns.split(" ")
              .filter((track) => track.endsWith("px")).length,
            firstRow: tops.filter((top) => top === tops[0]).length,
            rows: new Set(tops).size,
          };
        });
      await shot("5-narrow.png");
      // The chosen chip names the place: under it, how many and the way on, or why it can't.
      const own = await choose("Your apps");
      const ownHead = {
        title: await own.locator(".start-places__title").isVisible(),
        count: await own.locator(".start-places__meta").textContent(),
        action: await own.locator(".start-places__action").textContent(),
      };
      const mini = await choose("Mac mini");
      const notice = await mini.locator(".start-notice").evaluate((card) => {
        const box = card.getBoundingClientRect();
        const sign = card.querySelector(".start-notice__sign")!.getBoundingClientRect();
        const words = card.querySelector(".start-notice__words")!.getBoundingClientRect();
        const go = card.querySelector(".start-notice__go")!.getBoundingClientRect();
        const icon = card
          .parentElement!.querySelector(".start-tile__icon")!
          .getBoundingClientRect();
        const panel = card.parentElement!.getBoundingClientRect();
        return {
          signOnIcons: Math.abs(sign.left - icon.left) <= 1,
          signCentred: Math.abs(sign.top + sign.height / 2 - (box.top + box.height / 2)) <= 1,
          wordsBetween: sign.right < words.left && words.right < go.left,
          inside: box.left >= panel.left - 0.5 && box.right <= panel.right + 0.5,
          goInside: go.right <= box.right - 8,
        };
      });
      const headShown = await mini.locator(".start-places__head").isVisible();
      await shot("5b-narrow-needs-owner.png");
      await page.setViewportSize({ height: 900, width: 1280 });
      const observed = { line, pageScrollsSideways, recent, ownHead, notice, headShown };
      expectThat(
        observed,
        line.scrolls && line.oneLine && line.tallest <= 34,
        "the places are not one line that scrolls sideways",
      );
      expectThat(observed, line.whole, "a place's name is cut");
      expectThat(
        observed,
        line.chosen === (await places()).at(-1) && line.chosenInView,
        "the chosen place is out of the line's view",
      );
      expectThat(observed, !pageScrollsSideways, "the page scrolls sideways");
      expectThat(
        observed,
        recent.tracks > 0 && recent.tracks === recent.firstRow && recent.rows <= 2,
        "Recent is measured across other than it is laid out, or runs past two rows",
      );
      expectThat(
        observed,
        !ownHead.title && /^\d+ apps?$/u.test(ownHead.count ?? "") && ownHead.action === "All apps",
        "the panel names the place again, or does not say how many and the way on",
      );
      expectThat(
        observed,
        Object.values(notice).every(Boolean) && !headShown,
        "the notice's sign leaves the tiles' edge, its words or chevron spill out, or an empty head stands over it",
      );
      return observed;
    },
  );

  await check("a computer that is back moves back to its own place and its apps open", async () => {
    await openStartPage();
    const before = await places();
    await setStatus("Studio Mac", "offline");
    await page.locator(placeSays("Studio Mac", "Offline")).waitFor();
    await setStatus("Studio Mac", "online");
    await page.locator(placeSays("Studio Mac", "1 app")).waitFor();
    const back = await places();
    await choose("Studio Mac");
    await page.locator(keynote).click();
    await page.locator(".owner-view").waitFor();
    const observed = {
      before,
      back,
      view: await page.locator(".owner-view").getAttribute("aria-label"),
      viewsAsked: await viewsAsked(),
    };
    await shot("6-back-and-open.png");
    expectThat(
      observed,
      JSON.stringify(back) === JSON.stringify(before),
      "the computer did not come back in its own place",
    );
    expectThat(
      observed,
      observed.viewsAsked === 1 && observed.view?.includes("Keynote") === true,
      "its app did not open",
    );
    return observed;
  });

  await check(
    "a first read of the approved apps that fails is read again, without reopening the tab",
    async () => {
      // A Host or Runner restarting (an update does both) can refuse the New
      // tab's first read; the tab that stays open must still get its apps.
      const restarting = await browser.newContext({ viewport: { height: 900, width: 1280 } });
      await restarting.route(
        (url) => url.origin !== origin,
        (route) => route.fulfill({ body: "", contentType: "text/plain", status: 204 }),
      );
      // A plain script: a function handed over would carry tsx's injected name
      // helper, which the page lacks, and the hook would silently not install.
      await restarting.addInitScript({
        content: `
          let installed;
          Object.defineProperty(window, "opensteerMock", {
            configurable: true,
            get() { return installed; },
            set(client) {
              const read = client.listApprovedComputerApps.bind(client);
              window.approvedReads = 0;
              client.listApprovedComputerApps = function () {
                window.approvedReads += 1;
                return window.approvedReads === 1
                  ? Promise.reject(new Error("The Host is restarting."))
                  : read();
              };
              installed = client;
            },
          });
        `,
      });
      restarting.setDefaultTimeout(5_000);
      restarting.setDefaultNavigationTimeout(10_000);
      const reopened = await restarting.newPage();
      await reopened.goto(`${origin}${taskPath}?panel=browser`);
      const appeared = await reopened
        .locator(placeSays("Studio Mac", "1 app"))
        .waitFor({ timeout: 15_000 })
        .then(
          () => true,
          () => false,
        );
      const observed = {
        appeared,
        reads: await reopened.evaluate(() => Number(Reflect.get(window, "approvedReads"))),
      };
      await reopened.screenshot({ path: path.join(artifactDirectory, "7-read-again.png") });
      await restarting.close();
      expectThat(observed, observed.reads >= 1, "the restart hook did not install");
      expectThat(
        observed,
        appeared && observed.reads >= 2,
        "the New tab stayed without its apps after one failed read",
      );
      return observed;
    },
  );

  await context.close();
} catch (error) {
  abort(error);
} finally {
  await web.close();
}

await finishJourney(artifactDirectory, checks);
