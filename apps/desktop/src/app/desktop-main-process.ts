export interface DesktopWindowHandle {
  destroy(): void;
  focus(): void;
  hide(): void;
  isDestroyed(): boolean;
  show(): void;
}

export interface DesktopWindowFactory {
  /**
   * Creates the one app window. Closing destroys it so the renderer and GPU
   * surfaces are reclaimed while Electron main keeps notifications, menu bar,
   * local Home, and browser resting hosts alive.
   */
  create(
    onClosed: () => void,
    options: { readonly show: boolean },
  ): { readonly window: DesktopWindowHandle; readonly loaded: Promise<void> };
}

export interface DesktopMainServices {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export class DesktopMainProcess {
  readonly #onWindowClosed: () => void;
  readonly #onServiceError: (error: Error) => void;
  readonly #services: DesktopMainServices;
  readonly #windows: DesktopWindowFactory;
  #started = false;
  #stopPromise: Promise<void> | undefined;
  #serviceStartPromise: Promise<void> | undefined;
  #window: DesktopWindowHandle | null = null;
  #windowHidden = false;
  #windowLoaded: Promise<void> | undefined;

  constructor(options: {
    readonly onServiceError?: (error: Error) => void;
    readonly onWindowClosed?: () => void;
    readonly services: DesktopMainServices;
    readonly windows: DesktopWindowFactory;
  }) {
    this.#onServiceError = options.onServiceError ?? (() => undefined);
    this.#onWindowClosed = options.onWindowClosed ?? (() => undefined);
    this.#services = options.services;
    this.#windows = options.windows;
  }

  async start(options: { readonly openWindow?: boolean } = {}): Promise<void> {
    if (this.#started || this.#stopPromise)
      throw new Error("Desktop main process already started.");
    this.#started = true;
    // A background launch (such as at login or after a silent update) skips
    // creating a hidden renderer window; main-process notification streams keep
    // alerts arriving until the person activates the app.
    if (options.openWindow !== false) {
      try {
        await this.#openWindow({ show: true });
      } catch (error) {
        this.#started = false;
        throw error;
      }
    }
    if (!this.#started || this.#stopPromise) return;
    let starting: Promise<void>;
    try {
      starting = this.#services.start();
    } catch (error) {
      this.#reportServiceError(error);
      return;
    }
    this.#serviceStartPromise = starting;
    void starting
      .catch((error: unknown) => this.#reportServiceError(error))
      .finally(() => {
        if (this.#serviceStartPromise === starting) this.#serviceStartPromise = undefined;
      });
  }

  /** Warm the signed-in renderer without covering what the person is picking. */
  async prepareWindow(): Promise<void> {
    if (!this.#started || this.#stopPromise || this.#windowHidden) return;
    await this.#openWindow({ show: false });
  }

  async activate(): Promise<void> {
    if (!this.#started || this.#stopPromise || this.#windowHidden) return;
    const loaded = this.#openWindow({ show: true });
    this.focus();
    await loaded;
  }

  focus(): void {
    const window = this.#window;
    if (!window || window.isDestroyed() || this.#windowHidden) return;
    window.show();
    window.focus();
  }

  /** One-way, as shutdown is: a window still loading stays hidden, and nothing reshows it. */
  hideWindow(): void {
    this.#windowHidden = true;
    const window = this.#window;
    if (window && !window.isDestroyed()) window.hide();
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop();
    const stopping = this.#stopPromise;
    void stopping.catch(() => {
      if (this.#stopPromise === stopping) this.#stopPromise = undefined;
    });
    return this.#stopPromise;
  }

  async #stop(): Promise<void> {
    await this.#serviceStartPromise?.catch(() => undefined);
    await this.#services.stop();
    this.#started = false;
    const window = this.#window;
    this.#window = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  #reportServiceError(error: unknown): void {
    try {
      this.#onServiceError(
        error instanceof Error ? error : new Error("Optional local desktop services failed."),
      );
    } catch {
      // Diagnostics cannot take down the trusted Desktop shell.
    }
  }

  #openWindow(options: { readonly show: boolean }): Promise<void> {
    const existing = this.#window;
    if (existing && !existing.isDestroyed()) return this.#windowLoaded ?? Promise.resolve();
    const { window, loaded } = this.#windows.create(
      () => {
        if (this.#window !== window) return;
        this.#window = null;
        this.#windowLoaded = undefined;
        this.#onWindowClosed();
      },
      { show: options.show && !this.#windowHidden },
    );
    this.#window = window;
    const loading = loaded.catch((error: unknown) => {
      if (!window.isDestroyed()) window.destroy();
      if (this.#window === window) {
        this.#window = null;
        this.#windowLoaded = undefined;
      }
      throw error;
    });
    this.#windowLoaded = loading;
    return loading;
  }
}
