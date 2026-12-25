import type { ComponentType, ReactNode } from "react";
import { Platform, type NativeSyntheticEvent, type StyleProp, type ViewStyle } from "react-native";

export type VerticalBarEdge = "none" | "left" | "right";
export type HorizontalSizeClass = "compact" | "regular";

export interface NativeReservedRegion {
  readonly kind: "division" | "occlusion";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeEdgeInsets {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

export interface NativeLayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly hasHinge: boolean;
  readonly horizontalSizeClass: HorizontalSizeClass;
  readonly verticalBarEdge: VerticalBarEdge;
  /**
   * From `verticalBarEdge`'s side of the screen to a 48pt capsule standing in the vertical bar,
   * where UIKit stands its own (iOS 27.1+); absent where there is no vertical bar.
   */
  readonly verticalBarInset?: number | undefined;
  readonly safeArea: NativeEdgeInsets;
  readonly reservedRegions: readonly NativeReservedRegion[];
  readonly bottomBarInset?: number | undefined;
  readonly topBarInsets?: NativeEdgeInsets | undefined;
}

export interface NativePaneBarInsets {
  readonly top: NativeEdgeInsets;
  readonly bottom: number | null;
}

export interface NativePaneBarInsetsViewProps {
  readonly geometry?: string;
  readonly onBarInsetsChange?: (event: NativeSyntheticEvent<NativePaneBarInsets>) => void;
  readonly pointerEvents?: "none" | "box-none" | "auto" | "box-only";
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

export interface NativeLayoutMetricsViewProps {
  readonly onMetricsChange?: (event: NativeSyntheticEvent<NativeLayoutMetrics>) => void;
  readonly pointerEvents?: "none" | "box-none" | "auto" | "box-only";
  readonly style?: StyleProp<ViewStyle>;
}

export interface NativeScrollEdgeViewProps {
  readonly children?: ReactNode;
  readonly enabled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly topEffect?: "automatic" | "soft" | "hard" | "hidden";
}

interface NativeOnlyWindowViewProps {
  readonly children?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

interface ExpoModuleLoader {
  requireNativeView<P>(moduleName: string, viewName?: string): ComponentType<P>;
  requireOptionalNativeModule<T = unknown>(moduleName: string): T | null;
}

function loadNativeView<P>(viewName: string): ComponentType<P> | null {
  // Outside Metro/React Native (e.g. Vitest happy-dom tests), `__DEV__` is absent
  // and minimal `react-native` mocks may omit `Platform`. Bail cleanly first.
  if (typeof (globalThis as { readonly __DEV__?: unknown }).__DEV__ !== "boolean") return null;
  if (Platform.OS !== "ios") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const expo = require("expo") as ExpoModuleLoader;
    if (expo.requireOptionalNativeModule("OpensteerNativeLayout") === null) return null;
    return expo.requireNativeView<P>("OpensteerNativeLayout", viewName);
  } catch {
    return null;
  }
}

export const NativeLayoutMetricsView: ComponentType<NativeLayoutMetricsViewProps> | null =
  loadNativeView<NativeLayoutMetricsViewProps>("LayoutMetrics");

export const NativePaneBarInsetsView: ComponentType<NativePaneBarInsetsViewProps> | null =
  loadNativeView<NativePaneBarInsetsViewProps>("PaneBarInsets");

export const NativeScrollEdgeView: ComponentType<NativeScrollEdgeViewProps> | null =
  loadNativeView<NativeScrollEdgeViewProps>("ScrollEdge");

/**
 * Its children in a window of their own, with every other window of the app hidden. Loaded by the
 * one screen that is such a window, when it opens.
 */
export const loadNativeOnlyWindowView = (): ComponentType<NativeOnlyWindowViewProps> | null =>
  loadNativeView<NativeOnlyWindowViewProps>("OnlyWindow");
