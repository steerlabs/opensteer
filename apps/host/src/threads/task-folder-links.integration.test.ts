import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createId, HarnessIdSchema, type RunnerId } from "@opensteer/core";
import {
  AttachmentStore,
  admitTranscriptFiles,
  readThreadOutputImage,
  resolveThreadOutputImages,
} from "@opensteer/database";
import {
  createStoreFixture,
  enrollTestRunner,
  testModelSelection,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import Fastify from "fastify";
import { sql } from "kysely";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { AttachmentService } from "../attachments/attachment-service.js";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import { AgentHomeFiles } from "./agent-home-files.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "./home-files.test-support.js";
import { HostOutputImageStore } from "./host-output-images.js";
import {
  TranscriptFileAccess,
  taskFolderRoot,
  transcriptTaskRoot,
} from "./transcript-file-access.js";
import { createTranscriptFileServices } from "./transcript-files.js";

async function fixture(computer?: {
  asleep: boolean;
  readonly wake: (runnerId: RunnerId) => Promise<boolean>;
}) {
  const f = await createStoreFixture();
  try {
    const task = await f.startRunFixture("task-folder-links");
    const root = await realpath(task.agentHome.path);
    const homePath = join(root, "home");
    await mkdir(homePath, { recursive: true });
    const { transport } = createInProcessHomeFilesTransport({
      agentHomePath: homePath,
      dataDirectory: join(root, "runner"),
      helperBinary: testNativeFsHelperBinary,
      online: () => computer?.asleep !== true,
      runnerId: task.agentHome.computerId,
    });
    const home = new AgentHomeFiles({
      agentHome: async () => ({ ...task.agentHome, path: homePath }),
      transport,
    });
    const attachments = new AttachmentService({
      dataDirectory: root,
      store: new AttachmentStore(f.database),
      runTokens: {
        authenticate: async () => {
          throw new Error("Run tokens are unused in task-folder-links tests");
        },
      },
    });
    const access = new TranscriptFileAccess({
      home,
      attachments,
      outputImageStore: new HostOutputImageStore(root),
      admit: ({ userId, threadId }) =>
        admitTranscriptFiles(f.database, { ownerId: userId, threadId }),
      taskRoot: (context, runId) => transcriptTaskRoot(f.database, context, runId),
      taskFolder: (userId, place) => taskFolderRoot(f.database, userId, place),
      outputImages: (input) => resolveThreadOutputImages(f.database, input),
      outputImage: (input) => readThreadOutputImage(f.database, input),
    });
    const services = createTranscriptFileServices({
      ...(computer ? { wake: computer.wake } : {}),
      access,
      dataDirectory: root,
      authSecret: "test-secret",
      deploymentId: task.deploymentId,
      authorizeMedia: async () => true,
    });
    return {
      ...f,
      ...services,
      task,
      root,
      homePath,
      home,
      actor: { userId: task.userId, sessionId: "fixture-session" },
      close: async () => {
        services.close();
        await f.close();
      },
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

it("opens, downloads and serves file links in a task's project folder without a Run", async () => {
  const f = await fixture();
  const app = Fastify({ routerOptions: { maxParamLength: 8192 } });
  installHostHttpBoundary(app);
  f.assets.register(app);
  try {
    const threadId = f.task.threadId;
    const project = join(f.root, "project");
    await mkdir(join(project, "out"), { recursive: true });
    await mkdir(join(f.homePath, "out"), { recursive: true });
    await writeFile(join(project, "out/report.md"), "project report");
    await writeFile(join(f.homePath, "out/report.md"), "home report");
    await writeFile(join(f.homePath, "legacy.txt"), "home legacy");
    await sharp({ create: { width: 16, height: 12, channels: 3, background: "blue" } })
      .png()
      .toFile(join(project, "out/chart.png"));
    await f.database
      .updateTable("threads")
      .set({ folder: project })
      .where("id", "=", threadId)
      .execute();

    for (const path of ["out/report.md", "./out/report.md"]) {
      const opened = await f.files.open({ threadId, source: { kind: "path", path } }, f.actor);
      expect(opened).toMatchObject({
        status: "ok",
        preview: { kind: "text", text: "project report" },
      });
      if (opened.status !== "ok") throw Error("Expected project file");
      const content = await f.files.content({ threadId, resource: opened.resource }, f.actor);
      expect(Buffer.from(content.bytes).toString()).toBe("project report");
    }

    // Links to Agent home still open when the project folder does not hold that file.
    for (const path of ["legacy.txt", join(f.homePath, "legacy.txt")]) {
      const opened = await f.files.open({ threadId, source: { kind: "path", path } }, f.actor);
      expect(opened).toMatchObject({
        status: "ok",
        preview: { kind: "text", text: "home legacy" },
      });
      if (opened.status !== "ok") throw Error("Expected Agent home file");
      const content = await f.files.content({ threadId, resource: opened.resource }, f.actor);
      expect(Buffer.from(content.bytes).toString()).toBe("home legacy");
    }

    // Images linked without a Run preview and serve from the task's project folder too.
    const openedImage = await f.files.open(
      { threadId, source: { kind: "path", path: "./out/chart.png" } },
      f.actor,
    );
    expect(openedImage).toMatchObject({
      status: "ok",
      preview: { kind: "image", image: { status: "ok" } },
    });
    if (openedImage.status !== "ok" || openedImage.preview.kind !== "image") {
      throw Error("Expected image preview");
    }
    if (openedImage.preview.image.status !== "ok") throw Error("Expected image URL");
    expect((await app.inject(openedImage.preview.image.url)).statusCode).toBe(200);

    const {
      assets: [asset],
    } = await f.assets.urls(
      {
        threadId,
        assets: [{ source: { kind: "path", path: "./out/chart.png" }, variant: "preview" }],
      },
      f.actor,
    );
    expect(asset?.status).toBe("ok");
    if (asset?.status !== "ok") throw Error("Expected asset URL");
    expect((await app.inject(asset.url)).statusCode).toBe(200);

    // Replacing the project file invalidates its handle instead of falling back to Agent home.
    const pinned = await f.files.open(
      { threadId, source: { kind: "path", path: "out/report.md" } },
      f.actor,
    );
    if (pinned.status !== "ok") throw Error("Expected pinned file");
    await writeFile(join(project, "out/report.md"), "updated project report");
    await expect(
      f.files.content({ threadId, resource: pinned.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });

    // A task that has not started a Run yet (e.g. a queued first message) still opens its folder.
    const unstarted = await f.store.createThread({
      createdBy: f.task.userId,
      environmentId: f.task.environmentId,
      harnessInstanceId: f.task.thread.harnessInstanceId,
      modelSelection: testModelSelection,
      idempotencyKey: "task-folder-links-unstarted",
      title: "Queued task",
      folder: project,
    });
    expect(
      await f.files.open(
        { threadId: unstarted.thread.id, source: { kind: "path", path: "out/report.md" } },
        f.actor,
      ),
    ).toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "updated project report" },
    });
  } finally {
    await app.close();
    await f.close();
  }
});

it("opens file links on another computer without a Run and reports when that computer is offline", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.homePath, "out"), { recursive: true });
    await writeFile(join(f.homePath, "out/report.md"), "home report");
    await f.enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    await enrollTestRunner(f.store, {
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      createdBy: f.task.userId,
      environmentId,
      name: "Laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `task-folder-links-${runnerId}`,
    });
    await f.store.database
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb` })
      .where("id", "=", await f.store.requireSelfDeviceId(runnerId))
      .execute();
    const harness = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Laptop engine",
      stateKind: "isolated",
    });
    await f.store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const away = await f.store.createThread({
      createdBy: f.task.userId,
      environmentId,
      harnessInstanceId: harness.id,
      modelSelection: testModelSelection,
      idempotencyKey: `task-folder-links-away-${runnerId}`,
      title: "Laptop task",
    });
    const dataDirectory = join(f.root, "remote");
    await mkdir(join(dataDirectory, "workspace/out"), { recursive: true });
    await writeFile(join(dataDirectory, "workspace/out/report.md"), "laptop report");

    let online = true;
    const transport = f.home.options.transport;
    const local = transport.requestHomeFile;
    const remote = createInProcessHomeFilesTransport({
      runnerId,
      dataDirectory,
      agentHomePath: f.homePath,
      helperBinary: testNativeFsHelperBinary,
      online: () => online,
      relay: transport.relay,
    }).transport;
    vi.spyOn(transport, "requestHomeFile").mockImplementation((id, request, signal, bind) =>
      id === runnerId
        ? remote.requestHomeFile(id, request, signal, bind)
        : local(id, request, signal, bind),
    );

    const opened = await f.files.open(
      { threadId: away.thread.id, source: { kind: "path", path: "out/report.md" } },
      f.actor,
    );
    expect(opened).toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "laptop report" },
    });
    if (opened.status !== "ok") throw Error("Expected laptop file");
    const content = await f.files.content(
      { threadId: away.thread.id, resource: opened.resource },
      f.actor,
    );
    expect(Buffer.from(content.bytes).toString()).toBe("laptop report");

    // Another task or another user cannot read that handle, and Agent home is not opened from here.
    await expect(
      f.files.content({ threadId: f.task.threadId, resource: opened.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      await f.files.open(
        { threadId: away.thread.id, source: { kind: "path", path: "out/report.md" } },
        { ...f.actor, userId: createId("user") },
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      await f.files.open(
        {
          threadId: away.thread.id,
          source: { kind: "path", path: join(f.homePath, "out/report.md") },
        },
        f.actor,
      ),
    ).toEqual({ status: "unavailable" });

    online = false;
    expect(
      await f.files.open(
        { threadId: away.thread.id, source: { kind: "path", path: "out/report.md" } },
        f.actor,
      ),
    ).toEqual({ status: "unavailable", offline: true });
  } finally {
    await f.close();
  }
});

it("enforces agentHomeRebind, owner and removal conditions directly in taskFolderRoot", async () => {
  const f = await fixture();
  try {
    const threadId = f.task.threadId;
    const project = join(f.root, "project");
    await mkdir(join(project, "out"), { recursive: true });
    await writeFile(join(project, "out/report.md"), "project report");
    await f.database
      .updateTable("threads")
      .set({ folder: project })
      .where("id", "=", threadId)
      .execute();

    const opened = await f.files.open(
      { threadId, source: { kind: "path", path: "out/report.md" } },
      f.actor,
    );
    if (opened.status !== "ok") throw Error("Expected project file");
    expect(await taskFolderRoot(f.database, f.task.userId, { threadId })).toMatchObject({
      computerId: f.task.agentHome.computerId,
      root: { kind: "task", workspace: "home", folder: project },
    });
    expect(
      await taskFolderRoot(f.database, f.task.userId, { environmentId: f.task.environmentId }),
    ).toMatchObject({ computerId: f.task.agentHome.computerId });

    // While agentHomeRebind is set, taskFolderRoot returns null and opening/reading refuse.
    await f.database
      .updateTable("personalSettings")
      .set({ agentHomeRebind: true })
      .where("ownerId", "=", f.task.userId)
      .execute();
    expect(await taskFolderRoot(f.database, f.task.userId, { threadId })).toBeNull();
    expect(
      await taskFolderRoot(f.database, f.task.userId, { environmentId: f.task.environmentId }),
    ).toBeNull();
    expect(
      await f.files.open({ threadId, source: { kind: "path", path: "out/report.md" } }, f.actor),
    ).toEqual({ status: "unavailable" });
    await expect(
      f.files.content({ threadId, resource: opened.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });

    await f.database
      .updateTable("personalSettings")
      .set({ agentHomeRebind: false })
      .where("ownerId", "=", f.task.userId)
      .execute();

    // Removed tasks return null directly from taskFolderRoot.
    await f.database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", threadId)
      .execute();
    expect(await taskFolderRoot(f.database, f.task.userId, { threadId })).toBeNull();

    // Tasks created by another user return null directly from taskFolderRoot.
    const otherUser = createId("user");
    await f.database
      .insertInto("users")
      .values({
        id: otherUser,
        displayName: "Other",
        email: `other-${otherUser}@invalid.test`,
        emailVerified: true,
      })
      .execute();
    await f.database
      .updateTable("threads")
      .set({ createdBy: otherUser, removedAt: null })
      .where("id", "=", threadId)
      .execute();
    expect(await taskFolderRoot(f.database, f.task.userId, { threadId })).toBeNull();
  } finally {
    await f.close();
  }
});

it("does not fall back to Agent home or wake the Home computer when reading in an away task", async () => {
  let homeRunnerId: RunnerId | null = null;
  const computer = {
    asleep: false,
    wake: vi.fn(async (id: RunnerId) => {
      if (id !== homeRunnerId || !computer.asleep) return false;
      computer.asleep = false;
      return true;
    }),
  };
  const f = await fixture(computer);
  homeRunnerId = f.task.agentHome.computerId;
  try {
    await mkdir(join(f.homePath, "out"), { recursive: true });
    await writeFile(join(f.homePath, "out/home-only.txt"), "home only");
    const homeOpened = await f.files.open(
      { threadId: f.task.threadId, source: { kind: "path", path: "out/home-only.txt" } },
      f.actor,
    );
    if (homeOpened.status !== "ok") throw Error("Expected Agent home file");

    await f.enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    await enrollTestRunner(f.store, {
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      createdBy: f.task.userId,
      environmentId,
      name: "Laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `task-folder-links-read-${runnerId}`,
    });
    await f.store.database
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb` })
      .where("id", "=", await f.store.requireSelfDeviceId(runnerId))
      .execute();
    const harness = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Laptop engine",
      stateKind: "isolated",
    });
    await f.store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const away = await f.store.createThread({
      createdBy: f.task.userId,
      environmentId,
      harnessInstanceId: harness.id,
      modelSelection: testModelSelection,
      idempotencyKey: `task-folder-links-read-away-${runnerId}`,
      title: "Laptop task",
    });
    const dataDirectory = join(f.root, "remote-read");
    await mkdir(join(dataDirectory, "workspace/out"), { recursive: true });
    await writeFile(join(dataDirectory, "workspace/out/report.md"), "laptop report");

    let awayOnline = true;
    const transport = f.home.options.transport;
    const local = transport.requestHomeFile;
    const remote = createInProcessHomeFilesTransport({
      runnerId,
      dataDirectory,
      agentHomePath: f.homePath,
      helperBinary: testNativeFsHelperBinary,
      online: () => awayOnline,
      relay: transport.relay,
    }).transport;
    const requestSpy = vi
      .spyOn(transport, "requestHomeFile")
      .mockImplementation((id, request, signal, bind) =>
        id === runnerId
          ? remote.requestHomeFile(id, request, signal, bind)
          : local(id, request, signal, bind),
      );

    const awayOpened = await f.files.open(
      { threadId: away.thread.id, source: { kind: "path", path: "out/report.md" } },
      f.actor,
    );
    if (awayOpened.status !== "ok") throw Error("Expected laptop file");

    // Put the Home computer to sleep; reading an Agent-home handle from the away task never contacts or wakes Home.
    computer.asleep = true;
    requestSpy.mockClear();
    computer.wake.mockClear();
    await expect(
      f.files.content({ threadId: away.thread.id, resource: homeOpened.resource }, f.actor),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(requestSpy.mock.calls.map(([id]) => id)).toEqual([runnerId]);
    expect(computer.wake.mock.calls.map(([id]) => id)).not.toContain(f.task.agentHome.computerId);

    // When the away computer is offline, reading does not contact or wake Home either.
    awayOnline = false;
    requestSpy.mockClear();
    computer.wake.mockClear();
    await expect(
      f.files.content({ threadId: away.thread.id, resource: awayOpened.resource }, f.actor),
    ).rejects.toMatchObject({ code: "runner_offline" });
    expect(requestSpy.mock.calls.map(([id]) => id)).toEqual([runnerId]);
    expect(computer.wake.mock.calls.map(([id]) => id)).not.toContain(f.task.agentHome.computerId);
  } finally {
    await f.close();
  }
});

