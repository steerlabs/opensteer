// @vitest-environment happy-dom
import { HostTransportError, type ClientScope } from "@opensteer/client/connections";
import {
  createMessageOutboxStorage,
  disposeMessageOutbox,
  enqueueDraft,
  hostMessageOutbox,
  initializeMessageOutbox,
  stageAttachment,
  type HostClient,
  type MessageEntry,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import {
  AttachmentIdSchema,
  BrowserPageContentPartSchema,
  BrowserSessionIdSchema,
  createId,
  MessageIdSchema,
  PhoneContentPartSchema,
  SequenceSchema,
  TabIdSchema,
  ThreadIdSchema,
  type ArtifactContentPart,
  type Attachment,
  type ContentPart,
  type MessageView,
  type PlaceContentPart,
} from "@opensteer/core";
import { TaskHistoryContext } from "@opensteer/client/react";
import { act, useContext, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createThreadDraftStore,
  threadDraftRevision,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { useDraftAttachments, type DraftAttachments } from "./draft-attachments.js";

const alertCalls: {
  readonly title: string;
  readonly message: string | undefined;
  readonly buttons: readonly { readonly text?: string; readonly onPress?: () => void }[];
}[] = [];
const failedPopUps: { readonly title: string; readonly detail: string | null }[] = [];
const mobileClientHolder: { current: { drafts: ThreadDraftStore } | null } = { current: null };
const stripHolder: { current: DraftAttachments | null } = { current: null };
const mountStripFlag = { enabled: false };

vi.mock("react-native", () => ({
  Alert: {
    alert: (
      title: string,
      message?: string,
      buttons: readonly { readonly text?: string; readonly onPress?: () => void }[] = [],
    ) => {
      alertCalls.push({ title, message, buttons });
    },
  },
  FlatList: ({
    data,
    ListEmptyComponent,
    ListFooterComponent,
    ListHeaderComponent,
    renderItem,
  }: {
    readonly data?: readonly unknown[] | null;
    readonly ListEmptyComponent?: ReactNode;
    readonly ListFooterComponent?: ReactNode;
    readonly ListHeaderComponent?: ReactNode;
    readonly renderItem?: (info: { readonly item: unknown; readonly index: number }) => ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data && data.length > 0 && renderItem
        ? data.map((item, index) => <div key={index}>{renderItem({ item, index })}</div>)
        : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
  Platform: { OS: "ios", Version: 18, select: (v: Record<string, unknown>) => v.ios ?? v.default },
  Pressable: ({
    children,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
  }) => (
    <button onClick={onPress} type="button">
      {typeof children === "function"
        ? (children as (state: { pressed: boolean }) => ReactNode)({ pressed: false })
        : children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div> },
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));

vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 44 }));

vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  const navigation = {
    dispatch: vi.fn(),
    isFocused: () => true,
    navigate: vi.fn(),
    setParams: vi.fn(),
  };
  return {
    StackActions: {
      pop: vi.fn(() => ({ type: "POP" })),
      push: vi.fn((name: string, params: object) => ({ payload: { name, params }, type: "PUSH" })),
    },
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
    useIsFocused: () => true,
    useNavigation: () => navigation,
  };
});

vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  stageAttachment: vi.fn(() => new Promise(() => undefined)),
}));

vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);

vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));

vi.mock("../ui/pop-up.js", () => {
  const popUps = {
    failed: (failure: { readonly title: string; readonly detail: string | null }) => {
      failedPopUps.push(failure);
    },
    show: vi.fn(() => () => undefined),
  };
  return { usePopUps: () => popUps };
});

vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { readonly line: { readonly text: string } }) => <div>{line.text}</div>,
}));

vi.mock("../ui/client-feedback.js", () => {
  const action = { line: null, run: vi.fn() };
  return {
    failureWords: (_error: unknown, _words: unknown, fallback: string) => fallback,
    issueLine: () => ({ key: "k", text: "Failed.", tone: "muted" as const }),
    useScreenAction: () => action,
  };
});

