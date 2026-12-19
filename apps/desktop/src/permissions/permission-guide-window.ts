import type {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Rectangle,
  Screen,
  SystemPreferences,
  WebContents,
  WebPreferences,
} from "electron";
import { desktopPanelOptions } from "../app/auxiliary-window.js";
import { configureDesktopWindowNavigation } from "../app/electron-window.js";
import { DesktopAppOriginPolicy } from "../app/navigation-policy.js";
import { dropTarget, guidePosition, within, type SystemSettingsView } from "./system-settings.js";

const guideUrl = "app://opensteer/permission-guide";
/**
 * The page's own numbers (`.permission-guide`, desktop.css): the card and its shadow's room, the
 * middle of its icon from the window's corner, and the icon as it is shown being dragged. The
 * height is the page's to say.
 */
export const permissionGuideWidth = 276;
const iconAt = { x: 138, y: 103 };
const draggedIcon = 96;
const initialHeight = 328;
/** A drag has no end to hear of; by then it has ended or been given up. */
const dragRestMs = 8_000;

export interface PermissionGuideWindowOptions {
  /** The window went away by itself, which ends the guide as closing it does. */
  readonly onClosed: () => void;
  /** System Settings to the front, on the page it is on. */
  readonly returnToSettings: () => void;
  readonly screen: Pick<
    Screen,
    "getCursorScreenPoint" | "getDisplayMatching" | "getPrimaryDisplay"
  >;
  readonly systemPreferences: Pick<
    SystemPreferences,
    "subscribeWorkspaceNotification" | "unsubscribeWorkspaceNotification"
  >;
  readonly webPreferences: WebPreferences;
  readonly windowFactory: (options: BrowserWindowConstructorOptions) => BrowserWindow;
}

/**
 * The one small window the guide is drawn in. It stays beside System Settings as that moves,
 * wherever the person puts it, steps out of sight while they are in another app, and never takes
 * the keyboard from what they are in. The page owns everything it shows.
 *
 * While the step is to drag the icon there, a second window shows that move between the two.
 * Nothing can be done to it: every click and every drag goes through to what is under it.
 */
export class PermissionGuideWindow {
  readonly #options: PermissionGuideWindowOptions;
  #window: BrowserWindow | null = null;
  #loaded = false;
  #height = initialHeight;
  /** Null where it can't be followed, undefined until this window has been told either. */
  #view: SystemSettingsView | null | undefined;
  /** Where it was last put, to tell the person's own move from ours. */
  #placed: { readonly x: number; readonly y: number } | null = null;
  /** How far from System Settings' corner the person moved it, once they have. */
  #moved: { readonly x: number; readonly y: number } | null = null;
  #drag: BrowserWindow | null = null;
  #dragWanted = false;
  /** Which way the move runs, as the page's address says it. */
  #dragWay: string | null = null;
  #dragLoaded = false;
  #dragRest: ReturnType<typeof setTimeout> | undefined;
  #activations: number | null = null;

  constructor(options: PermissionGuideWindowOptions) {
    this.#options = options;
  }

