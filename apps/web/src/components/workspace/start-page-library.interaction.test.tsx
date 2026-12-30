// @vitest-environment happy-dom
import { HostTransportError } from "@opensteer/client/connections";
import { deviceThingId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  HostedBrowser,
  HttpHostClient,
  approvedAppItemKey,
  pluginItemKey,
  siteItemKey,
  startPagePinLimit,
} from "@opensteer/client/host";
import * as media from "../../media/media-viewer-registry.js";
import type { ApprovedComputerApp } from "@opensteer/protocol";
import { MockPersonalHost, type MockHostClient } from "@opensteer/client/mock";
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

async function startingBrowser() {
  await openStartPage({
    strict: true,
    hostClient: (source) => {
      vi.spyOn(source, "getSnapshot");
      return source;
    },
  });
  const base = client.getSnapshot();
  const placement = base.browserPlacements.find((entry) => entry.available)!;
  const device = base.machines.find((entry) => entry.selfRunnerId === placement.runnerId)!;
  const starting = {
    ...base,
    browserAvailable: false,
    ownBrowserStarting: true as const,
    browserProfiles: [],
    browserPlacements: [],
    machines: [],
  };
  const read = vi.mocked(client.getSnapshot);
  const publish = async (next: typeof base) => {
    read.mockReturnValue(next);
    await act(async () => client.setBrowserProfileHomes([]));
  };
  await publish(starting);
  const open = vi.spyOn(client, "openTab").mockRejectedValue(new Error("Open declined"));
  const input = element<HTMLInputElement>(".start-page__input");
  const ready: typeof base = {
    ...base,
    machines: [{ ...device, allowedModules: ["browser"] }],
    browserPlacements: [placement],
  };
  return { input, open, publish, ready, starting, device };
}

it("keeps the submitted address while the computer starts and opens it on that computer once", async () => {
  const { input, open, publish, ready, starting, device } = await startingBrowser();
  expect(document.body.textContent).toContain("Your computer is starting");
  expect(document.body.textContent).not.toContain("No computer can browse");
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  await pressEnter(input);
  expect(input.value).toBe("example.org/first");
  expect(document.body.textContent).toContain("This page will open");
  expect(open).not.toHaveBeenCalled();
  // A different computer becoming available does not take the page.
  await publish({
    ...ready,
    ownBrowserStarting: true,
    machines: [{ ...device, allowedModules: ["browser", "agents"] }],
  });
  expect(open).not.toHaveBeenCalled();
  // The Home reports availability and the device in separate reads.
  await publish({ ...starting, browserAvailable: true, ownBrowserStarting: undefined });
  expect(open).not.toHaveBeenCalled();
  await publish(ready);
  await publish({ ...ready, browserPlacements: [...ready.browserPlacements] });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "page",
      guest: true,
      computerId: device.id,
      url: "https://example.org/first",
    }),
    { typed: true },
  );
});

it.each(["edit", "cancel", "outside", "blur", "hidden", "leave", "end", "different Home"])(
  "lets go of a submitted search on %s while the computer starts",
  async (action) => {
    const { input, open, publish, ready, starting } = await startingBrowser();
    await typeInto(input, "nearby galleries");
    await pressEnter(input);
    expect(document.body.textContent).toContain("This page will open");
    if (action === "edit") {
      await typeInto(input, "new search");
      await typeInto(input, "nearby galleries");
    } else if (action === "cancel") await click(element(".start-page__quiet button"));
    else if (action === "outside")
      await act(async () => {
        document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      });
    else if (action === "blur" || action === "hidden")
      await act(async () => {
        if (action === "blur") window.dispatchEvent(new Event("blur"));
        else document.dispatchEvent(new Event("visibilitychange"));
      });
    else if (action === "leave")
      await click(element('.side-section--tabs [aria-label="Close New tab"]'));
    else if (action === "different Home") await publish({ ...starting, deploymentId: "another" });
    else {
      await publish({ ...starting, ownBrowserStarting: undefined });
      expect(document.body.textContent).toContain("No computer can browse right now.");
      expect(input.value).toBe("nearby galleries");
    }
    await publish(ready);
    expect(open).not.toHaveBeenCalled();
  },
);

