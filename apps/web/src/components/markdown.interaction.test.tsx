// @vitest-environment happy-dom

import { act } from "react";
import { createId } from "@opensteer/core";
import { TranscriptImageContext, TranscriptRunContext } from "@opensteer/client/react";
import { MockHostClient } from "@opensteer/client/mock";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { MemoryRouter } from "react-router";
import { WorkspaceProvider } from "./workspace/workspace-context.js";
import type { WorkspaceNavigation } from "./workspace/navigation.js";
import { drawnBlocks, Markdown } from "./markdown.js";
import { highlightedCode } from "./markdown-highlight.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const showLauncher = vi.fn();
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  showLauncher.mockClear();
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "opensteerDesktop");
});

function render(text: string, workspace = true): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const markdown = <Markdown text={text} />;
  act(() =>
    root.render(
      workspace ? (
        <MemoryRouter>
          <WorkspaceProvider
            nav={{ showLauncher } as unknown as WorkspaceNavigation}
            openDrawer={() => undefined}
          >
            {markdown}
          </WorkspaceProvider>
        </MemoryRouter>
      ) : (
        markdown
      ),
    ),
  );
  return container;
}

function anchorFor(container: HTMLElement, label: string): HTMLAnchorElement | null {
  return [...container.querySelectorAll("a")].find((a) => a.textContent === label) ?? null;
}

/** Agent text that may not open anything keeps its words and loses the link. */
const inertLinks = [
  ["the incident's downloaded file", "/Users/person/Downloads/tiger-in-snow.jpg"],
  ["an app route", "/devices"],
  ["a Workspace-relative file", "docs/storage-contract.md"],
  ["a dot-relative file", "./out/report.pdf"],
  ["a file URL", "file:///Users/person/notes.md"],
  ["a fragment", "#contract"],
  ["a script", "javascript:alert(1)"],
  ["a protocol-relative URL", "//cdn.example.test/guide"],
  ["a URL carrying credentials", "https://reader:secret@example.test/private"],
] as const;

describe("Markdown an agent wrote", () => {
  it("draws bold CommonMark refuses, and keeps list text past a blank line out of a code box", () => {
    const list = render("**Note:**next\n\n1. **First**\n\n    Details **bold** here");
    expect(list.querySelector("strong")?.textContent).toBe("Note:");
    expect(list.querySelector("pre")).toBeNull();
    expect(list.textContent).not.toContain("**");
  });

  it("keeps the block being written mounted as it grows, so a selection in it survives", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Markdown streaming text={"Done.\n\nThis is **par"} />));
    const growing = container.querySelectorAll("p")[1];
    expect(growing?.querySelector("strong")?.textContent).toBe("par");
    act(() => root.render(<Markdown streaming text={"Done.\n\nThis is **partial"} />));
    expect(container.querySelectorAll("p")[1]).toBe(growing);
  });

  it("holds back a reference whose address is still arriving, in the block being written only", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const earlier = "Earlier [a draft](opensteer:thr_x";
    act(() =>
      root.render(<Markdown streaming text={`${earlier}\n\nNext [the task](opensteer:thr_`} />),
    );
    // Settled blocks keep exactly what was written; only the growing tail is held back.
    expect(container.textContent).toContain(earlier);
    expect(container.textContent).toContain("Next");
    expect(container.textContent).not.toContain("the task");
  });

  it("highlights each code fence as it closes while the reply keeps streaming", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const first = "```js\nconst first = 1;\n```";
    const second = "```js\nconst second = 2;";
    const draw = (text: string, streaming = true) =>
      act(() => root.render(<Markdown text={text} streaming={streaming} />));
    const copies = () => container.querySelectorAll('[aria-label="Copy code"]');

    draw(`${first}\n\n${second}`);
    expect(container.querySelector("pre code.hljs .hljs-keyword")?.textContent).toBe("const");
    expect(container.querySelectorAll("pre code")[1]?.outerHTML).toBe(
      '<code class="language-js">const second = 2;\n</code>',
    );
    draw(`${first}\n\n${second}\nconst third = 3;`);
    expect(container.querySelectorAll("pre code.hljs")).toHaveLength(1);
    expect(copies()).toHaveLength(1);
    draw(`${first}\n\n${second}\n\`\`\``);
    expect(container.querySelectorAll("pre code.hljs")).toHaveLength(2);
    expect(copies()).toHaveLength(2);

    draw(`${first}\n\n${second}`, false);
    expect(container.querySelectorAll("pre code.hljs")).toHaveLength(2);
    expect(copies()).toHaveLength(2);
  });

  it.each([
    ["an indented delimiter", "```js\nlet n = 2;\n    ```", "\n```"],
    ["a tab before a delimiter", "~~~\nline\n\t~~~", "\n~~~"],
    ["a quoted delimiter", "> ```\n> line\n>     ```", "\n> ```"],
    ["a quote prefix", "> ```js\n> let n = 2;\n> ", "```"],
    ["part of a nested quote prefix", "> > ```js\n> > let n = 2;\n>", " > ```"],
    ["part of a compact quote prefix", ">>~~~\r\n>>line\r\n>", ">~~~"],
  ])("waits for the closing fence before offering Copy after %s", (_name, start, closer) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    const draw = (text: string) => act(() => root.render(<Markdown streaming text={text} />));
    draw(start);
    const code = container.querySelector("pre")?.textContent;
    expect(code).toBeTruthy();
    expect(container.querySelector('[aria-label="Copy code"]')).toBeNull();
    draw(start + closer);
    expect(container.querySelector("pre")?.textContent).toBe(code);
    expect(container.querySelector('[aria-label="Copy code"]')).not.toBeNull();
    draw(start + closer + "  \n>");
    expect(container.querySelector('[aria-label="Copy code"]')).not.toBeNull();
  });

  it("reads a person's words as typed: no single-tilde strike, raw HTML stays text", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(<Markdown profile="person" text={"~maybe~ <b>bold</b>\n- **one**\n- two"} />),
    );
    expect(container.querySelector(".md-prose--person")).not.toBeNull();
    expect(container.querySelector("del")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("~maybe~ <b>bold</b>");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("strong")?.textContent).toBe("one");
  });
});

