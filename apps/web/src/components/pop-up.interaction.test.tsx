// @vitest-environment happy-dom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PopUpProvider,
  usePopUpPlacement,
  usePopUps,
  useStandingPopUp,
  type PopUp,
  type PopUps,
} from "./pop-up.js";

/*
 * What can go wrong: a pop-up leaves while somebody is reading it or while the window is behind
 * another; a failure leaves by itself; the keyboard has no way in, or loses its place on the way
 * out; a screen reader is not told; what stands for a question stays once it is answered.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let popUps: PopUps;
let visible = true;

beforeEach(() => {
  vi.useFakeTimers();
  visible = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => visible);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
    visible ? "visible" : "hidden",
  );
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Holder({ standing }: { readonly standing: PopUp | null }) {
  const held = usePopUps();
  useEffect(() => {
    popUps = held;
  }, [held]);
  useStandingPopUp("question", standing);
  return <button id="work">Work</button>;
}
function render(standing: PopUp | null = null) {
  if (!root) root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root!.render(
      <PopUpProvider>
        <Holder standing={standing} />
      </PopUpProvider>,
    ),
  );
}
const cards = () => [...document.querySelectorAll<HTMLElement>(".pop-up")];
const titles = () => cards().map((card) => card.querySelector(".pop-up__title")?.textContent);
const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });
const key = (target: EventTarget, name: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  });

it("uses the full access layout only when requested, even with the same action and title", () => {
  const ordinary = { title: "Ready", action: { label: "Disconnect", run: vi.fn() } };
  render(ordinary);
  expect(cards()[0]!.hasAttribute("data-layout")).toBe(false);
  render({ ...ordinary, layout: "agent-access" });
  expect(cards()[0]!.dataset["layout"]).toBe("agent-access");
  render(ordinary);
  expect(cards()[0]!.hasAttribute("data-layout")).toBe(false);
});

it("keeps the standing notice’s room while a short confirmation takes its place", () => {
  const room = () => document.documentElement.style.getPropertyValue("--standing-pop-up-bottom");
  const box = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  box.mockReturnValue(new DOMRect(0, 94, 288, 160));
  render({ title: "Connected", layout: "agent-access", stays: true });
  expect(room()).toBe("254px");

  box.mockReturnValue(new DOMRect(0, 94, 288, 44));
  act(() => popUps.done("Saved"));
  expect(titles()).toEqual(["Saved"]);
  expect(room()).toBe("254px");

  box.mockReturnValue(new DOMRect(0, 94, 288, 160));
  wait(5_000);
  expect(titles()).toEqual(["Connected"]);
  expect(room()).toBe("254px");

  act(() => popUps.done("Saved"));
  render(null);
  expect(titles()).toEqual(["Saved"]);
  expect(room()).toBe("");
});

it("shows one notice at a time under Settings, and takes room for that one alone", () => {
  const room = () => document.documentElement.style.getPropertyValue("--standing-pop-up-foot");
  // A confirmation and the notice below it, 24px above the window's foot.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, window.innerHeight - 142, 448, 118),
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(66);
  function UnderSettings({ standing }: { readonly standing: PopUp | null }) {
    const place = usePopUpPlacement();
    useEffect(() => place?.({ element: document.body, at: "settings" }), [place]);
    return <Holder standing={standing} />;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (standing: PopUp | null) =>
    act(() =>
      root!.render(
        <PopUpProvider>
          <UnderSettings standing={standing} />
        </PopUpProvider>,
      ),
    );
  show(null);
  expect(room()).toBe("");
  act(() => popUps.done("Saved"));
  expect(room()).toBe("");
  act(() => popUps.failed("Not sent"));
  show({ title: "Connected", layout: "agent-access" });
  expect(titles()).toEqual(["Saved", "Connected"]);
  expect(room()).toBe("90px");
  wait(5_000);
  expect(titles()).toEqual(["Connected"]);
  expect(room()).toBe("90px");
  show(null);
  expect(titles()).toEqual(["Not sent"]);
  expect(room()).toBe("90px");
  act(() => cards()[0]!.querySelector<HTMLElement>(".pop-up__close")!.click());
  expect(room()).toBe("");
});

it("leaves by itself, but never while it is hovered, focused or behind another window", () => {
  render();
  act(() => popUps.done("Saved"));
  act(() => {
    cards()[0]!.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  });
  wait(60_000);
  expect(titles()).toEqual(["Saved"]);
  act(() => {
    cards()[0]!.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
  });

  act(() => {
    cards()[0]!.querySelector("button")!.focus();
  });
  wait(60_000);
  expect(titles()).toEqual(["Saved"]);
  act(() => {
    document.querySelector<HTMLElement>("#work")!.focus();
  });

  visible = false;
  act(() => {
    window.dispatchEvent(new Event("blur"));
  });
  wait(60_000);
  expect(titles()).toEqual(["Saved"]);
  visible = true;
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  wait(5_000);
  expect(titles()).toEqual([]);
});

it("keeps a failure until it is closed, says why, and announces it at once", () => {
  render();
  act(() =>
    popUps.failed({
      title: "Couldn’t close this tab.",
      detail: "The computer is unavailable right now.",
      action: { label: "Try again", run: () => undefined },
    }),
  );
  wait(600_000);
  const [card] = cards();
  expect(card!.getAttribute("role")).toBe("alert");
  expect(card!.textContent).toContain("The computer is unavailable right now.");
  expect([...card!.querySelectorAll("button")].map((each) => each.textContent)).toEqual([
    "Try again",
    "",
  ]);
  act(() => card!.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
  expect(titles()).toEqual([]);
});

it("is reached with F6 and gives the focus back when it is closed with Escape", async () => {
  render();
  act(() => popUps.failed("Couldn’t save."));
  const work = document.querySelector<HTMLElement>("#work")!;
  act(() => work.focus());
  await key(work, "F6");
  expect(cards()[0]!.contains(document.activeElement)).toBe(true);
  await key(document.activeElement!, "F6");
  expect(document.activeElement).toBe(work);
  await key(work, "F6");
  await key(document.activeElement!, "Escape");
  expect(titles()).toEqual([]);
  expect(document.activeElement).toBe(work);
});

it("stands for a question until it is answered, and closed, stays away until it says more", () => {
  const ask: PopUp = { title: "Send the reply?", detail: "Claude", tone: "asking" };
  render(ask);
  wait(600_000);
  expect(titles()).toEqual(["Send the reply?"]);
  act(() => {
    cards()[0]!.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
  });
  render({ ...ask });
  expect(titles()).toEqual([]);
  render({ ...ask, title: "Send the reply to Ana?" });
  expect(titles()).toEqual(["Send the reply to Ana?"]);
  render(null);
  expect(titles()).toEqual([]);
});

it("keeps unanswered questions queued while a compact Home shows one notice", () => {
  function Home() {
    const place = usePopUpPlacement();
    useEffect(() => place?.({ element: document.body, at: "foot", compact: true }), [place]);
    return <Holder standing={null} />;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root!.render(
      <PopUpProvider>
        <Home />
      </PopUpProvider>,
    ),
  );
  const answer = vi.fn();
  act(() => {
    popUps.show("continue", {
      title: "Continue?",
      tone: "asking",
      action: { label: "Yes", run: answer },
    });
    popUps.failed("Not sent");
    popUps.done("Saved");
  });
  expect(titles()).toEqual(["Saved"]);
  wait(60_000);
  expect(titles()).toEqual(["Not sent"]);
  act(() => cards()[0]!.querySelector<HTMLElement>(".pop-up__close")!.click());
  expect(titles()).toEqual(["Continue?"]);
  act(() => cards()[0]!.querySelector<HTMLElement>(".pop-up__action")!.click());
  expect(answer).toHaveBeenCalledTimes(1);
  expect(titles()).toEqual([]);
});
