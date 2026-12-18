import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { createHash } from "node:crypto";
import { link, lstat, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { linkNames } from "./directory-links.js";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * Result of checking whether Opensteer can build a clean, Opensteer-owned
 * `CODEX_HOME` for a task that is not the person's own.
 */
export type CodexOthersHomeCheck =
  | { readonly ok: true; readonly mode: "isolated" }
  | {
      readonly ok: true;
      readonly mode: "ambient";
      readonly authPath: string;
      readonly configTomlText: string;
      readonly sourceHome: string;
    }
  | { readonly ok: false; readonly message: string };

/**
 * The person's ambient Codex home from the process environment. Never falls
 * back to `os.homedir()` when no home variable is supplied, so tests and callers
 * with an absent or partial environment fail closed instead of reading the host's `~/.codex`.
 */
export function codexAmbientHome(
  environment?: Readonly<Record<string, string>>,
): string | undefined {
  const configured = environment?.CODEX_HOME?.trim();
  if (configured) return configured;
  const home =
    environment?.HOME?.trim() ||
    (process.platform === "win32"
      ? environment?.USERPROFILE?.trim() ||
        (environment?.HOMEDRIVE && environment?.HOMEPATH
          ? `${environment.HOMEDRIVE}${environment.HOMEPATH}`.trim()
          : undefined)
      : undefined);
  if (home) return join(home, ".codex");
  return undefined;
}

/**
 * Decides whether Codex can run a task that is not the person's own from an
 * Opensteer-owned `CODEX_HOME` that shares their file login.
 *
 * Codex 0.162.0 writes `auth.json` in place through a symbolic link on both
 * login and OAuth token refresh (`FileAuthStorage::save`), while its keyring
 * stores key credentials by a hash of `CODEX_HOME.canonicalize()`. So another
 * home can share a file login, never a keyring login.
 */
export function checkCodexOthersHome(context: {
  readonly environment?: Readonly<Record<string, string>>;
  readonly providerState?: { readonly kind: "ambient" | "isolated" };
}): CodexOthersHomeCheck {
  if (context.providerState?.kind === "isolated") {
    return { ok: true, mode: "isolated" };
  }
  const sourceHome = codexAmbientHome(context.environment);
  if (!sourceHome) {
    return {
      ok: false,
      message:
        'Codex has no file login (auth.json) Opensteer can locate, so it runs only tasks you started yourself. Sign in with codex login (with cli_auth_credentials_store = "file") to allow Codex on tasks a connected agent or chat started.',
    };
  }
  let parsedConfig: Record<string, unknown> = {};
  const configPath = join(sourceHome, "config.toml");
  try {
    const raw = readFileSync(configPath, "utf8");
    parsedConfig = parseCodexConfigToml(raw);
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      return {
        ok: false,
        message:
          "Opensteer could not read your Codex config.toml to build a separate Codex home for tasks a connected agent or chat started. Fix your Codex config.toml or run this task on another engine.",
      };
    }
  }
  const extracted = extractCodexModelConfig(parsedConfig);
  if (!extracted.ok) return extracted;

  const authPath = join(sourceHome, "auth.json");
  let hasFileLogin = false;
  try {
    hasFileLogin = statSync(authPath).isFile();
  } catch (error) {
    if (nodeErrorCode(error) !== "ENOENT") {
      return {
        ok: false,
        message:
          "Opensteer could not read your Codex auth.json to share your sign-in for tasks a connected agent or chat started.",
      };
    }
  }
  if (!hasFileLogin) {
    return {
      ok: false,
      message:
        extracted.storeMode === "auto"
          ? 'Codex has no auth.json file in your Codex home (your sign-in may be in your system keyring). Set cli_auth_credentials_store = "file" in your Codex config.toml and run codex login again to allow Codex on tasks a connected agent or chat started.'
          : 'Codex has no file login (auth.json) in your Codex home, so Opensteer cannot share your sign-in into a separate Codex home for tasks a connected agent or chat started. Sign in with codex login (with cli_auth_credentials_store = "file") to allow Codex on those tasks.',
    };
  }
  return {
    ok: true,
    mode: "ambient",
    authPath,
    configTomlText: serializeCodexOthersConfigToml(extracted.modelConfig),
    sourceHome,
  };
}

