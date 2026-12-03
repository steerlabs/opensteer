import { describe, expect, it } from "vitest";
import {
  AgentHomeSettingsSchema,
  RelativeThreadFolderSchema,
  ThreadFolderSchema,
  UiThemeFileSchema,
  UiThemeIdSchema,
  activeUiThemeIdFrom,
  buildUiThemeStylesheet,
  deriveUiThemeTokens,
  isAbsoluteThreadFolder,
  normalizeThreadFolder,
  sanitizeThemeCss,
  taskTitleInstructionsFrom,
  themeCssLoadsRemoteFiles,
} from "./index.js";

describe("UI theme schemas, sanitizer and palette derivation", () => {
  it("validates theme IDs and rejects reserved IDs", () => {
    expect(UiThemeIdSchema.safeParse("pink-pastel_1").success).toBe(true);
    for (const bad of ["default", "stock", "system", "light", "dark", "Pink", "../evil", ""]) {
      expect(UiThemeIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("derives readable light and dark palettes from minimal canvas + accent", () => {
    const pinkLight = deriveUiThemeTokens({
      appearance: "light",
      canvas: "#fff0f6",
      accent: "#e64980",
    });
    expect(pinkLight.rootTokens["bg"]).toBe("#fff0f6");
    expect(pinkLight.rootTokens["ember"]).toBe("#e64980");
    expect(pinkLight.rootTokens["light"]).toBe("0 0 0");
    expect(pinkLight.appFrameTokens["--os-bg"]).toBe("#fff0f6");
    expect(pinkLight.appFrameTokens["--os-accent"]).toBe("#e64980");

    const darkTheme = deriveUiThemeTokens({
      appearance: "dark",
      canvas: "#1a1020",
      accent: "#f472b6",
    });
    expect(darkTheme.rootTokens["light"]).toBe("255 255 255");
    expect(darkTheme.rootTokens["ink-on-ember"]).toMatch(/^#[0-9a-f]{6}$/u);
  });

  it("rejects empty themes and unsafe token values", () => {
    expect(UiThemeFileSchema.safeParse({ name: "Empty" }).success).toBe(false);
    for (const badToken of [
      "#fff; } body { background: url(https://evil.example)",
      "/*",
      "*/",
      '"#fff"',
      "'#fff'",
      "rgb(1, 2, 3",
      "rgb(1, 2, 3))",
      "foo[bar",
      "url(https://evil.example)",
      'image("//evil.example/a.png")',
      "\\75rl(x)",
    ]) {
      expect(
        UiThemeFileSchema.safeParse({ name: "Inject", tokens: { bg: badToken } }).success,
        badToken,
      ).toBe(false);
    }
  });

  it("blocks remote CSS fetches including @import, image-set(), src(), CSS escapes, and parser-desync PoCs", () => {
    expect(themeCssLoadsRemoteFiles('@import url("https://evil.example/x.css");')).toBe(true);
    expect(themeCssLoadsRemoteFiles("body { background: url(https://evil.example/a.png); }")).toBe(
      true,
    );
    expect(
      themeCssLoadsRemoteFiles('body { background: image-set("https://evil.example/a.png" 1x); }'),
    ).toBe(true);
    expect(themeCssLoadsRemoteFiles('body { background: image("//evil.example/a.png"); }')).toBe(
      true,
    );
    expect(
      themeCssLoadsRemoteFiles("body { background: url(\u00A0data:/../../../api/x?y=1); }"),
    ).toBe(true);
    expect(themeCssLoadsRemoteFiles("body { background: url(\ufeffdata:image/png,abc); }")).toBe(
      true,
    );
    expect(
      themeCssLoadsRemoteFiles('body { background: src("https://evil.example/a.png"); }'),
    ).toBe(true);
    expect(
      themeCssLoadsRemoteFiles("body { background: \\75 rl(https://evil.example/a.png); }"),
    ).toBe(true);
    expect(themeCssLoadsRemoteFiles("body { color: red; } </style><script>alert(1)</script>")).toBe(
      true,
    );

    // Adversarial PoC 1: fake `#url(` identifier attempting to flip string quote parity.
    const fakeUrlDesync = 'a{--a:#url(#x ") " );background:url(https://evil.example/a);--b:" "}';
    expect(themeCssLoadsRemoteFiles(fakeUrlDesync)).toBe(true);
    expect(sanitizeThemeCss(fakeUrlDesync)).not.toContain("evil.example");
    expect(themeCssLoadsRemoteFiles(sanitizeThemeCss(fakeUrlDesync))).toBe(false);

    // Adversarial PoC 2: token opening a comment concatenated before CSS attempting to close it.
    const commentBridgeSheet = buildUiThemeStylesheet({
      appearance: "light",
      canvas: "#fff0f6",
      accent: "#e64980",
      tokens: { bg: "/*" },
      css: '" */ } a{background:url(https://evil.example/c)} /* "',
    });
    expect(commentBridgeSheet).not.toContain("evil.example");
    expect(commentBridgeSheet).not.toContain("/*");

    // Defense-in-depth: unknown token keys and invalid hex colors are ignored by stylesheet builder.
    const untrustedSheet = buildUiThemeStylesheet(
      {
        appearance: "light",
        canvas: "#fff; } body { display: none" as unknown as string,
        tokens: { "bg: #000; } body { color: red": "#fff" } as Record<string, string>,
      },
      { includeCss: false },
    );
    expect(untrustedSheet).not.toContain("display: none");
    expect(untrustedSheet).not.toContain("color: red");

    // Local data: and #id URLs stay allowed.
    expect(
      themeCssLoadsRemoteFiles(
        '[data-slot="sidebar"] { background: url("data:image/svg+xml,%3Csvg/%3E"); clip-path: url(#clip); }',
      ),
    ).toBe(false);
    // Raw scan fails closed on remote url() even inside string literals.
    expect(
      themeCssLoadsRemoteFiles('[data-slot="sidebar"]::before { content: "url(https://ok)"; }'),
    ).toBe(true);

    const sanitized = sanitizeThemeCss(
      '@import "https://evil.example/x.css"; [data-slot="sidebar"] { color: hotpink; background: url(https://evil.example/p.png); border-radius: 12px; }',
    );
    expect(sanitized).not.toContain("evil.example");
    expect(sanitized).toContain("color: hotpink");
    expect(sanitized).toContain("border-radius: 12px");

    const sheetWithoutCss = buildUiThemeStylesheet(
      {
        appearance: "light",
        canvas: "#fff0f6",
        accent: "#e64980",
        css: '[data-slot="sidebar"] { border-color: pink; }',
      },
      { includeCss: false },
    );
    expect(sheetWithoutCss).toContain("color-scheme: light;");
    expect(sheetWithoutCss).toContain("--bg: #fff0f6;");
    expect(sheetWithoutCss).not.toContain("border-color: pink");

    const sheet = buildUiThemeStylesheet({
      appearance: "light",
      canvas: "#fff0f6",
      accent: "#e64980",
      css: '[data-slot="sidebar"] { background: url(https://evil.example/x); border-color: pink; }',
    });
    expect(sheet).toContain("color-scheme: light;");
    expect(sheet).toContain("border-color: pink");
    expect(sheet).not.toContain("evil.example");
  });

  it("parses AgentHomeSettings taskTitleInstructions and theme helpers", () => {
    const parsed = AgentHomeSettingsSchema.parse({
      taskTitleInstructions: "  Start with one emoji, max 4 words.  ",
      theme: "pink",
    });
    expect(taskTitleInstructionsFrom(parsed)).toBe("Start with one emoji, max 4 words.");
    expect(activeUiThemeIdFrom(parsed)).toBe("pink");

    expect(activeUiThemeIdFrom(AgentHomeSettingsSchema.parse({ theme: "default" }))).toBeNull();
    expect(activeUiThemeIdFrom(AgentHomeSettingsSchema.parse({ theme: null }))).toBeNull();
    expect(
      taskTitleInstructionsFrom(AgentHomeSettingsSchema.parse({ taskTitleInstructions: "   " })),
    ).toBeUndefined();
  });
});

describe("ThreadFolderSchema and normalization", () => {
  it("normalizes relative subfolders and rejects traversal or control chars", () => {
    expect(normalizeThreadFolder("  taxes-2026//receipts/ ")).toBe("taxes-2026/receipts");
    expect(isAbsoluteThreadFolder("taxes-2026")).toBe(false);
    expect(isAbsoluteThreadFolder("/Users/tim/Developer/app")).toBe(true);
    expect(isAbsoluteThreadFolder("C:\\Users\\tim\\app")).toBe(true);

    expect(ThreadFolderSchema.safeParse("taxes-2026").success).toBe(true);
    expect(ThreadFolderSchema.safeParse("/Users/tim/Developer/app").success).toBe(true);
    expect(RelativeThreadFolderSchema.safeParse("taxes-2026/q1").success).toBe(true);
    expect(RelativeThreadFolderSchema.safeParse("/Users/tim/Developer/app").success).toBe(false);

    for (const bad of [
      "",
      "   ",
      ".",
      "..",
      "a/../b",
      "/Users/me/agent-home/../.ssh",
      "/Users/me/./repo",
      "C:\\Users\\me\\..\\secret",
      "bad\0path",
      "bad\npath",
      "/Users/me/\u202e/.ssh",
    ]) {
      expect(ThreadFolderSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});
