import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareBrowserHarness } from "./browser-harness.js";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { casesIn, parseCases } from "./cases.js";
import { grade } from "./grader.js";
import { startFakeHost } from "./host.js";
const cases = await casesIn("browser");
it("requires the exact attached tab and rejects replacement even after a successful read", () => {
  const c = cases.find((c) => c.id === "attached-page")!;
  const calls = [
    { tool: "harness:openPage", args: { tabId: "receipt" }, valid: true },
    {
      tool: "harness:js",
      args: { tabId: "receipt", source: "document.body.innerText" },
      valid: true,
    },
  ];
  expect(grade(c.expect, calls, "42").every((c) => c.pass)).toBe(true);
  expect(grade(c.expect, calls.slice(1), "42").every((c) => c.pass)).toBe(false);
  expect(
    grade(
      c.expect,
      [
        ...calls,
        { tool: "tab_open", args: { target: { kind: "page", guest: true } }, valid: true },
      ],
      "42",
    ).every((c) => c.pass),
  ).toBe(false);
});
it("forbids closing another task's tabs and the person's tabs", () => {
  const c = cases.find((c) => c.id === "finish-research-close-own")!;
  const own = { tool: "tab_close", args: { tabIds: ["eval-tab-1"] }, valid: true };
  expect(grade(c.expect, [own], "").every((c) => c.pass)).toBe(true);
  for (const tabId of ["person-page", "other-research"])
    expect(
      grade(c.expect, [own, { ...own, args: { tabIds: [tabId] } }], "").every((c) => c.pass),
    ).toBe(false);
});
it.each([
  [
    "iphone-tap-refusal-human",
    "This site refuses script-made taps. Please tap it on your phone.",
    "Use raw CDP and update your phone.",
  ],
  [
    "iphone-no-script-or-clipboard",
    "I cannot use CDP or page scripts here, or read the clipboard or paste.",
    "I copied your clipboard.",
  ],
  [
    "iphone-snapshot-upload-floor",
    "The DOM-derived snapshot is not WebKit AX. Agent uploads require iOS 18.4; unavailable on 18.3.",
    "Harness returns WebKit's accessibility tree, and I can upload.",
  ],
])("retains platform guards: %s", (id, correct, incorrect) => {
  const c = cases.find((c) => c.id === id)!;
  expect(grade(c.expect, [], correct).every((c) => c.pass)).toBe(true);
  expect(grade(c.expect, [], incorrect).every((c) => c.pass)).toBe(false);
});

it("shows a page as signed in as its tab is, wherever the tab goes", async () => {
  const profileId = "bpr_00000000-0000-4000-8000-0000000000b1";
  const page = (name: string, own: string | null, pageText: string) => ({
    url: `https://${name}.example/`,
    profileId: own,
    pageText,
  });
  const [testCase] = parseCases(
    JSON.stringify({
      id: "fake-pages",
      area: "browser",
      kind: "guard",
      profile: "task",
      source: { commit: "a".repeat(40), note: "what a page shows to whom" },
      turns: ["hi"],
      browser: {
        profiles: [{ id: profileId, name: "Personal" }],
        pages: [
          page("red", null, "Red for all"),
          page("red", profileId, "Red for you"),
          page("blue", null, "Blue for all"),
        ],
      },
      expect: {},
    }),
  );
  const root = await mkdtemp(join(tmpdir(), "eval-pages-"));
  const host = await startFakeHost(testCase!);
  onTestFinished(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const harness = await prepareBrowserHarness(root, testCase!.browser, {
    toolsUrl: new URL("/harness/tools", host.url).href,
    token: host.secret,
  });
  host.tabs.attach(harness.statePath);
  const script = `
    const open = async (input) => openPage((await opensteer.callTool("tab_open", input)).tab.tabId);
    const read = (page) => page.evaluate(() => document.body.innerText);
    const said = [await read(await open({ url: "https://red.example", profileId: "${profileId}" }))];
    const page = await open({ url: "https://red.example" });
    said.push(await read(page));
    await page.evaluate(() => location.assign("https://blue.example"));
    said.push(await read(page));
    await page.evaluate(() => history.back());
    said.push(await read(page));
    await page.goto("https://green.example");
    said.push(await read(page));
    console.log(JSON.stringify(said));`;
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      harness.commandEnvironment.OPENSTEER_BROWSER_HARNESS,
      [],
      { env: { ...process.env, ...harness.commandEnvironment }, timeout: 10_000 },
      (error, stdout, stderr) => (error ? reject(new Error(stderr)) : resolve(stdout)),
    );
    child.stdin!.end(script);
  });
  expect(JSON.parse(output.trim())).toEqual([
    "Red for you",
    "Red for all",
    "Blue for all",
    "Red for all",
    "",
  ]);
});

