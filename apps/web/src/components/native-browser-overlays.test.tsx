// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DesktopBrowserPresentationTargetSchema } from "@opensteer/protocol/desktop";
import { NativeBrowserOverlay, nativeBrowserPresented } from "./native-browser-overlays.js";
import { Popover } from "./popover.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function isStyleRule(rule: CSSRule): rule is CSSStyleRule {
  return "selectorText" in rule && "style" in rule;
}

function loadIndexCss(): string {
  const inline = (relativePath: string): string =>
    readFileSync(`apps/web/src/styles/${relativePath}`, "utf8").replace(
      /@import\s+"\.\/([\w-]+\.css)";/g,
      (_, file: string) => inline(file),
    );
  return inline("index.css");
}

it("stops the document sampling its backdrop while a native page shows through it", () => {
  const style = document.createElement("style");
  style.textContent = ["tokens.css", "voice.css", "watch.css", "desktop.css"]
    .map((file) => readFileSync(`apps/web/src/styles/${file}`, "utf8"))
    .join("\n");
  document.head.append(style);
  // happy-dom cannot evaluate prefers-reduced-transparency; exercise the glass material,
  // which only leaf floats carry (the voice island can hold a menu, so it is opaque).
  const blur = "blur(20px)";
  document.documentElement.style.setProperty("--blur-glass", blur);
  // happy-dom caches computed style across ancestor class changes: read fresh elements.
  const backdrop = (className: string) => {
    const element = document.createElement("div");
    element.className = className;
    document.body.append(element);
    const filter = getComputedStyle(element).backdropFilter;
    element.remove();
    return filter;
  };

  try {
    expect(backdrop("computer-watch__status--over")).toBe(blur);

    nativeBrowserPresented(
      DesktopBrowserPresentationTargetSchema.parse({
        presentationId: crypto.randomUUID(),
        revision: 1,
      }),
    );
    expect(backdrop("computer-watch__status--over")).toBe("none");

    nativeBrowserPresented(null);
    expect(backdrop("computer-watch__status--over")).toBe(blur);
  } finally {
    nativeBrowserPresented(null);
    document.documentElement.style.removeProperty("--blur-glass");
    style.remove();
  }
});