it("holds a search across the first browser inventory and keeps the selected Guest", async () => {
  const { input, open, publish, ready, starting, device } = await startingBrowser();
  await publish({
    ...starting,
    loadedResources: starting.loadedResources.filter((kind) => kind !== "browser-availability"),
    ownBrowserStarting: undefined,
  });
  await typeInto(input, "nearby galleries");
  await pressEnter(input);
  expect(document.body.textContent).toContain("Checking for a browser");
  await publish(starting);
  expect(document.body.textContent).toContain("This page will open");
  expect(open).not.toHaveBeenCalled();
  await publish(ready);
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "page",
      guest: true,
      computerId: device.id,
      url: "https://www.google.com/search?q=nearby%20galleries",
    }),
    { typed: false },
  );
});

it("keeps the ordinary explanation when no browser is starting", async () => {
  const { input, open, publish, starting, ready } = await startingBrowser();
  await publish({ ...starting, ownBrowserStarting: undefined });
  expect(document.body.textContent).toContain("No computer can browse right now.");
  await typeInto(input, "example.org");
  await pressEnter(input);
  expect(document.body.textContent).toContain("No computer can browse right now.");
  await publish(starting);
  expect(document.body.textContent).not.toContain("No computer can browse");
  expect(document.body.textContent).toContain("Your computer is starting");
  expect(document.body.textContent).not.toContain("This page will open");
  await publish(ready);
  expect(document.body.textContent).not.toContain("No computer can browse");
  expect(input.value).toBe("example.org");
  expect(open).not.toHaveBeenCalled();
});

it("waits for an updating computer with a browser but leaves an offline one alone", async () => {
  const { input, open, publish, ready, starting, device } = await startingBrowser();
  const computer = {
    ...device,
    allowedModules: ["browser", "agents"] as typeof device.allowedModules,
    modules: { browser: { checkedAt: null, detail: null, readiness: "ready" as const } },
  };
  const none = { ...starting, ownBrowserStarting: undefined };
  await publish({ ...none, machines: [{ ...computer, status: "offline", unconfirmed: true }] });
  expect(document.body.textContent).toContain("No computer can browse right now.");
  await publish({ ...none, machines: [{ ...computer, status: "updating" }] });
  expect(document.body.textContent).toContain("Your computer is starting");
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(open).not.toHaveBeenCalled();
  await publish({ ...ready, machines: [{ ...computer, status: "online" }] });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "page",
      guest: true,
      computerId: device.id,
      url: "https://example.org/first",
    }),
    { typed: true },
  );
});

it("asks for a fresh choice when only a hosted profile arrives after Guest", async () => {
  const { input, open, publish, ready, starting, device } = await startingBrowser();
  await publish({
    ...starting,
    loadedResources: starting.loadedResources.filter((kind) => kind !== "browser-placement"),
    ownBrowserStarting: undefined,
  });
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(document.body.textContent).toContain("This page will open");
  const placement = ready.browserPlacements[0]!;
  const profile = ready.browserProfiles.find((p) => p.homeRunnerId === placement.runnerId)!;
  const create = vi
    .spyOn(HostedBrowser.prototype, "create")
    .mockRejectedValue(new Error("Open declined"));
  await publish({
    ...ready,
    browserProfiles: [profile],
    browserPlacements: [
      {
        ...placement,
        hosted: { browserId: "cloud", profileId: profile.id, computerId: device.id },
      },
    ],
  });
  expect(document.body.textContent).not.toContain("No computer can browse");
  expect(document.body.textContent).toContain("open the page again");
  expect(document.body.textContent).not.toContain("This page will open");
  expect(input.value).toBe("example.org/first");
  expect(open).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  await pressEnter(input);
  expect(create).toHaveBeenCalledExactlyOnceWith("https://example.org/first", true);
  expect(open).not.toHaveBeenCalled();
});

