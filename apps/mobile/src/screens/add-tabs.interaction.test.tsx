// @vitest-environment happy-dom
import { listedPlacePart, placeItemKey } from "@opensteer/client/composer-shelf";
import { placeList, type HostClient, type PlaceItem } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import type { BrowserPageContentPart } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createThreadDraftStore } from "../client/thread-drafts.js";

/*
 * Add tabs, over a composer. What can go wrong: closing it changes the message; what the message
 * already has is not chosen, or is added twice; Add is offered while nothing would change; the page
 * in front of the person cannot be taken off here; a tab that closed meanwhile is counted; cards out
 * of sight ask for pictures.
 */

const world = vi.hoisted(() => ({
  client: null as HostClient | null,
  drafts: null as unknown,
  goBack: vi.fn(),
  pictures: new Set<string>(),
}));

vi.mock("react-native", async () => {
  const { layoutReactNative } = await import("../../test-support/yoga-frames.js");
  const React = await import("react");
  return {
    ...layoutReactNative,
    FlatList: (props: {
      data: readonly unknown[];
      renderItem: (info: { index: number; item: unknown }) => ReactNode;
      keyExtractor: (item: unknown) => string;
      ListEmptyComponent?: ReactNode;
    }) => (
      <div>
        {props.data.length === 0 ? props.ListEmptyComponent : null}
        {props.data.map((item, index) => (
          <React.Fragment key={props.keyExtractor(item)}>
            {props.renderItem({ index, item })}
          </React.Fragment>
        ))}
      </div>
    ),
    Pressable: (props: {
      accessibilityLabel: string;
      accessibilityState: { checked: boolean };
      children?: ReactNode;
      onPress: () => void;
    }) => (
      <button
        aria-checked={props.accessibilityState.checked}
        aria-label={props.accessibilityLabel}
        onClick={props.onPress}
        role="checkbox"
      >
        {props.children}
      </button>
    ),
    View: (props: { children?: ReactNode; onLayout?: (event: unknown) => void }) => {
      const { onLayout } = props;
      React.useLayoutEffect(() => {
        onLayout?.({ nativeEvent: { layout: { height: 700, width: 390 } } });
      }, [onLayout]);
      return <div>{props.children}</div>;
    },
  };
});
vi.mock("react-native-reanimated", async () => {
  const { layoutReanimated } = await import("../../test-support/yoga-frames.js");
  return layoutReanimated;
});
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: world.goBack }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ drafts: world.drafts }),
}));
vi.mock("../ui/connection-live.js", () => ({ useConnectionReady: () => true }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/press-scale.js", () => ({
  usePressScale: () => ({ onPressIn: undefined, onPressOut: undefined, style: {} }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../ui/client-feedback.js", () => ({ failureWords: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./deployment-gate.js", () => ({ useAttachedHost: () => world.client }));
vi.mock("./sheet-gate.js", () => ({ DeploymentSheetGate: () => null }));
vi.mock("../ui/sheet-bar.js", () => ({
  SheetBar: (props: {
    action: { disabled: boolean; label: string; onPress: () => void };
    onClose: () => void;
  }) => (
    <>
      <button aria-label="Close" onClick={props.onClose} />
      <button data-testid="commit" disabled={props.action.disabled} onClick={props.action.onPress}>
        {props.action.label}
      </button>
    </>
  ),
}));
vi.mock("../tabs/tab-face.js", async () => ({
  PreviewVisit: (await import("react")).createContext(null),
  tabCard: {},
  TabFace: (props: { inView: boolean; place: PlaceItem }) => {
    if (props.inView) world.pictures.add(props.place.key);
    return null;
  },
  TabName: () => null,
}));
vi.mock("../ui/search-field.js", () => ({
  SearchField: (props: { onChange: (value: string) => void; value: string }) => (
    <input onChange={(event) => props.onChange(event.target.value)} value={props.value} />
  ),
}));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);

const { AddTabsScreen } = await import("./add-tabs.js");
const { useDraftPlaces } = await import("../thread/shelf/use-composer-shelf.js");
type DraftPlaces = import("../thread/shelf/use-composer-shelf.js").DraftPlaces;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const deploymentId = "dep_tabs";
const draftKey = "thr_tabs";
let root: Root | null = null;
let client: MockHostClient | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  client?.dispose();
  document.body.replaceChildren();
  vi.clearAllMocks();
  world.pictures.clear();
});

