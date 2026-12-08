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
import { uiBuildStampPath, type UiPlatform } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { UiBuildService } from "./ui-build-service.js";
import {
  page,
  phoneBuild,
  publish,
  withHome,
  writeMobileExport,
} from "./ui-builds.test-support.js";
import { uiUpdateCause, type UiRelease } from "./ui-updates.js";

/**
 * A custom interface is rebuilt by an ordinary task of the person's: the Home starts one when it
 * stops serving the active build for a reason a rebuild fixes, and offers one otherwise.
 */

// The engine answers the Home's first message, and acts on `[[call …]]` and `[[fail]]` after it.
const engine = ["--scenario=notifications", "--unique-threads"];
const title = { web: "Update the web interface", mobile: "Update the phone interface" } as const;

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

function updates(host: PersonalRuntime) {
  return host.host.store.database
    .selectFrom("uiUpdates")
    .select(["platform", "cause", "threadId"])
    .orderBy("createdAt")
    .execute();
}

/** Every task the Home started to update a platform's interface. */
async function updateTasks(host: PersonalRuntime, platform: UiPlatform) {
  return (
    await host.host.store.database
      .selectFrom("threads")
      .select("id")
      .where("title", "=", title[platform])
      .orderBy("createdAt")
      .execute()
  ).map((row) => row.id);
}

