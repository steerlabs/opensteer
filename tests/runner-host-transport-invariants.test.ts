import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  HostToIntegrationsModuleMessageSchema,
  HostToRunnerMessageSchema,
  HostToShellModuleMessageSchema,
  RunnerAuxiliaryChallengeSchema,
  RunnerAuxiliaryHeartbeatSchema,
  RunnerAuxiliaryLeaseRenewedSchema,
  RunnerAuxiliaryRejectedSchema,
  RunnerAuxiliaryTicketSchema,
  RunnerAuxiliaryWelcomeSchema,
} from "../packages/protocol/src/index.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

interface UrlSchemaHit {
  readonly path: string;
  readonly reason: "zod-url" | "field-name";
}

function getZodDef(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const record = schema as {
    readonly _zod?: { readonly def?: Record<string, unknown> };
    readonly _def?: Record<string, unknown>;
  };
  return record._zod?.def ?? record._def;
}

function hasZodUrlValidation(def: Record<string, unknown>): boolean {
  if (def.format === "url" || def.type === "url") return true;
  if (!Array.isArray(def.checks)) return false;
  return def.checks.some((check) => {
    const checkDef = getZodDef(check) ?? (check as Record<string, unknown> | undefined);
    return checkDef?.format === "url" || checkDef?.kind === "url";
  });
}

function walkZodSchemaForUrls(
  rootName: string,
  schema: unknown,
  hits: UrlSchemaHit[],
  lazySeen = new WeakSet<object>(),
  currentPath = rootName,
  fieldName?: string,
): void {
  const def = getZodDef(schema);
  if (!def) return;

  if (hasZodUrlValidation(def)) {
    hits.push({ path: currentPath, reason: "zod-url" });
  }
  if (fieldName && /(?:^url$|Url$|URL$)/u.test(fieldName)) {
    hits.push({ path: currentPath, reason: "field-name" });
  }

  switch (def.type) {
    case "object": {
      const shape =
        typeof def.shape === "function"
          ? (def.shape as () => Record<string, unknown>)()
          : (def.shape as Record<string, unknown> | undefined);
      if (shape) {
        for (const [key, value] of Object.entries(shape)) {
          walkZodSchemaForUrls(rootName, value, hits, lazySeen, `${currentPath}.${key}`, key);
        }
      }
      if (def.catchall) {
        walkZodSchemaForUrls(rootName, def.catchall, hits, lazySeen, `${currentPath}.*`);
      }
      break;
    }
    case "array":
      walkZodSchemaForUrls(rootName, def.element, hits, lazySeen, `${currentPath}[]`);
      break;
    case "tuple": {
      if (Array.isArray(def.items)) {
        def.items.forEach((item, index) => {
          walkZodSchemaForUrls(rootName, item, hits, lazySeen, `${currentPath}[${index}]`);
        });
      }
      if (def.rest) {
        walkZodSchemaForUrls(rootName, def.rest, hits, lazySeen, `${currentPath}[...rest]`);
      }
      break;
    }
    case "record":
      walkZodSchemaForUrls(rootName, def.keyType, hits, lazySeen, `${currentPath}.<key>`);
      walkZodSchemaForUrls(rootName, def.valueType, hits, lazySeen, `${currentPath}.<value>`);
      break;
    case "union":
    case "discriminatedUnion": {
      const options = Array.isArray(def.options) ? def.options : [];
      const discriminator = typeof def.discriminator === "string" ? def.discriminator : undefined;
      for (const option of options) {
        let tag = "";
        const optionDef = getZodDef(option);
        if (discriminator && optionDef?.type === "object") {
          const shape =
            typeof optionDef.shape === "function"
              ? (optionDef.shape as () => Record<string, unknown>)()
              : (optionDef.shape as Record<string, unknown> | undefined);
          const discDef = getZodDef(shape?.[discriminator]);
          const values = Array.isArray(discDef?.values) ? discDef.values : undefined;
          const literalValue = values?.[0] ?? discDef?.value;
          if (literalValue !== undefined) {
            tag = `[${discriminator}=${String(literalValue)}]`;
          }
        }
        walkZodSchemaForUrls(rootName, option, hits, lazySeen, `${currentPath}${tag}`);
      }
      break;
    }
    case "intersection":
      walkZodSchemaForUrls(rootName, def.left, hits, lazySeen, currentPath);
      walkZodSchemaForUrls(rootName, def.right, hits, lazySeen, currentPath);
      break;
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
    case "nonoptional":
      walkZodSchemaForUrls(rootName, def.innerType, hits, lazySeen, currentPath);
      break;
    case "pipe":
      walkZodSchemaForUrls(rootName, def.in, hits, lazySeen, currentPath);
      walkZodSchemaForUrls(rootName, def.out, hits, lazySeen, currentPath);
      break;
    case "lazy": {
      const key = schema as object;
      if (!lazySeen.has(key)) {
        lazySeen.add(key);
        const getter = def.getter as (() => unknown) | undefined;
        walkZodSchemaForUrls(rootName, getter?.(), hits, lazySeen, currentPath);
      }
      break;
    }
  }
}

