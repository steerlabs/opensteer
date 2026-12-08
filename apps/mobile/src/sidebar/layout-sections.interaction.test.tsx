// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "@opensteer/client/host";
import {
  MockHostClient,
  mockElsewherePluginId,
  mockElsewhereRows,
  mockPhoneLayout,
} from "@opensteer/client/mock";
import { phoneScreensAppId, type PhoneLayout } from "@opensteer/protocol";

/*
 * What a Home's phone interface adds to the sidebar. What can go wrong:
 * - a section draws nothing, or rows its plugin did not send, or rows it can't bound;
 * - a tap opens the wrong thing: not the section's screen with the row's id, or a plugin's page
 *   at another path, or a screen of a build that is no longer active;
 * - a failing, Off or removed plugin breaks the sidebar or says nothing, or reads as the same;
 * - one Home's sections show while another Home is chosen, or its calls go through another's
 *   client;
 * - the standard interface chosen elsewhere shows only after a relaunch;
 * - a plugin's change notice is missed while the sidebar is out of view;
 * - a plugin turned Off, On or removed keeps its old rows until a pull.
 */

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
vi.mock("react-native", () => ({
  Linking: linking,
  Platform: { OS: "ios" },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../theme.js", () => ({
  color: new Proxy({}, { get: () => "#000000" }),
  controlFontScaleLimit: 1,
  material: { quiet: {} },
  radius: new Proxy({}, { get: () => 0 }),
  space: new Proxy({}, { get: () => 0 }),
  touchTarget: 44,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StatusDot: () => null,
}));

const { LayoutSections, sectionStaleMs, useLayoutSections } = await import("./layout-sections.js");
const { sectionLines, sectionTimeoutMs, usePhoneInterface } =
  await import("../layout/phone-interface.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
});

async function home(): Promise<MockHostClient> {
  const host = new MockHostClient({ latencyMs: 0, phoneLayout: "elsewhere" });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  return host;
}

/** The sidebar's part of it, as the panel draws it for the Home that is chosen. */
function Sidebar(props: {
  readonly client: HostClient | null;
  readonly onOpenPage: (pageId: string, path: string, title: string) => void;
  readonly onOpenTask: (threadId: string) => void;
  readonly visible: boolean;
}): ReactNode {
  const phone = usePhoneInterface(props.client);
  const layout = phone.data?.kind === "layout" ? phone.data : null;
  const sections = useLayoutSections(props.client, layout?.layout ?? null, props.visible);
  return sections === null ? null : (
    <LayoutSections
      onOpenPage={props.onOpenPage}
      onOpenTask={props.onOpenTask}
      screens={layout?.screens ?? null}
      sections={sections.sections}
    />
  );
}

async function sidebar(client: HostClient | null, visible = true) {
  const opened = { page: vi.fn(), task: vi.fn() };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const draw = (next: HostClient | null, shown: boolean) =>
    act(async () =>
      root.render(
        <Sidebar client={next} onOpenPage={opened.page} onOpenTask={opened.task} visible={shown} />,
      ),
    );
  await draw(client, visible);
  return { container, draw, opened };
}

function row(container: HTMLElement, title: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].filter((button) =>
    button.getAttribute("aria-label")?.startsWith(title),
  );
  if (found.length !== 1) throw new Error(`${found.length} rows named ${title}`);
  return found[0]!;
}

/** Counts the Home's `plugins.call`s from here on. */
function counting(host: MockHostClient): { readonly count: number } {
  const call = host.rpc["plugins.call"];
  const calls = { count: 0 };
  Object.defineProperty(host.rpc, "plugins.call", {
    value: (...args: Parameters<typeof call>) => {
      calls.count += 1;
      return call(...args);
    },
    configurable: true,
  });
  return calls;
}

/** Each row's title, in order. */
function titles(container: HTMLElement): string[] {
  return [...container.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label")?.split(",")[0] ?? "",
  );
}

/** A layout of one section reading the sample plugin, opening what each row names itself. */
const pagesLayout: PhoneLayout = {
  version: 1,
  sidebar: [
    { id: "pages", title: "Pages", rows: { plugin: mockElsewherePluginId, tool: "listThreads" } },
  ],
};

