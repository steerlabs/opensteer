import { withTimeout } from "@opensteer/shared/withTimeout";
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  BrowserContext as PlaywrightBrowserContext,
  CDPSession as PlaywrightCdpSession,
  Page,
  Worker,
} from "playwright-core";
import { z } from "zod";

export const tabLifecycleExtensionDirName = ".opensteer-tab-lifecycle-extension";

/**
 * Minimal MV3 extension bundled with the Linux runtime for native profiles only.
 * Permissions are strictly `tabs`, `tabGroups` and `debugger`: no host permissions, no content
 * scripts, no `externally_connectable`, no network access.
 */
const extensionManifestJson = JSON.stringify(
  {
    manifest_version: 3,
    name: "Opensteer Tab Lifecycle Helper",
    version: "0.1.0",
    permissions: ["tabs", "debugger", "tabGroups"],
    background: {
      service_worker: "sw.js",
    },
  },
  null,
  2,
);

/** The helper's service worker source; exported so its rules can be tested alone. */
export const extensionServiceWorkerJs = `// Opensteer internal tab lifecycle helper (native profiles only).
// A sleeping tab's name is the title of its own tab group, given after Chromium discarded it and
// removed when it wakes. Chromium keeps it through the discard, and no page can read or change it.
// The worker keeps no memory of its own.
// Chromium discards no tab by itself (memory pressure, Memory Saver): only the runtime does, so a
// tab's page is never replaced behind it.
// A refusal (the tab not yet in a window that can edit it) is asked again, a few times; and every
// inventory the runtime reads marks a tab it still finds discardable, whatever left it so.
function keepFromAutoDiscard(tabId, tries = 0) {
  if (typeof tabId !== "number") return;
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {
    if (tries < 5) setTimeout(() => keepFromAutoDiscard(tabId, tries + 1), 200);
  });
}
// Listening first: a tab created after this is announced, and one created before is in the query.
chrome.tabs.onCreated.addListener((tab) => keepFromAutoDiscard(tab.id));
chrome.tabs.onReplaced.addListener((addedTabId) => keepFromAutoDiscard(addedTabId));
chrome.tabs.query({}).then((tabs) => tabs.forEach((tab) => keepFromAutoDiscard(tab.id)), () => {});
globalThis.__opensteer = {
  async inventory() {
    const [tabs, targets, groups] = await Promise.all([
      chrome.tabs.query({}),
      chrome.debugger.getTargets(),
      chrome.tabGroups.query({}),
    ]);
    for (const tab of tabs) if (tab.autoDiscardable) keepFromAutoDiscard(tab.id);
    const titleByGroupId = new Map();
    for (const group of groups) titleByGroupId.set(group.id, group.title || "");
    const targetByTabId = new Map();
    for (const target of targets) {
      if (target.type === "page" && typeof target.tabId === "number") {
        targetByTabId.set(target.tabId, target.id);
      }
    }
    // The read agrees with itself only if every tab's group is among the groups read.
    const consistent = tabs.every(
      (tab) => typeof tab.groupId !== "number" || tab.groupId < 0 || titleByGroupId.has(tab.groupId),
    );
    const rows = tabs
      .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
      .map((tab) => ({
        tabId: tab.id,
        windowId: tab.windowId,
        index: tab.index,
        url: tab.url || tab.pendingUrl || "",
        title: tab.title || "",
        active: Boolean(tab.active),
        discarded: Boolean(tab.discarded),
        status: tab.status || "",
        targetId: targetByTabId.get(tab.id) ?? null,
        identity:
          typeof tab.groupId === "number" && tab.groupId >= 0
            ? titleByGroupId.get(tab.groupId) || null
            : null,
      }));
    return { consistent, rows };
  },
  async nameTab(tabId, name) {
    const tab = await chrome.tabs.get(tabId);
    if (typeof tab.groupId === "number" && tab.groupId >= 0) await chrome.tabs.ungroup(tabId);
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: name, collapsed: false });
    return true;
  },
  // Sleep in one call (Q2): the tab is named first and discarded second, so no discarded tab is
  // ever left without a name. Chromium keeps the group through the discard, also when the
  // discard gives the tab a new id; the id it answers is the tab's from then on.
  async nameAndDiscard(tabId, name) {
    const tab = await chrome.tabs.get(tabId);
    if (typeof tab.groupId === "number" && tab.groupId >= 0) await chrome.tabs.ungroup(tabId);
    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, { title: name, collapsed: false });
    const updated = await chrome.tabs.discard(tabId);
    if (!updated?.discarded || typeof updated.id !== "number") return { ok: false, newTabId: null };
    return { ok: true, newTabId: updated.id };
  },
  async unnameTab(tabId) {
    await chrome.tabs.ungroup(tabId);
    return true;
  },
  async discardByTabId(tabId) {
    const updated = await chrome.tabs.discard(tabId);
    return {
      ok: Boolean(updated?.discarded),
      newTabId: typeof updated?.id === "number" ? updated.id : null,
    };
  },
  async activateByTabId(tabId) {
    const updated = await chrome.tabs.update(tabId, { active: true });
    return {
      ok: typeof updated?.id === "number",
      tabId: typeof updated?.id === "number" ? updated.id : null,
      discarded: Boolean(updated?.discarded),
    };
  },
  // Moves a tab within its window (S2: sleeping tabs left of the private anchor, live tabs right of
  // it). A named tab moves with its own group, so its name goes with it; any other tab in that
  // group only joined it and is taken out first. Chromium keeps a discarded tab discarded, under
  // its id and name, as it moves (seen on real Chromium).
  async moveTab(tabId, index) {
    const tab = await chrome.tabs.get(tabId);
    if (typeof tab.groupId === "number" && tab.groupId >= 0) {
      const others = (await chrome.tabs.query({ groupId: tab.groupId }))
        .map((member) => member.id)
        .filter((id) => typeof id === "number" && id !== tabId);
      if (others.length > 0) await chrome.tabs.ungroup(others);
      await chrome.tabGroups.move(tab.groupId, { index });
    } else await chrome.tabs.move(tabId, { index });
    const after = await chrome.tabs.get(tabId);
    return { ok: true, tabId: after.id, index: after.index };
  },
  async removeByTabId(tabId) {
    try {
      await chrome.tabs.remove(tabId);
      return true;
    } catch {
      return false;
    }
  },
};
`;

