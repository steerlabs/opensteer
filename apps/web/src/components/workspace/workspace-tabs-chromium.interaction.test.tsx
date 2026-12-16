// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { chromium, type Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { placeList } from "@opensteer/client/host";
import { client, mount, element } from "./workspace.interaction.test-support.js";

const stylesheet = (...names: string[]) =>
  names.map((name) => readFileSync(`apps/web/src/styles/${name}.css`, "utf8")).join("\n");

it("sizes controls for the primary pointer on touchscreen laptops and tablets", async () => {
  await mount("/");
  const content = [".sidebar__header", ".side-tab", ".composer"]
    .map((selector) => element(selector).outerHTML)
    .join("");
  const css = stylesheet("tokens", "base", "shell", "thread", "home", "workspace", "desktop");
  // Blink's pointer flags are coarse (2) and fine (4). hasTouch alone emulates touch as primary.
  const browser = await chromium.launch({
    args: ["--blink-settings=availablePointerTypes=6,primaryPointerType=4"],
  });
  try {
    const measure = async (primary: "trackpad" | "touch") => {
      const page = await browser.newPage({
        hasTouch: primary === "touch",
        viewport: { width: 1280, height: 752 },
      });
      await page.setContent(
        `<!doctype html><html class="electron-shell"><style>${css}</style><body>${content}</body></html>`,
      );
      return page.evaluate(() => {
        const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        const icons = document.querySelectorAll(".sidebar__header .icon-btn");
        return {
          touchscreen: matchMedia("(any-pointer: coarse)").matches,
          fine: matchMedia("(pointer: fine)").matches,
          spacing: icons[1]!.getBoundingClientRect().x - icons[0]!.getBoundingClientRect().x,
          row: style(".side-tab__main").minHeight,
          input: style(".composer-editor__field").fontSize,
          send: style(".composer__send").width,
        };
      });
    };
    expect(await measure("trackpad")).toEqual({
      touchscreen: true,
      fine: true,
      spacing: 32,
      row: "30px",
      input: "14px",
      send: "36px",
    });
    expect(await measure("touch")).toEqual({
      touchscreen: true,
      fine: false,
      spacing: 46,
      row: "44px",
      input: "16px",
      send: "44px",
    });
  } finally {
    await browser.close();
  }
});

describe("workspace tab commands", () => {
  it("lets a tab's title run to the row's edge, its close opening for a pointer, the keyboard or a finger", async () => {
    await mount("/");
    const style = document.createElement("style");
    style.textContent = stylesheet("tokens", "workspace");
    document.body.append(style);
    const first = placeList(client.getSnapshot())[0]!;
    const row = element(`.side-tab[data-place-key="${first.key}"]`);
    const title = getComputedStyle(element(".side-tab__title", row));
    expect(title.flexGrow).toBe("1");
    expect(title.textOverflow).not.toBe("ellipsis");
    expect(title.maskImage).toContain("linear-gradient");

    // happy-dom applies neither :hover nor :focus-within, so the rendered row
    // and the real stylesheet go to Chromium.
    const closable = element(".side-tab__close").closest(".side-tab")!.outerHTML;
    const browser = await chromium.launch();
    try {
      const open = async (touch: boolean) => {
        const page = await browser.newPage({
          hasTouch: touch,
          isMobile: touch,
          reducedMotion: "reduce",
        });
        await page.setContent(`<ul style="width: 280px">${closable}</ul>`);
        await page.addStyleTag({ content: stylesheet("tokens", "base", "workspace") });
        return page;
      };
      const width = (page: Page) =>
        page.locator(".side-tab__close").evaluate((node) => node.getBoundingClientRect().width);
      const desk = await open(false);
      expect(await width(desk), "close takes room at rest").toBe(0);
      await desk.hover(".side-tab");
      await desk.click(".side-tab__close", { timeout: 2_000, trial: true });
      await desk.mouse.move(900, 600);
      expect(await width(desk), "close stays open after the pointer leaves").toBe(0);
      await desk.focus(".side-tab__main");
      expect(await width(desk), "keyboard focus never opened close").toBeGreaterThan(0);
      expect(await width(await open(true)), "close hidden without hover").toBeGreaterThan(0);
    } finally {
      await browser.close();
    }
  });
});
