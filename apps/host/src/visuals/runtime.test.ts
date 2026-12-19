import { expect, it, vi } from "vitest";
import { visualTheme } from "@opensteer/shared/visualTheme";
import { prepareVisual } from "./document.js";
import { composeVisual } from "./runtime.js";
import { bakedVisual } from "./baked-visual.test-support.js";

const compose = (html: string | Buffer) => composeVisual(html).toString();
const count = (html: string, text: string) => html.split(text).length - 1;

it("stores a marker and serves the theme, typeface and bridge in its place", async () => {
  const stored = await prepareVisual(
    { html: "<!doctype html><head><title>Sales</title></head><h1>Up $& 4%</h1>" },
    vi.fn(),
  );
  expect(stored).toBe(
    "<!doctype html><html><head><!--opensteer-visual-runtime--><title>Sales</title></head><body><h1>Up $&amp; 4%</h1></body></html>".replace(
      "<!doctype",
      "<!DOCTYPE",
    ),
  );
  const served = compose(Buffer.from(stored));
  expect(served).not.toContain("<!--opensteer-visual-runtime");
  expect(served).toContain('<head><meta charset="utf-8"><meta name="viewport"');
  expect(served.indexOf('id="opensteer-visual-theme"')).toBeLessThan(served.indexOf("<title>"));
  expect(served).toContain("url(data:font/woff2;base64,d09GMg");
  expect(served).toContain("<h1>Up $&amp; 4%</h1>");
  for (const [name, value] of Object.entries(visualTheme))
    expect(served).toContain(`${name}:${value}`);
});

it("keeps the page's own metadata and the height it was given", async () => {
  const stored = await prepareVisual(
    {
      html: '<meta charset="utf-8"><meta content="width=600" name="viewport"><p>Wide</p>',
      height: 450,
    },
    vi.fn(),
  );
  expect(stored).toContain("<!--opensteer-visual-runtime height=450-->");
  const served = compose(stored);
  expect(count(served, "charset")).toBe(1);
  expect(count(served, 'name="viewport"')).toBe(1);
  expect(served).toContain("||450");
});

it("replaces the runtime baked into the first published visuals, and keeps the fallback height", () => {
  const served = compose(
    bakedVisual("<style>h1{color:red}</style><script>window.mine=1</script>", "<h1>Old</h1>", 450),
  );
  expect(served).not.toContain("color-scheme:light dark");
  expect(served).not.toContain("system-ui,sans-serif");
  expect(count(served, "visual-height")).toBe(1);
  expect(count(served, 'id="opensteer-visual-theme"')).toBe(1);
  expect(served).toContain("||450");
  expect(served).toContain("<style>h1{color:red}</style><script>window.mine=1</script>");
  expect(served).toContain("<h1>Old</h1>");
});

it("gives a page that was never prepared the same runtime, inside its head", () => {
  expect(compose("<p>Plain</p>")).toMatch(
    /^<!doctype html><html><head><meta charset="utf-8">[\s\S]*<style id="opensteer-visual-theme">[\s\S]*<\/head><body><p>Plain<\/p>/u,
  );
});
