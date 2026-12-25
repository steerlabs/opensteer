import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountUnreachable } from "./account-directory-client.js";
import { ManagedConnector, type ConnectorEnding } from "./managed-connector.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const answers = vi.fn(async () => new Response(null, { status: 200 }));

async function connector(answer: { tunnelToken: string } | null) {
  const credential = answer && { ...answer, link: "link" };
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  directories.push(directory);
  const children: ChildProcess[] = [];
  const launches: string[][] = [];
  const remoteAccess = {
    ensureManagedConnect: vi.fn(async () => credential),
    managedConnectLink: vi.fn(async () => credential && credential.link),
    publishManagedProjection: vi.fn(async () => undefined),
    underManagedConnectLink: vi.fn(async (_link: string, start: () => void) => start()),
  };
  const subject = new ManagedConnector({
    directory,
    localOrigin: "http://127.0.0.1:4100",
    onEnded: () => undefined,
    onError: (error) => {
      throw error;
    },
    remoteAccess: remoteAccess as unknown as ConstructorParameters<
      typeof ManagedConnector
    >[0]["remoteAccess"],
    fetch: answers,
    // Stands in for cloudflared: a process that runs until it is stopped.
    spawn: ((_binary: string, args: readonly string[]) => {
      launches.push([...args]);
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      children.push(child);
      return child;
    }) as unknown as typeof spawn,
  });
  return { children, directory, launches, remoteAccess, subject };
}

describe("ManagedConnector", () => {
  it("connects nothing before its Account links it", async () => {
    const { launches, remoteAccess, subject } = await connector(null);
    await subject.tick();
    expect(launches).toEqual([]);
    expect(remoteAccess.publishManagedProjection).not.toHaveBeenCalled();
    await subject.close();
  });

  it("connects as soon as its Account links it, also in the middle of a check", async () => {
    const { launches, remoteAccess, subject } = await connector({ tunnelToken: "tunnel-token" });
    const asked = Promise.withResolvers<null>();
    remoteAccess.ensureManagedConnect
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(asked.promise as never);
    subject.start();
    await vi.waitFor(() => expect(remoteAccess.ensureManagedConnect).toHaveBeenCalledTimes(1));
    // Not linked yet: the next check is a minute away, unless it is told.
    await vi.waitFor(() => {
      subject.linked();
      expect(remoteAccess.ensureManagedConnect).toHaveBeenCalledTimes(2);
    });
    subject.linked();
    asked.resolve(null);
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    await subject.close();
    subject.linked();
    expect(launches).toHaveLength(1);
  });

  it("runs the route's connector from a private token file, and stops it for good on close", async () => {
    const { children, directory, launches, remoteAccess, subject } = await connector({
      tunnelToken: "tunnel-token-value",
    });
    await subject.tick();
    expect(remoteAccess.ensureManagedConnect).toHaveBeenCalledWith("http://127.0.0.1:4100");
    const tokenFile = join(directory, "tunnel-token");
    await expect(readFile(tokenFile, "utf8")).resolves.toBe("tunnel-token-value");
    expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toEqual(expect.arrayContaining(["run", "--token-file", tokenFile]));
    expect(launches[0]).not.toContain("tunnel-token-value");
    expect(remoteAccess.publishManagedProjection).toHaveBeenLastCalledWith("ready");

    // A running connector is only checked, not started again.
    await subject.tick();
    expect(launches).toHaveLength(1);
    expect(remoteAccess.ensureManagedConnect).toHaveBeenCalledTimes(1);

    await subject.close();
    expect(children[0]?.signalCode).toBe("SIGTERM");
    await expect(stat(tokenFile)).rejects.toMatchObject({ code: "ENOENT" });
    await subject.tick();
    expect(launches).toHaveLength(1);
  });
});

/** Stands in for cloudflared under a fake clock: when it is ready, and when it ends. */
interface Life {
  readonly readyMs?: number;
  readonly endsMs?: number;
  readonly code?: number;
  /** How long it takes to stop once it is told to. */
  readonly stopsMs?: number;
}

class FakeConnector extends EventEmitter {
  readonly startedAt = performance.now();
  readonly life: Life;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly #end: ReturnType<typeof setTimeout> | undefined;

  constructor(life: Life) {
    super();
    this.life = life;
    if (life.endsMs !== undefined)
      this.#end = setTimeout(() => this.#exit(life.code ?? 1, null), life.endsMs);
  }

  get ready(): boolean {
    const { readyMs } = this.life;
    return this.running && readyMs !== undefined && performance.now() - this.startedAt >= readyMs;
  }

  get running(): boolean {
    return this.exitCode === null && this.signalCode === null;
  }

