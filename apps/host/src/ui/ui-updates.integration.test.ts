import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { unwrapRpcResult } from "@opensteer/client/host";
import type { ThreadId } from "@opensteer/core";
import {
  hostApiVersion,
  minimumHostApiVersion,
  minimumUiBuildApiVersion,
} from "@opensteer/deployment-authority";
import type { UiPlatform } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import {
  page,
  phoneBuild,
  publish,
  withHome,
  writeMobileExport,
} from "./ui-builds.test-support.js";
import { uiUpdateCause } from "./ui-updates.js";

/**
 * A custom interface is rebuilt by an ordinary task of the person's: the Home starts one when it
 * stops serving the active build for a reason a rebuild fixes, and offers one otherwise.
 */

// The engine answers the Home's first message, and acts on `[[call …]]` and `[[fail]]` after it.
const engine = ["--scenario=notifications", "--unique-threads"];
const title = { web: "Update the web interface", mobile: "Update the phone interface" } as const;

/** The shipped versions, which a test raises before restarting the Host. */
function shipped() {
  return {
    current: hostApiVersion,
    minimumHost: minimumHostApiVersion,
    minimumUi: minimumUiBuildApiVersion,
  };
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
function startedTask(host: PersonalRuntime, platform: UiPlatform, cause: string | null) {
  return host.observe(
    async () => {
      let query = host.host.store.database
        .selectFrom("uiUpdates")
        .select("threadId")
        .where("platform", "=", platform)
        .where("threadId", "is not", null);
      query = cause === null ? query.where("cause", "is", null) : query.where("cause", "=", cause);
      return (await query.executeTakeFirst())?.threadId ?? undefined;
    },
    AbortSignal.timeout(60_000),
    `No ${platform} update task started for ${cause ?? "the person's Update"}`,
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

/** The person writes in a task and its Run finishes. */
async function say(host: PersonalRuntime, threadId: ThreadId, text: string) {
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
  return host.waitForInput(sent.message.id, AbortSignal.timeout(60_000));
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

async function writeWeb(home: string, folder: string, text: string) {
  await mkdir(join(home, folder), { recursive: true });
  await writeFile(join(home, folder, "index.html"), `<!doctype html><title>${text}</title>`);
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

it("starts no update after an ordinary Home update, nor while the standard interface is active, and offers one", async () => {
  const versions = shipped();
  await withHome(
    async (host, home) => {
      // A release that raises the interface minimum, while the standard interface is active.
      versions.current += 1;
      versions.minimumUi = versions.current;
      await host.restartHost();
      expect(await updates(host)).toEqual([]);
      expect(await update(host)).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(await updateTasks(host, "web")).toEqual([]);

      // A custom interface, then an ordinary release: a newer Home, the same minimums.
      await writeWeb(home, "mine", "Mine");
      const mine = await publish(host, "mine");
      versions.current += 1;
      await host.restartHost();
      expect(await updates(host)).toEqual([]);
      expect(await updateTasks(host, "web")).toEqual([]);
      expect(await (await page(host)).text()).toContain("Mine");
      // Settings offers the update: the build is served, made for an earlier Opensteer.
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
            hostApiVersion: versions.current,
            platforms: { web: { active: { buildId: mine.buildId, behind: true } } },
          },
        });
      } finally {
        await agent.close();
      }
    },
    { uiVersions: versions, engineArguments: engine },
  );
});

it("starts one update task when the interface minimum rises past the active build, and never again for that cause", async () => {
  const versions = shipped();
  await withHome(
    async (host, home) => {
      await writeWeb(home, "mine", "Mine");
      const mine = await publish(host, "mine");
      // A big redesign: the release raises the interface minimum to its own version.
      versions.current += 1;
      versions.minimumUi = versions.current;
      await host.restartHost();
      const cause = `minimum:${versions.current}`;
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
      expect(text).toContain(`made before Opensteer API ${versions.current}`);
      expect(text).toContain(mine.buildId);
      expect(text).toContain("ui/opensteer");
      expect(text).toContain("branch custom.");
      expect(turn.status).toBe("completed");
      // Settings and agents see the task updating it.
      const web = (await uiState(host)).web;
      expect(web.active).toMatchObject({ buildId: mine.buildId, compatible: false, behind: true });
      expect(web.updateTaskId).toBe(taskId);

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
    { uiVersions: versions, engineArguments: engine },
  );
});

it("starts an update when the Host API minimum rises past the active build, and a new one for each new cause", async () => {
  const versions = shipped();
  await withHome(
    async (host, home) => {
      await writeWeb(home, "mine", "Mine");
      await publish(host, "mine");
      // The oldest Host API a Home accepts rises.
      versions.current += 1;
      versions.minimumHost = versions.current;
      await host.restartHost();
      const first = await startedTask(host, "web", `minimum:${versions.current}`);
      expect((await firstTurn(host, first)).turn.status).toBe("completed");

      // A later release raises it again before the build was updated: a new cause, a new task.
      versions.current += 1;
      versions.minimumHost = versions.current;
      await host.restartHost();
      const second = await startedTask(host, "web", `minimum:${versions.current}`);
      expect(second).not.toBe(first);
      expect(await updateTasks(host, "web")).toEqual([first, second]);
      expect((await uiState(host)).web.updateTaskId).toBe(second);
    },
    { uiVersions: versions, engineArguments: engine },
  );
});

it("starts an update when a phone reports a runtime the active mobile build was not made for", async () => {
  await withHome(
    async (host, home) => {
      // The phone the build was made for.
      expect(await phoneBuild(host, "rt-1")).toBeNull();
      await writeMobileExport(join(home, "export"));
      const published = unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "ui.publish",
          platform: "mobile",
          path: "export",
          runtimeVersions: { ios: "rt-1" },
          idempotencyKey: randomUUID(),
        }),
      );
      if (published.type !== "ui.publish") throw new Error("Expected a publication receipt");
      expect(await phoneBuild(host, "rt-1")).toBe(published.build.buildId);
      // A runtime the build names nothing for (Android) is no reason to rebuild it.
      await host.host.app.inject({
        method: "GET",
        url: "/v1/ui/mobile/expo/credential",
        headers: {
          cookie: host.sessionCookie,
          "expo-platform": "android",
          "expo-runtime-version": "rt-a",
        },
      });
      expect(await updates(host)).toEqual([]);

      // A store update: the phone now runs another runtime, and gets the stock interface.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      const taskId = await startedTask(host, "mobile", "runtime:ios:rt-2");
      const { message } = await firstTurn(host, taskId);
      const text = JSON.stringify(message.content);
      expect(text).toContain("ios runtime rt-2");
      expect(text).toContain("branch custom-mobile.");
      expect((await uiState(host)).mobile.updateTaskId).toBe(taskId);

      // Phones that report it again, or the runtime the build was made for, start nothing more.
      expect(await phoneBuild(host, "rt-2")).toBeNull();
      expect(await phoneBuild(host, "rt-1")).toBe(published.build.buildId);
      expect(
        await host.host.store.database
          .selectFrom("uiUpdates")
          .select(["platform", "cause"])
          .execute(),
      ).toEqual([{ platform: "mobile", cause: "runtime:ios:rt-2" }]);
      expect(await updateTasks(host, "mobile")).toEqual([taskId]);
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
      const agentOf = (grant: Parameters<typeof connectAgent>[1]) =>
        connectAgent({ origin: host.hostOrigin, ownerId, store: host.host.store }, grant);
      const ledger = async () =>
        (
          await database()
            .selectFrom("commands")
            .select("id")
            .where("type", "=", "ui.update")
            .execute()
        ).length;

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
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "thread.sendMessage",
          threadId: started.taskId,
          idempotencyKey: randomUUID(),
          delivery: "queue",
          content: [{ type: "text", text: "[[hold]]" }],
        }),
      );
      await host.observe(
        async () => (await threadStatus(host, started.taskId)) === "running" || undefined,
        AbortSignal.timeout(60_000),
        "The update task never went back to work",
      );
      expect(unwrapRpcResult(await update(host))).toEqual(started);

      // A connection, even with the whole Home at Full access, asks: the task is the person's,
      // beyond its Stop and Disconnect. Approved, it is the same door and the same task.
      const agent = await agentOf({ scope: "everything" });
      try {
        const result = await agent.call("opensteer_command", {
          command: { type: "ui.update", platform: "web" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "pending",
        });
      } finally {
        await agent.close();
      }
      const request = await database()
        .selectFrom("requests")
        .select("id")
        .where("status", "=", "pending")
        .where("command", "is not", null)
        .executeTakeFirstOrThrow();
      const approved = unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "request.command.approve",
          requestId: request.id,
          idempotencyKey: randomUUID(),
          expectedRevision: (await host.host.store.requests.revision(request.id))!,
        }),
      );
      expect(approved).toMatchObject({
        outcome: { status: "done", result: { type: "ui.update" } },
      });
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

