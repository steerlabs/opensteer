import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import site from "../vite.config.js";

const file = (name: string) => resolve(import.meta.dirname, "..", name + ".html");
const page = (name: string) => readFileSync(file(name), "utf8").replace(/\s+/gu, " ");

// The site can ship before the Account invitation. Once present, check its actual links too.
const invitations = import.meta.glob<Record<string, string>>(
  "../../control-plane/src/cloud-computers/before-you-start.ts",
  { eager: true, import: "beforeYouStartLinks" },
);

describe("Cloud Computer pages", () => {
  it("builds every page linked from the invitation", () => {
    const urls = new Set([
      "https://opensteer.com/privacy",
      "https://opensteer.com/terms",
      "https://opensteer.com/acceptable-use",
      ...Object.values(invitations).flatMap((links) => Object.values(links)),
    ]);
    for (const url of urls) {
      const { origin, pathname, hash } = new URL(url);
      expect(origin).toBe("https://opensteer.com");
      const name = pathname.slice(1);
      expect(site.build?.rolldownOptions?.input).toMatchObject({ [name]: file(name) });
      expect(page(name)).toContain("<h1>");
      if (hash) expect(page(name)).toContain('id="' + hash.slice(1) + '"');
    }
  });

  it("links to the Terms and gives a way to report misuse", () => {
    expect(page("terms")).toContain('id="acceptable-use"');
    expect(page("acceptable-use")).toContain('href="/terms#acceptable-use"');
    expect(page("acceptable-use")).toContain("mailto:");
    expect(page("acceptable-use")).toContain("public websites");
  });
});
