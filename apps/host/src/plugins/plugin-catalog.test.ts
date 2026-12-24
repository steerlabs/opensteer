import { createHash } from "node:crypto";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  CatalogUnavailable,
  type CatalogApp,
  type CatalogFeed,
  type CatalogIndex,
  type CatalogLocal,
} from "@opensteer/plugin-engine-catalog/feed";
import { describe, expect, it, vi } from "vitest";
import { PluginCatalog } from "./plugin-catalog.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const app = (id: string, more: Partial<CatalogApp> = {}): CatalogApp => ({
  id,
  package: `@demo/${id}`,
  name: id[0]!.toUpperCase() + id.slice(1),
  description: `About ${id}`,
  auth: [],
  icons: [],
  source: `apps/${id}.json`,
  sha256: digest(id),
  ...more,
});
const mac = (sha256 = digest("calendar")): CatalogLocal => ({
  id: "apple-calendar",
  name: "Calendar",
  description: "Calendars on a Mac",
  icons: [],
  platforms: ["macos"],
  minimumOS: "14.0",
  permissions: ["calendars"],
  size: 5_000_000,
  source: "local/apple-calendar.json",
  sha256,
});
const carriedApp = {
  entry: app("suggestions"),
  document: { package: "@demo/suggestions", files: [{ path: "index.ts", content: "" }] },
} satisfies DefaultPlugin;
const carriedMac = {
  entry: mac(),
  document: { package: "@demo/calendar", server: {}, tools: [] },
} as unknown as DefaultPlugin;

function setup(index: CatalogIndex | undefined, kept = index) {
  const document = vi.fn(async (entry: { id: string }) => ({ package: entry.id, files: [] }));
  const read = vi.fn(async () => {
    if (!index) throw new CatalogUnavailable("offline");
    return index;
  });
  const feed = {
    read,
    kept: async () => kept,
    document,
    address: (path: string) => new URL(path, "https://catalog.example/index.json").href,
  } as unknown as CatalogFeed;
  return { catalog: new PluginCatalog(feed, [carriedApp, carriedMac]), document, read };
}
const index = (apps: CatalogApp[], local: CatalogLocal[] = []): CatalogIndex => ({
  version: 1,
  epoch: 1,
  apps,
  local,
});

