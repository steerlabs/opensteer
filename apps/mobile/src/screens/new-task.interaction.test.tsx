// @vitest-environment happy-dom
import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  initializeMessageOutbox,
} from "@opensteer/client/host";
import {
  EnvironmentIdSchema,
  ExecutionSelectionSchema,
  HarnessInstanceIdSchema,
} from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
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

const harness = vi.hoisted(() => ({
  actionLines: [] as unknown[],
  composerProps: null as ComponentProps<typeof FirstMessageComposer> | null,
  contextLineProps: null as ComponentProps<typeof HomeContextLine> | null,
  deploymentId: "",
  drafts: null as ThreadDraftStore | null,
  hostClient: null as MockHostClient | null,
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Platform: {
    OS: "ios",
    Version: "18.0",
    select: <T,>(values: { readonly ios?: T; readonly default?: T }): T | undefined =>
      values.ios ?? values.default,
  },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
    hairlineWidth: 1,
  },
  View: ({ children }: { readonly children?: unknown }) => children ?? null,
}));
vi.mock("react-native-reanimated", () => {
  const transition: object = new Proxy({}, { get: () => () => transition });
  return {
    default: {
      createAnimatedComponent: (component: unknown) => component,
      View: ({ children }: { readonly children?: ReactNode }) => children ?? null,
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
vi.mock("../thread/composer-menu.js", () => ({ NativeMenu: () => null }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null, VoiceMic: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAvailable: () => false,
  useVoiceOn: () => false,
  useVoiceValue: () => false,
}));
vi.mock("../dictation/context.js", () => ({ useDictation: () => null }));
vi.mock("../dictation/composer-dictation.js", () => ({
  DictationRecovery: () => null,
  useComposerDictation: () => ({
    dictating: false,
    displayedText: "",
    owner: null,
    voiceOn: false,
  }),
}));
vi.mock("../dictation/controls.js", () => ({
  DictationBar: () => null,
  DictationMic: () => null,
  DictationStatus: () => null,
}));
vi.mock("../thread/composer-bar.js", () => ({
  ComposerAction: () => null,
  ComposerBar: () => null,
  ComposerGlyph: () => null,
  composerLaneHeight: 48,
}));
vi.mock("../thread/composer-dock.js", () => ({
  ComposerDockLayout: () => null,
  DockScrollView: () => null,
  dockOffset: () => 0,
  useDockKeyboard: () => ({}),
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
vi.mock("../ui/composer-editor.js", () => ({
  dismissKeyboard: async () => undefined,
}));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: (props: { readonly line: unknown }) => {
    harness.actionLines.push(props.line);
    return null;
  },
}));
vi.mock("../ui/primitives.js", () => ({ Notice: () => null }));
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
vi.mock("../thread/shelf/use-composer-shelf.js", () => ({
  useDraftPlaces: () => ({ carried: () => [], reading: false, shown: [] }),
}));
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
      return props.children ?? null;
    },
    FirstMessageInvitation: (props: { readonly context?: ReactNode }) => props.context ?? null,
  };
});

const { NewTaskPane } = await import("./new-task.js");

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
  harness.composerProps = null;
  harness.contextLineProps = null;
  harness.drafts = null;
  harness.hostClient = null;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("NewTaskPane computer selection", () => {
  it("creates the task on the computer the context line shows even when Send runs before rememberExecution resolves", async () => {
    client = new MockHostClient({ latencyMs: 0 });
    await client.load();
    const snapshot = client.getSnapshot();
    const deploymentId = snapshot.deploymentId!;
    const homeEnv = snapshot.environments.find((env) => env.kind === "main")!;
    const macBookEnv = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
    const homeHarness = snapshot.harnesses.find((h) => h.environmentId === homeEnv.id)!;
    const homeCatalog = homeEnv.harnessCatalogs.find(
      (c) => c.harnessInstanceId === homeHarness.id && c.status === "ready",
    )!;
    const homeModel = homeCatalog.models[0]!;

    // Start with Home remembered in executionPreferences.
    await client.rememberExecution({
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

    const drafts = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-11T10:00:00Z"),
      privateFiles: new MemoryPrivateFilesystem(),
    });
    await drafts.load();
    const outboxRecords = new Map<string, string>();
    initializeMessageOutbox(client, {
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
    harness.deploymentId = deploymentId;
    harness.drafts = drafts;
    harness.hostClient = client;

    const createThreadSpy = vi.spyOn(client, "createThread");
    // Hold rememberExecution so the live snapshot still remembers Home when Send runs.
    vi.spyOn(client, "rememberExecution").mockImplementation(
      () => new Promise<never>(() => undefined),
    );

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <NewTaskPane
          autoFocus={false}
          avoidKeyboard={false}
          deploymentId={deploymentId}
          hostClient={client!}
          onStarted={() => true}
        />,
      );
    });

    expect(harness.contextLineProps?.choice?.selectedEnvironmentId).toBe(homeEnv.id);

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

    // Person switches to Alex's MacBook Pro from the line naming the computer.
    await act(async () => {
      harness.contextLineProps!.choice!.onSelect(macBookEnv.id);
    });
    expect(harness.contextLineProps?.choice?.selectedEnvironmentId).toBe(macBookEnv.id);
    expect(harness.composerProps?.execution.selection?.environmentId).toBe(macBookEnv.id);
    expect(client.connection.getSnapshot().phase).toBe("ready");
    expect(client.connection.getSnapshot().scope).not.toBeNull();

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
