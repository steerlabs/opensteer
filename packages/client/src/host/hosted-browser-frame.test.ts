import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostedOpenResult } from "@opensteer/protocol";
import { HostedBrowserFrame, type HostedFrameHost } from "./hosted-browser-frame.js";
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
});
