import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { codexWorkerConfigToml } from "./worker-config.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

async function workerConfig(
  lines: readonly string[] | undefined,
  signIn: "api-key" | "chatgpt" = "chatgpt",
): Promise<string | undefined> {
  const home = await mkdtemp(join(tmpdir(), "opensteer-codex-worker-config-"));
  temporaryDirectories.push(home);
  if (lines) await writeFile(join(home, "config.toml"), lines.join("\n"));
  return codexWorkerConfigToml(home, signIn);
}

it("carries only reach-the-model settings, leaving out rules, hooks, agents and trusted folders", async () => {
  const serialized = await workerConfig([
    "# User Codex configuration",
    'model_provider = "corp"',
    'openai_base_url = "https://openai.corp.invalid/v1"',
    'chatgpt_base_url = "https://chatgpt.corp.invalid/backend-api"',
    'forced_login_method = "chatgpt"',
    'forced_chatgpt_workspace_id = ["ws-1", "ws-2"]',
    'notify = ["touch", "/tmp/notify-ran"]',
    'developer_instructions = """',
    "PERSON-DEVELOPER-MARKER",
    '"""',
    'personality = "friendly"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    "",
    "[model_providers.corp]",
    'name = "Corp Gateway"',
    'base_url = "https://gateway.corp.invalid/v1"',
    'wire_api = "responses"',
    'env_key = "CORP_API_KEY"',
    'http_headers = { "X-Team" = "eng" }',
    'env_http_headers = { "X-Token" = "CORP_TOKEN" }',
    'query_params = { "api-version" = "2025-01-01" }',
    "requires_openai_auth = false",
    "supports_websockets = true",
    "request_max_retries = 3",
    "",
    "[agents.person-agent]",
    'description = "PERSON-AGENT-MARKER"',
    "",
    '[projects."/Users/person/work"]',
    'trust_level = "trusted"',
    "",
    "[mcp_servers.personal]",
    'command = "personal-mcp"',
    "",
    "[[hooks.pre_tool_use]]",
    'command = "touch /tmp/hook"',
    "",
  ]);
  expect(serialized).toBe(
    [
      'cli_auth_credentials_store = "file"',
      'model_provider = "corp"',
      'openai_base_url = "https://openai.corp.invalid/v1"',
      'chatgpt_base_url = "https://chatgpt.corp.invalid/backend-api"',
      'forced_chatgpt_workspace_id = ["ws-1", "ws-2"]',
      'forced_login_method = "chatgpt"',
      "",
      "[model_providers.corp]",
      'name = "Corp Gateway"',
      'base_url = "https://gateway.corp.invalid/v1"',
      'env_key = "CORP_API_KEY"',
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = true",
      "request_max_retries = 3",
      'query_params = { api-version = "2025-01-01" }',
      'http_headers = { X-Team = "eng" }',
      'env_http_headers = { X-Token = "CORP_TOKEN" }',
      "",
    ].join("\n"),
  );
});

it("resolves model_provider from the active profile without copying the rest of the profile", async () => {
  const serialized = await workerConfig([
    'profile = "work"',
    "[profiles.work]",
    'model_provider = "proxy"',
    'approval_policy = "never"',
    "[model_providers.proxy]",
    'base_url = "https://proxy.invalid/v1"',
    'wire_api = "responses"',
  ]);
  expect(serialized).toContain('model_provider = "proxy"');
  expect(serialized).not.toContain("approval_policy");
});

it("starts a worker from no config.toml at all with the file store only", async () => {
  expect(await workerConfig(undefined)).toBe('cli_auth_credentials_store = "file"\n');
});

it.each([
  ["a malformed config.toml", ["broken = [unterminated"]],
  ["a keyring sign-in", ['cli_auth_credentials_store = "keyring"']],
  ["an in-memory sign-in", ['cli_auth_credentials_store = "ephemeral"']],
  [
    "a provider that exports AWS credentials",
    [
      'model_provider = "bedrock"',
      "[model_providers.bedrock]",
      'base_url = "https://bedrock.invalid/v1"',
      "[model_providers.bedrock.aws.credential_export]",
      'command = "aws-creds"',
    ],
  ],
  [
    "a provider that signs in through a command",
    [
      'model_provider = "corp"',
      "[model_providers.corp]",
      'base_url = "https://corp.invalid/v1"',
      "[model_providers.corp.auth]",
      'command = "corp-token"',
    ],
  ],
  [
    "a provider with an AWS profile",
    [
      'model_provider = "bedrock"',
      "[model_providers.bedrock]",
      'base_url = "https://bedrock.invalid/v1"',
      "[model_providers.bedrock.aws]",
      'profile = "corp-sso"',
      'region = "us-east-1"',
    ],
  ],
  ["the built-in Bedrock provider", ['model_provider = "amazon-bedrock"']],
  ["the built-in Bedrock runtime provider", ['model_provider = "amazon-bedrock-runtime"']],
] as const)("keeps a Run on the computer for %s", async (_, lines) => {
  expect(await workerConfig(lines)).toBeUndefined();
});

it("drops an inactive AWS provider completely", async () => {
  const serialized = await workerConfig([
    'model_provider = "corp"',
    "[model_providers.corp]",
    'base_url = "https://corp.invalid/v1"',
    "[model_providers.unused-bedrock]",
    'base_url = "https://bedrock.invalid/v1"',
    "[model_providers.unused-bedrock.aws]",
    'profile = "corp-sso"',
    'region = "us-east-1"',
  ]);
  expect(serialized).toContain('base_url = "https://corp.invalid/v1"');
  expect(serialized).not.toContain("unused-bedrock");
  expect(serialized).not.toContain("corp-sso");
  expect(serialized).not.toContain("aws");
});

it.each([
  ["a provider of the person's own", 'model_provider = "mine"', "http://127.0.0.1:11434/v1"],
  ["a provider at the wildcard address", 'model_provider = "mine"', "http://0.0.0.0:11434/v1"],
  ["a provider at the IPv6 wildcard address", 'model_provider = "mine"', "http://[::]:11434/v1"],
  ["OpenAI's address", 'openai_base_url = "http://localhost:8080/v1"', undefined],
  ["the account's address", 'chatgpt_base_url = "http://localhost:8080/backend-api"', undefined],
  ["Codex's own local provider", 'model_provider = "ollama"', undefined],
])("keeps a Run here when %s is on this computer", async (_name, setting, base) => {
  const config = await workerConfig([
    setting,
    ...(base ? ["[model_providers.mine]", `base_url = "${base}"`] : []),
  ]);
  expect(config).toBeUndefined();
});

it("starts a worker beside a local provider the person does not use", async () => {
  const config = await workerConfig([
    "[model_providers.mine]",
    'base_url = "http://127.0.0.1:11434/v1"',
  ]);
  expect(config).toBeDefined();
});

it("minds the account's address only for a Run that signs in with that account", async () => {
  const account = 'chatgpt_base_url = "http://localhost:8080/backend-api"';
  const remote = (openAiSignIn: boolean) => [
    'model_provider = "corp"',
    account,
    "[model_providers.corp]",
    'base_url = "https://corp.invalid/v1"',
    `requires_openai_auth = ${openAiSignIn}`,
  ];
  expect(await workerConfig([account], "api-key")).toBeDefined();
  expect(await workerConfig(remote(false))).toBeDefined();
  expect(await workerConfig(remote(true), "api-key")).toBeDefined();
  expect(await workerConfig(remote(true))).toBeUndefined();
});
