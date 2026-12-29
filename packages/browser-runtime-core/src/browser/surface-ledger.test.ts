import { withTimeout } from "@opensteer/shared/withTimeout";
import { browserPersonalTabUrlMaxLength } from "@opensteer/protocol/browser";
import { describe, expect, it, vi } from "vitest";
import {
  FakeContext,
  FakePage,
  flushMicrotasks,
  withoutTitleSamples,
} from "../test-support/fakes.js";
import { PageFavicon } from "./favicon.js";
import { PageOwnership } from "./page-ownership.js";
import { SurfaceLedger, type SurfaceLedgerEvent } from "./surface-ledger.js";

/** The agent-cursor observer an announced page installs, after its events and size. */
const scriptTargetSetup = [
  { method: "Runtime.enable" },
  {
    method: "Runtime.addBinding",
    parameters: {
      name: expect.stringMatching(/^opensteerTarget_[0-9a-f]{32}$/),
      executionContextName: expect.stringMatching(/^opensteer-targets-/),
    },
  },
  {
    method: "Page.addScriptToEvaluateOnNewDocument",
    parameters: {
      source: expect.any(String),
      worldName: expect.stringMatching(/^opensteer-targets-/),
      runImmediately: true,
    },
  },
];

describe("SurfaceLedger", () => {
  it.each(["rejects", "hangs"])(
    "sleeps a tab at its destroy request and never returns that page to service when its close %s",
    async (failure) => {
      vi.useFakeTimers();
      const page = new FakePage({ url: "https://close.test/" });
      page.captureRestore = async () => ({ saved: true });
      const release = vi.fn();
      const context = new FakeContext([page]);
      const ledger = new SurfaceLedger(context, { releaseTarget: release });
      await ledger.start();
      await vi.advanceTimersByTimeAsync(0);
      const record = [...ledger.policyRecords()][0]!;
      const live = record.live!;
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((event) => events.push(event));
      const closing = Promise.withResolvers<void>();
      const close = vi.spyOn(page, "close").mockImplementation(() => closing.promise);
      const create = vi.spyOn(context, "createPage");
      try {
        const sleeping = ledger.sleep(record.id, () => null);
        await vi.advanceTimersByTimeAsync(0);
        expect(close).toHaveBeenCalledOnce();
        // The destroy request is irreversible: the tab sleeps now, whatever the engine answers.
        expect(record.live).toBeNull();
        expect(ledger.stateOf(record.id)).toBe("suspended");
        // Released as asleep: the tab keeps its place in any lineage, for its own wake (run 12).
        expect(release).toHaveBeenCalledExactlyOnceWith(live.targetId, true);
        if (failure === "rejects") closing.reject(new Error("Close refused"));
        await vi.advanceTimersByTimeAsync(2_000);
        // Past its bound the sleep answers, its page still closing.
        expect(await sleeping).toBe(true);
        // Anything that still reaches the old page dies with it, so no tab shows it.
        page.navigate("https://after-close.test/", "Lost with the page");
        expect(ledger.stateOf(record.id)).toBe("suspended");
        expect(ledger.binding(record.id)).toBeNull();
        const early = ledger.wake(record.id);
        const refused = expect(early).rejects.toMatchObject({
          code: "conflict",
          retryable: true,
          reason: "tab-still-closing",
        });
        await vi.advanceTimersByTimeAsync(2_000);
        await refused;
        expect(create, "No second page while the first may live").not.toHaveBeenCalled();
        page.crash();
        const next = await ledger.wake(record.id);
        expect(next.surface.url).toBe("https://close.test/");
        expect(next.page).not.toBe(page);
        expect(create).toHaveBeenCalledOnce();
        expect(
          events.filter((event) => event.type === "changed" && event.change === "closed"),
        ).toEqual([]);
      } finally {
        closing.resolve();
        close.mockRestore();
        await ledger.close();
        vi.useRealTimers();
      }
    },
  );
  it("rechecks engine protections after capture and allows a noopener sibling", async () => {
    const page = new FakePage({ url: "https://parent.test/" });
    const popup = new FakePage({ url: "https://popup.test/", opener: page });
    const ledger = new SurfaceLedger(new FakeContext([page, popup]));
    await ledger.start();
    const record = [...ledger.policyRecords()].find((record) => record.live?.page === page)!;
    try {
      expect(await ledger.sleep(record.id, () => null)).toBe(false);
      popup.hasOpenerAccess = () => false;
      page.captureRestore = async () => {
        page.keepAwake = () => "download";
        return {};
      };
      expect(await ledger.sleep(record.id, () => null)).toBe(false);
      expect(record.live).not.toBeNull();
      page.captureRestore = async () => ({});
      page.keepAwake = () => null;
      let openerReads = 0;
      page.hasOpenerAccess = () => {
        if (++openerReads === 2) page.keepAwake = () => "upload";
        return false;
      };
      expect(await ledger.sleep(record.id, () => null)).toBe(false);
      expect(record.live).not.toBeNull();
      page.hasOpenerAccess = () => false;
      page.keepAwake = () => null;
      expect(await ledger.sleep(record.id, () => null)).toBe(true);
    } finally {
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });
  it.each([
    ["does not answer in time", () => new Promise<never>(() => undefined)],
    ["is lost on the way", () => Promise.reject(new Error("Frame navigated."))],
  ])("tries a later sleep again when its question to the page %s", async (_how, silence) => {
    vi.useFakeTimers();
    const page = new FakePage({ url: "https://busy.test/" });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    const record = [...ledger.policyRecords()][0]!;
    try {
      page.captureRestore = silence;
      const sleeping = ledger.sleep(record.id, () => null);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await sleeping).toBe(false);
      expect(record).toMatchObject({ lastRefusal: "capture-failed", unrestorable: false });
      page.captureRestore = async () => ({ saved: true });
      expect(await ledger.sleep(record.id, () => null)).toBe(true);
      expect(record.restore?.engine).toEqual({ saved: true });
    } finally {
      vi.useRealTimers();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });
  it("leaves a page alone that says itself it cannot be restored", async () => {
    const page = new FakePage({ url: "https://large.test/" });
    page.captureRestore = async () => null;
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    const record = [...ledger.policyRecords()][0]!;
    try {
      expect(await ledger.sleep(record.id, () => null)).toBe(false);
      expect(record).toMatchObject({ lastRefusal: "unrestorable", unrestorable: true });
    } finally {
      await ledger.close();
    }
  });
  it.each([
    ["the tab itself wakes with its state", "restored", true],
    ["a fresh page opens at its address", "fresh", false],
    ["it slept with nothing to restore", "address", false],
  ] as const)(
    "tells the router of a sleep and of its own wake, from its own record: %s (run 12)",
    async (_case, how, itself) => {
      const page = new FakePage({ url: "https://lineage.test/" });
      if (how !== "address") page.captureRestore = async () => ({ saved: true });
      const context = new FakeContext([page]);
      const claimTarget = vi.fn();
      const releaseTarget = vi.fn();
      const ledger = new SurfaceLedger(context, { claimTarget, releaseTarget });
      await ledger.start();
      await flushMicrotasks();
      const id = ledger.snapshot()[0]!.id;
      const slept = await page.targetId();
      try {
        expect(await ledger.sleep(id, () => null)).toBe(true);
        // Only a tab that can wake as itself keeps a place: with nothing to restore, it holds none.
        if (how === "address") expect(releaseTarget).toHaveBeenCalledExactlyOnceWith(slept);
        else expect(releaseTarget).toHaveBeenCalledExactlyOnceWith(slept, true);
        if (how === "fresh") {
          const create = context.createPage.bind(context);
          vi.spyOn(context, "createPage").mockImplementation(async (options) => {
            const created = await create(options);
            Object.assign(created, { openedFresh: true });
            return created;
          });
        }
        claimTarget.mockClear();
        const woken = await ledger.wake(id);
        expect(claimTarget).toHaveBeenCalledExactlyOnceWith(woken.targetId, undefined, {
          from: slept,
          itself,
        });
      } finally {
        await ledger.closeOwnedPages();
        await ledger.close();
      }
    },
  );
  it.each([
    ["its captured state is kept", false, true],
    ["its captured state was evicted under the restore budget", true, false],
  ] as const)(
    "wakes a tab slept as the Mac's launcher sleeps it (history and session storage captured) as itself only while %s (run 12)",
    async (_case, evict, itself) => {
      const page = new FakePage({ url: "https://mac.test/form" });
      // Shaped as `ElectronPageRestore`: the history entries with Blink page state, the index,
      // and the origin's session storage.
      page.captureRestore = async () => ({
        entries: [{ url: "https://mac.test/form", title: "Form", pageState: "AAAA" }],
        index: 0,
        sessionStorage: { origin: "https://mac.test", items: [["draft", "kept"]] },
      });
      const context = new FakeContext([page]);
      const claimTarget = vi.fn();
      const releaseTarget = vi.fn();
      const ledger = new SurfaceLedger(context, { claimTarget, releaseTarget });
      await ledger.start();
      await flushMicrotasks();
      const id = ledger.snapshot()[0]!.id;
      const slept = await page.targetId();
      try {
        expect(await ledger.sleep(id, () => null)).toBe(true);
        expect(releaseTarget).toHaveBeenCalledExactlyOnceWith(slept, true);
        if (evict) {
          const record = [...ledger.policyRecords()].find((entry) => entry.id === id)!;
          ledger.releaseRestore(record);
          // The eviction ends its place at once.
          expect(releaseTarget).toHaveBeenLastCalledWith(slept);
        }
        claimTarget.mockClear();
        const woken = await ledger.wake(id);
        expect(claimTarget).toHaveBeenCalledExactlyOnceWith(woken.targetId, undefined, {
          from: slept,
          itself,
        });
      } finally {
        await ledger.closeOwnedPages();
        await ledger.close();
      }
    },
  );

  it("ends a sleeping tab's place as soon as its close begins, before the close is confirmed (run 12)", async () => {
    const page = new FakePage({ url: "https://close.test/" });
    page.captureRestore = async () => ({ saved: true });
    const releaseTarget = vi.fn();
    const context = new FakeContext([page]);
    const ledger = new SurfaceLedger(context, { releaseTarget });
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    const slept = await page.targetId();
    const released = vi.fn(() => new Promise<never>(() => undefined));
    Object.assign(context, { releaseRestore: released });
    try {
      expect(await ledger.sleep(id, () => null)).toBe(true);
      releaseTarget.mockClear();
      const closing = ledger.closeSurface(id).catch(() => undefined);
      await flushMicrotasks();
      expect(releaseTarget).toHaveBeenCalledWith(slept);
      void closing;
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });
  it("binds a URL-only wake while the restored navigation is still pending", async () => {
    const url = "https://slow-wake.test/";
    const context = new FakeContext([new FakePage({ url })]);
    const ledger = new SurfaceLedger(context);
    const load = Promise.withResolvers<void>();
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      expect(await ledger.sleep(id, () => null)).toBe(true);
      const create = context.createPage.bind(context);
      const started = vi.fn(() => load.promise);
      vi.spyOn(context, "createPage").mockImplementation(async (options) => {
        const next = await create(options);
        (next as FakePage).cdpSession.responses.set("Page.navigate", started);
        return next;
      });
      const binding = await withTimeout(ledger.wake(id), 1000, {
        timeoutError: () => new Error("Wake waited for the network"),
      });
      expect(binding.targetId).toBeTruthy();
      expect(started).toHaveBeenCalledOnce();
      expect(ledger.toRecord(id)).toMatchObject({ pendingUrl: url, state: "live" });
    } finally {
      load.resolve();
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("sleeps a lease without closing its record and wakes once with the same identity", async () => {
    const page = new FakePage({ url: "https://sleep.test/", title: "Keep me" });
    const context = new FakeContext([page]);
    const ledger = new SurfaceLedger(context);
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));
    await ledger.start();
    await flushMicrotasks();
    const before = ledger.snapshot()[0]!;
    const oldTargetId = await page.targetId();
    const revision = ledger.inventoryRevision;
    const metrics = { width: 800, height: 600, deviceScaleFactor: 1, mobile: false };
    await ledger.agentMetrics(await page.targetId(), metrics);
    try {
      expect(await ledger.sleep(before.id, () => null)).toBe(true);
      expect(ledger.binding(before.id)).toBeNull();
      expect(ledger.surfaceIdForTarget(oldTargetId)).toBe(before.id);
      expect(ledger.stateOf(before.id)).toBe("suspended");
      expect(ledger.snapshot()[0]).toMatchObject({
        id: before.id,
        title: "Keep me",
        url: before.url,
        state: "suspended",
      });
      expect(ledger.inventoryRevision).toBe(revision);
      expect(events.filter((e) => e.type === "changed" && e.change === "closed")).toEqual([]);
      const create = vi.spyOn(context, "createPage");
      // Each caller returns only after the tab is announced live (finding 10); only what the wake
      // itself announces counts (V2).
      events.length = 0;
      const announced = () =>
        events.some(
          (event) =>
            event.type === "changed" &&
            event.change === "updated" &&
            event.surface.id === before.id &&
            event.surface.state === "live",
        );
      const seen = (wake: ReturnType<typeof ledger.wake>) =>
        wake.then((binding) => {
          expect(announced()).toBe(true);
          return binding;
        });
      const [first, second] = await Promise.all([
        seen(ledger.wake(before.id)),
        seen(ledger.wake(before.id)),
      ]);
      expect(first).toEqual(second);
      // A wake never says the tab is suspended: the controller would tear the tab's input down.
      expect(
        events.filter(
          (event) =>
            event.type === "changed" &&
            event.surface.id === before.id &&
            event.surface.state === "suspended",
        ),
      ).toEqual([]);
      expect(ledger.surfaceIdForTarget(oldTargetId)).toBeUndefined();
      expect(ledger.surfaceIdForTarget(first.targetId)).toBe(before.id);
      expect(await ledger.resolveTarget(first.targetId)).toBe(true);
      expect(create).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot()[0]).toMatchObject({
        id: before.id,
        order: before.order,
        openerId: before.openerId,
        sizedByAgent: true,
        state: "live",
      });
      expect(ledger.snapshot()[0]!.documentId).not.toBe(before.documentId);
      expect(ledger.viewportOf(before.id)).toEqual({ width: 800, height: 600 });
      expect(ledger.inventoryRevision).toBe(revision);
    } finally {
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("refuses only this pass when the freeze fails, and the tab sleeps restorably on the next", async () => {
    const page = new FakePage({ url: "https://freeze.test/" });
    let fails = true;
    Object.assign(page, {
      captureRestore: async () => ({ saved: true }),
      freeze: async () => {
        if (fails) throw new Error("Tab freeze timed out.");
        return async () => {};
      },
    });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      expect(await ledger.sleep(id, () => null)).toBe(false);
      fails = false;
      expect(await ledger.sleep(id, () => null)).toBe(true);
      // Restorable: it sleeps as itself, the engine's saved state kept for its wake.
      expect(
        (
          ledger as unknown as { records: Map<string, { restore?: { engine: unknown } }> }
        ).records.get(id)?.restore?.engine,
      ).toEqual({ saved: true });
    } finally {
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("decides a sleep on a frozen page, thaws it when the sleep does not go ahead, and lets a last-resort protection give way only to the last resort (V1)", async () => {
    const page = new FakePage({ url: "https://protect.test/" });
    const steps: string[] = [];
    let reason: string | null = null;
    Object.assign(page, {
      keepAwake: () => {
        steps.push(`read:${reason ?? "none"}`);
        return reason;
      },
      freeze: async () => {
        steps.push("freeze");
        return async () => {
          steps.push("thaw");
        };
      },
    });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      // A protection that starts after the first read is read again on the frozen page.
      const keepAwake = page.keepAwake!.bind(page);
      let reads = 0;
      page.keepAwake = () => {
        if (++reads === 2) reason = "capturing";
        return keepAwake();
      };
      expect(await ledger.sleep(id, () => null)).toBe(false);
      expect(steps).toEqual(["read:none", "freeze", "read:capturing", "thaw"]);
      // Not known is not unprotected, in every pass.
      steps.length = 0;
      reason = "unknown";
      expect(await ledger.sleep(id, () => null, { lastResort: true })).toBe(false);
      // A last-resort protection: refused by an ordinary pass, taken by the last resort.
      reason = "notifications";
      expect(await ledger.sleep(id, () => null)).toBe(false);
      reason = "capturing";
      expect(await ledger.sleep(id, () => null, { lastResort: true })).toBe(false);
      reason = "notifications";
      expect(await ledger.sleep(id, () => null, { lastResort: true })).toBe(true);
      expect(ledger.stateOf(id)).toBe("suspended");
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });

  it("waits for a woken page's load only as long as its operation, and says at once when the tab went back to sleep (V3)", async () => {
    const page = new FakePage({ url: "https://load.test/" });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      // The fake page never reports itself complete: only the operation's end stops the wait.
      const cancelled = new AbortController();
      const waiting = ledger.documentLoaded(id, 15_000, cancelled.signal);
      const started = performance.now();
      cancelled.abort();
      await expect(waiting).rejects.toMatchObject({ reason: "browser-command-cancelled" });
      expect(performance.now() - started).toBeLessThan(1_000);
      // A tab asleep again is said at once, not waited for.
      expect(await ledger.sleep(id, () => null)).toBe(true);
      const asked = performance.now();
      expect(await ledger.documentLoaded(id, 15_000)).toBe("asleep");
      expect(performance.now() - asked).toBeLessThan(1_000);
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });

  it("ends a load wait at a cancel while its page does not answer, never a poll later", async () => {
    const page = new FakePage({ url: "https://silent.test/" });
    page.cdpSession.responses.set("Runtime.evaluate", () => new Promise(() => {}));
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      const cancelled = new AbortController();
      const waiting = ledger.documentLoaded(id, 15_000, cancelled.signal);
      await vi.waitFor(() =>
        expect(page.cdpSession.sent.some((entry) => entry.method === "Runtime.evaluate")).toBe(
          true,
        ),
      );
      const asked = performance.now();
      cancelled.abort();
      await expect(waiting).rejects.toMatchObject({ reason: "browser-command-cancelled" });
      expect(performance.now() - asked).toBeLessThan(300);
      // And a short wait ends at its own bound, not a page read later.
      const started = performance.now();
      expect(await ledger.documentLoaded(id, 200)).toBe("loading");
      expect(performance.now() - started).toBeLessThan(600);
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });

  it("takes a page showing a dialog as loaded at once: its document cannot answer until the dialog closes", async () => {
    const page = new FakePage({ url: "https://dialog.test/" });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      // The fake page never says it is complete, as a page blocked by its dialog does not.
      page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Sure?", type: "confirm" });
      await flushMicrotasks();
      const asked = performance.now();
      expect(await ledger.documentLoaded(id, 15_000)).toBe("loaded");
      expect(performance.now() - asked).toBeLessThan(1_000);
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });

  it("keeps no closed target in a sleeping lineage when the page's sleep cannot keep the tab as itself (finding 10)", async () => {
    const page = new FakePage({ url: "https://no-helper.test/" });
    Object.assign(page, {
      captureRestore: async () => ({ kind: "chromium-discard", tokenId: "token", url: page.url() }),
      sleepsAsItself: () => false,
    });
    const releaseTarget = vi.fn();
    const ledger = new SurfaceLedger(new FakeContext([page]), { releaseTarget });
    await ledger.start();
    await flushMicrotasks();
    const id = ledger.snapshot()[0]!.id;
    try {
      expect(await ledger.sleep(id, () => null)).toBe(true);
      expect(releaseTarget).toHaveBeenCalledWith(await page.targetId());
      expect(releaseTarget).not.toHaveBeenCalledWith(expect.anything(), true);
    } finally {
      await ledger.closeOwnedPages().catch(() => undefined);
      await ledger.close().catch(() => undefined);
    }
  });

  it.each(["demand", "document", "dialog", "close"])(
    "aborts capture when %s arrives",
    async (kind) => {
      const page = new FakePage({ url: "https://capture.test/" });
      const captured = Promise.withResolvers<unknown | null>();
      const started = Promise.withResolvers<void>();
      Object.assign(page, {
        captureRestore: () => {
          started.resolve();
          return captured.promise;
        },
      });
      const ledger = new SurfaceLedger(new FakeContext([page]));
      await ledger.start();
      const id = ledger.snapshot()[0]!.id;
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((e) => events.push(e));
      let using: Promise<void> | undefined;
      try {
        const sleeping = ledger.sleep(id, (r) => (r.live?.dialog ? "dialog" : null));
        await withTimeout(started.promise, 1000, {
          timeoutError: () => new Error("Capture never started"),
        });
        if (kind === "demand")
          using = ledger.use(id, async () => {
            expect(page.isClosed()).toBe(false);
          });
        if (kind === "document") page.navigate("https://new.test/", "New");
        if (kind === "dialog")
          page.cdpSession.emit("Page.javascriptDialogOpening", { type: "alert", message: "Hold" });
        if (kind === "close") await ledger.closeSurface(id);
        captured.resolve({});
        expect(await sleeping).toBe(false);
        await using;
        expect(events.filter((e) => e.type === "changed" && e.change === "closed")).toHaveLength(
          kind === "close" ? 1 : 0,
        );
        if (kind !== "close") expect(ledger.binding(id)?.page).toBe(page);
      } finally {
        captured.resolve(null);
        await ledger.close();
      }
    },
  );
  it.each(["suspended", "resuming"])(
    "closes a %s record once without leaking a page",
    async (state) => {
      const page = new FakePage({ url: "https://close.test/" });
      const context = new FakeContext([page]);
      const ledger = new SurfaceLedger(context);
      await ledger.start();
      const id = ledger.snapshot()[0]!.id;
      await ledger.sleep(id, () => null);
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((e) => events.push(e));
      const creating = Promise.withResolvers<FakePage>();
      const started = Promise.withResolvers<void>();
      const create = vi.spyOn(context, "createPage").mockImplementation(() => {
        started.resolve();
        return creating.promise;
      });
      let waking: Promise<unknown> | undefined;
      try {
        if (state === "resuming") {
          waking = ledger.wake(id);
          void waking.catch(() => undefined);
          await withTimeout(started.promise, 1000, {
            timeoutError: () => new Error("Wake never created a page"),
          });
        }
        await ledger.closeSurface(id);
        const next = new FakePage();
        creating.resolve(next);
        if (waking) {
          await expect(waking).rejects.toMatchObject({ code: "not_found" });
          expect(next.isClosed()).toBe(true);
        }
        expect(create).toHaveBeenCalledTimes(state === "resuming" ? 1 : 0);
        expect(ledger.snapshot()).toEqual([]);
        expect(events.filter((e) => e.type === "changed" && e.change === "closed")).toHaveLength(1);
      } finally {
        creating.resolve(new FakePage());
        await ledger.close();
      }
    },
  );
  it.each(["createPage", "Page.enable", "Page.getFrameTree", "Emulation.setDeviceMetricsOverride"])(
    "keeps a failed %s wake suspended and permits a new address wake",
    async (failure) => {
      const page = new FakePage({ url: "https://retry.test/" });
      const context = new FakeContext([page]);
      const ledger = new SurfaceLedger(context);
      await ledger.start();
      const id = ledger.snapshot()[0]!.id;
      await ledger.sleep(id, () => null);
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((event) => events.push(event));
      const failedPage = new FakePage();
      let lateClose: (() => void) | undefined;
      const onClose = failedPage.onClose.bind(failedPage);
      vi.spyOn(failedPage, "onClose").mockImplementation((listener) => {
        lateClose = listener;
        onClose(listener);
      });
      const create = vi.spyOn(context, "createPage").mockImplementationOnce(async () => {
        if (failure === "createPage") throw new Error("wake refused");
        failedPage.cdpSession.responses.set(failure, () => {
          throw new Error("wake refused");
        });
        context.addPage(failedPage);
        return failedPage;
      });
      try {
        await expect(ledger.wake(id)).rejects.toMatchObject({
          code: "conflict",
          retryable: true,
          cause: { message: "wake refused" },
        });
        expect(ledger.stateOf(id)).toBe("suspended");
        expect(ledger.snapshot()).toMatchObject([
          { id, state: "suspended", url: "https://retry.test/" },
        ]);
        expect(
          events.filter((event) => event.type === "changed" && event.change === "closed"),
        ).toEqual([]);
        if (failure !== "createPage") expect(failedPage.isClosed()).toBe(true);
        const resumed = await ledger.wake(id);
        expect(resumed.surface.id).toBe(id);
        expect(create).toHaveBeenCalledTimes(2);
        expect((resumed.page as FakePage).cdpSession.sent).toContainEqual({
          method: "Page.navigate",
          parameters: { url: "https://retry.test/" },
        });
        lateClose?.();
        await flushMicrotasks();
        expect(ledger.binding(id)?.page).toBe(resumed.page);
        expect(ledger.surfaceIdForTarget(await failedPage.targetId())).toBeUndefined();
        expect(ledger.surfaceIdForTarget(resumed.targetId)).toBe(id);
        await ledger.closeSurface(id);
        expect(ledger.surfaceIdForTarget(resumed.targetId)).toBeUndefined();
        expect(
          events.filter((event) => event.type === "changed" && event.change === "closed"),
        ).toHaveLength(1);
      } finally {
        await ledger.closeOwnedPages();
        await ledger.close();
      }
    },
  );
  it("keeps title, address, opener and size through a delayed first wake commit", async () => {
    const page = new FakePage({ url: "https://keep.test/", title: "Saved title" });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    await flushMicrotasks();
    const before = ledger.snapshot()[0]!;
    try {
      await ledger.sleep(before.id, () => null);
      const duringWake: string[] = [];
      ledger.subscribe((event) => {
        if (event.type === "geometry") duringWake.push(ledger.toRecord(before.id)!.state);
      });
      const binding = await ledger.wake(before.id);
      expect(duringWake).toEqual(["suspended"]);
      expect(binding.surface).toMatchObject({
        title: before.title,
        url: before.url,
        order: before.order,
        openerId: before.openerId,
      });
      expect(binding.surface.documentId).not.toBe(before.documentId);
      (binding.page as FakePage).navigate("https://redirect.test/", "New title");
      await flushMicrotasks();
      expect(ledger.snapshot()[0]).toMatchObject({
        url: "https://redirect.test/",
        title: "New title",
      });
    } finally {
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });
  it("initializes a popup from its committed document when enable misses the first commit", async () => {
    const page = new FakePage({ url: "about:blank" });
    const deliver = page.cdpSession.emit.bind(page.cdpSession);
    let enabled = false;
    vi.spyOn(page.cdpSession, "emit").mockImplementation((method, parameters) => {
      if (method !== "Page.frameNavigated" || enabled) deliver(method, parameters);
    });
    page.cdpSession.responses.set("Page.enable", () => {
      page.navigate("https://middle.test/destination", "Middle destination");
      enabled = true;
      return {};
    });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    try {
      await ledger.start();
      await vi.waitFor(
        () =>
          expect(ledger.snapshot()[0]).toMatchObject({
            url: "https://middle.test/destination",
            title: "Middle destination",
          }),
        { timeout: 1000 },
      );
    } finally {
      await ledger.close();
    }
  });

  it.each(["document", "same-document"])(
    "does not overwrite a newer %s navigation with the initial frame snapshot",
    async (kind) => {
      const page = new FakePage({ url: "https://old.test/" });
      const old = {
        frameTree: {
          frame: { id: await page.targetId(), loaderId: page.loaderId, url: page.url() },
        },
      };
      const snapshot = Promise.withResolvers<typeof old>();
      const requested = Promise.withResolvers<void>();
      const answer = page.cdpSession.responses.get("Page.getFrameTree");
      let first = true;
      page.cdpSession.responses.set("Page.getFrameTree", (parameters?: Record<string, unknown>) => {
        if (first) {
          first = false;
          requested.resolve();
          return snapshot.promise;
        }
        return typeof answer === "function" ? answer(parameters) : answer;
      });
      const ledger = new SurfaceLedger(new FakeContext([page]));
      const starting = ledger.start();
      try {
        await withTimeout(requested.promise, 1000, {
          timeoutError: () => new Error("Initial frame snapshot never started"),
        });
        const url = kind === "document" ? "https://new.test/" : "https://old.test/#new";
        if (kind === "document") page.navigate(url, "New document");
        else page.setMetadata("New document", url);
        snapshot.resolve(old);
        await starting;
        await vi.waitFor(
          () => expect(ledger.snapshot()[0]).toMatchObject({ url, title: "New document" }),
          { timeout: 1000 },
        );
      } finally {
        snapshot.resolve(old);
        await ledger.close();
      }
    },
  );

  it.each(["reply-first", "commit-first", "push-state", "redirect"] as const)(
    "emits the frozen main-frame commit exactly once (%s)",
    async (ordering) => {
      const page = new FakePage();
      const ledger = new SurfaceLedger(new FakeContext([page]));
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((event) => events.push(event));
      await ledger.start();
      try {
        const id = ledger.snapshot()[0]!.id;
        const reply = Promise.withResolvers<{ loaderId: string }>();
        page.cdpSession.responses.set("Page.navigate", () => reply.promise);
        const navigation = ledger.navigate(id, "https://start.test/", "person-navigation");
        const commit = () =>
          page.cdpSession.emit("Page.frameNavigated", {
            frame: {
              id: "main",
              loaderId: "person",
              url: "https://redirect.test/",
              urlFragment: "#kept",
            },
          });
        if (ordering === "reply-first") {
          reply.resolve({ loaderId: "person" });
          await navigation;
        }
        // Child frames cannot satisfy the person's navigation.
        page.cdpSession.emit("Page.frameNavigated", {
          frame: { id: "child", parentId: "main", loaderId: "person", url: "https://child.test/" },
        });
        commit();
        const documentId = ledger.snapshot()[0]!.documentId;
        if (ordering === "push-state")
          page.cdpSession.emit("Page.navigatedWithinDocument", {
            frameId: ledger.binding(id)!.targetId,
            url: "https://redirect.test/agent-route",
            navigationType: "historyApi",
          });
        if (ordering === "redirect") page.navigate("https://agent.test/", "Agent");
        reply.resolve({ loaderId: "person" });
        await navigation;
        const committed = events.filter((event) => event.type === "navigation.committed");
        expect(committed).toEqual([
          {
            type: "navigation.committed",
            navigationId: "person-navigation",
            surfaceId: id,
            documentId,
            url: "https://redirect.test/#kept",
          },
        ]);
        expect(ledger.snapshot()[0]).not.toHaveProperty("navigationId");
        page.navigate("https://later.test/", "Later");
        expect(events.filter((event) => event.type === "navigation.committed")).toEqual(committed);
      } finally {
        await ledger.close();
      }
    },
  );

  it.each(["reply-first", "event-first"] as const)(
    "matches only same-document fragment events (%s)",
    async (ordering) => {
      const page = new FakePage({ url: "https://page.test/" });
      const ledger = new SurfaceLedger(new FakeContext([page]));
      const events: SurfaceLedgerEvent[] = [];
      ledger.subscribe((event) => events.push(event));
      await ledger.start();
      try {
        const id = ledger.snapshot()[0]!.id;
        const documentId = ledger.snapshot()[0]!.documentId;
        const frameId = ledger.binding(id)!.targetId;
        const reply = Promise.withResolvers<{ frameId: string }>();
        page.cdpSession.responses.set("Page.navigate", () => reply.promise);
        const navigation = ledger.navigate(
          id,
          "https://page.test/#fragment",
          "fragment-navigation",
        );
        if (ordering === "reply-first") {
          reply.resolve({ frameId });
          await navigation;
        }
        for (const parameters of [
          { frameId: "child", url: "https://page.test/#fragment", navigationType: "fragment" },
          { frameId, url: "https://page.test/#fragment", navigationType: "historyApi" },
        ])
          page.cdpSession.emit("Page.navigatedWithinDocument", parameters);
        expect(events.filter((event) => event.type === "navigation.committed")).toEqual([]);
        page.cdpSession.emit("Page.navigatedWithinDocument", {
          frameId,
          url: "https://page.test/#fragment",
          navigationType: "fragment",
        });
        page.cdpSession.emit("Page.navigatedWithinDocument", {
          frameId,
          url: "https://page.test/#agent",
          navigationType: "historyApi",
        });
        reply.resolve({ frameId });
        await navigation;
        expect(events.filter((event) => event.type === "navigation.committed")).toEqual([
          {
            type: "navigation.committed",
            navigationId: "fragment-navigation",
            surfaceId: id,
            documentId,
            url: "https://page.test/#fragment",
          },
        ]);
      } finally {
        await ledger.close();
      }
    },
  );

  it("matches overlapping bindings independently when A commits before its reply and B's commit", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));
    await ledger.start();
    try {
      const id = ledger.snapshot()[0]!.id;
      const replyA = Promise.withResolvers<{ loaderId: string }>();
      page.cdpSession.responses.set("Page.navigate", () => replyA.promise);
      const a = ledger.navigate(id, "https://a.test/", "a");
      page.cdpSession.responses.set("Page.navigate", { loaderId: "loader-b" });
      await ledger.navigate(id, "https://b.test/", "b");
      const commit = (loaderId: string, url: string) =>
        page.cdpSession.emit("Page.frameNavigated", {
          frame: { id: "main", loaderId, url },
        });
      commit("loader-a", "https://a.test/");
      replyA.resolve({ loaderId: "loader-a" });
      await a;
      commit("unrelated", "https://agent.test/");
      commit("loader-b", "https://b.test/");
      expect(events.filter((event) => event.type === "navigation.committed")).toMatchObject([
        { navigationId: "a", url: "https://a.test/" },
        { navigationId: "b", url: "https://b.test/" },
      ]);
      for (let index = 0; index < 40; index++) {
        page.cdpSession.responses.set("Page.navigate", { loaderId: `loader-${index}` });
        await ledger.navigate(id, "https://page.test/", `navigation-${index}`);
      }
      commit("loader-0", "https://page.test/");
      expect(events.filter((event) => event.type === "navigation.committed")).toHaveLength(2);
    } finally {
      await ledger.close();
    }
  });

  it("bounds commits retained while a navigation reply is pending", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));
    await ledger.start();
    try {
      const reply = Promise.withResolvers<{ loaderId: string }>();
      page.cdpSession.responses.set("Page.navigate", () => reply.promise);
      const navigation = ledger.navigate(ledger.snapshot()[0]!.id, "https://page.test/", "evicted");
      for (let index = 0; index < 40; index++)
        page.cdpSession.emit("Page.frameNavigated", {
          frame: { id: "main", loaderId: `loader-${index}`, url: "https://page.test/" },
        });
      reply.resolve({ loaderId: "loader-0" });
      await navigation;
      expect(events.filter((event) => event.type === "navigation.committed")).toEqual([]);
    } finally {
      await ledger.close();
    }
  });

  it("drops downloads, missing loaders, errors and closed-surface bindings", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));
    await ledger.start();
    try {
      const id = ledger.snapshot()[0]!.id;
      for (const result of [
        {},
        { frameId: "main" },
        { loaderId: "download", isDownload: true },
        { loaderId: "error", errorText: "net::ERR_FAILED" },
      ]) {
        page.cdpSession.responses.set("Page.navigate", result);
        await ledger.navigate(id, "https://download.test/", "no-visit");
        page.cdpSession.emit("Page.frameNavigated", {
          frame: {
            id: "main",
            loaderId: "loaderId" in result ? result.loaderId : "missing",
            url: "https://page.test/",
          },
        });
      }
      page.cdpSession.responses.set("Page.navigate", () => {
        throw new Error("Navigation refused");
      });
      await expect(ledger.navigate(id, "https://page.test/", "failed")).rejects.toThrow(
        "Navigation refused",
      );
      const reply = Promise.withResolvers<{ loaderId: string }>();
      page.cdpSession.responses.set("Page.navigate", () => reply.promise);
      const closed = ledger.navigate(id, "https://page.test/", "closed");
      page.navigate("https://page.test/", "Closed");
      await page.close();
      reply.resolve({ loaderId: page.loaderId });
      await closed;
      expect(events.filter((event) => event.type === "navigation.committed")).toEqual([]);
    } finally {
      await ledger.close();
    }
  });

  it("clears a failed navigation when a later document commits, as after Reload", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      const id = ledger.snapshot()[0]!.id;
      page.cdpSession.responses.set("Page.navigate", {
        loaderId: "error",
        errorText: "net::ERR_NAME_NOT_RESOLVED",
      });
      await ledger.navigate(id, "https://offline.test/");
      page.cdpSession.emit("Page.frameNavigated", {
        frame: {
          id: "main",
          loaderId: "error",
          url: "chrome-error://chromewebdata/",
          unreachableUrl: "https://offline.test/",
        },
      });
      expect(ledger.snapshot()[0]).toMatchObject({
        navigationFailed: true,
        url: "https://offline.test/",
      });
      const favicon = vi.spyOn(PageFavicon.prototype, "refresh");
      await ledger.refresh(id);
      expect(ledger.snapshot()[0]).toMatchObject({ url: "https://offline.test/" });
      expect(ledger.committedUrl(id)).toBe("chrome-error://chromewebdata/");
      expect(favicon.mock.calls.at(-1)?.[1]).toBe("chrome-error://chromewebdata/");
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", loaderId: "reloaded", url: "https://offline.test/" },
      });
      expect(ledger.snapshot()[0]).not.toHaveProperty("navigationFailed");
    } finally {
      await ledger.close();
    }
  });

  it("restores a failed tab to the address it tried, without credentials it carried", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      const id = ledger.snapshot()[0]!.id;
      page.cdpSession.emit("Page.frameNavigated", {
        frame: {
          id: "main",
          loaderId: "error",
          url: "chrome-error://chromewebdata/",
          unreachableUrl: "https://person:s3cret@offline.test/page?q=1#part",
        },
      });
      expect(ledger.snapshot()[0]).toMatchObject({ url: "https://offline.test/page?q=1#part" });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)).toMatchObject({
        url: "https://offline.test/page?q=1#part",
      });
      expect(ledger.committedUrl(id)).toBe("chrome-error://chromewebdata/");
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", loaderId: "next", url: "https://online.test/" },
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)).toMatchObject({
        url: "https://online.test/",
      });
    } finally {
      await ledger.close();
    }
  });

  it("never truncates an overlong address a failed tab tried", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      page.cdpSession.emit("Page.frameNavigated", {
        frame: {
          id: "main",
          loaderId: "error",
          url: "chrome-error://chromewebdata/",
          unreachableUrl: `https://offline.test/${"a".repeat(browserPersonalTabUrlMaxLength)}`,
        },
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)).toMatchObject({
        url: "opensteer:unavailable-url",
      });
    } finally {
      await ledger.close();
    }
  });

  it("marks a failed commit no ledger navigation asked for, as an agent's own navigation is", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      page.cdpSession.emit("Page.frameNavigated", {
        frame: {
          id: "main",
          loaderId: "error",
          url: "chrome-error://chromewebdata/",
          unreachableUrl: "https://offline.test/page",
        },
      });
      expect(ledger.snapshot()[0]).toMatchObject({
        navigationFailed: true,
        url: "https://offline.test/page",
      });
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", loaderId: "next", url: "https://online.test/" },
      });
      expect(ledger.snapshot()[0]).not.toHaveProperty("navigationFailed");
      expect(ledger.snapshot()[0]).toMatchObject({ url: "https://online.test/" });
    } finally {
      await ledger.close();
    }
  });

  it("retains validated fragments on committed full navigations", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", url: "https://example.test/", urlFragment: "#/document/42" },
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe(
        "https://example.test/#/document/42",
      );
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "child", parentId: "main", url: "https://child.test/", urlFragment: "#child" },
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe(
        "https://example.test/#/document/42",
      );
      for (const urlFragment of [undefined, 42, "invalid"]) {
        page.cdpSession.emit("Page.frameNavigated", {
          frame: { id: "main", url: "https://example.test/next", urlFragment },
        });
        expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe("https://example.test/next");
      }
    } finally {
      await ledger.close();
    }
  });
  it("marks over-limit committed URLs unavailable instead of truncating them", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    try {
      const url = `https://example.test/${"x".repeat(9000)}`;
      page.cdpSession.emit("Page.frameNavigated", { frame: { id: "main", url } });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe(url);
      const limitUrl = "https://example.test/".padEnd(16384, "x");
      page.cdpSession.emit("Page.frameNavigated", { frame: { id: "main", url: limitUrl } });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe(limitUrl);
      page.cdpSession.emit("Page.frameNavigated", {
        frame: { id: "main", url: limitUrl, urlFragment: "#over" },
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe("opensteer:unavailable-url");
      page.cdpSession.emit("Page.navigatedWithinDocument", {
        frameId: "main",
        url: `${limitUrl}x`,
      });
      expect(ledger.toRecord(ledger.snapshot()[0]!.id)?.url).toBe("opensteer:unavailable-url");
    } finally {
      await ledger.close();
    }
  });
  it("rejects unknown surfaces and isolates failing subscribers", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    const healthy = vi.fn();
    ledger.subscribe(() => {
      throw new Error("listener failed");
    });
    ledger.subscribe(healthy);
    await ledger.start();

    await expect(
      ledger.activate("surface_missing" as Parameters<typeof ledger.activate>[0]),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(healthy).toHaveBeenCalled();
    await ledger.close();
  });

  it("treats active selection as logical state and makes reselection idempotent", async () => {
    const first = new FakePage({ title: "First" });
    const second = new FakePage({ title: "Second" });
    const ledger = new SurfaceLedger(new FakeContext([first, second]));
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));
    await ledger.start();

    const [firstSurface, secondSurface] = ledger.snapshot();
    if (!firstSurface || !secondSurface) throw new Error("Expected two surfaces.");
    expect(secondSurface.active).toBe(true);

    const beforeSelection = events.length;
    await ledger.activate(firstSurface.id);
    expect(ledger.active()?.surface.id).toBe(firstSurface.id);
    expect(events.slice(beforeSelection)).toEqual([
      expect.objectContaining({ surfaces: expect.any(Array), type: "snapshot" }),
    ]);

    const beforeReselection = events.length;
    await ledger.activate(firstSurface.id);
    expect(ledger.active()?.surface.id).toBe(firstSurface.id);
    expect(events).toHaveLength(beforeReselection);
    await ledger.close();
  });

  it("keeps tab 65 and popup 129 open and listed", async () => {
    const root = new FakePage();
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    try {
      for (let index = 1; index < 128; index++) await ledger.openSurface();
      expect(ledger.snapshot()).toHaveLength(128);
      const popup = new FakePage({ opener: root, title: "Popup 129" });
      context.addPage(popup);
      await vi.waitFor(() => expect(ledger.snapshot()).toHaveLength(129));
      expect(ledger.snapshot().at(-1)).toMatchObject({ title: "Popup 129" });
      expect(popup.closeCount).toBe(0);
      expect(ledger.snapshot().every((surface) => surface.state === "live")).toBe(true);
    } finally {
      await ledger.closeOwnedPages();
      await ledger.close();
    }
  });

  it("adopts only openerless targets created through the scoped session router", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context, { rootPages: [root] });
    await ledger.start();

    const unrelated = new FakePage({ title: "Unrelated" });
    context.addPage(unrelated);
    await flushMicrotasks();
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);

    expect(await ledger.adoptTarget(await unrelated.targetId())).toBe(true);
    expect(ledger.snapshot()).toEqual([
      expect.objectContaining({ active: true, title: "Root" }),
      expect.objectContaining({ active: false, title: "Unrelated" }),
    ]);

    await ledger.close();
  });

  it("claims a popup as it is born for the one session whose page opened it", async () => {
    const pageA = new FakePage({ title: "A" });
    const pageB = new FakePage({ title: "B" });
    const context = new FakeContext([pageA, pageB]);
    const pages = new PageOwnership();
    const claimA = vi.fn();
    const claimB = vi.fn();
    const ledgerA = new SurfaceLedger(context, { rootPages: [pageA], pages, claimPopup: claimA });
    const ledgerB = new SurfaceLedger(context, { rootPages: [pageB], pages, claimPopup: claimB });
    await ledgerA.start();
    await ledgerB.start();

    context.openPopup("popup", await pageA.targetId());
    // Its page has not arrived, and may not for a while: its own popup is the session's too.
    context.openPopup("popup-of-popup", "popup");
    context.openPopup("stranger", "a-page-nobody-has");
    const ended = expect.any(Function);
    expect(claimA.mock.calls).toEqual([
      ["popup", await pageA.targetId(), ended],
      ["popup-of-popup", "popup", ended],
    ]);
    expect(claimB).not.toHaveBeenCalled();

    await ledgerA.close();
    context.openPopup("late", await pageA.targetId());
    expect(claimA).toHaveBeenCalledTimes(2);
    context.openPopup("other", await pageB.targetId());
    expect(claimB).toHaveBeenCalledExactlyOnceWith("other", await pageB.targetId(), ended);
    await ledgerB.close();
  });

  it("claims a popup of a page it is still taking in", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const claimPopup = vi.fn();
    const ledger = new SurfaceLedger(context, { rootPages: [root], claimPopup });
    await ledger.start();

    // An agent's new page, created at an address that opens another as it loads.
    const adopting = ledger.adoptTarget("created");
    context.openPopup("popup", "created");
    expect(claimPopup).toHaveBeenCalledExactlyOnceWith("popup", "created", expect.any(Function));
    context.addPage(new FakePage({ targetId: "created", title: "Created" }));
    expect(await adopting).toBe(true);
    await ledger.close();
  });

  it("forgets a popup that ended before its page arrived", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const claimPopup = vi.fn<(targetId: string, openerId: string, onEnd: () => void) => void>();
    const ledger = new SurfaceLedger(context, { rootPages: [root], claimPopup });
    await ledger.start();

    context.openPopup("popup", await root.targetId());
    claimPopup.mock.calls[0]![2]();
    context.openPopup("of-the-ended", "popup");
    expect(claimPopup).toHaveBeenCalledOnce();
    context.addPage(new FakePage({ targetId: "popup", title: "Ended" }));
    await flushMicrotasks();
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("keeps a popup whose page arrives after its opener closed, for its own session only", async () => {
    const pageA = new FakePage({ title: "A" });
    const pageB = new FakePage({ title: "B" });
    const context = new FakeContext([pageA, pageB]);
    const pages = new PageOwnership();
    const claimTarget = vi.fn();
    const ledgerA = new SurfaceLedger(context, { rootPages: [pageA], pages, claimTarget });
    const ledgerB = new SurfaceLedger(context, { rootPages: [pageB], pages });
    await ledgerA.start();
    await ledgerB.start();

    context.openPopup("popup", await pageA.targetId());
    pageA.crash();
    await vi.waitFor(() => expect(ledgerA.snapshot()).toHaveLength(0));
    claimTarget.mockClear();
    // The engine can no longer name its opener, and nobody told of this other page.
    context.addPage(new FakePage({ targetId: "popup", title: "Popup" }));
    context.addPage(new FakePage({ targetId: "unrelated", title: "Unrelated" }));
    await vi.waitFor(() =>
      expect(ledgerA.snapshot()).toEqual([expect.objectContaining({ title: "Popup" })]),
    );
    await flushMicrotasks();
    expect(claimTarget.mock.calls.map(([targetId]) => targetId)).toEqual(["popup"]);
    expect(ledgerB.snapshot()).toEqual([expect.objectContaining({ title: "B" })]);
    await ledgerA.close();
    await ledgerB.close();
  });

  it("leaves a popup it may not claim at birth to its page's own registration", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const refuse = vi.fn(() => {
      throw new Error("CDP target belongs to another session.");
    });
    const ledger = new SurfaceLedger(context, {
      rootPages: [root],
      claimPopup: refuse,
      claimTarget: (targetId) => {
        if (targetId === "popup") refuse();
      },
    });
    await ledger.start();

    expect(() => context.openPopup("popup", "unknown")).not.toThrow();
    expect(refuse).not.toHaveBeenCalled();
    const rootTarget = await root.targetId();
    expect(() => context.openPopup("popup", rootTarget)).not.toThrow();
    expect(refuse).toHaveBeenCalledOnce();
    context.addPage(new FakePage({ opener: root, targetId: "popup", title: "Popup" }));
    await vi.waitFor(() => expect(refuse).toHaveBeenCalledTimes(2));
    await flushMicrotasks();
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("waits for an in-flight discovered target before resolving it, without selecting it", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context, { rootPages: [root] });
    await ledger.start();

    let releaseMetrics: (() => void) | undefined;
    const metricsReady = new Promise<void>((resolve) => {
      releaseMetrics = resolve;
    });
    const popup = new FakePage({ opener: root, title: "Popup" });
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", async () => {
      await metricsReady;
      return {};
    });
    context.addPage(popup);

    let resolved = false;
    const resolution = ledger.resolveTarget(await popup.targetId()).then((found) => {
      resolved = true;
      return found;
    });
    await flushMicrotasks();
    expect(resolved).toBe(false);
    releaseMetrics?.();
    await expect(resolution).resolves.toBe(true);
    // Resolving a target for an agent never moves the person's selection.
    expect(ledger.active()?.targetId).toBe(await root.targetId());
    await ledger.close();
  });

  it.each([
    { name: "a recent input from the person", follows: true },
    { name: "an agent command after the input", agent: true, follows: false },
    { name: "an input from nobody known", viewer: null, follows: false },
    { name: "an input past its activation", lateMs: 5_000, follows: false },
    { name: "a tab opened behind its opener", background: true, follows: false },
  ])("a popup after $name follows its viewer: $follows", async (scenario) => {
    const viewer = "00000000-0000-4000-8000-000000000001";
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    const followers: string[] = [];
    ledger.subscribe((event) => {
      if (event.type === "popup") followers.push(event.consumerToken);
    });
    await ledger.start();
    const open = async () => {
      const popup = new FakePage({ opener: root, title: "Popup" });
      if (scenario.background) Object.assign(popup, { openedInBackground: true });
      context.addPage(popup);
      await ledger.resolveTarget(await popup.targetId());
    };
    // The input's own timestamp must be exact, or a millisecond tick makes a late input young.
    const at = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(at);
    ledger.recordViewerInput(ledger.snapshot()[0]!.id, scenario.viewer === null ? null : viewer);
    if (scenario.agent) ledger.recordAgentCommand(await root.targetId());
    now.mockReturnValue(at + (scenario.lateMs ?? 0));
    await open();
    await open();
    now.mockRestore();
    expect(followers).toEqual(scenario.follows ? [viewer] : []);
    await ledger.close();
  });

  it("gives every page and popup its starting size before announcing it", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context, {
      initialViewport: { devicePixelRatio: 1, height: 600, width: 900 },
    });
    await ledger.start();
    // Page events come first, so a dialog the page opens while it is sized is seen.
    expect(withoutTitleSamples(root.cdpSession.sent)).toEqual([
      { method: "Page.enable" },
      {
        method: "Emulation.setDeviceMetricsOverride",
        parameters: {
          deviceScaleFactor: 1,
          height: 600,
          mobile: false,
          // Resizing a window does not resize its monitor: one ordinary screen.
          screenHeight: 1_080,
          screenWidth: 1_920,
          width: 900,
        },
      },
      ...scriptTargetSetup,
    ]);

    const popup = new FakePage({ opener: root, title: "Popup" });
    context.addPage(popup);
    await flushMicrotasks();
    expect(withoutTitleSamples(popup.cdpSession.sent)).toMatchObject([
      { method: "Page.enable" },
      { method: "Emulation.setDeviceMetricsOverride", parameters: { height: 600, width: 900 } },
      ...scriptTargetSetup,
    ]);
    expect(ledger.snapshot()).toContainEqual(
      expect.objectContaining({ active: false, title: "Popup" }),
    );
    await ledger.close();
  });

  it("announces a discovered background tab before Page.enable or sizing finishes", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const events: SurfaceLedgerEvent[] = [];
    ledger.subscribe((event) => events.push(event));

    const enable = Promise.withResolvers<void>();
    const popup = Object.assign(
      new FakePage({ opener: root, title: "Heavy Page", url: "https://heavy.test/" }),
      { openedInBackground: true },
    );
    popup.cdpSession.responses.set("Page.enable", () => enable.promise);

    context.addPage(popup);
    await flushMicrotasks();

    // Announced immediately while Page.enable is still blocked on the renderer.
    const created = events.filter(
      (event) => event.type === "changed" && event.change === "created",
    );
    expect(created).toHaveLength(1);
    const createdSurface = created[0]!.type === "changed" ? created[0]!.surface : null;
    expect(createdSurface).toMatchObject({ active: false, url: "https://heavy.test/" });
    expect(ledger.snapshot()).toHaveLength(2);

    // Once Page.enable and sizing finish, the tab stays listed and receives its title/resize.
    enable.resolve();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(ledger.snapshot()).toContainEqual(
      expect.objectContaining({ id: createdSurface!.id, title: "Heavy Page" }),
    );
    expect(
      events.some((event) => event.type === "resized" && event.surfaceId === createdSurface!.id),
    ).toBe(true);
    await ledger.close();
  });

  it("keeps target-local viewports isolated across sessions sharing one context", async () => {
    const first = new FakePage({ title: "First session" });
    const second = new FakePage({ title: "Second session" });
    const context = new FakeContext([first, second]);
    const firstLedger = new SurfaceLedger(context, { rootPages: [first] });
    const secondLedger = new SurfaceLedger(context, { rootPages: [second] });
    await firstLedger.start();
    await secondLedger.start();

    const firstSurface = firstLedger.snapshot()[0];
    const secondSurface = secondLedger.snapshot()[0];
    if (!firstSurface || !secondSurface) throw new Error("Missing session surfaces");
    await firstLedger.fitViewport(firstSurface.id, { height: 600, width: 900 });
    await secondLedger.fitViewport(secondSurface.id, { height: 500, width: 700 });
    expect(
      first.cdpSession.sent
        .filter((command) => command.method === "Emulation.setDeviceMetricsOverride")
        .at(-1)?.parameters,
    ).toMatchObject({ height: 600, width: 900 });
    expect(
      second.cdpSession.sent
        .filter((command) => command.method === "Emulation.setDeviceMetricsOverride")
        .at(-1)?.parameters,
    ).toMatchObject({ height: 500, width: 700 });

    await firstLedger.close();
    await secondLedger.close();
  });

  it("closes and detaches an explicitly opened surface when initial metrics fail", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const failed = new FakePage({ title: "Failed tab" });
    failed.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
      throw new Error("metrics failed");
    });
    context.createPage = async () => {
      context.addPage(failed);
      return failed;
    };

    await expect(ledger.openSurface()).rejects.toThrow("metrics failed");
    expect(failed.closeCount).toBe(1);
    expect(failed.cdpSession.detachCount).toBe(1);
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("closes and detaches a discovered popup when initial metrics fail", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const failed = new FakePage({ opener: root, title: "Failed popup" });
    failed.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
      throw new Error("metrics failed");
    });

    context.addPage(failed);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(failed.closeCount).toBe(1);
    expect(failed.cdpSession.detachCount).toBe(1);
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("closes a discovered popup when its platform CDP channel cannot be acquired", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const failed = new FakePage({ opener: root, title: "Failed popup" });
    failed.cdp = async () => {
      throw new Error("CDP attach failed");
    };

    context.addPage(failed);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(failed.closeCount).toBe(1);
    expect(failed.cdpSession.detachCount).toBe(0);
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("bounds compact mobile rendering independently of CSS size and explicit agent metrics", async () => {
    const page = new FakePage();
    Object.assign(page.cdpSession, { rasterScale: 1 });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    const id = ledger.snapshot()[0]!.id;
    const metrics = () =>
      page.cdpSession.sent.findLast(({ method }) => method === "Emulation.setDeviceMetricsOverride")
        ?.parameters;
    try {
      for (const [width, height, density] of [
        [382, 599, 2],
        [440, 956, 2],
        [600, 720, 1],
        [599, 950, 1],
        [390, 1_100, 1],
        [390, 844, 2],
      ] as const) {
        await ledger.followViewport(id, "phone", { width, height, mobile: true });
        expect(ledger.viewportOf(id)).toEqual({ width, height });
        expect(metrics()).toEqual({
          width,
          height,
          screenWidth: width,
          screenHeight: height,
          mobile: true,
          deviceScaleFactor: density,
          ...(density === 2 ? { scale: 2, dontSetVisibleSize: true } : {}),
        });
      }
      const target = await page.targetId();
      const phone = { width: 390, height: 844 };
      await ledger.agentMetrics(target, { ...phone, mobile: true, deviceScaleFactor: 3 });
      expect(metrics()).toMatchObject({ ...phone, mobile: true, deviceScaleFactor: 3 });
      expect(metrics()).not.toHaveProperty("scale");
      expect(metrics()).not.toHaveProperty("dontSetVisibleSize");
      await ledger.agentMetrics(target, null);
      expect(metrics()).toMatchObject({ ...phone, deviceScaleFactor: 2, scale: 2 });
      await ledger.followViewport(id, "phone", phone);
      expect(metrics()).toMatchObject({ ...phone, mobile: false, deviceScaleFactor: 1 });
      expect(metrics()).not.toHaveProperty("scale");
    } finally {
      await ledger.close();
    }
  });

  it("opens a popup in the visible mobile layout without sharing the holder or changing other tabs", async () => {
    const root = new FakePage();
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const id = ledger.snapshot()[0]!.id;
    const desktop = { width: 1_200, height: 800 };
    const phone = { width: 382, height: 599 };
    try {
      await ledger.followViewport(id, "viewer", desktop);
      await ledger.followViewport(id, "viewer", { ...phone, mobile: true });
      const popup = new FakePage({ opener: root });
      context.addPage(popup);
      const target = await popup.targetId();
      await ledger.resolveTarget(target);
      const popupId = ledger.surfaceIdForTarget(target)!;
      expect(ledger.viewportOf(popupId)).toEqual(phone);
      expect(ledger.toRecord(popupId)).toMatchObject({
        mobileViewport: true,
        sizeHolder: null,
        sizedByAgent: false,
      });
      await ledger.fitViewport(popupId, desktop);
      expect(ledger.viewportOf(id)).toEqual(phone);
      expect(ledger.toRecord(id)).toMatchObject({ mobileViewport: true, sizeHolder: "viewer" });
      expect(ledger.viewportOf((await ledger.openSurface()).id)).toEqual(desktop);
    } finally {
      await ledger.close();
    }
  });

  it("keeps a mobile follow under agent metrics and local to its held page", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    const id = ledger.snapshot()[0]!.id;
    const target = await page.targetId();
    const desktop = { width: 1_200, height: 800 };
    const phone = { width: 390, height: 844, mobile: true } as const;
    const release = vi.fn(async () => undefined);
    try {
      await ledger.followViewport(id, "window", desktop);
      await ledger.agentMetrics(target, { ...desktop, mobile: false, deviceScaleFactor: 2 });
      ledger.releaseViewportHolder("window");
      expect(await ledger.followViewport(id, "phone", phone, release)).toEqual({ changed: false });
      expect(ledger.toRecord(id)).toMatchObject({
        sizeHolder: "phone",
        sizedByAgent: true,
        mobileViewport: false,
      });
      expect(ledger.viewportOf(id)).toEqual(desktop);
      expect(release).not.toHaveBeenCalled();
      await ledger.followViewport(id, "window", desktop);
      await ledger.agentMetrics(target, null);
      expect(ledger.binding(id)?.surface).toMatchObject({
        mobileViewport: true,
        sizedByAgent: false,
      });
      expect(ledger.viewportOf(id)).toEqual({ width: 390, height: 844 });
      const other = await ledger.openSurface();
      expect(other.mobileViewport).toBe(false);
      expect(ledger.viewportOf(other.id)).toEqual(desktop);
      await ledger.agentMetrics(target, { ...phone, deviceScaleFactor: 3 });
      await ledger.claimViewport(id, "window", desktop, release);
      expect(ledger.toRecord(id)).toMatchObject({
        sizeHolder: "window",
        sizedByAgent: false,
        mobileViewport: false,
      });
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await ledger.close();
    }
  });

  it("gives one viewer the size hold and clears agent metrics only on Fit", async () => {
    const page = new FakePage({ title: "Page" });
    const ledger = new SurfaceLedger(new FakeContext([page]));
    const release = vi.fn(async () => undefined);
    await ledger.start();
    const id = ledger.snapshot()[0]!.id;
    const size = { width: 940, height: 680 };
    try {
      expect(ledger.binding(id)?.surface.sizeHolder).toBeNull();
      await ledger.followViewport(id, "first", size, release);
      expect(ledger.binding(id)?.surface.sizeHolder).toBe("first");
      const agent = { width: 500, height: 400, deviceScaleFactor: 1, mobile: false };
      await ledger.agentMetrics(await page.targetId(), agent);
      release.mockClear();

      expect(
        await ledger.followViewport(id, "second", { width: 910, height: 600 }, release),
      ).toEqual({ changed: false });
      expect(ledger.binding(id)?.surface).toMatchObject({
        sizeHolder: "first",
        sizedByAgent: true,
      });
      expect(ledger.viewportOf(id)).toEqual({ width: 500, height: 400 });
      expect(release).not.toHaveBeenCalled();

      await ledger.claimViewport(id, "second", size, release);
      expect(ledger.binding(id)?.surface).toMatchObject({
        sizeHolder: "second",
        sizedByAgent: false,
      });
      expect(ledger.viewportOf(id)).toEqual(size);
      expect(release).toHaveBeenCalledOnce();

      ledger.releaseViewportHolder("first");
      expect(ledger.binding(id)?.surface.sizeHolder).toBe("second");
      ledger.releaseViewportHolder("second");
      expect(ledger.binding(id)?.surface.sizeHolder).toBeNull();
    } finally {
      await ledger.close();
    }
  });

  it.each(["in-flight geometry", "dialog"] as const)(
    "keeps the latest permitted viewport while waiting for %s",
    async (blocking) => {
      const page = new FakePage();
      const ledger = new SurfaceLedger(new FakeContext([page]));
      await ledger.start();
      const id = ledger.snapshot()[0]!.id;
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let writing: Promise<unknown> | undefined;
      try {
        if (blocking === "dialog")
          page.cdpSession.emit("Page.javascriptDialogOpening", { message: "Hold", type: "alert" });
        else {
          writing = ledger.withGeometry(id, async () => {
            entered.resolve();
            return held.promise;
          });
          await entered.promise;
        }
        const release = vi.fn(async () => undefined);
        const old = ledger.followViewport(id, "first", { width: 910, height: 600 }, release);
        const fit = ledger.claimViewport(id, "second", { width: 900, height: 650 }, release);
        const ignored = ledger.followViewport(id, "first", { width: 810, height: 600 }, release);
        const latest = ledger.followViewport(id, "second", { width: 875, height: 625 }, release);
        expect(await ignored).toEqual({ changed: false });
        expect(release).not.toHaveBeenCalled();
        if (blocking === "dialog") {
          await Promise.all([old, fit, latest]);
          page.cdpSession.emit("Page.javascriptDialogClosed", {});
        } else {
          held.resolve();
          await Promise.all([old, fit, latest]);
        }
        await vi.waitFor(() => expect(ledger.viewportOf(id)).toEqual({ width: 875, height: 625 }));
        expect(release).toHaveBeenCalledOnce();
        expect(ledger.binding(id)?.surface.sizeHolder).toBe("second");
      } finally {
        held.resolve();
        await writing;
        await ledger.close();
      }
    },
  );

  it("transfers a queued or applying holder and drops it if the viewer leaves before the write lands", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    await ledger.start();
    const id = ledger.snapshot()[0]!.id;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const blocker = ledger.withGeometry(id, async () => {
      entered.resolve();
      await finish.promise;
    });
    const applying = Promise.withResolvers<void>();
    const apply = Promise.withResolvers<void>();
    const size = { width: 910, height: 640 };
    const beforeResize = async () => {
      applying.resolve();
      await apply.promise;
    };
    try {
      await entered.promise;
      const follow = ledger.followViewport(id, "native", size, beforeResize);
      ledger.transferViewportHolder(id, "native", "viewer");
      finish.resolve();
      await applying.promise;
      expect(await ledger.followViewport(id, "native", size)).toEqual({ changed: false });
      ledger.transferViewportHolder(id, "viewer", "next");
      ledger.releaseViewportHolder("next", id);
      apply.resolve();
      await follow;
      expect(ledger.appliedGeometry(id)).toMatchObject({
        geometry: { person: size },
        sizeHolder: null,
      });
    } finally {
      finish.resolve();
      apply.resolve();
      await blocker;
      await ledger.close();
    }
  });

  it("keeps the previous holder, person size and agent override after a failed Fit", async () => {
    const page = new FakePage();
    const ledger = new SurfaceLedger(new FakeContext([page]));
    try {
      await ledger.start();
      const id = ledger.snapshot()[0]!.id;
      const target = await page.targetId();
      const size = { width: 910, height: 640 };
      await ledger.followViewport(id, "current", size);
      await ledger.agentMetrics(target, {
        width: 500,
        height: 400,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const applied = ledger.appliedGeometry(id);
      page.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
        throw new Error("Fit failed");
      });
      await expect(ledger.claimViewport(id, "next", { width: 800, height: 600 })).rejects.toThrow(
        "Fit failed",
      );
      expect(ledger.appliedGeometry(id)).toEqual(applied);
      expect(ledger.binding(id)?.surface).toMatchObject({
        sizeHolder: "current",
        sizedByAgent: true,
      });
      page.cdpSession.responses.delete("Emulation.setDeviceMetricsOverride");
      await ledger.agentMetrics(target, null);
      expect(ledger.viewportOf(id)).toEqual(size);
    } finally {
      await ledger.close();
    }
  });

  it("serializes a Fit with in-flight registration and sizes only the page it names", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const rootSurface = ledger.snapshot()[0];
    if (!rootSurface) throw new Error("Missing root surface");

    let releasePopupMetrics: () => void = () => undefined;
    const popupMetrics = new Promise<void>((resolve) => {
      releasePopupMetrics = resolve;
    });
    const popup = new FakePage({ opener: root, title: "Popup" });
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => popupMetrics);
    context.addPage(popup);
    await flushMicrotasks();
    // The popup's starting size is in flight.
    expect(popup.cdpSession.sent.map((command) => command.method)).toEqual([
      "Page.enable",
      "Page.getFrameTree",
      "Emulation.setDeviceMetricsOverride",
    ]);

    const resize = ledger.fitViewport(rootSurface.id, { height: 600, width: 900 });
    releasePopupMetrics();
    await resize;
    await flushMicrotasks();
    expect(
      popup.cdpSession.sent
        .filter((command) => command.method === "Emulation.setDeviceMetricsOverride")
        .map((command) => command.parameters),
    ).toEqual([expect.objectContaining({ height: 729, width: 709 })]);
    expect(
      root.cdpSession.sent
        .filter((command) => command.method === "Emulation.setDeviceMetricsOverride")
        .at(-1)?.parameters,
    ).toMatchObject({ height: 600, width: 900 });
    await ledger.close();
  });

  it("settles popup geometry before exposing its target to an agent", async () => {
    const root = new FakePage({ title: "Root" });
    const context = new FakeContext([root]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();

    let releaseMetrics: () => void = () => undefined;
    const metrics = new Promise<void>((resolve) => {
      releaseMetrics = resolve;
    });
    const popup = new FakePage({ opener: root, title: "Popup" });
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => metrics);
    context.addPage(popup);
    await flushMicrotasks();

    let settled = false;
    const targetReady = ledger.settleTarget(await popup.targetId()).then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    releaseMetrics();
    await targetReady;
    expect(settled).toBe(true);
    expect(ledger.snapshot()).toContainEqual(
      expect.objectContaining({ active: false, title: "Popup" }),
    );
    await ledger.close();
  });

  it("serializes surface closure with an in-flight viewport write", async () => {
    const root = new FakePage({ title: "Root" });
    const popup = new FakePage({ opener: root, title: "Popup" });
    const context = new FakeContext([root, popup]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const popupSurface = ledger.snapshot().find((surface) => surface.title === "Popup");
    if (!popupSurface) throw new Error("Missing popup surface");

    let releaseMetrics: () => void = () => undefined;
    const metrics = new Promise<void>((resolve) => {
      releaseMetrics = resolve;
    });
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => metrics);
    const resize = ledger.fitViewport(popupSurface.id, { height: 600, width: 900 });
    await flushMicrotasks();
    const close = ledger.closeSurface(popupSurface.id);
    releaseMetrics();

    await expect(resize).resolves.toMatchObject({ changed: true });
    await close;
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ title: "Root" })]);
    await ledger.close();
  });

  it("reports a page that cannot take its size and leaves every page open", async () => {
    const root = new FakePage({ title: "Root" });
    const popup = new FakePage({ opener: root, title: "Popup" });
    const context = new FakeContext([root, popup]);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const popupSurface = ledger.snapshot().find((surface) => surface.title === "Popup");
    const rootSurface = ledger.snapshot().find((surface) => surface.title === "Root");
    if (!popupSurface || !rootSurface) throw new Error("Missing surfaces");
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
      throw new Error("live target rejected metrics");
    });
    const rootWrites = root.cdpSession.sent.length;

    await expect(ledger.fitViewport(popupSurface.id, { height: 600, width: 900 })).rejects.toThrow(
      "live target rejected metrics",
    );
    await flushMicrotasks();
    expect(popup.closeCount).toBe(0);
    expect(ledger.snapshot()).toHaveLength(2);
    expect(root.cdpSession.sent).toHaveLength(rootWrites);
    // The refused size never became the page's own: its popup starts at the old one.
    const nested = new FakePage({ opener: popup, title: "Nested popup" });
    context.addPage(nested);
    await flushMicrotasks();
    expect(withoutTitleSamples(nested.cdpSession.sent)).toMatchObject([
      { method: "Page.enable" },
      { method: "Emulation.setDeviceMetricsOverride", parameters: { height: 729, width: 709 } },
      ...scriptTargetSetup,
    ]);

    // The session keeps serving later writes to any page.
    await ledger.fitViewport(rootSurface.id, { height: 500, width: 700 });
    expect(
      root.cdpSession.sent
        .filter((command) => command.method === "Emulation.setDeviceMetricsOverride")
        .at(-1)?.parameters,
    ).toMatchObject({ height: 500, width: 700 });
    await ledger.closeOwnedPages();
    await ledger.close();
  });

  it("ignores a viewport failure from a surface that closed as the write landed", async () => {
    const root = new FakePage({ title: "Root" });
    const popup = new FakePage({ opener: root, title: "Popup" });
    const ledger = new SurfaceLedger(new FakeContext([root, popup]));
    await ledger.start();
    const popupSurface = ledger.snapshot().find((surface) => surface.title === "Popup");
    if (!popupSurface) throw new Error("Missing popup surface");
    popup.cdpSession.responses.set("Emulation.setDeviceMetricsOverride", () => {
      popup.crash();
      throw new Error("target closed mid-write");
    });

    await expect(
      ledger.fitViewport(popupSurface.id, { height: 600, width: 900 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await flushMicrotasks();
    // The benign close race is not a reason to close a page the engine already
    // closed, and the page's own close path still retires the surface.
    expect(popup.closeCount).toBe(0);
    expect(ledger.snapshot()).toEqual([expect.objectContaining({ active: true, title: "Root" })]);
    await ledger.closeOwnedPages();
    await ledger.close();
  });

  it("requires a bounded DPR-1 logical viewport", async () => {
    const context = new FakeContext([new FakePage()]);
    expect(
      () =>
        new SurfaceLedger(context, {
          initialViewport: { devicePixelRatio: 2, height: 600, width: 900 },
        }),
    ).toThrow(/DPR 1/);
    const ledger = new SurfaceLedger(context);
    await ledger.start();
    const surface = ledger.snapshot()[0];
    if (!surface) throw new Error("Missing surface");
    await expect(
      Promise.resolve().then(() =>
        ledger.fitViewport(surface.id, { height: 10_000, width: 10_000 }),
      ),
    ).rejects.toThrow(/bounded/);
    await ledger.close();
  });
});

it("reads native or remote viewer attribution without consuming it, after agent commands and within activation lifetime", async () => {
  const page = new FakePage(),
    context = new FakeContext([page]);
  const ledger = new SurfaceLedger(context);
  await ledger.start();
  const surfaceId = ledger.active()!.surface.id;
  const now = vi.spyOn(Date, "now");
  try {
    now.mockReturnValue(10_000);
    ledger.recordViewerInput(surfaceId, "native-viewer", true);
    expect(ledger.latestViewerInput(surfaceId)).toMatchObject({
      consumerToken: "native-viewer",
      native: true,
    });
    expect(ledger.latestViewerInput(surfaceId)).toMatchObject({
      consumerToken: "native-viewer",
      native: true,
    });
    const popup = new FakePage({ opener: page });
    context.addPage(popup);
    await withTimeout(ledger.resolveTarget(await popup.targetId()), 1000, {
      timeoutError: () => new Error("The attributed popup never registered"),
    });
    expect(ledger.latestViewerInput(surfaceId)).toMatchObject({
      consumerToken: "native-viewer",
      native: true,
    });
    ledger.recordAgentCommand(await page.targetId());
    expect(ledger.latestViewerInput(surfaceId)).toBeNull();
    ledger.recordViewerInput(surfaceId, "remote-viewer");
    expect(ledger.latestViewerInput(surfaceId)).toMatchObject({
      consumerToken: "remote-viewer",
      native: false,
    });
    now.mockReturnValue(15_000);
    expect(ledger.latestViewerInput(surfaceId)).toBeNull();
    ledger.recordViewerInput(surfaceId, null, true);
    expect(ledger.latestViewerInput(surfaceId)).toBeNull();
  } finally {
    now.mockRestore();
    await ledger.close();
  }
});

it("counts an attach as the agent's, and leaves what the person did still to hear", async () => {
  const page = new FakePage();
  const ledger = new SurfaceLedger(new FakeContext([page]));
  await ledger.start();
  const surfaceId = ledger.active()!.surface.id;
  const targetId = await page.targetId();
  const agentCommand = vi.fn();
  ledger.onAgentCommand(agentCommand);
  try {
    ledger.recordViewerInput(surfaceId, "viewer");
    ledger.recordHumanActivity(surfaceId, { kind: "typing" });
    expect(ledger.viewerInputAt(surfaceId, Date.now())).not.toBeNull();
    ledger.recordAgentCommand(targetId, true);
    expect(agentCommand).toHaveBeenCalledExactlyOnceWith(surfaceId);
    expect(ledger.latestViewerInput(surfaceId)).toBeNull();
    expect(ledger.viewerInputAt(surfaceId, Date.now())).toBeNull();
    expect(ledger.targetActivity(targetId)).toMatchObject({
      kind: "typing",
      sinceLastAgentCommand: true,
    });
    ledger.recordAgentCommand(targetId);
    expect(ledger.targetActivity(targetId)).toMatchObject({
      kind: "typing",
      sinceLastAgentCommand: false,
    });
  } finally {
    await ledger.close();
  }
});

it("names the viewer whose input a page edit followed, judged by when the edit happened", async () => {
  const page = new FakePage(),
    context = new FakeContext([page]);
  const ledger = new SurfaceLedger(context);
  await ledger.start();
  const surfaceId = ledger.active()!.surface.id;
  const targetId = await page.targetId();
  const now = vi.spyOn(Date, "now");
  try {
    now.mockReturnValue(10_000);
    ledger.recordViewerInput(surfaceId, "viewer");
    now.mockReturnValue(10_020);
    ledger.recordViewerInput(surfaceId, "viewer");
    // An edit's report can arrive after later input: only when it happened decides.
    expect(ledger.viewerInputAt(surfaceId, 10_005)).toEqual({
      consumerToken: "viewer",
      native: false,
    });
    expect(ledger.viewerInputAt(surfaceId, 9_999), "before any input").toBeNull();
    expect(ledger.viewerInputAt(surfaceId, 15_020), "past the activation lifetime").toBeNull();
    // An agent's command does not wait for the viewer's input, so an edit
    // after one, even with viewer input between, is nobody's for a while.
    now.mockReturnValue(10_030);
    ledger.recordAgentCommand(targetId);
    now.mockReturnValue(10_040);
    ledger.recordViewerInput(surfaceId, "viewer");
    expect(ledger.viewerInputAt(surfaceId, 10_045)).toBeNull();
    now.mockReturnValue(15_040);
    ledger.recordViewerInput(surfaceId, "viewer");
    expect(ledger.viewerInputAt(surfaceId, 15_041), "once the agent's command is old").toEqual({
      consumerToken: "viewer",
      native: false,
    });
    // Fast typing is still the person's: old input ages out without losing the window.
    now.mockReturnValue(16_000);
    for (let key = 0; key < 200; key++) {
      now.mockReturnValue(16_000 + key * 20);
      ledger.recordViewerInput(surfaceId, "viewer");
    }
    expect(ledger.viewerInputAt(surfaceId, 19_981)).toEqual({
      consumerToken: "viewer",
      native: false,
    });
    // A window the capped timeline no longer covers is nobody's: it could have held an agent.
    now.mockReturnValue(20_000);
    ledger.recordAgentCommand(targetId);
    for (let key = 1; key <= 1_024; key++) ledger.recordViewerInput(surfaceId, "viewer");
    expect(ledger.viewerInputAt(surfaceId, 20_001)).toBeNull();
    now.mockReturnValue(25_100);
    ledger.recordViewerInput(surfaceId, "viewer");
    expect(ledger.viewerInputAt(surfaceId, 25_101), "once the lost window is old").toEqual({
      consumerToken: "viewer",
      native: false,
    });
    // Input that names no viewer is nobody's.
    now.mockReturnValue(25_150);
    ledger.recordViewerInput(surfaceId, null);
    expect(ledger.viewerInputAt(surfaceId, 25_151)).toBeNull();
  } finally {
    now.mockRestore();
    await ledger.close();
  }
});

it("claims a page with a null opener without a parent targetId so it does not inherit another page's lineage (2a(ii))", async () => {
  const agentPage = new FakePage({ url: "https://agent.test/" });
  const context = new FakeContext([agentPage]);
  const claimTarget = vi.fn();
  const ledger = new SurfaceLedger(context, { claimTarget });
  await ledger.start();
  await flushMicrotasks();
  const agentTargetId = await agentPage.targetId();
  claimTarget.mockClear();
  try {
    const extensionTab = new FakePage({ url: "https://extension-opened.test/" });
    expect(await extensionTab.opener()).toBeNull();
    context.addPage(extensionTab);
    await flushMicrotasks();
    const extensionTargetId = await extensionTab.targetId();
    expect(claimTarget).toHaveBeenCalledWith(extensionTargetId, undefined);

    claimTarget.mockClear();
    const agentPopup = new FakePage({ url: "https://popup.test/", opener: agentPage });
    context.addPage(agentPopup);
    await flushMicrotasks();
    const popupTargetId = await agentPopup.targetId();
    expect(claimTarget).toHaveBeenCalledWith(popupTargetId, agentTargetId);
  } finally {
    await ledger.closeOwnedPages();
    await ledger.close();
  }
});

it("applies geometry on demand for early-announced surfaces and reconciles initial loading after Page.enable", async () => {
  const root = new FakePage({ title: "Root", url: "https://root.test/" });
  const context = new FakeContext([root]);
  const ledger = new SurfaceLedger(context);
  await ledger.start();
  const rootId = ledger.active()!.surface.id;
  const events: SurfaceLedgerEvent[] = [];
  ledger.subscribe((event) => events.push(event));
  ledger.recordViewerInput(rootId, "viewer-token");

  const pageEnable = Promise.withResolvers<Record<string, unknown>>();
  let pending = true;
  const popup = new FakePage({ opener: root, title: "Heavy", url: "https://heavy.test/" });
  Object.assign(popup, {
    navigations: {
      read: () => ({ pending, blankDocument: false, finished: pending ? 0 : 1 }),
      subscribe: () => () => {},
    },
  });
  popup.cdpSession.responses.set("Page.enable", () => pageEnable.promise);

  try {
    context.addPage(popup);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === "changed" &&
            e.change === "created" &&
            e.surface.url === "https://heavy.test/",
        ),
      ).toBe(true),
    );
    const created = events.find(
      (e) =>
        e.type === "changed" && e.change === "created" && e.surface.url === "https://heavy.test/",
    );
    if (!created || created.type !== "changed") throw new Error("Missing created event");
    const popupId = created.surface.id;
    expect(created.surface.loading).toBe(true);
    // Popup attribution carries the exact opener surface id.
    expect(events).toContainEqual({
      type: "popup",
      consumerToken: "viewer-token",
      openerId: rootId,
      surfaceId: popupId,
    });

    // withGeometry on an early-announced page applies initial metrics instead of returning null.
    const geometry = await ledger.withGeometry(popupId, async (_cdp, g) => g);
    expect(geometry).not.toBeNull();
    expect(geometry?.person).toEqual({ width: 709, height: 729 });

    // Load finishes before Page.enable takes effect: reconciling after Page.enable clears loading.
    pending = false;
    pageEnable.resolve({});
    await vi.waitFor(() =>
      expect(ledger.snapshot().find((s) => s.id === popupId)?.loading).toBeFalsy(),
    );
  } finally {
    pageEnable.resolve({});
    await ledger.closeOwnedPages();
    await ledger.close();
  }
});

