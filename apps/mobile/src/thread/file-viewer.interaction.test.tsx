// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TranscriptFileOpen } from "@opensteer/protocol";
import { TranscriptFileController } from "@opensteer/client/host";

/* A file on a sleeping computer takes a minute to open. The page says why, then shows it. */

const host = vi.hoisted(() => ({ client: null as unknown }));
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
  Pressable: passed,
  ScrollView: (props: { children?: ReactNode; onLayout: (event: object) => void }) => {
    useEffect(() => props.onLayout({ nativeEvent: { layout: { height: 400 } } }), []);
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
vi.mock("../markdown/transcript-media.js", () => ({ TranscriptMedia: () => null }));
vi.mock("../markdown/transcript-visual.js", () => ({ TranscriptVisual: () => null }));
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
  SecondaryButton: ({ label }: { label: string }) => <button>{label}</button>,
  monoFontFamily: "mono",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => <div>Failed</div> }));
vi.mock("../ui/client-feedback.js", () => ({ issueLine: () => ({}), unreadyIssue: () => null }));
vi.mock("../ui/route-gate.js", () => ({ ConnectionRouteGate: () => null }));
vi.mock("../ui/unavailable-state.js", () => ({ UnavailableState: () => null }));

const { FileViewerScreen } = await import("./file-viewer.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
