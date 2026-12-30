import { expect, it } from "vitest";
import { opensAsPage, pageHasScripts } from "./transcriptMedia.js";

it("knows a page that was written to do more than stand there", () => {
  for (const html of [
    "<script>run()</script>",
    '<SCRIPT type="module" src="app.js"></SCRIPT>',
    '<button class="a" onclick="run()">Go</button>',
  ])
    expect(pageHasScripts(html), html).toBe(true);
  for (const html of [
    "<h1>Pack</h1><input type=checkbox>",
    '<script type="application/ld+json">{}</script>',
    "<p>Set onclick = later, once on=1</p>",
  ])
    expect(pageHasScripts(html), html).toBe(false);
});

it("looks through a large page made to hold it up", () => {
  // Read to the end from every tag, each of these would take minutes.
  for (const piece of ["<a ", "<a on", "<p>on x= "])
    expect(pageHasScripts(piece.repeat(120_000)), piece).toBe(false);
});

it("opens web pages as pages, up to a size", () => {
  expect(opensAsPage({ mediaType: "text/html", sizeBytes: 10 })).toBe(true);
  expect(opensAsPage({ mediaType: "text/html", sizeBytes: 0 })).toBe(false);
  expect(opensAsPage({ mediaType: "text/html", sizeBytes: 2 * 1024 * 1024 + 1 })).toBe(false);
  expect(opensAsPage({ mediaType: "text/plain", sizeBytes: 10 })).toBe(false);
});
