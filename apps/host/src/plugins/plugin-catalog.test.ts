import { withoutCompany } from "@opensteer/database/test-support/company";
import { createHash } from "node:crypto";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  CatalogUnavailable,
  type CatalogApp,
  type CatalogFeed,
  type CatalogIndex,
  type CatalogLocal,
} from "@opensteer/plugin-engine-catalog/feed";
import { parseCompanyRules } from "@opensteer/core";
import { Company, companyInForce } from "@opensteer/database";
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

function setup(index: CatalogIndex | undefined, kept = index, company?: Company) {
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
  return { catalog: new PluginCatalog(feed, [carriedApp, carriedMac], company), document, read };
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

describe("a company as the catalog's second source", () => {
  const acme = (settings: object, suspended = false) => {
    const parsed = parseCompanyRules({
      revision: "one",
      files: {
        "settings.json": JSON.stringify({ name: "Acme", ...settings }),
        "plugins/crm/index.ts": "export default 1",
        "plugins/crm/package.json": `{"name":"crm","description":"Our customers"}`,
      },
    });
    if (!parsed.ok) throw new Error(parsed.problem);
    const company = withoutCompany();
    company.set(companyInForce({ rules: parsed.rules, suspended }));
    return company;
  };
  const plugins = {
    crm: { name: "Acme CRM" },
    mail: { catalog: "mail", name: "Acme Mail", required: true },
    gone: { catalog: "gone" },
  };
  const ids = async (catalog: PluginCatalog, search?: string) =>
    (await catalog.list(search ? { search } : {})).items.map(({ id }) => id);

  it("lists what the company gives first, each once and under its own words", async () => {
    const { catalog } = setup(
      index([app("mail"), app("chat")]),
      index([app("mail"), app("chat")]),
      acme({ plugins }),
    );
    const { items } = await catalog.list({});
    expect(items.map(({ id, name, description }) => [id, name, description])).toEqual([
      ["company:crm", "Acme CRM", "Our customers"],
      ["company:mail", "Acme Mail", "About mail"],
      ["suggestions", "Suggestions", "About suggestions"],
      ["apple-calendar", "Calendar", "Calendars on a Mac"],
      ["chat", "Chat", "About chat"],
    ]);
    expect(await ids(catalog, "customers")).toEqual(["company:crm"]);
    // The pages run on across both sources.
    const first = await catalog.list({ limit: 3 });
    const second = await catalog.list({ limit: 3, cursor: first.cursor! });
    expect([...first.items, ...second.items]).toEqual(items);
    expect(second.cursor).toBeNull();
    expect(await catalog.get("company:mail")).toMatchObject({ name: "Acme Mail" });
    await expect(catalog.get("company:gone")).rejects.toMatchObject({ code: "not_found" });
  });

  it("measures a plugin that is here against what gives it now", async () => {
    const all = index([app("mail"), app("chat")]);
    const { catalog } = setup(all, all, acme({ plugins }));
    const newest = await catalog.newestOf();
    const installed = { version: 1, digest: "one" };
    const ours = { origin: "catalog", id: "mail", installed } as const;
    // The company's is under the name it gave it, and the person's own of the same kind is not.
    expect(newest({ ...ours, company: { key: "mail" } })?.name).toBe("Acme Mail");
    expect(newest(ours)?.name).toBe("Mail");
    expect(newest({ origin: "company", id: "crm", installed })?.name).toBe("Acme CRM");
    // What it gives no more is measured as ours, or against nothing.
    expect(newest({ ...ours, company: { key: "was" } })?.name).toBe("Mail");
    expect(newest({ origin: "company", id: "was", installed })).toBeUndefined();
  });

  it("gives what is the company's without the catalog, and says which that is", async () => {
    const { catalog, read } = setup(undefined, undefined, acme({ plugins }));
    const page = await catalog.list({});
    expect(page).toMatchObject({ catalog: "unavailable", cursor: null });
    expect(page.items.map(({ company, id }) => [id, company])).toEqual([
      ["company:crm", { required: false }],
      ["suggestions", undefined],
      ["apple-calendar", undefined],
    ]);
    expect(await ids(catalog, "customers")).toEqual(["company:crm"]);
    // Its pages run on without the catalog too, and a cursor from before it was gone ends them.
    const first = await catalog.list({ limit: 1 });
    expect((await catalog.list({ limit: 2, cursor: first.cursor! })).items).toEqual(
      page.items.slice(1),
    );
    const all = index([app("mail"), app("chat")]);
    const { cursor } = await setup(all, all, acme({ plugins })).catalog.list({ limit: 1 });
    expect(await catalog.list({ cursor: cursor! })).toMatchObject({ items: [], cursor: null });
    // Nothing of it is looked up there.
    read.mockClear();
    expect(await catalog.get("company:crm")).toMatchObject({ name: "Acme CRM" });
    expect((await catalog.release("company:crm")).company?.key).toBe("crm");
    expect(read).not.toHaveBeenCalled();
    await expect(catalog.release("company:mail")).rejects.toMatchObject({
      reason: "plugin-catalog-unavailable",
    });
  });

  it("waits only briefly, and once, for a catalog that never answers", async () => {
    vi.useFakeTimers();
    try {
      const all = index([app("mail")]);
      const answer = Promise.withResolvers<CatalogIndex>();
      const { catalog, read } = setup(all, undefined, acme({ plugins }));
      read.mockReturnValue(answer.promise);
      const listed = vi.fn();
      void catalog.list({}).then(listed);
      await vi.advanceTimersByTimeAsync(2_900);
      expect(listed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(listed).toHaveBeenCalledWith(expect.objectContaining({ catalog: "unavailable" }));
      // The next word typed in the search is answered at once, and so is the updater.
      void catalog.list({ search: "crm" }).then(listed);
      const refreshed = catalog.refresh().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(listed).toHaveBeenCalledTimes(2);
      expect(await refreshed).toBeInstanceOf(CatalogUnavailable);
      // It did answer in the end.
      answer.resolve(all);
      await vi.advanceTimersByTimeAsync(0);
      expect(await catalog.list({})).toMatchObject({ catalog: "listed" });

      // Without a company it is waited for as ever.
      const { catalog: own, read: reading } = setup(all);
      reading.mockReturnValue(new Promise(() => {}));
      const waited = vi.fn();
      void own.list({}).then(waited);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(waited).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives the company's release for its own ID, and ours for ours", async () => {
    const { catalog, document } = setup(
      index([app("mail")]),
      index([app("mail")]),
      acme({ plugins }),
    );
    const mail = await catalog.release("company:mail");
    expect(mail).toMatchObject({
      id: "mail",
      digest: digest("mail"),
      company: { key: "mail", required: true },
    });
    await mail.document();
    expect(document).toHaveBeenCalledTimes(1);
    expect((await catalog.release("mail")).company).toBeUndefined();
    await expect(catalog.release("company:unknown")).rejects.toMatchObject({ code: "not_found" });
  });

  it("offers and installs nothing of ours where only the company's may be", async () => {
    const strict = acme({ plugins, limits: { companyOnly: ["plugins"] } });
    const { catalog } = setup(
      index([app("mail"), app("chat")]),
      index([app("mail"), app("chat")]),
      strict,
    );
    expect(await ids(catalog)).toEqual(["company:crm", "company:mail"]);
    for (const work of [catalog.release("chat"), catalog.get("chat"), catalog.get("mail")])
      await expect(work).rejects.toMatchObject({ message: "Not allowed by Acme." });
    expect((await catalog.release("company:crm")).company?.key).toBe("crm");
  });

  it("offers and installs nothing of a suspended company's, nor ours in its place", async () => {
    const { catalog } = setup(
      index([app("mail"), app("chat")]),
      index([app("mail"), app("chat")]),
      acme({ plugins }, true),
    );
    expect(await ids(catalog)).toEqual(["suggestions", "apple-calendar", "chat"]);
    await expect(catalog.release("company:crm")).rejects.toMatchObject({
      code: "forbidden",
      message: "Acme's settings on this computer can't be used right now, so this plugin waits.",
    });
  });

  it("says apart a plugin the catalog does not have and a catalog it has not read", async () => {
    const company = acme({ plugins });
    const given = company.current!.rules!.plugins;
    const read = async (kept?: ReturnType<typeof index>) => {
      const releaseOf = await setup(kept, kept, company).catalog.company();
      return ["gone", "mail", "crm"].map((key) => {
        const release = releaseOf(key, given.get(key)!);
        return typeof release === "object" ? release.id : release;
      });
    };
    expect(await read(index([app("mail")]))).toEqual(["unlisted", "mail", "crm"]);
    expect(await read()).toEqual(["unknown", "unknown", "crm"]);
  });
});
