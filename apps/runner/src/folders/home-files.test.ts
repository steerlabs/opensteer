import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { appMaxBytes, createId } from "@opensteer/core";
import {
  RunnerConnectionFenceSchema,
  encodeHomeFileExportBundle,
  homeFilesMaxBytes,
} from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  HomeFilesError,
  HomeFilesHandler,
  homeFileRootScope,
  type HomeFilesTransferClient,
} from "./home-files.js";

const execFileAsync = promisify(execFile);
const helperBinary = fileURLToPath(
  new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
);

const fence = RunnerConnectionFenceSchema.parse({
  bootId: `rbt_${randomUUID()}`,
  connectionGeneration: 1,
  connectionId: `rcn_${randomUUID()}`,
  connectionLeaseId: `rls_${randomUUID()}`,
  runnerId: createId("runner"),
});

function memoryTransfers(): {
  readonly client: HomeFilesTransferClient;
  readonly uploaded: Map<string, { readonly name: string; readonly bytes: Buffer }>;
  readonly downloads: Map<string, Buffer>;
} {
  const uploaded = new Map<string, { readonly name: string; readonly bytes: Buffer }>();
  const downloads = new Map<string, Buffer>();
  return {
    uploaded,
    downloads,
    client: {
      async upload(transfer, file, signal) {
        const chunks: Buffer[] = [];
        for await (const chunk of file.body) {
          signal.throwIfAborted();
          chunks.push(Buffer.from(chunk));
        }
        uploaded.set(transfer.id, { name: file.name, bytes: Buffer.concat(chunks) });
      },
      async download(transfer, maxBytes, signal) {
        signal.throwIfAborted();
        const bytes = downloads.get(transfer.id);
        if (!bytes) throw new HomeFilesError("unavailable", "Transfer missing");
        if (bytes.byteLength > maxBytes) throw new HomeFilesError("file_too_large", "Too large");
        return bytes;
      },
    },
  };
}

/** The real helper, run through a script that counts its starts and first does what `before` says. */
async function countedHelper(root: string, before = "") {
  const binary = join(root, "counted-helper");
  const log = join(root, "starts");
  await writeFile(log, "");
  await writeFile(binary, `#!/bin/sh\necho >> "${log}"\n${before}\nexec "${helperBinary}"\n`, {
    mode: 0o700,
  });
  const starts = async () => (await readFile(log, "utf8")).length;
  return { binary, starts };
}

// The native helper's tests hold it to the same values, recorded from a released Runner: a cursor or
// revision that names a root must outlive an update, and a rollback.
it("names a root and its folder as it always has", async () => {
  const rows = JSON.parse(
    await readFile(
      new URL("../../native-fs-helper/testdata/root-scopes.json", import.meta.url),
      "utf8",
    ),
  ) as {
    readonly name: string;
    readonly root: string;
    readonly identity: Parameters<typeof homeFileRootScope>[1];
    readonly scope: string;
  }[];
  expect(rows.length).toBeGreaterThan(0);
  for (const { name, root, identity, scope } of rows)
    expect([name, homeFileRootScope(root, identity)]).toEqual([name, scope]);
});

