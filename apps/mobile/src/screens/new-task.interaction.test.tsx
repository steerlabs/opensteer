// @vitest-environment happy-dom
import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  homeSetupStarter,
  HostClientRequestError,
  initializeMessageOutbox,
  managerFirstMessage,
  managerWords,
  pageStarters,
  readHomeSuggestions,
  taskList,
  unwrapRpcResult,
  type MessageEntry,
} from "@opensteer/client/host";
import { createConnectionController } from "@opensteer/client/connections";
import { DictationController } from "@opensteer/client/dictation";
import {
  BrowserPageContentPartSchema,
  createId,
  ExecutionSelectionSchema,
  UserIdSchema,
  type BrowserPageContentPart,
  type UserId,
} from "@opensteer/core";
import {
  MockHostClient,
  type MockHostClientOptions,
  mockCompanyState,
} from "@opensteer/client/mock";
import type { HostApiCommandInput } from "@opensteer/protocol";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { act, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createThreadDraftStore,
  newTaskDraftKey,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { homeDraftId, managerDraftId } from "../home/home-draft.js";
import type { FirstMessageComposer } from "../thread/first-message.js";
import type { MessageDeliveryControls } from "../thread/message-delivery.js";
import { composerEditorFake } from "../ui/composer-editor.fake.js";
import type { HomeRoot } from "./new-task.js";

interface MenuOption {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly selected?: boolean;
}

const harness = vi.hoisted(() => {
  const navigate = vi.fn();
  /** Told that the pane is in front again. */
  const focus: { back: (() => void) | null } = { back: null };
  return {
    focus,
    forgetDraftFiles: vi.fn(),
    onEditorFocus: vi.fn(),
    actionLines: [] as unknown[],
    autoPage: null as BrowserPageContentPart | null,
    menus: new Map<string, readonly (MenuOption | readonly MenuOption[])[]>(),
    /** Each menu's way of telling the bar it is about to take over, by its trigger's label. */
    presents: new Map<string, () => void>(),
    delivery: null as MessageDeliveryControls | null,
    composerProps: null as ComponentProps<typeof FirstMessageComposer> | null,
    deploymentId: "",
    drafts: null as ThreadDraftStore | null,
    hostClient: null as MockHostClient | null,
    navigate,
    navigation: {
      addListener: (event: string, listener: () => void) => {
        if (event === "focus") focus.back = listener;
        return () => {
          if (focus.back === listener) focus.back = null;
        };
      },
      navigate,
    },
  };
});

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => {
  const { layoutReanimated } = await import("../../test-support/yoga-frames.js");
  const transition: object = new Proxy({}, { get: () => () => transition });
  return {
    ...layoutReanimated,
    default: {
      ...layoutReanimated.default,
      createAnimatedComponent: (component: unknown) => component,
    },
    Easing: {
      bezier: () => (value: number) => value,
      inOut: () => (value: number) => value,
      linear: (value: number) => value,
      out: () => (value: number) => value,
    },
    FadeIn: transition,
    FadeInDown: transition,
    FadeInUp: transition,
    FadeOut: transition,
    LinearTransition: transition,
    useAnimatedRef: () => ({ current: null }),
    useAnimatedStyle: () => ({}),
    useDerivedValue: (run: () => unknown) => ({ value: run() }),
    useReducedMotion: () => true,
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});
vi.mock("react-native-worklets", () => ({ scheduleOnUI: (sync: () => void) => sync() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardChatScrollView: () => null,
  useKeyboardState: () => 0,
  useKeyboardContext: () => ({ reanimated: { height: { value: 0 }, progress: { value: 0 } } }),
  useKeyboardHandler: () => undefined,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("expo-glass-effect", () => ({
  GlassView: () => null,
  isGlassEffectAPIAvailable: () => false,
  isLiquidGlassAvailable: () => false,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
// A menu is its trigger, with what it offers kept where a test can read and choose it.
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly children?: ReactNode;
    readonly onPresent?: () => void;
    readonly options: readonly (
      | { readonly id: string; readonly label: string }
      | readonly { readonly id: string; readonly label: string }[]
    )[];
  }) => {
    harness.menus.set(props.accessibilityLabel, props.options as never);
    if (props.onPresent !== undefined)
      harness.presents.set(props.accessibilityLabel, props.onPresent);
    return <div data-menu={props.accessibilityLabel}>{props.children}</div>;
  },
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("../ui/primitives.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/primitives.js")>()),
  Field: ({
    input,
  }: {
    readonly input: { readonly value: string; readonly onChangeText: (text: string) => void };
  }) => (
    <input onInput={(event) => input.onChangeText(event.currentTarget.value)} value={input.value} />
  ),
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: (props: {
    readonly children: ReactNode;
    readonly onClose: () => void;
    readonly title: string;
  }) => (
    <section aria-label={props.title}>
      <button aria-label="Close" onClick={props.onClose} type="button" />
      {props.children}
    </section>
  ),
}));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null, VoiceMic: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAvailable: () => false,
  useVoiceOn: () => false,
  useVoiceValue: () => false,
}));
const dictation = new DictationController({ port: null, createId: () => crypto.randomUUID() });
vi.mock("../dictation/context.js", () => ({ useDictation: () => dictation }));
vi.mock("../dictation/controls.js", () => ({
  DictationBar: () => null,
  DictationMic: () => null,
  DictationStatus: () => null,
}));
vi.mock("../thread/composer-bar.js", () => ({
  ComposerAction: () => null,
  ComposerBar: (props: {
    readonly accessory?: ReactNode;
    readonly field: ReactNode;
    readonly leading?: ReactNode;
    readonly shape: "capsule" | "rounded";
  }) => (
    <div data-shape={props.shape}>
      {props.leading}
      {props.field}
      {props.accessory}
    </div>
  ),
  ComposerGlyph: () => null,
  composerLaneHeight: 48,
}));
vi.mock("../thread/settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("../thread/usage-notice.js", () => ({ UsageNotice: () => null }));
vi.mock("../thread/shelf/composer-shelf.js", () => ({ ComposerShelf: () => null }));
vi.mock("../thread/shelf/place-mark.js", () => ({ PlaceMark: () => null }));
vi.mock("../platform/attachment-draft-files.js", async () => ({
  ...(await import("../../test-support/answer-file-platform.js")),
  shareChatAttachment: async () => undefined,
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => undefined,
  useIsFocused: () => true,
  useNavigation: () => harness.navigation,
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("../ui/ai-sharing.js", () => ({
  authorizeAiSharing: async () => true,
  useAiSharing: () => null,
}));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("../ui/action-line.js", () => ({
  useSaidOnce: () => undefined,
  ActionLine: (props: { readonly line: unknown }) => {
    harness.actionLines.push(props.line);
    return null;
  },
}));
/** Each held new task as its words and where it stands, with its controls kept for a test. */
vi.mock("../thread/transcript.js", async () => {
  const { use } = await import("react");
  const { MessageDeliveryContext } = await import("../thread/message-delivery.js");
  return {
    Message: ({ message }: { readonly message: MessageEntry }) => {
      harness.delivery = use(MessageDeliveryContext);
      return (
        <article data-start={message.clientSendKey}>
          {message.localDelivery?.phase} {message.body}
        </article>
      );
    },
  };
});
vi.mock("../thread/surface-chips.js", async () => ({
  TranscriptSurfacesContext: (await import("react")).createContext(null),
}));
vi.mock("../thread/draft-attachments.js", () => ({
  attachmentKey: (item: { readonly id: string }) => item.id,
  draftAttachmentPart: () => null,
  forgetDraftFiles: harness.forgetDraftFiles,
  sameDraftAttachmentKeys: () => true,
  useDraftAttachments: () => ({
    items: [],
    release: () => undefined,
    renew: () => false,
    settled: true,
  }),
}));
vi.mock("../thread/shelf/use-composer-shelf.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../thread/shelf/use-composer-shelf.js")>();
  return {
    ...actual,
    useDraftPlaces: (input: Parameters<typeof actual.useDraftPlaces>[0]) =>
      actual.useDraftPlaces({ ...input, offered: harness.autoPage }),
  };
});
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({
    drafts: harness.drafts!,
    getSnapshot: () => ({
      selection: { deploymentId: harness.deploymentId, hostClient: harness.hostClient },
    }),
  }),
  useMobileSelector: (select: (snapshot: unknown) => unknown) =>
    select({
      rows: [{ deploymentId: harness.deploymentId, name: "Mac mini" }],
    }),
}));
vi.mock("../thread/first-message.js", async () => {
  const actual = await vi.importActual<typeof import("../thread/first-message.js")>(
    "../thread/first-message.js",
  );
  return {
    ...actual,
    FirstMessageComposer: (props: ComponentProps<typeof FirstMessageComposer>) => {
      harness.composerProps = props;
      return <actual.FirstMessageComposer {...props} />;
    },
  };
});

const { NewTaskPane } = await import("./new-task.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let client: MockHostClient | null = null;
let offlineClient: MockHostClient | null = null;

afterEach(() => {
  composerEditorFake.ahead = null;
  act(() => root?.unmount());
  root = null;
  if (client) disposeMessageOutbox(client);
  client?.dispose();
  client = null;
  offlineClient?.dispose();
  offlineClient = null;
  harness.actionLines = [];
  harness.onEditorFocus.mockClear();
  harness.forgetDraftFiles.mockClear();
  harness.autoPage = null;
  harness.composerProps = null;
  harness.menus.clear();
  harness.presents.clear();
  harness.drafts = null;
  harness.hostClient = null;
  harness.focus.back = null;
  harness.navigate.mockReset();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function loadHome(suggestions?: MockHostClientOptions["suggestions"]) {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(suggestions === undefined ? {} : { suggestions }),
  });
  client = host;
  const files = new MemoryPrivateFilesystem();
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-11T10:00:00Z"),
    privateFiles: files,
  });
  await Promise.all([host.load(), drafts.load()]);
  attachOutbox(host, drafts);
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  harness.deploymentId = deploymentId;
  harness.drafts = drafts;
  harness.hostClient = host;
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  root = view;

  const render = (
    homeRoot?: HomeRoot,
    shellUserId: UserId | null = null,
    place: {
      readonly folder?: string;
      readonly groupId?: string | null;
      readonly onFolder?: (folder: string | null) => void;
      readonly onStarted?: (threadId: string) => boolean;
      readonly onGroup?: (groupId: string | null) => void;
      readonly manager?: boolean;
      readonly onManager?: (manager: boolean) => void;
    } = {},
  ) =>
    act(async () => {
      if (shellUserId && !offlineClient) {
        // The shell is local. No socket has accepted a scope or loaded resources yet.
        offlineClient = new MockHostClient({
          connectionController: createConnectionController({
            driver: {
              connect: async () => {
                throw new Error("offline");
              },
            },
          }),
        });
        offlineClient.goOffline();
        vi.spyOn(offlineClient, "getSnapshot").mockReturnValue({
          ...offlineClient.getSnapshot(),
          user: { ...snapshot.user!, id: shellUserId },
          environments: [],
          harnesses: [],
          loadedResources: [],
        });
      }
      view.render(
        <NewTaskPane
          folder={place.folder}
          groupId={place.groupId ?? null}
          onFolder={place.onFolder}
          onGroup={place.onGroup ?? (() => undefined)}
          manager={place.manager}
          onManager={place.onManager}
          autoFocus={false}
          avoidKeyboard={false}
          deploymentId={deploymentId}
          hostClient={shellUserId === null ? host : offlineClient}
          onEditorFocus={harness.onEditorFocus}
          onStarted={place.onStarted ?? (() => true)}
          root={homeRoot}
        />,
      );
    });

  return { container, deploymentId, drafts, files, host, render, snapshot, view };
}

