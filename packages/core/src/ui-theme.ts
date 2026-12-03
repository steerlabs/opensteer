import { z } from "zod";

export const uiThemeMaxFileBytes = 64 * 1024;
export const uiThemeMaxCssChars = 48 * 1024;
export const uiThemeMaxFiles = 64;
export const uiThemeMaxTotalBytes = 512 * 1024;
export const uiThemesDirectoryName = "themes";

export const reservedUiThemeIds: ReadonlySet<string> = new Set([
  "default",
  "stock",
  "system",
  "light",
  "dark",
]);

const uiThemeIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export const UiThemeIdSchema = z
  .string()
  .trim()
  .regex(uiThemeIdPattern, "Theme ID must use lowercase letters, digits, hyphens or underscores")
  .refine((value) => !reservedUiThemeIds.has(value), "Theme ID is reserved");
export type UiThemeId = z.infer<typeof UiThemeIdSchema>;

export const UiThemeSettingSchema = z.union([UiThemeIdSchema, z.literal("default"), z.null()]);
export type UiThemeSetting = z.infer<typeof UiThemeSettingSchema>;

export const UiThemeAppearanceSchema = z.enum(["dark", "light"]);
export type UiThemeAppearance = z.infer<typeof UiThemeAppearanceSchema>;

const hexColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u;

export function normalizeHexColor(value: string): string {
  const lower = value.trim().toLowerCase();
  if (lower.length === 4) {
    const [, r, g, b] = lower;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return lower;
}

export const HexColorSchema = z
  .string()
  .trim()
  .regex(hexColorPattern, "Color must be a hex value such as #1a1b26 or #fff");

export const uiThemeTokenNames = [
  "bg",
  "surface",
  "surface-elevated",
  "surface-raised",
  "surface-hover",
  "surface-code",
  "text",
  "text-soft",
  "muted",
  "muted-dim",
  "ember",
  "ember-bright",
  "ink-on-ember",
  "green",
  "amber",
  "red",
  "blue",
  "line",
  "line-strong",
  "line-hover",
  "bubble-fill",
  "font-sans",
  "font-display",
  "font-mono",
  "radius-xs",
  "radius-sm",
  "radius-md",
  "radius-lg",
] as const;

export const UiThemeTokenNameSchema = z.enum(uiThemeTokenNames);
export type UiThemeTokenName = z.infer<typeof UiThemeTokenNameSchema>;
const allowedUiThemeTokenNames: ReadonlySet<string> = new Set(uiThemeTokenNames);

const forbiddenTokenValuePattern =
  /\/\*|\*\/|[;{}\\"'<>@\r\n\0]|url[ \t\n\r\f]*\(|image(?:-set)?[ \t\n\r\f]*\(|src[ \t\n\r\f]*\(|expression[ \t\n\r\f]*\(/iu;

export function isSafeThemeTokenValue(value: string): boolean {
  if (forbiddenTokenValuePattern.test(value)) return false;
  let parens = 0;
  let brackets = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
    if (ch === "(") parens += 1;
    else if (ch === ")") {
      parens -= 1;
      if (parens < 0) return false;
    } else if (ch === "[") brackets += 1;
    else if (ch === "]") {
      brackets -= 1;
      if (brackets < 0) return false;
    }
  }
  return parens === 0 && brackets === 0;
}

export const UiThemeTokenValueSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    isSafeThemeTokenValue,
    "Token value cannot contain comments, quotes, escapes, blocks, unbalanced brackets or resource functions",
  );

export const UiThemeFileSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(80),
    appearance: UiThemeAppearanceSchema.optional(),
    canvas: HexColorSchema.optional(),
    accent: HexColorSchema.optional(),
    tokens: z.partialRecord(UiThemeTokenNameSchema, UiThemeTokenValueSchema).optional(),
    css: z.string().max(uiThemeMaxCssChars).optional(),
  })
  .refine(
    (value) =>
      value.canvas !== undefined ||
      value.accent !== undefined ||
      (value.tokens !== undefined && Object.keys(value.tokens).length > 0) ||
      Boolean(value.css?.trim()),
    "Theme must set canvas, accent, tokens or css",
  );
