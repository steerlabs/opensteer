import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createId,
  OpensteerError,
  ThreadIdSchema,
  UserIdSchema,
  type RunnerId,
} from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import type { AttachmentService } from "../attachments/attachment-service.js";
import { AgentHomeFiles } from "./agent-home-files.js";
import { createInProcessHomeFilesTransport } from "./home-files.test-support.js";
import { HostOutputImageStore } from "./host-output-images.js";
import { TranscriptFileAccess } from "./transcript-file-access.js";
import { createTranscriptFileServices } from "./transcript-files.js";

const owner = UserIdSchema.parse("usr_22222222-2222-4222-8222-222222222222");
const actor = { userId: owner, sessionId: "unit-session" };
const homeThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222201");
const homeFolderThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222202");
const awayThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222203");
const movedThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222204");
const connHomeThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222205");
const connAwayThreadId = ThreadIdSchema.parse("thr_22222222-2222-4222-8222-222222222206");

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setupTwoComputers(computer = { ready: true }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-link-rules-")));
  const homePath = join(root, "home");
  const formerHomePath = join(root, "former-home");
  const projectPath = join(root, "project");
  const awayData = join(root, "away");
  const awayWorkspace = join(awayData, "workspace");
  await mkdir(join(homePath, "out"), { recursive: true });
  await mkdir(join(projectPath, "out"), { recursive: true });
  await mkdir(join(awayWorkspace, "out"), { recursive: true });
  await writeFile(join(homePath, "out/report.md"), "home report");
  await writeFile(join(homePath, "home-only.txt"), "home only");
  await writeFile(join(projectPath, "out/report.md"), "project report");
  await writeFile(join(projectPath, "project-only.txt"), "project only");
  await writeFile(join(awayWorkspace, "out/report.md"), "away report");

  const homeRunnerId = createId("runner");
  const awayRunnerId = createId("runner");
  let homeOnline = true;
  let awayOnline = true;
  const homeTransport = createInProcessHomeFilesTransport({
    agentHomePath: homePath,
    dataDirectory: join(root, "home-runner"),
    online: () => homeOnline,
    runnerId: homeRunnerId,
  });
  const awayTransport = createInProcessHomeFilesTransport({
    agentHomePath: homePath,
    dataDirectory: awayData,
    online: () => awayOnline,
    relay: homeTransport.relay,
    runnerId: awayRunnerId,
  });
  const requestHomeFile = vi.fn(
    (
      id: RunnerId,
      request: Parameters<typeof homeTransport.transport.requestHomeFile>[1],
      signal: AbortSignal,
      bind: Parameters<typeof homeTransport.transport.requestHomeFile>[3],
    ) => {
      if (id === awayRunnerId)
        return awayTransport.transport.requestHomeFile(id, request, signal, bind);
      if (!computer.ready)
        throw new OpensteerError({
          code: "folder_unavailable",
          message: "Agent home is not ready on the Home computer",
        });
      return homeTransport.transport.requestHomeFile(id, request, signal, bind);
    },
  );
  const wake = vi.fn(async (runnerId: RunnerId) => {
    if (runnerId === homeRunnerId && !homeOnline) {
      homeOnline = true;
      return true;
    }
    return false;
  });
  const home = new AgentHomeFiles({
    agentHome: async () => ({ computerId: homeRunnerId, path: homePath }),
    transport: {
      relay: homeTransport.relay,
      requestHomeFile,
    },
  });
  const access = new TranscriptFileAccess({
    home,
    attachments: {} as AttachmentService,
    outputImageStore: new HostOutputImageStore(join(root, "host")),
    admit: async ({ userId }) => userId === owner,
    taskFolder: async (_userId, place) => {
      if (!("threadId" in place)) return null;
      switch (place.threadId) {
        case homeThreadId:
          return { computerId: homeRunnerId };
        case homeFolderThreadId:
          return {
            computerId: homeRunnerId,
            root: { kind: "task", workspace: "home", folder: projectPath },
          };
        case awayThreadId:
          return { computerId: awayRunnerId, root: { kind: "task", workspace: "away" } };
        case movedThreadId:
          return {
            computerId: awayRunnerId,
            root: { kind: "task", workspace: "away" },
            movedFrom: formerHomePath,
          };
        case connHomeThreadId:
          return {
            computerId: homeRunnerId,
            root: { kind: "task", workspace: "home", folder: projectPath },
            fromConnection: true,
          };
        case connAwayThreadId:
          return {
            computerId: awayRunnerId,
            root: { kind: "task", workspace: "away" },
            fromConnection: true,
          };
        default:
          return null;
      }
    },
    outputImages: async () => [],
    outputImage: async () => null,
  });
  const services = createTranscriptFileServices({
    access,
    authSecret: "unit-secret",
    authorizeMedia: async () => true,
    dataDirectory: join(root, "host"),
    deploymentId: createId("deployment"),
    homeReady: (id) => (id === homeRunnerId && homeOnline ? computer.ready : undefined),
    wake,
  });
  cleanups.push(async () => {
    services.close();
    await rm(root, { force: true, recursive: true });
  });

  return {
    ...services,
    awayRunnerId,
    awayWorkspace,
    formerHomePath,
    homePath,
    homeRunnerId,
    requestHomeFile,
    setAwayOnline: (value: boolean) => {
      awayOnline = value;
    },
    setHomeOnline: (value: boolean) => {
      homeOnline = value;
    },
    wake,
  };
}