function* walkNonTestTypeScriptFiles(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === "dist" ||
      entry.name === "dist-integration" ||
      entry.name === ".build" ||
      entry.name === "test-fixtures"
    ) {
      continue;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkNonTestTypeScriptFiles(fullPath);
      continue;
    }
    if (!/\.(?:ts|tsx)$/u.test(entry.name)) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (/\.test(?:-support)?\.tsx?$/u.test(entry.name)) continue;
    yield fullPath;
  }
}

function repoRelative(filePath: string): string {
  return path.relative(repoRoot, filePath).split(path.sep).join("/");
}

function scanMatches(
  roots: readonly string[],
  pattern: RegExp,
  options?: { readonly excludePath?: (relativePath: string) => boolean },
): string[] {
  const matches: string[] = [];
  for (const root of roots) {
    for (const filePath of walkNonTestTypeScriptFiles(path.join(repoRoot, root))) {
      const relative = repoRelative(filePath);
      if (options?.excludePath?.(relative)) continue;
      const content = readFileSync(filePath, "utf8");
      const lines = content.split("\n");
      lines.forEach((line, index) => {
        if (pattern.test(line)) {
          matches.push(`${relative}:${index + 1}: ${line.trim()}`);
        }
      });
    }
  }
  return matches;
}

describe("Runner <-> Host transport structural invariants", () => {
  it("detects both Zod URL validators and *Url/url field names in the schema walker", () => {
    const sampleSchema = z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("a"),
        endpoint: z.url(),
        legacy: z.string().url().optional(),
        nested: z.array(z.strictObject({ mcpUrl: z.string().nullable() })),
      }),
    ]);
    const hits: UrlSchemaHit[] = [];
    walkZodSchemaForUrls("Sample", sampleSchema, hits);
    expect(hits).toEqual([
      { path: "Sample[type=a].endpoint", reason: "zod-url" },
      { path: "Sample[type=a].legacy", reason: "zod-url" },
      { path: "Sample[type=a].nested[].mcpUrl", reason: "field-name" },
    ]);
  });

  it("bans Host-authored URLs from all Host -> Runner wire schemas outside the minimal allowlist", () => {
    const hostToRunnerSchemas = [
      ["HostToRunnerMessage", HostToRunnerMessageSchema],
      ["HostToIntegrationsModuleMessage", HostToIntegrationsModuleMessageSchema],
      ["HostToShellModuleMessage", HostToShellModuleMessageSchema],
      ["RunnerAuxiliaryTicket", RunnerAuxiliaryTicketSchema],
      ["RunnerAuxiliaryChallenge", RunnerAuxiliaryChallengeSchema],
      ["RunnerAuxiliaryWelcome", RunnerAuxiliaryWelcomeSchema],
      ["RunnerAuxiliaryLeaseRenewed", RunnerAuxiliaryLeaseRenewedSchema],
      ["RunnerAuxiliaryHeartbeat", RunnerAuxiliaryHeartbeatSchema],
      ["RunnerAuxiliaryRejected", RunnerAuxiliaryRejectedSchema],
    ] as const;

    const actual: UrlSchemaHit[] = [];
    for (const [name, schema] of hostToRunnerSchemas) {
      walkZodSchemaForUrls(name, schema, actual);
    }

    // Minimal exact allowlist (no stale entries permitted):
    // - Browser-page message content parts carry the web page URL the user referenced.
    // - Streamable-HTTP MCP integration launch carries the third-party MCP server endpoint URL.
    const expectedAllowlist: UrlSchemaHit[] = [
      {
        path: "HostToRunnerMessage[type=host.command].command[type=run.execute].context.history[].content[][type=browser-page].url",
        reason: "field-name",
      },
      {
        path: "HostToRunnerMessage[type=host.command].command[type=run.execute].context.initialContext.messages[].content[][type=browser-page].url",
        reason: "field-name",
      },
      {
        path: "HostToRunnerMessage[type=host.command].command[type=run.execute].inputs[].content[][type=browser-page].url",
        reason: "field-name",
      },
      {
        path: "HostToRunnerMessage[type=host.command].command[type=run.execute].reports.messages[].content[][type=browser-page].url",
        reason: "field-name",
      },
      {
        path: "HostToRunnerMessage[type=host.command].command[type=run.steer].input.content[][type=browser-page].url",
        reason: "field-name",
      },
      {
        path: "HostToIntegrationsModuleMessage[type=host.integrations.mcp.open].launch[type=streamable-http].url",
        reason: "zod-url",
      },
      {
        path: "HostToIntegrationsModuleMessage[type=host.integrations.mcp.open].launch[type=streamable-http].url",
        reason: "field-name",
      },
      // A plugin's Mac app: the desktop refuses any address but the catalog's own for the digest it
      // is given with (`assertArchiveUrl`).
      {
        path: "HostToIntegrationsModuleMessage[type=host.integrations.mcp.open].launch[type=mac-app].url",
        reason: "zod-url",
      },
      {
        path: "HostToIntegrationsModuleMessage[type=host.integrations.mcp.open].launch[type=mac-app].url",
        reason: "field-name",
      },
    ];

    expect(actual).toEqual(expectedAllowlist);
  });

  it("forbids raw new URL('/internal...') construction outside packages/protocol", () => {
    // The Chrome extension is intentionally bundled against @opensteer/browser-source-wire
    // alone (without @opensteer/protocol) and dials only its own browser-source extension routes.
    const browserExtensionAllowlist = new Set(["apps/browser-extension/src/host.ts"]);

    const allMatches = scanMatches(["apps", "packages"], /new URL\(["']\/internal/u, {
      excludePath: (relativePath) => relativePath.startsWith("packages/protocol/"),
    });
    const unexpected = allMatches.filter((entry) => {
      const file = entry.slice(0, entry.indexOf(":"));
      return !browserExtensionAllowlist.has(file);
    });
    expect(unexpected).toEqual([]);

    // Ensure no stale entries linger in the browser-extension allowlist.
    const matchedFiles = new Set(allMatches.map((entry) => entry.slice(0, entry.indexOf(":"))));
    for (const allowedFile of browserExtensionAllowlist) {
      expect(matchedFiles.has(allowedFile)).toBe(true);
    }
  });

  it("forbids runtimeOrigin and OPENSTEER_RUNTIME_ORIGIN across Host, Config, and Desktop", () => {
    const matches = scanMatches(
      ["apps/host/src", "packages/config/src", "apps/desktop/src"],
      /\b(?:runtimeOrigin|OPENSTEER_RUNTIME_ORIGIN)\b/u,
    );
    expect(matches).toEqual([]);
  });

  it("forbids publicUrl on internal Host services", () => {
    const files = [
      "apps/host/src/mcp/opensteer-mcp-service.ts",
      "apps/host/src/agents/dispatcher.ts",
      "apps/host/src/plugins/parts/server-source.ts",
    ];
    const matches: string[] = [];
    for (const file of files) {
      const content = readFileSync(path.join(repoRoot, file), "utf8");
      content.split("\n").forEach((line, index) => {
        if (/\bpublicUrl\b/u.test(line)) {
          matches.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(matches).toEqual([]);
  });

  it("forbids controlCaPath and OPENSTEER_RUNNER_CONTROL_CA_PATH across apps and packages", () => {
    const matches = scanMatches(
      ["apps", "packages"],
      /\b(?:controlCaPath|OPENSTEER_RUNNER_CONTROL_CA_PATH)\b/u,
    );
    expect(matches).toEqual([]);
  });

  it("routes every Host-bound WebSocket client in packages/runner-client through HostTransport", () => {
    // Only HostTransport itself and the loopback local browser-runtime client may construct raw WebSockets.
    const allowedRawWebSocketFiles = new Set([
      "packages/runner-client/src/host-transport.ts",
      "packages/runner-client/src/browser-bridge.ts",
    ]);

    const allMatches = scanMatches(["packages/runner-client/src"], /\bnew WebSocket\(/u);
    const unexpected = allMatches.filter((entry) => {
      const file = entry.slice(0, entry.indexOf(":"));
      return !allowedRawWebSocketFiles.has(file);
    });
    expect(unexpected).toEqual([]);

    // Ensure no stale entries linger in the allowlist.
    const matchedFiles = new Set(allMatches.map((entry) => entry.slice(0, entry.indexOf(":"))));
    for (const allowedFile of allowedRawWebSocketFiles) {
      expect(matchedFiles.has(allowedFile)).toBe(true);
    }
  });
});
