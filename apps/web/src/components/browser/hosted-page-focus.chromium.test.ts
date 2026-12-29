import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The measure is an ordinary browser: a click on a tab, a chord or the window's return gives the
// page the focus, another part of the app takes it away, and the wheel never moves it.
const app = String.raw`
  import { useEffect, useLayoutEffect, useRef, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { createId } from "@opensteer/core";
  import { HostedBrowser } from "@opensteer/client/host";
  import { MockHostClient } from "@opensteer/client/mock";
  import { actsInPage, Frame } from "./src/components/browser/hosted-frame.tsx";
  import { Dialog } from "./src/components/dialog.tsx";

  const client = new MockHostClient({ latencyMs: 0 });
  const origins = JSON.parse(document.body.dataset.origins);
  const browsers = Object.keys(origins).map((browserId) => new HostedBrowser(
    client,
    { browserId, computerId: createId("runner"), profileId: createId("browserProfile") },
    {
      open: () => window.away ? new Promise(() => {})
        : Promise.resolve({ url: origins[browserId] + "/run/browser.html" }),
      hint: () => new Promise(() => {}),
    },
  ));
  const tabs = browsers.flatMap((browser) =>
    ["one", "two"].map((id) => ({ browser, id, name: browser.placement.browserId + " " + id })));
  window.inputTab = browsers[0].inputTab;
  let choice = null;
  const wasChosen = (tabId) => choice === tabId;
  function App() {
    const [tab, setTab] = useState(tabs[0]);
    const [starting, setStarting] = useState(false);
    const [asking, setAsking] = useState(false);
    const follow = useRef(null);
    const show = (next, byPerson = true) => {
      choice = byPerson && next !== tab ? next.browser.id(next.id) : null;
      setStarting(false);
      setTab(next);
    };
    window.showTab = (name, byPerson) => show(tabs.find((row) => row.name === name), byPerson);
    useLayoutEffect(() => { choice = null; }, [tab]);
    // The address of the workspace moves as a transition: after the browser's own list.
    useEffect(() => tab.browser.onTabSwitch(tab.id, (tabId) => {
      if (actsInPage(document.querySelector("main"))) follow.current?.(tabId);
      if (window.followsAfter !== Infinity) setTimeout(() => show({ browser: tab.browser, id: tab.browser.guest(tabId) }, false), window.followsAfter ?? 30);
    }), [tab]);
    return <>
      <nav>
        {tabs.map((row) => <button
          key={row.name}
          onMouseDown={(event) => { if (row === tab && event.button === 0) event.preventDefault(); }}
          onClick={() => show(row)}
          className="tab-strip__main"
        >{row.name}</button>)}
        <button onClick={() => setAsking(true)}>Ask</button>
        <button onClick={() => setStarting(true)}>New tab</button>
      </nav>
      <div aria-label="Message" contentEditable role="textbox" suppressContentEditableWarning />
      {asking ? <Dialog narrow title="Sure?" onClose={() => setAsking(false)}>Sure?</Dialog> : null}
      {starting ? <input aria-label="Address" autoFocus onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        const { browser } = tab;
        setStarting(false);
        setTab({ browser, id: undefined });
        void browser.create("https://example.org/").then((made) =>
          show({ browser, id: browser.guest(made.tabId) }));
      }} /> : null}
      {browsers.map((browser) => {
        const shown = !starting && tab.browser === browser;
        return <section key={browser.placement.browserId} hidden={!shown} inert={!shown}>
          <Frame browser={browser} shown={shown} wasChosen={wasChosen} follow={shown ? follow : undefined}
            tabId={tab.browser === browser && tab.id ? browser.id(tab.id) : undefined} />
        </section>;
      })}
    </>;
  }
  createRoot(document.querySelector("main")).render(<App />);
`;

const document_ = `<!doctype html><style>
  body { margin: 0 } nav, [role=textbox] { height: 30px } section { height: 300px; position: relative }
</style>`;

