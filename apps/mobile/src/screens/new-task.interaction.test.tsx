// @vitest-environment happy-dom
import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  homeSetupStarter,
  initializeMessageOutbox,
  mainDoneTasks,
  pageStarters,
  readHomeSuggestions,
  unwrapRpcResult,
} from "@opensteer/client/host";
import { DictationController } from "@opensteer/client/dictation";
import {
  BrowserPageContentPartSchema,
  EnvironmentIdSchema,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
  type BrowserPageContentPart,
} from "@opensteer/core";
import { MockHostClient, type MockHostClientOptions } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createThreadDraftStore,
  newTaskDraftKey,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import type { HomeContextLine } from "../home/home-context-line.js";
import { homeDraftId } from "../home/home-draft.js";
import type { FirstMessageComposer } from "../thread/first-message.js";
import type { TasksRoot } from "./new-task.js";

interface MenuOption {
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly selected?: boolean;
}

const harness = vi.hoisted(() => ({
  actionLines: [] as unknown[],
  autoPage: null as BrowserPageContentPart | null,
  menus: new Map<string, readonly (MenuOption | readonly MenuOption[])[]>(),
  /** Each menu's way of telling the bar it is about to take over, by its trigger's label. */
  presents: new Map<string, () => void>(),
  composerProps: null as ComponentProps<typeof FirstMessageComposer> | null,
  contextLineProps: null as ComponentProps<typeof HomeContextLine> | null,
  deploymentId: "",
  drafts: null as ThreadDraftStore | null,
  hostClient: null as MockHostClient | null,
}));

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
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardChatScrollView: () => null,
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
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
  }) => (
    <>
      {props.leading}
      {props.field}
      {props.accessory}
    </>
  ),
  ComposerGlyph: () => null,
  composerLaneHeight: 48,
}));
vi.mock("../thread/composer-pills.js", () => ({ ComposerPills: () => null }));
vi.mock("../thread/usage-notice.js", () => ({ UsageNotice: () => null }));
vi.mock("../thread/shelf/composer-shelf.js", () => ({ ComposerShelf: () => null }));
vi.mock("../thread/shelf/place-sheet.js", () => ({ PlaceSheet: () => null }));
vi.mock("../thread/shelf/place-menu.js", () => ({
  placeMenuOptions: () => [],
  placeReferenceSection: () => null,
}));
vi.mock("../thread/shelf/shelf-lane.js", () => ({
  askAbout: () => null,
  RestMark: () => null,
}));
vi.mock("../ui/composer-reference-picker.js", () => ({
  activeReferenceQuery: () => null,
  clearReference: (text: string) => text,
  ComposerReferencePicker: () => null,
  insertReference: (text: string) => text,
  personalReferenceSections: () => [],
  startReference: (text: string) => text,
}));
vi.mock("../platform/attachment-draft-files.js", () => ({
  copyFirstMessageDraftFileToThread: async () => undefined,
  openChatDraftFile: () => undefined,
  pickChatFile: async () => null,
  pickChatPhoto: async () => null,
  removeChatDraftFile: () => undefined,
  shareChatAttachment: async () => undefined,
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => undefined,
  useIsFocused: () => true,
  useNavigation: () => ({
    addListener: () => () => undefined,
    navigate: vi.fn(),
  }),
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
}));
vi.mock("../ui/ai-sharing.js", () => ({
  authorizeAiSharing: async () => true,
  useAiSharing: () => null,
}));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: (props: { readonly line: unknown }) => {
    harness.actionLines.push(props.line);
    return null;
  },
}));
vi.mock("../home/home-context-line.js", () => ({
  HomeContextLine: (props: ComponentProps<typeof HomeContextLine>) => {
    harness.contextLineProps = props;
    return null;
  },
}));
vi.mock("../thread/first-message-started.js", () => ({ FirstMessageStarted: () => null }));
vi.mock("../thread/draft-attachments.js", () => ({
  attachmentKey: (item: { readonly id: string }) => item.id,
  draftAttachmentPart: () => null,
  forgetDraftFiles: () => undefined,
  sameDraftAttachmentKeys: () => true,
  useDraftAttachments: () => ({ items: [], release: () => undefined }),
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
// The open tasks' rows are drawn and pressed in their own tests.
vi.mock("../threads/task-row.js", () => ({
  setTaskDone: () => undefined,
  TaskRowView: (props: {
    readonly ask: string | null;
    readonly onOpen: (threadId: string) => void;
    readonly plain?: boolean;
    readonly row: { readonly threadId: string; readonly title: string };
  }) => (
    <button
      data-ask={props.ask ?? ""}
      data-plain={props.plain === true ? "" : undefined}
      data-task-row={props.row.threadId}
      onClick={() => props.onOpen(props.row.threadId)}
    >
      {props.row.title}
    </button>
  ),
  plainTaskTextInset: 24,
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
    FirstMessageInvitation: (props: { readonly context?: ReactNode }) => props.context ?? null,
  };
});

const { HeldNewTaskPane, NewTaskPane } = await import("./new-task.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let client: MockHostClient | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  if (client) disposeMessageOutbox(client);
  client?.dispose();
  client = null;
  harness.actionLines = [];
  harness.autoPage = null;
  harness.composerProps = null;
  harness.contextLineProps = null;
  harness.menus.clear();
  harness.presents.clear();
  harness.drafts = null;
  harness.hostClient = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function loadHome(suggestions?: MockHostClientOptions["suggestions"]) {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(suggestions === undefined ? {} : { suggestions }),
  });
  client = host;
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-11T10:00:00Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await Promise.all([host.load(), drafts.load()]);
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  harness.deploymentId = deploymentId;
  harness.drafts = drafts;
  harness.hostClient = host;
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  root = view;
  const render = (tasks?: TasksRoot) =>
    act(async () => {
      view.render(
        <NewTaskPane
          autoFocus={false}
          avoidKeyboard={false}
          deploymentId={deploymentId}
          hostClient={host}
          onStarted={() => true}
          tasks={tasks}
        />,
      );
    });

  return { container, deploymentId, drafts, host, render, snapshot, view };
}

/** The `+` menu's choices, one row each, as the bar hands them to the system menu. */
function plusMenu(): readonly MenuOption[] {
  return (harness.menus.get("Message actions") ?? []).flatMap((section) =>
    Array.isArray(section) ? section : [section as MenuOption],
  );
}

describe("NewTaskPane computer selection", () => {
  it("offers the computers in the composer's + menu, one line each, the chosen one checked", async () => {
    const { container, render, snapshot } = await loadHome();
    await render();
    const computers = plusMenu().filter((option) =>
      snapshot.environments.some((environment) => environment.id === option.id),
    );
    expect(computers.length).toBeGreaterThan(1);
    for (const option of computers) {
      expect(option.label).not.toMatch(/\n|Home|Online/u);
      expect(option.label).not.toBe("Copy folder path");
    }
    expect(computers.filter((option) => option.selected)).toHaveLength(1);
    expect(plusMenu().some((option) => option.id === "copy-path")).toBe(false);
    // On the main computer the bar names no computer, even while open.
    const field = container.querySelector("textarea")!;
    await act(async () => field.focus());
    expect(harness.composerProps?.computers?.away).toBeNull();
    expect(container.querySelector('[data-menu^="Runs on"]')).toBeNull();
  });

  it("names a computer that is not the main one beside the model while the bar is open", async () => {
    const { container, render, snapshot } = await loadHome();
    await render();
    const macBook = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    await act(async () =>
      plusMenu()
        .find((option) => option.id === macBook.id)!
        .onPress(),
    );
    expect(harness.composerProps?.computers?.away).toBe("Alex's MacBook Pro");
    // At rest the capsule stays one line; open, the pill says where the task will run.
    expect(container.querySelector('[data-menu="Runs on Alex\'s MacBook Pro"]')).toBeNull();
    const field = container.querySelector("textarea")!;
    await act(async () => field.focus());
    expect(container.querySelector('[data-menu="Runs on Alex\'s MacBook Pro"]')).not.toBeNull();
    await act(async () => field.blur());
    expect(container.querySelector('[data-menu="Runs on Alex\'s MacBook Pro"]')).toBeNull();
  });

  it("creates the task on the computer the composer shows even when Send runs before rememberExecution resolves", async () => {
    const { deploymentId, drafts, host, render, snapshot } = await loadHome();
    const homeEnv = snapshot.environments.find((env) => env.kind === "main")!;
    const macBookEnv = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const homeHarness = snapshot.harnesses.find((h) => h.environmentId === homeEnv.id)!;
    const homeCatalog = homeEnv.harnessCatalogs.find(
      (c) => c.harnessInstanceId === homeHarness.id && c.status === "ready",
    )!;
    const homeModel = homeCatalog.models[0]!;

    // Start with Home remembered in executionPreferences.
    await host.rememberExecution({
      selection: ExecutionSelectionSchema.parse({
        environmentId: EnvironmentIdSchema.parse(homeEnv.id),
        harnessInstanceId: HarnessInstanceIdSchema.parse(homeHarness.id),
        modelSelection: {
          modelId: homeModel.modelId,
          options: {},
          providerId: homeModel.providerId,
        },
      }),
    });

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
      drafts: { restore: (scope, entry) => drafts.restoreMessage(scope, entry) },
      legacy: drafts.legacyMessages,
    });
    const createThreadSpy = vi.spyOn(host, "createThread");
    // Hold rememberExecution so the live snapshot still remembers Home when Send runs.
    vi.spyOn(host, "rememberExecution").mockImplementation(
      () => new Promise<never>(() => undefined),
    );

    await render();

    expect(harness.composerProps?.computers?.choice.selectedEnvironmentId).toBe(homeEnv.id);

    // Person types while Home is selected (rebuilding send with chosenEnvironmentId = null).
    await act(async () => {
      harness.composerProps!.onChangeText("Check disk space");
    });
    await vi.waitFor(async () => {
      const saved = await drafts.readSavedDraft(
        deploymentId,
        snapshot.user!.id,
        newTaskDraftKey(homeDraftId),
      );
      expect(saved?.text).toBe("Check disk space");
    });

    // Person switches to Alex's MacBook Pro from the composer's choice of computers.
    await act(async () => {
      harness.composerProps!.computers!.choice.onSelect(macBookEnv.id);
    });
    expect(harness.composerProps?.computers?.choice.selectedEnvironmentId).toBe(macBookEnv.id);
    expect(harness.composerProps?.execution.selection?.environmentId).toBe(macBookEnv.id);
    expect(host.connection.getSnapshot().phase).toBe("ready");
    expect(host.connection.getSnapshot().scope).not.toBeNull();

    // Person taps Send before rememberExecution updates the live snapshot.
    await act(async () => {
      harness.composerProps!.onSend(null, "Check disk space");
    });

    await vi.waitFor(() => {
      if (harness.actionLines.length > 0) {
        throw new Error(`Unexpected action line: ${JSON.stringify(harness.actionLines)}`);
      }
      expect(createThreadSpy).toHaveBeenCalledTimes(1);
    });
    expect(createThreadSpy).toHaveBeenCalledWith(
      expect.objectContaining({ environmentId: macBookEnv.id }),
      expect.anything(),
    );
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
  it("offers only setup until Suggestions access is turned off", async () => {
    const { container, host, render } = await loadHome({ setup: "offered", items });
    await render();
    expect(starterLabels(container)).toEqual([setupLabel, "Dismiss Set up my Home"]);

    await act(async () => {
      await host.dispatch({
        access: "off",
        idempotencyKey: crypto.randomUUID(),
        pluginId,
        type: "plugins.access.set",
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
    const createThread = vi.spyOn(host, "createThread");
    const rememberExecution = vi.spyOn(host, "rememberExecution");
    await render();
    await act(async () => harness.composerProps!.computers!.choice.onSelect(other.id));
    expect(harness.composerProps?.computers?.choice.selectedEnvironmentId).toBe(other.id);
    const focus = vi.spyOn(harness.composerProps!.inputRef.current!, "focus");

    await tapStarter(container, setupLabel);

    expect(harness.composerProps?.computers?.choice.selectedEnvironmentId).toBe(home.id);
    expect(rememberExecution).toHaveBeenLastCalledWith({
      selection: expect.objectContaining({ environmentId: home.id }),
    });
    expect(container.querySelector("textarea")?.value).toBe(homeSetupStarter.text);
    expect(
      drafts.readDraft(deploymentId, snapshot.user!.id, newTaskDraftKey(homeDraftId))?.text,
    ).toBe(homeSetupStarter.text);
    expect(focus).toHaveBeenCalledOnce();
    expect(createThread).not.toHaveBeenCalled();
  });

  it("dismisses setup through the plugin without filling the draft", async () => {
    const { container, host, render } = await loadHome({ setup: "offered" });
    await render();
    await tapStarter(container, "Dismiss Set up my Home");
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
    // Drawn as Tasks over open tasks, the tasks are what to look at first.
    await render(tasksRoot());
    expect(container.querySelector('[data-testid="open-tasks"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
  });

  it("leaves the offline draft without starters", async () => {
    const { container, deploymentId, snapshot, view } = await loadHome({ setup: "offered" });
    await act(async () => {
      view.render(
        <HeldNewTaskPane
          avoidKeyboard={false}
          connection={null}
          deploymentId={deploymentId}
          name="Mac mini"
          userId={snapshot.user!.id}
        />,
      );
    });
    expect(container.querySelector('[data-testid="starters"]')).toBeNull();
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

function tasksRoot() {
  return {
    onOpenDone: vi.fn(),
    onOpenScheduled: vi.fn(),
    onOpenTask: vi.fn(),
    scrollRef: { current: null },
  } satisfies TasksRoot;
}

describe("NewTaskPane drawn as Tasks", () => {
  it("lists the open tasks in the shared order as plain rows under Home's question", async () => {
    const { container, host, render } = await loadHome();
    const tasks = tasksRoot();
    await render(tasks);
    const list = container.querySelector('[data-testid="open-tasks"]');
    expect(list, "no list over the composer").not.toBeNull();
    // The question heads the list; where a task would run is not a line over it.
    expect(container.querySelector('[data-testid="open-tasks-head"]')?.textContent).toBe(
      "What do you want to get done?",
    );
    expect(harness.contextLineProps).toBeNull();
    expect(
      [...container.querySelectorAll("[data-task-row]")].every((row) =>
        row.hasAttribute("data-plain"),
      ),
    ).toBe(true);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-task-row]")];
    const { taskList } = await import("@opensteer/client/host");
    const shared = taskList(host.getSnapshot(), { personTasksOnly: true });
    expect(rows.map((row) => row.dataset["taskRow"])).toEqual(
      [...shared.working, ...shared.ready].map((row) => row.threadId),
    );
    // A row that asks something says what in its second line; no other row has one.
    for (const row of [...shared.working, ...shared.ready]) {
      const drawn = rows.find((each) => each.dataset["taskRow"] === row.threadId)!;
      expect(drawn.dataset["ask"]).toBe(row.tone === "needs-you" ? row.line : "");
    }
    // No headings: the rows' own marks say which is which.
    expect(container.textContent).not.toMatch(/Needs you|Working|Ready/u);
    // The composer keeps room for the tab dock and its list reads from the top.
    expect(harness.composerProps).toMatchObject({ list: true, tabDock: true });
    expect(harness.composerProps?.starters).toBeUndefined();
  });

  it("opens a row's task over Tasks, at its question when it asks one, and Done and Scheduled from their links", async () => {
    const { container, host, render } = await loadHome();
    const tasks = tasksRoot();
    await render(tasks);
    const { needsYouIndex, taskList } = await import("@opensteer/client/host");
    const shared = taskList(host.getSnapshot(), { personTasksOnly: true });
    const quiet = [...shared.working, ...shared.ready].find((row) => row.tone !== "needs-you")!;
    await act(async () =>
      container.querySelector<HTMLElement>(`[data-task-row="${quiet.threadId}"]`)!.click(),
    );
    expect(tasks.onOpenTask).toHaveBeenLastCalledWith(quiet.threadId, undefined);
    const asking = shared.working.find((row) => row.tone === "needs-you");
    if (asking !== undefined) {
      await act(async () => {
        await host.loadEarlierNeedsYou().catch(() => undefined);
      });
      await act(async () =>
        container.querySelector<HTMLElement>(`[data-task-row="${asking.threadId}"]`)!.click(),
      );
      const request = needsYouIndex(host.getSnapshot().needsYou).byTask.get(asking.threadId)?.[0];
      expect(tasks.onOpenTask).toHaveBeenLastCalledWith(asking.threadId, request?.request.id);
    }
    const link = (label: string) =>
      [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((each) =>
        (each.getAttribute("aria-label") ?? "").startsWith(label),
      );
    // With nothing in Done yet, Scheduled is offered without Done.
    expect(link("Done")).toBeUndefined();
    await act(async () => link("Scheduled")!.click());
    expect(tasks.onOpenScheduled).toHaveBeenCalledOnce();
    // Once a task moves to Done, Done appears with its count and opens Done.
    await act(async () => {
      await host.setTaskDone(quiet.threadId, true);
    });
    expect(link("Done")?.getAttribute("aria-label")).toBe("Done, 1 task");
    await act(async () => link("Done")!.click());
    expect(tasks.onOpenDone).toHaveBeenCalledOnce();
  });

  it("lets go of a menu dismissed without a choice at the next touch, so the bar and dock are not left stuck", async () => {
    const { container, render } = await loadHome();
    await render(tasksRoot());
    const isOpen = () => container.querySelector('[aria-label="Add a reference"]') !== null;
    const field = container.querySelector("textarea")!;
    // Writing, `+` is pressed: the field loses its focus to the menu, and the bar holds open.
    const openMenu = async () => {
      await act(async () => field.focus());
      expect(isOpen()).toBe(true);
      await act(async () => harness.presents.get("Message actions")!());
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
    // A touch on a row in the list lets go just the same.
    await openMenu();
    await act(async () => {
      container
        .querySelector("[data-task-row]")!
        .dispatchEvent(new Event("touchstart", { bubbles: true }));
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
    expect(container.querySelector('[data-testid="open-tasks"]')).toBeNull();
    expect(container.querySelector("[data-task-row]")).toBeNull();
    expect(container.querySelector('[aria-label="Scheduled"]')).toBeNull();
    expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    expect(harness.composerProps?.tabDock).toBe(false);
    expect(harness.composerProps?.list).toBe(false);
  });

  it("offers Scheduled on an empty Tasks screen even when Done is empty, and adds Done once anything is in Done", async () => {
    const { container, host, render, snapshot } = await loadHome();
    vi.spyOn(host, "loadDoneTasks").mockResolvedValue(undefined);
    let current = {
      ...snapshot,
      activeTasks: [],
      doneTasks: {},
      tasks: {
        ...snapshot.tasks!,
        entries: [],
        window: { ...snapshot.tasks!.window, hasMore: false },
      },
      threads: [],
    };
    const listeners = new Set<() => void>();
    vi.spyOn(host, "getSnapshot").mockImplementation(() => current);
    const originalSubscribe = host.subscribe.bind(host);
    vi.spyOn(host, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      const stop = originalSubscribe(listener);
      return () => {
        listeners.delete(listener);
        stop();
      };
    });

    const tasks = tasksRoot();
    await render(tasks);
    expect(container.querySelector('[data-testid="open-tasks"]')).toBeNull();
    // With nothing in Done, Scheduled still stands alone under the invitation.
    expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    const scheduled = container.querySelector<HTMLElement>('[aria-label="Scheduled"]');
    expect(scheduled, "Scheduled is hidden when Done is empty").not.toBeNull();
    await act(async () => scheduled!.click());
    expect(tasks.onOpenScheduled).toHaveBeenCalledOnce();

    // Once Done holds tasks, Done appears beside Scheduled on the same line.
    current = {
      ...current,
      doneTasks: {
        [mainDoneTasks]: {
          entries: [],
          window: { ...snapshot.tasks!.window, hasMore: false, totalItems: 3 },
        },
      },
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    const done = container.querySelector<HTMLElement>('[aria-label="Done, 3 tasks"]');
    expect(done).not.toBeNull();
    expect(container.querySelector('[aria-label="Scheduled"]')).not.toBeNull();
    await act(async () => done!.click());
    expect(tasks.onOpenDone).toHaveBeenCalledOnce();
  });

  it("omits Done and keeps Scheduled under the open-tasks list when Done is empty", async () => {
    const { container, host, render, snapshot } = await loadHome();
    vi.spyOn(host, "loadDoneTasks").mockResolvedValue(undefined);
    const openOnly = {
      ...snapshot,
      doneTasks: {
        [mainDoneTasks]: {
          entries: [],
          window: { ...snapshot.tasks!.window, hasMore: false, totalItems: 0 },
        },
      },
      tasks: snapshot.tasks
        ? {
            ...snapshot.tasks,
            entries: snapshot.tasks.entries.filter(({ thread }) => !thread.doneAt),
          }
        : null,
      threads: snapshot.threads.filter((thread) => !thread.doneAt),
    };
    vi.spyOn(host, "getSnapshot").mockImplementation(() => openOnly);

    const tasks = tasksRoot();
    await render(tasks);
    expect(container.querySelector('[data-testid="open-tasks"]')).not.toBeNull();
    expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    const scheduled = container.querySelector<HTMLElement>('[aria-label="Scheduled"]');
    expect(scheduled).not.toBeNull();
    await act(async () => scheduled!.click());
    expect(tasks.onOpenScheduled).toHaveBeenCalledOnce();
  });
});