function attachOutbox(host: MockHostClient, drafts: ThreadDraftStore) {
  const outboxRecords = new Map<string, string>();
  initializeMessageOutbox(host, {
    storage: createMessageOutboxStorage({
      read: async (key) => outboxRecords.get(key) ?? null,
      write: async (key, value) => {
        outboxRecords.set(key, value);
      },
      remove: async (key) => {
        outboxRecords.delete(key);
      },
    }),
    drafts: {
      restore: (scope, entry, isCurrent) => drafts.restoreMessage(scope, entry, isCurrent),
    },
    legacy: drafts.legacyMessages,
  });
}

/** Types into the composer and waits for the draft to be saved, as Send does. */
async function write(
  drafts: ThreadDraftStore,
  deploymentId: string,
  userId: string,
  text: string,
  draftId = homeDraftId,
) {
  await act(async () => harness.composerProps!.onChangeText(text));
  await vi.waitFor(async () =>
    expect(
      (await drafts.readSavedDraft(deploymentId, userId, newTaskDraftKey(draftId)))?.text,
    ).toBe(text),
  );
}

type StartCommand = Extract<HostApiCommandInput, { type: "thread.start" }>;
/** The new tasks the Host is asked to start from here on, each answered by `answer` if given. */
function watchStarts(
  host: MockHostClient,
  answer?: (command: StartCommand) => ReturnType<MockHostClient["dispatch"]>,
) {
  const started = vi.fn<(command: StartCommand) => void>();
  const dispatch = host.dispatch.bind(host);
  vi.spyOn(host, "dispatch").mockImplementation(((...args: Parameters<typeof host.dispatch>) => {
    if (args[0].type !== "thread.start") return dispatch(...args);
    started(args[0]);
    return answer ? answer(args[0]) : dispatch(...args);
  }) as typeof host.dispatch);
  return started;
}

/** The `+` menu's choices, one row each, as the bar hands them to the system menu. */
function plusMenu(): readonly MenuOption[] {
  return (harness.menus.get("Add to your message") ?? []).flatMap((section) =>
    Array.isArray(section) ? section : [section as MenuOption],
  );
}

function runOnMenu(): readonly MenuOption[] {
  const trigger = document.querySelector('[data-menu^="Run on "]')?.getAttribute("data-menu");
  if (!trigger) throw new Error("Expected a computer picker");
  return harness.menus.get(trigger)!.flat();
}

