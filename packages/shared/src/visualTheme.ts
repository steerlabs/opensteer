/**
 * The theme a visual is written against: T3 Code's CSS variable contract (names and roles),
 * painted with Opensteer's palette. Adapted from T3 Code, MIT, Copyright (c) 2026 T3 Tools Inc.
 * See THIRD_PARTY_NOTICES.md.
 *
 * Values are literal so a page can read one and hand it to a canvas. They restate
 * `apps/web/src/styles/tokens.css` and `apps/mobile/src/theme.ts`; the test beside this file
 * fails when either palette moves without them.
 *
 * As in T3 Code, `--accent` is the brand colour and not a hover surface, and a status colour's
 * `-foreground` is that colour as legible text, not ink for a fill of it.
 */
export const visualTheme = {
  "--background": "#080808",
  "--foreground": "#f5f4f2",
  "--card": "#171717",
  "--card-foreground": "#f5f4f2",
  "--popover": "#1d1d1d",
  "--popover-foreground": "#f5f4f2",
  "--muted": "#1d1d1d",
  "--muted-foreground": "#8e8a86",
  "--secondary": "#242424",
  "--secondary-foreground": "#f5f4f2",
  "--border": "rgba(255, 255, 255, 0.12)",
  "--input": "rgba(255, 255, 255, 0.34)",
  "--ring": "#e6beb0",
  "--primary": "#e6beb0",
  "--primary-foreground": "#1b120e",
  "--accent": "#e6beb0",
  "--accent-foreground": "#1b120e",
  "--accent-surface": "rgba(230, 190, 176, 0.11)",
  "--accent-surface-foreground": "#f1cabe",
  "--destructive": "#e77e76",
  "--destructive-foreground": "#edb3ae",
  "--destructive-surface": "rgba(231, 126, 118, 0.09)",
  "--warning": "#dfb36b",
  "--warning-foreground": "#e9d0a8",
  "--warning-surface": "rgba(223, 179, 107, 0.07)",
  "--success": "#71c6a5",
  "--success-foreground": "#acdbc8",
  "--info": "#84b5e0",
  "--info-foreground": "#b7d1e8",
  "--code-background": "#0d0d0d",
  "--code-foreground": "#cecbc7",
  // Ordered so that neighbouring series stay apart with and without colour vision deficiency.
  "--chart-1": "#e6beb0",
  "--chart-2": "#e77e76",
  "--chart-3": "#84b5e0",
  "--chart-4": "#dfb36b",
  "--chart-5": "#c58af9",
  "--chart-6": "#71c6a5",
  "--radius": "12px",
  "--font-sans":
    '"Inter Variable", Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  "--font-mono": 'ui-monospace, "SF Mono", "Cascadia Code", "Segoe UI Mono", Menlo, monospace',
} as const;
