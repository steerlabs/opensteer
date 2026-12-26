// @vitest-environment happy-dom
import { HostTransportError } from "@opensteer/client/connections";
import { deviceThingId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  approvedAppItemKey,
  pluginItemKey,
  siteItemKey,
  startPagePinLimit,
} from "@opensteer/client/host";
import * as media from "../../media/media-viewer-registry.js";
import type { ApprovedComputerApp } from "@opensteer/protocol";
import type { MockHostClient } from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  history,
  mount,
  placeParams,
  pressEnter,
  typeInto,
  startPlace,
  startPlaces,
  startShelf,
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

/** Each section's name, top to bottom: Pinned, Recent, Apps and devices. */
const headings = () =>
  [...document.querySelectorAll<HTMLElement>(".start-shelf__heading")].map(
    (heading) => heading.textContent,
  );
const shelf = startShelf;
/** The pin control in the corner of the tile named `label`. */
const pinOf = (label: string, scope: ParentNode = document) =>
  element<HTMLButtonElement>(
    ".start-tile__pin",
    element(`.start-tile[aria-label^='${label}']`, scope).closest(".start-grid__cell")!,
  );
const tileNames = (scope: ParentNode = document) =>
  [...scope.querySelectorAll(".start-tile .start-tile__name")].map((node) => node.textContent);