async function open(has: (places: readonly PlaceItem[]) => readonly PlaceItem[] = () => []) {
  client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const userId = client.getSnapshot().user!.id;
  const listed = placeList(client.getSnapshot()).filter(
    (place) => place.availability !== "unavailable" && listedPlacePart(place) !== null,
  );
  const drafts = createThreadDraftStore({
    filePath: "/private/tabs-drafts.json",
    now: () => new Date("2026-11-30T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  const held = has(listed).map((place) => listedPlacePart(place)!);
  if (held.length > 0) await drafts.writeDraftPlaces(deploymentId, userId, draftKey, held);
  Object.assign(world, { client, drafts });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const composer: { current: DraftPlaces | null } = { current: null };
  const draw = async (offered: BrowserPageContentPart | null = null) => {
    const hostClient = client!;
    // The composer under the sheet, reading the same draft.
    function Composer() {
      composer.current = useDraftPlaces({
        deploymentId,
        draftKey,
        drafts,
        hostClient,
        offered,
        userId,
      });
      return null;
    }
    await act(async () =>
      root!.render(
        <>
          <Composer />
          <AddTabsScreen route={{ params: { deploymentId, draftKey, offered } } as never} />
        </>,
      ),
    );
  };
  const cards = () => [...container.querySelectorAll<HTMLElement>('[role="checkbox"]')];
  const card = (place: PlaceItem) =>
    cards().find((item) => item.getAttribute("aria-label")!.startsWith(place.tab.title))!;
  const checked = () => cards().filter((item) => item.getAttribute("aria-checked") === "true");
  const commit = () => container.querySelector<HTMLButtonElement>('[data-testid="commit"]')!;
  const press = (element: HTMLElement) => act(async () => element.click());
  const saved = () => drafts.readDraft(deploymentId, userId, draftKey)?.places ?? [];
  return { card, cards, checked, commit, composer, container, draw, listed, press, saved };
}

const named = (places: readonly PlaceItem[]) => places.filter(({ tab }) => tab.title.trim() !== "");

it("adds what is chosen, takes off what is let go, and does nothing when closed", async () => {
  const sheet = await open((places) => [named(places)[0]!]);
  await sheet.draw();
  const [first, second, third] = named(sheet.listed);
  expect(sheet.checked()).toEqual([sheet.card(first!)]);
  expect(sheet.commit()).toMatchObject({ disabled: true, textContent: "Add" });
  await sheet.press(sheet.card(second!));
  await sheet.press(sheet.card(third!));
  expect(sheet.commit()).toMatchObject({ disabled: false, textContent: "Add 2" });
  const before = sheet.saved();
  await sheet.press(sheet.container.querySelector<HTMLElement>('[aria-label="Close"]')!);
  expect(sheet.saved()).toEqual(before);
  // Tapped again, a card is let go.
  await sheet.press(sheet.card(third!));
  await sheet.press(sheet.card(first!));
  expect(sheet.commit().textContent).toBe("Add 1");
  await sheet.press(sheet.commit());
  expect(sheet.saved()).toEqual([listedPlacePart(second!)]);
  expect(world.goBack).toHaveBeenCalledTimes(2);
});

it("starts with the page in front chosen, and takes it off the message too", async () => {
  const sheet = await open();
  const page = named(sheet.listed).find((place) => place.kind === "page")!;
  const part = listedPlacePart(page) as BrowserPageContentPart;
  await sheet.draw(part);
  expect(sheet.composer.current!.auto).toEqual(part);
  expect(sheet.checked()).toEqual([sheet.card(page)]);
  await sheet.press(sheet.card(page));
  expect(sheet.commit().textContent).toBe("Remove 1");
  await sheet.press(sheet.commit());
  expect(sheet.composer.current!.auto).toBeNull();
  expect(sheet.composer.current!.carried()).toEqual([]);
});

it("offers everything a message can carry, asks for pictures only in sight, and finds a tab", async () => {
  const sheet = await open();
  await sheet.draw();
  expect(sheet.cards()).toHaveLength(sheet.listed.length);
  expect(new Set(sheet.listed.map(({ kind }) => kind))).toEqual(
    new Set(["page", "window", "phone"]),
  );
  expect(world.pictures.size).toBeGreaterThan(0);
  expect(world.pictures.size).toBeLessThan(sheet.listed.length);
  const [wanted] = named(sheet.listed);
  const search = sheet.container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      search,
      wanted!.title,
    );
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(sheet.card(wanted!)).toBeDefined();
  expect(sheet.cards().length).toBeLessThan(sheet.listed.length);
  expect(placeItemKey(wanted!)).not.toBeNull();
});