export type UiThemeFile = z.infer<typeof UiThemeFileSchema>;

export const UiThemeSummarySchema = z.strictObject({
  id: UiThemeIdSchema,
  name: z.string().trim().min(1).max(80),
  appearance: UiThemeAppearanceSchema,
  hasCss: z.boolean(),
});
export type UiThemeSummary = z.infer<typeof UiThemeSummarySchema>;

export const ActiveUiThemeSchema = z.strictObject({
  id: UiThemeIdSchema,
  name: z.string().trim().min(1).max(80),
  appearance: UiThemeAppearanceSchema,
  canvas: HexColorSchema.optional(),
  accent: HexColorSchema.optional(),
  tokens: z.partialRecord(UiThemeTokenNameSchema, UiThemeTokenValueSchema).optional(),
  css: z.string().max(uiThemeMaxCssChars).optional(),
  revision: z.string().min(1).max(128),
});
export type ActiveUiTheme = z.infer<typeof ActiveUiThemeSchema>;

export const UiThemeErrorSchema = z.strictObject({
  path: z.string().min(1).max(4_096),
  themeId: z.string().min(1).max(128).optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  at: z.string().min(1).max(512).optional(),
  message: z.string().min(1).max(500),
});
export type UiThemeError = z.infer<typeof UiThemeErrorSchema>;

export const UiThemeStateSchema = z.object({
  active: ActiveUiThemeSchema.nullable(),
  available: z.array(UiThemeSummarySchema).max(uiThemeMaxFiles),
  /** Theme revision whose raw `css` block the person explicitly enabled via Settings. */
  approvedCssRevision: z.string().min(1).max(128).nullable().optional(),
  error: UiThemeErrorSchema.strip().optional(),
});
export type UiThemeState = z.infer<typeof UiThemeStateSchema>;

export function uiThemeErrorText(error: UiThemeError): string {
  const where =
    error.line !== undefined
      ? ` line ${error.line}${error.column !== undefined ? `, column ${error.column}` : ""}`
      : error.at
        ? ` at ${error.at}`
        : "";
  return `${error.path}${where}: ${error.message}`;
}

/* ------------------------------------------------------------------------- *
 * CSS remote-fetch sanitizer (fail-closed raw scan: blocks escapes, @import,
 * image(), image-set(), src(), </style, and any url() other than clean data: or #id)
 * ------------------------------------------------------------------------- */

