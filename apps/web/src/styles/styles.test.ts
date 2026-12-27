import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/**
 * A custom property that resolves to nothing makes its whole declaration
 * invalid, so a mistyped or deleted token silently drops a background, a rim
 * or a size. Every `var()` without a fallback must name a property that some
 * stylesheet declares or that the components set at runtime (`style` objects
 * and `setProperty`). Where a declaration applies is a question of the DOM,
 * which this cannot see; it catches the names that exist nowhere.
 */
test("web CSS only references custom properties that exist", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).map((file) => ({
    path: relative(root, join(root, file)),
    text:
      file.endsWith(".css") || /\.tsx?$/.test(file) ? readFileSync(join(root, file), "utf8") : "",
  }));
  const stylesheets = sources
    .filter(({ path }) => path.endsWith(".css"))
    .map(({ path, text }) => ({ path, css: text.replace(/\/\*[\s\S]*?\*\//g, "") }));

  const declared = new Set([
    ...stylesheets.flatMap(({ css }) => [...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])),
    ...sources
      .filter(({ path }) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
      .flatMap(({ text }) => [...text.matchAll(/["'`](--[\w-]+)["'`]/g)].map((m) => m[1])),
  ]);

  const missing = stylesheets.flatMap(({ path, css }) =>
    [...css.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)]
      .filter(([, name, fallback]) => fallback === undefined && !declared.has(name))
      .map(([, name]) => `${path}: ${name}`),
  );

  expect([...new Set(missing)].sort()).toEqual([]);
});

/**
 * A control or a list whose classes no stylesheet knows is drawn as the browser's own: a white
 * field, bullets, a link that looks like plain words. A rule deleted while a screen still used it
 * and a class that never had one both shipped that way.
 */
test("no control or list is left to the browser's own look by a class no stylesheet knows", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const known = new Set(
    files
      .filter((file) => file.endsWith(".css"))
      .flatMap((file) =>
        [
          ...read(file)
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .matchAll(/\.([a-z][\w-]*)/gi),
        ].map(([, name]) => name),
      ),
  );
  const controls =
    /<(?:button|details|input|ol|select|summary|textarea|ul)\b(?:[^<>]|=>)*?\sclassName="([^"]+)"/g;
  const unstyled = files
    .filter((file) => file.endsWith(".tsx") && !file.includes(".test"))
    .flatMap((file) =>
      [...read(file).matchAll(controls)]
        .filter(([, names]) => !names!.split(/\s+/).some((name) => known.has(name)))
        .map(([, names]) => `${file}: ${names}`),
    );
  expect(unstyled).toEqual([]);
});

test("wrapped conversation matches keep their height in the scrolling results list", () => {
  const css = readFileSync(fileURLToPath(new URL("thread.css", import.meta.url)), "utf8");
  const row = /\.thread-find__result \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(row).toMatch(/flex-shrink:\s*0/u);
});

/**
 * A Messaging account's sentences (its paused note, what its connection reports) are read
 * whole: the rule for its rows never cuts a line short.
 */
test("a Messaging account row never cuts its sentences", () => {
  const css = readFileSync(fileURLToPath(new URL("settings.css", import.meta.url)), "utf8");
  const rule = /\.settings-messaging-row \.card__row-detail \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(rule).not.toBe("");
  expect(rule).not.toMatch(/text-overflow:\s*ellipsis/);
  expect(rule).not.toMatch(/white-space:\s*nowrap/);
  expect(rule).toMatch(/white-space:\s*normal/);
  // `anywhere` lets a row shrink to its narrowest part and split an address inside a word.
  expect(rule).not.toMatch(/overflow-wrap:\s*anywhere/);
});

/** The link code's sentence is never squeezed beside its controls on a narrow screen. */
test("the code that links me keeps its sentence's measure and puts its controls under it", () => {
  const css = readFileSync(fileURLToPath(new URL("settings.css", import.meta.url)), "utf8");
  expect(css).toMatch(/\.card__row\.messaging-me \{[^}]*flex-wrap:\s*wrap/u);
  expect(css).toMatch(/\.messaging-me > \.card__row-body \{[^}]*flex:\s*1 1 18rem/u);
});

test("Linux setup wraps actions and long key material inside narrow Settings cards", () => {
  const css = readFileSync(fileURLToPath(new URL("settings.css", import.meta.url)), "utf8");
  expect(css).toMatch(/\.card__row\.linux-workspace-action[^{}]*\{[^}]*flex-wrap:\s*wrap/u);
  expect(css).toMatch(/\.linux-workspace-action > \.card__row-body \{[^}]*flex:\s*1 1 18rem/u);
  expect(css).toMatch(/\.linux-workspace-key \.form-actions \{[^}]*flex-wrap:\s*wrap/u);
  expect(css).toMatch(/\.linux-workspace-fingerprint[^{}]*\{[^}]*overflow-wrap:\s*anywhere/u);
});

/** Where a person adds or links an account, its name is never cut with an ellipsis. */
test("a Messaging account's name is drawn whole", () => {
  const css = readFileSync(fileURLToPath(new URL("settings.css", import.meta.url)), "utf8");
  const rule = /\.settings-messaging-row \.card__row-title > a \{([^}]*)\}/u.exec(css)?.[1] ?? "";
  expect(rule).not.toBe("");
  expect(rule).not.toMatch(/ellipsis|nowrap/u);
  const address = readFileSync(fileURLToPath(new URL("address.css", import.meta.url)), "utf8");
  expect(address).not.toMatch(/text-overflow:\s*ellipsis/u);
});

/**
 * Line-density shelf pieces keep their title and host on one horizontal row and
 * clip inside the piece, never stacking vertically or bleeding over the close button.
 */
test("a line-mode shelf piece stays on one horizontal row and clips its text", () => {
  const css = readFileSync(fileURLToPath(new URL("composer-shelf.css", import.meta.url)), "utf8");
  const baseText = /(?:^|\n)\.shelf-piece__text \{([^}]*)\}/u.exec(css)?.[1] ?? "";
  const lineText = /\.shelf-piece--line \.shelf-piece__text \{([^}]*)\}/u.exec(css)?.[1] ?? "";
  expect(baseText).toMatch(/overflow:\s*hidden/u);
  expect(lineText).toMatch(/flex-direction:\s*row/u);
});

