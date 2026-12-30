// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createId, type ReferenceId } from "@opensteer/core";
import type {
  ReferenceResolveInput,
  ReferenceResolveResult,
  TranscriptFileOpen,
} from "@opensteer/protocol";
import { TranscriptFileController, type HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { ReferenceStore } from "@opensteer/client/references";
import { pageWithoutScripts, visualMediaType } from "@opensteer/shared/transcriptMedia";
import { Markdown } from "../markdown.js";
import { PopUpProvider } from "../pop-up.js";
import type { WorkspaceNavigation } from "../workspace/navigation.js";
import { WorkspaceProvider } from "../workspace/workspace-context.js";
import { PersonalReferences } from "./reference-scope.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** Chips ask the Host only once on screen; the test says when they are. */
const observed = new Set<{ callback: IntersectionObserverCallback; element: Element }>();
function scrollIntoView() {
  for (const { callback, element } of observed)
    callback(
      [{ isIntersecting: true, target: element } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
}
beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      readonly #callback: IntersectionObserverCallback;
      readonly #held: { callback: IntersectionObserverCallback; element: Element }[] = [];
      constructor(callback: IntersectionObserverCallback) {
        this.#callback = callback;
      }
      observe(element: Element) {
        const entry = { callback: this.#callback, element };
        this.#held.push(entry);
        observed.add(entry);
      }
      disconnect() {
        for (const entry of this.#held) observed.delete(entry);
      }
    },
  );
});

const roots: Root[] = [];
const clients: { dispose(): void }[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  observed.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-where="">{pathname + search}</output>;
}

/** A personal transcript on its real router, with the workspace's own address rules. */
function mountPersonal(client: HostClient, threadId: string, words: ReactNode) {
  const showLauncher = vi.fn();
  // Bound once the router exists; the workspace only calls it on a press.
  let router: ReturnType<typeof createMemoryRouter> | null = null;
  const nav = {
    showLauncher,
    conversationHref: (to: string) => to,
    openPage: (to: string) => void router!.navigate(to),
    openConversation: (path: string, options?: { readonly messageId?: string }) => {
      const [pathname = path, query = ""] = path.split("?", 2);
      const params = new URLSearchParams(query);
      if (options?.messageId) params.set("messageId", options.messageId);
      void router!.navigate(params.size ? `${pathname}?${params}` : pathname);
    },
  } as unknown as WorkspaceNavigation;
  router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <WorkspaceProvider nav={nav} openDrawer={() => undefined}>
            <PopUpProvider>
              <PersonalReferences client={client} threadId={threadId}>
                {words}
              </PersonalReferences>
              <Where />
            </PopUpProvider>
          </WorkspaceProvider>
        ),
      },
    ],
    { initialEntries: [`/tasks/${threadId}`] },
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<RouterProvider router={router} />));
  return { container, showLauncher };
}

function chip(container: ParentNode, label: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>(".ref-chip")].find((element) =>
    element.textContent?.startsWith(label),
  );
  if (!found) throw new Error(`No chip labelled ${label}`);
  return found;
}

const where = (container: HTMLElement) =>
  container.querySelector("[data-where]")?.textContent ?? "";

