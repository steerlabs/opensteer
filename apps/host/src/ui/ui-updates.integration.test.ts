import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwrapRpcResult } from "@opensteer/client/host";
import { OpensteerError, type ThreadId } from "@opensteer/core";
import { needsYouPage, type UiUpdateCause } from "@opensteer/database";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { uiBuildStampPath } from "@opensteer/protocol";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { UiBuildService } from "./ui-build-service.js";
import {
  activate,
  page,
  publish,
  startHome,
  withHome,
  type StartedUiHome,
} from "./ui-builds.test-support.js";
import { uiUpdateCause, type UiRelease } from "./ui-updates.js";

/**
 * A custom interface is rebuilt by an ordinary task of the person's: the Home starts one when it
 * stops serving the active build for a reason a rebuild fixes, and offers one otherwise.
 */

// The engine answers the Home's first message, and acts on `[[call …]]` and `[[fail]]` after it.
const engine = ["--scenario=notifications", "--unique-threads"];
const title = "Update the web interface";

/** A commit of the Home's source, as `ui.get` reports one. */
const revision = (digit: number) => String(digit).repeat(40);

/** The shipped release at a known source revision, which a test changes before restarting. */
function shipped(): { -readonly [Key in keyof UiRelease]: UiRelease[Key] } {
  return { hostApiVersion, minimumHostApiVersion, interfaceEpoch, sourceRevision: revision(1) };
}

function toolCall(name: string, input: unknown) {
  return `[[call ${name} ${Buffer.from(JSON.stringify(input), "utf8").toString("base64url")}]]`;
}

async function ownerOf(host: PersonalRuntime) {
  return (
    await host.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow()
  ).ownerId;
}

function updates(host: PersonalRuntime, buildId?: string) {
  let query = host.host.store.database
    .selectFrom("uiUpdates")
    .select(["platform", "cause", "threadId"])
    .orderBy("createdAt");
  if (buildId !== undefined) query = query.where("buildId", "=", buildId);
  return query.execute();
}

/** Every task the Home started to update the web interface. */
async function updateTasks(host: PersonalRuntime) {
  return (
    await host.host.store.database
      .selectFrom("threads")
      .select("id")
      .where("title", "=", title)
      .orderBy("createdAt")
      .execute()
  ).map((row) => row.id);
}

/** The task the Home started for this cause, once it has one. */
function startedTask(host: PersonalRuntime, cause: UiUpdateCause | null, buildId?: string) {
  return host.observe(
    async () => {
      let query = host.host.store.database
        .selectFrom("uiUpdates")
        .select("threadId")
        .where("threadId", "is not", null);
      if (buildId !== undefined) query = query.where("buildId", "=", buildId);
      query =
        cause === null
          ? query.where("cause", "is", null)
          : query.where("cause", "=", sql<UiUpdateCause>`${JSON.stringify(cause)}::jsonb`);
      return (await query.executeTakeFirst())?.threadId ?? undefined;
    },
    AbortSignal.timeout(60_000),
    `No update task started for ${JSON.stringify(cause) ?? "the person's Update"}`,
  );
}

/** The task's first message, once its Run has finished. */
async function firstTurn(host: PersonalRuntime, threadId: ThreadId) {
  const database = host.host.store.database;
  const input = await database
    .selectFrom("threadInputs")
    .select(["messageId", "authoritySource"])
    .where("threadId", "=", threadId)
    .orderBy("createdAt")
    .executeTakeFirstOrThrow();
  const message = await database
    .selectFrom("messages")
    .select(["author", "content"])
    .where("id", "=", input.messageId)
    .executeTakeFirstOrThrow();
  const turn = await host.waitForInput(input.messageId, AbortSignal.timeout(60_000));
  return { input, message, turn };
}

