// @vitest-environment happy-dom

import { BrowserProfileIdSchema } from "@opensteer/core";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { startPageIndex } from "@opensteer/client/host";
import { OmniboxResults, useOmnibox } from "./omnibox.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
let client: MockHostClient | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  client?.dispose();
  client = null;
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it.each(["keyboard", "pointer"])(
  "refreshes late icons while %s selection keeps its order and action",
  async (selection) => {
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(32);
    const host = new MockHostClient({ latencyMs: 0 });
    client = host;
    await host.load();
    host.browserPreferences.showSearchSuggestions = false;
    const snapshot = host.getSnapshot();
    const session = snapshot.browserSessions.find((session) => session.profileId)!;
    const choice = {
      kind: "profile",
      profileId: BrowserProfileIdSchema.parse(session.profileId),
    } as const;
    const iconRef = "a".repeat(64);
    let finish!: (value: { icons: { iconRef: string; favicon: string }[] }) => void;
    vi.spyOn(host.browserHistory.ports, "get").mockResolvedValue({
      entries: ["alpha", "beta"].map((path) => ({
        profileId: choice.profileId,
        url: `https://favicons.example/${path}`,
        title: path,
        typedCount: 1,
        visitCount: 1,
        lastVisitAt: new Date().toISOString(),
      })),
      icons: [{ profileId: choice.profileId, origin: "https://favicons.example", iconRef }],
    });
    vi.spyOn(host.browserHistory.ports, "icons").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await host.browserHistory.load(choice.profileId);
    const index = startPageIndex({ snapshot, places: [] });
    const choose = vi.fn();
    function Harness() {
      const inputRef = useRef<HTMLInputElement>(null);
      const controller = useOmnibox({
        hostClient: host,
        index,
        choice,
        inputRef,
        initialValue: "favicons",
        onChoose: choose,
        onFocusPage: () => undefined,
      });
      return (
        <>
          <input {...controller.inputProps} ref={inputRef} />
          <OmniboxResults controller={controller} hostClient={host} />
        </>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    const input = container.querySelector("input")!;
    await act(async () => input.focus());
    const rows = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
    const order = () => rows().map((row) => row.id);
    const historyRows = () => rows().filter((row) => row.dataset.historyUrl);
    expect(historyRows()).toHaveLength(2);
    expect(historyRows().map((row) => row.querySelector(".site-mark")?.textContent)).toEqual([
      "",
      "",
    ]);
    await act(async () => {
      if (selection === "keyboard")
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      else historyRows()[0]!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    const active = container.querySelector<HTMLElement>('[aria-selected="true"]')!;
    const before = {
      order: order(),
      selected: active.id,
      value: input.value,
      url: active.dataset.historyUrl,
    };
    expect(before.url).toBeDefined();
    await vi.waitFor(() => expect(host.browserHistory.ports.icons).toHaveBeenCalledOnce());
    const icon = "data:image/png;base64,Ymx1ZQ==";
    await act(async () => {
      finish({ icons: [{ iconRef, favicon: icon }] });
    });
    expect(historyRows().map((row) => row.querySelector("img")?.getAttribute("src"))).toEqual([
      icon,
      icon,
    ]);
    expect(order()).toEqual(before.order);
    expect(container.querySelector('[aria-selected="true"]')?.id).toBe(before.selected);
    expect(input.value).toBe(before.value);
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ historyUrl: before.url }));
  },
);

it("revalidates on focus and profile changes, dedupes start-page focus, and fetches only visible icons", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  host.browserPreferences.showSearchSuggestions = false;
  const profiles = host.getSnapshot().browserProfiles;
  const first = BrowserProfileIdSchema.parse(profiles[0]!.id);
  const second = profiles[1]!.id;
  const get = vi.spyOn(host.browserHistory.ports, "get").mockResolvedValue({
    entries: Array.from({ length: 30 }, (_, i) => ({
      profileId: first,
      url: `https://visible${i}.example/`,
      title: "visible",
      typedCount: 1,
      visitCount: 1,
      lastVisitAt: new Date().toISOString(),
    })),
    icons: Array.from({ length: 30 }, (_, i) => ({
      profileId: first,
      origin: `https://visible${i}.example`,
      iconRef: String(i).padStart(64, "0"),
    })),
  });
  const icons = vi.spyOn(host.browserHistory.ports, "icons").mockResolvedValue({ icons: [] });
  const index = startPageIndex({ snapshot: host.getSnapshot(), places: [] });
  function Harness({
    profileId,
    startPage = false,
  }: {
    profileId: string | null;
    startPage?: boolean;
  }) {
    const inputRef = useRef<HTMLInputElement>(null);
    const controller = useOmnibox({
      hostClient: host,
      index,
      choice: profileId ? { kind: "profile", profileId } : { kind: "guest" },
      inputRef,
      historyActive: startPage,
      initialValue: "visible",
      onChoose: () => undefined,
      onFocusPage: () => undefined,
    });
    return (
      <>
        <input {...controller.inputProps} ref={inputRef} />
        <OmniboxResults controller={controller} hostClient={host} />
      </>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Harness profileId={first} startPage />));
  expect(get).toHaveBeenCalledExactlyOnceWith(first);
  const input = container.querySelector("input")!;
  await act(async () => input.focus());
  await vi.waitFor(() => expect(icons).toHaveBeenCalledOnce());
  expect(get).toHaveBeenCalledOnce();
  expect(icons.mock.calls[0]![1]).toHaveLength(7);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "visible2",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(get).toHaveBeenCalledOnce();
  await act(async () => root?.render(<Harness profileId={second} startPage />));
  expect(get.mock.calls.map(([profileId]) => profileId)).toEqual([first, second]);
  await act(async () => root?.render(<Harness profileId={null} startPage />));
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => root?.render(<Harness profileId={first} />));
  expect(get).toHaveBeenCalledTimes(3);
  await act(async () => input.blur());
  await act(async () => input.focus());
  expect(get).toHaveBeenCalledTimes(4);
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  await act(async () => {
    await host.rpc["auth.signOut"]({});
  });
  expect(container.querySelector("[data-history-url]")).toBeNull();
  expect(input.value).toBe("visible2");
});

