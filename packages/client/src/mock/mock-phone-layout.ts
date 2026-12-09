import { prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import {
  phoneScreensAppId,
  type PhoneLayout,
  type UiBuild,
  type UiPlatformState,
} from "@opensteer/protocol";
import { z } from "zod";
import type { MockPlugin } from "./mock-plugins.js";

/**
 * The phone interface a mock Home can hold (`MockHostClientOptions.phoneLayout`): a sidebar whose
 * tree comes from the "Threads from elsewhere" plugin's read tool (`sidebar`). The tree puts that
 * plugin's threads in a section above the phone's own Tasks, each row opening the interface's own
 * `/thread` screen and carrying a menu, and the section's head starts a thread through a form.
 */
export const mockElsewherePluginId = "plg_elsewhere";

export const mockPhoneLayout: PhoneLayout = {
  version: 2,
  sidebar: { plugin: mockElsewherePluginId, tool: "sidebar" },
};

interface Thread {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly status: "needs-you" | "working" | "done";
  readonly badge?: string;
  readonly minutes: number;
}

const threads: readonly Thread[] = [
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
];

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
      { name: "sidebar", description: "The phone sidebar's tree.", readOnly: true },
      { name: "readThread", description: "One thread's messages.", readOnly: true },
      { name: "startThread", description: "Start a thread.", readOnly: false },
      { name: "archiveThread", description: "Archive a thread.", readOnly: false },
    ],
    skills: [],
    schedules: [],
    workflows: [],
    webhooks: [],
    hasPage: true,
  };
}

/** `sidebar`'s value for these threads: the standard sidebar with the threads' section above Tasks. */
export function mockElsewhereTree(
  now = Date.now(),
  shown: readonly Thread[] = threads,
): { readonly tree: z.core.util.JSONType } {
  const rows = shown.map((thread) => ({
    type: "Row",
    title: thread.title,
    subtitle: thread.subtitle,
    status: thread.status,
    ...(thread.badge ? { badge: thread.badge } : {}),
    time: new Date(now - thread.minutes * 60_000).toISOString(),
    icon: "bubble.left",
    onPress: { screen: `/thread?row=${thread.id}` },
    menu: [
      {
        title: "Open in Threads",
        icon: "doc.text",
        onPress: { page: { path: `/threads/${thread.id}` } },
      },
      {
        title: "Archive",
        icon: "archivebox",
        destructive: true,
        onPress: { tool: "archiveThread", input: { thread: thread.id } },
      },
    ],
  }));
  return {
    tree: [
      { type: "Tabs" },
      { type: "NeedsYou" },
      {
        type: "Section",
        title: "Threads from elsewhere",
        action: {
          icon: "plus",
          label: "Start a thread",
          onPress: {
            tool: "startThread",
            form: {
              title: "Start a thread",
              submit: "Start",
              fields: [
                { name: "title", label: "Title", placeholder: "What is it about?" },
                { name: "note", label: "Note", multiline: true },
              ],
            },
          },
        },
        children: [
          rows.length > 0
            ? rows
            : { type: "Text", role: "caption", style: { color: "muted" }, children: "No threads" },
          {
            type: "View",
            style: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12 },
            children: [
              { type: "Icon", name: "arrow.clockwise", size: 12, color: "muted" },
              {
                type: "Text",
                role: "caption",
                style: { color: "muted" },
                children: [shown.length, " from Slack, Email and Notes"],
              },
            ],
          },
        ],
      },
      { type: "Tasks" },
      { type: "Done" },
    ],
  };
}

/**
 * The plugin as a mock Home runs it: its tools (`sidebar` reads the tree, `startThread` adds a
 * thread, `archiveThread` takes one out, each write followed by the plugin's change notice), and
 * its page and the interface's screen, which show the same threads.
 */
export class MockElsewhere {
  #threads: Thread[] = [...threads];
  #started = 0;
  readonly #changed: () => void;

