import { expect, it } from "vitest";
import {
  BrowserClientMessageSchema,
  BrowserSurfaceSchema,
  BrowserTabRecordSchema,
  BrowserViewerSurfaceSchema,
} from "./browser.js";

it.each(["viewport.follow", "viewport.set"])("opts into mobile layout on %s", (type) => {
  const desktop = { type, surfaceId: "page-1", width: 390, height: 844 };
  const mobile = { ...desktop, mobile: true };
  expect(BrowserClientMessageSchema.parse(desktop)).toEqual(desktop);
  expect(BrowserClientMessageSchema.parse(mobile)).toEqual(mobile);
  expect(BrowserClientMessageSchema.safeParse({ ...desktop, mobile: false }).success).toBe(false);
  expect(
    BrowserClientMessageSchema.safeParse({ ...mobile, width: 7_680, height: 4_320 }).success,
  ).toBe(false);
});

it("distinguishes unsupported, desktop and mobile layouts on the runtime and viewer wires", () => {
  for (const layout of [{}, { mobileViewport: false }, { mobileViewport: true }]) {
    const page = { id: "page-1", title: "", url: "about:blank", ...layout };
    const surface = { ...page, active: true };
    const facts = {
      ...page,
      state: "live",
      documentId: "document",
      geometryRevision: 1,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    };
    const tab = { ...facts, order: 0, openerId: null, icon: null };
    const viewer = { ...facts, favicon: null };
    expect(BrowserSurfaceSchema.parse(surface)).toStrictEqual(surface);
    expect(BrowserTabRecordSchema.parse(tab)).toStrictEqual(tab);
    expect(BrowserViewerSurfaceSchema.parse(viewer)).toStrictEqual(viewer);
  }
});