test("pane and split resize styles lock cursor and disable pointer-events across shell containers", () => {
  const shell = readFileSync(fileURLToPath(new URL("shell.css", import.meta.url)), "utf8");
  const workspace = readFileSync(fileURLToPath(new URL("workspace.css", import.meta.url)), "utf8");
  expect(shell).toMatch(/\.is-resizing-pane\s*\{[^}]*cursor:\s*col-resize\s*!important/u);
  expect(shell).toMatch(
    /\.is-resizing-pane\s+:is\(\.sidebar,\s*\.app-shell__main,\s*iframe,\s*webview\)\s*\{[^}]*pointer-events:\s*none/u,
  );
  expect(workspace).toMatch(/\.is-resizing-split\s*\{[^}]*cursor:\s*row-resize\s*!important/u);
  expect(workspace).toMatch(
    /\.is-resizing-split\s+:is\(\.sidebar__header,\s*\.sidebar__footer,\s*\.side-section,\s*\.app-shell__main,\s*iframe,\s*webview\)\s*\{[^}]*pointer-events:\s*none\s*!important/u,
  );
});

/**
 * A connected agent's mark draws itself whole at the size its caller names (`AgentMark`): only its
 * own rules style it, so no row, bar or header resizes it, and a new place that shows it never
 * inherits another place's size (a Settings row's 34px tile once spilled out of a 26px tab mark).
 */
test("an agent's mark is styled by its own rules alone, at every size it comes in", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const rules = readdirSync(root)
    .filter((file) => file.endsWith(".css"))
    .flatMap((file) => {
      const css = readFileSync(join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selectors, body]) =>
        selectors!.split(",").map((selector) => ({ selector: selector.trim(), body: body! })),
      );
    })
    .filter(({ selector }) => /\.agent-mark\b/u.test(selector));
  const foreign = rules
    .map(({ selector }) => selector)
    .filter((selector) => !/^\.agent-mark(?:--\d+)?(?: > \.provider-logo)?$/u.test(selector));
  expect(foreign).toEqual([]);
  for (const size of [16, 20, 36, 44]) {
    const body = rules.find(({ selector }) => selector === `.agent-mark--${size}`)?.body ?? "";
    expect(body).toMatch(new RegExp(`(?:^|;)\\s*width:\\s*${size}px`, "u"));
    expect(body).toMatch(new RegExp(`(?:^|;)\\s*height:\\s*${size}px`, "u"));
  }
});

/** What a company rules out has a look of its own, and never changes the look of anything else. */
test("only a button a company turned off looks off, and only its list cuts a long line", () => {
  const css = (file: string) =>
    readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8").replace(
      /\/\*[\s\S]*?\*\//gu,
      "",
    );
  const selectors = [...css("plugins.css").matchAll(/([^{}]+)\{/gu)]
    .flatMap(([, selector]) => selector!.split(","))
    .map((selector) => selector.trim())
    .filter((selector) => selector.includes(".plugins-link-row"));
  // A link to an account waits for the plugin's consent, and looks as it always did meanwhile.
  expect(selectors).toContain(".plugins-link-row:hover");
  expect(selectors.filter((selector) => selector.includes("disabled"))).toEqual([]);
  const list = /\n\.ai-group__accounts \{([^}]*)\}/u.exec(css("views.css"))?.[1];
  expect(list).toContain("display: grid");
  expect(list).not.toContain("grid-template-columns");
});

test("copy sign-in pickers truncate long names with ellipsis", () => {
  const settings = readFileSync(fileURLToPath(new URL("settings.css", import.meta.url)), "utf8");
  const valueRule =
    /\.browser-profile-settings__copy-select-value\s*\{([^}]*)\}/u.exec(settings)?.[1] ?? "";
  expect(valueRule).toMatch(/overflow:\s*hidden/u);
  expect(valueRule).toMatch(/text-overflow:\s*ellipsis/u);
  expect(valueRule).toMatch(/white-space:\s*nowrap/u);
});

test("the workspace, Settings and dialogs inherit one system palette", () => {
  const tokens = readFileSync(fileURLToPath(new URL("tokens.css", import.meta.url)), "utf8");
  const light = /@media \(prefers-color-scheme: light\)\s*\{\s*:root\s*\{([^}]*)\}/u.exec(
    tokens,
  )?.[1];
  expect(light).toContain("color-scheme: light");
  expect(light).toContain("--bg: #f8f7f5");
  expect(light).toContain("--text: #24211f");
  expect(tokens).toContain("color-scheme: dark");
  const html = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8");
  expect(html).toContain('name="color-scheme" content="light dark"');
});

test("Chrome extension popup shared-sites list never overflows horizontally", () => {
  const popupCss = readFileSync(
    fileURLToPath(new URL("../../../browser-extension/src/popup.css", import.meta.url)),
    "utf8",
  );
  const listRule = /\.sites__list\s*\{([^}]*)\}/u.exec(popupCss)?.[1] ?? "";
  expect(listRule).toMatch(/overflow-x:\s*hidden/u);
  const actionRule = /\.site__action\s*\{([^}]*)\}/u.exec(popupCss)?.[1] ?? "";
  expect(actionRule).not.toMatch(/margin-right:\s*-/u);
});