describe("where a new task goes", () => {
  /** The line's words, its names as the menus they are. */
  const line = () => document.querySelector('[data-testid="task-place"]')?.textContent ?? null;
  const menu = (label: string) => {
    const options = harness.menus.get(label);
    if (!options) throw new Error(`No menu called ${label}`);
    return options.flat();
  };
  const choose = (label: string, option: string) =>
    act(async () =>
      menu(label)
        .find((item) => item.label === option)!
        .onPress(),
    );
  const typeName = async (name: string) => {
    const field = document.querySelector<HTMLInputElement>('[aria-label="New group"] input')!;
    await act(async () => {
      Reflect.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, name);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const create = () =>
    act(async () =>
      document
        .querySelector<HTMLElement>('[aria-label="New group"] [aria-label="Create"]')!
        .click(),
    );

  it("says only the computer until there are groups, then offers every group and the way out", async () => {
    const { host, render } = await loadHome();
    const onGroup = vi.fn();
    await render(undefined, null, { onGroup });
    expect(line()).toMatch(/^Run on /u);
    let sales!: string;
    let hiring!: string;
    await act(async () => {
      sales = await host.createTaskGroup("Sales");
      hiring = await host.createTaskGroup("Hiring");
    });
    expect(line()).toMatch(/^Run on .+Add to group$/u);
    const computer = line()!.replace(/Add to group$/u, "");
    expect(menu("Add to group").map(({ label, selected }) => [label, selected])).toEqual([
      ["Hiring", false],
      ["Sales", false],
      ["New group…", undefined],
    ]);
    expect(onGroup).not.toHaveBeenCalled();
    await choose("Add to group", "Hiring");
    expect(onGroup).toHaveBeenLastCalledWith(hiring);

    await render(undefined, null, { groupId: sales, onGroup });
    expect(line()).toBe(`${computer}in Sales`);
    expect(menu("Group: Sales").map(({ label, selected }) => [label, selected])).toEqual([
      ["Hiring", false],
      ["Sales", true],
      ["New group…", undefined],
      ["Remove from group", undefined],
    ]);
    await choose("Group: Sales", "Remove from group");
    expect(onGroup).toHaveBeenLastCalledWith(null);
    // Deleted while the task is written, it holds nothing any more.
    await act(async () => host.deleteTaskGroup(sales));
    expect(line()).toBe(`${computer}Add to group`);
  });

  it("starts the task in its group and folder on Send, then lets go of both", async () => {
    const { host, render } = await loadHome();
    const sales = await host.createTaskGroup("Sales");
    const start = watchStarts(host);
    const folder = "/Users/person/Clients/acme";
    const onFolder = vi.fn();
    const onGroup = vi.fn();
    await render(undefined, null, { folder, groupId: sales, onFolder, onGroup });
    // The folder's icon and its own name, then the group.
    expect(line()).toMatch(/^Run on .*acmein Sales$/u);
    // Its menu names the folder over its path, which the line leaves out.
    expect(menu(`Folder: ${folder}`)[0]).toMatchObject({ detail: folder, label: "acme" });
    expect(document.body.textContent).not.toMatch(/confirm|outside agent home/iu);
    await act(async () => harness.composerProps!.onChangeText("Check leads"));
    await act(async () => harness.composerProps!.onSend(null, "Check leads"));
    await vi.waitFor(() =>
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ folder, groupId: sales })),
    );
    await vi.waitFor(() => expect(onGroup).toHaveBeenCalledExactlyOnceWith(null));
    expect(onFolder).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("leaves the folder for Agent home from the folder's own menu", async () => {
    const { render } = await loadHome();
    const onFolder = vi.fn();
    await render(undefined, null, { folder: "notes", onFolder });
    expect(line()).toMatch(/^Run on .*notes$/u);
    await choose("Folder: notes", "notes");
    expect(onFolder).not.toHaveBeenCalled();
    await choose("Folder: notes", "Agent home");
    expect(onFolder).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("names a new group and chooses it", async () => {
    const { host, render } = await loadHome();
    await host.createTaskGroup("Sales");
    const onGroup = vi.fn();
    await render(undefined, null, { onGroup });
    await choose("Add to group", "New group…");
    await typeName("Finance");
    await create();
    expect(document.querySelector('[aria-label="New group"]')).toBeNull();
    const finance = host.getSnapshot().taskGroups!.find(({ name }) => name === "Finance")!.id;
    expect(onGroup).toHaveBeenCalledExactlyOnceWith(finance);
  });

  it("puts the task in a group made late only while its own sheet still asks for it", async () => {
    const { host, render } = await loadHome();
    const sales = await host.createTaskGroup("Sales");
    const hiring = await host.createTaskGroup("Hiring");
    const onGroup = vi.fn();
    const made: ((id: string) => void)[] = [];
    vi.spyOn(host, "createTaskGroup").mockImplementation(
      () => new Promise<string>((resolve) => made.push(resolve)),
    );
    const sheet = () => document.querySelector('[aria-label="New group"]');
    await render(undefined, null, { groupId: sales, onGroup });

    // Dismissed while its group is made, then asked for again: the first group, once made,
    // moves nobody and leaves the later sheet and its words alone.
    await choose("Group: Sales", "New group…");
    await typeName("Ops");
    await create();
    await act(async () => sheet()!.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
    await choose("Group: Sales", "New group…");
    await typeName("Legal");
    await act(async () => made[0]!("group_ops"));
    expect(onGroup).not.toHaveBeenCalled();
    expect(sheet()!.querySelector("input")!.value).toBe("Legal");

    // Put in another group and back while the next is made: that last choice stands.
    await create();
    await render(undefined, null, { groupId: hiring, onGroup });
    await render(undefined, null, { groupId: sales, onGroup });
    await act(async () => made[1]!("group_legal"));
    expect(onGroup).not.toHaveBeenCalled();
    expect(sheet()).toBeNull();
  });
});

describe("setting up a personal manager", () => {
  const start = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(`[aria-label="${managerWords.sayHi}"]`);
  const chat = { chat: true, folder: "manager", title: "Personal manager" };

  it("says what it is and starts it with nothing written, as a chat on the main computer", async () => {
    const { container, host, render, snapshot } = await loadHome();
    const sales = await host.createTaskGroup("Sales");
    const started = watchStarts(host);
    const onManager = vi.fn();
    const onGroup = vi.fn();
    await render(homeRoot(), null, {
      folder: "notes",
      groupId: sales,
      manager: true,
      onGroup,
      onManager,
    });
    expect(container.textContent).toContain("Personal manager");
    expect(container.textContent).not.toContain("What do you want to get done?");
    expect(document.querySelector('[data-testid="task-place"]')).toBeNull();
    expect(starterLabels(container)).toEqual([]);
    await act(async () => start(container)!.click());
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    // It stays the manager's while its chat fades in over it, and is a new task once back in front.
    await vi.waitFor(() => expect(harness.focus.back).not.toBeNull());
    expect(harness.composerProps?.started).toBe(true);
    expect(onManager).not.toHaveBeenCalled();
    act(() => harness.focus.back!());
    const [command] = started.mock.calls[0]!;
    const main = snapshot.environments.find(({ kind }) => kind === "main")!;
    expect(command).toMatchObject({
      ...chat,
      content: [
        {
          type: "text",
          text: managerWords.hello,
        },
      ],
    });
    // No computer named is the main one.
    expect(command).not.toHaveProperty("environmentId");
    expect(
      snapshot.harnesses.find(({ id }) => id === command!.execution?.harnessInstanceId)
        ?.environmentId,
    ).toBe(main.id);
    expect(command).not.toHaveProperty("groupId");
    expect(onManager).toHaveBeenCalledExactlyOnceWith(false);
    expect(onGroup).not.toHaveBeenCalled();
  });

  it("sends what is written instead, and a refused start comes back as its setup", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const started = watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    const onManager = vi.fn();
    const onFolder = vi.fn();
    await render(undefined, null, { manager: true, onFolder, onManager });
    expect(start(container)).not.toBeNull();
    await write(drafts, deploymentId, snapshot.user!.id, "Run my hiring", managerDraftId);
    expect(start(container)).toBeNull();
    await act(async () => harness.composerProps!.onSend(null, "Run my hiring"));
    // It says what the words start, and is shown as it is sent.
    const said = managerFirstMessage("Run my hiring");
    const content = [{ type: "text", text: said }];
    expect(said).toMatch(/^Run my hiring\n\n/u);
    const kept = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(kept()?.textContent).toBe(`rejected ${said}`));
    expect(started).toHaveBeenCalledWith(expect.objectContaining({ ...chat, content }));
    onManager.mockClear();
    await act(async () => harness.delivery!.act(kept()!.dataset.start!, "edit"));
    await vi.waitFor(() => expect(harness.composerProps?.text).toBe(said));
    expect(onManager).toHaveBeenCalledExactlyOnceWith(true);
    expect(onFolder).not.toHaveBeenCalled();
    // Taken back and sent again, it says it once.
    started.mockClear();
    await act(async () => harness.composerProps!.onSend(null, said));
    await vi.waitFor(() =>
      expect(started).toHaveBeenCalledWith(expect.objectContaining({ ...chat, content })),
    );
  });

  it("keeps a half-written task to itself, its computer and AI with it", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const other = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const started = watchStarts(host);
    const task = () => drafts.readDraft(deploymentId, userId, newTaskDraftKey(homeDraftId));
    await render();
    await act(async () =>
      runOnMenu()
        .find((row) => row.id === other.id)!
        .onPress(),
    );
    await write(drafts, deploymentId, userId, "Plan the offsite");
    const half = task();
    expect(half?.pick?.selection?.environmentId).toBe(other.id);
    await render(undefined, null, { manager: true });
    expect(harness.composerProps?.text).toBe("");
    await act(async () => start(container)!.click());
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    expect(started.mock.calls[0]![0].content).toEqual([{ type: "text", text: managerWords.hello }]);
    expect(task()).toEqual(half);
    await render();
    expect(harness.composerProps?.text).toBe("Plan the offsite");
    expect(harness.composerProps?.execution.environmentId).toBe(other.id);
  });

  it("keeps a half-written manager through a new task and a restart", async () => {
    const { container, deploymentId, drafts, files, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const started = watchStarts(host);
    await render(undefined, null, { manager: true });
    await write(drafts, deploymentId, userId, "Run my hiring", managerDraftId);
    await render();
    expect(harness.composerProps?.text).toBe("");
    await write(drafts, deploymentId, userId, "Call the bank");
    await act(async () => harness.composerProps!.onSend(null, "Call the bank"));
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    expect(started.mock.calls[0]![0]).toMatchObject({
      content: [{ type: "text", text: "Call the bank" }],
    });
    expect(started.mock.calls[0]![0]).not.toHaveProperty("chat");
    const relaunched = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-11T11:00:00Z"),
      privateFiles: files,
    });
    await relaunched.load();
    act(() => root!.unmount());
    root = createRoot(container);
    harness.drafts = relaunched;
    await act(async () =>
      root!.render(
        <NewTaskPane
          autoFocus={false}
          avoidKeyboard={false}
          deploymentId={deploymentId}
          groupId={null}
          hostClient={host}
          manager
          onGroup={() => undefined}
          onStarted={() => true}
        />,
      ),
    );
    expect(harness.composerProps?.text).toBe("Run my hiring");
    expect(start(container)).toBeNull();
  });

  it("brings a refused task back to the new task when it is taken back from here", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await render();
    await write(drafts, deploymentId, userId, "Call the bank");
    await act(async () => harness.composerProps!.onSend(null, "Call the bank"));
    const kept = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(kept()?.textContent).toBe("rejected Call the bank"));
    const onManager = vi.fn();
    const onFolder = vi.fn();
    await render(undefined, null, { manager: true, onFolder, onManager });
    await write(drafts, deploymentId, userId, "Run my hiring", managerDraftId);
    await act(async () => harness.delivery!.act(kept()!.dataset.start!, "edit"));
    await vi.waitFor(() => expect(onManager).toHaveBeenCalledExactlyOnceWith(false));
    expect(onFolder).toHaveBeenCalledExactlyOnceWith(null);
    expect(harness.composerProps?.text).toBe("Run my hiring");
    await render();
    expect(harness.composerProps?.text).toBe("Call the bank");
  });

  it("leaves the hello in the manager's field while its AI is chosen", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const started = watchStarts(host);
    const key = newTaskDraftKey(managerDraftId);
    await render(undefined, null, { manager: true });
    const { environmentId, selection } = harness.composerProps!.execution;
    // The account it was to run on has gone, so which AI is still to be chosen.
    const gone = { selection: { ...selection!, harnessInstanceId: createId("harnessInstance") } };
    await act(async () =>
      drafts.writePick(
        deploymentId,
        userId,
        key,
        gone,
        drafts.readDraft(deploymentId, userId, key)?.pick,
      ),
    );
    expect(harness.composerProps?.blocker?.choose).toBe(true);
    await act(async () => start(container)!.click());
    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith("NewThread", {
      deploymentId,
      environmentId,
      manager: true,
    });
    expect(started).not.toHaveBeenCalled();
    // The picker writes the choice to the draft it was opened for.
    await act(async () =>
      drafts.writePick(deploymentId, userId, key, { selection: selection! }, gone),
    );
    expect(harness.composerProps).toMatchObject({ blocker: null, text: managerWords.hello });
    expect(drafts.readDraft(deploymentId, userId, newTaskDraftKey(homeDraftId))).toBeNull();
  });

  /** Makes a task of the Home's someone the person texts, as another device can. */
  const text = async (host: MockHostClient) => {
    const { id: threadId } = host.getSnapshot().threads.find((thread) => !thread.doneAt)!;
    await act(async () =>
      host.dispatch({
        type: "thread.chat.set",
        threadId,
        chat: true,
        idempotencyKey: `chat:${threadId}`,
      }),
    );
    return threadId;
  };

  it.each([
    ["what was written", "Run my hiring", "Dinner?\n\nRun my hiring"],
    ["nothing of a hello nobody sent", managerWords.hello, "Dinner?"],
  ])("goes on in a chat that began somewhere else, with %s", async (_case, words, brought) => {
    const { deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const started = watchStarts(host);
    const onManager = vi.fn();
    const onStarted = vi.fn(() => true);
    const { id } = snapshot.threads.find((thread) => !thread.doneAt)!;
    await drafts.writeDraft(deploymentId, userId, id, "Dinner?");
    await render(undefined, null, { manager: true, onManager, onStarted });
    await write(drafts, deploymentId, userId, words, managerDraftId);
    expect(onStarted).not.toHaveBeenCalled();
    expect(await text(host)).toBe(id);
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(id);
    expect(onManager).toHaveBeenCalledExactlyOnceWith(false);
    await vi.waitFor(() =>
      expect(drafts.readDraft(deploymentId, userId, newTaskDraftKey(managerDraftId))).toBeNull(),
    );
    expect(drafts.readDraft(deploymentId, userId, id)?.text).toBe(brought);
    expect(started).not.toHaveBeenCalled();
  });

  it("brings along the files and places too, which this phone then keeps no copy of", async () => {
    const { deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const key = newTaskDraftKey(managerDraftId);
    const plan = {
      attachmentId: createId("attachment"),
      expiresAt: null,
      localUri: "file:///private/plan.draft",
      mediaType: "text/plain",
      name: "plan.txt",
      sizeBytes: 4,
      status: "ready" as const,
    };
    const phone = {
      display: "main",
      machineId: createId("device"),
      name: "Phone",
      type: "phone" as const,
    };
    await drafts.writeDraftAttachments(deploymentId, userId, key, [plan]);
    await drafts.writeDraftPlaces(deploymentId, userId, key, [phone]);
    await render(undefined, null, { manager: true, onManager: vi.fn() });
    const id = await text(host);
    await vi.waitFor(() => expect(harness.forgetDraftFiles).toHaveBeenCalledOnce());
    expect(harness.forgetDraftFiles).toHaveBeenCalledWith(
      { deploymentId, draftId: managerDraftId, kind: "new-task", userId },
      [plan.localUri],
    );
    expect(drafts.readDraft(deploymentId, userId, id)).toMatchObject({
      attachments: [{ ...plan, localUri: null }],
      places: [phone],
      text: "",
    });
    expect(drafts.readDraft(deploymentId, userId, key)).toBeNull();
  });

  it("stays while the first message waits for the Home, and starts no other with the next", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const userId = snapshot.user!.id;
    const make = host.dispatch.bind(host);
    let away = true;
    const started = watchStarts(host, async () => {
      if (away) throw new TypeError("The connection was lost.");
      return (await make(started.mock.calls.at(-1)![0])) as never;
    });
    const onManager = vi.fn();
    const onStarted = vi.fn(() => true);
    await render(undefined, null, { manager: true, onManager, onStarted });
    await act(async () => start(container)!.click());
    const kept = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(kept()?.textContent).toContain(managerWords.hello));
    // It is there to take back, with nothing else to start.
    await vi.waitFor(() => expect(harness.composerProps?.started).toBe(false));
    expect(onManager).not.toHaveBeenCalled();
    expect(start(container)).toBeNull();
    await write(drafts, deploymentId, userId, "And my hiring", managerDraftId);
    expect(harness.composerProps?.blocker).toEqual({
      choose: false,
      reason: managerWords.onItsWay,
    });
    away = false;
    act(() => host.goOffline());
    await act(async () => host.load());
    await vi.waitFor(() => expect(onManager).toHaveBeenCalledExactlyOnceWith(false));
    const [chat] = taskList(host.getSnapshot()).chats;
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(chat!.threadId);
    await vi.waitFor(() =>
      expect(drafts.readDraft(deploymentId, userId, chat!.threadId)?.text).toBe("And my hiring"),
    );
    expect(drafts.readDraft(deploymentId, userId, newTaskDraftKey(managerDraftId))).toBeNull();
  });

  it("aims at the main computer whatever computer a new task last ran on", async () => {
    const { host, render, snapshot } = await loadHome();
    const main = snapshot.environments.find(({ kind }) => kind === "main")!;
    const other = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    expect(other.id).not.toBe(main.id);
    const started = watchStarts(host);
    await render();
    await act(async () =>
      runOnMenu()
        .find((row) => row.id === other.id)!
        .onPress(),
    );
    expect(harness.composerProps?.execution.environmentId).toBe(other.id);
    await render(undefined, null, { manager: true });
    await vi.waitFor(() => expect(harness.composerProps?.execution.environmentId).toBe(main.id));
    expect(started).not.toHaveBeenCalled();
  });
});