it.each(["keyboard", "pointer", "completion"])(
  "discards remotely removed history during %s selection",
  async (selection) => {
    const host = new MockHostClient({ latencyMs: 0 });
    client = host;
    await host.load();
    host.browserPreferences.showSearchSuggestions = false;
    const snapshot = host.getSnapshot();
    const profileId = BrowserProfileIdSchema.parse(snapshot.browserProfiles[0]!.id);
    const lastVisitAt = new Date().toISOString();
    const entries = ["alpha", "beta", "gamma"].map((path) => ({
      profileId,
      url: `https://favicons.example/${path}`,
      title: path,
      typedCount: 1,
      visitCount: 1,
      lastVisitAt,
    }));
    // Both addresses display as favicons.example/alpha. The second was typed more often.
    const alternative = { ...entries[0]!, url: "http://favicons.example/alpha" };
    entries[0]!.typedCount = 2;
    entries[0]!.visitCount = 2;
    const get = vi.spyOn(host.browserHistory.ports, "get").mockResolvedValue({
      entries: selection === "completion" ? [alternative, ...entries] : entries,
      icons: [],
    });
    await host.browserHistory.load(profileId);
    const index = startPageIndex({ snapshot, places: [] });
    const choose = vi.fn();
    function Harness() {
      const inputRef = useRef<HTMLInputElement>(null);
      const controller = useOmnibox({
        hostClient: host,
        index,
        choice: { kind: "profile", profileId },
        inputRef,
        initialValue: "fav",
        onChoose: choose,
        onFocusPage: () => undefined,
      });
      return (
        <>
          <input {...controller.inputProps} ref={inputRef} />
          <OmniboxResults controller={controller} hostClient={host} />
        </>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    const input = container.querySelector("input")!;
    await act(async () => input.focus());
    const rows = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => {
      if (selection === "keyboard")
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      else if (selection === "pointer")
        rows()
          .find((row) => row.dataset.historyUrl === entries[0]!.url)!
          .dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
      else {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "favi",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(input.value).toBe("favicons.example/alpha");
    const order = rows()
      .filter((row) => row.dataset.historyUrl !== entries[0]!.url)
      .map((row) => row.id);
    const remaining = [entries[2]!, entries[1]!];
    if (selection === "completion") remaining.push(alternative);
    get.mockResolvedValue({ entries: remaining, icons: [] });
    await act(async () => {
      host.browserHistory.changed(profileId);
      await host.browserHistory.load(profileId);
    });
    expect(rows().some((row) => row.dataset.historyUrl === entries[0]!.url)).toBe(false);
    expect(input.value).toBe(selection === "completion" ? "favi" : "fav");
    if (selection !== "completion") expect(rows().map((row) => row.id)).toEqual(order);
    get.mockResolvedValue({ entries: [], icons: [] });
    await act(async () => {
      host.browserHistory.changed(profileId);
      await host.browserHistory.load(profileId);
    });
    expect(container.querySelector("[data-history-url]")).toBeNull();
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(choose).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.objectContaining({
          kind: "search-web",
          query: selection === "completion" ? "favi" : "fav",
        }),
      }),
    );
  },
);

it("never asks Google about one word with a slash, a whole address or part of one", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  const choice = { kind: "profile", profileId: host.getSnapshot().browserProfiles[0]!.id } as const;
  const asked = vi.fn(async () => ({ data: [], ok: true as const }));
  Object.defineProperty(host.rpc, "browser.searchSuggestions.get", { value: asked });
  const index = startPageIndex({ snapshot: host.getSnapshot(), places: [] });
  function Harness(props: { readonly typed: string }) {
    const inputRef = useRef<HTMLInputElement>(null);
    const controller = useOmnibox({
      hostClient: host,
      index,
      choice,
      inputRef,
      initialValue: props.typed,
      onChoose: () => undefined,
      onFocusPage: () => undefined,
    });
    return <input {...controller.inputProps} ref={inputRef} />;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const typed of ["intranet/pay", "intranet/payroll", "intranet/payroll ", "payroll"]) {
      await act(async () => root?.render(<Harness key={typed} typed={typed} />));
      await act(async () => container.querySelector("input")!.focus());
      await act(async () => vi.advanceTimersByTimeAsync(500));
    }
  } finally {
    vi.useRealTimers();
  }
  expect(asked.mock.calls).toEqual([[{ query: "payroll" }]]);
});