  async open(): Promise<void> {
    if (this.#window && !this.#window.isDestroyed()) return;
    const window = this.#options.windowFactory({
      ...this.#panel({ height: this.#height, width: permissionGuideWidth }),
      // The first click does what it lands on, whichever app is in front.
      acceptFirstMouse: true,
      title: "Turn on permissions",
    });
    this.#window = window;
    this.#loaded = false;
    this.#view = undefined;
    this.#moved = null;
    this.#placed = null;
    overEverything(window);
    this.#activations ??= this.#options.systemPreferences.subscribeWorkspaceNotification(
      "NSWorkspaceDidActivateApplicationNotification",
      (_event, userInfo) => {
        const activated = userInfo?.NSWorkspaceApplicationKey;
        // As AppKit describes an app: `<NSRunningApplication: 0x… (its.bundle.id - its pid) …>`.
        if (String(activated ?? "").includes(` - ${process.pid})`)) this.#activated();
      },
    );
    window.on("moved", () => this.#movedByPerson(window));
    // A page that died draws nothing, yet its transparent window would still float over the list.
    window.webContents.once("render-process-gone", () => {
      if (!window.isDestroyed()) window.destroy();
    });
    window.once("closed", () => {
      if (this.#window !== window) return;
      this.close();
      this.#options.onClosed();
    });
    try {
      await window.loadURL(guideUrl);
    } catch (error) {
      if (this.#window !== window) return;
      this.close();
      throw new Error("The guide could not load the bundled application.", { cause: error });
    }
    this.#loaded = true;
  }

  /** Whether a page is one of the guide's own, which its calls are for alone. */
  shows(contents: WebContents): boolean {
    return [this.#window, this.#drag].some(
      (window) => window && !window.isDestroyed() && window.webContents === contents,
    );
  }

  /** Beside System Settings as it stands; `drag` while the step is to drag the icon there. */
  follow(view: SystemSettingsView | null, drag = false): void {
    this.#view = view;
    this.#dragWanted = drag;
    this.#place();
  }

  /** The page is this tall now; the window grows or shrinks to it from the top. */
  fit(height: number): void {
    if (height === this.#height) return;
    this.#height = height;
    this.#place();
  }

  /** The person has the icon in hand, so nothing shows them how. */
  dragged(): void {
    clearTimeout(this.#dragRest);
    this.#dragRest = setTimeout(() => {
      this.#dragRest = undefined;
      this.#place();
    }, dragRestMs);
    this.#drag?.hide();
  }

  close(): void {
    const windows = [this.#window, this.#drag];
    if (this.#activations !== null)
      this.#options.systemPreferences.unsubscribeWorkspaceNotification(this.#activations);
    this.#activations = null;
    this.#window = null;
    this.#drag = null;
    this.#dragWay = null;
    this.#dragWanted = false;
    clearTimeout(this.#dragRest);
    this.#dragRest = undefined;
    for (const window of windows) if (window && !window.isDestroyed()) window.destroy();
  }

  #panel(size: { readonly height: number; readonly width: number }) {
    return {
      ...desktopPanelOptions("darwin"),
      ...size,
      alwaysOnTop: true,
      focusable: false,
      hasShadow: false,
      maximizable: false,
      minimizable: false,
      resizable: false,
      transparent: true,
      webPreferences: this.#options.webPreferences,
    } satisfies BrowserWindowConstructorOptions;
  }

  /**
   * Electron's panels still bring the app to the front when clicked, and the password typed next
   * would go to whichever of its windows has the keyboard. Come by any other way, it stays. Its own
   * `did-become-active` says nothing of such a click before macOS 27.
   */
  #activated(): void {
    const window = this.#window;
    if (!window || window.isDestroyed() || !window.isVisible() || !this.#view?.window) return;
    const at = this.#options.screen.getCursorScreenPoint();
    const { height, width, x, y } = window.getBounds();
    if (at.x >= x && at.x < x + width && at.y >= y && at.y < y + height)
      this.#options.returnToSettings();
  }

  #place(): void {
    const window = this.#window;
    if (!window || window.isDestroyed() || !this.#loaded) return;
    const view = this.#view;
    if (view === undefined) return;
    if (view && (view.away || !view.window)) {
      if (window.isVisible()) window.hide();
      this.#drag?.hide();
      return;
    }
    const size = { height: this.#height, width: permissionGuideWidth };
    const at = this.#position(view, size);
    this.#placed = at;
    moveTo(window, { ...at, ...size });
    if (!window.isVisible()) window.showInactive();
    this.#placeDrag(view, at);
  }

  #placeDrag(view: SystemSettingsView | null, guide: { readonly x: number; readonly y: number }) {
    const settings = view?.window;
    if (!this.#dragWanted || !settings || view.sheets.length > 0 || this.#dragRest) {
      this.#drag?.hide();
      return;
    }
    const from = { x: guide.x + iconAt.x, y: guide.y + iconAt.y };
    const to = dropTarget({ picker: view.picker, window: settings });
    const way = `${to.x < from.x ? "left" : "right"}-${to.y < from.y ? "up" : "down"}`;
    const bounds = {
      height: Math.round(Math.abs(to.y - from.y) + draggedIcon),
      width: Math.round(Math.abs(to.x - from.x) + draggedIcon),
      x: Math.round(Math.min(from.x, to.x) - draggedIcon / 2),
      y: Math.round(Math.min(from.y, to.y) - draggedIcon / 2),
    };
    const window = (this.#drag ??= this.#openDrag(bounds));
    if (window.isDestroyed()) return;
    moveTo(window, bounds);
    if (way === this.#dragWay) {
      if (this.#dragLoaded && !window.isVisible()) window.showInactive();
      return;
    }
    this.#dragWay = way;
    this.#dragLoaded = false;
    window.hide();
    // It only illustrates what the guide says, so a page that fails to load is left out.
    void window.loadURL(`${guideUrl}/drag#${way}`).then(
      () => {
        if (this.#drag !== window || this.#dragWay !== way) return;
        this.#dragLoaded = true;
        this.#place();
      },
      () => undefined,
    );
  }

  #openDrag(bounds: Rectangle): BrowserWindow {
    const window = this.#options.windowFactory({
      ...this.#panel(bounds),
      title: "Drag into the list",
    });
    window.setIgnoreMouseEvents(true);
    overEverything(window);
    window.webContents.once("render-process-gone", () => {
      if (!window.isDestroyed()) window.destroy();
    });
    window.once("closed", () => {
      if (this.#drag !== window) return;
      this.#drag = null;
      this.#dragWay = null;
      this.#dragLoaded = false;
    });
    return window;
  }

  #position(
    view: SystemSettingsView | null,
    size: { readonly height: number; readonly width: number },
  ) {
    const settings = view?.window;
    if (!settings) {
      const { workArea } = this.#options.screen.getPrimaryDisplay();
      return within(
        {
          x: workArea.x + workArea.width - size.width,
          y: workArea.y + (workArea.height - size.height) / 2,
        },
        size,
        workArea,
      );
    }
    const { workArea } = this.#options.screen.getDisplayMatching(settings);
    return this.#moved
      ? within({ x: settings.x + this.#moved.x, y: settings.y + this.#moved.y }, size, workArea)
      : guidePosition({ picker: view.picker, window: settings }, size, workArea);
  }

  #movedByPerson(window: BrowserWindow): void {
    const settings = this.#view?.window;
    if (window !== this.#window || !settings) return;
    const { x, y } = window.getBounds();
    if (this.#placed && Math.abs(x - this.#placed.x) < 2 && Math.abs(y - this.#placed.y) < 2)
      return;
    this.#moved = { x: x - settings.x, y: y - settings.y };
    this.#placed = { x, y };
    this.#placeDrag(this.#view ?? null, this.#placed);
  }
}

/**
 * System Settings may be in front of a full-screen window, on any Space, and the window it opens to
 * pick an app in floats over every other.
 */
function overEverything(window: BrowserWindow): void {
  configureDesktopWindowNavigation(window.webContents, new DesktopAppOriginPolicy());
  window.setAlwaysOnTop(true, "status");
  window.setVisibleOnAllWorkspaces(true, {
    skipTransformProcessType: true,
    visibleOnFullScreen: true,
  });
}

function moveTo(window: BrowserWindow, to: Rectangle): void {
  const at = window.getBounds();
  if (at.x !== to.x || at.y !== to.y || at.height !== to.height || at.width !== to.width)
    window.setBounds(to);
}
