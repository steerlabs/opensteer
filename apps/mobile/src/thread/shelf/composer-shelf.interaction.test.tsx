// @vitest-environment happy-dom
import { namedPlacePart, placePartKey, recentPlaces } from "@opensteer/client/composer-shelf";
import { placeList, type HostClient, type PlaceItem, type TabStore } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { BrowserPageContentPartSchema, type BrowserPageContentPart } from "@opensteer/core";
import type { BrowserContextCandidate } from "@opensteer/protocol";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * What a phone's composer carries beside its words, and how it draws it.
 * What can go wrong: a tab picked from a list is sent before its read lands,
 * or after it was taken off; the page in front stays off for the next message,
 * or comes back for this one; a refused message loses its places; a photo is
 * drawn as a file row; failures and waits stack up as banners; the sheet adds
 * what was already there or drops what was not touched.
 */

vi.mock("react-native", async () => {
  const React = await import("react");
  const { layoutReactNative } = await import("../../../test-support/yoga-frames.js");
  return {
    ...layoutReactNative,
    Modal: (props: { readonly children?: ReactNode; readonly visible?: boolean }) =>
      props.visible === false
        ? null
        : React.createElement("div", { "data-modal": "" }, props.children),
  };
});
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    SafeAreaProvider: (props: { readonly children?: ReactNode }) => <View>{props.children}</View>,
    SafeAreaView: (props: { readonly children?: ReactNode }) => <View>{props.children}</View>,
  };
});
vi.mock("../../ui/symbol.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { readonly size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../../computers/app-mark.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  const Mark = (props: { readonly size?: number }) => (
    <View style={{ height: props.size ?? 32, width: props.size ?? 32 }} testID="app-icon" />
  );
  return { AppMark: Mark, MacAppIcon: Mark };
});

vi.mock("../menu-view.js", () => ({
  MenuView: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../../platform/attachment-draft-files.js", () => ({
  discardPastedImage: vi.fn(),
  importPastedImage: vi.fn(),
  openChatDraftFile: vi.fn(),
  pickChatFile: vi.fn(async () => null),
  pickChatPhoto: vi.fn(async () => null),
  removeChatDraftFile: vi.fn(),
}));

const { createThreadDraftStore } = await import("../../client/thread-drafts.js");
const { useComposerShelf, useDraftPlaces } = await import("./use-composer-shelf.js");
const { ComposerShelf } = await import("./composer-shelf.js");
const { PlaceSheet } = await import("./place-sheet.js");
const { placeMenuOptions, placeReferenceSection, RecentPlacesMenu } =
  await import("./place-menu.js");
type DraftPlaces = import("./use-composer-shelf.js").DraftPlaces;
type DraftAttachments = import("../draft-attachments.js").DraftAttachments;
type ComposerAttachment = import("../draft-attachments.js").ComposerAttachment;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const deploymentId = "dep_shelf";
const userId = "usr_shelf";
const draftKey = "thr_shelf";
const sessionId = "bsn_00000000-0000-4000-8000-0000000000aa";

async function host() {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const listed = placeList(client.getSnapshot());
  const find = (predicate: (place: PlaceItem) => boolean) => listed.find(predicate)!;
  return {
    client,
    notes: find((place) => place.kind === "window" && place.availability === "ready"),
    pages: listed.filter((place) => place.kind === "page"),
    phone: find((place) => place.kind === "phone"),
  };
}