// Stands in for the cloud browser: two tabs behind one frame. Each hears what the pane says, in the
// order the real one was played to have, and the shell says when its window gains or loses focus.
// After a change of tab the shell takes one letter for itself, unless it was given the focus
// or a press.
const cloud = String.raw`<!doctype html><body style="height:2000px"><button>Link</button><script>
  const heard = [], typed = {}, was = {}, tabs = ["one", "two"];
  let port, active = "one", visible = false, focused = false, refusing = false, handed = 0, wheels = 0;
  const post = (message) => port?.postMessage(message);
  const settle = () => {
    const now = {}, said = { blur: [], hidden: [], visible: [], focus: [] };
    for (const id of tabs) {
      now[id] = { seen: visible && id === active, keys: visible && focused && id === active };
      const old = was[id] ?? { seen: false, keys: false };
      if (old.keys && !now[id].keys) said.blur.push(id + " blur");
      if (old.seen && !now[id].seen) said.hidden.push(id + " hidden");
      if (!old.seen && now[id].seen) said.visible.push(id + " visible");
      if (!old.keys && now[id].keys) said.focus.push(id + " focus");
    }
    Object.assign(was, now);
    heard.push(...Object.values(said).flat());
  };
  const list = (extra) => post({ t: "tabs", active, ...extra, tabs: tabs.map((id) => ({
    id, url: "https://example.org/" + id, title: id, icon: "", canGoBack: false, canGoForward: false,
    popup: false, openerId: id === "linked" ? "one" : null, crashed: false, unresponsive: false,
  })) });
  const front = (id, extra) => setTimeout(() => {
    refusing = active !== id;
    active = id;
    settle();
    list(extra);
  }, 40);
  let select = front;
  const close = (id) => { tabs.splice(tabs.indexOf(id), 1); front("one"); };
  addEventListener("focus", () => post({ t: "focus", in: true }));
  addEventListener("blur", () => post({ t: "focus", in: false }));
  addEventListener("wheel", () => { wheels++; }, { passive: true });
  addEventListener("pointerdown", () => { refusing = false; });
  addEventListener("keydown", (event) => {
    if (!refusing) typed[active] = (typed[active] ?? "") + event.key;
    refusing = false;
  });
  document.querySelector("button").onclick = () => { tabs.push("linked"); front("linked"); };
  const say = (message) => { ({ visible, focused } = message); settle(); };
  addEventListener("message", ({ data, ports }) => {
    if (data.t !== "connect") return;
    port = ports[0];
    port.onmessage = ({ data }) => {
      if (data.t === "visibility") say(data);
      if (data.t === "focus") { refusing = false; handed++; }
      if (data.t === "select-tab") select(data.tabId);
      if (data.t === "new-tab") {
        tabs.push("three");
        front("three", { requestId: data.requestId, tabId: "three" });
      }
    };
    say(data);
    post({ t: "connected", v: 1, caps: {} });
    list();
  });
  parent.postMessage({ os: "browser", t: "ready", speaks: [1] },
    new URLSearchParams(location.search).get("parent"));
</script>`;

let browser: Browser;
let apart: Browser;
let script: string;
beforeAll(async () => {
  const [bundle, launched, launchedApart] = await Promise.all([
    build({
      stdin: { contents: app, resolveDir: process.cwd() + "/apps/web", loader: "tsx" },
      jsx: "automatic",
      platform: "browser",
      bundle: true,
      write: false,
      format: "iife",
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    chromium.launch(),
    chromium.launch({ args: ["--site-per-process"] }),
  ]);
  script = bundle.outputFiles[0]!.text;
  browser = launched;
  apart = launchedApart;
}, 60_000);
afterAll(() => Promise.all([browser?.close(), apart?.close()]));
afterEach(() =>
  Promise.all([browser, apart].flatMap((each) => each.contexts()).map((each) => each.close())),
);

async function workspace(ownProcess = false) {
  const context = await (ownProcess ? apart : browser).newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body:
        new URL(route.request().url()).hostname === "app.example"
          ? document_ +
            `<body data-origins='{"a":"https://a.example","b":"https://b.example"}'><main></main>`
          : cloud,
    }),
  );
  await page.goto("https://app.example/");
  await page.addScriptTag({ content: script });
  const pane = (id: "a" | "b") => page.frames().find((frame) => frame.url().includes(`//${id}.`));
  await expect.poll(() => pane("a")?.evaluate("was.one?.seen")).toBe(true);
  await page.locator(".browser-input-cover").waitFor({ state: "detached" });
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("IFRAME");
  /** What the pages of a browser hear while something happens, until nothing more comes. */
  const hears = async (act: () => Promise<unknown>, id: "a" | "b" = "a") => {
    await page.waitForTimeout(100);
    await pane(id)?.evaluate("void heard.splice(0)");
    await act();
    await page.waitForTimeout(250);
    return pane(id)?.evaluate("heard.splice(0)");
  };
  const typed = async (id: "a" | "b" = "a") => pane(id)?.evaluate("typed");
  const tab = (name: string) => page.getByRole("button", { name, exact: true });
  const message = page.getByRole("textbox", { name: "Message" });
  const clickPage = () => page.mouse.click(200, 200);
  // A headless window always has the focus. In a real one, while the page has the keyboard, the
  // document around the frame hears nothing: hasFocus changes, and the frame says so, sometimes first.
  const front = async (on: boolean, late = false) => {
    const know = () => page.evaluate((on) => void (document.hasFocus = () => on), on);
    if (!late) await know();
    if (await page.evaluate(() => document.activeElement?.tagName === "IFRAME"))
      await pane("a")!.evaluate(`post({ t: "focus", in: ${on} })`);
    else await page.evaluate((on) => window.dispatchEvent(new Event(on ? "focus" : "blur")), on);
    if (late) await page.waitForTimeout(60).then(know);
  };
  return { clickPage, errors, front, hears, message, page, pane, tab, typed };
}

