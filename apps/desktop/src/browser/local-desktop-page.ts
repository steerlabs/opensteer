import { defaultBrowserViewport } from "@opensteer/browser-core";
import type {
  BrowserPage,
  NativePresentationSource,
  PresentedGeometry,
  PresentedSurface,
  PresentedSurfaceEvent,
} from "@opensteer/browser-runtime-core";
import {
  createBrowserSessionId,
  type BrowserSessionId,
  type BrowserSurfaceId,
} from "@opensteer/protocol/browser";
import type { DesktopLocalPageOpen } from "@opensteer/protocol/desktop";

export interface DesktopPageSource extends NativePresentationSource {
  retireLocalGuest?(): void;
  openLocalPage?(input: DesktopLocalPageOpen, current: () => boolean): Promise<LocalDesktopPage>;
  readyLocalProfileIds?(): Promise<readonly string[]>;
  onLocalProfilesChanged?(listener: () => void): () => void;
}

/**
 * The window keeps a stable local address while the Host assigns (and may
 * replace) its session. Only one geometry owner drives the underlying view.
 */
export class LocalDesktopPage implements NativePresentationSource {
  readonly sessionId = createBrowserSessionId();
  readonly tabId: BrowserSurfaceId;
  readonly page: BrowserPage;
  readonly profileId: string | null;
  readonly #runtime: NativePresentationSource;
  #remote: BrowserSessionId | undefined;
  #borrowed = false;
  onPopup: ((child: LocalDesktopPage) => void) | undefined;
  onRelease: (() => void) | undefined;

  get id() {
    return this.tabId;
  }
  get attachedSession() {
    return this.#remote;
  }
  get borrowed() {
    return this.#borrowed;
  }
  #unbind: (() => void) | undefined;
  #ledger = false;
  #tail = Promise.resolve();
  #geometry: PresentedGeometry = {
    geometry: { person: defaultBrowserViewport, agent: null },
    geometryRevision: 0,
    sizeHolder: null,
  };
  readonly #placements = new Set<() => void>();

  constructor(
    tabId: BrowserSurfaceId,
    page: BrowserPage,
    runtime: NativePresentationSource,
    profileId: string | null = null,
  ) {
    this.tabId = tabId;
    this.page = page;
    this.profileId = profileId;
    this.#runtime = runtime;
    this.#bind();
    page.onClose(() => {
      this.#unbind?.();
      this.#unbind = undefined;
      this.#placements.clear();
      this.onPopup = undefined;
      this.release();
    });
  }

  #serialize = (operation: () => Promise<void>) => {
    const pending = this.#tail.then(operation);
    this.#tail = pending.catch(() => undefined);
    return pending;
  };

  #bind() {
    if (this.#ledger || this.#borrowed || this.#unbind || this.page.isClosed()) return;
    this.#unbind = this.page.bindGeometry?.(this.#serialize, async () => {});
  }

  /** Called only by the launcher for a verified opening into the same partition. */
  async borrow() {
    if (this.#borrowed || this.#ledger || this.page.isClosed())
      throw new Error("Local tab already attached or closed.");
    this.#borrowed = true;
    this.#unbind?.();
    this.#unbind = undefined;
    await this.#tail;
  }

  ledgerBound(bound: boolean) {
    this.#ledger = bound;
    if (!bound && !this.#borrowed) {
      this.#bind();
      for (const refresh of this.#placements) refresh();
    }
  }

  admitted(sessionId: BrowserSessionId) {
    this.#remote = sessionId;
    for (const refresh of this.#placements) refresh();
  }

  release() {
    if (!this.#borrowed) return;
    this.#borrowed = false;
    this.onRelease?.();
    this.onRelease = undefined;
    this.#remote = undefined;
    this.#bind();
    this.#geometry = { ...this.#geometry, sizeHolder: null };
    for (const refresh of this.#placements) refresh();
  }

  hasSession(sessionId: BrowserSessionId) {
    return sessionId === this.sessionId && !this.page.isClosed();
  }

  presentSurface(
    sessionId: BrowserSessionId,
    surfaceId: BrowserSurfaceId,
    nativeHolder?: string,
  ): PresentedSurface | null {
    if (!this.hasSession(sessionId) || surfaceId !== this.tabId) return null;
    const listeners = new Set<(event: PresentedSurfaceEvent) => void>();
    const emit = (event: PresentedSurfaceEvent) => {
      for (const listener of listeners) listener(event);
    };
    let delegate: PresentedSurface | null = null;
    let released = false;
    const refresh = () => {
      delegate?.release();
      delegate = this.#remote
        ? this.#runtime.presentSurface(this.#remote, surfaceId, nativeHolder)
        : null;
      delegate?.onEvent((event) => {
        if (event.type === "closed") delegate = null;
        else emit(event);
      });
      emit({ type: "geometry", ...(delegate?.geometry() ?? this.#geometry), sizeHolder: null });
    };
    this.#placements.add(refresh);
    refresh();
    const closed = () => emit({ type: "closed" });
    this.page.onClose(closed);
    return {
      page: this.page,
      sessionId,
      surfaceId,
      viewerInput: (token) => delegate?.viewerInput?.(token),
      passkeyInput: (token) => delegate?.passkeyInput?.(token),
      geometry: () => delegate?.geometry() ?? this.#geometry,
      adoptViewportHolder: (holder) => delegate?.adoptViewportHolder(holder),
      follow: async (size, holder) => {
        if (delegate) return delegate.follow(size, holder);
        if (this.#ledger || this.#borrowed || released) return;
        await this.#serialize(async () => {
          if (this.#ledger || this.#borrowed || released) return;
          const person = typeof size === "function" ? size() : size;
          if (!person) return;
          const nextHolder = holder ?? null;
          if (
            this.#geometry.geometry.person.width === person.width &&
            this.#geometry.geometry.person.height === person.height &&
            this.#geometry.geometry.agent === null &&
            this.#geometry.sizeHolder === nextHolder
          ) {
            return;
          }
          const geometry = { person, agent: null };
          await this.page.applyGeometry?.(geometry, true);
          if (this.#borrowed || released) return;
          this.#geometry = {
            geometry,
            geometryRevision: this.#geometry.geometryRevision + 1,
            sizeHolder: nextHolder,
          };
          emit({ type: "geometry", ...this.#geometry });
        });
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      release: (holders) => {
        released = true;
        delegate?.release(holders);
        this.#placements.delete(refresh);
        listeners.clear();
        this.page.offClose(closed);
        this.#geometry = { ...this.#geometry, sizeHolder: null };
      },
    };
  }
}