async function draftStore() {
  const drafts = createThreadDraftStore({
    filePath: "/private/shelf-drafts.json",
    now: () => new Date("2026-11-30T12:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
    saveRetryDelaysMs: [0],
  });
  await drafts.load();
  return drafts;
}

function pagePart(place: PlaceItem, patch: Partial<BrowserPageContentPart> = {}) {
  return BrowserPageContentPartSchema.parse({
    sessionId,
    tabId: place.key,
    title: place.title,
    type: "browser-page",
    url: place.tab.url ?? "https://example.com/",
    ...patch,
  });
}

/** A read the test answers when it chooses: a phone's read of a picked tab, in flight. */
function heldReads(client: HostClient) {
  const reads: PromiseWithResolvers<BrowserContextCandidate>[] = [];
  vi.spyOn(client, "readBrowserContextCandidate").mockImplementation(() => {
    const read = Promise.withResolvers<BrowserContextCandidate>();
    reads.push(read);
    return read.promise;
  });
  return reads;
}

function mount(element: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return { container, render: (next: ReactNode) => act(() => root.render(next)) };
}

async function places(input: {
  readonly client: HostClient;
  readonly drafts: Awaited<ReturnType<typeof draftStore>>;
  readonly offered?: BrowserPageContentPart | null;
}) {
  const held: { current: DraftPlaces | null } = { current: null };
  function Harness(props: { readonly offered: BrowserPageContentPart | null }) {
    held.current = useDraftPlaces({
      deploymentId,
      draftKey,
      drafts: input.drafts,
      hostClient: input.client,
      offered: props.offered,
      userId,
    });
    return null;
  }
  const mounted = mount(<Harness offered={input.offered ?? null} />);
  return {
    get current() {
      return held.current!;
    },
    offer: (offered: BrowserPageContentPart | null) =>
      mounted.render(<Harness offered={offered} />),
  };
}

const settle = () => act(async () => await Promise.resolve());

describe("a draft's places", () => {
  it("names apps and phones at once, reads a picked page before Send carries it, and × cancels a read", async () => {
    const { client, notes, pages, phone } = await host();
    const drafts = await draftStore();
    const reads = heldReads(client);
    const draft = await places({ client, drafts });
    const [first, second] = pages;
    await act(async () => draft.current.add([notes, phone, first!, second!]));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    // Named at once and on the draft; the pages are still being read.
    expect(drafts.readDraft(deploymentId, userId, draftKey)?.places).toEqual([
      namedPlacePart(notes),
      namedPlacePart(phone),
    ]);
    expect(draft.current).toMatchObject({ chosen: 4, reading: true });
    expect(draft.current.shown.map(({ kind, state }) => `${kind}:${state}`)).toEqual([
      "app:ready",
      "phone:ready",
      "page:reading",
      "page:reading",
    ]);
    expect(draft.current.includes(second!)).toBe(true);
    // Taken off while it is read, it never lands.
    act(() => draft.current.remove(second!.key));
    const read = (place: PlaceItem) => ({
      documentId: `doc:${place.key}`,
      sessionId,
      tabId: place.key,
      title: place.title,
      url: `https://read.example.com/${place.key}`,
    });
    await act(async () => {
      reads[1]!.resolve(read(second!) as BrowserContextCandidate);
      reads[0]!.resolve(read(first!) as BrowserContextCandidate);
    });
    await settle();
    expect(draft.current).toMatchObject({ chosen: 3, reading: false });
    const saved = drafts.readDraft(deploymentId, userId, draftKey)?.places ?? [];
    expect(saved.map(placePartKey)).toEqual([
      placePartKey(namedPlacePart(notes)!),
      placePartKey(namedPlacePart(phone)!),
      first!.key,
    ]);
    expect(saved[2]).toMatchObject({ auto: false, documentId: `doc:${first!.key}` });
    expect(draft.current.carried()).toEqual(saved);
  });

  it("says why a pick could not be read, and adds nothing", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    const reads = heldReads(client);
    const draft = await places({ client, drafts });
    await act(async () => draft.current.add([pages[0]!]));
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => reads[0]!.reject(new Error("The page went away.")));
    await settle();
    expect(draft.current.reading).toBe(false);
    expect(draft.current.error).not.toBeNull();
    expect(drafts.readDraft(deploymentId, userId, draftKey)).toBeNull();
    act(() => draft.current.dismissError());
    expect(draft.current.error).toBeNull();
  });

  it("offers the page in front quietly, takes it off for this page only, and the next message brings it back", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    const offered = pagePart(pages[0]!);
    const draft = await places({ client, drafts, offered });
    expect(draft.current.auto).toEqual(offered);
    expect(draft.current).toMatchObject({ chosen: 0 });
    expect(draft.current.shown).toMatchObject([{ auto: true, key: pages[0]!.key }]);
    expect(draft.current.carried()).toEqual([offered]);
    expect(draft.current.includes(pages[0]!)).toBe(true);
    act(() => draft.current.remove(pages[0]!.key));
    expect(draft.current.auto).toBeNull();
    expect(draft.current.carried()).toEqual([]);
    // Another page is offered again; the same one, once the next message begins.
    const other = pagePart(pages[1]!);
    draft.offer(other);
    expect(draft.current.auto).toEqual(other);
    draft.offer(offered);
    expect(draft.current.auto).toBeNull();
    act(() => draft.current.reset());
    expect(draft.current.auto).toEqual(offered);
    // Chosen explicitly, it is the draft's own and stands once, not twice.
    await act(async () => {
      await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [offered]);
    });
    expect(draft.current.auto).toBeNull();
    expect(draft.current.shown).toMatchObject([{ auto: false, key: pages[0]!.key }]);
    expect(draft.current.carried()).toEqual([offered]);
  });

  it("hands a refused message's places back to the draft, and keeps a page it left out off", async () => {
    const { client, pages, phone } = await host();
    const drafts = await draftStore();
    const offered = pagePart(pages[0]!);
    const draft = await places({ client, drafts, offered });
    const handset = namedPlacePart(phone)!;
    act(() => draft.current.restore([handset]));
    expect(drafts.readDraft(deploymentId, userId, draftKey)?.places).toEqual([handset]);
    expect(draft.current.auto).toBeNull();
    act(() => draft.current.restore([offered, handset]));
    expect(drafts.readDraft(deploymentId, userId, draftKey)?.places).toEqual([handset, offered]);
  });

  it("greys out a place gone from its computer, and keeps it removable", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [
      pagePart(pages[0]!, { tabId: "tab-closed" as never, title: "Closed tab" }),
    ]);
    const draft = await places({ client, drafts });
    expect(draft.current.shown).toMatchObject([{ key: "tab-closed", state: "gone" }]);
    act(() => draft.current.remove("tab-closed"));
    expect(drafts.readDraft(deploymentId, userId, draftKey)).toBeNull();
  });
});

