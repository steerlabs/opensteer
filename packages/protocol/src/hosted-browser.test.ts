import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { BrowserHistoryUrlSchema, InitialNavigationSchema } from "./browser.js";
import {
  HostedBrowserCommandSchema,
  HostedBrowserEventSchema,
  HostedBrowserTabSchema,
} from "./hosted-browser.js";

// Frame v1 messages supported by these hosts.
// Compare the parsed result too, so a newly added field cannot disappear silently.
for (const [name, schema] of [
  ["to-frame", HostedBrowserCommandSchema],
  ["from-frame", HostedBrowserEventSchema],
] as const) {
  it("reads the complete " + name + " fixtures without losing fields", () => {
    const messages: unknown = JSON.parse(
      readFileSync(new URL("../fixtures/frame-v1/" + name + ".json", import.meta.url), "utf8"),
    );
    expect(schema.array().min(1).parse(messages)).toStrictEqual(messages);
  });
}

it("refuses an address that is none, instead of throwing the visits beside it away", () => {
  for (const url of ["", "not an address", "https://"])
    expect(BrowserHistoryUrlSchema.safeParse(url).success).toBe(false);
  expect(BrowserHistoryUrlSchema.safeParse("https://example.com/a").success).toBe(true);
  const tab = (url: string) => InitialNavigationSchema.safeParse({ operationKey: "k", url });
  expect(tab("nowhere").success).toBe(false);
  expect(tab("https://example.com/a").success).toBe(true);
});

it("allows engines with fewer fields and preserves a reported navigation failure", () => {
  const message = { t: "connected", v: 1, caps: { find: false, print: true } };
  expect(HostedBrowserEventSchema.parse(message)).toEqual(message);
  const tab = {
    id: "a",
    url: "",
    title: "",
    icon: "",
    canGoBack: false,
    canGoForward: false,
    popup: false,
    openerId: null,
    crashed: false,
    unresponsive: false,
  };
  expect(HostedBrowserTabSchema.parse(tab)).toEqual(tab);
  const failed = {
    ...tab,
    pendingUrl: "",
    loadError: { code: -105, name: "ERR_NAME_NOT_RESOLVED" },
  };
  expect(HostedBrowserTabSchema.parse(failed)).toEqual(failed);
});

it("requires the new tab id and request id together and correlates failures by tab", () => {
  const catalog = { t: "tabs", active: null, tabs: [] };
  expect(HostedBrowserEventSchema.safeParse({ ...catalog, requestId: "r" }).success).toBe(false);
  expect(HostedBrowserEventSchema.safeParse({ ...catalog, tabId: "t" }).success).toBe(false);
  for (const t of ["history", "zoom"]) {
    const query = { t, requestId: "r", id: "a" };
    expect(HostedBrowserCommandSchema.safeParse(query).success).toBe(false);
    expect(HostedBrowserEventSchema.safeParse({ ...query, error: "unknown tab" }).success).toBe(
      false,
    );
    const error = { t, requestId: "r", tabId: "a", error: "unknown tab" };
    expect(HostedBrowserEventSchema.parse(error)).toEqual(error);
  }
});

it("drops unknown fields and rejects unsupported messages and versions", () => {
  expect(HostedBrowserCommandSchema.parse({ t: "reload", future: true })).toEqual({ t: "reload" });
  expect(HostedBrowserCommandSchema.safeParse({ t: "edit", command: "Paste" }).success).toBe(false);
  expect(HostedBrowserCommandSchema.safeParse({ t: "notification-action", id: "a" }).success).toBe(
    false,
  );
  expect(HostedBrowserEventSchema.safeParse({ t: "connected", v: 2, caps: {} }).success).toBe(
    false,
  );
  expect(HostedBrowserEventSchema.safeParse({ t: "notification" }).success).toBe(false);
});

it("accepts history reads and requires the selected address and index together on jumps", () => {
  const read = { t: "history", tabId: "one", requestId: "h1" };
  expect(HostedBrowserCommandSchema.parse(read)).toEqual(read);
  for (const partial of [{ index: 0 }, { url: "https://example.org/" }])
    expect(HostedBrowserCommandSchema.safeParse({ ...read, ...partial }).success).toBe(false);
});