/**
 * The longest name the runtime reads (K10); it writes only sleep names, far shorter. A longer
 * title is that row's problem: it names nothing, and the other rows stay readable.
 */
const tabNameBound = 512;

const tabEntrySchema = z.object({
  tabId: z.number().int(),
  windowId: z.number().int(),
  index: z.number().int().nonnegative(),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  discarded: z.boolean(),
  status: z.string(),
  targetId: z.string().nullable(),
  /** The title of the tab's own group: the Home surface id Opensteer named it with, or null. */
  identity: z.string().max(tabNameBound).nullable().optional().catch(null),
});

export type ChromiumTabEntry = z.infer<typeof tabEntrySchema>;

const inventorySchema = z.object({ consistent: z.boolean(), rows: z.array(tabEntrySchema) });
const discardResultSchema = z.object({
  ok: z.boolean(),
  newTabId: z.number().int().nullable(),
});
const moveResultSchema = z.object({
  ok: z.boolean(),
  tabId: z.number().int(),
  index: z.number().int(),
});
const activateResultSchema = z.object({
  ok: z.boolean(),
  tabId: z.number().int().nullable(),
  discarded: z.boolean(),
});

/** Chromium's own answer to activating a tab: which tab it activated, and whether discarded. */
export type ActivateReply = z.infer<typeof activateResultSchema>;

export function isInternalExtensionUrl(url: string | undefined): boolean {
  return typeof url === "string" && url.startsWith("chrome-extension://");
}

function extensionOriginFromUrl(url: string | undefined): string | null {
  if (typeof url !== "string") return null;
  const match = /^(chrome-extension:\/\/[^/]+)/u.exec(url);
  return match?.[1] ?? null;
}

