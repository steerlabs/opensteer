import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import {
  appContentHeight,
  appThemeScript,
  prepareAppHtml,
  previewScriptOffset,
} from "./appFrame.js";
import { appBridgeRequestHeader, appBridgeTokenHeader, appSdkBootstrapSnippet } from "./appSdk.js";
it("injects the size and theme bridge before an app's scripts while preserving its doctype", () => {
  const html =
    '<!doctype html><html><head><script src="https://cdn.test/chart.js"></script></head><body></body></html>';
  for (const theme of ["light", "dark"] as const) {
    const document = prepareAppHtml(html, theme);
    expect(document.startsWith("<!doctype html>")).toBe(true);
    expect(document.indexOf("opensteer-app:size")).toBeLessThan(
      document.indexOf("https://cdn.test"),
    );
    expect(document).toContain(appThemeScript(theme));
    expect(document).toContain("ResizeObserver");
    expect(document).toContain("ReactNativeWebView.postMessage");
    expect(document).toContain("e.source!==parent");
  }
});
it("gives every app a thin themed scrollbar in a layer the app's own CSS outranks", () => {
  const document = prepareAppHtml("<p>Hi</p>", "dark");
  const style = /<style data-opensteer-tokens>([\s\S]*?)<\/style>/u.exec(document)?.[1] ?? "";
  // One layer holds every default, so nothing the app writes loses to one.
  expect(style.startsWith("@layer opensteer{")).toBe(true);
  expect(style.endsWith("}")).toBe(true);
  expect(style).toContain('[data-theme="light"]{');
  expect(style.match(/--os-scrollbar:/gu)).toHaveLength(2);
  expect(style).toContain(":root,[data-theme]{scrollbar-color:var(--os-scrollbar) transparent}");
  expect(style).toContain("*{scrollbar-width:thin}");
  // Before the app's own styles, so a later layer of the app's ranks above it.
  expect(document.indexOf("data-opensteer-tokens")).toBeLessThan(document.indexOf("<p>Hi</p>"));
});

it("bounds hostile or very tall height reports while ignoring unrelated messages", () => {
  expect(appContentHeight({ type: "opensteer-app:size", height: 12_345.2 })).toBe(12_346);
  expect(appContentHeight({ type: "opensteer-app:size", height: 1e9 })).toBe(100_000);
  for (const height of [-1, 0, NaN, Infinity, "500"])
    expect(appContentHeight({ type: "opensteer-app:size", height })).toBeNull();
  expect(appContentHeight({ type: "navigate", height: 500 })).toBeNull();
});

it("sends plugin tools through the page RPC with the frame token and operation key", async () => {
  const result = { structuredContent: { status: "pending", requestId: "req_fixture" } };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result }) }));
  const window = { fetch } as {
    fetch: typeof fetch;
    opensteer: {
      tools: {
        call(
          name: string,
          input?: Record<string, unknown>,
          options?: { idempotencyKey?: string; deviceId?: string },
        ): Promise<unknown>;
      };
    };
  };
  runInNewContext(appSdkBootstrapSnippet({ available: true, bridgeToken: "frame-capability" }), {
    window,
    addEventListener() {},
  });
  await expect(
    window.opensteer.tools.call("greet", { name: "Ada" }, { idempotencyKey: "key" }),
  ).resolves.toEqual(result);
  expect(fetch).toHaveBeenCalledWith("/__opensteer/api/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      [appBridgeRequestHeader]: "1",
      [appBridgeTokenHeader]: "frame-capability",
    },
    body: JSON.stringify({
      method: "tools.call",
      params: { name: "greet", input: { name: "Ada" } },
      idempotencyKey: "key",
    }),
  });
  // On several computers it names the one that answers.
  await window.opensteer.tools.call("greet", {}, { deviceId: "dev_studio" });
  expect(fetch).toHaveBeenLastCalledWith(
    "/__opensteer/api/rpc",
    expect.objectContaining({
      body: JSON.stringify({
        method: "tools.call",
        params: { name: "greet", input: {}, deviceId: "dev_studio" },
      }),
    }),
  );
  await expect(window.opensteer.tools.call("greet")).resolves.toEqual(result);
  expect(fetch).toHaveBeenLastCalledWith(
    "/__opensteer/api/rpc",
    expect.objectContaining({
      body: JSON.stringify({ method: "tools.call", params: { name: "greet", input: {} } }),
    }),
  );
});