describe("+ and @ on a phone", () => {
  it("lists the recent places, checked while included, then every other behind Tabs & Apps…", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    const draft = await places({ client, drafts, offered: pagePart(pages[0]!) });
    const open = vi.fn();
    const recent = recentPlaces(placeList(client.getSnapshot()));
    const options = placeMenuOptions(draft.current, recent, open, false);
    expect(recent).toHaveLength(3);
    expect(options).toHaveLength(recent.length + 1);
    expect(options.at(-1)).toMatchObject({ id: "places", label: "Tabs & Apps…" });
    options.at(-1)!.onPress();
    expect(open).toHaveBeenCalledOnce();
    for (const [index, place] of recent.entries())
      expect(options[index]).toMatchObject({ selected: draft.current.includes(place) });
    expect(placeMenuOptions(null, recent, open, false)).toEqual([]);
    expect(placeMenuOptions(draft.current, [], open, false)).toEqual([]);
  });

  it("draws the bar again only for a tab on the draft, while + follows every tab that changes", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    const [mine, other] = pages as [PlaceItem, PlaceItem];
    await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [pagePart(mine)]);
    let bars = 0;
    const menus: (readonly PlaceItem[])[] = [];
    function Bar() {
      const draft = useDraftPlaces({ deploymentId, draftKey, drafts, hostClient: client, userId });
      bars++;
      return (
        <RecentPlacesMenu
          accessibilityLabel="Message actions"
          hostClient={client}
          options={(recent) => {
            menus.push(recent);
            return [placeMenuOptions(draft, recent, () => undefined, false)];
          }}
        >
          {null}
        </RecentPlacesMenu>
      );
    }
    mount(<Bar />);
    const tabs = client.getSnapshot().tabs as unknown as TabStore;
    const change = (place: PlaceItem, title: string, updatedAt: string) =>
      act(() =>
        tabs.replaceRows(
          [...tabs.rows.values()].map((tab) =>
            tab.tabId === place.key ? { ...tab, title, updatedAt } : tab,
          ),
          true,
        ),
      );
    bars = 0;
    change(other, "An agent was here", "2099-01-01T00:00:00.000Z");
    expect(menus.at(-1)?.[0]?.title).toBe("An agent was here");
    expect(bars).toBe(0);
    change(mine, "The page on the draft", "2099-01-02T00:00:00.000Z");
    expect(menus.at(-1)?.[0]?.title).toBe("The page on the draft");
    expect(bars).toBeGreaterThan(0);
  });

  it("offers the places an @ query matches that the message does not include yet", async () => {
    const { client, pages } = await host();
    const drafts = await draftStore();
    const linear = pages.find((place) => place.title === "Q4 roadmap – Linear")!;
    const draft = await places({ client, drafts });
    const section = placeReferenceSection(
      draft.current,
      placeList(client.getSnapshot()),
      "roadmap",
    );
    expect(section.title).toBe("Places");
    // Named as a person reads it: the site's own name is the row's mark already.
    expect(section.rows).toMatchObject([{ kind: "place", label: "Q4 roadmap", place: linear }]);
    await act(async () => {
      await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [pagePart(linear)]);
    });
    expect(
      placeReferenceSection(draft.current, placeList(client.getSnapshot()), "roadmap").rows,
    ).toEqual([]);
  });
});

