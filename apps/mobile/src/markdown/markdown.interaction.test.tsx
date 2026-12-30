// @vitest-environment happy-dom

import { decisionForTest } from "@opensteer/client/test-support";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
const haptics = vi.hoisted(() => ({ selectionAsync: vi.fn(async () => undefined) }));
const env = vi.hoisted(() => ({
  menuShow: vi.fn(),
  os: "ios" as "ios" | "android",
}));
// A stack the screens push onto, drawn below as the destination a person would see.
const stack = vi.hoisted(() => ({
  routes: [] as { name: string; params: Record<string, unknown> }[],
  listener: () => undefined as void,
}));
const mobile = vi.hoisted(() => ({ current: null as unknown }));

vi.mock("react-native", () => {
  const style = (value: unknown): string => JSON.stringify(value ?? null);
  return {
    Alert: { alert: vi.fn() },
    Image: { resolveAssetSource: (asset: unknown) => ({ uri: `asset://${String(asset)}` }) },
    Linking: linking,
    Platform: {
      get OS() {
        return env.os;
      },
      Version: "27.0",
      select: (map: Record<string, unknown>) => map[env.os] ?? map["default"],
    },
    Pressable: (props: {
      accessibilityHint?: string;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      children?: ReactNode;
      disabled?: boolean;
      onPress?: () => void;
    }) => (
      <span
        aria-disabled={props.disabled === true || undefined}
        aria-label={props.accessibilityLabel}
        data-hint={props.accessibilityHint}
        data-role={props.accessibilityRole}
        onClick={props.disabled ? undefined : props.onPress}
      >
        {props.children}
      </span>
    ),
    ScrollView: ({ children }: { children?: ReactNode }) => <div data-scroll>{children}</div>,
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    Text: (props: {
      accessibilityRole?: string;
      children?: ReactNode;
      onPress?: () => void;
      selectable?: boolean;
      selectionColor?: string;
      style?: unknown;
    }) => (
      <span
        data-role={props.accessibilityRole}
        data-selectable={props.selectable === true || undefined}
        data-selection-color={props.selectionColor}
        data-style={style(props.style)}
        onClick={props.onPress}
      >
        {props.children}
      </span>
    ),
    View: (props: { children?: ReactNode; style?: unknown }) => (
      <div data-style={style(props.style)}>{props.children}</div>
    ),
    useWindowDimensions: () => ({ fontScale: 1, height: 800, scale: 3, width: 400 }),
  };
});
vi.mock("react-native-enriched-markdown", async () => {
  const { MockEnrichedMarkdownText } = await import("../../test-support/enriched-markdown-mock.js");
  return { EnrichedMarkdownText: MockEnrichedMarkdownText };
});
vi.mock("@expo/ui/community/menu", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    MenuView: forwardRef(function MockMenuView(
      props: {
        readonly actions?: readonly { readonly id: string; readonly title: string }[];
        readonly onPressAction?: (event: { nativeEvent: { event: string } }) => void;
      },
      ref,
    ) {
      useImperativeHandle(ref, () => ({ show: env.menuShow }));
      return (
        <div data-android-menu="true">
          {props.actions?.map((action) => (
            <button
              key={action.id}
              data-action-id={action.id}
              onClick={() => props.onPressAction?.({ nativeEvent: { event: action.id } })}
              type="button"
            >
              {action.title}
            </button>
          ))}
        </div>
      );
    }),
  };
});
vi.mock("@react-navigation/native", () => {
  const go = (name: string, params: Record<string, unknown>) => {
    stack.routes.push({ name, params });
    stack.listener();
  };
  return {
    StackActions: {
      push: (name: string, params: Record<string, unknown>) => ({ name, params, type: "PUSH" }),
    },
    useNavigation: () => ({
      dispatch: (action: { name: string; params: Record<string, unknown> }) =>
        go(action.name, action.params),
      getState: () => ({
        index: stack.routes.length - 1,
        routes: stack.routes.map((route, index) => ({ ...route, key: String(index) })),
      }),
      goBack: () => stack.routes.pop(),
      navigate: go,
    }),
  };
});
vi.mock("expo-haptics", () => haptics);
vi.mock("../ui/mobile-client-context.js", () => ({ useMobileClient: () => mobile.current }));
vi.mock("../ui/copy-mark.js", () => ({
  CopyMark: (props: { accessibilityLabel: string; text: string }) => (
    <button aria-label={props.accessibilityLabel} data-copies={props.text} />
  ),
}));
vi.mock("../ui/primitives.js", () => ({
  monoFontFamily: "Menlo",
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
const webView = vi.hoisted(() =>
  vi.fn(
    (_view: {
      javaScriptEnabled: boolean;
      ref: { current: { injectJavaScript: (script: string) => void } | null };
      onLoad: () => void;
      onMessage: (event: { nativeEvent: { data: string } }) => void;
      source: { html?: string };
      onShouldStartLoadWithRequest: (input: { url: string }) => boolean;
    }) => null,
  ),
);
vi.mock("react-native-webview", () => ({ WebView: webView }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));

import { TranscriptImageContext, TranscriptRunContext } from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, RequestIdSchema, tabReferenceHref } from "@opensteer/core";
import { color } from "../theme.js";
import { ConversationLinksContext } from "../thread/link-context.js";
import { CodeLines, Markdown, PlainProse } from "./markdown.js";
import { ReferenceVisibility, useReferenceNavigation } from "./reference-context.js";
import { PersonalReferenceProvider } from "./reference-navigation.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
  haptics.selectionAsync.mockClear();
  env.menuShow.mockClear();
  env.os = "ios";
  stack.routes = [];
});

