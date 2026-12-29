import type { PiAccessModeGate, PiEffectiveAccessMode } from "./sources.js";

/** The one Opensteer extension, written into the Thread's Runner-private state directory. */
export const piExtensionFileName = "opensteer-extension.mjs";

/**
 * The startup handshake. Pi has no way to tell a client which extensions loaded
 * — `get_commands` lists commands, not registered tools — and an extension that
 * throws while loading leaves Pi running with no gate and none of Opensteer's
 * tools (measured). So the extension says so itself through the one channel that
 * reaches the wire in RPC mode: `ctx.ui.notify`, which arrives as an
 * `extension_ui_request` (pi-facts §6). The nonce is minted per session and
 * written into the file, so an extension left over from an earlier Run cannot
 * satisfy this session's proof.
 */
export const piHandshakePrefix = "opensteer-extension-ready:";

export const piExtensionProtocolVersion = 1;

/** Environment variables used to pass direct local HTTP MCP credentials & policy at startup. */
export const piMcpUrlEnv = "OPENSTEER_PI_MCP_URL";
export const piMcpTokenEnv = "OPENSTEER_PI_MCP_TOKEN";
export const piAccessModeEnv = "OPENSTEER_PI_ACCESS_MODE";
export const piExtensionPathEnv = "OPENSTEER_PI_EXTENSION_PATH";

/** Extension slash command invoked over RPC to synchronize live `rebind()` state. */
export const piSyncCommandName = "opensteer-sync";

/**
 * Everything the extension asks the driver, on one channel: `ctx.ui.input`,
 * whose title is this payload. The answer is `{decision, note?}` for an
 * approval and {@link PiToolAnswer} for a fallback RPC tool call.
 */
export type PiExtensionRequest =
  | {
      readonly v: typeof piExtensionProtocolVersion;
      readonly kind: "command" | "file-change";
      readonly toolCallId: string;
      readonly toolName: string;
      /** Exactly the arguments the model produced for this call. */
      readonly input: unknown;
    }
  | {
      readonly v: typeof piExtensionProtocolVersion;
      readonly kind: "tool";
      readonly arguments: unknown;
      readonly name: string;
      readonly server: string;
      readonly toolCallId: string;
    };

/**
 * One block of a tool result, in the two shapes a Pi tool result carries:
 * `AgentToolResult.content` is `(TextContent | ImageContent)[]` and Pi's image
 * block is `{data, mimeType}`, the same spelling MCP uses.
 */
export type PiToolContent =
  | { readonly text: string; readonly type: "text" }
  | { readonly data: string; readonly mimeType: string; readonly type: "image" };

/** The answer to a `kind: "tool"` request: the MCP result returned by the server. */
export interface PiToolAnswer {
  readonly content: readonly PiToolContent[];
  readonly isError: boolean;
  readonly structuredContent?: unknown;
}

/**
 * One Opensteer tool, as read from the MCP server and re-declared to Pi.
 */
export interface PiExtensionToolDefinition {
  readonly description: string;
  /** The Host's advertised JSON Schema, passed unchanged to Pi. */
  readonly inputSchema: unknown;
  readonly name: string;
  /** Optional MCP output schema for structured results. */
  readonly outputSchema?: unknown;
  /** The MCP server's name, `opensteer`; echoed back so the driver knows where to call. */
  readonly server: string;
}

/** Live state updates pushed via `/opensteer-sync` when a warm session is rebound. */
export interface PiExtensionSyncPayload {
  readonly accessMode?: PiEffectiveAccessMode;
  readonly allowedTools?: readonly string[];
  readonly mcpToken?: string;
  readonly mcpUrl?: string;
}

