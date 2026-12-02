import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { assertEngineMayRun, isolateEngineHome } from "./engine-configuration.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

async function makeCodexHome(files: { readonly auth?: string; readonly config?: string }) {
  const root = await mkdtemp(join(tmpdir(), "opensteer-codex-check-"));
  temporaryDirectories.push(root);
  const codexHome = join(root, ".codex");
  await mkdir(codexHome, { recursive: true });
  if (files.auth !== undefined) await writeFile(join(codexHome, "auth.json"), files.auth);
  if (files.config !== undefined) await writeFile(join(codexHome, "config.toml"), files.config);
  return { codexHome, root };
}

it("isolates the engine home only for non-personal tasks", () => {
  expect(isolateEngineHome({ personalContext: true, personLineage: true })).toBe(false);
  // Connected agents and "me"-only chats keep personal context and normal login homes
  // while still running inside Opensteer's bounded engine contract.
  expect(isolateEngineHome({ personalContext: true, personLineage: false })).toBe(false);
  // Chats where anyone can write drop personal context and isolate the engine home.
  expect(isolateEngineHome({ personalContext: false, personLineage: false })).toBe(true);
  expect(isolateEngineHome({ personalContext: false, personLineage: true })).toBe(true);
});

it("allows every engine when personal context is present, and refuses only engines that cannot strip in anyone-chats", () => {
  const nonPersonal = { personalContext: false, personLineage: false };
  const connectedPersonal = { personalContext: true, personLineage: false };
  const own = { personalContext: true, personLineage: true };

  // Every engine runs on own tasks and connected-agent / "me"-chat tasks (personalContext: true).
  for (const engine of [
    "claude",
    "codex",
    "pi",
    "opencode",
    "antigravity",
    "cursor",
    "grok",
    "muse",
  ]) {
    expect(() => assertEngineMayRun(engine, own), `${engine} own`).not.toThrow();
    expect(
      () => assertEngineMayRun(engine, connectedPersonal),
      `${engine} connected`,
    ).not.toThrow();
  }

  // Claude, OpenCode, Antigravity, and isolated Pi run in stripped (personalContext: false) mode.
  expect(() => assertEngineMayRun("claude", nonPersonal)).not.toThrow();
  expect(() => assertEngineMayRun("opencode", nonPersonal)).not.toThrow();
  expect(() => assertEngineMayRun("antigravity", nonPersonal)).not.toThrow();
  expect(() =>
    assertEngineMayRun("pi", { ...nonPersonal, providerState: { kind: "isolated" } }),
  ).not.toThrow();

  const captureError = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return error as Error & { code?: string; ownerMessage?: string };
    }
    throw new Error("Expected refusal");
  };
  // Ambient Pi with neither HOME nor PI_CODING_AGENT_DIR fails closed in stripped mode rather than falling back to os.homedir().
  expect(captureError(() => assertEngineMayRun("pi", nonPersonal))).toMatchObject({
    code: "forbidden",
    message: "This engine is not available for this task.",
    ownerMessage: expect.stringMatching(/HOME|PI_CODING_AGENT_DIR/u),
  });
  for (const [engine, label, expectedOwnerMessage] of [
    [
      "cursor",
      "Cursor",
      "Cursor starts with your own Cursor settings, so it cannot run in chats where anyone can write.",
    ],
    [
      "grok",
      "Grok",
      "Grok starts with your own Grok settings, so it cannot run in chats where anyone can write.",
    ],
    [
      "muse",
      "Muse Code",
      "Muse Code starts with your own Muse Code settings, so it cannot run in chats where anyone can write.",
    ],
  ] as const) {
    const error = captureError(() => assertEngineMayRun(engine, nonPersonal));
    expect(error, label).toMatchObject({
      code: "forbidden",
      message: "This engine is not available for this task.",
      ownerMessage: expectedOwnerMessage,
    });
  }
});