it.each(["<title>Chart</title><body>Hi", "<body>Hi"])(
  "normalizes HTML fragments into standards-mode documents: %s",
  (html) => {
    expect(prepareAppHtml(html, "dark")).toMatch(/^<!doctype html>/u);
  },
);

it("permits relative app resources and same-prefix navigation without granting a same origin", async () => {
  const { appFrameContentSecurityPolicy, isAppNavigation } = await import("./appFrame.js");
  expect(appFrameContentSecurityPolicy).toContain("connect-src 'self'");
  expect(appFrameContentSecurityPolicy).toContain("script-src 'self' 'unsafe-inline' https:");
  expect(appFrameContentSecurityPolicy).not.toContain("allow-same-origin");
  for (const kind of ["apps", "plugin-pages"]) {
    const prefix = `https://host/v1/${kind}/app_test/dark/token/`;
    expect(isAppNavigation(prefix + "settings", prefix)).toBe(true);
    expect(isAppNavigation(prefix + "#details", prefix)).toBe(true);
    expect(isAppNavigation("https://host/v1/rpc/foo", prefix)).toBe(false);
    expect(isAppNavigation("https://other/v1/apps/app_test/dark/token/", prefix)).toBe(false);
  }
});

it("maps every app to exactly one origin label and rejects other spellings", async () => {
  const { appIdFromHostname, appOriginKey, isAppOriginUrl } = await import("./appFrame.js");
  const appId = "app_0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0ff";
  const key = appOriginKey(appId);
  expect(key).toMatch(/^[a-z2-7]{26}$/u);
  const deployment = "0123456789abcdef0123456789abcdef";
  expect(appIdFromHostname(`${key}-${deployment}.opensteerapp.com`)).toBe(appId);
  expect(appIdFromHostname(`${key}.localhost`)).toBe(appId);
  // The last base32 character carries two unused bits, which must not create a second origin.
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const alias = key.slice(0, -1) + alphabet[alphabet.indexOf(key.at(-1)!) ^ 1];
  expect(appIdFromHostname(`${alias}.localhost`)).toBeNull();
  expect(appIdFromHostname(`connect-${deployment}.opensteerapp.com`)).toBeNull();
  expect(isAppOriginUrl(`https://${key}-${deployment}.opensteerapp.com/?opensteer-ticket=x`)).toBe(
    true,
  );
  expect(isAppOriginUrl(`http://${key}.localhost:4310/`)).toBe(true);
  expect(isAppOriginUrl(`http://${key}.example.com/`)).toBe(false);
});

