import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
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

/** Stands in for cloudflared under a fake clock: what each start does, and when it ends. */
interface Life {
  readonly readyMs?: number;
  readonly endsMs?: number;
  readonly code?: number;
  readonly says?: string;
}

class FakeConnector extends EventEmitter {
  readonly stderr = new PassThrough();
  readonly startedAt = Date.now();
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
    return this.running && readyMs !== undefined && Date.now() - this.startedAt >= readyMs;
  }

  get running(): boolean {
    return this.exitCode === null && this.signalCode === null;
  }

  kill(signal: NodeJS.Signals): boolean {
    clearTimeout(this.#end);
    this.#exit(null, signal);
    return true;
  }

  #exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
    this.stderr.once("end", () => this.emit("close", code, signal)).resume();
    this.stderr.end(this.life.says);
  }
}

const minute = 60_000;
const refused =
  'ERR Register tunnel error from server side error="Failed to get tunnel" ip=192.0.2.7';

async function underFakeClock(life: (start: number) => Life) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  directories.push(directory);
  const began = Date.now();
  const clock = () => Date.now() - began;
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
    vi.restoreAllMocks();
  });

  it.each([
    ["ends at once", { endsMs: 100, code: 1 }],
    ["is ready for a moment and ends", { readyMs: 1_000, endsMs: 5_000, code: 1 }],
    ["never gets ready and ends", { endsMs: 80_000, code: 1, says: refused }],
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
    expect(home.endings[0]).toMatchObject({ code: 1, signal: null, starts: 1 });
    expect(home.errors).toEqual([]);
  });

  it("waits one, two, four and then five minutes, and counts only one that stays up as recovered", async () => {
    // The sixth start is ready for four minutes, the eighth for ten.
    const home = await underFakeClock((start) =>
      start === 5
        ? { readyMs: 0, endsMs: 4 * minute + 1 }
        : start === 7
          ? { readyMs: 0, endsMs: 10 * minute + 1 }
          : { endsMs: 0 },
    );
    home.subject.start();
    await home.until(44 * minute);
    await home.close();
    expect(minutes(home.setUps)).toEqual([0, 1, 3, 7, 12, 17, 22, 27, 38, 39, 41]);
  });

  it("says why it ended once, again when the reason changes, and then rarely", async () => {
    const home = await underFakeClock((start) =>
      start < 3
        ? { endsMs: 0, code: 255, says: "Provided Tunnel token is not valid.\nsecret-output" }
        : { endsMs: 0, code: 1, says: refused },
    );
    home.subject.start();
    await home.until(7 * 60 * minute);
    await home.close();
    const { at: _at, ...line } = home.endings[0]!;
    expect(line).toEqual({
      reason: "token-unusable",
      code: 255,
      signal: null,
      livedMs: 0,
      wasReady: false,
      starts: 1,
    });
    expect(home.endings.map(({ reason }) => reason)).toEqual([
      "token-unusable",
      "tunnel-refused",
      "tunnel-refused",
    ]);
    expect(home.endings[2]!.at - home.endings[1]!.at).toBeGreaterThanOrEqual(6 * 60 * minute);
    expect(JSON.stringify(home.endings)).not.toMatch(/token-for|secret-output|192\.0\.2\.7/u);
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

  it("asks an Account it cannot reach every minute, and pauses for one that answers or is slow", async () => {
    const asked = async (failure: Error) => {
      const home = await underFakeClock(() => ({ readyMs: 0 }));
      home.account.answer = async () => Promise.reject(failure);
      home.subject.start();
      await home.until(30 * minute + 1);
      await home.close();
      vi.useRealTimers();
      return home.setUps.length;
    };
    expect(await asked(new AccountUnreachable(new TypeError("fetch failed")))).toBe(31);
    expect(await asked(new Error("HTTP 503"))).toBe(8);
    const slow = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(await asked(new AccountUnreachable(slow))).toBe(8);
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

  it("tells a missing program, a signal and what the program said apart", async () => {
    const reasons = async (binary: string, script: string) => {
      const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
      directories.push(directory);
      const onEnded = vi.fn<(ending: ConnectorEnding) => void>();
      const subject = new ManagedConnector({
        directory,
        localOrigin: "http://127.0.0.1:4100",
        binaryPath: binary,
        onEnded,
        onError: () => undefined,
        remoteAccess: {
          managedConnectLink: async () => "link",
          ensureManagedConnect: async () => ({ link: "link", tunnelToken: "tunnel-token" }),
          publishManagedProjection: async () => undefined,
        },
        fetch: async () => new Response(null, { status: 503 }),
        spawn: ((program: string, _args: readonly string[], options: SpawnOptions) =>
          spawn(program, ["-e", script], options)) as typeof spawn,
      });
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await subject.tick();
      await vi.waitFor(() => expect(onEnded).toHaveBeenCalledOnce());
      await subject.close();
      return onEnded.mock.calls[0]![0];
    };
    const node = process.execPath;
    const [missing, killed, port, resolver] = await Promise.all([
      reasons("/nowhere/cloudflared", ""),
      reasons(node, "process.kill(process.pid, 'SIGKILL')"),
      reasons(
        node,
        "console.error('Error opening metrics server listener: in use'); process.exit(1)",
      ),
      reasons(
        node,
        "console.error('ERR edge discovery: error looking up Cloudflare edge IPs: the DNS query failed'); process.exit(1)",
      ),
    ]);
    expect(missing).toMatchObject({ reason: "not-started", code: "ENOENT", signal: null });
    expect(killed).toMatchObject({ reason: "unknown", code: null, signal: "SIGKILL" });
    expect(port).toMatchObject({ reason: "port-taken", code: 1, wasReady: false });
    expect(resolver).toMatchObject({ reason: "cloudflare-not-found", code: 1 });
  });
});