interface CodexModelConfig {
  readonly model_provider?: string;
  readonly openai_base_url?: string;
  readonly chatgpt_base_url?: string;
  readonly forced_chatgpt_workspace_id?: string | readonly string[];
  readonly forced_login_method?: string;
  readonly oss_provider?: string;
  readonly model_providers: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
}

type TomlPrimitive = string | number | boolean;
type TomlValue = TomlPrimitive | readonly TomlValue[] | { readonly [key: string]: TomlValue };

const safeProviderStringKeys = [
  "name",
  "base_url",
  "model_catalog_url",
  "env_key",
  "env_key_instructions",
  "experimental_bearer_token",
  "wire_api",
] as const;

const safeProviderBooleanKeys = [
  "requires_openai_auth",
  "supports_websockets",
  "supports_standalone_web_search",
] as const;

const safeProviderNumberKeys = [
  "request_max_retries",
  "stream_max_retries",
  "stream_idle_timeout_ms",
  "websocket_connect_timeout_ms",
] as const;

const safeProviderStringMapKeys = ["query_params", "http_headers", "env_http_headers"] as const;

const builtInBedrockProviderIds = new Set(["amazon-bedrock", "amazon-bedrock-runtime"]);
const amazonBedrockProviderNames = new Set(["Amazon Bedrock", "Amazon Bedrock Runtime"]);

function isAmazonBedrockProvider(
  providerId: string,
  provider?: Readonly<Record<string, unknown>>,
): boolean {
  if (builtInBedrockProviderIds.has(providerId)) return true;
  return typeof provider?.name === "string" && amazonBedrockProviderNames.has(provider.name);
}

/**
 * Returns a refusal reason when a Codex model provider can execute a local
 * program to obtain credentials:
 * - `model_providers.<id>.auth` (`codex-rs/login/src/auth/external_bearer.rs`)
 * - `model_providers.<id>.aws.credential_export`
 *   (`codex-rs/model-provider/src/amazon_bedrock/credential_export.rs`)
 * - `model_providers.<id>.aws.auth_refresh`
 *   (`codex-rs/model-provider/src/amazon_bedrock/auth_refresh.rs`)
 * - `model_providers.<id>.aws` (`profile`, `region`, or empty table) and the
 *   built-in `amazon-bedrock` / `amazon-bedrock-runtime` providers
 *   (`codex-rs/model-provider-info/src/lib.rs`, `codex-rs/aws-auth/src/config.rs`),
 *   which load `~/.aws/config` via the AWS SDK credential chain and can invoke
 *   `credential_process` or an AWS SSO helper.
 */
function providerCredentialProgramRefusal(
  providerId: string,
  provider?: Readonly<Record<string, unknown>>,
): string | undefined {
  if (provider?.auth !== undefined && provider?.auth !== null) {
    return "Your Codex model provider runs a local command to sign in, which Opensteer does not run for tasks a connected agent or chat started.";
  }
  if (
    (provider?.aws !== undefined && provider?.aws !== null) ||
    isAmazonBedrockProvider(providerId, provider)
  ) {
    return "Your Codex model provider uses AWS credentials (which can run a local credential command or SSO helper from your AWS configuration), which Opensteer does not run for tasks a connected agent or chat started.";
  }
  return undefined;
}

/**
 * Checks Codex's merged effective configuration (returned by `config/read` in
 * stripped mode) so settings inherited from system or managed layers (such as
 * `/etc/codex/config.toml`, MDM, or enterprise-managed bundles) cannot bypass
 * Opensteer's per-user home isolation.
 */
