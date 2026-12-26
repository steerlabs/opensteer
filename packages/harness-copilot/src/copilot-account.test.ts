import type { HarnessInspectionContext, HarnessProviderState } from "@opensteer/harness";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCopilotSignIn } from "./account.js";
import { CopilotHarnessDriver } from "./copilot-driver.js";
import { ambient, FakeCopilot } from "./copilot-fake.test-support.js";
import { copilotInference, copilotModelDescriptors, type CopilotModel } from "./models.js";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const context = (overrides: Partial<HarnessInspectionContext> = {}): HarnessInspectionContext => ({
  config: {},
  environment: { GH_TOKEN: "ghp_mine", PATH: "/bin" },
  providerState: ambient,
  signal: new AbortController().signal,
  sourceId: "github-copilot",
  workingDirectory: "/work",
  ...overrides,
});
const driverFor = (copilot: FakeCopilot) =>
  new CopilotHarnessDriver({ executable: "copilot", open: copilot.open });

async function isolated(): Promise<HarnessProviderState> {
  const root = await mkdtemp(join(tmpdir(), "copilot-account-"));
  roots.push(root);
  return {
    continuationKey: "isolated",
    kind: "isolated",
    privateStateRoot: root,
    profileDirectory: root,
    providerHomeDirectory: join(root, "home"),
    store: { directory: join(root, "home"), id: "isolated" },
  };
}

describe("a GitHub Copilot account", () => {
  it("shows its plan, login, models and allowance", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-10T00:00:00Z"), toFake: ["Date"] });
    const copilot = new FakeCopilot();
    copilot.account = {
      chat_enabled: true,
      copilot_plan: "individual_pro",
      quota_reset_date_utc: "2027-01-01T00:00:00Z",
    };
    copilot.quota = {
      chat: { entitlementRequests: 0, isUnlimitedEntitlement: true, remainingPercentage: 100 },
      completions: {
        entitlementRequests: 9,
        isUnlimitedEntitlement: false,
        remainingPercentage: 1,
      },
      premium_interactions: {
        entitlementRequests: 1_500,
        isUnlimitedEntitlement: false,
        overageAllowedWithExhaustedQuota: false,
        remainingPercentage: 37.5,
        // An older CLI puts the time of the reading here.
        resetDate: "2026-12-10T00:00:00Z",
        usageAllowedWithExhaustedQuota: false,
      },
    };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      connections: [
        {
          accountLabel: "ada",
          authKind: "subscription",
          billingLabel: "Copilot Pro+",
          logoutSupported: true,
          status: "connected",
          usage: {
            limitReached: false,
            windows: [
              { label: "monthly", resetsAt: "2027-01-01T00:00:00.000Z", usedPercent: 62.5 },
            ],
          },
        },
      ],
      models: [{ modelId: "gpt-6", providerId: "github-copilot" }],
      status: "ready",
    });
    expect(copilot.called("close")).toHaveLength(1);
    expect(copilot.opened[0]!.environment).not.toHaveProperty("GH_TOKEN");
  });

  it("runs Copilot Free on the model Copilot picks", async () => {
    // As GitHub reports such an account: under Pro's name, and with no models of its own.
    const copilot = new FakeCopilot();
    copilot.account = {
      access_type_sku: "free_limited_copilot",
      chat_enabled: true,
      copilot_plan: "individual",
    };
    copilot.models = [];
    const tier = (id: string, enabled: boolean) => ({ id, status: { enabled }, type: "auto" });
    copilot.auto = { tiers: [tier("balance", true), tier("hydrafusion", false)] };
    copilot.quota = {
      chat: { entitlementRequests: 200, isUnlimitedEntitlement: false, remainingPercentage: 75 },
      premium_interactions: {
        entitlementRequests: 0,
        isUnlimitedEntitlement: false,
        remainingPercentage: 0,
      },
    };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      connections: [
        {
          billingLabel: "Copilot Free",
          usage: { limitReached: false, windows: [{ label: "monthly chat", usedPercent: 25 }] },
        },
      ],
      models: [{ displayName: "Auto", isDefault: true, modelId: "auto" }],
      status: "ready",
    });
    copilot.auto = { tiers: [tier("balance", false)] };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({ status: "unavailable" });
  });

  it("is spent only when its plan allows nothing more", async () => {
    const copilot = new FakeCopilot();
    const spent = {
      entitlementRequests: 300,
      isUnlimitedEntitlement: false,
      overageAllowedWithExhaustedQuota: false,
      remainingPercentage: 0,
      usageAllowedWithExhaustedQuota: false,
    };
    const limited = async (quota: Record<string, unknown>) => {
      copilot.quota = { premium_interactions: quota };
      const result = await driverFor(copilot).inspect(context());
      return result.connections?.[0]?.usage?.limitReached;
    };
    expect(await limited(spent)).toBe(true);
    expect(await limited({ ...spent, overageAllowedWithExhaustedQuota: true })).toBe(false);
  });

  it("asks for a sign-in, and leaves the GitHub CLI's own alone", async () => {
    const copilot = new FakeCopilot();
    copilot.auth = { isAuthenticated: false };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      // Linux has a second one, which has a test of its own.
      setupMethods: expect.arrayContaining([
        expect.objectContaining({ kind: "device-code", methodId: "github-device" }),
      ]),
      status: "authentication-required",
    });
    copilot.auth = { authType: "gh-cli", isAuthenticated: true, login: "ada" };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      connections: [{ logoutSupported: false, status: "connected" }],
      status: "ready",
    });
    await expect(driverFor(copilot).logout(context())).rejects.toThrow("gh auth logout");
    expect(copilot.called("logout")).toEqual([]);
  });

  it("says why an account without Copilot, or an old CLI, cannot run", async () => {
    const copilot = new FakeCopilot();
    copilot.account = { can_signup_for_limited: true, chat_enabled: false };
    copilot.refuse = (call) => (call === "models" ? new Error("forbidden") : undefined);
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      detail: expect.stringContaining("Sign up at https://github.com/features/copilot"),
      status: "unavailable",
    });
    const old = new FakeCopilot();
    old.version = "1.0.2";
    expect(await driverFor(old).inspect(context())).toMatchObject({
      detail: expect.stringMatching(/1\.0\.2 is installed.*--no-auto-update update/u),
      status: "unavailable",
    });
  });

  it("runs the person's own models without a sign-in", async () => {
    const copilot = new FakeCopilot();
    copilot.auth = { isAuthenticated: false };
    copilot.ownModels = {
      models: [{ id: "qwen", maxPromptTokens: 32_000, provider: "ollama" }],
      providers: [{ provider: { name: "ollama" } }],
    };
    expect(await driverFor(copilot).inspect(context())).toMatchObject({
      models: [{ contextWindow: 32_000, displayName: "ollama/qwen", modelId: "ollama/qwen" }],
      status: "ready",
    });
  });

  it("keeps a second account to its own token", async () => {
    const copilot = new FakeCopilot();
    const driver = driverFor(copilot);
    const providerState = await isolated();
    const account = context({ providerState });
    expect(await driver.inspect(account)).toMatchObject({
      setupMethods: [{ kind: "secret-input", methodId: "github-token" }],
      status: "authentication-required",
    });
    expect(copilot.opened).toEqual([]);
    await expect(driver.authenticate(account, { methodId: "github-device" })).rejects.toThrow(
      "Unknown",
    );
    const start = await driver.authenticate(account, { methodId: "github-token" });
    if (start.status !== "pending") throw new Error("Expected a field");
    await start.submit!("github_pat_second");
    expect(await start.result).toEqual({ status: "ready" });
    await driver.inspect(account);
    expect(copilot.opened[0]).toMatchObject({
      environment: { COPILOT_HOME: providerState.providerHomeDirectory },
      githubToken: "github_pat_second",
    });
    await driver.logout(account);
    expect(copilot.called("logout")).toEqual([]);
    expect(await driver.inspect(account)).toMatchObject({ status: "authentication-required" });
  });
});

