import { appIdFromAppHost, isAppNavigation, isAppOriginUrl } from "@opensteer/shared/appFrame";
import { isDesktopUiOrigin } from "@opensteer/protocol/desktop";
import { isPdfViewerOrigin, isPdfViewerUrl } from "../browser/extensions/pdf-viewer.js";
import { desktopUrlOrigin } from "./app-protocol.js";
import { isPublishedAppUrl } from "./published-app-protocol.js";

/** The current attachment's origin, and where its Home serves apps when it said so. */
export interface AttachedHost {
  readonly origin: string;
  readonly appHostSuffix?: string;
}

/** A lookup that finishes after a re-attachment speaks for nothing. */
export async function attachedHostOrigin(transport: {
  current(): Promise<{
    readonly resolved: {
      readonly key: string;
      readonly origin: string;
      readonly appHostSuffix?: string;
    };
  }>;
  currentKey(): string | null;
}): Promise<AttachedHost | null> {
  try {
    const { resolved } = await transport.current();
    if (resolved.key !== transport.currentKey()) return null;
    return {
      origin: resolved.origin,
      ...(resolved.appHostSuffix ? { appHostSuffix: resolved.appHostSuffix } : {}),
    };
  } catch {
    return null;
  }
}

export class DesktopAppOriginPolicy {
  #host: URL | null = null;
  // One lease per person or Watch frame. Only the authorized main renderer can
  // add an origin. Neither the ticket nor the session path crosses IPC.
  readonly #browsers = new Map<number, Map<string, string>>();
  setBrowserOrigin(windowId: number, id: string, origin: string | null) {
    if (origin === null) {
      const entries = this.#browsers.get(windowId);
      entries?.delete(id);
      if (!entries?.size) this.#browsers.delete(windowId);
      return;
    }
    const url = parseUrl(origin);
    if (!url || url.protocol !== "https:" || url.origin !== origin || isAppOriginUrl(origin))
      throw new Error("Invalid browser origin.");
    const entries = this.#browsers.get(windowId) ?? new Map<string, string>();
    entries.set(id, origin);
    this.#browsers.set(windowId, entries);
  }
  browserFrameOrigin(windowId: number, id: string): string | null {
    return this.#browsers.get(windowId)?.get(id) ?? null;
  }
  hasBrowserFrame(windowId: number, id: string) {
    return this.browserFrameOrigin(windowId, id) !== null;
  }
  clearBrowserOrigins(windowId: number) {
    this.#browsers.delete(windowId);
  }
  private hasBrowser(windowId: number, origin: string) {
    const frames = this.#browsers.get(windowId);
    return !!frames && Array.from(frames.values()).includes(origin);
  }
  browserEntry(windowId: number, value: string) {
    const url = parseUrl(value);
    return url &&
      this.hasBrowser(windowId, url.origin) &&
      /^\/source\/slot-\d+\/browser\.html$/u.test(url.pathname)
      ? url.origin + url.pathname
      : null;
  }
  browserRedirect(windowId: number, entry: string, target: string) {
    const url = parseUrl(target);
    return (
      !!url &&
      this.browserEntry(windowId, entry) === entry &&
      /^\/s\/[A-Za-z0-9_-]+\/source\/slot-\d+\/browser\.html$/u.test(url.pathname) &&
      url.origin + url.pathname.replace(/^\/s\/[^/]+/u, "") === entry
    );
  }
  #appHostSuffix: string | undefined;

  /** The verified current attachment; null when it is invalidated. */
  setAttachedHost(value: AttachedHost | null): void {
    this.#host = value ? parseUrl(value.origin) : null;
    this.#appHostSuffix = this.#host ? value?.appHostSuffix : undefined;
  }

  isPublishedApp(value: string): boolean {
    return isPublishedAppUrl(value) || this.isAttachedApp(value);
  }