describe("Markdown drawn again", () => {
  function mount(markup: React.ReactNode) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(markup));
    return {
      container,
      draw: (next: React.ReactNode) => act(() => root.render(next)),
      unmount: () => {
        roots.splice(roots.indexOf(root), 1);
        act(() => root.unmount());
      },
    };
  }

  it("parses a finished reply once, however often it is mounted", () => {
    const text =
      "# Mounted again\n\nFirst **finding**.\n\n- one\n- two\n\n```js\nconst again = 1;\n```";
    const parsed = vi.spyOn(drawnBlocks, "set");
    const first = mount(<Markdown text={text} />);
    const html = first.container.innerHTML;
    first.unmount();
    // Its heading, its words with their list, and its code.
    expect(parsed).toHaveBeenCalledTimes(3);
    const again = mount(<Markdown text={text} />);
    expect(parsed).toHaveBeenCalledTimes(3);
    expect(again.container.innerHTML).toBe(html);
    // How a block is drawn is part of what it is: a person's words, or an excerpt, are not an agent's.
    mount(<Markdown excerpt text={text} />);
    expect(parsed).toHaveBeenCalledTimes(6);
  });

  it("keeps a streaming reply's finished blocks, never the block still being written", () => {
    const parsed = vi.spyOn(drawnBlocks, "set");
    const kept = () => parsed.mock.calls.map(([key]) => key.split("\u0000")[1]);
    const reply = mount(
      <Markdown streaming text={"Streamed one.\n\nStreamed two.\n\nStreamed thr"} />,
    );
    expect(kept()).toEqual(["Streamed one.\n\n", "Streamed two.\n\n"]);
    reply.draw(<Markdown streaming text={"Streamed one.\n\nStreamed two.\n\nStreamed three"} />);
    expect(kept()).toHaveLength(2);
    reply.draw(<Markdown text={"Streamed one.\n\nStreamed two.\n\nStreamed three."} />);
    expect(kept()).toEqual(["Streamed one.\n\n", "Streamed two.\n\n", "Streamed three."]);
    expect(reply.container.textContent).toBe("Streamed one.Streamed two.Streamed three.");
  });

  it("highlights the same finished code once for every reply that shows it", () => {
    const highlighted = vi.spyOn(highlightedCode, "set");
    const code = "```ts\nconst shared = 'highlighted once';\n```";
    mount(<Markdown text={`One reply.\n\n${code}`} />);
    expect(highlighted).toHaveBeenCalledTimes(1);
    const other = mount(<Markdown streaming text={`Another reply.\n\n${code}\n\nStill wri`} />);
    other.draw(<Markdown streaming text={`Another reply.\n\n${code}\n\nStill writing`} />);
    expect(highlighted).toHaveBeenCalledTimes(1);
    expect(other.container.querySelector("code.hljs .hljs-keyword")?.textContent).toBe("const");
  });
});