/** The person writes in a task; `say` also waits for its Run to finish. */
async function send(host: PersonalRuntime, threadId: ThreadId, text: string) {
  const sent = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "thread.sendMessage",
      threadId,
      idempotencyKey: randomUUID(),
      delivery: "queue",
      content: [{ type: "text", text }],
    }),
  );
  if (sent.type !== "thread.sendMessage") throw new Error("Expected a message receipt");
  return sent.message.id;
}

async function say(host: PersonalRuntime, threadId: ThreadId, text: string) {
  return host.waitForInput(await send(host, threadId, text), AbortSignal.timeout(60_000));
}

async function threadStatus(host: PersonalRuntime, threadId: ThreadId) {
  return (
    await host.host.store.database
      .selectFrom("threads")
      .select("status")
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow()
  ).status;
}

/**
 * A web build as the repository's own build writes it, made from the source of `from` (by
 * default the shipped release); null writes no stamp.
 */
async function writeWeb(
  home: string,
  folder: string,
  text: string,
  from: UiRelease | null = shipped(),
) {
  await mkdir(join(home, folder), { recursive: true });
  await writeFile(join(home, folder, "index.html"), `<!doctype html><title>${text}</title>`);
  if (from)
    await writeFile(
      join(home, folder, uiBuildStampPath),
      JSON.stringify({
        interfaceEpoch: from.interfaceEpoch,
        hostApiVersion: from.hostApiVersion,
        sourceRevision: from.sourceRevision,
      }),
    );
}

const uiState = async (host: PersonalRuntime) =>
  unwrapRpcResult(await host.api["ui.get"]({})).platforms;

function update(host: PersonalRuntime) {
  return host.api["commands.dispatch"]({
    type: "ui.update",
    platform: "web",
    idempotencyKey: randomUUID(),
  });
}

/** A connected agent with the whole Home. */
async function agentOf(host: PersonalRuntime) {
  return connectAgent(
    { origin: host.hostOrigin, ownerId: await ownerOf(host), store: host.host.store },
    { scope: "everything" },
  );
}

/** The person's Disconnect of one connection. */
async function disconnect(host: PersonalRuntime, connectionId: string) {
  return unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "connection.revoke",
      connectionId,
      idempotencyKey: randomUUID(),
    }),
  );
}

/** The task publishes a folder of Agent home through the command door. */
function publishFromTask(host: PersonalRuntime, taskId: ThreadId, path: string) {
  return say(
    host,
    taskId,
    toolCall("opensteer_command", { command: { type: "ui.publish", platform: "web", path } }),
  );
}

/** A connected agent's interface, published through the door; the agent is closed after. */
async function publishAs(
  host: PersonalRuntime,
  home: string,
  folder: string,
  text: string,
  release: UiRelease,
) {
  await writeWeb(home, folder, text, release);
  const agent = await agentOf(host);
  try {
    const result = await agent.call("opensteer_command", {
      command: { type: "ui.publish", platform: "web", path: folder },
    });
    expect(result.structuredContent, JSON.stringify(result)).toMatchObject({ status: "done" });
  } finally {
    await agent.close();
  }
  return agent;
}

function activeBuild(host: PersonalRuntime) {
  return host.host.store.database
    .selectFrom("uiBuilds")
    .select(["buildId", "publisherConnectionId", "activatorConnectionId", "carriedConnectionIds"])
    .where("platform", "=", "web")
    .where("active", "=", true)
    .executeTakeFirst();
}

// One Home for the cases that neither mutate the release nor restart the Host: starting a Home,
// its Runner and engine costs ~0.85 s wall (~0.3 CPU-s) per case, which non-restarting cases do
// not need to spend again. Cases that change the release or restart the Host start their own.
let shared: StartedUiHome;
beforeAll(async () => {
  shared = await startHome({ uiRelease: shipped(), engineArguments: engine });
});
afterAll(() => shared?.close());

async function withSharedHome(run: (host: PersonalRuntime, home: string) => Promise<void>) {
  await activate(shared.host, null);
  await run(shared.host, shared.home);
}

