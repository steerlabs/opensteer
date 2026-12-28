import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { dumpDatabase } from "./index.js";

it.skipIf(process.platform === "win32")(
  "ends a dump at once when it is not wanted any more, and its program with it",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "postgres-tools-"));
    try {
      // A database that takes an hour.
      const started = join(root, "started");
      await mkdir(join(root, "bin"));
      await writeFile(
        join(root, "bin", "pg_dump"),
        `#!/bin/sh\necho some of it\necho $$ > '${started}.next' && mv '${started}.next' '${started}'\nexec sleep 3600\n`,
        { mode: 0o700 },
      );
      const unwanted = new AbortController();
      const dumping = dumpDatabase({
        binDirectory: join(root, "bin"),
        connection: { host: "127.0.0.1", port: 9, user: "nobody", database: "none" },
        output: createWriteStream(join(root, "dump")),
        signal: unwanted.signal,
      });
      dumping.catch(() => undefined);
      const pid = Number(await vi.waitFor(() => readFile(started, "utf8")));
      expect(process.kill(pid, 0)).toBe(true);
      unwanted.abort(new Error("The last of the files took too long"));
      await expect(dumping).rejects.toThrow("The last of the files took too long");
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