it.each([true, false])(
  "waits for Agent home after connecting before opening a file (asleep: %s)",
  async (asleep) => {
    const home = { ready: false };
    const f = await setupTwoComputers(home);
    f.setHomeOnline(!asleep);
    const open = (path: string) =>
      f.files.open({ threadId: homeThreadId, source: { kind: "path", path } }, actor);
    const resolveFile = vi.spyOn(TranscriptFileAccess.prototype, "resolve");
    const opening = open("home-only.txt");
    await setImmediate();
    expect(f.wake).toHaveBeenCalledOnce();
    expect(f.requestHomeFile).not.toHaveBeenCalled();
    home.ready = true;
    await expect(opening).resolves.toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "home only" },
    });
    expect(resolveFile).toHaveBeenCalledTimes(2);
    expect(f.requestHomeFile.mock.calls.map(([, request]) => request.type)).toEqual([
      "host.home-files.resolve",
      "host.home-files.read",
    ]);
    await expect(open("gone.txt")).resolves.toEqual({ status: "unavailable" });
  },
);

it("waits for an explicit download, never for a link shown in the transcript", async () => {
  const home = { ready: true };
  const f = await setupTwoComputers(home);
  const source = { kind: "path" as const, path: "out/report.md" };
  const threadId = homeFolderThreadId;
  const file = await f.files.open({ threadId, source }, actor);
  if (file.status !== "ok") throw new Error("Expected a file in the task folder");
  home.ready = false;
  f.wake.mockClear();
  expect(await f.access.resolveMany([source], { userId: owner, threadId })).toEqual([null]);
  expect(f.wake).not.toHaveBeenCalled();

  f.requestHomeFile.mockClear();
  const download = f.files.content({ threadId, resource: file.resource }, actor);
  await setImmediate();
  expect(f.requestHomeFile).not.toHaveBeenCalled();
  home.ready = true;
  expect(Buffer.from((await download).bytes).toString()).toBe("project report");
  expect(f.requestHomeFile).toHaveBeenCalledOnce();
});