describe("starts no update after an ordinary Home update, nor while the standard interface is active, and offers one", () => {
  it("starts no update while the standard interface is active", async () => {
    const release = shipped();
    await withHome(
      async (host) => {
        // A release with a new interface epoch, while the standard interface is active.
        release.interfaceEpoch += 1;
        await host.restartHost();
        expect(await updates(host)).toEqual([]);
        expect(await update(host)).toMatchObject({ ok: false, error: { code: "bad_request" } });
        expect(await updateTasks(host)).toEqual([]);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });

  it("starts no update after an ordinary Home update, and offers one", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        // A custom interface, made from the Home's own source: nothing to offer.
        await writeWeb(home, "mine", "Mine", release);
        const mine = await publish(host, "mine");
        const before = { ...release };
        expect((await uiState(host)).web.active).toMatchObject({ compatible: true, behind: false });

        // An ordinary release: another source revision and a wire change, the same epoch.
        release.sourceRevision = revision(2);
        release.hostApiVersion += 1;
        await host.restartHost();
        expect(await updates(host)).toEqual([]);
        expect(await updateTasks(host)).toEqual([]);
        expect(await (await page(host)).text()).toContain("Mine");
        // Settings offers the update: the build is served, made from an earlier source.
        const web = (await uiState(host)).web;
        expect(web.active).toMatchObject({ buildId: mine.buildId, compatible: true, behind: true });
        expect(web.updateTaskId).toBeUndefined();
        // An agent reads the same in its state.
        const agent = await connectAgent(
          { origin: host.hostOrigin, ownerId: await ownerOf(host), store: host.host.store },
          { scope: "everything" },
        );
        try {
          const state = await agent.call("opensteer_state", { area: "ui" });
          expect(state.structuredContent, JSON.stringify(state)).toMatchObject({
            area: "ui",
            view: {
              sourceRevision: revision(2),
              hostApiVersion: release.hostApiVersion,
              platforms: { web: { active: { buildId: mine.buildId, behind: true } } },
            },
          });
        } finally {
          await agent.close();
        }

        // A build from that earlier source, published after the Home moved on, is behind as well;
        // one that does not say what it was made from is refused.
        await writeWeb(home, "older", "Older", before);
        expect(await publish(host, "older")).toMatchObject({ compatible: true, behind: true });
        await writeWeb(home, "unstamped", "Unstamped", null);
        await expect(publish(host, "unstamped", false)).rejects.toThrow(
          /opensteer-interface\.json at its root: build it with the repository's own build/u,
        );
      },
      { uiRelease: release, engineArguments: engine },
    );
  });
});

