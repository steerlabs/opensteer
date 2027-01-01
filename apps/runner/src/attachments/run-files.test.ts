import { createHostTransport } from "@opensteer/runner-client";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { runFileMaxBytes } from "@opensteer/protocol";
import { RunFiles, stagedFileName } from "./run-files.js";
import { NativeFsHelper } from "@opensteer/shared/files/native-fs-helper";
import { withTimeout } from "@opensteer/shared/withTimeout";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runner-run-files-")));
  roots.push(root);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const files = new RunFiles({
    dataDirectory: join(root, "private"),
    helperBinary: fileURLToPath(
      new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
    ),
    hostTransport: createHostTransport({
      mode: "development",
      hostOrigin: new URL("http://localhost"),
    }),
  });
  const controller = new AbortController();
  return {
    root,
    workspace,
    files,
    controller,
    access: {
      roots: [workspace, join(root, "private")],
      directory: join(root, "attachments"),
      signal: controller.signal,
    },
  };
}
it("copies from a descriptor confined to the current Workspace", async () => {
  const { workspace, root, files, access } = await fixture();
  await writeFile(join(workspace, "ok"), "inside");
  await writeFile(join(root, "outside"), "secret");
  await symlink(join(root, "outside"), join(workspace, "link"));
  await symlink(root, join(workspace, "parent"));
  await mkdir(join(workspace, "directory"));
  await mkdir(join(root, "private"));
  await writeFile(join(root, "private", "key"), "secret");
  for (const path of [
    "link",
    "parent/outside",
    "../outside",
    join(root, "outside"),
    "directory",
    join(root, "private", "key"),
  ])
    await expect(files.source(path, access)).rejects.toThrow();
  const source = await files.source("ok", access);
  const path = await files.install(source, access.directory, access.signal);
  expect(await readFile(path, "utf8")).toBe("inside");
  expect((await stat(path)).mode & 0o777).toBe(0o444);
  expect(await readdir(join(path, ".."))).toEqual(["ok"]);
});
it("publishes only complete, bounded bytes and removes partial copies", async () => {
  const { files, access } = await fixture();
  for (const size of [2, 5, runFileMaxBytes + 1]) {
    await expect(
      files.install(
        { name: "bad", size, body: Readable.from([Buffer.from("data")]) },
        access.directory,
        access.signal,
      ),
    ).rejects.toThrow();
  }
  expect(await readdir(access.directory)).toEqual([]);
});
it("cancel prevents publication", async () => {
  const { files, controller, access } = await fixture();
  async function* body() {
    yield Buffer.from("a");
    controller.abort();
    yield Buffer.from("b");
  }
  await expect(
    files.install({ name: "file", size: 2, body: body() }, access.directory, access.signal),
  ).rejects.toThrow();
  expect(await readdir(access.directory)).toEqual([]);
});

it("keeps exports unpublished until fsync and the full declared size arrive", async () => {
  const { files, access } = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  async function* body() {
    yield Buffer.from("a");
    entered();
    await waiting;
    yield Buffer.from("b");
  }
  const publishing = files.install(
    { name: "photo", size: 2, body: body() },
    access.directory,
    access.signal,
  );
  try {
    await withTimeout(started, 2_000, {
      timeoutError: () => new Error("The install never began writing"),
    });
    const [folder] = await readdir(access.directory);
    expect(await readdir(join(access.directory, folder!))).toEqual([".partial"]);
  } finally {
    release();
  }
  expect(await readFile(await publishing, "utf8")).toBe("ab");
});

const sentFiles = (
  paths: string[],
  files: object = { run: { runId: "run", bindingGeneration: 1 } },
) =>
  ({ arguments: { files: paths, text: "hi" }, files }) as unknown as Parameters<
    RunFiles["callPlugin"]
  >[0];

