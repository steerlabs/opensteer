import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelSelectionSchema, type RunId, type ThreadId } from "@opensteer/core";
import {
  HarnessRegistry,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
} from "@opensteer/harness";
import { AcpAgentDriver } from "@opensteer/harness-acp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";

/** An installed engine whose person signs out of it and in again. */
class SignInDriver extends AcpAgentDriver {
  signedIn = true;
  override async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    return this.signedIn
      ? super.inspect(context)
      : { status: "authentication-required", detail: "Sign in to Kiro on this computer." };
  }
}

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
describe.skipIf(!databaseUrl || process.platform === "win32")(
  "work for an AI account nobody is signed in to",
  () => {
    let stack: VerticalStack | undefined;
    let home: string | undefined;
    afterEach(async () => {
      try {
        await stack?.close();
      } finally {
        vi.unstubAllEnvs();
        if (home) await rm(home, { recursive: true, force: true });
      }
    }, 60_000);

    async function start() {
      home = await mkdtemp(join(tmpdir(), "opensteer-sign-in-wait-"));
      const bin = join(home, "bin");
      await mkdir(bin);
      await symlink(process.execPath, join(bin, "node"));
      const program = new URL(
        "../../../../packages/harness-acp/src/test-fixtures/file-agent.mjs",
        import.meta.url,
      );
      for (const name of ["kiro-cli", "fx"])
        await writeFile(join(bin, name), await readFile(program), { mode: 0o755 });
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", bin + ":/usr/bin:/bin:/usr/sbin:/sbin");
      vi.stubEnv("FX_HOME", join(home, ".fx"));
      const driver = new SignInDriver({ kind: "kiro", executable: join(bin, "kiro-cli") });
      const harnesses = new HarnessRegistry();
      harnesses.registerDriver(driver);
      harnesses.registerDriver(new AcpAgentDriver({ kind: "fx", executable: join(bin, "fx") }));
      const active = (stack = await startVerticalStack({
        databaseUrl: databaseUrl!,
        harnesses,
        catalogTimeoutMs: 30_000,
        runTimeoutMs: 30_000,
        harnessInstance: { driverKind: "kiro", sourceId: "kiro", config: {}, stateKind: "ambient" },
        additionalHarnessInstances: [
          { driverKind: "fx", sourceId: "fx", config: {}, stateKind: "ambient" },
        ],
      }));
      const [other] = active.additionalHarnessInstanceIds;
      const choice = (catalog: Pick<typeof active.catalog, "models">) => {
        const { modelId, providerId } = catalog.models.find((entry) => entry.isDefault)!;
        return ModelSelectionSchema.parse({ providerId, modelId, options: {} });
      };
      const task = (title: string) =>
        active.createThread({ title, modelSelection: choice(active.catalog) });
      /** The person chooses the second account, whose engine only works with "ask". */
      const chooseOther = async (threadId: ThreadId) => {
        const catalog = await vi.waitFor(
          async () => {
            const held = await active.host.store.getHarnessCatalog(active.environmentId, other!);
            if (held?.status !== "ready") throw new Error("Waiting for the other account");
            return held;
          },
          { timeout: 20_000, interval: 200 },
        );
        await active.updateThreadAccess(threadId, "approval-required");
        await active.updateThreadExecution(threadId, choice(catalog), {
          harnessInstanceId: other!,
        });
      };
      /** Work on the other account ran to its end: the Home has looked at all that waits since. */
      const meanwhile = await task("Meanwhile");
      await chooseOther(meanwhile);
      const lookedAgain = async () => {
        expect((await active.sendMessage({ threadId: meanwhile, text: "Hello" })).status).toBe(
          "completed",
        );
      };
      const sign = async (way: "in" | "out") => {
        driver.signedIn = way === "in";
        const answer = await active.api["harness.catalog.refresh"]({
          environmentId: active.environmentId,
          harnessInstanceId: active.harnessInstanceId,
        });
        if (!answer.ok) throw new Error(answer.error.message);
      };
      return { active, chooseOther, lookedAgain, other: other!, sign, task };
    }

    const readTask = async (active: VerticalStack, threadId: ThreadId) => {
      const { database } = active.host.store;
      const [runs, asks, goesOn] = await Promise.all([
        database
          .selectFrom("runs")
          .innerJoin("commands", "commands.runId", "runs.id")
          .select([
            "runs.id",
            "runs.status",
            "runs.failure",
            "runs.harnessInstanceId",
            "commands.attempts",
          ])
          .where("runs.threadId", "=", threadId)
          .where("commands.type", "=", "run.execute")
          .orderBy("runs.runOrdinal")
          .execute(),
        database
          .selectFrom("requests")
          .select(["id", "status", "presentation", "settlement"])
          .where("originatingThreadId", "=", threadId)
          .orderBy("createdAt")
          .execute(),
        database
          .selectFrom("requestContinuations")
          .innerJoin("requests", "requests.id", "requestContinuations.requestId")
          .select("requests.id")
          .where("requests.originatingThreadId", "=", threadId)
          .execute(),
      ]);
      return { runs, asks, goesOn };
    };
    const asked = (active: VerticalStack, threadId: ThreadId, runId: RunId) =>
      vi.waitFor(
        async () => {
          const now = await readTask(active, threadId);
          expect(now.runs.at(-1)).toMatchObject({ id: runId, status: "queued", failure: null });
          expect(now.asks.filter(({ status }) => status === "pending")).toMatchObject([
            {
              settlement: {
                subjectKind: "home-auth",
                authReason: "signed-out",
                harnessInstanceId: active.harnessInstanceId,
              },
            },
          ]);
          return now;
        },
        { timeout: 10_000, interval: 100 },
      );

    it("keeps the message, asks for the sign-in once and sends it once after it", async () => {
      const { active, lookedAgain, sign, task } = await start();
      const threadId = await task("Written before the sign-in");
      expect((await active.sendMessage({ threadId, text: "Hello" })).status).toBe("completed");
      await sign("out");

      const waiting = await active.queueMessage({ threadId, text: "Please go on" });
      await asked(active, threadId, waiting.runId!);
      // What is written behind it waits too, and asks nothing more.
      await active.queueMessage({ threadId, text: "And this as well" });
      await lookedAgain();
      const held = await asked(active, threadId, waiting.runId!);
      expect(held.asks).toHaveLength(1);
      expect(held.runs).toHaveLength(2);
      // Never handed out, so it has started on nothing it could be tied to.
      expect(held.runs.at(-1)!.attempts).toBe(0);

      // The computer looks again and nobody has signed in: still nothing goes out.
      await sign("out");
      await lookedAgain();
      expect((await asked(active, threadId, waiting.runId!)).runs.at(-1)!.attempts).toBe(0);

      // A Home that starts again keeps both, without a second question.
      await active.restartHost();
      await lookedAgain();
      expect((await asked(active, threadId, waiting.runId!)).asks).toHaveLength(1);

      await sign("in");
      await vi.waitFor(
        async () => {
          const now = await readTask(active, threadId);
          expect(now.runs.map(({ status }) => status)).toEqual([
            "completed",
            "completed",
            "completed",
          ]);
          expect(now.asks.map(({ status }) => status)).toEqual(["fulfilled"]);
        },
        { timeout: 20_000, interval: 200 },
      );
      await lookedAgain();
      const after = await readTask(active, threadId);
      expect(after.runs).toHaveLength(3);
      // The message itself is what goes on: nothing else is said to the agent.
      expect(after.goesOn).toEqual([]);
    }, 120_000);

    it("goes on with another account once the person chooses it, and says so once", async () => {
      const { active, chooseOther, lookedAgain, other, sign, task } = await start();
      const threadId = await task("Moved to another account");
      await sign("out");
      const { runId } = await active.queueMessage({ threadId, text: "Please go on" });
      await asked(active, threadId, runId!);
      await chooseOther(threadId);
      await vi.waitFor(
        async () => {
          const now = await readTask(active, threadId);
          expect(now.runs).toMatchObject([
            { id: runId, status: "completed", harnessInstanceId: other },
          ]);
          expect(now.asks).toMatchObject([{ status: "fulfilled" }]);
        },
        { timeout: 20_000, interval: 200 },
      );
      await sign("in");
      await lookedAgain();
      const after = await readTask(active, threadId);
      expect(after.runs).toHaveLength(1);
      expect(after.goesOn).toEqual([]);
    }, 120_000);

    it("takes its question along when the person stops the task, and starts nothing after the sign-in", async () => {
      const { active, lookedAgain, sign, task } = await start();
      const threadId = await task("Stopped while it waits");
      await sign("out");
      const { runId } = await active.queueMessage({ threadId, text: "Changed my mind" });
      await asked(active, threadId, runId!);
      await active.interruptRun(threadId, runId!);
      await vi.waitFor(
        async () => {
          const now = await readTask(active, threadId);
          expect(now.runs).toMatchObject([{ id: runId, status: "interrupted" }]);
          expect(now.asks).toMatchObject([{ status: "cancelled" }]);
        },
        { timeout: 10_000, interval: 100 },
      );
      await sign("in");
      await lookedAgain();
      const after = await readTask(active, threadId);
      expect(after.runs).toHaveLength(1);
      expect(after.goesOn).toEqual([]);
    }, 120_000);
  },
);