it("gives the page the focus when its tab is clicked, from another page and from the message box", async () => {
  const { clickPage, errors, hears, message, page, tab, typed } = await workspace();
  await clickPage();
  expect(await hears(() => tab("a two").click())).toEqual([
    "one blur",
    "one hidden",
    "two visible",
    "two focus",
  ]);
  await page.keyboard.type("x");
  expect(await typed()).toEqual({ two: "x" });
  await message.click();
  await page.keyboard.type("hello");
  expect(await hears(() => tab("a one").click())).toEqual([
    "two hidden",
    "one visible",
    "one focus",
  ]);
  await page.keyboard.type("y");
  expect(await typed()).toEqual({ one: "y", two: "x" });
  expect(await message.textContent()).toBe("hello");
  expect(errors).toEqual([]);
});

async function slowTab() {
  const { page, pane, tab, typed } = await workspace();
  const frame = pane("a")!;
  await frame.evaluate("select = id => { window.ack = () => front(id); }");
  await tab("a two").click();
  await frame.waitForFunction("!!window.ack");
  const cover = page.locator(".browser-input-cover:focus");
  await cover.waitFor();
  const ready = async () => {
    await frame.evaluate("window.ack()");
    await page.waitForFunction("window.inputTab() === 'two'");
  };
  const typeNext = async () => {
    await page.locator(".browser-input-cover").waitFor({ state: "detached", timeout: 2000 });
    await expect.poll(() => frame.evaluate("was.two?.keys")).toBe(true);
    await page.keyboard.type("y");
    expect(await typed()).toEqual({ two: "y" });
  };
  return { page, cover, ready, typeNext };
}

it("lets the chosen page take focus after a letter is released with Control down", async () => {
  const { page, ready, typeNext } = await slowTab();
  await page.keyboard.down("x");
  await page.keyboard.down("Control");
  await page.keyboard.up("x");
  await page.keyboard.up("Control");
  await ready();
  await typeNext();
});

it("keeps a repeating letter on the cover when a shortcut is released first", async () => {
  const { page, cover, ready, typeNext } = await slowTab();
  await page.keyboard.down("x");
  await page.keyboard.down("Control");
  await page.keyboard.down("v");
  await page.keyboard.up("Control");
  await page.keyboard.up("v");
  await ready();
  expect(await cover.count()).toBe(1);
  await page.keyboard.down("x");
  await page.keyboard.up("x");
  await typeNext();
});

it.each([
  ["", "v"],
  ["", "Control"],
  ["Unidentified", "v"],
  ["Unidentified", "Control"],
])("keeps x held with code '%s' when Ctrl+V releases %s first", async (code, first) => {
  const { cover, ready, typeNext } = await slowTab();
  const key = (type: string, key: string, ctrlKey = false) =>
    cover.dispatchEvent(type, { key, code, ctrlKey, bubbles: true });
  await key("keydown", "x");
  await key("keydown", "Control", true);
  await key("keydown", "v", true);
  await key("keyup", first, first === "v");
  await key("keyup", first === "v" ? "Control" : "v");
  await ready();
  expect(await cover.count()).toBe(1);
  await key("keyup", "x");
  await typeNext();
});