it("matches a networked Home's app host exactly: its suffix, one canonical key, nothing more", async () => {
  const { appIdFromAppHost, appOriginKey, isAppHostSuffix, isAppOriginUrl, isUnderAppHostSuffix } =
    await import("./appFrame.js");
  const appId = "app_0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0ff";
  const key = appOriginKey(appId);
  const suffix = "cc-1234.home-trial.example.com";
  // Exact suffix and canonical key, with case and one trailing dot read once.
  expect(appIdFromAppHost(`${key}.${suffix}`, suffix)).toBe(appId);
  expect(appIdFromAppHost(`${key}.${suffix}`.toUpperCase(), suffix)).toBe(appId);
  expect(appIdFromAppHost(`${key}.${suffix}.`, suffix)).toBe(appId);
  // HTTPS's default port, as a proxy forwards a Host a client wrote with it.
  expect(appIdFromAppHost(`${key}.${suffix}:443`, suffix)).toBe(appId);
  // A Home whose canonical origin names a port: that port and no other, named.
  expect(appIdFromAppHost(`${key}.${suffix}:8443`, suffix, "8443")).toBe(appId);
  for (const host of [`${key}.${suffix}`, `${key}.${suffix}:443`, `${key}.${suffix}:9443`])
    expect(appIdFromAppHost(host, suffix, "8443")).toBeNull();
  expect(appIdFromAppHost(`${key}.${suffix}:8443`, suffix)).toBeNull();
  expect(isAppOriginUrl(`https://${key}.${suffix}/?opensteer-ticket=x`)).toBe(true);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const alias = key.slice(0, -1) + alphabet[alphabet.indexOf(key.at(-1)!) ^ 1];
  for (const host of [
    // Not the canonical key of one app.
    `${alias}.${suffix}`,
    `${key.slice(1)}.${suffix}`,
    `${key}a.${suffix}`,
    // Another Home's suffix, a parent of this one, or this one's own name.
    `${key}.cc-5678.home-trial.example.com`,
    `${key}.home-trial.example.com`,
    suffix,
    `${key}.${suffix}.evil.test`,
    // Extra labels, on either side.
    `x.${key}.${suffix}`,
    `${key}.x.${suffix}`,
    `${key}-${"a".repeat(32)}.${suffix}`,
    // Malformed authorities: another port, an empty one, userinfo, two dots.
    `${key}.${suffix}:8443`,
    `${key}.${suffix}:`,
    `${key}.${suffix}:443:443`,
    `user@${key}.${suffix}`,
    `${key}.${suffix}..`,
    `.${key}.${suffix}`,
    "",
  ])
    expect(appIdFromAppHost(host, suffix)).toBeNull();
  // Everything under the suffix is the gateway's to answer or refuse; the Home's own name is not.
  expect(isUnderAppHostSuffix(`x.${key}.${suffix}`, suffix)).toBe(true);
  expect(isUnderAppHostSuffix(`${key}.${suffix}:8443`, suffix)).toBe(true);
  expect(isUnderAppHostSuffix(`ANY.${suffix}.`, suffix)).toBe(true);
  expect(isUnderAppHostSuffix(suffix, suffix)).toBe(false);
  expect(isUnderAppHostSuffix(`x${suffix}`, suffix)).toBe(false);
  expect(isUnderAppHostSuffix(`${key}.localhost:4310`, suffix)).toBe(false);
  for (const value of [suffix, "cc-1234.apps.example.net", "a.b"])
    expect(isAppHostSuffix(value)).toBe(true);
  for (const value of [
    "",
    "localhost",
    ".example.com",
    "example.com.",
    "Example.com",
    "https://example.com",
    "example.com:443",
    "*.example.com",
    "-a.example.com",
    "a_b.example.com",
    `${"a".repeat(64)}.example.com`,
    `${"a.".repeat(113)}com`,
    // The machine's rule (deploy/home `valid_hostname`): the last label starts with a letter.
    "127.0.0.1",
    "1.2",
    "apps.example.1com",
  ])
    expect(isAppHostSuffix(value), value).toBe(false);
});

it("keeps same-origin links in a real-origin app and hides the ticket before app code runs", async () => {
  const { isAppNavigation } = await import("./appFrame.js");
  const document = "https://abc.opensteerapp.com/?opensteer-ticket=one-use";
  expect(isAppNavigation("https://abc.opensteerapp.com/settings", document)).toBe(true);
  expect(isAppNavigation("https://other.opensteerapp.com/", document)).toBe(false);
  const html = prepareAppHtml('<head><script src="/app.js"></script></head>', "dark", true);
  expect(html.indexOf("history.replaceState")).toBeLessThan(html.indexOf("/app.js"));
  expect(html.indexOf("'__Host-'+pair")).toBeLessThan(html.indexOf("/app.js"));
  expect(prepareAppHtml("<body>", "dark")).not.toContain("replaceState");
});

