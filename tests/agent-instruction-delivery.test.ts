import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("agent instruction delivery", () => {
  it("gives MCP initialization guidance only to connected agents", () => {
    // Runs receive their guide through the Run plan; an external agent has no
    // plan, so its orientation travels with MCP initialization instead.
    const service = source("apps/host/src/mcp/opensteer-mcp-service.ts");
    const create = service.indexOf("async createServer(");
    const runServer = service.indexOf(
      "const offered = await this.#toolsFor(caller);\n    const server",
      create,
    );
    expect(create).toBeGreaterThan(-1);
    expect(runServer).toBeGreaterThan(create);
    // A connection's server: its list and its instructions are built from its grant, once per
    // authority, and the server is made with exactly those instructions.
    const connection = service.slice(create, runServer).replace(/\s+/gu, " ");
    expect(connection).toContain('if (caller.kind === "connection") {');
    expect(connection).toContain("instructions: connectionInstructionsFor(caller.grant, offered)");
    expect(connection).toContain(
      'new McpServer( { name: "opensteer", version: "1.0.0" }, { maxToolInputElements: 10_000, instructions: compiled.instructions }, )',
    );
    // Built once (`instructions: connectionInstructionsFor(…)`), handed once
    // (`instructions: compiled.instructions`), and from nowhere else.
    expect(connection.match(/instructions/g)).toHaveLength(3);
    // A Run's or program's server: no instructions at all.
    const initialization = service.slice(
      service.indexOf("new McpServer(", runServer),
      service.indexOf("const advertisedTools", runServer),
    );
    expect(initialization).toContain("McpServer(");
    expect(initialization.match(/instructions/g)).toBeNull();
  });

  it.each(["claude", "codex", "cursor", "opencode", "pi"])(
    "%s consumes the Run platform guide",
    (engine) => {
      const module = engine === "opencode" ? "configuration" : `${engine}-driver`;
      expect(source(`packages/harness-${engine}/src/${module}.ts`)).toContain(
        "context.platformGuide",
      );
    },
  );
});
