import {
  Children,
  createContext,
  use,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { View, type ViewInstance } from "react-native";

/**
 * Rows a scrolling list does not carry off: once it has brought them to its head they stand there,
 * and it goes on beneath them. They are drawn in one place at a time, so a screen reader meets each
 * of them once, where it is seen, and nothing has to follow the scroll frame by frame.
 */
interface Staying {
  /** The height they left open in the list while they stand at its head; null while they are in it. */
  readonly away: number | null;
  /** Reads where they are now, after a scroll or a change of layout. */
  readonly settle: () => void;
  readonly slot: RefObject<ViewInstance | null>;
}

export const StayingContext = createContext<Staying | null>(null);

export function useStayInView(
  /** The view that holds the whole list, and scrolls with it. */
  ground: RefObject<ViewInstance | null>,
  offset: RefObject<number>,
  /** How far below the list's own top edge its head is. */
  top: number,
): Staying {
  const slot = useRef<ViewInstance>(null);
  const [away, setAway] = useState<number | null>(null);
  const settle = useCallback(() => {
    const list = ground.current?.getBoundingClientRect();
    const box = slot.current?.getBoundingClientRect();
    // Both move with the scroll, so what is between them is where the rows stand in the list.
    const passed =
      list !== undefined &&
      box !== undefined &&
      box.height > 0 &&
      offset.current > Math.max(0, box.top - list.top - top);
    setAway(passed ? box.height : null);
  }, [ground, offset, top]);
  return useMemo(() => ({ away, settle, slot }), [away, settle]);
}

/**
 * Their place in the list, held open while they stand at its head so the list does not jump. One
 * more or fewer of them takes another room: they are drawn in it again for as long as it takes to
 * measure, out of sight above the list's head.
 */
export function StayInView(props: { readonly children: ReactNode }): ReactNode {
  const { away, settle, slot } = use(StayingContext)!;
  const count = Children.count(props.children);
  const measured = useRef(count);
  if (away === null) measured.current = count;
  const held = away !== null && measured.current === count;
  const measure = (): void => {
    measured.current = count;
    settle();
  };
  return (
    <View onLayout={measure} ref={slot} style={held && { height: away }}>
      {held ? null : props.children}
    </View>
  );
}
