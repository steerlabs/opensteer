import { contextBridge, ipcRenderer, webFrame } from "electron";
import {
  installEditingObserver,
  type EditingOwner,
} from "@opensteer/browser-runtime-core/editing-dom";
import {
  installFaviconObserver,
  normalizeFaviconImage,
  type FaviconOwner,
} from "@opensteer/browser-runtime-core/favicon-dom";
import { installBrowserPagePolicy } from "@opensteer/browser-runtime-core/page-policy";
import { previewFrameAllowed } from "@opensteer/browser-runtime-core/preview-dom";
import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";
import {
  parsePasskeyProviderConfig,
  parseWakeSeedItems,
  seedSessionStorage,
} from "./page-restore-seed.js";

// Browser Session pages receive no Electron API in the main world. In default
// mode (`OPENSTEER_PASSKEYS=0`) this sandboxed preload injects ZERO JavaScript
// into the main world, keeping WebAuthn / CredentialsContainer 100% native
// while Chromium's C++ Permissions-Policy enforces denial. All Opensteer
// observers (title, favicon, editing/autofill/save, script targets, layout
// fence, restore) run strictly inside Electron's isolated preload world.

if (process.isMainFrame && process.argv.includes("--opensteer-wake")) {
  const items = parseWakeSeedItems(ipcRenderer.sendSync("opensteer:wake-seed"));
  if (items) contextBridge.executeInMainWorld({ func: seedSessionStorage, args: [items] });
}

const passkeyArg = process.argv.find((value) => value.startsWith("--opensteer-passkey-provider="));
if (passkeyArg) {
  const config = parsePasskeyProviderConfig(
    passkeyArg.slice("--opensteer-passkey-provider=".length),
  );
  if (config) {
    try {
      contextBridge.executeInMainWorld({ func: installBrowserPagePolicy, args: [config] });
    } catch {
      /* Invalid preload configuration leaves native WebAuthn untouched; Permissions-Policy denies it. */
    }
  }
}

const contextId = crypto.getRandomValues(new Uint32Array(1))[0]! & 0x7fffffff || 1;
const faviconByteLimit = 1_024 * 1_024;
const sessionStorageByteLimit = 262_144;

let editingOwner: EditingOwner | null = null;
let faviconOwner: FaviconOwner | null = null;
const maxInlineCopyChars = 4 * 1024 * 1024;
let remoteCopyObserved = false;

function selectedCopyText(): string {
  let active: Element | null = document.activeElement;
  while (active instanceof HTMLElement && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    if (active instanceof HTMLInputElement && active.type.toLowerCase() === "password") return "";
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return active.value.slice(start, end);
    }
  }
  return document.getSelection()?.toString() ?? "";
}

const onRemoteCopy = (event: ClipboardEvent): void => {
  // Ignore synthetic `copy` events dispatched by page script; only trusted browser copy
  // actions (`document.execCommand('copy')` / native Copy) can trigger observation.
  if (!event.isTrusted) return;
  if (!event.defaultPrevented) {
    const text = selectedCopyText();
    if (text.length > maxInlineCopyChars) return;
    ipcRenderer.send("opensteer:clipboard-copy", {
      defaultPrevented: false,
      ...(text ? { text } : {}),
    });
    return;
  }
  // The page wrote its own data (`clipboardData.setData` and `preventDefault`). This listener is
  // on `window`, the last stop of the copy's path, so every listener of the page's own document
  // has already run: what it holds now is what the browser writes. Read from the event, never
  // from the machine clipboard.
  const data = event.clipboardData;
  const text = data?.getData("text/plain") ?? "";
  const html = data?.getData("text/html") ?? "";
  if (text.length + html.length > maxInlineCopyChars) return;
  ipcRenderer.send("opensteer:clipboard-copy", {
    defaultPrevented: true,
    ...(text ? { text } : {}),
    ...(html ? { html } : {}),
  });
};

function setRemoteCopyObservation(enabled: boolean): void {
  if (enabled === remoteCopyObserved) return;
  remoteCopyObserved = enabled;
  if (enabled) window.addEventListener("copy", onRemoteCopy, { passive: true });
  else window.removeEventListener("copy", onRemoteCopy);
}

function collectFrameElements(root: Document | ShadowRoot, out: HTMLElement[]): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node as HTMLElement;
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") out.push(el);
    if (el.shadowRoot) collectFrameElements(el.shadowRoot, out);
  }
}

function contentBoxOrigin(element: HTMLElement): { left: number; top: number } {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const num = (value: string) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    left: rect.left + num(style.borderLeftWidth) + num(style.paddingLeft),
    top: rect.top + num(style.borderTopWidth) + num(style.paddingTop),
  };
}

