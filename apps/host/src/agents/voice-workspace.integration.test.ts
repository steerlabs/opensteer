import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { taskList } from "@opensteer/client/host";
import { voiceAccountEligible } from "@opensteer/client/voice";
import { voiceCallSeed, voiceModelSelection, type RunId } from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import type { RpcResult } from "@opensteer/protocol";
import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import { expect, it, onTestFinished, vi } from "vitest";
import { openVerticalViewer, startVerticalStack } from "./vertical-stack.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const wait = { timeout: 10_000 };

function success<T>(result: RpcResult<T, { message: string }>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

it.skipIf(!databaseUrl)(
  "keeps the visible task in place through a Voice call, hang-up and redial",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-voice-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const capture = join(directory, "engine.jsonl");
    const harnesses = new HarnessRegistry();
    harnesses.registerDriver(
      new CodexHarnessDriver({
        launch: {
          executable: process.execPath,
          arguments: [fakeCodex, "--scenario=voice-note", `--capture=${capture}`],
        },
      }),
    );
    const stack = await startVerticalStack({
      catalogTimeoutMs: 15_000,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses,
      runTimeoutMs: 30_000,
    });
    onTestFinished(() => stack.close());
    const taskId = await stack.createThread({
      modelSelection: voiceModelSelection(stack.catalog)!,
      title: "Reading list",
    });
    const viewer = await openVerticalViewer(stack, taskId);
    onTestFinished(() => viewer.dispose());
    const { rpc } = viewer;
    const account = {
      environmentId: stack.environmentId,
      harnessInstanceId: stack.harnessInstanceId,
    };
    const tasks = () => {
      const { working, ready, done } = taskList(viewer.getSnapshot());
      return [...working, ...ready, ...done].map((row) => row.threadId);
    };
    await vi.waitFor(() => {
      const snapshot = viewer.getSnapshot();
      expect(snapshot.personalSettings?.voiceThreadId).toBeNull();
      expect(voiceAccountEligible(snapshot, account.harnessInstanceId)).toBe(true);
      expect(tasks()).toEqual([taskId]);
    }, wait);

    // The original viewer must learn about Voice from live settings, without reloading.
    const { threadId } = success(await rpc["voice.open"](account));
    expect(threadId).not.toBe(taskId);
    await vi.waitFor(() => {
      const snapshot = viewer.getSnapshot();
      expect(snapshot.voiceThreadId).toBe(threadId);
      expect(snapshot.personalSettings?.ownerId).toBe(snapshot.user?.id);
      expect(snapshot.personalSettings?.voiceHistories).toEqual([
        { id: threadId, createdAt: expect.any(String), removed: false },
      ]);
    }, wait);
    onTestFinished(viewer.observeThread(threadId));
    const messages = () =>
      viewer
        .getThreadTranscript(threadId)
        ?.getSnapshot()
        .entries.flatMap((entry) =>
          entry.kind === "message" && entry.body !== voiceCallSeed
            ? [{ runId: entry.runId, kind: entry.messageKind, text: entry.body }]
            : [],
        ) ?? [];
    const exchange = (runId: RunId) => [
      { runId, kind: "input", text: "user words" },
      { runId, kind: "assistant", text: "the reply" },
    ];

    async function dial() {
      const sessionId = crypto.randomUUID();
      const call = success(
        await rpc["voice.start"]({ ...account, sessionId, workspace: true, offer: "fake-offer" }),
      );
      expect(call).toMatchObject({ answer: "fake-answer", threadId });
      success(await rpc["voice.renew"]({ sessionId }));
      return { runId: call.runId, sessionId };
    }
    async function hangUp({ runId, sessionId }: { runId: RunId; sessionId: string }) {
      success(await rpc["voice.stop"]({ sessionId }));
      await vi.waitFor(async () => {
        const run = await stack.host.store.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", runId)
          .executeTakeFirstOrThrow();
        expect(run.status).toBe("interrupted");
      }, wait);
    }
    const first = await dial();
    await vi.waitFor(() => expect(messages()).toEqual(exchange(first.runId)), wait);
    expect(tasks()).toEqual([taskId]);
    success(
      await rpc["voice.context"]({
        sessionId: first.sessionId,
        view: { threadId: taskId, tabId: null, screen: "task" },
      }),
    );
    // The fixture holds the reply in progress until it hears "finish the turn".
    success(
      await rpc["voice.say"]({ sessionId: first.sessionId, id: "finish", text: "finish the turn" }),
    );
    await vi.waitFor(async () => {
      const frames = parseCaptureJsonl<{
        method?: string;
        params?: { text?: string; items?: unknown[] };
      }>(await readFile(capture, "utf8"));
      const notes = frames.filter((frame) => frame.method === "thread/inject_items");
      expect(JSON.stringify(notes.map((frame) => frame.params?.items))).toContain(taskId);
      const spoken = frames.filter((frame) => frame.method === "thread/realtime/appendSpeech");
      expect(spoken.map((frame) => frame.params?.text)).toEqual(["finish the turn", "the reply"]);
    }, wait);
    await hangUp(first);
    const second = await dial();
    expect(second.runId).not.toBe(first.runId);
    expect(await rpc["voice.renew"]({ sessionId: first.sessionId })).toMatchObject({
      ok: false,
      error: { reason: "voice-ended" },
    });
    await vi.waitFor(
      () => expect(messages()).toEqual([...exchange(first.runId), ...exchange(second.runId)]),
      wait,
    );
    await hangUp(second);
    expect(tasks()).toEqual([taskId]);
  },
  60_000,
);