function attachment(name: string, patch: Partial<ComposerAttachment> = {}): ComposerAttachment {
  return {
    attachmentId: `att:${name}`,
    error: null,
    localUri: `file:///private/${name}.draft`,
    mediaType: "application/pdf",
    name,
    retryable: true,
    sizeBytes: 1_258_291,
    status: "ready",
    ...patch,
  };
}

function stagedFiles(items: readonly ComposerAttachment[], patch: Partial<DraftAttachments> = {}) {
  return {
    dismissNotice: vi.fn(),
    items,
    notice: null,
    paste: vi.fn(),
    pick: vi.fn(),
    release: vi.fn(),
    remove: vi.fn(),
    restore: vi.fn(),
    retry: vi.fn(),
    waiting: false,
    ...patch,
  } satisfies DraftAttachments;
}

function Shelf(props: {
  readonly hostClient: HostClient;
  readonly places: DraftPlaces | null;
  readonly quote?: { attribution: string; excerpt: string; messageId: string } | null;
  readonly removeReply?: () => void;
  readonly staged: DraftAttachments;
}) {
  const shelf = useComposerShelf({
    places: props.places,
    quote: props.quote ?? null,
    sending: false,
    staged: props.staged,
  });
  return (
    <ComposerShelf
      disabled={false}
      hostClient={props.hostClient}
      onDismissNotice={props.staged.dismissNotice}
      onRemoveFile={props.staged.remove}
      onRemovePlace={(key) => props.places?.remove(key)}
      onRemoveReply={props.removeReply ?? (() => undefined)}
      onRetry={(keys) => {
        for (const key of keys) props.staged.retry(key);
      }}
      shelf={shelf}
    />
  );
}

const labelled = (container: Element, label: string) =>
  container.querySelector<HTMLElement>(`[aria-label="${label}"]`);

