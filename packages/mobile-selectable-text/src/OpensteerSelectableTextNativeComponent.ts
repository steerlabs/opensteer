import { codegenNativeComponent, type CodegenTypes } from "react-native";
import type { ColorValue, ViewProps } from "react-native";

interface TargetedEvent {
  target: CodegenTypes.Int32;
}

interface SelectionChangeEvent extends TargetedEvent {
  start: CodegenTypes.Int32;
  end: CodegenTypes.Int32;
}

type EllipsizeMode = "head" | "middle" | "tail" | "clip";

interface NativeProps extends ViewProps {
  numberOfLines?: CodegenTypes.Int32;
  allowFontScaling?: CodegenTypes.WithDefault<boolean, true>;
  maxFontSizeMultiplier?: CodegenTypes.WithDefault<CodegenTypes.Float, 0>;
  ellipsizeMode?: CodegenTypes.WithDefault<EllipsizeMode, "tail">;
  selectable?: CodegenTypes.WithDefault<boolean, true>;
  selectionColor?: ColorValue;
  onSelectionChange?: CodegenTypes.BubblingEventHandler<SelectionChangeEvent>;
}

export default codegenNativeComponent<NativeProps>("OpensteerSelectableText", {
  excludedPlatforms: ["android"],
});