function resolveChildFrameRect(spec: {
  readonly url?: string;
  readonly name?: string;
  readonly index?: number;
}): { left: number; top: number } | null {
  const frames: HTMLElement[] = [];
  collectFrameElements(document, frames);
  if (frames.length === 0) return null;
  if (frames.length === 1) return contentBoxOrigin(frames[0]!);
  if (spec.name) {
    const byName = frames.filter((el) => el.getAttribute("name") === spec.name);
    if (byName.length === 1) return contentBoxOrigin(byName[0]!);
  }
  if (spec.url) {
    const byUrl = frames.filter((el) => {
      const src = (el as HTMLIFrameElement).src;
      return src === spec.url;
    });
    if (byUrl.length === 1) return contentBoxOrigin(byUrl[0]!);
    if (byUrl.length > 1 && typeof spec.index === "number") {
      const exact = frames[spec.index];
      if (exact && byUrl.includes(exact)) return contentBoxOrigin(exact);
      return contentBoxOrigin(byUrl[0]!);
    }
  }
  if (typeof spec.index === "number" && spec.index >= 0 && spec.index < frames.length) {
    return contentBoxOrigin(frames[spec.index]!);
  }
  return contentBoxOrigin(frames[0]!);
}

ipcRenderer.on(
  "opensteer:editing-start",
  (
    _event,
    config: {
      readonly contextId?: number;
      readonly personFill: boolean;
      readonly personSave: boolean;
      readonly initialRemote: boolean;
    },
  ) => {
    if (config.contextId !== undefined && config.contextId !== contextId) return;
    setRemoteCopyObservation(config.initialRemote);
    if (editingOwner) {
      editingOwner.setRemote(config.initialRemote);
      editingOwner.publish();
      return;
    }
    editingOwner = installEditingObserver(
      (payload) => ipcRenderer.send("opensteer:editing-event", { contextId, payload }),
      {
        personFill: config.personFill,
        personSave: config.personSave,
        initialRemote: config.initialRemote,
      },
    );
  },
);