it("waits for both releases when the keyboard supplies no physical codes", async () => {
  const { cover, ready, typeNext } = await slowTab();
  const key = (type: string, key: string) => cover.dispatchEvent(type, { key, bubbles: true });
  await key("keydown", "x");
  await key("keydown", "y");
  await key("keyup", "x");
  await ready();
  expect(await cover.count()).toBe(1);
  await key("keyup", "y");
  await typeNext();
});

describe.each(["", "Unidentified"])("with key code '%s'", (code) => {
  it.each(["Alt", "Shift", "Shift first", "between letters"])(
    "keeps a letter held across the end of an earlier paste (%s)",
    async (order) => {
      const { cover, ready, typeNext } = await slowTab();
      const key = (type: string, key: string, mods: KeyboardEventInit = {}) =>
        cover.dispatchEvent(type, { key, code, bubbles: true, ...mods });
      if (order === "between letters") await key("keydown", "a");
      await key("keydown", "Control", { ctrlKey: true });
      await key("keydown", "v", { ctrlKey: true });
      await key("keyup", "Control");
      if (order === "between letters") await key("keyup", "a");
      if (order === "Shift first") {
        await key("keydown", "Shift", { shiftKey: true });
        await key("keydown", "X", { shiftKey: true });
        await key("keyup", "Shift");
        await key("keyup", "v");
      } else {
        await key("keydown", "x");
        const alt = order === "Alt";
        const mods = { altKey: alt, shiftKey: !alt };
        await key("keydown", alt ? "Alt" : "Shift", mods);
        await key("keyup", alt ? "v" : "V", mods);
        await key("keyup", alt ? "Alt" : "Shift");
      }
      await ready();
      expect(await cover.count()).toBe(1);
      await key("keyup", "x");
      await typeNext();
    },
  );

  it.each([0, 3])("waits for both 1 keys when location %i releases first", async (first) => {
    const { cover, ready, typeNext } = await slowTab();
    const digit = (type: string, location: number) =>
      cover.dispatchEvent(type, { key: "1", code, location, bubbles: true });
    await digit("keydown", 0);
    await digit("keydown", 3);
    await digit("keyup", first);
    await ready();
    expect(await cover.count()).toBe(1);
    await digit("keyup", first === 0 ? 3 : 0);
    await typeNext();
  });

  it("recognizes the release of a shifted digit after Shift is up", async () => {
    const { cover, ready, typeNext } = await slowTab();
    const key = (type: string, key: string, shiftKey: boolean) =>
      cover.dispatchEvent(type, { key, code, shiftKey, bubbles: true });
    await key("keydown", "Shift", true);
    await key("keydown", "!", true);
    await key("keyup", "Shift", false);
    await key("keyup", "1", false);
    await ready();
    await typeNext();
  });
});

it("leaves the focus where it is when the tab already in front is clicked", async () => {
  const { clickPage, hears, message, page, tab, typed } = await workspace();
  await clickPage();
  expect(await hears(() => tab("a one").click())).toEqual([]);
  await page.keyboard.type("x");
  await message.click();
  expect(await hears(() => tab("a one").click())).toEqual([]);
  await page.keyboard.type("y");
  expect(await typed()).toEqual({ one: "x" });
  expect(await message.textContent()).toBe("y");
});

it("passes the focus from page to page on a chord, and never takes it from a caret elsewhere", async () => {
  const { clickPage, hears, message, page, tab, typed } = await workspace();
  // The app's menu owns the chord, so no control was pressed.
  const chord = (name: string) =>
    page.evaluate((name) => (window as unknown as Shown).showTab(name, true), name);
  await clickPage();
  expect(await hears(() => chord("a two"))).toEqual([
    "one blur",
    "one hidden",
    "two visible",
    "two focus",
  ]);
  await message.click();
  expect(await hears(() => chord("a one"))).toEqual(["two hidden", "one visible"]);
  await page.keyboard.type("x");
  expect(await message.textContent()).toBe("x");
  // Chosen by keyboard or screen reader, the tab itself keeps the focus.
  await page.keyboard.press("Shift+Tab");
  await tab("a two").focus();
  expect(await hears(() => page.keyboard.press("Enter"))).toEqual(["one hidden", "two visible"]);
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("a two");
  expect(await typed()).toEqual({});
});