describe("starts one update task when the interface epoch moves past the active build, and never again for that cause", () => {
  it("starts an ordinary update task and refuses republishing the outdated build", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine");
        const mine = await publish(host, "mine");
        // A big redesign: the release adds one to the interface epoch.
        release.interfaceEpoch += 1;
        release.sourceRevision = revision(2);
        await host.restartHost();
        const cause = { kind: "epoch", epoch: release.interfaceEpoch } as const;
        const taskId = await startedTask(host, cause);
        // Until it is updated, the person has the standard interface.
        expect(await (await page(host)).text()).toContain("Standard Opensteer");

        // An ordinary task of the person's on the Home's computer, in Agent home, with the access
        // mode their new tasks start in.
        const task = await host.host.store.database
          .selectFrom("threads")
          .select([
            "createdBy",
            "environmentId",
            "harnessInstanceId",
            "parentThreadId",
            "originConnectionId",
            "folder",
            "purpose",
            "accessMode",
            "title",
          ])
          .where("id", "=", taskId)
          .executeTakeFirstOrThrow();
        expect(task).toEqual({
          createdBy: await ownerOf(host),
          environmentId: host.environmentId,
          harnessInstanceId: host.harnessInstanceId,
          parentThreadId: null,
          originConnectionId: null,
          folder: null,
          purpose: "task",
          accessMode: (await host.host.store.getExecutionPreferences(task.createdBy)).accessMode,
          title: title,
        });
        // Its first message is the Home's own: why it started, the facts, and the steps.
        const { input, message, turn } = await firstTurn(host, taskId);
        expect(input.authoritySource).toMatchObject({ kind: "platform", cause: uiUpdateCause });
        expect(message.author).toMatchObject({ kind: "platform", cause: uiUpdateCause });
        const text = JSON.stringify(message.content);
        expect(text).toContain("no longer serves interfaces made before it");
        expect(text).toContain(`${mine.buildId}, made from source revision ${revision(1)}`);
        expect(text).toContain(`This Home: source revision ${revision(2)}`);
        expect(text).toContain("ui/opensteer");
        expect(text).toContain("branch custom;");
        expect(turn.status).toBe("completed");
        // Settings and agents see the task updating it.
        const web = (await uiState(host)).web;
        expect(web.active).toMatchObject({
          buildId: mine.buildId,
          compatible: false,
          behind: true,
        });
        expect(web.updateTaskId).toBe(taskId);

        // The build records what it was made from, so publishing the same dist again is refused:
        // the person keeps the standard interface, and the update is still the task's to finish.
        const again = await say(
          host,
          taskId,
          toolCall("opensteer_command", {
            command: { type: "ui.publish", platform: "web", path: "mine" },
          }),
        );
        expect(again.assistantText).toContain(`made for interface epoch ${interfaceEpoch}`);
        expect(await (await page(host)).text()).toContain("Standard Opensteer");
        expect((await uiState(host)).web).toMatchObject({
          active: { buildId: mine.buildId, compatible: false },
          builds: [{ buildId: mine.buildId }],
          updateTaskId: taskId,
        });
        expect(await updates(host)).toEqual([{ platform: "web", cause, threadId: taskId }]);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });

  it("starts nothing more for the same cause after another restart", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine");
        await publish(host, "mine");
        release.interfaceEpoch += 1;
        release.sourceRevision = revision(2);
        await host.restartHost();
        const cause = { kind: "epoch", epoch: release.interfaceEpoch } as const;
        const taskId = await startedTask(host, cause);

        // The same cause after another restart starts nothing more.
        await host.restartHost();
        expect(await updates(host)).toEqual([{ platform: "web", cause, threadId: taskId }]);
        expect(await updateTasks(host)).toEqual([taskId]);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });

  it("starts nothing more for the same cause after the person stops it and marks it Done", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine");
        await publish(host, "mine");
        release.interfaceEpoch += 1;
        release.sourceRevision = revision(2);
        await host.restartHost();
        const cause = { kind: "epoch", epoch: release.interfaceEpoch } as const;
        const taskId = await startedTask(host, cause);

        // Nor once the person has stopped it and marked it Done.
        unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "thread.stop",
            threadId: taskId,
            idempotencyKey: randomUUID(),
          }),
        );
        unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "thread.done.set",
            threadId: taskId,
            done: true,
            idempotencyKey: randomUUID(),
          }),
        );
        await host.restartHost();
        expect(await updates(host)).toEqual([{ platform: "web", cause, threadId: taskId }]);
        expect(await updateTasks(host)).toEqual([taskId]);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });
});

