import { prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import {
  phoneScreensAppId,
  type PhoneLayout,
  type PhoneLayoutRows,
  type UiBuild,
  type UiPlatformState,
} from "@opensteer/protocol";
import type { MockPlugin } from "./mock-plugins.js";

/**
 * The phone interface a mock Home can hold (`MockHostClientOptions.phoneLayout`): one sidebar
 * section, "Threads from elsewhere", whose rows come from a plugin's read tool (`listThreads`)
 * and open the interface's own `/thread` screen, which reads the thread (`readThread`).
 */
export const mockElsewherePluginId = "plg_elsewhere";

export const mockPhoneLayout: PhoneLayout = {
  version: 1,
  sidebar: [
    {
      id: "elsewhere",
      title: "Threads from elsewhere",
      rows: { plugin: mockElsewherePluginId, tool: "listThreads" },
      open: { screen: "/thread" },
    },
  ],
};

const threads = [
  {
    id: "launch",
    title: "Launch checklist",
    subtitle: "Slack · #launch",
    status: "needs-you",
    badge: "3",
    minutes: 4,
  },
  {
    id: "pricing",
    title: "Pricing page copy",
    subtitle: "Email · Dana",
    status: "working",
    minutes: 18,
  },
  { id: "offsite", title: "Offsite venues", subtitle: "Notes", status: "done", minutes: 160 },
] as const;

export function mockElsewherePlugin(): MockPlugin {
  return {
    id: mockElsewherePluginId,
    name: "Threads from elsewhere",
    author: "agent",
    access: "all",
    activeVersion: "ver_elsewhere_1",
    versions: [{ id: "ver_elsewhere_1", createdAt: "2026-11-20T08:00:00.000Z", author: "agent" }],
    requirements: [],
    links: [],
    tools: [
      {
        name: "listThreads",
        description: "Threads from other apps, newest first.",
        readOnly: true,
      },
      { name: "readThread", description: "One thread's messages.", readOnly: true },
      { name: "archiveThread", description: "Archive a thread.", readOnly: false },
    ],
    skills: [],
    schedules: [],
    workflows: [],
    webhooks: [],
    hasPage: true,
  };
}

/** `listThreads`: rows as a phone layout's section reads them. */
export function mockElsewhereRows(now = Date.now()): PhoneLayoutRows {
  return {
    rows: threads.map(({ minutes, ...thread }) => ({
      ...thread,
      time: new Date(now - minutes * 60_000).toISOString(),
      open: { page: { path: `/threads/${thread.id}` } },
    })),
  };
}

/**
 * The interface's screen at `path`: `/thread?row=<id>` draws the thread a row opened, as a screen
 * calling `readThread` would; any other path is the interface's own start.
 */
export function mockElsewhereScreen(path: string | undefined, theme: AppTheme): string {
  const url = new URL(path ?? "/", "https://screen.invalid");
  const thread = threads.find((entry) => entry.id === url.searchParams.get("row"));
  const body =
    url.pathname === "/thread" && thread
      ? `<h1>${thread.title}</h1><p>${thread.subtitle}</p><p>Read with readThread on this screen.</p>`
      : `<h1>Threads from elsewhere</h1><p>Pick a thread in the sidebar.</p>`;
  const document = prepareAppHtml(
    `<!doctype html><html style="font:16px system-ui;padding:24px"><head><title>Thread</title></head><body>${body}</body></html>`,
    theme,
  );
  return `data:text/html,${encodeURIComponent(document)}`;
}

/** The plugin's page at `path`: the thread it names, or the list at its root. */
export function mockElsewherePage(path: string | undefined, theme: AppTheme): string {
  const id = /^\/threads\/([a-z]+)/u.exec(path ?? "/")?.[1];
  const thread = threads.find((entry) => entry.id === id);
  const body = thread
    ? `<h1>${thread.title}</h1><p>${thread.subtitle}</p><p data-path>${path}</p>`
    : `<h1>Threads from elsewhere</h1><ul>${threads.map((entry) => `<li>${entry.title}</li>`).join("")}</ul>`;
  const document = prepareAppHtml(
    `<!doctype html><html style="font:16px system-ui;padding:24px"><head><title>Threads from elsewhere</title></head><body>${body}</body></html>`,
    theme,
  );
  return `data:text/html,${encodeURIComponent(document)}`;
}

/** The mock Home's phone interface: what `ui.get` says for mobile, and `ui.activate`. */
export class MockPhoneInterface {
  readonly #builds: { build: UiBuild; layout: PhoneLayout; screens: boolean }[] = [];
  #active: string | null = null;
  readonly #changed: () => void;

  constructor(changed: () => void, layout?: PhoneLayout) {
    this.#changed = changed;
    if (layout) this.publish(layout, "2026-11-20T09:00:00.000Z");
  }

  /**
   * A layout published and made active, as `ui.publish { platform: "mobile" }` does, with screens
   * when one of its sections opens one.
   */
  publish(layout: PhoneLayout, createdAt = new Date().toISOString()): UiBuild {
    const screens = layout.sidebar.some(({ open }) => open);
    const build: UiBuild = {
      buildId: `uib_${crypto.randomUUID()}`,
      platform: "mobile",
      createdAt,
      hostApiVersion: 1,
      compatible: true,
      // layout.json, and the one page the mock draws for every screen.
      fileCount: screens ? 2 : 1,
      sizeBytes: JSON.stringify(layout).length,
      author: { kind: "run", label: "Phone interface" },
    };
    this.#builds.unshift({ build, layout, screens });
    this.#active = build.buildId;
    this.#changed();
    return build;
  }

  activate(buildId: string | null): UiBuild | null {
    const found =
      buildId === null ? null : this.#builds.find((entry) => entry.build.buildId === buildId);
    if (found === undefined) throw new Error("No such build");
    this.#active = found?.build.buildId ?? null;
    this.#changed();
    return found?.build ?? null;
  }

  view(): UiPlatformState {
    const active = this.#builds.find((entry) => entry.build.buildId === this.#active) ?? null;
    return {
      active: active?.build ?? null,
      builds: this.#builds.map((entry) => entry.build),
      ...(active ? { layout: active.layout } : {}),
      ...(active?.screens ? { screens: true as const } : {}),
    };
  }

  /** Whether `pageId` is the active interface's screens. */
  isScreens(pageId: string): boolean {
    const active = this.#builds.find((entry) => entry.build.buildId === this.#active);
    return active?.screens === true && phoneScreensAppId(active.build.buildId) === pageId;
  }
}
