import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  type BrowserSessionId,
  TabIdSchema,
  type Tab,
  type TabId,
} from "@opensteer/core";
import type { TabCommand } from "@opensteer/protocol";
import { InventoryHistory } from "@opensteer/protocol/inventory-history";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { tabFixture } from "../test-support/tab-fixtures.js";
import { HttpHostClient, type WebSocketClient } from "./host-session-client.js";

/*
 * An app is told only which tabs changed since the list it holds, so one change missed, or taken in
 * twice or on top of the wrong list, would leave it wrong for good. Here agents change the Host's
 * tabs at random while the person opens, closes and looks at some, and others open closed ones
 * again elsewhere. What the Host says arrives late, out of step, or not at all, the tabs before
 * their order or after it; the Host restarts, and now and then is one too old to tell changes.
 * Whatever happened, once it is quiet the app shows exactly the Host's tabs, in the Host's order,
 * each in the session the Host has it in.
 */
const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
});

/** The same sequence for the same seed, so a failure is the same failure each time. */
function sequence(seed: number) {
  let at = seed;
  return (below: number) => (at = (at * 48_271) % 2_147_483_647) % below;
}

class TabHost {
  readonly tabs = new Map<TabId, Tab>();
  readonly closed = new Map<TabId, Tab>();
  readonly sessions = new Map<TabId, BrowserSessionId>();
  layoutRevision = 1;
  /** A Host from before it could tell changes: it refuses to be asked for them. */
  old = false;
  asked = { whole: 0, changes: 0 };
  #boot = 0;
  #count = 0;
  #opened = 0;
  #history = new InventoryHistory<{ id: string; tab: Tab; sessionId: BrowserSessionId }>();
  readonly #revisions = { tab: 1, "tab-layout": 1 };

