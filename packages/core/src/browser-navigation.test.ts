import { describe, expect, it } from "vitest";
import {
  BrowserHistoryItemSchema,
  BrowserNavigationErrorKindSchema,
  BrowserNavigationErrorSchema,
  BrowserSecurityStateSchema,
  BrowserTabHistorySchema,
  BrowserTabResidencySchema,
  browserHistoryMenuMaxEntries,
  classifyNavigationError,
  createLocalTabId,
  deriveBrowserSecurityState,
} from "./browser-navigation.js";
import { TabSchema, TabViewSchema } from "./tabs.js";
import { createId } from "./ids.js";

describe("browser navigation contracts", () => {
  it("classifies Chromium/Electron navigation errors accurately", () => {
    expect(
      classifyNavigationError({
        code: "net::ERR_NAME_NOT_RESOLVED",
        failedUrl: "https://missing.invalid/",
        platform: "chromium",
      }),
    ).toEqual({
      kind: "dns",
      code: "net::ERR_NAME_NOT_RESOLVED",
      failedUrl: "https://missing.invalid/",
    });
    expect(
      classifyNavigationError({
        code: -106,
        failedUrl: "https://example.com/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "offline", code: "-106" });
    expect(
      classifyNavigationError({
        code: -118,
        failedUrl: "https://slow.example/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "timeout", code: "-118" });
    expect(
      classifyNavigationError({
        code: -102,
        failedUrl: "http://localhost:9999/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "connection-refused", code: "-102" });
    expect(
      classifyNavigationError({
        code: -202,
        description: "net::ERR_CERT_AUTHORITY_INVALID",
        failedUrl: "https://self-signed.example/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "tls", detail: "net::ERR_CERT_AUTHORITY_INVALID" });
    expect(
      classifyNavigationError({
        code: "net::ERR_BLOCKED_BY_CLIENT",
        failedUrl: "https://blocked.example/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "blocked" });
    expect(
      classifyNavigationError({
        code: "renderer-crashed",
        description: "Renderer process crashed (OOM)",
        failedUrl: "https://heavy.example/",
        platform: "chromium",
      }),
    ).toMatchObject({ kind: "crashed" });
  });

  it("classifies iOS NSURLError / WKError codes accurately", () => {
    expect(
      classifyNavigationError({ code: -1003, failedUrl: "https://bad.invalid/", platform: "ios" }),
    ).toMatchObject({ kind: "dns", code: "-1003" });
    expect(
      classifyNavigationError({ code: -1009, failedUrl: "https://example.com/", platform: "ios" }),
    ).toMatchObject({ kind: "offline", code: "-1009" });
    expect(
      classifyNavigationError({ code: -1001, failedUrl: "https://slow.example/", platform: "ios" }),
    ).toMatchObject({ kind: "timeout", code: "-1001" });
    expect(
      classifyNavigationError({
        code: -1004,
        failedUrl: "http://127.0.0.1:9999/",
        platform: "ios",
      }),
    ).toMatchObject({ kind: "connection-refused", code: "-1004" });
    expect(
      classifyNavigationError({
        code: -1202,
        failedUrl: "https://bad-cert.example/",
        platform: "ios",
      }),
    ).toMatchObject({ kind: "tls", code: "-1202" });
    expect(
      classifyNavigationError({ code: 104, failedUrl: "https://policy.example/", platform: "ios" }),
    ).toMatchObject({ kind: "blocked", code: "104" });
    expect(
      classifyNavigationError({ code: 101, failedUrl: "https://policy.example/", platform: "ios" }),
    ).toMatchObject({ kind: "blocked", code: "101" });
    expect(
      classifyNavigationError({
        code: 102,
        description: "Frame load interrupted by policy change",
        failedUrl: "https://m.facebook.com/",
        platform: "ios",
      }),
    ).toMatchObject({ kind: "unknown", code: "102" });
    expect(
      classifyNavigationError({ code: 2, failedUrl: "https://oom.example/", platform: "ios" }),
    ).toMatchObject({ kind: "crashed", code: "2" });
  });

  it("classifies Android WebView errors accurately", () => {
    expect(
      classifyNavigationError({ code: -2, failedUrl: "https://bad.invalid/", platform: "android" }),
    ).toMatchObject({ kind: "dns", code: "-2" });
    expect(
      classifyNavigationError({
        code: -2,
        description: "net::ERR_INTERNET_DISCONNECTED",
        failedUrl: "https://example.com/",
        platform: "android",
      }),
    ).toMatchObject({ kind: "offline", code: "-2" });
    expect(
      classifyNavigationError({
        code: -8,
        failedUrl: "https://slow.example/",
        platform: "android",
      }),
    ).toMatchObject({ kind: "timeout", code: "-8" });
    expect(
      classifyNavigationError({
        code: -6,
        failedUrl: "http://localhost:8080/",
        platform: "android",
      }),
    ).toMatchObject({ kind: "connection-refused", code: "-6" });
    expect(
      classifyNavigationError({
        code: "SSL_UNTRUSTED",
        failedUrl: "https://bad-cert.example/",
        platform: "android",
      }),
    ).toMatchObject({ kind: "tls", code: "SSL_UNTRUSTED" });
    expect(
      classifyNavigationError({
        code: "RENDER_PROCESS_GONE",
        failedUrl: "https://oom.example/",
        platform: "android",
      }),
    ).toMatchObject({ kind: "crashed" });
    expect(
      classifyNavigationError({
        failedUrl: "https://mystery.example/",
        platform: "android",
      }),
    ).toEqual({
      kind: "unknown",
      code: "unknown",
      failedUrl: "https://mystery.example/",
    });
  });

  it("validates schemas, bounds history menu entries, and derives security states", () => {
    expect(BrowserNavigationErrorKindSchema.options).toEqual([
      "dns",
      "offline",
      "timeout",
      "connection-refused",
      "tls",
      "blocked",
      "crashed",
      "unknown",
    ]);
    expect(BrowserTabResidencySchema.options).toEqual([
      "starting",
      "live",
      "retained",
      "sleeping",
      "discarded",
      "crashed",
    ]);
    expect(BrowserSecurityStateSchema.options).toEqual(["https", "http", "local", "error"]);

    const err = BrowserNavigationErrorSchema.parse(
      classifyNavigationError({ code: -105, failedUrl: "https://missing.invalid/" }),
    );
    expect(deriveBrowserSecurityState("https://example.com/")).toBe("https");
    expect(deriveBrowserSecurityState("http://example.com/")).toBe("http");
    expect(deriveBrowserSecurityState("http://localhost:3000/")).toBe("local");
    expect(deriveBrowserSecurityState("http://127.0.0.1:8080/")).toBe("local");
    expect(deriveBrowserSecurityState("about:blank")).toBe("local");
    expect(deriveBrowserSecurityState("https://example.com/", err)).toBe("error");

    const entries = Array.from({ length: browserHistoryMenuMaxEntries }, (_, index) =>
      BrowserHistoryItemSchema.parse({
        index,
        url: `https://example.com/${index}`,
        title: `Page ${index}`,
      }),
    );
    expect(BrowserTabHistorySchema.parse({ index: 2, entries }).entries).toHaveLength(50);
    expect(
      BrowserTabHistorySchema.safeParse({
        index: 0,
        entries: [...entries, { index: 50, url: "https://example.com/50", title: "Too many" }],
      }).success,
    ).toBe(false);

    const localId = createLocalTabId();
    expect(localId).toMatch(/^bsf_/);

    const tab = TabSchema.parse({
      tabId: localId,
      kind: "page",
      title: "Example",
      computer: { computerId: createId("runner"), name: "MacBook Pro" },
      groupId: null,
      state: "open",
      openedBy: "person",
      usedBy: [],
      createdAt: "2026-12-13T12:00:00.000Z",
      updatedAt: "2026-12-13T12:00:00.000Z",
      url: "https://example.com/",
      profile: null,
      loading: true,
      pendingUrl: "https://example.com/next",
      progress: 0.45,
      navigationError: null,
      residency: "live",
      security: "https",
      history: { index: 0, entries: [{ index: 0, url: "https://example.com/", title: "Example" }] },
    });
    expect(TabViewSchema.parse(tab)).toEqual(tab);
  });
});
