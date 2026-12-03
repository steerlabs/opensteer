import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FirecrackerApiError, firecrackerApi } from "./api.js";
import { HelperExited, spawnHelper } from "./exec.js";
import {
  HelperFailure,
  loadWithHelper,
  RestoreHelperSwitch,
  restoreWithFallback,
  UffdLoadRefused,
  type HelperEnd,
  type RestoreHelperReport,
} from "./restore-helper.js";

function setup(options: { limit?: number; now?: () => number; cooldownMs?: number } = {}) {
  const published: RestoreHelperReport[] = [];
  const events: Readonly<Record<string, unknown>>[] = [];
  const helper = new RestoreHelperSwitch(
    { file: "/opt/opensteer-pool/bin/restore-memory", state: "in use" },
    (report) => published.push(report),
    options,
  );
  const done: string[] = [];
  const wake = (
    helperWay: (signal: AbortSignal) => Promise<void>,
    fileWay: () => Promise<void> = async () => {},
    signal: AbortSignal = new AbortController().signal,
  ) =>
    restoreWithFallback(helper, {
      helper: async (_file, share) => {
        done.push("helper");
        await helperWay(share);
      },
      reset: async () => {
        done.push("reset");
      },
      file: async () => {
        done.push("file");
        await fileWay();
      },
      signal,
      log: (event) => events.push(event),
    });
  return { helper, published, events, done, wake };
}

const spawnRefused = async () => {
  throw new HelperFailure(new Error("spawn restore-memory EACCES"));
};

