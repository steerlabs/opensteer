import { afterEach, describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import {
  previewCandidateSelector,
  previewDomTreeAllows,
  previewFrameAllowed,
} from "./preview-dom.js";

function withDom(html: string) {
  const win = new Window({ url: "https://example.test/" });
  win.document.write(html);
  const previous = {
    document: globalThis.document,
    NodeFilter: globalThis.NodeFilter,
    MutationObserver: globalThis.MutationObserver,
    previewGuard: (globalThis as Record<string, unknown>).previewGuard,
    chrome: (globalThis as Record<string, unknown>).chrome,
  };
  Object.assign(globalThis, {
    document: win.document,
    NodeFilter: win.NodeFilter,
    MutationObserver: win.MutationObserver,
  });
  return {
    window: win,
    restore: () => {
      (globalThis as Record<string, unknown>).previewGuard = previous.previewGuard;
      (globalThis as Record<string, unknown>).chrome = previous.chrome;
      Object.assign(globalThis, {
        document: previous.document,
        NodeFilter: previous.NodeFilter,
        MutationObserver: previous.MutationObserver,
      });
      void win.close();
    },
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("previewFrameAllowed", () => {
  it("returns true on clean pages and false when visible sensitive fields exist", () => {
    const clean = withDom(`<!doctype html><body><main><input type="text" /></main></body>`);
    cleanup = clean.restore;
    expect(previewFrameAllowed("tok-1", true, 3000)).toBe(true);
    expect(previewFrameAllowed("tok-1", false, 3000)).toBe(true);
    clean.restore();
    cleanup = null;

    for (const field of [
      `<input type="password" />`,
      `<input type="text" autocomplete="one-time-code" />`,
      `<input type="text" autocomplete="cc-number" />`,
      `<input type="text" autocomplete="current-password" />`,
    ]) {
      const sensitive = withDom(`<!doctype html><body>${field}</body>`);
      cleanup = sensitive.restore;
      const input = sensitive.window.document.querySelector("input")!;
      Object.defineProperty(input, "checkVisibility", { value: () => true });
      expect(previewFrameAllowed("tok-s", true, 3000)).toBe(false);
      sensitive.restore();
      cleanup = null;
    }
  });

  it("reports 'cross-origin' for visible iframes without contentDocument when enabled and fails closed when disabled", () => {
    const dom = withDom(`<!doctype html><body><iframe src="https://other.test/"></iframe></body>`);
    cleanup = dom.restore;
    const iframe = dom.window.document.querySelector("iframe")!;
    Object.defineProperty(iframe, "checkVisibility", { value: () => true });
    Object.defineProperty(iframe, "contentDocument", { value: null });
    expect(previewFrameAllowed("tok-co", true, 3000, true)).toBe("cross-origin");
    expect(previewFrameAllowed("tok-co", false, 3000, true)).toBe("cross-origin");
    expect(previewFrameAllowed("tok-strict", true, 3000, false)).toBe(false);
  });

  it("rejects capture when focus enters mid-capture", () => {
    const dom = withDom(`<!doctype html><body><input type="text" /></body>`);
    cleanup = dom.restore;
    expect(previewFrameAllowed("tok-f", true, 3000)).toBe(true);
    const input = dom.window.document.querySelector("input")!;
    input.dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
    expect(previewFrameAllowed("tok-f", false, 3000)).toBe(false);
  });

  it("rejects capture when a sensitive field is temporarily inserted and removed mid-capture", () => {
    const dom = withDom(`<!doctype html><body><div id="host"></div></body>`);
    cleanup = dom.restore;
    expect(previewFrameAllowed("tok-mut", true, 3000)).toBe(true);
    const host = dom.window.document.getElementById("host")!;
    const card = dom.window.document.createElement("input");
    card.setAttribute("autocomplete", "cc-number");
    host.appendChild(card);
    host.removeChild(card);
    expect(previewFrameAllowed("tok-mut", false, 3000)).toBe(false);
  });

  it("rejects capture when any CSS-selector visibility attribute (including data-state or type) toggles on a sensitive ancestor or stylesheet textContent changes", () => {
    const dom = withDom(
      `<!doctype html><head><style id="sheet">.cc { display: none; }</style></head><body><div id="wrap" data-state="closed" type="collapsed"><input id="cc" class="cc" autocomplete="cc-number" /></div></body>`,
    );
    cleanup = dom.restore;
    const cc = dom.window.document.getElementById("cc")!;
    Object.defineProperty(cc, "checkVisibility", { value: () => false });
    const wrap = dom.window.document.getElementById("wrap")!;

    // 1. data-state attribute toggle on sensitive ancestor.
    expect(previewFrameAllowed("tok-vis-1", true, 3000)).toBe(true);
    wrap.setAttribute("data-state", "open");
    wrap.setAttribute("data-state", "closed");
    expect(previewFrameAllowed("tok-vis-1", false, 3000)).toBe(false);

    // 2. type attribute toggle on sensitive ancestor.
    expect(previewFrameAllowed("tok-vis-2", true, 3000)).toBe(true);
    wrap.setAttribute("type", "expanded");
    wrap.setAttribute("type", "collapsed");
    expect(previewFrameAllowed("tok-vis-2", false, 3000)).toBe(false);

    // 3. Existing <style> element textContent mutation mid-capture.
    const sheet = dom.window.document.getElementById("sheet")!;
    expect(previewFrameAllowed("tok-vis-3", true, 3000)).toBe(true);
    sheet.textContent = ".cc { display: block; }";
    sheet.textContent = ".cc { display: none; }";
    expect(previewFrameAllowed("tok-vis-3", false, 3000)).toBe(false);
  });

  it("rejects capture when a transient closed shadow root on an ordinary div is inserted and removed mid-capture", () => {
    const dom = withDom(`<!doctype html><body><main id="root"></main></body>`);
    cleanup = dom.restore;
    expect(previewFrameAllowed("tok-div-closed", true, 3000)).toBe(true);
    const root = dom.window.document.getElementById("root")!;
    const host = dom.window.document.createElement("div");
    const closed = host.attachShadow({ mode: "closed" });
    closed.innerHTML = `<input autocomplete="one-time-code" />`;
    root.appendChild(host);
    root.removeChild(host);
    expect(previewFrameAllowed("tok-div-closed", false, 3000)).toBe(false);
  });

  it("allows harmless non-sensitive DOM updates during capture and supports explicit cleanup", () => {
    const dom = withDom(`<!doctype html><body><time id="clock">10:00</time></body>`);
    cleanup = dom.restore;
    expect(previewFrameAllowed("tok-ok", true, 3000)).toBe(true);
    const clock = dom.window.document.getElementById("clock")!;
    clock.setAttribute("class", "tick");
    clock.textContent = "10:01";
    const badge = dom.window.document.createElement("em");
    badge.textContent = "updated";
    dom.window.document.body.appendChild(badge);
    expect(previewFrameAllowed("tok-ok", false, 3000)).toBe(true);

    expect(previewFrameAllowed("tok-clean", true, 3000)).toBe(true);
    expect(previewFrameAllowed("tok-clean", "cleanup", 3000)).toBe(true);
    expect((globalThis as Record<string, unknown>).previewGuard).toBeNull();
  });

  it("inspects closed shadow roots when a privileged openOrClosedShadowRoot helper is available", () => {
    const dom = withDom(`<!doctype html><body><div id="pay"></div></body>`);
    cleanup = dom.restore;
    const host = dom.window.document.getElementById("pay")!;
    const closed = host.attachShadow({ mode: "closed" });
    closed.innerHTML = `<input autocomplete="one-time-code" />`;
    const otp = closed.querySelector("input")!;
    Object.defineProperty(otp, "checkVisibility", { value: () => true });
    const shadowMap = new WeakMap<Element, ShadowRoot>([
      [host as unknown as Element, closed as unknown as ShadowRoot],
    ]);
    (globalThis as Record<string, unknown>).chrome = {
      dom: { openOrClosedShadowRoot: (el: Element) => shadowMap.get(el) ?? null },
    };
    expect(previewFrameAllowed("tok-closed", true, 3000)).toBe(false);
  });

  it("reports separate checked and ownChecked candidate counts for CDP performSearch matching", () => {
    const dom = withDom('<input type="password" style="display:none"><iframe id="f"></iframe>');
    cleanup = dom.restore;
    const iframe = dom.window.document.getElementById("f") as unknown as HTMLIFrameElement;
    const childWin = new Window({ url: "https://example.test/child" });
    childWin.document.write('<input autocomplete="one-time-code" style="display:none">');
    Object.defineProperty(iframe, "contentDocument", {
      value: childWin.document,
      configurable: true,
    });
    const prevCleanup = cleanup;
    cleanup = () => {
      prevCleanup?.();
      void childWin.close();
    };

    const before = previewFrameAllowed("cov-1", "before", 2_000, true, previewCandidateSelector);
    expect(before).toEqual({ verdict: true, checked: 3, ownChecked: 2 });
    const after = previewFrameAllowed("cov-1", "after", 2_000, true, previewCandidateSelector);
    expect(after).toEqual({ verdict: true, checked: 3, ownChecked: 2 });
  });

  it("counts hidden candidates inside hidden same-origin iframes without falsely blocking capture", () => {
    const dom = withDom('<iframe id="h" style="display:none"></iframe>');
    cleanup = dom.restore;
    const iframe = dom.window.document.getElementById("h") as unknown as HTMLIFrameElement;
    const childWin = new Window({ url: "https://example.test/hidden-child" });
    childWin.document.write('<input type="password" style="display:none">');
    Object.defineProperty(iframe, "contentDocument", {
      value: childWin.document,
      configurable: true,
    });
    const prevCleanup = cleanup;
    cleanup = () => {
      prevCleanup?.();
      void childWin.close();
    };

    const before = previewFrameAllowed(
      "cov-hidden",
      "before",
      2_000,
      true,
      previewCandidateSelector,
    );
    expect(before).toEqual({ verdict: true, checked: 2, ownChecked: 1 });
    const after = previewFrameAllowed("cov-hidden", "after", 2_000, true, previewCandidateSelector);
    expect(after).toEqual({ verdict: true, checked: 2, ownChecked: 1 });
  });
});

describe("previewDomTreeAllows", () => {
  it("blocks sensitive fields inside closed shadow roots while ignoring user-agent shadow roots", () => {
    expect(
      previewDomTreeAllows({
        nodeName: "#document",
        children: [
          {
            nodeName: "INPUT",
            attributes: ["type", "text"],
            shadowRoots: [
              {
                nodeName: "#document-fragment",
                shadowRootType: "user-agent",
                children: [{ nodeName: "DIV", attributes: ["autocomplete", "one-time-code"] }],
              },
            ],
          },
        ],
      }),
    ).toBe(true);

    expect(
      previewDomTreeAllows({
        nodeName: "#document",
        children: [
          {
            nodeName: "DIV",
            shadowRoots: [
              {
                nodeName: "#document-fragment",
                shadowRootType: "closed",
                children: [
                  {
                    nodeName: "INPUT",
                    attributes: ["type", "text", "autocomplete", "one-time-code"],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe(false);
  });

  it("fails closed on any author closed shadow root (even without static sensitive inputs)", () => {
    expect(
      previewDomTreeAllows({
        nodeName: "#document",
        children: [
          {
            nodeName: "PAYMENT-BOX",
            shadowRoots: [
              {
                nodeName: "#document-fragment",
                shadowRootType: "closed",
                children: [{ nodeName: "DIV" }],
              },
            ],
          },
        ],
      }),
    ).toBe(false);

    expect(
      previewDomTreeAllows({
        nodeName: "#document",
        children: [
          {
            nodeName: "OPEN-WIDGET",
            shadowRoots: [
              {
                nodeName: "#document-fragment",
                shadowRootType: "open",
                children: [{ nodeName: "DIV" }],
              },
            ],
          },
        ],
      }),
    ).toBe(true);
  });
});
