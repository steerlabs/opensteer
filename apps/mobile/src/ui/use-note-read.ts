import { useCallback, useEffect, useState } from "react";

// Loaded only where a note may show, so no other screen loads it.
const secureStore = () => import("expo-secure-store");

/**
 * Whether a note that is said once was read on this phone, which keeps that in its own key-value
 * store. Null until it is known. Without the store it may be said again; nothing depends on it.
 */
export function useNoteRead(key: string): {
  readonly read: boolean | null;
  readonly mark: () => void;
} {
  const [read, setRead] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    setRead(null);
    void secureStore()
      .then((store) => store.getItemAsync(key))
      .then(
        (text) => active && setRead(text !== null),
        () => active && setRead(false),
      );
    return () => {
      active = false;
    };
  }, [key]);
  const mark = useCallback(() => {
    setRead(true);
    void secureStore()
      .then((store) => store.setItemAsync(key, "1"))
      .catch(() => undefined);
  }, [key]);
  return { read, mark };
}
