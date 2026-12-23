import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelSelectionSchema, type RunId, type ThreadId } from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { PersonalSettingsViewSchema } from "@opensteer/protocol";
import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";
import type { VerticalStack } from "./vertical-stack.test-support.js";

/*
 * An app that has not updated yet, on this Home. It speaks API 80 as released: it opens a task and
 * then sends the first message, names the session a change of model leaves, and reads how much
 * waits by its old name. Each step is what `0.2.85` sends, against the real Host and Runner.
 */
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// It needs a database, which the integration runner provides.
const integration = databaseUrl ? describe : describe.skip;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const selection = (effort: string) =>
  ModelSelectionSchema.parse({ modelId: "gpt-5.6-sol", options: { effort }, providerId: "openai" });

integration("A released app on this Home", () => {
  let stack: VerticalStack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  it(
    "opens a task, talks in it, changes its model and starts fresh",
    { timeout: 120_000 },
    async () => {
      const captureFile = join(await mkdtemp(join(tmpdir(), "released-app-")), "capture.jsonl");
      const active = (stack = await startPersonalVertical({
        catalogTimeoutMs: 30_000,
        databaseUrl: databaseUrl!,
        harnessInstance: {
          config: {},
          driverKind: "codex",
          sourceId: "openai",
          stateKind: "isolated",
        },
        harnesses: () => {
          const registry = new HarnessRegistry();
          registry.registerDriver(
            new CodexHarnessDriver({
              launch: {
                arguments: [fakeCodex, "--scenario=vertical", `--capture=${captureFile}`],
                executable: process.execPath,
              },
            }),
          );
          return registry;
        },
        runTimeoutMs: 60_000,
      }));
      // API 80 read the same settings object without the new field, ignoring unknown keys.
      const settings = await active.api["resources.detail.get"]({ kind: "settings" });
      if (!settings.ok || settings.data.data.kind !== "settings")
        throw new Error("Missing settings");
      const releasedSettings = PersonalSettingsViewSchema.unwrap().omit({ aiSetup: true });
      const current = settings.data.data.settings;
      expect(current?.aiSetup).toBe("done");
      const previous = releasedSettings.parse(current);
      expect(previous.ownerId).toBe(current?.ownerId);
      expect(previous).not.toHaveProperty("aiSetup");

      const dispatch = async <Type extends string>(
        command: { readonly type: Type } & Readonly<Record<string, unknown>>,
      ) => {
        const answer = await active.api["commands.dispatch"](command as never);
        if (!answer.ok) throw new Error(`${command.type}: ${JSON.stringify(answer.error)}`);
        return answer.data as Extract<typeof answer.data, { readonly type: Type }>;
      };

      const create = {
        type: "thread.create" as const,
        accessMode: "full-access",
        environmentId: active.environmentId,
        generateTitle: true,
        harnessInstanceId: active.harnessInstanceId,
        idempotencyKey: randomUUID(),
        modelSelection: selection("low"),
        title: "First question",
      };
      const opened = await dispatch(create);
      expect(opened).toMatchObject({ thread: { status: "idle" }, wasDuplicate: false });
      // Its answer was lost, so the app asks again.
      expect(await dispatch(create)).toMatchObject({
        thread: { id: opened.thread.id },
        wasDuplicate: true,
      });
      const threadId = opened.thread.id;

      const say = async (text: string) => {
        const sent = await dispatch({
          type: "thread.sendMessage" as const,
          content: [{ type: "text", text }],
          idempotencyKey: randomUUID(),
          threadId,
        });
        await ended(active, sent.run!.id);
        return sessionOf(active, threadId);
      };
      const first = await say("First question");
      expect(await say("Second question")).toBe(first);

      const update = {
        type: "thread.execution.update" as const,
        harnessInstanceId: active.harnessInstanceId,
        modelSelection: selection("high"),
        threadId,
      };
      await dispatch({ ...update, idempotencyKey: randomUUID() });
      expect(await say("Third question")).toBe(first);

      // Start fresh, against the session the app shows.
      await dispatch({
        ...update,
        continuation: { expectedProviderSessionId: first },
        idempotencyKey: randomUUID(),
      });
      expect(await say("Fourth question")).not.toBe(first);
      const turns = parseCaptureJsonl<{ method?: string; params?: { effort?: string } }>(
        await readFile(captureFile, "utf8"),
      ).filter(({ method }) => method === "turn/start");
      expect(turns.map(({ params }) => params?.effort).slice(-2)).toEqual(["high", "high"]);

      const waiting = await active.api["attention.get"]({});
      expect(waiting).toMatchObject({ ok: true, data: { needsYou: 0 } });
      expect(await active.api["needsYou.get"]({ limit: 50 })).toMatchObject({
        ok: true,
        data: { count: 0, entries: [], window: { hasMore: false, nextBefore: null } },
      });
      const shell = await active.api["personal.shell.get"]({});
      expect(shell).toMatchObject({
        ok: true,
        data: { attention: [], attentionHasMore: false, counts: { needsYouCount: 0 } },
      });
    },
  );
});

const ended = (active: VerticalStack, runId: RunId) =>
  vi.waitFor(
    async () =>
      expect(
        await active.host.store.database
          .selectFrom("runs")
          .select(["status", "failure"])
          .where("id", "=", runId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ failure: null, status: "completed" }),
    { interval: 100, timeout: 30_000 },
  );

const sessionOf = async (active: VerticalStack, threadId: ThreadId) =>
  (
    await active.host.store.database
      .selectFrom("providerSessions")
      .select("id")
      .where("threadId", "=", threadId)
      .where("active", "=", true)
      .executeTakeFirstOrThrow()
  ).id;