it.each(["own", "updating"])(
  "releases the %s wait when a different browser is ready",
  async (kind) => {
    const { input, open, publish, ready, starting, device } = await startingBrowser();
    if (kind === "updating") {
      await publish({
        ...starting,
        ownBrowserStarting: undefined,
        machines: [
          {
            ...device,
            selfRunnerId: "rnr_00000000-0000-4000-8000-000000000090" as typeof device.selfRunnerId,
            allowedModules: ["browser", "agents"],
            status: "updating",
            modules: { browser: { checkedAt: null, detail: null, readiness: "ready" } },
          },
        ],
      });
    }
    await typeInto(input, "example.org/first");
    await pressEnter(input);
    expect(document.body.textContent).toContain("This page will open");
    const other = {
      ...ready,
      machines: [
        { ...device, allowedModules: ["browser", "agents"] as typeof device.allowedModules },
      ],
    };
    await publish(other);
    expect(document.body.textContent).not.toContain("This page will open");
    expect(document.body.textContent).not.toContain("No computer can browse");
    expect(input.value).toBe("example.org/first");
    await publish(ready);
    expect(open).not.toHaveBeenCalled();
  },
);

it.each(["before", "after"])(
  "keeps the starting browser named %s submission during a partial read",
  async (order) => {
    const { input, open, publish, ready, starting, device } = await startingBrowser();
    const loading = {
      ...starting,
      loadedResources: starting.loadedResources.filter((kind) => kind !== "machine"),
    };
    await publish({ ...loading, ownBrowserStarting: order === "before" ? true : undefined });
    await typeInto(input, "example.org/first");
    await pressEnter(input);
    if (order === "after") await publish(loading);
    expect(document.body.textContent).toContain("This page will open");
    await publish({ ...ready, machines: [{ ...device, allowedModules: ["browser", "agents"] }] });
    expect(open).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("open the page again");
  },
);

it.each(["startup", "machine", "browser-placement"])(
  "keeps browser availability unknown while %s is pending, even after the deadline",
  async (pending) => {
    const { input, open, publish, starting, ready } = await startingBrowser();
    const idle = { ...starting, ownBrowserStarting: undefined };
    await publish(idle);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await publish(
        pending === "startup"
          ? starting
          : {
              ...idle,
              loadedResources: idle.loadedResources.filter((kind) => kind !== pending),
            },
      );
      expect(document.body.textContent).not.toContain("No computer can browse");
      expect(document.body.textContent).toContain(
        pending === "startup" ? "Your computer is starting" : "Checking for a browser",
      );
      await act(async () => vi.advanceTimersByTimeAsync(180_000));
    } finally {
      vi.useRealTimers();
    }
    expect(document.body.textContent).not.toContain("No computer can browse");
    expect(document.body.textContent).toContain("Couldn’t check for a browser.");
    await typeInto(input, "example.org");
    await pressEnter(input);
    expect(document.body.textContent).not.toContain("No computer can browse");
    expect(document.body.textContent).toContain("This page didn’t open.");
    expect(input.value).toBe("example.org");
    expect(document.body.textContent).not.toContain("This page will open");
    await publish(ready);
    expect(open).not.toHaveBeenCalled();
  },
);

it.each([
  ["reconnecting", "Connecting to Opensteer…"],
  ["unreadable places", "Couldn’t check for a browser."],
  ["placement first", "Checking for a browser"],
])("reserves the no-computer message for a confirmed absence when %s", async (state, message) => {
  const { open, publish, starting, ready } = await startingBrowser();
  const idle = { ...starting, ownBrowserStarting: undefined };
  await publish(
    state === "reconnecting"
      ? { ...idle, connection: "connecting" }
      : state === "unreadable places"
        ? { ...idle, unreadableResources: ["browser-placement"] }
        : { ...ready, browserAvailable: false },
  );
  expect(document.body.textContent).not.toContain("No computer can browse");
  expect(document.body.textContent).toContain(message);
  await publish(idle);
  expect(document.body.textContent).toContain("No computer can browse right now.");
  expect(open).not.toHaveBeenCalled();
});

