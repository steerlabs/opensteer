/**
 * Result of checking a single frame's DOM (including shadow roots and same-origin iframes)
 * for sensitive inputs before or after taking a tab preview thumbnail.
 *
 * - `true`: clean, and no visible cross-origin iframes exist in this frame.
 * - `"cross-origin"`: clean in this frame, but at least one visible cross-origin iframe could
 *   not be inspected via `contentDocument`; the caller must affirmatively verify all child frames.
 * - `false`: a visible/focused sensitive field was found, a relevant focus or DOM mutation
 *   occurred during capture, or the DOM inspection cap was exceeded.
 */
export type PreviewFrameVerdict = boolean | "cross-origin";

export type PreviewCheckPhase = boolean | "before" | "after" | "cleanup";

/**
 * Selector shared between the isolated-world walker and Chromium CDP `DOM.performSearch` so both
 * sides count the exact same set of sensitive controls and frame owners without serializing DOM.
 */
export const previewCandidateSelector = [
  'input[type="password" i]',
  '[autocomplete~="current-password" i]',
  '[autocomplete~="new-password" i]',
  '[autocomplete~="one-time-code" i]',
  '[autocomplete*="cc-" i]',
  "iframe",
  "frame",
].join(", ");

export interface PreviewFrameCoverage {
  readonly verdict: PreviewFrameVerdict;
  /** Candidates matched across this frame, open shadow roots, and visible same-origin iframes. */
  readonly checked: number;
  /** Candidates matched only in this frame and its open shadow roots (excluding child iframes). */
  readonly ownChecked: number;
}

/**
 * Pure, self-contained DOM check safe to execute in an Electron preload world or serialized via
 * `.toString()` into a CDP isolated world. Only a verdict leaves the renderer.
 *
 * A background page can have no DOM focus while a password, payment, or verification field is
 * still visible, and sensitive fields or iframes can be injected and removed mid-capture without
 * receiving focus. On `"before"` (`true`), this installs a capture-scoped `focusin` +
 * `MutationObserver` guard across every inspected document and shadow root; on `"after"`
 * (`false`), it synchronously drains pending mutation records, disconnects all observers, and
 * rejects the capture if any relevant focus, field, visibility, or frame mutation occurred; on
 * `"cleanup"`, it releases observers without re-walking the DOM.
 */
