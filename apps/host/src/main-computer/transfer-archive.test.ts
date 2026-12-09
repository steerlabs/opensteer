import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { transferArchiveDownloadPath } from "@opensteer/control-plane-protocol/main-computer";
import { openArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import type { MainComputerRow } from "@opensteer/database";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  newTransferArchiveSecrets,
  registerTransferArchiveDownload,
  removeTransferArchive,
  removeTransferArchivesExcept,
  servedTransferArchive,
  transferArchiveFile,
  writeFailureLasts,
  writeTransferArchive,
  type ExportArchive,
  type ServedTransferArchive,
} from "./transfer-archive.js";

const deploymentId = "dep_01234567-89ab-4cde-8f01-23456789abcd";
const transferId = "dtr_0b6f5c8e-1d2a-4c3b-9e4f-5a6b7c8d9e0f";
let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-transfer-archive-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const plaintext = Buffer.from("the whole Opensteer, quiesced\n".repeat(2_000));

function exporter(options: { readonly fail?: Error } = {}): ExportArchive & {
  readonly calls: { quiesced: boolean; archiveId: string }[];
} {
  const calls: { quiesced: boolean; archiveId: string }[] = [];
  const run: ExportArchive = async (output, exportOptions) => {
    calls.push({ ...exportOptions });
    if (options.fail) throw options.fail;
    await pipeline(Readable.from([plaintext]), output);
    return {
      manifest: {
        format: 1,
        deploymentId,
        archiveId: exportOptions.archiveId,
        createdAt: "2026-12-09T12:00:00.000Z",
        quiesced: exportOptions.quiesced,
        source: {
          hostInstanceId: "hst_01234567-89ab-4cde-8f01-23456789abcd",
          epoch: 3,
          shape: { kind: "personal" },
          hostVersion: "1.2.3",
          verificationKeys: [],
        },
        trees: [],
        database: { postgresMajor: 17, latestMigration: "0200_latest" },
      } as unknown as ArchiveManifest,
    };
  };
  return Object.assign(run, { calls });
}

async function opened(file: string, key: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await pipeline(
    Readable.from([await readFile(file)]),
    openArchive(key),
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    }),
  );
  return Buffer.concat(chunks);
}

