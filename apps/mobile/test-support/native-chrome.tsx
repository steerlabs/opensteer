import { useRef, type ReactNode } from "react";

/*
 * The native chrome a place's bar is built from, as the DOM tests see it: a
 * glass control is the element inside it, a toolbar button is a button named
 * by its label, and a menu lists its choices as buttons. Animation and gesture
 * modules answer at once, so what a test sees is the end state.
 */

type Children = { readonly children?: ReactNode };

interface MenuChoice {
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly selected?: boolean;
}

export const glass = {
  GlassSurface: (props: Children) => <div>{props.children}</div>,
  useLiquidGlass: () => false,
};

export const toolbar = {
  Toolbar: (props: Children & { readonly testID?: string }) => (
    <div data-testid={props.testID}>{props.children}</div>
  ),
  ToolbarButton: (props: {
    readonly count?: number;
    readonly disabled?: boolean;
    readonly label: string;
    readonly onPress: () => void;
  }) => (
    <button aria-label={props.label} disabled={props.disabled} onClick={props.onPress}>
      {props.count}
    </button>
  ),
  ToolbarCapsule: (props: Children) => <div>{props.children}</div>,
  // As the bar measures it: padding, each control with its gap, and the capsule's least width.
  toolbarRoom: (controls: number) => 2 * 12 + controls * (44 + 8) + 2 * 44,
  ToolbarMenu: (props: {
    readonly label: string;
    readonly sections: readonly (readonly MenuChoice[])[];
    readonly title?: string;
  }) => (
    <div aria-label={props.label} data-menu-title={props.title}>
      {props.sections.flat().map((choice) => (
        <button
          aria-pressed={choice.selected}
          disabled={choice.disabled}
          key={choice.id}
          onClick={choice.onPress}
        >
          {choice.label}
        </button>
      ))}
    </div>
  ),
};

export const gestureHandler = {
  GestureDetector: (props: Children) => <>{props.children}</>,
  usePanGesture: () => ({}),
  usePinchGesture: () => ({}),
  useSimultaneousGestures: () => ({}),
};

export const worklets = {
  scheduleOnRN: <A extends unknown[]>(run: (...args: A) => void, ...args: A) => run(...args),
};

const transition = { delay: () => transition, duration: () => transition };

/** Whether the reader asked the system for less movement, as `useReducedMotion` answers. */
export const motion = { reduced: true };

export const reanimated = {
  default: {
    View: (props: Children & { readonly testID?: string }) => (
      <div data-testid={props.testID}>{props.children}</div>
    ),
  },
  cancelAnimation: () => undefined,
  Easing: { cubic: () => 0, inOut: () => () => 0, out: () => () => 0, quad: () => 0 },
  FadeIn: transition,
  FadeInDown: transition,
  FadeInUp: transition,
  FadeOut: transition,
  LayoutAnimationConfig: (props: Children) => <>{props.children}</>,
  LinearTransition: transition,
  useAnimatedStyle: () => ({}),
  useEvent: () => () => undefined,
  useReducedMotion: () => motion.reduced,
  // One object for a component's life, as Reanimated's is: effects may depend on it.
  useSharedValue: <T,>(value: T) => useRef({ value }).current,
  withRepeat: <T,>(value: T) => value,
  withSpring: <T,>(value: T) => value,
  withTiming: <T,>(value: T) => value,
};
