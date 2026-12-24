import { createId, DeviceIdSchema, TabIdSchema, type Tab } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { tabFixture } from "../test-support/index.js";
import { placeOf } from "./places.js";

/*
 * A page's site, read for every tab in a list. What can go wrong: the quick reading of an ordinary
 * address says anything but what the URL parser says, so a card or a search names another site; or
 * an ordinary address goes to the parser after all, which on a phone is what made a long list slow.
 */

const page = tabFixture({ tabId: TabIdSchema.parse("tab_site") });
// A computer of its own, so no earlier address is the one read.
const siteOf = (url: string) =>
  placeOf(
    {
      ...page,
      computer: { computerId: DeviceIdSchema.parse(createId("runner")), name: "Mac" },
      url,
    } satisfies Tab,
    [],
  ).site;

const ordinary = [
  "https://www.facebook.com/marketplace/item/1234/?ref=search&tracking=a%3Ab",
  "http://example.com",
  "https://docs.google.com?q=1",
  "https://a-b.example.co.uk/#at:part@x",
  "https://news.ycombinator.com/item?id=1#xn--",
];
const unusual = [
  "https://EXAMPLE.com/Path",
  "https://example.com:8443/",
  "https://user:secret@example.com/",
  "https://www.facebook.com@evil.example/",
  "https://example.com\\@evil.example/",
  "https://xn--bcher-kva.example/",
  "https://bücher.example/",
  "https://ex%61mple.com/",
  "https://example.com./",
  "https://exa\tmple.com/",
  " https://example.com/",
  "https://0x7f.1/",
  "https://127.0.0.1:3000/",
  "https://[::1]/",
  "http://localhost:5173/",
  "chrome://settings/",
  "file:///Users/me/a.html",
  "https://",
  "not an address",
];

describe("a page's site", () => {
  it.each([...ordinary, ...unusual])("is what the URL parser says for %j", (url) => {
    let parsed: string | null = null;
    try {
      parsed = new URL(url).hostname || null;
    } catch {
      // Not an address: no site.
    }
    expect(siteOf(url)).toBe(parsed);
  });

  it("reads an ordinary address without the parser", () => {
    const parser = vi.fn();
    vi.stubGlobal("URL", parser);
    try {
      for (const url of ordinary) expect(siteOf(url)).not.toBeNull();
      expect(parser).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