it("opens unloaded targets at their parent, keeps the gone visibly gone, and retries a failed lookup", async () => {
  const threadId = createId("thread");
  const runId = createId("run");
  const anchorMessageId = createId("message");
  const goneId = createId("message");
  const requestId = createId("request");
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  let requestLookups = 0;
  const resolve = vi.fn(
    async ({ ids }: ReferenceResolveInput): Promise<ReferenceResolveResult> => ({
      results: ids.map((id) => {
        if (id === runId)
          return {
            status: "available",
            kind: "run",
            id,
            threadId,
            anchorMessageId,
            title: "Deploy preview",
          } as const;
        if (id === requestId) {
          if (++requestLookups === 1) throw new TypeError("Failed to fetch");
          return {
            status: "available",
            kind: "request",
            id,
            threadId,
            requestStatus: "fulfilled",
            title: "Allow the deploy",
          } as const;
        }
        return { status: "unavailable", id: id as ReferenceId };
      }),
    }),
  );
  const references = new ReferenceStore({
    resolveReferences: resolve,
    getSnapshot: () => client.getSnapshot(),
    subscribe: (listener) => client.subscribe(listener),
  });
  clients.push(references);
  Object.defineProperty(client, "references", { value: references });
  const { container, showLauncher } = mountPersonal(
    client,
    threadId,
    <Markdown
      text={`See [the run](opensteer:${runId}), [old note](opensteer:${goneId}) and [the ask](opensteer:${requestId}).`}
    />,
  );
  // Nothing is on screen yet, so nothing is looked up.
  await act(async () => undefined);
  expect(resolve).not.toHaveBeenCalled();

  await act(async () => chip(container, "the run").click());
  await vi.waitFor(() => expect(where(container)).toContain(`/tasks/${threadId}?`), {
    timeout: 1000,
  });
  const opened = new URL(where(container), "https://app.test");
  expect(opened.searchParams.get("runId")).toBe(runId);
  expect(opened.searchParams.get("messageId")).toBe(anchorMessageId);

  // The request's first lookup fails: the chip stays a link and says so.
  await act(async () => chip(container, "the ask").click());
  await vi.waitFor(
    () => expect(document.body.textContent).toContain("Couldn’t open this. Try again."),
    { timeout: 1000 },
  );
  expect(chip(container, "the ask").getAttribute("data-reference-state")).toBe("failed");
  await act(async () => chip(container, "the ask").click());
  await vi.waitFor(
    () => expect(where(container)).toBe(`/tasks/${threadId}?requestId=${requestId}`),
    {
      timeout: 1000,
    },
  );

  // On screen, the one the Host no longer has turns visibly unavailable and opens nothing.
  await act(async () => scrollIntoView());
  await vi.waitFor(
    () =>
      expect(chip(container, "old note").classList.contains("ref-chip--unavailable")).toBe(true),
    { timeout: 1000 },
  );
  const gone = chip(container, "old note");
  expect(gone.tagName).toBe("SPAN");
  expect(gone.getAttribute("aria-disabled")).toBe("true");
  expect(gone.title).toBe("No longer available");
  await act(async () => gone.click());
  expect(where(container)).toBe(`/tasks/${threadId}?requestId=${requestId}`);
  // The resolved run shows its current title.
  expect(chip(container, "Deploy preview")).toBeTruthy();
  // Nothing internal ever became a browsing tab.
  expect(showLauncher).not.toHaveBeenCalled();
});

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
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client, files);
  const held = { ...client.getSnapshot(), transcriptMediaAvailable: true };
  vi.spyOn(client, "getSnapshot").mockReturnValue(held);
  Object.defineProperty(client, "transcriptFiles", { value: files });
  const { container } = mountPersonal(
    client,
    createId("thread"),
    <Markdown text="Saved [report.html](/home/opensteer/report.html)." />,
  );
  await act(async () => chip(container, "report.html").click());
  const viewer = document.querySelector(".file-viewer");
  expect(viewer?.textContent).toContain("Download");
  expect(viewer?.textContent).not.toMatch(/Show code|Show page/u);
});

it("says that a file waits for its computer to wake, and opens it once it is there", async () => {
  const threadId = createId("thread");
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  let sleeping: string | null = "Waking Ubuntu.";
  const answer = Promise.withResolvers<TranscriptFileOpen>();
  const files = new TranscriptFileController({
    rpc: {
      openFile: () => answer.promise,
      readFile: () => Promise.reject(new Error("unused")),
    },
    sleepingComputer: () => sleeping,
  });
  clients.push(files);
  Object.defineProperty(client, "transcriptFiles", { value: files });
  const { container } = mountPersonal(
    client,
    threadId,
    <Markdown text="Changed [http.ts](/Users/me/Opensteer/src/http.ts)." />,
  );
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  await act(async () => chip(container, "http.ts").click());
  const shown = () => document.querySelector(".file-viewer")?.textContent;
  // A file that is not on the sleeping computer is there before a word is needed.
  expect(shown()).not.toContain("Waking");
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(shown()).toContain("Waking Ubuntu. The file opens once it connects.");
  sleeping = null;
  await act(async () =>
    answer.resolve({
      status: "ok",
      resource: { kind: "home", key: "src/http.ts", revision: "r1" },
      name: "http.ts",
      sizeBytes: 5,
      mediaType: "text/plain",
      preview: { kind: "text", text: "const answer = 42;", truncated: false },
    }),
  );
  expect(shown()).toContain("const answer = 42;");
  expect(shown()).not.toContain("Waking");
});