describe("the restore helper's fallback", () => {
  it("wakes by File in the same call when the helper cannot even start", async () => {
    const s = setup();
    expect(await s.wake(spawnRefused)).toBe("file");
    expect(s.done).toEqual(["helper", "reset", "file"]);
    expect(s.events).toMatchObject([{ event: "restore.fallback", stage: "helper", counted: true }]);
    expect(s.helper.report()).toMatchObject({ state: "in use", failuresInRow: 1, fallbacks: 1 });
    expect(s.published.at(-1)).toMatchObject({ failuresInRow: 1, fallbacks: 1 });
  });

  it("gives the helper's way its share of the deadline, and the File way the rest", async () => {
    const s = setup();
    const outer = new AbortController();
    let share: AbortSignal | undefined;
    const result = await restoreWithFallback(s.helper, {
      helper: async (_file, signal) => {
        share = signal;
        await new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => reject(new HelperFailure(signal.reason))),
        );
      },
      reset: async () => {},
      file: async () => {
        expect(outer.signal.aborted).toBe(false);
      },
      signal: outer.signal,
      log: () => {},
      shareMs: 20,
    });
    expect(result).toBe("file");
    expect(share?.aborted).toBe(true);
    expect(s.helper.report().failuresInRow).toBe(1);
  });

  it("counts a refused userfaultfd load only when the File way then loads the image", async () => {
    const s = setup();
    const loadRefused = async () => {
      throw new UffdLoadRefused(new FirecrackerApiError(400, "PUT /snapshot/load: 400"));
    };
    expect(await s.wake(loadRefused)).toBe("file");
    expect(s.helper.report().failuresInRow).toBe(1);
    const imageBroken = async () => {
      throw new Error("the image is damaged");
    };
    await expect(s.wake(loadRefused, imageBroken)).rejects.toThrow("the image is damaged");
    expect(s.helper.report().failuresInRow).toBe(1);
  });

  it("never counts a failure that is not the helper's (no room for the jail, a jailer error)", async () => {
    const s = setup();
    for (let wake = 0; wake < 4; wake += 1)
      expect(
        await s.wake(async () => {
          throw new Error("ENOSPC: no room for the jail");
        }),
      ).toBe("file");
    expect(s.helper.report()).toMatchObject({ state: "in use", failuresInRow: 0, fallbacks: 4 });
  });

  it("does not count, or try the File way, once the wake's deadline has passed", async () => {
    const s = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(s.wake(spawnRefused, undefined, controller.signal)).rejects.toThrow("EACCES");
    expect(s.done).toEqual(["helper"]);
    expect(s.helper.report().failuresInRow).toBe(0);
  });

  it("does not count a helper that only refused a saved file with another link to it", async () => {
    const s = setup();
    for (let wake = 0; wake < 3; wake += 1)
      expect(
        await s.wake(async () => {
          throw new HelperFailure(new HelperExited("restore-memory", 3, null, "not root's own"));
        }),
      ).toBe("file");
    expect(s.helper.report()).toMatchObject({ state: "in use", failuresInRow: 0, fallbacks: 3 });
  });

  it("turns the helper off after three of its own failures in a row, and on again after its cooldown", async () => {
    let now = 1_000_000;
    const s = setup({ now: () => now, cooldownMs: 60_000 });
    for (let wake = 0; wake < 3; wake += 1) expect(await s.wake(spawnRefused)).toBe("file");
    expect(s.helper.usable).toBeNull();
    expect(s.helper.enabled).toBe(false);
    expect(s.published.at(-1)).toMatchObject({
      state: "off",
      failuresInRow: 3,
      reason: "spawn restore-memory EACCES",
      retryAt: new Date(1_060_000).toISOString(),
    });
    s.done.length = 0;
    expect(await s.wake(spawnRefused)).toBe("file");
    expect(s.done).toEqual(["file"]);
    // After the cooldown one wake tries it; one more failure turns it off again at once.
    now += 60_000;
    s.done.length = 0;
    expect(await s.wake(spawnRefused)).toBe("file");
    expect(s.done).toEqual(["helper", "reset", "file"]);
    expect(s.helper.report().state).toBe("off");
    now += 60_000;
    expect(await s.wake(async () => {})).toBe("helper");
    expect(s.helper.report()).toMatchObject({ state: "in use", failuresInRow: 0 });
  });

  it("starts the count again after a success", async () => {
    const s = setup();
    await s.wake(spawnRefused);
    await s.wake(spawnRefused);
    expect(await s.wake(async () => {})).toBe("helper");
    expect(s.helper.report().failuresInRow).toBe(0);
    await s.wake(spawnRefused);
    await s.wake(spawnRefused);
    expect(s.helper.report().state).toBe("in use");
  });

  it("never tries a helper the host does not have", async () => {
    const published: RestoreHelperReport[] = [];
    const helper = new RestoreHelperSwitch(
      { file: "/opt/opensteer-pool/bin/restore-memory", state: "no userfaultfd" },
      (report) => published.push(report),
    );
    const done: string[] = [];
    const way = (name: string) => async () => {
      done.push(name);
    };
    expect(
      await restoreWithFallback(helper, {
        helper: way("helper"),
        reset: way("reset"),
        file: way("file"),
        signal: new AbortController().signal,
        log: () => {},
      }),
    ).toBe("file");
    expect(done).toEqual(["file"]);
    expect(published).toMatchObject([{ state: "no userfaultfd" }]);
  });
});

/**
 * The driver's load path with a real helper process and Firecracker's real API client, against a
 * stand-in for Firecracker's API socket whose load blocks, as Firecracker's does on a page fault
 * no one serves, until its VMM is ended (here: its connections are destroyed).
 */