/** Materializes the bundled MV3 lifecycle helper inside a native profile directory. */
export async function ensureTabLifecycleExtension(profileDirectory: string): Promise<string> {
  if (!path.isAbsolute(profileDirectory)) {
    throw new Error("Native profile directory must be absolute.");
  }
  const extensionDir = path.join(profileDirectory, tabLifecycleExtensionDirName);
  await mkdir(extensionDir, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(path.join(extensionDir, "manifest.json"), extensionManifestJson, { mode: 0o600 }),
    writeFile(path.join(extensionDir, "sw.js"), extensionServiceWorkerJs, { mode: 0o600 }),
  ]);
  return extensionDir;
}

/**
 * The ids Chromium gives the unpacked helper at `extensionDir`: its path's SHA-256, first 16 bytes,
 * each hex digit as a letter from a to p. Both the path as given and as resolved, since Chromium
 * may resolve links and a wrong id would read as an absent helper.
 */
export async function tabLifecycleExtensionIds(extensionDir: string): Promise<readonly string[]> {
  const idFor = (dir: string) =>
    createHash("sha256")
      .update(dir)
      .digest("hex")
      .slice(0, 32)
      .split("")
      .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
      .join("");
  const resolved = await realpath(extensionDir).catch(() => extensionDir);
  return [...new Set([idFor(extensionDir), idFor(resolved)])];
}

/** How a browser that refused the helper is told apart: asks, and the wait between them. */
const servedChecks = 3;
const servedCheckGapMs = 250;

const workerWaitMs = 5_000;
const inventoryReadAttempts = 3;
const workerCallMs = 5_000;
const cdpStepMs = 1_500;

/**
 * Private runtime bridge to the bundled MV3 lifecycle extension.
 * Detects stopped service workers via `Target.getTargets` and wakes them via
 * the private blank page before evaluating.
 */
export class ChromiumTabLifecycleBridge {
  private readonly context: PlaywrightBrowserContext;
  private readonly browserCdp: PlaywrightCdpSession;
  private readonly privatePage: Page | undefined;
  private serviceWorkerUrl: string | undefined;
  private cachedWorker: Worker | null = null;
  private wakeInFlight: Promise<void> | null = null;
  private stopped = false;
  /** Calls to the worker still running; a stop waits for them (R6). */
  private readonly working = new Set<Promise<unknown>>();

  /**
   * Nothing more is asked: a wait for the worker ends at its next step, and the stop settles once
   * every call in flight has, so no target poll or navigation of the private page follows it.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.cachedWorker = null;
    await Promise.allSettled(this.working);
  }

  constructor(
    context: PlaywrightBrowserContext,
    browserCdp: PlaywrightCdpSession,
    privatePage?: Page,
  ) {
    this.context = context;
    this.browserCdp = browserCdp;
    this.privatePage = privatePage;
  }

  /** Work the look or a call is doing; a stop waits for it (R6, TS14). */
  private track<T>(work: Promise<T>): Promise<T> {
    this.working.add(work);
    void work.catch(() => undefined).finally(() => this.working.delete(work));
    return work;
  }

  /**
   * R9, TS7: whether the browser serves the helper's own manifest at one of `ids`. A browser that
   * loaded it serves it from the moment the launch returns (20 of 20 starts of the pinned
   * Chromium, before its worker ran): "served". Only a browser that refused `--load-extension`
   * (branded Chrome) answering ERR_BLOCKED_BY_CLIENT to every id at every ask is "refused"; a
   * timeout or any other answer is "unknown", not known yet, and the look goes on to its bound.
   * The check runs within the look's `deadline` and is part of the work a stop waits for (TS14).
   */
  served(
    ids: readonly string[],
    deadline = Number.POSITIVE_INFINITY,
  ): Promise<"served" | "refused" | "unknown"> {
    return this.track(this.servedOnce(ids, deadline));
  }