describe("writeTransferArchive", () => {
  it("writes the quiesced archive sealed with the move's key, in a private file", async () => {
    const secrets = newTransferArchiveSecrets();
    expect(secrets.downloadToken).toMatch(/^otd_[A-Za-z0-9_-]{43}$/u);
    expect(secrets.dataKey).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
    const key = Buffer.from(secrets.dataKey, "base64");
    const exportArchive = exporter();
    const progress: number[] = [];
    const written = await writeTransferArchive({
      dataDirectory: directory,
      transferId,
      deploymentId,
      archiveId: secrets.archiveId,
      dataKey: key,
      exportArchive,
      onProgress: (bytes) => progress.push(bytes),
    });
    expect(exportArchive.calls).toEqual([{ quiesced: true, archiveId: secrets.archiveId }]);
    const file = transferArchiveFile(directory, transferId);
    expect(file).toBe(join(directory, "main-computer-transfers", transferId, "archive"));
    const info = await stat(file);
    expect(info.size).toBe(written.sizeBytes);
    expect(progress.at(-1)).toBe(written.sizeBytes);
    expect(info.mode & 0o777).toBe(0o600);
    expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "main-computer-transfers"))).mode & 0o777).toBe(0o700);
    expect(written.manifest).toEqual({
      archiveId: secrets.archiveId,
      createdAt: "2026-12-09T12:00:00.000Z",
      quiesced: true,
      sourceEpoch: 3,
      hostVersion: "1.2.3",
      postgresMajor: 17,
      latestMigration: "0200_latest",
    });
    expect((await opened(file, key)).equals(plaintext)).toBe(true);
  });

  it("writes it again over an interrupted one, leaving only the whole file", async () => {
    const secrets = newTransferArchiveSecrets();
    const key = Buffer.from(secrets.dataKey, "base64");
    const folder = join(directory, "main-computer-transfers", transferId);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, ".archive.left.partial"), "cut short");
    await writeFile(join(folder, "archive"), "an older write");
    const input = {
      dataDirectory: directory,
      transferId,
      deploymentId,
      archiveId: secrets.archiveId,
      dataKey: key,
      exportArchive: exporter(),
    };
    const first = await writeTransferArchive(input);
    const second = await writeTransferArchive(input);
    expect(second.manifest.archiveId).toBe(first.manifest.archiveId);
    expect(second.sizeBytes).toBe(first.sizeBytes);
    expect(await readdir(folder)).toEqual(["archive"]);
    expect((await opened(join(folder, "archive"), key)).equals(plaintext)).toBe(true);
  });

  it("leaves no file when the export fails, and tells a lasting failure from a passing one", async () => {
    const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    await expect(
      writeTransferArchive({
        dataDirectory: directory,
        transferId,
        deploymentId,
        archiveId: newTransferArchiveSecrets().archiveId,
        dataKey: randomBytes(32),
        exportArchive: exporter({ fail: full }),
      }),
    ).rejects.toBe(full);
    expect(await readdir(join(directory, "main-computer-transfers", transferId))).toEqual([]);
    expect(writeFailureLasts(full)).toBe("disk-full");
    expect(writeFailureLasts(Object.assign(new Error("quota"), { code: "EDQUOT" }))).toBe(
      "disk-full",
    );
    expect(writeFailureLasts(Object.assign(new Error("read-only"), { code: "EROFS" }))).toBe(
      "write-failed",
    );
    expect(writeFailureLasts(new Error("pg_dump exited 1"))).toBeNull();
    expect(writeFailureLasts(Object.assign(new Error("busy"), { code: "EBUSY" }))).toBeNull();
  });

  it("stops when the move is cancelled, leaving nothing", async () => {
    const controller = new AbortController();
    controller.abort(new Error("The move was cancelled"));
    await expect(
      writeTransferArchive({
        dataDirectory: directory,
        transferId,
        deploymentId,
        archiveId: newTransferArchiveSecrets().archiveId,
        dataKey: randomBytes(32),
        exportArchive: exporter(),
        signal: controller.signal,
      }),
    ).rejects.toThrow("The move was cancelled");
    expect(await readdir(directory)).toEqual([]);
  });

  it("refuses a transfer id that is not a plain name", () => {
    expect(() => transferArchiveFile(directory, "../escape")).toThrow();
  });
});

describe("removing archives", () => {
  it("removes one move's archive, or every one but the open move's", async () => {
    const root = join(directory, "main-computer-transfers");
    for (const id of ["dtr_a", "dtr_b", "dtr_c"]) {
      await mkdir(join(root, id), { recursive: true });
      await writeFile(join(root, id, "archive"), id);
    }
    await removeTransferArchive(directory, "dtr_a");
    expect((await readdir(root)).sort()).toEqual(["dtr_b", "dtr_c"]);
    await removeTransferArchivesExcept(directory, "dtr_c");
    expect(await readdir(root)).toEqual(["dtr_c"]);
    await removeTransferArchivesExcept(directory, null);
    expect(await readdir(root)).toEqual([]);
    // Nothing there yet is not a failure.
    await rm(root, { recursive: true });
    await expect(removeTransferArchivesExcept(directory, null)).resolves.toBeUndefined();
    await expect(removeTransferArchive(directory, "dtr_gone")).resolves.toBeUndefined();
  });
});

