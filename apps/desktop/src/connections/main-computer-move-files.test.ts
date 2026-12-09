import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NativeMoveFiles } from "./main-computer-move-files.js";

const archive = Buffer.from(Array.from({ length: 10_000 }, (_, index) => index % 251));
let directory: string;
let server: Server;
let origin: string;
let ranges: (string | undefined)[];
let honourRange: boolean;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "move-files-"));
  ranges = [];
  honourRange = true;
  server = createServer((request, response) => {
    const range = request.headers.range;
    ranges.push(range);
    const start = range && honourRange ? Number(/bytes=(\d+)-/u.exec(range)![1]) : 0;
    if (start > 0) {
      response.writeHead(206, {
        "content-range": `bytes ${start}-${archive.length - 1}/${archive.length}`,
      });
    } else response.writeHead(200);
    response.end(archive.subarray(start));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { force: true, recursive: true });
});

const mode = async (file: string) => (await stat(file)).mode & 0o777;

describe("the move's files on this Mac", () => {
  it("keeps the record, the key and the token readable only by this user, and removes them", async () => {
    const files = new NativeMoveFiles({ dataDirectory: directory });
    await files.writeRecord({
      schemaVersion: 2,
      account: { issuer: "https://account.example", subject: "acct_one" },
      kind: "change",
      deploymentId: "dep_one",
      transferId: "dtr_1",
      claimantKey: "A".repeat(43),
      step: "fetching",
      hostInstanceId: "hin_new",
      promoteRunnerId: "run_mac",
      archiveBytes: null,
      refusedDownloads: 0,
    });
    await files.writeSecret("dtr_1", "completion-token", "otc_token");
    await files.writeSecret("dtr_1", "data-key", "key");
    expect(await mode(path.join(directory, "main-computer-move.v2.json"))).toBe(0o600);
    expect(await mode(files.path("dtr_1", "completion-token"))).toBe(0o600);
    expect(await mode(files.path("dtr_1", "data-key"))).toBe(0o600);
    expect(await mode(path.dirname(files.path("dtr_1", "data-key")))).toBe(0o700);
    expect((await readFile(files.path("dtr_1", "completion-token"), "utf8")).trim()).toBe(
      "otc_token",
    );
    expect(await files.readRecord()).toMatchObject({ step: "fetching" });
    await files.removeAttempt("dtr_1");
    await files.writeRecord(null);
    expect(await files.readRecord()).toBeNull();
    await expect(stat(path.dirname(files.path("dtr_1", "data-key")))).rejects.toThrow();
  });

  it("streams the archive to a private file and checks its size", async () => {
    const files = new NativeMoveFiles({ dataDirectory: directory });
    await files.download("dtr_1", `${origin}/a`, archive.length, new AbortController().signal);
    expect(await readFile(files.path("dtr_1", "archive"))).toEqual(archive);
    expect(await mode(files.path("dtr_1", "archive"))).toBe(0o600);
    await expect(
      files.download("dtr_2", `${origin}/a`, archive.length + 1, new AbortController().signal),
    ).rejects.toThrow("ended before");
    await expect(
      files.download("dtr_3", `${origin}/a`, archive.length - 1, new AbortController().signal),
    ).rejects.toThrow("larger");
  });

  it("continues a partial download, or starts it over when the store won't", async () => {
    const files = new NativeMoveFiles({ dataDirectory: directory });
    await files.writeSecret("dtr_1", "data-key", "key");
    await writeFile(files.path("dtr_1", "archive"), archive.subarray(0, 4_000), { mode: 0o600 });
    await files.download("dtr_1", `${origin}/a`, archive.length, new AbortController().signal);
    expect(ranges).toEqual(["bytes=4000-"]);
    expect(await readFile(files.path("dtr_1", "archive"))).toEqual(archive);

    honourRange = false;
    await writeFile(files.path("dtr_1", "archive"), archive.subarray(0, 4_000), { mode: 0o600 });
    await files.download("dtr_1", `${origin}/a`, archive.length, new AbortController().signal);
    expect(await readFile(files.path("dtr_1", "archive"))).toEqual(archive);
  });
});
