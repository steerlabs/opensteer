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
 * React Native's modal, the only one the app uses. It stands over every screen without taking the
 * focus from the one below, so it is counted here for what must stop under it (`useModalOver`).
 */
export function Modal(props: ModalProps): ReactNode {
  const shown = props.visible !== false;
  useLayoutEffect(() => {
    if (!shown) return;
    count(1);
    return () => count(-1);
  }, [shown]);
  return <NativeModal {...props} />;
}

/** Whether a modal stands over the screens now. */
export function useModalOver(): boolean {
  return useSyncExternalStore(subscribe, isOpen, isOpen);
}