  private async servedOnce(
    ids: readonly string[],
    deadline: number,
  ): Promise<"served" | "refused" | "unknown"> {
    const page = this.privatePage;
    if (!page || ids.length === 0) return "unknown";
    try {
      for (let check = 0; check < servedChecks; check++) {
        if (check > 0) await new Promise((resolve) => setTimeout(resolve, servedCheckGapMs));
        for (const id of ids) {
          const left = deadline - performance.now();
          if (this.stopped || page.isClosed() || left <= 0) return "unknown";
          const answer = await withTimeout(
            page.goto(`chrome-extension://${id}/manifest.json`),
            Math.min(cdpStepMs, left),
            { timeoutError: () => new Error("Helper manifest check timed out.") },
          ).then(
            (response) => (response?.ok() ? ("served" as const) : ("unknown" as const)),
            (error: unknown) =>
              error instanceof Error && error.message.includes("net::ERR_BLOCKED_BY_CLIENT")
                ? ("refused" as const)
                : ("unknown" as const),
          );
          if (answer !== "refused") return answer;
        }
      }
      return "refused";
    } finally {
      if (!page.isClosed())
        await withTimeout(page.goto("about:blank"), 500, {
          timeoutError: () => new Error("Helper anchor reset timed out."),
        }).catch(() => undefined);
    }
  }

  /** TS7: what the browser lists that could be the helper, for the line a missing helper writes. */
  async listed(): Promise<readonly { type: string; url: string }[]> {
    const response = (await withTimeout(this.browserCdp.send("Target.getTargets"), cdpStepMs, {
      timeoutError: () => new Error("Helper Target.getTargets timed out."),
    })) as { targetInfos?: readonly { type?: string; url?: string }[] };
    return (response.targetInfos ?? [])
      .filter(
        (target) =>
          target.type === "service_worker" ||
          target.type === "background_page" ||
          (typeof target.url === "string" && target.url.startsWith("chrome-extension://")),
      )
      .map((target) => ({ type: String(target.type), url: String(target.url).slice(0, 200) }));
  }

  private async runningServiceWorkerTarget(timeoutMs = cdpStepMs): Promise<string | null> {
    const response = (await withTimeout(this.browserCdp.send("Target.getTargets"), timeoutMs, {
      timeoutError: () => new Error("Helper Target.getTargets timed out."),
    })) as {
      targetInfos?: readonly { type?: string; url?: string }[];
    };
    const match = (response.targetInfos ?? []).find(
      (target) =>
        target.type === "service_worker" &&
        typeof target.url === "string" &&
        (this.serviceWorkerUrl
          ? target.url === this.serviceWorkerUrl
          : target.url.startsWith("chrome-extension://") && target.url.endsWith("/sw.js")),
    );
    if (match?.url) {
      this.serviceWorkerUrl = match.url;
      return match.url;
    }
    return null;
  }

  private async wakeServiceWorker(remainingMs: number): Promise<void> {
    if (!this.privatePage || this.privatePage.isClosed() || remainingMs <= 0) return;
    if (this.wakeInFlight) {
      await withTimeout(this.wakeInFlight, Math.max(100, remainingMs), {
        timeoutError: () => new Error("Helper wake wait timed out."),
      }).catch(() => undefined);
      return;
    }
    const run = this.wakeServiceWorkerOnce(remainingMs).finally(() => {
      if (this.wakeInFlight === run) this.wakeInFlight = null;
    });
    this.wakeInFlight = run;
    await run;
  }

  private async wakeServiceWorkerOnce(remainingMs: number): Promise<void> {
    if (this.stopped || !this.privatePage || this.privatePage.isClosed() || remainingMs <= 0)
      return;
    const stepMs = Math.max(100, Math.min(cdpStepMs, remainingMs));
    const origin =
      extensionOriginFromUrl(this.serviceWorkerUrl) ??
      extensionOriginFromUrl(
        this.context
          .serviceWorkers()
          .find((candidate) => candidate.url().endsWith("/sw.js"))
          ?.url(),
      );
    if (!origin) {
      await withTimeout(this.privatePage.goto("about:blank"), stepMs, {
        timeoutError: () => new Error("Helper blank anchor navigation timed out."),
      }).catch(() => undefined);
      return;
    }
    let session: PlaywrightCdpSession | undefined;
    const stopped = () => {
      if (this.stopped) throw new Error("The tab lifecycle helper was stopped.");
    };
    try {
      await withTimeout(this.privatePage.goto(`${origin}/manifest.json`), stepMs, {
        timeoutError: () => new Error("Helper manifest navigation timed out."),
      }).catch(() => undefined);
      stopped();
      const attaching = this.context.newCDPSession(this.privatePage);
      session = await withTimeout(attaching, stepMs, {
        timeoutError: () => {
          // TS14: a debugger session that arrives after its wait is let go of at once.
          void attaching.then(
            (late) => late.detach().catch(() => undefined),
            () => undefined,
          );
          return new Error("Helper CDP attach timed out.");
        },
      });
      stopped();
      await withTimeout(session.send("ServiceWorker.enable"), stepMs, {
        timeoutError: () => new Error("Helper ServiceWorker.enable timed out."),
      });
      stopped();
      await withTimeout(
        session.send("ServiceWorker.startWorker", { scopeURL: `${origin}/` }),
        stepMs,
        {
          timeoutError: () => new Error("Helper ServiceWorker.startWorker timed out."),
        },
      );
    } catch {
      // Best effort: ensureWorker continues polling until deadline.
    } finally {
      await withTimeout(session?.detach() ?? Promise.resolve(), 500, {
        timeoutError: () => new Error("Helper CDP detach timed out."),
      }).catch(() => undefined);
      if (!this.privatePage.isClosed()) {
        await withTimeout(this.privatePage.goto("about:blank"), 500, {
          timeoutError: () => new Error("Helper anchor reset timed out."),
        }).catch(() => undefined);
      }
    }
  }