it("lets Codex run stripped tasks only when an Opensteer home can share a file login", async () => {
  const withFileLogin = await makeCodexHome({
    auth: '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-stub"}',
  });
  expect(() =>
    assertEngineMayRun("codex", {
      environment: { CODEX_HOME: withFileLogin.codexHome },
      personalContext: false,
      personLineage: false,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();

  // Isolated Codex profiles already own their home and file login.
  expect(() =>
    assertEngineMayRun("codex", {
      personalContext: false,
      personLineage: false,
      providerState: { kind: "isolated" },
    }),
  ).not.toThrow();

  const expectRefusal = (fn: () => void, ownerPattern: RegExp | string) => {
    let caught: (Error & { code?: string; ownerMessage?: string }) | undefined;
    try {
      fn();
    } catch (error) {
      caught = error as Error & { code?: string; ownerMessage?: string };
    }
    expect(caught).toMatchObject({
      code: "forbidden",
      message: "This engine is not available for this task.",
      ownerMessage:
        typeof ownerPattern === "string" ? ownerPattern : expect.stringMatching(ownerPattern),
    });
  };

  // Keyring store cannot be shared into another CODEX_HOME in stripped mode,
  // but works for personalContext: true (including connected agents).
  const withKeyring = await makeCodexHome({
    auth: '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-stub"}',
    config: 'cli_auth_credentials_store = "keyring"\n',
  });
  expect(() =>
    assertEngineMayRun("codex", {
      environment: { CODEX_HOME: withKeyring.codexHome },
      personalContext: true,
      personLineage: false,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();
  expectRefusal(
    () =>
      assertEngineMayRun("codex", {
        environment: { CODEX_HOME: withKeyring.codexHome },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    /cli_auth_credentials_store = "file"/u,
  );

  // Missing auth.json refuses with guidance in stripped mode.
  const withoutAuth = await makeCodexHome({
    config: 'cli_auth_credentials_store = "auto"\n',
  });
  expectRefusal(
    () =>
      assertEngineMayRun("codex", {
        environment: { CODEX_HOME: withoutAuth.codexHome },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    /auth\.json/u,
  );

  // Command-backed model provider auth refuses in stripped mode so no user command runs on an anyone-chat task.
  const withCommandAuth = await makeCodexHome({
    auth: '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-stub"}',
    config: [
      'model_provider = "corp"',
      "[model_providers.corp]",
      'base_url = "https://corp.invalid/v1"',
      "[model_providers.corp.auth]",
      'command = "corp-token"',
    ].join("\n"),
  });
  expectRefusal(
    () =>
      assertEngineMayRun("codex", {
        environment: { CODEX_HOME: withCommandAuth.codexHome },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    /command/iu,
  );

  // Active AWS profile / Bedrock provider refuses in stripped mode so no ~/.aws credential_process or SSO helper runs.
  const withAwsProfile = await makeCodexHome({
    auth: '{"auth_mode":"apikey","OPENAI_API_KEY":"sk-stub"}',
    config: [
      'model_provider = "bedrock"',
      "[model_providers.bedrock]",
      'base_url = "https://bedrock.invalid/v1"',
      "[model_providers.bedrock.aws]",
      'profile = "corp"',
      'region = "us-east-1"',
    ].join("\n"),
  });
  expectRefusal(
    () =>
      assertEngineMayRun("codex", {
        environment: { CODEX_HOME: withAwsProfile.codexHome },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    /AWS|credential/iu,
  );
});

it("refuses Pi in stripped mode when models.json or auth.json contains a ! shell command", async () => {
  const expectRefusal = (fn: () => void, ownerPattern: RegExp | string) => {
    let caught: (Error & { code?: string; ownerMessage?: string }) | undefined;
    try {
      fn();
    } catch (error) {
      caught = error as Error & { code?: string; ownerMessage?: string };
    }
    expect(caught).toMatchObject({
      code: "forbidden",
      message: "This engine is not available for this task.",
      ownerMessage:
        typeof ownerPattern === "string" ? ownerPattern : expect.stringMatching(ownerPattern),
    });
  };
  const makePiHome = async (files: { readonly auth?: string; readonly models?: string }) => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-pi-check-"));
    temporaryDirectories.push(root);
    const agentDir = join(root, ".pi", "agent");
    await mkdir(agentDir, { recursive: true });
    if (files.auth !== undefined) await writeFile(join(agentDir, "auth.json"), files.auth);
    if (files.models !== undefined) await writeFile(join(agentDir, "models.json"), files.models);
    return { agentDir, root };
  };

  const clean = await makePiHome({
    auth: JSON.stringify({ openai: { key: "sk-stub", type: "api_key" } }),
    models: JSON.stringify({
      providers: { openai: { apiKey: "sk-stub", headers: { "X-Team": "eng" } } },
    }),
  });
  expect(() =>
    assertEngineMayRun("pi", {
      environment: { HOME: clean.root },
      personalContext: false,
      personLineage: false,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();

  const withModelsCommand = await makePiHome({
    models: JSON.stringify({
      providers: {
        corp: { apiKey: "!op read op://vault/key", baseUrl: "https://corp.invalid/v1" },
      },
    }),
  });
  const expectedSentence =
    'Your Pi configuration runs a local shell command to fetch a credential (a "!" value in models.json or auth.json), which Opensteer does not run for tasks a connected agent or chat started.';
  expectRefusal(
    () =>
      assertEngineMayRun("pi", {
        environment: { HOME: withModelsCommand.root },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    expectedSentence,
  );
  // Personal-context tasks (including connected agents) still run with the person's Pi configuration.
  expect(() =>
    assertEngineMayRun("pi", {
      environment: { HOME: withModelsCommand.root },
      personalContext: true,
      personLineage: true,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();
  expect(() =>
    assertEngineMayRun("pi", {
      environment: { HOME: withModelsCommand.root },
      personalContext: true,
      personLineage: false,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();

  const withHeaderCommand = await makePiHome({
    models: JSON.stringify({
      providers: {
        corp: {
          apiKey: "literal",
          headers: { Authorization: "!get-bearer-token" },
        },
      },
    }),
  });
  expectRefusal(
    () =>
      assertEngineMayRun("pi", {
        environment: { PI_CODING_AGENT_DIR: withHeaderCommand.agentDir },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    expectedSentence,
  );

  const withAuthCommand = await makePiHome({
    auth: JSON.stringify({
      openai: { key: "!security find-generic-password -w", type: "api_key" },
    }),
  });
  expectRefusal(
    () =>
      assertEngineMayRun("pi", {
        environment: { HOME: withAuthCommand.root },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    expectedSentence,
  );

  // Isolated Pi profiles already own their agent folder.
  expect(() =>
    assertEngineMayRun("pi", {
      environment: { HOME: withAuthCommand.root },
      personalContext: false,
      personLineage: false,
      providerState: { kind: "isolated" },
    }),
  ).not.toThrow();

  // Unreadable/malformed JSON fails closed in stripped mode.
  const withBrokenJson = await makePiHome({ models: "{not-json" });
  expectRefusal(
    () =>
      assertEngineMayRun("pi", {
        environment: { HOME: withBrokenJson.root },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    /models\.json/u,
  );

  // Leading UTF-8 BOM matches Pi's auth-storage.js: clean BOM files pass, BOM files with ! refuse as shell command.
  const withBomClean = await makePiHome({
    auth: `\uFEFF${JSON.stringify({ openai: { key: "sk-clean", type: "api_key" } })}`,
    models: `\uFEFF${JSON.stringify({ providers: { corp: { apiKey: "CORP_KEY" } } })}`,
  });
  expect(() =>
    assertEngineMayRun("pi", {
      environment: { HOME: withBomClean.root },
      personalContext: false,
      personLineage: false,
      providerState: { kind: "ambient" },
    }),
  ).not.toThrow();

  const withBomCommand = await makePiHome({
    auth: `\uFEFF${JSON.stringify({ openai: { key: "!op read op://vault/key", type: "api_key" } })}`,
  });
  expectRefusal(
    () =>
      assertEngineMayRun("pi", {
        environment: { HOME: withBomCommand.root },
        personalContext: false,
        personLineage: false,
        providerState: { kind: "ambient" },
      }),
    expectedSentence,
  );
});