/** The task the Home started for this cause, once it has one. */
function startedTask(host: PersonalRuntime, platform: UiPlatform, cause: UiUpdateCause | null) {
  return host.observe(
    async () => {
      let query = host.host.store.database
        .selectFrom("uiUpdates")
        .select("threadId")
        .where("platform", "=", platform)
        .where("threadId", "is not", null);
      query =
        cause === null
          ? query.where("cause", "is", null)
          : query.where("cause", "=", sql<UiUpdateCause>`${JSON.stringify(cause)}::jsonb`);
      return (await query.executeTakeFirst())?.threadId ?? undefined;
    },
    AbortSignal.timeout(60_000),
    `No ${platform} update task started for ${JSON.stringify(cause) ?? "the person's Update"}`,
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

function update(host: PersonalRuntime, platform: UiPlatform = "web") {
  return host.api["commands.dispatch"]({
    type: "ui.update",
    platform,
    idempotencyKey: randomUUID(),
  });
}

function activeBuild(host: PersonalRuntime, platform: UiPlatform = "web") {
  return host.host.store.database
    .selectFrom("uiBuilds")
    .select(["buildId", "publisherConnectionId", "activatorConnectionId", "carriedConnectionIds"])
    .where("platform", "=", platform)
    .where("active", "=", true)
    .executeTakeFirst();
}

it("starts no update after an ordinary Home update, nor while the standard interface is active, and offers one", async () => {
  const release = shipped();
  await withHome(
    async (host, home) => {
      // A release with a new interface epoch, while the standard interface is active.
      release.interfaceEpoch += 1;
      await host.restartHost();
      expect(await updates(host)).toEqual([]);
      expect(await update(host)).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(await updateTasks(host, "web")).toEqual([]);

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
      expect(await updateTasks(host, "web")).toEqual([]);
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

it("starts one update task when the interface epoch moves past the active build, and never again for that cause", async () => {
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
      const taskId = await startedTask(host, "web", cause);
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
        title: title.web,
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
      expect(web.active).toMatchObject({ buildId: mine.buildId, compatible: false, behind: true });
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

      // The same cause after another restart starts nothing more.
      await host.restartHost();
      expect(await updates(host)).toEqual([{ platform: "web", cause, threadId: taskId }]);
      expect(await updateTasks(host, "web")).toEqual([taskId]);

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
      expect(await updateTasks(host, "web")).toEqual([taskId]);
    },
    { uiRelease: release, engineArguments: engine },
  );
});

it("starts an update when the Host API minimum rises past the active build, and a new one for each new cause", async () => {
  const release = shipped();
  await withHome(
    async (host, home) => {
      await writeWeb(home, "mine", "Mine");
      await publish(host, "mine");
      // The oldest Host API a Home accepts rises.
      release.hostApiVersion += 1;
      release.minimumHostApiVersion = release.hostApiVersion;
      await host.restartHost();
      const first = await startedTask(host, "web", {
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

      // A later release raises it again before the build was updated: a new cause, a new task.
      release.hostApiVersion += 1;
      release.minimumHostApiVersion = release.hostApiVersion;
      await host.restartHost();
      const second = await startedTask(host, "web", {
        kind: "minimum",
        minimumHostApiVersion: release.minimumHostApiVersion,
      });
      expect(second).not.toBe(first);
      expect(await updateTasks(host, "web")).toEqual([first, second]);
      expect((await uiState(host)).web.updateTaskId).toBe(second);
    },
    { uiRelease: release, engineArguments: engine },
  );
});

it("starts an update when phones run a runtime the active mobile build was not made for", async () => {
  await withHome(
    async (host, home) => {
      const report = (platform: "ios" | "android", runtimeVersion: string) =>
        host.host.app.inject({
          method: "GET",
          url: "/v1/ui/mobile/expo/credential",
          headers: {
            cookie: host.sessionCookie,
            "expo-platform": platform,
            "expo-runtime-version": runtimeVersion,
          },
        });
      const publishMobile = async (folder: string, ios: string) => {
        await writeMobileExport(join(home, folder));
        const published = unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "ui.publish",
            platform: "mobile",
            path: folder,
            runtimeVersions: { ios },
            idempotencyKey: randomUUID(),
          }),
        );
        if (published.type !== "ui.publish") throw new Error("Expected a publication receipt");
        return published.build;
      };
      // The phone the build was made for.
      expect(await phoneBuild(host, "rt-1")).toBeNull();
      const built = await publishMobile("export", "rt-1");
      expect(await phoneBuild(host, "rt-1")).toBe(built.buildId);
      // A runtime the build names nothing for (Android) is no reason to rebuild it: the one update
      // below is all there is.
      await report("android", "rt-a");

      // A store update: the phone now runs another runtime, and gets the stock interface.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      const cause = { kind: "runtime", platform: "ios", runtimeVersion: "rt-2" } as const;
      const taskId = await startedTask(host, "mobile", cause);
      const { message } = await firstTurn(host, taskId);
      const text = JSON.stringify(message.content);
      expect(text).toContain("ios runtime rt-2");
      expect(text).toContain("branch custom-mobile;");
      expect((await uiState(host)).mobile.updateTaskId).toBe(taskId);

      expect(await updates(host)).toEqual([{ platform: "mobile", cause, threadId: taskId }]);

      // Phones that report it again, or the runtime the build was made for, start nothing more.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      expect(await phoneBuild(host, "rt-1")).toBe(built.buildId);

      // Activating a build made for another runtime than phones ran last (rt-1) starts its
      // update: the one more there is. A restart first settles what the reports woke, so the
      // activation is all that is left to look.
      await host.restartHost();
      expect(await updates(host)).toEqual([{ platform: "mobile", cause, threadId: taskId }]);
      await publishMobile("other", "rt-3");
      const later = { kind: "runtime", platform: "ios", runtimeVersion: "rt-1" } as const;
      const activated = await startedTask(host, "mobile", later);
      expect(await updates(host)).toEqual([
        { platform: "mobile", cause, threadId: taskId },
        { platform: "mobile", cause: later, threadId: activated },
      ]);
      expect(await updateTasks(host, "mobile")).toEqual([taskId, activated]);
    },
    { engineArguments: engine },
  );
});

it("starts the same update task from Settings and through the command door", async () => {
  await withHome(
    async (host, home) => {
      const database = () => host.host.store.database;
      const ownerId = await ownerOf(host);
      await writeWeb(home, "mine", "Mine");
      const mine = await publish(host, "mine");
      const agentOf = (
        grant: Parameters<typeof connectAgent>[1],
        accessMode?: Parameters<typeof connectAgent>[2],
      ) =>
        connectAgent(
          { origin: host.hostOrigin, ownerId, store: host.host.store },
          grant,
          accessMode,
        );
      const ledger = async () =>
        (
          await database()
            .selectFrom("commands")
            .select("id")
            .where("type", "=", "ui.update")
            .execute()
        ).length;
      const requesters = async () =>
        (
          await database()
            .selectFrom("uiUpdates")
            .select("requesterConnectionIds")
            .executeTakeFirstOrThrow()
        ).requesterConnectionIds;

      // The person's Update in Settings.
      const started = unwrapRpcResult(await update(host));
      if (started.type !== "ui.update") throw new Error("Expected an update receipt");
      expect(started.platform).toBe("web");
      expect(await startedTask(host, "web", null)).toBe(started.taskId);
      expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
      expect(await ledger()).toBe(1);

      // The person's own Run, at Full access, is admitted at once; its task is the one at work.
      const fromRun = await say(
        host,
        started.taskId,
        toolCall("opensteer_command", { command: { type: "ui.update", platform: "web" } }),
      );
      expect(fromRun.assistantText).not.toContain("failed");
      expect(await ledger()).toBe(2);
      expect(await updateTasks(host, "web")).toEqual([started.taskId]);

      // While it is at work, the person's Update again is answered with the same task.
      await send(host, started.taskId, "[[hold]]");
      await host.observe(
        async () => (await threadStatus(host, started.taskId)) === "running" || undefined,
        AbortSignal.timeout(60_000),
        "The update task never went back to work",
      );
      expect(unwrapRpcResult(await update(host))).toEqual(started);

      // A connection with the whole Home at Full access is admitted as for ui.publish, and is
      // recorded on the update it gets.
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
      expect(await requesters()).toEqual([agent.id]);
      // In an ask mode it asks, and approved it is recorded the same.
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
      expect(await requesters()).toEqual([agent.id, asking.id].sort());
      expect(await updates(host)).toEqual([
        { platform: "web", cause: null, threadId: started.taskId },
      ]);
      expect(await updateTasks(host, "web")).toEqual([started.taskId]);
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
      expect(next.taskId).not.toBe(started.taskId);
      expect(await updateTasks(host, "web")).toEqual([started.taskId, next.taskId]);
      expect((await uiState(host)).web).toMatchObject({
        active: { buildId: mine.buildId },
        updateTaskId: next.taskId,
      });
    },
    { engineArguments: engine },
  );
});

it("keeps every connection behind the replaced build and the agent that asked, so each Disconnect still reverts it", async () => {
  const release = shipped();
  await withHome(
    async (host, home) => {
      const ownerId = await ownerOf(host);
      const agentOf = () =>
        connectAgent(
          { origin: host.hostOrigin, ownerId, store: host.host.store },
          { scope: "everything" },
        );
      const disconnect = async (connectionId: string) =>
        unwrapRpcResult(
          await host.api["commands.dispatch"]({
            type: "connection.revoke",
            connectionId,
            idempotencyKey: randomUUID(),
          }),
        );
      const publishFromTask = (taskId: ThreadId, path: string) =>
        say(
          host,
          taskId,
          toolCall("opensteer_command", {
            command: { type: "ui.publish", platform: "web", path },
          }),
        );
      /** A connected agent's interface, published through the door. */
      const publishAs = async (folder: string, text: string) => {
        await writeWeb(home, folder, text, release);
        const agent = await agentOf();
        try {
          const result = await agent.call("opensteer_command", {
            command: { type: "ui.publish", platform: "web", path: folder },
          });
          expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
            status: "done",
          });
        } finally {
          await agent.close();
        }
        return agent;
      };

      const agent = await publishAs("theirs", "Theirs");
      const theirs = (await uiState(host)).web.active!;
      expect(theirs.author).toMatchObject({ kind: "connection" });

      // A big update starts the person's task, which rebuilds and publishes it.
      release.interfaceEpoch += 1;
      await host.restartHost();
      const taskId = await startedTask(host, "web", {
        kind: "epoch",
        epoch: release.interfaceEpoch,
      });
      expect((await firstTurn(host, taskId)).turn.status).toBe("completed");
      await writeWeb(home, "updated", "Theirs, updated", release);
      const published = await publishFromTask(taskId, "updated");
      expect(published.status).toBe("completed");
      expect(published.assistantText).not.toContain("failed");
      const updated = await activeBuild(host);
      expect(updated?.buildId).not.toBe(theirs.buildId);
      // It is still that agent's interface, not the person's.
      expect(updated).toMatchObject({
        publisherConnectionId: agent.id,
        activatorConnectionId: agent.id,
        carriedConnectionIds: [],
      });
      expect(await (await page(host)).text()).toContain("Theirs, updated");
      expect((await uiState(host)).web.active).toMatchObject({
        buildId: updated!.buildId,
        compatible: true,
        behind: false,
      });

      // So that agent's Disconnect puts the standard interface back.
      await disconnect(agent.id);
      expect((await uiState(host)).web.active).toBeNull();
      expect(await (await page(host)).text()).toContain("Standard Opensteer");

      // An agent that asks for an update stands behind the build it publishes: its Disconnect
      // reverts it, even with the agent behind the replaced build still connected.
      const second = await publishAs("again", "Again");
      const asker = await agentOf();
      let asked: ThreadId;
      try {
        const result = await asker.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
        });
        asked = (result.structuredContent as { result: { taskId: ThreadId } }).result.taskId;
      } finally {
        await asker.close();
      }
      expect((await firstTurn(host, asked)).turn.status).toBe("completed");
      await writeWeb(home, "asked", "Asked for", release);
      expect((await publishFromTask(asked, "asked")).assistantText).not.toContain("failed");
      expect(await activeBuild(host)).toMatchObject({
        publisherConnectionId: second.id,
        activatorConnectionId: second.id,
        carriedConnectionIds: [asker.id],
      });
      await disconnect(asker.id);
      expect((await uiState(host)).web.active).toBeNull();

      // An update of an interface whose agent was disconnected publishes nothing.
      const third = await publishAs("third", "Third");
      const started = unwrapRpcResult(await update(host));
      if (started.type !== "ui.update") throw new Error("Expected an update receipt");
      expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
      const before = (await uiState(host)).web;
      await disconnect(third.id);
      const refused = await publishFromTask(started.taskId, "updated");
      expect(refused.assistantText).toContain("disconnected");
      const after = (await uiState(host)).web;
      expect(after.active).toBeNull();
      expect(after.builds.map((build) => build.buildId)).toEqual(
        before.builds.map((build) => build.buildId),
      );

      // An agent that asked for an update and was disconnected before it published is dropped
      // from it: the update still publishes, and its build carries no connection.
      await writeWeb(home, "mine", "Mine", release);
      const mine = await publish(host, "mine");
      const leaver = await agentOf();
      let left: ThreadId;
      try {
        const result = await leaver.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
        });
        left = (result.structuredContent as { result: { taskId: ThreadId } }).result.taskId;
      } finally {
        await leaver.close();
      }
      expect((await firstTurn(host, left)).turn.status).toBe("completed");
      await disconnect(leaver.id);
      expect((await uiState(host)).web.active).toMatchObject({ buildId: mine.buildId });
      expect(
        await host.host.store.database
          .selectFrom("uiUpdates")
          .select("requesterConnectionIds")
          .where("threadId", "=", left)
          .executeTakeFirstOrThrow(),
      ).toEqual({ requesterConnectionIds: [] });
      await writeWeb(home, "left", "Left", release);
      expect((await publishFromTask(left, "left")).assistantText).not.toContain("failed");
      expect(await activeBuild(host)).toMatchObject({
        buildId: expect.not.stringMatching(mine.buildId),
        publisherConnectionId: null,
        activatorConnectionId: null,
        carriedConnectionIds: [],
      });
      expect(await (await page(host)).text()).toContain("Left");
    },
    { uiRelease: release, engineArguments: engine },
  );
});