  private async ensureWorker(): Promise<Worker> {
    const deadline = Date.now() + workerWaitMs;
    let woke = false;
    while (Date.now() < deadline && !this.stopped) {
      const remaining = deadline - Date.now();
      const runningUrl = await this.runningServiceWorkerTarget(
        Math.max(100, Math.min(cdpStepMs, remaining)),
      ).catch(() => null);
      if (this.stopped) break;
      if (!runningUrl && !woke) {
        woke = true;
        await this.wakeServiceWorker(deadline - Date.now());
      }
      if (Date.now() >= deadline) break;
      const worker = this.context
        .serviceWorkers()
        .find((candidate) =>
          runningUrl
            ? candidate.url() === runningUrl
            : this.serviceWorkerUrl
              ? candidate.url() === this.serviceWorkerUrl
              : candidate.url().startsWith("chrome-extension://") &&
                candidate.url().endsWith("/sw.js"),
        );
      if (worker && runningUrl) {
        const ready = await withTimeout(
          worker.evaluate(
            () =>
              typeof (globalThis as { __opensteer?: unknown }).__opensteer === "object" &&
              (globalThis as { __opensteer?: unknown }).__opensteer !== null,
          ),
          Math.max(100, Math.min(1_000, deadline - Date.now())),
          { timeoutError: () => new Error("Helper worker readiness timed out.") },
        ).catch(() => false);
        if (ready) {
          this.serviceWorkerUrl = worker.url();
          this.cacheWorker(worker);
          return worker;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error("Opensteer tab lifecycle helper worker did not become ready.");
  }

  private cacheWorker(worker: Worker): void {
    if (this.cachedWorker === worker) return;
    this.cachedWorker = worker;
    worker.once?.("close", () => {
      if (this.cachedWorker === worker) this.cachedWorker = null;
    });
  }

  /**
   * A read is retried once. A change (discard, activate, remove) is retried only when the worker
   * could not be reached: once it was asked, a failure or timeout is an unknown outcome the caller
   * resolves from the inventory, never a second request (Rule B).
   */
  private callWorker<T>(
    fn: (worker: Worker) => Promise<T>,
    kind: "read" | "change" = "read",
  ): Promise<T> {
    return this.track(this.callWorkerOnce(fn, kind));
  }

  private async callWorkerOnce<T>(
    fn: (worker: Worker) => Promise<T>,
    kind: "read" | "change",
  ): Promise<T> {
    if (this.stopped) throw new Error("The tab lifecycle helper was stopped.");
    if (this.cachedWorker && !this.context.serviceWorkers().includes(this.cachedWorker)) {
      this.cachedWorker = null;
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      let worker: Worker | null = null;
      try {
        worker = this.cachedWorker ?? (await this.ensureWorker());
        if (this.stopped) throw new Error("The tab lifecycle helper was stopped.");
        return await withTimeout(fn(worker), workerCallMs, {
          timeoutError: () => new Error("Opensteer tab lifecycle helper call timed out."),
        });
      } catch (error) {
        if (this.cachedWorker === worker) this.cachedWorker = null;
        if (this.stopped || (worker && kind === "change")) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  /**
   * The one reading of Chromium's tabs (K1): rows only from a read that agrees with itself (every
   * tab's group among the groups read); otherwise read again, and then throw: "not known".
   */
  async inventory(deadline = Number.POSITIVE_INFINITY): Promise<readonly ChromiumTabEntry[]> {
    for (
      let attempt = 0;
      attempt < inventoryReadAttempts && (attempt === 0 || performance.now() < deadline);
      attempt++
    ) {
      const raw = await this.callWorker((worker) =>
        worker.evaluate(() =>
          (
            globalThis as unknown as { __opensteer: { inventory(): Promise<unknown> } }
          ).__opensteer.inventory(),
        ),
      );
      const read = inventorySchema.parse(raw);
      if (read.consistent) return read.rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("The tab inventory did not agree with itself.");
  }

  /** Discards a tab; the id Chromium answers is the tab's id afterwards (it may be new). */
  async discardByTabId(tabId: number): Promise<number | null> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          (id) =>
            (
              globalThis as unknown as {
                __opensteer: { discardByTabId(tabId: number): Promise<unknown> };
              }
            ).__opensteer.discardByTabId(id),
          tabId,
        ),
      "change",
    );
    const parsed = discardResultSchema.parse(raw);
    return parsed.ok ? parsed.newTabId : null;
  }

  async activateByTabId(tabId: number): Promise<ActivateReply> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          (id) =>
            (
              globalThis as unknown as {
                __opensteer: { activateByTabId(tabId: number): Promise<unknown> };
              }
            ).__opensteer.activateByTabId(id),
          tabId,
        ),
      "change",
    );
    return activateResultSchema.parse(raw);
  }

  async nameTab(tabId: number, name: string): Promise<boolean> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          ([id, title]) =>
            (
              globalThis as unknown as {
                __opensteer: { nameTab(tabId: number, name: string): Promise<unknown> };
              }
            ).__opensteer.nameTab(id, title),
          [tabId, name] as const,
        ),
      "change",
    );
    return raw === true;
  }

  /** Names a tab, then discards it; its id afterwards, or null. */
  async nameAndDiscard(tabId: number, name: string): Promise<number | null> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          ([id, title]) =>
            (
              globalThis as unknown as {
                __opensteer: { nameAndDiscard(tabId: number, name: string): Promise<unknown> };
              }
            ).__opensteer.nameAndDiscard(id, title),
          [tabId, name] as const,
        ),
      "change",
    );
    const parsed = discardResultSchema.parse(raw);
    return parsed.ok ? parsed.newTabId : null;
  }

  /** Takes a woken tab out of its group: a tab has a name only while it sleeps. */
  async unnameTab(tabId: number): Promise<boolean> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          (id) =>
            (
              globalThis as unknown as {
                __opensteer: { unnameTab(tabId: number): Promise<unknown> };
              }
            ).__opensteer.unnameTab(id),
          tabId,
        ),
      "change",
    );
    return raw === true;
  }

  /** Moves a tab (with its own group, when it is alone in it) to `index`; -1 is the right end. */
  async moveTab(tabId: number, index: number): Promise<{ tabId: number; index: number } | null> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          ([id, to]) =>
            (
              globalThis as unknown as {
                __opensteer: { moveTab(tabId: number, index: number): Promise<unknown> };
              }
            ).__opensteer.moveTab(id, to),
          [tabId, index] as const,
        ),
      "change",
    );
    const parsed = moveResultSchema.safeParse(raw);
    return parsed.success && parsed.data.ok
      ? { tabId: parsed.data.tabId, index: parsed.data.index }
      : null;
  }

  async removeByTabId(tabId: number): Promise<boolean> {
    const raw = await this.callWorker(
      (worker) =>
        worker.evaluate(
          (id) =>
            (
              globalThis as unknown as {
                __opensteer: { removeByTabId(tabId: number): Promise<unknown> };
              }
            ).__opensteer.removeByTabId(id),
          tabId,
        ),
      "change",
    );
    return raw === true;
  }
}
