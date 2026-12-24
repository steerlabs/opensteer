const acts = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement && element.isConnected && !element.matches(":disabled");

/**
 * After a change has settled, puts the keyboard back on what was pressed, or on `fallback` where
 * that is gone or no longer acts. Leaves it alone where the person has moved on.
 */
export function restoreFocus(
  pressed: Element | null,
  fallback: () => HTMLElement | null | undefined,
): void {
  requestAnimationFrame(() => {
    const now = document.activeElement;
    if (now !== document.body && acts(now)) return;
    (acts(pressed) && pressed !== document.body ? pressed : fallback())?.focus();
  });
}