describe("PluginCatalog", () => {
  it("lists the Host's own plugins first, then a computer's, then the feed in its order", async () => {
    const { catalog } = setup(index([app("mail"), app("chat")], [mac()]));
    const { items, cursor, catalog: read } = await catalog.list({});
    expect(items.map(({ id }) => id)).toEqual(["suggestions", "apple-calendar", "mail", "chat"]);
    expect({ cursor, read }).toEqual({ cursor: null, read: "listed" });
  });

  it("says what a plugin runs on and needs, and how its accounts connect", async () => {
    const { catalog } = setup(
      index(
        [
          app("mail", {
            auth: [
              { method: "key", kind: "secrets" },
              { method: "oauth", kind: "oauth2", label: "Google" },
            ],
            icons: [
              { src: "icons/dark.svg", theme: "dark" },
              { src: "icons/light.svg", theme: "light" },
            ],
          }),
        ],
        [mac()],
      ),
    );
    expect(await catalog.get("mail")).toEqual({
      id: "mail",
      name: "Mail",
      description: "About mail",
      // The tile is light in both themes, so the light variant is the one drawn.
      iconRef: createHash("sha256")
        .update("catalog\nhttps://catalog.example/icons/light.svg")
        .digest("base64url"),
      auth: [
        { method: "key", kind: "secrets", label: "API key" },
        { method: "oauth", kind: "oauth2", label: "Google" },
      ],
      runsOn: null,
    });
    const { iconRef } = await catalog.get("mail");
    expect(await catalog.icons([iconRef!, "other"])).toEqual({
      [iconRef!]: "https://catalog.example/icons/light.svg",
    });
    expect(await catalog.get("apple-calendar")).toMatchObject({
      auth: [],
      runsOn: {
        platforms: ["macos"],
        minimumOS: "14.0",
        permissions: ["calendars"],
        downloadBytes: 5_000_000,
      },
    });
    await expect(catalog.get("gone")).rejects.toMatchObject({ code: "not_found" });
  });

  it("pages in order and refuses a cursor of another search, another listing or its own making", async () => {
    const feed = index([app("alpha"), app("beta"), app("gamma")]);
    const { catalog } = setup(feed);
    const first = await catalog.list({ limit: 3 });
    expect(first.items.map(({ id }) => id)).toEqual(["suggestions", "apple-calendar", "alpha"]);
    const second = await catalog.list({ cursor: first.cursor!, limit: 3 });
    expect(second).toMatchObject({ items: [{ id: "beta" }, { id: "gamma" }], cursor: null });
    expect((await catalog.list({ search: " BETA " })).items.map(({ id }) => id)).toEqual(["beta"]);
    // By what it is for, too.
    expect((await catalog.list({ search: "on a mac" })).items.map(({ id }) => id)).toEqual([
      "apple-calendar",
    ]);
    const changed = setup(index([app("alpha", { sha256: digest("new") }), ...feed.apps.slice(1)]));
    for (const refused of [
      catalog.list({ search: "beta", cursor: first.cursor! }),
      changed.catalog.list({ cursor: first.cursor! }),
      catalog.list({ cursor: "garbage" }),
    ])
      await expect(refused).rejects.toThrow(/cursor/u);
  });

  it("without the feed lists what the Host carries, and says it could not be reached", async () => {
    const { catalog, document } = setup(undefined);
    const page = await catalog.list({});
    expect(page).toMatchObject({
      items: [{ id: "suggestions" }, { id: "apple-calendar" }],
      cursor: null,
      catalog: "unavailable",
    });
    expect(await catalog.list({ cursor: "next" })).toEqual({
      items: [],
      cursor: null,
      catalog: "unavailable",
    });
    await expect(catalog.get("mail")).rejects.toMatchObject({
      reason: "plugin-catalog-unavailable",
      retryable: true,
    });
    // One the Host carries installs without a network, from the Host's own document.
    const release = await catalog.release("apple-calendar");
    expect(await release.document()).toBe(carriedMac.document);
    expect(release).toMatchObject({ default: true, platforms: ["macos"] });
    await expect(catalog.release("mail")).rejects.toMatchObject({
      reason: "plugin-catalog-unavailable",
    });
    expect(document).not.toHaveBeenCalled();
  });

  it("takes the feed's release over the one the Host carries", async () => {
    const newer = mac(digest("newer"));
    const { catalog, document, read } = setup(index([], [newer]));
    const release = (await catalog.newest())("apple-calendar")!;
    expect(release.digest).toBe(digest("newer"));
    expect(await release.document()).toMatchObject({ package: "apple-calendar" });
    // Whoever has this release reads its document from the site once between them.
    await release.document();
    expect(document.mock.calls).toEqual([[newer]]);
    // Looking one up asks nobody.
    expect(read).not.toHaveBeenCalled();
    // The same one is already here.
    const same = setup(index([], [mac()]));
    expect(await (await same.catalog.newest())("apple-calendar")!.document()).toBe(
      carriedMac.document,
    );
    expect(same.document).not.toHaveBeenCalled();
  });

  it("never offers what it carries for a computer as an update, which may be an older one", async () => {
    const newest = await setup(undefined).catalog.newest();
    expect(newest("apple-calendar")).toBeUndefined();
    expect(newest("suggestions")).toMatchObject({ digest: digest("suggestions") });
  });

  it("installs a default from the document it carries, whatever the last index lists", async () => {
    const { catalog, document, read } = setup(undefined, index([], [mac(digest("newer"))]));
    const defaults = catalog.defaults();
    expect(defaults).toMatchObject([
      { id: "suggestions", default: true },
      { id: "apple-calendar", digest: digest("calendar"), platforms: ["macos"], default: true },
    ]);
    for (const [at, carried] of [carriedApp, carriedMac].entries())
      expect(await defaults[at]!.document()).toBe(carried.document);
    expect(document).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    // That one is an update of it.
    expect((await catalog.newest())("apple-calendar")).toMatchObject({ digest: digest("newer") });
  });
});