describe("a phone interface's sidebar sections", () => {
  it("draws a section's rows from its plugin's read tool, below its title", async () => {
    const host = await home();
    const { container } = await sidebar(host);
    await vi.waitFor(() =>
      expect(titles(container)).toEqual(mockElsewhereRows().rows.map(({ title }) => title)),
    );
    expect(container.textContent).toContain("Threads from elsewhere");
    expect(row(container, "Launch checklist").getAttribute("aria-label")).toBe(
      "Launch checklist, needs you, Slack · #launch, 3, 4m",
    );
  });

  it("opens the section's screen with the tapped row's id, under the active build's own page id", async () => {
    const host = await home();
    const { container, opened } = await sidebar(host);
    await vi.waitFor(() => row(container, "Pricing page copy"));
    act(() => row(container, "Pricing page copy").click());
    const build = host.phoneInterface.view().active!;
    expect(opened.page).toHaveBeenCalledExactlyOnceWith(
      phoneScreensAppId(build.buildId),
      "/thread?row=pricing",
      "Pricing page copy",
    );
    // The screen opens as a page of the interface's own: the mock Home draws the thread there.
    const view = await host.viewPluginPage(
      phoneScreensAppId(build.buildId),
      "dark",
      undefined,
      "/thread?row=pricing",
    );
    expect(decodeURIComponent(view.url)).toContain("Pricing page copy");
  });

  it("opens a row's own plugin page at its path when the section names no screen", async () => {
    const host = await home();
    act(() => void host.phoneInterface.publish(pagesLayout));
    const { container, opened } = await sidebar(host);
    await vi.waitFor(() => row(container, "Offsite venues"));
    act(() => row(container, "Offsite venues").click());
    expect(opened.page).toHaveBeenCalledExactlyOnceWith(
      mockElsewherePluginId,
      "/threads/offsite",
      "Offsite venues",
    );
  });

  it("says quietly when a section fails, keeping the other sections and the sidebar", async () => {
    const host = await home();
    act(
      () =>
        void host.phoneInterface.publish({
          version: 1,
          sidebar: [
            ...pagesLayout.sidebar,
            {
              id: "broken",
              title: "Broken",
              rows: { plugin: mockElsewherePluginId, tool: "nope" },
            },
            {
              id: "writes",
              title: "Writes",
              rows: { plugin: mockElsewherePluginId, tool: "archiveThread" },
            },
            {
              id: "some",
              title: "Some",
              rows: { plugin: mockElsewherePluginId, tool: "someRows" },
            },
          ],
        }),
    );
    const call = host.rpc["plugins.call"];
    const values: Record<string, unknown> = {
      // No rows list at all: the section can't be read.
      nope: { items: [{ id: "a", title: "A" }] },
      // One row that reads among ones that don't, and a repeat of its id.
      someRows: {
        rows: [{ id: 1 }, { id: "kept", title: "Kept" }, { id: "kept", title: "Again" }, "row"],
      },
    };
    Object.defineProperty(host.rpc, "plugins.call", {
      value: async (...args: Parameters<typeof call>) => {
        const [input] = args;
        if (!(input.tool in values)) return call(...args);
        return {
          ok: true,
          data: { version: 1, result: { status: "completed", value: values[input.tool] } },
        };
      },
      configurable: true,
    });
    const { container } = await sidebar(host);
    await vi.waitFor(() => expect(container.textContent).toContain(sectionLines.invalid));
    expect(container.textContent).toContain(sectionLines.notRead);
    await vi.waitFor(() =>
      expect(titles(container)).toEqual([
        ...mockElsewhereRows().rows.map(({ title }) => title),
        "Kept",
      ]),
    );
    expect(container.textContent?.match(/can’t show/gu)).toHaveLength(1);
  });

  it("reads a section on show only when its rows are older than half a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const host = await home();
      const calls = counting(host);
      const { container, draw } = await sidebar(host);
      await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
      await vi.waitFor(() => expect(calls.count).toBe(1));
      // Shown again soon after: the rows are fresh, so nothing reads.
      await draw(host, false);
      vi.setSystemTime(Date.now() + sectionStaleMs - 1_000);
      await draw(host, true);
      await act(async () => undefined);
      expect(calls.count).toBe(1);
      // Shown once they are stale: one read, keeping the rows meanwhile.
      await draw(host, false);
      vi.setSystemTime(Date.now() + 2_000);
      await draw(host, true);
      expect(titles(container)).toHaveLength(3);
      await vi.waitFor(() => expect(calls.count).toBe(2));
      // Staying in view reads nothing on a timer.
      vi.setSystemTime(Date.now() + 10 * sectionStaleMs);
      await act(async () => undefined);
      expect(calls.count).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a section failed when its tool never answers, and reads it again on the next notice", async () => {
    const host = await home();
    const call = host.rpc["plugins.call"];
    let hang = true;
    Object.defineProperty(host.rpc, "plugins.call", {
      // Never answers, and doesn't heed the signal either.
      value: (...args: Parameters<typeof call>) =>
        hang ? new Promise<never>(() => undefined) : call(...args),
      configurable: true,
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { container } = await sidebar(host);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(sectionTimeoutMs - 1);
      });
      expect(container.textContent).not.toContain(sectionLines.failed);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(container.textContent).toContain(sectionLines.failed);
      hang = false;
      act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
    expect(container.textContent).not.toContain(sectionLines.failed);
  });

  it("says a plugin is Off, or gone, rather than that its section failed", async () => {
    const host = await home();
    const plugin = host.enginePlugins.find(mockElsewherePluginId)!;
    plugin.access = "off";
    const { container } = await sidebar(host);
    await vi.waitFor(() => expect(container.textContent).toContain(sectionLines.off));
    expect(titles(container)).toEqual([]);

    plugin.access = "all";
    host.enginePlugins.plugins.splice(host.enginePlugins.plugins.indexOf(plugin), 1);
    const calls = counting(host);
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(calls.count).toBe(1));
    await vi.waitFor(() => expect(container.textContent).toContain(sectionLines.gone));
    expect(container.textContent).not.toContain(sectionLines.failed);
  });

  it("shows a plugin turned Off, back On, or removed, from the Home's own notice, with no pull", async () => {
    const host = await home();
    const { container } = await sidebar(host, false);
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
    const access = (to: "off" | "all") =>
      act(async () => {
        await host.dispatch({
          type: "plugins.access.set",
          pluginId: mockElsewherePluginId,
          access: to,
          idempotencyKey: crypto.randomUUID(),
        });
      });

    await access("off");
    await vi.waitFor(() => expect(container.textContent).toContain(sectionLines.off));
    expect(titles(container)).toEqual([]);

    await access("all");
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
    expect(container.textContent).not.toContain(sectionLines.off);

    await act(async () => {
      await host.dispatch({
        type: "plugins.remove",
        pluginId: mockElsewherePluginId,
        idempotencyKey: crypto.randomUUID(),
      });
    });
    await vi.waitFor(() => expect(container.textContent).toContain(sectionLines.gone));
    expect(titles(container)).toEqual([]);
  });

  it("shows only the chosen Home's sections, each read through that Home's own client", async () => {
    const withLayout = await home();
    const standard = new MockHostClient({ latencyMs: 0 });
    standard.connection.start();
    await vi.waitFor(() => expect(standard.connection.getSnapshot().phase).toBe("ready"));
    const calls = counting(withLayout);
    const { container, draw } = await sidebar(withLayout);
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));

    await draw(standard, true);
    await vi.waitFor(() => expect(container.textContent).toBe(""));
    const before = calls.count;
    act(() => withLayout.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await act(async () => undefined);
    // The Home not chosen is not read for this sidebar any more.
    expect(calls.count).toBe(before);

    await draw(withLayout, true);
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
  });

  it("applies the standard interface chosen elsewhere at once, and a layout published after", async () => {
    const host = await home();
    const { container } = await sidebar(host);
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
    act(() => void host.phoneInterface.activate(null));
    await vi.waitFor(() => expect(container.textContent).toBe(""));
    act(() => void host.phoneInterface.publish(mockPhoneLayout));
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
  });

  it("reads a section again on its plugin's notice while the sidebar is out of view", async () => {
    const host = await home();
    const calls = counting(host);
    const { container } = await sidebar(host, false);
    await vi.waitFor(() => expect(titles(container)).toHaveLength(3));
    const before = calls.count;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(calls.count).toBe(before + 1));
    // Its rows stay while it reads again.
    expect(titles(container)).toHaveLength(3);
  });
});
