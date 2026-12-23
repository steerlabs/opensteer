// @vitest-environment happy-dom
import type { HostClient, PlaceItem, TabStore } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import type { FileSearchAnswer, HarnessCommand } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => {
  type Children = { readonly children?: ReactNode };
  return {
    Pressable: (
      props: Children & {
        readonly accessibilityLabel?: string;
        readonly accessibilityState?: { readonly expanded?: boolean };
        readonly onPress?: () => void;
      },
    ) => (
      <button
        aria-expanded={props.accessibilityState?.expanded}
        aria-label={props.accessibilityLabel}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    ),
    ScrollView: (props: Children & { readonly accessibilityLabel?: string }) => (
      <div aria-label={props.accessibilityLabel}>{props.children}</div>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    View: (props: Children & { readonly accessibilityLabel?: string }) => (
      <div aria-label={props.accessibilityLabel}>{props.children}</div>
    ),
    useWindowDimensions: () => ({ height: 844, width: 390 }),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div> },
}));
vi.mock("../theme.js", async () => {
  const token: unknown = new Proxy({}, { get: () => 1 });
  return {
    color: token,
    controlFontScaleLimit: 1.4,
    material: { float: {} },
    radius: token,
    space: token,
    touchTarget: 44,
  };
});
vi.mock("../thread/shelf/place-mark.js", () => ({ PlaceMark: () => null }));
vi.mock("./glass.js", () => ({
  GlassSurface: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("./motion.js", () => ({ enter: undefined, exit: undefined }));
vi.mock("./primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./symbol.js", () => ({ Symbol: () => null }));

const { ComposerPicker } = await import("./composer-reference-picker.js");
const { TaskListCard } = await import("../thread/task-list-card.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const commands: HarnessCommand[] = [
  { kind: "command", name: "compact", argumentHint: "[instructions]", description: "Free up room" },
  { kind: "skill", name: "review", description: "Review a pull request" },
];
const labels = () =>
  [...document.querySelectorAll("button")].map((row) => row.getAttribute("aria-label"));
const press = (label: string) =>
  act(() => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click());

function draw(text: string, answer: FileSearchAnswer = { status: "unavailable" }) {
  const replace = vi.fn();
  const mock = new MockHostClient({ latencyMs: 0 });
  const searchFiles = vi.fn(async (..._asked: Parameters<HostClient["searchFiles"]>) => answer);
  mock.searchFiles = searchFiles;
  act(() =>
    root.render(
      <ComposerPicker
        caret={text.length}
        commands={commands}
        editor={{ current: { replace } as unknown as ComposerEditorHandle }}
        files={{ computer: "Studio Mac", place: { threadId: "thr_1" } }}
        hostClient={mock}
        onPlace={() => {}}
        placeSection={() => ({ rows: [], title: "Places" })}
        text={text}
        threadId="thr_1"
      />,
    ),
  );
  return { replace, searchFiles };
}

it("lists the engine's commands only where a slash opens the message", () => {
  const { replace } = draw("/");
  expect(labels()).toEqual([
    "/compact, [instructions] · Free up room",
    "/review, Review a pull request",
  ]);
  draw("/rev");
  expect(labels()).toEqual(["/review, Review a pull request"]);
  const { replace: written } = draw("/rev");
  press("/review, Review a pull request");
  expect(replace).not.toHaveBeenCalled();
  expect(written).toHaveBeenCalledWith({ start: 0, end: 4 }, "/review ");
  draw("see /");
  expect(labels()).toEqual([]);
});

it("offers places only while they are open, and follows no tab before an at sign", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const tabs = client.getSnapshot().tabs as unknown as TabStore;
  const offered = vi.fn((open: readonly PlaceItem[], query: string) => ({
    rows: open
      .filter(({ title }) => title.toLowerCase().includes(query))
      .map((place) => ({ key: place.key, kind: "place" as const, label: place.title, place })),
    title: "Places",
  }));
  const draw = (text: string) =>
    act(() =>
      root.render(
        <ComposerPicker
          caret={text.length}
          commands={commands}
          editor={{ current: null }}
          files={null}
          hostClient={client}
          onPlace={() => {}}
          placeSection={offered}
          text={text}
          threadId={null}
        />,
      ),
    );
  const page = [...tabs.rows.values()].find(({ title }) => title.includes("roadmap"))!;
  draw("Read the ");
  const others = [...tabs.rows.values()].filter((tab) => tab !== page);
  act(() => tabs.replaceRows([...others, { ...page, title: "The roadmap" }], true));
  expect(offered).not.toHaveBeenCalled();
  draw("Read the @roadmap");
  expect(labels()).toEqual(["The roadmap"]);
  // Closed on another device while the person looks at it.
  act(() => tabs.replaceRows(others, true));
  expect(labels()).toEqual([]);
});

it("finds files after an at sign, and says when their computer is asleep", async () => {
  const found = draw("Fix @comp", {
    status: "ok",
    entries: [
      { kind: "directory", path: "src/components" },
      { kind: "file", path: "src/composer.tsx" },
    ],
    incomplete: false,
  });
  expect(document.body.textContent).toContain("Searching files…");
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(found.searchFiles.mock.calls[0]?.slice(0, 2)).toEqual([{ threadId: "thr_1" }, "comp"]);
  expect(labels()).toEqual(["components, src", "composer.tsx, src"]);
  press("composer.tsx, src");
  expect(found.replace).toHaveBeenCalledWith(
    { start: 4, end: 9 },
    "[composer.tsx](./src/composer.tsx) ",
  );
  draw("Fix @zzz", { status: "asleep" });
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(document.body.textContent).toContain(
    "Studio Mac is asleep, so its files can’t be searched.",
  );
});

it("folds the agent's to-do list to the step under way, and opens it in place", () => {
  act(() =>
    root.render(
      <TaskListCard
        list={{
          steps: [
            { status: "completed", text: "Read" },
            { status: "running", text: "Write" },
          ],
        }}
      />,
    ),
  );
  expect(document.body.textContent).toBe("Write1/2");
  press("To-do list. Write. 1 of 2 done. Show the steps");
  expect(document.querySelector('[aria-label="Done: Read"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Under way: Write"]')).not.toBeNull();
});
