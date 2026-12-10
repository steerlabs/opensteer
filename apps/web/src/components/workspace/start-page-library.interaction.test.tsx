// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import { pluginItemKey, siteItemKey, startPagePinLimit } from "@opensteer/client/host";
import type { MockHostClient } from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  history,
  mount,
  placeParams,
  showShelf,
  until,
} from "./workspace.interaction.test-support.js";

async function openStartPage(options?: Parameters<typeof mount>[1]) {
  await mount("/?panel=browser", options);
  if (!document.querySelector(".start-page"))
    await click(element(".side-section--tabs .side-new__main"));
}

/** A Host where the person has made no apps yet. */
function withoutApps(source: MockHostClient) {
  const original = source.rpc["plugins.installed.list"];
  Object.defineProperty(source.rpc, "plugins.installed.list", {
    value: async (...args: Parameters<typeof original>) => {
      const result = await original(...args);
      return result.ok ? { ...result, data: { ...result.data, plugins: [] } } : result;
    },
  });
  return source;
}

const tabs = () =>
  [...document.querySelectorAll<HTMLButtonElement>("[role=tab]")].map((tab) => tab.textContent);
const selectedTab = () => element<HTMLButtonElement>("[role=tab][aria-selected=true]");
const grid = () => element<HTMLElement>("[role=tabpanel]");
/** The pin control in the corner of the tile named `label`. */
const pinOf = (label: string, scope: ParentNode = document) =>
  element<HTMLButtonElement>(
    ".start-tile__pin",
    element(`.start-tile[aria-label^='${label}']`, scope).closest(".start-grid__cell")!,
  );
const tileNames = (scope: ParentNode = grid()) =>
  [...scope.querySelectorAll(".start-tile .start-tile__name")].map((node) => node.textContent);

