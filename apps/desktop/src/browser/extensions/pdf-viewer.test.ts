import { describe, expect, it } from "vitest";
import { isPdfViewerOrigin, isPdfViewerUrl } from "./pdf-viewer.js";

const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
const profile = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

describe("the built-in PDF viewer is the browser's, not one of the profile's extensions", () => {
  it("names the viewer by its frame origin alone", () => {
    expect(isPdfViewerOrigin(viewer)).toBe(true);
    for (const origin of [undefined, "null", profile, "https://site.test", `${viewer}/`])
      expect(isPdfViewerOrigin(origin), String(origin)).toBe(false);
  });

  it("names exactly the viewer's addresses, wrapped ones included, and nothing it cannot read", () => {
    for (const url of [
      `${viewer}/index.html`,
      `${viewer}/5c3d9b1e-0f6a-4f3e-9d1a-6b2f9c0e7a41`,
      "chrome-extension://MHJFBMDGCFJBBPAEOJOFOHOEFGIEHJAI/index.html",
      `blob:${viewer}/5c3d9b1e-0f6a-4f3e-9d1a-6b2f9c0e7a41`,
      `filesystem:${viewer}/temporary/doc.pdf`,
    ])
      expect(isPdfViewerUrl(url), url).toBe(true);
    for (const url of [
      `${profile}/war.html`,
      `blob:${profile}/0b1c`,
      `filesystem:${profile}/temporary/x`,
      // Only the viewer's exact origin: no port, credentials or other wrapper.
      "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai:1/index.html",
      "chrome-extension://user@mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
      `view-source:${viewer}/index.html`,
      "https://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
      "chrome://resources/js/assert.js",
      // What it cannot read is not the viewer's, so the rules for other extensions still hold.
      "chrome-extension://[/index.html",
      "not a url",
    ])
      expect(isPdfViewerUrl(url), url).toBe(false);
  });
});
