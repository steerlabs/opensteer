import * as RN from "react-native";
import type OpensteerSelectableTextNativeComponent from "./OpensteerSelectableTextNativeComponent";
import type OpensteerSelectableTextRunNativeComponent from "./OpensteerSelectableTextRunNativeComponent";

export interface NativeSelectableTextComponents {
  readonly Host: typeof OpensteerSelectableTextNativeComponent;
  readonly Run: typeof OpensteerSelectableTextRunNativeComponent;
}

const cache = new WeakMap<object, NativeSelectableTextComponents>();

/**
 * Fallback resolver used outside React Native iOS/Android bundles (e.g. Node/Vitest).
 * On iOS, Metro resolves `native-components.ios.ts`, which statically imports the
 * `*NativeComponent.ts` files so Babel compiles their Fabric view configs.
 */
export function getNativeSelectableTextComponents(): NativeSelectableTextComponents | null {
  try {
    const codegen = RN.codegenNativeComponent;
    if (typeof codegen !== "function") return null;
    const cached = cache.get(codegen);
    if (cached !== undefined) return cached;
    const components: NativeSelectableTextComponents = {
      Host: codegen("OpensteerSelectableText", {
        excludedPlatforms: ["android"],
      }) as typeof OpensteerSelectableTextNativeComponent,
      Run: codegen("OpensteerSelectableTextRun", {
        excludedPlatforms: ["android"],
      }) as typeof OpensteerSelectableTextRunNativeComponent,
    };
    cache.set(codegen, components);
    return components;
  } catch {
    return null;
  }
}