it("leaves the keyboard to a dialog and to a pressed control when a chord changes the tab", async () => {
  const { clickPage, hears, page, tab, typed } = await workspace();
  const chord = (name: string) =>
    page.evaluate((name) => (window as unknown as Shown).showTab(name, true), name);
  const holder = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  await clickPage();
  await tab("Ask").click();
  await expect.poll(holder).toBe("Close");
  expect(await hears(() => chord("a two"))).toEqual(["one hidden", "two visible"]);
  await page.keyboard.type("x");
  expect(await holder()).toBe("Close");
  expect(await typed()).toEqual({});
  await page.keyboard.press("Escape");
  await expect.poll(() => page.getByRole("dialog").count()).toBe(0);
  // Focus went back to what opened it, which is no tab.
  expect(await hears(() => chord("a one"))).toEqual(["two hidden", "one visible"]);
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Ask");
});

// In the app the frame has a process of its own. Both ways hold to the same.
describe.each(["in the same process", "in its own process"])("with the frame %s", (where) => {
  const own = where === "in its own process";

  it("leaves the keyboard with the person when an agent shows a page", async () => {
    const { page, typed } = await workspace(own);
    await page.keyboard.type("x");
    await page.evaluate(() => (window as unknown as Shown).showTab("a two", false));
    await page.keyboard.type("abcdef", { delay: 60 });
    expect(await typed()).not.toHaveProperty("two");
  });

  it("leaves the keyboard with the person when the browser goes to a tab by itself", async () => {
    const { page, pane, typed } = await workspace(own);
    await page.keyboard.type("x");
    await pane("a")!.evaluate(`front("two")`);
    await page.waitForTimeout(100);
    await page.keyboard.type("abcdef", { delay: 60 });
    expect(await typed()).toEqual({ one: "x" });
  });

  // Letters come before and after the app itself has followed to the new tab, at once or later.
  it.each([
    [60, 0],
    [60, 30],
    [140, 30],
  ])(
    "leaves the keyboard with a person who types every %s ms as a tab opens, followed after %s ms",
    async (delay, follows) => {
      const { hears, page, pane, typed } = await workspace(own);
      await page.evaluate((ms) => ((window as unknown as Shown).followsAfter = ms), follows);
      const heard = await hears(async () => {
        await pane("a")!.evaluate(
          `void setTimeout(() => { tabs.push("linked"); front("linked"); }, 200)`,
        );
        await page.keyboard.type("abcdefghijklmnop", { delay });
      });
      const { linked, one } = (await typed()) as Record<string, string>;
      expect(linked).toBeUndefined();
      expect(one).toMatch(/^a/);
      expect((heard as string[]).at(-1)).toBe("linked blur");
    },
  );
});

it("gives no page the keyboard when another tab follows the person's choice before it has arrived", async () => {
  const { clickPage, hears, page, typed } = await workspace();
  await clickPage();
  const heard = await hears(() =>
    page.evaluate(() => {
      const { showTab } = window as unknown as Shown;
      showTab("a two", true);
      setTimeout(() => showTab("a one", false), 15);
    }),
  );
  expect(heard).toContain("one blur");
  expect(heard).not.toContain("one focus");
  await page.keyboard.type("x");
  expect(await typed()).toEqual({});
});

it("leaves the keyboard with the person when a tab opens without a press in this window", async () => {
  const { page, pane, typed } = await workspace();
  // Everything Playwright evaluates counts as a gesture, so the browser's answer is given here.
  await page.evaluate(() =>
    Object.defineProperty(navigator, "userActivation", { value: { isActive: false } }),
  );
  await pane("a")!.evaluate(`tabs.push("linked"); front("linked")`);
  await expect.poll(() => pane("a")!.evaluate("was.linked?.seen")).toBe(true);
  await page.waitForTimeout(100);
  await page.keyboard.type("x");
  expect(await typed()).not.toHaveProperty("linked");
});

it("gives a new tab's page the focus once its address is entered", async () => {
  const { hears, page, tab, typed } = await workspace();
  await tab("New tab").click();
  expect(
    await hears(async () => {
      await page.keyboard.type("example.org");
      await page.keyboard.press("Enter");
    }),
  ).toEqual(expect.arrayContaining(["three visible", "three focus"]));
  await page.keyboard.type("x");
  expect(await typed()).toEqual({ three: "x" });
});

it("gives the focus to the tab a link in the page opens", async () => {
  const { hears, page, pane, typed } = await workspace();
  expect(await hears(() => pane("a")!.getByText("Link").click())).toEqual([
    "one blur",
    "one hidden",
    "linked visible",
    "linked focus",
  ]);
  // Letters come after a pause of half a second.
  expect(await hears(() => page.waitForTimeout(500))).toEqual([]);
  await page.keyboard.type("x");
  expect(await typed()).toEqual({ linked: "x" });
});