it("preserves a discovered non-blank popup as asleep instead of closing it when late initialization fails", async () => {
  const root = new FakePage({ title: "Root", url: "https://root.test/" });
  const context = new FakeContext([root]);
  const ledger = new SurfaceLedger(context);
  await ledger.start();
  const events: SurfaceLedgerEvent[] = [];
  ledger.subscribe((event) => events.push(event));

  const pageEnable = Promise.withResolvers<Record<string, unknown>>();
  const popup = new FakePage({
    opener: root,
    title: "Recoverable",
    url: "https://recoverable.test/",
  });
  popup.cdpSession.responses.set("Page.enable", () => pageEnable.promise);

  try {
    context.addPage(popup);
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === "changed" &&
            e.change === "created" &&
            e.surface.url === "https://recoverable.test/",
        ),
      ).toBe(true),
    );
    const created = events.find(
      (e) =>
        e.type === "changed" &&
        e.change === "created" &&
        e.surface.url === "https://recoverable.test/",
    );
    if (!created || created.type !== "changed") throw new Error("Missing created event");

    pageEnable.reject(new Error("renderer died during init"));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(ledger.stateOf(created.surface.id)).toBe("suspended");
    expect(
      events.some(
        (e) => e.type === "changed" && e.change === "closed" && e.surface.id === created.surface.id,
      ),
    ).toBe(false);
  } finally {
    await ledger.closeOwnedPages();
    await ledger.close();
  }
});

