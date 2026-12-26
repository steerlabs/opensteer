import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ExtraComputers, shutOffLeftExtraComputers } from "./extra-computers.js";

afterEach(() => {
  vi.useRealTimers();
});

// The tools run on a Cloud Computer, which is Linux.
it.skipIf(process.platform === "win32")(
  "goes by the computer's own answer, asks for it now and then, and takes silence for the last one",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const directory = await mkdtemp(join(tmpdir(), "pcc-"));
    const path = join(directory, "api.sock");
    const on = { available: true, limit: 16, expiresAt: null, layout: {}, active: 0 };
    let answer: object = on;
    let status = 200;
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(request.url!);
      request.resume();
      response.writeHead(status).end(JSON.stringify({ now: new Date().toISOString(), ...answer }));
    });
    try {
      const extra = new ExtraComputers(path);
      // Nothing there to ask, as on every other computer.
      expect(extra.enabled()).toBe(false);
      server.listen(path);
      await once(server, "listening");
      const later = async (expected: boolean) => {
        const before = asked.length;
        vi.advanceTimersByTime(15_000);
        extra.enabled();
        await vi.waitFor(() => expect(asked.length).toBe(before + 1));
        await vi.waitFor(() => expect(extra.enabled()).toBe(expected));
        // Not once for every Run.
        for (let run = 0; run < 20; run++) extra.enabled();
        expect(asked.length).toBe(before + 1);
      };
      await later(true);
      answer = { ...on, limit: 0 };
      await later(false);
      answer = on;
      await later(true);
      status = 503;
      await later(true);
      status = 200;
      answer = { ...on, available: false };
      await later(false);
      answer = { ...on, expiresAt: new Date(Date.now() + 20_000).toISOString() };
      await later(true);
      vi.advanceTimersByTime(20_000);
      expect(extra.enabled()).toBe(false);
      expect(new Set(asked)).toEqual(new Set(["/v1/status"]));
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(directory, { force: true, recursive: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "shuts off what an earlier Runner left on extra computers, and says so only once it is proven",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pcc-"));
    const socketPath = join(directory, "api.sock");
    const folder = join(directory, "opensteer", "workers", randomUUID());
    const shutOff = (withinMs = 0) =>
      shutOffLeftExtraComputers(directory, { socketPath, withinMs });
    const leave = async (id: string, run = "run_1") => {
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${id}.${run}.2.thr_1`), "");
    };
    const answers = new Map<string, [number, object]>();
    const asked: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { id } = JSON.parse(body) as { id: string };
        asked.push(`${request.url} ${id}`);
        const [status, reply] = answers.get(id)!;
        response.writeHead(status).end(JSON.stringify(reply));
      });
    });
    try {
      // On every other computer, and on one whose Runner never used any: nobody is asked.
      expect(await shutOff()).toBe(true);
      const [closed, gone, open, unclear] = [1, 2, 3, 4].map(() => randomUUID());
      await leave(closed!);
      await leave(closed!, "run_2");
      await writeFile(join(folder, "notes.txt"), "");
      // Its service is not up yet: not proven, and the record stays.
      expect(await shutOff()).toBe(false);
      expect(await readdir(folder)).toHaveLength(3);
      server.listen(socketPath);
      await once(server, "listening");
      answers.set(closed!, [200, { state: "released", accessClosed: true }]);
      expect(await shutOff()).toBe(true);
      expect(asked).toEqual([`/v1/release ${closed}`]);
      expect(await readdir(folder)).toEqual(["notes.txt"]);

      // Refused, but shut off before: proven as well. Released, but maybe still writing: not.
      answers.set(gone!, [404, { error: { reason: "not-found", accessClosed: true } }]);
      answers.set(open!, [200, { state: "released" }]);
      answers.set(unclear!, [503, { error: { reason: "busy" } }]);
      for (const id of [gone!, open!, unclear!]) await leave(id);
      expect(await shutOff()).toBe(false);
      expect((await readdir(folder)).filter((name) => name.includes(gone!))).toEqual([]);
      expect(await readdir(folder)).toHaveLength(3);

      // Being told to stop ends the wait.
      const stop = new AbortController();
      const waiting = shutOffLeftExtraComputers(directory, { socketPath, signal: stop.signal });
      stop.abort();
      await expect(waiting).rejects.toThrow();
      expect(await readdir(folder)).toHaveLength(3);

      // It asks again until it is so.
      setTimeout(() => {
        for (const id of [open!, unclear!])
          answers.set(id, [200, { state: "released", accessClosed: true }]);
      }, 100);
      expect(await shutOff(10_000)).toBe(true);
      expect(await readdir(folder)).toEqual(["notes.txt"]);
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(directory, { force: true, recursive: true });
    }
  },
);
