import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";

// Use the browser's Tab order: a link in a closed disclosure can still have an offsetParent.
const app = String.raw`
  import { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { Dialog } from "./src/components/dialog.tsx";
  import { restoreFocus } from "./src/components/restore-focus.ts";
  import { Popover } from "./src/components/popover.tsx";

  function Steps() {
    const [picked, pick] = useState(false);
    return picked ? <p>Instructions</p> : <button id="pick" onClick={() => pick(true)}>Choose</button>;
  }
  function App() {
    const [open, show] = useState(false);
    const [child, ask] = useState(null);
    const [menu, anchor] = useState(null);
    const cancel = () => ask(null);
    const question = <Dialog id="child" title="Question" onClose={cancel}>
      {child === "portal" && <button id="go-back" onClick={() => {
        cancel();
        restoreFocus(null, () => document.getElementById("portal"));
      }}>Go back</button>}
      {child === "portal" && <button id="outside" onClick={() => {
        cancel();
        restoreFocus(null, () => document.getElementById("opener"));
      }}>Outside</button>}
      <Steps />
      <button autoFocus id="cancel" onClick={cancel}>Cancel</button>
      <button id="edit" onClick={() => { document.querySelector("input").focus(); cancel(); }}>Edit</button>
    </Dialog>;
    return <>
      <button id="opener" onClick={() => show(true)}>Open</button>
      {open && <Dialog id="parent" title="Settings" large onClose={() => show(false)}>
        <input />
        <button id="menu" onClick={e => anchor(e.currentTarget)}>Menu</button>
        {menu && <Popover anchor={menu} label="Options" onClose={() => anchor(null)}>
          <button id="item">Item</button>
        </Popover>}
        <button id="nested" onClick={() => ask("nested")}>Ask</button>
        {child !== "portal" && <button id="portal" onClick={() => ask("portal")}>Add</button>}
        {!menu && <details><summary>More</summary><a href="#help">Help</a></details>}
        {child === "nested" && question}
      </Dialog>}
      {child === "portal" && question}
    </>;
  }
  createRoot(document.querySelector("main")).render(<App />);
`;

let browser: Browser;
let page: Page;
let script: string;
beforeAll(async () => {
  const result = await build({
    stdin: { contents: app, resolveDir: process.cwd() + "/apps/web", loader: "tsx" },
    jsx: "automatic",
    bundle: true,
    write: false,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  script = result.outputFiles[0]!.text;
  browser = await chromium.launch();
});
beforeEach(async () => {
  page = await browser.newPage();
  await page.setContent("<!doctype html><main></main>");
  await page.addScriptTag({ content: script });
  await page.locator("#opener").press("Enter");
});
afterEach(async () => page.close());
afterAll(async () => browser?.close());

async function focused(selector: string) {
  expect(await page.evaluate((s) => document.activeElement?.matches(s), selector), selector).toBe(
    true,
  );
}

it("keeps Escape and the return to the opener when a step removes its own focused button", async () => {
  await page.locator("#nested").press("Enter");
  await page.locator("#pick").press("Enter");
  await focused("#child");
  await page.keyboard.press("Escape");
  await focused("#nested");
  await page.keyboard.press("Escape");
  await focused("#opener");
});

it("wraps in both directions at the visible end of a folded or expanded disclosure", async () => {
  await page.locator("summary").focus();
  await page.keyboard.press("Tab");
  await focused('[aria-label="Close"]');
  await page.keyboard.press("Shift+Tab");
  await focused("summary");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await focused("a");
  await page.keyboard.press("Tab");
  await focused('[aria-label="Close"]');
  await page.keyboard.press("Shift+Tab");
  await focused("a");
});

it("returns to the remaining dialog when a separately layered child loses its opener", async () => {
  await page.locator("#portal").press("Enter");
  await focused("#cancel");
  await page.keyboard.press("Enter");
  await focused("#parent");
  await page.keyboard.press("Shift+Tab");
  await focused("summary");
  await page.keyboard.press("Escape");
  await focused("#opener");
});

it("lets a nested dialog and a portaled menu handle their own focus and Escape", async () => {
  await page.locator("#nested").press("Enter");
  await focused("#cancel");
  await page.keyboard.press("Tab");
  await focused("#edit");
  await page.keyboard.press("Tab");
  await focused('#child [aria-label="Close"]');
  await page.keyboard.press("Escape");
  await focused("#nested");
  await page.locator("#menu").press("Enter");
  await focused("#item");
  await page.keyboard.press("Escape");
  await focused("#menu");
});

it("honors a deliberate focus move when the child closes", async () => {
  await page.locator("#nested").press("Enter");
  await page.locator("#edit").press("Enter");
  await focused("input");
});

it("lets a caller restore a replaced button inside the remaining dialog on the next frame", async () => {
  await page.locator("#portal").press("Enter");
  await page.locator("#go-back").press("Enter");
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  await focused("#portal");
});

it("won’t return focus behind a dialog that is still open", async () => {
  await page.locator("#portal").press("Enter");
  await page.locator("#outside").press("Enter");
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  await focused("#parent");
});
