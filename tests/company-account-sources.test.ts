import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { signInPlan } from "../apps/host/src/company/company-accounts.js";
import { harnessDriverFactories } from "../apps/runner/src/harness/harness-drivers.js";
import { RunnerHarnessDriverSchema } from "../packages/protocol/src/runner.js";

it("starts a sign-in that takes only a key for each source an engine says so of, and no other", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "company-account-sources-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const runtime = { nodeExecutable: process.execPath, runtimeCacheDirectory: directory };
  const supported: string[] = [];
  for (const factory of Object.values(harnessDriverFactories)) {
    const driver = factory.create(process.execPath, runtime);
    const engine = RunnerHarnessDriverSchema.parse({
      accessModes: ["auto"],
      driverKind: driver.kind,
      readiness: "configured",
      sources: driver.sources,
    });
    for (const source of driver.sources) {
      const name = `${driver.kind}/${source.sourceId}`;
      const plan = signInPlan(
        {
          name,
          engine: driver.kind,
          source: source.sourceId,
          baseUrl: source.sourceId.endsWith("-compatible") ? "https://ai.acme.com/v1" : null,
          secret: "acme-ai",
          default: false,
          models: null,
          modelIds: null,
        },
        [engine],
      );
      if (plan instanceof Error) {
        expect(plan.message, name).toMatch(/can't sign/u);
        expect(source.unattended, name).toBeUndefined();
        continue;
      }
      const { config, methodId } = plan;
      const start = await driver.authenticate!(
        {
          config,
          environment: {},
          providerState: {
            continuationKey: "test",
            kind: "isolated",
            privateStateRoot: directory,
            profileDirectory: directory,
            providerHomeDirectory: directory,
            store: { directory, id: "test" },
          },
          signal: AbortSignal.timeout(5_000),
          sourceId: source.sourceId,
          workingDirectory: directory,
        },
        { methodId },
      );
      expect(start, name).toMatchObject({
        challenge: { kind: "secret-input" },
        status: "pending",
        submit: expect.any(Function),
      });
      if (start.status === "pending") await start.cancel();
      supported.push(name);
    }
  }
  // What a company can use today. The Host itself names none of them.
  expect(supported.toSorted()).toMatchInlineSnapshot(`
    [
      "antigravity/google-agent-platform",
      "antigravity/google-gemini-api-key",
      "claude/anthropic",
      "claude/anthropic-compatible",
      "claude/foundry",
      "codex/openai",
      "codex/openai-compatible",
      "cursor/cursor",
      "grok/xai",
      "kiro/kiro-api-key",
      "muse/meta",
      "opencode/anthropic",
      "opencode/deepseek",
      "opencode/google",
      "opencode/groq",
      "opencode/minimax",
      "opencode/mistral",
      "opencode/moonshotai",
      "opencode/openai",
      "opencode/openai-compatible",
      "opencode/opencode",
      "opencode/opencode-go",
      "opencode/openrouter",
      "opencode/vercel",
      "opencode/xai",
      "opencode/zai",
      "pi/anthropic",
      "pi/deepseek",
      "pi/google",
      "pi/groq",
      "pi/kimi-coding",
      "pi/minimax",
      "pi/mistral",
      "pi/moonshotai",
      "pi/openai",
      "pi/openai-compatible",
      "pi/opencode",
      "pi/opencode-go",
      "pi/openrouter",
      "pi/vercel-ai-gateway",
      "pi/xai",
      "pi/zai",
    ]
  `);
  const pass = await readFile("apps/host/src/company/company-accounts.ts", "utf8");
  for (const kind of Object.keys(harnessDriverFactories))
    expect(pass).not.toMatch(new RegExp(`\\b${kind}\\b`, "iu"));
});