it("gives a plugin copies of a task's files by path, and takes the ones it hands over", async () => {
  const { files: base, root, workspace, access } = await fixture();
  const files = new RunFiles({
    ...base.options,
    port: { withRunFiles: async (_execution, _signal, work) => await work(access) },
  });
  const own = join(root, "plugin");
  const folders = { given: join(root, "given"), taken: own };
  await writeFile(join(workspace, "input.txt"), "send bytes");
  expect(
    await files.callPlugin(
      sentFiles(["input.txt", "input.txt"]),
      "send",
      folders,
      access.signal,
      async (args) => {
        expect(args.text).toBe("hi");
        const paths = args.files as string[];
        expect(paths.map((path) => relative(folders.given, path).split("/")[1])).toEqual([
          "input.txt",
          "input 2.txt",
        ]);
        expect((await stat(dirname(paths[0]!))).mode & 0o777).toBe(0o700);
        expect(await readFile(paths[0]!, "utf8")).toBe("send bytes");
        return { accepted: true };
      },
    ),
  ).toEqual({ accepted: true });
  expect(await readdir(folders.given)).toEqual([]);

  const handOver = async (file: string, sizeBytes = 5) =>
    (await files.callPlugin(sentFiles([]), "receive", folders, access.signal, async () => ({
      file,
      name: "photo.jpg",
      mediaType: "image/jpeg",
      sizeBytes,
    }))) as { path: string };
  await mkdir(join(own, "call"), { recursive: true });
  const photo = join(own, "call", "export");
  await writeFile(photo, "photo");
  const taken = await handOver(photo);
  expect(taken).toMatchObject({ mediaType: "image/jpeg", name: "photo.jpg", sizeBytes: 5 });
  expect(taken.path).toContain(join(access.directory, "exports"));
  expect(await readFile(taken.path, "utf8")).toBe("photo");
  // Handed over is handed over: nothing stays behind.
  expect(await readdir(own)).toEqual([]);

  // Only its own folder, whatever its answer points at, and never through a link.
  const outside = join(root, "outside");
  await writeFile(outside, "photo");
  await symlink(outside, join(own, "link"));
  await symlink(root, join(own, "parent"));
  await writeFile(join(own, "short"), "photo");
  for (const [file, size] of [
    [outside, 5],
    [join(own, "..", "outside"), 5],
    [join(own, "link"), 5],
    [join(own, "parent", "outside"), 5],
    ["export", 5],
    [own, 5],
    [join(own, "short"), 6],
  ] as const)
    await expect(handOver(file, size), file).rejects.toMatchObject({ code: "failed" });
  expect(await readFile(outside, "utf8")).toBe("photo");
  await expect(
    files.callPlugin(
      sentFiles([]),
      "receive",
      { ...folders, taken: null },
      access.signal,
      async () => ({}),
    ),
  ).rejects.toMatchObject({ code: "failed" });
});

it.each(["upload failure", "install failure", "replacement", "edit", "replacement during cleanup"])(
  "keeps the plugin export on %s",
  async (change) => {
    const { files: base, root, access } = await fixture();
    const files = new RunFiles({
      ...base.options,
      port: { withRunFiles: async (_execution, _signal, work) => await work(access) },
    });
    const folders = { given: join(root, "given"), taken: join(root, "plugin") };
    const file = join(folders.taken, "export");
    const remote = change === "upload failure";
    if (remote) vi.spyOn(files, "upload").mockRejectedValueOnce(new Error("offline"));
    else if (change === "replacement during cleanup") {
      const read = NativeFsHelper.prototype.filesReadRange;
      vi.spyOn(NativeFsHelper.prototype, "filesReadRange").mockImplementationOnce(async function (
        this: NativeFsHelper,
        ...args
      ) {
        const checked = await read.call(this, ...args);
        await rename(file, file + ".old");
        await writeFile(file, "later");
        return checked;
      });
    } else {
      const install = files.install.bind(files);
      vi.spyOn(files, "install").mockImplementationOnce(async (...args) => {
        if (change === "install failure") throw new Error("full");
        const path = await install(...args);
        if (change === "replacement") await rename(file, file + ".old");
        await writeFile(file, "later");
        return path;
      });
    }
    const result = files.callPlugin(
      sentFiles([], remote ? { transfers: [{}] } : undefined),
      "receive",
      folders,
      access.signal,
      async () => {
        await writeFile(file, "first");
        return { file, name: "photo.jpg", mediaType: "image/jpeg", sizeBytes: 5 };
      },
    );
    if (change.endsWith("failure")) {
      await expect(result).rejects.toMatchObject({ code: "failed" });
      expect(await readFile(file, "utf8")).toBe("first");
    } else {
      const taken = (await result) as { path: string };
      expect(await readFile(taken.path, "utf8")).toBe("first");
      expect(await readFile(file, "utf8")).toBe("later");
    }
  },
);

