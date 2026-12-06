import type { WebContents } from "electron";
import { randomUUID } from "node:crypto";
import { extensionIdFromOrigin } from "./permissions.js";

interface HostedContext {
  readonly contextType: "POPUP" | "TAB";
  readonly contextId: string;
  readonly documentId: string;
  readonly documentOrigin: string;
  readonly documentUrl: string;
  readonly frameId: 0;
  readonly incognito: false;
  readonly tabId: number;
  readonly windowId: number;
}

interface HostedView {
  readonly type: HostedContext["contextType"];
  readonly windowId: number;
  readonly detach: () => void;
  contextId?: string;
  documentId?: string;
}

/** Profile-owned views missing from Chromium's own extension context list. */
export class ExtensionContexts {
  readonly #views = new Map<WebContents, HostedView>();
  readonly #offscreen = new Map<WebContents, string>();

  trackView(contents: WebContents, type: HostedView["type"], managedWindowId: number): () => void {
    const onCommitted = (
      _event: Electron.Event,
      _url: string,
      _code: number,
      _status: string,
      main: boolean,
    ) => {
      if (!main) return;
      delete view.contextId;
      delete view.documentId;
    };
    const detach = () => {
      this.#views.delete(contents);
      if (contents.isDestroyed()) return;
      contents.off("did-frame-navigate", onCommitted);
      contents.off("destroyed", detach);
    };
    const view: HostedView = { type, windowId: managedWindowId, detach };
    this.#views.set(contents, view);
    contents.on("did-frame-navigate", onCommitted);
    contents.once("destroyed", detach);
    return detach;
  }

  isHosted(contents: WebContents): boolean {
    return this.#views.has(contents);
  }

  popupWindowId(contents: WebContents): number | undefined {
    const view = this.#views.get(contents);
    return view?.type === "POPUP" ? view.windowId : undefined;
  }

  trackOffscreen(contents: WebContents, extensionId: string): void {
    this.#offscreen.set(contents, extensionId);
  }

  untrackOffscreen(contents: WebContents): void {
    this.#offscreen.delete(contents);
  }

  offscreenOwner(contents: WebContents): string | undefined {
    return this.#offscreen.get(contents);
  }

  getHostedContexts(extensionId: string): HostedContext[] {
    const contexts: HostedContext[] = [];
    for (const [contents, view] of this.#views) {
      if (contents.isDestroyed()) continue;
      const documentUrl = contents.getURL();
      if (extensionIdFromOrigin(documentUrl) !== extensionId) continue;
      contexts.push({
        contextType: view.type,
        contextId: (view.contextId ??= randomUUID()),
        documentId: (view.documentId ??= randomUUID()),
        documentOrigin: `chrome-extension://${extensionId}`,
        documentUrl,
        frameId: 0,
        incognito: false,
        tabId: view.type === "POPUP" ? -1 : contents.id,
        windowId: view.windowId,
      });
    }
    return contexts;
  }

  dispose(): void {
    for (const view of this.#views.values()) view.detach();
    this.#offscreen.clear();
  }
}