export function checkCodexEffectiveConfig(
  effective: Readonly<Record<string, unknown>>,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const notify = effective.notify;
  const hasNotify = Array.isArray(notify)
    ? notify.length > 0
    : typeof notify === "string"
      ? notify.trim().length > 0
      : notify !== undefined && notify !== null && notify !== false;
  if (hasNotify) {
    return {
      ok: false,
      message:
        "Your Codex configuration sets a notify command (for example in system or managed configuration), which Opensteer does not run for tasks a connected agent or chat started.",
    };
  }
  const profileTable =
    typeof effective.profile === "string" &&
    isRecord(effective.profiles) &&
    isRecord(effective.profiles[effective.profile])
      ? (effective.profiles[effective.profile] as Record<string, unknown>)
      : undefined;
  const activeProviderId =
    typeof profileTable?.model_provider === "string"
      ? profileTable.model_provider
      : typeof effective.model_provider === "string"
        ? effective.model_provider
        : "openai";
  const rawProvider =
    isRecord(effective.model_providers) && isRecord(effective.model_providers[activeProviderId])
      ? (effective.model_providers[activeProviderId] as Record<string, unknown>)
      : undefined;
  const refusal = providerCredentialProgramRefusal(activeProviderId, rawProvider);
  if (refusal) {
    return { ok: false, message: refusal };
  }
  return { ok: true };
}

function sanitizeSafeTomlObject(value: unknown): Record<string, TomlValue> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, TomlValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" || typeof entry === "boolean" || typeof entry === "number") {
      if (typeof entry === "number" && !Number.isFinite(entry)) continue;
      out[key] = entry;
    } else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
      out[key] = [...entry];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Extracts ONLY the settings Codex needs to reach and sign in to its model
 * provider. Every personal rule, hook, notify command, instruction, agent,
 * project trust entry, MCP server, skill, feature or sandbox setting is left out.
 */
export function extractCodexModelConfig(parsed: Record<string, unknown>):
  | {
      readonly ok: true;
      readonly storeMode: "file" | "auto";
      readonly modelConfig: CodexModelConfig;
    }
  | { readonly ok: false; readonly message: string } {
  const rawStore = parsed.cli_auth_credentials_store;
  let storeMode: "file" | "auto" = "file";
  if (rawStore !== undefined) {
    if (rawStore === "file" || rawStore === "auto") {
      storeMode = rawStore;
    } else if (rawStore === "keyring") {
      return {
        ok: false,
        message:
          'Codex stores your sign-in in your system keyring, which Opensteer cannot share into a separate Codex home for tasks a connected agent or chat started. Set cli_auth_credentials_store = "file" in your Codex config.toml and run codex login again to allow Codex on those tasks.',
      };
    } else {
      return {
        ok: false,
        message:
          'Codex is not configured to store its sign-in in a file, so Opensteer cannot share it into a separate Codex home for tasks a connected agent or chat started. Set cli_auth_credentials_store = "file" in your Codex config.toml and run codex login again to allow Codex on those tasks.',
      };
    }
  }

  const profileTable =
    typeof parsed.profile === "string" &&
    isRecord(parsed.profiles) &&
    isRecord(parsed.profiles[parsed.profile])
      ? (parsed.profiles[parsed.profile] as Record<string, unknown>)
      : undefined;

  const stringFromProfileOrTop = (key: string): string | undefined => {
    const fromProfile = profileTable?.[key];
    if (typeof fromProfile === "string") return fromProfile;
    const fromTop = parsed[key];
    return typeof fromTop === "string" ? fromTop : undefined;
  };

  const model_provider = stringFromProfileOrTop("model_provider");
  const openai_base_url = stringFromProfileOrTop("openai_base_url");
  const chatgpt_base_url = stringFromProfileOrTop("chatgpt_base_url");
  const oss_provider = stringFromProfileOrTop("oss_provider");
  const forced_login_method =
    typeof parsed.forced_login_method === "string" ? parsed.forced_login_method : undefined;
  const rawWorkspace = parsed.forced_chatgpt_workspace_id;
  const forced_chatgpt_workspace_id =
    typeof rawWorkspace === "string"
      ? rawWorkspace
      : Array.isArray(rawWorkspace) && rawWorkspace.every((entry) => typeof entry === "string")
        ? ([...rawWorkspace] as string[])
        : undefined;

  const activeProviderId = model_provider ?? "openai";
  const builtInRefusal = providerCredentialProgramRefusal(activeProviderId);
  if (builtInRefusal) {
    return { ok: false, message: builtInRefusal };
  }
  const model_providers: Record<string, Record<string, TomlValue>> = {};
  if (isRecord(parsed.model_providers)) {
    for (const [providerId, rawProvider] of Object.entries(parsed.model_providers)) {
      if (!isRecord(rawProvider)) continue;
      const refusal = providerCredentialProgramRefusal(providerId, rawProvider);
      if (refusal) {
        if (providerId === activeProviderId) {
          return { ok: false, message: refusal };
        }
        continue;
      }
      const clean: Record<string, TomlValue> = {};
      for (const key of safeProviderStringKeys) {
        if (typeof rawProvider[key] === "string") clean[key] = rawProvider[key];
      }
      for (const key of safeProviderBooleanKeys) {
        if (typeof rawProvider[key] === "boolean") clean[key] = rawProvider[key];
      }
      for (const key of safeProviderNumberKeys) {
        const value = rawProvider[key];
        if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
      }
      for (const key of safeProviderStringMapKeys) {
        const map = sanitizeStringMap(rawProvider[key]);
        if (map) clean[key] = map;
      }
      const capabilities = sanitizeSafeTomlObject(rawProvider.capabilities);
      if (capabilities) clean.capabilities = capabilities;
      if (Object.keys(clean).length > 0) model_providers[providerId] = clean;
    }
  }

  return {
    ok: true,
    storeMode,
    modelConfig: {
      ...(model_provider !== undefined ? { model_provider } : {}),
      ...(openai_base_url !== undefined ? { openai_base_url } : {}),
      ...(chatgpt_base_url !== undefined ? { chatgpt_base_url } : {}),
      ...(forced_chatgpt_workspace_id !== undefined ? { forced_chatgpt_workspace_id } : {}),
      ...(forced_login_method !== undefined ? { forced_login_method } : {}),
      ...(oss_provider !== undefined ? { oss_provider } : {}),
      model_providers,
    },
  };
}

