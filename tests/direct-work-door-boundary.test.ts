import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseModule } from "@babel/parser";
import { connectionDirectTools, toolsFor } from "../packages/agent-tools/src/index.js";
import { TranscriptItemSchema } from "../packages/protocol/src/transcript.js";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/**
 * Connected-agent tool routing boundaries:
 * - Every tool offered to a connected agent belongs to a known door: direct work
 *   (`connectionDirectTools` -> `AgentWorkService.run()`), Home commands/state
 *   (`opensteer_commands`, `opensteer_command`, `opensteer_state` -> `dispatchCommand`),
 *   or reads and task tools, which never start direct operations.
 * - `opensteer_command` is never a direct `AgentWorkService.run()` operation.
 * - Connected-agent operations live in task/connection activity, never in `TranscriptItemSchema`.
 */

const commandDoorTools = new Set(["opensteer_commands", "opensteer_command", "opensteer_state"]);
const discoveryAndTaskTools = new Set([
  "opensteer_request_read",
  "opensteer_automation_list",
  "opensteer_automation_read",
  "discover",
  "opensteer_task_create",
  "opensteer_task_send",
  "opensteer_task_read",
  "opensteer_task_wait",
  "opensteer_task_queue",
  "plugin_resources",
  "opensteer_plugin_catalog",
  "opensteer_task_interrupt",
]);

/** Which handler file implements each `connectionDirectTools` entry via `AgentWorkService.run()`. */
const directToolHandlers: Readonly<Record<string, string>> = {
  browser_use: "apps/host/src/mcp/handlers/browser.ts",
  browser_connect: "apps/host/src/mcp/handlers/browser.ts",
  computer_use: "apps/host/src/mcp/handlers/devices.ts",
  plugin_call: "apps/host/src/mcp/handlers/plugins.ts",
  plugin_execute: "apps/host/src/mcp/handlers/plugins.ts",
  plugin_resume: "apps/host/src/mcp/handlers/plugins.ts",
  ask_person: "apps/host/src/mcp/handlers/agent-person.ts",
  saved_login_request: "apps/host/src/mcp/handlers/agent-person.ts",
  show_to_person: "apps/host/src/mcp/handlers/screens.ts",
  card_request: "apps/host/src/mcp/handlers/agent-person.ts",
};

interface SyntaxNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

function isNode(value: unknown): value is SyntaxNode {
  return (
    typeof value === "object" && value !== null && typeof (value as SyntaxNode).type === "string"
  );
}

function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void): void {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "extra") continue;
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) walk(child, visit);
    } else if (isNode(value)) walk(value, visit);
  }
}

function parseTs(source: string): SyntaxNode {
  return parseModule(source, {
    sourceType: "module",
    plugins: ["typescript"],
    attachComment: false,
    errorRecovery: true,
  }).program as unknown as SyntaxNode;
}

function propertyName(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return String(node["name"] ?? "");
  if (node.type === "StringLiteral") return String(node["value"] ?? "");
  return null;
}

function memberProperty(node: unknown): string | null {
  if (
    !isNode(node) ||
    (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression")
  )
    return null;
  if (!node["computed"]) return propertyName(node["property"]);
  return isNode(node["property"]) && node["property"].type === "StringLiteral"
    ? String(node["property"]["value"] ?? "")
    : null;
}

/**
 * Collects tool names passed into `.run({ ... })` on an `AgentWorkService` within `source`,
 * including local variables assigned string literals in the same enclosing function/method.
 */
function directToolsInvokingWorkRun(source: string): Set<string> {
  const program = parseTs(source);
  const found = new Set<string>();

  const collectFromScope = (scope: SyntaxNode) => {
    const stringVars = new Map<string, Set<string>>();
    const addStrings = (name: string, expr: unknown) => {
      const set = stringVars.get(name) ?? new Set<string>();
      if (isNode(expr)) {
        walk(expr, (n) => {
          if (n.type === "StringLiteral") set.add(String(n["value"] ?? ""));
        });
      }
      if (set.size > 0) stringVars.set(name, set);
    };

    walk(scope, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        isNode(node["id"]) &&
        node["id"].type === "Identifier"
      ) {
        addStrings(String(node["id"]["name"]), node["init"]);
      }
      if (
        node.type === "AssignmentExpression" &&
        isNode(node["left"]) &&
        node["left"].type === "Identifier"
      ) {
        addStrings(String(node["left"]["name"]), node["right"]);
      }
    });

    walk(scope, (node) => {
      if (node.type !== "CallExpression") return;
      if (memberProperty(node["callee"]) !== "run") return;
      const [firstArg] = (node["arguments"] ?? []) as unknown[];
      if (!isNode(firstArg) || firstArg.type !== "ObjectExpression") return;
      const props = (firstArg["properties"] ?? []) as unknown[];
      const hasOwnerAndConnection =
        props.some(
          (p) =>
            isNode(p) && p.type === "ObjectProperty" && propertyName(p["key"]) === "ownerUserId",
        ) &&
        props.some(
          (p) =>
            isNode(p) &&
            p.type === "ObjectProperty" &&
            propertyName(p["key"]) === "agentConnectionId",
        );
      if (!hasOwnerAndConnection) return;
      const toolProp = props.find(
        (p) => isNode(p) && p.type === "ObjectProperty" && propertyName(p["key"]) === "tool",
      );
      if (!isNode(toolProp)) return;
      const value = toolProp["value"];
      if (isNode(value) && value.type === "StringLiteral") {
        found.add(String(value["value"] ?? ""));
      } else if (isNode(value) && value.type === "Identifier") {
        for (const candidate of stringVars.get(String(value["name"])) ?? []) {
          found.add(candidate);
        }
      }
    });
  };

  walk(program, (node) => {
    if (
      node.type === "ClassMethod" ||
      node.type === "ClassPrivateMethod" ||
      node.type === "ObjectMethod" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression"
    ) {
      collectFromScope(node);
    }
  });

  return found;
}