it("opens a file at its line, and says when a file isn't available", async () => {
  const threadId = createId("thread");
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  const text = Array.from({ length: 400 }, (_, index) => `const line${index + 1} = ${index};`).join(
    "\n",
  );
  const openFile = vi.fn(async ({ source }: { source: { kind: string; path?: string } }) =>
    source.kind === "path" && source.path === "/Users/me/Opensteer/src/http.ts"
      ? {
          status: "ok" as const,
          resource: { kind: "home" as const, key: "src/http.ts", revision: "r1" },
          name: "http.ts",
          sizeBytes: text.length,
          mediaType: "text/plain",
          preview: { kind: "text" as const, text, truncated: false },
        }
      : { status: "unavailable" as const },
  );
  const files = new TranscriptFileController({
    rpc: { openFile, readFile: () => Promise.reject(new Error("unused")) },
  });
  clients.push(files);
  Object.defineProperty(client, "transcriptFiles", { value: files });
  const { container, showLauncher } = mountPersonal(
    client,
    threadId,
    <Markdown
      text={
        "Changed [http.ts:42](/Users/me/Opensteer/src/http.ts:42) and " +
        "[gone.ts](/Users/me/Opensteer/gone.ts), not " +
        "[http.ts:9000](/Users/me/Opensteer/src/http.ts:9000)."
      }
    />,
  );
  const http = chip(container, "http.ts");
  expect(http.querySelector(".ref-chip__position")?.textContent).toBe(":42");
  http.focus();
  await act(async () => http.click());
  const target = await vi.waitFor(
    () => {
      const line = document.querySelector<HTMLElement>('.file-viewer [data-line="42"]');
      if (!line) throw new Error("Line 42 never drew");
      return line;
    },
    { timeout: 1000 },
  );
  expect(target.classList.contains("file-line--target")).toBe(true);
  expect(target.getAttribute("aria-current")).toBe("location");
  expect(document.querySelector('.file-viewer [data-line="41"]')?.classList).not.toContain(
    "file-line--target",
  );
  // Long files draw only the lines near the screen.
  expect(document.querySelector('.file-viewer [data-line="400"]')).toBeNull();
  expect(openFile).toHaveBeenCalledWith(
    { threadId, source: { kind: "path", path: "/Users/me/Opensteer/src/http.ts" } },
    expect.anything(),
  );

  await act(async () =>
    document
      .querySelector(".file-viewer")
      ?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })),
  );
  expect(document.querySelector(".file-viewer")).toBeNull();
  expect(document.activeElement).toBe(http);

  await act(async () => chip(container, "gone.ts").click());
  await vi.waitFor(
    () =>
      expect(document.querySelector(".file-viewer")?.textContent).toContain("This isn't available"),
    { timeout: 1000 },
  );
  expect(showLauncher).not.toHaveBeenCalled();

  // A line past what loaded is never stood in for by the last line it has.
  await act(async () =>
    document
      .querySelector(".file-viewer")
      ?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })),
  );
  const far = [...container.querySelectorAll<HTMLElement>(".ref-chip")].find(
    (node) => node.querySelector(".ref-chip__position")?.textContent === ":9000",
  )!;
  await act(async () => far.click());
  await vi.waitFor(
    () =>
      expect(document.querySelector(".file-viewer")?.textContent).toContain(
        "Line 9000 isn't in what loaded here.",
      ),
    { timeout: 1000 },
  );
  expect(document.querySelector(".file-viewer .file-line--target")).toBeNull();
});

