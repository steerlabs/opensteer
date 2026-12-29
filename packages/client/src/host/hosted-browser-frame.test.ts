import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostedOpenResult } from "@opensteer/protocol";
import { HostClientRequestError } from "./client.js";
import {
  HostedBrowserFrame,
  hostedRetryMessage,
  type HostedFrameHost,
  type HostedPhase,
} from "./hosted-browser-frame.js";
import { hostedTabId, type HostedBrowserHome } from "./hosted-browser-home.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHome(open: HostedBrowserHome["open"]): HostedBrowserHome {
  return {
    open,
    hint: vi.fn(async () => ({ synced: true }) as never),
  };
}

function makeHost(overrides: Partial<HostedFrameHost> = {}): HostedFrameHost {
  return {
    parent: "https://app.opensteer.test",
    keys: [],
    load: vi.fn(),
    post: vi.fn(),
    clear: vi.fn(),
    ...overrides,
  };
}

describe("HostedBrowserFrame", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("re-polls in 150 ms after a held waiting reply instead of backing off to 1-5 s", async () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const home = makeHome(
      vi.fn(async () => {
        calls.push(Date.now());
        if (calls.length <= 3) {
          await new Promise((resolve) => setTimeout(resolve, 5_500));
          return { waiting: "opening" } satisfies HostedOpenResult;
        }
        return { url: "https://run.opensteer.test/source/slot-1/browser.html?door=ticket1" };
      }),
    );
    const host = makeHost();
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      home,
      () => {},
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");

    await vi.advanceTimersByTimeAsync(17_000);

    expect(calls).toHaveLength(4);
    expect(calls[1]! - calls[0]!).toBe(5_650);
    expect(calls[2]! - calls[1]!).toBe(5_650);
    expect(calls[3]! - calls[2]!).toBe(5_650);
    expect(host.load).toHaveBeenCalledOnce();
  });

  it("uses the latest waiting word and keeps polling through an unfamiliar one", async () => {
    vi.useFakeTimers();
    const open = vi
      .fn<HostedBrowserHome["open"]>()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return { waiting: "growing" };
      })
      .mockResolvedValueOnce({ waiting: "opening" })
      .mockResolvedValueOnce({ waiting: "another wait" })
      .mockResolvedValueOnce({ url: "https://run.opensteer.test/browser.html?door=ticket" });
    const phase = vi.fn();
    const host = makeHost();
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      phase,
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(1500);
    expect(phase).toHaveBeenLastCalledWith("growing");
    await vi.advanceTimersByTimeAsync(150);
    expect(phase).toHaveBeenLastCalledWith("waiting");
    await vi.advanceTimersByTimeAsync(1000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(phase).toHaveBeenLastCalledWith("waiting");
    await vi.advanceTimersByTimeAsync(2000);
    expect(host.load).toHaveBeenCalledOnce();
  });

  it("shows opening on return until the Home confirms more room is coming", async () => {
    vi.useFakeTimers();
    const next = deferred<HostedOpenResult>();
    const open = vi
      .fn<HostedBrowserHome["open"]>()
      .mockResolvedValueOnce({ waiting: "growing" })
      .mockReturnValueOnce(next.promise);
    const phase = vi.fn();
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      phase,
      () => {},
      () => {},
    );
    const detach = frame.mount(makeHost());
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(phase).toHaveBeenLastCalledWith("growing");
    frame.visibility(false, false);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(open).toHaveBeenCalledOnce();
    frame.visibility(true, true, "tab-1");
    expect(open).toHaveBeenCalledTimes(2);
    expect(phase).toHaveBeenLastCalledWith("opening");
    next.resolve({ waiting: "growing" });
    await vi.advanceTimersByTimeAsync(0);
    expect(phase).toHaveBeenLastCalledWith("growing");
    detach();
  });

  it("keeps unheld waiting replies, watch, and capacity on their calm backoff rhythm", async () => {
    vi.useFakeTimers();
    const interactiveCalls: number[] = [];
    const interactiveHome = makeHome(
      vi.fn(async () => {
        interactiveCalls.push(Date.now());
        return { waiting: "opening" } satisfies HostedOpenResult;
      }),
    );
    const interactive = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      interactiveHome,
      () => {},
      () => {},
      () => {},
    );
    interactive.mount(makeHost());
    interactive.visibility(true, true, "tab-1");

    await vi.advanceTimersByTimeAsync(12_500);
    // Unheld reply (< 1 s): stays on calm 1s -> 2s -> 4s -> 5s backoff.
    expect(interactiveCalls.map((at) => at - interactiveCalls[0]!)).toEqual([
      0, 1000, 3000, 7000, 12000,
    ]);
    interactive.visibility(false, false);

    // Watch stays on its 1,000 ms rhythm even on waiting.
    const watchCalls: number[] = [];
    const watchHome = makeHome(
      vi.fn(async () => {
        watchCalls.push(Date.now());
        return { waiting: "opening" } satisfies HostedOpenResult;
      }),
    );
    const watch = new HostedBrowserFrame(
      { browserId: "b-1", watch: true, tabId: hostedTabId("b-1", "tab-1") },
      watchHome,
      () => {},
      () => {},
      () => {},
    );
    watch.mount(makeHost());
    watch.visibility(true, false);

    await vi.advanceTimersByTimeAsync(2_500);
    expect(watchCalls.map((at) => at - watchCalls[0]!)).toEqual([0, 1000, 2000]);
    watch.visibility(false, false);

    // Full capacity stays on 5,000 ms.
    const fullCalls: number[] = [];
    const fullHome = makeHome(
      vi.fn(async () => {
        fullCalls.push(Date.now());
        return { waiting: "full" } satisfies HostedOpenResult;
      }),
    );
    const full = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      fullHome,
      () => {},
      () => {},
      () => {},
    );
    full.mount(makeHost());
    full.visibility(true, true, "tab-1");

    await vi.advanceTimersByTimeAsync(10_500);
    expect(fullCalls.map((at) => at - fullCalls[0]!)).toEqual([0, 5000, 10000]);
    full.visibility(false, false);
  });

  it("runs desktop permit and passkeys availability checks in parallel", async () => {
    const permitGate = deferred<{ id: string; release: () => void }>();
    const passkeysGate = deferred<boolean>();
    const order: string[] = [];
    const host = makeHost({
      permit: vi.fn(() => {
        order.push("permit-start");
        return permitGate.promise;
      }),
      passkeys: {
        available: vi.fn(() => {
          order.push("passkeys-start");
          return passkeysGate.promise;
        }),
        perform: vi.fn(),
        cancel: vi.fn(async () => {}),
      },
    });
    const home = makeHome(
      vi.fn(async () => ({
        url: "https://run.opensteer.test/source/slot-1/browser.html?door=ticket1",
      })),
    );
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      home,
      () => {},
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");

    await Promise.resolve();
    await Promise.resolve();
    // Both must have started before either resolves.
    expect(new Set(order)).toEqual(new Set(["permit-start", "passkeys-start"]));

    permitGate.resolve({ id: "frame-1", release: vi.fn() });
    passkeysGate.resolve(true);
    await vi.waitFor(() => expect(host.load).toHaveBeenCalledOnce());
  });

  it("keeps an in-flight /open alive when hidden for main and uses its one-time ticket 1.2 s later", async () => {
    vi.useFakeTimers();
    const firstTicket = deferred<HostedOpenResult>();
    const open = vi.fn(() => firstTicket.promise);
    const host = makeHost();
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      () => {},
      () => {},
      () => {},
    );
    frame.mount(host);

    // Second profile clicked: /open starts in flight.
    frame.visibility(true, true, "tab-2");
    expect(open).toHaveBeenCalledOnce();

    // Person switches to main while /open is in flight: pane hides, but opening continues.
    frame.visibility(false, false);
    // Ticket #1 arrives while hidden: must NOT show/load while hidden.
    firstTicket.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket1",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(host.load).not.toHaveBeenCalled();

    // 1.2 s later person clicks back to second profile: uses Ticket #1 immediately with NO second /open.
    await vi.advanceTimersByTimeAsync(1_200);
    frame.visibility(true, true, "tab-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledOnce();
    expect(host.load).toHaveBeenCalledOnce();
    expect((host.load as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("door=ticket1");
  });

  it("drops a held one-time ticket after short expiry or sign-out and never loads it", async () => {
    vi.useFakeTimers();
    const firstTicket = deferred<HostedOpenResult>();
    const open = vi
      .fn<HostedBrowserHome["open"]>()
      .mockReturnValueOnce(firstTicket.promise)
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket2",
      });
    const host = makeHost();
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      () => {},
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-2");
    frame.visibility(false, false);
    firstTicket.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket1",
    });
    await vi.advanceTimersByTimeAsync(0);

    // Past the short client TTL (45 s < 60 s door ticket expiry), the held ticket is discarded.
    await vi.advanceTimersByTimeAsync(46_000);
    frame.visibility(true, true, "tab-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(2);
    expect(host.load).toHaveBeenCalledOnce();
    expect((host.load as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("door=ticket2");
  });

  it("shares the single in-flight /open when returning 1.2 s later before it settles, and drops on sign-out", async () => {
    vi.useFakeTimers();
    const firstTicket = deferred<HostedOpenResult>();
    const open = vi.fn(() => firstTicket.promise);
    const host = makeHost();
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      () => {},
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-2");
    frame.visibility(false, false);
    await vi.advanceTimersByTimeAsync(1_200);
    // Person returns before Ticket #1 even finishes: still ONE /open in flight.
    frame.visibility(true, true, "tab-2");
    expect(open).toHaveBeenCalledOnce();
    firstTicket.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket1",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.load).toHaveBeenCalledOnce();
    expect((host.load as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("door=ticket1");

    // Sign-out while a ticket is held hidden discards it permanently.
    const second = deferred<HostedOpenResult>();
    const host2 = makeHost();
    const frame2 = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(vi.fn(() => second.promise)),
      () => {},
      () => {},
      () => {},
    );
    frame2.mount(host2);
    frame2.visibility(true, true, "tab-2");
    frame2.visibility(false, false);
    second.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket-revoked",
    });
    await vi.advanceTimersByTimeAsync(0);
    frame2.signOut();
    frame2.visibility(true, true, "tab-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(host2.load).not.toHaveBeenCalled();
  });

  it("aborts a held-ticket admission cleanly if detached or superseded while awaiting permit", async () => {
    vi.useFakeTimers();
    const firstTicket = deferred<HostedOpenResult>();
    const permitGate = deferred<{ id: string; release: () => void }>();
    const release = vi.fn();
    const host = makeHost({
      permit: vi.fn(() => permitGate.promise),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(vi.fn(() => firstTicket.promise)),
      () => {},
      () => {},
      () => {},
    );
    const detach = frame.mount(host);
    frame.visibility(true, true, "tab-2");
    frame.visibility(false, false);
    firstTicket.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=ticket1",
    });
    await vi.advanceTimersByTimeAsync(0);

    // Return starts held-ticket admitUrl(), now blocked awaiting host.permit().
    frame.visibility(true, true, "tab-2");
    expect(host.permit).toHaveBeenCalledOnce();
    // Detach (or reopen/cancel) before permit resolves: must abort and release permit, never load.
    detach();
    permitGate.resolve({ id: "frame-stale", release });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledOnce();
    expect(host.load).not.toHaveBeenCalled();
  });

  it("preopen warms admission before mount and serves the held ticket immediately on click without a second /open", async () => {
    vi.useFakeTimers();
    const ticket = deferred<HostedOpenResult>();
    const open = vi.fn(() => ticket.promise);
    const phases: string[] = [];
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );

    // Committed pointerdown before HostedBrowserView mounts.
    frame.preopen();
    expect(open).toHaveBeenCalledOnce();
    // Repeated preopen is a no-op.
    frame.preopen();
    expect(open).toHaveBeenCalledOnce();

    // Ticket arrives before click mounts the frame: held cleanly, no error, no load.
    ticket.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=preopened1",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(phases).toEqual([]);

    // Click mounts and shows the frame (even without a tab resume): loads preopened ticket
    // immediately with NO second /open and NO hijacked ?tab= parameter.
    const host = makeHost();
    frame.mount(host);
    frame.visibility(true, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledOnce();
    expect(host.load).toHaveBeenCalledOnce();
    const loadedUrl = (host.load as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(loadedUrl).toContain("door=preopened1");
    expect(loadedUrl).not.toContain("tab=");
  });

  it("preopen fails closed with offline retry if held ticket matches host.parent origin", async () => {
    vi.useFakeTimers();
    const open = vi.fn(async () => ({
      url: "https://app.opensteer.test/source/slot-2/browser.html?door=same-origin",
    }));
    const phases: string[] = [];
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.preopen();
    await vi.advanceTimersByTimeAsync(0);
    const host = makeHost({ parent: "https://app.opensteer.test" });
    frame.mount(host);
    frame.visibility(true, true, "tab-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(host.load).not.toHaveBeenCalled();
    expect(phases.at(-1)).toBe("offline");
  });

  it("preopen joins an in-flight request when clicked before reply, and never retries on an abandoned wait", async () => {
    vi.useFakeTimers();
    const inFlight = deferred<HostedOpenResult>();
    const open = vi.fn(() => inFlight.promise);
    const frame = new HostedBrowserFrame(
      { browserId: "second-profile", watch: false },
      makeHome(open),
      () => {},
      () => {},
      () => {},
    );
    frame.preopen();
    const host = makeHost();
    frame.mount(host);
    frame.visibility(true, true, "tab-2");
    // Must reuse the single in-flight preopen call.
    expect(open).toHaveBeenCalledOnce();
    inFlight.resolve({
      url: "https://run.opensteer.test/source/slot-2/browser.html?door=joined1",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.load).toHaveBeenCalledOnce();
    expect((host.load as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toContain("door=joined1");

    // Abandoned preopen that gets {waiting} must NOT schedule retries while unmounted/hidden.
    const abandonedOpen = vi.fn(async () => ({ waiting: "opening" as const }));
    const frame2 = new HostedBrowserFrame(
      { browserId: "abandoned", watch: false },
      makeHome(abandonedOpen),
      () => {},
      () => {},
      () => {},
    );
    frame2.preopen();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(abandonedOpen).toHaveBeenCalledOnce();
  });

  const keepingTryingWords = "Can’t reach your browser right now. Opensteer keeps trying.";
  const sampleTabs = {
    t: "tabs" as const,
    active: "tab-1",
    tabs: [
      {
        id: "tab-1",
        url: "https://example.org/",
        title: "Example",
        icon: "",
        canGoBack: false,
        canGoForward: false,
        popup: false,
        openerId: null,
        crashed: false,
        unresponsive: false,
      },
    ],
  };

  function connectFrame(receive: (message: unknown) => void) {
    receive({ os: "browser", t: "ready", speaks: [1] });
    receive({ t: "connected", v: 1, caps: {} });
    receive(sampleTabs);
  }

  it("recovers automatically when the browser host starts serving 25 seconds after /open answers", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const start = Date.now();
    let ticket = 0;
    const phases: HostedPhase[] = [];
    const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: `https://run.opensteer.test/source/slot-12/browser.html?door=t${++ticket}`,
    }));
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (Date.now() - start >= 25_000) connectFrame(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");
    expect(hostedRetryMessage(phases.at(-1)!)).toBe(keepingTryingWords);
    expect(open).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(phases.at(-1)).toBe("live");
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("recovers automatically when the browser host comes back 5 minutes later, with bounded growing pauses", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const start = Date.now();
    let ticket = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const callTimes: number[] = [];
    const phases: HostedPhase[] = [];
    const open = vi.fn<HostedBrowserHome["open"]>(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      callTimes.push(Date.now() - start);
      try {
        return {
          url: `https://run.opensteer.test/source/slot-12/browser.html?door=t${++ticket}`,
        };
      } finally {
        inFlight--;
      }
    });
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (Date.now() - start >= 5 * 60_000) connectFrame(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 30_000);

    expect(phases.at(-1)).toBe("live");
    expect(maxInFlight).toBe(1);
    // 0 s, 10 s (immediate retry), 25 s (+5 s pause after 20 s timeout), 45 s (+10 s pause),
    // 70 s (+15 s pause), then +25 s cycle (10 s handshake + 15 s cap) thereafter.
    expect(callTimes.slice(0, 6)).toEqual([0, 10_000, 25_000, 45_000, 70_000, 95_000]);
    for (let i = 4; i < callTimes.length; i++) {
      expect(callTimes[i]! - callTimes[i - 1]!).toBeLessThanOrEqual(25_000);
      expect(callTimes[i]! - callTimes[i - 1]!).toBeGreaterThanOrEqual(22_000);
    }
  });

  it("keeps asking slowly with jitter when the host never answers and keeps the waiting line steady", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random");
    const timesA: number[] = [];
    const timesB: number[] = [];
    const phasesA: HostedPhase[] = [];
    const start = Date.now();
    const openA = vi.fn<HostedBrowserHome["open"]>(async () => {
      timesA.push(Date.now() - start);
      return { url: "https://run.opensteer.test/source/slot-12/browser.html?door=a" };
    });
    const openB = vi.fn<HostedBrowserHome["open"]>(async () => {
      timesB.push(Date.now() - start);
      return { url: "https://run.opensteer.test/source/slot-12/browser.html?door=b" };
    });
    const frameA = new HostedBrowserFrame(
      { browserId: "b-a", watch: false },
      makeHome(openA),
      (phase) => phasesA.push(phase),
      () => {},
      () => {},
    );
    const frameB = new HostedBrowserFrame(
      { browserId: "b-b", watch: false },
      makeHome(openB),
      () => {},
      () => {},
      () => {},
    );
    frameA.mount(makeHost());
    frameB.mount(makeHost());
    random.mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValue(0.5);
    frameA.visibility(true, true, "tab-a");
    frameB.visibility(true, true, "tab-b");
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    // First slow retry after 20 s: 4 000 ms for A (random=0) vs 5 000 ms for B (random=1).
    expect(timesA[2]).toBe(24_000);
    expect(timesB[2]).toBe(25_000);
    expect(timesA.length).toBeGreaterThan(20);
    expect(phasesA.at(-1)).toBe("retrying");
    // Once retrying begins, background probes do not flash back to connecting or stopped offline.
    const firstRetryIndex = phasesA.indexOf("retrying");
    expect(firstRetryIndex).toBeGreaterThan(0);
    expect(phasesA.slice(firstRetryIndex).every((phase) => phase === "retrying")).toBe(true);
  });

  it("stops asking while hidden (between retries or mid-probe) and asks at once when shown again", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    let readyToServe = false;
    const phases: HostedPhase[] = [];
    const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=vis",
    }));
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (readyToServe) connectFrame(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");
    expect(open).toHaveBeenCalledTimes(2);

    // Hidden while waiting on the 5 s timer: zero asks over 10 minutes.
    frame.visibility(false, false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(open).toHaveBeenCalledTimes(2);

    // Shown again: asks immediately (0 ms), starting probe #3.
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(3);
    expect(host.load).toHaveBeenCalledTimes(3);

    // Hidden mid-probe (before 10 s handshake expires): unloads probe and asks nothing.
    await vi.advanceTimersByTimeAsync(3_000);
    frame.visibility(false, false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(open).toHaveBeenCalledTimes(3);

    // Shown again after machine is up: asks immediately and connects.
    readyToServe = true;
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(4);
    expect(phases.at(-1)).toBe("live");
  });

  it("pauses when the network goes away and asks at once when it comes back", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    let readyToServe = false;
    const phases: HostedPhase[] = [];
    const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=net",
    }));
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (readyToServe) connectFrame(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");
    expect(open).toHaveBeenCalledTimes(2);

    frame.network(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(open).toHaveBeenCalledTimes(2);

    // Network returning while hidden must wait until the window is shown.
    frame.visibility(false, false);
    frame.network(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledTimes(2);

    // Shown again while online asks immediately; then offline -> online while visible asks immediately.
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(3);
    frame.network(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledTimes(3);

    readyToServe = true;
    frame.network(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(4);
    expect(phases.at(-1)).toBe("live");
  });

  it.each([
    ["signedOut", async () => ({ signedOut: true as const }), "signedOut", null],
    ["closed", async () => ({ closed: true as const }), "closed", null],
    [
      "not_found",
      async () => {
        throw new HostClientRequestError({
          code: "not_found",
          message: "Browser unavailable.",
          status: 404,
        });
      },
      "offline",
      "Can’t reach your browser.",
    ],
    [
      "no-exit",
      async () => {
        throw new HostClientRequestError({
          code: "runner_offline",
          reason: "no-exit",
          message: "No exit available.",
          status: 409,
        });
      },
      "offline",
      "Can’t reach your browser.",
    ],
    [
      "incompatible-browser-reply",
      async () => {
        throw new HostClientRequestError({
          code: "runner_offline",
          reason: "incompatible-browser-reply",
          message: "Update required.",
          status: 503,
        });
      },
      "updateRequired",
      "Check for updates and try again.",
    ],
    [
      "invalid-parent-origin",
      async () => ({ url: "https://app.opensteer.test/source/slot-12/browser.html?door=bad" }),
      "offline",
      "Can’t reach your browser.",
    ],
  ] as const)(
    "stops asking and drops the trying-again wording on a definite refusal (%s)",
    async (_label, refusal, expectedPhase, expectedWords) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(1);
      const phases: HostedPhase[] = [];
      const open = vi
        .fn<HostedBrowserHome["open"]>()
        .mockResolvedValueOnce({
          url: "https://run.opensteer.test/source/slot-12/browser.html?door=t1",
        })
        .mockResolvedValueOnce({
          url: "https://run.opensteer.test/source/slot-12/browser.html?door=t2",
        })
        .mockImplementationOnce(refusal);
      const frame = new HostedBrowserFrame(
        { browserId: "b-1", watch: false },
        makeHome(open),
        (phase) => phases.push(phase),
        () => {},
        () => {},
      );
      frame.mount(makeHost());
      frame.visibility(true, true, "tab-1");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(phases.at(-1)).toBe("retrying");
      expect(hostedRetryMessage(phases.at(-1)!)).toBe(keepingTryingWords);

      // Slow retry #3 hits the definite refusal.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(open).toHaveBeenCalledTimes(3);
      expect(phases.at(-1)).toBe(expectedPhase);
      expect(hostedRetryMessage(phases.at(-1)!)).toBe(expectedWords);
      expect(hostedRetryMessage(phases.at(-1)!)).not.toBe(keepingTryingWords);

      // Timers, hide/show, and network return must never ask again.
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      frame.visibility(false, false);
      frame.visibility(true, true, "tab-1");
      frame.network(false);
      frame.network(true);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(open).toHaveBeenCalledTimes(3);
    },
  );

  it("stops asking and switches to its own sentence when start_failed arrives during slow retries", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const phases: HostedPhase[] = [];
    let loads = 0;
    const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=sf",
    }));
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (++loads === 3) receive({ os: "browser", t: "start_failed" });
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(25_000);

    expect(phases.at(-1)).toBe("startFailed");
    expect(hostedRetryMessage(phases.at(-1)!)).toBe("Your browser couldn't start.");
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    frame.visibility(false, false);
    frame.visibility(true, true, "tab-1");
    frame.network(false);
    frame.network(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("Try again asks at once while waiting or probing, and joins an in-flight /open without starting a second ticket or retry loop", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    const phases: HostedPhase[] = [];
    const pendingOpen = deferred<HostedOpenResult>();
    const receivers: ((message: unknown) => void)[] = [];
    const open = vi
      .fn<HostedBrowserHome["open"]>()
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=t1",
      })
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=t2",
      })
      // #3: immediate Try again while waiting on the 5 s slow-retry timer
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=t3",
      })
      // #4: Try again while probe #3 is mid-handshake (before 10 s deadline)
      .mockReturnValueOnce(pendingOpen.promise)
      // #5: later automatic retry after #4 times out
      .mockResolvedValue({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=t5",
      });
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        receivers.push(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");
    expect(open).toHaveBeenCalledTimes(2);

    // (a) Try again while waiting on the slow-retry timer: asks immediately, old timer cancelled.
    frame.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(3);
    expect(host.load).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_000);
    // Old 5 s timer must NOT have fired a duplicate /open.
    expect(open).toHaveBeenCalledTimes(3);

    // (b) Try again while probe #3 is still in its 10 s handshake: unloads probe #3 and asks at once.
    frame.retry();
    expect(open).toHaveBeenCalledTimes(4);
    expect(phases.at(-1)).toBe("opening");

    // (c) Try again (even twice) while /open #4 is still in flight: joins the single in-flight call.
    frame.retry();
    frame.retry();
    expect(open).toHaveBeenCalledTimes(4);

    // Old probe #3's remaining 5 s deadline must not fire anything.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(open).toHaveBeenCalledTimes(4);

    // Resolve the single in-flight /open #4 -> loads cleanly once and connects.
    pendingOpen.resolve({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=t4",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.load).toHaveBeenCalledTimes(4);
    expect((host.load as ReturnType<typeof vi.fn>).mock.calls[3]?.[0]).toContain("door=t4");
    connectFrame(receivers[3]!);
    expect(phases.at(-1)).toBe("live");
  });

  it("keeps retrying when ready arrives without connected on the same origin, while read-only watch keeps its own rule", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);

    // Person frame: ready arrives but connected does not until t = 25 s -> retries on same origin and recovers.
    const start = Date.now();
    const personPhases: HostedPhase[] = [];
    const personOpen = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=same",
    }));
    const personHost = makeHost({
      load: vi.fn((_address, receive) => {
        if (Date.now() - start >= 15_000) connectFrame(receive);
        else receive({ os: "browser", t: "ready", speaks: [1] });
      }),
    });
    const person = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(personOpen),
      (phase) => personPhases.push(phase),
      () => {},
      () => {},
    );
    person.mount(personHost);
    person.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(personPhases.at(-1)).toBe("retrying");
    expect(personOpen).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(personOpen).toHaveBeenCalledTimes(3);
    expect(personPhases.at(-1)).toBe("live");

    // Read-only watch: stops permanently at offline after two silent deadlines (no slow retries).
    const watchPhases: HostedPhase[] = [];
    const watchOpen = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=watch",
    }));
    const watch = new HostedBrowserFrame(
      { browserId: "b-1", watch: true, tabId: hostedTabId("b-1", "tab-1") },
      makeHome(watchOpen),
      (phase) => watchPhases.push(phase),
      () => {},
      () => {},
    );
    watch.mount(makeHost());
    watch.visibility(true, false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(watchOpen).toHaveBeenCalledTimes(2);
    expect(watchPhases.at(-1)).toBe("offline");
  });

  it("does not flicker opening on Watch asleep polls or initial-open retry ticks", async () => {
    vi.useFakeTimers();

    // (a) Read-only Watch polling { asleep: true } every 1 s must not flash "opening" on each tick.
    const watchPhases: HostedPhase[] = [];
    const watchOpen = vi.fn<HostedBrowserHome["open"]>(async () => ({ asleep: true }));
    const watch = new HostedBrowserFrame(
      { browserId: "b-1", watch: true, tabId: hostedTabId("b-1", "tab-1") },
      makeHome(watchOpen),
      (phase) => watchPhases.push(phase),
      () => {},
      () => {},
    );
    watch.mount(makeHost());
    watch.visibility(true, false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(watchOpen.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(watchPhases.filter((phase) => phase === "opening")).toHaveLength(1);
    expect(watchPhases.at(-1)).toBe("sleeping");

    // (b) Initial interactive open retrying after transport-unreachable keeps "retrying" while in flight.
    const pendingRetry = deferred<HostedOpenResult>();
    const personPhases: HostedPhase[] = [];
    const personOpen = vi
      .fn<HostedBrowserHome["open"]>()
      .mockRejectedValueOnce(
        new HostClientRequestError({
          code: "internal",
          reason: "transport-unreachable",
          message: "Offline",
          status: 500,
          retryable: true,
        }),
      )
      .mockReturnValueOnce(pendingRetry.promise);
    const person = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(personOpen),
      (phase) => personPhases.push(phase),
      () => {},
      () => {},
    );
    person.mount(makeHost());
    person.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(personPhases.at(-1)).toBe("retrying");
    expect(personPhases.filter((phase) => phase === "opening")).toHaveLength(1);

    // Next retry tick starts /open #2: must keep "retrying" instead of flashing "opening".
    await vi.advanceTimersByTimeAsync(1_000);
    expect(personOpen).toHaveBeenCalledTimes(2);
    expect(personPhases.at(-1)).toBe("retrying");
    expect(personPhases.filter((phase) => phase === "opening")).toHaveLength(1);
    pendingRetry.resolve({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=recovered",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(personPhases.at(-1)).toBe("connecting");
  });

  it("clears offline state across detach and remount so retries still schedule while online", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    let readyToServe = false;
    const phases: HostedPhase[] = [];
    const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
      url: "https://run.opensteer.test/source/slot-12/browser.html?door=remount",
    }));
    const hostFactory = () =>
      makeHost({
        load: vi.fn((_address, receive) => {
          if (readyToServe) connectFrame(receive);
        }),
      });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    const detach = frame.mount(hostFactory());
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(0);
    // Go offline, then unmount (detach).
    frame.network(false);
    detach();

    // Remount while back online (no network(true) delivered while detached).
    frame.mount(hostFactory());
    frame.visibility(true, true, "tab-1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");
    const asksBeforeRetry = open.mock.calls.length;

    readyToServe = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(open).toHaveBeenCalledTimes(asksBeforeRetry + 1);
    expect(phases.at(-1)).toBe("live");
  });

  it("keeps a new tab without resume retrying slowly after transient bare runner_offline during slow recovery", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    let readyToServe = false;
    const phases: HostedPhase[] = [];
    const open = vi
      .fn<HostedBrowserHome["open"]>()
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=n1",
      })
      .mockResolvedValueOnce({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=n2",
      })
      .mockRejectedValueOnce(
        new HostClientRequestError({
          code: "runner_offline",
          message: "Cloud browser unavailable.",
          status: 503,
        }),
      )
      .mockResolvedValue({
        url: "https://run.opensteer.test/source/slot-12/browser.html?door=n4",
      });
    const host = makeHost({
      load: vi.fn((_address, receive) => {
        if (readyToServe) connectFrame(receive);
      }),
    });
    const frame = new HostedBrowserFrame(
      { browserId: "b-1", watch: false },
      makeHome(open),
      (phase) => phases.push(phase),
      () => {},
      () => {},
    );
    frame.mount(host);
    // Brand-new tab launch: no resume tabId passed.
    frame.visibility(true, true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(phases.at(-1)).toBe("retrying");

    // Slow retry #3 hits bare runner_offline (503) during recovery -> stays retrying, does not stop.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(phases.at(-1)).toBe("retrying");

    // Slow retry #4 recovers automatically when the host serves.
    readyToServe = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(open).toHaveBeenCalledTimes(4);
    expect(phases.at(-1)).toBe("live");
  });

  it.each([
    "startup-timeout",
    "ready-without-connected",
    "initial-transport-error",
    "hidden-then-shown",
    "offline-then-online",
    "offline-detach-remount-online",
  ] as const)(
    "never leaves retrying shown while visible and online without a follow-up ask (%s)",
    async (path) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(1);
      let currentPhase: HostedPhase = "idle";
      let openCount = 0;
      const open = vi.fn<HostedBrowserHome["open"]>(async () => {
        openCount++;
        if (path === "initial-transport-error" && openCount === 1) {
          throw new HostClientRequestError({
            code: "internal",
            reason: "transport-unreachable",
            message: "Offline",
            status: 500,
            retryable: true,
          });
        }
        return {
          url: `https://run.opensteer.test/source/slot-12/browser.html?door=inv${openCount}`,
        };
      });
      const hostFactory = () =>
        makeHost({
          load: vi.fn((_address, receive) => {
            if (path === "ready-without-connected") {
              receive({ os: "browser", t: "ready", speaks: [1] });
            }
          }),
        });
      const frame = new HostedBrowserFrame(
        { browserId: "b-1", watch: false },
        makeHome(open),
        (phase) => {
          currentPhase = phase;
        },
        () => {},
        () => {},
      );
      const detach = frame.mount(hostFactory());
      frame.visibility(true, true, "tab-1");

      if (path === "startup-timeout") {
        await vi.advanceTimersByTimeAsync(20_000);
      } else if (path === "ready-without-connected") {
        await vi.advanceTimersByTimeAsync(10_000);
      } else if (path === "initial-transport-error") {
        await vi.advanceTimersByTimeAsync(0);
      } else if (path === "hidden-then-shown") {
        await vi.advanceTimersByTimeAsync(20_000);
        frame.visibility(false, false);
        await vi.advanceTimersByTimeAsync(60_000);
        frame.visibility(true, true, "tab-1");
        await vi.advanceTimersByTimeAsync(10_000);
      } else if (path === "offline-then-online") {
        await vi.advanceTimersByTimeAsync(20_000);
        frame.network(false);
        await vi.advanceTimersByTimeAsync(60_000);
        frame.network(true);
        await vi.advanceTimersByTimeAsync(10_000);
      } else if (path === "offline-detach-remount-online") {
        await vi.advanceTimersByTimeAsync(0);
        frame.network(false);
        detach();
        frame.mount(hostFactory());
        frame.visibility(true, true, "tab-1");
        await vi.advanceTimersByTimeAsync(20_000);
      }

      // Whenever "retrying" stands on screen while visible and online, a real follow-up ask must fire.
      expect(currentPhase).toBe("retrying");
      expect(hostedRetryMessage(currentPhase)).toBe(keepingTryingWords);
      const before = open.mock.calls.length;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(open.mock.calls.length).toBeGreaterThan(before);
    },
  );
});