  /** The Host process starts again: the tabs are the same, and what it sent before is forgotten. */
  restart() {
    this.#boot++;
    this.#history = new InventoryHistory();
  }
  revision(kind: "tab" | "tab-layout") {
    return `${this.#revisions[kind]}.${String(this.#boot).padStart(16, "0")}.1`;
  }
  row(tabId: TabId, title: string, generation = this.tabs.get(tabId)?.generation ?? 1) {
    const updatedAt = new Date(Date.UTC(2026, 11, 23) + ++this.#count * 1_000).toISOString();
    return tabFixture({ tabId, title, updatedAt, generation });
  }
  /** The page runs in another browser session from now on. */
  move(tabId: TabId) {
    this.sessions.set(tabId, BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`));
    this.#revisions.tab++;
  }
  open(again?: TabId) {
    const tabId = again ?? TabIdSchema.parse(`tab-${++this.#opened}`);
    const before = this.closed.get(tabId);
    const tab = this.row(tabId, `Opened ${tabId}`, (before?.generation ?? 0) + 1);
    this.closed.delete(tabId);
    this.tabs.set(tabId, tab);
    this.move(tabId);
    this.layoutRevision++;
    this.#revisions.tab++;
    this.#revisions["tab-layout"]++;
    return tab;
  }
  close(tabId: TabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    // As the Home counts: a close is one step, and opening it again another.
    this.closed.set(tabId, { ...tab, generation: tab.generation! + 1 });
    this.layoutRevision++;
    this.#revisions.tab++;
    this.#revisions["tab-layout"]++;
  }
  retitle(tabId: TabId, title: string) {
    this.tabs.set(tabId, this.row(tabId, title));
    this.#revisions.tab++;
  }
  layout() {
    const items = [...this.tabs.keys()].map((tabId) => ({ kind: "tab" as const, tabId }));
    return { revision: this.layoutRevision, items };
  }
  read({ kind, since }: { readonly kind: "tab" | "tab-layout"; readonly since?: string }) {
    if (since !== undefined && this.old)
      return { ok: false, error: { code: "bad_request", message: "Unknown.", retryable: false } };
    const revision = this.revision(kind);
    if (kind === "tab-layout")
      return {
        ok: true,
        data: {
          revision,
          data: { kind, tabs: { tabs: [], layout: this.layout(), complete: true } },
          next: null,
        },
      };
    const inventory = this.#history.record(
      [...this.tabs.values()].map((tab) => ({
        id: tab.tabId,
        tab,
        sessionId: this.sessions.get(tab.tabId)!,
      })),
    );
    const changes = since === undefined ? undefined : this.#history.changes(since, inventory);
    this.asked[changes ? "changes" : "whole"]++;
    return {
      ok: true,
      data: {
        revision,
        data: {
          kind,
          tabs: {
            tabs: (changes?.changed ?? inventory.rows).map(({ tab }) => tab),
            layout: { revision: 0, items: [] },
            complete: true,
          },
          pageSessions: Object.fromEntries(
            (changes?.changed ?? inventory.rows).map(({ id, sessionId }) => [id, sessionId]),
          ),
        },
        next: null,
        ...(this.old ? {} : { state: inventory.state }),
        ...(changes ? { removed: changes.removed } : {}),
      },
    };
  }
}

it.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "shows exactly the Host's tabs once it is quiet (%i)",
  async (seed) => {
    vi.useFakeTimers();
    const random = sequence(seed);
    const home = new TabHost();
    for (let at = 0; at < 30; at++) home.open();
    const mock = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
    /** Answers on their way, each let through by hand so any can overtake another. */
    const flying: (() => void)[] = [];
    const later = (answer: () => Response | Error) =>
      new Promise<Response>((resolve, reject) =>
        flying.push(() => {
          const answered = answer();
          if (answered instanceof Error) reject(answered);
          else resolve(answered);
        }),
      );
    let socket: ReturnType<MockPersonalHost["connect"]> | undefined;
    const command = (asked: TabCommand) => {
      const viewer = (tabId: TabId) => ({
        kind: "page",
        sessionId: home.sessions.get(tabId)!,
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
      });
      if (asked.type === "tab.activate") {
        const tab = home.tabs.get(asked.tabId as TabId);
        if (!tab) throw new TypeError("Closed");
        return { type: asked.type, tab, viewer: viewer(tab.tabId) };
      }
      if (asked.type === "tab.open") {
        const tab = home.open();
        return { type: asked.type, tab, layout: home.layout(), viewer: viewer(tab.tabId) };
      }
      if (asked.type !== "tab.close") throw new Error(`Unexpected ${asked.type}`);
      for (const tabId of asked.tabIds) home.close(tabId);
      return { type: asked.type, closed: asked.tabIds, failed: [], layout: home.layout() };
    };
    const client = new HttpHostClient({
      baseUrl: "http://home",
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/commands.dispatch")) {
          const data = command(JSON.parse(String(init?.body)) as TabCommand);
          // Done on the Host either way; now and then its answer is lost.
          return later(() =>
            random(5) === 0 ? new TypeError("Network lost") : Response.json({ ok: true, data }),
          );
        }
        const asked = JSON.parse(url.searchParams.get("input") ?? "{}") as Parameters<
          TabHost["read"]
        >[0];
        if (!url.pathname.endsWith("/resources.detail.get") || !/^tab(-layout)?$/u.test(asked.kind))
          return mock.fetch(input, init);
        // Read as it is asked, or only as it is answered: the Host's own time is as random.
        const early = random(2) === 0 ? home.read(asked) : undefined;
        return later(() =>
          random(12) === 0
            ? new TypeError("Network lost")
            : Response.json(early ?? home.read(asked)),
        );
      },
      webSocketFactory: () => {
        const connected = mock.connect();
        const deliver = connected.deliver.bind(connected);
        connected.deliver = (frame) => {
          const { revisions, type } = frame as {
            type?: string;
            revisions?: Partial<Record<PersonalResourceKind, string>>;
          };
          if (type !== "host.resource" || !revisions) return deliver(frame);
          const tabs = (["tab", "tab-layout"] as const).filter((kind) => kind in revisions);
          const known = Object.fromEntries(tabs.map((kind) => [kind, home.revision(kind)]));
          deliver({ ...(frame as object), revisions: { ...revisions, ...known } } as typeof frame);
        };
        socket = connected;
        return connected as unknown as WebSocketClient;
      },
      capabilities: ["browser-target-control-v1"],
    });
    disposals.push(() => {
      client.dispose();
      mock.dispose();
    });
    disposals.push(client.watchPersonalResource("tab", () => {}));
    disposals.push(client.watchPersonalResource("tab-layout", () => {}));
    const push = (kinds: readonly ("tab" | "tab-layout")[] = ["tab", "tab-layout"]) => {
      const attached = socket?.sent
        .map((raw) => JSON.parse(raw) as { type?: string; generation?: number })
        .findLast(({ type }) => type === "client.attach");
      if (!attached || socket?.readyState !== 1) return;
      socket.deliver({
        type: "host.resource",
        subscriptionId: "shell",
        generation: attached.generation!,
        revisions: Object.fromEntries(kinds.map((kind) => [kind, home.revision(kind)])),
      });
    };
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const quiet = async () => {
      push();
      for (let turn = 0, still = 0; still < 3; turn++) {
        if (turn > 200) throw new Error("The app never stopped reading its tabs");
        still = flying.length ? 0 : still + 1;
        for (const answer of flying.splice(0)) answer();
        // Past every wait between tries, and a socket's.
        await vi.advanceTimersByTimeAsync(still ? 31_000 : 300);
      }
    };
    const shown = () => {
      const { tabs } = client.getSnapshot();
      const rows = Object.fromEntries(
        [...tabs.rows].map(([id, tab]) => {
          const viewer = client.tabViewer(id);
          return [id, [tab.title, viewer?.kind === "page" ? viewer.sessionId : null]];
        }),
      );
      const sessions = client.getSnapshot().browserSessions.map(({ id }) => id as string);
      return {
        complete: tabs.complete,
        order: tabs.strip.ordered,
        rows,
        sessions: sessions.sort(),
      };
    };
    const held = () => ({
      complete: true,
      order: [...home.tabs.keys()],
      rows: Object.fromEntries(
        [...home.tabs].map(([id, tab]) => [id, [tab.title, home.sessions.get(id)]]),
      ),
      // None of a tab that closed, or that its page has left.
      sessions: [...home.tabs.keys()].map((id) => home.sessions.get(id) as string).sort(),
    });

