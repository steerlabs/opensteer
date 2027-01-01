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
    // A dialog can hold focus while a removed button is replaced. Restore within that
    // dialog, never behind it or over a control the person has already moved to.
    const held = now !== document.body && acts(now) ? now : null;
    if (held && !held.matches('[role="dialog"]')) return;
    const target = acts(pressed) && pressed !== document.body ? pressed : fallback();
    if (target && (!held || held.contains(target))) target.focus();
  });
}
