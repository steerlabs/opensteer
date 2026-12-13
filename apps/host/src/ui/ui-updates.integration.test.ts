import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { unwrapRpcResult } from "@opensteer/client/host";
import { type ThreadId } from "@opensteer/core";
import { needsYouPage } from "@opensteer/database";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { uiBuildStampPath } from "@opensteer/protocol";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";

import {
  activate,
  writePreview,
  page,
  publish,
  startHome,
  withHome,
  type StartedUiHome,
} from "./ui-builds.test-support.js";
import { uiUpdateCause, type UiRelease } from "./ui-updates.js";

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
  await writePreview(join(home, folder));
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
  const draft = (await uiState(host)).web.builds[0]!;
  expect(draft.draft).toBe(true);
  await activate(host, draft.buildId);
  return agent;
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

it.each(["epoch", "minimum"])(
  "falls back silently on a changed %s and starts only on request",
  async (kind) => {
    const release = shipped();
    await withHome(
      async (host, home) => {
        await writeWeb(home, "mine", "Mine", release);
        const mine = await publish(host, "mine");
        if (kind === "epoch") release.interfaceEpoch++;
        else release.minimumHostApiVersion = ++release.hostApiVersion;
        await host.restartHost();
        expect(await updates(host)).toEqual([]);
        expect(await updateTasks(host)).toEqual([]);
        expect(await (await page(host)).text()).toContain("Standard Opensteer");
        const request = "Keep my team sidebar";
        const command = {
          type: "ui.update" as const,
          platform: "web" as const,
          request,
          expectedActiveBuildId: mine.buildId,
          idempotencyKey: randomUUID(),
        };
        const [first, again] = await Promise.all([
          host.api["commands.dispatch"](command),
          host.api["commands.dispatch"](command),
        ]);
        const result = unwrapRpcResult(first);
        expect(unwrapRpcResult(again)).toEqual(result);
        if (result.type !== "ui.update") throw new Error("Missing update receipt");
        const { message, input } = await firstTurn(host, result.taskId);
        expect(input.authoritySource).toMatchObject({ kind: "platform", cause: uiUpdateCause });
        expect(JSON.stringify(message.content)).toContain(request);
        expect(await updateTasks(host)).toEqual([result.taskId]);
        expect((await uiState(host)).web.active?.compatible).toBe(false);
        await writeWeb(home, "fixed", "Fixed", release);
        await publishFromTask(host, result.taskId, "fixed");
        const draft = (await uiState(host)).web.builds[0]!;
        expect(draft).toMatchObject({
          draft: true,
          review: { taskId: result.taskId, hasPreview: true, replaces: mine.buildId },
        });
        expect(await (await page(host)).text()).toContain("Standard Opensteer");
        const preview = unwrapRpcResult(
          await host.api["ui.get"]({ previewBuildId: draft.buildId }),
        );
        expect(preview.preview?.png).toMatch(/^iVBOR/u);
        await activate(host, draft.buildId);
        expect(await (await page(host)).text()).toContain("Fixed");
        await host.restartHost();
        expect(await updateTasks(host)).toEqual([result.taskId]);
      },
      { uiRelease: release, engineArguments: engine },
    );
  },
);
it("rejects stale drafts, stale starts and agent activation, including full access", async () => {
  await withSharedHome(async (host, home) => {
    await writeWeb(home, "base", "Base");
    const base = await publish(host, "base");
    const draft = await publish(host, "base", false);
    const agent = await agentOf(host);
    try {
      await rm(join(home, "base", "opensteer-preview.png"));
      const missing = await agent.call("opensteer_command", {
        command: { type: "ui.publish", platform: "web", path: "base" },
      });
      expect(JSON.stringify(missing)).toContain("opensteer-preview.png");
      await writePreview(join(home, "base"));
      for (const command of [
        { type: "ui.activate", platform: "web", buildId: draft.buildId },
        { type: "ui.publish", platform: "web", path: "base", activate: true },
        { type: "ui.update", platform: "web" },
      ]) {
        const reply = await agent.call("opensteer_command", { command });
        expect(reply.structuredContent).not.toMatchObject({ status: "done" });
        expect((await uiState(host)).web.active?.buildId).toBe(base.buildId);
      }
    } finally {
      await agent.close();
    }
    await publish(host, "base");
    await expect(activate(host, draft.buildId)).rejects.toThrow(/different selection/u);
    expect(
      await host.api["commands.dispatch"]({
        type: "ui.activate",
        platform: "web",
        buildId: null,
        expectedActiveBuildId: base.buildId,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false });
    expect(
      await host.api["commands.dispatch"]({
        type: "ui.update",
        platform: "web",
        expectedActiveBuildId: base.buildId,
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false });
  });
});
it("carries the publisher through a reviewed update and reverts on disconnect", async () => {
  await withSharedHome(async (host, home) => {
    const agent = await publishAs(host, home, "external", "External", shipped());
    const r = unwrapRpcResult(await update(host));
    if (r.type !== "ui.update") throw new Error("Expected update");
    await firstTurn(host, r.taskId);
    await publishFromTask(host, r.taskId, "external");
    const draft = (await uiState(host)).web.builds[0]!;
    expect(draft.draft).toBe(true);
    await activate(host, draft.buildId);

    // The owner can ask for another adjustment in the same conversation after applying.
    await writeWeb(home, "adjusted", "Adjusted");
    const result = await publishFromTask(host, r.taskId, "adjusted");
    expect(result.assistantText).not.toContain("failed");
    const web = (await uiState(host)).web;
    expect(web.active?.buildId).toBe(draft.buildId);
    const next = web.builds[0]!;
    expect(next).toMatchObject({
      draft: true,
      review: { taskId: r.taskId, replaces: draft.buildId },
    });
    await activate(host, next.buildId);
    await disconnect(host, agent.id);
    expect((await uiState(host)).web.active).toBeNull();
    await expect(activate(host, next.buildId)).rejects.toThrow(/connected/u);
  });
});
it("withdraws the restore shortcut when the publisher disconnects while Standard is active", async () => {
  await withSharedHome(async (host, home) => {
    const agent = await publishAs(host, home, "remembered", "Previously approved", shipped());
    const build = (await uiState(host)).web.active!;
    await activate(host, null);
    expect((await uiState(host)).web.restoreBuildId).toBe(build.buildId);
    await disconnect(host, agent.id);
    const web = (await uiState(host)).web;
    expect(web.active).toBeNull();
    expect(web.restoreBuildId).toBeUndefined();
    await expect(activate(host, build.buildId)).rejects.toThrow(/connected/u);
  });
});
it("rejects a late update after the person has chosen another interface", async () => {
  await withSharedHome(async (host, home) => {
    await writeWeb(home, "prior", "Prior");
    await publish(host, "prior");
    const started = unwrapRpcResult(await update(host));
    if (started.type !== "ui.update") throw new Error("Expected an update receipt");
    await firstTurn(host, started.taskId);
    await writeWeb(home, "replacement", "Replacement");
    const current = await publish(host, "replacement");
    const result = await publishFromTask(host, started.taskId, "prior");
    expect(result.assistantText).toContain("failed");
    const web = (await uiState(host)).web;
    expect(web.active?.buildId).toBe(current.buildId);
    expect(web.builds.some((build) => build.review?.taskId === started.taskId)).toBe(false);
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
    expect(text).toContain("If a visible design decision is unclear");
    expect(text).toContain("ask with ask_person");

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
    // A second device starting an update while a choice is pending opens this same task.
    expect(unwrapRpcResult(await update(host))).toEqual(started);
    expect((await uiState(host)).web.updateRunning).toBe(true);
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

it("does not queue an update behind a missing AI account", async () => {
  await withHome(
    async (host, home) => {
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
      expect(await update(host)).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(await updateTasks(host)).toEqual([]);

      await engineOn(true);
      await host.restartHost();
      expect(await updateTasks(host)).toEqual([]);
      expect(await update(host)).toMatchObject({ ok: true });
      expect(await updateTasks(host)).toHaveLength(1);
    },
    { engineArguments: engine },
  );
});
