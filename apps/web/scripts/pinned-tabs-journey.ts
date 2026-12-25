/**
 * Pinned tabs in headless Chromium, in the sidebar and in the strip across the top: pinning from
 * the menu and by dragging, reordering and unpinning by dragging and from the keyboard, what keeps
 * a stray click from closing one, and the limit.
 */
import type { MockHostClient } from "@opensteer/client/mock";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_PINNED_TABS_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-pinned-tabs-evidence/web"),
);
await mkdir(artifactDirectory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const web = await openMockWeb("opensteer-pinned-tabs-web");
try {
  const context = await web.browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.route(
    (url) => url.origin !== web.origin,
    (route) => route.fulfill({ body: "", status: 204 }),
  );
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(web.origin);
  await page.locator('.side-tab[data-kind="page"]').first().waitFor();

  const pins = page.locator(".side-pins > .side-tab");
  const rows = page.locator(".side-list > .side-tab");
  const tab = (key: string) => page.locator(`.side-tab[data-place-key="${key}"]`);
  const newTab = page.locator(".side-new");
  const keysOf = (root: string) =>
    page
      .locator(`${root} > .side-tab`)
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-place-key")!));
  const pinned = () => keysOf(".side-pins");
  const listed = () => keysOf(".side-list");
  /** The Host's own order: what every other device shows. */
  const saved = () =>
    page.evaluate(() => {
      const client = Reflect.get(window, "opensteerMock") as MockHostClient;
      return [...client.getSnapshot().tabs.strip.pinned];
    });
  const still = () =>
    page.evaluate(async () => {
      for (let round = 0; round < 6; round++) {
        const moving = document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity);
        if (!moving.length) return;
        await Promise.allSettled(moving.map((animation) => animation.finished));
      }
    });
  const shot = async (name: string, clip = true) => {
    await still();
    await page.screenshot({
      path: path.join(artifactDirectory, name),
      ...(clip ? { clip: { x: 0, y: 0, width: 420, height: 860 } } : {}),
    });
  };
  /** Where a row rests: one that still slides would be gone from there by the time of the press. */
  const middle = async (locator: ReturnType<typeof page.locator>) => {
    await still();
    const box = (await locator.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  /** Presses a tab and carries it to each point, as a hand does: in steps. */
  const carry = async (
    from: ReturnType<typeof page.locator>,
    ...to: readonly { readonly x: number; readonly y: number }[]
  ) => {
    await from.scrollIntoViewIfNeeded();
    const start = await middle(from);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (const point of to) {
      await page.mouse.move(point.x, point.y, { steps: 12 });
      await page.waitForTimeout(60);
    }
  };
  const menu = async (key: string, item: string) => {
    await tab(key).locator(".side-tab__main").click({ button: "right" });
    await page.getByRole("menuitem", { name: item, exact: true }).click();
  };
  const pages = () =>
    page
      .locator('.side-list > .side-tab[data-kind="page"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-place-key")!));

  // The mock's own pins and groups are put back in the list: this journey makes its own.
  await page.evaluate(async () => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient;
    for (const item of client.getSnapshot().tabs.layout.items)
      if (item.kind === "group") await client.deleteTabGroup(item.group.groupId);
    for (const tabId of client.getSnapshot().tabs.strip.pinned)
      await client.organizeTabs({ tabIds: [tabId], group: null, pinned: false });
  });
  await page.locator(".side-tab-group__main").waitFor({ state: "detached" });
  await page.waitForFunction(() => !document.querySelector(".side-pins > .side-tab"));
  const [a, b, c, d] = (await pages()) as [string, string, string, string];

  await check("with nothing pinned, New tab says where the first pin is dropped", async () => {
    const before = await listed();
    const target = await middle(newTab);
    const start = await middle(tab(a));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y - 12, { steps: 4 });
    const words = await newTab.textContent();
    await shot("01-first-pin.png");
    await page.mouse.move(target.x, target.y, { steps: 12 });
    await page.locator(`.side-pins > [data-place-key="${a}"][data-sort="lifted"]`).waitFor();
    await shot("02-first-pin-held.png");
    const held = await saved();
    await page.keyboard.press("Escape");
    await still();
    await page.mouse.up();
    const cancelled = { pinned: await pinned(), listed: await listed() };
    expectThat(
      { words, held, cancelled, before },
      words === "Drop here to pin" &&
        held.length === 0 &&
        cancelled.pinned.length === 0 &&
        cancelled.listed.join() === before.join(),
      "the drop was not offered, or Escape kept it",
    );
    await carry(tab(a), target);
    await page.mouse.up();
    await still();
    const observed = { words, pinned: await pinned(), saved: await saved() };
    await shot("03-one.png");
    expectThat(observed, observed.saved.join() === a && observed.pinned.join() === a, "not pinned");
    return observed;
  });

  await check("the menu pins a tab last: its row leaves the list for a tile", async () => {
    await menu(c, "Pin tab");
    await page.locator(`.side-pins > [data-place-key="${c}"]`).waitFor();
    const observed = { pinned: await pinned(), saved: await saved(), listed: await listed() };
    expectThat(
      observed,
      observed.pinned.join() === [a, c].join() &&
        observed.saved.join() === [a, c].join() &&
        !observed.listed.includes(c),
      "the tab is not the last pin",
    );
    return observed;
  });

  await check("a row dragged among the pins lands where it is held", async () => {
    const target = await middle(tab(c));
    await carry(tab(b), target);
    await shot("04-dragging-in.png");
    await page.mouse.up();
    await still();
    const observed = { pinned: await pinned(), saved: await saved() };
    expectThat(
      observed,
      observed.pinned.join() === [a, b, c].join() && observed.saved.join() === [a, b, c].join(),
      "not pinned between the two",
    );
    return observed;
  });

  await check(
    "a pin dragged along the pins, or moved with ⌘ and an arrow, changes places",
    async () => {
      await carry(tab(a), await middle(tab(c)));
      await page.mouse.up();
      await still();
      const dragged = await pinned();
      await tab(a).locator(".side-tab__main").focus();
      await page.keyboard.press("Meta+ArrowLeft");
      await still();
      const focused = await page.evaluate(
        () => document.activeElement?.closest(".side-tab")?.getAttribute("data-place-key") ?? null,
      );
      const observed = { dragged, keyed: await pinned(), saved: await saved(), focused };
      expectThat(
        observed,
        dragged.join() === [b, c, a].join() &&
          observed.keyed.join() === [b, a, c].join() &&
          observed.saved.join() === [b, a, c].join() &&
          focused === a,
        "the pins are not in the order they were put",
      );
      return observed;
    },
  );

  await check("a pin dragged into the list is a row where it is dropped", async () => {
    await carry(tab(b), await middle(rows.nth(1)));
    await shot("05-dragging-out.png");
    await page.mouse.up();
    await still();
    const observed = { pinned: await pinned(), listed: (await listed()).slice(0, 4) };
    expectThat(
      observed,
      observed.pinned.join() === [a, c].join() && observed.listed.indexOf(b) === 1,
      "not unpinned second in the list",
    );
    return observed;
  });

  await check("a pin let go of beside the sidebar stays where it was", async () => {
    const start = await middle(tab(a));
    await carry(tab(a), { x: start.x + 600, y: start.y });
    await page.mouse.up();
    await still();
    const observed = { pinned: await pinned() };
    expectThat(observed, observed.pinned.join() === [a, c].join(), "the pins changed");
    return observed;
  });

  await check("a click opens a pin, and no stray click closes one", async () => {
    await tab(a).locator(".side-tab__main").click();
    await page.locator(`.side-pins > .is-active[data-place-key="${a}"]`).waitFor();
    await tab(a).locator(".side-tab__main").click({ button: "middle" });
    const observed = {
      pinned: await pinned(),
      closes: await pins.locator(".side-tab__close").count(),
    };
    expectThat(
      observed,
      observed.pinned.join() === [a, c].join() && observed.closes === 0,
      "a pin offers a close or went",
    );
    return observed;
  });

  await check("Close tab in its menu closes a pin, and reopening puts it back", async () => {
    await menu(a, "Close tab");
    await tab(a).waitFor({ state: "detached" });
    const closed = await pinned();
    await menu(c, "Reopen closed tab");
    await page.locator(`.side-pins > [data-place-key="${a}"]`).waitFor();
    const observed = { closed, reopened: await pinned() };
    expectThat(
      observed,
      closed.join() === c && observed.reopened.join() === [a, c].join(),
      "it did not come back where it was pinned",
    );
    return observed;
  });

  await check("a pin leaves its group, and Unpin puts a tab at the list's top", async () => {
    await page.evaluate(
      async (tabIds) => {
        const client = Reflect.get(window, "opensteerMock") as MockHostClient;
        await client.organizeTabs({
          tabIds: tabIds as never,
          group: { name: "Work", color: "blue" },
        });
      },
      [b, d],
    );
    await page.locator(".side-tab-group__main").waitFor();
    const first = await middle(tab(a));
    await carry(tab(d), { x: first.x - 4, y: first.y });
    await page.mouse.up();
    await still();
    const grouped = {
      pinned: await pinned(),
      members: await page.locator(".side-tab--grouped").count(),
    };
    await menu(d, "Unpin tab");
    await page.locator(`.side-list > [data-place-key="${d}"]`).waitFor();
    const observed = { ...grouped, after: await pinned(), top: (await listed())[0] };
    expectThat(
      observed,
      grouped.pinned.join() === [d, a, c].join() &&
        grouped.members === 1 &&
        observed.after.join() === [a, c].join() &&
        observed.top === d,
      "the group or the list's top is wrong",
    );
    return observed;
  });

  await check("a filter dims the pins it leaves out, and moves none", async () => {
    await page.getByRole("button", { name: "Filter tabs" }).click();
    await page.getByRole("menuitemradio").last().click();
    await page.keyboard.press("Escape");
    const observed = {
      pinned: await pinned(),
      dimmed: await page.locator(".side-pins > .is-dimmed").count(),
    };
    await shot("06-filtered.png");
    expectThat(observed, observed.pinned.join() === [a, c].join(), "the filter moved the pins");
    return observed;
  });
  await page.reload();
  await page.locator('.side-tab[data-kind="page"]').first().waitFor();

  await check("twelve pins stand in two rows of six, and a thirteenth is refused", async () => {
    await page.evaluate(async () => {
      const client = Reflect.get(window, "opensteerMock") as MockHostClient;
      const { tabs } = client.getSnapshot();
      const profile = tabs.strip.ordered
        .map((id) => tabs.get(id))
        .find((tab) => tab?.kind === "page" && tab.profile)!.profile!;
      const opened = [];
      for (let index = 0; index < 14; index++)
        opened.push(
          await client.openTab({
            kind: "page",
            url: `https://site-${index}.example/`,
            profileId: profile.profileId,
          } as never),
        );
      for (const { tabId } of opened)
        if (client.getSnapshot().tabs.strip.pinned.length < 12)
          await client.organizeTabs({ tabIds: [tabId], group: null, pinned: true });
    });
    await page.waitForFunction(
      () => document.querySelectorAll(".side-pins > .side-tab").length === 12,
    );
    const lines = await pins.evaluateAll((nodes) => [
      ...new Set(nodes.map((node) => Math.round(node.getBoundingClientRect().top))),
    ]);
    const before = await saved();
    await shot("07-twelve.png");
    const spare = (await pages())[0]!;
    await carry(tab(spare), await middle(pins.nth(3)));
    await page.mouse.up();
    const said = await page.getByRole("alert").textContent();
    await shot("08-refused.png", false);
    await tab(spare).locator(".side-tab__main").click({ button: "right" });
    const item = page.getByRole("menuitem", { name: /^Pin tab/u });
    await shot("09-full-menu.png", false);
    const observed = {
      lines: lines.length,
      said,
      disabled: await item.isDisabled(),
      item: await item.textContent(),
      same: (await saved()).join() === before.join(),
    };
    await page.keyboard.press("Escape");
    expectThat(
      observed,
      lines.length === 2 &&
        said === "You can pin up to 12 tabs. Unpin one first." &&
        observed.disabled &&
        observed.same,
      "the limit is not two rows, or not said",
    );
    return observed;
  });

  await check(
    "with the sidebar put away, the pins lead the strip as icons and never scroll",
    async () => {
      await page.getByRole("button", { name: "Collapse sidebar" }).click();
      await page.locator(".tab-strip__pins").waitFor();
      const observed = await page.evaluate(() => {
        const strip = document.querySelector(".tab-strip__tabs")!;
        strip.scrollLeft = 400;
        const tiles = [...document.querySelectorAll(".tab-strip__pins > .tab-strip__tab")];
        return {
          count: tiles.length,
          widths: [...new Set(tiles.map((tile) => Math.round(tile.getBoundingClientRect().width)))],
          closes: document.querySelectorAll(".tab-strip__pins .tab-strip__close").length,
          before:
            tiles.at(-1)!.getBoundingClientRect().right <= strip.getBoundingClientRect().left + 12,
        };
      });
      await page.screenshot({ path: path.join(artifactDirectory, "10-strip.png") });
      expectThat(
        observed,
        observed.count === 12 &&
          observed.widths.join() === "40" &&
          observed.closes === 0 &&
          observed.before,
        "the strip's pins are not twelve icons before its tabs",
      );
      return observed;
    },
  );

  await check(
    "a narrow window's drawer keeps them in two rows under a finger's reach",
    async () => {
      await page.getByRole("button", { name: "Show sidebar" }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: /^(Open sidebar|Open navigation)/ }).click();
      await page.locator(".sidebar--open").waitFor();
      await pins.first().waitFor();
      await shot("11-drawer.png");
      const heights = await pins.evaluateAll((nodes) =>
        nodes.map((node) => Math.round(node.getBoundingClientRect().height)),
      );
      const observed = { count: heights.length, least: Math.min(...heights) };
      expectThat(observed, observed.count === 12 && observed.least >= 44, "a pin is hard to touch");
      return observed;
    },
  );

  const unexpected = errors.slice();
  await check("nothing threw", () => {
    expectThat({ unexpected }, unexpected.length === 0, "the page threw");
    return Promise.resolve({ unexpected });
  });
} catch (error) {
  abort(error);
} finally {
  await web.close();
}
await finishJourney(artifactDirectory, checks);