describe("signing in to GitHub Copilot", () => {
  const code = {
    expiresIn: 900,
    kind: "device-code",
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
  };
  const completed = { account: { accountId: "github.com:ada" }, kind: "completed" };
  const begin = async (copilot: FakeCopilot, plaintext = false) =>
    startCopilotSignIn(await copilot.open({} as never), {
      plaintext,
      signal: new AbortController().signal,
    });

  it("shows GitHub's code and moves Copilot to the account that signed in", async () => {
    const copilot = new FakeCopilot();
    copilot.signIn = [code, completed];
    const start = await begin(copilot);
    expect(start).toMatchObject({
      challenge: { kind: "device-code", userCode: "ABCD-1234" },
      status: "pending",
    });
    expect(start.status === "pending" && (await start.result)).toEqual({ status: "ready" });
    // Copilot would otherwise go on using the account it had.
    expect(copilot.called("setActive")).toEqual([{ accountId: "github.com:ada" }]);
    expect(copilot.called("create")).toMatchObject([
      { mcp: { disabledServers: ["github-mcp-server", "theirs"] }, tools: { availableTools: [] } },
    ]);
    expect(copilot.called("delete")).toHaveLength(1);
    expect(copilot.called("close")).toHaveLength(1);
  });

  it("offers to keep a sign-in unencrypted as a choice of its own, on Linux", async () => {
    const copilot = new FakeCopilot();
    copilot.auth = { isAuthenticated: false };
    const platform = vi.spyOn(process, "platform", "get");
    const offered = async (value: NodeJS.Platform) => {
      platform.mockReturnValue(value);
      return (await driverFor(copilot).inspect(context())).setupMethods?.map(({ label }) => label);
    };
    expect(await offered("darwin")).toEqual(["Sign in with GitHub"]);
    expect(await offered("linux")).toEqual([
      "Sign in with GitHub",
      "Sign in with GitHub, kept unencrypted",
    ]);
    for (const [methodId, allowPlaintext] of [
      ["github-device", false],
      ["github-device-unencrypted", true],
    ] as const) {
      copilot.signIn = [code, { kind: "plaintext-consent-required" }, completed];
      const start = await driverFor(copilot).authenticate(context(), { methodId });
      if (start.status === "pending") await start.result;
      expect(copilot.called("signin.advance").at(-1)).toEqual({ allowPlaintext, flowId: "flow" });
    }
  });

  it("moves to an unencrypted sign-in only when that was chosen", async () => {
    const consent = { kind: "plaintext-consent-required" };
    const allowed = new FakeCopilot();
    allowed.auth = { isAuthenticated: false };
    allowed.signIn = [code, consent, completed];
    const first = await begin(allowed, true);
    expect(first.status === "pending" && (await first.result)).toEqual({ status: "ready" });
    expect(allowed.called("signin.advance").at(-1)).toEqual({
      allowPlaintext: true,
      flowId: "flow",
    });
    expect(allowed.called("setActive")).toEqual([]);

    const declined = new FakeCopilot();
    declined.signIn = [code, consent, { kind: "failed", message: "", reason: "storage-declined" }];
    const second = await begin(declined);
    expect(second.status === "pending" && (await second.result)).toMatchObject({
      detail: expect.stringContaining("keychain"),
      status: "failed",
    });
    expect(declined.called("signin.advance").at(-1)).toMatchObject({ allowPlaintext: false });
  });

  it("ends when the person cancels, and says what GitHub refused", async () => {
    const copilot = new FakeCopilot();
    copilot.signIn = [code, { kind: "failed", message: "access_denied", reason: "other" }];
    const refused = await begin(copilot);
    expect(refused.status === "pending" && (await refused.result)).toEqual({
      detail: "The sign-in was declined on GitHub. Start again.",
      status: "failed",
    });
    const unsafe = new FakeCopilot();
    unsafe.signIn = [{ ...code, verificationUri: "javascript:alert(1)" }];
    await expect(begin(unsafe)).rejects.toThrow("did not return a sign-in code");
    expect(unsafe.called("close")).toHaveLength(1);
  });
});

