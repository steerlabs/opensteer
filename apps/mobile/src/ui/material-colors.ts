import { color } from "../theme.js";

/**
 * Material 3's colour roles in Opensteer's dark ground and ember accent, for every Compose host
 * Android draws: Settings, and the menus anchored over any screen. Material takes #RRGGBBAA only,
 * so the theme's washes and lines are written out here.
 */
export const opensteerMaterialColors = {
  primary: color.ember,
  onPrimary: color.inkOnEmber,
  // The theme's ember wash, ember line and control lines.
  primaryContainer: "#E6BEB01C",
  onPrimaryContainer: color.emberBright,
  secondaryContainer: "#E6BEB038",
  onSecondaryContainer: color.text,
  background: color.background,
  onBackground: color.text,
  surface: color.background,
  onSurface: color.text,
  surfaceVariant: color.surfaceRaised,
  onSurfaceVariant: color.muted,
  surfaceContainer: color.surfaceElevated,
  surfaceContainerLow: color.surface,
  surfaceContainerHigh: color.surfaceRaised,
  surfaceContainerHighest: color.surfacePressed,
  error: color.red,
  outline: "#FFFFFF57",
  outlineVariant: "#FFFFFF1F",
} as const;