describe("NewTaskPane computer selection", () => {
  it.each([
    { allowed: true, interactive: true, offer: true },
    { allowed: false, interactive: true, offer: false },
    { allowed: true, interactive: false, offer: false },
  ])(
    "guides sign-in on the chosen Linux workspace (allowed $allowed, interactive $interactive)",
    async ({ allowed, interactive, offer }) => {
      const { container, deploymentId, host, render, snapshot } = await loadHome();
      const linux = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
      linux.name = "Linux workspace";
      linux.managedWorkspace = true;
      linux.harnessAuthenticationAllowed = allowed;
      linux.harnessCatalogs = linux.harnessCatalogs.map((catalog): typeof catalog => ({
        connections: [],
        detail: "Sign in required",
        driverKind: catalog.driverKind,
        harnessInstanceId: catalog.harnessInstanceId,
        models: [],
        setupMethods: interactive
          ? [{ kind: "device-code", label: "Sign in", methodId: "device-code" }]
          : [],
        status: "authentication-required",
        subProviders: [],
      }));
      const create = watchStarts(host);
      await render();
      expect(harness.composerProps?.execution.runnable.length).toBeGreaterThan(0);
      await act(async () =>
        runOnMenu()
          .find((row) => row.id === linux.id)!
          .onPress(),
      );
      expect(harness.composerProps?.blocker?.choose).toBe(false);
      expect(harness.composerProps?.selectionLabel).toBe("Choose AI");
      if (offer) {
        expect(container.textContent).toContain("Choose AI to sign in on Linux workspace");
        expect(container.textContent).not.toContain("computer or the web");
        await act(async () => container.querySelector("textarea")!.focus());
        await act(async () =>
          container
            .querySelector<HTMLElement>('[aria-label^="AI:"][aria-label*="Choose AI"]')!
            .click(),
        );
        expect(harness.navigate).toHaveBeenCalledWith("NewThread", {
          deploymentId,
          environmentId: linux.id,
        });
      } else {
        expect(container.textContent).not.toContain("Choose AI to sign in");
        expect(container.textContent).toContain("computer or the web");
      }
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("hides the picker when there is only one healthy computer", async () => {
    const { container, host, render, snapshot } = await loadHome();
    const main = snapshot.environments.find((env) => env.kind === "main")!;
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...snapshot,
      environments: [main],
      harnesses: snapshot.harnesses.filter((harness) => harness.environmentId === main.id),
    });
    await render();
    await act(async () => container.querySelector("textarea")!.focus());
    // `+` only adds to the message: what runs it is chosen elsewhere.
    expect(plusMenu().map((item) => item.id)).toEqual(["camera", "photos", "files", "tabs"]);
    expect(container.querySelector('[data-menu^="Run on "]')).toBeNull();
  });

  it("keeps a disconnected pick visible and lets the user switch away without losing the draft", async () => {
    const { container, host, render, snapshot } = await loadHome();
    const main = snapshot.environments.find((env) => env.kind === "main")!;
    const laptop = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    await render();
    await act(async () => {
      harness.composerProps!.onChangeText("Review meeting notes");
      runOnMenu()
        .find((option) => option.id === laptop.id)!
        .onPress();
    });
    await act(async () => host.setEnvironmentConnected(laptop.id, false));
    expect(
      container.querySelector('[data-menu="Run on Alex\'s MacBook Pro, Offline"]'),
    ).not.toBeNull();
    expect(runOnMenu().find((row) => row.selected)?.id).toBe(laptop.id);
    expect(harness.composerProps?.execution.selection).toBeNull();
    expect(harness.composerProps?.blocker?.choose).toBe(false);
    await act(async () =>
      runOnMenu()
        .find((option) => option.id === main.id)!
        .onPress(),
    );
    expect(harness.composerProps?.execution.selection?.environmentId).toBe(main.id);
    expect(container.querySelector("textarea")?.value).toBe("Review meeting notes");
  });

  it("offers the computer under the question, separate from message actions", async () => {
    const { container, render, snapshot } = await loadHome();
    await render();
    const computers = runOnMenu();
    expect(computers.length).toBeGreaterThan(1);
    expect(plusMenu().some((item) => item.id === "run-on")).toBe(false);
    for (const option of computers) {
      expect(snapshot.environments.some((env) => env.id === option.id)).toBe(true);
      expect(plusMenu().some((item) => item.id === option.id)).toBe(false);
      expect(option.label).not.toMatch(/\n|Home|Online/u);
    }
    expect(computers.filter((option) => option.selected)).toHaveLength(1);
    const invitation = container.querySelector('[data-testid="stage-invitation"]')!;
    expect(invitation.textContent).toContain("What do you want to get done?");
    expect(invitation.querySelector('[data-menu="Run on Mac mini"]')).not.toBeNull();
    expect(plusMenu().some((option) => option.id === "copy-path")).toBe(false);
  });

  it("shows the selected computer before and during editing and switches back without replacing the field", async () => {
    const { container, render, snapshot } = await loadHome();
    await render();
    const main = snapshot.environments.find((env) => env.kind === "main")!;
    const other = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const field = container.querySelector("textarea")!;
    await act(async () =>
      runOnMenu()
        .find((option) => option.id === other.id)!
        .onPress(),
    );
    expect(container.textContent).toContain("Run on Alex's MacBook Pro");
    await act(async () => field.focus());
    expect(container.querySelectorAll('[data-menu^="Run on "]')).toHaveLength(1);
    expect(container.querySelector('[data-shape="rounded"] [data-menu^="Run on "]')).toBeNull();
    expect(runOnMenu().find((choice) => choice.selected)?.id).toBe(other.id);
    await act(async () =>
      runOnMenu()
        .find((choice) => choice.id === main.id)!
        .onPress(),
    );
    expect(container.querySelector("textarea")).toBe(field);
    expect(container.textContent).toContain("Run on Mac mini");
    expect(runOnMenu().find((choice) => choice.selected)?.id).toBe(main.id);
    await act(async () => field.blur());
    expect(container.querySelectorAll('[data-menu^="Run on "]')).toHaveLength(1);
  });

  it("starts the task with the computer and AI just picked, which change nothing before Send", async () => {
    const { deploymentId, drafts, host, render, snapshot } = await loadHome();
    const laptop = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const remember = vi.spyOn(host, "rememberExecution");
    const start = watchStarts(host);
    const opened = vi.fn(() => true);
    await render(undefined, null, { onStarted: opened });
    await write(drafts, deploymentId, snapshot.user!.id, "Check disk space");
    // The pick and Send in one turn: nothing saved in between.
    await act(async () => {
      runOnMenu()
        .find((item) => item.id === laptop.id)!
        .onPress();
    });
    const { selection } = harness.composerProps!.execution;
    expect(selection?.environmentId).toBe(laptop.id);
    await act(async () => harness.composerProps!.onSend(null, "Check disk space"));
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(harness.actionLines).toEqual([]);
    expect(start.mock.calls[0]![0]).toMatchObject({
      content: [{ type: "text", text: "Check disk space" }],
      environmentId: laptop.id,
      execution: {
        harnessInstanceId: selection!.harnessInstanceId,
        modelSelection: selection!.modelSelection,
      },
      picked: true,
    });
    expect(remember).not.toHaveBeenCalled();
    // One task, opened once, and the draft is empty for the next one.
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect(harness.composerProps?.text).toBe("");
  });

  it.each(["before acceptance", "after acceptance"])(
    "starts one task when the first send loses its connection %s",
    async (cut) => {
      const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
      const words = "Collect the two readings and make a spoken summary.";
      const main = snapshot.environments.find((env) => env.kind === "main")!;
      snapshot.environments.splice(0, snapshot.environments.length, main);
      main.managedWorkspace = true;
      main.can = { executeTasks: true, wakeWorkspace: true };
      const initial = new Set(snapshot.threads.map(({ id }) => id));
      const attempts: StartCommand[] = [];
      const dispatch = host.dispatch.bind(host);
      vi.spyOn(host, "dispatch").mockImplementation((async (
        ...args: Parameters<typeof host.dispatch>
      ) => {
        const [command] = args;
        if (command.type !== "thread.start") return dispatch(...args);
        attempts.push(command);
        if (attempts.length > 1) return dispatch(...args);
        if (cut === "after acceptance") await dispatch(...args);
        host.connection.stop();
        throw new TypeError("The connection was lost.");
      }) as typeof host.dispatch);
      const newThreads = () => host.getSnapshot().threads.filter(({ id }) => !initial.has(id));
      await render();
      await write(drafts, deploymentId, snapshot.user!.id, words);
      await act(async () => harness.composerProps!.onSend(null, words));
      await vi.waitFor(() => expect(attempts).toHaveLength(1));
      await vi.waitFor(() => expect(host.connection.getSnapshot().phase).not.toBe("ready"));
      expect(newThreads()).toHaveLength(cut === "after acceptance" ? 1 : 0);

      await act(async () => host.connection.start());
      await vi.waitFor(() => expect(newThreads()).toHaveLength(1));
      await vi.waitFor(() => expect(container.querySelector("[data-start]")).toBeNull());
      await act(async () => host.connection.stop());
      await act(async () => host.connection.start());
      expect(newThreads()).toMatchObject([{ environmentId: main.id }]);
      expect(attempts[0]!.idempotencyKey).toBeTruthy();
      expect(new Set(attempts.map((attempt) => attempt.idempotencyKey)).size).toBe(1);
      expect(attempts[0]).toMatchObject({ content: [{ type: "text", text: words }] });
      expect(harness.composerProps?.text).toBe("");
    },
  );

  it("keeps a task sent offline on Home, its pick with it, and starts it once back", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const laptop = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const start = watchStarts(host);
    await render();
    await act(async () =>
      runOnMenu()
        .find((item) => item.id === laptop.id)!
        .onPress(),
    );
    await write(drafts, deploymentId, snapshot.user!.id, "Read my mail");
    await act(async () => host.connection.stop());
    await act(async () => harness.composerProps!.onSend(null, "Read my mail"));
    await vi.waitFor(() =>
      expect(container.querySelector("[data-start]")?.textContent).toBe("waiting Read my mail"),
    );
    expect(start).not.toHaveBeenCalled();
    // The composer is free for the next one meanwhile.
    expect(harness.composerProps).toMatchObject({ started: false, text: "" });
    await act(async () => host.connection.start());
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.calls[0]![0]).toMatchObject({ environmentId: laptop.id });
    await vi.waitFor(() => expect(container.querySelector("[data-start]")).toBeNull());
  });

  it("keeps a refused task on Home, and Edit brings back its words and its place", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const sales = await host.createTaskGroup("Sales");
    const onFolder = vi.fn();
    const onGroup = vi.fn();
    const start = watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await render(undefined, null, {
      folder: "/Users/person/acme",
      groupId: sales,
      onFolder,
      onGroup,
    });
    await write(drafts, deploymentId, snapshot.user!.id, "Call the bank");
    await act(async () => harness.composerProps!.onSend(null, "Call the bank"));
    await vi.waitFor(() =>
      expect(container.querySelector("[data-start]")?.textContent).toBe("rejected Call the bank"),
    );
    expect(start).toHaveBeenCalledOnce();
    expect(harness.composerProps?.text).toBe("");
    onFolder.mockClear();
    onGroup.mockClear();
    const key = container.querySelector<HTMLElement>("[data-start]")!.dataset.start!;
    await act(async () => harness.delivery!.act(key, "edit"));
    await vi.waitFor(() => expect(harness.composerProps?.text).toBe("Call the bank"));
    expect(container.querySelector("[data-start]")).toBeNull();
    expect(onFolder).toHaveBeenCalledExactlyOnceWith("/Users/person/acme");
    expect(onGroup).toHaveBeenCalledExactlyOnceWith(sales);
  });
});

