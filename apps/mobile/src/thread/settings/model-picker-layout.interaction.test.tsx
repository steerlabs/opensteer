// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  textElement,
  type Rect,
} from "../../../test-support/yoga-frames.js";

/*
 * The AI picker, laid out by React Native's own layout engine on the narrowest phone and on
 * iPhone Duo's smaller screen, whose vertical bar stands over the sheet's right side, at the
 * default and the largest text size. What went wrong before, and must not again: the sheet's
 * pieces each kept to their own edges — the bar to the safe area, the agents' rail past it under
 * the vertical bar, the rows to a gutter of their own — so on iPhone Duo the sheet read as
 * misaligned columns beside a dead strip. Here everything in the sheet keeps to one column,
 * inside the safe area, and the rail stops where the vertical bar starts.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
}));

vi.mock(
  "react-native",
  async () => (await import("../../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  useSafeAreaInsets: () => geometry.insets,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("../../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("../../ui/screen.js", () => ({
  useCenteredContentInsets: (options?: { left?: number; right?: number }) => ({
    paddingLeft: (options?.left ?? 16) + geometry.insets.left,
    paddingRight: (options?.right ?? 16) + geometry.insets.right,
  }),
  useGutter: () => 16,
  useReadingColumn: () => ({ alignSelf: "center", width: "100%" }),
}));
vi.mock("../../ui/glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("../../ui/symbol.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { name: string; size?: number }) => (
      <View
        accessibilityLabel={`symbol:${props.name}`}
        style={{ height: props.size ?? 17, width: props.size ?? 17 }}
      />
    ),
  };
});
vi.mock("./engine-mark.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  const Mark = () => <View style={{ height: 16, width: 16 }} />;
  return { AccentDot: Mark, EngineMark: Mark, ProviderMark: Mark, StarMark: Mark };
});
vi.mock("../composer-menu.js", () => ({ NativeMenu: () => null }));
vi.mock("./reasoning-slider.js", () => ({ ReasoningSlider: () => null }));

const { SheetBar } = await import("../../ui/sheet-bar.js");
const { SheetGroup, SheetScroll } = await import("../../ui/sheet-scroll.js");
const { SearchField } = await import("../../ui/search-field.js");
const {
  ConversationLink,
  EngineRail,
  ModelChoice,
  ModelsHeader,
  OlderModels,
  ProviderHeader,
  RecoveryRow,
} = await import("./model-picker-view.js");
const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const engines = [
  { driverKind: "codex", inUse: true, name: "Codex", note: null, status: "ready" },
  { driverKind: "claude-code", inUse: false, name: "Claude Code", note: null, status: "ready" },
  { driverKind: "antigravity", inUse: false, name: "Antigravity", note: null, status: "ready" },
  {
    driverKind: "cursor",
    heading: "Sign in to use",
    inUse: false,
    name: "Cursor",
    note: "Sign in",
    status: "attention",
  },
] as const;
const models = ["Gemini 4 Neon", "Gemini 4 Carbon", "Orchestrator (Neon)"];
const provider = {
  expanded: true,
  key: "provider:google",
  older: [],
  olderShown: false,
  provider: {
    count: 15,
    id: "google",
    label: "Google AI Studio",
    setupMethodId: null,
    unavailableReason: null,
  },
  rows: [],
} as const;

/** The picker's first page as iOS draws it in a form sheet: its own top inset zero. */
async function draw(phone: LayoutPhone, fontScale: number, retained = false, connect = false) {
  geometry.insets = { ...phone.insets, top: 0 };
  geometry.frame = { height: phone.window.height, width: phone.window.width };
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={phone.window}>
        <SheetScroll bar={<SheetBar onClose={() => undefined} title="AI" />}>
          <SearchField
            label="Search all AIs"
            onChange={() => undefined}
            placeholder="Search all AIs"
            value=""
          />
          <EngineRail
            browsed="antigravity"
            engines={engines as never}
            favorites
            onEngine={() => undefined}
          />
          <RecoveryRow
            busy={false}
            connect={
              connect
                ? {
                    service: "ChatGPT",
                    computer: "Studio Mac",
                    label: "Connect ChatGPT",
                    onPress: () => undefined,
                  }
                : undefined
            }
            disabled={false}
            onPress={() => undefined}
            recovery={{
              action: { kind: "sign-in", label: "Sign in" },
              detail: "Sign in required",
              placement: { engineName: "Codex", driverKind: "codex" } as never,
              title: "Studio Mac",
            }}
          />
          <ModelsHeader
            disabled={false}
            freshness={{
              capturedAt: "2026-12-19T11:58:00.000Z",
              completeness: "complete",
              lastReadyAt: "2026-12-19T11:15:00.000Z",
              retained,
            }}
            now={Date.parse("2026-12-19T12:00:00.000Z")}
            onRefresh={() => undefined}
            refreshing={false}
          />
          <SheetGroup>
            <ProviderHeader
              disabled={false}
              onSignIn={() => undefined}
              onToggle={() => undefined}
              section={provider}
            />
            {models.map((title, index) => (
              <ModelChoice
                detail={index === 2 ? "Plans, then hands each step to Neon" : null}
                disabled={false}
                favorite={index === 1}
                isNew={index === 2}
                key={title}
                onFavorite={() => undefined}
                onPress={() => undefined}
                rowKey={title}
                selected={index === 0}
                title={title}
              />
            ))}
            <OlderModels count={12} onPress={() => undefined} shown={false} />
          </SheetGroup>
          <ConversationLink
            access="Full access"
            account="demo@opensteer.test"
            locked={false}
            onPress={() => undefined}
          />
        </SheetScroll>
      </View>,
    ),
  );
  const frames = await layout(container, phone.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames };
}

