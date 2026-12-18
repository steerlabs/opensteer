import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import type { NativeSyntheticEvent, ViewStyle } from "react-native";
import {
  NativeLayoutMetricsView,
  type NativeEdgeInsets,
  type NativeLayoutMetrics,
} from "../../modules/native-layout/index.js";
import { space } from "../theme.js";

const NativeLayoutContext = createContext<NativeLayoutMetrics | null>(null);
const rootStyle: ViewStyle = { flex: 1 };
const fillStyle: ViewStyle = { bottom: 0, left: 0, position: "absolute", right: 0, top: 0 };

function sameEdgeInsets(
  left: NativeEdgeInsets | undefined,
  right: NativeEdgeInsets | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.top === right.top &&
    left.left === right.left &&
    left.bottom === right.bottom &&
    left.right === right.right
  );
}

export function sameNativeLayoutMetrics(
  left: NativeLayoutMetrics,
  right: NativeLayoutMetrics,
): boolean {
  if (
    left.width !== right.width ||
    left.height !== right.height ||
    left.hasHinge !== right.hasHinge ||
    left.horizontalSizeClass !== right.horizontalSizeClass ||
    left.verticalBarEdge !== right.verticalBarEdge ||
    left.verticalBarInset !== right.verticalBarInset ||
    left.bottomBarInset !== right.bottomBarInset ||
    !sameEdgeInsets(left.topBarInsets, right.topBarInsets) ||
    !sameEdgeInsets(left.safeArea, right.safeArea) ||
    left.reservedRegions.length !== right.reservedRegions.length
  ) {
    return false;
  }
  for (let i = 0; i < left.reservedRegions.length; i++) {
    const a = left.reservedRegions[i]!;
    const b = right.reservedRegions[i]!;
    if (
      a.kind !== b.kind ||
      a.x !== b.x ||
      a.y !== b.y ||
      a.width !== b.width ||
      a.height !== b.height
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Observes native UIKit layout geometry at the app root (vertical bar edge,
 * iOS 27.1+ bottom bar inset for iPhone Duo alignment, hinge capability, and
 * active reserved regions). On Android or tests without the native view,
 * consumers gracefully receive `null` and fall back to safe-area metrics.
 */
export function NativeLayoutProvider(props: { readonly children: ReactNode }): ReactNode {
  const [metrics, setMetrics] = useState<NativeLayoutMetrics | null>(null);
  const handleChange = useCallback((event: NativeSyntheticEvent<NativeLayoutMetrics>) => {
    const next = event.nativeEvent;
    setMetrics((prev) => (prev !== null && sameNativeLayoutMetrics(prev, next) ? prev : next));
  }, []);
  const ViewComponent = ReactNative.View;

  return (
    <NativeLayoutContext value={metrics}>
      <ViewComponent style={rootStyle}>
        {props.children}
        {NativeLayoutMetricsView === null ? null : (
          <NativeLayoutMetricsView
            onMetricsChange={handleChange}
            pointerEvents="none"
            style={fillStyle}
          />
        )}
      </ViewComponent>
    </NativeLayoutContext>
  );
}

export function useNativeLayoutMetrics(): NativeLayoutMetrics | null {
  return useContext(NativeLayoutContext);
}

/**
 * Where UIKit floats a 48pt bottom bar on iOS 27.1+ (e.g., iPhone Duo),
 * or `null` when the OS does not report a native bar inset.
 */
export function useDuoBottomBarInset(): number | null {
  const metrics = useNativeLayoutMetrics();
  const inset = metrics?.bottomBarInset;
  return typeof inset === "number" && Number.isFinite(inset) && inset >= 0 ? inset : null;
}

/**
 * Bottom padding for a floating composer dock: prefers UIKit's exact bar inset
 * when reported on iOS 27.1+ (aligning flush with system controls on iPhone Duo),
 * otherwise clears the safe-area bottom inset with a minimum breathing margin.
 */
export function deriveComposerBottomInset(
  safeBottom: number,
  duoBottomBarInset: number | null,
): number {
  if (duoBottomBarInset !== null && Number.isFinite(duoBottomBarInset)) {
    return Math.max(duoBottomBarInset, space[8]);
  }
  return Math.max(safeBottom, space[8]);
}