vi.mock("../ui/connection-gate.js", () => ({ ConnectionGate: () => null }));
vi.mock("../ui/route-gate.js", () => ({ ConnectionRouteGate: () => null }));
vi.mock("../ui/unavailable-state.js", () => ({ UnavailableState: () => <div>Unavailable</div> }));
vi.mock("./message-delivery.js", async () => {
  const { createContext } = await import("react");
  return { MessageDeliveryContext: createContext(null) };
});
vi.mock("./use-delivery-controls.js", () => {
  const controls = {};
  return { useDeliveryControls: () => controls };
});
vi.mock("../tabs/viewer-open.js", () => {
  const openPlace = vi.fn();
  const showTab = vi.fn();
  return { useOpenPlace: () => openPlace, useShowTab: () => showTab };
});
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => mobileClientHolder.current!,
}));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("../ui/notifications-context.js", () => {
  const notifications = {
    enterView: () => () => undefined,
    readingLatest: () => undefined,
  };
  return { useMobileNotifications: () => notifications };
});
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  DisplayTitle: ({ children }: { readonly children?: ReactNode }) => <h1>{children}</h1>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/in-front.js", () => ({ useInFront: () => true }));
vi.mock("../ui/pane.js", () => ({ usePaneInView: () => true }));
vi.mock("../ui/screen.js", () => {
  const insets = { paddingLeft: 0, paddingRight: 0 };
  return { useCenteredContentInsets: () => insets };
});
vi.mock("./task-line.js", async () => {
  const { createContext } = await import("react");
  return { TaskScopeContext: createContext(null), ThreadMark: () => null };
});
vi.mock("./task-status.js", () => {
  const emptyOutcomes = new Map();
  return {
    sameTaskHeading: () => true,
    sameTaskOutcomes: () => true,
    TaskOutcomeLine: () => null,
    taskHeading: () => null,
    taskOutcomes: () => emptyOutcomes,
  };
});
vi.mock("./waiting-questions.js", () => ({ WaitingQuestions: () => null }));
vi.mock("./surface-chips.js", async () => {
  const { createContext } = await import("react");
  return {
    TranscriptAppTabsContext: createContext(null),
    TranscriptSurfacesContext: createContext(null),
  };
});
vi.mock("./attachment-views.js", async () => {
  const { createContext } = await import("react");
  return { TranscriptHostClientContext: createContext(null) };
});
vi.mock("./composer.js", () => ({
  Composer: (props: {
    readonly deploymentId: string;
    readonly drafts: ThreadDraftStore;
    readonly hostClient: HostClient;
    readonly threadId: string;
    readonly user: { readonly id: string };
  }) => {
    if (!mountStripFlag.enabled) return null;
    return <ComposerStripProbe {...props} />;
  },
}));
vi.mock("./conversation-links.js", () => ({
  ConversationLinksProvider: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("../markdown/reference-navigation.js", () => ({
  PersonalReferenceProvider: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("../shell/tab-dock-room.js", () => ({ useTabDockYield: () => undefined }));
vi.mock("./composer-dock.js", () => {
  const menu = { held: false, settle: vi.fn() };
  return {
    ComposerDockLayout: ({
      children,
      dock,
    }: {
      readonly children: (clearance: number) => ReactNode;
      readonly dock: ReactNode;
    }) => (
      <div>
        {children(0)}
        {dock}
      </div>
    ),
    ComposerDockRow: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    DockScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    OverDock: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    useComposerMenu: () => menu,
  };
});
vi.mock("./agent-mark.js", () => ({
  AgentEngine: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("./subagent-rows.js", async () => {
  const { createContext } = await import("react");
  return {
    AgentListNestedContext: createContext(false),
    AgentMemoryContext: createContext(new Map()),
  };
});
vi.mock("./running-now.js", () => ({ RunningNowCapsule: () => null, useDockCrowded: () => false }));
vi.mock("./task-list-card.js", () => ({ TaskListCard: () => null }));
vi.mock("./floating-working-control.js", () => ({
  DockStatusRow: () => null,
  FloatingJumpControl: () => null,
}));
vi.mock("./run-page.js", () => ({ RunPageSlot: () => null }));
vi.mock("../ui/scroll-edge.js", () => ({
  ScrollEdgeSurface: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./passwords-suggestion.js", () => ({ PasswordsSuggestion: () => null }));
vi.mock("./waiting-edit.js", () => {
  const editing = { edit: null };
  return { useWaitingEdit: () => editing };
});
vi.mock("./waiting-dock.js", () => ({ WaitingEditBar: () => null }));
vi.mock("./earlier-button.js", () => ({ EarlierMessages: () => null }));
vi.mock("./answer-pill.js", () => ({ AnswerPill: () => null }));
vi.mock("./waiting-inputs.js", () => ({ WaitingInputs: () => null }));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 150 }, enter: {}, exit: {} }));
vi.mock("../ui/pill-metrics.js", () => ({ pillRowClearance: 0 }));
vi.mock("./computer-use-line.js", async () => {
  const { createContext } = await import("react");
  return {
    TranscriptComputersContext: createContext(null),
    computerLine: () => null,
    useKeptComputerStop: () => null,
  };
});
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/workspace-items.js", () => {
  const publish = () => undefined;
  return {
    transcriptReferences: () => [],
    useWorkspaceItems: () => publish,
  };
});
vi.mock("../voice/start-bar.js", () => ({ VoiceStartBar: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAskedRequest: () => null,
  useVoiceOn: () => false,
}));
vi.mock("./settings/settings-controller.js", () => ({ settingsDisabledReason: () => null }));
vi.mock("./transcript.js", () => ({
  TranscriptGroupRow: ({
    group,
  }: {
    readonly group: {
      readonly key: string;
      readonly kind: string;
      readonly entry?: MessageEntry;
      readonly turn?: { readonly prompt?: MessageEntry };
    };
  }) => <HistoryButtons group={group} />,
  WorkingIndicator: () => null,
  replyActivityKeys: () => new Map(),
  transcriptSpacing: () => 0,
}));
vi.mock("../lib/use-list-scrolling.js", () => {
  const scrolling = {
    dragging: { current: false },
    onScroll: () => undefined,
    onScrollBeginDrag: () => undefined,
    onScrollEndDrag: () => undefined,
    onTouchCancel: () => undefined,
  };
  return { useListScrolling: () => scrolling };
});
vi.mock("./bubble.js", () => ({ bubble: { gap: 4, groupGap: 12 } }));
vi.mock("./thread-mutation-registry.js", () => {
  const mutation = { gate: {}, owner: null };
  return { useThreadMutation: () => mutation };
});
vi.mock("../company/company-lazy.js", () => ({ CompanyHeldNotice: () => null }));
vi.mock("./usage-notice.js", () => ({ UsageNotice: () => null }));
vi.mock("./composer-notice.js", () => ({
  ComposerNotice: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  ComposerOutcome: ({ line }: { readonly line: { readonly text: string } }) => (
    <div>{line.text}</div>
  ),
  useMainComputerNotice: () => null,
}));

function HistoryButtons(props: {
  readonly group: {
    readonly key: string;
    readonly kind: string;
    readonly entry?: MessageEntry;
    readonly turn?: { readonly prompt?: MessageEntry };
  };
}) {
  const history = useContext(TaskHistoryContext);
  const message =
    props.group.kind === "message"
      ? props.group.entry
      : props.group.kind === "turn"
        ? props.group.turn?.prompt
        : undefined;
  if (!message || message.author.kind !== "human" || !history) return null;
  return (
    <button data-testid={`edit-${message.id}`} onClick={() => history.edit(message)} type="button">
      Edit from here
    </button>
  );
}

function ComposerStripProbe(props: {
  readonly deploymentId: string;
  readonly drafts: ThreadDraftStore;
  readonly hostClient: HostClient;
  readonly threadId: string;
  readonly user: { readonly id: string };
}) {
  stripHolder.current = useDraftAttachments({
    client: props.hostClient,
    draftKey: props.threadId,
    drafts: props.drafts,
    files: { deploymentId: props.deploymentId, threadId: props.threadId, userId: props.user.id },
  });
  return null;
}

const { ThreadPane } = await import("./thread-pane.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class ControlledFilesystem extends MemoryPrivateFilesystem {
  onWrite: ((path: string, bytes: Uint8Array | string) => Promise<void> | void) | null = null;
  onRead:
    | ((
        path: string,
        maxBytes: number,
      ) => Promise<Uint8Array | null | "passthrough"> | "passthrough")
    | null = null;

  override async readFile(path: string, maxBytes: number): Promise<Uint8Array | null> {
    if (this.onRead) {
      const result = await this.onRead(path, maxBytes);
      if (result !== "passthrough") return result;
    }
    return super.readFile(path, maxBytes);
  }

  readBaseFile(path: string, maxBytes: number): Promise<Uint8Array | null> {
    return super.readFile(path, maxBytes);
  }

  override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
    if (this.onWrite) await this.onWrite(path, content);
    await super.writeFileAtomic(path, content);
  }
}

const draftsPath = "/private/drafts-v3.json";
const sampleFile: ArtifactContentPart = {
  type: "artifact",
  artifactId: AttachmentIdSchema.parse("att_0192f4a1-1111-4000-8000-000000000001"),
  name: "plan.txt",
  mediaType: "text/plain",
  sizeBytes: 42,
};
const existingFile: ArtifactContentPart = {
  type: "artifact",
  artifactId: AttachmentIdSchema.parse("att_0192f4a1-1111-4000-8000-000000000002"),
  name: "notes.md",
  mediaType: "text/markdown",
  sizeBytes: 17,
};
const sharedTabId = TabIdSchema.parse("tab_0192f4a1-1111-4000-8000-000000000010");
const sessionId = BrowserSessionIdSchema.parse("bsn_0192f4a1-1111-4000-8000-000000000011");
const samplePage: PlaceContentPart = BrowserPageContentPartSchema.parse({
  type: "browser-page",
  sessionId,
  tabId: sharedTabId,
  documentId: "doc_selected_1",
  title: "Selected Page",
  url: "https://example.test/selected",
});
const conflictingPage: PlaceContentPart = BrowserPageContentPartSchema.parse({
  type: "browser-page",
  sessionId,
  tabId: sharedTabId,
  documentId: "doc_draft_newer",
  title: "Newer Page",
  url: "https://example.test/newer",
});
const samplePhone: PlaceContentPart = PhoneContentPartSchema.parse({
  type: "phone",
  machineId: createId("device"),
  display: "main",
  name: "Desk Phone",
});
const heldPage: PlaceContentPart = BrowserPageContentPartSchema.parse({
  type: "browser-page",
  sessionId,
  tabId: TabIdSchema.parse("tab_0192f4a1-1111-4000-8000-000000000022"),
  documentId: "doc_held",
  title: "Held Page",
  url: "https://example.test/held",
});
const sampleQuote = {
  messageId: createId("message"),
  threadId: "",
  excerpt: "Earlier question to quote",
  author: {
    kind: "human" as const,
    principalId: "usr_author",
    displayName: "Reviewer",
  },
};

const flushTicks = async () => {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
};

let root: Root | undefined;
const disposers: (() => void)[] = [];

beforeEach(() => {
  alertCalls.length = 0;
  failedPopUps.length = 0;
  mobileClientHolder.current = null;
  stripHolder.current = null;
  mountStripFlag.enabled = false;
  vi.mocked(stageAttachment).mockReset();
  vi.mocked(stageAttachment).mockImplementation(() => new Promise(() => undefined));
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
});

async function createHarness(options?: {
  readonly mountStrip?: boolean;
  readonly withOutbox?: boolean;
  readonly editRevision?: number;
}) {
  mountStripFlag.enabled = options?.mountStrip ?? false;
  const fs = new ControlledFilesystem();
  const openStore = async () => {
    const store = createThreadDraftStore({
      filePath: draftsPath,
      now: () => new Date("2026-12-29T08:00:00.000Z"),
      privateFiles: fs,
      saveRetryDelaysMs: [],
    });
    await store.load();
    return store;
  };
  const drafts = await openStore();
  mobileClientHolder.current = { drafts };

  const client = new MockHostClient({ latencyMs: 0, places: "absent" });
  await client.load();
  let threadRevision = "4";
  const readSnapshot = client.getSnapshot.bind(client);
  let lastRaw: ReturnType<typeof readSnapshot> | null = null;
  let lastRev = threadRevision;
  let patchedSnapshot: ReturnType<typeof readSnapshot> | null = null;
  const listeners = new Set<() => void>();
  const origSubscribe = client.subscribe.bind(client);
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    const unsub = origSubscribe(listener);
    return () => {
      listeners.delete(listener);
      unsub();
    };
  });
  vi.spyOn(client, "getSnapshot").mockImplementation(() => {
    const next = readSnapshot();
    if (next !== lastRaw || lastRev !== threadRevision) {
      lastRaw = next;
      lastRev = threadRevision;
      patchedSnapshot = {
        ...next,
        threads: next.threads.map((item) => ({ ...item, revision: threadRevision })),
      };
    }
    return patchedSnapshot!;
  });
  const setThreadRevision = async (nextRev: string) => {
    threadRevision = nextRev;
    await act(async () => {
      for (const listener of listeners) listener();
    });
  };
  const snapshot = client.getSnapshot();
  const thread =
    snapshot.threads.find((t) => t.listed && t.purpose === "task") ?? snapshot.threads[0]!;
  const deploymentId = snapshot.deploymentId!;
  const userId = snapshot.user!.id;
  const threadId = ThreadIdSchema.parse(thread.id);
  const scope: ClientScope = client.connection.getSnapshot().scope!;

  if (options?.withOutbox) {
    const records = new Map<string, string>();
    initializeMessageOutbox(client, {
      storage: createMessageOutboxStorage({
        read: async (k) => records.get(k) ?? null,
        write: async (k, v) => {
          records.set(k, v);
        },
        remove: async (k) => {
          records.delete(k);
        },
        keys: async () => [...records.keys()],
      }),
      drafts: {
        restore: (s, entry, isCurrent) => drafts.restoreMessage(s, entry, isCurrent),
      },
    });
    disposers.push(() => disposeMessageOutbox(client));
  }
  disposers.push(() => client.dispose());

  // Seed a published human input message in the thread so ThreadPane renders "Edit from here".
  await client.dispatch({
    type: "thread.sendMessage",
    threadId,
    content: [{ type: "text", text: "preview" }],
    delivery: "queue",
    idempotencyKey: `seed-${threadId}`,
  });
  const transcript = client.getThreadTranscript(threadId)!;
  const humanEntry = transcript
    .getSnapshot()
    .entries.find(
      (entry): entry is MessageEntry => entry.kind === "message" && entry.author.kind === "human",
    )!;
  if (options?.editRevision !== undefined) {
    (humanEntry as { edit?: { revision: number; editedAt: string } }).edit = {
      revision: options.editRevision,
      editedAt: "2026-12-29T07:55:00.000Z",
    };
  }
  (humanEntry as { previewTruncated?: boolean }).previewTruncated = true;

  const makeSource = (overrides?: {
    readonly id?: string;
    readonly text?: string;
    readonly parts?: readonly ContentPart[];
    readonly quote?: MessageView["quote"];
    readonly edit?: MessageView["edit"];
    readonly published?: boolean;
  }): MessageView => ({
    id: MessageIdSchema.parse(overrides?.id ?? humanEntry.id),
    threadId,
    sequence: SequenceSchema.parse(humanEntry.sequence ?? "1"),
    runId: null,
    kind: "input",
    author: {
      kind: "human",
      principalId: userId,
      displayName: snapshot.user!.displayName,
    },
    content: [
      ...(overrides?.text !== undefined
        ? overrides.text === ""
          ? []
          : [{ type: "text" as const, text: overrides.text }]
        : [{ type: "text" as const, text: "  Selected full input" }]),
      ...(overrides?.parts ?? [sampleFile, samplePage, samplePhone]),
    ],
    createdAt: humanEntry.createdAt,
    published: overrides?.published ?? true,
    ...(overrides?.quote !== undefined
      ? overrides.quote
        ? { quote: overrides.quote }
        : {}
      : { quote: { ...sampleQuote, threadId } }),
    ...(overrides?.edit !== undefined
      ? overrides.edit
        ? { edit: overrides.edit }
        : {}
      : humanEntry.edit
        ? { edit: humanEntry.edit }
        : {}),
  });

  const makeItemResponse = (
    source: MessageView,
    overrides?: { readonly truncated?: boolean; readonly itemRevision?: string },
  ) => ({
    threadId,
    nodeId: null,
    truncated: overrides?.truncated ?? false,
    item: {
      kind: "message" as const,
      id: humanEntry.itemId ?? humanEntry.id,
      revision: overrides?.itemRevision ?? humanEntry.itemRevision ?? "1",
      messageId: source.id,
      view: { published: source.published ?? true },
    },
    body: {
      kind: "message" as const,
      message: source,
    },
  });

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  const renderPane = async () => {
    await act(async () => {
      root!.render(
        <ThreadPane
          deploymentId={deploymentId}
          hostClient={client}
          onGone={() => undefined}
          onHeader={() => undefined}
          onOpenThread={() => undefined}
          requestId={null}
          threadId={threadId}
        />,
      );
    });
  };
  await renderPane();

  const clickEditButton = async () => {
    const button = container.querySelector<HTMLButtonElement>(
      `[data-testid="edit-${humanEntry.id}"]`,
    );
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
  };

  const confirmLastAlert = async () => {
    const last = alertCalls.at(-1);
    expect(last).toBeDefined();
    const confirm = last!.buttons.find((btn) => btn.text === "Edit");
    expect(confirm?.onPress).toBeDefined();
    await act(async () => {
      confirm!.onPress!();
    });
    await flushTicks();
  };

  const cancelLastAlert = async () => {
    const last = alertCalls.at(-1);
    expect(last).toBeDefined();
    const cancel = last!.buttons.find((btn) => btn.text === "Cancel");
    expect(cancel).toBeDefined();
    await act(async () => {
      cancel!.onPress?.();
    });
    await flushTicks();
  };

  const reopenDraft = async () => {
    const savedOnRead = fs.onRead;
    fs.onRead = null;
    try {
      const fresh = createThreadDraftStore({
        filePath: draftsPath,
        now: () => new Date("2026-12-29T08:00:00.000Z"),
        privateFiles: fs,
        saveRetryDelaysMs: [],
      });
      await fresh.load();
      return fresh.readDraft(deploymentId, userId, threadId);
    } finally {
      fs.onRead = savedOnRead;
    }
  };

  return {
    client,
    container,
    deploymentId,
    drafts,
    fs,
    humanEntry,
    makeItemResponse,
    makeSource,
    openStore,
    renderPane,
    reopenDraft,
    scope,
    setThreadRevision,
    threadId,
    userId,
    clickEditButton,
    confirmLastAlert,
    cancelLastAlert,
  };
}

describe("native phone Edit from here durability", () => {
  it("writes and verifies complete selected contents durably before dispatching thread.rewind, never sending original", async () => {
    const h = await createHarness();
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Unsent");
    await h.drafts.writeDraftAttachments(h.deploymentId, h.userId, h.threadId, [
      {
        attachmentId: existingFile.artifactId,
        localUri: null,
        mediaType: existingFile.mediaType,
        name: existingFile.name,
        sizeBytes: existingFile.sizeBytes ?? 0,
        status: "ready",
      },
    ]);
    await h.drafts.writeDraftPlaces(h.deploymentId, h.userId, h.threadId, [heldPage]);

    const source = h.makeSource();
    const readSpy = vi
      .spyOn(h.client, "readTranscriptItem")
      .mockResolvedValue(h.makeItemResponse(source) as never);

    const dispatched: {
      readonly type: string;
      readonly durableDraftAtDispatch: Awaited<ReturnType<typeof h.reopenDraft>>;
    }[] = [];
    const dispatchSpy = vi.spyOn(h.client, "dispatch").mockImplementation(async (command) => {
      dispatched.push({
        type: command.type,
        durableDraftAtDispatch: await h.reopenDraft(),
      });
      if (command.type === "thread.rewind") {
        return { type: "thread.rewind", content: source.content } as never;
      }
      throw new Error(`Unexpected command ${command.type}`);
    });

    await h.clickEditButton();
    await h.confirmLastAlert();

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatched.map((d) => d.type)).toEqual(["thread.rewind"]);

    const atDispatch = dispatched[0]!.durableDraftAtDispatch;
    expect(atDispatch).not.toBeNull();
    expect(atDispatch!.text).toBe("Unsent\n\n  Selected full input");
    expect(atDispatch!.attachments?.map((a) => a.attachmentId)).toEqual([
      sampleFile.artifactId,
      existingFile.artifactId,
    ]);
    expect(atDispatch!.places).toEqual([heldPage, samplePage, samplePhone]);
    expect(atDispatch!.quote?.messageId).toBe(sampleQuote.messageId);

    // After restart, nothing is duplicated or automatically sent.
    const afterRestart = await h.reopenDraft();
    expect(afterRestart!.text).toBe("Unsent\n\n  Selected full input");
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it("does nothing on cancel and deduplicates concurrent presses while reading", async () => {
    const h = await createHarness();
    const source = h.makeSource({ parts: [sampleFile], quote: undefined });
    const deferred = Promise.withResolvers<unknown>();
    const readSpy = vi
      .spyOn(h.client, "readTranscriptItem")
      .mockImplementation(() => deferred.promise as never);
    const dispatchSpy = vi
      .spyOn(h.client, "dispatch")
      .mockResolvedValue({ type: "thread.rewind", content: source.content } as never);

    await h.clickEditButton();
    await h.cancelLastAlert();
    expect(readSpy).not.toHaveBeenCalled();
    expect(dispatchSpy).not.toHaveBeenCalled();

    await h.clickEditButton();
    const confirm = alertCalls.at(-1)!.buttons.find((b) => b.text === "Edit")!;
    await act(async () => {
      confirm.onPress!();
      confirm.onPress!();
    });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).not.toHaveBeenCalled();

    await act(async () => {
      deferred.resolve(h.makeItemResponse(source));
    });
    await flushTicks();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect((await h.reopenDraft())!.text).toBe("  Selected full input");
  });

  it("refuses clipped, stale, and unpublished sources without saving or trimming", async () => {
    const h = await createHarness({ editRevision: 2 });
    const dispatchSpy = vi.spyOn(h.client, "dispatch");

    // 1. Clipped/truncated full source
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValueOnce(
      h.makeItemResponse(h.makeSource(), { truncated: true }) as never,
    );
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(await h.reopenDraft()).toBeNull();

    // 2. Stale edit revision
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValueOnce(
      h.makeItemResponse(
        h.makeSource({ edit: { revision: 1, editedAt: "2026-12-29T07:50:00.000Z" } }),
      ) as never,
    );
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(await h.reopenDraft()).toBeNull();

    // 3. Unpublished source
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValueOnce(
      h.makeItemResponse(h.makeSource({ published: false })) as never,
    );
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(await h.reopenDraft()).toBeNull();

    // 4. Task revision advances while confirmation alert is open
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValueOnce(
      h.makeItemResponse(h.makeSource()) as never,
    );
    await h.clickEditButton();
    await h.setThreadRevision("5");
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(await h.reopenDraft()).toBeNull();
    expect(failedPopUps.length).toBe(4);
  });

  it("handles early abort (write failure) and late abort (readback failure), then restarts and retries once without duplicating", async () => {
    const h = await createHarness();
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Unsent");
    const source = h.makeSource({ text: "  Selected", parts: [sampleFile], quote: undefined });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchSpy = vi
      .spyOn(h.client, "dispatch")
      .mockResolvedValue({ type: "thread.rewind", content: source.content } as never);

    // Early abort: atomic write fails before hitting disk.
    h.fs.onWrite = () => {
      throw new Error("disk full");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("Unsent");

    // Late abort: atomic write hits disk, then readback verification fails.
    h.fs.onWrite = null;
    h.fs.onRead = () => {
      throw new Error("readback interrupted");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("Unsent\n\n  Selected");
    expect((await h.reopenDraft())!.attachments?.map((a) => a.attachmentId)).toEqual([
      sampleFile.artifactId,
    ]);

    // Simulate app restart (brand new ThreadDraftStore) and explicit retry.
    h.fs.onRead = null;
    const restarted = await h.openStore();
    mobileClientHolder.current = { drafts: restarted };
    await h.renderPane();
    await h.clickEditButton();
    await h.confirmLastAlert();

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const after = await h.reopenDraft();
    expect(after!.text).toBe("Unsent\n\n  Selected");
    expect(after!.attachments?.map((a) => a.attachmentId)).toEqual([sampleFile.artifactId]);
  });

  it("never mistakes a matching substring in held text for an edited-away or removed rewind paragraph on retry", async () => {
    const h = await createHarness();
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "do not proceed");
    const source = h.makeSource({ text: "proceed", parts: [], quote: undefined });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchedTexts: string[] = [];
    const dispatchSpy = vi.spyOn(h.client, "dispatch").mockImplementation(async (command) => {
      const disk = await h.reopenDraft();
      dispatchedTexts.push(disk?.text ?? "");
      if (command.type === "thread.rewind") {
        return { type: "thread.rewind", content: source.content } as never;
      }
      throw new Error(`Unexpected ${command.type}`);
    });

    // First attempt writes to disk then aborts on readback (before any rewind).
    h.fs.onRead = () => {
      throw new Error("late abort");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("do not proceed\n\nproceed");

    // User removes the appended paragraph, leaving only "do not proceed" (which contains "proceed" as a substring!).
    h.fs.onRead = null;
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "do not proceed");
    expect((await h.reopenDraft())!.text).toBe("do not proceed");

    // Retry while disk write fails: MUST refuse and NEVER dispatch thread.rewind!
    h.fs.onWrite = () => {
      throw new Error("storage refused");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Once storage works again, retry must re-save "proceed" durably before dispatching thread.rewind.
    h.fs.onWrite = null;
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchedTexts).toEqual(["do not proceed\n\nproceed"]);
    expect((await h.reopenDraft())!.text).toBe("do not proceed\n\nproceed");
  });

  it("handles editing the appended text or removing returned attachments before retry without losing either copy", async () => {
    const h = await createHarness();
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Unsent");
    const source = h.makeSource({ text: "Selected", parts: [sampleFile], quote: undefined });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchedDrafts: { text: string; files: (string | null)[] }[] = [];
    const dispatchSpy = vi.spyOn(h.client, "dispatch").mockImplementation(async () => {
      const disk = await h.reopenDraft();
      dispatchedDrafts.push({
        text: disk?.text ?? "",
        files: (disk?.attachments ?? []).map((a) => a.attachmentId),
      });
      return { type: "thread.rewind", content: source.content } as never;
    });

    // Late abort after local save.
    h.fs.onRead = () => {
      throw new Error("late abort");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("Unsent\n\nSelected");

    // User edits the appended text and removes plan.txt before retrying.
    h.fs.onRead = null;
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Unsent\n\nSelected revised");
    await h.drafts.writeDraftAttachments(h.deploymentId, h.userId, h.threadId, []);

    // If disk write fails on retry, must NOT cut the chat.
    h.fs.onWrite = () => {
      throw new Error("write failed");
    };
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();

    // When disk write succeeds, retry preserves the edited draft AND restores the complete original before trimming.
    h.fs.onWrite = null;
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(dispatchedDrafts).toEqual([
      { text: "Unsent\n\nSelected revised\n\nSelected", files: [sampleFile.artifactId] },
    ]);
  });

  it("keeps verified rewind contents intact when a pending upload lands later (ordinary, after prior failed write, and after failed strip write)", async () => {
    const h = await createHarness({ mountStrip: true });
    const pendingUpload = Promise.withResolvers<Attachment>();
    vi.mocked(stageAttachment).mockImplementation(() => pendingUpload.promise);
    vi.spyOn(h.client, "getAttachment").mockResolvedValue({
      id: AttachmentIdSchema.parse(sampleFile.artifactId),
      name: sampleFile.name,
      mediaType: sampleFile.mediaType,
      sizeBytes: sampleFile.sizeBytes ?? 0,
      state: "ready",
      kind: "file",
      height: null,
      width: null,
      sha256: "0".repeat(64),
      threadId: h.threadId,
      uploaderId: h.userId,
      messageId: null,
      createdAt: "2026-12-29T08:00:00.000Z",
      expiresAt: "2026-12-30T08:00:00.000Z",
    });

    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Start");
    const localDraftFile = {
      attachmentId: null,
      localUri: "file:///private/drafts/11111111-1111-4111-8111-111111111111.draft",
      mediaType: "text/plain",
      name: "draft.txt",
      sizeBytes: 3,
      status: "staged" as const,
    };
    await h.drafts.writeDraftAttachments(h.deploymentId, h.userId, h.threadId, [localDraftFile]);
    // Fail the strip's transient "uploading" status write so localDirty stays set on the mounted hook.
    h.fs.onWrite = () => {
      throw new Error("transient strip write failure");
    };
    await h.renderPane();
    await vi.waitFor(() => {
      expect(stageAttachment).toHaveBeenCalledTimes(1);
    });
    await flushTicks();

    const source = h.makeSource({
      text: "  Selected",
      parts: [sampleFile, samplePage],
      quote: { ...sampleQuote, threadId: h.threadId },
    });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const pendingRewind = Promise.withResolvers<unknown>();
    const dispatchSpy = vi
      .spyOn(h.client, "dispatch")
      .mockImplementation(() => pendingRewind.promise as never);

    // Simulate a failed text write while the upload is pending (unsaved state).
    await expect(
      h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Start typing"),
    ).rejects.toThrow();
    expect(h.drafts.readDraftUnsaved(h.deploymentId, h.userId, h.threadId)).toBe(true);

    // Storage works again, but unsaved state must block Edit from here until resolved.
    h.fs.onWrite = null;
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();

    // Now flush the unsaved edit so draft is clean while draft.txt is STILL uploading.
    await act(async () => {
      await h.drafts.flush();
    });
    expect(h.drafts.readDraftUnsaved(h.deploymentId, h.userId, h.threadId)).toBe(false);

    // Confirm Edit from here while draft.txt upload is still pending.
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    const duringDispatch = await h.reopenDraft();
    expect(duringDispatch!.text).toBe("Start typing\n\n  Selected");
    expect(duringDispatch!.attachments?.map((a) => a.name)).toEqual(["plan.txt", "draft.txt"]);
    expect(duringDispatch!.places).toEqual([samplePage]);
    expect(duringDispatch!.quote?.messageId).toBe(sampleQuote.messageId);

    // While thread.rewind is still in flight, draft.txt finishes uploading and lands in the draft store.
    const uploadedDraftId = AttachmentIdSchema.parse("att_0192f4a1-1111-4000-8000-000000000099");
    await act(async () => {
      pendingUpload.resolve({
        id: uploadedDraftId,
        name: "draft.txt",
        mediaType: "text/plain",
        sizeBytes: 3,
        state: "ready",
        kind: "file",
        height: null,
        width: null,
        sha256: "1".repeat(64),
        threadId: h.threadId,
        uploaderId: h.userId,
        messageId: null,
        createdAt: "2026-12-29T08:00:00.000Z",
        expiresAt: "2026-12-30T08:00:00.000Z",
      });
    });
    await flushTicks();
    await act(async () => {
      await h.drafts.flush();
    });
    await flushTicks();

    // Now thread.rewind resolves.
    await act(async () => {
      pendingRewind.resolve({ type: "thread.rewind", content: source.content });
    });
    await flushTicks();

    // Reopen fresh store: verified rewind contents AND the newly ready draft.txt must ALL survive!
    const afterRestart = await h.reopenDraft();
    expect(afterRestart!.text).toBe("Start typing\n\n  Selected");
    expect(afterRestart!.attachments?.map((a) => [a.name, a.status, a.attachmentId])).toEqual([
      ["plan.txt", "ready", sampleFile.artifactId],
      ["draft.txt", "ready", uploadedDraftId],
    ]);
    expect(afterRestart!.places).toEqual([samplePage]);
    expect(afterRestart!.quote?.messageId).toBe(sampleQuote.messageId);
    expect(stripHolder.current?.items.map((a) => [a.name, a.status])).toEqual([
      ["plan.txt", "ready"],
      ["draft.txt", "ready"],
    ]);
  });

  it("refuses queued draft revisions, conflicting quotes, conflicting tab documents, and concurrent edits during save", async () => {
    const h = await createHarness({ withOutbox: true });
    const source = h.makeSource({
      text: "Selected",
      parts: [sampleFile, samplePage],
      quote: { ...sampleQuote, threadId: h.threadId },
    });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchSpy = vi.spyOn(h.client, "dispatch");

    // 1. Conflicting quote on existing draft
    await h.drafts.writeDraftQuote(h.deploymentId, h.userId, h.threadId, {
      attribution: "Other",
      excerpt: "Different quote",
      messageId: createId("message"),
    });
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    await h.drafts.writeDraftQuote(h.deploymentId, h.userId, h.threadId, null);

    // 2. Conflicting document on the same browser tab
    await h.drafts.writeDraftPlaces(h.deploymentId, h.userId, h.threadId, [conflictingPage]);
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.places).toEqual([conflictingPage]);
    await h.drafts.writeDraftPlaces(h.deploymentId, h.userId, h.threadId, []);

    // 3. Queued/bound draft revision in outbox
    await h.drafts.writeDraft(h.deploymentId, h.userId, h.threadId, "Queued send");
    const queuedDraft = h.drafts.readDraft(h.deploymentId, h.userId, h.threadId)!;
    const rev = threadDraftRevision(queuedDraft)!;
    const outbox = hostMessageOutbox(h.client)!;
    await act(async () => {
      await enqueueDraft(
        outbox,
        h.scope,
        {
          type: "thread.sendMessage",
          threadId: h.threadId,
          content: [{ type: "text", text: "Queued send" }],
          delivery: "auto",
          idempotencyKey: "ignored",
        },
        {
          target: h.threadId,
          revision: rev,
          assertCurrent: () => undefined,
          bindDraft: () => h.drafts.bindSend(h.scope, h.threadId, rev),
        },
      );
    });
    await flushTicks();
    dispatchSpy.mockClear();
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("Queued send");

    // Clear queued draft and test concurrent edit arriving mid-write.
    await h.drafts.discardDraft(h.deploymentId, h.userId, h.threadId);
    const writeGate = Promise.withResolvers<void>();
    let gated = false;
    h.fs.onWrite = async () => {
      if (!gated) {
        gated = true;
        await writeGate.promise;
      }
    };
    await h.clickEditButton();
    const confirm = alertCalls.at(-1)!.buttons.find((b) => b.text === "Edit")!;
    act(() => confirm.onPress!());
    await flushTicks();
    // Concurrent user edit arrives while saveRewind's write is in flight.
    const concurrentWrite = h.drafts.writeDraft(
      h.deploymentId,
      h.userId,
      h.threadId,
      "Typed concurrently",
    );
    writeGate.resolve();
    await concurrentWrite;
    await flushTicks();
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect((await h.reopenDraft())!.text).toBe("Typed concurrently");
  });

  it("keeps durable draft without erasing or retrying on unmount, Home refusal, or lost reply", async () => {
    const h = await createHarness();
    const source = h.makeSource({
      text: "  Keep me",
      parts: [sampleFile, samplePhone],
      quote: { ...sampleQuote, threadId: h.threadId },
    });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);

    // 1. Lost reply (transport error): no automatic retry, draft stays durable.
    const dispatchSpy = vi
      .spyOn(h.client, "dispatch")
      .mockRejectedValueOnce(new HostTransportError("unreachable"));
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const keptAfterDrop = await h.reopenDraft();
    expect(keptAfterDrop!.text).toBe("  Keep me");
    expect(keptAfterDrop!.attachments?.map((a) => a.attachmentId)).toEqual([sampleFile.artifactId]);
    expect(keptAfterDrop!.places).toEqual([samplePhone]);
    expect(keptAfterDrop!.quote?.messageId).toBe(sampleQuote.messageId);

    // 2. Unmount while dispatch is in flight: draft survives, no extra dispatch on reopen.
    const inflight = Promise.withResolvers<unknown>();
    dispatchSpy.mockImplementationOnce(() => inflight.promise as never);
    await h.clickEditButton();
    await h.confirmLastAlert();
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    act(() => root?.unmount());
    await flushTicks();
    const keptAfterUnmount = await h.reopenDraft();
    expect(keptAfterUnmount!.text).toBe("  Keep me");
    expect(keptAfterUnmount!.attachments?.map((a) => a.attachmentId)).toEqual([
      sampleFile.artifactId,
    ]);
    await act(async () => {
      inflight.resolve({ type: "thread.rewind", content: source.content });
    });
    await flushTicks();
    expect((await h.reopenDraft())!.text).toBe("  Keep me");
  });

  it("cancels dispatch if unmounted during local save and leaves the durable draft intact with no deferred trim", async () => {
    const h = await createHarness();
    const source = h.makeSource({
      text: "  Saved before unmount",
      parts: [sampleFile],
      quote: undefined,
    });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchSpy = vi.spyOn(h.client, "dispatch");

    const writeGate = Promise.withResolvers<void>();
    let paused = false;
    h.fs.onWrite = async () => {
      if (!paused) {
        paused = true;
        await writeGate.promise;
      }
    };

    await h.clickEditButton();
    const confirm = alertCalls.at(-1)!.buttons.find((b) => b.text === "Edit")!;
    act(() => confirm.onPress!());
    await flushTicks();

    // Unmount pane while local save is still writing to disk.
    act(() => root?.unmount());
    writeGate.resolve();
    await flushTicks();

    expect(dispatchSpy).not.toHaveBeenCalled();
    const kept = await h.reopenDraft();
    expect(kept!.text).toBe("  Saved before unmount");
    expect(kept!.attachments?.map((a) => a.attachmentId)).toEqual([sampleFile.artifactId]);
  });

  it("allows fast attachment recheck to populate omitted sizeBytes and preserves manual retry after an unknown outcome", async () => {
    const h = await createHarness({ mountStrip: true });
    const unsizedFile: ArtifactContentPart = {
      type: "artifact",
      artifactId: sampleFile.artifactId,
      name: sampleFile.name,
      mediaType: sampleFile.mediaType,
    };
    vi.spyOn(h.client, "getAttachment").mockResolvedValue({
      id: AttachmentIdSchema.parse(sampleFile.artifactId),
      name: sampleFile.name,
      mediaType: sampleFile.mediaType,
      sizeBytes: 42,
      state: "ready",
      kind: "file",
      height: null,
      width: null,
      sha256: "0".repeat(64),
      threadId: h.threadId,
      uploaderId: h.userId,
      messageId: null,
      createdAt: "2026-12-29T08:00:00.000Z",
      expiresAt: "2026-12-30T08:00:00.000Z",
    });

    const source = h.makeSource({
      text: "  Unsized original",
      parts: [unsizedFile, samplePage],
      quote: undefined,
    });
    vi.spyOn(h.client, "readTranscriptItem").mockResolvedValue(h.makeItemResponse(source) as never);
    const dispatchSpy = vi
      .spyOn(h.client, "dispatch")
      .mockRejectedValueOnce(new HostTransportError("unreachable"))
      .mockResolvedValueOnce({ type: "thread.rewind", content: source.content } as never);

    // Attempt 1: fast getAttachment populates sizeBytes: 42 while saveRewind settles; dispatch still fires once, then fails with unknown outcome.
    await h.clickEditButton();
    await h.confirmLastAlert();
    await flushTicks();
    await act(async () => {
      await h.drafts.flush();
    });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const afterUnknown = await h.reopenDraft();
    expect(afterUnknown!.text).toBe("  Unsized original");
    expect(afterUnknown!.attachments?.map((a) => [a.name, a.sizeBytes, a.status])).toEqual([
      [sampleFile.name, 42, "ready"],
    ]);

    // Attempt 2: manual retry after unknown outcome succeeds without failing or duplicating.
    await h.clickEditButton();
    await h.confirmLastAlert();
    await flushTicks();
    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    const afterRetry = await h.reopenDraft();
    expect(afterRetry!.text).toBe("  Unsized original");
    expect(afterRetry!.attachments?.map((a) => [a.name, a.sizeBytes, a.status])).toEqual([
      [sampleFile.name, 42, "ready"],
    ]);
    expect(afterRetry!.places).toEqual([samplePage]);
  });
});