it("follows Agent home link rules for connection tasks without a Run while file search keeps their folder", async () => {
  const f = await fixture();
  const app = Fastify({ routerOptions: { maxParamLength: 8192 } });
  installHostHttpBoundary(app);
  f.assets.register(app);
  try {
    const threadId = f.task.threadId;
    const project = join(f.root, "project-conn");
    await mkdir(join(project, "out"), { recursive: true });
    await mkdir(join(f.homePath, "out"), { recursive: true });
    await writeFile(join(project, "out/report.md"), "project report");
    await writeFile(join(project, "project-only.txt"), "project only");
    await writeFile(join(f.homePath, "out/report.md"), "home report");
    await sharp({ create: { width: 16, height: 12, channels: 3, background: "blue" } })
      .png()
      .toFile(join(project, "out/pic.png"));
    await sharp({ create: { width: 24, height: 20, channels: 3, background: "green" } })
      .png()
      .toFile(join(f.homePath, "out/pic.png"));
    const homePicBytes = await readFile(join(f.homePath, "out/pic.png"));

    await f.database
      .updateTable("threads")
      .set({ folder: project, originConnectionId: createId("agentConnection") })
      .where("id", "=", threadId)
      .execute();

    // On the Home computer, links and images without a Run come from Agent home, not the project folder.
    const opened = await f.files.open(
      { threadId, source: { kind: "path", path: "out/report.md" } },
      f.actor,
    );
    expect(opened).toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "home report" },
    });
    const {
      assets: [homeAsset],
    } = await f.assets.urls(
      {
        threadId,
        assets: [{ source: { kind: "path", path: "out/pic.png" }, variant: "original" }],
      },
      f.actor,
    );
    expect(homeAsset?.status).toBe("ok");
    if (homeAsset?.status !== "ok") throw Error("Expected home image asset");
    const homeImageResponse = await app.inject(homeAsset.url);
    expect(homeImageResponse.statusCode).toBe(200);
    expect(homeImageResponse.rawPayload.equals(homePicBytes)).toBe(true);

    // File search in the same task still searches its project folder.
    expect(
      await f.files.search(
        { place: { threadId }, query: "project-only" },
        f.actor,
        AbortSignal.timeout(5_000),
      ),
    ).toMatchObject({
      status: "ok",
      entries: [expect.objectContaining({ path: "project-only.txt" })],
    });

    // Connection task on another computer: relative and ~/ paths do not open, absolute Agent-home paths do.
    await f.enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    await enrollTestRunner(f.store, {
      allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
      createdBy: f.task.userId,
      environmentId,
      name: "Laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `task-folder-links-conn-${runnerId}`,
    });
    await f.store.database
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify(machineAccessPolicyDefault)}::jsonb` })
      .where("id", "=", await f.store.requireSelfDeviceId(runnerId))
      .execute();
    const harness = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Laptop engine",
      stateKind: "isolated",
    });
    await f.store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const away = await f.store.createThread({
      createdBy: f.task.userId,
      environmentId,
      harnessInstanceId: harness.id,
      modelSelection: testModelSelection,
      idempotencyKey: `task-folder-links-conn-away-${runnerId}`,
      title: "Connection laptop task",
    });
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: createId("agentConnection") })
      .where("id", "=", away.thread.id)
      .execute();
    const dataDirectory = join(f.root, "remote-conn");
    await mkdir(join(dataDirectory, "workspace/out"), { recursive: true });
    await writeFile(join(dataDirectory, "workspace/out/report.md"), "laptop report");
    await sharp({ create: { width: 16, height: 12, channels: 3, background: "blue" } })
      .png()
      .toFile(join(dataDirectory, "workspace/out/pic.png"));

    const transport = f.home.options.transport;
    const local = transport.requestHomeFile;
    const remote = createInProcessHomeFilesTransport({
      runnerId,
      dataDirectory,
      agentHomePath: f.homePath,
      helperBinary: testNativeFsHelperBinary,
      relay: transport.relay,
    }).transport;
    const requestSpy = vi
      .spyOn(transport, "requestHomeFile")
      .mockImplementation((id, request, signal, bind) =>
        id === runnerId
          ? remote.requestHomeFile(id, request, signal, bind)
          : local(id, request, signal, bind),
      );

    requestSpy.mockClear();
    expect(
      await f.files.open(
        { threadId: away.thread.id, source: { kind: "path", path: "out/report.md" } },
        f.actor,
      ),
    ).toEqual({ status: "unavailable" });
    expect(
      await f.files.open(
        { threadId: away.thread.id, source: { kind: "path", path: "~/out/report.md" } },
        f.actor,
      ),
    ).toEqual({ status: "unavailable" });
    const {
      assets: [awayAsset],
    } = await f.assets.urls(
      {
        threadId: away.thread.id,
        assets: [{ source: { kind: "path", path: "out/pic.png" }, variant: "original" }],
      },
      f.actor,
    );
    expect(awayAsset).toEqual({ status: "unavailable", reason: "missing" });
    expect(requestSpy.mock.calls.map(([id]) => id)).not.toContain(runnerId);

    // Absolute Agent-home paths still open as before.
    expect(
      await f.files.open(
        {
          threadId: away.thread.id,
          source: { kind: "path", path: join(f.homePath, "out/report.md") },
        },
        f.actor,
      ),
    ).toMatchObject({
      status: "ok",
      preview: { kind: "text", text: "home report" },
    });

    // File search in the connection task on another computer still searches that computer's folder.
    expect(
      await f.files.search(
        { place: { threadId: away.thread.id }, query: "report" },
        f.actor,
        AbortSignal.timeout(5_000),
      ),
    ).toMatchObject({
      status: "ok",
      entries: [expect.objectContaining({ path: "out/report.md" })],
    });
  } finally {
    await app.close();
    await f.close();
  }
});
