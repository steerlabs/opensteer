import { Fragment, useRef, useState, type ReactNode } from "react";

/**
 * `@expo/ui/jetpack-compose` drawn as DOM for happy-dom tests: a view whose
 * modifiers make it clickable is a button, its semantics description is its
 * accessible name, and a closed menu shows only its trigger.
 */
type Modifier =
  | { readonly kind: "click"; readonly handler: () => void; readonly selected?: boolean }
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "weight" }
  | { readonly kind: "other" };

interface ViewProps {
  readonly children?: ReactNode;
  readonly modifiers?: readonly Modifier[];
  readonly onClick?: () => void;
  readonly enabled?: boolean;
}

function view(props: ViewProps): ReactNode {
  return laidOut(undefined, props);
}

/** A view that says which layout it is, so a test can tell a Row from a Column. */
function laidOut(
  layout: string | undefined,
  { children, modifiers, onClick, enabled }: ViewProps,
): ReactNode {
  const clickable = modifiers?.find((modifier) => modifier.kind === "click");
  const click = clickable?.handler ?? onClick ?? null;
  const label = modifiers?.find((modifier) => modifier.kind === "label")?.label;
  return click === null ? (
    <div aria-label={label} data-layout={layout}>
      {children}
    </div>
  ) : (
    <button
      aria-label={label}
      aria-selected={clickable?.selected}
      disabled={enabled === false}
      onClick={(event) => {
        // In Compose the innermost clickable takes the tap; what holds it never hears of it.
        event.stopPropagation();
        click();
      }}
    >
      {children}
    </button>
  );
}
const slot = ({ children }: { readonly children?: ReactNode }) => <Fragment>{children}</Fragment>;

export const compose = {
  Box: view,
  Button: view,
  CircularProgressIndicator: () => null,
  Column: (props: ViewProps) => laidOut("Column", props),
  DropdownMenu: Object.assign(
    ({ children, expanded }: { children?: ReactNode; expanded?: boolean }) => (
      <div data-menu data-expanded={expanded === true}>
        {children}
      </div>
    ),
    { Trigger: slot, Items: slot },
  ),
  DropdownMenuItem: Object.assign(view, { Text: slot, LeadingIcon: slot, TrailingIcon: slot }),
  FilterChip: Object.assign(view, { Label: slot, LeadingIcon: slot }),
  FlowRow: view,
  Host: view,
  HorizontalDivider: () => <hr />,
  IconButton: view,
  LazyColumn: ({ children }: ViewProps) => <div data-scroll-list>{children}</div>,
  ListItem: Object.assign(view, {
    HeadlineContent: slot,
    SupportingContent: slot,
    LeadingContent: slot,
    TrailingContent: slot,
    OverlineContent: slot,
  }),
  ModalBottomSheet: (props: {
    readonly children?: ReactNode;
    readonly skipPartiallyExpanded?: boolean;
  }) => (
    <div data-sheet={props.skipPartiallyExpanded === true ? "whole" : "part-way"}>
      {props.children}
    </div>
  ),
  OutlinedTextField: Object.assign(
    ({
      value,
      onValueChange,
    }: {
      value?: { value: string };
      onValueChange?: (v: string) => void;
    }) => (
      <textarea
        value={value?.value}
        onChange={(event) => onValueChange?.(event.currentTarget.value)}
      />
    ),
    { Label: slot },
  ),
  RadioButton: () => null,
  RNHostView: slot,
  Row: (props: ViewProps) => laidOut("Row", props),
  Switch: ({
    value,
    onCheckedChange,
  }: {
    value: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => <input type="checkbox" checked={value} onChange={() => onCheckedChange?.(!value)} />,
  // A text's own semantics description is its accessible name too, and weight marks layout fill.
  Text: ({
    children,
    modifiers,
  }: {
    readonly children?: ReactNode;
    readonly modifiers?: readonly Modifier[];
  }) => (
    <span
      aria-label={modifiers?.find((modifier) => modifier.kind === "label")?.label}
      data-weight={modifiers?.some((modifier) => modifier.kind === "weight") || undefined}
    >
      {children}
    </span>
  ),
  TextButton: view,
  useNativeState: <T,>(initial: T) => {
    const [, setRenderValue] = useState(initial);
    const liveRef = useRef(initial);
    const handleRef = useRef<{
      readonly value: T;
      get: () => T;
      set: (next: T) => void;
    } | null>(null);
    if (handleRef.current === null) {
      const get = () => liveRef.current;
      const set = (next: T) => {
        liveRef.current = next;
        setRenderValue(next);
      };
      handleRef.current = {
        get value() {
          return get();
        },
        get,
        set,
      };
    }
    return handleRef.current;
  },
};

const other = (): Modifier => ({ kind: "other" });
export const composeModifiers = {
  background: other,
  clickable: (handler: () => void): Modifier => ({ kind: "click", handler }),
  clip: other,
  defaultMinSize: other,
  fillMaxSize: other,
  fillMaxWidth: other,
  imePadding: other,
  padding: other,
  // Its selected state is the row's `aria-selected`, as TalkBack reads Compose's.
  selectable: (selected: boolean, handler: () => void): Modifier => ({
    kind: "click",
    handler,
    selected,
  }),
  selectableGroup: other,
  semantics: ({ contentDescription }: { contentDescription?: string }): Modifier =>
    contentDescription === undefined
      ? { kind: "other" }
      : { kind: "label", label: contentDescription },
  Shapes: { Circle: {} },
  size: other,
  toggleable: (_value: boolean, handler: () => void): Modifier => ({ kind: "click", handler }),
  weight: (): Modifier => ({ kind: "weight" }),
  width: other,
};