describe("the shelf on a phone", () => {
  it("draws places alone as a line, and every piece as a tile beside a photo or file", async () => {
    const { client, notes, pages } = await host();
    const drafts = await draftStore();
    const linear = pages.find((place) => place.title === "Q4 roadmap – Linear")!;
    await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [
      pagePart(linear, { url: "https://linear.app/team/q4" }),
      namedPlacePart(notes)!,
    ]);
    const draft = await places({ client, drafts });
    const view = mount(
      <Shelf hostClient={client} places={draft.current} staged={stagedFiles([])} />,
    );
    const page = labelled(view.container, "Q4 roadmap – Linear, linear.app")!;
    expect(page).not.toBeNull();
    // The title as a person reads it; the whole title is what VoiceOver says.
    expect(page.textContent).toContain("Q4 roadmap");
    expect(page.textContent).not.toContain("– Linear");
    expect(labelled(view.container, "Remove Q4 roadmap")).not.toBeNull();
    expect(view.container.querySelector('[data-testid="app-icon"]')).not.toBeNull();

    const photo = attachment("beach.jpg", { mediaType: "image/jpeg" });
    view.render(
      <Shelf
        hostClient={client}
        places={draft.current}
        staged={stagedFiles([attachment("roadmap.pdf"), photo])}
      />,
    );
    expect(labelled(view.container, "roadmap.pdf, PDF · 1.2 MB")).not.toBeNull();
    const picture = labelled(view.container, "beach.jpg, JPG · 1.2 MB")!;
    expect(picture.querySelector('[data-rn="Image"]')).not.toBeNull();
  });

  it("previews a photo, retries a failed one on a tap, and takes either off with its badge", async () => {
    const { client } = await host();
    const staged = stagedFiles([
      attachment("beach.jpg", { mediaType: "image/jpeg" }),
      attachment("dog.png", { error: "Network lost.", mediaType: "image/png", status: "error" }),
    ]);
    const view = mount(<Shelf hostClient={client} places={null} staged={staged} />);
    act(() => labelled(view.container, "beach.jpg, JPG · 1.2 MB")!.click());
    const preview = view.container.querySelector("[data-modal]")!;
    expect(preview).not.toBeNull();
    act(() => labelled(preview, "beach.jpg, JPG · 1.2 MB")!.click());
    expect(view.container.querySelector("[data-modal]")).toBeNull();
    act(() => labelled(view.container, "dog.png, Network lost.")!.click());
    expect(staged.retry).toHaveBeenCalledExactlyOnceWith("file:///private/dog.png.draft");
    act(() => labelled(view.container, "Remove beach.jpg")!.click());
    expect(staged.remove).toHaveBeenCalledExactlyOnceWith("file:///private/beach.jpg.draft");
  });

  it("keeps one status line: waiting, then a failure to try again, then a notice to dismiss", async () => {
    const { client } = await host();
    const waiting = stagedFiles([attachment("notes.pdf", { status: "uploading" })], {
      waiting: true,
    });
    const view = mount(<Shelf hostClient={client} places={null} staged={waiting} />);
    expect(view.container.textContent).toContain("1 file uploads when you’re back online.");
    expect(labelled(view.container, "notes.pdf, Waiting for connection")).not.toBeNull();

    const failed = stagedFiles([attachment("notes.pdf", { status: "error" })]);
    view.render(<Shelf hostClient={client} places={null} staged={failed} />);
    expect(view.container.textContent).toContain("notes.pdf couldn’t upload.");
    act(() => labelled(view.container, "Try uploading notes.pdf again")!.click());
    expect(failed.retry).toHaveBeenCalledOnce();

    const notice = stagedFiles([], { notice: "A message holds at most 10 files." });
    view.render(<Shelf hostClient={client} places={null} staged={notice} />);
    expect(view.container.textContent).toContain("A message holds at most 10 files.");
    act(() => labelled(view.container, "Close")!.click());
    expect(notice.dismissNotice).toHaveBeenCalledOnce();
  });

  it("names the update a draft answers, and takes it off", async () => {
    const { client } = await host();
    const removeReply = vi.fn();
    const view = mount(
      <Shelf
        hostClient={client}
        places={null}
        quote={{ attribution: "Codex", excerpt: "I drafted three replies", messageId: "m-1" }}
        removeReply={removeReply}
        staged={stagedFiles([])}
      />,
    );
    expect(labelled(view.container, "Replying to Codex: I drafted three replies")).not.toBeNull();
    act(() => labelled(view.container, "Remove quote")!.click());
    expect(removeReply).toHaveBeenCalledOnce();
  });

  it("draws nothing for a draft that carries nothing", async () => {
    const { client } = await host();
    const view = mount(<Shelf hostClient={client} places={null} staged={stagedFiles([])} />);
    expect(view.container.textContent).toBe("");
  });
});

describe("the places sheet", () => {
  it("starts with what the message includes checked, and Done adds and takes off only the difference", async () => {
    const { client, notes, pages, phone } = await host();
    const drafts = await draftStore();
    await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [namedPlacePart(phone)!]);
    const held: { current: DraftPlaces | null } = { current: null };
    const closed = vi.fn();
    function Sheet() {
      const draft = useDraftPlaces({ deploymentId, draftKey, drafts, hostClient: client, userId });
      held.current = draft;
      const [open, setOpen] = useState(true);
      return open ? (
        <PlaceSheet
          onClose={() => {
            closed();
            setOpen(false);
          }}
          places={draft}
        />
      ) : null;
    }
    const view = mount(<Sheet />);
    const row = (place: PlaceItem) =>
      [...view.container.querySelectorAll<HTMLElement>("[aria-label]")].find((element) =>
        element.getAttribute("aria-label")?.startsWith(`${place.title}, `),
      )!;
    expect(view.container.textContent).toContain("BROWSER");
    expect(view.container.textContent).toContain("APPS");
    expect(view.container.textContent).toContain("PHONES");
    act(() => row(notes).click());
    act(() => row(phone).click());
    act(() => labelled(view.container, "Done")!.click());
    expect(closed).toHaveBeenCalledOnce();
    expect(drafts.readDraft(deploymentId, userId, draftKey)?.places).toEqual([
      namedPlacePart(notes),
    ]);
    expect(held.current!.includes(pages[0]!)).toBe(false);
  });
});