it("leaves the person on the interface they had when an update fails", async () => {
  await withHome(
    async (host, home) => {
      await writeWeb(home, "mine", "Mine");
      const mine = await publish(host, "mine");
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
      expect(web.builds.map((build) => build.buildId)).toEqual([mine.buildId]);
      expect(web.updateTaskId).toBe(started.taskId);
      expect(await (await page(host)).text()).toContain("Mine");
    },
    { engineArguments: engine },
  );
});

it("asks the person when an update cannot finish", async () => {
  await withHome(
    async (host, home) => {
      const ownerId = await ownerOf(host);
      await writeWeb(home, "mine", "Mine");
      const mine = await publish(host, "mine");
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
            ({ request }) => request.kind === "person.question",
          ),
        AbortSignal.timeout(60_000),
        "The update task's question never reached the person",
      );
      expect(entry.originThreadId).toBe(started.taskId);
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
      expect((await host.waitForInput(asking, AbortSignal.timeout(60_000))).status).toBe(
        "completed",
      );
    },
    { engineArguments: engine },
  );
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
      expect(await updateTasks(host, "web")).toEqual([]);

      // Once an AI account can run it, the recorded update starts by itself.
      await engineOn(true);
      await host.restartHost();
      const taskId = await startedTask(host, "web", null);
      expect(await updateTasks(host, "web")).toEqual([taskId]);
    },
    { engineArguments: engine },
  );
});

it("records a refusal that will not clear on the update and does not try it again", async () => {
  await withHome(
    async (host, home) => {
      await writeWeb(home, "mine", "Mine");
      await publish(host, "mine");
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
            .execute(),
        ).toEqual([{ threadId: null, refusal: "No such computer." }]);
        service.wakeUpdates();
        await service.updatesIdle();
        expect(startTask).toHaveBeenCalledTimes(1);
      } finally {
        await service.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    { engineArguments: engine },
  );
});