it("keeps the entire ancestor chain of a placed native well transparent while painting chrome opaque", () => {
  const style = document.createElement("style");
  style.textContent = loadIndexCss();
  document.head.append(style);

  // happy-dom does not parse color-mix() into computed backgroundColor; pin the
  // sheet/surface tokens to concrete hex values so opaque vs transparent is real.
  document.documentElement.style.setProperty("--bg", "#080808");
  document.documentElement.style.setProperty("--fill-sheet", "#141416");
  document.documentElement.style.setProperty("--surface-elevated", "#111113");

  const root = document.createElement("div");
  root.id = "root";
  document.body.append(root);

  const buildTree = (placeClass: string, placed: boolean) => {
    root.innerHTML = `
      <div class="app-shell">
        <main class="app-shell__main">
          <div class="workspace workspace--work">
            <div class="workspace__middle">
              <section class="place ${placeClass}">
                <div class="tab-agent-status">Agent working</div>
                <div class="browser-view browser-view--native">
                  <div class="browser-toolbar surface-row"></div>
                  <div class="browser-return-note-band">
                    <div class="browser-return-note">Reloaded</div>
                  </div>
                  <div class="browser-passkey-bar">Passkey</div>
                  <div class="browser-stage" data-native="true">
                    <div class="browser-native-well${placed ? " is-placed" : ""}">
                      <div class="browser-page-hole"></div>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          </div>
        </main>
      </div>
    `;
    return {
      place: root.querySelector<HTMLElement>(".place")!,
      agentStatus: root.querySelector<HTMLElement>(".tab-agent-status")!,
      view: root.querySelector<HTMLElement>(".browser-view")!,
      toolbar: root.querySelector<HTMLElement>(".browser-toolbar")!,
      returnBand: root.querySelector<HTMLElement>(".browser-return-note-band")!,
      passkeyBar: root.querySelector<HTMLElement>(".browser-passkey-bar")!,
      stage: root.querySelector<HTMLElement>(".browser-stage")!,
      well: root.querySelector<HTMLElement>(".browser-native-well")!,
      hole: root.querySelector<HTMLElement>(".browser-page-hole")!,
    };
  };

  try {
    nativeBrowserPresented(
      DesktopBrowserPresentationTargetSchema.parse({
        presentationId: crypto.randomUUID(),
        revision: 1,
      }),
    );

    // Works for .place--page (current) and any future place kind class name:
    // transparency is driven structurally by .browser-native-well.is-placed.
    for (const placeClass of ["place--page", "place--tab", "place--future-kind"]) {
      const nodes = buildTree(placeClass, true);
      const isClearColor = (color: string) => color === "" || color === "transparent";
      for (const ancestor of [
        document.documentElement,
        document.body,
        root,
        root.querySelector<HTMLElement>(".app-shell")!,
        root.querySelector<HTMLElement>(".app-shell__main")!,
        root.querySelector<HTMLElement>(".workspace")!,
        root.querySelector<HTMLElement>(".workspace__middle")!,
        nodes.place,
        nodes.view,
        nodes.stage,
        nodes.well,
        nodes.hole,
      ]) {
        const computed = getComputedStyle(ancestor);
        expect(
          isClearColor(computed.backgroundColor),
          `${ancestor.className || ancestor.tagName} backgroundColor=${computed.backgroundColor}`,
        ).toBe(true);
        if (ancestor !== nodes.place) {
          expect(
            computed.backgroundImage,
            `${ancestor.className || ancestor.tagName} backgroundImage`,
          ).toMatch(/^(|none|initial)$/);
        } else {
          // .place must match an explicit stylesheet rule that clears its opaque
          // workspace.css fill down to --light-sheet (catches dead class selectors
          // like the old .place--browser regression).
          const rules = [...(style.sheet?.cssRules ?? [])]
            .filter(isStyleRule)
            .filter(
              (rule) =>
                nodes.place.matches(rule.selectorText) &&
                rule.style.getPropertyValue("background") === "var(--light-sheet)",
            );
          expect(rules.length, `${placeClass} should clear opaque sheet fill`).toBeGreaterThan(0);
          expect(computed.background).not.toContain("#141416");
        }
      }

      // Non-stage chrome strips inside the transparent sheet paint their own opaque ground.
      for (const chrome of [nodes.agentStatus, nodes.toolbar, nodes.returnBand]) {
        expect(getComputedStyle(chrome).backgroundColor, chrome.className).toBe("#141416");
      }
      expect(getComputedStyle(nodes.passkeyBar).backgroundColor, "browser-passkey-bar").toBe(
        "#111113",
      );
    }

    // Before placement (no .is-placed), the sheet does not clear its opaque fill
    // and the stage/well stay opaque.
    const unplaced = buildTree("place--page", false);
    const unplacedClearingRules = [...(style.sheet?.cssRules ?? [])]
      .filter(isStyleRule)
      .filter(
        (rule) =>
          unplaced.place.matches(rule.selectorText) &&
          rule.style.getPropertyValue("background") === "var(--light-sheet)",
      );
    expect(unplacedClearingRules).toHaveLength(0);
    expect(getComputedStyle(unplaced.stage).backgroundColor).toBe("#111113");
    expect(getComputedStyle(unplaced.well).backgroundColor).toBe("#111113");
  } finally {
    nativeBrowserPresented(null);
    document.documentElement.style.removeProperty("--bg");
    document.documentElement.style.removeProperty("--fill-sheet");
    document.documentElement.style.removeProperty("--surface-elevated");
    root.remove();
    style.remove();
  }
});