export function encodePiExtensionSyncPayload(payload: PiExtensionSyncPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

export interface PiExtensionPlan {
  /** Declared Opensteer tool allowlist for direct HTTP MCP discovery. */
  readonly allowedTools?: readonly string[];
  /** Absolute path where this extension file is written, used for provenance checks. */
  readonly extensionPath?: string;
  readonly gate: PiAccessModeGate;
  readonly handshakeNonce: string;
  /** The session's Opensteer instructions, appended to Pi's own system prompt. */
  readonly instructionsPath: string;
  /**
   * Every built-in Pi tool this driver was written against. Any other tool —
   * from the person's extensions, MCP servers or Pi's own built-in
   * extensions — is gated as a command.
   */
  readonly knownTools: readonly string[];
  /** Timeout for direct HTTP MCP initialization and tool listing. */
  readonly mcpStartupTimeoutMs?: number;
  /**
   * How Opensteer MCP tools are listed and executed:
   * - `"http"`: direct local HTTP `fetch()` against Runner's loopback MCP URL (off RPC stdin!)
   * - `"rpc"`: backwards-compatible RPC `ctx.ui.input` fallback (for fake-Pi unit tests)
   * - `"none"`: no Opensteer MCP tools declared for this session
   */
  readonly mcpTransport?: "http" | "rpc" | "none";
  readonly tools: readonly PiExtensionToolDefinition[];
  /** Workspace root path for `isWorkspaceEdit()` realpath containment checks. */
  readonly workspaceRoot?: string;
}

/**
 * The Opensteer extension, as source.
 *
 * Pi ships no permission system (pi-facts §6). The driver names this file with
 * `--extension`, so Pi loads it before anything it discovers, and it carries
 * everything Opensteer adds to the person's own Pi:
 *
 *  - `tool_call` is fail-closed by construction: verifies built-in tool
 *    provenance via `sourceInfo.source === "builtin"` so malicious project
 *    extensions cannot spoof `read`/`grep`/`find`/`ls`/`edit`/`write`, and
 *    confines `auto-accept-edits` strictly to verified workspace edits via
 *    `isWorkspaceEdit()` (realpath ancestor walk rejecting outside paths,
 *    symlink escapes, dangling symlinks, and hardlinks).
 *  - Opensteer's MCP tools talk directly to the Runner's local HTTP MCP server
 *    via `fetch()` (with `nextCursor` pagination, `outputSchema`, and
 *    `structuredContent` fallback), keeping large payloads and screenshots
 *    completely off RPC stdin.
 *  - Safeguards: `context` hook sniffs magic bytes to fix mislabelled image
 *    MIME types, `before_provider_request` caps OpenRouter `max_tokens` at 32k,
 *    `before_agent_start` notifies when a workspace `.pi/` folder is untrusted,
 *    and `session_before_compact` preserves long tool-result tails and cancels
 *    undersized compactions.
 *  - `/opensteer-sync` updates access mode and MCP endpoint/token live on warm
 *    session rebinds without restarting Pi.
 */
export function piExtensionSource(plan: PiExtensionPlan): string {
  const mcpTransport = plan.mcpTransport ?? (plan.tools.length > 0 ? "rpc" : "none");
  const config = {
    allowedTools: plan.allowedTools ? [...plan.allowedTools] : undefined,
    extensionPath: plan.extensionPath,
    gate: {
      command: [...plan.gate.commandTools],
      fileChange: [...plan.gate.fileChangeTools],
      mode: plan.gate.mode,
    },
    handshakeNonce: plan.handshakeNonce,
    handshakePrefix: piHandshakePrefix,
    instructionsPath: plan.instructionsPath,
    knownTools: [...plan.knownTools],
    mcpStartupTimeoutMs: plan.mcpStartupTimeoutMs ?? 20_000,
    mcpTransport,
    tools: plan.tools.map((tool) => ({
      description: tool.description,
      inputSchema: tool.inputSchema,
      name: tool.name,
      ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
      server: tool.server,
    })),
    version: piExtensionProtocolVersion,
    workspaceRoot: plan.workspaceRoot,
  };
  return `// Generated by Opensteer for one Thread. Do not edit; it is rewritten every Run.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const CONFIG = ${JSON.stringify(config, undefined, 2)};

const MCP_URL_ENV = ${JSON.stringify(piMcpUrlEnv)};
const MCP_TOKEN_ENV = ${JSON.stringify(piMcpTokenEnv)};
const ACCESS_MODE_ENV = ${JSON.stringify(piAccessModeEnv)};
const EXTENSION_PATH_ENV = ${JSON.stringify(piExtensionPathEnv)};
const SYNC_COMMAND = ${JSON.stringify(piSyncCommandName)};
const PROTOCOL = "2025-06-18";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write"]);
const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);

function readEnv(name) {
  const value = process.env[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseAccessMode(value, fallback) {
  if (value === "approval-required" || value === "auto-accept-edits" || value === "full-access") {
    return value;
  }
  if (value === "auto") return "approval-required";
  return fallback;
}

function isInside(root, target) {
  const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normalizedTarget = process.platform === "win32" ? target.toLowerCase() : target;
  const prefix = normalizedRoot.endsWith(NodePath.sep)
    ? normalizedRoot
    : normalizedRoot + NodePath.sep;
  return normalizedTarget.startsWith(prefix) && normalizedTarget !== normalizedRoot;
}

// Leave Windows aliases and ambiguous names for confirmation.
function resolveEditPath(input, cwd) {
  let path = input;
  if (path === "~") path = NodeOS.homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\\\"))) {
    path = NodePath.join(NodeOS.homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = NodeURL.fileURLToPath(path);
  if (path.length === 0 || path.includes("\\0")) return undefined;
  if (process.platform === "win32") {
    if (path.startsWith("/") || path.startsWith("\\\\") || /^[a-z]:(?![\\\\/])/i.test(path)) {
      return undefined;
    }
    const segments = path.replace(/^[a-z]:/i, "").split(/[\\\\/]/);
    if (
      segments.some(
        (segment) =>
          segment !== "." &&
          segment !== ".." &&
          (/[. ]$/.test(segment) ||
            /[:<>"|?*]/.test(segment) ||
            /^(con|conin\\$|conout\\$|prn|aux|nul|com[1-9\\u00B9\\u00B2\\u00B3]|lpt[1-9\\u00B9\\u00B2\\u00B3]) *(?:\\.|$)/i.test(
              segment,
            )),
      )
    ) {
      return undefined;
    }
  }
  return NodePath.resolve(cwd, path);
}

async function isWorkspaceEdit(toolName, input, cwd, launchWorkspaceRoot) {
  if (
    typeof input !== "object" ||
    input === null ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    typeof cwd !== "string" ||
    !NodePath.isAbsolute(cwd)
  ) {
    return false;
  }
  try {
    const root = await NodeFSP.realpath(launchWorkspaceRoot);
    if (cwd !== launchWorkspaceRoot && (await NodeFSP.realpath(cwd)) !== root) return false;
    // Pi versions read a path differently, so each reading is checked.
    const legacy = input.path
      .replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ")
      .replace(/^@/, "");
    for (const path of new Set([input.path, legacy])) {
      if (!(await isWorkspaceEditPath(toolName, path, cwd, root))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function isWorkspaceEditPath(toolName, path, cwd, root) {
  const target = resolveEditPath(path, cwd);
  if (target === undefined || (!isInside(cwd, target) && !isInside(root, target))) return false;
  let candidate = target;
  for (;;) {
    const real = await NodeFSP.realpath(candidate).catch((error) => {
      if (toolName === "write" && error?.code === "ENOENT") return undefined;
      throw error;
    });
    if (real !== undefined) {
      if (candidate === target) {
        if (!isInside(root, real)) return false;
        const file = await NodeFSP.stat(real);
        return file.isFile() && file.nlink === 1;
      }
      return (real === root || isInside(root, real)) && (await NodeFSP.stat(real)).isDirectory();
    }
    // A dangling symlink is an existing entry even though realpath returned ENOENT.
    const exists = await NodeFSP.lstat(candidate).then(
      () => true,
      (error) => {
        if (error?.code === "ENOENT") return false;
        throw error;
      },
    );
    const parent = NodePath.dirname(candidate);
    if (exists || parent === candidate) return false;
    candidate = parent;
  }
}

function sniffImageMimeType(data) {
  const bytes = Buffer.from(data.slice(0, 16), "base64");
  const startsWith = (signature, offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return undefined;
}

function preserveToolOutput(preparation, piModule) {
  const withTail = (message) => {
    if (
      message?.role !== "toolResult" ||
      !Array.isArray(message.content) ||
      !message.content.every((part) => part?.type === "text" && typeof part.text === "string")
    ) {
      return [message];
    }
    const output = message.content.map((part) => part.text).join("");
    if (
      output.length <= 2000 ||
      piModule?.serializeConversation?.([message])?.includes(output)
    ) {
      return [message];
    }
    const tail = output.slice(Math.max(2000, output.length - 750)).toWellFormed();
    const text = "[end of preceding tool result]\\n" + tail;
    return [message, { ...message, content: [{ type: "text", text }] }];
  };
  if (Array.isArray(preparation?.messagesToSummarize)) {
    preparation.messagesToSummarize = preparation.messagesToSummarize.flatMap(withTail);
  }
  if (Array.isArray(preparation?.turnPrefixMessages)) {
    preparation.turnPrefixMessages = preparation.turnPrefixMessages.flatMap(withTail);
  }
}

function normalizeInputSchema(schema) {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  if (schema.type !== undefined && schema.properties !== undefined) return schema;
  return {
    ...schema,
    type: schema.type ?? "object",
    ...(schema.properties === undefined ? { properties: {} } : {}),
  };
}

function mcpOutputSchema(tool) {
  return {
    type: "object",
    properties: {
      content: { type: "array", items: { type: "object" } },
      ...(tool.outputSchema === undefined ? {} : { structuredContent: tool.outputSchema }),
      isError: { type: "boolean" },
      _meta: { type: "object" },
    },
    required: ["content"],
  };
}

function mcpModelContent(result) {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const content = [];
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (
        part?.type === "image" &&
        typeof part.data === "string" &&
        part.data.length > 0 &&
        typeof part.mimeType === "string" &&
        part.mimeType.length > 0
      ) {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  // Structured output belongs to scripts; only use it as model text when the
  // server supplied no model-facing blocks.
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(result.structuredContent ?? result) });
  }
  return content;
}

function mcpScriptResult(result) {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const { _meta: _ignored, ...scriptResult } = result;
  return scriptResult;
}

function isMcpToolError(result) {
  return typeof result === "object" && result !== null && result.isError === true;
}

function parseSseOrJson(body, contentType) {
  if (contentType.includes("text/event-stream")) {
    for (const rawLine of body.split(/\\r?\\n/u)) {
      const trimmed = rawLine.startsWith("data:") ? rawLine.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed);
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body);
}

function createMcpClient(endpoint, token) {
  let nextId = 1;
  let sessionId;

  const headers = () => {
    const next = {
      accept: "application/json, text/event-stream",
      authorization: token.startsWith("Bearer ") ? token : "Bearer " + token,
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
    };
    if (sessionId !== undefined) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method, params, signal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal,
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error("MCP " + method + " failed (" + response.status + "): " + body.slice(0, 400));
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? "MCP " + method + " returned an error");
    }
    return parsed.result;
  };

  const notify = async (method, params, signal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      signal,
    });
  };

  return {
    async connect(signal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "opensteer-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal) {
      const tools = [];
      const seenCursors = new Set();
      let cursor;
      do {
        const result = await request(
          "tools/list",
          cursor === undefined ? {} : { cursor },
          signal,
        );
        if (Array.isArray(result?.tools)) tools.push(...result.tools);
        const nextCursor =
          typeof result?.nextCursor === "string" && result.nextCursor.length > 0
            ? result.nextCursor
            : undefined;
        if (nextCursor !== undefined && seenCursors.has(nextCursor)) break;
        if (nextCursor !== undefined) seenCursors.add(nextCursor);
        cursor = nextCursor;
      } while (cursor !== undefined);
      return tools;
    },
    async callTool(name, args, signal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

/** The one channel the extension has to its client for approvals and RPC fallback calls. */
async function ask(ctx, request, signal) {
  if (ctx.hasUI !== true) return undefined;
  const effectiveSignal = signal ?? ctx.signal;
  const options = effectiveSignal ? { signal: effectiveSignal } : undefined;
  const answer = await ctx.ui.input(
    JSON.stringify({ ...request, v: CONFIG.version }),
    undefined,
    options,
  );
  if (typeof answer !== "string") return undefined;
  try {
    return JSON.parse(answer);
  } catch {
    return undefined;
  }
}

export default async function opensteerExtension(pi) {
  // Capture sensitive MCP credentials immediately and scrub them from process.env
  // so child bash processes spawned by the model never inherit them.
  let mcpUrl = readEnv(MCP_URL_ENV);
  let mcpToken = readEnv(MCP_TOKEN_ENV);
  delete process.env[MCP_URL_ENV];
  delete process.env[MCP_TOKEN_ENV];

  let currentMode = parseAccessMode(readEnv(ACCESS_MODE_ENV), CONFIG.gate.mode);
  const extensionPath = readEnv(EXTENSION_PATH_ENV) ?? CONFIG.extensionPath;
  const launchWorkspaceRoot = CONFIG.workspaceRoot ?? process.cwd();

  let transport =
    CONFIG.mcpTransport === "http" || (CONFIG.mcpTransport !== "rpc" && mcpUrl && mcpToken)
      ? "http"
      : CONFIG.mcpTransport;
  let allowedToolsSet = Array.isArray(CONFIG.allowedTools)
    ? new Set(CONFIG.allowedTools)
    : undefined;
  const opensteerTools = new Set();
  let mcpClient = mcpUrl && mcpToken ? createMcpClient(mcpUrl, mcpToken) : undefined;
  let httpStarted;
  let piModulePromise;

  const loadPiModule = () => {
    const piPackageSpecifier = ["@earendil-works", "pi-coding-agent"].join("/");
    piModulePromise ??= import(piPackageSpecifier).catch(() => undefined);
    return piModulePromise;
  };

  const registerHttpTools = (catalog) => {
    opensteerTools.clear();
    for (const tool of catalog) {
      if (!tool || typeof tool.name !== "string" || tool.name.length === 0) continue;
      if (allowedToolsSet && !allowedToolsSet.has(tool.name)) continue;
      const toolName = tool.name;
      opensteerTools.add(toolName);
      pi.registerTool({
        name: toolName,
        label: toolName,
        description: typeof tool.description === "string" && tool.description.length > 0
          ? tool.description
          : toolName,
        parameters: normalizeInputSchema(tool.inputSchema),
        outputSchema: mcpOutputSchema(tool),
        execute: async (_toolCallId, params, signal) => {
          const client = mcpClient;
          if (!client) {
            throw new Error("Opensteer MCP client is not configured for " + toolName);
          }
          const result = await client.callTool(toolName, params ?? {}, signal);
          const content = mcpModelContent(result);
          const isError = isMcpToolError(result);
          if (
            isError &&
            !content.some((part) => part.type === "text" && part.text.length > 0)
          ) {
            content.push({
              type: "text",
              text: "MCP tool opensteer/" + toolName + " returned an error",
            });
          }
          return {
            content,
            structuredContent: mcpScriptResult(result),
            details: { server: "opensteer", tool: toolName },
            ...(isError ? { isError: true } : {}),
          };
        },
      });
    }
  };

  const registerRpcFallbackTools = () => {
    for (const tool of CONFIG.tools) {
      opensteerTools.add(tool.name);
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: normalizeInputSchema(tool.inputSchema),
        ...(tool.outputSchema === undefined ? {} : { outputSchema: mcpOutputSchema(tool) }),
        execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
          const answer = await ask(
            ctx,
            {
              arguments: params ?? {},
              kind: "tool",
              name: tool.name,
              server: tool.server,
              toolCallId,
            },
            signal,
          );
          if (!answer) throw new Error("Opensteer did not answer the " + tool.name + " call");
          const content = mcpModelContent(answer);
          const isError = isMcpToolError(answer);
          if (
            isError &&
            !content.some((part) => part.type === "text" && part.text.length > 0)
          ) {
            content.push({
              type: "text",
              text: "MCP tool " + tool.server + "/" + tool.name + " returned an error",
            });
          }
          return {
            content: content.length > 0 ? content : [{ type: "text", text: "" }],
            ...(answer.structuredContent === undefined
              ? {}
              : { structuredContent: answer.structuredContent }),
            details: { server: tool.server, tool: tool.name },
            ...(isError ? { isError: true } : {}),
          };
        },
      });
    }
  };

  const ensureHttpMcpStarted = () => {
    if (httpStarted !== undefined) return httpStarted;
    const client = mcpClient;
    if (!client) {
      return Promise.reject(
        new Error("Opensteer MCP unavailable: " + MCP_URL_ENV + " or " + MCP_TOKEN_ENV + " is missing."),
      );
    }
    const attempt = (async () => {
      const signal = AbortSignal.timeout(CONFIG.mcpStartupTimeoutMs);
      await client.connect(signal);
      const catalog = await client.listTools(signal);
      registerHttpTools(catalog);
    })();
    httpStarted = attempt;
    void attempt.catch(() => {
      if (httpStarted === attempt) httpStarted = undefined;
    });
    return attempt;
  };

  if (transport === "http") {
    // Register during load so Opensteer claims its tool names before Pi's mcp.json;
    // retry a failed connection at session_start instead of discarding the extension.
    await ensureHttpMcpStarted().catch(() => undefined);
  } else if (transport === "rpc") {
    registerRpcFallbackTools();
  }

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand(SYNC_COMMAND, {
      description: "Synchronize Opensteer runtime policy and MCP credentials on warm rebind",
      handler: async (args) => {
        const encoded = String(args ?? "").trim();
        if (!encoded) return;
        const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
        if (typeof payload.accessMode === "string") {
          currentMode = parseAccessMode(payload.accessMode, currentMode);
        }
        if (Array.isArray(payload.allowedTools)) {
          allowedToolsSet = new Set(payload.allowedTools);
        }
        const nextUrl = typeof payload.mcpUrl === "string" && payload.mcpUrl.length > 0
          ? payload.mcpUrl
          : undefined;
        const nextToken = typeof payload.mcpToken === "string" && payload.mcpToken.length > 0
          ? payload.mcpToken
          : undefined;
        if (nextUrl !== undefined || nextToken !== undefined) {
          const resolvedUrl = nextUrl ?? mcpUrl;
          const resolvedToken = nextToken ?? mcpToken;
          if (resolvedUrl && resolvedToken && (resolvedUrl !== mcpUrl || resolvedToken !== mcpToken)) {
            mcpUrl = resolvedUrl;
            mcpToken = resolvedToken;
            mcpClient = createMcpClient(mcpUrl, mcpToken);
            httpStarted = undefined;
            transport = "http";
            await ensureHttpMcpStarted();
            if (typeof pi.refreshTools === "function") pi.refreshTools();
          }
        }
      },
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    let mcpError;
    if (transport === "http") {
      try {
        await ensureHttpMcpStarted();
      } catch (error) {
        mcpError = error instanceof Error ? error.message : String(error);
      }
    }
    ctx.ui.notify(
      CONFIG.handshakePrefix +
        JSON.stringify({
          hasUi: ctx.hasUI === true,
          ...(mcpError === undefined ? {} : { mcpError }),
          nonce: CONFIG.handshakeNonce,
          tools: [...opensteerTools],
        }),
      "info",
    );
  });

  // Relabel every image from its magic bytes before each model call so
  // mislabelled images in history or tool outputs never trigger provider 400s.
  pi.on("context", (event) => {
    if (!Array.isArray(event?.messages)) return undefined;
    let changed = false;
    const messages = event.messages.map((message) => {
      const content = message?.content;
      if (!Array.isArray(content)) return message;
      let relabelled = false;
      const next = content.map((block) => {
        if (block?.type !== "image" || typeof block.data !== "string") return block;
        const mimeType = sniffImageMimeType(block.data);
        if (mimeType === undefined || mimeType === block.mimeType) return block;
        relabelled = true;
        return { ...block, mimeType };
      });
      if (!relabelled) return message;
      changed = true;
      return { ...message, content: next };
    });
    return changed ? { messages } : undefined;
  });

  // Cap OpenRouter output token budgets at 32,768 to avoid upstream Pi context-budget rejections.
  pi.on("before_provider_request", (event, ctx) => {
    const payload = event?.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    if (ctx?.model?.provider !== "openrouter") return undefined;
    const replacement = { ...payload };
    let changed = false;
    for (const key of ["max_tokens", "max_completion_tokens"]) {
      const limit = replacement[key];
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
        replacement[key] = 32_768;
        changed = true;
      }
    }
    return changed ? replacement : undefined;
  });

  // Preserve trailing lines of truncated tool results during compaction and
  // skip premature compactions that summarize too little history.
  pi.on("session_before_compact", async ({ preparation }) => {
    if (!preparation) return undefined;
    const piModule = await loadPiModule();
    const messagesToSummarize = Array.isArray(preparation.messagesToSummarize)
      ? preparation.messagesToSummarize
      : [];
    const turnPrefixMessages = Array.isArray(preparation.turnPrefixMessages)
      ? preparation.turnPrefixMessages
      : [];
    const messages = [...messagesToSummarize, ...turnPrefixMessages];
    const keepRecent = preparation.settings?.keepRecentTokens ?? 0;
    const tokensBefore = preparation.tokensBefore ?? 0;
    const minimum = Math.min(keepRecent, tokensBefore / 10);
    if (
      typeof piModule?.estimateTokens === "function" &&
      minimum > 0 &&
      messages.reduce((sum, message) => sum + piModule.estimateTokens(message), 0) < minimum
    ) {
      return { cancel: true };
    }
    preserveToolOutput(preparation, piModule);
    return undefined;
  });

  let projectTrustChecked = false;
  pi.on("before_agent_start", async (event, ctx) => {
    if (!projectTrustChecked) {
      projectTrustChecked = true;
      if (
        typeof ctx?.isProjectTrusted === "function" &&
        !ctx.isProjectTrusted() &&
        !process.argv.some((arg) => arg === "--no-approve" || arg === "-na")
      ) {
        ctx.ui?.notify?.(
          "Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for " +
            ctx.cwd +
            " because the folder is not trusted. To load them, run Pi there, trust the folder with /trust, then start a new Thread.",
          "warning",
        );
      }
    }
    const instructions = await NodeFSP.readFile(CONFIG.instructionsPath, "utf8");
    const options = event.systemPromptOptions;
    if (options?.sections && options.forceSystemPrompt === undefined) {
      options.sections.opensteer = instructions;
      return undefined;
    }
    return { systemPrompt: event.systemPrompt + "\\n\\n" + instructions };
  });

  const isBuiltinTool = (name) =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some(
      (tool) =>
        tool.name === name &&
        tool.sourceInfo?.source === "builtin" &&
        (tool.sourceInfo.path === "builtin:" + name ||
          tool.sourceInfo.path === "<builtin:" + name + ">"),
    );

  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi.getAllTools().some(
      (tool) =>
        tool.name === "tool_search" &&
        tool.sourceInfo?.source === "builtin" &&
        BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo.path ?? ""),
    );

  const isOwnedOpensteerTool = (name) => {
    if (!opensteerTools.has(name)) return false;
    if (typeof pi.getAllTools !== "function" || !extensionPath) return true;
    const matching = pi.getAllTools().filter((tool) => tool.name === name);
    if (matching.length === 0) return true;
    return matching.some(
      (tool) =>
        typeof tool.sourceInfo?.path === "string" &&
        NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath),
    );
  };

  pi.on("tool_call", async (event, ctx) => {
    if (currentMode === "full-access") return undefined;
    const toolName = event.toolName;
    if (isOwnedOpensteerTool(toolName)) return undefined;
    if (toolName === "tool_search" && hasBuiltinToolSearch()) return undefined;
    if (READ_ONLY_TOOLS.has(toolName) && isBuiltinTool(toolName)) return undefined;
    if (
      currentMode === "auto-accept-edits" &&
      FILE_CHANGE_TOOLS.has(toolName) &&
      isBuiltinTool(toolName) &&
      (await isWorkspaceEdit(toolName, event.input, ctx.cwd, launchWorkspaceRoot))
    ) {
      return undefined;
    }
    const kind =
      FILE_CHANGE_TOOLS.has(toolName) && isBuiltinTool(toolName) ? "file-change" : "command";
    if (ctx.hasUI !== true) {
      return { block: true, reason: "Opensteer could not reach the person to approve this action." };
    }
    const answer = await ask(ctx, {
      input: event.input,
      kind,
      toolCallId: event.toolCallId,
      toolName,
    });
    // Cancelled, timed out, or unreadable: Pi answers \`undefined\`, and an
    // unanswered approval must never run.
    if (!answer) {
      return { block: true, reason: "Opensteer cancelled this approval before it was answered." };
    }
    if (answer.decision === "allow") return undefined;
    const note = typeof answer.note === "string" ? answer.note.trim() : "";
    return { block: true, reason: note || "Denied by the person supervising this Run" };
  });
}
`;
}
