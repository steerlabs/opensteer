import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedConnector } from "./managed-connector.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function connector(credential: { tunnelToken: string } | null) {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-connector-"));
  directories.push(directory);
  const children: ChildProcess[] = [];
  const launches: string[][] = [];
  const remoteAccess = {
    ensureManagedConnect: vi.fn(async () => credential),
    publishManagedProjection: vi.fn(async () => undefined),
  };
  const subject = new ManagedConnector({
    directory,
    localOrigin: "http://127.0.0.1:4100",
    onError: (error) => {
      throw error;
    },
    remoteAccess: remoteAccess as unknown as ConstructorParameters<
      typeof ManagedConnector
    >[0]["remoteAccess"],
    fetch: vi.fn(async () => new Response(null, { status: 200 })),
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
