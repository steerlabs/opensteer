import { useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import { Modal as NativeModal, type ModalProps } from "react-native";

let open = 0;
const listeners = new Set<() => void>();
function count(change: 1 | -1): void {
  open += change;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const isOpen = () => open > 0;

/**
 * Counts what stands over every screen without taking the focus from the one below, for what must
 * stop under it (`useModalOver`).
 */
export function useStandsOver(shown: boolean): void {
  useLayoutEffect(() => {
    if (!shown) return;
    count(1);
    return () => count(-1);
  }, [shown]);
}

/** React Native's modal, the only one the app uses. */
export function Modal(props: ModalProps): ReactNode {
  useStandsOver(props.visible !== false);
  return <NativeModal {...props} />;
}

/** Whether a modal stands over the screens now. */
export function useModalOver(): boolean {
  return useSyncExternalStore(subscribe, isOpen, isOpen);
}
