// @vitest-environment happy-dom
import { commandRequestView, type RequestView } from "@opensteer/client/host";
import { MockHostClient, mockAgentPhoneAccessRequest } from "@opensteer/client/mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutPanes, type LayoutPhone } from "../../test-support/layout-phones.js";
import { layout, layoutWindow, textElement } from "../../test-support/yoga-frames.js";

/*
 * The card an agent's command is reviewed on, over the composer of a task, laid out by React
 * Native's own layout engine: however long its list, it ends under the page's bar, both answers
 * stand in it, and what is asked can be read to its end, which is what wakes Allow.
 */

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => vi.fn() }));
vi.mock("../screens/account-sign-in-sheet.js", () => ({
  AccountSignInSheet: () => null,
  AccountSignInAside: () => null,
  AccountSignInStep: () => null,
}));
vi.mock("../navigation-ref.js", () => ({ navigationRef: { isReady: () => false } }));
vi.mock("../screens/settings-interface.js", () => ({ useInterfaceSetting: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("./access-receipt.js", () => ({ AccessReceipt: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: async () => undefined,
}));

const { CommandRequestCard } = await import("./command-request-card.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  root = host = undefined;
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const lines = Array.from(
  { length: 16 },
  (_, index) => `• Files and commands on “Computer ${index + 1}”, without asking`,
);
const headline = "Change what the connected agent “Research” can use on every computer you have";

/** The room the composer leaves over its resting bar: 16 around the card, 57 for the bar. */
const cardRoom = (phone: LayoutPhone) =>
  phone.window.height - phone.header - phone.insets.bottom - 73;

async function draw(phone: LayoutPhone, fontScale: number, kind: "access" | "full" | "screen") {
  Object.assign(layoutWindow, phone.window, { fontScale });
  host = new MockHostClient({ accessAsks: "files", latencyMs: 0 });
  await host.load();
  const { request: asked } = host
    .getSnapshot()
    .waitingRequests.find(({ request }) => request.originatingThreadId && request.command)!;
  const command = {
    ...asked.command!,
    words: { lines, paths: asked.command!.words?.paths ?? [] },
    ...(kind === "full"
      ? {
          type: "connection.update",
          sentence: headline,
          command: { type: "connection.update", connectionId: "mcn_1", grant: { tasks: true } },
        }
      : {}),
  };
  const request =
    kind === "screen"
      ? mockAgentPhoneAccessRequest
      : ({ ...asked, command } as unknown as RequestView);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <CommandRequestCard
        deploymentId="dep_1"
        disabled={false}
        docked={false}
        hostClient={host!}
        request={request}
        room={cardRoom(phone)}
        view={commandRequestView(request)!}
      />,
    ),
  );
  const frames = await layout(container, { ...phone.window, width: phone.window.width - 16 });
  return { container, frames };
}

it("fits the screen warning and both answers at the narrowest width", async () => {
  const phone = layoutPanes[0]!;
  const { container, frames } = await draw(phone, 1, "screen");
  const card = frames.frame(container.firstElementChild!);
  for (const label of [
    "It sees the whole screen and taps as you, in every app.",
    "Not now",
    "Always allow",
  ]) {
    const box = frames.frame(textElement(container, label));
    expect(box.x).toBeGreaterThanOrEqual(card.x);
    expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
    expect(box.y + box.height).toBeLessThanOrEqual(card.y + card.height);
  }
});

describe.each(["access", "full"] as const)("a long %s card over a composer", (kind) => {
  const title = kind === "full" ? headline : "Let this task use files and commands";
  it.each(
    layoutPanes.flatMap((phone) =>
      [1, 1.35, 3.571].map((scale) => [phone.name, scale, phone] as const),
    ),
  )("fits %s at text size %s", async (_name, scale, phone) => {
    const { container, frames } = await draw(phone, scale, kind);
    const card = frames.frame(container.firstElementChild!);
    expect(card.height).toBeLessThanOrEqual(cardRoom(phone) + 0.5);
    for (const label of kind === "full" ? ["Not now", "Allow"] : ["Not now", "Always allow"]) {
      const answer = frames.frame(textElement(container, label));
      expect(answer.y, label).toBeGreaterThanOrEqual(card.y);
      expect(answer.y + answer.height, label).toBeLessThanOrEqual(card.y + card.height);
    }
    // The question starts in the card, never over its top where nothing could scroll it back.
    expect(frames.frame(textElement(container, title)).y).toBeGreaterThanOrEqual(card.y);
    // Enough of the list to read a line of it, which has to be scrolled to its end for Allow.
    const list = container.querySelector('[data-rn="ScrollView"]')!;
    expect(frames.frame(list).height).toBeGreaterThanOrEqual(40);
  });
});