describe("starts an update when the Host API minimum rises past the active build, and a new one for each new cause", () => {
  it("starts an update task when the Host API minimum rises and refuses republishing the outdated build", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine");
        await publish(host, "mine");
        // The oldest Host API a Home accepts rises.
        release.hostApiVersion += 1;
        release.minimumHostApiVersion = release.hostApiVersion;
        await host.restartHost();
        const first = await startedTask(host, {
          kind: "minimum",
          minimumHostApiVersion: release.minimumHostApiVersion,
        });
        expect((await firstTurn(host, first)).turn.status).toBe("completed");
        // The same dist published again is still made for the older Host API.
        const again = await say(
          host,
          first,
          toolCall("opensteer_command", {
            command: { type: "ui.publish", platform: "web", path: "mine" },
          }),
        );
        expect(again.assistantText).toContain(`Opensteer API ${hostApiVersion}, which`);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });

  it("starts a new update task when a later release raises the Host API minimum again", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine");
        await publish(host, "mine");
        // The oldest Host API a Home accepts rises.
        release.hostApiVersion += 1;
        release.minimumHostApiVersion = release.hostApiVersion;
        await host.restartHost();
        const first = await startedTask(host, {
          kind: "minimum",
          minimumHostApiVersion: release.minimumHostApiVersion,
        });

        // A later release raises it again before the build was updated: a new cause, a new task.
        release.hostApiVersion += 1;
        release.minimumHostApiVersion = release.hostApiVersion;
        await host.restartHost();
        const second = await startedTask(host, {
          kind: "minimum",
          minimumHostApiVersion: release.minimumHostApiVersion,
        });
        expect(second).not.toBe(first);
        expect(await updateTasks(host)).toEqual([first, second]);
        expect((await uiState(host)).web.updateTaskId).toBe(second);
      },
      { uiRelease: release, engineArguments: engine },
    );
  });
});

it("starts the same update task from Settings and through the command door", async () => {
  await withSharedHome(async (host, home) => {
    const database = () => host.host.store.database;
    const ownerId = await ownerOf(host);
    await writeWeb(home, "door-mine", "Mine");
    const mine = await publish(host, "door-mine");
    const agentOf = (
      grant: Parameters<typeof connectAgent>[1],
      accessMode?: Parameters<typeof connectAgent>[2],
    ) =>
      connectAgent({ origin: host.hostOrigin, ownerId, store: host.host.store }, grant, accessMode);
    const ledger = async () =>
      (
        await database()
          .selectFrom("commands")
          .select("id")
          .where("type", "=", "ui.update")
          .execute()
      ).length;
    const ledgerBefore = await ledger();
    const tasksBefore = await updateTasks(host);

    // The person's Update in Settings.
    const started = unwrapRpcResult(await update(host));
    if (started.type !== "ui.update") throw new Error("Expected an update receipt");
    let nextTaskId: ThreadId | undefined;
    try {
      expect(started.platform).toBe("web");
      expect(await startedTask(host, null, mine.buildId)).toBe(started.taskId);
      expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
      expect((await ledger()) - ledgerBefore).toBe(1);

      // The person's own Run, at Full access, is admitted at once; its task is the one at work.
      const fromRun = await say(
        host,
        started.taskId,
        toolCall("opensteer_command", { command: { type: "ui.update", platform: "web" } }),
      );
      expect(fromRun.assistantText).not.toContain("failed");
      expect((await ledger()) - ledgerBefore).toBe(2);
      expect(await updateTasks(host)).toEqual([...tasksBefore, started.taskId]);

      // While it is at work, the person's Update again is answered with the same task.
      await send(host, started.taskId, "[[hold]]");
      await host.observe(
        async () => (await threadStatus(host, started.taskId)) === "running" || undefined,
        AbortSignal.timeout(60_000),
        "The update task never went back to work",
      );
      expect(unwrapRpcResult(await update(host))).toEqual(started);

      // A connection with the whole Home at Full access is admitted as for ui.publish, and gets
      // the update at work.
      const agent = await agentOf({ scope: "everything" });
      try {
        const result = await agent.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
          result: { type: "ui.update", platform: "web", taskId: started.taskId },
        });
      } finally {
        await agent.close();
      }
      // In an ask mode it asks, and approved it is answered the same: one update.
      const asking = await agentOf({ scope: "everything" }, "approval-required");
      try {
        const result = await asking.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "pending",
        });
      } finally {
        await asking.close();
      }
      const request = await database()
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .where("command", "is not", null)
        .executeTakeFirstOrThrow();
      expect(
        unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "request.command.approve",
            requestId: request.id,
            idempotencyKey: randomUUID(),
            expectedRevision: (await host.host.store.requests.revision(request.id))!,
          }),
        ),
      ).toMatchObject({ outcome: { status: "done", result: { type: "ui.update" } } });
      expect(await updates(host, mine.buildId)).toEqual([
        { platform: "web", cause: null, threadId: started.taskId },
      ]);
      expect(await updateTasks(host)).toEqual([...tasksBefore, started.taskId]);
      // Outside its grant, the interface does not exist.
      const selected = await agentOf({ scope: "selected", tasks: true, resources: [] });
      try {
        const result = await selected.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(JSON.stringify(result)).toContain("not_found");
      } finally {
        await selected.close();
      }

      // Once the person has stopped that task, Update starts a new one.
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "thread.stop",
          threadId: started.taskId,
          idempotencyKey: randomUUID(),
        }),
      );
      await host.observe(
        async () => (await threadStatus(host, started.taskId)) !== "running" || undefined,
        AbortSignal.timeout(60_000),
        "The update task never stopped",
      );
      const next = unwrapRpcResult(await update(host));
      if (next.type !== "ui.update") throw new Error("Expected an update receipt");
      nextTaskId = next.taskId;
      expect(next.taskId).not.toBe(started.taskId);
      expect(await updateTasks(host)).toEqual([...tasksBefore, started.taskId, next.taskId]);
      expect((await uiState(host)).web).toMatchObject({
        active: { buildId: mine.buildId },
        updateTaskId: next.taskId,
      });
    } finally {
      if (nextTaskId)
        await host.api["commands.dispatch"]({
          type: "thread.stop",
          threadId: nextTaskId,
          idempotencyKey: randomUUID(),
        });
    }
  });
});

