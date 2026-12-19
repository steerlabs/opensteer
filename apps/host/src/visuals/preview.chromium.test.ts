import { expect, it, vi } from "vitest";
import { prepareVisual } from "./document.js";
import { previewVisual } from "./preview.js";

it("renders a real isolated PNG with JavaScript but no network", async () => {
  const html = await prepareVisual(
    {
      html: '<div style="height:135px">Chart</div><script>console.log("chart-ready");fetch("http://127.0.0.1:9999").catch(()=>console.log("blocked"))</script>',
    },
    vi.fn(),
  );
  const result = await previewVisual(html, 375, "dark");
  expect(result.content[1]?.data).toMatch(/^iVBOR/);
  expect(result.structuredContent.contentHeight).toBe(135);
  expect(result.structuredContent.consoleMessages.join(" ")).toContain("chart-ready");
  expect(result.structuredContent.consoleMessages.join(" ")).toContain("blocked");
});