it("dedupes redundant and backwards native loadingChanged progress ticks without emitting extra navigation events", async () => {
  type SurfaceListener = (event: {
    type: "loadingChanged";
    attemptId: number;
    loading: boolean;
    pendingUrl: string | null;
    progress: number | null;
    navigationError: null;
  }) => void;
  let listener: SurfaceListener | undefined;
  let current = {
    attemptId: 1,
    url: "https://progress.test/",
    loaderId: "loader-1",
    unreachableUrl: null as string | null,
    title: "Progress",
    loading: false,
    pendingUrl: null as string | null,
    progress: null as number | null,
    navigationError: null,
  };
  const page = new FakePage({ title: "Progress", url: "https://progress.test/" });
  Object.assign(page, {
    nativeSurface: {
      currentDocument: () => current,
      onEvent: (fn: SurfaceListener) => {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
      observeFavicon: () => ({
        refresh: () => {},
        dialog: () => {},
        close: async () => {},
      }),
      history: () => ({
        index: 0,
        entries: [{ index: 0, url: "https://progress.test/", title: "Progress" }],
      }),
    },
  });

  const ledger = new SurfaceLedger(new FakeContext([page]));
  await ledger.start();
  const events: SurfaceLedgerEvent[] = [];
  ledger.subscribe((event) => events.push(event));
  const updatedSurfaces = () =>
    events.flatMap((event) =>
      event.type === "changed" && event.change === "updated" ? [event.surface] : [],
    );

  try {
    const emitProgress = (loading: boolean, progress: number | null, pendingUrl: string | null) => {
      current = { ...current, loading, progress, pendingUrl };
      listener?.({
        type: "loadingChanged",
        attemptId: current.attemptId,
        loading,
        progress,
        pendingUrl,
        navigationError: null,
      });
    };

    emitProgress(true, 0.25, "https://progress.test/next");
    expect(updatedSurfaces()).toHaveLength(1);
    expect(updatedSurfaces().at(-1)).toMatchObject({ progress: 0.25, loading: true });

    // Duplicate progress and backwards progress within the same load are ignored completely.
    emitProgress(true, 0.25, "https://progress.test/next");
    emitProgress(true, 0.15, "https://progress.test/next");
    expect(updatedSurfaces()).toHaveLength(1);

    // Monotonic forward progress and completion each emit once cleanly.
    emitProgress(true, 0.75, "https://progress.test/next");
    expect(updatedSurfaces()).toHaveLength(2);
    expect(updatedSurfaces().at(-1)).toMatchObject({ progress: 0.75, loading: true });

    emitProgress(false, null, null);
    expect(updatedSurfaces()).toHaveLength(3);
    expect(updatedSurfaces().at(-1)?.progress).toBeNull();
    expect(updatedSurfaces().at(-1)?.loading).toBeFalsy();
  } finally {
    await ledger.closeOwnedPages();
    await ledger.close();
  }
});