    const loading = client.load();
    await quiet();
    await loading;
    expect(shown()).toEqual(held());
    for (let round = 0; round < 6; round++) {
      home.old = round === 3;
      for (let step = 0; step < 40; step++) {
        const open = [...home.tabs.keys()];
        const any = open[random(open.length)]!;
        const what = random(26);
        if (what === 25) home.move(any);
        else if (what > 22) void client.activateTab(any).catch(() => undefined);
        else if (what > 19) {
          // Also one this app is still closing: its close says nothing of the tab opened again.
          const elsewhere = [...home.closed.keys()];
          home.open(elsewhere[random(elsewhere.length || 1)]);
        } else if (what < 6) home.retitle(any, `Changed ${round}.${step}`);
        else if (what < 8) home.open();
        else if (what < 10 && open.length > 5) home.close(any);
        else if (what === 10)
          void client
            .openTab({ kind: "page", guest: true, url: "https://a.example/" })
            .catch(() => undefined);
        else if (what === 11 && client.getSnapshot().tabs.get(any)) {
          client.markLocalClosed(any);
          // As `reconcileClose` does: a close shown as done here is asked for until it is answered.
          const close = () => void client.closeTabs([any]).catch(() => setTimeout(close, 1_000));
          close();
        } else if (what === 12 && random(4) === 0) home.restart();
        else if (what === 13 && random(4) === 0) socket?.close();
        else flying.splice(random(flying.length || 1), 1)[0]?.();
        const told = random(6);
        if (told > 3) push();
        else if (told > 1) push([told === 2 ? "tab" : "tab-layout"]);
        if (random(2) === 0) await settle();
        else await vi.advanceTimersByTimeAsync(random(4) * 500);
      }
      await quiet();
      // An answer that came last may be older than what the Host said before it.
      home.retitle([...home.tabs.keys()][0]!, `Quiet ${round}`);
      await quiet();
      expect(shown(), `round ${round}`).toEqual(held());
    }
    expect(home.asked.changes).toBeGreaterThan(10);
  },
);
