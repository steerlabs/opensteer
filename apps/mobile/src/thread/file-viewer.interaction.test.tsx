// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TranscriptFileOpen } from "@opensteer/protocol";
import { TranscriptFileController } from "@opensteer/client/host";
import { pageWithoutScripts } from "@opensteer/shared/transcriptMedia";

/* A file on a sleeping computer takes a minute to open. The page says why, then shows it. */

const host = vi.hoisted(() => ({ client: null as unknown }));
const clipboard = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock("expo-clipboard", () => ({ setStringAsync: clipboard }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    children: ReactNode;
    accessibilityLabel: string;
    options: readonly { id: string; label: string; onPress: () => void }[];
  }) => (
    <div aria-label={props.accessibilityLabel}>
      {props.children}
      {props.options.map((item) => (
        <button key={item.id} aria-label={item.label} onClick={item.onPress}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}));
const passed = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

vi.mock("react-native", () => ({
  FlatList: ({
    data,
    renderItem,
  }: {
    data: readonly unknown[];
    renderItem: (row: { item: unknown; index: number }) => ReactNode;
  }) => (
    <>
      {data.map((item, index) => (
        <div key={index}>{renderItem({ index, item })}</div>
      ))}
    </>
  ),
  PixelRatio: { getFontScale: () => 1 },
  Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  ScrollView: (props: { children?: ReactNode; onLayout?: (event: object) => void }) => {
    useEffect(() => props.onLayout?.({ nativeEvent: { layout: { height: 400 } } }), []);
    return <div>{props.children}</div>;
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: passed,
  View: passed,
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => undefined }) }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("@opensteer/mobile-selectable-text", () => ({
  SelectableText: ({ text, children }: { text?: string; children?: ReactNode }) => (
    <div>{text ?? children}</div>
  ),
}));
vi.mock("../markdown/transcript-media.js", () => ({
  TranscriptMedia: ({ title, source }: { title: string; source: { path: string } }) => (
    <div data-player={source.path}>{title}</div>
  ),
}));
vi.mock("../markdown/transcript-visual.js", () => ({
  TranscriptVisual: ({ title }: { title: string }) => <div>{`The page ${title}`}</div>,
}));
vi.mock("../images/image-actions.js", () => ({
  ImageHold: passed,
  openImageSource: () => null,
  personalImageSource: () => null,
  useImageActions: () => ({ act: () => undefined }),
}));
vi.mock("../platform/attachment-draft-files.js", () => ({ shareFileBytes: vi.fn() }));
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => host.client,
}));
vi.mock("../ui/pane.js", () => ({
  TopBandRow: passed,
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: passed,
  SecondaryButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button aria-label={label} onClick={onPress}>
      {label}
    </button>
  ),
  monoFontFamily: "mono",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => <div>Failed</div> }));
vi.mock("../ui/client-feedback.js", () => ({ issueLine: () => ({}), unreadyIssue: () => null }));
vi.mock("../ui/route-gate.js", () => ({ ConnectionRouteGate: () => null }));
vi.mock("../ui/unavailable-state.js", () => ({ UnavailableState: () => null }));

const { FileViewerScreen } = await import("./file-viewer.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("hides the page and code toggle for download-only HTML", async () => {
  const files = new TranscriptFileController({
    rpc: {
      openFile: async () => ({
        status: "ok",
        resource: { kind: "home", key: "report.html", revision: "1" },
        name: "report.html",
        sizeBytes: 30,
        mediaType: "text/html",
        preview: { kind: "download" },
      }),
      readFile: () => Promise.reject(new Error("unused")),
    },
  });
  const connection = { phase: "ready", readyRevision: 1 };
  const snapshot = { transcriptMediaAvailable: true };
  host.client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    transcriptFiles: files,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    files.dispose();
  });
  const source = { kind: "path", path: "/home/opensteer/report.html" };
  const route = {
    key: "file",
    name: "File",
    params: { deploymentId: "one", threadId: null, source },
  };
  await act(async () => root.render(<FileViewerScreen route={route as never} />));
  expect(container.textContent).toContain("Share");
  expect(container.querySelector('[aria-label="Show code"], [aria-label="Show page"]')).toBeNull();
});

