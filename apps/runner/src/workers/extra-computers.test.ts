import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ExtraComputers } from "./extra-computers.js";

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
