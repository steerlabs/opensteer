import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedConnector, type ConnectorEnding } from "./managed-connector.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/** `script` is what stands in for cloudflared runs, by default until it is stopped. */
async function connector(
  credential: { tunnelToken: string } | null,
  script = () => "setInterval(() => {}, 1000)",
  sleeping = false,
) {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  directories.push(directory);
  const children: ChildProcess[] = [];
  const endings: ConnectorEnding[] = [];
  const launches: string[][] = [];
  const remoteAccess = {
    ensureManagedConnect: vi.fn(async () => credential),
    publishManagedProjection: vi.fn(async () => undefined),
  };
  const readiness = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const errors: unknown[] = [];
  let memoryOnly = false;
  const subject = new ManagedConnector({
    sleeping,
    directory,
    localOrigin: "http://127.0.0.1:4100",
    onEnded: (ending) => endings.push(ending),
    onError: (error) => {
      if (sleeping) errors.push(error);
      else throw error;
    },
    remoteAccess: remoteAccess as unknown as ConstructorParameters<
      typeof ManagedConnector
    >[0]["remoteAccess"],
    fetch: readiness,
    spawn: ((_binary: string, args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
      memoryOnly =
        !!options.env.TUNNEL_TOKEN &&
        !args.includes("--token-file") &&
        !args.includes(options.env.TUNNEL_TOKEN);
      launches.push([...args]);
      const child = spawn(process.execPath, ["-e", script()], {
        stdio: "ignore",
      });
      children.push(child);
      return child;
    }) as unknown as typeof spawn,
  });
  return {
    children,
    directory,
    endings,
    launches,
    readiness,
    remoteAccess,
    subject,
    errors,
    memoryOnly: () => memoryOnly,
  };
}

describe("ManagedConnector", () => {
  it("ends a stalled readiness check before stopping the connector", async () => {
    const { children, readiness, remoteAccess, subject } = await connector({
      tunnelToken: "token",
    });
    const checking = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<Response>();
    readiness.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!;
      checking.resolve(signal);
      signal.addEventListener("abort", () => reply.reject(signal.reason), { once: true });
      return reply.promise;
    });
    subject.start();
    const signal = await checking.promise;
    const closing = subject.close();
    try {
      expect(signal.aborted).toBe(true);
    } finally {
      reply.resolve(new Response());
      await closing;
    }
    expect(remoteAccess.publishManagedProjection).not.toHaveBeenCalled();
    expect(children[0]?.signalCode).toBe("SIGTERM");
  });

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

  it("returns with a fresh token when a pause ends while the Host is still running", async () => {
    const { directory, endings, launches, readiness, remoteAccess, subject } = await connector({
      tunnelToken: "first",
    });
    try {
      await subject.tick();
      readiness.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await subject.tick();
      expect(launches).toHaveLength(1);
      remoteAccess.ensureManagedConnect.mockResolvedValue({ tunnelToken: "second" });
      readiness.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await subject.tick();
      expect(launches).toHaveLength(2);
      expect(await readFile(join(directory, "tunnel-token"), "utf8")).toBe("second");
      expect(remoteAccess.publishManagedProjection).toHaveBeenLastCalledWith("ready");
      expect(endings).toEqual([]);
    } finally {
      await subject.close();
    }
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
    // The grace period is also the time limit of its goodbye to Cloudflare (its registration client).
    expect(launches[0]?.[launches[0].indexOf("--grace-period") + 1]).toBe("1s");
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

  // Failure mode: a tunnel is set up again every minute and nobody can learn why, or the log fills
  // with one line a minute, or with the token.
  it("says how a connector ended by itself, the same once in six hours, and never what it was given", async () => {
    let code = 7;
    const { children, endings, subject } = await connector(
      { tunnelToken: "tunnel-token-value" },
      () => `process.exit(${code})`,
    );
    const ends = async () => {
      await subject.tick();
      const child = children.at(-1)!;
      if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
      return endings.splice(0);
    };
    const seven = { code: 7, signal: null, livedMs: expect.any(Number), wasReady: true };
    expect(await ends()).toEqual([seven]);
    expect(await ends()).toEqual([]);
    code = 8;
    expect(await ends()).toEqual([{ ...seven, code: 8 }]);
    code = 7;
    expect(await ends()).toEqual([]);
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + 6 * 60 * 60_000);
    expect(await ends()).toEqual([seven]);
    expect(children).toHaveLength(5);
    await subject.close();
  });

  it("says nothing of a connector it stopped", async () => {
    const { endings, subject } = await connector({ tunnelToken: "tunnel-token" });
    await subject.tick();
    await subject.close();
    expect(endings).toEqual([]);
  });
});

it("reopens the same Home from memory while Account cannot issue or publish", async () => {
  const before = await connector({ tunnelToken: "fixture" }, undefined, true);
  const after = await connector(null, undefined, true);
  try {
    await before.subject.tick();
    await before.subject.close();
    after.remoteAccess.ensureManagedConnect.mockRejectedValue(Error("away"));
    after.remoteAccess.publishManagedProjection.mockRejectedValue(Error("away"));
    after.subject.start(before.subject);
    await vi.waitFor(() => expect(after.launches).toHaveLength(1));
    expect(after.remoteAccess.ensureManagedConnect).not.toHaveBeenCalled();
    expect(before.memoryOnly() && after.memoryOnly()).toBe(true);
    for (const c of [before, after])
      await expect(stat(join(c.directory, "tunnel-token"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    expect(after.subject.ready).toBe(false);
    after.remoteAccess.publishManagedProjection.mockResolvedValue(undefined);
    after.subject.linked();
    await vi.waitFor(() => expect(after.subject.ready).toBe(true));
    expect(after.launches).toHaveLength(1);
  } finally {
    await before.subject.close();
    await after.subject.close();
  }
});

it("reports a refused sleeping route without its contents and asks for fresh material", async () => {
  const before = await connector({ tunnelToken: "fixture" }, undefined, true);
  const after = await connector({ tunnelToken: "replacement" }, () => "process.exit(1)", true);
  try {
    await before.subject.tick();
    await before.subject.close();
    after.readiness.mockResolvedValue(new Response(null, { status: 503 }));
    after.subject.start(before.subject);
    await vi.waitFor(() => expect(after.errors.map(String).join(" ")).toMatch(/saved route/i), {
      timeout: 3000,
    });
    expect(after.errors.map(String).join(" ")).not.toContain("fixture");
    await vi.waitFor(() => expect(after.remoteAccess.ensureManagedConnect).toHaveBeenCalledOnce());
  } finally {
    await before.subject.close();
    await after.subject.close();
  }
});

it("stops the sleeping line even when the last Account publication never settles", async () => {
  const c = await connector({ tunnelToken: "fixture" }, undefined, true);
  const publication = Promise.withResolvers<undefined>();
  await c.subject.tick();
  try {
    c.remoteAccess.publishManagedProjection.mockReturnValueOnce(publication.promise);
    c.subject.start();
    await vi.waitFor(() =>
      expect(c.remoteAccess.publishManagedProjection).toHaveBeenCalledTimes(2),
    );
    const closing = c.subject.close();
    await vi.waitFor(() => expect(c.children[0]?.signalCode).toBe("SIGTERM"));
    await closing;
  } finally {
    publication.resolve(undefined);
    await c.subject.close();
  }
});