  kill(signal: NodeJS.Signals): boolean {
    clearTimeout(this.#end);
    if (this.life.stopsMs === undefined) this.#exit(null, signal);
    else setTimeout(() => this.#exit(null, signal), this.life.stopsMs);
    return true;
  }

  #exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

const minute = 60_000;

async function underFakeClock(life: (start: number) => Life) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  directories.push(directory);
  const began = performance.now();
  const clock = () => performance.now() - began;
  const connectors: FakeConnector[] = [];
  const setUps: number[] = [];
  const reports: { readonly at: number; readonly state: string; readonly running: boolean }[] = [];
  const endings: (ConnectorEnding & { readonly at: number })[] = [];
  const errors: unknown[] = [];
  const account = {
    link: "link-1" as string | null,
    answer: async (): Promise<void> => undefined,
  };
  const subject = new ManagedConnector({
    directory,
    localOrigin: "http://127.0.0.1:4100",
    onEnded: (ending) => endings.push({ ...ending, at: clock() }),
    onError: (error) => errors.push(error),
    remoteAccess: {
      managedConnectLink: async () => account.link,
      ensureManagedConnect: async () => {
        if (account.link === null) return null;
        setUps.push(clock());
        await account.answer();
        return { link: account.link, tunnelToken: `token-for-${account.link}` };
      },
      publishManagedProjection: async (state) => {
        const running = connectors.at(-1)?.running ?? false;
        reports.push({ at: clock(), state, running });
      },
      underManagedConnectLink: async (link, start) => {
        if (link === account.link) start();
      },
    },
    fetch: async () => new Response(null, { status: connectors.at(-1)?.ready ? 200 : 503 }),
    spawn: (() => {
      const connector = new FakeConnector(life(connectors.length));
      connectors.push(connector);
      return connector;
    }) as unknown as typeof spawn,
  });
  /** Files and ports are real: the clock moves only while the connector stands on it. */
  const step = async (waiting: number) => {
    while (vi.getTimerCount() < waiting) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersToNextTimerAsync();
  };
  const until = async (at: number) => {
    const reached = setTimeout(() => undefined, at - clock());
    while (clock() < at) await step(2);
    clearTimeout(reached);
  };
  const close = async () => {
    let closed = false;
    const closing = subject.close().finally(() => (closed = true));
    while (!closed) {
      await new Promise((resolve) => setImmediate(resolve));
      if (vi.getTimerCount() > 0) await step(1);
    }
    await closing;
  };
  return { account, clock, close, connectors, endings, errors, reports, setUps, subject, until };
}

const minutes = (times: readonly number[]) => times.map((at) => Math.round(at / minute));

describe("a connector that keeps ending", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["ends at once", { endsMs: 100 }],
    ["is ready for a moment and ends", { readyMs: 1_000, endsMs: 5_000 }],
    ["never gets ready and ends", { endsMs: 80_000 }],
  ])("is started again after longer and longer pauses when it %s", async (_, life: Life) => {
    const home = await underFakeClock(() => life);
    home.subject.start();
    await home.until(6 * 60 * minute);
    await home.close();
    // The first start and the first retry as ever, and never more than about five minutes away.
    const [first, retry, ...later] = home.setUps;
    expect(first).toBe(0);
    expect(retry! / minute).toBeLessThan(3);
    expect(home.setUps.length).toBeLessThanOrEqual(75);
    const gaps = later.map((at, index) => at - (index ? later[index - 1]! : retry!));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(6 * minute);
    // The Account still hears every minute that the Home is offline, and "ready" only of one that runs.
    const waits = home.reports.map(({ at }, index) => at - (home.reports[index - 1]?.at ?? 0));
    expect(Math.max(...waits)).toBeLessThanOrEqual(minute + 31_000);
    expect(home.reports.filter(({ state, running }) => state === "ready" && !running)).toEqual([]);
    expect(home.reports.at(-1)?.state).toBe("offline");
    // One line for six hours of the same.
    expect(home.endings).toHaveLength(1);
    expect(home.errors).toEqual([]);
  });

  it("tells why it could not be started on this computer, and reports the Home offline", async () => {
    const full = new Error("no space left on device");
    const home = await underFakeClock(() => {
      throw full;
    });
    home.subject.start();
    await home.until(4 * minute);
    await home.close();
    expect(home.setUps).toHaveLength(3);
    expect(home.errors).toEqual([full, full, full]);
    expect(home.endings).toEqual([]);
    expect(home.reports.length).toBeGreaterThanOrEqual(4);
    expect(home.reports.every(({ state }) => state === "offline")).toBe(true);
  });