const bareTomlKeyPattern = /^[A-Za-z0-9_-]+$/u;

function formatTomlKey(key: string): string {
  return bareTomlKeyPattern.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: TomlValue): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(", ")}]`;
  }
  const entries = Object.entries(value).map(
    ([key, entry]) => `${formatTomlKey(key)} = ${formatTomlValue(entry)}`,
  );
  return `{ ${entries.join(", ")} }`;
}

export function serializeCodexOthersConfigToml(config: CodexModelConfig): string {
  const lines: string[] = ['cli_auth_credentials_store = "file"'];
  if (config.model_provider !== undefined) {
    lines.push(`model_provider = ${JSON.stringify(config.model_provider)}`);
  }
  if (config.openai_base_url !== undefined) {
    lines.push(`openai_base_url = ${JSON.stringify(config.openai_base_url)}`);
  }
  if (config.chatgpt_base_url !== undefined) {
    lines.push(`chatgpt_base_url = ${JSON.stringify(config.chatgpt_base_url)}`);
  }
  if (config.forced_chatgpt_workspace_id !== undefined) {
    lines.push(
      `forced_chatgpt_workspace_id = ${formatTomlValue(config.forced_chatgpt_workspace_id)}`,
    );
  }
  if (config.forced_login_method !== undefined) {
    lines.push(`forced_login_method = ${JSON.stringify(config.forced_login_method)}`);
  }
  if (config.oss_provider !== undefined) {
    lines.push(`oss_provider = ${JSON.stringify(config.oss_provider)}`);
  }
  for (const [providerId, provider] of Object.entries(config.model_providers)) {
    lines.push("", `[model_providers.${formatTomlKey(providerId)}]`);
    for (const [key, value] of Object.entries(provider)) {
      lines.push(`${formatTomlKey(key)} = ${formatTomlValue(value)}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Parses a Codex `config.toml` document into plain JS objects/arrays/scalars.
 * Supports TOML 1.0 syntax (tables, arrays of tables, dotted keys, basic/literal
 * single- and multi-line strings, arrays, inline tables, numbers, booleans,
 * comments, and RFC 3339 date/time literals as strings).
 */