describe("Copying from a block in a reading column", () => {
  const codeBlock = "```ts\nconst a = 1;\n```";

  function press(container: HTMLElement, label: string): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(button).not.toBeNull();
    return button!;
  }

  it("copies a block's own words, without the newline its element ends with", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const container = render(codeBlock);
    await act(async () => press(container, "Copy code").click());
    expect(writeText).toHaveBeenCalledWith("const a = 1;");
    expect(press(container, "Copy code").hasAttribute("data-done")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("still copies where a Host over plain HTTP has no clipboard API", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    let copied = "";
    Object.assign(document, {
      execCommand: vi.fn(() => {
        copied = document.querySelector("textarea")?.value ?? "";
        return true;
      }),
    });
    const container = render(codeBlock);
    await act(async () => press(container, "Copy code").click());
    expect(copied).toBe("const a = 1;");
    expect(document.querySelector("textarea")).toBeNull();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "execCommand");
  });

  it("keeps a copy mark on code held in words, and leaves a bubble's own to its bubble", () => {
    const list = render("1. Step\n   ```bash\n   pnpm dev\n   ```");
    expect(list.querySelector('button[aria-label="Copy code"]')).not.toBeNull();

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(<Markdown bare text={"```bash\npnpm dev\n```"} />));
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });

  it("supports copying a legacy draft like any other code block", () => {
    const container = render("```draft\nHeads up: staging is back.\n```");
    expect(container.querySelector(".md-block")?.textContent).toContain("Heads up");
    expect(container.querySelector('button[aria-label="Copy code"]')).not.toBeNull();
  });
});

