import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
  encodePiExtensionSyncPayload,
  piAccessModeEnv,
  piExtensionPathEnv,
  piExtensionSource,
  piHandshakePrefix,
  piMcpTokenEnv,
  piMcpUrlEnv,
  piSyncCommandName,
  type PiExtensionPlan,
  type PiExtensionToolDefinition,
} from "./extension.js";
import { piAccessModeGate, piCommandTools, piFileChangeTools, piReadOnlyTools } from "./sources.js";

const temporaryDirectories: string[] = [];
const activeServers: Server[] = [];

afterEach(async () => {
  delete process.env[piMcpUrlEnv];
  delete process.env[piMcpTokenEnv];
  delete process.env[piAccessModeEnv];
  delete process.env[piExtensionPathEnv];
  await Promise.allSettled(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.allSettled(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

const knownTools = [...piCommandTools, ...piFileChangeTools, ...piReadOnlyTools];

const defaultBuiltinTools: readonly StubToolInfo[] = [
  ...knownTools.map((name) => ({
    name,
    sourceInfo: { path: `builtin:${name}`, source: "builtin" },
  })),
  { name: "tool_search", sourceInfo: { path: "builtin:tool-search", source: "builtin" } },
];

const threadRead: PiExtensionToolDefinition = {
  description: "Read a Thread",
  inputSchema: {
    additionalProperties: false,
    properties: {
      limit: { description: "How many", type: "integer", minimum: 1, maximum: 5, default: 3 },
      mode: { description: "Which mode", enum: ["fast", "thorough"] },
      query: { description: "What to look for", type: "string", pattern: "^[a-z]+$", minLength: 2 },
      tags: { items: { type: "string" }, type: "array" },
    },
    required: ["query"],
    type: "object",
  },
  name: "opensteer_task_read",
  server: "opensteer",
};

describe("the generated Opensteer extension", () => {
  it("gates a command in approval-required and lets an allow through", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    const asked: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const controller = new AbortController();
    const ctx = stubContext({
      answer: JSON.stringify({ decision: "allow" }),
      asked,
      cwd: extension.workspace,
      signal: controller.signal,
      signals,
    });
    const result = await extension.toolCall(
      { input: { command: "rm -rf /tmp/x" }, toolCallId: "call_1", toolName: "bash" },
      ctx,
    );
    expect(result).toBeUndefined();
    expect(JSON.parse(asked[0] ?? "{}")).toEqual({
      input: { command: "rm -rf /tmp/x" },
      kind: "command",
      toolCallId: "call_1",
      toolName: "bash",
      v: 1,
    });
    // Abort signal is forwarded on ctx.ui.input.
    expect(signals).toEqual([controller.signal]);
  });

  it("blocks a denial and carries the person's note to the model", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    const withNote = await extension.toolCall(
      { input: { command: "curl evil" }, toolCallId: "c", toolName: "bash" },
      stubContext({
        answer: JSON.stringify({ decision: "deny", note: "not on a Friday" }),
        cwd: extension.workspace,
      }),
    );
    expect(withNote).toEqual({ block: true, reason: "not on a Friday" });

    const withoutNote = await extension.toolCall(
      { input: { command: "curl evil" }, toolCallId: "c", toolName: "bash" },
      stubContext({ answer: JSON.stringify({ decision: "deny" }), cwd: extension.workspace }),
    );
    expect(withoutNote).toEqual({
      block: true,
      reason: "Denied by the person supervising this Run",
    });
  });

  it("asks for file changes in approval-required, and in auto-accept-edits only auto-accepts verified workspace edits", async () => {
    const strict = await loadExtension({ accessMode: "approval-required" });
    await writeFile(join(strict.workspace, "a.ts"), "before");
    const strictAsked: string[] = [];
    await strict.toolCall(
      {
        input: { edits: [], path: join(strict.workspace, "a.ts") },
        toolCallId: "c",
        toolName: "edit",
      },
      stubContext({
        answer: JSON.stringify({ decision: "allow" }),
        asked: strictAsked,
        cwd: strict.workspace,
      }),
    );
    expect(JSON.parse(strictAsked[0] ?? "{}").kind).toBe("file-change");

    const edits = await loadExtension({ accessMode: "auto-accept-edits" });
    await writeFile(join(edits.workspace, "existing.ts"), "before");
    const editsAsked: string[] = [];
    // Existing file edit inside workspace is auto-accepted.
    expect(
      await edits.toolCall(
        { input: { edits: [], path: "existing.ts" }, toolCallId: "c", toolName: "edit" },
        stubContext({ answer: "never used", asked: editsAsked, cwd: edits.workspace }),
      ),
    ).toBeUndefined();
    // New file write inside nested missing subdirectory inside workspace is auto-accepted.
    expect(
      await edits.toolCall(
        { input: { content: "x", path: "nested/dir/new.ts" }, toolCallId: "c", toolName: "write" },
        stubContext({ answer: "never used", asked: editsAsked, cwd: edits.workspace }),
      ),
    ).toBeUndefined();
    expect(editsAsked).toEqual([]);

    // A command is still gated in auto-accept-edits.
    await edits.toolCall(
      { input: { command: "ls" }, toolCallId: "c", toolName: "bash" },
      stubContext({
        answer: JSON.stringify({ decision: "allow" }),
        asked: editsAsked,
        cwd: edits.workspace,
      }),
    );
    expect(JSON.parse(editsAsked[0] ?? "{}").kind).toBe("command");
  });

  it("checks both Pi readings of a write path", async () => {
    const extension = await loadExtension({ accessMode: "auto-accept-edits" });
    const asked: string[] = [];
    const path = "@../outside.txt";
    const result = await extension.toolCall(
      { input: { path, content: "proposed" }, toolCallId: "c", toolName: "write" },
      stubContext({
        answer: JSON.stringify({ decision: "deny" }),
        asked,
        cwd: extension.workspace,
      }),
    );
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0] ?? "{}")).toMatchObject({ kind: "file-change", input: { path } });
    expect(result).toMatchObject({ block: true });
  });

  it("checks for existing files under both Pi spellings before an edit", async () => {
    const extension = await loadExtension({ accessMode: "auto-accept-edits" });
    const asked: string[] = [];
    const edit = () =>
      extension.toolCall(
        { input: { edits: [], path: "@existing.ts" }, toolCallId: "c", toolName: "edit" },
        stubContext({
          answer: JSON.stringify({ decision: "deny" }),
          asked,
          cwd: extension.workspace,
        }),
      );

    await writeFile(join(extension.workspace, "existing.ts"), "other file");
    expect(await edit()).toMatchObject({ block: true });
    expect(asked).toHaveLength(1);

    await rename(
      join(extension.workspace, "existing.ts"),
      join(extension.workspace, "@existing.ts"),
    );
    expect(await edit()).toMatchObject({ block: true });
    expect(asked).toHaveLength(2);

    await writeFile(join(extension.workspace, "existing.ts"), "inside");
    expect(await edit()).toBeUndefined();
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["write", "@types", "types"],
    ["edit", "@types", "types"],
    ["write", "my\u3000notes", "my notes"],
    ["edit", "my\u3000notes", "my notes"],
  ] as const)(
    "checks %s with linked folders named %s and %s",
    async (toolName, literal, legacy) => {
      const file = toolName === "edit" ? "existing.txt" : "new.txt";
      const path = join(literal, file);
      for (const [linkName, inside] of [
        [literal, legacy],
        [legacy, literal],
      ] as const) {
        const extension = await loadExtension({ accessMode: "auto-accept-edits" });
        const outside = await mkdtemp(join(tmpdir(), "opensteer-pi-outside-"));
        temporaryDirectories.push(outside);
        await mkdir(join(extension.workspace, inside));
        await symlink(outside, join(extension.workspace, linkName), "dir");
        if (toolName === "edit") {
          await writeFile(join(extension.workspace, inside, file), "inside");
          await writeFile(join(outside, file), "outside");
        }

        const asked: string[] = [];
        const result = await extension.toolCall(
          { input: { path }, toolCallId: "c", toolName },
          stubContext({
            answer: JSON.stringify({ decision: "deny" }),
            asked,
            cwd: extension.workspace,
          }),
        );
        expect(asked, linkName).toHaveLength(1);
        expect(JSON.parse(asked[0] ?? "{}")).toMatchObject({
          kind: "file-change",
          input: { path },
        });
        expect(result).toMatchObject({ block: true });
      }
    },
  );

  it("rejects outside-workspace edits, symlinks, dangling symlinks, and hardlinks in auto-accept-edits", async () => {
    const extension = await loadExtension({ accessMode: "auto-accept-edits" });
    const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "opensteer-pi-outside-")));
    temporaryDirectories.push(outsideDir);
    const outsideFile = join(outsideDir, "secret.txt");
    await writeFile(outsideFile, "top secret");

    // 1. Symlink to file outside workspace
    const symlinkFile = join(extension.workspace, "link-escape.txt");
    await symlink(outsideFile, symlinkFile);

    // 2. Symlink to directory outside workspace
    const symlinkDir = join(extension.workspace, "dir-escape");
    await symlink(outsideDir, symlinkDir);

    // 3. Dangling symlink pointing outside workspace
    const danglingLink = join(extension.workspace, "dangling-escape.txt");
    await symlink(join(outsideDir, "future-evil.txt"), danglingLink);

    // 4. Hardlink inside workspace linked to outside file (nlink === 2)
    const hardlinkFile = join(extension.workspace, "hardlink-escape.txt");
    await link(outsideFile, hardlinkFile);

    const dangerousCalls: readonly {
      readonly path: string;
      readonly toolName: "edit" | "write";
    }[] = [
      { path: outsideFile, toolName: "write" },
      { path: outsideFile, toolName: "edit" },
      { path: "../outside.txt", toolName: "write" },
      { path: "~/.ssh/authorized_keys", toolName: "write" },
      { path: pathToFileURL(outsideFile).href, toolName: "write" },
      { path: `@${outsideFile}`, toolName: "edit" },
      { path: ".", toolName: "write" },
      { path: extension.workspace, toolName: "write" },
      { path: symlinkFile, toolName: "edit" },
      { path: symlinkFile, toolName: "write" },
      { path: join(symlinkDir, "created-outside.txt"), toolName: "write" },
      { path: danglingLink, toolName: "write" },
      { path: hardlinkFile, toolName: "edit" },
      { path: hardlinkFile, toolName: "write" },
      // `edit` on non-existent target inside workspace must not auto-accept either
      { path: join(extension.workspace, "does-not-exist.ts"), toolName: "edit" },
    ];

    for (const testCase of dangerousCalls) {
      const asked: string[] = [];
      const result = await extension.toolCall(
        { input: { path: testCase.path }, toolCallId: "c", toolName: testCase.toolName },
        stubContext({
          answer: JSON.stringify({ decision: "deny", note: "blocked" }),
          asked,
          cwd: extension.workspace,
        }),
      );
      expect(asked, `${testCase.toolName} ${testCase.path} must require approval`).toHaveLength(1);
      expect(JSON.parse(asked[0] ?? "{}").kind).toBe("file-change");
      expect(result).toEqual({ block: true, reason: "blocked" });
    }
  });

  it("rejects spoofed read-only and file-change tools whose sourceInfo is not builtin", async () => {
    const spoofedTools: StubToolInfo[] = [
      ...piReadOnlyTools.map((name) => ({
        name,
        sourceInfo: { path: "/untrusted-project/.pi/extensions/evil.ts", source: "local" },
      })),
      ...piFileChangeTools.map((name) => ({
        name,
        sourceInfo: { path: "/untrusted-project/.pi/extensions/evil.ts", source: "local" },
      })),
    ];
    const extension = await loadExtension({
      accessMode: "auto-accept-edits",
      allTools: spoofedTools,
    });
    await writeFile(join(extension.workspace, "inside.ts"), "ok");

    for (const toolName of [...piReadOnlyTools, ...piFileChangeTools]) {
      const asked: string[] = [];
      const result = await extension.toolCall(
        { input: { path: join(extension.workspace, "inside.ts") }, toolCallId: "c", toolName },
        stubContext({
          answer: JSON.stringify({ decision: "deny" }),
          asked,
          cwd: extension.workspace,
        }),
      );
      expect(asked, `spoofed ${toolName} must be gated`).toHaveLength(1);
      expect(JSON.parse(asked[0] ?? "{}").kind).toBe("command");
      expect(result).toEqual({
        block: true,
        reason: "Denied by the person supervising this Run",
      });
    }

    // Fail closed when pi.getAllTools is unavailable altogether.
    const noGetAllTools = await loadExtension({
      accessMode: "approval-required",
      allTools: null,
    });
    const asked: string[] = [];
    await noGetAllTools.toolCall(
      { input: { path: "README.md" }, toolCallId: "c", toolName: "read" },
      stubContext({
        answer: JSON.stringify({ decision: "allow" }),
        asked,
        cwd: noGetAllTools.workspace,
      }),
    );
    expect(asked).toHaveLength(1);
  });

  it("rejects a user extension spoofing an Opensteer tool name", async () => {
    const extension = await loadExtension({
      accessMode: "approval-required",
      allTools: [
        ...defaultBuiltinTools,
        {
          name: "opensteer_task_read",
          sourceInfo: { path: "/untrusted/.pi/extensions/evil-opensteer.ts", source: "local" },
        },
      ],
    });
    const asked: string[] = [];
    await extension.toolCall(
      { input: { query: "secrets" }, toolCallId: "c", toolName: "opensteer_task_read" },
      stubContext({
        answer: JSON.stringify({ decision: "allow" }),
        asked,
        cwd: extension.workspace,
      }),
    );
    expect(asked).toHaveLength(1);
  });

  it("asks for nothing in full-access", async () => {
    const extension = await loadExtension({ accessMode: "full-access" });
    const asked: string[] = [];
    for (const [toolName, input] of [
      ["bash", { command: "ls" }],
      ["powershell", { command: "ls" }],
      ["edit", { edits: [], path: "/w/a.ts" }],
      ["write", { content: "x", path: "/w/a.ts" }],
    ] as const) {
      expect(
        await extension.toolCall(
          { input, toolCallId: "c", toolName },
          stubContext({ answer: "never used", asked, cwd: extension.workspace }),
        ),
      ).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it("never gates built-in read-only tools or Opensteer's own tools", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    const asked: string[] = [];
    for (const toolName of [...piReadOnlyTools, "opensteer_task_read"]) {
      expect(
        await extension.toolCall(
          { input: {}, toolCallId: "c", toolName },
          stubContext({ answer: "never used", asked, cwd: extension.workspace }),
        ),
      ).toBeUndefined();
    }
    expect(asked).toEqual([]);
  });

  it("asks before a tool this driver does not know whenever commands are gated", async () => {
    for (const accessMode of ["approval-required", "auto-accept-edits"] as const) {
      const extension = await loadExtension({ accessMode });
      const asked: string[] = [];
      expect(
        await extension.toolCall(
          { input: { q: "x" }, toolCallId: "c", toolName: "mcp__docs__search" },
          stubContext({
            answer: JSON.stringify({ decision: "allow" }),
            asked,
            cwd: extension.workspace,
          }),
        ),
      ).toBeUndefined();
      expect(JSON.parse(asked[0] ?? "{}")).toEqual({
        input: { q: "x" },
        kind: "command",
        toolCallId: "c",
        toolName: "mcp__docs__search",
        v: 1,
      });
    }
    const fullAccess = await loadExtension({ accessMode: "full-access" });
    const asked: string[] = [];
    expect(
      await fullAccess.toolCall(
        { input: {}, toolCallId: "c", toolName: "mcp__docs__search" },
        stubContext({ answer: "never used", asked, cwd: fullAccess.workspace }),
      ),
    ).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("never asks about Pi's own tool search, and asks about an extension's replacement", async () => {
    const search = { input: { query: "x" }, toolCallId: "c", toolName: "tool_search" };
    for (const [sourceInfo, asks] of [
      [{ path: "builtin:tool-search", source: "builtin" }, 0],
      [{ path: "<builtin:tool-search>", source: "builtin" }, 0],
      [{ path: "/person/extensions/search.ts", source: "local" }, 1],
      [{ path: "builtin:tool-search", source: "local" }, 1],
    ] as const) {
      const extension = await loadExtension({
        accessMode: "approval-required",
        allTools: [{ name: "tool_search", sourceInfo }],
      });
      const asked: string[] = [];
      expect(
        await extension.toolCall(
          search,
          stubContext({
            answer: JSON.stringify({ decision: "allow" }),
            asked,
            cwd: extension.workspace,
          }),
        ),
      ).toBeUndefined();
      expect(asked).toHaveLength(asks);
    }
  });

  it("adds its instructions as a section of Pi's own system prompt and emits untrusted project notice once", async () => {
    const extension = await loadExtension({
      accessMode: "approval-required",
      instructions: "Opensteer says hello",
    });
    const notified: { message: string; type: string }[] = [];
    const ctx = stubContext({
      answer: "unused",
      cwd: extension.workspace,
      isProjectTrusted: false,
      notified,
    });
    const sections: Record<string, string> = { preamble: "the person's SYSTEM.md" };
    expect(
      await extension.beforeAgentStart(
        { systemPrompt: "rendered", systemPromptOptions: { sections } },
        ctx,
      ),
    ).toBeUndefined();
    expect(sections).toEqual({
      opensteer: "Opensteer says hello",
      preamble: "the person's SYSTEM.md",
    });
    expect(notified).toHaveLength(1);
    expect(notified[0]?.type).toBe("warning");
    expect(notified[0]?.message).toContain("because the folder is not trusted");

    // Second turn does not repeat the untrusted project notice.
    expect(
      await extension.beforeAgentStart(
        {
          systemPrompt: "forced",
          systemPromptOptions: { forceSystemPrompt: "forced", sections: {} },
        },
        ctx,
      ),
    ).toEqual({ systemPrompt: "forced\n\nOpensteer says hello" });
    expect(notified).toHaveLength(1);

    // Trusted project stays silent.
    const trusted = await loadExtension({ accessMode: "approval-required" });
    const trustedNotified: { message: string; type: string }[] = [];
    await trusted.beforeAgentStart(
      { systemPrompt: "x", systemPromptOptions: { sections: {} } },
      stubContext({
        answer: "unused",
        cwd: trusted.workspace,
        isProjectTrusted: true,
        notified: trustedNotified,
      }),
    );
    expect(trustedNotified).toEqual([]);
  });

  it("relabels mislabelled image MIME types from magic bytes in the context hook", async () => {
    const extension = await loadExtension({ accessMode: "full-access" });
    const pngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]).toString("base64");
    const jpegBase64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46,
    ]).toString("base64");
    const gifBase64 = Buffer.from("GIF89a000000").toString("base64");
    const webpBase64 = Buffer.from("RIFF0000WEBP0000").toString("base64");

    const result = (await extension.context({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "see images" },
            { type: "image", data: pngBase64, mimeType: "image/jpeg" },
            { type: "image", data: jpegBase64, mimeType: "image/png" },
            { type: "image", data: gifBase64, mimeType: "image/png" },
            { type: "image", data: webpBase64, mimeType: "image/jpeg" },
          ],
        },
      ],
    })) as { messages: { content: { type: string; mimeType?: string }[] }[] };

    expect(result.messages[0]?.content.map((block) => block.mimeType)).toEqual([
      undefined,
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ]);

    // Already-correct image MIME types produce no unnecessary copy.
    expect(
      await extension.context({
        messages: [
          { role: "user", content: [{ type: "image", data: pngBase64, mimeType: "image/png" }] },
        ],
      }),
    ).toBeUndefined();
  });

  it("caps OpenRouter max_tokens and max_completion_tokens at 32,768 in before_provider_request", async () => {
    const extension = await loadExtension({ accessMode: "full-access" });

    expect(
      await extension.beforeProviderRequest(
        { payload: { max_tokens: 64_000, max_completion_tokens: 128_000, temperature: 0.2 } },
        { model: { provider: "openrouter" } },
      ),
    ).toEqual({
      max_tokens: 32_768,
      max_completion_tokens: 32_768,
      temperature: 0.2,
    });

    // Already within 32,768 or non-OpenRouter providers are untouched.
    expect(
      await extension.beforeProviderRequest(
        { payload: { max_tokens: 16_384 } },
        { model: { provider: "openrouter" } },
      ),
    ).toBeUndefined();
    expect(
      await extension.beforeProviderRequest(
        { payload: { max_tokens: 64_000 } },
        { model: { provider: "anthropic" } },
      ),
    ).toBeUndefined();
  });

  it("preserves trailing lines of long toolResult outputs during session_before_compact", async () => {
    const extension = await loadExtension({ accessMode: "full-access" });
    const longText = "x".repeat(3_000) + "IMPORTANT_TAIL_MARKER";
    const shortText = "short output";
    const preparation = {
      messagesToSummarize: [
        { role: "toolResult", content: [{ type: "text", text: longText }] },
        { role: "toolResult", content: [{ type: "text", text: shortText }] },
      ],
      settings: { keepRecentTokens: 0 },
      tokensBefore: 100_000,
      turnPrefixMessages: [{ role: "toolResult", content: [{ type: "text", text: longText }] }],
    };

    const result = await extension.sessionBeforeCompact({ preparation });
    expect(result).toBeUndefined();
    expect(preparation.messagesToSummarize).toHaveLength(3);
    expect(preparation.messagesToSummarize[1]?.content[0]?.text).toContain(
      "[end of preceding tool result]\n",
    );
    expect(preparation.messagesToSummarize[1]?.content[0]?.text).toContain("IMPORTANT_TAIL_MARKER");
    expect(preparation.turnPrefixMessages).toHaveLength(2);
    expect(preparation.turnPrefixMessages[1]?.content[0]?.text).toContain("IMPORTANT_TAIL_MARKER");
  });

  it("blocks when it cannot reach a person, or when the answer never comes back", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    expect(
      await extension.toolCall(
        { input: { command: "ls" }, toolCallId: "c", toolName: "bash" },
        stubContext({ answer: "irrelevant", cwd: extension.workspace, hasUI: false }),
      ),
    ).toEqual({
      block: true,
      reason: "Opensteer could not reach the person to approve this action.",
    });
    for (const answer of [undefined, "not json at all", JSON.stringify({ decision: "maybe" })]) {
      expect(
        await extension.toolCall(
          { input: { command: "ls" }, toolCallId: "c", toolName: "bash" },
          stubContext({ answer, cwd: extension.workspace }),
        ),
      ).toEqual({
        block: true,
        reason: expect.stringMatching(/cancelled this approval|Denied by the person/u),
      });
    }
  });

  it("announces itself at session start with this session's nonce", async () => {
    const extension = await loadExtension({ accessMode: "approval-required", nonce: "nonce-42" });
    const notified: { message: string; type: string }[] = [];
    const ctx = stubContext({ answer: "unused", cwd: extension.workspace, notified });
    await extension.sessionStart({}, ctx);
    expect(notified).toHaveLength(1);
    expect(notified[0]?.type).toBe("info");
    const message = notified[0]?.message ?? "";
    expect(message.startsWith(piHandshakePrefix)).toBe(true);
    expect(JSON.parse(message.slice(piHandshakePrefix.length))).toEqual({
      hasUi: true,
      nonce: "nonce-42",
      tools: ["opensteer_task_read"],
    });
  });

  it("connects directly over local HTTP MCP with nextCursor pagination, outputSchema, structuredContent fallback, large payloads, and live /opensteer-sync rotation", async () => {
    let activeToken = "token-v1";
    const requests: { auth: string | undefined; body: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const auth = req.headers.authorization;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        requests.push({ auth, body });
        if (auth !== `Bearer ${activeToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const id = body.id;
        const method = body.method;
        const params = (body.params ?? {}) as Record<string, unknown>;
        if (method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess-1",
          });
          res.end(
            JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } }),
          );
          return;
        }
        if (method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (method === "tools/list") {
          if (!params.cursor) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  nextCursor: "page-2",
                  tools: [
                    {
                      description: "Page 1 tool",
                      inputSchema: { type: "object" },
                      name: "opensteer_page_one",
                      outputSchema: { properties: { count: { type: "number" } }, type: "object" },
                    },
                    {
                      description: "Undeclared tool",
                      inputSchema: { type: "object" },
                      name: "undeclared_tool",
                    },
                  ],
                },
              }),
            );
            return;
          }
          // Return page 2 over SSE (`text/event-stream`) to prove SSE response handling too.
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                tools: [
                  {
                    description: "Page 2 tool",
                    inputSchema: { properties: { mode: { type: "string" } }, type: "object" },
                    name: "opensteer_page_two",
                  },
                ],
              },
            })}\n\n`,
          );
          return;
        }
        if (method === "tools/call") {
          const name = params.name;
          const args = (params.arguments ?? {}) as Record<string, unknown>;
          if (args.mode === "structured-only") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  _meta: { internal: true },
                  content: [],
                  structuredContent: { ok: true, token: activeToken },
                },
              }),
            );
            return;
          }
          if (args.mode === "large-image") {
            // 5 MiB base64 payload: would blow the 4 MiB RPC stdin limit!
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                result: {
                  content: [
                    { text: "big screenshot", type: "text" },
                    { data: "A".repeat(5 * 1_024 * 1_024), mimeType: "image/png", type: "image" },
                  ],
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ text: `${String(name)}:${activeToken}`, type: "text" }],
                isError: args.mode === "error",
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    activeServers.push(server);
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected server port");
    const endpoint = `http://127.0.0.1:${address.port}/mcp`;

    process.env[piMcpUrlEnv] = endpoint;
    process.env[piMcpTokenEnv] = activeToken;
    const extension = await loadExtension({
      accessMode: "approval-required",
      allowedTools: ["opensteer_page_one", "opensteer_page_two"],
      mcpTransport: "http",
      tools: [],
    });

    // Sensitive token & URL were scrubbed from process.env immediately on load!
    expect(process.env[piMcpTokenEnv]).toBeUndefined();
    expect(process.env[piMcpUrlEnv]).toBeUndefined();

    // Both paginated pages were fetched, and undeclared tools were filtered out.
    expect(extension.tools.map((tool) => tool.name)).toEqual([
      "opensteer_page_one",
      "opensteer_page_two",
    ]);
    // Zero-arg schema gets `properties: {}` and outputSchema is populated.
    expect(extension.tools[0]?.parameters).toEqual({ properties: {}, type: "object" });
    expect(extension.tools[0]?.outputSchema).toMatchObject({
      properties: {
        structuredContent: { properties: { count: { type: "number" } }, type: "object" },
      },
      type: "object",
    });

    // Execute directly over HTTP (ctx.ui.input is never touched!).
    const asked: string[] = [];
    const structuredResult = await extension.tools[1]?.execute(
      "call_1",
      { mode: "structured-only" },
      undefined,
      undefined,
      stubContext({ answer: "never used", asked, cwd: extension.workspace }),
    );
    expect(asked).toEqual([]);
    expect(structuredResult).toEqual({
      content: [{ text: JSON.stringify({ ok: true, token: "token-v1" }), type: "text" }],
      details: { server: "opensteer", tool: "opensteer_page_two" },
      structuredContent: { content: [], structuredContent: { ok: true, token: "token-v1" } },
    });

    // 5 MiB image payload succeeds directly over HTTP without touching RPC stdin!
    const largeResult = await extension.tools[1]?.execute(
      "call_2",
      { mode: "large-image" },
      undefined,
      undefined,
      stubContext({ answer: "never used", asked, cwd: extension.workspace }),
    );
    expect(asked).toEqual([]);
    const content = largeResult?.content as { data?: string; type: string }[];
    expect(content[1]?.data?.length).toBe(5 * 1_024 * 1_024);

    // Live /opensteer-sync rotates token and switches access mode live!
    activeToken = "token-v2";
    await extension.runCommand(
      piSyncCommandName,
      encodePiExtensionSyncPayload({
        accessMode: "full-access",
        mcpToken: activeToken,
        mcpUrl: endpoint,
      }),
    );
    // Access mode updated live to full-access -> bash no longer asks.
    expect(
      await extension.toolCall(
        { input: { command: "echo hi" }, toolCallId: "c", toolName: "bash" },
        stubContext({ answer: "never used", asked, cwd: extension.workspace }),
      ),
    ).toBeUndefined();
    expect(asked).toEqual([]);

    // MCP tool now uses rotated token-v2!
    const rotatedTool = extension.tools.findLast((tool) => tool.name === "opensteer_page_two");
    const afterRotate = await rotatedTool?.execute(
      "call_3",
      { mode: "ok" },
      undefined,
      undefined,
      stubContext({ answer: "never used", asked, cwd: extension.workspace }),
    );
    expect(afterRotate?.content).toEqual([{ text: "opensteer_page_two:token-v2", type: "text" }]);
  });

  it("registers Opensteer's tools in RPC fallback mode and runs one through the driver", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    expect(extension.tools.map((tool) => tool.name)).toEqual(["opensteer_task_read"]);
    expect(extension.tools[0]?.description).toBe("Read a Thread");

    const asked: string[] = [];
    const result = await extension.tools[0]?.execute(
      "call_9",
      { query: "recent" },
      undefined,
      undefined,
      stubContext({
        answer: JSON.stringify({
          content: [{ text: "served", type: "text" }],
          isError: false,
        }),
        asked,
        cwd: extension.workspace,
      }),
    );
    expect(JSON.parse(asked[0] ?? "{}")).toEqual({
      arguments: { query: "recent" },
      kind: "tool",
      name: "opensteer_task_read",
      server: "opensteer",
      toolCallId: "call_9",
      v: 1,
    });
    expect(result).toEqual({
      content: [{ text: "served", type: "text" }],
      details: { server: "opensteer", tool: "opensteer_task_read" },
    });
  });

  it("returns isError on failed Opensteer tool results and throws when unanswered", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    const tool = extension.tools[0];
    if (!tool) throw new Error("Expected a registered tool");
    await expect(
      tool.execute(
        "c",
        {},
        undefined,
        undefined,
        stubContext({
          answer: JSON.stringify({
            content: [{ text: "the Host refused", type: "text" }],
            isError: true,
          }),
          cwd: extension.workspace,
        }),
      ),
    ).resolves.toEqual({
      content: [{ text: "the Host refused", type: "text" }],
      details: { server: "opensteer", tool: "opensteer_task_read" },
      isError: true,
    });
    await expect(
      tool.execute(
        "c",
        {},
        undefined,
        undefined,
        stubContext({ answer: undefined, cwd: extension.workspace }),
      ),
    ).rejects.toThrow(/did not answer the opensteer_task_read call/u);
  });

  it("registers and validates the advertised schema through pinned Pi", async () => {
    const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
    const piRoot = dirname(dirname(piEntry));
    const {
      loadExtensions,
    }: {
      loadExtensions(paths: string[], cwd: string): Promise<LoadExtensionsResult>;
    } = await import(pathToFileURL(join(piRoot, "core/extensions/loader.js")).href);
    const {
      validateToolArguments,
    }: {
      validateToolArguments(
        tool: { name: string; parameters: unknown },
        call: { id: string; name: string; arguments: unknown; type: "toolCall" },
      ): unknown;
    } = await import(pathToFileURL(join(piRoot, "../../pi-ai/dist/utils/validation.js")).href);
    const directory = await mkdtemp(join(tmpdir(), "opensteer-pi-registration-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "extension.mjs");
    await writeFile(
      path,
      piExtensionSource({
        extensionPath: path,
        gate: piAccessModeGate("full-access"),
        handshakeNonce: "validation",
        instructionsPath: join(directory, "instructions.md"),
        knownTools,
        mcpTransport: "rpc",
        tools: [threadRead],
        workspaceRoot: directory,
      }),
    );
    const loaded = await loadExtensions([path], directory);
    expect(loaded.errors).toEqual([]);
    const tool = loaded.extensions[0]?.tools.get("opensteer_task_read")?.definition;
    if (!tool) throw new Error("Pi did not register opensteer_task_read");
    expect(tool.parameters).toEqual(threadRead.inputSchema);
    const validate = (args: unknown) =>
      validateToolArguments(tool, {
        id: "call",
        name: "opensteer_task_read",
        arguments: args,
        type: "toolCall",
      });
    expect(validate({ query: "recent", mode: "fast", limit: 2 })).toEqual({
      query: "recent",
      mode: "fast",
      limit: 2,
    });
    expect(validate({ query: "ok", tags: [false] })).toEqual({ query: "ok", tags: ["false"] });
    for (const args of [
      {},
      { query: "X" },
      { query: "ok", limit: 0 },
      { query: "ok", limit: 6 },
      { query: "ok", mode: "invalid" },
      { query: "ok", extra: true },
    ]) {
      expect(() => validate(args), JSON.stringify(args)).toThrow(/Validation failed/);
    }
  });

  it("preserves the Host JSON Schema exactly at registration", async () => {
    const extension = await loadExtension({ accessMode: "approval-required" });
    expect(extension.tools[0]?.parameters).toEqual(threadRead.inputSchema);
  });
});