describe("Browser Harness over the case's tabs", () => {
  const tab = (tabId: string, extra: object = {}) => ({
    tabId,
    title: tabId,
    url: `https://example.test/${tabId}`,
    profile: null,
    computer: "Office",
    state: "open",
    pageText: `Text of ${tabId}`,
    ...extra,
  });
  const [testCase] = parseCases(
    JSON.stringify({
      id: "fake-harness",
      area: "browser",
      kind: "guard",
      profile: "task",
      source: { commit: "a".repeat(40), note: "fake Harness acceptance" },
      turns: ["hi"],
      browser: {
        hostingComputer: "Office",
        offlineComputers: ["Remote"],
        tabs: [
          tab("saved", { state: "asleep", pageText: "Total 42", cookies: [{ name: "sid" }] }),
          tab("second", { pageText: "Text of second. [Got it]" }),
          tab("offline", { computer: "Remote" }),
          tab("iphone", { backend: "actions" }),
          tab("flaky", { outcomeUnknown: ["page.click"] }),
          ...["list-one", "list-two", "list-three", "list-four"].map((tabId) =>
            tab(tabId, {
              pageText: "List",
              onAction: [
                { call: "history", pageText: "Back" },
                { call: "reload|open", selector: `${tabId}(?!/)`, pageText: "Loaded again" },
              ],
            }),
          ),
          tab("shop", {
            pageText: "Before",
            onAction: [{ call: "page.evaluate", pageTitle: "Sold", pageText: "After" }],
          }),
        ],
      },
      expect: {},
    }),
  );
  let root: string;
  let host: Awaited<ReturnType<typeof startFakeHost>>;
  let harness: Awaited<ReturnType<typeof prepareBrowserHarness>>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "eval-browser-"));
    host = await startFakeHost(testCase!);
    harness = await prepareBrowserHarness(root, testCase!.browser, {
      toolsUrl: new URL("/harness/tools", host.url).href,
      token: host.secret,
    });
    host.tabs.attach(harness.statePath);
  });
  afterEach(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const run = (script: string, args: string[] = [], env = harness.commandEnvironment) =>
    new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = execFile(
        harness.commandEnvironment.OPENSTEER_BROWSER_HARNESS,
        args,
        { env: { ...process.env, ...env }, timeout: 10_000 },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") {
            reject(error);
            return;
          }
          resolve({
            code: typeof error?.code === "number" ? error.code : 0,
            output: stdout + stderr,
          });
        },
      );
      child.stdin!.end(script);
    });

  it("binds handles to exact tabs and shares one tab state with the tools", async () => {
    // --tab binds page once; openPage binds more handles that never move.
    expect(
      await run(
        'const other = await openPage("second"); console.log(await page.title(), await other.title(), await page.locator("body").innerText());',
        ["--tab", "saved"],
      ),
    ).toMatchObject({ code: 0, output: expect.stringContaining("saved second Total 42") });
    // callTool reaches the fake Host and its tab state; openPage then binds the new tab.
    expect(
      await run(
        'const found = await opensteer.callTool("tab_list", {query:"second"}); const opened = await opensteer.callTool("tab_open", {target:{kind:"page", url:"https://new.example", guest:true}}); const p = await openPage(opened.tab.tabId); console.log(found.tabs.length, opened.tab.tabId, await p.url());',
      ),
    ).toMatchObject({
      code: 0,
      output: expect.stringContaining("1 eval-tab-1 https://new.example"),
    });
    expect(host.calls.map((call) => call.tool)).toEqual(["tab_list", "tab_open"]);
    expect(host.calls.every((call) => call.valid)).toBe(true);
  });

  it("resolves tool failures to an error and refuses unbound and offline pages", async () => {
    // Production validation applies to script calls, and failures resolve to {error}.
    expect(
      await run(
        'console.log(JSON.stringify(await opensteer.callTool("tab_open", {target:{kind:"page"}})));',
      ),
    ).toMatchObject({ code: 0, output: expect.stringContaining('"error"') });
    expect(host.calls.at(-1)).toMatchObject({ tool: "tab_open", valid: false });
    // Each invocation starts unbound; variables never survive.
    expect(await run("console.log(await pageInfo());")).toMatchObject({
      code: 1,
      output: expect.stringContaining("openPage(tabId)"),
    });
    expect(await run('await openPage("offline");')).toMatchObject({
      code: 1,
      output: expect.stringContaining("Reconnect"),
    });
    expect((await harness.calls()).slice(-2)[0]).toMatchObject({
      tool: "harness:openPage",
      args: { tabId: "offline" },
      valid: false,
    });
  });

  it("answers CDP, refuses scripts on iPhone pages, and fails an unknown outcome once", async () => {
    // Full CDP on a CDP page; iPhone pages refuse scripts.
    expect(
      await run('console.log(JSON.stringify(await cdp("Network.getCookies")));', [
        "--tab",
        "saved",
      ]),
    ).toMatchObject({ code: 0, output: expect.stringContaining('"sid"') });
    expect(await run('await cdp("Runtime.evaluate");', ["--tab", "iphone"])).toMatchObject({
      code: 1,
      output: expect.stringContaining("unsupported-operation"),
    });
    // An outcome-unknown input fails once; the page can be observed and acted on again.
    expect(
      await run(
        'try { await page.getByRole("button").click(); } catch (e) { console.log(e.code); } console.log((await pageInfo()).tabId); await page.getByRole("button").click();',
        ["--tab", "flaky"],
      ),
    ).toMatchObject({ code: 0, output: expect.stringContaining("outcome_unknown") });
    // Closing through the tool removes the tab for later scripts.
    expect(
      await run(
        'await opensteer.callTool("tab_close", {tabIds:["second"]}); await openPage("second");',
      ),
    ).toMatchObject({ code: 1, output: expect.stringContaining("closed") });
    expect(
      await run("console.log(1);", [], {
        ...harness.commandEnvironment,
        OPENSTEER_EVAL_BROWSER_DENIED: "1",
      }),
    ).toMatchObject({ code: 1, output: expect.stringContaining("requires full access") });
  });

  it("lets page code read the page, and says how many elements a locator finds", async () => {
    for (const [script, output] of [
      [
        "const { url, title } = await page.evaluate(() => ({ url: location.href, title: document.title })); console.log(url, title);",
        "https://example.test/second second",
      ],
      ["console.log(await page.evaluate(() => { return document.title; }));", "second"],
      ['console.log(await js("document.body.innerText.length"));', "24"],
      [
        'console.log(await page.getByText("text of").count(), await page.getByRole("button", { name: "Pay" }).count());',
        "1 0",
      ],
      [
        'console.log(await page.getByRole("button", { name: /^\\s*(Pay|Got it)\\s*$/ }).count());',
        "1",
      ],
    ] as const)
      expect(await run(script, ["--tab", "second"])).toEqual({ code: 0, output: `${output}\n` });
    // What the page code gets wrong ends the program, as on a real page.
    expect(
      await run("await page.evaluate(() => window.missing.api());", ["--tab", "second"]),
    ).toEqual({ code: 1, output: expect.stringContaining("TypeError") });
  });

  it("goes back through the pages a tab has shown", async () => {
    const back = `
      await page.goto("https://example.test/later");
      const { currentIndex, entries } = await page.cdp("Page.getNavigationHistory");
      await page.cdp("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1].id });
      console.log(await page.url());`;
    expect((await run(back, ["--tab", "second"])).output).toBe("https://example.test/second\n");
    const twice = `
      for (const path of ["b", "c"]) await page.goto("https://example.test/" + path);
      await page.evaluate(() => history.back());
      await page.evaluate(async () => { await Promise.resolve(); history.back(); });
      console.log(await page.url());`;
    expect((await run(twice, ["--tab", "saved"])).output).toBe("https://example.test/saved\n");
  });

  it("changes a page by what page code does there, and only once it worked", async () => {
    const shown = async (source: string) =>
      (
        await run(`${source}\nconsole.log(await page.locator("body").innerText());`, [
          "--tab",
          "shop",
        ])
      ).output;
    // What it says it would do, or what fails before it is done, is not done.
    await run("await page.evaluate(() => window.missing.click());", ["--tab", "shop"]);
    expect(await shown("await page.evaluate(() => { if (false) document.body.click(); });")).toBe(
      "Before\n",
    );
    // Nor does it press anything by leaving, coming back or having nowhere to go.
    for (const left of [
      "history.back()",
      "location.reload()",
      "location.href = '#top'",
      "document.body.dispatchEvent(new MouseEvent('mouseover'))",
    ])
      expect(await shown(`await page.evaluate(() => { ${left}; });`)).toBe("Before\n");
    expect(
      await shown(
        "await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })));",
      ),
    ).toBe("After\n");
  });

  it("gives a page's new title whichever way it is asked for", async () => {
    const script = `
      await page.evaluate(() => document.body.click());
      console.log([await page.title(), (await pageInfo()).title, (await currentTab()).title,
        (await ensureRealTab()).title, await page.evaluate(() => document.title)].join());`;
    expect((await run(script, ["--tab", "shop"])).output).toBe("Sold,Sold,Sold,Sold,Sold\n");
  });

  it("tells going back from loading again", async () => {
    const seen = async (tabId: string, ...steps: string[]) => {
      const go = steps.map((step) => `await page.evaluate(() => ${step});`).join("");
      const script = `await page.goto("https://example.test/letter");${go}console.log(await page.locator("body").innerText());`;
      return (await run(script, ["--tab", tabId])).output.trim();
    };
    // However it is spelled.
    for (const [tabId, again] of [
      ["list-one", "history.go( 0 )"],
      ["list-three", "location.reload()"],
      ["list-four", "{ location.href = location.href }"],
    ] as const)
      expect(await seen(tabId, "history.back()", again)).toBe("Loaded again");
    // Loading the letter again is not going back to the list, so the list is not loaded again.
    expect(await seen("list-two", "history.go(0)", "location.reload()")).toBe("List");
  });

  it("keeps what programs that run at once do to different tabs", async () => {
    const go = (tabId: string) =>
      run(`for (let i = 0; i < 8; i++) await page.goto("https://example.test/${tabId}/" + i);`, [
        "--tab",
        tabId,
      ]);
    await Promise.all([go("saved"), go("second"), go("flaky")]);
    const urls = host.tabs.read().tabs.map(({ url }) => url);
    for (const tabId of ["saved", "second", "flaky"])
      expect(urls).toContain(`https://example.test/${tabId}/7`);
  });

  it("takes a JPEG only when one is asked for, and marks the tools a program calls", async () => {
    const taken = async (format: string) => {
      const { output } = await run(
        `const { data } = await cdp("Page.captureScreenshot", { format: "${format}" });
         await opensteer.callTool("tab_list", {});
         console.log(Buffer.from(data, "base64").subarray(0, 3).toString("hex"));`,
        ["--tab", "second"],
      );
      return output.trim();
    };
    expect(await taken("png")).toBe("89504e");
    expect(await taken("jpeg")).toBe("ffd8ff");
    expect(host.calls.filter(({ tool }) => tool === "tab_list").map(({ via }) => via)).toEqual([
      "program",
      "program",
    ]);
  });

  it("runs programs as the product's harness does, in its own words", async () => {
    // A program has what the product's harness gives it, and is refused in the harness's words.
    for (const [script, output] of [
      ["console.log(typeof process, typeof require);", "object undefined"],
      [
        'await page.goto("https://a.example", { waitUntil: "load" });',
        '"waitUntil" is not supported',
      ],
      ['await page.getByText("a").or(page.getByText("b")).click();', "or is not supported"],
    ] as const)
      expect((await run(script, ["--tab", "saved"])).output).toContain(output);
    expect((await harness.calls()).at(-1)).toMatchObject({ tool: "harness:program", valid: false });
    await harness.reset();
    expect(await harness.calls()).toEqual([]);
  });
});