it("submits via the Go button even after the address input blurs", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  host.browserPreferences.showSearchSuggestions = false;
  const snapshot = host.getSnapshot();
  const profileId = BrowserProfileIdSchema.parse(snapshot.browserProfiles[0]!.id);
  const index = startPageIndex({ snapshot, places: [] });
  const choose = vi.fn();
  function Harness({ failure }: { failure?: unknown }) {
    const inputRef = useRef<HTMLInputElement>(null);
    const controller = useOmnibox({
      hostClient: host,
      index,
      choice: { kind: "profile", profileId },
      inputRef,
      pageValue: "https://start.example/",
      failure,
      onChoose: choose,
      onFocusPage: () => undefined,
    });
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          controller.submit();
        }}
      >
        <input {...controller.inputProps} ref={inputRef} />
        {controller.dirty && !controller.submitting ? (
          <button aria-label="Go" type="submit">
            Go
          </button>
        ) : null}
      </form>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
  const input = container.querySelector("input")!;
  await act(async () => input.focus());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "example.com",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Blur the input (as when pressing Tab to focus Go or clicking elsewhere first).
  await act(async () => input.blur());
  const goButton = container.querySelector<HTMLButtonElement>('button[aria-label="Go"]')!;
  expect(goButton).not.toBeNull();
  await act(async () => goButton.click());
  expect(choose).toHaveBeenCalledWith(
    expect.objectContaining({
      action: expect.objectContaining({
        kind: "open-url",
        url: "https://example.com/",
      }),
    }),
  );
  // An immediate failure can arrive without an intervening loading or URL change.
  await act(async () => root?.render(<Harness failure={{ kind: "dns" }} />));
  expect(input.value).toBe("https://start.example/");
  expect(container.querySelector('button[aria-label="Go"]')).toBeNull();
});