it("allows cancellation and a retry if Agent home never becomes ready", async () => {
  const f = await setupTwoComputers({ ready: false });
  const input = {
    threadId: homeFolderThreadId,
    source: { kind: "path" as const, path: "out/report.md" },
  };
  vi.useFakeTimers();
  try {
    const first = new AbortController();
    const cancelled = f.files.open(input, actor, first.signal);
    const waiting = f.files.open(input, actor, new AbortController().signal);
    const timeout = expect(waiting).rejects.toMatchObject({
      code: "timeout",
      retryable: true,
    });
    await vi.advanceTimersByTimeAsync(500);
    first.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(15_000);
    await timeout;
    expect(f.requestHomeFile).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("never falls back to Agent home or wakes the Home computer when reading for a task on another computer", async () => {
  const f = await setupTwoComputers();

  const homeOpened = await f.files.open(
    { threadId: homeThreadId, source: { kind: "path", path: "home-only.txt" } },
    actor,
  );
  if (homeOpened.status !== "ok") throw new Error("Expected Agent home file");
  const awayOpened = await f.files.open(
    { threadId: awayThreadId, source: { kind: "path", path: "out/report.md" } },
    actor,
  );
  if (awayOpened.status !== "ok") throw new Error("Expected away file");

  // Home computer is asleep; reading an Agent-home handle in the away task neither reads nor wakes Home.
  f.setHomeOnline(false);
  f.requestHomeFile.mockClear();
  f.wake.mockClear();
  await expect(
    f.files.content({ threadId: awayThreadId, resource: homeOpened.resource }, actor),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(f.requestHomeFile.mock.calls.map(([id]) => id)).toEqual([f.awayRunnerId]);
  expect(f.wake.mock.calls.map(([id]) => id)).not.toContain(f.homeRunnerId);

  // When the away computer is offline, reading still stops there without reaching or waking Home.
  f.setAwayOnline(false);
  f.requestHomeFile.mockClear();
  f.wake.mockClear();
  await expect(
    f.files.content({ threadId: awayThreadId, resource: awayOpened.resource }, actor),
  ).rejects.toMatchObject({ code: "runner_offline" });
  expect(f.requestHomeFile.mock.calls.map(([id]) => id)).toEqual([f.awayRunnerId]);
  expect(f.wake.mock.calls.map(([id]) => id)).not.toContain(f.homeRunnerId);

  // Reading still falls back to Agent home for a Home task with a folder and for a moved Home.
  f.setHomeOnline(true);
  f.setAwayOnline(true);
  expect(
    Buffer.from(
      (
        await f.files.content(
          { threadId: homeFolderThreadId, resource: homeOpened.resource },
          actor,
        )
      ).bytes,
    ).toString(),
  ).toBe("home only");
  expect(
    Buffer.from(
      (await f.files.content({ threadId: movedThreadId, resource: homeOpened.resource }, actor))
        .bytes,
    ).toString(),
  ).toBe("home only");
});

it("keeps Agent home link rules for connection tasks without a Run while file search uses the task folder", async () => {
  const f = await setupTwoComputers();

  // On the Home computer, links without a Run resolve in Agent home instead of the project folder.
  const homeLink = await f.files.open(
    { threadId: connHomeThreadId, source: { kind: "path", path: "out/report.md" } },
    actor,
  );
  expect(homeLink).toMatchObject({
    status: "ok",
    preview: { kind: "text", text: "home report" },
  });
  const homeSearch = await f.files.search(
    { place: { threadId: connHomeThreadId }, query: "project-only" },
    actor,
    AbortSignal.timeout(5_000),
  );
  expect(homeSearch).toMatchObject({
    status: "ok",
    entries: [expect.objectContaining({ path: "project-only.txt" })],
  });

  // On another computer, relative and ~/ paths do not open, absolute Agent-home paths do, and search uses the task folder.
  f.requestHomeFile.mockClear();
  expect(
    await f.files.open(
      { threadId: connAwayThreadId, source: { kind: "path", path: "out/report.md" } },
      actor,
    ),
  ).toEqual({ status: "unavailable" });
  expect(
    await f.files.open(
      { threadId: connAwayThreadId, source: { kind: "path", path: "~/out/report.md" } },
      actor,
    ),
  ).toEqual({ status: "unavailable" });
  expect(f.requestHomeFile).not.toHaveBeenCalled();

  const absHome = await f.files.open(
    {
      threadId: connAwayThreadId,
      source: { kind: "path", path: join(f.homePath, "out/report.md") },
    },
    actor,
  );
  expect(absHome).toMatchObject({
    status: "ok",
    preview: { kind: "text", text: "home report" },
  });
  const awaySearch = await f.files.search(
    { place: { threadId: connAwayThreadId }, query: "report" },
    actor,
    AbortSignal.timeout(5_000),
  );
  expect(awaySearch).toMatchObject({
    status: "ok",
    entries: [expect.objectContaining({ path: "out/report.md" })],
  });
});

it("finds files of a moved Home without a Run, with its former computer online or offline", async () => {
  const f = await setupTwoComputers();
  const open = (path: string) =>
    f.files.open({ threadId: movedThreadId, source: { kind: "path", path } }, actor);
  const homeOnly = { status: "ok", preview: { kind: "text", text: "home only" } };

  // The task has no folder. What its own computer still holds comes first.
  expect(await open("out/report.md")).toMatchObject({ preview: { text: "away report" } });
  expect(await open("home-only.txt")).toMatchObject(homeOnly);
  expect(await open(join(f.formerHomePath, "home-only.txt"))).toMatchObject(homeOnly);
  expect(await open("nowhere.txt")).toEqual({ status: "unavailable" });

  f.setAwayOnline(false);
  expect(await open("home-only.txt")).toMatchObject(homeOnly);
  expect(await open(join(f.formerHomePath, "home-only.txt"))).toMatchObject(homeOnly);
  // The offline computer may still hold a file that isn't in the Home.
  expect(await open("nowhere.txt")).toMatchObject({ status: "unavailable", offline: true });
});