it("says that a file waits for its computer to wake, and shows it once it is there", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const answer = Promise.withResolvers<TranscriptFileOpen>();
  const connection = { phase: "ready", readyRevision: 1 };
  const transcriptFiles = new TranscriptFileController({
    rpc: {
      openFile: () => answer.promise,
      readFile: () => Promise.reject(new Error("unused")),
    },
    sleepingComputer: () => "Waking Ubuntu.",
  });
  host.client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    getSnapshot: () => ({}),
    subscribe: () => () => undefined,
    transcriptFiles,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const source = { kind: "path", path: "/home/agent/notes.txt" };
  const route = {
    key: "file",
    name: "File",
    params: { deploymentId: "one", threadId: null, source },
  };
  await act(async () => root.render(<FileViewerScreen route={route as never} />));
  // A file that is not on the sleeping computer is there before a word is needed.
  expect(container.textContent).not.toContain("Waking");
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(container.textContent).toContain("Waking Ubuntu. The file opens once it connects.");
  await act(async () =>
    answer.resolve({
      status: "ok",
      resource: { kind: "home", key: "notes", revision: "1" },
      name: "notes.txt",
      sizeBytes: 5,
      mediaType: "text/plain",
      preview: { kind: "text", text: "Buy bread", truncated: false },
    }),
  );
  expect(container.textContent).toContain("Buy bread");
  expect(container.textContent).not.toContain("Waking");
  act(() => root.unmount());
  transcriptFiles.dispose();
});

it("opens a linked recording in the player once the task computer wakes", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const answer = Promise.withResolvers<TranscriptFileOpen>();
  const connection = { phase: "ready", readyRevision: 1 };
  const transcriptFiles = new TranscriptFileController({
    rpc: {
      openFile: () => answer.promise,
      readFile: () => Promise.reject(new Error("unused")),
    },
    sleepingComputer: () => "Waking Ubuntu.",
  });
  const snapshot = { transcriptMediaAvailable: true };
  host.client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    transcriptFiles,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    transcriptFiles.dispose();
  });
  const source = { kind: "path", path: "/home/agent/reading/summary.mp3" };
  const route = {
    key: "file",
    name: "File",
    params: { deploymentId: "one", threadId: null, source },
  };
  await act(async () => root.render(<FileViewerScreen route={route as never} />));
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(container.textContent).toContain("Waking Ubuntu.");
  expect(container.querySelector("[data-player]")).toBeNull();
  await act(async () =>
    answer.resolve({
      status: "ok",
      resource: { kind: "home", key: "reading", revision: "2" },
      name: "summary.mp3",
      sizeBytes: 120000,
      mediaType: "audio/mpeg",
      preview: { kind: "download" },
    }),
  );
  expect(container.textContent).not.toContain("Waking");
  expect(container.querySelector("[data-player]")?.textContent).toBe("summary.mp3");
  expect(container.querySelector("[data-player]")?.getAttribute("data-player")).toBe(source.path);
});