it("delivers each selected file even when their names coincide on the plugin's disk", async () => {
  const { files: base, root, workspace, access } = await fixture();
  const files = new RunFiles({
    ...base.options,
    port: { withRunFiles: async (_execution, _signal, work) => await work(access) },
  });
  const paths = ["one/Grüße 📷.jpg", "two/grüße 📷.jpg", "three/Gru\u0308ße 📷.jpg"];
  for (const path of paths) {
    await mkdir(join(workspace, dirname(path)));
    await writeFile(join(workspace, path), path);
  }
  const delivered = await files.callPlugin(
    sentFiles(paths),
    "send",
    { given: join(root, "given"), taken: null },
    access.signal,
    async (args) => Promise.all((args.files as string[]).map((path) => readFile(path, "utf8"))),
  );
  expect(delivered).toEqual(paths);
});

it("keeps an accepted send accepted when the Run ends while the plugin sends", async () => {
  const { files: base, root, workspace, access } = await fixture();
  let run = new AbortController();
  const files = new RunFiles({
    ...base.options,
    port: {
      withRunFiles: async (_execution, _signal, work) =>
        await work({ ...access, signal: run.signal }),
    },
  });
  const folders = { given: join(root, "given"), taken: null };
  await writeFile(join(workspace, "chart.png"), "png");
  const send = (outcome: () => Promise<{ accepted: true }>) =>
    files.callPlugin(
      sentFiles(["chart.png"]),
      "send",
      folders,
      new AbortController().signal,
      outcome,
    );
  await expect(
    send(async () => {
      run.abort();
      return { accepted: true };
    }),
  ).resolves.toEqual({ accepted: true });
  // What a failure after the plugin was asked did is not known; before, nothing.
  run = new AbortController();
  await expect(
    send(async () => {
      throw new Error("The session dropped.");
    }),
  ).rejects.toMatchObject({ code: "outcome-unknown" });
  run.abort();
  const never = vi.fn(async () => ({ accepted: true as const }));
  await expect(send(never)).rejects.toMatchObject({ code: "failed" });
  expect(never).not.toHaveBeenCalled();
  expect(await readdir(folders.given)).toEqual([]);
});

it("keeps a long file name under the helper's limit and the person's extension", () => {
  const long = `${"a".repeat(204)}.png`;
  const first = stagedFileName(long, []);
  expect(Buffer.byteLength(first)).toBeLessThanOrEqual(200);
  expect(first.endsWith(".png")).toBe(true);
  expect(stagedFileName("chart.png", ["chart.png"])).toBe("chart 2.png");
});

it("empties what a call that never finished left when the Runner starts", async () => {
  const { files } = await fixture();
  const given = join(files.options.dataDirectory, "private", "app-files");
  await mkdir(join(given, "old"), { recursive: true });
  await writeFile(join(given, "old", "photo"), "bytes");
  const { prepareIntegrationsModule } = await import("../computer-apps/prepare.js");
  const prepared = await prepareIntegrationsModule({
    dataDirectory: files.options.dataDirectory,
    platform: "linux",
  });
  await prepared?.close?.();
  await expect(stat(given)).rejects.toMatchObject({ code: "ENOENT" });
});