export function parseCodexConfigToml(source: string): Record<string, unknown> {
  const input = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  let index = 0;
  const length = input.length;

  function fail(message: string): never {
    throw new Error(`Invalid TOML at offset ${index}: ${message}`);
  }

  const skipSpaces = () => {
    while (index < length && (input[index] === " " || input[index] === "\t")) index += 1;
  };

  const skipComment = () => {
    if (input[index] === "#") {
      while (index < length && input[index] !== "\n") index += 1;
    }
  };

  const skipWhitespaceAndComments = () => {
    while (index < length) {
      const ch = input[index];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        index += 1;
      } else if (ch === "#") {
        skipComment();
      } else {
        break;
      }
    }
  };

  const skipLineEnd = () => {
    skipSpaces();
    skipComment();
    if (index >= length) return;
    if (input[index] === "\r") index += 1;
    if (input[index] === "\n") {
      index += 1;
      return;
    }
    fail(`Expected newline, found ${JSON.stringify(input[index])}`);
  };

  const parseHex = (digits: number): string => {
    const slice = input.slice(index, index + digits);
    if (slice.length !== digits || !/^[0-9a-fA-F]+$/u.test(slice)) {
      fail("Invalid unicode escape");
    }
    index += digits;
    return String.fromCodePoint(Number.parseInt(slice, 16));
  };

  const parseBasicString = (multiline: boolean): string => {
    index += multiline ? 3 : 1;
    if (multiline) {
      if (input[index] === "\r" && input[index + 1] === "\n") index += 2;
      else if (input[index] === "\n") index += 1;
    }
    let out = "";
    while (index < length) {
      if (multiline && input.startsWith('"""', index)) {
        // Up to two extra quotes before the closing delimiter belong to the string.
        let quotes = 0;
        while (input[index + quotes] === '"') quotes += 1;
        if (quotes <= 5) {
          out += '"'.repeat(quotes - 3);
          index += quotes;
          return out;
        }
        fail("Too many consecutive quotes in multiline basic string");
      }
      const ch = input[index]!;
      if (!multiline && ch === '"') {
        index += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        fail("Unterminated basic string");
      }
      if (ch === "\\") {
        index += 1;
        if (index >= length) fail("Unterminated escape sequence");
        const esc = input[index]!;
        if (multiline && (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")) {
          while (index < length && (input[index] === " " || input[index] === "\t")) index += 1;
          if (input[index] === "\r") index += 1;
          if (input[index] !== "\n") fail("Invalid line-ending backslash escape");
          while (
            index < length &&
            (input[index] === " " ||
              input[index] === "\t" ||
              input[index] === "\r" ||
              input[index] === "\n")
          ) {
            index += 1;
          }
          continue;
        }
        index += 1;
        switch (esc) {
          case "b":
            out += "\b";
            break;
          case "t":
            out += "\t";
            break;
          case "n":
            out += "\n";
            break;
          case "f":
            out += "\f";
            break;
          case "r":
            out += "\r";
            break;
          case '"':
            out += '"';
            break;
          case "\\":
            out += "\\";
            break;
          case "u":
            out += parseHex(4);
            break;
          case "U":
            out += parseHex(8);
            break;
          default:
            fail(`Unsupported escape \\${esc}`);
        }
        continue;
      }
      out += ch;
      index += 1;
    }
    fail("Unterminated basic string");
  };

  const parseLiteralString = (multiline: boolean): string => {
    index += multiline ? 3 : 1;
    if (multiline) {
      if (input[index] === "\r" && input[index + 1] === "\n") index += 2;
      else if (input[index] === "\n") index += 1;
    }
    let out = "";
    while (index < length) {
      if (multiline && input.startsWith("'''", index)) {
        let quotes = 0;
        while (input[index + quotes] === "'") quotes += 1;
        if (quotes <= 5) {
          out += "'".repeat(quotes - 3);
          index += quotes;
          return out;
        }
        fail("Too many consecutive quotes in multiline literal string");
      }
      const ch = input[index]!;
      if (!multiline && ch === "'") {
        index += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) {
        fail("Unterminated literal string");
      }
      out += ch;
      index += 1;
    }
    fail("Unterminated literal string");
  };

  const parseKeySegment = (): string => {
    skipSpaces();
    if (index >= length) fail("Expected key");
    if (input[index] === '"') return parseBasicString(false);
    if (input[index] === "'") return parseLiteralString(false);
    const start = index;
    while (index < length && /[A-Za-z0-9_-]/u.test(input[index]!)) index += 1;
    if (index === start) fail(`Expected key, found ${JSON.stringify(input[index])}`);
    return input.slice(start, index);
  };

  const parseKeyPath = (): string[] => {
    const path = [parseKeySegment()];
    while (true) {
      skipSpaces();
      if (input[index] !== ".") break;
      index += 1;
      path.push(parseKeySegment());
    }
    return path;
  };

  const parseValue = (): unknown => {
    skipSpaces();
    if (index >= length) fail("Expected value");
    if (input.startsWith('"""', index)) return parseBasicString(true);
    if (input[index] === '"') return parseBasicString(false);
    if (input.startsWith("'''", index)) return parseLiteralString(true);
    if (input[index] === "'") return parseLiteralString(false);
    if (input[index] === "[") return parseArray();
    if (input[index] === "{") return parseInlineTable();

    const start = index;
    while (index < length && !/[\s,#\]}]/u.test(input[index]!)) {
      index += 1;
    }
    // RFC 3339 date-times may contain a single space separating date and time.
    const raw = input.slice(start, index);
    if (!raw) fail("Expected value");
    if (
      /^\d{4}-\d{2}-\d{2}$/u.test(raw) &&
      input[index] === " " &&
      /^\d{2}:\d{2}/u.test(input.slice(index + 1))
    ) {
      index += 1;
      while (index < length && !/[\s,#\]}]/u.test(input[index]!)) index += 1;
      return input.slice(start, index);
    }
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (
      /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?$/u.test(
        raw,
      ) ||
      /^\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/u.test(raw)
    ) {
      return raw;
    }
    const cleanNum = raw.replaceAll("_", "");
    if (/^[+-]?(?:0x[0-9a-fA-F]+|0o[0-7]+|0b[01]+)$/u.test(cleanNum)) {
      return Number(cleanNum);
    }
    if (/^[+-]?(?:inf|nan)$/u.test(cleanNum)) {
      if (cleanNum.endsWith("nan")) return Number.NaN;
      return cleanNum.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    }
    if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(cleanNum)) {
      const value = Number(cleanNum);
      if (!Number.isNaN(value)) return value;
    }
    fail(`Unexpected token ${JSON.stringify(raw)}`);
  };

  const parseArray = (): unknown[] => {
    index += 1; // '['
    const items: unknown[] = [];
    while (true) {
      skipWhitespaceAndComments();
      if (index >= length) fail("Unterminated array");
      if (input[index] === "]") {
        index += 1;
        return items;
      }
      items.push(parseValue());
      skipWhitespaceAndComments();
      if (input[index] === ",") {
        index += 1;
        continue;
      }
      if (input[index] === "]") {
        index += 1;
        return items;
      }
      fail(`Expected ',' or ']' in array, found ${JSON.stringify(input[index])}`);
    }
  };

  const assignPath = (target: Record<string, unknown>, path: readonly string[], value: unknown) => {
    let cursor = target;
    for (let i = 0; i < path.length - 1; i += 1) {
      const segment = path[i]!;
      const existing = cursor[segment];
      if (existing === undefined) {
        const created: Record<string, unknown> = {};
        cursor[segment] = created;
        cursor = created;
      } else if (isRecord(existing)) {
        cursor = existing;
      } else {
        fail(`Key conflict at ${segment}`);
      }
    }
    cursor[path.at(-1)!] = value;
  };

  const parseInlineTable = (): Record<string, unknown> => {
    index += 1; // '{'
    const table: Record<string, unknown> = {};
    skipWhitespaceAndComments();
    if (input[index] === "}") {
      index += 1;
      return table;
    }
    while (true) {
      skipWhitespaceAndComments();
      const path = parseKeyPath();
      skipSpaces();
      if (input[index] !== "=") fail("Expected '=' in inline table");
      index += 1;
      const value = parseValue();
      assignPath(table, path, value);
      skipWhitespaceAndComments();
      if (input[index] === ",") {
        index += 1;
        skipWhitespaceAndComments();
        if (input[index] === "}") {
          index += 1;
          return table;
        }
        continue;
      }
      if (input[index] === "}") {
        index += 1;
        return table;
      }
      fail(`Expected ',' or '}' in inline table, found ${JSON.stringify(input[index])}`);
    }
  };

  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;

  const navigateTable = (path: readonly string[], isArray: boolean): Record<string, unknown> => {
    let cursor: Record<string, unknown> = root;
    for (let i = 0; i < path.length - 1; i += 1) {
      const segment = path[i]!;
      const existing = cursor[segment];
      if (existing === undefined) {
        const created: Record<string, unknown> = {};
        cursor[segment] = created;
        cursor = created;
      } else if (Array.isArray(existing) && existing.length > 0 && isRecord(existing.at(-1))) {
        cursor = existing.at(-1) as Record<string, unknown>;
      } else if (isRecord(existing)) {
        cursor = existing;
      } else {
        fail(`Table conflict at ${segment}`);
      }
    }
    const leaf = path.at(-1)!;
    const existing = cursor[leaf];
    if (isArray) {
      const entry: Record<string, unknown> = {};
      if (existing === undefined) {
        cursor[leaf] = [entry];
      } else if (Array.isArray(existing)) {
        existing.push(entry);
      } else {
        fail(`Array-of-tables conflict at ${leaf}`);
      }
      return entry;
    }
    if (existing === undefined) {
      const created: Record<string, unknown> = {};
      cursor[leaf] = created;
      return created;
    }
    if (isRecord(existing)) return existing;
    fail(`Table conflict at ${leaf}`);
  };

  while (true) {
    skipWhitespaceAndComments();
    if (index >= length) break;
    if (input[index] === "[") {
      const isArray = input[index + 1] === "[";
      index += isArray ? 2 : 1;
      const path = parseKeyPath();
      skipSpaces();
      if (isArray) {
        if (!input.startsWith("]]", index)) fail("Expected ']]'");
        index += 2;
      } else {
        if (input[index] !== "]") fail("Expected ']'");
        index += 1;
      }
      skipLineEnd();
      current = navigateTable(path, isArray);
      continue;
    }
    const path = parseKeyPath();
    skipSpaces();
    if (input[index] !== "=") fail("Expected '='");
    index += 1;
    const value = parseValue();
    skipLineEnd();
    assignPath(current, path, value);
  }

  return root;
}

/**
 * Codex and Pi both refresh their file login in place. A hard link shares those
 * writes on NTFS without requiring the file-symlink privilege. Across volumes,
 * publish a changed copy only while the original login is still current.
 */
export class ManagedAuthFile {
  sync?: () => Promise<void>;

  async share(source: string, destination: string): Promise<void> {
    const existing = await lstat(destination, { bigint: true }).catch((error: unknown) => {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (existing) {
      if (existing.isSymbolicLink() && (await linkNames(destination, source))) return;
      if (existing.isFile()) {
        const original = await stat(source, { bigint: true });
        if (existing.ino !== 0n && existing.dev === original.dev && existing.ino === original.ino)
          return;
      }
      await rm(destination, { force: true, recursive: true });
    }
    if (process.platform !== "win32") {
      try {
        await symlink(source, destination);
        return;
      } catch (error) {
        const code = nodeErrorCode(error);
        if (code === "EEXIST" && (await linkNames(destination, source))) return;
        if (code !== "EPERM" && code !== "ENOTSUP") throw error;
      }
    }

    const original = await realpath(source);
    try {
      await link(original, destination);
      return;
    } catch (error) {
      if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(nodeErrorCode(error) ?? ""))
        throw error;
    }

    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const initial = await readFile(original, "utf8");
    await replacePrivateFileAtomically(destination, initial);
    let baseline = hash(initial);
    const changed = new Error("The original file login changed");
    this.sync = async () => {
      if (!(await lstat(destination)).isFile())
        throw new Error("Expected a regular auth.json file");
      const text = await readFile(destination, "utf8");
      const next = hash(text);
      if (next === baseline) return;
      try {
        if (!isRecord(JSON.parse(text.replace(/^\uFEFF/u, "")))) throw new Error();
      } catch {
        throw new Error("The refreshed auth.json is incomplete");
      }
      try {
        await replacePrivateFileAtomically(original, text, async () => {
          if (hash(await readFile(original, "utf8")) !== baseline) throw changed;
        });
        baseline = next;
      } catch (error) {
        // A separate refresh, sign-in or logout wins over a stale managed home.
        if (error !== changed && nodeErrorCode(error) !== "ENOENT") throw error;
      }
    };
  }
}

const codexCommandHook = z.looseObject({
  type: z.literal("command"),
  command: z.string().regex(/\S/u),
  timeout: z.number().int().positive().optional(),
});
const codexPromptHook = z.looseObject({
  type: z.literal("prompt"),
  prompt: z.string().regex(/\S/u),
  timeout: z.number().int().positive().optional(),
});
const codexHookHandler = z.union([codexCommandHook, codexPromptHook]);
const codexHookGroupHeader = z.looseObject({
  matcher: z.string().optional(),
  hooks: z.array(z.unknown()),
});
const codexHooksRoot = z.object({
  hooks: z.record(z.string(), z.unknown()),
});
const codexHookEventName = /^[A-Z][a-zA-Z]+$/u;

/**
 * Only the workspace's event map may enter a thread config. Codex's bypass
 * also trusts home hooks, so any entry there (even a dangling link) rules it out.
 * Validates each handler independently so an empty event array or unsupported
 * handler type does not discard the rest of the workspace's hooks.
 */
export async function readCodexWorkspaceHooks(
  workspace: string,
  managedHome: string,
): Promise<Record<string, unknown> | undefined> {
  const directory = join(workspace, ".codex");
  const path = join(directory, "hooks.json");
  try {
    if (!(await lstat(directory)).isDirectory()) return;
    const file = await lstat(path);
    if (!file.isFile() || file.size > 1024 * 1024) return;
    const root = codexHooksRoot.safeParse(JSON.parse(await readFile(path, "utf8")));
    if (!root.success) return;
    try {
      await lstat(join(managedHome, "hooks.json"));
      return;
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") return;
    }
    const validEvents: Record<string, unknown[]> = {};
    for (const [event, rawGroups] of Object.entries(root.data.hooks)) {
      if (!codexHookEventName.test(event) || !Array.isArray(rawGroups)) continue;
      const groups: unknown[] = [];
      for (const rawGroup of rawGroups) {
        const parsedGroup = codexHookGroupHeader.safeParse(rawGroup);
        if (!parsedGroup.success) continue;
        const handlers = parsedGroup.data.hooks.flatMap((rawHandler) => {
          const parsedHandler = codexHookHandler.safeParse(rawHandler);
          return parsedHandler.success ? [parsedHandler.data] : [];
        });
        if (handlers.length === 0) continue;
        groups.push({ ...parsedGroup.data, hooks: handlers });
      }
      if (groups.length > 0) validEvents[event] = groups;
    }
    return Object.keys(validEvents).length > 0 ? validEvents : undefined;
  } catch {
    return;
  }
}