export function previewFrameAllowed(
  token: string,
  phase: PreviewCheckPhase,
  timeout: number,
  reportCrossOrigin?: boolean,
): PreviewFrameVerdict;
export function previewFrameAllowed(
  token: string,
  phase: PreviewCheckPhase,
  timeout: number,
  reportCrossOrigin: boolean,
  candidateSelector: string,
): PreviewFrameCoverage | null;
export function previewFrameAllowed(
  token: string,
  phase: PreviewCheckPhase,
  timeout: number,
  reportCrossOrigin = true,
  candidateSelector?: string,
): PreviewFrameVerdict | PreviewFrameCoverage | null {
  type GuardState = {
    token: string;
    tainted: boolean;
    cleanup: () => void;
    drain: () => void;
  };
  const globalObj = globalThis as typeof globalThis & {
    previewGuard?: GuardState | null;
    chrome?: {
      dom?: {
        openOrClosedShadowRoot?: (element: Element) => ShadowRoot | null;
      };
    };
  };
  const mode = phase === true ? "before" : phase === false ? "after" : phase;
  const openOrClosedShadowRoot =
    typeof globalObj.chrome?.dom?.openOrClosedShadowRoot === "function"
      ? globalObj.chrome.dom.openOrClosedShadowRoot
      : null;
  const shadowOf = (element: Element): ShadowRoot | null => {
    if (openOrClosedShadowRoot) {
      try {
        return openOrClosedShadowRoot(element);
      } catch {
        // Fall back to open shadowRoot if the host restricts a given node.
      }
    }
    return element.shadowRoot ?? null;
  };
  const sensitivePattern =
    /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[^\s]+)(?:$|\s)/i;
  const isSensitiveElement = (element: Element): boolean =>
    (element as HTMLInputElement).type === "password" ||
    sensitivePattern.test(element.getAttribute("autocomplete") ?? "");
  const isFrameElement = (element: Element): boolean =>
    element.localName === "iframe" || element.localName === "frame";
  // Exact W3C DOM Element.prototype.attachShadow allowlist (valid custom elements + 18 built-in tags).
  const canHostShadowRoot = (tag: string): boolean =>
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

  if (mode === "cleanup") {
    if (globalObj.previewGuard?.token === token) globalObj.previewGuard.cleanup();
    return candidateSelector ? { verdict: true, checked: 0, ownChecked: 0 } : true;
  }

  if (mode === "after") {
    const existing = globalObj.previewGuard;
    if (!existing || existing.token !== token) {
      existing?.cleanup();
      return candidateSelector ? null : false;
    }
    existing.drain();
    const tainted = existing.tainted;
    existing.cleanup();
    if (tainted) return candidateSelector ? null : false;
  } else {
    globalObj.previewGuard?.cleanup();
  }

  let guard: GuardState | null = null;
  let attachGuardRoot: ((root: Document | ShadowRoot) => void) | null = null;

  if (mode === "before") {
    const abort = new AbortController();
    const observers: MutationObserver[] = [];
    const observedRoots = new Set<Node>();
    let cleaned = false;

    const subtreeHasRelevant = (
      node: Node,
      budget: { remaining: number },
      checkPotentialClosedHost: boolean,
    ): boolean => {
      if (--budget.remaining < 0) return true;
      if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return false;
      if (node.nodeType === 1) {
        const element = node as Element;
        if (isSensitiveElement(element) || isFrameElement(element)) return true;
        const shadow = shadowOf(element);
        if (shadow && subtreeHasRelevant(shadow, budget, checkPotentialClosedHost)) return true;
        if (
          !shadow &&
          !openOrClosedShadowRoot &&
          (checkPotentialClosedHost
            ? canHostShadowRoot(element.localName)
            : element.localName.includes("-"))
        )
          return true;
      }
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (--budget.remaining < 0) return true;
        const element = current as Element;
        if (isSensitiveElement(element) || isFrameElement(element)) return true;
        const shadow = shadowOf(element);
        if (shadow && subtreeHasRelevant(shadow, budget, checkPotentialClosedHost)) return true;
        if (
          !shadow &&
          !openOrClosedShadowRoot &&
          (checkPotentialClosedHost
            ? canHostShadowRoot(element.localName)
            : element.localName.includes("-"))
        )
          return true;
      }
      return false;
    };

    const inspectRecords = (records: readonly MutationRecord[]): void => {
      if (!guard || guard.tainted || records.length === 0) return;
      const budget = { remaining: 2_000 };
      for (const record of records) {
        if (record.type === "characterData") {
          const parent = record.target.parentNode;
          if (parent && parent.nodeType === 1 && (parent as Element).localName === "style") {
            guard.tainted = true;
            return;
          }
          continue;
        }
        if (record.type === "childList") {
          if (record.target.nodeType === 1 && (record.target as Element).localName === "style") {
            guard.tainted = true;
            return;
          }
          for (let i = 0; i < record.addedNodes.length; i++) {
            const added = record.addedNodes[i]!;
            if (
              added.nodeType === 1 &&
              ((added as Element).localName === "style" || (added as Element).localName === "link")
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
            const removed = record.removedNodes[i]!;
            if (
              removed.nodeType === 1 &&
              ((removed as Element).localName === "style" ||
                (removed as Element).localName === "link")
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
          const target = record.target as Element;
          const attr = record.attributeName ?? "";
          if (
            (attr === "type" || attr === "autocomplete" || attr === "src" || attr === "srcdoc") &&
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

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      abort.abort();
      for (const observer of observers) observer.disconnect();
      observers.length = 0;
      observedRoots.clear();
      if (globalObj.previewGuard === guard) globalObj.previewGuard = null;
    };

    const timer = setTimeout(cleanup, Math.max(0, timeout));
    guard = {
      token,
      tainted: false,
      cleanup,
      drain: () => {
        for (const observer of observers) inspectRecords(observer.takeRecords());
      },
    };
    globalObj.previewGuard = guard;

    attachGuardRoot = (root: Document | ShadowRoot): void => {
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
        // Observe all attributes and stylesheet text changes so CSS-selector visibility changes
        // via data-*, type, open, style textContent, class, or hidden always taint capture.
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

  const fail = (): false | null => {
    guard?.cleanup();
    return candidateSelector ? null : false;
  };

  const roots: {
    readonly node: Document | ShadowRoot;
    readonly own: boolean;
    readonly hidden: boolean;
  }[] = [{ node: document, own: true, hidden: false }];
  let remaining = 50_000;
  let hasCrossOrigin = false;
  let checked = 0;
  let ownChecked = 0;
  for (const rootEntry of roots) {
    const root = rootEntry.node;
    attachGuardRoot?.(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (--remaining < 0) return fail();
      const element = node as Element;
      const shadow = shadowOf(element);
      if (shadow) roots.push({ node: shadow, own: rootEntry.own, hidden: rootEntry.hidden });
      if (candidateSelector && element.matches(candidateSelector)) {
        checked += 1;
        if (rootEntry.own) ownChecked += 1;
      }
      if (isFrameElement(element)) {
        const frameVisible = !rootEntry.hidden && element.checkVisibility();
        const frame = (element as HTMLIFrameElement).contentDocument;
        if (!frame) {
          if (!frameVisible) continue;
          if (!reportCrossOrigin) return fail();
          hasCrossOrigin = true;
          continue;
        }
        // Descend into accessible same-origin iframes even when hidden so candidate counts match
        // Chromium DOM.performSearch and hidden subframes stay mutation- and focus-guarded.
        roots.push({ node: frame, own: false, hidden: !frameVisible });
      }
      if (
        isSensitiveElement(element) &&
        (element === root.activeElement || (!rootEntry.hidden && element.checkVisibility()))
      )
        return fail();
    }
  }
  const verdict: PreviewFrameVerdict = hasCrossOrigin ? "cross-origin" : true;
  return candidateSelector ? { verdict, checked, ownChecked } : verdict;
}

interface CdpDomNodeLike {
  readonly shadowRootType?: unknown;
  readonly shadowRoots?: unknown;
  readonly children?: unknown;
  readonly contentDocument?: unknown;
}

/**
 * Inspects a Chromium CDP `DOM.getDocument({ depth: -1, pierce: true })` tree to enforce
 * fail-closed coverage over author **closed** shadow roots that isolated-world DOM traversal
 * and document-level MutationObservers cannot observe.
 *
 * - Returns `false` if the tree is malformed, exceeds the node cap, or contains any author
 *   closed shadow root (`shadowRootType === "closed"`, excluding browser `"user-agent"` roots).
 * - Returns `true` otherwise.
 */
export function previewDomTreeAllows(root: unknown): boolean {
  if (!root || typeof root !== "object") return false;
  const stack: CdpDomNodeLike[] = [root as CdpDomNodeLike];
  let remaining = 50_000;

  while (stack.length > 0) {
    if (--remaining < 0) return false;
    const node = stack.pop()!;

    if (node.contentDocument && typeof node.contentDocument === "object") {
      stack.push(node.contentDocument as CdpDomNodeLike);
    }

    if (Array.isArray(node.shadowRoots)) {
      for (const rawShadow of node.shadowRoots) {
        if (!rawShadow || typeof rawShadow !== "object") continue;
        const shadow = rawShadow as CdpDomNodeLike;
        if (shadow.shadowRootType === "user-agent") continue;
        // Author closed shadow roots cannot be watched by isolated-world MutationObservers, so
        // fail closed on their presence to block both static and transient sensitive content.
        if (shadow.shadowRootType === "closed") return false;
        stack.push(shadow);
      }
    }

    if (Array.isArray(node.children)) {
      for (const rawChild of node.children) {
        if (!rawChild || typeof rawChild !== "object") continue;
        stack.push(rawChild as CdpDomNodeLike);
      }
    }
  }

  return true;
}