describe("the userfaultfd load, raced against its helper", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step();
  });

  async function vmm(onLoad: (respond: (status: number, body: string) => void) => void) {
    const directory = await mkdtemp(join(tmpdir(), "restore-helper-"));
    const socket = join(directory, "api.sock");
    const connections = new Set<Socket>();
    const server: Server = createServer((request, response) => {
      request.resume();
      request.on("end", () =>
        onLoad((status, body) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(body);
        }),
      );
    });
    server.on("connection", (connection) => {
      connections.add(connection);
      connection.on("close", () => connections.delete(connection));
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    let ended = 0;
    const endVmm = async () => {
      ended += 1;
      for (const connection of connections) connection.destroy();
    };
    cleanup.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    });
    return { socket, directory, endVmm, ended: () => ended };
  }

  async function helperThat(directory: string, then: string, signal: AbortSignal) {
    const helper = await spawnHelper(
      "/bin/bash",
      ["-c", `echo $$ > ${join(directory, "helper.pid")}; echo '{"listening":true}'; ${then}`],
      signal,
    );
    cleanup.push(async () => helper.cancel());
    const done = helper.done.then(
      (value): HelperEnd => ({ value }),
      (error: unknown): HelperEnd => ({ error }),
    );
    return { helper, done };
  }

  const load = (socket: string, signal: AbortSignal) => () =>
    firecrackerApi(socket, "PUT", "/snapshot/load", { mem_backend: {} }, 60_000, signal).then(
      () => undefined,
    );

  it("ends the VMM at once when the helper dies during the load, so the File way can run", async () => {
    const share = new AbortController();
    let directory = "";
    const target = await vmm(() => {
      // The helper dies while Firecracker is loading; the load is left waiting for a page.
      void readFile(join(directory, "helper.pid"), "utf8").then((pid) =>
        process.kill(Number(pid), "SIGKILL"),
      );
    });
    directory = target.directory;
    const { helper, done } = await helperThat(directory, "exec sleep 30", share.signal);
    const failure = await loadWithHelper({
      load: load(target.socket, share.signal),
      done,
      cancel: helper.cancel,
      endVmm: target.endVmm,
      signal: share.signal,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HelperFailure);
    expect(String((failure as Error).message)).toMatch(/SIGKILL/u);
    expect(target.ended()).toBe(1);
    expect(share.signal.aborted).toBe(false);
  });

  it("ends the helper and the VMM when the load outlasts the helper's share", async () => {
    const share = new AbortController();
    const target = await vmm(() => share.abort(new Error("share over")));
    const { helper, done } = await helperThat(target.directory, "exec sleep 30", share.signal);
    await expect(
      loadWithHelper({
        load: load(target.socket, share.signal),
        done,
        cancel: helper.cancel,
        endVmm: target.endVmm,
        signal: share.signal,
      }),
    ).rejects.toThrow(/within the helper's share/u);
    expect(target.ended()).toBe(1);
    expect("error" in (await done)).toBe(true);
  });

  it("says Firecracker refused the load when it answers so while the helper still runs", async () => {
    const share = new AbortController();
    const target = await vmm((respond) => respond(400, '{"fault_message":"bad snapshot"}'));
    const { helper, done } = await helperThat(target.directory, "exec sleep 30", share.signal);
    const failure = await loadWithHelper({
      load: load(target.socket, share.signal),
      done,
      cancel: helper.cancel,
      endVmm: target.endVmm,
      signal: share.signal,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(UffdLoadRefused);
    expect(target.ended()).toBe(1);
  });

  it("says a VMM that would not end is the helper's failure", async () => {
    const failure = await loadWithHelper({
      load: () => new Promise<void>(() => {}),
      done: Promise.resolve({ error: new Error("exited with SIGKILL") }),
      cancel: () => {},
      endVmm: async () => {
        throw new Error("The processes of k did not end.");
      },
      signal: new AbortController().signal,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HelperFailure);
    expect((failure as Error).message).toMatch(/its VMM did not end/u);
  });

  it("returns once the load is done, with the helper still serving", async () => {
    const share = new AbortController();
    const target = await vmm((respond) => respond(204, ""));
    const { helper, done } = await helperThat(
      target.directory,
      "read word; echo '{\"copiedBytes\":1}'",
      share.signal,
    );
    await loadWithHelper({
      load: load(target.socket, share.signal),
      done,
      cancel: helper.cancel,
      endVmm: target.endVmm,
      signal: share.signal,
    });
    expect(target.ended()).toBe(0);
    helper.go();
    expect(await done).toEqual({ value: { copiedBytes: 1 } });
  });
});
