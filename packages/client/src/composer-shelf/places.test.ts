import {
  createId,
  noBrowserSessionId,
  PlaceContentPartSchema,
  TabIdSchema,
  type PlaceContentPart,
  type Tab,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { placeOf, type PlaceItem } from "../host/places.js";
import {
  attachablePlaces,
  isListable,
  listedPlacePart,
  namedOnce,
  namedPlacePart,
  pickablePlaces,
  placeItemKey,
  placePartKey,
  withoutPlace,
  withPlace,
} from "./places.js";

/*
 * What `@` and Add tabs offer, and how a draft keeps the places it
 * carries. What can go wrong: a tab picked twice is carried twice; a newer
 * document of the same tab is added beside the old one; a published app or an
 * unavailable tab is offered; an app is offered once for each of its windows.
 */

const mac = createId("runner");

function tab(id: string, patch: Partial<Tab> & Pick<Tab, "kind">): Tab {
  return {
    computer: { computerId: mac, name: "Studio Mac" },
    createdAt: "2026-11-01T10:00:00.000Z",
    groupId: null,
    openedBy: { kind: "person" },
    state: "ready",
    tabId: TabIdSchema.parse(id),
    title: id,
    updatedAt: "2026-11-01T10:00:00.000Z",
    usedBy: [],
    ...patch,
  } as Tab;
}

function place(id: string, patch: Partial<Tab> & Pick<Tab, "kind">): PlaceItem {
  return placeOf(tab(id, patch), []);
}

const page = (id: string, title: string, updatedAt: string, url = `https://${id}.example.com/`) =>
  place(id, { kind: "page", profile: null, title, updatedAt, url });

const pagePart = (tabId: string, title: string): PlaceContentPart =>
  PlaceContentPartSchema.parse({
    sessionId: "bsn_00000000-0000-4000-8000-000000000001",
    tabId,
    title,
    type: "browser-page",
    url: `https://${tabId}.example.com/`,
  });

describe("draft places", () => {
  it("keeps one of each place, updated where it stands", () => {
    const first = pagePart("tab-a", "First");
    const second = pagePart("tab-b", "Second");
    const newer = pagePart("tab-a", "First, read again");
    const kept = withPlace(withPlace(withPlace([], first), second), newer);
    expect(kept.map((part) => (part.type === "browser-page" ? part.title : ""))).toEqual([
      "First, read again",
      "Second",
    ]);
    expect(withoutPlace(kept, "tab-a")).toEqual([second]);
  });

  it("names apps and phones by what they are on their computer", () => {
    const window = place("win-1", {
      appName: "Notes",
      bundleId: "com.apple.Notes",
      kind: "window",
      title: "Shopping",
    });
    const phone = place("phone-1", { kind: "phone", title: "" });
    const app = namedPlacePart(window);
    expect(app).toMatchObject({
      app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
      machineId: mac,
      name: "Shopping",
      type: "computer-app",
    });
    expect(placePartKey(app!)).toBe(placeItemKey(window));
    expect(placeItemKey(window)).toBe(`app:${mac}:com.apple.notes`);
    const handset = namedPlacePart(phone);
    expect(handset).toMatchObject({ display: "main", machineId: mac, type: "phone" });
    expect(placePartKey(handset!)).toBe(placeItemKey(phone));
    expect(namedPlacePart(page("tab-a", "A", "2026-11-01T10:00:00.000Z"))).toBeNull();
    expect(listedPlacePart(phone)).toEqual(handset);
  });

  it("lists an app once, where it stands, as the window used last", () => {
    const notes = (id: string, hour: number, bundleId = "com.apple.Notes") =>
      place(id, {
        appName: "Notes",
        bundleId,
        kind: "window",
        updatedAt: `2026-11-01T1${hour}:00:00.000Z`,
      });
    const web = page("tab-web", "Harbour", "2026-11-01T19:00:00.000Z");
    const listed = [notes("a", 1), web, notes("b", 3), notes("c", 2), notes("d", 0, "com.other")];
    expect(namedOnce(listed).map(({ key }) => key)).toEqual(["b", "tab-web", "d"]);
  });

  it("names a listed page by its tab, and nothing for a blank one", () => {
    const listed = page("tab-a", "A", "2026-11-01T10:00:00.000Z");
    const part = listedPlacePart(listed)!;
    expect(part).toEqual({
      auto: false,
      sessionId: noBrowserSessionId,
      tabId: "tab-a",
      title: "A",
      type: "browser-page",
      url: "https://tab-a.example.com/",
    });
    expect(placePartKey(part)).toBe(placeItemKey(listed));
    expect(
      listedPlacePart(page("tab-b", "New tab", "2026-11-01T10:00:00.000Z", "about:blank")),
    ).toBeNull();
  });

  it("takes no page from a list for a Home that knows one only by its session", () => {
    const listed = page("tab-a", "A", "2026-11-01T10:00:00.000Z");
    const phone = place("phone-1", { kind: "phone", title: "" });
    for (const home of [{}, { pageByTabAvailable: true }])
      expect(isListable(listed, home)).toBe(true);
    expect(isListable(listed, { pageByTabAvailable: false })).toBe(false);
    expect(isListable(phone, { pageByTabAvailable: false })).toBe(true);
    expect(isListable({ ...listed, availability: "unavailable" }, {})).toBe(false);
  });

  it("offers only places a message can carry, narrowed by title, site or computer", () => {
    const places = [
      page("tab-a", "Hotel bookings", "2026-11-01T10:00:00.000Z"),
      place("plugin-1", { pluginId: "app_00000000-0000-4000-8000-000000000001", kind: "plugin" }),
      place("tab-gone", {
        kind: "page",
        profile: null,
        state: "unavailable",
        unavailableCode: "computer-offline",
        unavailableReason: "Computer offline",
        url: "https://gone.example.com/",
      }),
      page("tab-b", "Flights", "2026-11-01T10:00:00.000Z", "https://travel.example.org/"),
    ];
    expect(attachablePlaces(places).map(({ key }) => key)).toEqual(["tab-a", "tab-gone", "tab-b"]);
    expect(pickablePlaces(places, "").map(({ key }) => key)).toEqual(["tab-a", "tab-b"]);
    expect(pickablePlaces(places, "hotel").map(({ key }) => key)).toEqual(["tab-a"]);
    expect(pickablePlaces(places, "TRAVEL.example").map(({ key }) => key)).toEqual(["tab-b"]);
    expect(pickablePlaces(places, "studio").map(({ key }) => key)).toEqual(["tab-a", "tab-b"]);
  });
});
