// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { AwayScreen, lastSeenWords } from "./away-screen.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

const text = () => document.body.textContent ?? "";
function button(label: string) {
  const match = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (!match) throw new Error(`Missing ${label} in ${text()}`);
  return match;
}
const query = (label: string) =>
  [...document.querySelectorAll("button")].find((entry) => entry.textContent === label);

async function show(props: Partial<ComponentProps<typeof AwayScreen>> = {}) {
  const onRetry = vi.fn();
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  await act(async () =>
    root!.render(
      <AwayScreen
        detail="Wake it to use your agents."
        lastSeenAt={null}
        onRetry={onRetry}
        title="Studio Mac is asleep"
        {...props}
      />,
    ),
  );
  return { onRetry };
}

describe("the away screen", () => {
  it("says the computer is asleep, with Try again and how to wake it", async () => {
    const { help } = mainComputerAwayWords("Studio Mac");
    const { onRetry } = await show({ help: <p>More help</p>, helpIn: "dialog", tips: help });
    expect(text()).toContain("Studio Mac is asleep");
    expect(text()).toContain("Wake it to use your agents.");
    await act(async () => button("Try again").click());
    expect(onRetry).toHaveBeenCalledOnce();
    await act(async () => button("Can’t wake it?").click());
    // The help every app shows for an asleep computer, in the desktop app's dialog.
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(help.label);
    for (const tip of help.tips) expect(dialog?.textContent).toContain(tip);
    expect(dialog?.textContent).toContain("More help");
    await act(async () => button("OK").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("opens the help it is given in a dialog when asked to, as the desktop app does", async () => {
    const help = { label: "Still can’t reach it?", tips: ["Update Opensteer on it if it asks."] };
    await show({ helpIn: "dialog", tips: help, title: "Studio Mac can’t be reached" });
    expect(button("Try again").className).not.toContain("btn--primary");
    await act(async () => button("Still can’t reach it?").click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Update Opensteer on it if it asks.");
    expect(dialog?.textContent).not.toContain("Check that it’s on");
  });

  it("holds Try again while it is trying, without taking it out of the tab order", async () => {
    const { onRetry } = await show({ retrying: true });
    const trying = button("Trying…");
    expect(trying.getAttribute("aria-busy")).toBe("true");
    expect(trying.disabled).toBe(false);
    await act(async () => trying.click());
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("offers no waking tips when the computer was signed out instead", async () => {
    await show({ signedOut: true, title: "Opensteer is paused on Studio Mac" });
    expect(query("Can’t wake it?")).toBeUndefined();
    expect(query("Try again")).toBeDefined();
  });

  it("offers no help of its own when it is given none", async () => {
    await show({ helpIn: "dialog" });
    expect(text()).toContain("Studio Mac is asleep");
    expect(query("Can’t wake it?")).toBeUndefined();
    expect([...document.querySelectorAll("button")].map((entry) => entry.textContent)).toEqual([
      "Try again",
    ]);
  });

  it("in a browser, opens its help in place, with what else the screen offers", async () => {
    const words = mainComputerAwayWords("Studio Mac");
    await show({ suggestion: <p>Want agents that are always on?</p>, tips: words.help });
    const toggle = button("Can’t wake it?");
    const tips = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(tips.hidden).toBe(true);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(tips.hidden).toBe(false);
    expect(tips.textContent).toContain("Open Opensteer on it.");
    expect(tips.textContent).toContain("Want agents that are always on?");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Try again is the screen's one primary move.
    expect(button("Try again").className).toContain("btn--primary");
    await act(async () => toggle.click());
    expect(tips.hidden).toBe(true);
  });

  it("shows a Cloud Computer as a cloud, never asleep, with its own help", async () => {
    const words = mainComputerAwayWords("k7q2", false, { home: "cloud" });
    await show({ detail: words.detail, home: "cloud", tips: words.help, title: words.title });
    expect(text()).toContain("Your Cloud Computer isn’t responding");
    expect(document.querySelector(".away-art__badge")).toBeNull();
    expect(query("Can’t wake it?")).toBeUndefined();
    await act(async () => button("Still not working?").click());
    expect(text()).toContain("We haven’t checked your latest files yet.");
    expect(text()).toContain("If this keeps happening, contact support from opensteer.com/help.");
  });
});

describe("when it was last seen", () => {
  const now = new Date(2026, 11, 16, 18, 0);
  it("says the time today, yesterday, a weekday this week, then a date", () => {
    const today = new Date(2026, 11, 16, 9, 40).getTime();
    expect(lastSeenWords(today, now)).toBe(
      `Last seen ${new Date(today).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`,
    );
    expect(lastSeenWords(new Date(2026, 11, 15, 23, 0).getTime(), now)).toBe("Last seen yesterday");
    const monday = new Date(2026, 11, 14, 12, 0);
    expect(lastSeenWords(monday.getTime(), now)).toBe(
      `Last seen ${monday.toLocaleDateString(undefined, { weekday: "long" })}`,
    );
    const march = new Date(2026, 2, 3, 12, 0);
    expect(lastSeenWords(march.getTime(), now)).toBe(
      `Last seen ${march.toLocaleDateString(undefined, { month: "long", day: "numeric" })}`,
    );
  });

  it("says nothing when it was never seen, or the clock is off", () => {
    expect(lastSeenWords(null, now)).toBeNull();
    expect(lastSeenWords(Number.NaN, now)).toBeNull();
    expect(lastSeenWords(new Date(2026, 11, 18).getTime(), now)).toBeNull();
  });
});