describe("keeps every connection behind the replaced build, so each Disconnect still reverts it", () => {
  it("keeps the agent whose interface a big update's task rebuilds behind the new build", async () => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        const agent = await publishAs(host, home, "theirs", "Theirs", release);
        const theirs = (await uiState(host)).web.active!;
        expect(theirs.author).toMatchObject({ kind: "connection" });

        // A big update starts the person's task, which rebuilds and publishes it.
        release.interfaceEpoch += 1;
        await host.restartHost();
        const taskId = await startedTask(host, {
          kind: "epoch",
          epoch: release.interfaceEpoch,
        });
        expect((await firstTurn(host, taskId)).turn.status).toBe("completed");
        await writeWeb(home, "updated", "Theirs, updated", release);
        const published = await publishFromTask(host, taskId, "updated");
        expect(published.status).toBe("completed");
        expect(published.assistantText).not.toContain("failed");
        const updated = await activeBuild(host);
        expect(updated?.buildId).not.toBe(theirs.buildId);
        // It is still that agent's interface, not the person's.
        expect(updated).toMatchObject({
          publisherConnectionId: null,
          activatorConnectionId: null,
          carriedConnectionIds: [agent.id],
        });
        expect(await (await page(host)).text()).toContain("Theirs, updated");
        expect((await uiState(host)).web.active).toMatchObject({
          buildId: updated!.buildId,
          compatible: true,
          behind: false,
        });

        // So that agent's Disconnect puts the standard interface back.
        await disconnect(host, agent.id);
        expect((await uiState(host)).web.active).toBeNull();
        expect(await (await page(host)).text()).toContain("Standard Opensteer");
      },
      { uiRelease: release, engineArguments: engine },
    );
  });

  it("keeps the agent that made the person's interface active behind each build, not the one that asked", async () => {
    const release = shipped();
    await withSharedHome(async (host, home) => {
      // The person's own interface, which an agent made active: that agent stands behind each
      // build the update publishes, the second too. An agent that only asks for the update does
      // not: the update is the Home's work.
      await writeWeb(home, "again", "Again", release);
      const again = await publish(host, "again", false);
      const activator = await agentOf(host);
      const asker = await agentOf(host);
      let asked: ThreadId;
      try {
        const activated = await activator.call("opensteer_command", {
          command: { type: "ui.activate", platform: "web", buildId: again.buildId },
        });
        expect(activated.structuredContent, JSON.stringify(activated)).toMatchObject({
          status: "done",
        });
        const result = await asker.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
        });
        asked = (result.structuredContent as { result: { taskId: ThreadId } }).result.taskId;
      } finally {
        await activator.close();
        await asker.close();
      }
      expect((await firstTurn(host, asked)).turn.status).toBe("completed");
      for (const folder of ["asked", "asked-again"]) {
        await writeWeb(home, folder, folder, release);
        expect((await publishFromTask(host, asked, folder)).assistantText).not.toContain("failed");
        expect(await activeBuild(host)).toMatchObject({
          publisherConnectionId: null,
          activatorConnectionId: null,
          carriedConnectionIds: [activator.id],
        });
      }
      await disconnect(host, asker.id);
      expect(await (await page(host)).text()).toContain("asked-again");
      await disconnect(host, activator.id);
      expect((await uiState(host)).web.active).toBeNull();
    });
  });

  it("publishes nothing for an update of an interface whose agent was disconnected", async () => {
    const release = shipped();
    await withSharedHome(async (host, home) => {
      const third = await publishAs(host, home, "third", "Third", release);
      const started = unwrapRpcResult(await update(host));
      if (started.type !== "ui.update") throw new Error("Expected an update receipt");
      expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
      const before = (await uiState(host)).web;
      await disconnect(host, third.id);
      await writeWeb(home, "third-updated", "Third, updated", release);
      const refused = await publishFromTask(host, started.taskId, "third-updated");
      expect(refused.assistantText).toContain("disconnected");
      const after = (await uiState(host)).web;
      expect(after.active).toBeNull();
      expect(after.builds.map((build) => build.buildId)).toEqual(
        before.builds.map((build) => build.buildId),
      );
    });
  });
});