  constructor(changed: () => void) {
    this.#changed = changed;
  }

  /** The tool's value; throws a `ZodError` on input the tool does not take. */
  run(tool: string, input: unknown): z.core.util.JSONType {
    switch (tool) {
      case "sidebar":
        return mockElsewhereTree(Date.now(), this.#threads);
      case "startThread": {
        const { title, note } = z
          .object({ title: z.string().trim().min(1).max(200), note: z.string().optional() })
          .parse(input);
        this.#started += 1;
        const id = `started-${this.#started}`;
        this.#threads = [
          {
            id,
            title,
            subtitle: note?.trim() || "Started on the phone",
            status: "working",
            minutes: 0,
          },
          ...this.#threads,
        ];
        this.#changed();
        return { thread: id };
      }
      case "archiveThread": {
        const { thread } = z.object({ thread: z.string() }).parse(input);
        this.#threads = this.#threads.filter(({ id }) => id !== thread);
        this.#changed();
        return { archived: thread };
      }
      default:
        return {};
    }
  }

  /**
   * The interface's screen at `path`: `/thread?row=<id>` draws the thread a row opened, as a
   * screen calling `readThread` would; any other path is the interface's own start.
   */
  screen(path: string | undefined, theme: AppTheme): string {
    const url = new URL(path ?? "/", "https://screen.invalid");
    const thread = this.#threads.find((entry) => entry.id === url.searchParams.get("row"));
    return page(
      "Thread",
      url.pathname === "/thread" && thread
        ? `<h1>${escape(thread.title)}</h1><p>${escape(thread.subtitle)}</p><p>Read with readThread on this screen.</p>`
        : `<h1>Threads from elsewhere</h1><p>Pick a thread in the sidebar.</p>`,
      theme,
    );
  }

  /** The plugin's page at `path`: the thread it names, or the list at its root. */
  page(path: string | undefined, theme: AppTheme): string {
    const id = /^\/threads\/([a-z0-9-]+)/u.exec(path ?? "/")?.[1];
    const thread = this.#threads.find((entry) => entry.id === id);
    return page(
      "Threads from elsewhere",
      thread
        ? `<h1>${escape(thread.title)}</h1><p>${escape(thread.subtitle)}</p><p data-path>${escape(path ?? "")}</p>`
        : `<h1>Threads from elsewhere</h1><ul>${this.#threads.map((entry) => `<li>${escape(entry.title)}</li>`).join("")}</ul>`,
      theme,
    );
  }
}

function page(title: string, body: string, theme: AppTheme): string {
  const document = prepareAppHtml(
    `<!doctype html><html style="font:16px system-ui;padding:24px"><head><title>${title}</title></head><body>${body}</body></html>`,
    theme,
  );
  return `data:text/html,${encodeURIComponent(document)}`;
}

/** Text a person typed (a started thread's title), as HTML. */
function escape(text: string): string {
  return text.replace(/[&<>"]/gu, (character) => `&#${character.charCodeAt(0)};`);
}

/** The mock Home's phone interface: what `ui.get` says for mobile, and `ui.activate`. */
export class MockPhoneInterface {
  readonly #builds: { build: UiBuild; layout: PhoneLayout; screens: boolean }[] = [];
  #active: string | null = null;
  readonly #changed: () => void;

  constructor(changed: () => void, layout?: PhoneLayout) {
    this.#changed = changed;
    if (layout) this.publish(layout, { createdAt: "2026-11-20T09:00:00.000Z" });
  }

  /**
   * A layout published and made active, as `ui.publish { platform: "mobile" }` does: by default
   * with its folder's screens beside it (every path draws the mock's one screen), or without.
   */
  publish(
    layout: PhoneLayout,
    {
      screens = true,
      createdAt = new Date().toISOString(),
    }: { screens?: boolean; createdAt?: string } = {},
  ): UiBuild {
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