it("names only web pages outside the app as departures, wherever the app is served", async () => {
  const { appDeparture } = await import("./appFrame.js");
  for (const kind of ["apps", "plugin-pages"]) {
    const prefix = `https://host/v1/${kind}/app_test/dark/token/`;
    expect(appDeparture("https://www.linkedin.com/in/someone", prefix)).toBe(
      "https://www.linkedin.com/in/someone",
    );
    expect(appDeparture("http://reddit.com/r/x#top", prefix)).toBe("http://reddit.com/r/x#top");
    // The Host's own other pages are not the app's, so they leave it too.
    expect(appDeparture("https://host/v1/rpc/foo", prefix)).toBe("https://host/v1/rpc/foo");
    for (const stays of [prefix + "settings", "settings", prefix + "#details", "#details"])
      expect(appDeparture(stays, prefix)).toBeNull();
    for (const refused of [
      "mailto:a@b.test",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "opensteer-app://view/",
      "https://user:secret@example.com/",
      `https://example.com/${"a".repeat(8200)}`,
      "not a url at all \u0000",
    ])
      expect(appDeparture(refused, prefix)).toBeNull();
  }
  const real = "https://abc.opensteerapp.com/page";
  expect(appDeparture("https://abc.opensteerapp.com/other", real)).toBeNull();
  expect(appDeparture("https://other.opensteerapp.com/", real)).toBe(
    "https://other.opensteerapp.com/",
  );
});

it("reads a bootstrap's request to open a page only as a web address", async () => {
  const { appLinkRequest } = await import("./appFrame.js");
  expect(appLinkRequest({ url: "https://example.com/a" })).toBe("https://example.com/a");
  for (const hostile of [
    null,
    "https://example.com",
    {},
    { url: 42 },
    { url: "javascript:alert(1)" },
    { url: "app://opensteer/settings" },
    { url: "https://u:p@example.com/" },
    { url: `https://example.com/${"a".repeat(8200)}` },
  ])
    expect(appLinkRequest(hostile)).toBeNull();
});

it("reads a bootstrap's press report only as exactly that", async () => {
  const { appPressReport } = await import("./appFrame.js");
  expect(appPressReport({ press: true })).toBe(true);
  for (const other of [null, true, {}, { press: 1 }, { press: "true" }, { url: "https://a.test/" }])
    expect(appPressReport(other)).toBe(false);
});

it("routes an app's departures through its own port, set up before the app's scripts", async () => {
  const { appLinkPortMessage } = await import("./appFrame.js");
  const document = prepareAppHtml(
    "<!doctype html><head><script>window.open('https://x.test')</script></head>",
    "dark",
  );
  expect(document.indexOf("window.open=function")).toBeLessThan(document.indexOf("https://x.test"));
  expect(document.indexOf(appLinkPortMessage)).toBeLessThan(document.indexOf("https://x.test"));
  expect(document.indexOf(appLinkPortMessage)).toBeLessThan(
    document.indexOf("send({type:'opensteer-app:ready'})"),
  );
  // A modifier keeps the browser's own gesture.
  expect(document).toContain("e.metaKey||e.ctrlKey||e.shiftKey||e.altKey");
});

it("runs the bootstrap before anything the app wrote, inside the app's own opening tags", () => {
  const bootstrapAt = (document: string) => document.indexOf('<meta charset="utf-8">');
  const cases: [string, string, string][] = [
    // [html, what must precede the bootstrap, what must follow it]
    [
      '<!-- a template: <head><script>window.first="app"</script> --><html style="--v:1"><head data-x="a>b"><script>window.app=1</script></head></html>',
      '<head data-x="a>b">',
      "window.app=1",
    ],
    [
      '<!doctype html><script>window.first="app"</script><html lang="en"><head></head></html>',
      "<!doctype html>",
      'window.first="app"',
    ],
    [
      '<!doctype html>\n<!-- note -->\n<html lang="en">\n<body><script>window.app=1</script></body></html>',
      '<html lang="en">',
      "window.app=1",
    ],
    ["<p>fragment</p><script>window.app=1</script>", "<!doctype html>", "<p>fragment</p>"],
  ];
  for (const [html, before, after] of cases) {
    const document = prepareAppHtml(html, "dark");
    expect(document.indexOf(before) + before.length).toBeLessThanOrEqual(bootstrapAt(document));
    expect(bootstrapAt(document)).toBeLessThan(document.indexOf(after, bootstrapAt(document) - 1));
    expect(document.lastIndexOf(after)).toBeGreaterThan(bootstrapAt(document));
  }
});