describe("servedTransferArchive", () => {
  const token = `otd_${"t".repeat(43)}`;
  const row = (overrides: Partial<MainComputerRow> = {}, change: Record<string, unknown> = {}) =>
    ({
      sealedTransferId: transferId,
      supersededEpoch: null,
      change: { step: "waiting", transferId, downloadToken: token, sizeBytes: 10, ...change },
      ...overrides,
    }) as MainComputerRow;

  it("serves only the move this Home is sealed for, once its archive is written", () => {
    expect(servedTransferArchive(row(), directory, transferId)).toEqual({
      file: transferArchiveFile(directory, transferId),
      sizeBytes: 10,
      downloadToken: token,
    });
    expect(
      servedTransferArchive(row({}, { step: "attaching" }), directory, transferId),
    ).not.toBeNull();
    for (const refused of [
      row({}, { step: "backing-up" }),
      row({}, { step: "cancelling" }),
      row({ sealedTransferId: null }),
      row({ sealedTransferId: "dtr_other" }),
      row({ supersededEpoch: 2 }),
      row({}, { transferId: "dtr_other" }),
      row({}, { sizeBytes: undefined }),
      { ...row(), change: null } as MainComputerRow,
    ])
      expect(servedTransferArchive(refused, directory, transferId)).toBeNull();
    expect(servedTransferArchive(undefined, directory, transferId)).toBeNull();
    expect(servedTransferArchive(row(), directory, "dtr_other")).toBeNull();
  });
});

describe("the transfer archive download", () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });
  const token = `otd_${"a".repeat(43)}`;
  const body = Buffer.from(Array.from({ length: 1_000 }, (_, index) => index % 251));

  async function server(served?: Partial<ServedTransferArchive> | null) {
    const file = join(directory, "archive");
    await writeFile(file, body, { mode: 0o600 });
    const app = Fastify();
    apps.push(app);
    registerTransferArchiveDownload(app, async (id) =>
      id === transferId && served !== null
        ? { file, sizeBytes: body.byteLength, downloadToken: token, ...served }
        : null,
    );
    return app;
  }
  const get = (app: ReturnType<typeof Fastify>, headers: Record<string, string>, id = transferId) =>
    app.inject({ method: "GET", url: transferArchiveDownloadPath(id), headers });

  it("answers the whole archive to its token, uncached", async () => {
    const app = await server();
    const response = await get(app, { authorization: `Bearer ${token}` });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(body)).toBe(true);
    expect(response.headers).toMatchObject({
      "content-length": String(body.byteLength),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "content-type": "application/octet-stream",
    });
  });

  it("goes on from where a dropped download stopped", async () => {
    const app = await server();
    const response = await get(app, { authorization: `Bearer ${token}`, range: "bytes=600-" });
    expect(response.statusCode).toBe(206);
    expect(response.headers["content-range"]).toBe(`bytes 600-999/${body.byteLength}`);
    expect(response.headers["content-length"]).toBe("400");
    expect(response.rawPayload.equals(body.subarray(600))).toBe(true);
    const past = await get(app, { authorization: `Bearer ${token}`, range: "bytes=1000-" });
    expect(past.statusCode).toBe(416);
    expect(past.headers["content-range"]).toBe(`bytes */${body.byteLength}`);
    // A range it does not offer gets the whole archive.
    const other = await get(app, { authorization: `Bearer ${token}`, range: "bytes=-100" });
    expect(other.statusCode).toBe(200);
    expect(other.rawPayload.equals(body)).toBe(true);
  });

  it("answers the same 404 to a wrong or missing token, another move, or no archive", async () => {
    const app = await server();
    const refusals = [
      await get(app, {}),
      await get(app, { authorization: `Bearer otd_${"b".repeat(43)}` }),
      await get(app, { authorization: token }),
      await get(app, { authorization: `Bearer ${token}` }, "dtr_other"),
      await get(await server(null), { authorization: `Bearer ${token}` }),
      await get(await server({ file: join(directory, "missing") }), {
        authorization: `Bearer ${token}`,
      }),
      // A file that is not the size the move recorded is not the archive.
      await get(await server({ sizeBytes: body.byteLength + 1 }), {
        authorization: `Bearer ${token}`,
      }),
    ];
    for (const response of refusals) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({
        error: { code: "not_found", message: "Not found.", retryable: false },
      });
      expect(response.headers["cache-control"]).toBe("no-store");
    }
  });
});
