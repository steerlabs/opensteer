// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerNotice, ComposerNoticeArea } from "./composer-notices.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
function render(node: React.ReactNode) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root!.render(node));
}

/** The order they are drawn in: the stack is a column whose cards carry their place. */
const drawn = () =>
  [...document.querySelectorAll<HTMLElement>(".composer-notices > .composer-notice")]
    .sort((left, right) => Number(left.style.order) - Number(right.style.order))
    .map((card) => card.dataset["about"]);

it("keeps one stack in one order, the computer first, whoever says a notice and wherever", () => {
  render(
    <ComposerNoticeArea>
      <ComposerNotice about="failed" title="Not sent." tone="failed" />
      <ComposerNoticeArea>
        <ComposerNotice about="usage" title="Codex is near its limit." />
        <ComposerNotice about="next" title="Your next message starts with a summary." />
      </ComposerNoticeArea>
      <ComposerNotice about="computer" title="Studio Mac is asleep" tone="waiting" />
    </ComposerNoticeArea>,
  );
  expect(document.querySelectorAll(".composer-notices")).toHaveLength(1);
  expect(drawn()).toEqual(["computer", "usage", "next", "failed"]);
});

it("announces a failure at once and anything else in its turn, with one action and Close", () => {
  const run = vi.fn();
  const close = vi.fn();
  render(
    <ComposerNoticeArea>
      <ComposerNotice
        about="failed"
        action={{ label: "Try again", run }}
        onClose={close}
        title="Couldn’t stop this task."
        tone="failed"
      />
      <ComposerNotice about="usage" title="Codex is near its limit." />
    </ComposerNoticeArea>,
  );
  const failed = document.querySelector<HTMLElement>('[data-about="failed"]')!;
  expect(failed.getAttribute("role")).toBe("alert");
  expect(document.querySelector('[data-about="usage"]')?.getAttribute("role")).toBe("status");
  const [action, dismiss] = failed.querySelectorAll("button");
  act(() => action!.click());
  act(() => dismiss!.click());
  expect(run).toHaveBeenCalledOnce();
  expect(dismiss!.getAttribute("aria-label")).toBe("Close");
  expect(close).toHaveBeenCalledOnce();
});
