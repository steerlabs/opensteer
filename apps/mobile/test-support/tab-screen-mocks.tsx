import { useImperativeHandle, type ReactNode, type Ref } from "react";

/*
 * DOM stand-ins for the native pieces the tab and app screens draw, for
 * `vi.mock(path, () => import(...))`. They keep labels, disabled states and
 * presses, which is all these journeys read.
 */

type Children = { readonly children?: ReactNode };
type Pressing = Children & {
  readonly accessibilityLabel?: string;
  readonly accessibilityState?: { readonly disabled?: boolean; readonly selected?: boolean };
  readonly disabled?: boolean;
  readonly onLongPress?: () => void;
  readonly onPress?: () => void;
  readonly testID?: string;
};
type Typing = {
  readonly accessibilityLabel?: string;
  readonly onBlur?: () => void;
  readonly onChangeText?: (text: string) => void;
  readonly onFocus?: () => void;
  readonly onSubmitEditing?: () => void;
  readonly placeholder?: string;
  readonly value?: string;
};
type Listing<T> = {
  readonly data: readonly T[];
  readonly keyExtractor: (item: T) => string;
  readonly renderItem: (info: { readonly item: T; readonly index: number }) => ReactNode;
  readonly ListEmptyComponent?: ReactNode;
  readonly ListHeaderComponent?: ReactNode;
  readonly stickyHeaderIndices?: readonly number[];
};

export const reactNative = {
  ActivityIndicator: () => <i role="progressbar" />,
  // The window as a phone at the default text size reports it.
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  // A list, its header first, and which of its children stay put (`data-sticky`).
  FlatList: <T,>(props: Listing<T>) => (
    <div data-list="" data-sticky={props.stickyHeaderIndices?.join(",")}>
      {props.ListHeaderComponent}
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item, index) => (
            <div key={props.keyExtractor(item)}>{props.renderItem({ index, item })}</div>
          ))}
    </div>
  ),
  // A picture, as its presence alone: a journey reads whether a card drew one.
  Image: () => <i data-picture="" />,
  Keyboard: { dismiss: () => undefined },
  KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
  ScrollView: ({ children }: Children) => <div>{children}</div>,
  // A field by its label; Enter submits it, as the keyboard's return key does.
  TextInput: (props: Typing) => (
    <input
      aria-label={props.accessibilityLabel}
      onBlur={props.onBlur}
      onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
      onFocus={props.onFocus}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onSubmitEditing?.();
      }}
      placeholder={props.placeholder}
      value={props.value}
    />
  ),
  Platform: { OS: "ios", Version: "18.0", select: (choices: { ios?: unknown }) => choices.ios },
  Pressable: (props: Pressing) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-selected={props.accessibilityState?.selected}
      data-testid={props.testID}
      disabled={props.disabled}
      onClick={props.onPress}
      // A hold, as a journey can send one.
      onContextMenu={props.onLongPress}
    >
      {typeof props.children === "function" ? null : props.children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: Children) => <div>{children}</div>,
};

const anything = new Proxy({}, { get: () => "#000" });
export const theme = {
  color: anything,
  controlFontScaleLimit: 1.6,
  material: new Proxy({}, { get: () => ({}) }),
  plateFill: "#000",
  type: new Proxy({}, { get: () => ({}) }),
  radius: new Proxy({}, { get: () => 4 }),
  space: new Proxy({}, { get: () => 8 }),
  touchTarget: 44,
};