  isAttachedApp(value: string): boolean {
    const app = parseUrl(value);
    const host = this.#host;
    if (!app || !host || !isAppOriginUrl(value) || app.username || app.password) return false;
    // A networked Home's apps: exactly `https://<appkey>.<suffix>` at the Home's own port, as the
    // Home hands them out.
    const suffix = this.#appHostSuffix;
    if (suffix !== undefined)
      return (
        host.protocol === "https:" &&
        app.protocol === "https:" &&
        app.port === host.port &&
        !app.hostname.endsWith(".") &&
        appIdFromAppHost(app.hostname, suffix) !== null
      );
    if (host.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(host.hostname))
      return (
        app.protocol === "http:" &&
        app.port === host.port &&
        /^[a-z2-7]{26}\.localhost$/u.test(app.hostname)
      );
    const connect =
      /^connect-([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.(.+)$/u.exec(
        host.hostname,
      );
    if (!connect || host.protocol !== "https:") return false;
    const deployment = connect.slice(1, 6).join("");
    return (
      app.protocol === "https:" &&
      app.port === host.port &&
      app.hostname.slice(26) === `-${deployment}.${connect[6]}`
    );
  }

  allowsNavigation(value: string, source?: string): boolean {
    const url = parseUrl(value);
    return (
      url !== null &&
      (isDesktopAppUrl(url) ||
        (!!source &&
          this.isPublishedApp(source) &&
          this.isPublishedApp(value) &&
          isAppNavigation(value, source)))
    );
  }

  /**
   * Whether `value` is Opensteer's own UI origin. Electron serializes one origin both
   * with a trailing slash (`app://opensteer/`, permission checks) and without
   * (`app://opensteer`, device permissions), so origins are compared parsed.
   */
  isAppOrigin(value: string): boolean {
    const url = parseUrl(value);
    return url !== null && isOrigin(url) && url.hostname === "opensteer";
  }

  /** Whether `value` is a window UI's origin: Opensteer's own, or the Home's own UI. */
  isUiOrigin(value: string): boolean {
    const url = parseUrl(value);
    return url !== null && isOrigin(url) && isDesktopAppUrl(url);
  }

  allowsNetworkRequest(
    value: string,
    frame?: {
      readonly url: string;
      readonly resourceType: string;
      readonly windowId?: number | undefined;
      readonly initiatorOrigin?: string;
    },
  ): boolean {
    const url = parseUrl(value);
    if (!url) return false;
    if (isDesktopAppUrl(url)) {
      // Embedded plugin frames and cross-origin documents may never reach `app://` `/host/`
      // or `/media/` routes.
      const hostOrMedia =
        url.pathname === "/host" ||
        url.pathname.startsWith("/host/") ||
        url.pathname === "/media" ||
        url.pathname.startsWith("/media/");
      if (hostOrMedia && frame !== undefined) {
        const source = frame.initiatorOrigin ?? frame.url;
        return desktopUrlOrigin(source) === desktopUrlOrigin(value);
      }
      return true;
    }
    if (isPublishedAppUrl(value)) return true;
    if (isAppOriginUrl(value) && !this.isAttachedApp(value)) return false;
    if (frame?.resourceType === "subFrame" && this.isAttachedApp(value)) return true;
    if (frame?.resourceType === "mainFrame") return false;
    const source = frame?.initiatorOrigin ?? frame?.url;
    // Electron renders a PDF through Chromium's own component extension.
    // Only its embedded viewer and its own resources are part of the UI.
    if (
      frame?.resourceType === "subFrame" &&
      url.protocol === "chrome-extension:" &&
      url.pathname === "/index.html" &&
      isPdfViewerUrl(value)
    )
      return true;
    if (
      frame &&
      frame.resourceType !== "subFrame" &&
      isPdfViewerOrigin(source) &&
      (isPdfViewerUrl(value) || value.startsWith("chrome://resources/"))
    )
      return true;
    if (frame?.windowId !== undefined) {
      const id = frame.windowId;
      const initiator = source ? parseUrl(source) : null;
      if (
        frame.resourceType === "subFrame" &&
        this.hasBrowser(id, url.origin) &&
        initiator &&
        isDesktopAppUrl(initiator) &&
        /^\/(?:s\/[A-Za-z0-9_-]+\/)?source\/slot-\d+\/browser\.html$/u.test(url.pathname)
      )
        return true;
      if (initiator && this.hasBrowser(id, initiator.origin)) {
        if (url.protocol === "wss:") return url.host === initiator.host;
        return url.origin === initiator.origin && ["https:", "blob:"].includes(url.protocol);
      }
    }
    if (
      source &&
      this.isAttachedApp(source) &&
      ["http:", "https:", "ws:", "wss:", "blob:", "data:"].includes(url.protocol)
    )
      return true;
    if (
      url.protocol === "https:" &&
      frame &&
      isPublishedAppUrl(frame.url) &&
      ["script", "stylesheet", "image", "font", "media"].includes(frame.resourceType)
    )
      return true;
    if (
      url.protocol === "https:" &&
      frame?.resourceType === "image" &&
      source &&
      this.isUiOrigin(source)
    )
      return true;
    if (url.protocol === "blob:") {
      const embedded = parseUrl(url.href.slice("blob:".length));
      return embedded !== null && isDesktopAppUrl(embedded);
    }
    return url.protocol === "data:";
  }
}

export class HostOriginPolicy {
  readonly #origin: string;

  constructor(hostUrl: URL) {
    if (hostUrl.protocol !== "https:" && hostUrl.protocol !== "http:") {
      throw new Error("A desktop Host origin must use HTTP or HTTPS.");
    }
    this.#origin = hostUrl.origin;
  }

  allowsNavigation(value: string): boolean {
    const url = parseUrl(value);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === this.#origin
    );
  }

  allowsNetworkRequest(value: string): boolean {
    const url = parseUrl(value);
    if (!url) return false;
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin === this.#origin;
    if (url.protocol === "wss:" || url.protocol === "ws:") {
      const equivalent = new URL(url.href);
      equivalent.protocol = url.protocol === "wss:" ? "https:" : "http:";
      return equivalent.origin === this.#origin;
    }
    if (url.protocol === "blob:") return url.origin === this.#origin;
    return url.protocol === "data:";
  }
}

/** Exact HTTP(S) authority for one main-process service session. */
export class ServiceOriginPolicy {
  readonly #origin: string;

  constructor(serviceUrl: URL) {
    if (serviceUrl.protocol !== "https:" && serviceUrl.protocol !== "http:") {
      throw new Error("A desktop service origin must use HTTP or HTTPS.");
    }
    if (serviceUrl.username || serviceUrl.password) {
      throw new Error("A desktop service origin cannot contain credentials.");
    }
    this.#origin = serviceUrl.origin;
  }

  allowsNetworkRequest(value: string): boolean {
    const url = parseUrl(value);
    return (
      url !== null &&
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === this.#origin
    );
  }
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** A page of Opensteer's own UI (`app://opensteer`) or of a Home's own UI (`app://home-ui-<Home>`). */
function isDesktopAppUrl(url: URL): boolean {
  return (
    url.protocol === "app:" &&
    isDesktopUiOrigin(`app://${url.hostname}`) &&
    !url.port &&
    !url.username &&
    !url.password
  );
}

function isOrigin(url: URL): boolean {
  return (
    url.protocol === "app:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    (url.pathname === "" || url.pathname === "/") &&
    !url.search &&
    !url.hash
  );
}