it("keeps the address through a reconnect for a fresh press", async () => {
  const { input, open, publish, ready } = await startingBrowser();
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(document.body.textContent).toContain("This page will open");
  await publish({ ...ready, connection: "connecting" });
  expect(document.body.textContent).toContain("This page didn’t open.");
  expect(document.body.textContent).not.toContain("This page will open");
  await publish(ready);
  expect(input.value).toBe("example.org/first");
  expect(open).not.toHaveBeenCalled();
  await pressEnter(input);
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: "page", url: "https://example.org/first" }),
    { typed: true },
  );
});

it("explains a new submission while reconnecting and leaves it for a fresh press", async () => {
  const { input, open, publish, starting, ready } = await startingBrowser();
  await publish({ ...starting, connection: "connecting", ownBrowserStarting: undefined });
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(document.body.textContent).toContain("Opensteer is reconnecting. Try again in a moment.");
  await publish(ready);
  expect(input.value).toBe("example.org/first");
  expect(open).not.toHaveBeenCalled();
});

it.each(["offline", "deleted"])(
  "explains a saved profile that is %s while another browser starts",
  async (state) => {
    const { input, open, publish, starting, ready, device } = await startingBrowser();
    const profile = ready.browserProfiles.find((p) => p.homeRunnerId === device.selfRunnerId)!;
    await act(async () => {
      client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
    });
    await publish({
      ...starting,
      browserProfiles: state === "offline" ? [profile] : [],
      machines: [{ ...device, allowedModules: ["browser", "agents"], status: "offline" }],
    });
    await typeInto(input, "example.org/first");
    await pressEnter(input);
    expect(document.body.textContent).toContain(
      state === "offline"
        ? `${profile.name} is on ${device.name}, which is offline.`
        : "isn’t available anymore. Choose another profile.",
    );
    await publish(ready);
    expect(input.value).toBe("example.org/first");
    expect(open).not.toHaveBeenCalled();
  },
);