export const primitives = {
  AppText: ({ children }: Children) => <span>{children}</span>,
  DisplayTitle: ({ children }: Children) => <span>{children}</span>,
  Field: (props: {
    readonly label: string;
    readonly input: {
      readonly value?: string;
      readonly onChangeText?: (text: string) => void;
      readonly onSubmitEditing?: () => void;
    };
  }) => (
    <input
      aria-label={props.label}
      onChange={(event) => props.input.onChangeText?.(event.currentTarget.value)}
      value={props.input.value}
    />
  ),
  Notice: (props: {
    readonly action?: { readonly label: string; readonly onPress: () => void };
    readonly detail: string;
    readonly title: string;
  }) => (
    <div role="alert">
      <strong>{props.title}</strong>
      <span>{props.detail}</span>
      {props.action ? <button onClick={props.action.onPress}>{props.action.label}</button> : null}
    </div>
  ),
  // A dot says its state by colour alone, which a journey reads from the words beside it.
  StatusDot: () => <i data-status-dot="" />,
  SecondaryButton: (props: {
    readonly accessibilityLabel?: string;
    readonly disabled?: boolean;
    readonly label: string;
    readonly onPress: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
};

interface MenuChoice {
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
}
export const composerMenu = {
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly disabledReason?: string | null;
    readonly options: readonly (MenuChoice | readonly MenuChoice[])[];
  }) => (
    <div aria-label={props.accessibilityLabel} data-menu>
      {props.options.flat().map((option) => (
        <button
          disabled={option.disabled === true || (props.disabledReason ?? null) !== null}
          key={option.id}
          onClick={option.onPress}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
};

interface HeldAction {
  readonly attributes?: { readonly disabled?: boolean };
  readonly id?: string;
  readonly subactions?: readonly HeldAction[];
  readonly title: string;
}
const heldChoices = (actions: readonly HeldAction[]): readonly HeldAction[] =>
  actions.flatMap((action) =>
    action.subactions === undefined ? [action] : heldChoices(action.subactions),
  );
/**
 * The menu holding a card opens, as its choices beside the card: named `<title> actions`, each
 * choice a button by its words, those inside a named set included.
 */
export const communityMenu = {
  /** The menus opened without a touch, as Android's are from a card's own hold, by title. */
  shown: [] as string[],
  MenuView: (
    props: Children & {
      readonly actions: readonly HeldAction[];
      readonly onPressAction: (event: { nativeEvent: { event: string } }) => void;
      readonly ref?: Ref<{ show: () => void }>;
      readonly title?: string;
    },
  ) => {
    useImperativeHandle(props.ref, () => ({
      show: () => void communityMenu.shown.push(props.title ?? ""),
    }));
    return (
      <div aria-label={`${props.title ?? ""} actions`} data-menu>
        {props.children}
        {heldChoices(props.actions).map((action) => (
          <button
            disabled={action.attributes?.disabled === true}
            key={action.id ?? action.title}
            onClick={() =>
              props.onPressAction({ nativeEvent: { event: action.id ?? action.title } })
            }
          >
            {action.title}
          </button>
        ))}
      </div>
    );
  },
};

type Line = { readonly text: string } | null;
/** An action's line as words a journey reads, in place of the subtitle it stands in for. */
export const actionLine = {
  ActionLine: (props: { readonly line: { readonly text: string } }) => (
    <p role="status">{props.line.text}</p>
  ),
  RowSubtitle: (props: { readonly line: Line; readonly subtitle: ReactNode }) =>
    props.line === null ? <span>{props.subtitle}</span> : <p role="status">{props.line.text}</p>,
};
/** The gate draws only that it is there; the content behind it waits for it to go. */
export const connectionGate = {
  Gated: (props: Children & { readonly gate: ReactNode }) => props.gate ?? props.children,
};
export const routeGate = {
  ConnectionRouteGate: () => <p data-gate="connection">Connection gate</p>,
};
export const placeholder = {
  PlaceholderRows: () => <p aria-label="Not loaded yet" />,
};

export const keyboardController = {
  KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
};
export const keyboard = {
  useKeyboardVisible: () => false,
};
/** Motion is the end state at once: entering and leaving views are plain views. */
export const reanimated = {
  default: {
    View: ({ children, testID }: Children & { readonly testID?: string }) => (
      <div data-testid={testID}>{children}</div>
    ),
  },
  Easing: { bezier: () => undefined },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: <T,>(value: T) => ({ value }),
  withDelay: <T,>(_delay: number, value: T) => value,
  withSpring: <T,>(value: T) => value,
  withTiming: <T,>(value: T) => value,
};
export const motion = {
  appear: {},
  duration: { enter: 0, exit: 0 },
  enter: {},
  exit: {},
  move: undefined,
};
/** Glass as the plain view it floats in. */
export const glass = {
  GlassSurface: ({ children }: Children) => <div>{children}</div>,
  useLiquidGlass: () => false,
};
/** A picture loaded by expo-image, as its presence alone. */
export const expoImage = { Image: () => <i data-picture="" /> };
/** A tab's mark: a Mac app's by its bundle, anything else by its kind. */
export const placeMark = {
  PlaceMark: (props: { readonly icon: { readonly kind: string; readonly bundleId?: string } }) =>
    props.icon.kind === "app" ? (
      <i data-app-icon={props.icon.bundleId} />
    ) : (
      <i data-mark={props.icon.kind} />
    ),
};

/** Types `text` into the field labelled `label`, as a person does. */
export function typeInto(container: HTMLElement, label: string, text: string): void {
  const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!field) throw new Error(`No field ${label}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