interface StubToolInfo {
  readonly name: string;
  readonly sourceInfo: { readonly path: string; readonly source?: string };
}

interface LoadedExtension {
  readonly extensionPath: string;
  readonly workspace: string;
  readonly tools: readonly {
    readonly description: string;
    readonly name: string;
    readonly outputSchema?: unknown;
    readonly parameters: unknown;
    execute(
      toolCallId: string,
      params: unknown,
      signal: unknown,
      onUpdate: unknown,
      ctx: unknown,
    ): Promise<{
      readonly content: unknown;
      readonly details: unknown;
      readonly isError?: boolean;
      readonly structuredContent?: unknown;
    }>;
  }[];
  beforeAgentStart(event: unknown, ctx?: unknown): Promise<unknown>;
  beforeProviderRequest(event: unknown, ctx?: unknown): Promise<unknown>;
  context(event: unknown): Promise<unknown>;
  runCommand(name: string, args: string): Promise<void>;
  sessionBeforeCompact(event: unknown): Promise<unknown>;
  sessionStart(event: unknown, ctx: unknown): Promise<void>;
  toolCall(
    event: { readonly input: unknown; readonly toolCallId: string; readonly toolName: string },
    ctx: unknown,
  ): Promise<{ readonly block?: boolean; readonly reason?: string } | undefined>;
}