it.each([
  "late placement",
  "late machine update",
  "other computer only",
  "read failed",
  "cancel",
  "new submission",
])("checks the submitted profile across separate browser updates (%s)", async (last) => {
  const { input, open, publish, ready, starting, device } = await startingBrowser();
  const profile = ready.browserProfiles.find((p) => p.homeRunnerId === device.selfRunnerId)!;
  const computer = {
    ...device,
    allowedModules: (last !== "late machine update"
      ? ["browser"]
      : ["browser", "agents"]) as typeof device.allowedModules,
    modules: { browser: { checkedAt: null, detail: null, readiness: "ready" as const } },
    status: last !== "late machine update" ? ("online" as const) : ("updating" as const),
  };
  await act(async () => {
    client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
  });
  const before = {
    ...starting,
    ownBrowserStarting: last !== "late machine update" ? (true as const) : undefined,
    machines: [computer],
    browserProfiles: [profile],
  };
  await publish(before);
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(document.body.textContent).toContain("This page will open");
  const otherId = "rnr_00000000-0000-4000-8000-000000000090";
  const other = {
    ...device,
    id: otherId as typeof device.id,
    selfRunnerId: otherId as typeof device.selfRunnerId,
    allowedModules: ["browser", "agents"] as typeof device.allowedModules,
    name: "Second computer",
  };
  const second = { ...ready.browserPlacements[0]!, runnerId: other.selfRunnerId! };
  const reply = Promise.withResolvers<void>();
  if (last !== "late machine update") {
    const both = {
      ...before,
      browserAvailable: true,
      browserPlacements: [second],
      machines: [computer, other],
    };
    const refresh = vi.spyOn(client, "refresh").mockReturnValue(reply.promise);
    await publish(both);
    expect(document.body.textContent).toContain("This page will open");
    const checking = { ...both, ownBrowserStarting: undefined };
    await publish(checking);
    await publish({ ...checking, machines: [...checking.machines] });
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ resources: ["browser-placement"] });
    if (last === "new submission") {
      await publish(before);
      await typeInto(input, "example.org/second");
      await pressEnter(input);
      await act(async () => reply.reject(new Error("Earlier read interrupted")));
      expect(document.body.textContent).toContain("This page will open");
      expect(input.value).toBe("example.org/second");
      await click(element(".start-page__quiet button"));
      await publish(ready);
      expect(open).not.toHaveBeenCalled();
      return;
    }
    if (last === "cancel" || last === "read failed" || last === "other computer only") {
      if (last === "cancel") await click(element(".start-page__quiet button"));
      await act(async () => {
        if (last === "other computer only") reply.resolve();
        else reply.reject(new Error("Read interrupted"));
      });
      expect(document.body.textContent).not.toContain("This page will open");
      if (last !== "cancel") expect(document.body.textContent).toContain("open the page again");
      else expect(document.body.textContent).not.toContain("open the page again");
      expect(input.value).toBe("example.org/first");
      await publish(ready);
      expect(open).not.toHaveBeenCalled();
      return;
    }
  } else {
    await publish({ ...ready, machines: [computer], browserProfiles: [profile] });
  }
  expect(open).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("This page will open");
  const after = {
    ...ready,
    browserProfiles: [profile],
    machines: [{ ...computer, status: "online" as const }, other],
    browserPlacements: [...ready.browserPlacements, second],
  };
  await publish(after);
  await act(async () => reply.resolve());
  await publish({ ...after, browserPlacements: [...after.browserPlacements] });
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "page",
      profileId: profile.id,
      url: "https://example.org/first",
    }),
    { typed: true },
  );
});

it("checks the unchanged browser list when only the other computer is online at the end of startup", async ({
  onTestFinished,
}) => {
  let starting = true;
  let otherOnline = false;
  let reads = 0;
  let http!: HttpHostClient;
  await openStartPage({
    hostClient: (source) => {
      const home = new MockPersonalHost(source);
      onTestFinished(() => home.dispose());
      http = new HttpHostClient({
        baseUrl: "http://scoped-host",
        capabilities: [],
        webSocketFactory: home.connect,
        fetch: async (input, init) => {
          const response = await home.fetch(input, init);
          if (
            !new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(
              "/resources.detail.get",
            )
          )
            return response;
          const result = await response.json();
          const data = result.data?.data;
          if (data?.kind === "browser-availability") {
            data.available = otherOnline;
            if (starting) data.ownBrowserStarting = true;
          }
          if (data?.kind === "browser-placement") {
            reads++;
            if (!otherOnline) data.placements = [];
          }
          return Response.json(result);
        },
      });
      return http;
    },
  });
  await until("The Home never reported startup", () =>
    expect(document.body.textContent).toContain("Your computer is starting"),
  );
  const open = vi.spyOn(http, "openTab").mockRejectedValue(new Error("Open declined"));
  const input = element<HTMLInputElement>(".start-page__input");
  await typeInto(input, "example.org/first");
  await pressEnter(input);
  expect(document.body.textContent).toContain("This page will open");
  otherOnline = true;
  await act(async () => http.refresh({ resources: ["browser-placement", "browser-availability"] }));
  expect(http.getSnapshot().browserPlacements.some((p) => p.available)).toBe(true);
  expect(document.body.textContent).toContain("This page will open");
  // Only availability changes. The other browser is still at the installed revision.
  const installed = reads;
  starting = false;
  await act(async () => http.refresh({ resources: ["browser-availability"] }));
  await until("The page still expects its computer", () =>
    expect(document.body.textContent).toContain("open the page again"),
  );
  expect(reads).toBe(installed + 1);
  expect(input.value).toBe("example.org/first");
  expect(open).not.toHaveBeenCalled();
});
