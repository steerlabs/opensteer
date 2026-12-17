// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const goBack = vi.hoisted(() => vi.fn());

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (input: { default?: unknown }) => input.default },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(value: T) => value },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack }) }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/fit-sheet.js", () => ({ useFitSheetHeight: () => 800 }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({ useGutter: () => 16 }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));

const { AsleepTipsScreen } = await import("./asleep-tips.js");
const { asleepTips } = await import("../computers/asleep-words.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Can't wake it?", () => {
  it("says what to try, naming the computer, and closes from its bar", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(<AsleepTipsScreen route={{ params: { name: "Alex's Mac mini" } } as never} />),
      );
      expect(container.querySelector("h1")?.textContent).toBe("Can't wake it?");
      expect([...container.querySelectorAll("p")].map((line) => line.textContent)).toEqual([
        "Wake Alex's Mac mini, or open its lid.",
        "Check it's on and online.",
        "Or sign in on another computer to run your agents there.",
      ]);
      expect(container.textContent).not.toMatch(/host|main computer|deployment/iu);
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click(),
      );
      expect(goBack).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
    }
  });

  it("says your computer when it has no name a sentence can hold", () => {
    expect(asleepTips(null)[0]?.text).toBe("Wake your computer, or open its lid.");
    expect(asleepTips("A computer named far too long to say")[0]?.text).toBe(
      "Wake your computer, or open its lid.",
    );
  });
});
