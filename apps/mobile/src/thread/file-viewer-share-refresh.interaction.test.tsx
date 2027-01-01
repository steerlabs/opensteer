// @vitest-environment happy-dom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  filePieceMaxBytes,
  transcriptFileContentMaxBytes,
  type TranscriptFileContent,
  type TranscriptFileContentInput,
  type TranscriptFileOpen,
} from "@opensteer/protocol";
import { HostClientRequestError, TranscriptFileController } from "@opensteer/client/host";

const harness = vi.hoisted(() => ({
  client: null as unknown,
  written: [] as Uint8Array[],
  share: vi.fn(),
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
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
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
vi.mock("expo-crypto", () => ({ randomUUID: () => "one" }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache" },
  Directory: class {
    create() {}
  },
  File: class {
    readonly uri: string;
    constructor(_directory: unknown, name: string) {
      this.uri = "cache/one/" + name;
    }
    get size() {
      return harness.written.reduce((sum, bytes) => sum + bytes.byteLength, 0);
    }
    async write(bytes: Uint8Array, options?: { append?: boolean }) {
      if (!options?.append) harness.written = [];
      harness.written.push(bytes);
    }
  },
}));
vi.mock("expo-sharing", () => ({ shareAsync: harness.share }));
vi.mock("../platform/attachment-draft-files.js", () => import("../platform/share-file-bytes.js"));
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => harness.client,
}));
vi.mock("../ui/copyable-address-text.js", () => ({ CopyableAddressText: () => null }));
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
vi.mock("../ui/unavailable-state.js", () => ({
  UnavailableState: () => <div>This isn&apos;t available</div>,
}));

const { FileViewerScreen } = await import("./file-viewer.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const controllers: TranscriptFileController[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const controller of controllers.splice(0)) controller.dispose();
  document.body.replaceChildren();
  harness.client = null;
  harness.share.mockReset();
  harness.written = [];
});