/** Checks that `commands.ts` routes `opensteer_command` through `dispatchCommand` and never `AgentWorkService`. */
function commandDoorViolations(source: string): string[] {
  const program = parseTs(source);
  const violations = new Set<string>();
  let callsDispatchCommand = false;

  walk(program, (node) => {
    if (node.type === "ImportDeclaration") {
      const from = isNode(node["source"]) ? String(node["source"]["value"] ?? "") : "";
      if (from.includes("agent-work-service")) {
        violations.add(`imports ${from}`);
      }
    }
    if (node.type === "Identifier" && node["name"] === "AgentWorkService") {
      violations.add("references AgentWorkService");
    }
    if (
      node.type === "CallExpression" &&
      isNode(node["callee"]) &&
      node["callee"].type === "Identifier" &&
      node["callee"]["name"] === "dispatchCommand"
    ) {
      callsDispatchCommand = true;
    }
  });

  if (!callsDispatchCommand) violations.add("missing dispatchCommand call");
  return [...violations];
}

describe("direct work and command door boundary", () => {
  it("classifies every tool offered to a connected agent into direct work, the command door, or discovery/tasks", () => {
    const offered = toolsFor({
      kind: "connection",
      grant: { scope: "everything" },
      accessMode: "full-access",
    }).map((tool) => tool.name);

    const unclassified = offered.filter(
      (name) =>
        !connectionDirectTools.has(name) &&
        !commandDoorTools.has(name) &&
        !discoveryAndTaskTools.has(name),
    );
    expect(unclassified).toEqual([]);

    // `opensteer_command` is never a direct-work `run()` operation.
    expect(connectionDirectTools.has("opensteer_command")).toBe(false);
    expect([...connectionDirectTools].sort()).toEqual(Object.keys(directToolHandlers).sort());
  });

  it("routes every connectionDirectTools tool through AgentWorkService.run()", () => {
    const byFile = new Map<string, string[]>();
    for (const [tool, file] of Object.entries(directToolHandlers)) {
      byFile.set(file, [...(byFile.get(file) ?? []), tool]);
    }
    const missing: string[] = [];
    for (const [file, tools] of byFile) {
      const invoked = directToolsInvokingWorkRun(
        readFileSync(path.join(repositoryRoot, file), "utf8"),
      );
      for (const tool of tools) {
        if (!invoked.has(tool)) missing.push(`${tool} in ${file}`);
      }
    }
    expect(missing).toEqual([]);

    // `handlers/index.ts` splits connection callers of ask_person / saved_login_request / card_request
    // to `agentPerson()` rather than `ProductToolHandlers`.
    const indexSource = readFileSync(
      path.join(repositoryRoot, "apps/host/src/mcp/handlers/index.ts"),
      "utf8",
    );
    for (const tool of ["ask_person", "saved_login_request", "card_request"]) {
      expect(indexSource).toMatch(
        new RegExp(
          `${tool}:[^\\n]*\\n\\s*c\\.caller\\.kind === "connection"\\s*\\?\\s*agentPerson\\(\\)`,
          "u",
        ),
      );
    }
  });

  it("routes opensteer_command through dispatchCommand and never AgentWorkService", () => {
    const source = readFileSync(
      path.join(repositoryRoot, "apps/host/src/mcp/handlers/commands.ts"),
      "utf8",
    );
    expect(commandDoorViolations(source)).toEqual([]);
  });

  it("keeps connected-agent operations out of TranscriptItemSchema", () => {
    const kinds = TranscriptItemSchema.options.map((option) => String(option.shape.kind.value));
    expect(kinds.filter((kind) => /operation/iu.test(kind))).toEqual([]);
  });

  it("catches direct handlers that omit AgentWorkService.run() and command handlers that touch it", () => {
    expect(
      directToolsInvokingWorkRun(
        `class Bad { async browser_use() { return await this.browser.exec(); } }`,
      ).has("browser_use"),
    ).toBe(false);

    expect(
      commandDoorViolations(
        `import { AgentWorkService } from "../../agent-work/agent-work-service.js";
         export function opensteer_command(s: AgentWorkService) { return s.run({}); }`,
      ),
    ).toEqual([
      "imports ../../agent-work/agent-work-service.js",
      "references AgentWorkService",
      "missing dispatchCommand call",
    ]);
  });
});