const pluginId = "plg_suggestions";
const items = [
  { id: "week", title: "Plan the week", detail: "Use my calendar", text: "Plan my week" },
  { id: "notes", title: "Review notes", detail: "Find follow-ups", text: "Review my notes" },
  { id: "slides", title: "Draft slides", detail: "Outline a deck", text: "Draft some slides" },
  { id: "budget", title: "Review budget", detail: "Check spending", text: "Review my budget" },
];
const setupLabel = `${homeSetupStarter.title}, ${homeSetupStarter.detail}`;

function starterLabels(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll('[data-testid="starters"] [role="button"]'),
    (button) => button.getAttribute("aria-label")!,
  );
}

async function tapStarter(container: HTMLElement, label: string): Promise<void> {
  const button = container.querySelector<HTMLElement>(
    `[data-testid="starters"] [aria-label="${label}"]`,
  );
  if (!button) throw new Error(`Missing starter button: ${label}`);
  await act(async () => button.click());
}

describe("NewTaskPane Home suggestions", () => {
  it("keeps the first tap on the same editor when a saved Home connects and suggestions arrive", async () => {
    const { container, host, snapshot, render } = await loadHome({
      setup: "offered",
    });
    const pending = Promise.withResolvers<void>();
    const rpc = host.rpc;
    const get = vi.fn(async (...args: Parameters<(typeof rpc)["plugins.call"]>) => {
      await pending.promise;
      return rpc["plugins.call"](...args);
    });
    Object.defineProperty(host, "rpc", {
      value: new Proxy(rpc, {
        get: (target, key) => (key === "plugins.call" ? get : Reflect.get(target, key)),
      }),
    });
    await render(homeRoot(), snapshot.user!.id);
    const field = container.querySelector("textarea")!;
    await act(async () => field.focus());
    expect(harness.onEditorFocus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(field);
    await render(homeRoot());
    expect(container.querySelector("textarea")).toBe(field);
    expect(get).toHaveBeenCalledOnce();
    const before = harness.composerProps;
    await act(async () => pending.resolve());
    expect(harness.composerProps).toBe(before);
    expect(document.activeElement).toBe(field);
    expect(starterLabels(container)).toEqual([]);
    await act(async () => field.blur());
    expect(starterLabels(container)).toEqual([setupLabel, "Dismiss Set up Opensteer"]);
    expect(get).toHaveBeenCalledOnce();
  });

  it("keeps a saved draft compact while accounts are loading, with Send disabled", async () => {
    const { container, deploymentId, drafts, host, snapshot, render } = await loadHome();
    const userId = snapshot.user!.id;
    await drafts.writeDraft(deploymentId, userId, newTaskDraftKey(homeDraftId), "My draft");
    await render(homeRoot(), userId);
    const field = container.querySelector("textarea")!;
    const line = container.querySelector('[data-testid="composer-rest-line"]');
    expect(line?.textContent).toBe("My draft");
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...snapshot,
      environments: [],
      harnesses: [],
      loadedResources: [],
    });
    await render(homeRoot());
    expect(container.textContent).toContain("Checking your AI accounts");
    expect(container.querySelector("textarea")).toBe(field);
    expect(container.querySelector('[data-testid="composer-rest-line"]')).toBe(line);
    expect(harness.composerProps?.blocker?.choose).toBe(false);
    await act(async () => field.focus());
    expect(container.querySelector('[data-testid="composer-rest-line"]')).toBeNull();
  });

  it("names Stop in Devices only while the phone can check the switch", async () => {
    const { host, snapshot, render } = await loadHome();
    const mainComputer: NonNullable<typeof snapshot.mainComputer> = {
      state: "moving",
      backingUp: false,
      change: { step: "waiting-for-other-computer" },
      lastBackupAt: null,
      pausedForMs: 300_000,
    };
    const read = vi.spyOn(host, "getSnapshot");
    const notice = async (
      connection: "connected" | "offline",
      override: Partial<NonNullable<typeof snapshot.mainComputer>> = {},
    ) => {
      read.mockReturnValue({
        ...snapshot,
        connection,
        mainComputer: { ...mainComputer, ...override },
        mainComputerPauseStart: performance.now() - 300_000,
      });
      await render(homeRoot());
      return harness.composerProps?.pinned as ReactElement<{
        title?: string;
        detail?: string;
      }> | null;
    };
    expect((await notice("connected"))?.props.detail).toContain("“Stop switch” in Devices");
    expect((await notice("offline"))?.props.detail).toBe("Can’t check the switch right now.");
    expect((await notice("connected", { change: { step: "stopping" } }))?.props).toMatchObject({
      title: "Stopping…",
      detail: "Waiting for your account to confirm.",
    });
    await act(async () => host.connection.stop());
    expect((await notice("connected"))?.props.detail).toBe("Can’t check the switch right now.");
    await act(async () => host.connection.start());
  });

  it("pins one line above a first message: the computer's while it rests, else the company's while work waits", async () => {
    const { host, snapshot, render } = await loadHome();
    const moving = {
      backingUp: false,
      change: null,
      lastBackupAt: null,
      state: "moving",
      target: { kind: "cloud-computer" },
    } as unknown as NonNullable<typeof snapshot.mainComputer>;
    const read = vi.spyOn(host, "getSnapshot");
    const pinned = async (scene: Parameters<typeof mockCompanyState>[0] | null, rests = false) => {
      read.mockReturnValue({
        ...snapshot,
        company: scene && mockCompanyState(scene),
        mainComputer: rests ? moving : snapshot.mainComputer,
      });
      await render(homeRoot());
      const shown = harness.composerProps?.pinned as ReactElement<{ title?: string }> | null;
      return shown && (shown.props.title ?? "the company's line");
    };
    for (const scene of [null, "joined", "ended"] as const)
      expect(await pinned(scene), String(scene)).toBeNull();
    expect(await pinned("waiting")).toBe("the company's line");
    for (const scene of [null, "waiting"] as const)
      expect(await pinned(scene, true)).toBe("Switching to your Cloud Computer.");
  });

  it.each([
    [[], "Connect an AI account in Opensteer on your computer or the web to start."],
    [["accounts"], "No AI account from Acme is ready yet."],
  ] as const)(
    "says what is missing when the company allows only its own %j",
    async (kinds, says) => {
      const { host, snapshot, render } = await loadHome();
      vi.spyOn(host, "getSnapshot").mockReturnValue({
        ...snapshot,
        company: {
          ...mockCompanyState("joined")!,
          limits: { says: [], refused: Object.fromEntries(kinds.map((kind) => [kind, "No."])) },
        },
        harnesses: [],
      });
      await render(homeRoot());
      expect(harness.composerProps?.blocker?.reason).toBe(`${says} What you write here is kept.`);
    },
  );

  it("starts a different editor if the connected account does not own the saved draft", async () => {
    const { container, deploymentId, drafts, render } = await loadHome({ setup: "offered" });
    const shellUserId = UserIdSchema.parse("usr_0192f4a1-0000-4000-8000-000000000002");
    await drafts.writeDraft(deploymentId, shellUserId, newTaskDraftKey(homeDraftId), "My draft");
    await render(homeRoot(), shellUserId);
    const field = container.querySelector("textarea")!;
    await act(async () => field.focus());
    expect(field.value).toBe("My draft");
    await render(homeRoot());
    expect(container.querySelector("textarea")).not.toBe(field);
    expect(container.querySelector("textarea")?.value).toBe("");
    expect(starterLabels(container)).toContain(setupLabel);
  });

  it("offers only setup until Suggestions access is turned off", async () => {
    const { container, host, render } = await loadHome({ setup: "offered", items });
    await render();
    expect(starterLabels(container)).toEqual([setupLabel, "Dismiss Set up Opensteer"]);

    await act(async () => {
      await host.dispatch({
        change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" },
        idempotencyKey: crypto.randomUUID(),
        type: "access.set",
      });
    });
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
  });

  it("leaves the empty composer without starters when Suggestions is absent", async () => {
    const { container, render } = await loadHome();
    await render();
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
  });

  it("fills and focuses the draft on the Home computer when setup is tapped", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome({
      setup: "offered",
      items,
    });
    const home = snapshot.environments.find((environment) => environment.kind === "main")!;
    const other = snapshot.environments.find(
      (environment) => environment.name === "Alex's MacBook Pro",
    )!;
    const createThread = watchStarts(host);
    await render();
    await act(async () =>
      runOnMenu()
        .find((option) => option.id === other.id)!
        .onPress(),
    );
    expect(harness.composerProps?.execution.computers.selected?.environmentId).toBe(other.id);
    const focus = vi.spyOn(harness.composerProps!.inputRef.current!, "focus");

    await tapStarter(container, setupLabel);

    expect(harness.composerProps?.execution.computers.selected?.environmentId).toBe(home.id);
    expect(container.querySelector("textarea")?.value).toBe(homeSetupStarter.text);
    expect(
      drafts.readDraft(deploymentId, snapshot.user!.id, newTaskDraftKey(homeDraftId)),
    ).toMatchObject({
      pick: { selection: { environmentId: home.id } },
      text: homeSetupStarter.text,
    });
    expect(focus).toHaveBeenCalledOnce();
    expect(createThread).not.toHaveBeenCalled();
  });

  it("dismisses setup through the plugin without filling the draft", async () => {
    const { container, host, render } = await loadHome({ setup: "offered" });
    await render();
    await tapStarter(container, "Dismiss Set up Opensteer");
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    expect(container.querySelector("textarea")?.value).toBe("");
    expect(await readHomeSuggestions(host, pluginId)).toEqual({ setup: "dismissed", items: [] });
  });

  it("dismisses one suggestion through the plugin and shows the next eligible row", async () => {
    const { container, host, render } = await loadHome({ setup: "done", items });
    await render();
    expect(starterLabels(container)).not.toContain("Dismiss Review budget");
    await tapStarter(container, "Dismiss Review notes");

    expect(starterLabels(container)).toEqual([
      "Plan the week, Use my calendar",
      "Dismiss Plan the week",
      "Draft slides, Outline a deck",
      "Dismiss Draft slides",
      "Review budget, Check spending",
      "Dismiss Review budget",
    ]);
    expect(container.querySelector("textarea")?.value).toBe("");
    expect((await readHomeSuggestions(host, pluginId)).items.map(({ id }) => id)).toEqual([
      "week",
      "slides",
      "budget",
    ]);
  });

  it("refreshes on plugin data changes and hides rows while writing or while tasks are open", async () => {
    const expired = {
      ...items[0]!,
      id: "expired",
      title: "Expired",
      expiresAt: "2000-01-01T00:00:00Z",
    };
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome({
      setup: "done",
      items: [expired, ...items],
    });
    await render();
    expect(starterLabels(container)).toEqual([
      "Plan the week, Use my calendar",
      "Dismiss Plan the week",
      "Review notes, Find follow-ups",
      "Dismiss Review notes",
      "Draft slides, Outline a deck",
      "Dismiss Draft slides",
    ]);
    const upsert = async (detail: string) => {
      await act(async () => {
        unwrapRpcResult(
          await host.rpc["plugins.call"]({
            idempotencyKey: crypto.randomUUID(),
            input: { items: [{ ...items[0]!, detail }] },
            pluginId,
            tool: "upsert",
          }),
        );
      });
    };
    await upsert("Review my meetings");
    expect(starterLabels(container)[0]).toBe("Plan the week, Review my meetings");

    const field = container.querySelector("textarea")!;
    await act(async () => field.focus());
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    await upsert("See this week's agenda");
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    await act(async () => field.blur());
    expect(starterLabels(container)[0]).toBe("Plan the week, See this week's agenda");

    const write = (text: string) =>
      act(async () => {
        await drafts.writeDraft(
          deploymentId,
          snapshot.user!.id,
          newTaskDraftKey(homeDraftId),
          text,
        );
      });
    await write("An unsent draft");
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    await write("");
    expect(starterLabels(container)).toHaveLength(6);
    // Drawn as Home over open tasks, the ways to begin stay: the tasks are in the sidebar.
    await render(homeRoot());
    expect(starterLabels(container)).toHaveLength(6);
  });

  it("writes an offline draft under the saved shell user and restores it online", async () => {
    const { container, snapshot, render, drafts, deploymentId } = await loadHome({
      setup: "offered",
    });
    await render(homeRoot(), snapshot.user!.id);
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    await act(async () => harness.composerProps!.onChangeText("Finish this offline"));
    await act(async () => drafts.flush());
    const key = newTaskDraftKey(homeDraftId);
    expect((await drafts.readSavedDraft(deploymentId, snapshot.user!.id, key))?.text).toBe(
      "Finish this offline",
    );
    await render(homeRoot());
    expect(harness.composerProps?.text).toBe("Finish this offline");
  });

  it("offers the auto-attached page's own starters without dismiss controls", async () => {
    harness.autoPage = BrowserPageContentPartSchema.parse({
      sessionId: "bsn_00000000-0000-4000-8000-000000000010",
      tabId: "tab_page",
      title: "Project plan",
      type: "browser-page",
      url: "https://example.com/plan",
    });
    const { container, render } = await loadHome({ setup: "offered", items });
    await render();
    const labels = pageStarters.map(({ title, detail }) => `${title}, ${detail}`);
    expect(starterLabels(container)).toEqual(labels);
    await tapStarter(container, labels[0]!);
    expect(container.querySelector("textarea")?.value).toBe(pageStarters[0]!.text);
  });
});