it("leaves the person on the interface they had when an update fails", async () => {
  await withSharedHome(async (host, home) => {
    await writeWeb(home, "fail-mine", "Mine");
    const mine = await publish(host, "fail-mine");
    const beforeBuilds = (await uiState(host)).web.builds.map((build) => build.buildId);
    const started = unwrapRpcResult(await update(host));
    if (started.type !== "ui.update") throw new Error("Expected an update receipt");
    expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
    // The rebuild publishes nothing it could not build.
    const missing = await say(
      host,
      started.taskId,
      toolCall("opensteer_command", {
        command: { type: "ui.publish", platform: "web", path: "no-such-build" },
      }),
    );
    expect(missing.assistantText).toContain("failed");
    // And the engine fails outright.
    const failed = await say(host, started.taskId, "[[fail]]");
    expect(failed.status).toBe("failed");
    const web = (await uiState(host)).web;
    expect(web.active).toMatchObject({ buildId: mine.buildId, compatible: true });
    expect(web.builds.map((build) => build.buildId)).toEqual(beforeBuilds);
    expect(web.updateTaskId).toBe(started.taskId);
    expect(await (await page(host)).text()).toContain("Mine");
  });
});

it("asks the person when an update cannot finish", async () => {
  await withSharedHome(async (host, home) => {
    const ownerId = await ownerOf(host);
    await writeWeb(home, "ask-mine", "Mine");
    const mine = await publish(host, "ask-mine");
    const started = unwrapRpcResult(await update(host));
    if (started.type !== "ui.update") throw new Error("Expected an update receipt");
    const { message, turn } = await firstTurn(host, started.taskId);
    expect(turn.status).toBe("completed");
    // The task is told to ask when it is stuck or the choice is the person's.
    const text = JSON.stringify(message.content);
    expect(text).toContain("When you cannot finish (you cannot find the source");
    expect(text).toContain("ask them with ask_person");

    // The agent cannot find the source: it asks, and the person sees it in Needs you.
    const asking = await send(
      host,
      started.taskId,
      toolCall("ask_person", {
        title: "Where is your interface's source?",
        detail: "It is not at ui/opensteer in Agent home.",
        questions: [
          {
            question: "Where is it?",
            options: [{ label: "In ui/mine" }, { label: "Start again from the standard one" }],
          },
        ],
      }),
    );
    const entry = await host.observe(
      async () =>
        (await needsYouPage(host.host.store.database, { userId: ownerId })).entries.find(
          ({ request }) =>
            request.kind === "person.question" && request.originatingThreadId === started.taskId,
        ),
      AbortSignal.timeout(60_000),
      "The update task's question never reached the person",
    );
    expect(entry.request.originatingThreadId).toBe(started.taskId);
    // Meanwhile the person keeps their interface.
    expect((await uiState(host)).web.active).toMatchObject({ buildId: mine.buildId });
    unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: entry.request.id,
        expectedRevision: (await host.host.store.requests.revision(entry.request.id))!,
        response: { kind: "form", answers: { question_1: ["In ui/mine"] } },
      }),
    );
    expect((await host.waitForInput(asking, AbortSignal.timeout(60_000))).status).toBe("completed");
  });
});

