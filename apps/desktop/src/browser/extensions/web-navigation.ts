import { webFrameMain, type WebContents, type WebFrameMain } from "electron";
import type { ExtensionRouter } from "./extension-router.js";
import { hasManifestPermission, isRecord, requireExtensionPermission } from "./permissions.js";

function frameId(frame: WebFrameMain): number {
  return frame === frame.top ? 0 : frame.frameTreeNodeId;
}

function frameDetails(frame: WebFrameMain) {
  return {
    frameId: frameId(frame),
    parentFrameId: frame.parent ? frameId(frame.parent) : -1,
    frameType: frame.parent ? "sub_frame" : "outermost_frame",
    documentLifecycle: "active",
  };
}

const transition = { transitionType: "link", transitionQualifiers: [] };
const WEB_NAVIGATION = "webNavigation";

function visibleUrl(rawUrl: string, extensionId: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol === "chrome-error:") return null;
  if (url.protocol === "chrome-extension:" && url.hostname !== extensionId) return null;
  if (!url.username && !url.password) return rawUrl;
  url.username = "";
  url.password = "";
  return url.href;
}

export class ExtensionWebNavigation {
  readonly #router: ExtensionRouter;

  constructor(router: ExtensionRouter, findTab: (id: number) => WebContents | null) {
    this.#router = router;
    const getFrames = (details: unknown) => {
      if (!isRecord(details) || typeof details.tabId !== "number") return [];
      const contents = findTab(details.tabId);
      return contents && !contents.isDestroyed() ? contents.mainFrame.framesInSubtree : [];
    };
    const describeFrame = (frame: WebFrameMain, extensionId: string) => {
      const url = visibleUrl(frame.url, extensionId);
      return url === null
        ? null
        : { ...frameDetails(frame), url, documentId: "", errorOccurred: false };
    };
    router.handle("webNavigation.getFrame", ({ extension }, details) => {
      requireExtensionPermission(extension, WEB_NAVIGATION);
      const targetId =
        isRecord(details) && typeof details.frameId === "number" ? details.frameId : 0;
      const frame = getFrames(details).find((item) => frameId(item) === targetId);
      return frame ? describeFrame(frame, extension.id) : null;
    });
    router.handle("webNavigation.getAllFrames", ({ extension }, details) => {
      requireExtensionPermission(extension, WEB_NAVIGATION);
      return getFrames(details)
        .map((frame) => describeFrame(frame, extension.id))
        .filter((frame) => frame !== null);
    });
  }

  observeTab(contents: WebContents): () => void {
    const tabId = contents.id;
    const emit = (name: string, rawUrl: string, details: Record<string, unknown>) => {
      const timeStamp = Date.now();
      this.#router.broadcastAuthorized(`${WEB_NAVIGATION}.${name}`, (extension) => {
        if (!hasManifestPermission(extension.manifest, WEB_NAVIGATION)) return null;
        const url = visibleUrl(rawUrl, extension.id);
        return url === null ? null : [{ ...details, url, tabId, timeStamp }];
      });
    };
    // WebFrameMain follows the frame tree node across renderer swaps. Keep the
    // main-frame state even if Electron reports a failure without a live frame.
    const failedFrames = new WeakSet<WebFrameMain>();
    let mainFailed = false;
    const failed = (main: boolean, frame: WebFrameMain) =>
      main ? mainFailed : failedFrames.has(frame);
    const emitFrame = (
      name: string,
      frame: WebFrameMain,
      url: string,
      extra?: Record<string, unknown>,
    ) => emit(name, url, { ...frameDetails(frame), processId: frame.processId, ...extra });
    const onStart = (
      event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
      url: string,
      inPage: boolean,
      main: boolean,
      pid: number,
      rid: number,
    ) => {
      if (inPage) return;
      const frame = event.frame ?? webFrameMain.fromId(pid, rid);
      if (main) mainFailed = false;
      else if (frame) failedFrames.delete(frame);
      if (frame) emitFrame("onBeforeNavigate", frame, url);
    };
    const onCommitted = (
      _event: Electron.Event,
      url: string,
      _code: number,
      _status: string,
      main: boolean,
      pid: number,
      rid: number,
    ) => {
      const frame = webFrameMain.fromId(pid, rid);
      if (frame && !failed(main, frame) && !frame.url.startsWith("chrome-error:")) {
        emitFrame("onCommitted", frame, url, transition);
      }
    };
    const onInPage = (
      _event: Electron.Event,
      url: string,
      _main: boolean,
      pid: number,
      rid: number,
    ) => {
      const frame = webFrameMain.fromId(pid, rid);
      if (frame) emitFrame("onHistoryStateUpdated", frame, url, transition);
    };
    const onFinished = (_event: Electron.Event, main: boolean, pid: number, rid: number) => {
      const frame = webFrameMain.fromId(pid, rid);
      if (frame && !failed(main, frame)) emitFrame("onCompleted", frame, frame.url);
    };
    const onDomReady = () => {
      const frame = contents.mainFrame;
      if (frame && !mainFailed) emitFrame("onDOMContentLoaded", frame, frame.url);
    };

    // Electron emits both events synchronously for most provisional failures. Its
    // renderer-side failures can emit only did-fail-load, and cancellations only the provisional event.
    const provisional = new Set<string>();
    const onError = (
      isProvisional: boolean,
      _event: Electron.Event,
      code: number,
      description: string,
      url: string,
      main: boolean,
      processId?: number,
      routingId?: number,
    ) => {
      const frame =
        processId !== undefined && routingId !== undefined
          ? webFrameMain.fromId(processId, routingId)
          : null;
      // ERR_ABORTED commonly belongs to an older navigation superseded by a
      // new one. It has no error page and must not suppress the new load.
      if (code !== -3) {
        if (main) mainFailed = true;
        else if (frame) failedFrames.add(frame);
      }
      const key = JSON.stringify([code, url, main, processId, routingId]);
      if (isProvisional) {
        provisional.add(key);
        // Clear after Electron returns from both native event callbacks.
        setImmediate(() => provisional.delete(key));
      } else if (provisional.delete(key)) {
        return;
      }
      const netError = description || (code === -3 ? "ERR_ABORTED" : "ERR_FAILED");
      emit("onErrorOccurred", url, {
        ...(frame
          ? frameDetails(frame)
          : {
              frameId: main ? 0 : -1,
              parentFrameId: -1,
              frameType: main ? "outermost_frame" : "sub_frame",
              documentLifecycle: "active",
            }),
        processId: processId ?? -1,
        error: netError.startsWith("net::") ? netError : `net::${netError}`,
      });
    };
    const onProvisionalError = onError.bind(null, true);
    const onLoadError = onError.bind(null, false);
    contents.on("did-start-navigation", onStart);
    contents.on("did-frame-navigate", onCommitted);
    contents.on("did-navigate-in-page", onInPage);
    contents.on("did-frame-finish-load", onFinished);
    contents.on("dom-ready", onDomReady);
    contents.on("did-fail-provisional-load", onProvisionalError);
    contents.on("did-fail-load", onLoadError);

    return () => {
      if (contents.isDestroyed()) return;
      contents.off("did-start-navigation", onStart);
      contents.off("did-frame-navigate", onCommitted);
      contents.off("did-navigate-in-page", onInPage);
      contents.off("did-frame-finish-load", onFinished);
      contents.off("dom-ready", onDomReady);
      contents.off("did-fail-provisional-load", onProvisionalError);
      contents.off("did-fail-load", onLoadError);
    };
  }
}