describe("HomeFilesHandler", () => {
  it.skipIf(process.platform === "win32")(
    "agrees with the helper on the scope of a folder with any name",
    async () => {
      const home = join(
        await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-name-"))),
        'a "b" \\c\\u2028 \u0001\n<d>&e\u2028f \u{1F680} Schl\u00fcssel',
      );
      await mkdir(home);
      const handler = new HomeFilesHandler({
        agentHomePath: home,
        dataDirectory: home,
        helperBinary,
      });
      const signal = AbortSignal.timeout(15_000);
      const list = {
        ...fence,
        type: "host.home-files.list" as const,
        requestId: randomUUID(),
        limit: 5,
        offset: 0,
        pathSegmentsBase64: [],
      };
      try {
        const first = await handler.handle(list, signal);
        if (first.kind !== "list") throw new Error("expected list");
        await expect(
          handler.handle({ ...list, expectedRootScope: first.rootScope }, signal),
        ).resolves.toMatchObject({ rootScope: first.rootScope });
      } finally {
        await rm(join(home, ".."), { force: true, recursive: true });
      }
    },
  );

  it("starts the helper once for each file operation", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-starts-")));
    const home = join(root, "home");
    await mkdir(home);
    await writeFile(join(home, "note.txt"), "hello");
    const { binary, starts } = await countedHelper(root);
    const handler = new HomeFilesHandler({
      agentHomePath: home,
      dataDirectory: root,
      helperBinary: binary,
      transfers: memoryTransfers().client,
    });
    const signal = AbortSignal.timeout(15_000);
    const pathSegmentsBase64 = [Buffer.from("note.txt").toString("base64url")];
    const base = () => ({ ...fence, requestId: randomUUID() });
    try {
      const listed = await handler.handle(
        { ...base(), type: "host.home-files.list", limit: 5, offset: 0, pathSegmentsBase64: [] },
        signal,
      );
      if (listed.kind !== "list") throw new Error("expected list");
      expect(await starts()).toBe(1);
      const expectedRootScope = listed.rootScope;
      const range = { expectedRootScope, maxBytes: 5, offset: 0, pathSegmentsBase64 };
      await handler.handle({ ...base(), ...range, type: "host.home-files.read" }, signal);
      expect(await starts()).toBe(2);
      await handler.handle(
        { ...base(), type: "host.home-files.resolve", path: "note.txt", allowRelative: true },
        signal,
      );
      expect(await starts()).toBe(3);
      await handler.handle(
        {
          ...base(),
          expectedRootScope,
          pathSegmentsBase64,
          transfer: { id: randomUUID(), token: "t".repeat(43) },
          type: "host.home-files.download",
        },
        signal,
      );
      expect(await starts()).toBe(4);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it.each(
    (["list", "read", "download"] as const).flatMap((operation) =>
      ["the same name", "nothing"].map((holds) => [operation, holds] as const),
    ),
  )(
    "refuses to %s in a folder that is in the root's place only while the helper opens it (it holds %s)",
    async (operation, holds) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-swap-")));
      const [home, mine, theirs, swap] = ["home", "mine", "theirs", "swap"].map((name) =>
        join(root, name),
      ) as [string, string, string, string];
      const back = join(root, "back");
      await mkdir(join(home, "folder"), { recursive: true });
      await writeFile(join(home, "folder", "note.txt"), "mine");
      await mkdir(theirs);
      if (holds === "the same name") {
        await mkdir(join(theirs, "folder"));
        await writeFile(join(theirs, "folder", "note.txt"), "theirs");
      }
      // Any later look at the path finds the right folder again.
      const { binary, starts } = await countedHelper(
        root,
        `if [ -e "${swap}" ]; then /bin/mv "${swap}" "${back}"; /bin/mv "${home}" "${mine}"; /bin/mv "${theirs}" "${home}"
elif [ -e "${back}" ]; then /bin/rm "${back}"; /bin/mv "${home}" "${theirs}"; /bin/mv "${mine}" "${home}"; fi`,
      );
      const transfers = memoryTransfers();
      const handler = new HomeFilesHandler({
        agentHomePath: home,
        dataDirectory: root,
        helperBinary: binary,
        transfers: transfers.client,
      });
      const signal = AbortSignal.timeout(15_000);
      const folder = [Buffer.from("folder").toString("base64url")];
      const file = [...folder, Buffer.from("note.txt").toString("base64url")];
      const base = { ...fence, requestId: randomUUID() };
      const requests = {
        list: {
          ...base,
          type: "host.home-files.list",
          limit: 5,
          offset: 0,
          pathSegmentsBase64: folder,
        },
        read: {
          ...base,
          type: "host.home-files.read",
          maxBytes: 9,
          offset: 0,
          pathSegmentsBase64: file,
        },
        download: {
          ...base,
          type: "host.home-files.download",
          pathSegmentsBase64: file,
          transfer: { id: randomUUID(), token: "t".repeat(43) },
        },
      } as const;
      try {
        const first = await handler.handle(requests.list, signal);
        if (first.kind !== "list") throw new Error("expected list");
        await writeFile(swap, "");
        await expect(
          handler.handle({ ...requests[operation], expectedRootScope: first.rootScope }, signal),
        ).rejects.toMatchObject({ code: "revision_mismatch" });
        expect(await starts()).toBe(2);
        expect(transfers.uploaded.size).toBe(0);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    },
  );

  it("reopens a task folder on its computer without creating directories or following an escape", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runner-task-files-")));
    const home = join(root, "home"),
      project = join(root, "project");
    const handler = new HomeFilesHandler({ dataDirectory: root, helperBinary });
    const signal = new AbortController().signal;
    const resolve = (folder: string, workspace: "home" | "away" = "home", path = "data.txt") =>
      handler.handle(
        {
          ...fence,
          type: "host.home-files.resolve",
          requestId: randomUUID(),
          path,
          allowRelative: true,
          root: { kind: "task", workspace, folder },
        },
        signal,
      );
    try {
      await mkdir(home);
      await mkdir(project);
      await handler.initializeAgentHome(home, signal);
      await writeFile(join(project, "data.txt"), "project");
      await symlink(project, join(home, "escape"), "junction");
      await expect(resolve("escape")).rejects.toThrow();
      await expect(resolve("missing")).rejects.toThrow();
      await expect(realpath(join(home, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(resolve(project)).resolves.toMatchObject({
        kind: "resolve",
        metadata: { sizeBytes: 7 },
      });
      await expect(resolve(project, "away")).resolves.toMatchObject({ kind: "resolve" });
      const alias = join(root, "alias");
      await symlink(project, alias, "junction");
      for (const workspace of ["home", "away"] as const) {
        const fromAlias = await resolve(alias, workspace, join(alias, "data.txt"));
        expect(fromAlias).toEqual(await resolve(alias, workspace, join(project, "data.txt")));
        await expect(
          resolve(alias, workspace, join(root, "alias-other", "data.txt")),
        ).rejects.toThrow();
      }
      await expect(resolve("project", "away")).rejects.toThrow();
      await expect(resolve(project, "away", "//example.test/doc.txt")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("refuses replaced roots and enforces content and app HTML byte caps before upload", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-bounds-")));
    const home = join(root, "home");
    const html = join(home, "index.html");
    await mkdir(home);
    const transfers = memoryTransfers();
    const handler = new HomeFilesHandler({
      dataDirectory: root,
      helperBinary,
      transfers: transfers.client,
    });
    const signal = new AbortController().signal;
    try {
      const identity = await handler.initializeAgentHome(home, signal);
      await writeFile(html, "");
      const request = {
        ...fence,
        pathSegmentsBase64: [Buffer.from("index.html").toString("base64url")],
        requestId: randomUUID(),
        transfer: { id: randomUUID(), token: "t".repeat(43) },
        type: "host.home-files.download" as const,
      };
      await truncate(html, appMaxBytes + 1);
      await expect(
        handler.handle({ ...request, purpose: "app-html" }, signal),
      ).rejects.toMatchObject({ code: "file_too_large", sizeBytes: appMaxBytes + 1 });
      await truncate(html, homeFilesMaxBytes + 1);
      await expect(handler.handle(request, signal)).rejects.toMatchObject({
        code: "file_too_large",
        sizeBytes: homeFilesMaxBytes + 1,
      });
      expect(transfers.uploaded.size).toBe(0);
      await rename(home, join(root, "original"));
      await mkdir(home);
      await expect(
        handler.handle(
          {
            ...fence,
            expectedRootScope: homeFileRootScope(home, identity),
            limit: 5,
            offset: 0,
            pathSegmentsBase64: [],
            requestId: randomUUID(),
            type: "host.home-files.list",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "revision_mismatch" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("takes a file in pieces, goes on after a break and never replaces another file", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "brought-files-")));
    const agentHome = join(base, "home");
    await mkdir(join(agentHome, "project"), { recursive: true });
    const { client, downloads } = memoryTransfers();
    const make = () =>
      new HomeFilesHandler({
        agentHomePath: agentHome,
        dataDirectory: join(base, "runner"),
        helperBinary,
        transfers: client,
      });
    const file = Buffer.from("0123456789abcdef");
    const uploadId = randomUUID();
    const piece = async (offset: number, end: number, options: object = {}, handler = make()) => {
      const transfer = { id: randomUUID(), token: "t".repeat(32) };
      downloads.set(transfer.id, file.subarray(offset, end));
      return handler.handle(
        {
          ...fence,
          name: "film.mov",
          offset,
          requestId: randomUUID(),
          root: { kind: "task", workspace: "home", folder: "project" },
          sizeBytes: file.byteLength,
          type: "host.home-files.put",
          uploadId,
          ...(end > offset ? { transfer } : {}),
          ...options,
        },
        new AbortController().signal,
      );
    };
    const uploads = join(agentHome, "project/Uploads");
    try {
      expect(await piece(0, 0)).toEqual({ kind: "put", path: null, received: 0 });
      expect(await piece(0, 6)).toEqual({ kind: "put", path: null, received: 6 });
      // The same piece again, its answer lost, and one from further on: neither is taken.
      expect(await piece(0, 6)).toMatchObject({ received: 6 });
      expect(await piece(9, 12)).toMatchObject({ received: 6 });
      // A Runner started since goes on where the file ends; two at once take turns.
      const handler = make();
      const twice = [piece(6, 11, {}, handler), piece(6, 11, {}, handler)];
      expect(await Promise.all(twice)).toMatchObject([{ received: 11 }, { received: 11 }]);
      await expect(piece(11, 16, { sizeBytes: 12 })).rejects.toMatchObject({ code: "bad_request" });
      await expect(readdir(uploads)).rejects.toThrow();
      const whole = { kind: "put", path: "Uploads/film.mov", received: 16 };
      expect(await piece(11, 16)).toEqual(whole);
      expect(await piece(11, 16)).toEqual(whole);
      expect(await readFile(join(uploads, "film.mov"))).toEqual(file);
      expect(await piece(0, 16, { uploadId: randomUUID() })).toMatchObject({
        path: "Uploads/film 2.mov",
      });
      expect((await readdir(uploads)).toSorted()).toEqual(["film 2.mov", "film.mov"]);
      // Brought again after it was moved away or changed, it is not said to be there: it comes again.
      await rm(join(uploads, "film.mov"));
      expect(await piece(0, 0)).toEqual({ kind: "put", path: null, received: 0 });
      expect(await piece(0, 16)).toEqual(whole);
      await writeFile(join(uploads, "film.mov"), "0123456789ABCDEF");
      const later = Date.now() / 1_000 + 5;
      await utimes(join(uploads, "film.mov"), later, later);
      expect(await piece(0, 0)).toMatchObject({ path: null, received: 0 });
      expect(await piece(0, 6)).toMatchObject({ received: 6 });
      await expect(piece(0, 0, { sizeBytes: 5 })).rejects.toMatchObject({ code: "bad_request" });
      // A link where the folder belongs leads nowhere.
      await rm(uploads, { recursive: true });
      await mkdir(join(base, "elsewhere"));
      await symlink(join(base, "elsewhere"), uploads);
      await expect(piece(0, 16, { uploadId: randomUUID() })).rejects.toBeInstanceOf(HomeFilesError);
      expect(await readdir(join(base, "elsewhere"))).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("makes a task's folder in Agent home for a file brought to it, and only for that", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "brought-new-folder-")));
    const agentHome = join(base, "home");
    await mkdir(agentHome);
    await mkdir(join(base, "elsewhere"));
    await symlink(join(base, "elsewhere"), join(agentHome, "linked"));
    const handler = new HomeFilesHandler({
      agentHomePath: agentHome,
      dataDirectory: join(base, "runner"),
      helperBinary,
      transfers: { ...memoryTransfers().client, download: async () => Buffer.from("whole") },
    });
    const ask = (folder: string, request: object) =>
      handler.handle(
        {
          ...fence,
          requestId: randomUUID(),
          root: { kind: "task", workspace: "home", folder },
          ...request,
        } as never,
        new AbortController().signal,
      );
    const put = (folder: string) =>
      ask(folder, {
        type: "host.home-files.put",
        name: "film.mov",
        offset: 0,
        sizeBytes: 5,
        transfer: { id: randomUUID(), token: "t".repeat(32) },
        uploadId: randomUUID(),
      });
    try {
      for (const read of [
        { type: "host.home-files.search", query: "film" },
        { type: "host.home-files.list", limit: 5, offset: 0, pathSegmentsBase64: [] },
      ])
        await expect(ask("manager", read)).rejects.toBeInstanceOf(HomeFilesError);
      expect(await readdir(agentHome)).toEqual(["linked"]);
      expect(await put("manager")).toMatchObject({ path: "Uploads/film.mov", received: 5 });
      expect(await readFile(join(agentHome, "manager/Uploads/film.mov"), "utf8")).toBe("whole");
      // Never outside Agent home: through a link, or in a folder named by its whole path.
      for (const outside of ["linked/new", join(base, "missing")])
        await expect(put(outside)).rejects.toBeInstanceOf(HomeFilesError);
      expect(await readdir(join(base, "elsewhere"))).toEqual([]);
      expect(await readdir(base)).not.toContain("missing");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("says that the disk is full, and goes on once there is room", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "brought-full-")));
    let full = true;
    const handler = new HomeFilesHandler({
      agentHomePath: base,
      dataDirectory: join(base, "runner"),
      helperBinary,
      transfers: {
        ...memoryTransfers().client,
        download: async () => {
          if (full) throw Object.assign(new Error("write"), { code: "ENOSPC" });
          return Buffer.from("whole");
        },
      },
    });
    const uploadId = randomUUID();
    const put = () =>
      handler.handle(
        {
          ...fence,
          name: "a.bin",
          offset: 0,
          requestId: randomUUID(),
          sizeBytes: 5,
          transfer: { id: randomUUID(), token: "t".repeat(32) },
          type: "host.home-files.put",
          uploadId,
        },
        new AbortController().signal,
      );
    try {
      await expect(put()).rejects.toMatchObject({ code: "disk_full" });
      full = false;
      expect(await put()).toMatchObject({ path: "Uploads/a.bin", received: 5 });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("lists, reads, resolves, downloads and writes rooted files with no-follow guarantees", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-")));
    const homeDir = join(root, "user-home");
    const agentHome = join(homeDir, "Opensteer");
    const dataDirectory = join(root, "runner-data");
    await mkdir(agentHome, { recursive: true });
    await mkdir(join(dataDirectory, "images"), { recursive: true });
    const transfers = memoryTransfers();
    const handler = new HomeFilesHandler({
      agentHomePath: agentHome,
      dataDirectory,
      helperBinary,
      homeDirectory: homeDir,
      transfers: transfers.client,
    });
    const signal = AbortSignal.timeout(15_000);
    try {
      await writeFile(join(agentHome, "note.txt"), "hello world");
      const listed = await handler.handle(
        {
          ...fence,
          limit: 50,
          offset: 0,
          pathSegmentsBase64: [],
          requestId: randomUUID(),
          type: "host.home-files.list",
        },
        signal,
      );
      expect(listed.kind).toBe("list");
      if (listed.kind !== "list") throw new Error("expected list");
      expect(listed.listing.entries).toMatchObject([{ displayName: "note.txt", kind: "file" }]);

      // Resolve absolute, relative, tilde (using Runner's homeDir), and file:// URL.
      const resolvedAbs = await handler.handle(
        {
          ...fence,
          path: join(agentHome, "note.txt"),
          requestId: randomUUID(),
          type: "host.home-files.resolve",
        },
        signal,
      );
      if (resolvedAbs.kind !== "resolve") throw new Error("expected resolve");
      expect(resolvedAbs.name).toBe("note.txt");
      expect(resolvedAbs.metadata.sizeBytes).toBe(11);

      for (const candidate of [
        "note.txt",
        "./note.txt",
        "~/Opensteer/note.txt",
        pathToFileURL(join(agentHome, "note.txt")).href,
      ]) {
        const resolved = await handler.handle(
          {
            ...fence,
            allowRelative: true,
            allowTilde: true,
            path: candidate,
            requestId: randomUUID(),
            type: "host.home-files.resolve",
          },
          signal,
        );
        expect(resolved).toMatchObject({
          key: resolvedAbs.key,
          kind: "resolve",
          name: "note.txt",
          rootScope: resolvedAbs.rootScope,
        });
      }

      // Strict resolve rejects relative and tilde paths.
      await expect(
        handler.handle(
          {
            ...fence,
            path: "~/Opensteer/note.txt",
            requestId: randomUUID(),
            type: "host.home-files.resolve",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "not_found" });

      // Inline read with revision check.
      const read = await handler.handle(
        {
          ...fence,
          expectedFileRevision: resolvedAbs.metadata.revision,
          expectedRootScope: resolvedAbs.rootScope,
          maxBytes: 5,
          offset: 0,
          pathSegmentsBase64: [Buffer.from("note.txt").toString("base64url")],
          requestId: randomUUID(),
          type: "host.home-files.read",
        },
        signal,
      );
      if (read.kind !== "read") throw new Error("expected read");
      expect(Buffer.from(read.contentBase64, "base64").toString("utf8")).toBe("hello");
      expect(read.eof).toBe(false);

      // Download via transfer.
      const downloadTransfer = { id: randomUUID(), token: "t".repeat(43) };
      const downloaded = await handler.handle(
        {
          ...fence,
          expectedFileRevision: resolvedAbs.metadata.revision,
          expectedRootScope: resolvedAbs.rootScope,
          maxBytes: 1024,
          pathSegmentsBase64: [Buffer.from("note.txt").toString("base64url")],
          requestId: randomUUID(),
          transfer: downloadTransfer,
          type: "host.home-files.download",
        },
        signal,
      );
      expect(downloaded).toMatchObject({ kind: "download", length: 11 });
      expect(transfers.uploaded.get(downloadTransfer.id)?.bytes.toString("utf8")).toBe(
        "hello world",
      );

      // Oversize download reports file_too_large with exact sizeBytes.
      await expect(
        handler.handle(
          {
            ...fence,
            maxBytes: 4,
            pathSegmentsBase64: [Buffer.from("note.txt").toString("base64url")],
            requestId: randomUUID(),
            transfer: { id: randomUUID(), token: "t".repeat(43) },
            type: "host.home-files.download",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "file_too_large", sizeBytes: 11 });

      // Export write via transfer creates directories and files; refuses overwriting existing folder.
      const bundleTransfer = { id: randomUUID(), token: "w".repeat(43) };
      const bundle = encodeHomeFileExportBundle({
        directory: "exported-plugin",
        files: [
          { bytes: Buffer.from("export const ok = true;\n"), path: "index.ts" },
          { bytes: Buffer.from([1, 2, 3]), path: "nested/data.bin" },
        ],
      });
      transfers.downloads.set(bundleTransfer.id, Buffer.from(bundle));
      const written = await handler.handle(
        {
          ...fence,
          directory: "exported-plugin",
          maxBytes: 24 * 1_024 * 1_024,
          requestId: randomUUID(),
          transfer: bundleTransfer,
          type: "host.home-files.write",
        },
        signal,
      );
      expect(written).toMatchObject({ filesWritten: 2, kind: "write" });
      expect(await readFile(join(agentHome, "exported-plugin/index.ts"), "utf8")).toBe(
        "export const ok = true;\n",
      );
      expect([...(await readFile(join(agentHome, "exported-plugin/nested/data.bin")))]).toEqual([
        1, 2, 3,
      ]);

      await expect(
        handler.handle(
          {
            ...fence,
            directory: "exported-plugin",
            maxBytes: 24 * 1_024 * 1_024,
            requestId: randomUUID(),
            transfer: bundleTransfer,
            type: "host.home-files.write",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses symlinks, FIFOs, outside-root paths, root replacement and invalid output-image names", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "runner-home-files-sec-")));
    const agentHome = join(root, "home");
    const outside = join(root, "outside");
    const dataDirectory = join(root, "runner-data");
    await mkdir(agentHome, { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(join(dataDirectory, "images"), { recursive: true });
    const handler = new HomeFilesHandler({
      agentHomePath: agentHome,
      dataDirectory,
      helperBinary,
    });
    const signal = AbortSignal.timeout(15_000);
    try {
      await writeFile(join(agentHome, "inside.txt"), "before");
      await writeFile(join(outside, "secret.txt"), "nope");
      await symlink(join(agentHome, "inside.txt"), join(agentHome, "link.txt"));
      await execFileAsync("mkfifo", [join(agentHome, "pipe")]);

      for (const badPath of [
        join(outside, "secret.txt"),
        `${agentHome}/../outside/secret.txt`,
        join(agentHome, "link.txt"),
        join(agentHome, "pipe"),
        "//server/share/file",
      ]) {
        await expect(
          handler.handle(
            {
              ...fence,
              path: badPath,
              requestId: randomUUID(),
              type: "host.home-files.resolve",
            },
            signal,
          ),
        ).rejects.toBeInstanceOf(HomeFilesError);
      }

      const initial = await handler.handle(
        {
          ...fence,
          path: join(agentHome, "inside.txt"),
          requestId: randomUUID(),
          type: "host.home-files.resolve",
        },
        signal,
      );
      if (initial.kind !== "resolve") throw new Error("expected resolve");

      // Replace root directory -> expectedRootScope fails.
      await rename(agentHome, join(root, "old-home"));
      await mkdir(agentHome);
      await writeFile(join(agentHome, "inside.txt"), "before");
      await expect(
        handler.handle(
          {
            ...fence,
            expectedFileRevision: initial.metadata.revision,
            expectedRootScope: initial.rootScope,
            maxBytes: 10,
            offset: 0,
            pathSegmentsBase64: [Buffer.from("inside.txt").toString("base64url")],
            requestId: randomUUID(),
            type: "host.home-files.read",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "revision_mismatch" });

      // Output-images root accepts exact <sha256>.<ext> and rejects arbitrary paths.
      const imgBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const imgName = `${createHash("sha256").update(imgBytes).digest("hex")}.png`;
      await writeFile(join(dataDirectory, "images", imgName), imgBytes);
      const readImage = await handler.handle(
        {
          ...fence,
          maxBytes: 64,
          offset: 0,
          pathSegmentsBase64: [Buffer.from(imgName).toString("base64url")],
          requestId: randomUUID(),
          root: "output-images",
          type: "host.home-files.read",
        },
        signal,
      );
      expect(readImage).toMatchObject({ bytesRead: imgBytes.length, kind: "read" });

      await expect(
        handler.handle(
          {
            ...fence,
            maxBytes: 64,
            offset: 0,
            pathSegmentsBase64: [Buffer.from("not-a-hash.png").toString("base64url")],
            requestId: randomUUID(),
            root: "output-images",
            type: "host.home-files.read",
          },
          signal,
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