describe("in the half second before a link's page has the letters", () => {
  // Pressed, the new tab in front of the person, and the pause not yet over.
  const pressed = async () => {
    const space = await workspace();
    await space.pane("a")!.getByText("Link").click();
    await expect.poll(() => space.pane("a")!.evaluate("was.linked?.keys")).toBe(true);
    await space.page.waitForTimeout(150);
    await space.pane("a")!.evaluate("handed = 0");
    return space;
  };
  const written = async ({ page, typed }: Awaited<ReturnType<typeof pressed>>) => {
    await page.keyboard.type("x");
    return typed();
  };

  it("keeps them for the page while the window is at the back", async () => {
    const space = await pressed();
    expect(await space.hears(() => space.front(false))).toEqual(["linked blur"]);
    await space.page.waitForTimeout(600);
    expect(await space.hears(() => space.front(true))).toEqual(["linked focus"]);
    expect(await space.pane("a")!.evaluate("handed")).toBe(1);
    expect(await written(space)).toEqual({ linked: "x" });
    expect(await space.hears(() => space.message.click())).toEqual(["linked blur"]);
  });

  it("gives them to nobody when the browser goes on by itself, and comes back", async () => {
    const space = await pressed();
    await space.pane("a")!.evaluate(`front("two")`);
    await space.page.waitForTimeout(700);
    await space.pane("a")!.evaluate(`front("linked")`);
    await space.page.waitForTimeout(700);
    expect(await written(space)).toEqual({});
    expect(await space.hears(space.clickPage)).toEqual(["linked focus"]);
  });

  it("gives them to the tab the person chooses instead, by a chord or a click", async () => {
    for (const how of ["chord", "click"]) {
      const space = await pressed();
      const choose = () =>
        how === "click"
          ? space.tab("a two").click()
          : space.page.evaluate(() => (window as unknown as Shown).showTab("a two", true));
      expect(await space.hears(choose)).toEqual([
        "linked blur",
        "linked hidden",
        "two visible",
        "two focus",
      ]);
      expect(await written(space)).toEqual({ two: "x" });
    }
  });

  it("keeps them for the page when the link was pressed twice", async () => {
    const { message, page, pane, typed } = await workspace();
    await message.click();
    await page.keyboard.type("hello");
    await page.evaluate(() => ((window as unknown as Shown).followsAfter = 400));
    const { x, y } = (await pane("a")!.getByText("Link").boundingBox())!;
    await page.mouse.click(x + 5, y + 5);
    // The second press meets the cover that waits for the new page.
    await page.locator(".browser-input-cover").waitFor();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(700);
    await page.keyboard.type("x");
    expect(await typed()).toEqual({ linked: "x" });
    expect(await message.textContent()).toBe("hello");
  });

  it("gives them to the field that the person clicks as the window returns", async () => {
    const space = await pressed();
    await space.front(false);
    await space.page.waitForTimeout(600);
    // The window says that it is back, and the press comes a moment later.
    await space.page.evaluate(async () => {
      document.hasFocus = () => true;
      window.dispatchEvent(new Event("focus"));
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      document.querySelector<HTMLElement>("[role=textbox]")!.focus();
    });
    await space.page.waitForTimeout(300);
    expect(await space.pane("a")!.evaluate("handed")).toBe(0);
    expect(await written(space)).toEqual({});
    expect(await space.message.textContent()).toBe("x");
  });

  it("gives them to nobody behind an open dialog", async () => {
    const space = await pressed();
    await space.page.evaluate(() => {
      const dialog = document.createElement("div");
      dialog.setAttribute("aria-modal", "true");
      document.body.append(dialog);
    });
    expect(await space.hears(() => space.page.waitForTimeout(500))).toEqual(["linked blur"]);
    expect(await written(space)).toEqual({});
  });

  it("gives the page before its focus back when the new tab closes at once", async () => {
    const { hears, page, pane, typed } = await workspace();
    // Closed before the app itself has gone there.
    await page.evaluate(() => ((window as unknown as Shown).followsAfter = Infinity));
    const heard = await hears(async () => {
      await pane("a")!.getByText("Link").click();
      await page.locator(".browser-input-cover").waitFor();
      await pane("a")!.evaluate(`close("linked")`);
    });
    expect(heard).toEqual([
      "one blur",
      "one hidden",
      "linked visible",
      "linked focus",
      "one visible",
      "one focus",
    ]);
    await page.keyboard.type("x");
    expect(await typed()).toEqual({ one: "x" });
    expect(await page.getByText("Click the page to type in it.").count()).toBe(0);
  });

  it("gives them to nobody when the connection ends", async () => {
    const space = await pressed();
    await space.page.evaluate(() => ((window as unknown as Shown).away = true));
    await space.pane("a")!.evaluate(`parent.postMessage({ t: "open", reason: "session" }, "*")`);
    await expect.poll(() => space.pane("a")).toBeUndefined();
    await space.page.waitForTimeout(700);
    expect(await space.page.evaluate(() => document.activeElement?.tagName)).toBe("BODY");
    await space.page.keyboard.type("x");
    expect(await space.page.getByText("Click the page to type in it.").count()).toBe(0);
  });

  it("gives them up to the start page and to a field", async () => {
    const start = await pressed();
    await start.tab("New tab").click();
    await start.page.waitForTimeout(700);
    await start.page.keyboard.type("example");
    expect(await start.page.getByLabel("Address").inputValue()).toBe("example");
    const field = await pressed();
    await field.message.click();
    await field.page.waitForTimeout(700);
    expect(await written(field)).toEqual({});
    expect(await field.message.textContent()).toBe("x");
  });

  it("gives them to the page at once when the person clicks it", async () => {
    const space = await pressed();
    expect(await space.hears(space.clickPage)).toEqual([]);
    expect(await written(space)).toEqual({ linked: "x" });
  });

  it("asks for a click after something was written", async () => {
    const space = await pressed();
    expect(await space.hears(() => space.page.keyboard.type("ab"))).toEqual(["linked blur"]);
    expect(await space.page.getByText("Click the page to type in it.").isVisible()).toBe(true);
    await space.page.waitForTimeout(700);
    expect(await written(space)).toEqual({});
    await space.clickPage();
    expect(await written(space)).toEqual({ linked: "x" });
  });
});

