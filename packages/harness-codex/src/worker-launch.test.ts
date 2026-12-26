import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSignInRenewalsForTest, type WorkerEngine } from "@opensteer/harness";
import { expect, it, vi } from "vitest";
import { codexWorkerLaunch } from "./codex-driver.js";

it("links the right rollout trees with private SQLite and never transfers a Codex sign-in file", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-codex-"));
  try {
    const providerState = {
      kind: "ambient" as const,
      continuationKey: "test",
      providerHomeDirectory: undefined,
      privateStateRoot: home,
      store: { id: "test", directory: home },
    };
    const context = {
      environment: { CODEX_HOME: home, CODEX_API_KEY: "unrelated" },
      providerState,
      personalContext: true,
      engineVerdicts: {
        placeable: vi.fn(async (_engine: WorkerEngine) => true),
        distrust: vi.fn(),
      },
    };
    const { distrust, placeable } = context.engineVerdicts;
    const engine: WorkerEngine = {
      name: "Codex",
      executable: "codex",
      revision: 1,
      version: async () => "9.9.9",
      examine: async () => ({ outcome: "passed" }),
    };
    const start = vi.fn(async () => undefined as void);
    const renewal = async () => ({ start });
    const source = { sourceId: "openai", baseUrl: undefined };
    const auth = (data: unknown) =>
      writeFile(join(home, "auth.json"), JSON.stringify(data), { mode: 0o600 });
    expect(await codexWorkerLaunch(context, source, engine, renewal)).toBeUndefined();
    await auth({ OPENAI_API_KEY: "stale", tokens: { refresh_token: "secret" } });
    expect(await codexWorkerLaunch(context, source, engine, renewal)).toBeUndefined();
    // A ChatGPT sign-in is never transferred: the plan holds nothing of it,
    // and the worker's app-server is signed in over its protocol instead.
    await auth({
      auth_mode: "chatgpt",
      tokens: { access_token: "access", refresh_token: "secret", account_id: "acct" },
    });
    const subscription = await codexWorkerLaunch(context, source, engine, renewal);
    expect(subscription?.credentials).toEqual({});
    expect(JSON.stringify(subscription)).not.toMatch(/access|secret/u);
    // An engine not confirmed to take the sign-in this way keeps the Run on the computer.
    placeable.mockResolvedValueOnce(false);
    expect(await codexWorkerLaunch(context, source, engine, renewal)).toBeUndefined();
    expect(
      await codexWorkerLaunch({ ...context, engineVerdicts: undefined }, source, engine, renewal),
    ).toBeUndefined();
    // One whose sign-in was refused on a worker is reported as the engine that was checked.
    subscription!.signInRefused!(60_000);
    expect(distrust).toHaveBeenCalledExactlyOnceWith(engine, 60_000);
    expect(start).not.toHaveBeenCalled();
    // A sign-in about to end is renewed here first, or the Run stays here.
    const ending = (minutes: number) => {
      const claims = { exp: Math.floor(Date.now() / 1000) + minutes * 60 };
      const token = `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
      return auth({ auth_mode: "chatgpt", tokens: { access_token: token, account_id: "acct" } });
    };
    await ending(1);
    expect(await codexWorkerLaunch(context, source, engine, renewal)).toBeUndefined();
    resetSignInRenewalsForTest();
    start.mockImplementationOnce(() => ending(600));
    expect(await codexWorkerLaunch(context, source, engine, renewal)).toBeDefined();
    expect(start).toHaveBeenCalledTimes(2);
    placeable.mockClear();
    await auth({ OPENAI_API_KEY: "key", auth_mode: "apikey" });
    const launch = await codexWorkerLaunch(context, source, engine, renewal);
    expect(launch).toEqual({
      credentials: { CODEX_API_KEY: "key" },
      executable: "codex",
      homeVariable: "CODEX_HOME",
      store: home,
      links: ["sessions", "archived_sessions"],
      directories: { CODEX_SQLITE_HOME: "sqlite" },
      files: { "config.toml": expect.any(String) },
    });
    // An API key needs no confirmation: it works as before.
    expect(placeable).not.toHaveBeenCalled();
    // A Run without personal context uses the account's own rollout tree too.
    expect(
      (await codexWorkerLaunch({ ...context, personalContext: false }, source, engine, renewal))
        ?.store,
    ).toBe(home);
    await writeFile(join(home, ".opensteer-source-api-key"), "custom-key", { mode: 0o600 });
    const compatibleAt = (baseUrl: string) =>
      codexWorkerLaunch(
        {
          ...context,
          providerState: { ...providerState, kind: "isolated", providerHomeDirectory: home },
        },
        { sourceId: "openai-compatible", baseUrl },
        engine,
        renewal,
      );
    const compatible = await compatibleAt("https://models.example.com");
    expect(compatible?.credentials).toEqual({ OPENSTEER_SOURCE_API_KEY: "custom-key" });
    expect(compatible?.files?.["config.toml"]).toContain('env_key = "OPENSTEER_SOURCE_API_KEY"');
    // An endpoint on this computer is not on the worker.
    expect(await compatibleAt("http://localhost:11434/v1")).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