describe("New tab's library", () => {
  it("shows Recent first, and each shelf behind a tab the arrows move between", async () => {
    await openStartPage();
    await until("New tab never drew its shelves", () =>
      expect(tabs()).toEqual(["Recent", "Apps", "Computers", "Phones"]),
    );
    expect(selectedTab().textContent).toBe("Recent");
    expect(grid().getAttribute("aria-labelledby")).toBe(selectedTab().id);
    expect(selectedTab().getAttribute("aria-controls")).toBe(grid().id);
    // Recent mixes kinds, each saying where it lives.
    const recent = [...grid().querySelectorAll<HTMLElement>(".start-tile")];
    expect(recent.length).toBeGreaterThan(0);
    expect(
      recent
        .filter((tile) => !tile.dataset.itemKey?.startsWith("site:"))
        .every((tile) => tile.querySelector(".start-tile__where")),
    ).toBe(true);

    await act(async () => {
      selectedTab().focus();
      selectedTab().dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
      );
    });
    expect(selectedTab().textContent).toBe("Apps");
    expect(document.activeElement).toBe(selectedTab());
    await act(async () => {
      selectedTab().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" }));
    });
    expect(selectedTab().textContent).toBe("Phones");
    expect(tileNames()).toEqual(["Pixel 7", "Work iPhone"]);

    await showShelf("Computers");
    expect(
      [
        ...grid().querySelectorAll(
          ".start-computer:not(.start-computer--away) .start-computer__name",
        ),
      ].map((node) => node.textContent),
    ).toEqual(["Mac mini", "Studio Mac"]);
    // Each computer ends with the way to add another app.
    expect(
      [...grid().querySelectorAll<HTMLButtonElement>(".start-tile--quiet")].map((tile) =>
        tile.getAttribute("aria-label"),
      ),
    ).toEqual(["Add an app on Mac mini", "Add an app on Studio Mac"]);

    // The shelf is kept for the next New tab.
    await click(element(".side-section--tabs .side-new__main"));
    expect(selectedTab().textContent).toBe("Computers");
  });

  it("lists the person's own apps under Apps, and a tile opens its app as a tab", async () => {
    await openStartPage();
    await showShelf("Apps");
    const tile = await until("New tab never listed the person's apps", () => {
      const found = grid()
        .querySelector(".start-tile__own-app")
        ?.closest<HTMLButtonElement>(".start-tile");
      expect(found).toBeTruthy();
      return found!;
    });
    const opened = vi.spyOn(client, "openTab");
    await click(tile);
    expect(opened).toHaveBeenCalledWith({ kind: "plugin", pluginId: expect.any(String) });
    const tab = await opened.mock.results[0]!.value;
    await until(`${tile.getAttribute("aria-label")} never showed in its tab`, () =>
      expect(new URLSearchParams(history.at(-1)!.search).get("tab")).toBe(tab.tabId),
    );
  });

  it("opens All apps beside the start page, keeping it", async () => {
    await openStartPage();
    await showShelf("Apps");
    const before = history.at(-1)!;
    const all = await until("Apps never ended with All apps", () =>
      [...grid().querySelectorAll<HTMLButtonElement>(".start-tile")].find(
        (button) => button.textContent === "All apps",
      )!,
    );
    await click(all);
    expect(history.at(-1)!.path).toBe("/apps");
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(before.search));
    expect(document.querySelector(".start-page")).not.toBeNull();
  });

  it("draws no Apps tab when the person has no apps", async () => {
    await openStartPage({ hostClient: withoutApps });
    await until("New tab never drew its shelves", () => expect(tabs()).toContain("Computers"));
    expect(tabs()).not.toContain("Apps");
  });

  it("pins any tile above the library, in order, and unpins it from its menu", async () => {
    await openStartPage();
    const pinned = () => document.querySelector<HTMLElement>("section[aria-labelledby$='-pinned']");
    expect(pinned()).toBeNull();
    await showShelf("Phones");
    await click(pinOf("Work iPhone"));
    await showShelf("Computers");
    await click(pinOf("Notes on"));
    await until("Nothing was pinned", () =>
      expect(tileNames(pinned()!)).toEqual(["Work iPhone", "Notes"]),
    );
    // Where it lives is said wherever kinds mix.
    expect(
      [...pinned()!.querySelectorAll(".start-tile__where")].map((node) => node.textContent),
    ).toEqual(["Phone", "Mac mini"]);
    expect(client.browserPreferences.pinnedItems).toHaveLength(2);

    // The keyboard reaches the same choice through the tile's menu.
    const tile = element<HTMLButtonElement>(".start-tile[aria-label^='Work iPhone']", pinned()!);
    await act(async () => {
      tile.focus();
      tile.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "F10",
          shiftKey: true,
        }),
      );
    });
    const unpin = await until("The tile's menu never offered Unpin", () =>
      [...document.querySelectorAll<HTMLElement>(".popover [role=menuitem]")].find(
        (node) => node.textContent === "Unpin",
      )!,
    );
    await click(unpin);
    await until("Work iPhone was never unpinned", () =>
      expect(tileNames(pinned()!)).toEqual(["Notes"]),
    );
    await click(pinOf("Notes on", pinned()!));
    await until("The pinned shelf never left with its last pin", () => expect(pinned()).toBeNull());
  });

  it("lets go of pins that are gone, keeps an away computer's, and says why Pin is off when full", async () => {
    const gone = pluginItemKey("plugin-removed");
    let away = "";
    const sites = Array.from({ length: startPagePinLimit - 2 }, (_, n) =>
      siteItemKey(`https://site${n}.example`),
    );
    await openStartPage({
      hostClient: (source) => {
        const offline = source
          .getSnapshot()
          .machines.find((machine) => machine.name === "Studio iMac")!;
        away = `app:${offline.id}:com.example.away`;
        source.browserPreferences.pinnedItems = [...sites, gone, away];
        return source;
      },
    });
    // The uninstalled app is let go once the person's apps are read; the app on the computer
    // that is away waits for it, though nothing draws it now.
    await until("The gone pin was never let go", () =>
      expect(client.browserPreferences.pinnedItems).toEqual([...sites, away]),
    );

    await showShelf("Phones");
    const free = pinOf("Work iPhone");
    expect(free.getAttribute("aria-disabled")).toBeNull();
    await click(free);
    expect(client.browserPreferences.pinnedItems).toHaveLength(startPagePinLimit);

    const full = pinOf("Pixel 7");
    expect(full.getAttribute("aria-disabled")).toBe("true");
    expect(full.title).toBe(`You can pin up to ${startPagePinLimit}`);
    await click(full);
    expect(client.browserPreferences.pinnedItems).not.toContain(
      element<HTMLElement>(".start-tile[aria-label^='Pixel 7']", grid()).dataset.itemKey,
    );
    expect(client.browserPreferences.pinnedItems).toHaveLength(startPagePinLimit);

    const tile = element<HTMLButtonElement>(".start-tile[aria-label^='Pixel 7']", grid());
    await act(async () => {
      tile.focus();
      tile.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          key: "F10",
          shiftKey: true,
        }),
      );
    });
    const pin = await until("The tile's menu never offered Pin", () =>
      element<HTMLButtonElement>(".popover [role=menuitem]"),
    );
    expect(pin.disabled).toBe(true);
    expect(pin.textContent).toBe(`PinYou can pin up to ${startPagePinLimit}`);
  });
});