/** The one column every piece of the sheet keeps to: the safe area less a 16 pt gutter a side. */
function column(phone: LayoutPhone): { readonly left: number; readonly right: number } {
  return { left: phone.insets.left + 16, right: phone.window.width - phone.insets.right - 16 };
}

function keepsToColumn(frame: Rect, phone: LayoutPhone): void {
  const edges = column(phone);
  expect(frame.x, "starts off the column's leading edge").toBeCloseTo(edges.left, 0);
  expect(frame.x + frame.width, "ends off the column's trailing edge").toBeCloseTo(edges.right, 0);
}

describe("the AI picker", () => {
  it("keeps both ways into Codex and ChatGPT readable on the narrow phone", async () => {
    const { container, frames } = await draw(layoutPhones[0]!, 1, false, true);
    for (const label of [
      "Work here with Codex",
      "Sign in",
      "Let ChatGPT use Studio Mac",
      "Connect ChatGPT",
    ]) {
      const text = textElement(container, label);
      expect(frames.cut(text), label).toBe(false);
      expect(text.closest("[data-pressable]")).not.toBeNull();
    }
  });

  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`keeps every piece to one column, clear of the safe area, on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await draw(phone, fontScale);
        const safeRight = phone.window.width - phone.insets.right;

        // Close is whole, and nothing of the bar stands under the vertical bar.
        const close = frames.frame(container.querySelector('[aria-label="Close"]')!);
        expect(Math.min(close.width, close.height)).toBeGreaterThanOrEqual(44);
        expect(close.x + close.width).toBeLessThanOrEqual(safeRight + 0.5);
        expect(frames.cut(textElement(container, "AI")), "the title is cut").toBe(false);

        // The field, the groups and the conversation's row share the column's two edges.
        const field = container.querySelector('[aria-label="Search all AIs"]')!.parentElement!;
        keepsToColumn(frames.frame(field), phone);
        const rows = models.map((title) =>
          textElement(container, title).closest("[data-pressable]")!,
        );
        // A row stands inside its group's plate, whose rim the column's edges hold.
        const plate = (row: Element) => row.parentElement!.parentElement!;
        for (const [index, row] of rows.entries()) {
          // A model shares its row with its star: each a full target, side by side.
          const line = row.parentElement!;
          keepsToColumn(frames.frame(plate(line)), phone);
          expect(inside(frames.frame(row), frames.frame(plate(line)))).toBe(true);
          const star = frames.frame(
            container.querySelector(`[aria-label="Favorite ${models[index]!}"]`)!,
          );
          expect(Math.min(star.width, star.height)).toBeGreaterThanOrEqual(44);
          expect(inside(star, frames.frame(plate(line)))).toBe(true);
          expect(overlaps(star, frames.frame(row)), "the star covers its row").toBe(false);
        }
        // What opens a provider, and what shows its older models, are rows like any other.
        for (const label of ["Studio Mac", "Google AI Studio", "Show more (12)"]) {
          const row = textElement(container, label).closest("[data-pressable]")!;
          keepsToColumn(frames.frame(plate(row)), phone);
          expect(frames.frame(row).height).toBeGreaterThanOrEqual(44);
          expect(frames.cut(textElement(container, label)), `${label} is cut`).toBe(false);
        }
        // The list says how old it is at the column's end, whole.
        expect(frames.cut(textElement(container, "Sign in")), "Sign in is cut").toBe(false);
        const age = textElement(container, "Checked 2m ago");
        expect(frames.cut(age)).toBe(false);
        expect(frames.frame(age).x).toBeGreaterThan(column(phone).left);
        expect(overlaps(frames.frame(age), frames.frame(textElement(container, "Models")))).toBe(
          false,
        );
        const conversation = container.querySelector('[aria-label="This conversation"]')!;
        keepsToColumn(frames.frame(plate(conversation)), phone);

        // The chosen model's check is in its row, at the column's end, and covers no words.
        const check = frames.frame(container.querySelector('[aria-label="symbol:checkmark"]')!);
        const chosen = frames.frame(rows[0]!);
        expect(inside(check, chosen), "the check is outside its row").toBe(true);
        expect(
          overlaps(check, frames.frame(textElement(container, models[0]!))),
          "the check covers the model's name",
        ).toBe(false);

        // The rail runs past the column into its gutters, and no further: it stops where the
        // safe area does, so no agent scrolls under iPhone Duo's vertical bar.
        const rail = frames.frame(
          textElement(container, "Codex").closest('[data-rn="ScrollView"]')!,
        );
        expect(rail.x).toBeCloseTo(phone.insets.left, 0);
        expect(rail.x + rail.width).toBeCloseTo(safeRight, 0);
        expect(frames.cut(textElement(container, "Favorites")), "Favorites is cut").toBe(false);
        expect(container.textContent).toContain("Sign in to use");
        // Each agent's name is whole: a capsule never cuts what it is called.
        for (const engine of engines)
          expect(frames.cut(textElement(container, engine.name)), `${engine.name} is cut`).toBe(
            false,
          );
      });

  for (const phone of layoutPhones)
    it(`says a list kept after a failed check is saved, and since when, on ${phone.name}`, async () => {
      const { container, frames } = await draw(phone, Math.max(...layoutTextSizes), true);
      const age = textElement(container, "Saved models · from 45m ago");
      expect(frames.cut(age)).toBe(false);
      expect(overlaps(frames.frame(age), frames.frame(textElement(container, "Models")))).toBe(
        false,
      );
    });
});