describe("GitHub Copilot's models", () => {
  const model = (overrides: Partial<CopilotModel>): CopilotModel =>
    ({
      capabilities: { limits: { max_prompt_tokens: 1_000_000 }, supports: { vision: false } },
      id: "claude-opus",
      name: "Claude Opus",
      ...overrides,
    }) as CopilotModel;
  const tiers = (longContext: Record<string, number>) => ({
    tokenPrices: {
      inputPrice: 5,
      longContext: { maxPromptTokens: 936_000, ...longContext },
      maxPromptTokens: 200_000,
      outputPrice: 25,
    },
  });
  const selection = (options = {}) =>
    ({ modelId: "claude-opus", options, providerId: "github-copilot" }) as never;

  it("leaves out what a company turned off and Fusion's own levels", () => {
    const listed = copilotModelDescriptors([
      model({ id: "auto", name: "Auto" }),
      model({ policy: { state: "disabled" } } as never),
      model({ id: "hydrafusion-max", name: "Fusion Max" }),
      model({ id: "gpt-6", name: "GPT-6" }),
    ]);
    expect(listed.map(({ isDefault, modelId }) => [modelId, isDefault])).toEqual([
      ["auto", true],
      ["gpt-6", false],
    ]);
  });

  it("uses the larger window by itself only where it costs the same", () => {
    const dear = model({ billing: tiers({ inputPrice: 10 }) } as never);
    const free = model({ billing: tiers({ inputPrice: 5, outputPrice: 25 }) } as never);
    expect(copilotInference(selection(), [dear])).toEqual({ contextTier: "default" });
    expect(copilotInference(selection(), [free])).toEqual({ contextTier: "long_context" });
    expect(copilotInference(selection({ contextWindow: "long_context" }), [dear])).toEqual({
      contextTier: "long_context",
    });
    expect(copilotModelDescriptors([dear])[0]).toMatchObject({
      contextWindow: 936_000,
      options: [
        {
          defaultValue: "default",
          id: "contextWindow",
          values: [{ label: "200K" }, { description: "Costs more per token", label: "936K" }],
        },
      ],
    });
  });
});
