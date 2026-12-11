// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import type { ComputerUseSessionSummary } from "@opensteer/protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutPhones, layoutTextSizes } from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  readingColumn,
  textElement,
  textFaults,
} from "../../test-support/yoga-frames.js";

/*
 * What is using a device now, as a row of the device's page: a native section's row holds it,
 * sized by its content. Laid out by React Native's own layout engine at the smallest phone and
 * beside iPhone Duo's vertical bar, at the smallest and largest text sizes. Nothing it says is
 * cut but the task's title, nothing breaks inside a word, and Stop stays whole beside it.
 */

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
// The block's other parts, which a session's row does not draw.
vi.mock("./app-mark.js", () => ({ MacAppIcon: () => null }));
vi.mock("./computer-app-approval.js", () => ({ useComputerAppApproval: () => ({}) }));
vi.mock("@opensteer/client/react", async (actual) => ({
  ...(await actual<typeof import("@opensteer/client/react")>()),
  useComputerUseStop: () => null,
}));

const { ComputerUseSessionRow } = await import("./computer-use-block.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const session = {
  actionCount: 3,
  apps: [{ bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" }],
  openedAt: "2026-09-21T00:00:00.000Z",
  runId: "run_00000000-0000-4000-8000-000000000001",
  sessionId: "cus_1",
  owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
  threadTitle: "Compare the quarterly budget drafts and send the summary",
} as unknown as ComputerUseSessionSummary;

describe("a live session on a device's page", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`reads whole with its Stop on ${phone.name}, at text size ${fontScale}`, async () => {
        Object.assign(layoutWindow, phone.window, { fontScale });
        const column = readingColumn(phone);
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        roots.push(root);
        await act(async () =>
          root.render(
            <View style={{ width: column }}>
              <ComputerUseSessionRow
                canRespond
                hostClient={{} as HostClient}
                machineName="Studio"
                onOpenOwner={() => undefined}
                session={session}
              />
            </View>,
          ),
        );
        const frames = await layout(container, phone.window);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        // The task's title is one line by design: the row opens it whole.
        expect(
          textFaults(frames, { column, preview: (words) => words === session.threadTitle }),
        ).toEqual([]);
        const row = frames.frame(container.querySelector('[data-rn="View"]')!);
        const stop = frames.frame(textElement(container, "Stop"));
        const holds = frames.frame(textElement(container, "Using Notes"));
        expect(inside(stop, row), "Stop is outside its row").toBe(true);
        expect(overlaps(stop, holds), "Stop is over what the session holds").toBe(false);
        // Flat in the native section's row, which is the card: the dot starts at the row's
        // leading edge, where the section's other rows start their words, and Stop ends at its
        // trailing edge, a finger's size.
        const stopButton = frames.frame(
          container.querySelector('[aria-label="Stop Using Notes on Studio"]')!,
        );
        const dot = frames.frame(
          container.querySelector('[data-rn="View"] [data-rn="View"] [data-rn="View"]')!,
        );
        expect(dot.x, "the session is inset in a card of its own").toBeCloseTo(row.x, 1);
        expect(stopButton.height).toBeGreaterThanOrEqual(44);
        if (fontScale === 1)
          expect(stopButton.x + stopButton.width).toBeCloseTo(row.x + row.width, 1);
      });
});
