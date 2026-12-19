// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WebViewProps } from "react-native-webview";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
// Every web view made, with the props it has now: a new one is a reloaded page.
const frames = vi.hoisted(() => [] as { props: WebViewProps }[]);

vi.mock("react-native", () => {
  const View = (props: { children?: ReactNode; style?: unknown }) => (
    <div data-style={JSON.stringify(props.style)}>{props.children}</div>
  );
  return {
    ActivityIndicator: () => <i data-loading />,
    Linking: linking,
    Modal: (props: {
      children?: ReactNode;
      onRequestClose?: () => void;
      transparent?: boolean;
    }) => (
      <section data-modal={props.transparent === true ? "over" : "screen"}>
        {props.children}
        <button aria-label="System back" onClick={props.onRequestClose} />
      </section>
    ),
    Platform: { OS: "ios", Version: "27.0" },
    Pressable: (props: {
      accessibilityLabel?: string;
      children?: ReactNode;
      onPress?: () => void;
    }) => (
      <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
        {props.children}
      </button>
    ),
    ScrollView: View,
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    View,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SafeAreaView: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("react-native-webview", async () => {
  const { useState } = await import("react");
  return {
    WebView: (props: WebViewProps) => {
      const [frame] = useState(() => {
        const made = { props };
        frames.push(made);
        return made;
      });
      frame.props = props;
      return <div aria-label={props.accessibilityLabel ?? undefined} data-web-view />;
    },
  };
});
vi.mock("../ui/address-text.js", () => ({
  AddressSentence: (props: { parts: readonly (string | { address: string })[] }) => (
    <p>{props.parts.map((part) => (typeof part === "string" ? part : part.address)).join("")}</p>
  ),
}));
vi.mock("../ui/primitives.js", () => {
  const Button = (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  );
  return {
    AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    PrimaryButton: Button,
    SecondaryButton: Button,
  };
});
vi.mock("../ui/sheet-bar.js", () => ({
  SheetBar: (props: { onClose: () => void; title: string }) => (
    <header>
      <h1>{props.title}</h1>
      <button aria-label="Close" onClick={props.onClose} />
    </header>
  ),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./transcript-media.js", () => ({
  TranscriptMedia: (props: { title: string }) => <i data-media={props.title} />,
}));
vi.mock("../images/image-actions.js", () => ({
  ImageHold: () => null,
  personalImageSource: vi.fn(),
}));
vi.mock("../platform/attachment-draft-files.js", () => ({ shareChatAttachment: vi.fn() }));
vi.mock("../ui/action-line.js", () => ({ RowSubtitle: () => null }));
vi.mock("../ui/client-feedback.js", () => ({ issueLine: vi.fn(), unreadyIssue: vi.fn() }));

import { MockHostClient } from "@opensteer/client/mock";
import { TranscriptImageContext } from "@opensteer/client/react";
import { createId } from "@opensteer/core";
import type { AssetUrl, FileSource } from "@opensteer/protocol";
import {
  VISUAL_DEFAULT_HEIGHT,
  VISUAL_MAX_FIT_HEIGHT,
  visualMediaType,
} from "@opensteer/shared/transcriptMedia";
import { MessageAttachments, TranscriptHostClientContext } from "../thread/attachment-views.js";
import { TranscriptVisual } from "./transcript-visual.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const threadId = createId("thread");
let client: MockHostClient;
let roots: Root[];
/** What the Host signs its next address with. */
let signed: string;
let reads: number;

beforeEach(() => {
  vi.useFakeTimers();
  client = new MockHostClient({ latencyMs: 0 });
  const snapshot = { ...client.getSnapshot(), transcriptMediaAvailable: true };
  vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
  roots = [];
  frames.length = 0;
  signed = "one";
  reads = 0;
  // The store itself runs: only what the Host answers, and where it is, are stood in for.
  const Store = client.assetUrls.constructor as new (
    read: (input: { readonly assets: readonly unknown[] }) => Promise<{ assets: AssetUrl[] }>,
    route: { readonly origin: () => Promise<string> },
  ) => MockHostClient["assetUrls"];
  Object.defineProperty(client, "assetUrls", {
    value: new Store(
      async ({ assets }) => {
        reads += 1;
        return { assets: assets.map(() => address(signed)) };
      },
      { origin: async () => "https://home.invalid" },
    ),
  });
});
afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
  client.dispose();
  vi.useRealTimers();
});

const address = (token: string): AssetUrl => ({
  status: "ok",
  url: `/media/${token}/file`,
  mediaType: visualMediaType,
  width: null,
  height: null,
  revision: "r1",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});
const at = (token: string) => `https://home.invalid/media/${token}/file`;
const uris = () => frames.map(({ props }) => (props.source as { uri: string }).uri);
const newSource = (): Extract<FileSource, { kind: "attachment" }> => ({
  kind: "attachment",
  attachmentId: createId("attachment"),
});

async function settle(): Promise<void> {
  await act(async () => {
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function show(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <TranscriptImageContext value={{ client, threadId }}>{node}</TranscriptImageContext>,
    ),
  );
  await settle();
  return { container, root };
}

/** The Host signs the same page again, as it does every few minutes. */
async function renew(source: FileSource, token: string) {
  await act(async () => {
    client.assetUrls.seed(
      client.getSnapshot().deploymentId!,
      threadId,
      source,
      "media",
      address(token),
    );
  });
  await settle();
}

const say = (frame: { props: WebViewProps }, value: unknown) =>
  act(() =>
    frame.props.onMessage!({
      nativeEvent: { data: typeof value === "string" ? value : JSON.stringify(value) },
    } as never),
  );
const fire = async (
  frame: { props: WebViewProps },
  event: "onLoadEnd" | "onHttpError" | "onContentProcessDidTerminate",
) => {
  await act(async () => (frame.props[event] as (event: never) => void)({} as never));
  await settle();
};
const press = (container: HTMLElement, name: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.getAttribute("aria-label") === name || item.textContent === name,
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  act(() => button.click());
};
const standing = (container: HTMLElement) =>
  (
    JSON.parse(container.firstElementChild!.firstElementChild!.getAttribute("data-style")!) as {
      height?: number;
    }
  ).height;

describe("A visual in the transcript", () => {
  it("loads isolated, on the conversation's own ground, and goes nowhere else", async () => {
    await show(<TranscriptVisual source={newSource()} title="Report" />);
    const { props } = frames[0]!;
    expect(props).toMatchObject({
      accessibilityLabel: "Report",
      allowFileAccess: false,
      allowFileAccessFromFileURLs: false,
      allowUniversalAccessFromFileURLs: false,
      bounces: false,
      containerStyle: { backgroundColor: "transparent" },
      domStorageEnabled: false,
      incognito: true,
      javaScriptCanOpenWindowsAutomatically: false,
      mediaPlaybackRequiresUserAction: true,
      overScrollMode: "never",
      scrollEnabled: false,
      sharedCookiesEnabled: false,
      source: { uri: at("one") },
      style: { backgroundColor: "transparent" },
      thirdPartyCookiesEnabled: false,
    });
    const allows = (url: string, isTopFrame: boolean) =>
      props.onShouldStartLoadWithRequest!({ url, isTopFrame } as never);
    expect(allows(at("one"), true)).toBe(true);
    expect(allows("about:blank", true)).toBe(true);
    expect(allows("about:srcdoc", false)).toBe(true);
    expect(allows("about:srcdoc", true)).toBe(false);
    expect(allows(at("two"), true)).toBe(false);
    expect(allows("https://other.invalid/", false)).toBe(false);
  });

  it("stands at its page's height, and at once when its row comes back", async () => {
    const source = newSource();
    const first = await show(<TranscriptVisual source={source} title="Report" />);
    expect(standing(first.container)).toBe(VISUAL_DEFAULT_HEIGHT);
    say(frames[0]!, { type: "visual-height", height: 900 });
    expect(standing(first.container)).toBe(900);
    expect(frames[0]!.props.scrollEnabled).toBe(false);
    act(() => first.root.unmount());
    roots.length = 0;

    const second = await show(<TranscriptVisual source={source} title="Report" />);
    expect(standing(second.container)).toBe(900);
    const other = await show(<TranscriptVisual source={newSource()} title="Other" />);
    expect(standing(other.container)).toBe(VISUAL_DEFAULT_HEIGHT);
    // Past the tallest frame the rest is reached by scrolling inside.
    say(frames.at(-1)!, { type: "visual-height", height: VISUAL_MAX_FIT_HEIGHT * 2 });
    expect(standing(other.container)).toBe(VISUAL_MAX_FIT_HEIGHT);
    expect(frames.at(-1)!.props.scrollEnabled).toBe(true);
  });

  it("forgets the height it measured longest ago past two hundred", async () => {
    const source = newSource();
    for (const each of [source, ...Array.from({ length: 200 }, newSource)]) {
      const { root } = await show(<TranscriptVisual source={each} title="Report" />);
      say(frames.at(-1)!, { type: "visual-height", height: 700 });
      act(() => root.unmount());
      roots.length = 0;
    }
    const { container } = await show(<TranscriptVisual source={source} title="Report" />);
    expect(standing(container)).toBe(VISUAL_DEFAULT_HEIGHT);
  });

  it("keeps the page it loaded when its address is signed again or its file goes out of reach", async () => {
    const source = newSource();
    const { container } = await show(<TranscriptVisual source={source} title="Report" />);
    say(frames[0]!, { type: "visual-height", height: 500 });
    await renew(source, "two");
    expect(uris()).toEqual([at("one")]);
    await act(async () =>
      client.assetUrls.seed(client.getSnapshot().deploymentId!, threadId, source, "media", {
        status: "unavailable",
        reason: "missing",
      }),
    );
    await settle();
    expect(uris()).toEqual([at("one")]);
    expect(container.textContent).not.toContain("Reload");
  });

  it("starts again from the latest address when its process dies", async () => {
    const source = newSource();
    await show(<TranscriptVisual source={source} title="Report" />);
    say(frames[0]!, { type: "visual-height", height: 500 });
    await renew(source, "two");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await fire(frames[0]!, "onContentProcessDidTerminate");
    expect(uris()).toEqual([at("one"), at("two")]);
  });

  it("asks once more for a page that never says its height, then offers Reload", async () => {
    const { container } = await show(<TranscriptVisual source={newSource()} title="Report" />);
    signed = "two";
    await fire(frames[0]!, "onLoadEnd");
    expect(uris()).toEqual([at("one")]);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await settle();
    expect(uris().at(-1)).toBe(at("two"));
    expect(container.textContent).not.toContain("Reload");

    await fire(frames.at(-1)!, "onHttpError");
    expect(container.textContent).toContain("Reload Report");
    signed = "three";
    press(container, "Reload Report");
    await settle();
    expect(uris().at(-1)).toBe(at("three"));
    expect(container.textContent).not.toContain("Reload");
  });

  it("counts several errors of one load as one failure", async () => {
    const { container } = await show(<TranscriptVisual source={newSource()} title="Report" />);
    signed = "two";
    const [frame] = frames;
    await act(async () => {
      frame!.props.onHttpError!({} as never);
      frame!.props.onError!({} as never);
    });
    await settle();
    await fire(frame!, "onHttpError");
    expect(reads).toBe(2);
    expect(uris().at(-1)).toBe(at("two"));
    expect(container.textContent).not.toContain("Reload");
  });

  it("leaves a page that said its height alone after it finishes loading", async () => {
    await show(<TranscriptVisual source={newSource()} title="Report" />);
    say(frames[0]!, { type: "visual-height", height: 500 });
    await fire(frames[0]!, "onLoadEnd");
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(reads).toBe(1);
    expect(frames).toHaveLength(1);
  });

  it("shows a link whole and opens it only when the person says so", async () => {
    const { container } = await show(<TranscriptVisual source={newSource()} title="Report" />);
    say(frames[0]!, { type: "visual-link", url: "file:///ignored" });
    say(frames[0]!, "not json");
    say(frames[0]!, {
      type: "visual-link",
      url: "https://example.invalid/report",
      padding: "x".repeat(8192),
    });
    expect(container.querySelector("[data-modal]")).toBeNull();

    const url = "https://example.invalid/report?from=visual";
    say(frames[0]!, { type: "visual-link", url });
    expect(container.querySelector('[data-modal="over"]')?.textContent).toContain(`Open ${url}`);
    press(container, "Dismiss");
    expect(container.querySelector("[data-modal]")).toBeNull();
    expect(linking.openURL).not.toHaveBeenCalled();

    say(frames[0]!, { type: "visual-link", url });
    press(container, "Open");
    expect(linking.openURL).toHaveBeenCalledWith(url);
    expect(container.querySelector("[data-modal]")).toBeNull();
  });

  it("expands to a screen of its own that scrolls, and closes on Close, Back or Escape", async () => {
    const { container } = await show(<TranscriptVisual source={newSource()} title="Report" />);
    say(frames[0]!, { type: "visual-height", height: 500 });
    say(frames[0]!, { type: "visual-escape" });
    for (const close of [
      () => press(container, "Close"),
      () => press(container, "System back"),
      () => say(frames.at(-1)!, { type: "visual-escape" }),
    ]) {
      press(container, "Expand Report");
      await settle();
      const screen = container.querySelector('[data-modal="screen"]');
      expect(screen?.querySelector("h1")?.textContent).toBe("Report");
      expect(frames.at(-1)!.props.scrollEnabled).toBe(true);
      close();
      expect(container.querySelector("[data-modal]")).toBeNull();
    }
    // The one in the conversation was never remade, and kept its own height.
    expect(frames).toHaveLength(4);
    expect(standing(container)).toBe(500);
  });

  it("answers a link in the expanded page there, Back taking back the link first", async () => {
    const { container } = await show(<TranscriptVisual source={newSource()} title="Report" />);
    press(container, "Expand Report");
    await settle();
    say(frames.at(-1)!, { type: "visual-link", url: "https://example.invalid/" });
    const screen = container.querySelector('[data-modal="screen"]')!;
    expect(screen.textContent).toContain("Open https://example.invalid/");
    press(container, "System back");
    expect(screen.textContent).not.toContain("https://example.invalid/");
    expect(container.querySelector('[data-modal="screen"]')).not.toBeNull();
  });
});

describe("A message's files", () => {
  it("draws a visual named by the message, or by its file, and leaves the rest to their own views", async () => {
    const part = (name: string, mediaType: string) => ({
      type: "artifact" as const,
      artifactId: createId("attachment"),
      name,
      mediaType,
      sizeBytes: 12,
    });
    const files = [part("report.html", visualMediaType), part("voice.mp3", "audio/mpeg")];
    const { container } = await show(
      <TranscriptHostClientContext value={client}>
        <MessageAttachments attachments={files} title="  Revenue by region " />
        <MessageAttachments attachments={files.slice(0, 1)} title=" " />
      </TranscriptHostClientContext>,
    );
    expect(frames.map(({ props }) => props.accessibilityLabel)).toEqual([
      "Revenue by region",
      "report.html",
    ]);
    expect(container.querySelector("[data-media]")?.getAttribute("data-media")).toBe("voice.mp3");
    expect(container.textContent).not.toContain("Revenue by region");
  });
});