  it("waits one, two, four and then five minutes, whatever is done to the computer's clock", async () => {
    const home = await underFakeClock(() => ({ endsMs: 0 }));
    home.subject.start();
    await home.until(4 * minute);
    vi.setSystemTime(Date.now() - 24 * 60 * minute);
    await home.until(14 * minute);
    vi.setSystemTime(Date.now() + 48 * 60 * minute);
    await home.until(23 * minute);
    await home.close();
    expect(minutes(home.setUps)).toEqual([0, 1, 3, 7, 12, 17, 22]);
  });

  it("counts only one that stays ready for five minutes as recovered", async () => {
    // The sixth start is ready for four minutes, the eighth for ten.
    const home = await underFakeClock((start) =>
      start === 5
        ? { readyMs: 0, endsMs: 4 * minute + 1 }
        : start === 7
          ? { readyMs: 0, endsMs: 10 * minute + 1 }
          : { endsMs: 0 },
    );
    home.subject.start();
    await home.until(18.5 * minute);
    // Checks made by hand, one upon the other, are no minutes.
    for (let check = 0; check < 10; check += 1) await home.subject.tick();
    await home.until(44 * minute);
    await home.close();
    expect(minutes(home.setUps)).toEqual([0, 1, 3, 7, 12, 17, 22, 27, 38, 39, 41]);
  });

  it.each([
    [
      "is cut off after it did all of it",
      new AccountUnreachable(
        new TypeError("fetch failed", { cause: new Error("other side closed") }),
      ),
    ],
    ["breaks off in the middle", new TypeError("terminated")],
    [
      "comes too late",
      new AccountUnreachable(new DOMException("The operation was aborted", "TimeoutError")),
    ],
    ["is a refusal", new Error("HTTP 503")],
  ])("pauses the same when the Account's answer %s", async (_, failure) => {
    const home = await underFakeClock(() => ({ readyMs: 0 }));
    home.account.answer = async () => Promise.reject(failure);
    home.subject.start();
    await home.until(23 * minute);
    expect(minutes(home.setUps)).toEqual([0, 1, 3, 7, 12, 17, 22]);
    expect(home.connectors).toEqual([]);
    // In the pauses the Account hears that the Home is offline, and then an answer gets through.
    expect(new Set(home.reports.map(({ state }) => state))).toEqual(new Set(["offline"]));
    home.account.answer = async () => undefined;
    await home.until(27.5 * minute);
    expect(home.reports.at(-1)).toMatchObject({ state: "ready", running: true });
    await home.close();
  });

  it("tells how it ended once, again when that changes, and then rarely", async () => {
    // A refused token, then no network, then a tunnel Cloudflare refuses: the last two exit with 1.
    const home = await underFakeClock((start) =>
      start < 3 ? { endsMs: 90, code: 255 } : { endsMs: start < 6 ? 1_000 : 80_000 },
    );
    home.subject.start();
    await home.until(7 * 60 * minute);
    await home.close();
    expect(home.endings.map(({ at: _at, ...ending }) => ending)).toEqual([
      { code: 255, signal: null, livedMs: 90, wasReady: false },
      { code: 1, signal: null, livedMs: 1_000, wasReady: false },
      { code: 1, signal: null, livedMs: 80_000, wasReady: false },
      { code: 1, signal: null, livedMs: 80_000, wasReady: false },
    ]);
    expect(home.endings[3]!.at - home.endings[2]!.at).toBeGreaterThanOrEqual(6 * 60 * minute);
  });

  it("tells two endings that take turns once each", async () => {
    const home = await underFakeClock((start) => ({ endsMs: 0, code: 1 + (start % 2) }));
    home.subject.start();
    await home.until(5.5 * 60 * minute);
    await home.close();
    expect(home.setUps.length).toBeGreaterThan(60);
    expect(home.endings.map(({ code }) => code)).toEqual([1, 2]);
  });

  it("starts at once when the link changes, in a pause and while the one before waits", async () => {
    const home = await underFakeClock((start) =>
      start < 4 ? { endsMs: 0 } : start === 4 ? {} : { readyMs: 0 },
    );
    home.subject.start();
    await home.until(8 * minute);
    expect(home.setUps).toHaveLength(4);
    // In the middle of a pause of five minutes. This one never gets ready.
    home.account.link = "link-2";
    home.subject.linked();
    const changed = home.clock();
    await home.until(changed + 10_000);
    expect(home.setUps[4]).toBe(changed);
    expect(home.connectors[4]!.running).toBe(true);
    // While it waits for that one: it belongs to the link before, so it goes.
    home.account.link = "link-3";
    home.subject.linked();
    const again = home.clock();
    await home.until(again + 1_000);
    expect(home.connectors[4]!.signalCode).toBe("SIGTERM");
    expect(home.setUps).toHaveLength(6);
    expect(home.setUps[5]! - again).toBeLessThanOrEqual(250);
    expect(home.reports.at(-1)).toMatchObject({ state: "ready", running: true });
    // Stopped here, so its end is no news.
    expect(home.endings).toHaveLength(1);
    await home.close();
  });