it("settles an update that cannot start yet as itself, and starts it once it can", async () => {
  await withHome(
    async (host, home) => {
      const ownerId = await ownerOf(host);
      await writeWeb(home, "mine", "Mine");
      await publish(host, "mine");
      const engineOn = async (enabled: boolean) =>
        unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "harness.enabled.set",
            environmentId: host.environmentId,
            harnessInstanceId: host.harnessInstanceId,
            enabled,
            idempotencyKey: randomUUID(),
          }),
        );
      // No AI account can run the task yet.
      await engineOn(false);
      const agent = await connectAgent(
        { origin: host.hostOrigin, ownerId, store: host.host.store },
        { scope: "everything" },
      );
      try {
        const result = await agent.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        const said = JSON.stringify(result);
        // A refusal with its message, not an effect that may have happened.
        expect(said).toContain("The update starts by itself once it can.");
        expect(said).toContain("conflict");
        expect(said).not.toContain("outcome_unknown");
      } finally {
        await agent.close();
      }
      expect(
        await host.host.store.database
          .selectFrom("commandAttempts")
          .select("state")
          .where("type", "=", "ui.update")
          .execute(),
      ).not.toContainEqual({ state: "unknown" });
      expect(await updateTasks(host)).toEqual([]);

      // Once an AI account can run it, the recorded update starts by itself.
      await engineOn(true);
      await host.restartHost();
      const taskId = await startedTask(host, null);
      expect(await updateTasks(host)).toEqual([taskId]);
    },
    { engineArguments: engine },
  );
});

it("records a refusal that will not clear on the update and does not try it again", async () => {
  await withSharedHome(async (host, home) => {
    await writeWeb(home, "refusal-mine", "Mine");
    const mine = await publish(host, "refusal-mine");
    // The same Home's builds judged by a release one interface epoch later, starting tasks
    // nowhere: a refusal that will not clear, then one that will.
    const directory = await mkdtemp(join(tmpdir(), "opensteer-ui-refusal-"));
    const startTask = vi.fn(async () => {
      throw new OpensteerError({ code: "not_found", message: "No such computer." });
    });
    const onError = vi.fn();
    const service = new UiBuildService({
      database: host.host.store.database,
      dataDirectory: directory,
      files: { list: vi.fn(), download: vi.fn() } as never,
      pages: { prepare: vi.fn() } as never,
      ownerTools: { callTool: vi.fn() },
      startTask,
      onError,
      release: { ...shipped(), interfaceEpoch: interfaceEpoch + 1 },
    });
    try {
      service.wakeUpdates();
      await service.updatesIdle();
      expect(startTask).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(
        await host.host.store.database
          .selectFrom("uiUpdates")
          .select(["threadId", "refusal"])
          .where("buildId", "=", mine.buildId)
          .execute(),
      ).toEqual([{ threadId: null, refusal: "No such computer." }]);
      service.wakeUpdates();
      await service.updatesIdle();
      expect(startTask).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