it("injects the bootstrap before untrusted scripts across WHATWG HTML5 comment, doctype, and tag-attribute edge cases", () => {
  const bootstrapAt = (document: string) => document.indexOf('<meta charset="utf-8">');
  const hostilePayloads = [
    // Abrupt empty comments (§13.2.5.43–§13.2.5.44) and bang-closed comments (§13.2.5.50).
    "<!--><script>evil()</script><!--><!doctype html>",
    "<!---><script>evil()</script><!--><html><head>",
    "<!-- foo --!><script>evil()</script><!--><head>",
    "<!doctype html><!--><script>evil()</script><!--><html><head>",
    "<!doctype html><html><!-- x --!><script>evil()</script><!--><head>",
    "<!----><script>evil()</script><!--><head>",
    "<!----!><script>evil()</script><!--><head>",
    "<!-- nested <!--><script>evil()</script><!--><head>",
    "<!-- nested <!--!><script>evil()</script><!--><head>",
    // Bogus comments, processing instructions, and non-ASCII whitespace before tags.
    "<!bogus><script>evil()</script><!doctype html><html><head>",
    '<?xml version="1.0"?><script>evil()</script><!doctype html><html><head>',
    "<!doctype html><!bogus><script>evil()</script><html><head>",
    '<!doctype html><?xml version="1.0"?><script>evil()</script><html><head>',
    "<!doctype html>\u00a0<script>evil()</script><html><head>",
    "<!doctype html><html\u000b><script>evil()</script><html><head>",
    "<!doctype html><header><script>evil()</script></header>",
    // HTML5 DOCTYPE closes on the first `>` even inside quotes (§13.2.5.59).
    '<!doctype "a><script>evil()</script>"><html><head>',
    // Quotes in attribute names or unquoted values do not start quoted strings (§13.2.5.32–§13.2.5.38),
    // and backslashes do not escape double quotes in HTML5.
    '<!doctype html><html a"=x><script>evil()</script>"><head>',
    '<!doctype html><html a=b"c><script>evil()</script>"><head>',
    '<!doctype html><html "a><script>evil()</script>"><head>',
    '<!doctype html><html a="b\\""><script>evil()</script>"><head>',
  ];
  for (const html of hostilePayloads) {
    const document = prepareAppHtml(html, "dark", true);
    const boot = bootstrapAt(document);
    const evil = document.indexOf("<script>evil()</script>");
    expect(boot, html).toBeGreaterThanOrEqual(0);
    expect(evil, html).toBeGreaterThan(boot);
    const links = document.indexOf("opensteer-app:links");
    const replaceState = document.indexOf("history.replaceState");
    expect(links, html).toBeGreaterThanOrEqual(0);
    expect(replaceState, html).toBeGreaterThanOrEqual(0);
    expect(links, html).toBeLessThan(evil);
    expect(replaceState, html).toBeLessThan(evil);
  }

  // Unclosed comments, doctypes, and tags never swallow the bootstrap.
  for (const unclosed of [
    "<!-- unclosed",
    "<!doctype html><!-- unclosed",
    "<!doctype html",
    '<!doctype html><html lang="en"',
    '<!doctype html><html lang="unclosed',
  ]) {
    const document = prepareAppHtml(unclosed, "dark");
    const boot = bootstrapAt(document);
    expect(boot, unclosed).toBeGreaterThanOrEqual(0);
    expect(document.startsWith("<!doctype html>"), unclosed).toBe(true);
    const tail = unclosed.startsWith("<!doctype html>")
      ? unclosed.slice("<!doctype html>".length)
      : unclosed;
    expect(document.indexOf(tail, boot), unclosed).toBeGreaterThan(boot);
  }

  // Valid HTML5 comments, BOM, and tag attributes (including `>` inside quotes and `/` delimiters)
  // are preserved before the bootstrap.
  const validCases: [string, string, string][] = [
    [
      '<!doctype html><html lang="en" data-x="a>b"><head data-y=\'c>d\'><script>app()</script></head></html>',
      "<head data-y='c>d'>",
      "app()",
    ],
    [
      '<!-- leading --><!doctype html><!-- mid --><html/lang="en"><!-- pre-head --><head/data-x="a>b"><script>app()</script></head></html>',
      '<head/data-x="a>b">',
      "app()",
    ],
    [
      '\uFEFF<!doctype html><html lang="en"><head><script>app()</script></head></html>',
      "<head>",
      "app()",
    ],
    [
      "<head data-x=\"a>b\"data-y='c>d'><script>app()</script></head>",
      "<head data-x=\"a>b\"data-y='c>d'>",
      "app()",
    ],
    [
      "<!---!> still comment --!-> <script>not-run</script> --><html itemscope data-a=foo/bar data-b=><head><script>app()</script></head></html>",
      "<head>",
      "app()",
    ],
  ];
  for (const [html, before, after] of validCases) {
    const document = prepareAppHtml(html, "dark");
    const boot = bootstrapAt(document);
    const beforeIndex = document.indexOf(before);
    expect(beforeIndex, html).toBeGreaterThanOrEqual(0);
    expect(beforeIndex + before.length, html).toBeLessThanOrEqual(boot);
    expect(document.indexOf(after, boot), html).toBeGreaterThan(boot);
  }
});