function homeRoot() {
  return { scrollRef: { current: null } } satisfies HomeRoot;
}

describe("NewTaskPane drawn as Home", () => {
  it("holds the shared Home draft after closing Ask and reopening Home during Edit", async () => {
    const { container, deploymentId, drafts, files, host, render, snapshot, view } =
      await loadHome();
    const userId = snapshot.user!.id;
    const start = watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await render(homeRoot());
    await write(drafts, deploymentId, userId, "Original task");
    await act(async () => harness.composerProps!.onSend(null));
    const row = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(row()?.textContent).toBe("rejected Original task"));
    const key = row()!.dataset.start!;
    await write(drafts, deploymentId, userId, "Plan");
    await act(async () => drafts.flush());

    const props = {
      autoFocus: false,
      avoidKeyboard: false,
      deploymentId,
      groupId: null,
      hostClient: host,
      onGroup: vi.fn(),
      onStarted: vi.fn(() => true),
    };
    const home = <NewTaskPane {...props} root={homeRoot()} />;
    const show = (ask: boolean) =>
      act(async () =>
        view.render(
          <>
            {home}
            {ask ? <NewTaskPane {...props} /> : null}
          </>,
        ),
      );
    await show(true);
    const field = () => container.querySelector("textarea")!;
    const retained = field();
    const save = Promise.withResolvers<void>();
    const writeFile = files.writeFileAtomic.bind(files);
    const writing = vi.spyOn(files, "writeFileAtomic").mockImplementationOnce(async (...args) => {
      await save.promise;
      return writeFile(...args);
    });
    await act(async () => harness.delivery!.act(key, "edit"));
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    await show(false);
    expect(field()).toBe(retained);
    expect.soft(field().disabled).toBe(true);
    if (!field().disabled) await act(async () => harness.composerProps!.onChangeText("Plans"));
    await act(async () => view.render(null));
    await show(false);
    expect.soft(field().disabled).toBe(true);
    await act(async () => {
      save.resolve();
      await drafts.flush();
    });
    await vi.waitFor(() => expect(row()).toBeNull());
    expect(field().disabled).toBe(false);
    const reopened = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-11T11:00:00Z"),
      privateFiles: files,
    });
    await reopened.load();
    expect(reopened.readDraft(deploymentId, userId, newTaskDraftKey(homeDraftId))?.text).toBe(
      "Original task\n\nPlan",
    );
    expect(start).toHaveBeenCalledOnce();
    expect(props.onGroup).not.toHaveBeenCalled();
    expect(props.onStarted).not.toHaveBeenCalled();
  });

  it.each(["Home", "manager", "retry", "repeat"] as const)(
    "protects only the destination of a slow Edit across a draft switch (%s)",
    async (finish) => {
      const { container, deploymentId, drafts, files, host, render, snapshot } = await loadHome();
      const userId = snapshot.user!.id;
      const start = watchStarts(host, async () => {
        throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
      });
      const onManager = vi.fn();
      const show = (manager: boolean) => render(homeRoot(), null, { manager, onManager });
      const field = () => container.querySelector("textarea")!;
      const row = () => container.querySelector<HTMLElement>("[data-start]");
      const type = async (text: string) => {
        const input = field();
        if (input.disabled) return;
        await act(async () => {
          Reflect.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            input,
            text,
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      await show(false);
      await type("Original task");
      await act(async () => harness.composerProps!.onSend(null));
      await vi.waitFor(() => expect(row()?.textContent).toBe("rejected Original task"));
      const key = row()!.dataset.start!;
      await type("Plan");
      await act(async () => drafts.flush());

      const save = Promise.withResolvers<void>();
      const restore = vi.spyOn(drafts, "restoreMessage");
      if (finish === "retry") {
        restore.mockImplementationOnce(async () => {
          await save.promise;
          throw new Error("Busy");
        });
      } else {
        const writeFile = files.writeFileAtomic.bind(files);
        vi.spyOn(files, "writeFileAtomic").mockImplementationOnce(async (...args) => {
          await save.promise;
          return writeFile(...args);
        });
      }
      await act(async () => harness.delivery!.act(key, "edit"));
      await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
      expect(field().disabled).toBe(true);
      await show(true);
      expect(field().disabled).toBe(false);
      await type("Manager words");
      if (finish !== "manager") {
        await show(false);
        expect.soft(field().disabled).toBe(true);
        await type("Plans");
      }
      if (finish === "repeat") {
        // An Edit or Send already queued when the new field mounts must not start more work.
        await act(async () => {
          harness.delivery!.act(key, "edit");
          harness.composerProps!.onSend(null);
        });
        expect.soft(restore).toHaveBeenCalledOnce();
      }
      await act(async () => {
        save.resolve();
        await drafts.flush();
      });
      expect.soft(onManager).not.toHaveBeenCalled();
      if (finish === "retry") {
        expect(row()?.dataset.start).toBe(key);
        expect(field().disabled).toBe(false);
        await type("Plans");
        await act(async () => harness.delivery!.act(key, "edit"));
      }
      await vi.waitFor(() => expect(row()).toBeNull());
      expect(field().disabled).toBe(false);
      const returned = finish === "retry" ? "Original task\n\nPlans" : "Original task\n\nPlan";
      expect.soft(field().value).toBe(finish === "manager" ? "Manager words" : returned);
      await act(async () => drafts.flush());
      const reopened = createThreadDraftStore({
        filePath: "/private/drafts.json",
        now: () => new Date("2026-11-11T11:00:00Z"),
        privateFiles: files,
      });
      await reopened.load();
      const saved = (id: string) =>
        reopened.readDraft(deploymentId, userId, newTaskDraftKey(id))?.text;
      expect(saved(homeDraftId)).toBe(returned);
      expect(saved(managerDraftId)).toBe("Manager words");
      expect(start).toHaveBeenCalledOnce();
    },
  );

  it("keeps the last keystroke and the refused start together while Edit saves", async () => {
    const { container, deploymentId, drafts, files, host, render, snapshot } = await loadHome();
    const first = "Summarize the meeting";
    const start = watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await render(homeRoot());
    await write(drafts, deploymentId, snapshot.user!.id, first);
    await act(async () => harness.composerProps!.onSend(null));
    const held = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(held()?.textContent).toBe(`rejected ${first}`));
    await write(drafts, deploymentId, snapshot.user!.id, "Plan");
    await act(async () => drafts.flush());

    const save = Promise.withResolvers<void>();
    const writeFile = files.writeFileAtomic.bind(files);
    const writing = vi.spyOn(files, "writeFileAtomic").mockImplementationOnce(async (...args) => {
      await save.promise;
      return writeFile(...args);
    });
    const field = () => container.querySelector("textarea")!;
    composerEditorFake.ahead = "Plans";
    await act(async () => harness.delivery!.act(held()!.dataset.start!, "edit"));
    await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
    expect(field().disabled).toBe(true);
    await act(async () => {
      save.resolve();
      await drafts.flush();
    });
    await vi.waitFor(() => expect(held()).toBeNull());
    expect(field().disabled).toBe(false);
    expect(field().value).toBe(`${first}\n\nPlans`);
    expect(start).toHaveBeenCalledOnce();
  });

  it("leaves the field usable and Edit available after a refused draft save", async () => {
    const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
    const start = watchStarts(host, async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
    });
    await render(homeRoot());
    await write(drafts, deploymentId, snapshot.user!.id, "First");
    await act(async () => harness.composerProps!.onSend(null));
    const held = () => container.querySelector<HTMLElement>("[data-start]");
    await vi.waitFor(() => expect(held()?.textContent).toBe("rejected First"));
    const key = held()!.dataset.start!;
    vi.spyOn(drafts, "restoreMessage").mockRejectedValueOnce(new Error("Busy"));
    await act(async () => harness.delivery!.act(key, "edit"));
    expect(harness.delivery!.note(key)).toContain("Try again");
    expect(container.querySelector("textarea")!.disabled).toBe(false);
    await write(drafts, deploymentId, snapshot.user!.id, "Second");
    await act(async () => harness.delivery!.act(key, "edit"));
    await vi.waitFor(() => expect(held()).toBeNull());
    expect(container.querySelector("textarea")!.value).toBe("First\n\nSecond");
    expect(start).toHaveBeenCalledOnce();
  });

  it.each(["accepted", "refused"])(
    "keeps New task free on return when the previous start is %s late",
    async (outcome) => {
      const { container, deploymentId, drafts, host, render, snapshot } = await loadHome();
      const first = "Summarize the meeting";
      const next = "Plan tomorrow";
      const reply = Promise.withResolvers<void>();
      const dispatch = host.dispatch.bind(host);
      const opened = vi.fn(() => true);
      let nextId: string | undefined;
      const start = watchStarts(host, async (command) => {
        if (start.mock.calls.length === 1) {
          await reply.promise;
          if (outcome === "refused")
            throw new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 });
          return dispatch(command);
        }
        const result = await dispatch(command);
        if (result.type === "thread.start") nextId = result.message.threadId;
        return result;
      });
      await render(homeRoot(), null, { onStarted: opened });
      await write(drafts, deploymentId, snapshot.user!.id, first);
      await act(async () => harness.composerProps!.onSend(null));
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      const field = () => container.querySelector("textarea")!;
      expect(field().disabled).toBe(true);

      // Visit another task and choose New task again before the first answer arrives.
      act(() => harness.focus.back?.());
      expect(field().disabled).toBe(false);
      await write(drafts, deploymentId, snapshot.user!.id, next);
      await act(async () => reply.resolve());
      const held = () => container.querySelector<HTMLElement>("[data-start]");
      await vi.waitFor(() =>
        expect(held()?.textContent).toBe(outcome === "refused" ? `rejected ${first}` : undefined),
      );
      expect(field().value).toBe(next);
      expect(opened).not.toHaveBeenCalled();

      await act(async () => harness.composerProps!.onSend(null));
      await vi.waitFor(() => expect(opened).toHaveBeenCalledExactlyOnceWith(nextId));
      expect(start.mock.calls.map(([command]) => command.content)).toEqual([
        [{ type: "text", text: first }],
        [{ type: "text", text: next }],
      ]);
      act(() => harness.focus.back?.());
      if (outcome === "refused") {
        await act(async () => harness.delivery!.act(held()!.dataset.start!, "edit"));
        await vi.waitFor(() => expect(field().value).toBe(first));
        expect(held()).toBeNull();
        expect(start).toHaveBeenCalledTimes(2);
      } else expect(field().value).toBe("");
    },
  );

  it("opens the first Connect screen from the empty Home composer", async () => {
    const { container, deploymentId, render } = await loadHome();
    await render(homeRoot());
    const card = container.querySelector<HTMLElement>('[aria-label^="Connect an agent,"]')!;
    expect(card.textContent).toContain("ChatGPT, Claude or any other agent.");
    await act(async () => card.click());
    expect(harness.navigate).toHaveBeenCalledWith("Agents", { deploymentId, connect: "choose" });
  });

  it("is a new task whatever is open: Home's question, ways to begin and no list", async () => {
    const { container, host, render } = await loadHome();
    const { taskList } = await import("@opensteer/client/host");
    const shared = taskList(host.getSnapshot());
    expect(
      shared.pinned.length + shared.open.length,
      "the mock Home has open tasks",
    ).toBeGreaterThan(0);
    await render(homeRoot());
    // None of them is drawn, by title or otherwise.
    for (const row of shared.open) expect(container.textContent).not.toContain(row.title);
    // Done and Scheduled are at the end of the sidebar's Recent, not here.
    expect(container.querySelector('[aria-label="Scheduled"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    // Where the task would run is said under the question.
    expect(
      container.querySelector('[data-testid="stage-invitation"] [data-menu^="Run on "]'),
    ).not.toBeNull();
    // The composer keeps room for the tab dock, and reads as an invitation rather than a list.
    expect(harness.composerProps).toMatchObject({ tabDock: true });
    expect(harness.composerProps?.list).toBeUndefined();
    expect(harness.composerProps?.refreshControl).toBeUndefined();
  });

  it("lets go of a menu dismissed without a choice at the next touch, so the bar and dock are not left stuck", async () => {
    const { container, render } = await loadHome();
    await render(homeRoot());
    const isOpen = () => container.querySelector('[data-shape="rounded"]') !== null;
    const field = container.querySelector("textarea")!;
    // Writing, `+` is pressed: the field loses its focus to the menu, and the bar holds open.
    const openMenu = async () => {
      await act(async () => field.focus());
      expect(isOpen()).toBe(true);
      await act(async () => harness.presents.get("Add to your message")!());
      await act(async () => field.blur());
      expect(isOpen(), "the bar holds its row while the menu is up").toBe(true);
    };
    await openMenu();
    // iOS's menu is dismissed with a tap outside it and says nothing; the touch on the list
    // that follows lets the bar rest.
    const list = container.querySelector('[data-rn="ScrollView"]')!;
    await act(async () => {
      list.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
    expect(isOpen()).toBe(false);
    // A touch on anything in it lets go just the same.
    await openMenu();
    await act(async () => {
      list.querySelector("*")!.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
    expect(isOpen()).toBe(false);
    // Nothing held, a touch leaves the bar as it was.
    await act(async () => field.focus());
    await act(async () => {
      list.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
    expect(isOpen()).toBe(true);
  });

  it("stays the invitation beside a page, with no list and no room for the dock", async () => {
    const { container, render } = await loadHome();
    await render();
    expect(container.querySelector('[aria-label="Scheduled"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    expect(harness.composerProps?.tabDock).toBe(false);
    expect(harness.composerProps?.list).toBeUndefined();
  });
});

it("shows the daily traffic rest before writing and keeps the draft without offering a wake", async () => {
  const { host, container, render, snapshot } = await loadHome();
  const main = snapshot.environments.find((e) => e.kind === "main")!;
  main.managedWorkspace = true;
  main.can = { executeTasks: false, wakeWorkspace: true };
  main.trafficRestUntil = "2099-01-08T00:00:00Z";
  host.setEnvironmentConnected(main.id, false);
  const wake = vi.fn(async () => ({ ok: true, data: {} }));
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  await render();
  expect(container.textContent).toMatch(/traffic.*2099-01-08 00:00 UTC/iu);
  expect(container.textContent).not.toMatch(/Wake computer|Try again|Wake if asleep/iu);
  await act(async () => harness.composerProps!.onChangeText("Read the project"));
  expect(harness.composerProps?.text).toBe("Read the project");
  expect(wake).not.toHaveBeenCalled();
});

it("offers wake on the main Cloud Computer without a pick and respects a subsequent revocation", async () => {
  const { host, container, render, snapshot, view } = await loadHome();
  const main = snapshot.environments.find((e) => e.kind === "main")!;
  snapshot.environments.splice(0, snapshot.environments.length, main);
  main.managedWorkspace = true;
  main.can = { executeTasks: false, wakeWorkspace: true };
  host.setEnvironmentConnected(main.id, false);
  const wake = vi
    .fn<(typeof host.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  const create = watchStarts(host);
  await render();
  await act(async () => harness.composerProps!.onChangeText("Read the project"));
  expect(wake).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Your Cloud Computer is offline.");
  expect(container.textContent).not.toMatch(/incur charges|cost money/u);
  const button = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (node) => node.textContent === "Wake computer",
  );
  await act(async () => button!.click());
  expect(wake).toHaveBeenCalledExactlyOnceWith({ environmentId: main.id });
  expect(container.textContent).toContain("Waking your computer");
  await act(async () => view.render(null));
  host.getSnapshot().environments[0]!.can = { executeTasks: false };
  await render();
  expect(harness.composerProps?.text).toBe("Read the project");
  expect(container.textContent).toContain("no longer available");
  expect(container.textContent).not.toContain("Use Mac mini");
  expect(container.textContent).not.toContain("Wake computer");
  expect(wake).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});

it("leaves a sleeping main alone until a draft from another sign-in is aimed at it", async () => {
  const { host, container, render, snapshot, drafts, deploymentId } = await loadHome();
  const main = snapshot.environments.find((e) => e.kind === "main")!;
  snapshot.environments.splice(0, snapshot.environments.length, main);
  main.managedWorkspace = true;
  main.can = { executeTasks: true, wakeWorkspace: true };
  host.setEnvironmentConnected(main.id, false);
  const wake = vi.fn(async () => ({ ok: true, data: {} }));
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  const key = newTaskDraftKey(homeDraftId);
  await drafts.writeDraft(deploymentId, snapshot.user!.id, key, "Read the project");
  await drafts.writeWorkspaceTarget(deploymentId, snapshot.user!.id, key, {
    environmentId: main.id,
    scope: "earlier session",
  });
  await render();
  expect(container.textContent).toContain("different sign-in");
  const touch = () =>
    act(async () => {
      container
        .querySelector("textarea")!
        .dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
  await touch();
  await act(async () => harness.composerProps!.onChangeText("Read the project again"));
  expect(wake).not.toHaveBeenCalled();
  const choose = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (button) => button.textContent === "Use Mac mini",
  );
  await act(async () => choose!.click());
  await touch();
  expect(wake.mock.calls).toEqual([[{ environmentId: main.id }]]);
});

it("starts a sleeping Cloud Computer with the first words, and sends the task at once", async () => {
  const { host, container, render, snapshot, drafts, deploymentId } = await loadHome();
  const main = snapshot.environments.find((e) => e.kind === "main")!;
  const account = snapshot.harnesses.find((candidate) => candidate.environmentId === main.id)!;
  const model = main.harnessCatalogs.find(
    (row) => row.harnessInstanceId === account.id && row.status === "ready",
  )!.models[0]!;
  await host.rememberExecution({
    selection: ExecutionSelectionSchema.parse({
      environmentId: main.id,
      harnessInstanceId: account.id,
      modelSelection: { modelId: model.modelId, providerId: model.providerId, options: {} },
    }),
  });
  const environment = host.getSnapshot().environments.find((e) => e.id === main.id)!;
  environment.managedWorkspace = true;
  environment.can = { executeTasks: true, wakeWorkspace: true };
  host.setEnvironmentConnected(main.id, false);
  const wake = vi
    .fn<(typeof host.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  const create = watchStarts(host);
  await render();
  // Only looking starts nothing.
  expect(wake).not.toHaveBeenCalled();
  const saved = () =>
    drafts.readSavedDraft(deploymentId, snapshot.user!.id, newTaskDraftKey(homeDraftId));
  // The app can give the editor focus by itself. A real touch starts the computer.
  const field = container.querySelector("textarea")!;
  await act(async () => field.focus());
  expect(harness.onEditorFocus).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
  await act(async () => {
    field.dispatchEvent(new Event("touchstart", { bubbles: true }));
  });
  expect(wake.mock.calls).toEqual([[{ environmentId: main.id }]]);
  await act(async () => harness.composerProps!.onChangeText("Run the tests"));
  await vi.waitFor(async () => expect((await saved())?.text).toBe("Run the tests"));
  expect(container.textContent).toContain("Waking your computer…");
  expect(container.textContent).not.toContain("Asleep");
  expect(wake.mock.calls).toEqual([[{ environmentId: main.id }]]);
  await act(async () => harness.composerProps!.onChangeText("Run the tests"));
  expect(harness.composerProps?.blocker).toBeNull();
  await act(async () => harness.composerProps!.onSend(null, "Run the tests"));
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      execution: expect.objectContaining({ harnessInstanceId: account.id }),
    }),
  );
  expect(create.mock.calls[0]![0]).not.toHaveProperty("environmentId");
  expect(wake).toHaveBeenCalledOnce();
});

async function workspacePicker(state: "sleeping" | "online" = "sleeping") {
  const home = await loadHome();
  const { host, snapshot } = home;
  const environment = snapshot.environments.find((e) => e.name === "Alex's MacBook Pro")!;
  const { id } = environment;
  environment.managedWorkspace = true;
  if (state === "sleeping") {
    environment.can = { executeTasks: false, wakeWorkspace: true };
    host.setEnvironmentConnected(id, false);
  }
  const wake = vi
    .fn<(typeof host.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  const create = watchStarts(host);
  await home.render();
  return { ...home, create, id, wake };
}

it("keeps an online workspace pick when Linux sleeps with the draft closed", async () => {
  const { container, host, snapshot, deploymentId, drafts, render, view, id, wake, create } =
    await workspacePicker("online");
  await act(async () =>
    runOnMenu()
      .find((option) => option.id === id)!
      .onPress(),
  );
  await act(async () => harness.composerProps!.onChangeText("Check the Linux checkout"));
  expect(harness.composerProps?.execution.selection?.environmentId).toBe(id);
  expect(container.textContent).not.toContain("Wake Linux");
  const draft = await drafts.readSavedDraft(
    deploymentId,
    snapshot.user!.id,
    newTaskDraftKey(homeDraftId),
  );
  expect(draft?.workspaceTarget?.environmentId).toBe(id);
  await act(async () => view.render(null));
  host.getSnapshot().environments.find((item) => item.id === id)!.can = {
    executeTasks: false,
    wakeWorkspace: true,
  };
  host.setEnvironmentConnected(id, false);
  // Before Home answers, the saved shell identifies the draft but cannot judge its target.
  await render(undefined, snapshot.user!.id);
  expect(harness.composerProps?.text).toBe("Check the Linux checkout");
  expect(container.textContent).not.toContain("different sign-in");
  expect(container.textContent).not.toContain("Wake Linux");
  await render();
  expect(harness.composerProps?.execution.environmentId).toBe(id);
  expect(harness.composerProps?.blocker?.choose).toBe(false);
  expect(container.textContent).toContain("Wake Linux");
  expect(harness.composerProps?.text).toBe("Check the Linux checkout");
  expect(wake).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it.each(["ready", "slept after pick", "unlinked", "switch"] as const)(
  "keeps an unsent Linux draft targeted over a remount (%s)",
  async (outcome) => {
    const { container, host, snapshot, deploymentId, drafts, render, view, id, wake, create } =
      await workspacePicker();
    const key = newTaskDraftKey(homeDraftId);
    const saved = () => drafts.readSavedDraft(deploymentId, snapshot.user!.id, key);
    const pick = () =>
      runOnMenu()
        .find((option) => option.id === id)!
        .onPress();
    const type = () => harness.composerProps!.onChangeText("Check this branch");
    if (outcome === "slept after pick") {
      await act(async () => {
        host.getSnapshot().environments.find((env) => env.id === id)!.can = { executeTasks: true };
        host.setEnvironmentConnected(id, true);
      });
      await act(async () => pick());
      await act(async () => type());
      expect((await saved())?.workspaceTarget?.environmentId).toBe(id);
      await act(async () => {
        host.getSnapshot().environments.find((env) => env.id === id)!.can = {
          executeTasks: false,
          wakeWorkspace: true,
        };
        host.setEnvironmentConnected(id, false);
      });
    } else if (outcome === "ready") {
      await act(async () => pick());
      await act(async () => type());
    } else {
      await act(async () => type());
      await act(async () => pick());
    }
    if (outcome !== "slept after pick")
      await act(async () => {
        expect((await saved())?.workspaceTarget?.environmentId).toBe(id);
      });
    const pressButton = (label: string) =>
      [...container.querySelectorAll<HTMLElement>('[role="button"]')]
        .find((button) => button.textContent === label)!
        .click();
    await act(async () => pressButton("Wake Linux"));
    expect(wake).toHaveBeenCalledExactlyOnceWith({ environmentId: id });
    expect((await saved())?.workspaceTarget?.environmentId).toBe(id);
    await act(async () => view.render(null));
    if (outcome === "unlinked")
      host.getSnapshot().environments.find((env) => env.id === id)!.can = { executeTasks: false };
    await render();
    expect(harness.composerProps?.blocker?.choose).toBe(false);
    expect(harness.composerProps?.execution.environmentId).toBe(id);
    expect((await saved())?.text).toBe("Check this branch");
    const reconnects = outcome === "ready" || outcome === "slept after pick";
    if (reconnects) {
      await act(async () => {
        host.getSnapshot().environments.find((env) => env.id === id)!.can = { executeTasks: true };
        host.setEnvironmentConnected(id, true);
      });
      expect(harness.composerProps?.execution.selection?.environmentId).toBe(id);
      expect(harness.composerProps?.blocker).toBeNull();
    } else {
      const main = snapshot.environments.find((env) => env.kind === "main")!;
      if (outcome === "unlinked") {
        expect(container.textContent).toContain("Linux workspace is no longer available");
        await act(async () => pressButton("Use Mac mini"));
      } else {
        await act(async () =>
          runOnMenu()
            .find((row) => row.id === main.id)!
            .onPress(),
        );
      }
      expect(harness.composerProps?.execution.environmentId).toBe(main.id);
      expect((await saved())?.workspaceTarget).toBeUndefined();
      expect((await saved())?.text).toBe("Check this branch");
    }
    expect(wake).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    if (reconnects) {
      await act(async () => {
        harness.composerProps!.onSend(null, "Check this branch");
      });
      await vi.waitFor(() =>
        expect(create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ environmentId: id }),
        ),
      );
      expect((await saved())?.workspaceTarget).toBeUndefined();
      expect(wake).toHaveBeenCalledTimes(1);
    }
  },
);

it("shows a wake notice for the chosen computer without sending the draft", async () => {
  const { container, id, wake, create } = await workspacePicker();
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  const reset = "your time (2027-01-08 00:00 UTC).";
  wake.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", retryable: false, message },
  });
  await act(async () =>
    runOnMenu()
      .find((choice) => choice.id === id)!
      .onPress(),
  );
  const button = [...container.querySelectorAll<HTMLElement>('[role="button"]')].find(
    (node) => node.textContent === "Wake Linux",
  );
  await act(async () => button!.click());
  expect(container.textContent).toContain(reset);
  expect(container.textContent).not.toContain("Couldn't confirm");
  expect(create).not.toHaveBeenCalled();
});

it("allows a timed-out wake to be retried without creating a task or reversing a manual stop", async () => {
  const { container, id, wake, create } = await workspacePicker();
  wake.mockResolvedValue({
    ok: false,
    error: { code: "conflict", reason: "workspace-stopped", retryable: false, message: "Stopped." },
  });
  const late = Promise.withResolvers<Awaited<ReturnType<typeof wake>>>();
  wake.mockReturnValueOnce(late.promise);
  const row = runOnMenu().find((choice) => choice.id === id)!;
  expect(row.label).toContain("Wake if asleep");
  await act(async () => row.onPress());
  expect(wake).not.toHaveBeenCalled();
  expect(container.textContent).toContain("can cost money");
  const button = [...container.querySelectorAll<HTMLElement>("*")].find(
    (node) => node.textContent === "Wake Linux",
  );
  expect(button).toBeDefined();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => button!.click());
    expect(wake).toHaveBeenCalledExactlyOnceWith({ environmentId: id });
    await act(async () => {
      vi.advanceTimersByTime(180_000);
    });
    expect(container.textContent).toContain("Linux hasn't connected");
    expect(container.textContent).toContain("Opensteer Cloud Computer");
    expect(wake).toHaveBeenCalledTimes(1);
    const retry = [...container.querySelectorAll<HTMLElement>("*")].find(
      (node) => node.textContent === "Try again",
    );
    await act(async () => retry!.click());
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake).toHaveBeenLastCalledWith({ environmentId: id });
    expect(container.textContent).toContain("Linux was stopped manually");
    await act(async () => late.resolve({ ok: true, data: {} }));
  } finally {
    vi.useRealTimers();
  }
  expect(container.textContent).toContain("Linux was stopped manually");
  expect(container.textContent).toContain("Start Linux");
  expect(create).not.toHaveBeenCalled();
  expect(harness.composerProps?.blocker?.choose).toBe(false);
});
