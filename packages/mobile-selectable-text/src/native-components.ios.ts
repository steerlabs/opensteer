import OpensteerSelectableTextNativeComponent from "./OpensteerSelectableTextNativeComponent";
import OpensteerSelectableTextRunNativeComponent from "./OpensteerSelectableTextRunNativeComponent";

export interface NativeSelectableTextComponents {
  readonly Host: typeof OpensteerSelectableTextNativeComponent;
  readonly Run: typeof OpensteerSelectableTextRunNativeComponent;
}

const nativeComponents: NativeSelectableTextComponents = {
  Host: OpensteerSelectableTextNativeComponent,
  Run: OpensteerSelectableTextRunNativeComponent,
};

export function getNativeSelectableTextComponents(): NativeSelectableTextComponents {
  return nativeComponents;
}