it("tells the page when the window goes to the back and when it returns", async () => {
  const { clickPage, front, hears, message } = await workspace();
  await clickPage();
  expect(await hears(() => front(false))).toEqual(["one blur"]);
  expect(await hears(() => front(true))).toEqual(["one focus"]);
  expect(await hears(() => front(false, true))).toEqual(["one blur"]);
  expect(await hears(() => front(true, true))).toEqual(["one focus"]);
  // The window's return gives the focus to whatever had it.
  await message.click();
  expect(await hears(() => front(false))).toEqual([]);
  expect(await hears(() => front(true))).toEqual([]);
});

it("gives the focus back on a click into the page, and never for the wheel", async () => {
  const { clickPage, hears, message, page, pane, typed } = await workspace();
  await clickPage();
  expect(await hears(() => message.click())).toEqual(["one blur"]);
  await page.mouse.move(200, 200);
  expect(await hears(() => page.mouse.wheel(0, 200))).toEqual([]);
  expect(await pane("a")!.evaluate("wheels")).toBeGreaterThan(0);
  await page.keyboard.type("x");
  expect(await message.textContent()).toBe("x");
  expect(await typed()).toEqual({});
  expect(await hears(clickPage)).toEqual(["one focus"]);
});

it("moves the focus between two browsers, each with a pane of its own", async () => {
  const { clickPage, hears, page, tab, typed } = await workspace();
  await clickPage();
  expect(await hears(() => tab("b one").click())).toEqual(["one blur", "one hidden"]);
  await page.locator(".browser-input-cover").waitFor({ state: "detached" });
  await page.keyboard.type("x");
  expect(await typed("b")).toEqual({ one: "x" });
  expect(await hears(() => tab("a one").click(), "b")).toEqual(["one blur", "one hidden"]);
  expect(await hears(() => tab("b one").click(), "b")).toEqual(["one visible", "one focus"]);
  // From page to page by a chord: the pane being left still holds the frame that had the focus.
  expect(
    await hears(() => page.evaluate(() => (window as unknown as Shown).showTab("a one", true))),
  ).toEqual(["one visible", "one focus"]);
  await page.keyboard.type("y");
  expect(await typed("a")).toEqual({ one: "y" });
  expect(await typed("b")).toEqual({ one: "x" });
});

interface Shown {
  away?: boolean;
  followsAfter?: number;
  showTab(name: string, byPerson: boolean): void;
}
