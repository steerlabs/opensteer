import { BaseWindow, type WebContentsView } from "electron";
import type { DesktopWindowRect } from "@opensteer/protocol/desktop";

/**
 * Hosts the active browser page's `WebContentsView` inside a frameless child
 * `BaseWindow` matched to the exact pane bounds on macOS and Windows.
 *
 * Keeping the page view at `(0, 0)` inside a child window of exact size
 * `(width, height)` guarantees `window.outerWidth === window.innerWidth` and
 * `window.outerHeight === window.innerHeight` (eliminating the split-pane
 * outer/inner window dimension gap while preserving Opensteer's embedded pane
 * layout, rounded corners, and background-focus safety).
 */
export class PageStage {
  readonly window: BaseWindow;
  readonly #parent: BaseWindow;
  readonly #isGroupFocused: () => boolean;
  readonly #onOrdered: () => void;
  readonly #dispose: (() => void)[] = [];
  #bounds: DesktopWindowRect | null = null;
  #front = false;
  #appliedBounds: DesktopWindowRect | null = null;
  #visible = false;
  /** Whether the shown stage is attached as its parent's child window. */
  #attached = false;

  constructor(
    parent: BaseWindow,
    callbacks: {
      isGroupFocused: () => boolean;
      onFocusChange: (focused: boolean) => void;
      onOrdered: () => void;
    },
  ) {
    this.#parent = parent;
    this.#isGroupFocused = callbacks.isGroupFocused;
    this.#onOrdered = callbacks.onOrdered;
    this.window = new BaseWindow({
      parent,
      transparent: true,
      frame: false,
      focusable: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      thickFrame: false,
      hasShadow: false,
      show: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      backgroundColor: "#00000000",
    });
    const onFocus = () => callbacks.onFocusChange(true);
    const onBlur = () => callbacks.onFocusChange(false);
    this.window.on("focus", onFocus);
    this.window.on("blur", onBlur);
    this.#dispose.push(() => {
      if (!this.window.isDestroyed()) {
        this.window.off("focus", onFocus);
        this.window.off("blur", onBlur);
      }
    });
    const events: NodeJS.EventEmitter = parent;
    for (const event of [
      "move",
      "resize",
      "show",
      "hide",
      "minimize",
      "restore",
      "focus",
      "enter-full-screen",
      "leave-full-screen",
    ] as const) {
      const sync = () => this.#sync();
      events.on(event, sync);
      this.#dispose.push(() => {
        events.off(event, sync);
      });
    }
  }

  isFocused(): boolean {
    return !this.window.isDestroyed() && this.window.isFocused();
  }

  isVisible(): boolean {
    return this.#visible;
  }

  focus(): void {
    if (!this.window.isDestroyed() && this.#visible) this.window.focus();
  }

  orderViews(views: readonly WebContentsView[]): void {
    if (this.window.isDestroyed() || views.length === 0) return;
    const existing = this.window.contentView.children.slice(-views.length);
    if (views.some((view, index) => existing[index] !== view)) {
      for (const view of views) this.window.contentView.addChildView(view);
    }
  }

  update(bounds: DesktopWindowRect | null, front: boolean): void {
    this.#bounds = bounds;
    this.#front = front;
    this.#sync();
  }

  sync(): void {
    this.#sync();
  }

  close(): void {
    for (const dispose of this.#dispose.splice(0)) dispose();
    if (!this.window.isDestroyed()) this.window.destroy();
  }

  #sync(): void {
    if (this.window.isDestroyed() || this.#parent.isDestroyed()) return;
    const bounds = this.#bounds;
    const visible = !!(
      bounds &&
      this.#front &&
      this.#parent.isVisible() &&
      !this.#parent.isMinimized()
    );
    if (!visible || !bounds) {
      if (this.#visible) this.window.hide();
      this.#visible = false;
      this.#attached = false;
      return;
    }
    const origin = this.#parent.getContentBounds();
    const target = {
      x: origin.x + bounds.x,
      y: origin.y + bounds.y,
      width: bounds.width,
      height: bounds.height,
    };
    const previous = this.#appliedBounds;
    if (
      !previous ||
      previous.x !== target.x ||
      previous.y !== target.y ||
      previous.width !== target.width ||
      previous.height !== target.height
    ) {
      this.window.setBounds(target);
      this.#appliedBounds = target;
    }
    // AppKit orders a child window's whole group front on showInactive(), which
    // would raise a background Opensteer window above the user's active app.
    // Until the window group is focused, order the stage just above the parent.
    if (process.platform !== "darwin" || this.#isGroupFocused()) {
      if (!this.#attached) {
        this.window.showInactive();
        this.#onOrdered();
      }
      this.#attached = true;
    } else if (!this.#visible) {
      this.window.moveAbove(this.#parent.getMediaSourceId());
      this.#onOrdered();
    }
    this.#visible = true;
  }
}