  it("starts at once when it is told during a request, also when the link is the same", async () => {
    const home = await underFakeClock(() => ({ readyMs: 0 }));
    let refusals = 0;
    // The Account refuses the Home's credential until it has the claim's receipt.
    home.account.answer = async () => {
      if (refusals++ >= 3) return;
      if (refusals === 3) home.subject.linked();
      throw new Error("HTTP 401");
    };
    home.subject.start();
    await home.until(4 * minute);
    expect(home.setUps).toHaveLength(4);
    expect(home.setUps[3]).toBe(home.setUps[2]);
    expect(home.reports.at(-1)).toMatchObject({ state: "ready" });
    await home.close();
  });

  it("starts nothing once it is unlinked or closed", async () => {
    const home = await underFakeClock(() => ({ endsMs: 0 }));
    home.subject.start();
    await home.until(2 * minute);
    const setUps = home.setUps.length;
    home.account.link = null;
    home.subject.linked();
    await home.until(30 * minute);
    expect(home.setUps).toHaveLength(setUps);
    home.account.link = "link-2";
    // Nobody told it: the next check finds the new link.
    await home.until(31.5 * minute);
    expect(home.setUps).toHaveLength(setUps + 1);
    await home.close();
    home.subject.linked();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks for nothing more when it is closed while the connector of the link before stops", async () => {
    const home = await underFakeClock(() => ({ readyMs: 0, stopsMs: 1_000 }));
    home.subject.start();
    await home.until(minute / 2);
    home.account.link = "link-2";
    home.subject.linked();
    await home.until(minute / 2 + 500);
    expect(home.connectors[0]!.running).toBe(true);
    await home.close();
    expect(home.connectors.map(({ signalCode }) => signalCode)).toEqual(["SIGTERM"]);
    expect(home.setUps).toHaveLength(1);
  });

  it("never reports one ready that ended while it was asked", async () => {
    const { children, remoteAccess, subject } = await connector({ tunnelToken: "tunnel-token" });
    answers.mockImplementationOnce(async () => {
      const ended = once(children[0]!, "exit");
      children[0]!.kill("SIGKILL");
      await ended;
      return new Response(null, { status: 200 });
    });
    await subject.tick();
    expect(remoteAccess.publishManagedProjection.mock.calls).toEqual([["offline"]]);
    await subject.close();
  });

  it("tells a missing program, a signal and an exit apart, and passes on nothing they print", async () => {
    const printed = vi.spyOn(process.stderr, "write");
    const ending = async (binaryPath: string, script: string) => {
      const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
      directories.push(directory);
      const onEnded = vi.fn<(ending: ConnectorEnding) => void>();
      const stdio: unknown[] = [];
      const subject = new ManagedConnector({
        directory,
        localOrigin: "http://127.0.0.1:4100",
        binaryPath,
        onEnded,
        onError: () => undefined,
        remoteAccess: {
          managedConnectLink: async () => "link",
          ensureManagedConnect: async () => ({ link: "link", tunnelToken: "tunnel-token" }),
          publishManagedProjection: async () => undefined,
          underManagedConnectLink: async (_link, start) => start(),
        },
        fetch: async () => new Response(null, { status: 503 }),
        spawn: ((program: string, _args: readonly string[], options: SpawnOptions) => {
          stdio.push(options.stdio);
          return spawn(program, ["-e", script], options);
        }) as typeof spawn,
      });
      await subject.tick();
      await vi.waitFor(() => expect(onEnded).toHaveBeenCalledOnce());
      await subject.close();
      expect(stdio).toEqual(["ignore"]);
      return onEnded.mock.calls[0]![0];
    };
    const node = process.execPath;
    const [missing, killed, exited] = await Promise.all([
      ending("/nowhere/cloudflared", ""),
      ending(node, "process.kill(process.pid, 'SIGKILL')"),
      ending(node, "console.error('secret-output'); process.exit(3)"),
    ]);
    expect(missing).toMatchObject({ code: "ENOENT", signal: null, wasReady: false });
    expect(killed).toMatchObject({ code: null, signal: "SIGKILL", wasReady: false });
    expect(exited).toMatchObject({ code: 3, signal: null, wasReady: false });
    expect(JSON.stringify([missing, killed, exited, printed.mock.calls])).not.toContain("secret");
    printed.mockRestore();
  });
});
