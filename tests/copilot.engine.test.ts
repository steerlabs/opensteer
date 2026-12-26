import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startVerticalStack,
  type VerticalStack,
} from "../apps/host/src/agents/vertical-stack.test-support.js";
import { ModelSelectionSchema, type ThreadId } from "../packages/core/src/index.js";
import { HarnessRegistry } from "../packages/harness/src/index.js";
import { CopilotHarnessDriver } from "../packages/harness-copilot/src/index.js";
import {
  localModel,
  type Script,
} from "../packages/harness-copilot/src/copilot-live.test-support.js";
import { hostCommandPlatform, resolveCommand } from "../packages/shared/src/command.js";

/*
 * The installed Copilot CLI through a real Home, Runner and database, on a
 * model of the person's own that the test writes the answers for, so it needs
 * no GitHub account. `OPENSTEER_COPILOT_EXECUTABLE` names another release.
 */
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const copilot = resolveCommand(process.env.OPENSTEER_COPILOT_EXECUTABLE || "copilot", {
  cwd: process.cwd(),
  environment: process.env,
  platform: hostCommandPlatform(),
})?.path;

describe.skipIf(!databaseUrl || !copilot || process.platform === "win32")(
  "GitHub Copilot through the Home and Runner",
  () => {
    /** The conversations of the task's own agent; Opensteer also asks the model for titles. */
    let asked = 0;
    let home: string | undefined;
    let model: Awaited<ReturnType<typeof localModel>> | undefined;
    let stack: VerticalStack | undefined;
    afterEach(async () => {
      try {
        await stack?.close();
      } finally {
        vi.unstubAllEnvs();
        model?.server.closeAllConnections();
        model?.server.close();
        if (home) await rm(home, { force: true, maxRetries: 10, recursive: true, retryDelay: 200 });
      }
    }, 60_000);

    async function start(script: Script) {
      home = await mkdtemp(join(tmpdir(), "opensteer-copilot-stack-"));
      asked = 0;
      model = await localModel((chat) =>
        chat.tools?.length ? script(chat, asked++) : { text: "A title" },
      );
      const bin = join(home, "bin");
      await mkdir(bin);
      await mkdir(join(home, ".copilot"));
      await symlink(copilot!, join(bin, "copilot"));
      await symlink(process.execPath, join(bin, "node"));
      await writeFile(
        join(home, ".copilot", "providers.json"),
        JSON.stringify({
          models: [{ id: "fixture", maxPromptTokens: 100_000, name: "Fixture", provider: "local" }],
          providers: [
            {
              apiKey: "k",
              baseUrl: model.url,
              name: "local",
              type: "openai",
              wireApi: "completions",
            },
          ],
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`);
      stack = await startVerticalStack({
        catalogTimeoutMs: 60_000,
        databaseUrl: databaseUrl!,
        harnessInstance: {
          config: {},
          driverKind: "copilot",
          sourceId: "github-copilot",
          stateKind: "ambient",
        },
        harnesses: () => {
          const harnesses = new HarnessRegistry();
          harnesses.registerDriver(new CopilotHarnessDriver({ executable: "copilot" }));
          return harnesses;
        },
        runTimeoutMs: 60_000,
      });
      const active = stack;
      const threadId = await active.createThread({
        modelSelection: ModelSelectionSchema.parse({
          modelId: "local/fixture",
          options: {},
          providerId: "github-copilot",
        }),
        title: "Copilot",
      });
      const runs = () =>
        active.host.store.database
          .selectFrom("runs")
          .select(["failure", "id", "providerSessionId", "status"])
          .where("threadId", "=", threadId)
          .orderBy("runOrdinal")
          .execute();
      return { active, runs, threadId };
    }

    const answerFirstRequest = async (active: VerticalStack, threadId: ThreadId) => {
      const pending = await vi.waitFor(
        async () => {
          const row = await active.host.store.database
            .selectFrom("requests")
            .selectAll()
            .where("originatingThreadId", "=", threadId)
            .where("status", "=", "pending")
            .executeTakeFirst();
          if (!row) throw new Error("Waiting for a question");
          return row;
        },
        { interval: 100, timeout: 30_000 },
      );
      const answered = await active.api["commands.dispatch"]({
        expectedRevision: pending.revision,
        idempotencyKey: `answer-${pending.id}`,
        requestId: pending.id,
        response: { kind: "choice", optionId: "allow-once" },
        type: "request.respond",
      });
      expect(answered.ok).toBe(true);
    };

    it("runs an approved command, keeps the conversation, and resumes it after a restart", async () => {
      const { active, runs, threadId } = await start((chat, call) => {
        if (call === 0)
          return {
            args: {
              command: 'echo hi > made.txt && echo "in <$PWD>"',
              description: "make",
              mode: "sync",
            },
            tool: "bash",
          };
        return {
          text: JSON.stringify(chat.messages).includes("PINEAPPLE") ? "Pineapple." : "No idea.",
        };
      });
      expect(active.catalog).toMatchObject({
        connections: [{ label: "GitHub Copilot" }],
        models: [{ modelId: "local/fixture" }],
        steering: true,
      });
      await active.updateThreadAccess(threadId, "approval-required");
      const answering = answerFirstRequest(active, threadId);
      const first = await active.sendMessage({ text: "Make it. Remember PINEAPPLE.", threadId });
      await answering;
      expect(first).toMatchObject({ assistantText: "Pineapple.", status: "completed" });
      const output = JSON.stringify(first.tools);
      const folder = /in <(\/[^>]+)>/u.exec(output)?.[1];
      expect(folder, output).toBeDefined();
      expect(await readFile(join(folder!, "made.txt"), "utf8")).toBe("hi\n");

      const second = await active.sendMessage({ text: "What was it?", threadId });
      expect(second.assistantText).toBe("Pineapple.");
      await active.restartRunner();
      const third = await active.sendMessage({ text: "And now?", threadId });
      expect(third.assistantText).toBe("Pineapple.");
      // One native conversation throughout, warm or resumed.
      expect(new Set((await runs()).map(({ providerSessionId }) => providerSessionId)).size).toBe(
        1,
      );
    }, 180_000);

    it("continues the task by itself when a command it left running ends", async () => {
      const { active, runs, threadId } = await start((_, call) =>
        call === 0
          ? {
              args: { command: "sleep 3; echo built", description: "Build", mode: "async" },
              tool: "bash",
            }
          : { text: call === 1 ? "Building." : "The build is done." },
      );
      await active.updateThreadAccess(threadId, "full-access");
      const first = await active.sendMessage({ text: "Start the build", threadId });
      expect(first.assistantText).toBe("Building.");
      await vi.waitFor(
        async () => {
          const all = await runs();
          expect(all).toHaveLength(2);
          expect(all[1]).toMatchObject({ failure: null, status: "completed" });
        },
        { interval: 200, timeout: 40_000 },
      );
      const said = await active.host.store.database
        .selectFrom("messages")
        .select("content")
        .where("threadId", "=", threadId)
        .where("runId", "=", (await runs())[1]!.id)
        .execute();
      expect(JSON.stringify(said)).toContain("The build is done.");
      // Copilot told itself. The Home's notice is not a second prompt.
      expect(asked).toBe(3);
    }, 180_000);
  },
);
