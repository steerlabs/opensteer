import { describe, expect, it } from "vitest";
import {
  PhoneLayoutEnvelopeSchema,
  PhoneLayoutSchema,
  PluginPagePathSchema,
  phoneLayoutVersions,
  readPhoneLayout,
} from "./phone-layout.js";

const layout = { version: 2, sidebar: { plugin: "app_threads", tool: "sidebar" } };

describe("PhoneLayoutSchema", () => {
  it("reads a version 2 layout naming the sidebar's tool", () => {
    expect(phoneLayoutVersions).toEqual([2]);
    expect(PhoneLayoutSchema.parse(layout)).toEqual(layout);
    expect(
      PhoneLayoutSchema.parse({ ...layout, sidebar: { ...layout.sidebar, tool: " sidebar " } }),
    ).toEqual(layout);
  });

  it("refuses the version 1 shape, unknown keys and a sidebar without its tool", () => {
    const v1 = {
      version: 1,
      sidebar: [{ id: "a", title: "A", rows: { plugin: "app_threads", tool: "rows" } }],
    };
    for (const value of [
      v1,
      { ...v1, version: 2 },
      { ...layout, header: { plugin: "app_threads", tool: "header" } },
      { ...layout, sidebar: { ...layout.sidebar, open: "/x" } },
      { version: 2, sidebar: { plugin: "app_threads" } },
      { version: 2, sidebar: { plugin: "app_threads", tool: "" } },
      { version: 2, sidebar: { plugin: "app_threads", tool: "   " } },
      { version: 2, sidebar: { plugin: "app_threads", tool: "side\u0000bar" } },
      { version: 2 },
    ])
      expect(PhoneLayoutSchema.safeParse(value).success).toBe(false);
  });
});

describe("readPhoneLayout", () => {
  it("reads a layout of a version it reads, and says why it does not otherwise", () => {
    const read = (value: unknown) => readPhoneLayout(PhoneLayoutEnvelopeSchema.parse(value));
    expect(read(layout)).toEqual({ layout });
    expect(read({ version: 1, sidebar: [] })).toEqual({ unreadable: "version" });
    expect(read({ version: 3, sidebar: layout.sidebar })).toEqual({ unreadable: "version" });
    expect(read({ version: 2, sidebar: [] })).toEqual({ unreadable: "invalid" });
  });
});

describe("PluginPagePathSchema", () => {
  it("takes a path and query inside the page only", () => {
    for (const path of ["/", "/thread?row=a", "/a/b.c?x=1&y=/z"])
      expect(PluginPagePathSchema.safeParse(path).success).toBe(true);
    for (const path of ["thread", "//evil.example", "/a/../b", "/./a", "/a b", "/a#b", "/\\x"])
      expect(PluginPagePathSchema.safeParse(path).success).toBe(false);
  });
});
