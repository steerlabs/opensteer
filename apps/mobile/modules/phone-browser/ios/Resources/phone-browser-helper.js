(() => {
  const bridge = webkit.messageHandlers.phoneBrowser;
  const token = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
    value.toString(16),
  ).join("-");
  if (!globalThis.__opensteerAgentHelper) {
    Object.defineProperty(globalThis, "__opensteerAgentHelper", {
      value: Object.freeze({
        version: 1,
        documentId: token,
        stub: true,
        invoke: (envelope) =>
          envelope.documentId !== token
            ? { error: { code: "stale-document", message: "Document changed" } }
            : envelope.name === "native.ping"
              ? { result: { ready: true } }
              : {
                  error: { code: "unsupported-operation", message: "Agent helper is not bundled" },
                },
      }),
    });
  }
  const path = (element) => {
    const parts = [];
    while (element && element !== document.documentElement) {
      const parent = element.parentElement;
      if (!parent) return null;
      parts.unshift(Array.prototype.indexOf.call(parent.children, element));
      element = parent;
    }
    return parts;
  };
  const elementAtPath = (parts) =>
    Array.isArray(parts)
      ? parts.reduce((element, index) => element?.children[index], document.documentElement)
      : null;
  const editable = () => {
    const element = document.activeElement;
    return {
      element,
      secure: element instanceof HTMLInputElement && element.type === "password",
      editable:
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element?.isContentEditable === true,
    };
  };
  const editing = () => {
    const context = editable();
    bridge.postMessage({
      kind: "editing",
      token,
      secure: context.secure,
      editable: context.editable,
      field: context.editable
        ? {
            kind: context.element?.isContentEditable ? "rich" : "text",
            multiline:
              context.element instanceof HTMLTextAreaElement ||
              context.element?.isContentEditable === true,
            sensitive: context.secure,
          }
        : null,
    });
  };
  const viewport = () => {
    const visual = window.visualViewport;
    bridge.postMessage({
      kind: "viewport",
      token,
      viewport: {
        width: visual?.width ?? innerWidth,
        height: visual?.height ?? innerHeight,
        scale: visual?.scale ?? 1,
        x: visual?.offsetLeft ?? 0,
        y: visual?.offsetTop ?? 0,
      },
    });
  };
  globalThis.phoneBrowserHelper = Object.freeze({
    token,
    ping: () => {
      const helper = globalThis.__opensteerAgentHelper;
      return helper.stub
        ? helper.invoke({ documentId: helper.documentId, name: "native.ping", args: {} }).result
        : { ready: true };
    },
    agent: (envelope) => {
      const helper = globalThis.__opensteerAgentHelper;
      if (!helper)
        return { error: { code: "unsupported-operation", message: "Agent helper is not bundled" } };
      return helper.invoke({ ...envelope, documentId: helper.documentId });
    },
    anchor: () => {
      const element = document.elementFromPoint(Math.min(innerWidth / 2, 100), 1);
      return {
        path: element ? path(element) : null,
        offset: element?.getBoundingClientRect().top ?? 0,
        x: scrollX,
        y: scrollY,
      };
    },
    restoreAnchor: async (anchor) => {
      await new Promise(requestAnimationFrame);
      const element = elementAtPath(anchor.path);
      const target = element
        ? scrollY + element.getBoundingClientRect().top - anchor.offset
        : anchor.y;
      scrollTo(
        anchor.x,
        Math.max(0, Math.min(target, document.documentElement.scrollHeight - innerHeight)),
      );
      await new Promise(requestAnimationFrame);
      viewport();
      return true;
    },
    focus: (selector) => {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLElement)) return false;
      element.focus({ preventScroll: true });
      return document.activeElement === element;
    },
    editing: () => {
      editing();
      return true;
    },
    tap: (point) => {
      const element = point.selector
        ? document.querySelector(point.selector)
        : document.elementFromPoint(point.x, point.y);
      if (!(element instanceof HTMLElement)) return false;
      if (point.requireFile && (!(element instanceof HTMLInputElement) || element.type !== "file"))
        return false;
      element.click();
      return true;
    },
    selection: () => {
      const context = editable();
      if (context.secure) return "";
      if (
        context.element instanceof HTMLInputElement ||
        context.element instanceof HTMLTextAreaElement
      ) {
        return context.element.value
          .slice(context.element.selectionStart ?? 0, context.element.selectionEnd ?? 0)
          .slice(0, 65536);
      }
      return String(getSelection() ?? "").slice(0, 65536);
    },
    previewAllowed: (input) => {
      const tokenValue = typeof input?.token === "string" ? input.token : "";
      const mode =
        input?.phase === "before" || input?.phase === "after" || input?.phase === "cleanup"
          ? input.phase
          : "after";
      const timeout = typeof input?.ttlMs === "number" && input.ttlMs > 0 ? input.ttlMs : 4000;
      const sensitivePattern =
        /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[^\s]+)(?:$|\s)/i;
      const isSensitiveElement = (element) =>
        element.type === "password" ||
        sensitivePattern.test(element.getAttribute("autocomplete") ?? "");
      const isFrameElement = (element) =>
        element.localName === "iframe" || element.localName === "frame";
      const canHostShadowRoot = (tag) =>
        tag.includes("-") ||
        tag === "article" ||
        tag === "aside" ||
        tag === "blockquote" ||
        tag === "body" ||
        tag === "div" ||
        tag === "footer" ||
        tag === "h1" ||
        tag === "h2" ||
        tag === "h3" ||
        tag === "h4" ||
        tag === "h5" ||
        tag === "h6" ||
        tag === "header" ||
        tag === "main" ||
        tag === "nav" ||
        tag === "p" ||
        tag === "section" ||
        tag === "span";
      const isVisible = (element) => {
        if (typeof element.checkVisibility === "function") {
          try {
            return element.checkVisibility();
          } catch {}
        }
        const style = getComputedStyle(element);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse"
        )
          return false;
        return element.getClientRects().length > 0;
      };
      let isCrossOriginFromParent = false;
      if (window !== window.top) {
        try {
          isCrossOriginFromParent = window.frameElement === null;
        } catch {
          isCrossOriginFromParent = true;
        }
      }
      const makeResult = (verdict, visibleCrossOriginCount = 0, totalCrossOriginCount = 0) => ({
        verdict,
        visibleCrossOriginCount,
        totalCrossOriginCount,
        isCrossOriginFromParent,
        href: location.href,
      });

      if (mode === "cleanup") {
        if (globalThis.__opensteerPreviewGuard?.token === tokenValue) {
          globalThis.__opensteerPreviewGuard.cleanup();
        }
        return makeResult("ok");
      }

      if (mode === "after") {
        const existing = globalThis.__opensteerPreviewGuard;
        if (!existing || existing.token !== tokenValue) {
          existing?.cleanup();
          return makeResult("blocked");
        }
        existing.drain();
        const tainted = existing.tainted;
        existing.cleanup();
        if (tainted) return makeResult("blocked");
      } else {
        globalThis.__opensteerPreviewGuard?.cleanup();
      }

      let guard = null;
      let attachGuardRoot = null;
      if (mode === "before") {
        const abort = new AbortController();
        const observers = [];
        const observedRoots = new Set();
        let cleaned = false;

        const subtreeHasRelevant = (node, budget, checkPotentialClosedHost) => {
          if (--budget.remaining < 0) return true;
          if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return false;
          if (node.nodeType === 1) {
            if (isSensitiveElement(node) || isFrameElement(node)) return true;
            const shadow = node.shadowRoot ?? null;
            if (shadow && subtreeHasRelevant(shadow, budget, checkPotentialClosedHost)) return true;
            if (
              !shadow &&
              (checkPotentialClosedHost
                ? canHostShadowRoot(node.localName)
                : node.localName.includes("-"))
            )
              return true;
          }
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          for (let current = walker.nextNode(); current; current = walker.nextNode()) {
            if (--budget.remaining < 0) return true;
            if (isSensitiveElement(current) || isFrameElement(current)) return true;
            const shadow = current.shadowRoot ?? null;
            if (shadow && subtreeHasRelevant(shadow, budget, checkPotentialClosedHost)) return true;
            if (
              !shadow &&
              (checkPotentialClosedHost
                ? canHostShadowRoot(current.localName)
                : current.localName.includes("-"))
            )
              return true;
          }
          return false;
        };

        const inspectRecords = (records) => {
          if (!guard || guard.tainted || records.length === 0) return;
          const budget = { remaining: 2000 };
          for (const record of records) {
            if (record.type === "characterData") {
              const parent = record.target.parentNode;
              if (parent && parent.nodeType === 1 && parent.localName === "style") {
                guard.tainted = true;
                return;
              }
              continue;
            }
            if (record.type === "childList") {
              if (record.target.nodeType === 1 && record.target.localName === "style") {
                guard.tainted = true;
                return;
              }
              for (let i = 0; i < record.addedNodes.length; i++) {
                const added = record.addedNodes[i];
                if (
                  added.nodeType === 1 &&
                  (added.localName === "style" || added.localName === "link")
                ) {
                  guard.tainted = true;
                  return;
                }
                if (subtreeHasRelevant(added, budget, true)) {
                  guard.tainted = true;
                  return;
                }
              }
              for (let i = 0; i < record.removedNodes.length; i++) {
                const removed = record.removedNodes[i];
                if (
                  removed.nodeType === 1 &&
                  (removed.localName === "style" || removed.localName === "link")
                ) {
                  guard.tainted = true;
                  return;
                }
                if (subtreeHasRelevant(removed, budget, true)) {
                  guard.tainted = true;
                  return;
                }
              }
              continue;
            }
            if (record.type === "attributes" && record.target.nodeType === 1) {
              const target = record.target;
              const attr = record.attributeName ?? "";
              if (
                (attr === "type" ||
                  attr === "autocomplete" ||
                  attr === "src" ||
                  attr === "srcdoc") &&
                (target.localName === "input" ||
                  target.localName === "textarea" ||
                  isFrameElement(target) ||
                  isSensitiveElement(target))
              ) {
                guard.tainted = true;
                return;
              }
              if (target.localName === "style" || target.localName === "link") {
                guard.tainted = true;
                return;
              }
              if (subtreeHasRelevant(target, budget, false)) {
                guard.tainted = true;
                return;
              }
            }
          }
        };

        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearTimeout(timer);
          abort.abort();
          for (const observer of observers) observer.disconnect();
          observers.length = 0;
          observedRoots.clear();
          if (globalThis.__opensteerPreviewGuard === guard) {
            globalThis.__opensteerPreviewGuard = null;
          }
        };

        const timer = setTimeout(cleanup, Math.max(0, timeout));
        guard = {
          token: tokenValue,
          tainted: false,
          cleanup,
          drain: () => {
            for (const observer of observers) inspectRecords(observer.takeRecords());
          },
        };
        globalThis.__opensteerPreviewGuard = guard;

        attachGuardRoot = (root) => {
          if (observedRoots.has(root)) return;
          observedRoots.add(root);
          root.addEventListener(
            "focusin",
            () => {
              if (guard) guard.tainted = true;
            },
            { capture: true, signal: abort.signal },
          );
          if (typeof MutationObserver === "function") {
            const observer = new MutationObserver((records) => inspectRecords(records));
            observer.observe(root, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true,
            });
            observers.push(observer);
          }
        };
      }

      const fail = () => {
        guard?.cleanup();
        return makeResult("blocked");
      };

      const roots = [{ node: document, hidden: false }];
      let remaining = 50000;
      let visibleCrossOriginCount = 0;
      let totalCrossOriginCount = 0;
      for (const entry of roots) {
        const root = entry.node;
        attachGuardRoot?.(root);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (--remaining < 0) return fail();
          if (node.shadowRoot) roots.push({ node: node.shadowRoot, hidden: entry.hidden });
          if (isFrameElement(node)) {
            const frameVisible = !entry.hidden && isVisible(node);
            let frameDoc = null;
            try {
              frameDoc = node.contentDocument;
            } catch {}
            if (!frameDoc) {
              totalCrossOriginCount += 1;
              if (frameVisible) visibleCrossOriginCount += 1;
              continue;
            }
            // Descend into accessible same-origin iframes even when hidden so totalCrossOriginCount
            // matches tracked WKFrameInfo children and hidden subframes stay mutation-guarded.
            roots.push({ node: frameDoc, hidden: !frameVisible });
          }
          if (
            isSensitiveElement(node) &&
            (node === root.activeElement || (!entry.hidden && isVisible(node)))
          ) {
            return fail();
          }
        }
      }
      return makeResult(
        visibleCrossOriginCount > 0 ? "cross-origin" : "ok",
        visibleCrossOriginCount,
        totalCrossOriginCount,
      );
    },
  });
  document.addEventListener("focusin", editing, true);
  document.addEventListener("focusout", () => setTimeout(editing, 0), true);
  addEventListener("resize", viewport);
  visualViewport?.addEventListener("resize", viewport);
  visualViewport?.addEventListener("scroll", viewport);
  addEventListener("pagehide", () => {
    try {
      bridge.postMessage({ kind: "frameGone", token });
    } catch {}
  });
  addEventListener("pageshow", (event) => {
    if (event.persisted) {
      bridge.postMessage({ kind: "ready", token });
      viewport();
    }
  });
  bridge.postMessage({ kind: "ready", token });
  requestAnimationFrame(viewport);
})();
