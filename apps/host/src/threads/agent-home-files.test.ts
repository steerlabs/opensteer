import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createId, OpensteerError } from "@opensteer/core";
import { agentInstructionsMaxBytes } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { withFolderPluginPackage } from "../plugins/folder-plugin-package.js";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { AgentHomeFiles, agentInstructionsUnusable } from "./agent-home-files.js";
import { createInProcessHomeFilesTransport } from "./home-files.test-support.js";

it("lists, previews and downloads Agent home through the hosting Runner", async () => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "host-agent-home-files-")));
  const files = makeFiles(path);
  try {
    await writeFile(join(path, "note.txt"), "Folder content");
    const page = await files.list({ parentKey: "", limit: 20 });
    expect(page.entries).toMatchObject([{ name: "note.txt", kind: "file" }]);
    const key = page.entries[0]!.key;
    expect((await files.preview(key)).bytes.toString()).toBe("Folder content");
    expect(await (await files.download(key)).text()).toBe("Folder content");
  } finally {
    files.close();
    await rm(path, { recursive: true, force: true });
  }
});

it("rejects a same-size replacement between listing and staging", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "host-listed-files-")));
  const files = makeFiles(home);
  const packageDir = join(home, "plugin");
  const file = join(packageDir, "index.js");
  const install = vi.fn();
  try {
    await mkdir(packageDir);
    await writeFile(file, "first");
    await expect(
      withFolderPluginPackage({
        directory: "plugin",
        files: {
          list: async (input) => {
            const page = await files.list(input);
            await rename(file, join(packageDir, "old.js"));
            await writeFile(file, "other");
            return page;
          },
          download: files.download.bind(files),
        },
        install,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "revision-mismatch" });
    expect(install).not.toHaveBeenCalled();
  } finally {
    files.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("accepts a new root without rebind and refuses the old listing revision", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-root-reconnect-")));
  const home = join(root, "home");
  await mkdir(home);
  const files = makeFiles(home);
  try {
    await writeFile(join(home, "note.txt"), "first");
    const original = (await files.list({ parentKey: "", limit: 1 })).entries[0]!;
    expect(original.revision).toBeDefined();
    await rename(home, join(root, "previous"));
    await mkdir(home);
    await writeFile(join(home, "note.txt"), "other");
    const fresh = (await files.list({ parentKey: "", limit: 1 })).entries[0]!;
    expect(fresh.revision?.split(".")[0]).not.toBe(original.revision?.split(".")[0]);
    await expect(
      files.download(original.key, undefined, undefined, original.revision),
    ).rejects.toMatchObject({ code: "conflict", reason: "revision-mismatch" });
    expect(
      await (await files.download(fresh.key, undefined, undefined, fresh.revision)).text(),
    ).toBe("other");
  } finally {
    files.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("confines absolute paths and refuses symlinks and non-regular nodes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-home-authority-")));
  const home = join(root, "home");
  await mkdir(home);
  const files = makeFiles(home);
  try {
    await writeFile(join(home, "inside.txt"), "inside");
    const f = await files.resolveAbsolutePath(join(home, "inside.txt"));
    expect(
      (await files.read(f.key, { maxBytes: 3, expectedRevision: f.revision })).bytes.toString(),
    ).toBe("ins");
    expect(
      (
        await files.readContent(f.key, { maxBytes: 6, expectedRevision: f.revision })
      ).bytes.toString(),
    ).toBe("inside");
    await mkdir(join(root, "home-sibling"));
    await writeFile(join(root, "home-sibling/secret"), "outside");
    await mkdir(join(home, "dir"));
    await writeFile(join(home, "dir/note"), "nested");
    await symlink(join(home, "inside.txt"), join(home, "final"));
    await symlink(join(home, "dir"), join(home, "intermediate"));
    await execFileAsync("mkfifo", [join(home, "pipe")]);
    for (const p of [
      join(root, "home-sibling/secret"),
      `${home}/../home-sibling/secret`,
      `${home}/dir/../inside.txt`,
      `${home}/final`,
      `${home}/intermediate/note`,
      `${home}/pipe`,
      `${home}/dir`,
      `${home}/missing`,
      `${home}/bad\0name`,
      "//server/file",
      "/\\server/file",
    ])
      await expect(files.resolveAbsolutePath(p)).rejects.toThrow();
    for (const key of [
      Buffer.from("../inside.txt").toString("base64url"),
      Buffer.from("dir\0..\0inside.txt").toString("base64url"),
    ])
      await expect(files.read(key, { maxBytes: 10 })).rejects.toThrow();
  } finally {
    files.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("binds both root and file identity across replacement and in-place edits", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "host-home-revisions-")));
  const home = join(root, "home");
  await mkdir(home);
  const files = makeFiles(home);
  try {
    const p = join(home, "file");
    await writeFile(p, "before");
    const f = await files.resolveAbsolutePath(p);
    await rename(p, join(home, "old"));
    await writeFile(p, "before");
    await expect(
      files.read(f.key, { maxBytes: 10, expectedRevision: f.revision }),
    ).rejects.toThrow();
    const replaced = await files.resolveAbsolutePath(p);
    await writeFile(p, "after!");
    await expect(
      files.readContent(replaced.key, { maxBytes: 10, expectedRevision: replaced.revision }),
    ).rejects.toThrow();
    const current = await files.resolveAbsolutePath(p);
    await rename(home, join(root, "old-home"));
    await mkdir(home);
    await writeFile(p, "after!");
    await expect(
      files.readContent(current.key, { maxBytes: 10, expectedRevision: current.revision }),
    ).rejects.toThrow();
  } finally {
    files.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces preview and content caps and propagates cancellation", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "host-home-caps-")));
  const files = makeFiles(home);
  try {
    const p = join(home, "large");
    await writeFile(p, Buffer.alloc(512 * 1024 + 1, 97));
    const f = await files.resolveAbsolutePath(p);
    const preview = await files.read(f.key, { maxBytes: 512 * 1024, expectedRevision: f.revision });
    expect(preview.bytes.length).toBe(512 * 1024);
    expect(preview.eof).toBe(false);
    await expect(
      files.readContent(f.key, { maxBytes: 100, expectedRevision: f.revision }),
    ).rejects.toMatchObject({
      reason: "file-too-large",
      details: { sizeBytes: 512 * 1024 + 1, maxBytes: 100 },
    });
    const abort = new AbortController();
    abort.abort(new Error("test canceled"));
    await expect(files.read(f.key, { maxBytes: 1 }, abort.signal)).rejects.toThrow("test canceled");
    await expect(
      files.readContent(f.key, { maxBytes: 1, expectedRevision: f.revision }, abort.signal),
    ).rejects.toThrow("test canceled");
    files.close();
    await expect(files.read(f.key, { maxBytes: 1 })).rejects.toThrow();
  } finally {
    files.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("fails clearly when the hosting Runner is offline, lacks capability, or cancels a transfer", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "host-home-proxy-errors-")));
  const runnerId = createId("runner");
  let online = false;
  let supported = true;
  const { transport } = createInProcessHomeFilesTransport({
    agentHomePath: home,
    online: () => online,
    runnerId,
    supported: () => supported,
  });
  const files = new AgentHomeFiles({
    agentHome: async () => ({ computerId: runnerId, path: home }),
    transport,
  });
  try {
    await writeFile(join(home, "hello.txt"), "hello");
    await expect(files.list({ parentKey: "", limit: 10 })).rejects.toMatchObject({
      code: "runner_offline",
    });

    online = true;
    supported = false;
    await expect(files.list({ parentKey: "", limit: 10 })).rejects.toMatchObject({
      code: "conflict",
      reason: "unsupported-runner",
    });

    supported = true;
    await files.writeDirectory({
      directory: "exported-draft",
      files: [{ bytes: Buffer.from("export const a = 1;"), path: "index.ts" }],
    });
    expect(await readFile(join(home, "exported-draft/index.ts"), "utf8")).toBe(
      "export const a = 1;",
    );
    await expect(
      files.writeDirectory({
        directory: "exported-draft",
        files: [{ bytes: Buffer.from("export const a = 2;"), path: "index.ts" }],
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Cancelled in-flight transfer rejects cleanly without hanging.
    const relay = new RunFileRelay();
    const started = Promise.withResolvers<void>();
    const stalledFiles = new AgentHomeFiles({
      agentHome: async () => ({ computerId: runnerId, path: home }),
      transport: {
        relay,
        requestHomeFile: (_runnerId, _request, signal) =>
          new Promise((_resolve, reject) => {
            started.resolve();
            if (signal.aborted) {
              reject(signal.reason ?? new Error("transfer aborted"));
              return;
            }
            signal.addEventListener(
              "abort",
              () => reject(signal.reason ?? new Error("transfer aborted")),
              { once: true },
            );
          }),
      },
    });
    const controller = new AbortController();
    const pending = stalledFiles.download(
      Buffer.from("hello.txt").toString("base64url"),
      controller.signal,
    );
    await started.promise;
    controller.abort(new Error("user cancelled"));
    await expect(pending).rejects.toThrow("user cancelled");
    stalledFiles.close();
  } finally {
    files.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("reads AGENTS.md live with the Runner's own limits for a Run away from the Home", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "host-agent-instructions-")));
  const runnerId = createId("runner");
  let online = true;
  const { transport } = createInProcessHomeFilesTransport({
    agentHomePath: home,
    online: () => online,
    runnerId,
  });
  // Read by the computer named, not by a settings lookup.
  const agentHome = vi.fn(async () => ({ computerId: runnerId, path: home }));
  const files = new AgentHomeFiles({ agentHome, transport });
  const signal = () => AbortSignal.timeout(10_000);
  try {
    await expect(files.instructions(runnerId, signal())).resolves.toBeNull();
    await writeFile(join(home, "AGENTS.md"), "First version");
    await expect(files.instructions(runnerId, signal())).resolves.toBe("First version");
    await writeFile(join(home, "AGENTS.md"), "Second version ✓");
    await expect(files.instructions(runnerId, signal())).resolves.toBe("Second version ✓");
    await writeFile(join(home, "AGENTS.md"), "x".repeat(agentInstructionsMaxBytes));
    await expect(files.instructions(runnerId, signal())).resolves.toHaveLength(
      agentInstructionsMaxBytes,
    );
    // A migrated home's symlink inside Agent home is read, as a Run on the Home reads it.
    await mkdir(join(home, "Workspaces", "main"), { recursive: true });
    await writeFile(join(home, "Workspaces", "main", "AGENTS.md"), "Migrated ✓");
    await rm(join(home, "AGENTS.md"));
    await symlink("Workspaces/main/AGENTS.md", join(home, "AGENTS.md"));
    await expect(files.instructions(runnerId, signal())).resolves.toBe("Migrated ✓");
    // Every file a Run on the Home refuses is refused in its words, as unusable: not retried.
    const outside = join(home, "..", `${basename(home)}-outside.md`);
    await writeFile(outside, "outside");
    for (const [prepare, message] of [
      [
        () => writeFile(join(home, "AGENTS.md"), "x".repeat(agentInstructionsMaxBytes + 1)),
        "Agent home instructions file is too large",
      ],
      [
        () => writeFile(join(home, "AGENTS.md"), Buffer.from([0xff])),
        "Agent home instructions are not valid UTF-8",
      ],
      [
        () => symlink(outside, join(home, "AGENTS.md")),
        "Agent home instructions must be a regular file",
      ],
      [() => mkdir(join(home, "AGENTS.md")), "Agent home instructions must be a regular file"],
    ] as const) {
      await rm(join(home, "AGENTS.md"), { force: true, recursive: true });
      await prepare();
      await expect(files.instructions(runnerId, signal())).rejects.toMatchObject({
        code: "bad_request",
        reason: agentInstructionsUnusable,
        message,
      });
    }
    await rm(outside);
    online = false;
    // A Runner that cannot answer is not a file problem.
    const offline = await files.instructions(runnerId, signal()).catch((error: unknown) => error);
    expect(offline).toMatchObject({ code: "runner_offline" });
    expect(offline).not.toMatchObject({ reason: agentInstructionsUnusable });
    expect(agentHome).not.toHaveBeenCalled();
  } finally {
    files.close();
    await rm(home, { recursive: true, force: true });
  }
});

it("coalesces concurrent in-flight AGENTS.md reads per computerId without caching across reads", async () => {
  const runnerId = createId("runner");
  const relay = new RunFileRelay();
  let calls = 0;
  let release = Promise.withResolvers<void>();
  let version = "v1";
  const abortedSignals: AbortSignal[] = [];
  const files = new AgentHomeFiles({
    agentHome: async () => ({ computerId: runnerId, path: "/home/agent" }),
    transport: {
      relay,
      requestHomeFile: async (_id, _request, signal) => {
        calls += 1;
        const current = version;
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            abortedSignals.push(signal);
            reject(signal.reason);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          void release.promise.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        return {
          bootId: "rbt_00000000-0000-4000-8000-000000000001" as never,
          connectionGeneration: 1,
          connectionId: "rcn_00000000-0000-4000-8000-000000000001" as never,
          connectionLeaseId: "rls_00000000-0000-4000-8000-000000000001" as never,
          data: { kind: "instructions", text: current },
          ok: true,
          requestId: "req-1",
          runnerId,
          type: "runner.home-files.result",
        };
      },
    },
  });
  try {
    // Three concurrent away Runs share one Runner RPC; aborting one caller does not cancel others.
    const abortA = new AbortController();
    const a = files.instructions(runnerId, abortA.signal);
    const b = files.instructions(runnerId, AbortSignal.timeout(10_000));
    const c = files.instructions(runnerId, AbortSignal.timeout(10_000));
    expect(calls).toBe(1);
    abortA.abort(new Error("caller A cancelled"));
    await expect(a).rejects.toThrow("caller A cancelled");
    expect(abortedSignals).toHaveLength(0);
    release.resolve();
    expect(await Promise.all([b, c])).toEqual(["v1", "v1"]);
    expect(calls).toBe(1);

    // After settlement, a subsequent read goes live again with zero staleness.
    version = "v2";
    release = Promise.withResolvers<void>();
    const next = files.instructions(runnerId, AbortSignal.timeout(10_000));
    release.resolve();
    expect(await next).toBe("v2");
    expect(calls).toBe(2);

    // Aborting the sole waiter aborts the underlying Runner RPC.
    release = Promise.withResolvers<void>();
    const solo = new AbortController();
    const pending = files.instructions(runnerId, solo.signal);
    solo.abort(new Error("sole caller cancelled"));
    await expect(pending).rejects.toThrow("sole caller cancelled");
    expect(abortedSignals).toHaveLength(1);
  } finally {
    files.close();
  }
});

function makeFiles(path: string) {
  const runnerId = createId("runner");
  const { transport } = createInProcessHomeFilesTransport({
    agentHomePath: path,
    runnerId,
  });
  return new AgentHomeFiles({
    agentHome: async () => ({ computerId: runnerId, path }),
    transport,
  });
}

it("distinguishes a clean refusal from losing the reply after sending", async () => {
  const files = makeFiles("/unused");
  const source = { runnerId: createId("runner"), runId: createId("run"), bindingGeneration: 2 };
  const folder = "Forks/try-" + "a".repeat(32);
  const signal = new AbortController().signal;
  const offline = new OpensteerError({ code: "runner_offline", message: "disconnected" });
  const request = vi
    .spyOn(files.options.transport, "requestHomeFile")
    .mockRejectedValueOnce(new DOMException("aborted before send", "AbortError"))
    .mockRejectedValueOnce(new OpensteerError({ code: "forbidden", message: "moved" }))
    .mockRejectedValueOnce(
      new OpensteerError({ code: "runner_offline", reason: "device-asleep", message: "asleep" }),
    )
    .mockRejectedValueOnce(offline)
    .mockImplementationOnce(async (_id, _request, signal, bind) => {
      bind?.({} as never, signal);
      throw offline;
    });
  try {
    await expect(files.openReply(source, folder, signal)).rejects.toThrow("aborted before send");
    await expect(files.openReply(source, folder, signal)).resolves.toEqual({
      reason: "unavailable",
    });
    await expect(files.openReply(source, folder, signal)).resolves.toEqual({ reason: "asleep" });
    await expect(files.openReply(source, folder, signal)).resolves.toEqual({ reason: "missing" });
    await expect(files.openReply(source, folder, signal)).rejects.toThrow("didn’t confirm");
    expect(request.mock.calls.at(-1)?.[1]).toEqual({
      type: "host.home-files.reply",
      runId: source.runId,
      bindingGeneration: 2,
      folder,
    });
  } finally {
    files.close();
  }
});
