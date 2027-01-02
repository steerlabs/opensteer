import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clientLoginId,
  createConnectionController,
  type ConnectionAttempt,
  type ConnectionLease,
} from "./connection-controller.js";
import { connectionNotice } from "./connection-notice.js";
import {
  classifyClientFailure,
  ClientOperationError,
  type ClientFailure,
} from "./operation-error.js";
import { homeLeavingReasons, HostTransportError } from "./host-transport-error.js";
import type {
  ClientLifecycle,
  ClientLifecycleSnapshot,
  ClientNetworkPath,
  ClientNetworkState,
} from "../host/lifecycle.js";

function lifecycle() {
  let state: ClientLifecycleSnapshot = { network: "online", visibility: "foreground" };
  const foreground = new Set<() => void>(),
    background = new Set<() => void>();
  const network = new Set<(state: ClientNetworkState, path: ClientNetworkPath) => void>();
  const port: ClientLifecycle = {
    getSnapshot: () => state,
    onForeground: (fn) => {
      foreground.add(fn);
      return () => foreground.delete(fn);
    },
    onBackground: (fn) => {
      background.add(fn);
      return () => background.delete(fn);
    },
    onNetworkChange: (fn) => {
      network.add(fn);
      return () => network.delete(fn);
    },
  };
  return {
    port,
    background() {
      state = { ...state, visibility: "background" };
      background.forEach((fn) => fn());
    },
    foreground() {
      state = { ...state, visibility: "foreground" };
      foreground.forEach((fn) => fn());
    },
    network(value: ClientNetworkState, path: ClientNetworkPath = "changed") {
      state = { ...state, network: value };
      network.forEach((fn) => fn(value, path));
    },
  };
}
function lease(): ConnectionLease {
  return { closed: new Promise(() => {}), probe: async () => {}, close: () => {} };
}
afterEach(() => vi.useRealTimers());
describe("session recovery owner", () => {
  it("resets retry delays after a healthy attachment even when the clock goes back", async () => {
    vi.useFakeTimers();
    const closed = Promise.withResolvers<ClientFailure>();
    let online = false;
    const connect = vi.fn(async (): Promise<ConnectionLease> => {
      if (!online) throw new HostTransportError("unreachable");
      return { ...lease(), closed: closed.promise };
    });
    const connection = createConnectionController({
      driver: { connect },
      random: () => 1,
      idleProbes: false,
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(18_899);
      online = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.getSnapshot().phase).toBe("ready");
      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(30_000);
      online = false;
      const before = connect.mock.calls.length;
      closed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
      await vi.advanceTimersByTimeAsync(300);
      expect(connect.mock.calls.length).toBe(before + 1);
    } finally {
      connection.dispose();
    }
  });

  it("keeps a young handshake on reachability validation and resets the sleeping backoff", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const attempts: ConnectionAttempt[] = [];
    const failed = classifyClientFailure(new HostTransportError("unreachable"));
    const connection = createConnectionController({
      lifecycle: life.port,
      random: () => 1,
      backoff: { baseMs: 1_000, maximumMs: 12_000 },
      driver: {
        connect(attempt) {
          attempts.push(attempt);
          return new Promise(() => {});
        },
      },
    });
    try {
      connection.start();
      attempts[0]!.fail?.(failed);
      await vi.advanceTimersByTimeAsync(1_000);
      attempts[1]!.fail?.(failed);
      await vi.advanceTimersByTimeAsync(5);
      life.network("online", "reachable");
      expect(attempts).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1_000);
      life.network("online", "reachable");
      expect(attempts).toHaveLength(3);
      expect(attempts[2]!.signal.aborted).toBe(false);
      expect(connection.getSnapshot().pathRevision).toBe(0);
      attempts[2]!.fail?.(failed);
      await vi.advanceTimersByTimeAsync(999);
      expect(attempts).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(4);
      life.network("online", "changed");
      expect(attempts[3]!.signal.aborted).toBe(true);
      expect(attempts).toHaveLength(5);
    } finally {
      connection.dispose();
    }
  });

  it("keeps retry intent with its attempt and wakes a sleeping retry on a same-path signal", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const attempts: ConnectionAttempt[] = [];
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: {
        connect(attempt) {
          attempts.push(attempt);
          return new Promise(() => {});
        },
      },
    });
    try {
      connection.start();
      connection.retry();
      attempts[1]!.fail?.(classifyClientFailure(new HostTransportError("unreachable")));
      life.network("online", "same");
      expect(attempts.map(({ intent }) => intent)).toEqual(["automatic", "explicit", "automatic"]);
    } finally {
      connection.dispose();
    }
  });

  it("replaces a dead phone socket after a long background and backward clock jump", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const connect = vi.fn(async () => ({ ...lease(), probe: () => new Promise<void>(() => {}) }));
    const connection = createConnectionController({ driver: { connect }, lifecycle: life.port });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      life.background();
      await vi.advanceTimersByTimeAsync(30_000);
      vi.setSystemTime(Date.now() - 3_600_000);
      expect(connect).toHaveBeenCalledOnce();
      life.foreground();
      await vi.advanceTimersByTimeAsync(0);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      connection.dispose();
    }
  });

  it.each([
    { trustMs: 10_000, jump: 60_000, attaches: 2 },
    { trustMs: 10_000, jump: -60_000, attaches: 2 },
    { trustMs: Infinity, jump: -60_000, attaches: 1 },
  ])(
    "respects a $trustMs ms trust window across a $jump ms wall change with timers paused",
    async ({ trustMs, jump, attaches }) => {
      vi.useFakeTimers();
      const life = lifecycle();
      const connect = vi.fn(async () => lease());
      const connection = createConnectionController({
        driver: { connect },
        lifecycle: { ...life.port, socketTrustWindowMs: trustMs },
      });
      try {
        connection.start();
        await vi.advanceTimersByTimeAsync(0);
        life.background();
        vi.setSystemTime(Date.now() + jump);
        life.foreground();
        await vi.advanceTimersByTimeAsync(0);
        expect(connect).toHaveBeenCalledTimes(attaches);
      } finally {
        connection.dispose();
      }
    },
  );

  it("keeps the unreadable-frame cooldown through reachability, path changes, and foreground", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const connect = vi.fn<(_: ConnectionAttempt) => Promise<ConnectionLease>>(
      () => new Promise(() => {}),
    );
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: { connect },
      random: () => 1,
      backoff: { baseMs: 300_000, maximumMs: 12_000 },
    });
    try {
      connection.start();
      connect.mock.calls[0]![0].fail?.(
        classifyClientFailure(
          new HostTransportError("unreachable", { reason: "unreadable-frame" }),
        ),
      );
      life.network("online", "reachable");
      life.network("online", "same");
      life.network("online", "changed");
      life.background();
      life.foreground();
      // The cooldown delays the socket, but the person still needs to know the page is stale.
      await vi.advanceTimersByTimeAsync(4_999);
      expect(connectionNotice(connection.getSnapshot())).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(connectionNotice(connection.getSnapshot())).toMatchObject({ code: "connection" });
      life.network("offline");
      expect(connectionNotice(connection.getSnapshot())).toMatchObject({ reason: "offline" });
      life.network("online");
      expect(connectionNotice(connection.getSnapshot())).toMatchObject({ reason: "reconnecting" });
      await vi.advanceTimersByTimeAsync(294_999);
      expect(connect).toHaveBeenCalledOnce();
      connection.retry();
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[1]![0].intent).toBe("explicit");
    } finally {
      connection.dispose();
    }
  });

  it("keeps a retry after an unreadable frame within its cooldown when the clock goes back", async () => {
    vi.useFakeTimers();
    const connect = vi.fn(async () => lease());
    connect.mockRejectedValueOnce(
      new HostTransportError("unreachable", { reason: "unreadable-frame" }),
    );
    const connection = createConnectionController({ driver: { connect }, random: () => 1 });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(100);
      vi.setSystemTime(Date.now() - 3_600_000);
      await vi.advanceTimersByTimeAsync(200);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("slows down when every connection syncs and then receives a frame it cannot read", async () => {
    vi.useFakeTimers();
    const unreadable = classifyClientFailure(
      new HostTransportError("unreachable", { reason: "unreadable-frame" }),
    );
    let readable = false;
    const connect = vi.fn(async (): Promise<ConnectionLease> => {
      const held = lease();
      if (readable) return held;
      return {
        ...held,
        closed: new Promise((resolve) => setTimeout(() => resolve(unreadable), 100)),
      };
    });
    const connection = createConnectionController({
      driver: { connect },
      idleProbes: false,
      random: () => 1,
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(100_000);
      // 300 ms, then twice as long each time: it was more than 200 connections, each a full sync.
      expect(connect.mock.calls.length).toBeLessThan(12);
      readable = true;
      connection.retry();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("clears the unreadable-frame cooldown after a healthy connection lasts ten seconds, even through sleep or a network switch", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const unreadable = classifyClientFailure(
      new HostTransportError("unreachable", { reason: "unreadable-frame" }),
    );
    let mode: "unreadable" | "ready" | "offline" = "unreadable";
    const connect = vi.fn(async (): Promise<ConnectionLease> => {
      if (mode === "offline") throw new HostTransportError("unreachable");
      const held = lease();
      if (mode === "ready") return held;
      return {
        ...held,
        closed: new Promise((resolve) => setTimeout(() => resolve(unreadable), 100)),
      };
    });
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: { connect },
      idleProbes: false,
      random: () => 1,
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(30_000);
      // Recover and stay healthy for ten seconds.
      mode = "ready";
      connection.retry();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connection.getSnapshot().phase).toBe("ready");
      // Sleep / background long enough that foreground restarts the lease cleanly without #failed.
      mode = "offline";
      life.background();
      await vi.advanceTimersByTimeAsync(60_000);
      life.foreground();
      await vi.advanceTimersByTimeAsync(0);
      const afterDrop = connect.mock.calls.length;
      // Network returns: must reconnect right away, not wait minutes on an old unreadable count.
      mode = "ready";
      life.network("online", "reachable");
      await vi.advanceTimersByTimeAsync(0);
      expect(connect.mock.calls.length).toBe(afterDrop + 1);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("does not apply an unreadable-frame lockout to an ordinary drop shortly after recovering", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const unreadable = classifyClientFailure(
      new HostTransportError("unreachable", { reason: "unreadable-frame" }),
    );
    let mode: "unreadable" | "restart" | "ready" = "unreadable";
    const connect = vi.fn(async (): Promise<ConnectionLease> => {
      const held = lease();
      if (mode === "ready") return held;
      if (mode === "restart") {
        mode = "ready";
        return {
          ...held,
          closed: new Promise((resolve) =>
            setTimeout(
              () => resolve(classifyClientFailure(new HostTransportError("unreachable"))),
              2_000,
            ),
          ),
        };
      }
      return {
        ...held,
        closed: new Promise((resolve) => setTimeout(() => resolve(unreadable), 100)),
      };
    });
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: { connect },
      idleProbes: false,
      random: () => 1,
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(30_000);
      mode = "restart";
      connection.retry();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(connection.getSnapshot().phase).toBe("recovering");
      // Network signal arrives right after the ordinary Home restart: must recover immediately.
      life.network("online", "reachable");
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("does not apply an unreadable-frame lockout after a network switch shortly after recovering", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const unreadable = classifyClientFailure(
      new HostTransportError("unreachable", { reason: "unreadable-frame" }),
    );
    let mode: "unreadable" | "ready" | "offline" = "unreadable";
    const connect = vi.fn(async (): Promise<ConnectionLease> => {
      if (mode === "offline") throw new HostTransportError("unreachable");
      return mode === "ready" ? lease() : { ...lease(), closed: Promise.resolve(unreadable) };
    });
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: { connect },
      idleProbes: false,
      random: () => 1,
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(306_901);
      mode = "ready";
      connection.retry();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(connection.getSnapshot().phase).toBe("ready");
      // The phone changes to another network, which takes a second to let anything through.
      mode = "offline";
      life.network("online", "changed");
      await vi.advanceTimersByTimeAsync(1_000);
      mode = "ready";
      life.network("online", "reachable");
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("uses the active lease's urgent deadline for a same-path probe", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const probe = vi.fn(() => new Promise<void>(() => {}));
    const connect = vi.fn(async () => ({
      ...lease(),
      liveness: { idleMs: 12_000, deadlineMs: 4_000, urgentDeadlineMs: 1_500 },
      probe,
    }));
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: { connect },
      liveness: { idleMs: 25_000, deadlineMs: 10_000 },
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      life.network("online", "same");
      expect(probe).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_499);
      expect(connect).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      connection.dispose();
    }
  });
  it.each(["network", "foreground"] as const)(
    "recovers a failed first attachment on %s",
    async (wake) => {
      vi.useFakeTimers();
      const life = lifecycle();
      let available = false;
      const connection = createConnectionController({
        lifecycle: life.port,
        driver: {
          async connect() {
            if (!available) throw new HostTransportError("unreachable");
            return lease();
          },
        },
      });
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().phase).toBe("recovering");
      available = true;
      if (wake === "network") {
        life.network("offline");
        life.network("online");
      } else {
        life.background();
        life.foreground();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot()).toMatchObject({
        phase: "ready",
        readyRevision: 1,
        showInterruption: false,
      });
      connection.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it("replaces a dead quiet socket within idle plus deadline, pauses in background and probes fast on return", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    let connects = 0,
      probes = 0;
    const connection = createConnectionController({
      lifecycle: life.port,
      liveness: { idleMs: 25_000, deadlineMs: 10_000 },
      random: () => 0,
      driver: {
        async connect() {
          connects++;
          const openedAt = performance.now();
          // A half-open socket: it never answers and never closes.
          return {
            ...lease(),
            lastProgressAt: () => openedAt,
            probe: () => {
              probes++;
              return new Promise<void>(() => {});
            },
          };
        },
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(connects).toBe(1);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(probes).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connects).toBe(2);
    await vi.advanceTimersByTimeAsync(20_000);
    // Background pauses the probe, even past its idle time.
    life.background();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(probes).toBe(1);
    // A short trip away keeps the socket and checks it with the fast deadline.
    life.foreground();
    await vi.advanceTimersByTimeAsync(0);
    expect(probes).toBe(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(connects).toBe(3);
    connection.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("says it is reconnecting, not that the computer is asleep, in the first minute of a cut line", async () => {
    vi.useFakeTimers();
    const closed = Promise.withResolvers<ClientFailure>();
    let cut = false;
    const connection = createConnectionController({
      liveness: { idleMs: 15_000, deadlineMs: 6_000, reconnectingMs: 60_000 },
      driver: {
        connect: async () => {
          if (cut) throw new HostTransportError("unreachable");
          return { ...lease(), closed: closed.promise };
        },
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getSnapshot().phase).toBe("ready");
    cut = true;
    closed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
    await vi.advanceTimersByTimeAsync(55_000);
    expect(connection.getSnapshot()).toMatchObject({
      showInterruption: true,
      issue: { code: "connection", reason: "reconnecting" },
    });
    vi.setSystemTime(Date.now() - 3_600_000);
    // A computer that is really gone is said to be, once an attempt after that has failed too.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connection.getSnapshot().issue).toMatchObject({ reason: "unreachable" });
    connection.dispose();
  });
  it.each(["a network change", "a failed network probe", "overnight sleep"])(
    "allows the same minute for reconnecting after %s as after a socket close",
    async (cause) => {
      vi.useFakeTimers();
      const life = lifecycle();
      const connect = vi.fn(async (): Promise<ConnectionLease> => {
        throw new HostTransportError("unreachable");
      });
      connect.mockResolvedValueOnce({ ...lease(), probe: () => new Promise(() => {}) });
      const connection = createConnectionController({
        driver: { connect },
        lifecycle: life.port,
        liveness: { idleMs: 15_000, deadlineMs: 10_000, reconnectingMs: 60_000 },
        random: () => 1,
      });
      try {
        connection.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(connection.getSnapshot().phase).toBe("ready");
        if (cause === "overnight sleep") {
          life.background();
          await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
          life.foreground();
        } else if (cause === "a failed network probe") {
          life.network("online", "same");
          await vi.advanceTimersByTimeAsync(3_000);
        } else life.network("online", "changed");
        await vi.advanceTimersByTimeAsync(4_999);
        expect(connectionNotice(connection.getSnapshot())).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(connectionNotice(connection.getSnapshot())).toMatchObject({
          reason: "reconnecting",
        });
        await vi.advanceTimersByTimeAsync(70_000);
        expect(connectionNotice(connection.getSnapshot())).toMatchObject({ reason: "unreachable" });
      } finally {
        connection.dispose();
      }
    },
  );

  describe("while a reply is being written", () => {
    const liveness = {
      idleMs: 15_000,
      deadlineMs: 6_000,
      writingIdleMs: 4_000,
      sayWhenUnanswered: true,
    } as const;
    function writing(answerAfterMs: number | null, life?: ClientLifecycle) {
      let progressAt = 0,
        written = true;
      const connect = vi.fn(async () => {
        progressAt = performance.now();
        return {
          ...lease(),
          lastProgressAt: () => progressAt,
          writing: () => written,
          probe: () =>
            new Promise<void>((resolve) => {
              probes.push(Date.now());
              if (answerAfterMs !== null)
                setTimeout(() => {
                  progressAt = performance.now();
                  resolve();
                }, answerAfterMs);
            }),
        };
      });
      const probes: number[] = [];
      const connection = createConnectionController({
        liveness,
        random: () => 0,
        ...(life ? { lifecycle: life } : {}),
        driver: { connect },
      });
      connection.start();
      return {
        connect,
        connection,
        probes,
        text: () => {
          progressAt = performance.now();
        },
        ended: () => {
          written = false;
        },
      };
    }

    it("replaces a line that went dead, and says so, ten seconds after its last text", async () => {
      vi.useFakeTimers();
      const { connect, connection, probes } = writing(null);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(probes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_999);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connection.getSnapshot().showInterruption).toBe(false);
      const said: boolean[] = [];
      connection.subscribe(() => said.push(connection.getSnapshot().showInterruption));
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(said).toContain(true);
      connection.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("says at the same moment that the device is offline, where a last frame hid it at first", async () => {
      vi.useFakeTimers();
      const life = lifecycle();
      const { connection, text } = writing(null, life.port);
      await vi.advanceTimersByTimeAsync(0);
      life.network("offline", "changed");
      await vi.advanceTimersByTimeAsync(100);
      text();
      await vi.advanceTimersByTimeAsync(9_800);
      expect(connection.getSnapshot().showInterruption).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(connection.getSnapshot()).toMatchObject({
        showInterruption: true,
        issue: { reason: "offline" },
      });
      connection.dispose();
    });

    it("keeps a line that takes almost the whole wait to answer, and says nothing", async () => {
      vi.useFakeTimers();
      const { connect, connection } = writing(5_900);
      const said: boolean[] = [];
      connection.subscribe(() => said.push(connection.getSnapshot().showInterruption));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(said).not.toContain(true);
      connection.dispose();
    });

    it("asks nothing while text keeps coming, and seldom once the reply is finished", async () => {
      vi.useFakeTimers();
      const { connection, ended, probes, text } = writing(300);
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(3_000);
        text();
      }
      expect(probes).toHaveLength(0);
      ended();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(probes).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(probes).toHaveLength(1);
      connection.dispose();
    });
  });
  it("keeps a slow socket that delivers frames while its pong is late, and ends a probe in background", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    let connects = 0,
      probes = 0,
      progressAt = 0;
    const connection = createConnectionController({
      lifecycle: life.port,
      liveness: { idleMs: 25_000, deadlineMs: 10_000 },
      random: () => 0,
      driver: {
        async connect() {
          connects++;
          progressAt = performance.now();
          // A slow cellular link: frames arrive, the pong never does in time.
          return {
            ...lease(),
            lastProgressAt: () => progressAt,
            probe: () => {
              probes++;
              return new Promise<void>(() => {});
            },
          };
        },
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(probes).toBe(1);
    // Data arrives while the ping is outstanding.
    await vi.advanceTimersByTimeAsync(4_000);
    progressAt = performance.now();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(connects).toBe(1);
    expect(connection.getSnapshot().phase).toBe("ready");
    // The next quiet stretch probes again; the app goes to the background mid-probe.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(probes).toBe(2);
    life.background();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(connects).toBe(1);
    expect(connection.getSnapshot().phase).toBe("ready");
    connection.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("has one automatic 5 s clock, resets in background, and exposes explicit failure immediately", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const connection = createConnectionController({
      lifecycle: life.port,
      random: () => 0,
      driver: {
        connect: async () => {
          throw new HostTransportError("unreachable");
        },
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(4999);
    expect(connection.getSnapshot().showInterruption).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.getSnapshot().showInterruption).toBe(true);
    life.background();
    await vi.advanceTimersByTimeAsync(60_000);
    life.foreground();
    await vi.advanceTimersByTimeAsync(4999);
    expect(connection.getSnapshot().showInterruption).toBe(false);
    connection.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getSnapshot()).toMatchObject({ showInterruption: true, trying: false });
    connection.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("never presents an old interruption after a network return during failure publication", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const closed = Promise.withResolvers<ReturnType<typeof classifyClientFailure>>();
    let initial = true;
    const connection = createConnectionController({
      lifecycle: life.port,
      backoff: { baseMs: 20_000, maximumMs: 20_000 },
      driver: {
        async connect(attempt) {
          const live = initial ? { ...lease(), closed: closed.promise } : lease();
          initial = false;
          attempt.admit?.(live);
          return live;
        },
      },
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(3500);
      let returned = false;
      const notices: boolean[] = [];
      connection.subscribe(() => {
        const state = connection.getSnapshot();
        notices.push(state.showInterruption);
        if (state.phase === "recovering" && !returned) {
          returned = true;
          life.network("online");
        }
      });
      closed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
      await vi.advanceTimersByTimeAsync(1500);
      expect(returned).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      expect(notices).not.toContain(true);
      expect(connection.getSnapshot().phase).toBe("ready");
    } finally {
      connection.dispose();
    }
  });

  it("does not bypass the hold for OS offline, but blocks immediately on a real refusal", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    life.network("offline");
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: {
        connect: async () => {
          throw new HostTransportError("unreachable");
        },
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(4999);
    expect(connection.getSnapshot().showInterruption).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(connection.getSnapshot().showInterruption).toBe(true);
    expect(connection.getSnapshot().issue).toMatchObject({ code: "connection", reason: "offline" });
    connection.dispose();
    const blocked = createConnectionController({
      driver: {
        connect: async () => {
          throw Object.assign(new Error(), { code: "unauthorized", retryable: false });
        },
      },
    });
    blocked.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked.getSnapshot()).toMatchObject({
      phase: "blocked",
      showInterruption: true,
      issue: { code: "sign-in" },
    });
    blocked.dispose();
  });

  it("treats OS offline as a hint: retries on offline backoff, promotes network on live traffic, and allows explicit retry", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    life.network("offline");
    let reachable = false;
    const seenAttempts: number[] = [];
    const connection = createConnectionController({
      lifecycle: life.port,
      random: () => 1,
      backoff: { baseMs: 300, maximumMs: 5_000, offlineBaseMs: 1_500, offlineMaximumMs: 15_000 },
      driver: {
        async connect(attempt) {
          seenAttempts.push(attempt.attempt);
          if (!reachable) throw new HostTransportError("unreachable");
          return lease();
        },
      },
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(seenAttempts).toEqual([0]);
      // Uses offlineBaseMs (1.5s) instead of halting forever or spinning at online baseMs (300ms).
      await vi.advanceTimersByTimeAsync(1_499);
      expect(seenAttempts).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(seenAttempts).toEqual([0, 1]);
      // Explicit retry runs immediately even while OS still reports offline.
      reachable = true;
      connection.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(seenAttempts).toEqual([0, 1, 0]);
      expect(connection.getSnapshot()).toMatchObject({
        phase: "ready",
        network: "online",
        showInterruption: false,
      });
    } finally {
      connection.dispose();
    }
  });

  it("keeps a live lease on false OS offline when urgent probe succeeds, and drops to offline backoff when probe fails", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    let probeOutcome: "ok" | "fail" = "ok";
    let closes = 0;
    let connects = 0;
    const connection = createConnectionController({
      lifecycle: life.port,
      random: () => 1,
      backoff: { baseMs: 300, maximumMs: 5_000, offlineBaseMs: 2_000, offlineMaximumMs: 10_000 },
      driver: {
        async connect() {
          connects++;
          return {
            ...lease(),
            close: () => {
              closes++;
            },
            probe: async () => {
              if (probeOutcome === "fail") throw new HostTransportError("unreachable");
            },
          };
        },
      },
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot()).toMatchObject({ phase: "ready", network: "online" });
      // Transient/false OS offline probes instead of closing the working socket.
      life.network("offline", "same");
      await vi.advanceTimersByTimeAsync(0);
      expect(closes).toBe(0);
      expect(connects).toBe(1);
      expect(connection.getSnapshot()).toMatchObject({ phase: "ready", network: "online" });
      // When the probe actually fails while OS reports offline, drop to offline backoff.
      probeOutcome = "fail";
      life.network("offline", "same");
      await vi.advanceTimersByTimeAsync(0);
      expect(closes).toBe(1);
      expect(connection.getSnapshot()).toMatchObject({
        phase: "recovering",
        network: "offline",
        issue: { code: "connection", reason: "offline" },
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(connects).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connects).toBe(2);
    } finally {
      connection.dispose();
    }
  });

  it("restarts an offline-era handshake immediately on offline->online without cancelling slow online handshakes on same-path noise", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    life.network("offline");
    const attempts: ConnectionAttempt[] = [];
    const connection = createConnectionController({
      lifecycle: life.port,
      random: () => 1,
      backoff: { baseMs: 100, maximumMs: 1_000 },
      driver: {
        connect(attempt) {
          attempts.push(attempt);
          return new Promise(() => {});
        },
      },
    });
    try {
      connection.start();
      expect(attempts).toHaveLength(1);
      // Offline -> online aborts the offline-era handshake immediately, even if young.
      await vi.advanceTimersByTimeAsync(200);
      life.network("online", "reachable");
      expect(attempts[0]!.signal.aborted).toBe(true);
      expect(attempts).toHaveLength(2);
      // Repeated same-path radio notifications do not cancel a slow online handshake or reset attempt count.
      attempts[1]!.fail?.(classifyClientFailure(new HostTransportError("unreachable")));
      await vi.advanceTimersByTimeAsync(100);
      expect(attempts).toHaveLength(3);
      expect(attempts[2]!.attempt).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      life.network("online", "same");
      life.network("online", "same");
      expect(attempts[2]!.signal.aborted).toBe(false);
      expect(attempts).toHaveLength(3);
      // Failure continues escalating attempt count instead of resetting on same-path noise.
      attempts[2]!.fail?.(classifyClientFailure(new HostTransportError("unreachable")));
      await vi.advanceTimersByTimeAsync(200);
      expect(attempts).toHaveLength(4);
      expect(attempts[3]!.attempt).toBe(2);
    } finally {
      connection.dispose();
    }
  });

  it("releases a suspended background lease on offline and sets the offline issue", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    let closes = 0;
    const connection = createConnectionController({
      lifecycle: life.port,
      driver: {
        async connect() {
          return {
            ...lease(),
            close: () => {
              closes++;
            },
          };
        },
      },
    });
    try {
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().phase).toBe("ready");
      life.background();
      life.network("offline", "same");
      expect(closes).toBe(1);
      expect(connection.getSnapshot()).toMatchObject({
        phase: "recovering",
        network: "offline",
        issue: { code: "connection", reason: "offline" },
      });
    } finally {
      connection.dispose();
    }
  });
  it.each(["unauthorized", "forbidden", "identity-mismatch"])(
    "evicts session scope atomically after %s",
    async (reason) => {
      vi.useFakeTimers();
      let fail!: (failure: ReturnType<typeof classifyClientFailure>) => void;
      const connection = createConnectionController({
        driver: {
          connect: async (attempt) => {
            attempt.acceptScope({
              authorityKey: "verified",
              deploymentId: "deployment",
              viewerId: "viewer",
              loginId: clientLoginId("login"),
            });
            return {
              ...lease(),
              closed: new Promise((resolve) => {
                fail = resolve;
              }),
            };
          },
        },
      });
      connection.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot().scope).not.toBeNull();
      const seen: unknown[] = [];
      connection.subscribe(() => seen.push(connection.getSnapshot().scope));
      fail(
        classifyClientFailure(
          new ClientOperationError("PRIVATE denial", "blocked", {
            code: reason === "identity-mismatch" ? "verification-failed" : reason,
            reason,
            provenance: reason === "identity-mismatch" ? "protocol" : "host",
            kind: "session",
            retryable: false,
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot()).toMatchObject({
        phase: "blocked",
        scope: null,
        showInterruption: true,
      });
      expect(seen.every((scope) => scope === null)).toBe(true);
      connection.dispose();
    },
  );
  it("closes a late lease instead of publishing a superseded attachment", async () => {
    vi.useFakeTimers();
    let finish!: (value: ConnectionLease) => void;
    const connection = createConnectionController({
      driver: {
        connect: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
    });
    connection.start();
    connection.stop();
    let closed = false;
    finish({
      ...lease(),
      close() {
        closed = true;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(true);
    expect(connection.getSnapshot().phase).toBe("idle");
    connection.dispose();
  });
  it("fences work when the lease ends and increments readyRevision only after sync", async () => {
    vi.useFakeTimers();
    let close!: (failure: ReturnType<typeof classifyClientFailure>) => void;
    const connection = createConnectionController({
      driver: {
        connect: async () => ({
          ...lease(),
          closed: new Promise((resolve) => {
            close = resolve;
          }),
        }),
      },
    });
    connection.start();
    await vi.advanceTimersByTimeAsync(0);
    const before = connection.getSnapshot();
    close(classifyClientFailure(new HostTransportError("unreachable")));
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.getSnapshot().epoch).toBeGreaterThan(before.epoch);
    expect(connection.getSnapshot().readyRevision).toBe(before.readyRevision);
    connection.dispose();
  });
});

it("keeps a confirmed refusal visible after backgrounding and returning", async () => {
  vi.useFakeTimers();
  const life = lifecycle();
  const connection = createConnectionController({
    lifecycle: life.port,
    driver: {
      connect: async () => {
        throw new ClientOperationError("Sign in to continue.", "blocked", {
          code: "unauthorized",
          reason: "sign-in-required",
          provenance: "host",
          kind: "session",
          retryable: false,
        });
      },
    },
  });
  connection.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.getSnapshot().showInterruption).toBe(true);
  life.background();
  life.foreground();
  expect(connection.getSnapshot()).toMatchObject({
    phase: "blocked",
    showInterruption: true,
    issue: { code: "sign-in" },
  });
  connection.dispose();
});

it("carries route and stays reconnecting past the 5 s hold while an initial attempt is still pending", async () => {
  vi.useFakeTimers();
  const life = lifecycle();
  const pending = Promise.withResolvers<ConnectionLease>();
  let aborted = false;
  let attempts = 0;
  const connection = createConnectionController({
    lifecycle: life.port,
    presentation: { name: "This Mac", target: "computer", route: "same-computer" },
    driver: {
      connect({ signal }) {
        attempts += 1;
        if (attempts === 1) {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          return pending.promise;
        }
        return Promise.reject(new HostTransportError("unreachable"));
      },
    },
  });
  connection.start();
  await vi.advanceTimersByTimeAsync(5000);
  const slow = connection.getSnapshot();
  expect(slow).toMatchObject({
    phase: "connecting",
    showInterruption: true,
    trying: true,
    route: "same-computer",
    issue: { code: "connection", reason: "reconnecting", route: "same-computer" },
  });
  expect(connectionNotice(slow)).toMatchObject({
    code: "connection",
    reason: "reconnecting",
    name: "This Mac",
    route: "same-computer",
    target: "computer",
  });
  expect(aborted).toBe(false);

  const firstClosed = Promise.withResolvers<ReturnType<typeof classifyClientFailure>>();
  pending.resolve({ closed: firstClosed.promise, probe: async () => {}, close: () => {} });
  await vi.advanceTimersByTimeAsync(0);
  expect(connection.getSnapshot()).toMatchObject({
    phase: "ready",
    readyRevision: 1,
    showInterruption: false,
  });

  // A real transport failure transitions to unreachable while preserving route.
  firstClosed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
  await vi.advanceTimersByTimeAsync(5000);
  expect(connection.getSnapshot().issue).toMatchObject({
    code: "connection",
    reason: "unreachable",
    route: "same-computer",
  });
  expect(connectionNotice(connection.getSnapshot())).toMatchObject({
    code: "connection",
    reason: "unreachable",
    route: "same-computer",
  });
  connection.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

describe("a Home that went away to update", () => {
  const updating = classifyClientFailure(
    new HostTransportError("unreachable", { reason: homeLeavingReasons.updating }),
  );
  const unreachable = classifyClientFailure(new HostTransportError("unreachable"));

  function opened() {
    vi.useFakeTimers();
    const attempts: { closed: (failure: ClientFailure) => void; admit: () => void }[] = [];
    const connection = createConnectionController({
      random: () => 1,
      driver: {
        connect() {
          const closed = Promise.withResolvers<ClientFailure>();
          const lease = Promise.withResolvers<ConnectionLease>();
          attempts.push({
            closed: (failure) => {
              closed.resolve(failure);
              lease.reject(new HostTransportError("unreachable"));
            },
            admit: () => lease.resolve({ closed: closed.promise, close() {} } as ConnectionLease),
          });
          return lease.promise;
        },
      },
    });
    connection.start();
    return { attempts, connection, reason: () => connection.getSnapshot().issue?.reason };
  }

  it("says so for up to a minute, also while its tries fail, and then what is true of any other", async () => {
    const { attempts, connection, reason } = opened();
    try {
      attempts[0]!.admit();
      await vi.advanceTimersByTimeAsync(0);
      attempts[0]!.closed(updating);
      await vi.advanceTimersByTimeAsync(0);
      expect(reason()).toBe("updating");
      expect(connection.getSnapshot().showInterruption).toBe(false);
      for (let second = 0; second < 59; second++) {
        attempts.at(-1)!.closed(unreachable);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(connection.getSnapshot()).toMatchObject({ showInterruption: true });
      expect(reason()).toBe("updating");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reason()).toBe("unreachable");
    } finally {
      connection.dispose();
      vi.useRealTimers();
    }
  });

  it("forgets it once the Home is back", async () => {
    const { attempts, connection, reason } = opened();
    try {
      attempts[0]!.admit();
      await vi.advanceTimersByTimeAsync(0);
      attempts[0]!.closed(updating);
      await vi.advanceTimersByTimeAsync(1_000);
      attempts.at(-1)!.admit();
      await vi.advanceTimersByTimeAsync(0);
      expect(connection.getSnapshot()).toMatchObject({ phase: "ready", issue: null });
      attempts.at(-1)!.closed(unreachable);
      await vi.advanceTimersByTimeAsync(0);
      expect(reason()).toBe("unreachable");
    } finally {
      connection.dispose();
      vi.useRealTimers();
    }
  });
});

it("clears explicit asleep on ready without turning web's omitted asleep into false", async () => {
  vi.useFakeTimers();

  // Caller that tracks asleep (phone/desktop): starts asleep, clears to false on ready,
  // and keeps asleep: false on a subsequent network outage.
  let trackedAttempts = 0;
  const trackedClosed = Promise.withResolvers<ReturnType<typeof classifyClientFailure>>();
  const tracked = createConnectionController({
    presentation: { asleep: true, name: "Studio Mac", route: "connect", target: "computer" },
    driver: {
      connect() {
        trackedAttempts += 1;
        if (trackedAttempts === 1) {
          return Promise.resolve({
            closed: trackedClosed.promise,
            probe: async () => {},
            close: () => {},
          });
        }
        return Promise.reject(new HostTransportError("unreachable"));
      },
    },
  });
  tracked.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(tracked.getSnapshot()).toMatchObject({ asleep: false, phase: "ready" });

  trackedClosed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
  await vi.advanceTimersByTimeAsync(5000);
  expect(tracked.getSnapshot().asleep).toBe(false);
  expect(connectionNotice(tracked.getSnapshot())).toMatchObject({
    asleep: false,
    code: "connection",
    reason: "unreachable",
  });
  tracked.dispose();

  // Standalone web caller (asleep omitted): ready and a later drop keep asleep undefined.
  let webAttempts = 0;
  const webClosed = Promise.withResolvers<ReturnType<typeof classifyClientFailure>>();
  const web = createConnectionController({
    presentation: { name: "Studio Mac", route: "connect", target: "computer" },
    driver: {
      connect() {
        webAttempts += 1;
        if (webAttempts === 1) {
          return Promise.resolve({
            closed: webClosed.promise,
            probe: async () => {},
            close: () => {},
          });
        }
        return Promise.reject(new HostTransportError("unreachable"));
      },
    },
  });
  web.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(web.getSnapshot().asleep).toBeUndefined();

  webClosed.resolve(classifyClientFailure(new HostTransportError("unreachable")));
  await vi.advanceTimersByTimeAsync(5000);
  expect(web.getSnapshot().asleep).toBeUndefined();
  expect(connectionNotice(web.getSnapshot())?.asleep).toBeUndefined();
  web.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

describe("Home presence", () => {
  it("parks a bookmark after fifteen quiet minutes and returns through the portal", async () => {
    vi.useFakeTimers();
    const back = vi.fn(),
      life = lifecycle(),
      close = vi.fn();
    const c = createConnectionController({
      driver: { connect: async () => ({ ...lease(), close }) },
      lifecycle: life.port,
      bookmark: back,
    });
    c.start();
    await vi.advanceTimersByTimeAsync(899999);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(close).toHaveBeenCalledOnce();
    c.activity?.();
    expect(back).toHaveBeenCalledOnce();
    c.dispose();
  });
  it("keeps waiting through twelve minutes of refused wakes and admits without a click", async () => {
    vi.useFakeTimers();
    const start = Date.now(),
      admit = Promise.withResolvers<ConnectionLease>();
    const c = createConnectionController({
      driver: { connect: () => admit.promise },
      lifecycle: lifecycle().port,
      homeWake: async () => ({
        sleeps: true,
        waiting: true,
        delayed: Date.now() - start >= 600000,
      }),
    });
    c.start();
    await vi.advanceTimersByTimeAsync(720001);
    expect(c.getSnapshot().homeWake).toBe("delayed");
    admit.resolve(lease());
    await vi.advanceTimersByTimeAsync(1);
    expect(c.getSnapshot().phase).toBe("ready");
    c.dispose();
  });
  it("connects beside the Account, parks a quiet window and ignores automatic retries", async () => {
    vi.useFakeTimers();
    const life = lifecycle(),
      close = vi.fn(),
      homeWake = vi.fn(async () => ({ waiting: false, sleeps: true }));
    const connect = vi.fn(async () => ({ ...lease(), close }));
    const c = createConnectionController({ driver: { connect }, lifecycle: life.port, homeWake });
    c.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(c.getSnapshot().phase).toBe("ready");
    expect(homeWake).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300001);
    expect(close).toHaveBeenCalledOnce();
    life.network("online");
    c.wake();
    expect(c.getSnapshot().phase).toBe("idle");
    expect(connect).toHaveBeenCalledOnce();
    c.activity?.();
    expect(connect).toHaveBeenCalledTimes(2);
    c.dispose();
  });
  it("resumes a queued send when backgrounding beat the first wake reply", async () => {
    const life = lifecycle();
    const connect = vi.fn(() => new Promise<ConnectionLease>(() => {}));
    const c = createConnectionController({
      driver: { connect },
      lifecycle: life.port,
      homeWake: async () => ({ waiting: true, sleeps: true }),
    });
    c.start();
    c.pendingSends?.(true);
    life.background();
    expect(c.getSnapshot().sendingInBackground).toBe(true);
    await Promise.resolve();
    expect(c.getSnapshot().sendingInBackground).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    c.dispose();
  });
  it("never parks an unknown Home when the Account does not answer", async () => {
    vi.useFakeTimers();
    const life = lifecycle(),
      close = vi.fn();
    const connect = vi.fn(async () => ({ ...lease(), close }));
    const homeWake = vi.fn(() => new Promise<never>(() => {}));
    const c = createConnectionController({ driver: { connect }, lifecycle: life.port, homeWake });
    c.start();
    await vi.advanceTimersByTimeAsync(899999);
    expect(close).not.toHaveBeenCalled();
    c.activity?.();
    await vi.advanceTimersByTimeAsync(900001);
    expect(close).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
    c.dispose();
  });
  it("never parks where the Home does not sleep", async () => {
    vi.useFakeTimers();
    for (const answer of [async () => ({ waiting: false, sleeps: false })]) {
      const life = lifecycle(),
        close = vi.fn();
      const c = createConnectionController({
        driver: { connect: async () => ({ ...lease(), close }) },
        lifecycle: life.port,
        homeWake: answer,
      });
      c.start();
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(c.getSnapshot().phase).toBe("ready");
      life.background();
      expect(close).not.toHaveBeenCalled();
      c.dispose();
    }
  });
  it("keeps the picture alive while an agent works and parks when it has finished", async () => {
    vi.useFakeTimers();
    let live = true;
    const c = createConnectionController({
      driver: { connect: async () => ({ ...lease(), live: () => live }) },
      lifecycle: lifecycle().port,
      homeWake: async () => ({ waiting: false, sleeps: true }),
    });
    c.start();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(c.getSnapshot().phase).toBe("ready");
    live = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(c.getSnapshot().phase).toBe("idle");
    c.dispose();
  });
  it("only a confirmed wait can hide an interruption, never offline", async () => {
    vi.useFakeTimers();
    const life = lifecycle();
    const c = createConnectionController({
      driver: { connect: () => new Promise(() => {}) },
      lifecycle: life.port,
      homeWake: async () => ({ waiting: true, delayed: true }),
    });
    c.start();
    await vi.advanceTimersByTimeAsync(3010);
    expect(c.getSnapshot().homeWake).toBe("delayed");
    life.network("offline");
    expect(c.getSnapshot().homeWake).toBeFalsy();
    c.dispose();
  });
  it("keeps a pending send across background and releases on acknowledgement", async () => {
    vi.useFakeTimers();
    const life = lifecycle(),
      close = vi.fn(),
      backgroundSend = vi.fn();
    const c = createConnectionController({
      driver: { connect: async () => ({ ...lease(), close }) },
      lifecycle: life.port,
      homeWake: async () => ({ waiting: false, sleeps: true }),
      backgroundSend,
    });
    c.start();
    await vi.advanceTimersByTimeAsync(1);
    c.pendingSends?.(true);
    life.background();
    expect(backgroundSend).toHaveBeenCalledWith(true);
    expect(c.getSnapshot().sendingInBackground).toBe(true);
    expect(close).not.toHaveBeenCalled();
    c.pendingSends?.(false);
    expect(backgroundSend).toHaveBeenLastCalledWith(false);
    expect(close).toHaveBeenCalledOnce();
    life.foreground();
    await vi.advanceTimersByTimeAsync(1);
    expect(c.getSnapshot().phase).toBe("ready");
    c.dispose();
  });
});

it("starts normal admission first and drops a late wake answer after admission", async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  let finish!: (result: unknown) => void;
  const c = createConnectionController({
    driver: {
      connect: async () => {
        order.push("host");
        return lease();
      },
    },
    homeWake: () => {
      order.push("account");
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  c.start();
  expect(order).toEqual(["host", "account"]);
  await vi.advanceTimersByTimeAsync(1);
  finish({ waiting: true });
  await vi.advanceTimersByTimeAsync(3001);
  expect(c.getSnapshot().phase).toBe("ready");
  expect(c.getSnapshot().homeWake).toBeFalsy();
  c.dispose();
});
it("an unfocused restored window connects as ever but wakes nothing until somebody looks", async () => {
  const life = lifecycle(),
    ask = vi.fn(async () => ({ waiting: false })),
    connect = vi.fn(() => new Promise<ConnectionLease>(() => {}));
  const c = createConnectionController({
    driver: { connect },
    lifecycle: {
      ...life.port,
      getSnapshot: () => ({ ...life.port.getSnapshot(), focused: false }),
    },
    homeWake: ask,
  });
  c.start();
  life.network("offline");
  life.network("online");
  expect(ask).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalled();
  c.activity?.();
  expect(ask).toHaveBeenCalledOnce();
  c.dispose();
});

it("parks a saved native connection when its directory finally enables sleep", async () => {
  vi.useFakeTimers();
  let answer: (value: boolean | undefined) => void = () => {};
  const unsubscribe = vi.fn(),
    close = vi.fn(),
    homeWake = vi.fn(async () => undefined);
  const c = createConnectionController({
    driver: { connect: async () => ({ ...lease(), close }) },
    homeWake,
    watchHomeSleep: (listen) => {
      answer = listen;
      return unsubscribe;
    },
  });
  c.start();
  await vi.advanceTimersByTimeAsync(910000);
  expect(close).not.toHaveBeenCalled();
  answer(false);
  await vi.advanceTimersByTimeAsync(910000);
  expect(close).not.toHaveBeenCalled();
  answer(true);
  await vi.advanceTimersByTimeAsync(180000);
  answer(true);
  await vi.advanceTimersByTimeAsync(120001);
  expect(close).toHaveBeenCalledOnce();
  expect(homeWake).not.toHaveBeenCalled();
  answer(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(c.getSnapshot().phase).toBe("ready");
  c.dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps a pocketed send alive before discovery and wakes immediately on a positive answer", async () => {
  vi.useFakeTimers();
  const life = lifecycle(),
    backgroundSend = vi.fn();
  const homeWake = vi.fn(async () => ({ sleeps: true, waiting: true }));
  let answer: (value: boolean | undefined) => void = () => {};
  const c = createConnectionController({
    lifecycle: life.port,
    backgroundSend,
    homeWake,
    driver: { connect: () => new Promise<ConnectionLease>(() => {}) },
    watchHomeSleep: (listen) => {
      answer = listen;
      return () => {};
    },
  });
  c.start();
  await vi.advanceTimersByTimeAsync(100);
  c.pendingSends?.(true);
  life.background();
  expect(backgroundSend).toHaveBeenCalledWith(true);
  expect(homeWake).not.toHaveBeenCalled();
  answer(true);
  expect(homeWake).toHaveBeenCalledOnce();
  answer(false);
  await vi.advanceTimersByTimeAsync(16000);
  expect(homeWake).toHaveBeenCalledOnce();
  expect(c.getSnapshot().homeWake).toBeFalsy();
  expect(backgroundSend).toHaveBeenLastCalledWith(false);
  c.dispose();
});
