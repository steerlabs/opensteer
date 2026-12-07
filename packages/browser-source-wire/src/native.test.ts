import { describe, expect, it } from "vitest";
import {
  ChromeNativeRequestSchema,
  ChromeNativeResponseSchema,
  opensteerChromeExtensionId,
  opensteerChromeExtensionOrigin,
  opensteerChromeNativeHostName,
} from "./native.js";

describe("chrome native messaging wire", () => {
  it("exposes a valid extension origin and native host name", () => {
    expect(opensteerChromeExtensionId).toMatch(/^[a-p]{32}$/u);
    expect(opensteerChromeExtensionOrigin).toBe(
      `chrome-extension://${opensteerChromeExtensionId}/`,
    );
    expect(opensteerChromeNativeHostName).toMatch(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/u);
  });

  it("validates connect requests and responses strictly", () => {
    expect(ChromeNativeRequestSchema.parse({ type: "connect", version: 1 })).toEqual({
      type: "connect",
      version: 1,
    });
    expect(ChromeNativeRequestSchema.safeParse({ type: "connect", version: 2 }).success).toBe(
      false,
    );
    expect(
      ChromeNativeRequestSchema.safeParse({ extra: true, type: "connect", version: 1 }).success,
    ).toBe(false);

    expect(
      ChromeNativeResponseSchema.parse({
        defaultName: "Chrome on Mac",
        invitation: "opensteer-browser-source:abc",
        ok: true,
      }),
    ).toEqual({
      defaultName: "Chrome on Mac",
      invitation: "opensteer-browser-source:abc",
      ok: true,
    });
    expect(ChromeNativeResponseSchema.parse({ ok: false, reason: "not-signed-in" })).toEqual({
      ok: false,
      reason: "not-signed-in",
    });
    expect(ChromeNativeResponseSchema.safeParse({ ok: false, reason: "unknown" }).success).toBe(
      false,
    );
  });
});