it("freezes rows when pointing at an already-active row that has no fillText", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  host.browserPreferences.showSearchSuggestions = false;
  const snapshot = host.getSnapshot();
  const profileId = BrowserProfileIdSchema.parse(snapshot.browserProfiles[0]!.id);
  const lastVisitAt = new Date().toISOString();
  const initialEntries = [
    {
      profileId,
      url: "https://freeze.example/first",
      title: "first",
      typedCount: 1,
      visitCount: 1,
      lastVisitAt,
    },
  ];
  const get = vi
    .spyOn(host.browserHistory.ports, "get")
    .mockResolvedValue({ entries: initialEntries, icons: [] });
  await host.browserHistory.load(profileId);
  const index = startPageIndex({ snapshot, places: [] });
  let latestController!: ReturnType<typeof useOmnibox>;
  function Harness() {
    const inputRef = useRef<HTMLInputElement>(null);
    const controller = useOmnibox({
      hostClient: host,
      index,
      choice: { kind: "profile", profileId },
      inputRef,
      initialValue: "freeze",
      onChoose: () => undefined,
      onFocusPage: () => undefined,
    });
    latestController = controller;
    return (
      <>
        <input {...controller.inputProps} ref={inputRef} />
        <OmniboxResults controller={controller} hostClient={host} />
      </>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
  const input = container.querySelector("input")!;
  await act(async () => input.focus());
  const rows = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')];
  const firstRow = latestController.active!;
  expect(firstRow).toBe(latestController.rows[0]);
  // Clear fillText on the active row to simulate an active result without fillText.
  delete (firstRow as { fillText?: string }).fillText;
  const beforeIds = rows().map((row) => row.id);
  await act(async () => {
    rows()[0]!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
  });
  // A new history item arriving while hovered must not reorder or shift the frozen list.
  get.mockResolvedValue({
    entries: [
      {
        profileId,
        url: "https://freeze.example/brand-new",
        title: "brand-new",
        typedCount: 10,
        visitCount: 10,
        lastVisitAt,
      },
      ...initialEntries,
    ],
    icons: [],
  });
  await act(async () => {
    host.browserHistory.changed(profileId);
    await host.browserHistory.load(profileId);
  });
  expect(rows().map((row) => row.id)).toEqual(beforeIds);
});

function visit(url: string, typedCount: number, lastVisitAt = "2026-10-18T12:00:00.000Z") {
  return { url, title: "Example Docs", typedCount, visitCount: typedCount, lastVisitAt };
}

async function addressBar(visits: ReturnType<typeof visit>[]) {
  const host = new MockHostClient({ latencyMs: 0 });
  client = host;
  await host.load();
  host.browserPreferences.showSearchSuggestions = false;
  const snapshot = host.getSnapshot();
  const profileId = BrowserProfileIdSchema.parse(snapshot.browserProfiles[0]!.id);
  vi.spyOn(host.browserHistory.ports, "get").mockResolvedValue({
    entries: visits.map((entry) => ({ ...entry, profileId })),
    icons: [],
  });
  await host.browserHistory.load(profileId);
  const index = startPageIndex({ snapshot, places: [] });
  const choose = vi.fn();
  function Harness() {
    const inputRef = useRef<HTMLInputElement>(null);
    const controller = useOmnibox({
      hostClient: host,
      index,
      choice: { kind: "profile", profileId },
      inputRef,
      onChoose: choose,
      onFocusPage: () => undefined,
    });
    return (
      <>
        <input {...controller.inputProps} ref={inputRef} />
        <OmniboxResults controller={controller} hostClient={host} />
      </>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
  const input = container.querySelector("input")!;
  await act(async () => input.focus());

  async function edit(text: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.setSelectionRange(text.length, text.length);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function press(key: string) {
    await act(async () => {
      if (key === "click") {
        input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        input.setSelectionRange(input.value.length, input.value.length);
        input.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      } else input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  }
  async function opens(url: string) {
    await press("Enter");
    expect(choose).toHaveBeenCalledTimes(1);
    expect(choose).toHaveBeenCalledWith(
      expect.objectContaining({
        action: { kind: "open-url", url, target: { identity: { kind: "profile", profileId } } },
      }),
    );
  }
  return { input, edit, press, opens };
}

const docs = "https://example.com/Docs";
const wwwDocs = "https://www.example.com/Docs";
const lookalikes = [visit("https://www.example.com/docs", 3), visit(docs, 1), visit(wwwDocs, 2)];

it.each(["ArrowRight", "End", "click", "click reversed"])(
  "opens the suggested mixed-case address after %s",
  async (accept) => {
    const reversed = accept === "click reversed";
    const bar = await addressBar(reversed ? [...lookalikes].reverse() : lookalikes);
    await bar.edit("example.com/Do");
    expect(bar.input.value).toBe("example.com/Docs");
    await bar.press(reversed ? "click" : accept);
    expect(bar.input.value).toBe("example.com/Docs");
    await bar.opens(wwwDocs);
  },
);

it.each(["www.", "WWW."])("keeps the typed %s host after a caret click", async (prefix) => {
  const bar = await addressBar([visit("https://www.www.example.com/Docs", 3)]);
  await bar.edit(prefix + "example.com/Do");
  expect(bar.input.value).toBe(prefix + "example.com/Docs");
  await bar.press("click");
  expect(bar.input.value).toBe(prefix + "example.com/Docs");
  await bar.opens(wwwDocs);
});

it.each([
  ["example.com/Docs2", "https://example.com/Docs2"],
  ["http://example.com/Docs", "http://example.com/Docs"],
  ["HTTPS://example.com/Docs", docs],
])("uses the edit to %s between a caret click and Enter", async (edit, expected) => {
  const bar = await addressBar(lookalikes);
  await bar.edit("example.com/Do");
  await bar.press("click");
  await bar.edit(edit);
  await bar.opens(expected);
});