it("opens a web page an agent made as a page, with its code one press away", async () => {
  const connection = { phase: "ready", readyRevision: 1 };
  const show = async (
    snapshot: object,
    line?: number,
    text = "<h1>Pack</h1>",
    pageLinks: { addresses: string[]; more: number } | undefined = undefined,
    truncated = false,
  ) => {
    const transcriptFiles = new TranscriptFileController({
      rpc: {
        openFile: async () => ({
          status: "ok",
          resource: { kind: "home", key: "packing", revision: "1" },
          name: "packing.html",
          sizeBytes: 13,
          mediaType: "text/html",
          preview: { kind: "text", text, truncated, pageLinks },
        }),
        readFile: () => Promise.reject(new Error("unused")),
      },
    });
    const held = { transcriptMediaAvailable: true, ...snapshot };
    host.client = {
      connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
      getSnapshot: () => held,
      subscribe: () => () => undefined,
      transcriptFiles,
    };
    const container = document.createElement("div");
    const root = createRoot(container);
    onTestFinished(() => {
      act(() => root.unmount());
      transcriptFiles.dispose();
    });
    const source = { kind: "path", path: "/home/opensteer/packing.html" };
    const route = {
      key: "file",
      name: "File",
      params: { deploymentId: "one", threadId: null, source, line },
    };
    await act(async () => root.render(<FileViewerScreen route={route as never} />));
    return container;
  };
  const press = (container: HTMLElement, label: string) =>
    act(async () => container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click());
  const container = await show({});
  expect(container.textContent).toContain("The page packing.html");
  expect(container.textContent).not.toContain("<h1>");
  expect(container.textContent).toContain("Links don't open in here.");
  expect(container.textContent).not.toContain("Show links");
  const empty = await show({}, undefined, undefined, { addresses: [], more: 0 });
  await press(empty, "Show links");
  expect(empty.textContent).toContain("No web links found.");
  await press(container, "Show code");
  expect(container.textContent).not.toContain("Links don't open in here.");
  expect(container.textContent).toContain("<h1>Pack</h1>");
  await press(container, "Show page");
  expect(container.textContent).toContain("The page packing.html");
  expect(container.textContent).not.toContain(pageWithoutScripts);
  const linked = await show(
    {},
    undefined,
    '<a href="https://news.example/story?a=1&amp;b=2">https://label.example</a>',
    { addresses: ["https://news.example/story?a=1&b=2"], more: 214 },
    true,
  );
  const address = "https://news.example/story?a=1&b=2";
  expect(linked.textContent).not.toContain(address);
  await press(linked, "Show links");
  const menu = linked.querySelector(`[aria-label="${address}"]`);
  expect(menu).not.toBeNull();
  expect(menu?.textContent).toMatch(/[\u2060\u200b]/u);
  expect(clipboard).not.toHaveBeenCalled();
  await press(linked, "Copy");
  expect(clipboard.mock.calls).toEqual([[address]]);
  expect(linked.textContent).toContain("and 214 more");
  expect(linked.textContent).toContain("from the first part of this page");
  expect(linked.textContent).not.toContain("label.example");
  expect(linked.querySelector("a")).toBeNull();
  await press(linked, "Hide links");
  expect(linked.contains(menu)).toBe(false);

  // One written to do more says why it only stands there.
  const still = await show({}, undefined, "<h1>Pack</h1><script>run()</script>");
  expect(still.textContent).toContain(pageWithoutScripts);
  // A link to a line of it means the code, and so does a Home that serves no pages.
  for (const code of [await show({}, 1), await show({ agentImagesAvailable: false })]) {
    expect(code.textContent).toContain("<h1>Pack</h1>");
    expect(code.textContent).not.toContain("The page");
  }
});

it("keeps a changed page apart from the earlier file's code and links until reload", async () => {
  let revision = "first";
  const openFile = async (): Promise<TranscriptFileOpen> => {
    const address = `https://example.org/${revision}`;
    const text = `<a href="${address}">${revision}</a>`;
    return {
      status: "ok",
      resource: { kind: "home", key: "report.html", revision },
      name: "report.html",
      sizeBytes: text.length,
      mediaType: "text/html",
      preview: {
        kind: "text",
        text,
        truncated: false,
        pageLinks: { addresses: [address], more: 0 },
      },
    };
  };

  const transcriptFiles = new TranscriptFileController({
    rpc: { openFile, readFile: () => Promise.reject(new Error("unused")) },
  });
  const snapshot = {
    session: "authenticated",
    deploymentId: "one",
    agentImagesAvailable: true,
    transcriptMediaAvailable: true,
  };
  const connection = { phase: "ready", readyRevision: 1 };
  host.client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    transcriptFiles,
    assetUrls: {
      get: async () => undefined,
      imageResult: async () => ({ status: "ok", source: `about:blank#${revision}`, revision }),
      subscribeImage: () => () => undefined,
      confirm: () => undefined,
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    transcriptFiles.dispose();
  });
  const source = { kind: "path", path: "/home/opensteer/report.html" };
  const route = {
    key: "file",
    name: "File",
    params: { deploymentId: "one", threadId: null, source },
  };
  const press = (label: string) =>
    act(async () => container.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click());
  await act(async () => root.render(<FileViewerScreen route={route as never} />));
  expect(container.textContent).toContain("The page report.html");
  await press("Show code");
  expect(container.textContent).toContain(">first</a>");
  revision = "second";
  await press("Show page");
  expect(container.textContent).not.toContain("The page report.html");
  expect(container.textContent).not.toContain("Show links");
  await press("Reload report.html");
  expect(container.textContent).toContain("The page report.html");
  await press("Show links");
  expect(container.querySelector('[aria-label="https://example.org/second"]')).not.toBeNull();
  await press("Show code");
  expect(container.textContent).toContain(">second</a>");
});
