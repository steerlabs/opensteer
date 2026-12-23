// @vitest-environment happy-dom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { Dialog } from "./dialog.js";
import { Popover } from "./popover.js";
import { PopUpProvider, usePopUps } from "./pop-up.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

/** The app's root, as index.html has it, with a titlebar a layer can lie over. */
function renderInApp(node: React.ReactNode): HTMLElement {
  const app = document.createElement("div");
  app.id = "root";
  document.body.append(app);
  const root = createRoot(app);
  roots.push(root);
  act(() => root.render(node));
  return app;
}

/**
 * The window moves by `app-region`, resolved in document order: a layer over the window must come
 * after the app, or a titlebar later in the document keeps its clicks (desktop.css, "Moving the
 * window"). Each layer is drawn at the end of the document, outside the app, wherever it opens.
 */
function expectAfterTheApp(app: HTMLElement, layer: Element | null) {
  expect(layer).not.toBeNull();
  expect(app.contains(layer)).toBe(false);
  expect(layer?.parentElement).toBe(document.body);
  expect(app.compareDocumentPosition(layer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

it("draws a dialog after the app", () => {
  const app = renderInApp(
    <header className="topbar">
      <Dialog onClose={() => {}} title="Settings">
        <button type="button">Passwords</button>
      </Dialog>
    </header>,
  );
  expectAfterTheApp(app, document.querySelector(".dialog-layer"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Passwords");
});

it("draws a dialog opened from a dialog inside it, already over the window", () => {
  const app = renderInApp(
    <Dialog large onClose={() => {}} title="Settings">
      <div className="settings-layout">
        <Dialog onClose={() => {}} title="Add a device">
          <button type="button">Add</button>
        </Dialog>
      </div>
    </Dialog>,
  );
  const [outer, inner] = document.querySelectorAll(".dialog-layer");
  expectAfterTheApp(app, outer!);
  // Settings dresses what opens from it, and only what is inside it can wear its look.
  expect(inner?.closest(".settings-layout")).not.toBeNull();
  expect(outer?.contains(inner!)).toBe(true);
  expect(inner?.textContent).toContain("Add");
});

it("draws a menu after the app", () => {
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const app = renderInApp(
    <Popover anchor={anchor} label="Task" onClose={() => {}}>
      <button type="button">Rename</button>
    </Popover>,
  );
  expectAfterTheApp(app, document.querySelector(".popover"));
});

it("draws a pop-up after the app", () => {
  function Confirm() {
    const popUps = usePopUps();
    useEffect(() => popUps.done("Saved"), [popUps]);
    return null;
  }
  const app = renderInApp(
    <PopUpProvider>
      <Confirm />
    </PopUpProvider>,
  );
  expectAfterTheApp(app, document.querySelector(".pop-ups"));
  expect(document.querySelector(".pop-up")?.textContent).toContain("Saved");
});