function mountViewer(rpc: {
  openFile: () => Promise<TranscriptFileOpen>;
  readFile: (input: TranscriptFileContentInput) => Promise<TranscriptFileContent>;
}) {
  const connection = { phase: "ready", readyRevision: 1 };
  const transcriptFiles = new TranscriptFileController({ rpc });
  controllers.push(transcriptFiles);
  harness.client = {
    connection: { getSnapshot: () => connection, subscribe: () => () => undefined },
    getSnapshot: () => ({}),
    subscribe: () => () => undefined,
    transcriptFiles,
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const route = {
    key: "file",
    name: "File",
    params: {
      deploymentId: "one",
      threadId: null,
      source: { kind: "path", path: "/home/agent/notes.txt" },
    },
  };
  act(() => root.render(<FileViewerScreen route={route as never} />));
  return container;
}

describe("sharing an open file on the phone after it changes", () => {
  it("reopens once, shows the newer text, and shares the newer file", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let current = { revision: "r1", text: "First draft" };
    const openFile = vi.fn(async (): Promise<TranscriptFileOpen> => {
      const bytes = encoder.encode(current.text);
      return {
        status: "ok",
        resource: { kind: "home", key: "notes.txt", revision: current.revision },
        name: "notes.txt",
        sizeBytes: bytes.byteLength,
        mediaType: "text/plain",
        preview: { kind: "text", text: current.text, truncated: false },
      };
    });
    const readFile = vi.fn(
      async (input: { resource: { revision: string } }): Promise<TranscriptFileContent> => {
        if (input.resource.revision !== current.revision) {
          throw new HostClientRequestError({
            code: "not_found",
            message: "Not found",
            status: 404,
            retryable: false,
          });
        }
        const bytes = encoder.encode(current.text);
        return {
          bytes,
          metadata: {
            contentType: "text/plain",
            etag: current.revision,
            modifiedAt: null,
            sizeBytes: bytes.byteLength,
            truncated: false,
          },
        };
      },
    );

    const container = mountViewer({ openFile, readFile });
    await vi.waitFor(() => expect(container.textContent).toContain("First draft"));

    current = { revision: "r2", text: "Updated draft" };
    const share = container.querySelector<HTMLButtonElement>('button[aria-label="Share"]')!;
    await act(async () => share.click());

    await vi.waitFor(() => expect(harness.share).toHaveBeenCalledTimes(1));
    expect(decoder.decode(harness.written[0])).toBe("Updated draft");
    expect(harness.share).toHaveBeenCalledWith("cache/one/notes.txt", { mimeType: "text/plain" });
    expect(container.textContent).toContain("Updated draft");
    expect(container.textContent).not.toContain("This isn't available");
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it("shows unavailable when the file was actually deleted", async () => {
    const encoder = new TextEncoder();
    let present = true;
    const openFile = vi.fn(async (): Promise<TranscriptFileOpen> => {
      if (!present) return { status: "unavailable" };
      const bytes = encoder.encode("First draft");
      return {
        status: "ok",
        resource: { kind: "home", key: "notes.txt", revision: "r1" },
        name: "notes.txt",
        sizeBytes: bytes.byteLength,
        mediaType: "text/plain",
        preview: { kind: "text", text: "First draft", truncated: false },
      };
    });
    const readFile = vi.fn(async (): Promise<TranscriptFileContent> => {
      throw new HostClientRequestError({
        code: "not_found",
        message: "Not found",
        status: 404,
        retryable: false,
      });
    });

    const container = mountViewer({ openFile, readFile });
    await vi.waitFor(() => expect(container.textContent).toContain("First draft"));

    present = false;
    const share = container.querySelector<HTMLButtonElement>('button[aria-label="Share"]')!;
    await act(async () => share.click());

    await vi.waitFor(() => expect(container.textContent).toContain("This isn't available"));
    expect(harness.share).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("retries at most once when a file keeps changing during Share", async () => {
    const encoder = new TextEncoder();
    let rev = 1;
    const openFile = vi.fn(async (): Promise<TranscriptFileOpen> => {
      const text = `Revision ${rev}`;
      const bytes = encoder.encode(text);
      return {
        status: "ok",
        resource: { kind: "home", key: "notes.txt", revision: `r${rev++}` },
        name: "notes.txt",
        sizeBytes: bytes.byteLength,
        mediaType: "text/plain",
        preview: { kind: "text", text, truncated: false },
      };
    });
    const readFile = vi.fn(async (): Promise<TranscriptFileContent> => {
      throw new HostClientRequestError({
        code: "not_found",
        message: "Not found",
        status: 404,
        retryable: false,
      });
    });

    const container = mountViewer({ openFile, readFile });
    await vi.waitFor(() => expect(container.textContent).toContain("Revision 1"));

    const share = container.querySelector<HTMLButtonElement>('button[aria-label="Share"]')!;
    await act(async () => share.click());

    await vi.waitFor(() => expect(container.textContent).toContain("This isn't available"));
    expect(harness.share).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
  });
});

it("shares an agent's large file in order through the last byte", async () => {
  const sizeBytes = transcriptFileContentMaxBytes + 3;
  const resource = { kind: "home", key: "movie.mov", revision: "1" } as const;
  const container = mountViewer({
    openFile: async () => ({
      status: "ok",
      resource,
      name: "movie.mov",
      mediaType: "video/quicktime",
      sizeBytes,
      preview: { kind: "download" },
    }),
    readFile: async ({ range }) => {
      if (!range) throw new Error("File exceeds the Host's single request limit");
      expect(range.offset).toBe(harness.written.length * filePieceMaxBytes);
      return {
        bytes: new Uint8Array(range.length),
        metadata: {
          contentType: "video/quicktime",
          etag: resource.revision,
          modifiedAt: null,
          sizeBytes: range.length,
          truncated: false,
        },
      };
    },
  });
  await vi.waitFor(() => expect(container.textContent).toContain("movie.mov"));
  const share = container.querySelector<HTMLButtonElement>('button[aria-label="Share"]')!;
  await act(async () => share.click());
  expect(harness.share).toHaveBeenCalledWith("cache/one/movie.mov", {
    mimeType: "video/quicktime",
  });
  expect(harness.written.map((bytes) => bytes.byteLength)).toEqual([
    filePieceMaxBytes,
    filePieceMaxBytes,
    filePieceMaxBytes,
    filePieceMaxBytes,
    3,
  ]);
});