describe("New tab's library", () => {
  it("aligns both profile panels with the end of the search control", async () => {
    await openStartPage();
    const rect = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.matches(".start-page__pill")) return new DOMRect(450, 48, 100, 32);
      if (this.matches(".popover--profiles")) return new DOMRect(0, 0, 320, 220);
      return rect.call(this);
    });
    await click(element(".start-page__pill"));
    expect(element<HTMLElement>(".popover--profiles").style.left).toBe("230px");
    await click(
      [...document.querySelectorAll<HTMLElement>(".popover--profiles [role=menuitem]")].find(
        (item) => item.textContent === "New profile",
      )!,
    );
    expect(element<HTMLElement>(".popover--profiles[role=dialog]").style.left).toBe("230px");
  });

  async function startProfile() {
    const add = [
      ...document.querySelectorAll<HTMLElement>(".popover--profiles [role=menuitem]"),
    ].find((item) => item.textContent === "New profile");
    expect(add).toBeDefined();
    await click(add!);
    return element<HTMLInputElement>('.popover--profiles input[aria-label="New profile name"]');
  }

  async function slowCreation() {
    await openStartPage();
    await click(element(".start-page__pill"));
    const field = await startProfile();
    await typeInto(field, "Studio");
    const reply = Promise.withResolvers<void>();
    const dispatch = client.dispatch.bind(client);
    const sent = vi.spyOn(client, "dispatch").mockImplementationOnce((async (
      ...args: Parameters<typeof client.dispatch>
    ) => {
      await reply.promise;
      return dispatch(...args);
    }) as typeof client.dispatch);
    await click(element(".popover--profiles button[type=submit]"));
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ type: "browser.profile.create" }));
    return { reply, sent };
  }

  async function dismissProfile() {
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector(".popover--profiles")).toBeNull();
  }

  it("selects a profile created after an outside click and forgets the submitted draft", async () => {
    const { reply } = await slowCreation();
    await dismissProfile();
    await act(async () => reply.resolve());
    expect(element(".start-page__pill-name").textContent).toBe("Studio");
    await click(element(".start-page__pill"));
    expect((await startProfile()).value).toBe("");
  });

  it("keeps a later choice when the earlier creation finishes", async () => {
    const { reply } = await slowCreation();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await click(
      [...document.querySelectorAll<HTMLElement>(".popover--profiles [role=menuitemradio]")].find(
        (item) => item.querySelector(".picker__label")?.textContent === "Work",
      )!,
    );
    await act(async () => reply.resolve());
    expect(element(".start-page__pill-name").textContent).toBe("Work");
    await click(element(".start-page__pill"));
    expect((await startProfile()).value).toBe("");
  });

  it("reopens the same creation after Escape and reports a lost reply in the picker", async () => {
    const { reply, sent } = await slowCreation();
    const escape = () =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    await escape();
    const field = await startProfile();
    expect(field.value).toBe("Studio");
    expect(field.disabled).toBe(true);
    const submit = element<HTMLButtonElement>(".popover--profiles button[type=submit]");
    expect(submit.disabled).toBe(true);
    await escape();
    await act(async () =>
      reply.reject(new HostTransportError("unreachable", { outcomeUnknown: true })),
    );
    expect(element(".popover--profiles [role=alert]").textContent).toContain(
      "Couldn't confirm this profile was created",
    );
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("reports a lost reply outside the form and on reopening without sending again", async () => {
    const { reply, sent } = await slowCreation();
    await dismissProfile();
    await act(async () =>
      reply.reject(new HostTransportError("unreachable", { outcomeUnknown: true })),
    );
    expect(document.querySelector(".start-page [role=alert]")?.textContent).toContain(
      "Couldn't confirm this profile was created",
    );
    await click(element(".start-page__pill"));
    expect((await startProfile()).value).toBe("Studio");
    expect(element(".popover--profiles [role=alert]").textContent).toContain(
      "Couldn't confirm this profile was created",
    );
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("creates and chooses a profile in Browse with without losing the search", async () => {
    await openStartPage();
    const query = element<HTMLInputElement>(".start-page__input");
    await typeInto(query, "maps");
    await click(element(".start-page__pill"));
    const first = await startProfile();
    expect(document.activeElement).toBe(first);
    await typeInto(first, "👩‍💻 Studio");
    expect(element(".popover--profiles .pavatar").textContent).toBe("👩‍💻");
    await act(async () => {
      first.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    const field = await startProfile();
    expect(field.value).toBe("");
    await typeInto(field, "Studio");
    await click(element(".popover--profiles button[type=submit]"));
    await until("New tab did not select the new profile", () =>
      expect(element(".start-page__pill-name").textContent).toBe("Studio"),
    );
    expect(query.value).toBe("maps");
    expect(document.activeElement).toBe(query);
    expect(client.browserPreferences.browserChoice).toEqual({
      kind: "profile",
      profileId: client.getSnapshot().browserProfiles.find((p) => p.name === "Studio")?.id,
    });
  });

  it("keeps the profile's name accessible beside its mark in the picker and after selection", async () => {
    await openStartPage({
      hostClient: (source) => {
        source.getSnapshot().browserProfiles.find((p) => p.name === "Work")!.colour = 3;
        return source;
      },
    });
    await click(element(".start-page__pill"));
    const row = [
      ...document.querySelectorAll<HTMLElement>(".popover--profiles [role=menuitemradio]"),
    ].find((item) => item.querySelector(".picker__label")?.textContent === "Work")!;
    const disc = element<HTMLElement>(".pavatar", row);
    expect(disc.textContent).toBe("W");
    expect(disc.getAttribute("aria-hidden")).toBe("true");
    expect(disc.style.getPropertyValue("--pavatar-tint")).toBe("#CC3355");
    await click(row);
    expect(element(".start-page__pill").getAttribute("aria-label")).toBe(
      "Browse with Work. Change",
    );
    expect(
      element<HTMLElement>(".start-page__pill .pavatar").style.getPropertyValue("--pavatar-tint"),
    ).toBe("#CC3355");
  });

  it("shows Recent, then each place with how many it holds: own apps, ready computers, phones, then those away", async () => {
    await openStartPage();
    await until("New tab never listed its places", () =>
      expect(startPlaces()).toEqual([
        "Your apps, 6 apps",
        "Mac mini, 2 apps",
        "Studio Mac, 1 app",
        "Phones, 2 phones",
        "Alex's MacBook Pro, Needs permission",
        "Studio iMac, Offline",
      ]),
    );
    expect(headings()).toEqual(["Recent", "Apps and devices"]);
    for (const heading of document.querySelectorAll<HTMLElement>(".start-shelf__heading"))
      expect(heading.closest("section")?.getAttribute("aria-labelledby")).toBe(heading.id);
    // The places are tabs named by their heading, one chosen and reached by Tab, over its panel.
    const list = element<HTMLElement>("[role=tablist]", shelf("Apps and devices"));
    expect(list.getAttribute("aria-labelledby")).toBe(
      element(".start-shelf__heading", shelf("Apps and devices")).id,
    );
    const tabs = [...list.querySelectorAll<HTMLElement>("[role=tab]")];
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual([
      "true",
      ...Array.from({ length: 5 }, () => "false"),
    ]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1, -1, -1]);
    const panel = element<HTMLElement>("[role=tabpanel]", shelf("Apps and devices"));
    expect(tabs.every((tab) => tab.getAttribute("aria-controls") === panel.id)).toBe(true);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0]!.id);

    // Recent mixes kinds: a Mac app or a phone says where it lives; a site and the person's own
    // app live here and say nothing.
    const recent = [...shelf("Recent").querySelectorAll<HTMLElement>(".start-tile")];
    // Nothing lays the grid out here, so Recent holds all it has.
    expect(recent.length).toBeGreaterThan(2);
    const elsewhere = (tile: HTMLElement) => /^(app|phone):/u.test(tile.dataset.itemKey ?? "");
    expect(recent.some(elsewhere)).toBe(true);
    for (const tile of recent)
      expect(tile.querySelector(".start-tile__where") !== null, tile.dataset.itemKey).toBe(
        elsewhere(tile),
      );

    // A place holds one kind, and says nothing more under each name.
    const phones = await startPlace("Phones");
    expect(tileNames(phones)).toEqual(["Pixel 7", "Work iPhone"]);
    expect(phones.querySelector(".start-tile__where")).toBeNull();
    // A ready computer leads on to adding another app there.
    const macMini = await startPlace("Mac mini");
    expect(tileNames(macMini)).toEqual(["Calendar", "Notes"]);
    expect(element(".start-places__action", macMini).getAttribute("aria-label")).toBe(
      "Add an app on Mac mini",
    );
  });

  it("keeps the Mac app identifiable if its native artwork cannot decode", async () => {
    await openStartPage();
    const mac = await startPlace("Mac mini");
    const calendar = element(".start-tile[aria-label^='Calendar']", mac);
    const image = await until("Calendar artwork never loaded", () =>
      element<HTMLImageElement>("img.computer-use__app-mark", calendar),
    );
    expect(image.src).toMatch(/^data:image\/png;base64,/u);
    await act(async () => image.dispatchEvent(new Event("error")));
    expect(element(".computer-use__app-mark", calendar).textContent).toBe("C");
    expect(tileNames(mac)).toEqual(["Calendar", "Notes"]);
  });

  it("keeps Recent to two rows of as many tiles as the pane lays across", async () => {
    // Laid out one across, as in the narrowest pane, it holds two of all it has.
    const laidOut = window.getComputedStyle.bind(window);
    const oneAcross = vi.spyOn(window, "getComputedStyle").mockImplementation((node, pseudo) => {
      const style = laidOut(node, pseudo);
      return node.classList.contains("start-grid")
        ? ({ ...style, gridTemplateColumns: "86px" } as CSSStyleDeclaration)
        : style;
    });
    try {
      await openStartPage();
      await until("Recent never kept to two rows", () =>
        expect(shelf("Recent").querySelectorAll(".start-tile")).toHaveLength(2),
      );
    } finally {
      oneAcross.mockRestore();
    }
  });

  it("opens on the person's own apps, and a tile opens its app as a tab", async () => {
    await openStartPage();
    const tile = await until("New tab never listed the person's apps", () => {
      const found = element<HTMLElement>("[role=tabpanel]", shelf("Apps and devices"))
        .querySelector(".start-tile__own-app")
        ?.closest<HTMLButtonElement>(".start-tile");
      expect(found).toBeTruthy();
      return found!;
    });
    expect(startPlaces()[0]).toMatch(/^Your apps, /u);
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
    const before = history.at(-1)!;
    const all = element<HTMLButtonElement>(".start-places__action", await startPlace("Your apps"));
    expect(all.textContent).toBe("All apps");
    await click(all);
    expect(history.at(-1)!.path).toBe("/apps");
    expect(placeParams(history.at(-1)!.search)).toBe(placeParams(before.search));
    expect(document.querySelector(".start-page")).not.toBeNull();
  });

  it("lists no Your apps when the person has none, and opens on the computer at hand", async () => {
    await openStartPage({ hostClient: withoutApps });
    await until("New tab never listed its places", () =>
      expect(startPlaces()[0]).toBe("Mac mini, 2 apps"),
    );
    expect(startPlaces().some((place) => place.startsWith("Your apps, "))).toBe(false);
    expect(document.querySelector(".start-place[aria-selected=true]")?.textContent).toContain(
      "Mac mini",
    );
  });

  it("moves between places with the arrow keys, Home and End, and opens on the one last chosen", async () => {
    await openStartPage();
    await until("New tab never listed its places", () => expect(startPlaces()).toHaveLength(6));
    const chosen = () => document.querySelector<HTMLElement>(".start-place[aria-selected=true]")!;
    const press = (key: string) =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }),
        );
      });
    await act(async () => chosen().focus());
    await press("ArrowDown");
    expect(chosen().getAttribute("aria-label")).toBe("Mac mini, 2 apps");
    expect(document.activeElement).toBe(chosen());
    // What the place holds follows at once.
    expect(tileNames(element("[role=tabpanel]", shelf("Apps and devices")))).toEqual([
      "Calendar",
      "Notes",
    ]);
    await press("End");
    expect(chosen().getAttribute("aria-label")).toBe("Studio iMac, Offline");
    await press("ArrowRight");
    expect(chosen().getAttribute("aria-label")).toMatch(/^Your apps, /u);
    await press("ArrowUp");
    expect(chosen().getAttribute("aria-label")).toBe("Studio iMac, Offline");
    await press("Home");
    await press("ArrowRight");
    await press("ArrowRight");
    expect(chosen().getAttribute("aria-label")).toBe("Studio Mac, 1 app");
    expect(document.activeElement).toBe(chosen());

    // The next New tab opens on it.
    await click(element('.side-section--tabs [aria-label="Close New tab"]'));
    await until("New tab never closed", () =>
      expect(document.querySelector(".start-page")).toBeNull(),
    );
    await click(element(".side-section--tabs .side-new__main"));
    await until("New tab never opened on Studio Mac", () =>
      expect(chosen().getAttribute("aria-label")).toBe("Studio Mac, 1 app"),
    );
  });

  it("opens the computer's settings from its permission notice", async () => {
    await openStartPage();
    const asking = await startPlace("Alex's MacBook Pro");
    expect(asking.querySelector(".start-places__action")).toBeNull();
    // One control, named by what it says and described by where it goes.
    const notice = element<HTMLButtonElement>("button.start-notice", asking);
    expect(notice.textContent).toBe(
      "Needs permissionAllow Accessibility on Alex's MacBook Pro to see its apps.",
    );
    expect(notice.title).toBe("Open Alex's MacBook Pro in Settings");
    expect(asking.querySelectorAll("button:not(.start-tile, .start-tile__pin)")).toHaveLength(1);
    await click(notice);
    await until("The notice never opened the computer's page", () =>
      expect(history.at(-1)!.path).toMatch(/^\/settings\/devices\//u),
    );
  });

  it("explains why an offline computer's apps are unavailable without offering an action", async () => {
    await openStartPage();
    const away = await startPlace("Studio iMac");
    expect(element(".start-notice", away).textContent).toBe(
      "OfflineYou can open its apps once it’s back online.",
    );
    expect(element(".start-notice", away).tagName).toBe("DIV");
    expect(away.querySelector("button:not(.start-tile)")).toBeNull();
  });

  it("pins any tile above the library, in order, and unpins it from its menu", async () => {
    await openStartPage();
    const pinned = () => document.querySelector<HTMLElement>("section[aria-labelledby$='-pinned']");
    expect(pinned()).toBeNull();
    await click(pinOf("Work iPhone", await startPlace("Phones")));
    await click(pinOf("Notes on", await startPlace("Mac mini")));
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
    const unpin = await until("The tile's menu never offered to remove it", () =>
      [...document.querySelectorAll<HTMLElement>(".popover [role=menuitem]")].find(
        (node) => node.textContent === "Remove from Favorites",
      )!,
    );
    await click(unpin);
    await until("Work iPhone was never unpinned", () =>
      expect(tileNames(pinned()!)).toEqual(["Notes"]),
    );
    await click(pinOf("Notes on", pinned()!));
    await until("The pinned shelf never left with its last pin", () => expect(pinned()).toBeNull());
  });

  it("lets go of pins that are gone, keeps an away computer's, and says why nothing is added when full", async () => {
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

    const phones = await startPlace("Phones");
    const free = pinOf("Work iPhone", phones);
    expect(free.getAttribute("aria-disabled")).toBeNull();
    await click(free);
    expect(client.browserPreferences.pinnedItems).toHaveLength(startPagePinLimit);

    const full = pinOf("Pixel 7", phones);
    expect(full.getAttribute("aria-disabled")).toBe("true");
    expect(full.title).toBe(`You can have up to ${startPagePinLimit} favorites`);
    await click(full);
    expect(client.browserPreferences.pinnedItems).not.toContain(
      element<HTMLElement>(".start-tile[aria-label^='Pixel 7']", phones).dataset.itemKey,
    );
    expect(client.browserPreferences.pinnedItems).toHaveLength(startPagePinLimit);

    const tile = element<HTMLButtonElement>(".start-tile[aria-label^='Pixel 7']", phones);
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
    const pin = await until("The tile's menu never offered to add it", () =>
      element<HTMLButtonElement>(".popover [role=menuitem]"),
    );
    expect(pin.disabled).toBe(true);
    expect(pin.textContent).toBe(
      `Add to FavoritesYou can have up to ${startPagePinLimit} favorites`,
    );
  });

  it("keeps cached apps visible on reopen without forgetting a new pin until a fresh read succeeds", async () => {
    let initialApps: readonly ApprovedComputerApp[] = [];
    let addedApp!: ApprovedComputerApp;
    let approvedReply!: () => Promise<readonly ApprovedComputerApp[]>;
    await openStartPage({
      hostClient: (source) => {
        const original = source.listApprovedComputerApps.bind(source);
        approvedReply = () => original();
        vi.spyOn(source, "listApprovedComputerApps").mockImplementation(() => approvedReply());
        return source;
      },
    });
    await until("New tab never drew Mac mini's apps", async () =>
      expect(tileNames(await startPlace("Mac mini"))).toContain("Notes"),
    );
    initialApps = await client.listApprovedComputerApps();
    const notes = initialApps.find(
      (app): app is ApprovedComputerApp & { readonly target: { readonly kind: "app" } } =>
        app.target.kind === "app" && app.name === "Notes",
    )!;
    addedApp = {
      ...notes,
      thingId: deviceThingId(notes.machineId, "app:macos:com.apple.mail"),
      name: "Mail",
      target: {
        kind: "app",
        app: {
          ...notes.target.app,
          bundleId: "com.apple.mail",
          displayName: "Mail",
        },
      },
    };
    const addedKey = approvedAppItemKey(addedApp);
    const reallyGone = `app:${notes.machineId}:com.example.really-gone`;

    // Close New Tab so StartPage unmounts while its approved-apps cache stays warm.
    await click(element('.side-section--tabs [aria-label="Close New tab"]'));
    await until("New tab never closed", () =>
      expect(document.querySelector(".start-page")).toBeNull(),
    );

    // Another window approves Mail and pins it while this window only holds the cached list.
    client.browserPreferences.pinnedItems = [addedKey];
    const pendingFresh = Promise.withResolvers<readonly ApprovedComputerApp[]>();
    approvedReply = () => pendingFresh.promise;

    await click(element(".side-section--tabs .side-new__main"));
    await until("New tab never reopened with cached apps", () =>
      expect(tileNames()).toContain("Notes"),
    );
    // Cached apps display right away, and the new pin survives while the fresh read is in flight.
    await act(async () => {});
    expect(client.browserPreferences.pinnedItems).toEqual([addedKey]);

    // Once the fresh read brings Mail, the kept pin draws in Pinned.
    await act(async () => pendingFresh.resolve([...initialApps, addedApp]));
    await until("Mail never drew in Favorites after the fresh read", () =>
      expect(tileNames(element<HTMLElement>("section[aria-labelledby$='-pinned']"))).toContain(
        "Mail",
      ),
    );
    expect(client.browserPreferences.pinnedItems).toEqual([addedKey]);

    // Reopen with a failing read: cached apps stay visible and an unconfirmed pin is still kept.
    await click(element('.side-section--tabs [aria-label="Close New tab"]'));
    await until("New tab never closed", () =>
      expect(document.querySelector(".start-page")).toBeNull(),
    );
    client.browserPreferences.pinnedItems = [addedKey, reallyGone];
    approvedReply = () => Promise.reject(new Error("Host restarting"));
    await click(element(".side-section--tabs .side-new__main"));
    await until("New tab never reopened with cached apps on failure", () =>
      expect(tileNames()).toContain("Notes"),
    );
    await act(async () => {});
    expect(client.browserPreferences.pinnedItems).toEqual([addedKey, reallyGone]);

    // Reopen with a fresh successful read lacking the removed app: now it is forgotten.
    await click(element('.side-section--tabs [aria-label="Close New tab"]'));
    await until("New tab never closed", () =>
      expect(document.querySelector(".start-page")).toBeNull(),
    );
    approvedReply = () => Promise.resolve([...initialApps, addedApp]);
    await click(element(".side-section--tabs .side-new__main"));
    await until("The gone pin was never forgotten after a fresh read", () =>
      expect(client.browserPreferences.pinnedItems).toEqual([addedKey]),
    );
  });
});

it("preconnects only at a committed page open, before openTab, and releases on refusal", async () => {
  await openStartPage();
  const release = vi.fn();
  const preconnect = vi.spyOn(media, "preconnectPage").mockReturnValue(release);
  const open = vi.spyOn(client, "openTab").mockRejectedValueOnce(new Error("unavailable"));
  const input = element<HTMLInputElement>(".start-page__input");
  await typeInto(input, "example.org");
  expect(preconnect).not.toHaveBeenCalled();
  await pressEnter(input);
  expect(preconnect).toHaveBeenCalledOnce();
  expect(preconnect.mock.invocationCallOrder[0]!).toBeLessThan(open.mock.invocationCallOrder[0]!);
  expect(open.mock.calls[0]![0].kind).toBe("page");
  expect(release).toHaveBeenCalledOnce();
});