function draw(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

const bold = (container: HTMLElement): readonly string[] =>
  [...container.querySelectorAll("strong")].map((node) => node.textContent ?? "");

describe("Markdown on a phone", () => {
  it("reads inline text via EnrichedMarkdownText, keeping escapes and entities intact", () => {
    const words = draw(
      <Markdown
        text={
          "see my_file_name.txt, 2 * 3 * 4, and \\*\\*escaped\\*\\* &amp; **[a](https://a.co)**"
        }
      />,
    );
    expect(words.textContent).toBe("see my_file_name.txt, 2 * 3 * 4, and **escaped** & a");
    expect(bold(words)).toEqual(["a"]);
  });

  it("enables native streaming mode and hides incomplete link tails while a reply streams", () => {
    const words = draw(<Markdown streaming text={"Done.\n\nSee [the report](opensteer:thr_123"} />);
    const root = words.querySelector<HTMLElement>("[data-enriched-markdown]");
    expect(root?.dataset["streaming"]).toBe("true");
    expect(root?.dataset["streamingConfig"]).toBeTruthy();
    expect(root?.dataset["markdown"]).not.toContain("opensteer:thr_123");

    const settled = draw(<Markdown text="Done." />);
    expect(
      settled.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset["streaming"],
    ).toBe("false");
  });

  it("keeps a heading distinct from the body written straight under it", () => {
    const words = draw(<Markdown text={"# Result\nIt passed."} />);
    expect(words.querySelector('[data-role="header"]')?.textContent).toBe("Result");
    expect(words.textContent).toBe("ResultIt passed.");
  });

  it("numbers a list from where its author started it, and nests one in another", () => {
    const words = draw(<Markdown text={"3. Third\n   - inner\n4. Fourth"} />);
    expect(words.textContent).toBe("3.Third•inner4.Fourth");
  });

  it("passes hardSoftBreaks for a person's own profile and not for an assistant's", () => {
    const person = draw(<Markdown profile="person" text={"line one\nline two"} />);
    const assistant = draw(<Markdown text={"line one\nline two"} />);
    expect(
      person.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset["hardSoftBreaks"],
    ).toBe("true");
    expect(
      assistant.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset["hardSoftBreaks"],
    ).toBe("false");
  });

  it("renders task list markers and strikethrough via GitHub flavor", () => {
    const words = draw(<Markdown text={"- [x] done\n- [ ] open\n\n~~gone~~"} />);
    expect(words.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset["flavor"]).toBe(
      "github",
    );
    expect(words.textContent).toContain("[x]done");
    expect(words.textContent).toContain("[ ]open");
    expect(words.querySelector("del")?.textContent).toBe("gone");
  });

  it("reads a table's cells", () => {
    const words = draw(<Markdown text={"| a | b |\n|---|---|\n| **1** |"} />);
    expect(words.textContent).toBe("ab1");
    expect(bold(words)).toEqual(["1"]);
  });

  const nativeCode = (container: HTMLElement): HTMLElement | null =>
    container.querySelector<HTMLElement>("[data-native-code]");
  const labels = (container: HTMLElement): readonly (string | null)[] =>
    [...container.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

  it.each(["reading", "trace"] as const)(
    "leaves code to the native block in %s, with its wrap toggle, menu and the product's colours",
    (look) => {
      const words = draw(
        <Markdown look={look} text={"```ts\nconst a = 1;\n```\n\n```\nls\n```"} />,
      );
      const blocks = [...words.querySelectorAll<HTMLElement>("[data-native-code]")];
      expect(blocks.map((block) => block.dataset["language"])).toEqual(["ts", ""]);
      expect(blocks.map((block) => block.querySelector("pre")?.textContent)).toEqual([
        "const a = 1;",
        "ls",
      ]);
      expect(labels(words)).toEqual(["Wrap lines", "Copy", "Wrap lines", "Copy"]);
      expect(blocks[0]?.dataset["menu"]).toBe("true");
      expect(blocks[0]?.dataset["background"]).toBe(color.surfaceElevated);
      // Nothing of the block is drawn here over the native one.
      expect(words.querySelector("[data-scroll]")).toBeNull();
      expect(words.querySelector("[data-copies]")).toBeNull();
    },
  );

  it("answers the native copy with the same tap of the hand as every other copy", () => {
    const words = draw(<Markdown text={"```\nls\n```"} />);
    act(() => words.querySelector<HTMLButtonElement>('[aria-label="Copy"]')?.click());
    expect(haptics.selectionAsync).toHaveBeenCalledOnce();
  });

  it("leaves a bubble's code to its hold: no block menu and no toggle that would resize it", () => {
    const words = draw(<Markdown look="bubble" profile="person" text={"```\nls\n```"} />);
    expect(nativeCode(words)?.dataset["menu"]).toBe("false");
    expect(labels(words)).toEqual(["Copy"]);
  });

  it("keeps a fence that has not closed yet readable while it streams, and copies it once whole", () => {
    const open = draw(<Markdown streaming text={"```ts\nconst a = 1;"} />);
    expect(nativeCode(open)?.querySelector("pre")?.textContent).toBe("const a = 1;");
    const copy = (container: HTMLElement) =>
      container.querySelector<HTMLButtonElement>('[aria-label="Copy"]');
    expect(copy(open)?.disabled).toBe(true);
    const closed = draw(<Markdown streaming text={"```ts\nconst a = 1;\n```"} />);
    expect(copy(closed)?.disabled).toBe(false);
  });

  it("treats a legacy draft like any other code block", () => {
    const words = draw(<Markdown text={"```draft\nHeads up.\n```"} />);
    expect(nativeCode(words)).not.toBeNull();
    expect(labels(words)).toContain("Copy");
  });

  it("offers no copy of an excerpt's blocks, which the native header cannot be without", () => {
    const words = draw(
      <Markdown excerpt text={"```draft\nHeads up.\n```\n\n```ts\nconst a = 1;\n```"} />,
    );
    expect(nativeCode(words)).toBeNull();
    expect(words.querySelector("button")).toBeNull();
    // The code is still code, in its own sideways scroller.
    expect(words.querySelectorAll("[data-scroll]")[1]?.textContent).toBe("const a = 1;");
    expect(words.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset["blockMenu"]).toBe(
      "false",
    );
  });

  it("lets a task's and trace's words be selected natively in place, and leaves a bubble's to its hold", () => {
    const reading = draw(<Markdown text="Words" />).querySelector<HTMLElement>(
      "[data-enriched-markdown]",
    );
    expect(reading?.dataset["selectable"]).toBe("true");
    expect(reading?.dataset["selectionColor"]).toBe(color.selectionHighlight);

    const trace = draw(<Markdown look="trace" text="Thinking" />).querySelector<HTMLElement>(
      "[data-enriched-markdown]",
    );
    expect(trace?.dataset["selectable"]).toBe("true");
    expect(trace?.dataset["paragraphColor"]).toBe(color.textSoft);
    expect(trace?.dataset["paragraphSize"]).toBe("14");

    const bubble = draw(<Markdown look="bubble" text="Words" />).querySelector<HTMLElement>(
      "[data-enriched-markdown]",
    );
    expect(bubble?.dataset["selectable"]).toBeUndefined();
  });

  it("wires Android selection handle color and lazy link long-press MenuView, while iOS uses native linkContextMenuItems", () => {
    const actFn = vi.fn();
    const linksValue = {
      act: actFn,
      menu: () => [
        { group: 0, id: "open", image: "arrow.up.right", title: "Open" },
        { group: 0, id: "copy", image: "doc.on.doc", title: "Copy link" },
      ],
      open: vi.fn(),
    };

    // iOS attaches per-link native UIMenu actions without mounting Android MenuView.
    const iosView = draw(
      <ConversationLinksContext.Provider value={linksValue}>
        <Markdown text="See [docs](https://a.co/x)." />
      </ConversationLinksContext.Provider>,
    );
    const iosLink = iosView.querySelector<HTMLElement>('[data-role="link"]');
    expect(iosLink?.dataset["menu"]).toBe("Open,Copy link");
    expect(iosView.querySelector("[data-android-menu]")).toBeNull();

    // Android passes selectionHandleColor and lazily opens MenuView on long press.
    env.os = "android";
    const androidView = draw(
      <ConversationLinksContext.Provider value={linksValue}>
        <Markdown text="See [docs](https://a.co/x)." />
      </ConversationLinksContext.Provider>,
    );
    expect(
      androidView.querySelector<HTMLElement>("[data-enriched-markdown]")?.dataset[
        "selectionHandleColor"
      ],
    ).toBe(color.selectionHandle);
    expect(androidView.querySelector("[data-android-menu]")).toBeNull();

    const androidLink = androidView.querySelector<HTMLElement>('[data-role="link"]')!;
    act(() => {
      androidLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(env.menuShow).toHaveBeenCalledTimes(1);
    const copyButton = androidView.querySelector<HTMLButtonElement>('[data-action-id="copy"]');
    expect(copyButton).not.toBeNull();
    act(() => copyButton?.click());
    expect(actFn).toHaveBeenCalledWith({ href: "https://a.co/x", label: "docs" }, "copy");
  });

  it("renders PlainProse default tone and CodeLines as selectable, leaving reply bubbles non-selectable", () => {
    const prose = draw(<PlainProse text="Plain task words" />);
    expect(prose.querySelector("[data-selectable]")?.textContent).toBe("Plain task words");

    const reply = draw(<PlainProse text="Bubble words" tone="reply" />);
    expect(reply.querySelector("[data-selectable]")).toBeNull();
    expect(reply.textContent).toBe("Bubble words");

    const code = draw(<CodeLines text="echo hi" />);
    expect(code.querySelector("[data-scroll] [data-selectable]")?.textContent).toBe("echo hi");
    const held = draw(<CodeLines selectable={false} text="echo hi" />);
    expect(held.querySelector("[data-selectable]")).toBeNull();
    expect(held.querySelector("[data-scroll]")?.textContent).toBe("echo hi");
  });
});

describe("Links an agent wrote, on a phone", () => {
  const linkIn = (container: HTMLElement): HTMLElement | null =>
    container.querySelector('[data-role="link"]');

  it("opens a web link, and a bare address the author did not wrap", () => {
    const words = draw(<Markdown text="[docs](https://a.co/x) and https://b.co/y." />);
    act(() => linkIn(words)?.click());
    expect(linking.openURL).toHaveBeenCalledWith("https://a.co/x");
    expect(words.querySelectorAll('[data-role="link"]')).toHaveLength(2);
    expect(words.textContent).toBe("docs and https://b.co/y.");
  });

  it("opens a link written by reference and waits before loading an external image", () => {
    const words = draw(
      <TranscriptImageContext
        value={{ client: new MockHostClient({ latencyMs: 0 }), threadId: null }}
      >
        <Markdown
          text={"[docs][ref] ![a chart][img]\n\n[ref]: https://a.co/x\n[img]: https://a.co/c.png"}
        />
      </TranscriptImageContext>,
    );
    act(() => linkIn(words)?.click());
    expect(linking.openURL).toHaveBeenCalledWith("https://a.co/x");
    expect(words.textContent?.replace(/[\u2060\u200b]/gu, "")).toContain("Load a chart from a.co");
  });

  it.each([
    ["a local file", "/Users/person/Downloads/report.pdf"],
    ["a script", "javascript:alert(1)"],
    ["a URL carrying credentials", "https://reader:secret@example.test/private"],
  ])("keeps the words of %s and never opens it", (_name, href) => {
    const words = draw(<Markdown text={`[the words](${href})`} />);
    expect(linkIn(words)).toBeNull();
    expect(words.textContent).toBe("the words");
  });

  it("asks before loading a remote image named by an agent", () => {
    const words = draw(
      <TranscriptImageContext
        value={{ client: new MockHostClient({ latencyMs: 0 }), threadId: null }}
      >
        <Markdown text="![a chart](https://a.co/chart.png)" />
      </TranscriptImageContext>,
    );
    expect(words.querySelector("img")).toBeNull();
    expect(words.textContent?.replace(/[\u2060\u200b]/gu, "")).toBe("Load a chart from a.co");
  });
});

/**
 * The phone's one attached Deployment, which a person can change at any time:
 * opening another Deployment is what a tap on an older Deployment's words asks for.
 */
function selection(deploymentId: string, hostClient: HostClient) {
  const listeners = new Set<() => void>();
  let state = { selection: { deploymentId, hostClient } };
  const select = (id: string, client: HostClient) => {
    state = { selection: { deploymentId: id, hostClient: client } };
    listeners.forEach((listener) => listener());
  };
  const client = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openDeployment: vi.fn(async (_id: string): Promise<void> => undefined),
    select,
  };
  mobile.current = client;
  return client;
}

/** What the person sees after a tap: the screen a link opened, with what it was opened for. */
function Destination(): ReactNode {
  const [, redraw] = useState(0);
  stack.listener = () => redraw((count) => count + 1);
  const top = stack.routes.at(-1);
  return top ? (
    <output>{`${top.name} ${JSON.stringify(top.params)}`}</output>
  ) : (
    <output>nothing opened</output>
  );
}

const chip = (container: HTMLElement, words: string): HTMLElement => {
  const found = [...container.querySelectorAll<HTMLElement>('[data-role="link"]')].find((node) =>
    node.getAttribute("aria-label")?.startsWith(words),
  );
  if (!found) throw new Error(`No chip reads "${words}".`);
  return found;
};
const shown = (container: HTMLElement) => container.querySelector("output")?.textContent ?? "";
/** Waits, inside React's act, for what a look-up or an open changes on screen. */
const until = (check: () => void) => act(() => vi.waitFor(check, { timeout: 2_000 }));

describe("References on a phone", () => {
  const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
  const launch = RequestIdSchema.parse("req_0192f4a1-1111-4000-8000-000000000001");
  const launchThread = "thr_00000000-0000-4000-8000-000000000003";
  const storage = "thr_00000000-0000-4000-8000-000000000002";
  const gone = "thr_00000000-0000-4000-8000-0000000000ff";
  const words = [
    `Approve [the launch email](opensteer:${launch}) for [old task](opensteer:${gone}),`,
    `see [storage](opensteer:${storage}) and [notes](/Users/me/Opensteer/notes.md:42).`,
  ].join(" ");

  async function host(input: { readonly failFirst?: boolean } = {}): Promise<MockHostClient> {
    const client = new MockHostClient({
      latencyMs: 0,
      ...(input.failFirst ? { referenceResolveFailureId: launch } : {}),
    });
    await client.load();
    // Settled, the Request is no longer held: only the Host knows where it lives.
    await client.dispatch({
      idempotencyKey: "settle-launch",
      ...decisionForTest((await client.readRequest(launchThread, launch))!),
      response: { kind: "choice", optionId: "approve" },
      type: "request.respond",
    });
    return client;
  }

  it("keeps a restored screen mounted when the Host attaches and detaches", () => {
    const owner = new MockHostClient({ latencyMs: 0 });
    selection(deploymentId, owner);
    function Screen() {
      const reference = useReferenceNavigation();
      return <output>{reference?.context.deploymentId ?? "waiting"}</output>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    const render = (client: HostClient | null) =>
      act(() =>
        root.render(
          <PersonalReferenceProvider client={client} deploymentId={deploymentId} threadId={null}>
            <Screen />
          </PersonalReferenceProvider>,
        ),
      );
    render(null);
    const screen = container.firstChild;
    expect(shown(container)).toBe("waiting");
    render(owner);
    expect(container.firstChild).toBe(screen);
    expect(shown(container)).toBe(deploymentId);
    render(null);
    expect(container.firstChild).toBe(screen);
    expect(shown(container)).toBe("waiting");
  });

  it("opens what a link names at its parent, retries a failed look-up, and dims what is gone", async () => {
    const owner = await host({ failFirst: true });
    selection(deploymentId, owner);
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={null}>
        <Markdown text={words} />
        <Destination />
      </PersonalReferenceProvider>,
    );
    // Held words show their current title and native pill styling on the first frame.
    const storageChip = chip(container, "Review storage integration");
    expect(storageChip.dataset["pill"]).toBe("true");
    expect(storageChip.dataset["pillColor"]).toBe(color.text);
    expect(storageChip.dataset["pillIcon"]).toBeTruthy();

    // The first look-up failed: both chips keep their words and stay tappable.
    await until(() => expect(owner.references.read(launch).state).toBe("failed"));
    expect(chip(container, "old task").dataset["pillColor"]).toBe(color.text);

    // Asked again, the Host says one is gone: it dims and opens nothing.
    await act(async () => chip(container, "old task").click());
    await until(() => expect(chip(container, "old task").dataset["pillColor"]).toBe(color.muted));
    act(() => chip(container, "old task").click());
    expect(shown(container)).toBe("nothing opened");

    // The other was only out of reach: a tap finds where it lives now.
    await act(async () => chip(container, "the launch email").click());
    await until(() =>
      expect(shown(container)).toBe(
        `RequestSheet ${JSON.stringify({ deploymentId, opened: "reference", requestId: launch, threadId: launchThread })}`,
      ),
    );

    await act(async () => chip(container, "notes.md:42").click());
    await until(() =>
      expect(shown(container)).toBe(
        `FileViewer ${JSON.stringify({ deploymentId, threadId: null, source: { kind: "path", path: "/Users/me/Opensteer/notes.md" }, line: 42 })}`,
      ),
    );
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("opens a recording in the task that linked it", async () => {
    const owner = await host();
    selection(deploymentId, owner);
    const path = "/home/agent/reading/summary.mp3";
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={storage}>
        <Markdown text={`[Summary](${path})`} />
        <Destination />
      </PersonalReferenceProvider>,
    );
    await act(async () => chip(container, "summary.mp3").click());
    await until(() =>
      expect(shown(container)).toBe(
        `FileViewer ${JSON.stringify({ deploymentId, threadId: storage, source: { kind: "path", path } })}`,
      ),
    );
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("keeps commands as inline code and shows the whole written text on spaced file chips", async () => {
    const owner = await host();
    selection(deploymentId, owner);
    const reply = [
      "Run `git diff src/main.ts`, `git diff -- src/main.ts`, `node server.js`, `cat README.md`, `npm test src/foo.test.ts`, and `./scripts/run.sh out.txt`.",
      'Open `Week 3/summary.mp3`, "my draft.pdf", `/Users/me/My Notes/draft.md:12`, [the weekly notes](Week%204/notes.md), [corrected caption](Week%204/notes.md), /home/opensteer/packing.html, and [Summary](/home/agent/reading/summary.mp3).',
    ].join("\n\n");
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={storage}>
        <Markdown text={reply} />
        <Destination />
      </PersonalReferenceProvider>,
    );

    const codes = [...container.querySelectorAll("code")].map((node) => node.textContent);
    const labels = [...container.querySelectorAll<HTMLElement>('[data-role="link"]')].map((node) =>
      node.getAttribute("aria-label"),
    );
    expect({ codes, labels }).toEqual({
      codes: [
        "git diff src/main.ts",
        "git diff -- src/main.ts",
        "node server.js",
        "cat README.md",
        "npm test src/foo.test.ts",
        "./scripts/run.sh out.txt",
      ],
      labels: [
        "Week 3/summary.mp3",
        "my draft.pdf",
        "/Users/me/My Notes/draft.md:12",
        "the weekly notes",
        "corrected caption",
        "packing.html",
        "summary.mp3",
      ],
    });
    expect(chip(container, "corrected caption").dataset["pill"]).toBe("true");
    expect(chip(container, "corrected caption").dataset["pillIcon"]).toBeTruthy();

    await act(async () => chip(container, "Week 3/summary.mp3").click());
    await until(() =>
      expect(shown(container)).toBe(
        `FileViewer ${JSON.stringify({ deploymentId, threadId: storage, source: { kind: "path", path: "Week 3/summary.mp3" } })}`,
      ),
    );
    expect(linking.openURL).not.toHaveBeenCalled();
  });

  it("opens a tab a link names only while the person's list has it", async () => {
    const owner = await host();
    selection(deploymentId, owner);
    const tab = [...owner.getSnapshot().tabs.rows.values()].find(
      (row) => row.title === "Coffee shortlist",
    )!;
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={null}>
        <Markdown text={`See [the cafes](${tabReferenceHref(tab.tabId)}).`} />
        <Destination />
      </PersonalReferenceProvider>,
    );
    // Listed, it reads as the tab is titled and opens exactly that tab.
    await act(async () => chip(container, "Coffee shortlist").click());
    await until(() =>
      expect(shown(container)).toBe(
        `WorkspaceBrowser ${JSON.stringify({ deploymentId, tabId: tab.tabId })}`,
      ),
    );
    stack.routes = [];
    // Closed, the complete list lacks it: the chip dims and opens nothing, never reopening it.
    await act(async () => owner.closeTabs([tab.tabId]));
    await until(() => expect(chip(container, "the cafes").dataset["pillColor"]).toBe(color.muted));
    await act(async () => chip(container, "the cafes").click());
    expect(stack.routes).toEqual([]);
  });

  it("pushes the page of a device a link names", async () => {
    const owner = await host();
    selection(deploymentId, owner);
    const machine = owner.getSnapshot().machines[0]!;
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={null}>
        <Markdown text={`Ask [it](opensteer:${machine.id}) first.`} />
        <Destination />
      </PersonalReferenceProvider>,
    );
    await act(async () => chip(container, machine.name).click());
    await until(() =>
      expect(shown(container)).toBe(
        `SettingsDeviceDetail ${JSON.stringify({ deploymentId, machineId: machine.id })}`,
      ),
    );
  });

  it("lets only the Deployment that wrote the words answer for them", async () => {
    const owner = await host();
    const other = new MockHostClient({ latencyMs: 0 });
    const resolveOther = vi.spyOn(other.references, "resolve");
    const phone = selection(deploymentId, owner);
    const container = draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={null}>
        <Markdown text={words} />
        <Destination />
      </PersonalReferenceProvider>,
    );
    // The person moves to another Deployment after the words were drawn.
    act(() => phone.select("dep_00000000-0000-4000-8000-0000000000b0", other));

    // The tap opens the words' own Deployment; choosing a third meanwhile cancels it.
    let opened = () => undefined as void;
    phone.openDeployment.mockImplementationOnce(
      () => new Promise<void>((resolve) => (opened = resolve)),
    );
    act(() => chip(container, "Review storage integration").click());
    expect(phone.openDeployment).toHaveBeenLastCalledWith(deploymentId);
    act(() => phone.select("dep_00000000-0000-4000-8000-0000000000c0", other));
    await act(async () => opened());
    expect(shown(container)).toBe("nothing opened");

    // Opened again with nothing in the way, only the owner supplies the destination.
    phone.openDeployment.mockImplementationOnce(async (id: string) => phone.select(id, owner));
    await act(async () => chip(container, "Review storage integration").click());
    await until(() =>
      expect(shown(container)).toBe(
        `Thread ${JSON.stringify({ deploymentId, threadId: storage })}`,
      ),
    );
    expect(resolveOther).not.toHaveBeenCalled();
  });

  it("defers reference look-ups while ReferenceVisibility is false", async () => {
    const owner = await host();
    selection(deploymentId, owner);
    const resolveSpy = vi.spyOn(owner.references, "resolve");
    draw(
      <PersonalReferenceProvider client={owner} deploymentId={deploymentId} threadId={null}>
        <ReferenceVisibility.Provider value={false}>
          <Markdown text={`Check [the launch email](opensteer:${launch}).`} />
        </ReferenceVisibility.Provider>
      </PersonalReferenceProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(resolveSpy).not.toHaveBeenCalled();
  });
});

it.each(["ios", "android"] as const)("keeps audio controls on %s", async (platform) => {
  env.os = platform;
  const client = new MockHostClient({ latencyMs: 0 });
  const runId = createId("run"),
    threadId = createId("thread");
  const snapshot = { ...client.getSnapshot(), transcriptMediaAvailable: true };
  vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
  const read = vi.spyOn(client.assetUrls, "imageResult").mockImplementation(async () => ({
    status: "ok",
    width: null,
    height: null,
    revision: "r1",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    url: "/media/token/file",
    source: "https://home.invalid/media/token/file",
    mediaType: "audio/mpeg",
  }));
  const container = document.createElement("div");
  const root = createRoot(container);
  webView.mockClear();
  try {
    await act(async () =>
      root.render(
        <TranscriptImageContext value={{ client, threadId }}>
          <TranscriptRunContext value={runId}>
            <Markdown text="![Voice](media/voice.mp3)" />
          </TranscriptRunContext>
        </TranscriptImageContext>,
      ),
    );
    expect(read).toHaveBeenCalledWith(
      snapshot.deploymentId,
      threadId,
      { kind: "path", path: "media/voice.mp3", runId },
      "media",
      expect.anything(),
    );
    const audio = webView.mock.calls[0]![0];
    expect(audio.source.html).toContain("<audio playsinline controls");
    expect(
      audio.onShouldStartLoadWithRequest({ url: "https://home.invalid/media/token/file" }),
    ).toBe(false);
    const injectJavaScript = vi.fn();
    audio.ref.current = { injectJavaScript };
    audio.onMessage({ nativeEvent: { data: JSON.stringify({ time: 152, playing: false }) } });
    audio.onLoad();
    expect(injectJavaScript).toHaveBeenCalledWith(
      expect.stringContaining('"time":152,"playing":false'),
    );
    audio.ref.current = null;
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});