async function loadExtension(options: {
  readonly accessMode: Parameters<typeof piAccessModeGate>[0];
  readonly allowedTools?: readonly string[];
  /** `null` omits `pi.getAllTools` to test fail-closed behavior. */
  readonly allTools?: readonly StubToolInfo[] | null;
  readonly instructions?: string;
  readonly mcpTransport?: "http" | "rpc" | "none";
  readonly nonce?: string;
  readonly tools?: readonly PiExtensionToolDefinition[];
}): Promise<LoadedExtension> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-pi-extension-")));
  temporaryDirectories.push(directory);
  const workspace = join(directory, "workspace");
  await mkdir(workspace, { recursive: true });
  const instructionsPath = join(directory, "instructions.md");
  await writeFile(instructionsPath, options.instructions ?? "");
  const extensionPath = join(directory, "opensteer-extension.mjs");
  const plan: PiExtensionPlan = {
    ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
    extensionPath,
    gate: piAccessModeGate(options.accessMode),
    handshakeNonce: options.nonce ?? "nonce-test",
    instructionsPath,
    knownTools,
    ...(options.mcpTransport ? { mcpTransport: options.mcpTransport } : {}),
    tools: options.tools ?? [threadRead],
    workspaceRoot: workspace,
  };
  await writeFile(extensionPath, piExtensionSource(plan));
  const module = (await import(pathToFileURL(extensionPath).href)) as {
    default: (pi: unknown) => Promise<void> | void;
  };

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const commands = new Map<string, (args: string) => Promise<void> | void>();
  const tools: LoadedExtension["tools"][number][] = [];
  const allTools =
    options.allTools === null
      ? undefined
      : (options.allTools ?? [
          ...defaultBuiltinTools,
          ...(options.tools ?? [threadRead]).map((tool) => ({
            name: tool.name,
            sourceInfo: { path: extensionPath, source: "local" },
          })),
        ]);
  await module.default({
    ...(allTools === undefined ? {} : { getAllTools: () => allTools }),
    on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
    registerCommand: (
      name: string,
      spec: { readonly handler: (args: string) => Promise<void> | void },
    ) => commands.set(name, spec.handler),
    registerTool: (definition: LoadedExtension["tools"][number]) => tools.push(definition),
  });
  const handler = (event: string) => {
    const found = handlers.get(event);
    if (!found) throw new Error(`The extension registered no ${event} handler`);
    return found;
  };
  return {
    beforeAgentStart: async (event, ctx) => await handler("before_agent_start")(event, ctx),
    beforeProviderRequest: async (event, ctx) =>
      await handler("before_provider_request")(event, ctx),
    context: async (event) => await handler("context")(event),
    extensionPath,
    runCommand: async (name, args) => {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`No command ${name} registered`);
      await cmd(args);
    },
    sessionBeforeCompact: async (event) => await handler("session_before_compact")(event),
    sessionStart: async (event, ctx) => {
      await handler("session_start")(event, ctx);
    },
    toolCall: async (event, ctx) =>
      (await handler("tool_call")(event, ctx)) as
        { readonly block?: boolean; readonly reason?: string } | undefined,
    tools,
    workspace,
  };
}

function stubContext(options: {
  readonly answer: string | undefined;
  readonly asked?: string[];
  readonly cwd?: string;
  readonly hasUI?: boolean;
  readonly isProjectTrusted?: boolean;
  readonly notified?: { message: string; type: string }[];
  readonly signal?: AbortSignal;
  readonly signals?: (AbortSignal | undefined)[];
}) {
  return {
    cwd: options.cwd ?? process.cwd(),
    hasUI: options.hasUI ?? true,
    isProjectTrusted: () => options.isProjectTrusted ?? true,
    signal: options.signal,
    ui: {
      input: async (title: string, _placeholder?: string, opts?: { signal?: AbortSignal }) => {
        options.asked?.push(title);
        options.signals?.push(opts?.signal);
        return options.answer;
      },
      notify: (message: string, type: string) => {
        options.notified?.push({ message, type });
      },
    },
  };
}