const forbiddenRawCssPattern =
  /\\|<\/style|@import|image(?:-set)?[ \t\n\r\f]*\(|src[ \t\n\r\f]*\(/iu;
const anyUrlCallPattern = /url[ \t\n\r\f]*\(/giu;
const allowedLocalUrlTail =
  /^[ \t\n\r\f]*(?:"(?:data:|#)[^"\\\n\r\f]*"|'(?:data:|#)[^'\\\n\r\f]*'|(?:data:|#)[!#$%&*+,\-./0-9:;<=>?@A-Z[\]^_`a-z{|}~]*)[ \t\n\r\f]*\)/iu;

/**
 * Fail-closed raw check: scans the full CSS text (including inside strings and comments)
 * so identifier-boundary or comment-boundary desync tricks cannot hide a remote fetch.
 */
export function themeCssLoadsRemoteFiles(css: string): boolean {
  if (forbiddenRawCssPattern.test(css)) return true;
  anyUrlCallPattern.lastIndex = 0;
  for (let match = anyUrlCallPattern.exec(css); match; match = anyUrlCallPattern.exec(css)) {
    const tail = css.slice(anyUrlCallPattern.lastIndex);
    if (!allowedLocalUrlTail.test(tail)) return true;
  }
  return false;
}

/** Whether a single CSS declaration or rule candidate can load a remote file. */
export function themeCssValueFetches(value: string): boolean {
  return themeCssLoadsRemoteFiles(value);
}

const cssString = String.raw`"(?:[^"\\\n\r\f])*"|'(?:[^'\\\n\r\f])*'`;
const blockTokens = new RegExp(String.raw`\/\*[\s\S]*?(?:\*\/|$)|${cssString}|[()[\]{};]`, "gu");
const blockClosers: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** Strips any CSS declaration or at-rule rejected by `drop`, tracking CSS strings and brackets. */
export function themeCssWithoutDeclarations(
  css: string,
  drop: (candidate: string) => boolean,
): string {
  let kept = "";
  const open: string[] = [];
  let start = 0;
  const cut = (end: number) => {
    const text = css.slice(start, end);
    const trailing = css.slice(end, end + 1);
    kept += drop(text) ? (trailing === "}" ? "}" : "") : text + trailing;
    start = end + 1;
  };
  blockTokens.lastIndex = 0;
  for (let match = blockTokens.exec(css); match; match = blockTokens.exec(css)) {
    const [token] = match;
    if (token in blockClosers && (token !== "{" || open.length > 0)) {
      open.push(blockClosers[token] ?? "");
    } else if (token === open.at(-1)) {
      open.pop();
    } else if (open.length === 0 && (token === ";" || token === "{" || token === "}")) {
      cut(match.index);
    }
  }
  cut(css.length);
  return kept;
}

/** Client-side defense-in-depth sanitizer removing any remote-fetching CSS declarations/imports. */
export function sanitizeThemeCss(css: string): string {
  if (css.includes("\\") || /<\/style/iu.test(css)) return "";
  const cleaned = themeCssWithoutDeclarations(css, themeCssValueFetches);
  return themeCssLoadsRemoteFiles(cleaned) ? "" : cleaned;
}

/* ------------------------------------------------------------------------- *
 * Stable CSS selector contract (enforced by apps/web/src/styles/theme-css-hooks.test.ts)
 * ------------------------------------------------------------------------- */

export const opensteerThemeCssHooks = [
  { selector: '[data-slot="app-shell"]', styles: "outer workspace shell" },
  { selector: '[data-slot="sidebar"]', styles: "left sidebar container" },
  { selector: '[data-slot="sidebar-task"]', styles: "task row in the sidebar" },
  { selector: '[data-slot="home"]', styles: "home / new task view" },
  { selector: '[data-slot="conversation-header"]', styles: "top task/area header" },
  { selector: '[data-slot="transcript"]', styles: "conversation transcript scroller" },
  { selector: '[data-slot="message-user"]', styles: "user message row" },
  { selector: '[data-slot="message-assistant"]', styles: "assistant message row" },
  { selector: '[data-slot="user-bubble"]', styles: "user message bubble" },
  { selector: '[data-slot="composer"]', styles: "message composer container" },
  { selector: '[data-slot="composer-input"]', styles: "composer text editor" },
  { selector: '[data-slot="settings"]', styles: "settings view" },
  { selector: '[data-slot="dialog"]', styles: "modal dialog" },
  { selector: '[data-slot="popover"]', styles: "popover / menu surface" },
  { selector: '[data-slot="toast"]', styles: "toast notification" },
] as const;

/* ------------------------------------------------------------------------- *
 * Palette derivation (turns minimal canvas + accent hex into a full token set)
 * ------------------------------------------------------------------------- */

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function parseHexRgb(hex: string): Rgb {
  const normalized = normalizeHexColor(hex);
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  };
}

function toHexRgb({ r, g, b }: Rgb): string {
  const clamp = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function mixRgb(a: Rgb, b: Rgb, weightB: number): Rgb {
  const w = Math.max(0, Math.min(1, weightB));
  return {
    r: a.r * (1 - w) + b.r * w,
    g: a.g * (1 - w) + b.g * w,
    b: a.b * (1 - w) + b.b * w,
  };
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

const pureWhite: Rgb = { r: 255, g: 255, b: 255 };
const pureBlack: Rgb = { r: 0, g: 0, b: 0 };

export interface DerivedUiThemeTokens {
  readonly appearance: UiThemeAppearance;
  readonly rootTokens: Readonly<Record<string, string>>;
  readonly appFrameTokens: Readonly<Record<string, string>>;
}

export function deriveUiThemeTokens(
  theme: Pick<ActiveUiTheme, "appearance" | "canvas" | "accent" | "tokens">,
): DerivedUiThemeTokens {
  const light = theme.appearance === "light";
  const safeCanvas =
    theme.canvas !== undefined && HexColorSchema.safeParse(theme.canvas).success
      ? normalizeHexColor(theme.canvas)
      : undefined;
  const safeAccent =
    theme.accent !== undefined && HexColorSchema.safeParse(theme.accent).success
      ? normalizeHexColor(theme.accent)
      : undefined;
  const canvasHex = safeCanvas ?? (light ? "#faf8f7" : "#080808");
  const accentHex = safeAccent ?? (light ? "#c25642" : "#e6beb0");
  const canvas = parseHexRgb(canvasHex);
  const accent = parseHexRgb(accentHex);

  const root: Record<string, string> = {};
  const needBasePalette = light || safeCanvas !== undefined;
  if (needBasePalette) {
    const towardText = light ? mixRgb(pureBlack, canvas, 0.08) : mixRgb(pureWhite, canvas, 0.05);
    const stepUp = light ? pureWhite : pureWhite;
    const stepDown = light ? mixRgb(pureBlack, canvas, 0.15) : pureBlack;
    root["bg"] = canvasHex;
    root["surface"] = toHexRgb(
      light ? mixRgb(canvas, stepUp, 0.55) : mixRgb(canvas, stepUp, 0.045),
    );
    root["surface-elevated"] = toHexRgb(
      light ? mixRgb(canvas, stepUp, 0.82) : mixRgb(canvas, stepUp, 0.08),
    );
    root["surface-raised"] = toHexRgb(
      light ? mixRgb(canvas, stepDown, 0.055) : mixRgb(canvas, stepUp, 0.115),
    );
    root["surface-hover"] = toHexRgb(
      light ? mixRgb(canvas, stepDown, 0.09) : mixRgb(canvas, stepUp, 0.15),
    );
    root["surface-code"] = toHexRgb(
      light ? mixRgb(canvas, stepDown, 0.04) : mixRgb(canvas, stepDown, 0.35),
    );
    root["text"] = toHexRgb(towardText);
    root["text-soft"] = toHexRgb(mixRgb(towardText, canvas, light ? 0.22 : 0.18));
    root["muted"] = toHexRgb(mixRgb(towardText, canvas, light ? 0.44 : 0.42));
    root["muted-dim"] = toHexRgb(mixRgb(towardText, canvas, light ? 0.52 : 0.48));
    root["light"] = light ? "0 0 0" : "255 255 255";
    root["line"] = light ? "rgb(0 0 0 / 9%)" : "rgb(255 255 255 / 7%)";
    root["line-strong"] = light ? "rgb(0 0 0 / 15%)" : "rgb(255 255 255 / 12%)";
    root["line-hover"] = light ? "rgb(0 0 0 / 22%)" : "rgb(255 255 255 / 18%)";
    root["scrim"] = light ? "rgb(0 0 0 / 28%)" : "rgb(0 0 0 / 58%)";
    root["scrim-strong"] = light ? "rgb(0 0 0 / 45%)" : "rgb(0 0 0 / 72%)";
    root["scrim-light"] = light ? "rgb(0 0 0 / 14%)" : "rgb(0 0 0 / 32%)";
    root["fill-sheet"] = toHexRgb(
      light ? mixRgb(canvas, stepUp, 0.42) : mixRgb(canvas, stepUp, 0.025),
    );
    root["bubble-fill"] = root["surface-hover"];
    if (light) {
      root["green"] = "#1f845a";
      root["amber"] = "#a36a13";
      root["red"] = "#c9372c";
      root["blue"] = "#1d7afc";
      root["sheen"] = "linear-gradient(rgb(255 255 255 / 60%), rgb(255 255 255 / 0%))";
      root["edge-plate"] = "inset 0 1px 0 rgb(255 255 255 / 65%)";
      root["lift-float"] = "0 12px 32px -16px rgb(0 0 0 / 22%)";
    }
  }

  if (safeAccent !== undefined || light) {
    const accentLuminance = relativeLuminance(accent);
    root["ember"] = accentHex;
    root["ember-bright"] = toHexRgb(
      light ? mixRgb(accent, pureBlack, 0.1) : mixRgb(accent, pureWhite, 0.14),
    );
    root["ink-on-ember"] =
      accentLuminance > 0.36
        ? toHexRgb(mixRgb(pureBlack, accent, 0.14))
        : toHexRgb(mixRgb(pureWhite, accent, 0.06));
  }

  if (theme.tokens) {
    for (const [token, value] of Object.entries(theme.tokens)) {
      if (
        allowedUiThemeTokenNames.has(token) &&
        value !== undefined &&
        isSafeThemeTokenValue(value)
      ) {
        root[token] = value;
      }
    }
  }

  const appBg = root["bg"] ?? (light ? "#f7f8fa" : "#0d0e11");
  const appSurface = root["surface"] ?? (light ? "#ffffff" : "#15171c");
  const appSurface2 = root["surface-elevated"] ?? (light ? "#eef1f6" : "#1d2027");
  const appBorder = root["line-strong"] ?? (light ? "rgba(15,23,42,.12)" : "rgba(255,255,255,.1)");
  const appText = root["text"] ?? (light ? "#111827" : "#f2f4f8");
  const appMuted = root["muted"] ?? (light ? "#5b6476" : "#9aa1b2");
  const appAccent = root["ember"] ?? (light ? "#2563eb" : "#4f8cff");
  const appAccentFg = root["ink-on-ember"] ?? "#ffffff";

  return {
    appearance: theme.appearance,
    rootTokens: root,
    appFrameTokens: {
      "--os-bg": appBg,
      "--os-surface": appSurface,
      "--os-surface-2": appSurface2,
      "--os-border": appBorder,
      "--os-text": appText,
      "--os-text-muted": appMuted,
      "--os-accent": appAccent,
      "--os-accent-fg": appAccentFg,
    },
  };
}

/** Compiles an active theme into one sanitized stylesheet text block for `:root` + optional CSS. */
export function buildUiThemeStylesheet(
  theme: Pick<ActiveUiTheme, "appearance" | "canvas" | "accent" | "tokens" | "css">,
  options?: { readonly includeCss?: boolean },
): string {
  const derived = deriveUiThemeTokens(theme);
  const declarations = [
    `color-scheme: ${derived.appearance};`,
    ...Object.entries(derived.rootTokens).map(([name, value]) => `--${name}: ${value};`),
  ];
  const rootRule = `:root {\n  ${declarations.join("\n  ")}\n}`;
  const safeRootRule = themeCssLoadsRemoteFiles(rootRule) ? "" : rootRule;
  const includeCss = options?.includeCss !== false;
  const sanitizedCss = includeCss && theme.css ? sanitizeThemeCss(theme.css).trim() : "";
  if (!sanitizedCss) return safeRootRule;
  const combined = safeRootRule ? `${safeRootRule}\n\n${sanitizedCss}` : sanitizedCss;
  // Final fail-closed check on the concatenated stylesheet so token/CSS boundaries can never desync.
  return themeCssLoadsRemoteFiles(combined) ? safeRootRule : combined;
}
