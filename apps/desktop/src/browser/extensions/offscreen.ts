import { app, BrowserWindow, type Extension, type Session, type WebContents } from "electron";
import type { ExtensionContexts } from "./extension-contexts.js";
import { extensionIdFromOrigin, hasManifestPermission } from "./permissions.js";

/** Confines Chromium-owned offscreen hosts without participating in native API creation. */
export class OffscreenDocuments {
  readonly #observed = new Map<WebContents, () => void>();

  readonly #session: Session;
  readonly #contexts: ExtensionContexts;

  constructor(session: Session, contexts: ExtensionContexts) {
    this.#session = session;
    this.#contexts = contexts;
    app.on("web-contents-created", this.#onCreated);
    session.extensions.on("extension-unloaded", this.#onUnloaded);
  }

  readonly allowsBridgeAccess = (contents: WebContents): boolean =>
    !this.#contexts.offscreenOwner(contents);

  readonly #onCreated = (_event: Electron.Event, contents: WebContents) => {
    // Chromium-owned offscreen documents are wrapped as remote WebContents. Electron's
    // "offscreen" type is for app-created offscreen rendering, a different feature.
    if (contents.session !== this.#session || contents.getType() !== "remote") return;

    const classify = (url: string) => {
      if (this.#contexts.offscreenOwner(contents) || this.#contexts.isHosted(contents)) return;
      if (BrowserWindow.fromWebContents(contents)) return;
      const extensionId = extensionIdFromOrigin(url);
      const extension = extensionId && this.#session.extensions.getExtension(extensionId);
      if (!extension || !hasManifestPermission(extension.manifest, "offscreen")) return;
      this.#contexts.trackOffscreen(contents, extension.id);
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.off("did-start-navigation", onStart);
    };
    const onStart = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (details.isMainFrame) classify(details.url);
    };
    const guard = (details: Electron.Event<{ url: string }>) => {
      const owner = this.#contexts.offscreenOwner(contents);
      if (owner && !details.url.startsWith(`chrome-extension://${owner}/`)) {
        details.preventDefault();
      }
    };
    const detach = () => {
      this.#observed.delete(contents);
      this.#contexts.untrackOffscreen(contents);
      if (contents.isDestroyed()) return;
      contents.off("did-start-navigation", onStart);
      contents.off("will-navigate", guard);
      contents.off("will-frame-navigate", guard);
      contents.off("will-redirect", guard);
      contents.off("destroyed", detach);
    };
    this.#observed.set(contents, detach);
    contents.on("did-start-navigation", onStart);
    contents.on("will-navigate", guard);
    contents.on("will-frame-navigate", guard);
    contents.on("will-redirect", guard);
    contents.once("destroyed", detach);
    classify(contents.getURL());
  };

  readonly #onUnloaded = (_event: Electron.Event, extension: Extension) => {
    for (const contents of this.#observed.keys()) {
      if (this.#contexts.offscreenOwner(contents) === extension.id) this.#close(contents);
    }
  };

  dispose(): void {
    app.off("web-contents-created", this.#onCreated);
    this.#session.extensions.off("extension-unloaded", this.#onUnloaded);
    for (const [contents, detach] of this.#observed) {
      if (this.#contexts.offscreenOwner(contents)) this.#close(contents);
      detach();
    }
  }

  #close(contents: WebContents): void {
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  }
}