it("keeps commands as inline code and shows the whole written text on spaced file chips", async () => {
  const threadId = createId("thread");
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  const openFile = vi.fn(async () => ({ status: "unavailable" as const }));
  const files = new TranscriptFileController({
    rpc: { openFile, readFile: () => Promise.reject(new Error("unused")) },
  });
  clients.push(files);
  Object.defineProperty(client, "transcriptFiles", { value: files });
  const reply = [
    "Run `git diff src/main.ts`, `git diff -- src/main.ts`, `node server.js`, `cat README.md`, `npm test src/foo.test.ts`, and `./scripts/run.sh out.txt`.",
    'Open `Week 3/summary.mp3`, "my draft.pdf", `/Users/me/My Notes/draft.md:12`, [the weekly notes](Week%204/notes.md), [corrected caption](Week%204/notes.md), /home/opensteer/packing.html, and [Summary](/home/agent/reading/summary.mp3).',
  ].join("\n\n");
  const { container } = mountPersonal(client, threadId, <Markdown text={reply} />);

  const codes = [...container.querySelectorAll("code")].map((node) => node.textContent);
  const labels = [...container.querySelectorAll<HTMLElement>(".ref-chip")].map(
    (node) => node.textContent,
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
  const fullPathChip = chip(container, "/Users/me/My Notes/draft.md");
  expect(fullPathChip.querySelector(".ref-chip__title")?.textContent).toBe(
    "/Users/me/My Notes/draft.md",
  );
  expect(fullPathChip.querySelector(".ref-chip__position")?.textContent).toBe(":12");

  await act(async () => chip(container, "Week 3/summary.mp3").click());
  expect(openFile).toHaveBeenCalledWith(
    { threadId, source: { kind: "path", path: "Week 3/summary.mp3" } },
    expect.anything(),
  );
});

it("opens a web page an agent made as a page, with its code one press away", async () => {
  /** What the Home gives a page: an address that runs out, so a later one differs. */
  const served = (source: string) => ({
    status: "ok" as const,
    width: null,
    height: null,
    revision: "r1",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    url: "/media/token/packing.html",
    source,
    mediaType: visualMediaType,
  });
  const show = async (
    snapshot: { agentImagesAvailable: boolean },
    position = "",
    text = "<h1>Pack</h1>",
    pageLinks: { addresses: string[]; more: number } | undefined = undefined,
    truncated = false,
  ) => {
    const client = new MockHostClient({ latencyMs: 0 });
    clients.push(client);
    const held = { ...client.getSnapshot(), transcriptMediaAvailable: true, ...snapshot };
    vi.spyOn(client, "getSnapshot").mockReturnValue(held);
    const minted = vi
      .spyOn(client.assetUrls, "imageResult")
      .mockResolvedValue(served("about:blank#packing"));
    const files = new TranscriptFileController({
      rpc: {
        openFile: async () => ({
          status: "ok",
          resource: { kind: "home", key: "packing.html", revision: "r1" },
          name: "packing.html",
          sizeBytes: 13,
          mediaType: "text/html",
          preview: { kind: "text", text, truncated, pageLinks },
        }),
        readFile: () => Promise.reject(new Error("unused")),
      },
    });
    clients.push(files);
    Object.defineProperty(client, "transcriptFiles", { value: files });
    const { container } = mountPersonal(
      client,
      createId("thread"),
      // As an agent that wasn't told, or forgot, leaves it.
      <Markdown
        text={`Saved to /home/opensteer/packing.html${position}, open it in any browser.`}
      />,
    );
    await act(async () => chip(container, "packing.html").click());
    await act(async () => scrollIntoView());
    const viewer = [...document.querySelectorAll<HTMLElement>(".file-viewer")].at(-1)!;
    return { minted, viewer };
  };
  const press = (viewer: HTMLElement, name: string) =>
    act(async () =>
      [...viewer.querySelectorAll("button")].find((one) => one.textContent === name)!.click(),
    );

  const { minted, viewer } = await show({ agentImagesAvailable: true });
  expect(viewer.querySelector("iframe")?.getAttribute("src")).toBe("about:blank#packing");
  expect(viewer.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
  expect(viewer.querySelector('[aria-label^="Expand"]')).toBeNull();
  expect(viewer.textContent).not.toContain("<h1>");
  expect(viewer.textContent).not.toContain(pageWithoutScripts);
  expect(minted).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    { kind: "path", path: "/home/opensteer/packing.html" },
    "media",
    expect.anything(),
  );
  expect(viewer.textContent).toContain("Links don't open in here.");
  expect(viewer.textContent).not.toContain("Show links");
  const { viewer: empty } = await show({ agentImagesAvailable: true }, "", undefined, {
    addresses: [],
    more: 0,
  });
  await press(empty, "Show links");
  expect(empty.textContent).toContain("No web links found.");
  await press(viewer, "Show code");
  expect(viewer.textContent).not.toContain("Links don't open in here.");
  expect(viewer.textContent).toContain("<h1>Pack</h1>");
  expect(viewer.querySelector("iframe")).toBeNull();
  // Shown again, the page is a new frame: it waits to be seen, then takes the address of now.
  minted.mockResolvedValue(served("about:blank#later"));
  await press(viewer, "Show page");
  await act(async () => scrollIntoView());
  expect(viewer.querySelector("iframe")?.getAttribute("src")).toBe("about:blank#later");
  expect(viewer.textContent).not.toContain("<h1>");

  const { viewer: linked, minted: linkMedia } = await show(
    { agentImagesAvailable: true },
    "",
    '<a href="https://news.example/story?a=1&amp;b=2">https://label.example</a>',
    { addresses: ["https://news.example/story?a=1&b=2"], more: 214 },
    true,
  );
  const address = "https://news.example/story?a=1&b=2";
  const frame = linked.querySelector("iframe");
  const requests = linkMedia.mock.calls.length;
  expect(linked.textContent).not.toContain(address);
  await press(linked, "Show links");
  expect(linked.textContent).toContain(address);
  expect(linked.textContent).toContain("and 214 more");
  expect(linked.textContent).toContain("from the first part of this page");
  expect(linked.textContent).not.toContain("label.example");
  expect(linked.querySelector("a")).toBeNull();
  expect(linked.querySelector("iframe")).toBe(frame);
  expect(linkMedia).toHaveBeenCalledTimes(requests);
  await press(linked, "Hide links");
  expect(linked.textContent).not.toContain(address);

  // One written to do more says why it only stands there.
  const { viewer: still } = await show(
    { agentImagesAvailable: true },
    "",
    "<h1>Pack</h1><script>run()</script>",
  );
  expect(still.textContent).toContain(pageWithoutScripts);
  await press(still, "Show code");
  expect(still.textContent).not.toContain(pageWithoutScripts);

  // A link to a line of it means the code, and so does a Home that serves no pages.
  for (const { viewer: code } of [
    await show({ agentImagesAvailable: true }, ":1"),
    await show({ agentImagesAvailable: false }),
  ]) {
    expect(code.textContent).toContain("<h1>Pack</h1>");
    expect(code.querySelector("iframe")).toBeNull();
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

  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...client.getSnapshot(),
    agentImagesAvailable: true,
    transcriptMediaAvailable: true,
  });
  vi.spyOn(client.transcriptFiles, "open").mockImplementation(openFile);
  vi.spyOn(client.assetUrls, "imageResult").mockImplementation(async () => ({
    status: "ok" as const,
    width: null,
    height: null,
    revision,
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    url: "/media/token/report.html",
    source: `about:blank#${revision}`,
    mediaType: visualMediaType,
  }));
  const { container } = mountPersonal(
    client,
    createId("thread"),
    <Markdown text="Saved to /home/opensteer/report.html" />,
  );
  await act(async () => chip(container, "report.html").click());
  const viewer = document.querySelector<HTMLElement>(".file-viewer")!;
  const press = (name: string) =>
    act(async () =>
      [...viewer.querySelectorAll("button")].find((one) => one.textContent === name)!.click(),
    );
  await act(async () => scrollIntoView());
  expect(viewer.querySelector("iframe")?.getAttribute("src")).toBe("about:blank#first");
  await press("Show code");
  expect(viewer.textContent).toContain(">first</a>");
  revision = "second";
  await press("Show page");
  await act(async () => scrollIntoView());
  expect(viewer.querySelector("iframe")).toBeNull();
  expect(viewer.textContent).not.toContain("Show links");
  await press("Reload report.html");
  await act(async () => scrollIntoView());
  expect(viewer.querySelector("iframe")?.getAttribute("src")).toBe("about:blank#second");
  await press("Show links");
  expect(viewer.textContent).toContain("https://example.org/second");
  await press("Show code");
  expect(viewer.textContent).toContain(">second</a>");
});