it("keeps the replaced build's connection behind the updated one, so its Disconnect still reverts it", async () => {
  const versions = shipped();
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

      // A connected agent's interface.
      await writeWeb(home, "theirs", "Theirs");
      const agent = await agentOf();
      try {
        const result = await agent.call("opensteer_command", {
          command: { type: "ui.publish", platform: "web", path: "theirs" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
        });
      } finally {
        await agent.close();
      }
      const theirs = (await uiState(host)).web.active!;
      expect(theirs.author).toMatchObject({ kind: "connection" });

      // A big update starts the person's task, which rebuilds and publishes it.
      versions.current += 1;
      versions.minimumUi = versions.current;
      await host.restartHost();
      const taskId = await startedTask(host, "web", `minimum:${versions.current}`);
      expect((await firstTurn(host, taskId)).turn.status).toBe("completed");
      await writeWeb(home, "updated", "Theirs, updated");
      const published = await publishFromTask(taskId, "updated");
      expect(published.status).toBe("completed");
      expect(published.assistantText).not.toContain("failed");
      const updated = await host.host.store.database
        .selectFrom("uiBuilds")
        .select(["buildId", "publisherConnectionId", "activatorConnectionId"])
        .where("platform", "=", "web")
        .where("active", "=", true)
        .executeTakeFirstOrThrow();
      expect(updated.buildId).not.toBe(theirs.buildId);
      // It is still that agent's interface, not the person's.
      expect(updated).toMatchObject({
        publisherConnectionId: agent.id,
        activatorConnectionId: agent.id,
      });
      expect(await (await page(host)).text()).toContain("Theirs, updated");
      expect((await uiState(host)).web.active).toMatchObject({
        buildId: updated.buildId,
        compatible: true,
        behind: false,
      });

      // So that agent's Disconnect puts the standard interface back.
      await disconnect(agent.id);
      expect((await uiState(host)).web.active).toBeNull();
      expect(await (await page(host)).text()).toContain("Standard Opensteer");

      // An update of an interface whose agent was disconnected publishes nothing.
      const second = await agentOf();
      try {
        await writeWeb(home, "again", "Again");
        const result = await second.call("opensteer_command", {
          command: { type: "ui.publish", platform: "web", path: "again" },
        });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
          status: "done",
        });
      } finally {
        await second.close();
      }
      const started = unwrapRpcResult(await update(host));
      if (started.type !== "ui.update") throw new Error("Expected an update receipt");
      expect((await firstTurn(host, started.taskId)).turn.status).toBe("completed");
      const before = (await uiState(host)).web;
      await disconnect(second.id);
      const refused = await publishFromTask(started.taskId, "updated");
      expect(refused.assistantText).toContain("disconnected");
      const after = (await uiState(host)).web;
      expect(after.active).toBeNull();
      expect(after.builds.map((build) => build.buildId)).toEqual(
        before.builds.map((build) => build.buildId),
      );
    },
    { uiVersions: versions, engineArguments: engine },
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