describe("Markdown links written by an agent, in a browser", () => {
  it.each(inertLinks)("shows %s as text, never as a link", (_name, href) => {
    const container = render(`Saved it: [the label](${href}).`);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("Saved it: the label.");
  });

  it.each(["https://example.test/guide", "http://example.test/mirror", "mailto:a@example.test"])(
    "renders %s as a real link",
    (href) => {
      const anchor = anchorFor(render(`See [the guide](${href}).`), "the guide");
      expect(anchor?.getAttribute("href")).toBe(href);
      expect(anchor?.target).toBe("_blank");
      expect(anchor?.rel).toBe("noreferrer");
    },
  );

  it.each(["https://example.test/guide", "http://localhost:3000/", "http://192.168.1.5/"])(
    "opens %s through the workspace start page",
    (href) => {
      const anchor = anchorFor(render(`[guide](${href})`), "guide")!;
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      act(() => {
        anchor.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(showLauncher).toHaveBeenCalledExactlyOnceWith({ address: href });
    },
  );

  it.each([
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
    { button: 2 },
  ])("leaves browser gestures alone: %j", (gesture) => {
    const anchor = anchorFor(render("[guide](https://example.test/guide)"), "guide")!;
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...gesture });
    let intercepted = false;
    // Observe after React, then stop happy-dom from fetching a device page.
    const observe = (click: Event) => {
      intercepted = click.defaultPrevented;
      click.preventDefault();
    };
    document.addEventListener("click", observe, { once: true });
    act(() => {
      anchor.dispatchEvent(event);
    });
    expect(intercepted).toBe(false);
    expect(showLauncher).not.toHaveBeenCalled();
  });

  it("shows web links as words without a workspace", () => {
    const container = render(
      "[https](https://example.test/) [http](http://localhost:3000/) www.example.test",
      false,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("https http www.example.test");
    expect(showLauncher).not.toHaveBeenCalled();
  });

  it("applies the same rule to autolinks and same-block references", () => {
    const container = render(
      "Status at www.example.test and https://example.test/bare.\n" +
        "Notes in [the draft][draft].\n\n" +
        "[draft]: /Users/person/draft.md",
    );
    expect(anchorFor(container, "www.example.test")?.target).toBe("_blank");
    expect(anchorFor(container, "https://example.test/bare")?.target).toBe("_blank");
    expect(anchorFor(container, "the draft")).toBeNull();
  });

  it("never loads an image an agent names, and keeps its words", () => {
    const container = render(
      "![Mount sequence](/Users/person/Workspaces/main/mount-sequence.png)\n\n" +
        "![](https://images.example.test/tracker.png)\n\n" +
        "![](file:///Users/person/Downloads/report.png)\n\n" +
        "[![Grant flow](https://images.example.test/grant-flow.png)](https://example.test/grants)",
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Mount sequence");
    expect(container.textContent).toContain("https://images.example.test/tracker.png");
    expect(anchorFor(container, "https://images.example.test/tracker.png")).toBeNull();
    expect(container.textContent).toContain("file:///Users/person/Downloads/report.png");
    expect(container.querySelectorAll("a a")).toHaveLength(0);
    expect(anchorFor(container, "Grant flow")?.getAttribute("href")).toBe(
      "https://example.test/grants",
    );
  });
});

describe("Markdown links written by an agent, on desktop", () => {
  function desktop() {
    const openExternalUrl = vi.fn(async () => ({ opened: true as const }));
    Object.assign(window, {
      opensteerDesktop: { openExternalUrl } as unknown as OpensteerDesktopBridge,
    });
    return openExternalUrl;
  }

  it.each([
    "https://example.test/guide",
    "http://localhost:3000/",
    "http://127.0.0.1:12345/connect/chrome#invitation",
  ])("opens %s in Opensteer for plain and modified clicks", (href) => {
    const openExternalUrl = desktop();
    const anchor = anchorFor(render(`[guide](${href})`), "guide")!;
    expect(anchor?.href).toBe(href);
    const gestures = [
      { type: "click" },
      { type: "click", metaKey: true },
      { type: "click", ctrlKey: true },
      { type: "click", shiftKey: true },
      { type: "click", altKey: true },
      { type: "auxclick", button: 1 },
    ];
    for (const { type, ...gesture } of gestures) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...gesture });
      act(() => {
        anchor.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
    }
    expect(showLauncher.mock.calls).toEqual(gestures.map(() => [{ address: href }]));
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("never opens a link on a right click", () => {
    const openExternalUrl = desktop();
    const anchor = anchorFor(render("[guide](https://example.test/guide)"), "guide")!;
    const event = new MouseEvent("auxclick", { bubbles: true, button: 2, cancelable: true });
    act(() => {
      anchor.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(showLauncher).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("opens GFM www autolinks in Opensteer", () => {
    const openExternalUrl = desktop();
    const anchor = anchorFor(render("www.example.test"), "www.example.test")!;
    act(() => anchor.click());
    expect(showLauncher).toHaveBeenCalledExactlyOnceWith({ address: "http://www.example.test/" });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("opens a linked image's destination once, not once per nested link", () => {
    const openExternalUrl = desktop();
    const container = render(
      "[![Grant flow](https://images.example.test/grant-flow.png)](https://example.test/grants)",
    );
    act(() => {
      anchorFor(container, "Grant flow")?.click();
    });
    expect(showLauncher).toHaveBeenCalledExactlyOnceWith({
      address: "https://example.test/grants",
    });
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it.each([...inertLinks.map(([, href]) => href), "mailto:a@x.test"])(
    "shows %s as text",
    (href) => {
      const openExternalUrl = desktop();
      const container = render(`See [the label](${href}).`);
      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toBe("See the label.");
      expect(openExternalUrl).not.toHaveBeenCalled();
    },
  );
});

it("routes Markdown players to their run and keeps their place through a renewal", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const threadId = createId("thread"),
    runId = createId("run");
  const snapshot = { ...client.getSnapshot(), transcriptMediaAvailable: true };
  vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
  const image = vi.spyOn(client.assetUrls, "imageResult").mockImplementation(async () => ({
    status: "ok",
    width: null,
    height: null,
    revision: "r1",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    url: "/media/token/file",
    source: "about:blank",
    mediaType: "video/mp4",
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IntersectionObserver", undefined);
  try {
    await act(async () =>
      root.render(
        <TranscriptImageContext value={{ client, threadId }}>
          <TranscriptRunContext value={runId}>
            <Markdown text="![Demo](results/demo.mp4)" />
            <Markdown text="![Plot](https://images.example.test/plot.png)" />
          </TranscriptRunContext>
        </TranscriptImageContext>,
      ),
    );
    expect(image).toHaveBeenCalledWith(
      snapshot.deploymentId,
      threadId,
      { kind: "path", path: "results/demo.mp4", runId },
      "media",
      expect.anything(),
    );
    const video = container.querySelector("video")!;
    expect(video.controls).toBe(true);
    Object.defineProperty(video, "readyState", { value: 4 });
    video.currentTime = 152;
    act(() => {
      video.dispatchEvent(new Event("timeupdate"));
    });
    vi.spyOn(client.assetUrls, "loadFailed").mockResolvedValue(true);
    await act(async () => {
      video.dispatchEvent(new Event("error"));
    });
    const renewed = container.querySelector("video")!;
    expect(renewed).not.toBe(video);
    act(() => {
      renewed.dispatchEvent(new Event("loadedmetadata"));
    });
    expect(renewed.currentTime).toBe(152);
    expect(container.querySelector("img")).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>(".external-image")?.click());
    expect(container.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    client.dispose();
  }
});