it("mounts a nested overlay immediately once appView is already acknowledged in front", async () => {
  const acquires: { readonly id: string; readonly resolve: () => void }[] = [];
  const released: string[] = [];
  const original = window.opensteerDesktop;
  Object.defineProperty(window, "opensteerDesktop", {
    configurable: true,
    value: {
      browserPresentation: {
        acquireOverlay: vi.fn(
          ({ overlayId }: { overlayId: string }) =>
            new Promise<void>((resolve) => {
              acquires.push({ id: overlayId, resolve });
            }),
        ),
        releaseOverlay: vi.fn(async ({ overlayId }: { overlayId: string }) => {
          released.push(overlayId);
        }),
      },
    },
  });

  const host = document.createElement("div");
  document.body.append(host);
  const reactRoot = createRoot(host);

  try {
    nativeBrowserPresented(
      DesktopBrowserPresentationTargetSchema.parse({
        presentationId: crypto.randomUUID(),
        revision: 1,
      }),
    );

    // First overlay waits for main acknowledgement before painting.
    act(() => {
      reactRoot.render(
        <NativeBrowserOverlay>
          <div data-test="outer" />
        </NativeBrowserOverlay>,
      );
    });
    expect(host.querySelector('[data-test="outer"]')).toBeNull();
    expect(acquires).toHaveLength(1);

    await act(async () => {
      acquires[0]!.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-test="outer"]')).not.toBeNull();

    // Nested overlay (e.g. submenu) mounts synchronously without waiting on IPC,
    // while still registering its own overlay token with main.
    act(() => {
      reactRoot.render(
        <NativeBrowserOverlay>
          <div data-test="outer" />
          <NativeBrowserOverlay>
            <div data-test="inner" />
          </NativeBrowserOverlay>
        </NativeBrowserOverlay>,
      );
    });
    expect(acquires).toHaveLength(2);
    expect(host.querySelector('[data-test="inner"]')).not.toBeNull();

    // Closing both releases both tokens cleanly and resets acknowledged state.
    act(() => {
      reactRoot.render(null);
    });
    expect(released).toHaveLength(2);
    expect(new Set(released)).toEqual(new Set([acquires[0]!.id, acquires[1]!.id]));

    // Next fresh overlay waits for acknowledgement again.
    act(() => {
      reactRoot.render(
        <NativeBrowserOverlay>
          <div data-test="fresh" />
        </NativeBrowserOverlay>,
      );
    });
    expect(host.querySelector('[data-test="fresh"]')).toBeNull();
    expect(acquires).toHaveLength(3);
  } finally {
    act(() => reactRoot.unmount());
    nativeBrowserPresented(null);
    host.remove();
    Object.defineProperty(window, "opensteerDesktop", {
      configurable: true,
      value: original,
    });
  }
});

it("switches between toolbar popovers in one click while still swallowing clicks over the native stage", async () => {
  const activeOverlays = new Set<string>();
  const events: string[] = [];
  const original = window.opensteerDesktop;
  Object.defineProperty(window, "opensteerDesktop", {
    configurable: true,
    value: {
      browserPresentation: {
        acquireOverlay: vi.fn(async ({ overlayId }: { overlayId: string }) => {
          activeOverlays.add(overlayId);
          events.push(`acquire:${activeOverlays.size}`);
        }),
        releaseOverlay: vi.fn(async ({ overlayId }: { overlayId: string }) => {
          activeOverlays.delete(overlayId);
          events.push(`release:${activeOverlays.size}`);
        }),
      },
    },
  });

  const rect = {
    x: 20,
    y: 10,
    width: 28,
    height: 28,
    top: 10,
    left: 20,
    right: 48,
    bottom: 38,
    toJSON: () => ({}),
  } as DOMRect;
  const rectSpy = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    return {
      0: rect,
      length: 1,
      item: (i: number) => (i === 0 ? rect : null),
      [Symbol.iterator]: function* () {
        yield rect;
      },
    } as DOMRectList;
  });

  const frames: FrameRequestCallback[] = [];
  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });

  const stageClicks = vi.fn();

  function Harness() {
    const [open, setOpen] = useState<"first" | "second" | null>(null);
    const firstRef = useRef<HTMLButtonElement | null>(null);
    const secondRef = useRef<HTMLButtonElement | null>(null);
    return (
      <div className="browser-view browser-view--native">
        <div className="browser-toolbar">
          <button
            data-test="first-btn"
            onClick={() => setOpen((v) => (v === "first" ? null : "first"))}
            ref={firstRef}
            type="button"
          >
            First
          </button>
          <button
            data-test="second-btn"
            onClick={() => setOpen((v) => (v === "second" ? null : "second"))}
            ref={secondRef}
            type="button"
          >
            Second
          </button>
        </div>
        <div className="browser-stage" data-native="true" onClick={stageClicks}>
          <div className="browser-native-well is-placed">
            <div className="browser-page-hole" data-test="stage-hole" />
          </div>
        </div>
        {open === "first" && firstRef.current ? (
          <Popover
            anchor={firstRef.current}
            below
            className="popover--first"
            label="First"
            onClose={() => setOpen((v) => (v === "first" ? null : v))}
          >
            <button role="menuitem" type="button">
              One
            </button>
          </Popover>
        ) : null}
        {open === "second" && secondRef.current ? (
          <Popover
            anchor={secondRef.current}
            below
            className="popover--second"
            label="Second"
            onClose={() => setOpen((v) => (v === "second" ? null : v))}
          >
            <button role="menuitem" type="button">
              Two
            </button>
          </Popover>
        ) : null}
      </div>
    );
  }

  const host = document.createElement("div");
  document.body.append(host);
  const reactRoot = createRoot(host);

  try {
    nativeBrowserPresented(
      DesktopBrowserPresentationTargetSchema.parse({
        presentationId: crypto.randomUUID(),
        revision: 1,
      }),
    );

    act(() => {
      reactRoot.render(<Harness />);
    });

    const firstBtn = host.querySelector<HTMLButtonElement>('[data-test="first-btn"]')!;
    const secondBtn = host.querySelector<HTMLButtonElement>('[data-test="second-btn"]')!;
    const stageHole = host.querySelector<HTMLElement>('[data-test="stage-hole"]')!;

    // Open the first popover.
    await act(async () => {
      firstBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector(".popover--first")).not.toBeNull();
    expect(activeOverlays.size).toBe(1);

    // Click the second toolbar button while the first popover is open:
    // each browser event commits in order — pointerdown closes first (deferring
    // release while the pointer is down), pointerup queues rAF, and click opens
    // second immediately BEFORE rAF releases first, so appView never drops.
    act(() => {
      secondBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
    });
    expect(document.querySelector(".popover--first")).toBeNull();
    act(() => {
      secondBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    });
    await act(async () => {
      secondBtn.click();
      await Promise.resolve();
    });
    expect(document.querySelector(".popover--second")).not.toBeNull();

    // Flush rAF: first overlay releases while second stays held — active count never drops to 0.
    act(() => {
      while (frames.length) frames.shift()!(0);
    });
    expect(activeOverlays.size).toBe(1);
    expect(events).toEqual(["acquire:1", "acquire:2", "release:1"]);

    // Click over the live native stage: closes second popover AND swallows the click.
    act(() => {
      stageHole.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 2 }));
    });
    expect(document.querySelector(".popover--second")).toBeNull();
    act(() => {
      stageHole.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2 }));
    });
    act(() => {
      stageHole.click();
    });
    expect(stageClicks).not.toHaveBeenCalled();

    act(() => {
      while (frames.length) frames.shift()!(0);
    });
    expect(activeOverlays.size).toBe(0);
  } finally {
    act(() => reactRoot.unmount());
    nativeBrowserPresented(null);
    rafSpy.mockRestore();
    rectSpy.mockRestore();
    host.remove();
    Object.defineProperty(window, "opensteerDesktop", {
      configurable: true,
      value: original,
    });
  }
});