it("validates UI actions including real browser surface tabIds and press-gates navigate", async () => {
  const { appUiActionRequest } = await import("./appSdk.js");
  expect(appUiActionRequest({ action: "navigate", target: { tabId: "target-ABC123" } })).toEqual({
    action: "navigate",
    target: { tabId: "target-ABC123" },
  });
  expect(appUiActionRequest({ action: "navigate", target: { tabId: "   " } })).toBeNull();
  expect(appUiActionRequest({ action: "navigate", target: { tabId: "bad\u0000id" } })).toBeNull();
  expect(appUiActionRequest({ action: "navigate", target: { path: "/settings" } })).toBeNull();
  const doc = prepareAppHtml("<!doctype html><body></body>", "dark", true);
  expect(doc).toContain("navigate:(target)=>uiPressAction({action:'navigate',target})");
  expect(doc).toContain("if(!port||!uiActionsAllowed)return false;");
  expect(doc).toContain("draft:(input)=>uiPressAction({action:'draft-message',...(input||{})})");

  // draft-message supports folder without text and rejects traversal/control chars.
  expect(appUiActionRequest({ action: "draft-message", folder: "taxes-2026//q1/" })).toEqual({
    action: "draft-message",
    text: "",
    folder: "taxes-2026/q1",
  });
  expect(
    appUiActionRequest({ action: "draft-message", folder: "/Users/me/repo", text: "Fix tests" }),
  ).toEqual({
    action: "draft-message",
    text: "Fix tests",
    folder: "/Users/me/repo",
  });
  expect(appUiActionRequest({ action: "draft-message", folder: "../escape" })).toBeNull();
  expect(
    appUiActionRequest({ action: "draft-message", folder: "/Users/me/agent-home/../.ssh" }),
  ).toBeNull();
  expect(
    appUiActionRequest({ action: "draft-message", folder: "C:\\Users\\me\\..\\secret" }),
  ).toBeNull();
  expect(appUiActionRequest({ action: "draft-message", folder: "bad\u0000folder" })).toBeNull();
  expect(
    appUiActionRequest({ action: "draft-message", folder: "/Users/me/\u202e/.ssh" }),
  ).toBeNull();
  expect(appUiActionRequest({ action: "draft-message" })).toBeNull();
});

it("waits for a preview's split prologue and leaves its encoding and head in place", () => {
  const prologue =
    '\xef\xbb\xbf<!-- a > b --><!doctype html><html lang="en"><head title="a > b"><meta charset="utf-8">';
  for (let end = 0; end <= prologue.length; end++)
    expect(previewScriptOffset(prologue.slice(0, end)), String(end)).toBe(-1);
  expect(previewScriptOffset(prologue + "<script>")).toBe(prologue.length);
  expect(previewScriptOffset("<header>")).toBe(0);
});