ipcRenderer.on(
  "opensteer:editing-rpc",
  (
    _event,
    request: {
      readonly requestId: number;
      readonly contextId?: number;
      readonly method: string;
      readonly args?: readonly unknown[];
    },
  ) => {
    const { requestId, method, args = [] } = request;
    if (request.contextId !== undefined && request.contextId !== contextId) {
      ipcRenderer.send("opensteer:rpc-result", { requestId, ok: true, value: null });
      return;
    }
    try {
      let value: unknown = null;
      switch (method) {
        case "prepare":
          value = editingOwner?.prepare(args[0] as Parameters<EditingOwner["prepare"]>[0]) ?? null;
          break;
        case "prepareClipboard":
          value =
            editingOwner?.prepareClipboard(
              args[0] as Parameters<EditingOwner["prepareClipboard"]>[0],
            ) ?? null;
          break;
        case "write":
          value =
            editingOwner?.write(
              args[0] as string,
              args[1] as string,
              args[2] as string,
              args[3] as string,
            ) ?? false;
          break;
        case "sensitive":
          value = editingOwner?.sensitive() ?? false;
          break;
        case "previewAllowed": {
          const phase =
            args[1] === "cleanup" || args[1] === "before" || args[1] === "after"
              ? args[1]
              : args[1] === true
                ? "before"
                : "after";
          if (phase === "cleanup") {
            value = previewFrameAllowed(args[0] as string, "cleanup", 0, true);
          } else {
            value = editingOwner?.sensitive()
              ? false
              : previewFrameAllowed(
                  args[0] as string,
                  phase,
                  typeof args[2] === "number" ? args[2] : 4_000,
                  true,
                );
          }
          break;
        }
        case "previewPaint": {
          if (
            document.visibilityState !== "visible" ||
            typeof requestAnimationFrame !== "function"
          ) {
            ipcRenderer.send("opensteer:rpc-result", { requestId, ok: true, value: false });
            return;
          }
          const timeoutMs =
            typeof args[0] === "number" ? Math.max(1, Math.min(1_000, args[0])) : 500;
          let settled = false;
          let raf1 = 0;
          let raf2 = 0;
          const finish = (painted: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (raf1) cancelAnimationFrame(raf1);
            if (raf2) cancelAnimationFrame(raf2);
            ipcRenderer.send("opensteer:rpc-result", { requestId, ok: true, value: painted });
          };
          const timer = setTimeout(() => finish(false), timeoutMs);
          raf1 = requestAnimationFrame(() => {
            raf1 = 0;
            raf2 = requestAnimationFrame(() => {
              raf2 = 0;
              finish(true);
            });
          });
          return;
        }
        case "release":
          editingOwner?.release(args[0] as string);
          value = true;
          break;
        case "passwordShown":
          value = editingOwner?.passwordShown() ?? false;
          break;
        case "beginInput":
          value =
            editingOwner?.beginInput(args[0] as Parameters<EditingOwner["beginInput"]>[0]) ?? null;
          break;
        case "finishInput":
          editingOwner?.finishInput(args[0] as boolean | undefined);
          value = true;
          break;
        case "beginCopy":
          value = editingOwner?.beginCopy(args[0] as "copy" | "cut") ?? null;
          break;
        case "finishCopy":
          value = editingOwner?.finishCopy() ?? null;
          break;
        case "composition":
          value = editingOwner?.composition() ?? null;
          break;
        case "armClose":
          value = editingOwner?.armClose(args[0] as string) ?? null;
          break;
        case "setRemote":
          setRemoteCopyObservation(args[0] === true);
          editingOwner?.setRemote(args[0] as boolean);
          value = true;
          break;
        case "publish":
          editingOwner?.publish();
          value = true;
          break;
        case "stop":
          setRemoteCopyObservation(false);
          editingOwner?.stop();
          editingOwner = null;
          value = true;
          break;
        case "childFrameRect":
          value = resolveChildFrameRect(
            (args[0] ?? {}) as { url?: string; name?: string; index?: number },
          );
          break;
        case "viewportMetrics":
          value = {
            clientWidth: window.visualViewport?.width || window.innerWidth || 0,
            clientHeight: window.visualViewport?.height || window.innerHeight || 0,
          };
          break;
        default:
          throw new Error(`Unknown editing RPC method: ${method}`);
      }
      ipcRenderer.send("opensteer:rpc-result", { requestId, ok: true, value });
    } catch (error) {
      ipcRenderer.send("opensteer:rpc-result", {
        requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);

if (process.isMainFrame) {
  let lastTitleKey = "";
  const emitTitle = () => {
    const href = location.href;
    const title = document.title;
    const key = `${href}\0${title}`;
    if (key === lastTitleKey) return;
    lastTitleKey = key;
    ipcRenderer.send("opensteer:page-title", { contextId, href, title });
  };
  let titleQueued = false;
  const scheduleTitle = () => {
    if (titleQueued) return;
    titleQueued = true;
    queueMicrotask(() => {
      titleQueued = false;
      emitTitle();
    });
  };
  // Observe <head> (not the entire <body>) so high-frequency SPA DOM/text
  // mutations incur zero JS observer callbacks. Chromium's native
  // `page-title-updated` event also covers programmatic `document.title` sets.
  let observedHead: Node | null = null;
  const titleObserver = new MutationObserver((mutations) => {
    if (
      mutations.some(
        (mutation) =>
          mutation.target.nodeName === "TITLE" ||
          mutation.target.parentNode?.nodeName === "TITLE" ||
          [...mutation.addedNodes, ...mutation.removedNodes].some(
            (node) =>
              node.nodeName === "TITLE" ||
              (node instanceof Element && node.querySelector("title") !== null),
          ),
      )
    ) {
      scheduleTitle();
    }
  });
  const attachTitleObserver = () => {
    const head = document.head;
    if (head && head !== observedHead) {
      observedHead = head;
      titleObserver.disconnect();
      titleObserver.observe(head, { subtree: true, childList: true, characterData: true });
      return true;
    }
    return Boolean(head);
  };
  if (!attachTitleObserver()) {
    // Wait strictly for <head> insertion without observing <body> characterData.
    const rootObserver = new MutationObserver(() => {
      if (attachTitleObserver()) {
        rootObserver.disconnect();
        scheduleTitle();
      }
    });
    rootObserver.observe(document, { childList: true, subtree: true });
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        attachTitleObserver();
        rootObserver.disconnect();
      },
      { once: true },
    );
  }
  document.addEventListener("DOMContentLoaded", emitTitle);
  window.addEventListener("load", emitTitle);

  let lastPageScale = 1;
  const emitPageScale = () => {
    const scale = window.visualViewport?.scale;
    const normalized = typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (normalized === lastPageScale) return;
    lastPageScale = normalized;
    ipcRenderer.send("opensteer:page-scale", normalized);
  };
  window.visualViewport?.addEventListener("resize", emitPageScale, { passive: true });
  window.addEventListener("load", emitPageScale, { passive: true });

  let scriptTargetsEnabled = false;
  let scriptTargetsListening = false;
  const onScriptTarget = (event: Event) => {
    if (!scriptTargetsEnabled || event.isTrusted) return;
    const element = event.composedPath()[0];
    if (!(element instanceof Element)) return;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return;
    const view = globalThis.visualViewport;
    ipcRenderer.send("opensteer:script-target", {
      x: rect.left + rect.width / 2 - (view ? view.offsetLeft : 0),
      y: rect.top + rect.height / 2 - (view ? view.offsetTop : 0),
      scale: view ? view.scale : 1,
    });
  };
  ipcRenderer.on("opensteer:script-targets", (_event, enabled: boolean) => {
    scriptTargetsEnabled = enabled === true;
    if (scriptTargetsEnabled && !scriptTargetsListening) {
      scriptTargetsListening = true;
      for (const type of ["click", "input", "change", "pointerdown", "mousedown"])
        addEventListener(type, onScriptTarget, { capture: true, passive: true });
    }
  });

  const faviconWorldId = 997;
  let faviconWorldConfigured = false;
  const normalizeFaviconInIsolatedWorld = async (source: string): Promise<string | null> => {
    if (!faviconWorldConfigured) {
      faviconWorldConfigured = true;
      webFrame.setIsolatedWorldInfo(faviconWorldId, {
        name: "opensteer-favicon",
        securityOrigin:
          location.origin && location.origin !== "null"
            ? location.origin
            : "https://opensteer.invalid",
        // Synchronous SVG image decoding checks the current world's inline CSS policy.
        csp: "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'",
      });
    }
    try {
      const result: unknown = await webFrame.executeJavaScriptInIsolatedWorld(faviconWorldId, [
        { code: `(${normalizeFaviconImage.toString()})(${JSON.stringify(source)})` },
      ]);
      return typeof result === "string" ? result : null;
    } catch {
      return null;
    }
  };

  const normalizeFavicon = async (source: string, svg = false): Promise<string | null> => {
    if (!svg) {
      const direct = await normalizeFaviconImage(source);
      if (direct) return direct;
    }
    return normalizeFaviconInIsolatedWorld(source);
  };

  const ensureFavicon = (): FaviconOwner => {
    faviconOwner ??= installFaviconObserver(
      (event) => ipcRenderer.send("opensteer:favicon-event", { contextId, event }),
      faviconByteLimit,
      createBoundedResponseReader,
      true,
      normalizeFavicon,
    );
    return faviconOwner;
  };

  ipcRenderer.on("opensteer:favicon-watch", (_event, enabled: boolean) => {
    if (enabled) ensureFavicon();
    else {
      faviconOwner?.stop();
      faviconOwner = null;
    }
  });

  ipcRenderer.on(
    "opensteer:page-rpc",
    (
      _event,
      request: {
        readonly requestId: number;
        readonly method: string;
        readonly args?: readonly unknown[];
      },
    ) => {
      const { requestId, method, args = [] } = request;
      void (async () => {
        try {
          let value: unknown = null;
          switch (method) {
            case "layoutFence":
              void document.documentElement?.getBoundingClientRect();
              value = true;
              break;
            case "readTitle":
              value = { href: location.href, title: document.title };
              break;
            case "readSessionStorage": {
              if (location.origin === "null") {
                value = null;
                break;
              }
              const items: [string, string | null][] = [];
              let bytes = 0;
              const encoder = new TextEncoder();
              for (let i = 0; i < sessionStorage.length; i++) {
                const key = sessionStorage.key(i);
                if (key === null) continue;
                const entryValue = sessionStorage.getItem(key);
                bytes += encoder.encode(JSON.stringify([key, entryValue])).length;
                if (bytes > sessionStorageByteLimit)
                  throw new Error("Session storage exceeds restore limit");
                items.push([key, entryValue]);
              }
              value = { origin: location.origin, items };
              break;
            }
            case "exitFullscreen":
              if (document.fullscreenElement) await document.exitFullscreen();
              value = true;
              break;
            case "faviconPlan":
              value = ensureFavicon().plan();
              break;
            case "faviconRead":
              value = await ensureFavicon().read(args[0] as number);
              break;
            case "faviconNormalize":
              value = await normalizeFaviconInIsolatedWorld(args[0] as string);
              break;
            case "faviconAbort":
              faviconOwner?.abort();
              value = true;
              break;
            case "faviconStop":
              faviconOwner?.stop();
              faviconOwner = null;
              value = true;
              break;
            default:
              throw new Error(`Unknown page RPC method: ${method}`);
          }
          ipcRenderer.send("opensteer:rpc-result", { requestId, ok: true, value });
        } catch (error) {
          ipcRenderer.send("opensteer:rpc-result", {
            requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    },
  );
}

ipcRenderer.send("opensteer:frame-ready", { contextId, isMainFrame: process.isMainFrame });
